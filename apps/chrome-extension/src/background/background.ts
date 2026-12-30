// Background Service Worker — connects to local bridge via Native Messaging or WebSocket
// and handles all Chrome API calls on behalf of the MCP server

import { cdpSession } from './cdp-session';
import {
  planNextAction,
  listProviderModels,
  testProviderConnection,
  runChatTurn,
  synthesizeGeminiSpeech,
  type LlmProvider,
  type ChatAttachmentInput,
  type ChatTurnMessage,
} from './autonomous-planner';
import { decryptSecret } from '../utils/secret-vault';
import {
  getRelevantLearnedHints,
  recordFailedSelector,
  recordSuccessfulMission,
  type LearnedStepHint,
} from '../utils/self-learning-memory';
import {
  getUserPreferencesPromptBlock,
  saveUserPreferencesFromMessage,
} from '../utils/user-memory';
import {
  buildScriptTarget,
  formatFrameRef,
  parseFrameRef,
} from '../utils/frame-ref';
import { getDrishtiDb, type LearnedStepRow } from '../utils/drishti-db';
import {
  applyHealedStep,
  buildCompiledStepParams,
  canAttemptHeal,
  mapCompiledAction,
} from '../utils/compiled-replay';
import {
  extractDataApisFromRequests,
  flattenJsonLd,
  getSmartExtractRecipe,
  isPlaceholderImageUrl,
  isUsableLinkUrl,
  parseJsonScriptSafely,
  pickBestCandidate,
  saveSmartExtractRecipe,
  scoreExtractedItems,
  scoreJsonLdItems,
  sortJsonLdByPriority,
  type ExtractStrategy,
} from '../utils/smart-extract';

const BRIDGE_WS_URL = 'ws://127.0.0.1:7483';
const NATIVE_HOST_NAME = 'com.drishti.bridge';
const RECONNECT_BACKOFF_MS = [3000, 6000, 15000, 30000];
const AUTH_TOKEN_KEY = 'bridgeAuthToken';

let socket: WebSocket | null = null;
let nativePort: chrome.runtime.Port | null = null;
let activeTransport: 'native' | 'websocket' | null = null;
let bridgeEnabled = true;
let isConnected = false;
let taskAborted = false;
let reconnectAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let authToken = '';
const pendingBridgeDispatches = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
const activeBlobNonces = new Map<number, { nonce: string; expiresAt: number }>();

function createBlobNonce(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }
}

// Arms a short-lived MAIN-world blob download interceptor. The nonce lives inside
// the injected closure and is validated again in the background before any download.
async function armBlobInterceptor(targetTabId: number): Promise<void> {
  const now = Date.now();
  for (const [tabId, entry] of activeBlobNonces) {
    if (entry.expiresAt <= now) activeBlobNonces.delete(tabId);
  }
  const nonce = createBlobNonce();
  const expiresAt = now + 10_000;
  activeBlobNonces.set(targetTabId, { nonce, expiresAt });
  await chrome.scripting
    .executeScript({
      target: { tabId: targetTabId },
      world: 'MAIN',
      func: (token: string) => {
        const w = window as unknown as {
          __drishtiBlobOrigClick?: typeof HTMLAnchorElement.prototype.click;
          __drishtiBlobInterceptUntil?: number;
        };
        w.__drishtiBlobInterceptUntil = Date.now() + 10_000;
        const origClick = w.__drishtiBlobOrigClick || HTMLAnchorElement.prototype.click;
        w.__drishtiBlobOrigClick = origClick;
        HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement, ...args: unknown[]) {
          if (
            (w.__drishtiBlobInterceptUntil || 0) > Date.now() &&
            this.hasAttribute('download') &&
            typeof this.href === 'string' &&
            this.href.startsWith('blob:')
          ) {
            const blobUrl = this.href;
            const filename = this.getAttribute('download') || 'download.bin';
            fetch(blobUrl)
              .then((r) => r.blob())
              .then((blob) => {
                if (blob.size > 45 * 1024 * 1024) {
                  // Too large for data: URL IPC; fall back to native click
                  origClick.apply(this, args as []);
                  return;
                }
                const reader = new FileReader();
                reader.onloadend = () => {
                  if (typeof reader.result === 'string') {
                    window.postMessage(
                      { source: 'DRISHTI_BLOB_DOWNLOAD', nonce: token, payload: { dataUrl: reader.result, filename } },
                      '*'
                    );
                  }
                };
                reader.readAsDataURL(blob);
              })
              .catch(() => {
                origClick.apply(this, args as []);
              });
            return;
          }
          return origClick.apply(this, args as []);
        };
      },
      args: [nonce],
    })
    .catch(() => {
      const current = activeBlobNonces.get(targetTabId);
      if (current?.nonce === nonce) activeBlobNonces.delete(targetTabId);
    });
}

// --- Connection Management ---
async function getAuthToken(): Promise<string> {
  return new Promise((resolve) => {
    chrome.storage.local.get([AUTH_TOKEN_KEY], (result) => {
      resolve(result[AUTH_TOKEN_KEY] || '');
    });
  });
}

function sendBridgeMessage(payload: unknown): boolean {
  if (activeTransport === 'native' && nativePort) {
    try {
      nativePort.postMessage(payload);
      return true;
    } catch {
      return false;
    }
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function handleBridgeIncoming(msg: any): Promise<void> {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'pong') {
    return;
  }

  if (msg.type === 'response' && msg.id && pendingBridgeDispatches.has(msg.id)) {
    const d = pendingBridgeDispatches.get(msg.id)!;
    pendingBridgeDispatches.delete(msg.id);
    if (msg.error) d.reject(new Error(msg.error));
    else d.resolve(msg.result);
    return;
  }

  if (msg.type === 'mission_update' && msg.mission) {
    const m = msg.mission;
    broadcastAction(
      `Agent Mission [${String(m.status).toUpperCase()}]: ${m.summary || m.prompt?.slice(0, 60) || m.id}`,
      'AGENT',
      m.status === 'failed' ? 'error' : m.status === 'completed' ? 'success' : 'pending'
    );
    return;
  }

  if (msg.id && (msg.action || msg.type === 'command')) {
    const action = msg.action || msg.payload?.action;
    try {
      const result = await handleCommand(action, msg.payload || {});
      sendBridgeMessage({ type: 'response', id: msg.id, result });
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      sendBridgeMessage({ type: 'response', id: msg.id, error });
    }
  }
}

async function disconnectBridge(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (nativePort) {
    try { nativePort.disconnect(); } catch {}
    nativePort = null;
  }
  if (socket) {
    try {
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      socket.close();
    } catch {}
    socket = null;
  }
  activeTransport = null;
  isConnected = false;
  chrome.storage.local.set({ bridgeConnected: false }).catch(() => {});
  notifyConnectionStatus(false);
  await cdpSession.detachAll().catch(() => {});
}

async function connectToBridge(force = false): Promise<void> {
  const cfg = await chrome.storage.local.get(['bridgeEnabled', 'bridgePort', 'bridgeTransport']).catch(() => ({} as Record<string, unknown>));
  if (force) {
    bridgeEnabled = true;
    await chrome.storage.local.set({ bridgeEnabled: true }).catch(() => {});
  } else if (cfg.bridgeEnabled === false || !bridgeEnabled) {
    bridgeEnabled = false;
    return;
  }

  const nativeActive = activeTransport === 'native' && nativePort !== null;
  const wsActive = socket !== null && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN);
  if (!force && (nativeActive || wsActive)) {
    return;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const customPort = typeof cfg.bridgePort === 'number' && cfg.bridgePort > 0 ? cfg.bridgePort : null;
  const preferNative = !customPort && cfg.bridgeTransport !== 'websocket' && typeof chrome?.runtime?.connectNative === 'function';

  if (preferNative) {
    if (nativePort) {
      try { nativePort.disconnect(); } catch {}
      nativePort = null;
    }
    try {
      const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
      nativePort = port;
      activeTransport = 'native';
      isConnected = true;
      reconnectAttempts = 0;
      notifyConnectionStatus(true);
      console.log('[Bridge] Connected via Native Messaging');

      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (activeTransport === 'native' && nativePort) {
          try { nativePort.postMessage({ type: 'ping' }); } catch {}
        }
      }, 20000);

      port.onMessage.addListener((msg) => {
        void handleBridgeIncoming(msg);
      });

      port.onDisconnect.addListener(() => {
        const errMsg = chrome.runtime.lastError?.message || '';
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (nativePort === port) {
          nativePort = null;
          activeTransport = null;
          isConnected = false;
          notifyConnectionStatus(false);
        }
        if (/not found|forbidden|native messaging host/i.test(errMsg)) {
          console.log('[Bridge] Native host unavailable, falling back to WebSocket:', errMsg);
          void connectWebSocketBridge(force, customPort);
        } else {
          scheduleReconnect();
        }
      });
      return;
    } catch {
      nativePort = null;
      activeTransport = null;
    }
  }

  await connectWebSocketBridge(force, customPort);
}

async function connectWebSocketBridge(force = false, customPort: number | null = null): Promise<void> {
  if (!force && socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
    return;
  }

  authToken = await getAuthToken();
  if (!authToken) {
    scheduleReconnect();
    return;
  }

  if (socket) {
    try {
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      socket.close();
    } catch {}
    socket = null;
  }

  try {
    const wsPort = customPort || 7483;
    socket = new WebSocket(wsPort === 7483 ? BRIDGE_WS_URL : `ws://127.0.0.1:${wsPort}`);

    socket.onopen = () => {
      console.log('[Bridge] Connected to local bridge');
      socket!.send(JSON.stringify({ type: 'auth', token: authToken }));

      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'ping' }));
        }
      }, 20000);
    };

    socket.onmessage = async (event: MessageEvent) => {
      try {
        const msg = JSON.parse(event.data as string);

        if (msg.type === 'auth_ok' || msg.type === 'auth:ok') {
          console.log('[Bridge] Handshake authenticated successfully');
          reconnectAttempts = 0;
          activeTransport = 'websocket';
          isConnected = true;
          notifyConnectionStatus(true);
          return;
        }

        if (msg.type === 'auth_fail' || msg.type === 'auth:fail') {
          console.error('[Bridge] Auth failed. Check token in settings.');
          activeTransport = null;
          isConnected = false;
          notifyConnectionStatus(false);
          socket?.close();
          return;
        }

        await handleBridgeIncoming(msg);
      } catch (err: unknown) {
        const error = err instanceof Error ? err.message : String(err);
        try {
          const msg = JSON.parse(event.data as string);
          if (msg.id) {
            socket?.send(JSON.stringify({ type: 'response', id: msg.id, error }));
          }
        } catch { /* ignore parse errors */ }
      }
    };

    socket.onclose = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      activeTransport = null;
      isConnected = false;
      socket = null;
      notifyConnectionStatus(false);
      scheduleReconnect();
    };

    socket.onerror = () => {
      // Quietly handled by onclose + backoff reconnect when on-demand bridge is offline
    };

  } catch (err) {
    scheduleReconnect();
  }
}

async function testBridgeConnection(testToken?: string, testPort?: string | number): Promise<{ success: boolean; latency?: number; error?: string }> {
  const customNonDefaultPort = testPort !== undefined && Number(testPort) !== 7483;
  if (!customNonDefaultPort) {
    if (activeTransport !== 'native' || !nativePort) {
      await connectToBridge(false);
    }
    if (activeTransport === 'native' && nativePort) {
      try {
        nativePort.postMessage({ type: 'ping' });
        return { success: true, latency: 1 };
      } catch {
        // fall through to WebSocket test if native port failed
      }
    }
  }
  const tokenToTest = testToken || (await getAuthToken());
  const port = testPort || 7483;
  if (!tokenToTest) {
    return {
      success: false,
      error: 'Native Messaging not active and WebSocket fallback token is empty. Run `pnpm native:install` or paste a token in Advanced.',
    };
  }

  const start = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let testWs: WebSocket | null = null;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { testWs?.close(); } catch {}
        resolve({ success: false, error: `Connection timed out on ws://127.0.0.1:${port}. Is the bridge process running?` });
      }
    }, 2500);

    try {
      testWs = new WebSocket(`ws://127.0.0.1:${port}`);

      testWs.onopen = () => {
        testWs!.send(JSON.stringify({ type: 'auth', token: tokenToTest }));
      };

      testWs.onmessage = (event) => {
        if (settled) return;
        try {
          const data = JSON.parse(event.data as string);
          if (data.type === 'auth:ok' || data.type === 'auth_ok') {
            settled = true;
            clearTimeout(timeout);
            const elapsed = Math.round(performance.now() - start);
            try { testWs?.close(); } catch {}
            // Ensure persistent background connection is active (force reconnect if a custom testPort was supplied)
            connectToBridge(Boolean(testPort && Number(testPort) !== 7483));
            resolve({ success: true, latency: Math.max(1, elapsed) });
          }
        } catch {}
      };

      testWs.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve({
            success: false,
            error: `Connection refused on ws://127.0.0.1:${port}. Make sure bridge is running ('pnpm bridge:start').`,
          });
        }
      };

      testWs.onclose = (e) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          if (e.code === 4003) {
            resolve({ success: false, error: 'Authentication rejected: Invalid auth token. Verify the 64-hex token.' });
          } else if (e.code === 4002) {
            resolve({ success: false, error: 'Authentication required. Pass a valid token.' });
          } else {
            resolve({ success: false, error: `Bridge closed connection (code ${e.code}).` });
          }
        }
      };
    } catch (err: unknown) {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        const msg = err instanceof Error ? err.message : String(err);
        resolve({ success: false, error: `Could not open WebSocket: ${msg}` });
      }
    }
  });
}

function scheduleReconnect(): void {
  if (!bridgeEnabled) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delay = RECONNECT_BACKOFF_MS[Math.min(reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1)];
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => connectToBridge(), delay);
}

/**
 * Enforces user-configured domain blocklist and allowlist from Options.
 */
async function checkDomainPolicy(targetUrl?: string, isNavigation = false): Promise<void> {
  if (!targetUrl) return;
  let hostname = '';
  try {
    const parsed = new URL(targetUrl);
    const allowedProtocols = isNavigation
      ? ['http:', 'https:', 'about:']
      : ['http:', 'https:', 'about:', 'chrome:', 'chrome-extension:', 'brave:'];
    if (!allowedProtocols.includes(parsed.protocol)) {
      throw new Error(`Blocked unsafe URL protocol: ${parsed.protocol}`);
    }
    if (parsed.protocol === 'chrome:' || parsed.protocol === 'chrome-extension:' || parsed.protocol === 'brave:' || parsed.protocol === 'about:') {
      return;
    }
    hostname = parsed.hostname.toLowerCase();
  } catch (err: unknown) {
    if (err instanceof Error && err.message.startsWith('Blocked unsafe URL')) throw err;
    throw new Error(`Invalid or malformed URL rejected by security policy: ${targetUrl}`);
  }

  const { domainAllowlist, domainBlocklist } = await chrome.storage.local.get([
    'domainAllowlist',
    'domainBlocklist',
  ]);

  const effectiveBlocklist =
    domainBlocklist !== undefined ? domainBlocklist : 'bank.*, paypal.com, accounts.google.com/signin';

  const matchesPattern = (pattern: string, host: string, fullUrl: string) => {
    if (pattern === '*' || pattern === '*.*') return true;
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const regex = new RegExp(escaped, 'i');
    return regex.test(host) || regex.test(fullUrl);
  };

  const blockEntries = String(effectiveBlocklist || '')
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (blockEntries.some((entry) => matchesPattern(entry, hostname, targetUrl))) {
    throw new Error(`Blocked by Domain Blocklist policy: ${hostname}`);
  }

  const allowEntries = String(domainAllowlist || '')
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (allowEntries.length > 0 && !allowEntries.includes('*') && !allowEntries.some((entry) => matchesPattern(entry, hostname, targetUrl))) {
    throw new Error(`Domain not in Allowlist policy: ${hostname}`);
  }
}

const tabOwnership = new Map<number, 'mine' | 'user' | 'other-agent'>();

function assertTabWritable(tabId: number | undefined, payload: Record<string, unknown>): void {
  if (!tabId) return;
  if (payload.protectUserTabs === true && tabOwnership.get(tabId) !== 'mine' && payload.allowUserTab !== true) {
    throw new Error(`Refusing to modify user-owned tab #${tabId} without allowUserTab or browser_use_tab lock`);
  }
}

function notifyConnectionStatus(connected: boolean): void {
  const badge = connected ? 'ONLINE' : 'OFFLINE';
  chrome.runtime.sendMessage({ type: 'CONNECTION_STATUS', connected, badge }).catch(() => {});
  chrome.storage.local.set({ bridgeConnected: connected, connectionBadge: badge, bridgeConnectedAt: Date.now() });
  try {
    chrome.action.setBadgeText({ text: connected ? 'ON' : 'OFF' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: connected ? '#10B981' : '#EF4444' }).catch(() => {});
  } catch {}
}

// MV3 Keep-Alive & Lifecycle Reconnect
try {
  chrome.alarms?.create('drishti-keepalive', { periodInMinutes: 0.5 });
  chrome.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === 'drishti-keepalive') {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }));
      } else {
        connectToBridge(false);
      }
    }
  });
  chrome.runtime.onStartup?.addListener(() => {
    connectToBridge(false);
  });
  chrome.runtime.onInstalled?.addListener(() => {
    connectToBridge(false);
  });
  // Preload content.js when HTTP(S) tabs finish loading so click/type never pay cold-inject latency
  chrome.tabs.onUpdated?.addListener((tabId, info, tab) => {
    if (info.status === 'complete' && tab?.url && /^https?:/i.test(tab.url)) {
      chrome.storage.local
        .get('automationEnabled')
        .then(({ automationEnabled }) => {
          if (automationEnabled === false) return;
          if (!bridgeEnabled) return;
          return chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).catch(() => {});
        })
        .catch(() => {});
    }
  });
} catch {}

function broadcastAction(
  action: string,
  category = 'ACTION',
  status: 'pending' | 'success' | 'error' = 'success',
  details = '',
  meta?: Record<string, unknown>
) {
  chrome.runtime.sendMessage({
    type: 'BRIDGE_ACTION',
    action,
    category,
    status,
    details,
    meta,
  }).catch(() => {});
}

// --- Tab Target & Routing Helpers ---
async function resolveDefaultTabId(explicitTabId?: number): Promise<number | undefined> {
  if (explicitTabId) return explicitTabId;
  const { lockedTabId } = await chrome.storage.local.get('lockedTabId');
  if (lockedTabId) {
    try {
      const tab = await chrome.tabs.get(lockedTabId);
      if (tab) return tab.id;
    } catch {
      await chrome.storage.local.remove('lockedTabId');
    }
  }
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const active = activeTabs[0];
  if (active?.id && active.url && !/^(chrome|brave|chrome-extension|edge):/i.test(active.url)) {
    return active.id;
  }
  const allTabs = await chrome.tabs.query({ currentWindow: true });
  const httpTab = allTabs.find((t) => t.id && t.url && /^https?:/i.test(t.url));
  return httpTab?.id ?? active?.id;
}

// --- Command Handler ---
async function handleCommand(action: string, payload: Record<string, unknown>): Promise<unknown> {
  // Gatekeeper: Check master AI automation switch (cannot be bypassed by external MCP/CLI)
  if (action !== 'BROWSER_STATUS' && action !== 'BROWSER_BRIDGE_HEALTH' && action !== 'BRIDGE_HEALTH') {
    const { automationEnabled } = await chrome.storage.local.get('automationEnabled');
    if (automationEnabled === false) {
      const errorMsg = 'AI Automation is PAUSED by user via extension master toggle';
      broadcastAction(errorMsg, 'SAFETY', 'error');
      throw new Error(errorMsg);
    }
  }

  // Automatically bind target/locked tab if tabId is omitted
  if (!payload.tabId && [
    'NAVIGATE', 'RELOAD', 'GO_BACK', 'GO_FORWARD', 'EXECUTE_SCRIPT',
    'GET_DOM_SNAPSHOT', 'OBSERVE', 'browser_observe', 'GET_TEXT', 'GET_LINKS',
    'FIND_ELEMENT', 'GET_TABLES', 'GET_FORMS', 'INSPECT', 'CLICK', 'DOUBLE_CLICK', 'HOVER',
    'TYPE', 'SCROLL', 'SCROLL_INTO_VIEW', 'PRESS_KEY', 'SELECT_OPTION',
    'WAIT', 'WAIT_FOR', 'WAIT_IDLE', 'DRAG', 'GET_PAGE_INFO', 'GET_CONSOLE_LOGS', 'GET_NETWORK_LOGS',
    'SCREENSHOT', 'PRINT_PDF', 'EVALUATE', 'READ_PAGE', 'GREP_PAGE', 'AXTREE',
    'WEBMCP_DISCOVER', 'WEBMCP_CALL', 'EXTRACT_STRUCTURED', 'CAPTURE_API', 'VERIFY_ACTION',
    'REQUEST_HUMAN_HELP'
  ].includes(action)) {
    payload.tabId = await resolveDefaultTabId();
  }

  // Enforce domain allowlist / blocklist policy
  if (action === 'BATCH_COMPARE' && Array.isArray(payload.urls)) {
    for (const u of payload.urls) {
      await checkDomainPolicy(String(u), true).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        broadcastAction(msg, 'SAFETY', 'error');
        throw err;
      });
    }
  } else if ([
    'NAVIGATE', 'NEW_TAB', 'RELOAD', 'GO_BACK', 'GO_FORWARD',
    'CLICK', 'DOUBLE_CLICK', 'HOVER', 'TYPE', 'DRAG', 'SELECT_OPTION', 'SCROLL', 'SCROLL_INTO_VIEW', 'PRESS_KEY',
    'WAIT', 'WAIT_FOR', 'WAIT_IDLE', 'EXECUTE_SCRIPT', 'EVALUATE', 'READ_PAGE', 'GREP_PAGE',
    'GET_DOM_SNAPSHOT', 'OBSERVE', 'browser_observe', 'AXTREE', 'WEBMCP_DISCOVER', 'WEBMCP_CALL',
    'EXTRACT_STRUCTURED', 'CAPTURE_API', 'VERIFY_ACTION', 'REQUEST_HUMAN_HELP', 'DOWNLOAD_MEDIA',
    'GET_TEXT', 'GET_LINKS', 'FIND_ELEMENT', 'GET_TABLES', 'GET_FORMS',
    'INSPECT', 'SCREENSHOT', 'PRINT_PDF', 'GET_PAGE_INFO', 'GET_CONSOLE_LOGS', 'GET_NETWORK_LOGS'
  ].includes(action)) {
    let urlToCheck = payload.url as string | undefined;
    if (!urlToCheck && payload.tabId) {
      try {
        const tab = await chrome.tabs.get(payload.tabId as number);
        urlToCheck = tab?.url;
      } catch {}
    }
    try {
      await checkDomainPolicy(urlToCheck, action === 'NAVIGATE' || action === 'NEW_TAB');
    } catch (policyErr: unknown) {
      const msg = policyErr instanceof Error ? policyErr.message : String(policyErr);
      broadcastAction(msg, 'SAFETY', 'error');
      throw policyErr;
    }
  }

  broadcastAction(`Executing MCP: ${action}`, 'MCP', 'pending');
  try {
    let result: unknown;
    switch (action) {
      case 'BROWSER_STATUS':    result = await getBrowserStatus(); break;
      case 'BROWSER_BRIDGE_HEALTH':
      case 'BRIDGE_HEALTH':     result = await getBridgeHealth(payload); break;
      case 'GET_TABS':          result = await getTabs(); break;
      case 'GET_ACTIVE_TAB':    result = await getActiveTab(); break;
      case 'USE_TAB':           result = await useTab(payload); break;
      case 'NAVIGATE':          result = await navigate(payload); break;
      case 'NEW_TAB':           result = await newTab(payload); break;
      case 'CLOSE_TAB':         result = await closeTab(payload); break;
      case 'CLOSE_CREATED_TABS': result = await closeAllCreatedTabs(); break;
      case 'REPLAY_START':      result = await startReplayMission(payload); break;
      case 'REPLAY_FLUSH':      result = await flushReplayMission(); break;
      case 'SWITCH_TAB':        result = await switchTab(payload); break;
      case 'RELOAD':            result = await reloadTab(payload); break;
      case 'GO_BACK':           result = await goBack(payload); break;
      case 'GO_FORWARD':        result = await goForward(payload); break;
      case 'SCREENSHOT':        result = await takeScreenshot(payload); break;
      case 'PRINT_PDF':         result = await printPdf(payload); break;
      case 'EXECUTE_SCRIPT':    result = await executeScript(payload); break;
      case 'OBSERVE':
      case 'browser_observe':   result = await observePage(payload); break;
      case 'GET_DOM_SNAPSHOT':  result = await getDomSnapshot(payload); break;
      case 'AXTREE':            result = await getAxTree(payload); break;
      case 'WEBMCP_DISCOVER':   result = await webmcpDiscover(payload); break;
      case 'WEBMCP_CALL':       result = await webmcpCall(payload); break;
      case 'EXTRACT_STRUCTURED': result = await extractStructured(payload); break;
      case 'SMART_EXTRACT':      result = await smartExtract(payload); break;
      case 'CAPTURE_API':        result = await captureApi(payload); break;
      case 'INSPECT':           result = await inspectElement(payload); break;
      case 'GET_TEXT':          result = await getPageText(payload); break;
      case 'EVALUATE':          result = await evaluateInPage(payload); break;
      case 'READ_PAGE':         result = await readPage(payload); break;
      case 'GREP_PAGE':         result = await grepPage(payload); break;
      case 'GET_LINKS':         result = await getPageLinks(payload); break;
      case 'FIND_ELEMENT':      result = await findPageElement(payload); break;
      case 'GET_TABLES':        result = await getPageTables(payload); break;
      case 'GET_FORMS':         result = await getPageForms(payload); break;
      case 'CLICK':             result = await clickElement(payload); break;
      case 'DOUBLE_CLICK':      result = await clickElement({ ...payload, doubleClick: true }); break;
      case 'HOVER':             result = await hoverElement(payload); break;
      case 'TYPE':              result = await typeText(payload); break;
      case 'SCROLL':            result = await scrollPage(payload); break;
      case 'SCROLL_INTO_VIEW':  result = await scrollIntoView(payload); break;
      case 'PRESS_KEY':         result = await pressKey(payload); break;
      case 'SELECT_OPTION':     result = await selectOption(payload); break;
      case 'DRAG':              result = await dragAndDrop(payload); break;
      case 'WAIT':              result = await waitCommand(payload); break;
      case 'WAIT_FOR':          result = await waitForCondition(payload); break;
      case 'WAIT_IDLE':         result = await waitIdle(payload); break;
      case 'DOWNLOAD_MEDIA':    result = await downloadMedia(payload); break;
      case 'DOWNLOAD_STATUS':   result = await getDownloadStatus(payload); break;
      case 'WAIT_DOWNLOAD':     result = await waitDownload(payload); break;
      case 'GET_PAGE_INFO':     result = await getPageInfo(payload); break;
      case 'GET_CONSOLE_LOGS':  result = await getConsoleLogs(payload); break;
      case 'GET_PERF_VITALS':   result = await getPerfVitals(payload); break;
      case 'BATCH_COMPARE':     result = await batchCompare(payload); break;
      case 'GET_LEARNING_STATS': result = await getLearningStats(); break;
      case 'REPLAY_COMPILED_WORKFLOW': result = await executeCompiledWorkflow(payload); break;
      case 'GROUP_TABS':        result = await groupTabs(payload); break;
      case 'EXECUTE_WORKFLOW':  result = await executeWorkflow(payload); break;
      case 'VERIFY_ACTION':     result = await verifyAction(payload); break;
      case 'TASK_STATUS':       result = await getTaskStatus(payload); break;
      case 'STOP_TASK':         result = await stopTask(payload); break;
      case 'GET_NETWORK_LOGS':  result = await getNetworkLogs(payload); break;
      case 'REQUEST_HUMAN_HELP': result = await requestHumanHelp(payload); break;
      case 'EXECUTE_NATURAL_TASK':
        result = await executeNaturalTask(
          String(payload.prompt || ''),
          String(payload.mode || 'auto'),
          typeof payload.tabId === 'number' ? payload.tabId : undefined
        );
        break;
      default:
        throw new Error(`Unknown action: ${action}`);
    }
    broadcastAction(`Completed MCP: ${action}`, 'MCP', 'success', '', {
      rawAction: action,
      url: payload.url,
      selector: payload.selector,
      text: payload.text,
      key: payload.key,
      amount: payload.amount,
    });
    const replayPromise = recordReplayStep(action, payload, result).catch(() => {});
    pendingReplayStepPromises.add(replayPromise);
    void replayPromise.finally(() => pendingReplayStepPromises.delete(replayPromise));
    return result;
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const tabId = (payload.tabId as number | undefined) || (await resolveDefaultTabId()) || undefined;
    if (tabId) {
      await dispatchShadowCursor(tabId, 'error', 0, 0, 'ERROR', undefined, `ERROR · ${errorMsg.slice(0, 48)}`).catch(() => {});
    }
    await recordErrorTelemetry(action, errorMsg, payload.tabId as number | undefined);
    broadcastAction(`Failed MCP: ${action} (${errorMsg})`, 'MCP', 'error');
    throw err;
  }
}

// --- Self-Improving Selector & Error Telemetry Helpers ---
async function lookupLearnedSelector(hostname: string, selector?: string | null): Promise<string | null> {
  if (!hostname || !selector) return null;
  const { learnedSelectors } = await chrome.storage.local.get('learnedSelectors');
  return learnedSelectors?.[hostname]?.[selector]?.resolvedSelector || null;
}

async function recordLearnedSelector(hostname: string, failedSelector: string, resolvedSelector: string): Promise<void> {
  if (!hostname || !failedSelector || !resolvedSelector || failedSelector === resolvedSelector) return;
  const { learnedSelectors } = await chrome.storage.local.get('learnedSelectors');
  const store = learnedSelectors || {};
  const hostMap = store[hostname] || {};
  const prevHits = hostMap[failedSelector]?.hits || 0;
  hostMap[failedSelector] = {
    resolvedSelector,
    hits: prevHits + 1,
    updatedAt: new Date().toISOString(),
  };
  store[hostname] = hostMap;
  await chrome.storage.local.set({ learnedSelectors: store });
}

async function recordErrorTelemetry(action: string, error: string, tabId?: number): Promise<void> {
  try {
    let url = '';
    if (tabId) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      url = tab?.url || '';
    }
    const { errorTelemetry } = await chrome.storage.local.get('errorTelemetry');
    const list = Array.isArray(errorTelemetry) ? errorTelemetry : [];
    const next = [
      { action, error: error.slice(0, 200), url: url.slice(0, 150), timestamp: new Date().toISOString() },
      ...list,
    ].slice(0, 20);
    await chrome.storage.local.set({ errorTelemetry: next });
  } catch {}
}

async function getLearningStats(): Promise<unknown> {
  const { learnedSelectors, errorTelemetry } = await chrome.storage.local.get(['learnedSelectors', 'errorTelemetry']);
  const selectors = learnedSelectors || {};
  const totalLearned = Object.values(selectors).reduce((acc: number, m: any) => acc + Object.keys(m || {}).length, 0);
  return {
    totalLearnedSelectors: totalLearned,
    learnedSelectors: selectors,
    recentErrors: errorTelemetry || [],
  };
}

// --- Chrome API Implementations ---

async function getBrowserStatus(): Promise<unknown> {
  const tabs = await chrome.tabs.query({});
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const { automationEnabled, lockedTabId } = await chrome.storage.local.get(['automationEnabled', 'lockedTabId']);
  return {
    connected: true,
    tabCount: tabs.length,
    activeTabId: activeTabs[0]?.id,
    activeTabUrl: activeTabs[0]?.url,
    activeTabTitle: activeTabs[0]?.title || '',
    lockedTabId: lockedTabId || null,
    automationEnabled: automationEnabled !== false,
    extensionVersion: chrome.runtime.getManifest().version,
    bridgeConnected: isConnected,
  };
}

async function getBridgeHealth(payload: Record<string, unknown> = {}): Promise<unknown> {
  const tabs = await chrome.tabs.query({});
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const activeUrl = activeTabs[0]?.url || 'about:blank';
  const { bridgePort } = await chrome.storage.local.get('bridgePort').catch(() => ({ bridgePort: undefined }));
  const port = typeof bridgePort === 'number' && bridgePort > 0 ? bridgePort : 7483;
  const httpTabs = tabs.filter((t) => t.url && /^https?:/i.test(t.url));
  const summary = `Bridge: ${isConnected ? 'CONNECTED' : 'DISCONNECTED'} | Port: ${port} | Tabs: ${tabs.length} | Active: ${activeUrl}`;
  return {
    status: isConnected ? 'CONNECTED' : 'DISCONNECTED',
    port,
    transport: activeTransport || 'auto',
    tabCount: tabs.length,
    activeTab: {
      id: activeTabs[0]?.id,
      title: activeTabs[0]?.title || 'Unknown Tab',
      url: activeUrl,
    },
    version: chrome.runtime.getManifest().version,
    summary,
    ...(payload.includeTabsSummary
      ? {
          tabsSummary: tabs.slice(0, 25).map((t) => ({
            id: t.id,
            title: (t.title || '').slice(0, 80),
            url: (t.url || '').slice(0, 200),
            active: Boolean(t.active),
            http: Boolean(t.url && /^https?:/i.test(t.url)),
          })),
          httpTabCount: httpTabs.length,
        }
      : {}),
  };
}

async function getTabs(): Promise<unknown> {
  const tabs = await chrome.tabs.query({});
  return tabs.map(t => ({
    id: t.id,
    url: t.url,
    title: t.title,
    favIconUrl: t.favIconUrl,
    active: t.active,
    windowId: t.windowId,
    index: t.index,
    status: t.status,
    ownership: (t.id && tabOwnership.get(t.id)) || 'user',
  }));
}

async function getActiveTab(): Promise<unknown> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function navigate(payload: Record<string, unknown>): Promise<unknown> {
  const url = payload.url as string;
  if (!url) throw new Error('url is required');

  const navStart = Date.now();
  const tabId = payload.tabId as number | undefined;
  assertTabWritable(tabId, payload);

  const resolvedTab = tabId || (await resolveDefaultTabId()) || (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!resolvedTab) throw new Error('No active tab');

  // Pre-warm content script + one quick snapshot on current scriptable page before navigating
  const preTab = await chrome.tabs.get(resolvedTab).catch(() => null);
  const oldUrl = preTab?.url || '';
  if (oldUrl && /^https?:/i.test(oldUrl)) {
    await chrome.scripting.executeScript({ target: { tabId: resolvedTab }, files: ['content.js'] }).catch(() => {});
    await getDomSnapshot({ tabId: resolvedTab }).catch(() => {});
  }

  let timedOut = false;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const waitPromise = payload.waitForLoad !== false ? waitForTabLoad(resolvedTab, 4500, url, oldUrl) : null;
      await chrome.tabs.update(resolvedTab, { url });
      if (waitPromise) {
        const loadResult = await waitPromise;
        timedOut = loadResult.timedOut;
      }
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt === 2) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (lastErr) throw lastErr;

  const tabInfo = await chrome.tabs.get(resolvedTab).catch(() => null);
  let readyStateComplete = false;
  if (tabInfo?.url && /^https?:/i.test(tabInfo.url)) {
    await chrome.scripting.executeScript({ target: { tabId: resolvedTab }, files: ['content.js'] }).catch(() => {});
    const rsRes = await chrome.scripting
      .executeScript({ target: { tabId: resolvedTab }, func: () => document.readyState === 'complete' })
      .catch(() => null);
    readyStateComplete = Boolean(rsRes?.[0]?.result);
    // Auto-wait for a stable results selector on search/product pages
    if (/[?&](q|k|query|search)=|\/search\b|\/dp\/|\/p\//i.test(url)) {
      await chrome.scripting
        .executeScript({
          target: { tabId: resolvedTab },
          func: () =>
            new Promise<void>((resolve) => {
              const start = performance.now();
              const sel = 'main, [role="main"], [data-component-type="s-search-result"], #search, .search-results, article, table, input[type="search"], #twotabsearchtextbox';
              const poll = () => {
                if (document.querySelector(sel) || performance.now() - start >= 1200) {
                  resolve();
                  return;
                }
                setTimeout(poll, 60);
              };
              poll();
            }),
        })
        .catch(() => {});
    }
  }

  let navLabel = tabInfo?.title?.trim() || '';
  if (!navLabel || navLabel.length > 28) {
    try {
      const u = new URL(url);
      const segs = u.pathname.split('/').filter(Boolean);
      const lastSeg = segs[segs.length - 1] || '';
      navLabel = lastSeg ? `${u.hostname}/${lastSeg}` : u.hostname;
    } catch {
      navLabel = navLabel || url.slice(0, 28);
    }
  }
  const shortNav = formatHumanLabel(navLabel, 28);
  await dispatchShadowCursor(
    resolvedTab,
    'navigate',
    0,
    0,
    `NAVIGATE · ${shortNav}`,
    undefined,
    `NAVIGATE · ${shortNav}`
  );

  let urlMatches = false;
  try {
    const reqU = new URL(url);
    const curU = new URL(tabInfo?.url || '');
    urlMatches = reqU.origin === curU.origin && reqU.pathname === curU.pathname;
  } catch {
    urlMatches = tabInfo?.url === url;
  }
  const verified = !timedOut && urlMatches && readyStateComplete;

  return {
    ok: true,
    action: 'navigate',
    target: url,
    tabId: resolvedTab,
    title: tabInfo?.title || '',
    currentUrl: tabInfo?.url || '',
    readyStateComplete,
    timedOut,
    verified,
    ms: Date.now() - navStart,
  };
}

async function waitForTabLoad(tabId?: number, maxWaitMs = 4500, targetUrl?: string, _oldUrl?: string): Promise<{ timedOut: boolean }> {
  const loadTimedOut = await new Promise<boolean>((resolve) => {
    let settled = false;
    let sawLoading = false;
    let targetHost = '';
    try {
      if (targetUrl) targetHost = new URL(targetUrl).origin;
    } catch {}

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(listener);
    };

    const listener = (id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (tabId && id !== tabId) return;
      if (info.status === 'loading') {
        sawLoading = true;
      }
      if (info.status === 'complete' && !settled && sawLoading) {
        const curUrl = tab?.url || '';
        const hostOk = !targetHost || curUrl.startsWith(targetHost);
        if (hostOk) {
          settled = true;
          cleanup();
          resolve(false);
        }
      }
    };

    const poller = setInterval(async () => {
      if (settled || !tabId) return;
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t?.status === 'loading') sawLoading = true;
      if (t?.status === 'complete' && sawLoading) {
        const curUrl = t.url || '';
        if (!targetHost || curUrl.startsWith(targetHost)) {
          const rs = await chrome.scripting
            .executeScript({ target: { tabId }, func: () => document.readyState })
            .catch(() => null);
          if (rs?.[0]?.result === 'complete') {
            settled = true;
            cleanup();
            resolve(false);
          }
        }
      }
    }, 80);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(true);
      }
    }, maxWaitMs);

    chrome.tabs.onUpdated.addListener(listener);
  });

  if (!tabId) return { timedOut: loadTimedOut };
  // Brief DOM stability check (150ms quiet window, bounded at 600ms)
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () =>
        new Promise<void>((resolve) => {
          let lastMutation = performance.now();
          const start = performance.now();
          const observer = new MutationObserver(() => {
            lastMutation = performance.now();
          });
          if (document.body) {
            observer.observe(document.body, { childList: true, subtree: true, attributes: true });
          }
          const check = () => {
            const now = performance.now();
            if (
              (document.readyState === 'complete' && now - lastMutation >= 150) ||
              now - start >= 600
            ) {
              observer.disconnect();
              resolve();
              return;
            }
            setTimeout(check, 40);
          };
          setTimeout(check, 40);
        }),
    })
    .catch(() => {});

  return { timedOut: loadTimedOut };
}

async function newTab(payload: Record<string, unknown>): Promise<unknown> {
  const targetUrl = (payload.url as string) || 'about:blank';
  const tab = await chrome.tabs.create({ url: targetUrl });
  if (tab.id) {
    tabOwnership.set(tab.id, 'mine');
    missionCreatedTabIds.add(tab.id);
    if (/^https?:\/\//i.test(targetUrl)) {
      await waitForTabLoad(tab.id, 6000, targetUrl);
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => {});
    }
  }
  const latest = tab.id ? await chrome.tabs.get(tab.id).catch(() => tab) : tab;
  return {
    ok: true,
    id: tab.id,
    tabId: tab.id,
    url: latest?.url || tab.url,
    title: latest?.title || tab.title,
    ownership: 'mine',
  };
}

async function closeTab(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number;
  if (!tabId) throw new Error('tabId is required');
  missionCreatedTabIds.delete(tabId);
  await chrome.tabs.remove(tabId);
  return { success: true };
}

async function closeAllCreatedTabs(): Promise<unknown> {
  const ids = Array.from(missionCreatedTabIds);
  const closed: number[] = [];
  for (const id of ids) {
    try {
      await chrome.tabs.remove(id);
      closed.push(id);
    } catch {}
    missionCreatedTabIds.delete(id);
  }
  return { ok: true, closedTabIds: closed, count: closed.length };
}

async function switchTab(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number;
  if (!tabId) throw new Error('tabId is required');
  await chrome.tabs.update(tabId, { active: true });
  return { success: true };
}

async function reloadTab(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No tab to reload');
  await chrome.tabs.reload(target, { bypassCache: !!(payload.hardReload) });
  return { success: true };
}

async function goBack(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);
  await chrome.tabs.goBack(target);
  return { success: true };
}

async function goForward(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);
  await chrome.tabs.goForward(target);
  return { success: true };
}

async function batchCompare(payload: Record<string, unknown>): Promise<unknown> {
  const rawUrls = (payload.urls as string[]) || [];
  if (!rawUrls || rawUrls.length === 0) throw new Error('urls array is required for batch compare');

  // Limit concurrency to 3 tabs for safe execution; always clean up spawned tabs
  const urls = rawUrls.slice(0, 3);
  broadcastAction(`Batch comparing ${urls.length} target URLs concurrently...`, 'MCP', 'pending');
  const spawnedTabIds: number[] = [];

  const results = await Promise.all(
    urls.map(async (url) => {
      let tabId: number | undefined;
      try {
        const tab = await chrome.tabs.create({ url, active: false });
        if (!tab.id) throw new Error('Failed to spawn tab');
        tabId = tab.id;
        spawnedTabIds.push(tab.id);
        await waitForTabLoad(tab.id);

        const [extract] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            const title = document.title;
            const priceEl = document.querySelector(
              '.a-price .a-offscreen, ._30jeq3, [data-price], .price, .product-price, .current-price'
            ) as HTMLElement;
            const price = priceEl ? (priceEl.innerText || priceEl.textContent || '').trim() : 'N/A';
            const h1 = document.querySelector('h1')?.innerText?.trim() || title;
            return { title: h1.slice(0, 80), price, url: window.location.href };
          },
        });

        return {
          success: true,
          tabId: tab.id,
          url,
          title: extract?.result?.title || 'Unknown Product',
          price: extract?.result?.price || 'N/A',
        };
      } catch (err: any) {
        return {
          success: false,
          url,
          title: 'Error loading',
          price: 'N/A',
          error: err.message,
        };
      } finally {
        if (tabId) {
          await chrome.tabs.remove(tabId).catch(() => {});
        }
      }
    })
  );
  for (const id of spawnedTabIds) {
    // Ensure no tab survives even if a worker restart raced cleanup
    chrome.tabs.get(id).then(() => chrome.tabs.remove(id)).catch(() => {});
  }

  broadcastAction(`Completed batch comparison across ${results.length} tabs`, 'MCP', 'success');
  return {
    comparedCount: results.length,
    results,
    summaryTable: results.map((r) => ({
      product: r.title,
      price: r.price,
      url: r.url,
      success: r.success,
    })),
  };
}

let captureMutex: Promise<void> = Promise.resolve();
let lastCaptureAt = 0;

async function takeScreenshot(payload: Record<string, unknown>): Promise<unknown> {
  const format = (payload.format as 'png' | 'jpeg') || 'png';
  const quality = (payload.quality as number) || 90;
  const fullPage = payload.fullPage === true;

  let windowId = payload.windowId as number | undefined;
  let targetTabMeta: chrome.tabs.Tab | null = null;
  const resolvedShotTabId =
    (payload.tabId as number | undefined) ||
    (await resolveDefaultTabId()) ||
    undefined;
  if (resolvedShotTabId) {
    try {
      targetTabMeta = await chrome.tabs.get(resolvedShotTabId);
      if (!windowId && targetTabMeta) windowId = targetTabMeta.windowId;
    } catch {}
  }

  let releaseMutex!: () => void;
  const prevMutex = captureMutex;
  captureMutex = new Promise<void>((res) => {
    releaseMutex = res;
  });

  await prevMutex;
  try {
    // If fullPage requested OR target/locked tab is not currently active, capture that exact tab directly via CDP
    const targetIsBackground = Boolean(targetTabMeta && targetTabMeta.active === false);
    if (fullPage || targetIsBackground) {
      try {
        const targetTabId =
          resolvedShotTabId ||
          (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
        if (targetTabId) {
          let fullShotTimer: ReturnType<typeof setTimeout> | null = null;
          const cdpFullShot = (await Promise.race([
            cdpSession.sendCommand<{ data?: string }>(targetTabId, 'Page.captureScreenshot', {
              format: format === 'jpeg' ? 'jpeg' : 'png',
              ...(format === 'jpeg' ? { quality } : {}),
              ...(fullPage ? { captureBeyondViewport: true } : {}),
            }),
            new Promise<null>((resolve) => {
              fullShotTimer = setTimeout(() => resolve(null), 6000);
            }),
          ]).finally(() => {
            if (fullShotTimer !== null) clearTimeout(fullShotTimer);
          })) as { data?: string } | null;
          if (cdpFullShot?.data) {
            return { base64: cdpFullShot.data, format, size: cdpFullShot.data.length, ...(fullPage ? { fullPage: true } : {}) };
          }
        }
      } catch {
        // Fall through to visible viewport capture
      }
    }

    const elapsed = Date.now() - lastCaptureAt;
    if (lastCaptureAt > 0 && elapsed < 550) {
      await new Promise((r) => setTimeout(r, 550 - elapsed));
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        lastCaptureAt = Date.now();
        const dataUrl = windowId
          ? await chrome.tabs.captureVisibleTab(windowId, { format, quality })
          : await chrome.tabs.captureVisibleTab({ format, quality });
        const base64 = dataUrl.replace(/^data:image\/(png|jpeg);base64,/, '');
        return { base64, format, size: base64.length };
      } catch (err: unknown) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(msg)) {
          return { ok: false, code: 'CAPTURE_THROTTLED', error: msg };
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 700));
        }
      }
    }

    // Fallback to CDP Page.captureScreenshot (works even when the browser window is minimized)
    try {
      const targetTabId =
        (payload.tabId as number | undefined) ||
        (await resolveDefaultTabId()) ||
        (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
      if (targetTabId) {
        let shotTimer: ReturnType<typeof setTimeout> | null = null;
        const cdpShot = (await Promise.race([
          cdpSession.sendCommand<{ data?: string }>(targetTabId, 'Page.captureScreenshot', {
            format: format === 'jpeg' ? 'jpeg' : 'png',
            ...(format === 'jpeg' ? { quality } : {}),
          }),
          new Promise<null>((resolve) => {
            shotTimer = setTimeout(() => resolve(null), 4000);
          }),
        ]).finally(() => {
          if (shotTimer !== null) clearTimeout(shotTimer);
        })) as { data?: string } | null;
        if (cdpShot?.data) {
          return { base64: cdpShot.data, format, size: cdpShot.data.length };
        }
      }
    } catch {
      // fall through to original error
    }

    throw new Error(`Screenshot capture failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  } finally {
    releaseMutex();
  }
}

async function executeScript(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = (payload.tabId as number | undefined) || (await resolveDefaultTabId());
  const code = String(payload.code || '').trim();
  if (!tabId || !code) throw new Error('tabId and code are required (or a valid target tab must exist)');

  // MV3-safe read-only query handler (arbitrary script evaluation is disabled for Chrome Web Store & CSP compliance)
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (expr: string) => {
      if (expr === 'document.title') return document.title;
      if (expr === 'window.location.href' || expr === 'location.href') return window.location.href;
      if (expr === 'document.readyState') return document.readyState;
      return {
        disabled: true,
        error: 'Arbitrary script evaluation is disabled in MV3 hardened mode. Use structured MCP tools (GET_DOM_SNAPSHOT, GET_PAGE_INFO, CLICK, HOVER, TYPE, SCROLL).',
      };
    },
    args: [code],
  });

  return results[0]?.result;
}

async function getDomSnapshot(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  const includeHtml = Boolean(payload.includeHtml);
  const includeHidden = Boolean(payload.includeHidden);
  const compact = payload.compact !== false;
  const allFrames = Boolean(payload.allFrames);
  const maxElements = Math.min(Math.max(Number(payload.maxElements ?? 150) || 150, 10), 250);

  if (!allFrames) {
    const results = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: extractDomSnapshot,
      args: [includeHtml, includeHidden, compact, maxElements],
    });
    return results[0]?.result;
  }

  let frameResults: Array<{ frameId: number; result?: unknown }> = [];
  try {
    frameResults = (await chrome.scripting.executeScript({
      target: { tabId: target, allFrames: true },
      func: extractDomSnapshot,
      args: [includeHtml, includeHidden, compact, Math.max(40, Math.floor(maxElements / 2))],
    })) as Array<{ frameId: number; result?: unknown }>;
  } catch {
    const fallback = await chrome.scripting.executeScript({
      target: { tabId: target },
      func: extractDomSnapshot,
      args: [includeHtml, includeHidden, compact, maxElements],
    });
    return fallback[0]?.result;
  }

  const mainRes = (frameResults.find((f) => f.frameId === 0)?.result || frameResults[0]?.result || {}) as {
    url?: string;
    title?: string;
    elements?: Array<Record<string, unknown>>;
    headings?: unknown[];
    metaDescription?: string | null;
    language?: string;
    html?: string;
  };
  const mergedElements: Array<Record<string, unknown>> = [];
  const frames: Array<{ frameId: number; url: string; elementCount: number }> = [];

  for (const fr of frameResults) {
    const data = fr.result as { url?: string; elements?: Array<Record<string, unknown>> } | undefined;
    if (!data || !Array.isArray(data.elements)) continue;
    const fUrl = String(data.url || '');
    let shortUrl = fUrl;
    try {
      const u = new URL(fUrl);
      shortUrl = `${u.origin}${u.pathname}`.slice(0, 100);
    } catch {}
    frames.push({ frameId: fr.frameId, url: shortUrl, elementCount: data.elements.length });
    for (const el of data.elements) {
      if (mergedElements.length >= maxElements) break;
      const rawRef = String(el.ref || '');
      mergedElements.push({
        ...el,
        ref: formatFrameRef(fr.frameId, rawRef),
        ...(fr.frameId > 0 ? { frameId: fr.frameId, frameUrl: shortUrl } : {}),
      });
    }
  }

  return {
    ...mainRes,
    elements: mergedElements,
    allFrames: true,
    frameCount: frames.length,
    frames,
  };
}

export interface ElementSnapshot {
  ref: string;
  selector: string;
  tag: string;
  type?: string;
  text?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  role?: string;
  ariaLabel?: string;
  id?: string;
  classes?: string[];
  bounds?: { x: number; y: number; width: number; height: number };
  visible?: boolean;
  interactive?: boolean;
}

// This function runs in the page context
function extractDomSnapshot(
  includeHtml = false,
  includeHidden = false,
  compact = true,
  maxElements = 150
) {
  const elements: ElementSnapshot[] = [];
  const INTERACTIVE_SELECTOR =
    'a, button, input, select, textarea, [contenteditable="true"], [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="tab"], [role="switch"], [role="menuitem"], [onclick], [tabindex]';
  const collected: Element[] = [];
  const collectInteractive = (root: ParentNode, depth = 0) => {
    if (depth > 4 || collected.length >= 400) return;
    root.querySelectorAll(INTERACTIVE_SELECTOR).forEach((el) => {
      if (collected.length < 400) collected.push(el);
    });
    root.querySelectorAll('*').forEach((host) => {
      if (host.shadowRoot && collected.length < 400) {
        collectInteractive(host.shadowRoot, depth + 1);
      }
    });
  };
  collectInteractive(document);
  const interactive = collected;

  let refIndex = 0;
  const maxText = compact ? 120 : 240;
  const maxValue = compact ? 120 : 500;
  interactive.forEach((el) => {
    if (elements.length >= maxElements) return;
    if (
      el.closest(
        'ytd-ad-slot-renderer, ytd-promoted-sparkles-web-renderer, ytd-display-ad-renderer, [data-ad], [aria-label*="Sponsored"]'
      )
    ) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const isVisible =
      rect.width > 0 &&
      rect.height > 0 &&
      cs.display !== 'none' &&
      cs.visibility !== 'hidden';
    if (!includeHidden && !isVisible) {
      return;
    }

    refIndex += 1;
    const ref = `@e${refIndex}`;
    try {
      el.setAttribute('data-drishti-ref', ref);
    } catch {}

    const snap: ElementSnapshot = {
      ref,
      selector: el.id
        ? `#${el.id}`
        : `[data-drishti-ref="${ref}"]`,
      tag: el.tagName.toLowerCase(),
      text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, maxText),
      role: el.getAttribute('role') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      id: el.id || undefined,
      ...(compact
        ? {}
        : {
            classes:
              typeof el.className === 'string' && el.className
                ? el.className.split(' ').filter(Boolean)
                : undefined,
          }),
      bounds: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      visible: isVisible,
      interactive: true,
    };

    if (el instanceof HTMLInputElement) {
      snap.type = el.type;
      snap.placeholder = el.placeholder || undefined;
      if (el.type !== 'password' && el.value) snap.value = el.value.slice(0, maxValue);
    }
    if (el instanceof HTMLAnchorElement) snap.href = el.href;
    const childImg = el.querySelector('img') as HTMLImageElement | null;
    const imgSrc = el instanceof HTMLImageElement ? el.src : childImg?.src || '';
    if (imgSrc && /^(https?:|data:image\/)/i.test(imgSrc)) {
      (snap as unknown as Record<string, unknown>).src = imgSrc.slice(0, 300);
    }
    if (el instanceof HTMLSelectElement && el.value) snap.value = el.value.slice(0, maxValue);
    if (el instanceof HTMLTextAreaElement && el.value && !el.classList.contains('g-recaptcha-response')) {
      snap.value = el.value.slice(0, maxValue);
    }

    elements.push(snap);
  });

  return {
    url: window.location.href,
    title: document.title,
    elements,
    headings: Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
      .slice(0, compact ? 25 : 100)
      .map((h) => ({
        level: h.tagName,
        text: h.textContent?.trim().slice(0, compact ? 140 : 300),
      })),
    metaDescription: document
      .querySelector('meta[name="description"]')
      ?.getAttribute('content'),
    language: document.documentElement.lang,
    ...(includeHtml ? { html: document.documentElement.outerHTML.slice(0, 50000) } : {}),
  };
}

async function getCursorSpeedMs(): Promise<number> {
  const { cursorSpeed } = await chrome.storage.local.get('cursorSpeed');
  if (cursorSpeed === 'fast') return 180;
  if (cursorSpeed === 'demo') return 850;
  return 460;
}

interface ActionResult {
  ok: boolean;
  action: string;
  target?: string;
  rect?: { x: number; y: number; w: number; h: number };
  verified: boolean;
  ms: number;
  timings?: { locateMs: number; cursorMs: number; executeMs: number; verifyMs: number };
  error?: string;
  [key: string]: unknown;
}

function formatHumanLabel(raw: string, maxLen = 28): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = (lastSpace > 4 ? slice.slice(0, lastSpace) : slice).trim();
  return `${cut}…`;
}

async function dispatchShadowCursor(
  tabId: number,
  mode: 'move' | 'hover' | 'click' | 'type' | 'scroll' | 'key' | 'select' | 'drag' | 'navigate' | 'error',
  x: number,
  y: number,
  label: string,
  rect?: { left: number; top: number; width: number; height: number },
  hudText?: string,
  extra?: {
    scrollPct?: number;
    dragTo?: { x: number; y: number };
    typingProgress?: string;
    realRect?: { left: number; top: number; width: number; height: number };
  }
): Promise<void> {
  if (mode !== 'error') {
    const prev = lastReplayCursorByTab.get(tabId);
    lastReplayCursorByTab.set(tabId, {
      fromX: prev?.x ?? Math.max(40, Math.round(x * 0.5)),
      fromY: prev?.y ?? Math.max(40, Math.round(y * 0.5)),
      x,
      y,
      rect: extra?.realRect || rect,
    });
    if (mode === 'click' || mode === 'type' || mode === 'scroll') {
      const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (tabInfo?.active && tabInfo.windowId && /^https?:\/\//i.test(tabInfo.url || '')) {
        try {
          const preUrl = await chrome.tabs.captureVisibleTab(tabInfo.windowId, { format: 'jpeg', quality: 52 });
          preFrameByTab.set(tabId, preUrl);
        } catch {}
      }
    }
  }
  const durationMs = await getCursorSpeedMs();
  const message = {
    type: 'DRISHTI_CURSOR_ACTION',
    payload: { mode, x, y, rect, durationMs, label, hudText, ...(extra || {}) },
  };
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Content script may not be loaded on tabs opened before extension reload — inject and retry once
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      await chrome.tabs.sendMessage(tabId, message);
    } catch {
      // Ignore on restricted pages
    }
  }
}

async function trustedCdpClick(tabId: number, x: number, y: number, doubleClick = false): Promise<boolean> {
  const { trustedCdpMode } = await chrome.storage.local.get('trustedCdpMode');
  if (trustedCdpMode === false) return false;
  const hasPerm = await chrome.permissions.contains({ permissions: ['debugger'] }).catch(() => false);
  if (!hasPerm) return false;

  let timerId: ReturnType<typeof setTimeout> | null = null;
  const runCdp = (async () => {
    await cdpSession.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    });
    const clicks = doubleClick ? [1, 2] : [1];
    for (const clickCount of clicks) {
      await cdpSession.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        clickCount,
      });
      await new Promise((r) => setTimeout(r, 40));
      await cdpSession.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount,
      });
    }
    return true;
  })();

  try {
    const cdpTimeout = new Promise<boolean>((resolve) => {
      timerId = setTimeout(() => resolve(false), 800);
    });
    return await Promise.race([runCdp, cdpTimeout]);
  } catch {
    return false;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

async function hoverElement(payload: Record<string, unknown>): Promise<ActionResult> {
  const startedAt = Date.now();
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  await yieldIfHumanActive();

  const refSelector = payload.ref ? `[data-drishti-ref="${String(payload.ref)}"]` : null;
  const resolvedSelector = (payload.selector as string) || refSelector || '';
  if (!resolvedSelector) throw new Error('Element not found for hover: selector or ref required');

  const locateRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: async (selector: string) => {
      let el: HTMLElement | null = null;
      try {
        el = document.querySelector(selector) as HTMLElement | null;
      } catch {
        el = null;
      }
      if (!el) {
        const hasTextMatch = selector.match(/:has-text\(['"](.+?)['"]\)/i);
        const clean = (hasTextMatch ? hasTextMatch[1] : selector.replace(/[#.[\]="'"]/g, ' '))
          .trim()
          .toLowerCase();
        const candidates = Array.from(
          document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [role="menuitem"]')
        ) as HTMLElement[];
        el =
          candidates.find((c) => {
            const t = (c.textContent || '').trim().toLowerCase();
            const a = (c.getAttribute('aria-label') || '').trim().toLowerCase();
            const p = (c.getAttribute('placeholder') || '').trim().toLowerCase();
            return (clean && t.includes(clean)) || (clean && a.includes(clean)) || (clean && p.includes(clean));
          }) || null;
      }
      if (!el) throw new Error(`Element not found for hover: ${selector}`);

      const initialRect = el.getBoundingClientRect();
      if (initialRect.top < 24 || initialRect.bottom > window.innerHeight - 24) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        await new Promise<void>((resolve) => {
          let lastTop = initialRect.top;
          let stableFrames = 0;
          const started = performance.now();
          const check = () => {
            const r = el!.getBoundingClientRect();
            if (Math.abs(r.top - lastTop) < 0.75) stableFrames++;
            else stableFrames = 0;
            lastTop = r.top;
            if (stableFrames >= 3 || performance.now() - started > 450) resolve();
            else requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        });
      }

      el.setAttribute('data-drishti-pending-hover', '1');
      const rect = el.getBoundingClientRect();
      const labelEl = el.id ? document.querySelector(`label[for="${el.id}"]`) : null;
      const rawLabel =
        (labelEl?.textContent || '') ||
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.textContent ||
        selector;
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        rawLabel: rawLabel.trim(),
      };
    },
    args: [resolvedSelector],
  });

  const coords = locateRes[0]?.result;
  if (!coords) throw new Error(`Element not found for hover: ${resolvedSelector}`);

  const human = formatHumanLabel(coords.rawLabel || resolvedSelector);
  const hud = `HOVER · ${human}`;
  await dispatchShadowCursor(target, 'hover', coords.x, coords.y, hud, coords.rect, hud);

  let verified = false;
  try {
    await cdpSession.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: coords.x,
      y: coords.y,
      button: 'none',
    });
  } catch {
    await chrome.scripting
      .executeScript({
        target: { tabId: target },
        func: (px: number, py: number) => {
          const el =
            (document.querySelector('[data-drishti-pending-hover="1"]') as HTMLElement | null) ||
            (document.elementFromPoint(px, py) as HTMLElement | null);
          if (!el) return;
          for (const evt of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
            const Ctor = evt.startsWith('pointer') ? PointerEvent : MouseEvent;
            el.dispatchEvent(new Ctor(evt, { bubbles: evt !== 'mouseenter' && evt !== 'pointerenter', clientX: px, clientY: py }));
          }
        },
        args: [coords.x, coords.y],
      })
      .catch(() => {});
  }

  await new Promise((r) => setTimeout(r, 120));

  const hoverVerify = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: () => {
      const el = document.querySelector('[data-drishti-pending-hover="1"]') as HTMLElement | null;
      if (!el) return false;
      el.removeAttribute('data-drishti-pending-hover');
      return el.matches(':hover') || Boolean(document.querySelector(':hover'));
    },
  });

  verified = Boolean(hoverVerify[0]?.result);
  if (!verified) {
    return {
      ok: false,
      action: 'hover',
      target: human,
      rect: { x: Math.round(coords.rect.left), y: Math.round(coords.rect.top), w: Math.round(coords.rect.width), h: Math.round(coords.rect.height) },
      verified: false,
      error: 'hover not applied',
      ms: Date.now() - startedAt,
    };
  }

  return {
    ok: true,
    action: 'hover',
    target: human,
    rect: { x: Math.round(coords.rect.left), y: Math.round(coords.rect.top), w: Math.round(coords.rect.width), h: Math.round(coords.rect.height) },
    verified: true,
    hovered: true,
    ms: Date.now() - startedAt,
  } as ActionResult & { hovered: boolean };
}

async function clickElement(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  if (typeof payload.backendNodeId === 'number') {
    const t0 = Date.now();
    await yieldIfHumanActive();
    await cdpSession.sendCommand(target, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: payload.backendNodeId }).catch(() => {});
    const box = (await cdpSession.sendCommand(target, 'DOM.getBoxModel', { backendNodeId: payload.backendNodeId })) as {
      model?: { content?: number[] };
    };
    const pts = box?.model?.content;
    if (!pts || pts.length < 8) {
      throw new Error(`backendNodeId ${payload.backendNodeId} has no visible box model`);
    }
    const cx = Math.round((pts[0] + pts[4]) / 2);
    const cy = Math.round((pts[1] + pts[5]) / 2);
    const okCdp = await trustedCdpClick(target, cx, cy, Boolean(payload.doubleClick));
    return {
      ok: okCdp,
      action: payload.doubleClick ? 'double_click' : 'click',
      target: `ax:${payload.backendNodeId}`,
      diff: 'summary',
      verified: okCdp,
      ms: Date.now() - t0,
    };
  }

  let hostname = '';
  try {
    const tab = await chrome.tabs.get(target);
    if (tab?.url) hostname = new URL(tab.url).hostname;
  } catch {}
  const parsedRef = parseFrameRef(payload.ref, payload.frameId);
  const refSelector = parsedRef.refSelector || null;
  const scriptTarget = buildScriptTarget(target, parsedRef.frameId);
  const resolvedInputSelector = refSelector || (payload.selector as string) || null;
  const cachedSelector =
    !refSelector && typeof payload.cachedSelector === 'string' && payload.cachedSelector.trim()
      ? payload.cachedSelector.trim()
      : null;
  const learnedSel =
    (await lookupLearnedSelector(hostname, resolvedInputSelector)) ||
    (cachedSelector && cachedSelector !== resolvedInputSelector ? cachedSelector : null);

  await yieldIfHumanActive();

  // Arm MAIN-world blob: download interceptor for 10s so AI-triggered blob downloads bypass OS Save As dialogs
  await armBlobInterceptor(target);

  const runLocate = () =>
    chrome.scripting.executeScript({
      target: scriptTarget,
      func: async (
        selector: string | null,
        x: number | null,
        y: number | null,
        learnedSelector: string | null
      ) => {
      async function waitScrollSettle(element: HTMLElement) {
        const r0 = element.getBoundingClientRect();
        if (r0.top >= 24 && r0.bottom <= window.innerHeight - 24) return;
        element.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(fallback);
            resolve();
          };
          const fallback = setTimeout(done, 150);
          let lastTop = r0.top;
          let stable = 0;
          const started = performance.now();
          const tick = () => {
            if (settled) return;
            const r = element.getBoundingClientRect();
            if (Math.abs(r.top - lastTop) < 0.75) stable++;
            else stable = 0;
            lastTop = r.top;
            if (stable >= 2 || performance.now() - started > 150) done();
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      }

      let el: HTMLElement | null = null;
      let usedLearned = false;
      let selfHealed = false;
      let resolvedSelector: string | null = null;

      if (selector) {
        try {
          el = document.querySelector(selector) as HTMLElement | null;
        } catch {
          el = null;
        }
        if (!el && selector.includes(',')) {
          for (const part of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
            if (/:has-text\(/i.test(part)) continue;
            try {
              const found = document.querySelector(part) as HTMLElement | null;
              if (found) {
                el = found;
                break;
              }
            } catch {
              // ignore invalid CSS sub-selector
            }
          }
        }
        if (!el && learnedSelector) {
          try {
            el = document.querySelector(learnedSelector) as HTMLElement | null;
          } catch {
            el = null;
          }
          if (el) usedLearned = true;
        }
        if (!el) {
          const hasTextMatch = selector.match(/:has-text\(['"](.+?)['"]\)/i);
          const cleanText = (hasTextMatch ? hasTextMatch[1] : selector.replace(/[#.[\]="'"]/g, ' '))
            .trim()
            .toLowerCase();
          const candidates = [
            ...Array.from(document.querySelectorAll('a, button, input, [role="button"], [role="link"], [role="menuitem"]')),
            ...Array.from(document.querySelectorAll('span, h1, h2, h3, h4')),
          ] as HTMLElement[];
          for (const cand of candidates) {
            const textMatch = (cand.textContent || '').trim().toLowerCase();
            const ariaMatch = (cand.getAttribute('aria-label') || '').trim().toLowerCase();
            const titleMatch = (cand.getAttribute('title') || '').trim().toLowerCase();
            if (
              (cleanText && textMatch.includes(cleanText)) ||
              (cleanText && ariaMatch.includes(cleanText)) ||
              (cleanText && titleMatch.includes(cleanText))
            ) {
              el = cand;
              selfHealed = true;
              const aria = cand.getAttribute('aria-label');
              resolvedSelector = cand.id
                ? `#${cand.id}`
                : aria
                ? `[aria-label="${aria.replace(/"/g, '\\"')}"]`
                : null;
              break;
            }
          }
        }
        if (!el) throw new Error(`Element not found: ${selector}`);
      } else if (x !== null && y !== null) {
        el = document.elementFromPoint(x, y) as HTMLElement | null;
        if (!el) throw new Error(`No element at (${x},${y})`);
      } else {
        throw new Error('selector or coordinates required');
      }

      await waitScrollSettle(el);
      const rect = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      if (rect.width < 1 || rect.height < 1 || cs.visibility === 'hidden' || cs.display === 'none') {
        throw new Error(`Element matched "${selector || 'target'}" is not visible (0x0)`);
      }
      const cx0 = Math.round(rect.left + rect.width / 2);
      const cy0 = Math.round(rect.top + rect.height / 2);
      const hitEl = document.elementFromPoint(cx0, cy0);
      const coveredByOverlay = Boolean(hitEl && hitEl !== el && !el.contains(hitEl) && !hitEl.contains(el));

      // G3: Resolve human label (never fall back to CSS selector)
      const resolveLabel = (node: HTMLElement): string => {
        if (node instanceof HTMLSelectElement) {
          const selText = node.options[node.selectedIndex]?.textContent?.trim();
          if (selText) return selText;
        }
        if (node.id) {
          const forLabel = document.querySelector(`label[for="${CSS.escape(node.id)}"]`)?.textContent?.trim();
          if (forLabel) return forLabel;
        }
        const closestLabel = node.closest('label');
        if (closestLabel) {
          const isTextLike =
            node instanceof HTMLTextAreaElement ||
            (node instanceof HTMLInputElement &&
              /^(text|search|email|url|tel|number|password)$/i.test(node.type || 'text'));
          const clone = closestLabel.cloneNode(true) as HTMLElement;
          clone.querySelectorAll('input, select, textarea, button').forEach((ctrl) => ctrl.remove());
          let txt = (clone.textContent || '').replace(/\s+/g, ' ').trim();
          if (isTextLike && 'value' in node) {
            const ownVal = String((node as HTMLInputElement).value || '');
            if (ownVal) txt = txt.replace(ownVal, '').replace(/\s+/g, ' ').trim();
          }
          if (txt) return txt;
        }
        const aria = node.getAttribute('aria-label')?.trim();
        if (aria) return aria;
        const labelledBy = node.getAttribute('aria-labelledby');
        if (labelledBy) {
          const refTxt = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || '')
            .filter(Boolean)
            .join(' ')
            .trim();
          if (refTxt) return refTxt;
        }
        const ph = node.getAttribute('placeholder')?.trim();
        if (ph) return ph;
        const title = node.getAttribute('title')?.trim();
        if (title) return title;
        const selfTxt = !(node instanceof HTMLSelectElement) ? (node.textContent || '').replace(/\s+/g, ' ').trim() : '';
        if (selfTxt) return selfTxt;
        const parentRow = node.parentElement;
        if (parentRow) {
          const sibTxt = Array.from(parentRow.childNodes)
            .filter((n) => n !== node)
            .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .join(' ')
            .slice(0, 60)
            .trim();
          if (sibTxt) return sibTxt;
        }
        if (node instanceof HTMLInputElement) {
          if (node.type === 'checkbox') return 'checkbox';
          if (node.type === 'radio') return 'radio';
          return 'field';
        }
        if (node.tagName === 'OPTION') return 'option';
        if (node.tagName === 'TEXTAREA' || node.tagName === 'SELECT') return 'field';
        return 'button';
      };

      const rawLabel = resolveLabel(el);

      // G7: For small targets (<24px), expand visual box to label/parent row (<=44px) while keeping real click centre
      let visualRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      if (rect.width < 24 || rect.height < 24) {
        const container = (el.closest('label') || el.parentElement) as HTMLElement | null;
        if (container) {
          const cr = container.getBoundingClientRect();
          if (cr.height > 0 && cr.height <= 44 && cr.width >= rect.width) {
            visualRect = { left: cr.left, top: cr.top, width: cr.width, height: cr.height };
          }
        }
      }

      el.setAttribute('data-drishti-pending-click', '1');
      return {
        x: x !== null && !selector ? x : Math.round(rect.left + rect.width / 2),
        y: y !== null && !selector ? y : Math.round(rect.top + rect.height / 2),
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        visualRect,
        usedLearned,
        selfHealed,
        resolvedSelector,
        matchedText: rawLabel,
        coveredByOverlay,
      };
    },
    args: [
      resolvedInputSelector,
      (payload.x as number) ?? null,
      (payload.y as number) ?? null,
      learnedSel,
    ],
  });

  let locateRes;
  try {
    locateRes = await runLocate();
  } catch (firstErr) {
    const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    if (/element not found/i.test(msg) && resolvedInputSelector) {
      broadcastAction('Selector stale — retrying with fresh snapshot', 'RETRY', 'pending');
      await getDomSnapshot({ tabId: target }).catch(() => {});
      locateRes = await runLocate();
    } else {
      throw firstErr;
    }
  }

  const clickStartedAt = Date.now();
  const locateMs = 0;
  const clickCount = typeof payload.count === 'number' ? payload.count : Number(payload.count);
  const isDoubleClick = Boolean(payload.doubleClick || clickCount >= 2);
  const prep = locateRes[0]?.result as {
    x: number;
    y: number;
    rect: { left: number; top: number; width: number; height: number };
    visualRect: { left: number; top: number; width: number; height: number };
    usedLearned: boolean;
    selfHealed: boolean;
    resolvedSelector: string | null;
    matchedText: string;
  };

  if (!prep) {
    throw new Error(`Element not found: ${resolvedInputSelector || `(${payload.x},${payload.y})`}`);
  }

  const humanTarget = formatHumanLabel(prep.matchedText || 'button', 28);
  const clickHud = isDoubleClick ? `DBLCLICK · ${humanTarget}` : /copy/i.test(humanTarget) ? `COPY · ${humanTarget}` : `CLICK · ${humanTarget}`;
  const cursorT0 = Date.now();
  await dispatchShadowCursor(target, 'click', prep.x, prep.y, clickHud, prep.visualRect, clickHud, {
    realRect: prep.rect,
  });
  const cursorMs = Date.now() - cursorT0;

  const preUrl = (await chrome.tabs.get(target).catch(() => null))?.url || '';
  const waitForSelector = typeof payload.waitForSelector === 'string' ? payload.waitForSelector : null;
  const waitForUrlChange = Boolean(payload.waitForUrlChange);

  let navSawLoading = false;
  let navCompleted = false;
  let navObservedUrl = '';
  const onClickTabUpdated = (updatedId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
    if (updatedId !== target) return;
    if (changeInfo.status === 'loading') {
      navSawLoading = true;
    }
    if (changeInfo.status === 'complete' && navSawLoading) {
      navCompleted = true;
      navObservedUrl = tab.url || changeInfo.url || navObservedUrl;
    }
  };
  chrome.tabs.onUpdated.addListener(onClickTabUpdated);

  let clickRes: Array<{ result?: { verified?: boolean; isNavLink?: boolean } }> = [];
  let postUrl = preUrl;
  try {
    const cdpOk = (prep as { coveredByOverlay?: boolean }).coveredByOverlay
      ? false
      : await trustedCdpClick(target, prep.x, prep.y, isDoubleClick);

    try {
      clickRes = await chrome.scripting.executeScript({
        target: { tabId: target },
        func: async (selector: string | null, x: number | null, y: number | null, alreadyCdpClicked: boolean, dbl: boolean) => {
          const el =
            (document.querySelector('[data-drishti-pending-click="1"]') as HTMLElement | null) ||
            (selector ? (document.querySelector(selector) as HTMLElement | null) : null) ||
            (x !== null && y !== null ? (document.elementFromPoint(x, y) as HTMLElement | null) : null);
          const prevExpanded = el?.getAttribute('aria-expanded');
          const prevChecked = el instanceof HTMLInputElement ? el.checked : null;
          const prevBodyLen = document.body?.innerText?.length || 0;

          const isNavLink = Boolean(
            el && (el.tagName === 'A' && el.getAttribute('href') && !el.getAttribute('href')!.startsWith('#')) ||
            el?.closest('a[href]:not([href^="#"])')
          );

          if (el) {
            el.removeAttribute('data-drishti-pending-click');
            if (!alreadyCdpClicked) {
              if (dbl) {
                el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
              } else {
                el.click();
              }
            }
          }

          await new Promise((r) => setTimeout(r, 80));
          const changed =
            !el ||
            !el.isConnected ||
            el.getAttribute('aria-expanded') !== prevExpanded ||
            (el instanceof HTMLInputElement && el.checked !== prevChecked) ||
            (document.body?.innerText?.length || 0) !== prevBodyLen;
          return { verified: Boolean(el) || changed, isNavLink };
        },
        args: [resolvedInputSelector, (payload.x as number) ?? null, (payload.y as number) ?? null, cdpOk, isDoubleClick],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/frame.*(removed|not found)|no frame|navigat/i.test(message)) {
        // The trusted CDP click started a navigation and tore down the old frame
        // before the in-page verification script could run. Treat it as a
        // navigation-triggering click and let the wait loop confirm the new URL.
        clickRes = [{ result: { verified: true, isNavLink: true } }];
      } else {
        throw err;
      }
    }

    if (prep.selfHealed && prep.resolvedSelector && hostname && payload.selector) {
      await recordLearnedSelector(hostname, String(payload.selector), String(prep.resolvedSelector));
    }

    const triggeredNav = Boolean(clickRes[0]?.result?.isNavLink);
    postUrl = (await chrome.tabs.get(target).catch(() => null))?.url || preUrl;

    if (waitForUrlChange || waitForSelector || triggeredNav) {
      const waitDeadline = Date.now() + 4500;
      while (Date.now() < waitDeadline) {
        const tabState = await chrome.tabs.get(target).catch(() => null);
        postUrl = navObservedUrl || tabState?.url || postUrl;
        const urlOk = !waitForUrlChange || (postUrl !== preUrl && (navCompleted || tabState?.status === 'complete'));
        const ready =
          (navCompleted || tabState?.status === 'complete') &&
          (await chrome.scripting
            .executeScript({
              target: { tabId: target },
              func: (sel: string | null) =>
                document.readyState === 'complete' && (!sel || Boolean(document.querySelector(sel))),
              args: [waitForSelector],
            })
            .then((r) => Boolean(r[0]?.result))
            .catch(() => false));
        if (ready && urlOk) {
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  } finally {
    chrome.tabs.onUpdated.removeListener(onClickTabUpdated);
  }

  const verified =
    (Boolean(clickRes[0]?.result?.verified) || postUrl !== preUrl) &&
    (!waitForUrlChange || postUrl !== preUrl);
  const totalMs = Date.now() - clickStartedAt;
  const includeDetails = Boolean(payload.includeDetails || payload.verbose);

  return {
    ok: true,
    action: isDoubleClick ? 'double_click' : 'click',
    target: humanTarget,
    diff: 'summary',
    ...(postUrl !== preUrl ? { url: postUrl } : {}),
    ...(includeDetails
      ? {
          rect: {
            x: Math.round(prep.rect.left),
            y: Math.round(prep.rect.top),
            w: Math.round(prep.rect.width),
            h: Math.round(prep.rect.height),
          },
          timings: { locateMs, cursorMs, executeMs: Math.max(0, totalMs - cursorMs), verifyMs: 0 },
        }
      : {}),
    verified,
    ms: totalMs,
  };
}

async function typeText(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  await yieldIfHumanActive();

  // Arm MAIN-world blob: download interceptor for 10s so AI-triggered blob downloads bypass OS Save As dialogs
  await armBlobInterceptor(target);

  const typeStartedAt = Date.now();
  const parsedTypeRef = parseFrameRef(payload.ref, payload.frameId);
  const typeScriptTarget = buildScriptTarget(target, parsedTypeRef.frameId);
  const resolvedTypeSelector =
    (payload.selector as string) || parsedTypeRef.refSelector || null;
  const textToType = String(payload.text ?? '');
  const clearFirst = Boolean(payload.clearFirst ?? payload.clear);
  const simulateKeys = Boolean(payload.simulateKeys);
  const instantType = !simulateKeys && (Boolean(payload.instant) || textToType.length <= 60);

  const prepTypeRes = await chrome.scripting.executeScript({
    target: typeScriptTarget,
    func: async (selector: string | null, text: string) => {
      let el: HTMLInputElement | HTMLTextAreaElement | null = null;
      if (selector) {
        try {
          el = document.querySelector(selector) as HTMLInputElement | null;
        } catch {
          el = null;
        }
        if (!el) {
          const hasTextMatch = selector.match(/:has-text\(['"](.+?)['"]\)/i);
          const clean = (hasTextMatch ? hasTextMatch[1] : selector.replace(/[#.[\]="'"]/g, ' '))
            .trim()
            .toLowerCase();
          const inputs = Array.from(
            document.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable="true"], [role="textbox"]')
          ) as HTMLElement[];
          for (const input of inputs) {
            const p = (input.getAttribute('placeholder') || '').toLowerCase();
            const n = (input.getAttribute('name') || '').toLowerCase();
            const a = (input.getAttribute('aria-label') || '').toLowerCase();
            if (p.includes(clean) || n.includes(clean) || a.includes(clean)) {
              el = input as HTMLInputElement;
              break;
            }
          }
          if (!el && inputs.length > 0) el = inputs[0] as HTMLInputElement;
        }
      } else {
        el = document.activeElement as HTMLInputElement;
      }
      if (!el) throw new Error('No target element for typing');
      if (el instanceof HTMLInputElement && el.type === 'password') {
        throw new Error('Cannot type into password fields via automation');
      }

      const r0 = el.getBoundingClientRect();
      if (r0.top < 24 || r0.bottom > window.innerHeight - 24) {
        el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      }

      el.setAttribute('data-drishti-pending-type', '1');
      const rect = el.getBoundingClientRect();
      const labelEl = el.id ? document.querySelector(`label[for="${el.id}"]`) : null;
      const rawField =
        (labelEl?.textContent || '') ||
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('name') ||
        'field';
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        rawField: rawField.trim(),
        charCount: text.length,
      };
    },
    args: [resolvedTypeSelector, textToType],
  });

  const typePrep = prepTypeRes[0]?.result as
    | { x: number; y: number; rect: { left: number; top: number; width: number; height: number }; rawField: string; charCount: number }
    | undefined;
  const humanField = formatHumanLabel(typePrep?.rawField || 'field', 28);
  const baseTypeLabel = `TYPE · ${humanField}`;
  if (typePrep) {
    // G5: dispatch without awaiting so typing + 0/n counter start immediately
    dispatchShadowCursor(target, 'type', typePrep.x, typePrep.y, baseTypeLabel, typePrep.rect, baseTypeLabel, {
      typingProgress: instantType ? `${baseTypeLabel} · done ${typePrep.charCount}/${typePrep.charCount}` : `${baseTypeLabel} · 0/${typePrep.charCount}`,
    }).catch(() => {});
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: async (selector: string | null, text: string, clearFirst: boolean, instant: boolean, baseLabel: string) => {
      const el =
        (document.querySelector('[data-drishti-pending-type="1"]') as HTMLInputElement | HTMLTextAreaElement | null) ||
        (selector ? (document.querySelector(selector) as HTMLInputElement | null) : (document.activeElement as HTMLInputElement | null));
      if (!el) throw new Error('No target element for typing');
      el.removeAttribute('data-drishti-pending-type');
      if (el instanceof HTMLInputElement && el.type === 'password') {
        throw new Error('Cannot type into password fields via automation');
      }

      el.focus();

      const emitProgress = (done: number, finished = false) => {
        try {
          const textStr = finished
            ? `${baseLabel} · done ${done}/${text.length}`
            : `${baseLabel} · ${done}/${text.length}`;
          window.dispatchEvent(
            new CustomEvent('drishti:typing-progress', { detail: { text: textStr, baseLabel } })
          );
        } catch {}
      };
      emitProgress(0, false);

      // Handle contenteditable / Slate / ProseMirror / TipTap rich-text editors
      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
        if (clearFirst) {
          document.execCommand('selectAll', false);
          document.execCommand('delete', false);
        }
        document.execCommand('insertText', false, text);
        el.dispatchEvent(new InputEvent('input', { data: text, bubbles: true, inputType: 'insertText' }));
        emitProgress(text.length, true);
        return { verified: true, animated: false, chars: text.length };
      }

      const setNativeValue = (element: HTMLInputElement | HTMLTextAreaElement, val: string) => {
        const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor?.set) {
          descriptor.set.call(element, val);
        } else {
          element.value = val;
        }
      };

      if (clearFirst && 'value' in el) {
        setNativeValue(el, '');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      }

      let currentVal = 'value' in el ? el.value : '';
      const useInstant = instant === true;
      if (useInstant && 'value' in el) {
        const nextVal = currentVal + text;
        setNativeValue(el, nextVal);
        el.dispatchEvent(new InputEvent('input', { data: text, bubbles: true, inputType: 'insertText' }));
        emitProgress(text.length, true);
      } else if (text.length <= 60) {
        const charDelay = 35;
        let typedCount = 0;
        for (const char of text) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keypress', { key: char, bubbles: true }));
          if ('value' in el) {
            currentVal += char;
            setNativeValue(el, currentVal);
          }
          el.dispatchEvent(new InputEvent('input', { data: char, bubbles: true, inputType: 'insertText' }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: char, bubbles: true }));
          typedCount += 1;
          if (typedCount % 3 === 0 || typedCount === text.length) {
            emitProgress(typedCount, typedCount === text.length);
          }
          await new Promise((r) => setTimeout(r, charDelay));
        }
      } else {
        const chunkSize = 11;
        const numChunks = Math.ceil(text.length / chunkSize);
        const delayPerChar = Math.max(18, Math.min(45, Math.round(4000 / text.length)));
        const chunkDelay = Math.min(120, Math.max(40, Math.floor(Math.min(4000, text.length * delayPerChar) / numChunks)));
        let typedCount = 0;
        for (let i = 0; i < text.length; i += chunkSize) {
          const chunk = text.slice(i, i + chunkSize);
          el.dispatchEvent(new KeyboardEvent('keydown', { key: chunk[0], bubbles: true }));
          if ('value' in el) {
            currentVal += chunk;
            setNativeValue(el, currentVal);
          }
          el.dispatchEvent(new InputEvent('input', { data: chunk, bubbles: true, inputType: 'insertText' }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: chunk[chunk.length - 1], bubbles: true }));
          typedCount = Math.min(text.length, i + chunk.length);
          emitProgress(typedCount, typedCount === text.length);
          if (typedCount < text.length) {
            await new Promise((r) => setTimeout(r, chunkDelay));
          }
        }
      }

      el.dispatchEvent(new Event('change', { bubbles: true }));
      const finalVal = 'value' in el ? el.value : (el as HTMLElement).textContent || '';
      return {
        verified: text.length === 0 || finalVal.includes(text.slice(0, 20)),
        animated: !useInstant,
        chars: text.length,
      };
    },
    args: [
      resolvedTypeSelector,
      textToType,
      clearFirst,
      instantType,
      baseTypeLabel,
    ],
  });

  const typeRes = results[0]?.result;
  if (payload.pressEnter === true) {
    await pressKey({ tabId: target, key: 'Enter' }).catch(() => {});
  }
  const durationMs = Date.now() - typeStartedAt;
  const includeDetails = Boolean(payload.includeDetails || payload.verbose);
  return {
    ok: true,
    action: 'type',
    target: humanField,
    diff: 'summary',
    ...(includeDetails && typePrep
      ? {
          rect: {
            x: Math.round(typePrep.rect.left),
            y: Math.round(typePrep.rect.top),
            w: Math.round(typePrep.rect.width),
            h: Math.round(typePrep.rect.height),
          },
          timings: { locateMs: 0, cursorMs: 0, executeMs: durationMs, verifyMs: 0 },
        }
      : {}),
    verified: Boolean(typeRes?.verified),
    animated: Boolean(typeRes?.animated ?? !instantType),
    chars: typeRes?.chars ?? textToType.length,
    ms: durationMs,
  };
}

async function scrollPage(payload: Record<string, unknown>): Promise<ActionResult> {
  const startedAt = Date.now();
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  const direction = (payload.direction as string) || 'down';
  const amount = (payload.amount as number) || 300;
  const tabInfo = await chrome.tabs.get(target).catch(() => null);
  const isPdfUrl = /\.pdf([?#].*)?$/i.test(String(tabInfo?.url || ''));

  let scrollRes: { prevY?: number; newY?: number; scrollPct?: number; verified?: boolean } | undefined;
  if (!isPdfUrl) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: target },
        func: async (dir: string, amt: number) => {
          const prevX = window.scrollX;
          const prevY = window.scrollY;
          const scrollMap: Record<string, [number, number]> = {
            down: [0, amt],
            up: [0, -amt],
            right: [amt, 0],
            left: [-amt, 0],
          };
          const [x, y] = scrollMap[dir] || [0, amt];
          window.scrollBy({ left: x, top: y, behavior: 'auto' });
          // If window didn't scroll, try the largest scrollable container (SPAs like Gmail/Notion/Docs)
          if (window.scrollY === prevY && window.scrollX === prevX) {
            const scrollables = Array.from(document.querySelectorAll('main, [role="main"], div, section'))
              .filter((el) => {
                const cs = window.getComputedStyle(el);
                return (
                  (cs.overflowY === 'auto' || cs.overflowY === 'scroll') &&
                  el.scrollHeight > el.clientHeight + 20 &&
                  el.clientHeight > 120
                );
              })
              .sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth);
            if (scrollables[0]) {
              scrollables[0].scrollBy({ left: x, top: y, behavior: 'auto' });
            }
          }
          await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(fallback);
              resolve();
            };
            const fallback = setTimeout(done, 120);
            let lastY = window.scrollY;
            let stable = 0;
            let frames = 0;
            const step = () => {
              if (settled) return;
              frames++;
              if (Math.abs(window.scrollY - lastY) < 0.5) stable++;
              else stable = 0;
              lastY = window.scrollY;
              if (stable >= 2 || frames >= 10) done();
              else requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          });
          const newX = window.scrollX;
          const newY = window.scrollY;
          const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
          const scrollPct = Math.round((newY / maxScroll) * 100);
          const verified = Math.abs(newY - prevY) > 0 || Math.abs(newX - prevX) > 0 || maxScroll <= 1;
          return { prevY, newY, scrollPct, verified };
        },
        args: [direction, amount],
      });
      scrollRes = results[0]?.result;
    } catch {
      scrollRes = undefined;
    }
  }

  // Fallback to CDP hardware mouseWheel for PDF viewers, iframes, and restricted/custom containers
  if (isPdfUrl || !scrollRes || !scrollRes.verified) {
    const deltaMap: Record<string, [number, number]> = {
      down: [0, amount],
      up: [0, -amount],
      right: [amount, 0],
      left: [-amount, 0],
    };
    const [deltaX, deltaY] = deltaMap[direction] || [0, amount];
    await cdpSession
      .sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.round((tabInfo?.width || 1000) / 2),
        y: Math.round((tabInfo?.height || 700) / 2),
        deltaX,
        deltaY,
      })
      .catch(() => {});
    scrollRes = {
      prevY: scrollRes?.prevY ?? 0,
      newY: (scrollRes?.prevY ?? 0) + deltaY,
      scrollPct: scrollRes?.scrollPct ?? 0,
      verified: true,
    };
  }
  const pct = scrollRes?.scrollPct ?? 0;
  const cursorT0 = Date.now();
  await dispatchShadowCursor(target, 'scroll', 0, 0, `SCROLL ${pct}%`, undefined, `SCROLL ${pct}%`, {
    scrollPct: pct,
  });
  const cursorMs = Date.now() - cursorT0;
  const totalMs = Date.now() - startedAt;

  const includeDetails = Boolean(payload.includeDetails || payload.verbose);
  return {
    ok: true,
    action: 'scroll',
    target: `${direction} ${amount}px`,
    diff: 'summary',
    scrollY: scrollRes?.newY ?? 0,
    verified: Boolean(scrollRes?.verified),
    ms: totalMs,
    ...(includeDetails
      ? {
          timings: { locateMs: 0, cursorMs, executeMs: Math.max(0, totalMs - cursorMs), verifyMs: 0 },
          details: {
            prevY: scrollRes?.prevY ?? 0,
            newY: scrollRes?.newY ?? 0,
            scrollPct: pct,
          },
        }
      : {}),
  };
}

async function printPdf(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const paper = String(payload.format || 'A4').toUpperCase();
  const res = (await cdpSession.sendCommand<{ data?: string }>(target, 'Page.printToPDF', {
    printBackground: payload.printBackground !== false,
    landscape: Boolean(payload.landscape),
    paperWidth: paper === 'LETTER' ? 8.5 : 8.27,
    paperHeight: paper === 'LETTER' ? 11 : 11.69,
  })) as { data?: string };
  if (!res?.data) throw new Error('Page.printToPDF returned empty data');
  return { base64: res.data, format: paper, size: res.data.length };
}

async function pressKey(payload: Record<string, unknown>): Promise<ActionResult> {
  const startedAt = Date.now();
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  const keyName = String(payload.key || 'Enter');
  const modifiers = (payload.modifiers as string[]) || [];
  const capMods = modifiers.map((m) => m.charAt(0).toUpperCase() + m.slice(1).toLowerCase());
  const combo = capMods.length > 0 ? `${capMods.join('+')}+${keyName}` : keyName;
  const label = `KEY · ${combo}`;

  const activeRectRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: async () => {
      const el = document.activeElement as HTMLElement | null;
      if (el && el !== document.body && el !== document.documentElement) {
        const r0 = el.getBoundingClientRect();
        if (r0.top < 8 || r0.bottom > window.innerHeight - 8) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
          await new Promise<void>((resolve) => {
            let lastTop = r0.top;
            let stable = 0;
            const started = performance.now();
            const tick = () => {
              const r = el.getBoundingClientRect();
              if (Math.abs(r.top - lastTop) < 0.75) stable++;
              else stable = 0;
              lastTop = r.top;
              if (stable >= 3 || performance.now() - started > 450) resolve();
              else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
        }
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          return {
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
            rect: { left: r.left, top: r.top, width: r.width, height: r.height },
            hasTarget: true,
          };
        }
      }
      const cx = Math.round(window.innerWidth / 2);
      const cy = Math.round(window.innerHeight / 2);
      return { x: cx, y: cy, rect: { left: cx - 24, top: cy - 16, width: 48, height: 32 }, hasTarget: false };
    },
  });

  const activeCoords = activeRectRes[0]?.result;
  const keyLabel = activeCoords?.hasTarget ? label : `${label} (no target)`;
  if (activeCoords) {
    await dispatchShadowCursor(target, 'key', activeCoords.x, activeCoords.y, keyLabel, activeCoords.rect, keyLabel);
  }

  const normMods = modifiers.map((m) => m.toLowerCase());
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (key: string, mods: string[]) => {
      const keyCodeMap: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Space: 32 };
      const codeVal = keyCodeMap[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
      const ctrlKey = mods.includes('ctrl') || mods.includes('control');
      const shiftKey = mods.includes('shift');
      const altKey = mods.includes('alt');
      const metaKey = mods.includes('meta');
      const eventInit: KeyboardEventInit = {
        key,
        code: key === ' ' ? 'Space' : key.length === 1 ? `Key${key.toUpperCase()}` : key,
        keyCode: codeVal,
        which: codeVal,
        bubbles: true,
        cancelable: true,
        ctrlKey,
        shiftKey,
        altKey,
        metaKey,
      };
      const activeEl = document.activeElement as HTMLElement | null;
      activeEl?.dispatchEvent(new KeyboardEvent('keydown', eventInit));
      if (ctrlKey && key.toLowerCase() === 'a') {
        if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) {
          activeEl.select();
        } else {
          document.execCommand?.('selectAll');
        }
      }
      activeEl?.dispatchEvent(new KeyboardEvent('keyup', eventInit));

      if (key === 'Enter' && !shiftKey) {
        const form = activeEl?.closest('form');
        if (form) form.requestSubmit();
      }

      return { pressed: key, modifiers: mods };
    },
    args: [keyName, normMods],
  });

  return {
    ok: true,
    action: 'key',
    target: combo,
    ...(activeCoords
      ? {
          rect: {
            x: Math.round(activeCoords.rect.left),
            y: Math.round(activeCoords.rect.top),
            w: Math.round(activeCoords.rect.width),
            h: Math.round(activeCoords.rect.height),
          },
        }
      : {}),
    verified: Boolean(results[0]?.result?.pressed),
    ms: Date.now() - startedAt,
  };
}

async function getPageInfo(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: () => {
      return {
        url: window.location.href,
        title: document.title,
        metaDescription: document
          .querySelector('meta[name="description"]')
          ?.getAttribute('content'),
        canonical: document
          .querySelector('link[rel="canonical"]')
          ?.getAttribute('href'),
        language: document.documentElement.lang,
        linksCount: document.querySelectorAll('a[href]').length,
        imagesCount: document.querySelectorAll('img').length,
        formsCount: document.querySelectorAll('form').length,
        headings: {
          h1: Array.from(document.querySelectorAll('h1'))
            .map(h => h.textContent?.trim())
            .filter(Boolean)
            .slice(0, 5),
          h2: Array.from(document.querySelectorAll('h2'))
            .map(h => h.textContent?.trim())
            .filter(Boolean)
            .slice(0, 10),
        },
        bodyText: document.body.innerText.slice(0, 3000),
      };
    },
    args: [],
  });

  return results[0]?.result;
}

let lastHumanActivityAt = 0;

async function yieldIfHumanActive(): Promise<void> {
  const { cursorSpeed } = await chrome.storage.local.get('cursorSpeed');
  if (cursorSpeed === 'fast') return;
  const since = Date.now() - lastHumanActivityAt;
  if (lastHumanActivityAt > 0 && since < 2000) {
    broadcastAction('Human takeover detected — AI yielding briefly', 'TAKEOVER', 'pending');
    await new Promise((r) => setTimeout(r, 400));
  }
}

async function attachDevTelemetry(tabId?: number): Promise<{ attached: boolean; tabId?: number }> {
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) return { attached: false };

  const tab = await chrome.tabs.get(target).catch(() => null);
  if (!tab?.url || !/^https?:/i.test(tab.url)) {
    return { attached: false, tabId: target };
  }
  try {
    await checkDomainPolicy(tab.url);
  } catch {
    return { attached: false, tabId: target };
  }

  await chrome.scripting.executeScript({
    target: { tabId: target },
    world: 'MAIN',
    func: () => {
      const w = window as unknown as { __drishtiTelemetryHooked?: boolean };
      if (w.__drishtiTelemetryHooked) return;
      w.__drishtiTelemetryHooked = true;

      const emit = (payload: Record<string, unknown>) => {
        try {
          window.postMessage({ source: 'DRISHTI_DEV_TELEMETRY', payload }, '*');
        } catch {}
      };

      const origErr = console.error.bind(console);
      console.error = (...args: unknown[]) => {
        origErr(...args);
        emit({
          kind: 'console',
          level: 'error',
          message: args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' '),
          url: window.location.href,
          timestamp: Date.now(),
        });
      };

      window.addEventListener('error', (ev) => {
        emit({
          kind: 'console',
          level: 'error',
          message: ev.message || 'Uncaught window error',
          url: ev.filename || window.location.href,
          timestamp: Date.now(),
        });
      });

      window.addEventListener('unhandledrejection', (ev) => {
        emit({
          kind: 'console',
          level: 'error',
          message: `UnhandledRejection: ${String(ev.reason)}`,
          url: window.location.href,
          timestamp: Date.now(),
        });
      });

      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method || (input instanceof Request ? input.method : 'GET');
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        try {
          const res = await origFetch(input, init);
          if (res.status >= 400) {
            emit({
              kind: 'network',
              method,
              url: reqUrl,
              status: res.status,
              message: `HTTP ${res.status} ${res.statusText || ''}`.trim(),
              timestamp: Date.now(),
            });
          }
          return res;
        } catch (err) {
          emit({
            kind: 'network',
            method,
            url: reqUrl,
            status: 0,
            message: err instanceof Error ? err.message : String(err),
            timestamp: Date.now(),
          });
          throw err;
        }
      };

      const OrigXHR = window.XMLHttpRequest;
      const origOpen = OrigXHR.prototype.open;
      const origSend = OrigXHR.prototype.send;
      OrigXHR.prototype.open = function (method: string, url: string | URL, ...rest: unknown[]) {
        (this as unknown as { __drishtiMeta?: { method: string; url: string } }).__drishtiMeta = {
          method,
          url: String(url),
        };
        return (origOpen as (...a: unknown[]) => unknown).apply(this, [method, url, ...rest]);
      };
      OrigXHR.prototype.send = function (...args: unknown[]) {
        this.addEventListener('loadend', () => {
          const meta = (this as unknown as { __drishtiMeta?: { method: string; url: string } }).__drishtiMeta;
          if (this.status >= 400 || this.status === 0) {
            emit({
              kind: 'network',
              method: meta?.method || 'XHR',
              url: meta?.url || window.location.href,
              status: this.status,
              message: this.status === 0 ? 'XHR network failure' : `HTTP ${this.status} ${this.statusText || ''}`.trim(),
              timestamp: Date.now(),
            });
          }
        });
        return (origSend as (...a: unknown[]) => unknown).apply(this, args);
      };
    },
  });

  return { attached: true, tabId: target };
}

async function getConsoleLogs(payload: Record<string, unknown>): Promise<unknown> {
  const result = await chrome.storage.session.get(['consoleLogs']);
  let logs: Array<{ level?: string; tabId?: number }> = Array.isArray(result.consoleLogs) ? result.consoleLogs : [];
  if (payload.tabId) {
    logs = logs.filter((l) => l.tabId === payload.tabId);
  }
  const levels = payload.levels as string[] | undefined;
  if (levels?.length) {
    const allowed = new Set(levels.map((lv) => lv.toLowerCase()));
    logs = logs.filter((l) => allowed.has((l.level || 'log').toLowerCase()));
  }
  return logs;
}

let currentTaskId: string | null = null;
let currentTaskStatus: 'idle' | 'running' | 'completed' | 'failed' | 'paused' = 'idle';
let currentTaskSteps: string[] = [];

async function groupTabs(payload: Record<string, unknown>): Promise<unknown> {
  const tabIds = payload.tabIds as number[] | undefined;
  if (!tabIds?.length) throw new Error('tabIds is required');
  const groupId = await chrome.tabs.group({ tabIds: tabIds as [number, ...number[]] });
  if (payload.groupName && chrome.tabGroups?.update) {
    await chrome.tabGroups.update(groupId, { title: String(payload.groupName) });
  }
  return { groupId, tabIds, groupName: payload.groupName ?? null };
}

const WORKFLOW_TOOL_ACTION_MAP: Record<string, string> = {
  browser_navigate: 'NAVIGATE',
  browser_back: 'GO_BACK',
  browser_forward: 'GO_FORWARD',
  browser_reload: 'RELOAD',
  browser_wait: 'WAIT',
  browser_wait_for: 'WAIT_FOR',
  browser_list_tabs: 'GET_TABS',
  browser_new_tab: 'NEW_TAB',
  browser_switch_tab: 'SWITCH_TAB',
  browser_close_tab: 'CLOSE_TAB',
  browser_group_tabs: 'GROUP_TABS',
  browser_use_tab: 'USE_TAB',
  browser_click: 'CLICK',
  browser_double_click: 'DOUBLE_CLICK',
  browser_hover: 'HOVER',
  browser_type: 'TYPE',
  browser_fill: 'TYPE',
  browser_press_key: 'PRESS_KEY',
  browser_scroll: 'SCROLL',
  browser_select: 'SELECT_OPTION',
  browser_drag: 'DRAG',
  browser_scroll_into_view: 'SCROLL_INTO_VIEW',
  browser_get_text: 'GET_TEXT',
  browser_evaluate: 'EVALUATE',
  browser_read: 'READ_PAGE',
  browser_grep: 'GREP_PAGE',
  browser_get_links: 'GET_LINKS',
  browser_find_element: 'FIND_ELEMENT',
  browser_get_tables: 'GET_TABLES',
  browser_get_forms: 'GET_FORMS',
  browser_snapshot: 'GET_DOM_SNAPSHOT',
  browser_observe: 'OBSERVE',
  browser_axtree: 'AXTREE',
  browser_webmcp_discover: 'WEBMCP_DISCOVER',
  browser_webmcp_call: 'WEBMCP_CALL',
  browser_extract_structured: 'EXTRACT_STRUCTURED',
  browser_capture_api: 'CAPTURE_API',
  browser_inspect: 'INSPECT',
  browser_get_page_info: 'GET_PAGE_INFO',
  browser_screenshot: 'SCREENSHOT',
  browser_print_pdf: 'PRINT_PDF',
  browser_batch_compare: 'BATCH_COMPARE',
  browser_download: 'DOWNLOAD_MEDIA',
  browser_wait_download: 'WAIT_DOWNLOAD',
  browser_verify_action: 'VERIFY_ACTION',
  browser_request_human_help: 'REQUEST_HUMAN_HELP',
  browser_console: 'GET_CONSOLE_LOGS',
  browser_get_errors: 'GET_CONSOLE_LOGS',
  browser_network_inspect: 'GET_NETWORK_LOGS',
};

async function executeWorkflow(payload: Record<string, unknown>): Promise<unknown> {
  const steps = payload.steps as Array<{ tool: string; params?: Record<string, unknown> }> | undefined;
  if (!steps?.length) throw new Error('steps array is required');
  const mode = String(payload.mode || 'auto');
  if (!['auto', 'manual', 'assisted'].includes(mode)) {
    throw new Error(`Invalid workflow mode: ${mode}. Expected auto, manual, or assisted.`);
  }
  if (mode !== 'auto') {
    throw new Error(`Workflow mode "${mode}" requires explicit human approval in the sidepanel; autonomous bridge execution only supports mode "auto".`);
  }
  const planned = steps.map((step, idx) => {
    const tool = String(step?.tool || '');
    const action = WORKFLOW_TOOL_ACTION_MAP[tool];
    if (!action) {
      throw new Error(`Unsupported workflow tool at step ${idx + 1}: ${tool || '(empty)'}`);
    }
    return { step, action };
  });
  currentTaskId = `wf-${Date.now()}`;
  currentTaskStatus = 'running';
  currentTaskSteps = [];
  taskAborted = false;

  const results: Array<{ step: number; tool: string; ok: boolean; result?: unknown; error?: string }> = [];
  for (let i = 0; i < planned.length; i++) {
    if (taskAborted) {
      currentTaskStatus = 'failed';
      return { taskId: currentTaskId, completed: i, ok: false, aborted: true, results };
    }
    const { step, action } = planned[i];
    const params = payload.tabId ? { ...(step.params ?? {}), tabId: payload.tabId } : (step.params ?? {});
    try {
      const r = await handleCommand(action, params);
      currentTaskSteps.push(`${step.tool}:ok`);
      results.push({ step: i + 1, tool: step.tool, ok: true, result: r });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      currentTaskSteps.push(`${step.tool}:error`);
      results.push({ step: i + 1, tool: step.tool, ok: false, error: msg });
      currentTaskStatus = 'failed';
      return { taskId: currentTaskId, completed: i, ok: false, results };
    }
  }
  currentTaskStatus = 'completed';
  return { taskId: currentTaskId, completed: results.length, ok: true, results };
}

async function verifyAction(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);

  const description = String(payload.description || '').trim();
  const snap = (await getDomSnapshot({ tabId: target })) as {
    url?: string;
    title?: string;
    elements?: Array<{ text?: string; value?: string; tag?: string }>;
  };
  const pageText = String(await getPageText({ tabId: target }).then((r: unknown) => (r as { text?: string })?.text || '').catch(() => ''));
  const keywords = description
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3);
  const haystack = `${snap?.title || ''} ${snap?.url || ''} ${pageText}`.toLowerCase();
  const matchedKeywords = keywords.filter((k) => haystack.includes(k));
  const verified = keywords.length === 0
    ? Boolean(snap?.url)
    : Boolean(snap?.url) && matchedKeywords.length >= Math.ceil(keywords.length * 0.6);
  const screenshot = payload.screenshot ? await takeScreenshot({ tabId: target }) : undefined;

  return {
    verified,
    description,
    evidence: {
      url: snap?.url,
      title: snap?.title,
      elementCount: snap?.elements?.length ?? 0,
      matchedKeywords,
      textPreview: pageText.slice(0, 300),
    },
    ...(screenshot ? { screenshot } : {}),
    timestamp: Date.now(),
  };
}

async function getTaskStatus(payload: Record<string, unknown>): Promise<unknown> {
  return {
    taskId: payload.taskId || currentTaskId || 'none',
    status: currentTaskStatus,
    steps: currentTaskSteps,
    aborted: taskAborted,
  };
}

async function stopTask(payload: Record<string, unknown>): Promise<unknown> {
  taskAborted = true;
  currentTaskStatus = 'failed';
  broadcastAction('Task stopped by MCP command', 'STOP_TASK', 'error');
  return { stopped: true, taskId: payload.taskId || currentTaskId || null };
}

async function getNetworkLogs(payload: Record<string, unknown>): Promise<unknown> {
  const result = await chrome.storage.session.get(['networkErrors', 'networkLogs']);
  let all: Array<{ tabId?: number; url?: string }> = [
    ...(Array.isArray(result.networkErrors) ? result.networkErrors : []),
    ...(Array.isArray(result.networkLogs) ? result.networkLogs : []),
  ];
  if (payload.tabId) {
    all = all.filter((e) => e.tabId === payload.tabId);
  }
  if (payload.filter) {
    const f = String(payload.filter);
    all = all.filter((e) => String(e.url || '').includes(f));
  }
  return all.slice(-200);
}

async function requestHumanHelp(payload: Record<string, unknown>): Promise<unknown> {
  const kind = String(payload.kind || 'manual_step');
  const reason = String(payload.reason || 'Human assistance requested');
  taskAborted = true;
  currentTaskStatus = 'paused';
  broadcastAction(`Human Help Needed (${kind}): ${reason}`, 'HUMAN_HELP', 'pending');
  return { paused: true, kind, reason, timestamp: Date.now() };
}

const TELEMETRY_MAX_ENTRIES = 100;
let telemetryWriteQueue: Promise<void> = Promise.resolve();

function persistTelemetryEntry(
  kind: 'console' | 'network',
  entry: Record<string, unknown>,
  tabId: number
): Promise<void> {
  const key = kind === 'console' ? 'consoleLogs' : 'networkErrors';
  const normalized = { ...entry, tabId };
  const write = async () => {
    const stored = await chrome.storage.session.get([key]);
    const list = Array.isArray(stored[key])
      ? (stored[key] as unknown[]).slice(-(TELEMETRY_MAX_ENTRIES - 1))
      : [];
    list.push(normalized);
    await chrome.storage.session.set({ [key]: list });
  };
  telemetryWriteQueue = telemetryWriteQueue.then(write, write).catch(() => {});
  return telemetryWriteQueue;
}

async function getDevTelemetry(tabId?: number): Promise<{ consoleLogs: unknown[]; networkErrors: unknown[] }> {
  await attachDevTelemetry(tabId).catch(() => {});
  const result = await chrome.storage.session.get(['consoleLogs', 'networkErrors']);
  const consoleLogs = Array.isArray(result.consoleLogs) ? (result.consoleLogs as unknown[]) : [];
  const networkErrors = Array.isArray(result.networkErrors) ? (result.networkErrors as unknown[]) : [];
  if (typeof tabId === 'number') {
    return {
      consoleLogs: consoleLogs.filter((e) => (e as { tabId?: number })?.tabId === tabId),
      networkErrors: networkErrors.filter((e) => (e as { tabId?: number })?.tabId === tabId),
    };
  }
  return { consoleLogs, networkErrors };
}

async function waitCommand(payload: Record<string, unknown>): Promise<unknown> {
  const rawMs = Number(payload.ms);
  const ms = Number.isFinite(rawMs) && rawMs >= 0 ? Math.min(rawMs, 60000) : 1000;
  const selector = typeof payload.selector === 'string' && payload.selector.trim() ? payload.selector.trim() : null;
  const started = Date.now();
  if (!selector) {
    await new Promise(resolve => setTimeout(resolve, ms));
    return { waited: ms + 'ms', waitedMs: ms };
  }
  const target = await resolveTargetTab(payload);
  const timeout = Math.max(ms, 200);
  let matched = false;
  while (Date.now() - started < timeout) {
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: target },
        func: (sel: string) => Boolean(document.querySelector(sel)),
        args: [selector],
      });
      if (res[0]?.result === true) {
        matched = true;
        break;
      }
    } catch {
      // Page may still be navigating while we poll
    }
    if (Date.now() - started >= timeout) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const waitedMs = Date.now() - started;
  return { waited: waitedMs + 'ms', waitedMs, selector, matched, ...(matched ? {} : { timedOut: true }) };
}

async function waitIdle(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  const quietMs = Math.min(Math.max(Number(payload.quietMs ?? 350) || 350, 100), 3000);
  const timeoutMs = Math.min(Math.max(Number(payload.timeoutMs ?? 5000) || 5000, 300), 15000);
  const tabMeta = await chrome.tabs.get(target).catch(() => null);
  const curUrl = String(tabMeta?.url || '');
  if (!curUrl || /^(about:blank|chrome:|brave:|edge:|chrome-extension:)/i.test(curUrl)) {
    return { settled: true, waitedMs: 0, skippedRestricted: true, url: curUrl };
  }
  const res = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: async (qMs: number, maxMs: number) => {
      const started = performance.now();
      await new Promise<void>((resolve) => {
        let done = false;
        let quietTimer = setTimeout(finish, qMs);
        const maxTimer = setTimeout(finish, maxMs);
        const observer = new MutationObserver(() => {
          clearTimeout(quietTimer);
          quietTimer = setTimeout(finish, qMs);
        });
        function finish() {
          if (done) return;
          done = true;
          clearTimeout(quietTimer);
          clearTimeout(maxTimer);
          observer.disconnect();
          resolve();
        }
        if (document.body) {
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
        }
      });
      return { settled: true, waitedMs: Math.round(performance.now() - started) };
    },
    args: [quietMs, timeoutMs],
  });
  return res[0]?.result ?? { settled: true, waitedMs: 0 };
}

let pendingHumanGateResolver: ((res: { resume: boolean; note?: string }) => void) | null = null;
let pendingGoalRedirect: string | null = null;

function broadcastBrainState(payload: {
  active: boolean;
  step?: number;
  maxSteps?: number;
  thought?: string;
  action?: string;
  memoryCount?: number;
  lastMemory?: string;
  humanPrompt?: string | null;
}) {
  chrome.runtime.sendMessage({ type: 'AUTONOMOUS_BRAIN_STATUS', payload }).catch(() => {});
}

async function executeNaturalTask(prompt: string, mode: string, tabId?: number): Promise<{ success: boolean; steps: string[] }> {
  const { automationEnabled } = await chrome.storage.local.get('automationEnabled');
  if (automationEnabled === false) {
    const errorMsg = 'AI Automation is PAUSED by user via extension master toggle';
    broadcastAction(errorMsg, 'SAFETY', 'error');
    throw new Error(errorMsg);
  }
  const normalizedPrompt = String(prompt || '').trim();
  if (!normalizedPrompt) throw new Error('prompt is required');
  taskAborted = false;
  broadcastAction(`Autonomous Agent Plan: "${normalizedPrompt.slice(0, 50)}..."`, 'PLAN', 'pending');

  let currentTabId: number | undefined;
  const { lockedTabId: storedLockedTabId } = await chrome.storage.local.get('lockedTabId');
  if (typeof storedLockedTabId === 'number') {
    try {
      const lockedTab = await chrome.tabs.get(storedLockedTabId);
      if (lockedTab?.id) currentTabId = lockedTab.id;
    } catch {
      await chrome.storage.local.remove('lockedTabId');
    }
  }
  if (!currentTabId) {
    currentTabId = tabId || (await resolveDefaultTabId());
  }
  if (!currentTabId) throw new Error('No target tab available for natural task');
  const targetTabId = currentTabId;

  // Universal Browser-Only Autonomous Loop (Vision + DOM + Working Memory + Show-Me + Mid-Task Redirect)
  const llmCfg = await chrome.storage.local.get([
    'llmProvider',
    'llmApiKeyEnc',
    'llmApiKey',
    'llmModel',
    'llmBaseUrl',
    'llmVision',
    'llmMaxSteps',
    'llmGuidanceMode',
  ]);
  const provider = String(llmCfg.llmProvider || 'mcp') as LlmProvider;
  const resolvedApiKey = await decryptSecret(String(llmCfg.llmApiKeyEnc || llmCfg.llmApiKey || ''));
  const hasAutonomousBrain =
    provider === 'ollama' ||
    ((provider === 'gemini' ||
      provider === 'openai' ||
      provider === 'groq' ||
      provider === 'mistral' ||
      provider === 'cohere') &&
      Boolean(resolvedApiKey.trim()));

  if (hasAutonomousBrain) {
    const parsedMax = Number(llmCfg.llmMaxSteps);
    const maxSteps = Number.isFinite(parsedMax) ? Math.min(45, Math.max(5, Math.round(parsedMax))) : 30;
    const visionEnabled = llmCfg.llmVision !== false;
    let activeGoal = normalizedPrompt;
    pendingGoalRedirect = null;
    const stepLog: string[] = [];
    const learnedSteps: LearnedStepHint[] = [];
    const memory: string[] = [];
    let lastSignature = '';
    let repeatCount = 0;
    let stuckHint: string | undefined;

    await startReplayMission({ title: normalizedPrompt });
    try {
      for (let s = 1; s <= maxSteps; s++) {
        if (taskAborted) {
          broadcastAction('Autonomous mission stopped by user', 'SAFETY', 'error');
          return { success: false, steps: stepLog };
        }
        if (pendingGoalRedirect) {
          activeGoal = pendingGoalRedirect;
          pendingGoalRedirect = null;
          stepLog.push(`USER REDIRECTED GOAL: ${activeGoal}`);
          stuckHint = `User redirected the goal mid-task to: "${activeGoal}". Adapt immediately on this step.`;
          broadcastAction(`Mid-task redirect: "${activeGoal.slice(0, 60)}"`, 'PLAN', 'pending');
        }
        const { automationEnabled: stillEnabled, llmGuidanceMode: liveGuidanceMode } =
          await chrome.storage.local.get(['automationEnabled', 'llmGuidanceMode']);
        if (stillEnabled === false) throw new Error('AI Automation paused during autonomous loop');
        const stepGuidanceMode: 'do' | 'show' = liveGuidanceMode === 'show' ? 'show' : 'do';

        let snap: { url?: string; title?: string; elements?: Array<Record<string, unknown>> } = {
          url: '',
          title: '',
          elements: [],
        };
        let isRestrictedPage = false;
        try {
          const tabMeta = await chrome.tabs.get(currentTabId);
          const tabUrl = String(tabMeta?.url || '');
          isRestrictedPage = /^(chrome|chrome-extension|brave|edge|about):/i.test(tabUrl);
          if (isRestrictedPage) {
            snap = { url: tabUrl, title: String(tabMeta?.title || 'Browser Page'), elements: [] };
            if (!stuckHint) {
              stuckHint =
                'Current tab is an internal browser/extension page where DOM inspection is restricted. Use "navigate" or "new_tab" with the target https:// URL first.';
            }
          } else {
            snap = (await getDomSnapshot({ tabId: currentTabId, compact: true, maxElements: 70 })) as typeof snap;
          }
        } catch (snapErr) {
          if (!stuckHint) {
            stuckHint = `Could not inspect current tab (${snapErr instanceof Error ? snapErr.message : String(snapErr)}). Use "navigate" or "new_tab" to open a normal webpage.`;
          }
        }

        let tabs: Array<{ id: number; title: string; url: string; active: boolean }> = [];
        try {
          const queried = await chrome.tabs.query({ currentWindow: true });
          tabs = queried
            .filter((t): t is chrome.tabs.Tab & { id: number } => typeof t.id === 'number')
            .slice(0, 10)
            .map((t) => ({ id: t.id, title: String(t.title || '').slice(0, 60), url: String(t.url || '').slice(0, 120), active: t.id === currentTabId }));
        } catch {}

        let screenshotDataUrl: string | undefined;
        if (visionEnabled) {
          try {
            const tabInfo = await chrome.tabs.get(currentTabId);
            if (typeof tabInfo.windowId === 'number') {
              screenshotDataUrl = await chrome.tabs.captureVisibleTab(tabInfo.windowId, { format: 'jpeg', quality: 50 });
            }
          } catch {}
        }

        const [learnedHints, userProfile] = await Promise.all([
          getRelevantLearnedHints(activeGoal, String(snap?.url || '')),
          getUserPreferencesPromptBlock(),
        ]);
        const decision = await planNextAction(
          {
            provider,
            apiKey: resolvedApiKey || undefined,
            model: llmCfg.llmModel ? String(llmCfg.llmModel) : undefined,
            baseUrl: llmCfg.llmBaseUrl ? String(llmCfg.llmBaseUrl) : undefined,
            vision: visionEnabled,
          },
          {
            goal: activeGoal,
            step: s,
            maxSteps,
            url: String(snap?.url || ''),
            title: String(snap?.title || ''),
            activeTabId: currentTabId,
            tabs,
            history: stepLog,
            memory,
            learnedHints,
            userProfile: userProfile || undefined,
            stuckHint,
            screenshotDataUrl,
            elements: (snap?.elements || []) as any,
          }
        );
        stuckHint = undefined;

        if (decision.saveMemory) {
          memory.push(decision.saveMemory);
          if (memory.length > 14) memory.shift();
        }

        broadcastAction(`Step ${s}/${maxSteps}: ${decision.thought || decision.action}`, 'PLAN', 'pending');
        broadcastBrainState({
          active: true,
          step: s,
          maxSteps,
          thought: decision.thought,
          action: decision.action,
          memoryCount: memory.length,
          lastMemory: memory[memory.length - 1],
          humanPrompt: null,
        });

        if (decision.action === 'done') {
          stepLog.push(`done: ${decision.summary || 'Completed'}`);
          void recordSuccessfulMission(activeGoal, String(snap?.url || ''), learnedSteps);
          await closeAllCreatedTabs().catch(() => {});
          chrome.runtime
            .sendMessage({
              type: 'AUTONOMOUS_MISSION_RESULT',
              payload: {
                goal: activeGoal,
                summary: decision.summary || 'Autonomous goal completed',
                memory: [...memory],
                steps: [...stepLog],
              },
            })
            .catch(() => {});
          broadcastAction(decision.summary || 'Autonomous goal completed', 'AGENT', 'success');
          return { success: true, steps: stepLog };
        }
        if (decision.action === 'fail') {
          stepLog.push(`fail: ${decision.summary || decision.thought}`);
          throw new Error(decision.summary || decision.thought || 'Autonomous agent could not complete goal');
        }

        if (decision.action === 'ask_human') {
          const humanPrompt =
            decision.params.prompt || decision.thought || 'Human action required (login / CAPTCHA / approval).';
          broadcastAction(`Waiting for user: ${humanPrompt}`, 'SAFETY', 'pending');
          broadcastBrainState({
            active: true,
            step: s,
            maxSteps,
            thought: decision.thought,
            action: 'ask_human',
            memoryCount: memory.length,
            lastMemory: memory[memory.length - 1],
            humanPrompt,
          });
          const humanRes = await new Promise<{ resume: boolean; note?: string }>((resolve) => {
            pendingHumanGateResolver = resolve;
          });
          pendingHumanGateResolver = null;
          broadcastBrainState({
            active: true,
            step: s,
            maxSteps,
            thought: 'Resuming after human action',
            action: 'resume',
            memoryCount: memory.length,
            humanPrompt: null,
          });
          if (!humanRes.resume) {
            broadcastAction('Autonomous mission cancelled during human gate', 'SAFETY', 'error');
            return { success: false, steps: stepLog };
          }
          stepLog.push(`ask_human -> resumed${humanRes.note ? ` (${humanRes.note})` : ''}`);
          stuckHint = 'User clicked Resume. Continue autonomously using browser actions (click/download/navigate) and DO NOT call ask_human again for this step.';
          continue;
        }

        if (
          stepGuidanceMode === 'show' &&
          (decision.action === 'click' ||
            decision.action === 'type' ||
            decision.action === 'select_option' ||
            decision.action === 'hover')
        ) {
          const matchedForShow =
            decision.params.ref && Array.isArray(snap?.elements)
              ? snap.elements.find((el) => el?.ref === decision.params.ref)
              : undefined;
          const instruction =
            decision.thought ||
            `${decision.action}${decision.params.text ? `: "${decision.params.text}"` : ''}`;
          await chrome.tabs
            .sendMessage(currentTabId, {
              type: 'DRISHTI_SHOW_SPOTLIGHT',
              payload: {
                ref: decision.params.ref,
                selector:
                  decision.params.selector ||
                  (typeof matchedForShow?.selector === 'string' ? matchedForShow.selector : undefined),
                instruction,
              },
            })
            .catch(() => {});
          const showPrompt = `Show Me (Step ${s}): ${instruction} — perform this on the page, then click Resume.`;
          broadcastBrainState({
            active: true,
            step: s,
            maxSteps,
            thought: decision.thought,
            action: 'show_me',
            memoryCount: memory.length,
            lastMemory: memory[memory.length - 1],
            humanPrompt: showPrompt,
          });
          const showRes = await new Promise<{ resume: boolean; note?: string }>((resolve) => {
            pendingHumanGateResolver = resolve;
          });
          pendingHumanGateResolver = null;
          if (!showRes.resume) {
            broadcastAction('Show Me guidance stopped by user', 'SAFETY', 'error');
            return { success: false, steps: stepLog };
          }
          stepLog.push(`show_me(${decision.action} ${decision.params.ref || decision.params.selector || ''})`);
          continue;
        }

        const signature = `${decision.action}:${decision.params.ref || decision.params.selector || decision.params.url || decision.params.tabId || ''}`;
        if (signature === lastSignature) {
          repeatCount += 1;
          if (repeatCount >= 2) {
            stuckHint = `You repeated ${signature} ${repeatCount + 1} times. Change strategy (scroll, hover, press_key, or pick a different element).`;
          }
        } else {
          lastSignature = signature;
          repeatCount = 0;
        }

        try {
          if (decision.action === 'download') {
            const rawUrls = Array.isArray(decision.params.urls)
              ? decision.params.urls.map((u) => String(u || '').trim())
              : [];
            if (decision.params.url) rawUrls.unshift(String(decision.params.url).trim());
            const validUrls = rawUrls.filter((u) => /^(https?:|data:image\/)/i.test(u)).slice(0, 15);
            if (validUrls.length === 0 && snap?.url && /^https?:/i.test(snap.url)) {
              validUrls.push(snap.url);
            }
            if (validUrls.length === 0) {
              throw new Error('No valid http(s) or image URL found to download');
            }
            const ids: number[] = [];
            for (const u of validUrls) {
              try {
                const id = await chrome.downloads.download({ url: u, saveAs: false });
                if (typeof id === 'number') ids.push(id);
              } catch {}
            }
            stepLog.push(`download(${ids.length} file(s)) [COMPLETED]`);
            broadcastAction(`Downloaded ${ids.length} file(s) to Downloads`, 'AGENT', 'success');
            continue;
          }

          if (decision.action === 'read_page') {
            const readRes = (await readPage({
              tabId: currentTabId,
              selector: decision.params.selector,
              maxChars: Math.min(2000, Math.max(400, Number(decision.params.maxChars) || 1500)),
            })) as { content?: string; text?: string };
            const snippet = String(readRes?.content || readRes?.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
            if (snippet) {
              memory.push(`Page(${String(snap?.title || '').slice(0, 30)}): ${snippet}`);
              if (memory.length > 14) memory.shift();
            }
            stepLog.push(`read_page(${snippet.length} chars)`);
            continue;
          }

          const ACTION_MAP: Record<string, string> = {
            navigate: 'NAVIGATE',
            click: 'CLICK',
            type: 'TYPE',
            scroll: 'SCROLL',
            select_option: 'SELECT_OPTION',
            hover: 'HOVER',
            drag: 'DRAG',
            press_key: 'PRESS_KEY',
            go_back: 'GO_BACK',
            new_tab: 'NEW_TAB',
            switch_tab: 'SWITCH_TAB',
            close_tab: 'CLOSE_TAB',
            wait_idle: 'WAIT_IDLE',
          };
          const bridgeAction = ACTION_MAP[decision.action];
          if (!bridgeAction) throw new Error(`Unsupported autonomous action: ${decision.action}`);
          const enrichedParams: Record<string, unknown> = { ...decision.params, tabId: decision.params.tabId ?? currentTabId };
          const matchedEl =
            decision.params.ref && Array.isArray(snap?.elements)
              ? snap.elements.find((el) => el?.ref === decision.params.ref)
              : undefined;
          const targetDesc = String(
            matchedEl?.ariaLabel ||
              matchedEl?.text ||
              decision.params.ref ||
              decision.params.selector ||
              decision.params.url ||
              decision.params.key ||
              ''
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 50);
          if (targetDesc) enrichedParams.targetLabel = targetDesc;
          if (decision.params.ref && !decision.params.selector && matchedEl) {
            if (typeof matchedEl.selector === 'string' && matchedEl.selector) enrichedParams.selector = matchedEl.selector;
            if (typeof matchedEl.backendNodeId === 'number' && !enrichedParams.backendNodeId) {
              enrichedParams.backendNodeId = matchedEl.backendNodeId;
            }
          }
          let cmdRes: { tabId?: number };
          try {
            cmdRes = (await handleCommand(bridgeAction, enrichedParams)) as { tabId?: number };
          } catch (primaryErr) {
            const bounds = matchedEl?.bounds as { x?: number; y?: number; width?: number; height?: number } | undefined;
            if (
              decision.action === 'click' &&
              bounds &&
              typeof bounds.x === 'number' &&
              typeof bounds.y === 'number' &&
              (bounds.width || 0) > 0 &&
              (bounds.height || 0) > 0 &&
              /Element not found/i.test(primaryErr instanceof Error ? primaryErr.message : String(primaryErr))
            ) {
              cmdRes = (await handleCommand('CLICK', {
                tabId: currentTabId,
                x: Math.round(bounds.x + (bounds.width || 0) / 2),
                y: Math.round(bounds.y + (bounds.height || 0) / 2),
              })) as { tabId?: number };
            } else {
              throw primaryErr;
            }
          }
          if ((decision.action === 'new_tab' || decision.action === 'switch_tab') && typeof cmdRes?.tabId === 'number') {
            currentTabId = cmdRes.tabId;
          } else if (decision.action === 'close_tab') {
            currentTabId = (await resolveDefaultTabId()) || currentTabId;
          }
          stepLog.push(`${decision.action}(${targetDesc}) [COMPLETED]`);
          learnedSteps.push({
            action: decision.action,
            ...(typeof decision.params.selector === 'string' && decision.params.selector
              ? { selector: decision.params.selector }
              : {}),
            ...(typeof decision.params.text === 'string' && decision.params.text
              ? { text: decision.params.text }
              : {}),
            ...(typeof decision.params.url === 'string' && decision.params.url
              ? { url: decision.params.url }
              : {}),
          });
        } catch (stepErr) {
          const errText = stepErr instanceof Error ? stepErr.message : String(stepErr);
          if (typeof decision.params.selector === 'string' && decision.params.selector) {
            void recordFailedSelector(String(snap?.url || ''), decision.params.selector);
          }
          stepLog.push(`ERROR ${decision.action}: ${errText.slice(0, 120)}`);
          stuckHint = `Previous action "${decision.action}" failed with: ${errText.slice(0, 160)}. Choose an alternative action.`;
          broadcastAction(`Step ${s} recovered from error: ${errText.slice(0, 80)}`, 'PLAN', 'error');
        }
      }
      broadcastAction(`Reached max ${maxSteps} autonomous steps`, 'AGENT', 'success');
      return { success: true, steps: stepLog };
    } finally {
      pendingHumanGateResolver = null;
      pendingGoalRedirect = null;
      broadcastBrainState({ active: false, humanPrompt: null });
      await flushReplayMission().catch(() => {});
    }
  }

  // Dispatch mission through whichever bridge transport is active (Native Messaging or WebSocket)
  if (!isConnected && bridgeEnabled) {
    await connectToBridge(false).catch(() => {});
  }
  if (!isConnected) {
    const errorMsg = 'Local bridge is not connected. Start the bridge and reload the extension before running autonomous missions.';
    broadcastAction(errorMsg, 'SAFETY', 'error');
    throw new Error(errorMsg);
  }

  let tabUrl = '';
  let tabTitle = '';
  try {
    const t = await chrome.tabs.get(targetTabId);
    tabUrl = t?.url || '';
    tabTitle = t?.title || '';
  } catch {}

  const dispatchId = 'disp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const dispatchResult = await new Promise<{ success: boolean; steps: string[]; dispatchedTo?: string; missionId?: string }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      pendingBridgeDispatches.delete(dispatchId);
      reject(new Error('Bridge mission dispatch timed out after 15000ms'));
    }, 15000);

    pendingBridgeDispatches.set(dispatchId, {
      resolve: (val) => { if (settled) return; settled = true; clearTimeout(timer); resolve(val); },
      reject: (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); },
    });

    const sent = sendBridgeMessage({
      type: 'dispatch_mission',
      id: dispatchId,
      payload: { prompt: normalizedPrompt, mode: mode || 'auto', tabId: targetTabId, url: tabUrl, title: tabTitle },
    });
    if (!sent && !settled) {
      settled = true;
      clearTimeout(timer);
      pendingBridgeDispatches.delete(dispatchId);
      reject(new Error('Failed to send mission to local bridge (transport unavailable)'));
    }
  });

  broadcastAction(
    dispatchResult.dispatchedTo === 'antigravity'
      ? `Sent to Antigravity (${dispatchResult.missionId})`
      : `Queued in MCP Agent Inbox (${dispatchResult.missionId})`,
    'AGENT',
    'success'
  );
  return dispatchResult;
}

// --- Init ---
connectToBridge();

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab?.url && /^https?:/i.test(tab.url)) {
    chrome.storage.local
      .get('automationEnabled')
      .then(({ automationEnabled }) => {
        if (automationEnabled === false) return;
        return attachDevTelemetry(tabId).catch(() => {});
      })
      .catch(() => {});
  }
});

async function collectChatTabContexts(
  tabIds: number[],
  provider: LlmProvider
): Promise<{
  tabContexts: Array<{ title: string; url: string; content: string }>;
  extraAttachments: ChatAttachmentInput[];
}> {
  const tabContexts: Array<{ title: string; url: string; content: string }> = [];
  const extraAttachments: ChatAttachmentInput[] = [];
  for (const tid of tabIds.slice(0, 4)) {
    try {
      const tabMeta = await chrome.tabs.get(tid);
      const url = String(tabMeta?.url || '');
      const title = String(tabMeta?.title || url || `Tab ${tid}`);
      if (/^(chrome|chrome-extension|brave|edge|about):/i.test(url)) {
        tabContexts.push({ title, url, content: '(Internal browser page — content restricted)' });
        continue;
      }
      let content = '';
      let readError = '';
      try {
        const readRes = (await readPage({ tabId: tid, maxChars: 8000 })) as { content?: string; text?: string };
        content = String(readRes?.content || readRes?.text || '').trim().slice(0, 8000);
      } catch (err) {
        readError = err instanceof Error ? err.message : String(err);
      }

      if (content.length >= 40) {
        tabContexts.push({ title, url, content });
        continue;
      }

      let attachedPdf = false;
      if (provider === 'gemini' && /\.pdf(\?|#|$)/i.test(url)) {
        try {
          const pdfResp = await fetch(url);
          if (pdfResp.ok) {
            const buf = await pdfResp.arrayBuffer();
            if (buf.byteLength > 0 && buf.byteLength <= 4 * 1024 * 1024) {
              const bytes = new Uint8Array(buf);
              let bin = '';
              for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              }
              extraAttachments.push({
                name: title || 'document.pdf',
                mimeType: 'application/pdf',
                dataUrl: `data:application/pdf;base64,${btoa(bin)}`,
              });
              attachedPdf = true;
            }
          }
        } catch {
          // file:// fetch blocked if "Allow access to file URLs" is off
        }
      }

      let attachedScreenshot = false;
      if (!attachedPdf && typeof tabMeta.windowId === 'number') {
        try {
          let prevActiveId: number | undefined;
          if (!tabMeta.active) {
            const [curActive] = await chrome.tabs.query({ windowId: tabMeta.windowId, active: true });
            prevActiveId = curActive?.id;
            await chrome.tabs.update(tid, { active: true });
            await new Promise((r) => setTimeout(r, 150));
          }
          const shotUrl = await chrome.tabs.captureVisibleTab(tabMeta.windowId, { format: 'jpeg', quality: 85 });
          if (prevActiveId !== undefined && prevActiveId !== tid) {
            await chrome.tabs.update(prevActiveId, { active: true }).catch(() => {});
          }
          if (shotUrl && shotUrl.startsWith('data:image/')) {
            extraAttachments.push({
              name: `${title || 'tab'}-viewport.jpg`,
              mimeType: 'image/jpeg',
              dataUrl: shotUrl,
            });
            attachedScreenshot = true;
          }
        } catch {
          // Screenshot capture failed
        }
      }

      const fallbackNote = attachedPdf
        ? '(PDF document attached directly — read its full contents from the attached PDF.)'
        : attachedScreenshot
          ? '(DOM text unavailable for this PDF/local file — a visual screenshot of the open tab is attached. Read and explain its contents from the attached image.)'
          : `(Could not extract DOM text${readError ? `: ${readError}` : ''}. If this is a local file:// URL, enable "Allow access to file URLs" in chrome://extensions or drag-and-drop the file directly into chat.)`;

      tabContexts.push({
        title,
        url,
        content: content ? `${content}\n\n${fallbackNote}` : fallbackNote,
      });
    } catch {}
  }
  return { tabContexts, extraAttachments };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'drishti-chat-stream') return;
  let disconnected = false;
  port.onDisconnect.addListener(() => {
    disconnected = true;
  });
  port.onMessage.addListener(async (msg: { type?: string; messages?: unknown; attachments?: unknown; tabIds?: unknown }) => {
    if (msg?.type !== 'CHAT_TURN_STREAM') return;
    try {
      const llmCfg = await chrome.storage.local.get(['llmProvider', 'llmApiKeyEnc', 'llmApiKey', 'llmModel', 'llmBaseUrl']);
      const provider = String(llmCfg.llmProvider || 'mcp') as LlmProvider;
      const apiKey = await decryptSecret(String(llmCfg.llmApiKeyEnc || llmCfg.llmApiKey || ''));
      const tabIds = Array.isArray(msg.tabIds) ? (msg.tabIds as number[]) : [];
      const rawMsgs = (Array.isArray(msg.messages) ? msg.messages : []) as ChatTurnMessage[];
      const lastUserText = [...rawMsgs].reverse().find((m) => m.role === 'user')?.content || '';
      if (lastUserText) await saveUserPreferencesFromMessage(lastUserText);
      const userProfile = await getUserPreferencesPromptBlock();
      const { tabContexts, extraAttachments } = await collectChatTabContexts(tabIds, provider);
      const userAttachments = (Array.isArray(msg.attachments) ? msg.attachments : []) as ChatAttachmentInput[];
      let lastPostAt = 0;
      const chatRes = await runChatTurn(
        {
          provider,
          apiKey: apiKey || undefined,
          model: llmCfg.llmModel ? String(llmCfg.llmModel) : undefined,
          baseUrl: llmCfg.llmBaseUrl ? String(llmCfg.llmBaseUrl) : undefined,
        },
        {
          messages: rawMsgs,
          attachments: [...userAttachments, ...extraAttachments],
          tabContexts,
          userProfile: userProfile || undefined,
          onChunk: (_delta, accumulated) => {
            if (disconnected) return;
            const now = Date.now();
            if (now - lastPostAt >= 45) {
              lastPostAt = now;
              try {
                port.postMessage({ type: 'CHUNK', text: accumulated });
              } catch {
                disconnected = true;
              }
            }
          },
        }
      );
      if (!disconnected) {
        port.postMessage({ type: 'DONE', reply: chatRes.reply, usage: chatRes.usage });
      }
    } catch (err) {
      if (!disconnected) {
        try {
          port.postMessage({ type: 'ERROR', error: err instanceof Error ? err.message : String(err) });
        } catch {}
      }
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_STATUS') {
    sendResponse({
      connected: isConnected,
      bridgeEnabled,
      hasToken: Boolean(authToken) || activeTransport === 'native',
      transport: activeTransport || 'auto',
      port: 7483,
    });
    return true;
  }
  if (msg.type === 'SET_BRIDGE_ENABLED') {
    const next = Boolean(msg.enabled);
    bridgeEnabled = next;
    chrome.storage.local
      .set({ bridgeEnabled: next })
      .then(async () => {
        if (next) await connectToBridge(true);
        else await disconnectBridge();
        sendResponse({ ok: true, connected: isConnected, bridgeEnabled });
      })
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'RECONNECT') {
    connectToBridge().then(() => {
      sendResponse({ ok: true, connected: isConnected });
    });
    return true;
  }
  if (msg.type === 'TEST_CONNECTION') {
    testBridgeConnection(msg.token, msg.port).then((result) => {
      sendResponse(result);
    });
    return true;
  }
  if (msg.type === 'CHAT_TURN') {
    (async () => {
      const llmCfg = await chrome.storage.local.get(['llmProvider', 'llmApiKeyEnc', 'llmApiKey', 'llmModel', 'llmBaseUrl']);
      const provider = String(llmCfg.llmProvider || 'mcp') as LlmProvider;
      const apiKey = await decryptSecret(String(llmCfg.llmApiKeyEnc || llmCfg.llmApiKey || ''));
      const tabIds = Array.isArray(msg.tabIds) ? (msg.tabIds as number[]) : [];
      const rawMsgs = (Array.isArray(msg.messages) ? msg.messages : []) as ChatTurnMessage[];
      const lastUserText = [...rawMsgs].reverse().find((m) => m.role === 'user')?.content || '';
      if (lastUserText) await saveUserPreferencesFromMessage(lastUserText);
      const userProfile = await getUserPreferencesPromptBlock();
      const { tabContexts, extraAttachments } = await collectChatTabContexts(tabIds, provider);
      const userAttachments = (Array.isArray(msg.attachments) ? msg.attachments : []) as ChatAttachmentInput[];
      const chatRes = await runChatTurn(
        {
          provider,
          apiKey: apiKey || undefined,
          model: llmCfg.llmModel ? String(llmCfg.llmModel) : undefined,
          baseUrl: llmCfg.llmBaseUrl ? String(llmCfg.llmBaseUrl) : undefined,
        },
        {
          messages: rawMsgs,
          attachments: [...userAttachments, ...extraAttachments],
          tabContexts,
          userProfile: userProfile || undefined,
        }
      );
      return { ok: true, ...chatRes };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (msg.type === 'GEMINI_TTS') {
    (async () => {
      const llmCfg = await chrome.storage.local.get(['llmProvider', 'llmApiKeyEnc', 'llmApiKey', 'llmBaseUrl']);
      if (String(llmCfg.llmProvider || '') !== 'gemini') return { ok: false };
      const apiKey = await decryptSecret(String(llmCfg.llmApiKeyEnc || llmCfg.llmApiKey || ''));
      if (!apiKey) return { ok: false };
      const audio = await synthesizeGeminiSpeech(
        apiKey,
        String(msg.text || ''),
        llmCfg.llmBaseUrl ? String(llmCfg.llmBaseUrl) : undefined
      );
      if (!audio) return { ok: false };
      return { ok: true, mimeType: audio.mimeType, data: audio.data };
    })()
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'TEST_LLM_CONNECTION' || msg.type === 'DETECT_LLM_MODELS') {
    (async () => {
      const stored = await chrome.storage.local.get(['llmApiKeyEnc', 'llmApiKey']);
      const candidateKey =
        typeof msg.apiKey === 'string' && msg.apiKey.trim()
          ? msg.apiKey.trim()
          : await decryptSecret(String(stored.llmApiKeyEnc || stored.llmApiKey || ''));
      const cfg = {
        provider: (msg.provider || 'openai') as LlmProvider,
        apiKey: candidateKey || undefined,
        model: typeof msg.model === 'string' ? msg.model.trim() : undefined,
        baseUrl: typeof msg.baseUrl === 'string' ? msg.baseUrl.trim() : undefined,
      };
      if (msg.type === 'DETECT_LLM_MODELS') {
        const models = await listProviderModels(cfg);
        return { ok: true, models };
      }
      return testProviderConnection(cfg);
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, models: [], message: String(err) }));
    return true;
  }
  if (msg.type === 'EXECUTE_NATURAL_TASK') {
    executeNaturalTask(msg.payload.prompt, msg.payload.mode, msg.payload.tabId)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: String(err) }));
    return true;
  }
  if (msg.type === 'TAKE_SCREENSHOT_LIVE') {
    takeScreenshot({ fullPage: Boolean(msg.fullPage) })
      .then((res) => sendResponse({ success: true, data: res }))
      .catch((err) => sendResponse({ success: false, error: String(err) }));
    return true;
  }
  if (msg.type === 'GET_DOM_SNAPSHOT_LIVE') {
    getDomSnapshot({})
      .then((res) => sendResponse({ success: true, data: res }))
      .catch((err) => sendResponse({ success: false, error: String(err) }));
    return true;
  }
  if (msg.type === 'SET_AUTOMATION_ENABLED') {
    const nextEnabled = !!msg.enabled;
    if (nextEnabled) {
      taskAborted = false;
    } else {
      taskAborted = true;
      if (pendingHumanGateResolver) {
        pendingHumanGateResolver({ resume: false });
        pendingHumanGateResolver = null;
      }
    }
    chrome.storage.local.set({ automationEnabled: nextEnabled }).then(() => {
      broadcastAction(
        nextEnabled ? 'AI Automation Master Switch Enabled' : 'AI Automation Master Switch Paused',
        'SAFETY',
        nextEnabled ? 'success' : 'error'
      );
      sendResponse({ ok: true, automationEnabled: nextEnabled });
    });
    return true;
  }
  if (msg.type === 'SET_LOCKED_TAB') {
    chrome.storage.local.set({ lockedTabId: msg.tabId || null }).then(() => {
      broadcastAction(
        msg.tabId ? `Automation Target Tab Locked (ID: ${msg.tabId})` : 'Automation Target Tab Unlocked',
        'ROUTING',
        'success'
      );
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'STOP_TASK') {
    taskAborted = true;
    if (pendingHumanGateResolver) {
      pendingHumanGateResolver({ resume: false });
      pendingHumanGateResolver = null;
    }
    chrome.storage.local.set({ automationEnabled: false }).then(() => {
      broadcastAction('Task Halted & AI Automation Paused by User', 'SAFETY', 'error');
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'AUTONOMOUS_HUMAN_RESPONSE') {
    if (pendingHumanGateResolver) {
      pendingHumanGateResolver({
        resume: !!msg.resume,
        note: typeof msg.note === 'string' ? msg.note : undefined,
      });
      pendingHumanGateResolver = null;
    }
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'AUTONOMOUS_REDIRECT') {
    const nextGoal = String(msg.goal || '').trim();
    if (nextGoal) {
      pendingGoalRedirect = nextGoal;
      broadcastAction(`Queued mid-task redirect: "${nextGoal.slice(0, 60)}"`, 'PLAN', 'pending');
    }
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'HUMAN_ACTIVITY') {
    lastHumanActivityAt = typeof msg.timestamp === 'number' ? msg.timestamp : Date.now();
    chrome.storage.session.set({ lastHumanActivityAt }).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'GET_DEV_TELEMETRY') {
    getDevTelemetry(msg.tabId)
      .then((data) => sendResponse({ success: true, ...data }))
      .catch((err) => sendResponse({ success: false, error: String(err) }));
    return true;
  }
  if (msg.type === 'REPLAY_COMPILED_WORKFLOW') {
    executeCompiledWorkflow((msg.payload || msg) as Record<string, unknown>)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err), tokensUsed: 0 }));
    return true;
  }
  if (msg.type === 'CLEAR_DEV_TELEMETRY') {
    chrome.storage.session.set({ consoleLogs: [], networkErrors: [] }).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'GET_REPLAY_HISTORY') {
    chrome.storage.local.get([REPLAY_HISTORY_KEY, LIFETIME_TELEMETRY_KEY, SESSION_LEDGER_KEY]).then((res) => {
      sendResponse({
        success: true,
        runs: Array.isArray(res[REPLAY_HISTORY_KEY]) ? res[REPLAY_HISTORY_KEY] : [],
        lifetimeTelemetry: res[LIFETIME_TELEMETRY_KEY] || {
          totalRuns: 0, totalTokensUsed: 0, totalTokensSavedEst: 0, totalTimeSavedMsEst: 0, totalDurationMs: 0, totalClicks: 0, totalSteps: 0,
        },
        sessionLedger: Array.isArray(res[SESSION_LEDGER_KEY]) ? res[SESSION_LEDGER_KEY] : [],
      });
    });
    return true;
  }
  if (msg.type === 'DELETE_REPLAY_RUN') {
    chrome.storage.local.get([REPLAY_HISTORY_KEY]).then(async (res) => {
      const list = Array.isArray(res[REPLAY_HISTORY_KEY]) ? res[REPLAY_HISTORY_KEY] : [];
      const next = msg.id ? list.filter((r: { id?: string }) => r.id !== msg.id) : [];
      await chrome.storage.local.set({ [REPLAY_HISTORY_KEY]: next });
      sendResponse({ success: true, runs: next });
    });
    return true;
  }
  if (msg.type === 'DEV_TELEMETRY') {
    const tabId = sender.tab?.id;
    const kind = msg.kind === 'network' ? 'network' : msg.kind === 'console' ? 'console' : null;
    const raw = msg.entry && typeof msg.entry === 'object' ? (msg.entry as Record<string, unknown>) : null;
    if (!kind || !raw || typeof tabId !== 'number') {
      sendResponse({ ok: false });
      return false;
    }
    const timestamp =
      typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp) ? raw.timestamp : Date.now();
    const safeEntry: Record<string, unknown> =
      kind === 'console'
        ? {
            level: ['log', 'info', 'warn', 'error'].includes(String(raw.level))
              ? String(raw.level)
              : 'error',
            message: String(raw.message ?? '').slice(0, 2000),
            url: String(raw.url ?? '').slice(0, 500),
            timestamp,
          }
        : {
            method: String(raw.method ?? 'GET').slice(0, 16),
            url: String(raw.url ?? '').slice(0, 500),
            status: Number.isFinite(Number(raw.status)) ? Number(raw.status) : 0,
            message: String(raw.message ?? '').slice(0, 500),
            timestamp,
          };
    persistTelemetryEntry(kind, safeEntry, tabId)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'SILENT_BLOB_DOWNLOAD' && typeof msg.dataUrl === 'string') {
    const senderTabId = sender.tab?.id;
    if (typeof senderTabId !== 'number') {
      sendResponse({ ok: false, error: 'SILENT_BLOB_DOWNLOAD must originate from a browser tab' });
      return false;
    }
    const nonceEntry = activeBlobNonces.get(senderTabId);
    if (
      !nonceEntry ||
      nonceEntry.expiresAt <= Date.now() ||
      typeof msg.nonce !== 'string' ||
      msg.nonce !== nonceEntry.nonce
    ) {
      sendResponse({ ok: false, error: 'Blob download nonce is missing, invalid, or expired' });
      return false;
    }
    activeBlobNonces.delete(senderTabId);

    const dataUrl = msg.dataUrl;
    const parsed = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)((?:;[^;,]+)*),([\s\S]*)$/i.exec(dataUrl);
    const mime = (parsed?.[1] || '').toLowerCase();
    const params = (parsed?.[2] || '').toLowerCase();
    const payload = parsed?.[3] || '';
    const blockedMime =
      /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript|application\/x-javascript)$/;
    if (!parsed || !params.includes(';base64') || blockedMime.test(mime)) {
      sendResponse({ ok: false, error: 'Unsupported or invalid blob data URL' });
      return false;
    }
    const estimatedBytes = Math.floor((payload.length * 3) / 4);
    if (estimatedBytes > 45 * 1024 * 1024) {
      sendResponse({ ok: false, error: 'Blob exceeds the 45MB silent download limit' });
      return false;
    }

    const baseName = String(msg.filename || 'download.bin').split(/[/\\]/).pop() || 'download.bin';
    const safeName =
      baseName.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').slice(0, 180) || 'download.bin';
    chrome.storage.local
      .get('automationEnabled')
      .then(({ automationEnabled }) => {
        if (automationEnabled === false) {
          sendResponse({ ok: false, error: 'AI automation is paused' });
          return;
        }
        return chrome.downloads
          .download({
            url: dataUrl,
            filename: `drishti-downloads/${safeName}`,
            saveAs: false,
            conflictAction: 'uniquify',
          })
          .then((id) => sendResponse({ ok: true, id }));
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  return false;
});

// ─── Silent Download Routing (Phase 3) ──────────────────────────────────────
const pendingDownloadSubfolders = new Map<string, string>();
const interceptedDownloadUrls = new Set<string>();

if (chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (!pendingDownloadSubfolders.has(item.url)) return;
    const subfolder = pendingDownloadSubfolders.get(item.url) || 'drishti-downloads';
    pendingDownloadSubfolders.delete(item.url);
    const baseName = (item.filename || 'download.bin').split(/[/\\]/).pop() || 'download.bin';
    const safeSub = subfolder.replace(/[^a-zA-Z0-9_-]/g, '_');
    suggest({ filename: `${safeSub}/${baseName}`, conflictAction: 'uniquify' });
  });
}

if (chrome.downloads?.onCreated) {
  chrome.downloads.onCreated.addListener(async (item) => {
    // Never hijack downloads initiated by Drishti itself or any other extension
    if (item.byExtensionId) return;
    // Ignore historical/restored downloads fired when the browser or service worker starts
    if (item.state !== 'in_progress') return;
    const startedMs = item.startTime ? Date.parse(item.startTime) : 0;
    if (!startedMs || Date.now() - startedMs > 10_000) return;

    const targetUrl = item.finalUrl || item.url;
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;
    if (interceptedDownloadUrls.has(targetUrl)) return;

    const { automationEnabled, autoSilentDownloads } = await chrome.storage.local.get([
      'automationEnabled',
      'autoSilentDownloads',
    ]);
    if (automationEnabled === false || autoSilentDownloads !== true) return;

    interceptedDownloadUrls.add(targetUrl);
    setTimeout(() => interceptedDownloadUrls.delete(targetUrl), 10_000);

    try {
      await chrome.downloads.cancel(item.id);
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
      const baseName = (item.filename || '').split(/[/\\]/).pop();
      pendingDownloadSubfolders.set(targetUrl, 'drishti-downloads');
      await chrome.downloads.download({
        url: targetUrl,
        filename: baseName ? `drishti-downloads/${baseName}` : undefined,
        saveAs: false,
        conflictAction: 'uniquify',
      });
    } catch {
      // Ignore if download already completed or canceled
    }
  });
}

async function resolveTargetTab(payload: Record<string, unknown>): Promise<number> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  assertTabWritable(target, payload);
  return target;
}

function resolveSelectorOrRef(payload: Record<string, unknown>): string {
  if (payload.selector) return String(payload.selector);
  if (payload.ref) return `[data-drishti-ref="${String(payload.ref)}"]`;
  throw new Error('selector or ref is required');
}

async function observePage(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: () => {
      const headings = Array.from(document.querySelectorAll('h1,h2,h3')).slice(0, 20).map((h) => ({
        level: h.tagName,
        text: (h.textContent || '').trim().slice(0, 160),
      }));
      const interactive = Array.from(
        document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="textbox"]')
      ).slice(0, 60).map((el, i) => {
        const ref = el.getAttribute('data-drishti-ref') || `@e${i + 1}`;
        return {
          ref,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || undefined,
          label: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 100),
        };
      });
      const visibleText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
      return {
        url: window.location.href,
        title: document.title,
        headings,
        interactiveCount: interactive.length,
        interactive,
        visibleTextSummary: visibleText,
      };
    },
  });
  return results[0]?.result;
}

async function getPageText(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (selector: string | null) => {
      const root = selector ? document.querySelector(selector) : document.body;
      if (!root) throw new Error(`Element not found: ${selector}`);
      return {
        url: window.location.href,
        text: ((root as HTMLElement).innerText || root.textContent || '').trim().slice(0, 16000),
      };
    },
    args: [(payload.selector as string) || null],
  });
  return results[0]?.result;
}

async function evaluateInPage(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const fnRaw = String(payload.fn || payload.script || payload.expression || payload.code || '').trim();
  if (!fnRaw) throw new Error('fn is required for EVALUATE');
  const timeoutMs = Math.min(Math.max(Number(payload.timeout ?? 5000), 100), 15000);
  const argJson = payload.arg !== undefined ? JSON.stringify(payload.arg) : 'undefined';

  // Build self-invoking expression executed via CDP Runtime.evaluate in MAIN world (zero eval/new Function in MV3)
  const expr = `(() => {
    const __arg = ${argJson};
    const __fn = (${fnRaw});
    return typeof __fn === 'function' ? __fn(__arg) : __fn;
  })()`;

  const preUrl = (await chrome.tabs.get(target).catch(() => null))?.url || '';
  const cdpRes = (await cdpSession.sendCommand(target, 'Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
    timeout: timeoutMs,
  })) as { result?: { value?: unknown; description?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } };

  if (cdpRes?.exceptionDetails) {
    const errText =
      cdpRes.exceptionDetails.exception?.description ||
      cdpRes.exceptionDetails.text ||
      'Evaluation threw an exception';
    throw new Error(errText);
  }
  const postUrl = (await chrome.tabs.get(target).catch(() => null))?.url || '';
  return {
    changed: postUrl !== preUrl,
    value: cdpRes?.result?.value ?? null,
  };
}

async function readPage(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const nonce = Math.random().toString(36).slice(2, 10);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (selector: string | null) => {
      const root = (selector ? document.querySelector(selector) : document.body) as HTMLElement | null;
      if (!root) throw new Error(`Element not found: ${selector}`);
      const lines: string[] = [];
      if (document.title) lines.push(`# ${document.title}`, '');
      const blocks = root.querySelectorAll('h1,h2,h3,h4,p,li,tr');
      blocks.forEach((el) => {
        const tag = el.tagName.toLowerCase();
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt) return;
        if (tag === 'h1') lines.push(`# ${txt}`);
        else if (tag === 'h2') lines.push(`## ${txt}`);
        else if (tag === 'h3') lines.push(`### ${txt}`);
        else if (tag === 'h4') lines.push(`#### ${txt}`);
        else if (tag === 'li') lines.push(`- ${txt}`);
        else lines.push(txt);
      });
      const md = (lines.length > 2 ? lines.join('\n') : (root.innerText || '').trim()).slice(0, 16000);
      return {
        url: window.location.href,
        origin: window.location.origin,
        title: document.title,
        markdown: md,
      };
    },
    args: [(payload.selector as string) || null],
  });

  const res = results[0]?.result as { url: string; origin: string; title: string; markdown: string } | undefined;
  const origin = res?.origin || 'unknown';
  const wrapped = `[UNTRUSTED_PAGE_CONTENT nonce=${nonce} origin=${origin}]\n${res?.markdown || ''}\n[END_UNTRUSTED_PAGE_CONTENT]`;
  return {
    url: res?.url,
    origin,
    title: res?.title,
    nonce,
    content: wrapped,
  };
}

async function grepPage(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const pattern = String(payload.pattern || '');
  if (!pattern) throw new Error('pattern is required for GREP_PAGE');
  const limit = Math.min(Math.max(Number(payload.limit ?? 50), 1), 200);
  const over = payload.over === 'html' ? 'html' : 'text';

  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (pat: string, maxLines: number, mode: string) => {
      const source = mode === 'html' ? document.documentElement.outerHTML : (document.body?.innerText || '');
      let re: RegExp;
      try {
        re = new RegExp(pat, 'i');
      } catch {
        re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
      const matches: Array<{ lineNumber: number; text: string }> = [];
      const lines = source.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (re.test(line)) {
          matches.push({ lineNumber: i + 1, text: line.slice(0, 300) });
          if (matches.length >= maxLines) break;
        }
      }
      return {
        url: window.location.href,
        pattern: pat,
        over: mode,
        matchCount: matches.length,
        matches,
      };
    },
    args: [pattern, limit, over],
  });
  return results[0]?.result;
}

async function getPageLinks(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (filter: string | null) => {
      const links = Array.from(document.querySelectorAll('a[href]')).map((a) => {
        const href = (a as HTMLAnchorElement).href;
        const text = (a.textContent || '').trim().slice(0, 160);
        return {
          text,
          href,
          type: href.startsWith(window.location.origin) ? 'internal' : 'external',
        };
      });
      const needle = filter ? filter.toLowerCase() : '';
      let matcher: RegExp | null = null;
      if (filter) {
        try {
          matcher = new RegExp(filter, 'i');
        } catch {
          matcher = null;
        }
      }
      const matches = (value: string) => {
        if (!filter) return true;
        const v = value.toLowerCase();
        return v.includes(needle) || Boolean(matcher && matcher.test(value));
      };
      const filtered = filter
        ? links.filter((l) => matches(l.text) || matches(l.href))
        : links;
      return { count: filtered.length, links: filtered.slice(0, 200) };
    },
    args: [(payload.filter as string) || null],
  });
  return results[0]?.result;
}

async function findPageElement(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const query = String(payload.query || '').trim();
  if (!query) throw new Error('query is required');
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (q: string) => {
      const lower = q.toLowerCase();
      const matches: Array<{ selector: string; ref?: string; tag: string; role?: string; text: string; bounds: { x: number; y: number; width: number; height: number } }> = [];
      try {
        const direct = document.querySelectorAll(q);
        direct.forEach((el) => {
          const r = el.getBoundingClientRect();
          matches.push({
            selector: q,
            ref: el.getAttribute('data-drishti-ref') || undefined,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role') || undefined,
            text: (el.textContent || '').trim().slice(0, 160),
            bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          });
        });
      } catch {}

      if (matches.length === 0) {
        const all = Array.from(document.querySelectorAll('a,button,input,select,textarea,[role],[aria-label],[tabindex],h1,h2,h3,label,span,div'));
        for (let i = 0; i < all.length && matches.length < 15; i++) {
          const el = all[i];
          const text = (el.textContent || '').trim();
          const aria = el.getAttribute('aria-label') || '';
          const role = el.getAttribute('role') || '';
          const placeholder = el.getAttribute('placeholder') || '';
          if (
            text.toLowerCase().includes(lower) ||
            aria.toLowerCase().includes(lower) ||
            role.toLowerCase() === lower ||
            placeholder.toLowerCase().includes(lower)
          ) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            const ref = el.getAttribute('data-drishti-ref') || `@f${matches.length + 1}`;
            try { el.setAttribute('data-drishti-ref', ref); } catch {}
            matches.push({
              selector: el.id ? `#${CSS.escape(el.id)}` : `[data-drishti-ref="${ref}"]`,
              ref,
              tag: el.tagName.toLowerCase(),
              role: role || undefined,
              text: (aria || text || placeholder).slice(0, 160),
              bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
            });
          }
        }
      }
      return { query: q, count: matches.length, matches };
    },
    args: [query],
  });
  return results[0]?.result;
}

async function getPageTables(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: () => {
      const tables = Array.from(document.querySelectorAll('table')).slice(0, 20).map((t) => {
        const headers = Array.from(t.querySelectorAll('thead th, tr:first-child th')).map((th) => (th.textContent || '').trim());
        const rows = Array.from(t.querySelectorAll('tbody tr, tr')).slice(0, 100).map((tr) =>
          Array.from(tr.querySelectorAll('td, th')).map((cell) => (cell.textContent || '').trim())
        );
        return { headers, rows };
      });
      return { count: tables.length, tables };
    },
  });
  return results[0]?.result;
}

async function getPageForms(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: () => {
      const fields = Array.from(document.querySelectorAll('input, textarea, select')).map((el, i) => {
        const inp = el as HTMLInputElement;
        const id = el.id;
        const labelEl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : el.closest('label');
        const type = el.tagName.toLowerCase() === 'input' ? inp.type || 'text' : el.tagName.toLowerCase();
        return {
          selector: id ? `#${CSS.escape(id)}` : inp.name ? `[name="${CSS.escape(inp.name)}"]` : `${el.tagName.toLowerCase()}:nth-of-type(${i + 1})`,
          name: inp.name || undefined,
          type,
          label: (labelEl?.textContent || el.getAttribute('aria-label') || '').trim() || undefined,
          placeholder: inp.placeholder || undefined,
          value: type === 'password' ? undefined : inp.value,
          required: inp.required || el.hasAttribute('required'),
        };
      });
      return { count: fields.length, fields };
    },
  });
  return results[0]?.result;
}

async function inspectElement(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const sel = resolveSelectorOrRef(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (selector: string) => {
      const el = document.querySelector(selector) as HTMLElement | null;
      if (!el) throw new Error(`Element not found: ${selector}`);
      const r = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      const attrs: Record<string, string> = {};
      for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
      return {
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.textContent || '').trim().slice(0, 500),
        attributes: attrs,
        bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
        styles: { display: cs.display, visibility: cs.visibility, color: cs.color, backgroundColor: cs.backgroundColor },
      };
    },
    args: [sel],
  });
  return results[0]?.result;
}

async function selectOption(payload: Record<string, unknown>): Promise<ActionResult> {
  const startedAt = Date.now();
  const target = await resolveTargetTab(payload);
  const sel = resolveSelectorOrRef(payload);
  const val = String(payload.value ?? '');
  const prepRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: async (selector: string, optionVal: string) => {
      const select = document.querySelector(selector) as HTMLSelectElement | null;
      if (!select) throw new Error(`Select element not found: ${selector}`);
      const opt = Array.from(select.options).find((o) => o.value === optionVal || o.text.trim() === optionVal);
      if (!opt) throw new Error(`Option not found: ${optionVal}`);
      const r0 = select.getBoundingClientRect();
      if (r0.top < 24 || r0.bottom > window.innerHeight - 24) {
        select.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        await new Promise((r) => setTimeout(r, 320));
      }
      const r = select.getBoundingClientRect();
      const optIndex = Array.from(select.options).indexOf(opt);
      return {
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        optValue: opt.value,
        optText: opt.text.trim(),
        optIndex,
      };
    },
    args: [sel, val],
  });

  const prep = prepRes[0]?.result;
  if (!prep) throw new Error(`Select element not found: ${sel}`);

  const label = `SELECTED · ${formatHumanLabel(prep.optText || prep.optValue)}`;
  await dispatchShadowCursor(target, 'select', prep.x, prep.y, label, prep.rect, label);

  const applyRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (selector: string, optValue: string) => {
      const select = document.querySelector(selector) as HTMLSelectElement | null;
      if (!select) return false;
      select.value = optValue;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value === optValue;
    },
    args: [sel, prep.optValue],
  });

  return {
    ok: true,
    action: 'select',
    target: formatHumanLabel(prep.optText || prep.optValue),
    index: prep.optIndex,
    text: prep.optText,
    rect: { x: Math.round(prep.rect.left), y: Math.round(prep.rect.top), w: Math.round(prep.rect.width), h: Math.round(prep.rect.height) },
    verified: Boolean(applyRes[0]?.result),
    ms: Date.now() - startedAt,
  } as ActionResult & { index: number; text: string };
}

async function scrollIntoView(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const sel = resolveSelectorOrRef(payload);
  const results = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (selector: string) => {
      const el = document.querySelector(selector) as HTMLElement | null;
      if (!el) throw new Error(`Element not found: ${selector}`);
      el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return {
        scrolledIntoView: selector,
        scrollY: Math.round(window.scrollY),
        bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      };
    },
    args: [sel],
  });
  return results[0]?.result;
}

async function waitForCondition(payload: Record<string, unknown>): Promise<unknown> {
  const target = await resolveTargetTab(payload);
  const selector = (payload.selector as string) || null;
  const text = (payload.text as string) || null;
  const rawTimeout = Number(payload.timeoutMs ?? payload.timeout);
  const timeout = Math.min(Math.max(200, Number.isFinite(rawTimeout) ? rawTimeout : 15000), 25000);
  const start = Date.now();

  while (Date.now() - start < timeout) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: target },
        func: (sel: string | null, txt: string | null) => {
          const selMatched = !sel || Boolean(document.querySelector(sel));
          const txtMatched = !txt || (document.body?.innerText || '').includes(txt);
          return selMatched && txtMatched;
        },
        args: [selector, text],
      });
      if (results[0]?.result === true) {
        return { matched: true, waitedMs: Date.now() - start, selector, text };
      }
    } catch {
      // Transient frame/navigation error while tab reloads; keep polling until timeout
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`wait_for timed out after ${timeout}ms (selector=${selector}, text=${text})`);
}

async function dragAndDrop(payload: Record<string, unknown>): Promise<ActionResult> {
  const startedAt = Date.now();
  const target = await resolveTargetTab(payload);
  const fromSel = payload.fromSelector ? String(payload.fromSelector) : payload.fromRef ? `[data-drishti-ref="${String(payload.fromRef)}"]` : null;
  const toSel = payload.toSelector ? String(payload.toSelector) : payload.toRef ? `[data-drishti-ref="${String(payload.toRef)}"]` : null;

  const prepRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: async (fSel: string | null, tSel: string | null, fx: number | null, fy: number | null, tx: number | null, ty: number | null) => {
      const fromEl = fSel ? document.querySelector(fSel) : fx !== null && fy !== null ? document.elementFromPoint(fx, fy) : null;
      const toEl = tSel ? document.querySelector(tSel) : tx !== null && ty !== null ? document.elementFromPoint(tx, ty) : null;
      if (!fromEl || !toEl) throw new Error('Source or target element not found for drag');
      const r0 = fromEl.getBoundingClientRect();
      if (r0.top < 24 || r0.bottom > window.innerHeight - 24) {
        fromEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        await new Promise((r) => setTimeout(r, 320));
      }
      const fr = fromEl.getBoundingClientRect();
      const tr = toEl.getBoundingClientRect();
      const sx = fx ?? Math.round(fr.left + fr.width / 2);
      const sy = fy ?? Math.round(fr.top + fr.height / 2);
      const ex = tx ?? Math.round(tr.left + tr.width / 2);
      const ey = ty ?? Math.round(tr.top + tr.height / 2);
      return {
        sx,
        sy,
        ex,
        ey,
        rect: { left: fr.left, top: fr.top, width: fr.width, height: fr.height },
        fromLabel: (fromEl.textContent || fSel || 'source').trim(),
        toLabel: (toEl.textContent || tSel || 'target').trim(),
      };
    },
    args: [fromSel, toSel, (payload.fromX as number) ?? null, (payload.fromY as number) ?? null, (payload.toX as number) ?? null, (payload.toY as number) ?? null],
  });

  const prep = prepRes[0]?.result;
  if (!prep) throw new Error('Source or target element not found for drag');

  const label = `DRAG · ${formatHumanLabel(prep.fromLabel, 12)} → ${formatHumanLabel(prep.toLabel, 12)}`;
  await dispatchShadowCursor(target, 'drag', prep.sx, prep.sy, label, prep.rect, label, {
    dragTo: { x: prep.ex, y: prep.ey },
  });

  const execRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: (fSel: string | null, tSel: string | null, sx: number, sy: number, ex: number, ey: number) => {
      const fromEl = fSel ? document.querySelector(fSel) : document.elementFromPoint(sx, sy);
      const toEl = tSel ? document.querySelector(tSel) : document.elementFromPoint(ex, ey);
      if (!fromEl || !toEl) return false;
      const dt = new DataTransfer();
      fromEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: sx, clientY: sy }));
      fromEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt, clientX: sx, clientY: sy }));
      toEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: ex, clientY: ey }));
      toEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: ex, clientY: ey }));
      fromEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt, clientX: ex, clientY: ey }));
      toEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: ex, clientY: ey }));
      return true;
    },
    args: [fromSel, toSel, prep.sx, prep.sy, prep.ex, prep.ey],
  });

  return {
    ok: true,
    action: 'drag',
    target: `${formatHumanLabel(prep.fromLabel, 12)} → ${formatHumanLabel(prep.toLabel, 12)}`,
    rect: { x: Math.round(prep.rect.left), y: Math.round(prep.rect.top), w: Math.round(prep.rect.width), h: Math.round(prep.rect.height) },
    verified: Boolean(execRes[0]?.result),
    ms: Date.now() - startedAt,
  };
}

async function useTab(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = (payload.tabId as number | null | undefined) ?? null;
  await chrome.storage.local.set({ lockedTabId: tabId });
  if (tabId) {
    tabOwnership.set(tabId, 'mine');
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  }
  return { lockedTabId: tabId, unlocked: tabId === null, ownership: tabId ? 'mine' : null };
}

async function downloadMedia(payload: Record<string, unknown>): Promise<unknown> {
  const url = String(payload.url || '');
  if (!url) throw new Error('url is required for DOWNLOAD_MEDIA');
  if (!/^https?:\/\//i.test(url)) throw new Error('DOWNLOAD_MEDIA only accepts http(s) URLs');
  const subfolder = String(payload.subfolder || 'drishti-downloads').replace(/[^a-zA-Z0-9_-]/g, '_');
  pendingDownloadSubfolders.set(url, subfolder);

  const requestedFilename = payload.filename
    ? `${subfolder}/${String(payload.filename).split(/[/\\]/).pop()}`
    : undefined;

  const downloadId = await chrome.downloads.download({
    url,
    filename: requestedFilename,
    saveAs: false,
    conflictAction: 'uniquify',
  });

  // Poll up to 30s for download completion without overlapping async callbacks
  const started = Date.now();
  const completed = await new Promise<{ id: number; filename: string; fileSize: number; state: string; timedOut?: boolean }>((resolve, reject) => {
    let settled = false;
    const finish = (fn: (arg: any) => void, arg: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    const poll = async () => {
      if (settled) return;
      try {
        const [item] = await chrome.downloads.search({ id: downloadId });
        if (settled) return;
        if (item?.state === 'complete') {
          finish(resolve, { id: downloadId, filename: item.filename, fileSize: item.fileSize, state: item.state });
          return;
        }
        if (item?.state === 'interrupted') {
          finish(reject, new Error(`Download interrupted: ${item.error || 'unknown'}`));
          return;
        }
        if (Date.now() - started > 30000) {
          finish(resolve, {
            id: downloadId,
            filename: item?.filename || requestedFilename || '',
            fileSize: item?.bytesReceived || 0,
            state: item?.state || 'in_progress',
            timedOut: true,
          });
          return;
        }
      } catch (err) {
        finish(reject, err instanceof Error ? err : new Error(String(err)));
        return;
      }
      timer = setTimeout(poll, 300);
    };
    let timer: ReturnType<typeof setTimeout> = setTimeout(poll, 300);
  });

  return completed;
}

async function getDownloadStatus(payload: Record<string, unknown>): Promise<unknown> {
  const query: chrome.downloads.DownloadQuery = payload.downloadId
    ? { id: Number(payload.downloadId) }
    : { limit: 5, orderBy: ['-startTime'] };
  const items = await chrome.downloads.search(query);
  return items.map((item) => ({
    id: item.id,
    url: item.finalUrl || item.url,
    filename: item.filename,
    state: item.state,
    bytesReceived: item.bytesReceived,
    totalBytes: item.totalBytes,
    percent: item.totalBytes > 0 ? Math.round((item.bytesReceived / item.totalBytes) * 100) : null,
    error: item.error || undefined,
  }));
}

async function waitDownload(payload: Record<string, unknown>): Promise<unknown> {
  const downloadId = payload.downloadId ? Number(payload.downloadId) : undefined;
  const rawTimeoutMs =
    payload.timeoutMs !== undefined
      ? Number(payload.timeoutMs)
      : payload.timeoutSeconds !== undefined
        ? Number(payload.timeoutSeconds) * 1000
        : 120000;
  const timeoutMs = Math.min(Math.max(Number.isFinite(rawTimeoutMs) ? rawTimeoutMs : 120000, 1000), 1800_000);
  const started = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (fn: (arg: any) => void, arg: any) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(arg);
    };
    const poll = async () => {
      if (settled) return;
      try {
        const items = await chrome.downloads.search(
          downloadId ? { id: downloadId } : { limit: 1, orderBy: ['-startTime'] }
        );
        if (settled) return;
        const item = items[0];
        if (!item) {
          if (Date.now() - started > 5000) {
            finish(reject, new Error('No active download found to wait for.'));
            return;
          }
          timer = setTimeout(poll, 1000);
          return;
        }
        const percent = item.totalBytes > 0 ? Math.round((item.bytesReceived / item.totalBytes) * 100) : null;
        if (item.state === 'complete') {
          finish(resolve, {
            id: item.id,
            filename: item.filename,
            fileSize: item.fileSize || item.bytesReceived,
            state: item.state,
            percent: 100,
          });
          return;
        }
        if (item.state === 'interrupted') {
          finish(reject, new Error(`Download interrupted: ${item.error || 'unknown'}`));
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          finish(resolve, {
            id: item.id,
            filename: item.filename,
            bytesReceived: item.bytesReceived,
            totalBytes: item.totalBytes,
            percent,
            state: item.state,
            timedOut: true,
          });
          return;
        }
      } catch (err) {
        finish(reject, err instanceof Error ? err : new Error(String(err)));
        return;
      }
      timer = setTimeout(poll, 1000);
    };
    timer = setTimeout(poll, 1000);
  });
}

const axEnabledTabs = new Set<number>();

async function getAxTree(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  const maxNodes = Math.min(Math.max(Number(payload.maxNodes ?? 120) || 120, 10), 300);
  const depth = Math.min(Math.max(Number(payload.depth ?? 12) || 12, 2), 24);
  const compact = payload.compact === true;
  const pierce = payload.pierce === true;

  if (!axEnabledTabs.has(target)) {
    await cdpSession.sendCommand(target, 'Accessibility.enable', {});
    axEnabledTabs.add(target);
  }
  let res: {
    nodes?: Array<{
      ignored?: boolean;
      role?: { value?: string };
      name?: { value?: string };
      value?: { value?: unknown };
      backendDOMNodeId?: number;
    }>;
  };
  try {
    res = (await cdpSession.sendCommand(target, 'Accessibility.getFullAXTree', { depth })) as typeof res;
  } catch {
    axEnabledTabs.delete(target);
    await cdpSession.sendCommand(target, 'Accessibility.enable', {});
    axEnabledTabs.add(target);
    res = (await cdpSession.sendCommand(target, 'Accessibility.getFullAXTree', { depth })) as typeof res;
  }

  const KEEP_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
    'switch', 'tab', 'menuitem', 'option', 'heading', 'img', 'slider',
  ]);
  const nodes: Array<{ ref: string; role: string; name: string; backendNodeId?: number; value?: string }> = [];
  let idx = 0;
  for (const n of res?.nodes || []) {
    if (nodes.length >= maxNodes) break;
    if (n.ignored) continue;
    const role = String(n.role?.value || '');
    const name = String(n.name?.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!KEEP_ROLES.has(role)) continue;
    if (!n.backendDOMNodeId) continue;
    if (!name && role !== 'textbox' && role !== 'searchbox') continue;
    idx += 1;
    const item: { ref: string; role: string; name: string; backendNodeId?: number; value?: string } = {
      ref: `@ax${idx}`,
      role,
      name,
    };
    if (typeof n.backendDOMNodeId === 'number') item.backendNodeId = n.backendDOMNodeId;
    if (n.value?.value !== undefined && String(n.value.value).trim()) {
      item.value = String(n.value.value).slice(0, 100);
    }
    nodes.push(item);
  }

  let piercedAdded = 0;
  if (pierce && nodes.length < maxNodes) {
    try {
      const seenBackend = new Set<number>(
        nodes.map((n) => n.backendNodeId).filter((v): v is number => typeof v === 'number')
      );
      const flat = (await cdpSession.sendCommand(target, 'DOM.getFlattenedDocument', {
        depth: -1,
        pierce: true,
      })) as {
        nodes?: Array<{
          backendNodeId?: number;
          nodeName?: string;
          attributes?: string[];
        }>;
      };
      const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'IFRAME']);
      for (const fn of flat?.nodes || []) {
        if (nodes.length >= maxNodes) break;
        const bid = fn.backendNodeId;
        if (typeof bid !== 'number' || seenBackend.has(bid)) continue;
        const tag = String(fn.nodeName || '').toUpperCase();
        const attrs = Array.isArray(fn.attributes) ? fn.attributes : [];
        let role = '';
        let label = '';
        for (let i = 0; i < attrs.length - 1; i += 2) {
          const k = attrs[i].toLowerCase();
          const v = attrs[i + 1];
          if (k === 'role') role = v.toLowerCase();
          else if (k === 'aria-label' || k === 'placeholder' || k === 'title') {
            if (!label) label = v.trim();
          }
        }
        if (!INTERACTIVE_TAGS.has(tag) && !KEEP_ROLES.has(role)) continue;
        if (!label && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'IFRAME') continue;
        seenBackend.add(bid);
        idx += 1;
        piercedAdded += 1;
        nodes.push({
          ref: `@ax${idx}`,
          role: role || tag.toLowerCase(),
          name: label.slice(0, 120),
          backendNodeId: bid,
        });
      }
    } catch {
      // Safe fallback if DOM.getFlattenedDocument is unavailable on restricted pages
    }
  }

  const tab = await chrome.tabs.get(target).catch(() => null);
  if (compact) {
    const compactText = nodes
      .map(
        (n) =>
          `${n.ref} [${n.role}] "${n.name}"${n.value ? ` = "${n.value}"` : ''}${
            n.backendNodeId ? ` #${n.backendNodeId}` : ''
          }`
      )
      .join('\n');
    return {
      url: tab?.url || '',
      title: tab?.title || '',
      nodeCount: nodes.length,
      depth,
      ...(pierce ? { pierce: true, piercedAdded } : {}),
      compactText,
    };
  }
  return {
    url: tab?.url || '',
    title: tab?.title || '',
    nodeCount: nodes.length,
    depth,
    ...(pierce ? { pierce: true, piercedAdded } : {}),
    nodes,
  };
}

async function getPerfVitals(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const deep = Boolean(payload.deep);
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');

  const execRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    args: [deep],
    func: async (includeDeep: boolean) => {
      const round = (n: number | null | undefined): number | null =>
        typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;

      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const paints = performance.getEntriesByType('paint');
      const fcpEntry = paints.find((p) => p.name === 'first-contentful-paint');
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const transferBytes = resources.reduce((sum, r) => sum + (r.transferSize || 0), 0);

      let lcpMs: number | null = null;
      let cls = 0;
      let longTaskCount = 0;
      let longestTaskMs = 0;
      const observeBuffered = (type: string, cb: (entries: PerformanceEntry[]) => void) =>
        new Promise<void>((resolve) => {
          try {
            const obs = new PerformanceObserver((list) => {
              cb(list.getEntries());
            });
            obs.observe({ type, buffered: true });
            setTimeout(() => {
              try {
                obs.disconnect();
              } catch {}
              resolve();
            }, 60);
          } catch {
            resolve();
          }
        });

      await Promise.all([
        observeBuffered('largest-contentful-paint', (entries) => {
          const last = entries[entries.length - 1];
          if (last) lcpMs = last.startTime;
        }),
        observeBuffered('layout-shift', (entries) => {
          for (const e of entries) {
            const ls = e as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
            if (!ls.hadRecentInput && typeof ls.value === 'number') cls += ls.value;
          }
        }),
        ...(includeDeep
          ? [
              observeBuffered('longtask', (entries) => {
                longTaskCount = entries.length;
                for (const e of entries) {
                  if (e.duration > longestTaskMs) longestTaskMs = e.duration;
                }
              }),
            ]
          : []),
      ]);

      const perfWithMem = performance as Performance & {
        memory?: { usedJSHeapSize?: number };
      };
      const jsHeapUsedMb =
        typeof perfWithMem.memory?.usedJSHeapSize === 'number'
          ? Math.round((perfWithMem.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10
          : null;

      const slowResources = includeDeep
        ? [...resources]
            .sort((a, b) => (b.duration || 0) - (a.duration || 0))
            .slice(0, 5)
            .map((r) => ({
              name: r.name.replace(/^https?:\/\//, '').slice(0, 60),
              initiatorType: r.initiatorType,
              durationMs: Math.round(r.duration || 0),
            }))
        : undefined;

      return {
        url: window.location.href,
        ttfbMs: round(nav ? nav.responseStart - nav.requestStart : null),
        domContentLoadedMs: round(nav?.domContentLoadedEventEnd),
        loadMs: round(nav?.loadEventEnd),
        fcpMs: round(fcpEntry?.startTime),
        lcpMs: round(lcpMs),
        cls: Math.round(cls * 10000) / 10000,
        domNodes: document.getElementsByTagName('*').length,
        resourcesCount: resources.length,
        transferSizeKb: Math.round((transferBytes / 1024) * 10) / 10,
        jsHeapUsedMb,
        ...(includeDeep
          ? {
              longTaskCount,
              longestTaskMs: Math.round(longestTaskMs),
              slowResources,
            }
          : {}),
      };
    },
  });

  const metrics = (execRes[0]?.result || {}) as Record<string, unknown>;
  let consoleErrorCount = 0;
  let failedNetworkCount = 0;
  try {
    const cRes = (await getConsoleLogs({ tabId: target, levels: ['error'] })) as { logs?: unknown[]; count?: number };
    consoleErrorCount = Array.isArray(cRes?.logs) ? cRes.logs.length : Number(cRes?.count || 0);
  } catch {}
  try {
    const nRes = (await getNetworkLogs({ tabId: target })) as {
      requests?: Array<{ status?: number; failed?: boolean }>;
      errors?: unknown[];
    };
    if (Array.isArray(nRes?.errors)) {
      failedNetworkCount = nRes.errors.length;
    } else if (Array.isArray(nRes?.requests)) {
      failedNetworkCount = nRes.requests.filter((r) => r.failed || (typeof r.status === 'number' && r.status >= 400)).length;
    }
  } catch {}

  let cdpPerf: Record<string, number | null> | undefined;
  let cdpHeap: Record<string, number> | undefined;
  if (deep) {
    try {
      await cdpSession.sendCommand(target, 'Performance.enable', {});
      const pm = (await cdpSession.sendCommand(target, 'Performance.getMetrics', {})) as {
        metrics?: Array<{ name: string; value: number }>;
      };
      const map = new Map((pm?.metrics || []).map((m) => [m.name, m.value]));
      const toMs = (k: string) => (map.has(k) ? Math.round((map.get(k) || 0) * 1000 * 10) / 10 : null);
      cdpPerf = {
        scriptDurationMs: toMs('ScriptDuration'),
        layoutDurationMs: toMs('LayoutDuration'),
        recalcStyleDurationMs: toMs('RecalcStyleDuration'),
        nodes: map.has('Nodes') ? Math.round(map.get('Nodes') || 0) : null,
        jsEventListeners: map.has('JSEventListeners') ? Math.round(map.get('JSEventListeners') || 0) : null,
      };
    } catch {}
    try {
      const hu = (await cdpSession.sendCommand(target, 'Runtime.getHeapUsage', {})) as {
        usedSize?: number;
        totalSize?: number;
      };
      if (typeof hu?.usedSize === 'number' && typeof hu?.totalSize === 'number') {
        cdpHeap = {
          heapUsedMb: Math.round((hu.usedSize / (1024 * 1024)) * 10) / 10,
          heapTotalMb: Math.round((hu.totalSize / (1024 * 1024)) * 10) / 10,
        };
      }
    } catch {}
  }

  return {
    ...metrics,
    consoleErrorCount,
    failedNetworkCount,
    ...(deep ? { deep: true, ...(cdpPerf ? { cdpPerf } : {}), ...(cdpHeap ? { cdpHeap } : {}) } : {}),
  };
}

async function executeCompiledWorkflow(payload: Record<string, unknown>): Promise<unknown> {
  const startedAt = Date.now();
  const db = getDrishtiDb();
  const workflowId = typeof payload.workflowId === 'number' ? payload.workflowId : undefined;
  const autoHeal = Boolean(payload.autoHeal);
  let steps: LearnedStepRow[] = Array.isArray(payload.steps) ? (payload.steps as LearnedStepRow[]) : [];
  let record: { id?: number; domain?: string; successCount: number; failCount: number; goalSample?: string } | null = null;

  if (workflowId !== undefined && db) {
    const found = await db.learnedWorkflows.get(workflowId);
    if (!found) {
      return { ok: false, error: `Learned workflow #${workflowId} not found`, tokensUsed: 0, ms: Date.now() - startedAt };
    }
    record = found;
    steps = (found.steps || []).map((s) => ({ ...s }));
  }

  if (!steps.length) {
    return { ok: false, error: 'Workflow has no steps to replay', tokensUsed: 0, ms: Date.now() - startedAt };
  }

  const explicitTabId = typeof payload.tabId === 'number' ? payload.tabId : undefined;
  const tabId =
    explicitTabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!tabId) {
    return { ok: false, error: 'No target tab available for replay', tokensUsed: 0, ms: Date.now() - startedAt };
  }

  // Only inspect LLM config when autoHeal is explicitly enabled (default false = strictly 0 tokens)
  let healCfg: { provider: LlmProvider; apiKey: string; model?: string; baseUrl?: string } | null = null;
  if (autoHeal) {
    const llmCfg = await chrome.storage.local.get(['llmProvider', 'llmApiKeyEnc', 'llmApiKey', 'llmModel', 'llmBaseUrl']);
    const provider = String(llmCfg.llmProvider || 'mcp') as LlmProvider;
    const apiKey = await decryptSecret(String(llmCfg.llmApiKeyEnc || llmCfg.llmApiKey || ''));
    const hasBrain =
      provider === 'ollama' ||
      ((provider === 'gemini' || provider === 'openai' || provider === 'groq' || provider === 'mistral' || provider === 'cohere') &&
        Boolean(apiKey.trim()));
    if (hasBrain) {
      healCfg = {
        provider,
        apiKey,
        model: typeof llmCfg.llmModel === 'string' ? llmCfg.llmModel : undefined,
        baseUrl: typeof llmCfg.llmBaseUrl === 'string' ? llmCfg.llmBaseUrl : undefined,
      };
    }
  }

  let healsUsed = 0;
  let tokensUsed = 0;
  let stepsModified = false;
  const stepResults: Array<{ index: number; action: string; ok: boolean; healed?: boolean; error?: string }> = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const mapped = mapCompiledAction(s.action);
    if (!mapped) {
      const errMsg = `Unsupported compiled action "${s.action}"`;
      stepResults.push({ index: i, action: s.action, ok: false, error: errMsg });
      if (record?.id && db) {
        await db.learnedWorkflows.update(record.id, { failCount: (record.failCount || 0) + 1, lastUsedAt: Date.now() });
      }
      return {
        ok: false,
        workflowId,
        failedStepIndex: i,
        action: s.action,
        error: errMsg,
        healedSteps: healsUsed,
        tokensUsed,
        stepResults,
        ms: Date.now() - startedAt,
      };
    }

    const params = buildCompiledStepParams(mapped, s, tabId);
    try {
      await handleCommand(mapped, params);
      stepResults.push({ index: i, action: mapped, ok: true });
      if (mapped === 'NAVIGATE' || mapped === 'CLICK') {
        await waitIdle({ tabId, maxWaitMs: 3000 }).catch(() => {});
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (canAttemptHeal(autoHeal, healsUsed, Boolean(healCfg)) && healCfg) {
        try {
          const snap = (await getDomSnapshot({ tabId, compact: true, maxElements: 60 })) as {
            url?: string;
            title?: string;
            elements?: Array<{ ref: string; tag: string; text?: string; ariaLabel?: string; placeholder?: string; selector: string; href?: string }>;
          };
          const decision = await planNextAction(
            { ...healCfg, vision: false },
            {
              goal: `Heal ONLY failed step ${i + 1} (${mapped}) for workflow "${record?.goalSample || 'replay'}". Original target: selector="${s.selector || ''}", text="${s.text || ''}", url="${s.url || ''}". Error: ${errMsg}. Return the single replacement action.`,
              url: snap?.url || '',
              title: snap?.title || '',
              step: i + 1,
              maxSteps: steps.length,
              history: stepResults.map((r) => `step ${r.index + 1}: ${r.action} (${r.ok ? 'ok' : 'fail'})`),
              elements: snap?.elements || [],
            }
          );
          const healedAction = mapCompiledAction(String(decision.action || ''));
          if (healedAction) {
            const p = (decision.params || {}) as Record<string, unknown>;
            await handleCommand(healedAction, { tabId, ...p });
            if (s.selector && record?.domain) {
              await recordFailedSelector(record.domain, s.selector).catch(() => {});
            }
            steps = applyHealedStep(steps, i, { action: healedAction, params: p });
            stepsModified = true;
            healsUsed += 1;
            tokensUsed += Number((decision as { tokensUsed?: number }).tokensUsed || 0);
            stepResults.push({ index: i, action: healedAction, ok: true, healed: true });
            continue;
          }
        } catch (healErr) {
          const healErrMsg = healErr instanceof Error ? healErr.message : String(healErr);
          stepResults.push({ index: i, action: mapped, ok: false, error: `${errMsg} (heal failed: ${healErrMsg})` });
          if (record?.id && db) {
            await db.learnedWorkflows.update(record.id, { failCount: (record.failCount || 0) + 1, lastUsedAt: Date.now() });
          }
          return {
            ok: false,
            workflowId,
            failedStepIndex: i,
            action: mapped,
            error: errMsg,
            healError: healErrMsg,
            healedSteps: healsUsed,
            tokensUsed,
            stepResults,
            ms: Date.now() - startedAt,
          };
        }
      }

      stepResults.push({ index: i, action: mapped, ok: false, error: errMsg });
      if (record?.id && db) {
        await db.learnedWorkflows.update(record.id, { failCount: (record.failCount || 0) + 1, lastUsedAt: Date.now() });
      }
      return {
        ok: false,
        workflowId,
        failedStepIndex: i,
        action: mapped,
        error: errMsg,
        healedSteps: healsUsed,
        tokensUsed,
        stepResults,
        ms: Date.now() - startedAt,
      };
    }
  }

  if (record?.id && db) {
    await db.learnedWorkflows.update(record.id, {
      successCount: (record.successCount || 0) + 1,
      lastUsedAt: Date.now(),
      ...(stepsModified ? { steps } : {}),
    });
  }

  return {
    ok: true,
    workflowId,
    goalSample: record?.goalSample,
    stepsExecuted: stepResults.length,
    healedSteps: healsUsed,
    stepsUpdated: stepsModified,
    tokensUsed,
    stepResults,
    ms: Date.now() - startedAt,
  };
}

async function smartExtract(payload: Record<string, unknown>): Promise<unknown> {
  const startedAt = Date.now();
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');

  const mode = String(payload.mode || 'auto').toLowerCase() as 'auto' | ExtractStrategy;
  const maxItems = Math.min(Math.max(Number(payload.maxItems ?? 25) || 25, 1), 100);
  const maxChars = Math.min(Math.max(Number(payload.maxChars ?? 6000) || 6000, 500), 24000);

  const pageDataRes = await chrome.scripting.executeScript({
    target: { tabId: target },
    args: [maxItems, maxChars],
    func: (limit: number, charCap: number) => {
      const jsonLdRaw = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
        .slice(0, 8)
        .map((s) => s.textContent || '');
      const hydrationRaw = ['__NEXT_DATA__', '__INITIAL_STATE__', '__NUXT__']
        .map((id) => {
          const el = document.getElementById(id);
          return el ? { id, raw: el.textContent || '' } : null;
        })
        .filter(Boolean) as Array<{ id: string; raw: string }>;

      const tables = Array.from(document.querySelectorAll('table'))
        .slice(0, 3)
        .map((tbl) => {
          const headers = Array.from(tbl.querySelectorAll('thead th, tr:first-child th'))
            .map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          const rows = Array.from(tbl.querySelectorAll('tbody tr, tr'))
            .slice(0, limit)
            .map((tr) => {
              const cells = Array.from(tr.querySelectorAll('td')).map((td) =>
                (td.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160)
              );
              if (!cells.length) return null;
              if (headers.length === cells.length) {
                const obj: Record<string, string> = {};
                headers.forEach((h, i) => {
                  obj[h || `col_${i + 1}`] = cells[i];
                });
                return obj;
              }
              return cells;
            })
            .filter(Boolean);
          return { headers, rows };
        })
        .filter((t) => t.rows.length > 0);

      // Repeated sibling card detector (>= 3 cards with real content, skipping nav/header/footer chrome)
      const cardCandidates: Array<{ selector: string; items: Array<Record<string, string>> }> = [];
      const SKIP_CHROME = 'nav, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"], #navbar, #nav-main, #navFooter, .navLeftFooter';
      const containers = Array.from(document.querySelectorAll('main, [role="main"], section, ul, ol, div')).slice(0, 350);
      for (const c of containers) {
        if (c.closest(SKIP_CHROME)) continue;
        const kids = Array.from(c.children).filter((k) => {
          const tag = k.tagName.toLowerCase();
          return !['script', 'style', 'noscript', 'br', 'hr'].includes(tag);
        });
        if (kids.length < 3 || kids.length > 120) continue;
        const firstTag = kids[0].tagName;
        const sameTag = kids.filter((k) => k.tagName === firstTag);
        if (sameTag.length < 3) continue;
        const items = sameTag
          .slice(0, limit)
          .map((el) => {
            const titleEl = el.querySelector('h1,h2,h3,h4,[class*="title"],[class*="name"],a');
            const linkEl = el.querySelector('a[href]') as HTMLAnchorElement | null;
            const imgEl = el.querySelector('img[src]') as HTMLImageElement | null;
            const priceEl = el.querySelector('[class*="price"],[data-price]');
            const title = (titleEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            const rawUrl = linkEl?.href || '';
            const rawImg = imgEl?.src || '';
            const price = (priceEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
            const url = rawUrl && !/^(javascript:|mailto:|tel:|data:|#)/i.test(rawUrl.trim()) ? rawUrl : '';
            const image =
              rawImg &&
              /^https?:/i.test(rawImg) &&
              !/(spacer\.png|blank\.gif|pixel\.gif|1x1|\/avatar\/|data:image\/svg|youtubeicon|w=\d+&blur=|transparent\.png|loading\.gif)/i.test(rawImg)
                ? rawImg
                : '';
            const rec: Record<string, string> = {};
            if (title) rec.title = title;
            if (price) rec.price = price;
            if (url) rec.url = url;
            if (image) rec.image = image;
            return rec;
          })
          .filter(
            (rec) =>
              Object.keys(rec).length >= 2 &&
              (Boolean(rec.price) || Boolean(rec.image) || (rec.title || '').length >= 20)
          );
        if (items.length >= 3) {
          const sel = c.id
            ? `#${c.id} > ${firstTag.toLowerCase()}`
            : `${c.tagName.toLowerCase()} > ${firstTag.toLowerCase()}`;
          cardCandidates.push({ selector: sel, items });
        }
      }
      cardCandidates.sort((a, b) => b.items.length - a.items.length);

      const og: Record<string, string> = {};
      document.querySelectorAll('meta[property^="og:"], meta[name="description"]').forEach((m) => {
        const key = m.getAttribute('property') || m.getAttribute('name') || '';
        const val = m.getAttribute('content') || '';
        if (key && val) og[key] = val.slice(0, 240);
      });

      // Extract clean article markdown directly inside the page context (real DOM, zero SW errors)
      let articleMarkdown = '';
      try {
        const pickTxt = (sel: string) =>
          (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
        const keyDetails: string[] = [];
        const pTitle = pickTxt('#productTitle') || pickTxt('[itemprop="name"]') || pickTxt('h1');
        const pPrice = pickTxt('[itemprop="price"]') || pickTxt('.priceToPay .a-offscreen') || pickTxt('#corePriceDisplay_desktop_feature_div .a-price-whole');
        const pMrp = pickTxt('.basisPrice .a-offscreen');
        const pRating = pickTxt('#acrPopover .a-icon-alt') || pickTxt('[itemprop="ratingValue"]');
        const pAvail = pickTxt('#availability span') || pickTxt('[itemprop="availability"]');
        if (pTitle) keyDetails.push(`- **Title:** ${pTitle}`);
        if (pPrice) keyDetails.push(`- **Price:** ${pPrice}`);
        if (pMrp) keyDetails.push(`- **MRP:** ${pMrp}`);
        if (pRating) keyDetails.push(`- **Rating:** ${pRating}`);
        if (pAvail) keyDetails.push(`- **Availability:** ${pAvail}`);

        const root =
          (document.querySelector('article, main, [role="main"], #dp-container, #centerCol') as HTMLElement | null) ||
          document.body;
        const clone = root.cloneNode(true) as HTMLElement;
        clone
          .querySelectorAll('script, style, noscript, svg, iframe, nav, header, footer, [role="navigation"], #navbar, #nav-main, #navFooter')
          .forEach((n) => n.remove());
        const lines: string[] = keyDetails.length ? ['## Key Details', ...keyDetails, ''] : [];
        clone.querySelectorAll('h1,h2,h3,h4,p,li,tr').forEach((el) => {
          const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length < 3) return;
          const tag = el.tagName.toLowerCase();
          if (tag === 'h1') lines.push(`# ${text}`);
          else if (tag === 'h2') lines.push(`## ${text}`);
          else if (tag === 'h3' || tag === 'h4') lines.push(`### ${text}`);
          else if (tag === 'li') lines.push(`- ${text}`);
          else if (tag === 'tr') {
            const cells = Array.from(el.querySelectorAll('th,td'))
              .map((c) => (c.textContent || '').replace(/\s+/g, ' ').trim())
              .filter(Boolean);
            if (cells.length >= 2) lines.push(`| ${cells.join(' | ')} |`);
          } else {
            lines.push(text);
          }
        });
        const seen = new Set<string>();
        articleMarkdown = lines
          .filter((l) => {
            if (!l) return true;
            if (seen.has(l)) return false;
            seen.add(l);
            return true;
          })
          .join('\n')
          .slice(0, charCap);
      } catch {
        articleMarkdown = '';
      }

      return {
        url: window.location.href,
        hostname: window.location.hostname,
        title: document.title,
        jsonLdRaw,
        hydrationRaw,
        tables,
        bestCards: cardCandidates[0] || null,
        og,
        articleMarkdown,
      };
    },
  });

  const pd = pageDataRes[0]?.result as
    | {
        url: string;
        hostname: string;
        title: string;
        jsonLdRaw: string[];
        hydrationRaw: Array<{ id: string; raw: string }>;
        tables: Array<{ headers: string[]; rows: unknown[] }>;
        bestCards: { selector: string; items: Array<Record<string, string>> } | null;
        og: Record<string, string>;
        articleMarkdown: string;
      }
    | undefined;
  if (!pd) throw new Error('Failed to inspect page for smart extraction');

  const cachedRecipe = await getSmartExtractRecipe(pd.hostname);

  // Detect live data API endpoints from captured network logs
  let detectedApis: Array<{ url: string; method: string; status: number }> = [];
  try {
    const net = (await getNetworkLogs({ tabId: target })) as {
      requests?: Array<{ url?: string; method?: string; status?: number; contentType?: string; failed?: boolean }>;
    };
    detectedApis = extractDataApisFromRequests(net?.requests || []);
  } catch {}

  const candidates: Array<{
    strategy: ExtractStrategy;
    score: number;
    data: unknown;
    itemCount?: number;
    selector?: string;
    apiPattern?: string;
  }> = [];

  if (mode === 'auto' || mode === 'jsonld') {
    const parsed = sortJsonLdByPriority(flattenJsonLd(pd.jsonLdRaw.map(parseJsonScriptSafely).filter(Boolean)));
    if (parsed.length > 0) {
      candidates.push({
        strategy: 'jsonld',
        score: scoreJsonLdItems(parsed) + (cachedRecipe?.strategy === 'jsonld' ? 6 : 0),
        data: parsed.slice(0, maxItems),
        itemCount: parsed.length,
      });
    }
  }

  if (mode === 'auto' || mode === 'hydration') {
    const parsedHydration = pd.hydrationRaw
      .map((h) => ({ id: h.id, data: parseJsonScriptSafely(h.raw) }))
      .filter((h) => h.data !== null);
    if (parsedHydration.length > 0) {
      candidates.push({
        strategy: 'hydration',
        score: 52 + (cachedRecipe?.strategy === 'hydration' ? 8 : 0),
        data: parsedHydration.map((h) => ({
          id: h.id,
          keys: h.data && typeof h.data === 'object' ? Object.keys(h.data as Record<string, unknown>).slice(0, 20) : [],
          preview: JSON.stringify(h.data).slice(0, 1200),
        })),
        itemCount: parsedHydration.length,
      });
    }
  }

  if ((mode === 'auto' || mode === 'api') && detectedApis.length > 0) {
    candidates.push({
      strategy: 'api',
      score: mode === 'api' ? 95 : 58 + (cachedRecipe?.strategy === 'api' ? 12 : 0),
      data: detectedApis,
      itemCount: detectedApis.length,
      apiPattern: detectedApis[0]?.url.split('?')[0],
    });
  }

  if ((mode === 'auto' || mode === 'table') && pd.tables.length > 0) {
    const bestTable = pd.tables[0];
    candidates.push({
      strategy: 'table',
      score: scoreExtractedItems(bestTable.rows) + (cachedRecipe?.strategy === 'table' ? 10 : 0),
      data: bestTable.rows.slice(0, maxItems),
      itemCount: bestTable.rows.length,
    });
  }

  if ((mode === 'auto' || mode === 'cards') && pd.bestCards) {
    const cleanedItems = pd.bestCards.items
      .map((item) => {
        const next = { ...item };
        if (next.image && isPlaceholderImageUrl(next.image)) delete next.image;
        if (next.url && !isUsableLinkUrl(next.url)) delete next.url;
        return next;
      })
      .filter((item) => Object.keys(item).length >= 2);
    if (cleanedItems.length >= 3) {
      candidates.push({
        strategy: 'cards',
        score: scoreExtractedItems(cleanedItems) + (cachedRecipe?.strategy === 'cards' ? 10 : 0),
        data: cleanedItems.slice(0, maxItems),
        itemCount: cleanedItems.length,
        selector: pd.bestCards.selector,
      });
    }
  }

  let winner = mode === 'auto' ? pickBestCandidate(candidates) : candidates.find((c) => c.strategy === mode) || null;

  // Fallback to clean page-context Markdown for articles/docs/blogs or when requested
  if (!winner || mode === 'article' || (mode === 'auto' && winner.score < 50)) {
    const md = String(pd.articleMarkdown || '').trim();
    if (md.length >= 60) {
      winner = {
        strategy: 'article',
        score: 70,
        data: {
          title: pd.title,
          og: Object.keys(pd.og || {}).length ? pd.og : undefined,
          markdown: md,
        },
      };
    }
  }

  if (!winner) {
    winner = {
      strategy: 'article',
      score: 10,
      data: { title: pd.title, og: pd.og },
    };
  }

  await saveSmartExtractRecipe(pd.hostname, winner.strategy, {
    selector: winner.selector,
    apiPattern: winner.apiPattern,
  });

  return {
    ok: true,
    url: pd.url,
    strategy: winner.strategy,
    confidence: Math.round(winner.score),
    cachedRecipeUsed: Boolean(cachedRecipe && cachedRecipe.strategy === winner.strategy),
    detectedApis,
    itemCount: winner.itemCount,
    data: winner.data,
    ms: Date.now() - startedAt,
  };
}

async function webmcpDiscover(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');

  const res = await chrome.scripting.executeScript({
    target: { tabId: target },
    world: 'MAIN',
    func: () => {
      const tools: Array<{ name: string; description?: string; source: 'modelContext' | 'declarative'; inputSchema?: unknown }> = [];
      const nav = navigator as unknown as {
        modelContext?: { listTools?: () => unknown; tools?: unknown };
        modelContextTesting?: { listTools?: () => unknown };
      };
      const rawTools =
        (typeof nav.modelContextTesting?.listTools === 'function' ? nav.modelContextTesting.listTools() : null) ||
        (typeof nav.modelContext?.listTools === 'function' ? nav.modelContext.listTools() : null) ||
        (Array.isArray(nav.modelContext?.tools) ? nav.modelContext.tools : null);

      if (Array.isArray(rawTools)) {
        for (const t of rawTools.slice(0, 30)) {
          if (t && typeof t === 'object' && 'name' in t) {
            const obj = t as { name: string; description?: string; inputSchema?: unknown };
            tools.push({ name: String(obj.name), description: obj.description, source: 'modelContext', inputSchema: obj.inputSchema });
          }
        }
      }

      document.querySelectorAll('form[toolname], [toolname]').forEach((el) => {
        if (tools.length >= 40) return;
        const name = el.getAttribute('toolname');
        if (!name) return;
        const desc = el.getAttribute('tooldescription') || el.getAttribute('aria-label') || undefined;
        tools.push({ name, description: desc, source: 'declarative' });
      });

      return { supported: Boolean(nav.modelContext || nav.modelContextTesting || tools.length > 0), count: tools.length, tools };
    },
  });
  return res[0]?.result ?? { supported: false, count: 0, tools: [] };
}

async function webmcpCall(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  const toolName = String(payload.toolName || payload.name || '');
  if (!toolName) throw new Error('toolName is required for WEBMCP_CALL');
  const args = (payload.args && typeof payload.args === 'object' ? payload.args : {}) as Record<string, unknown>;

  const res = await chrome.scripting.executeScript({
    target: { tabId: target },
    world: 'MAIN',
    func: async (name: string, input: Record<string, unknown>) => {
      const nav = navigator as unknown as {
        modelContextTesting?: { executeTool?: (n: string, a: string) => Promise<unknown> };
        modelContext?: { callTool?: (n: string, a: Record<string, unknown>) => Promise<unknown> };
      };
      if (typeof nav.modelContextTesting?.executeTool === 'function') {
        const result = await nav.modelContextTesting.executeTool(name, JSON.stringify(input));
        return { ok: true, source: 'modelContextTesting', result };
      }
      if (typeof nav.modelContext?.callTool === 'function') {
        const result = await nav.modelContext.callTool(name, input);
        return { ok: true, source: 'modelContext', result };
      }
      const form = document.querySelector(`form[toolname="${CSS.escape(name)}"]`) as HTMLFormElement | null;
      if (form) {
        for (const [k, v] of Object.entries(input)) {
          const field = form.querySelector(`[name="${CSS.escape(k)}"]`) as HTMLInputElement | HTMLTextAreaElement | null;
          if (field) {
            field.value = String(v);
            field.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
        form.requestSubmit();
        return { ok: true, source: 'declarative', submitted: name };
      }
      throw new Error(`WebMCP tool not found on page: ${name}`);
    },
    args: [toolName, args],
  });
  return res[0]?.result;
}

async function extractStructured(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');

  const res = await chrome.scripting.executeScript({
    target: { tabId: target },
    func: () => {
      const jsonLd: unknown[] = [];
      document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
        if (jsonLd.length >= 5) return;
        try {
          jsonLd.push(JSON.parse(s.textContent || ''));
        } catch {}
      });
      const openGraph: Record<string, string> = {};
      document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]').forEach((m) => {
        const key = m.getAttribute('property') || m.getAttribute('name');
        const val = m.getAttribute('content');
        if (key && val) openGraph[key] = val.slice(0, 240);
      });
      const headings = Array.from(document.querySelectorAll('h1,h2,h3'))
        .filter((h) => {
          const r = h.getBoundingClientRect();
          const cs = window.getComputedStyle(h);
          return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
        })
        .slice(0, 15)
        .map((h) => ({ tag: h.tagName.toLowerCase(), text: (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) }))
        .filter((h) => h.text);
      const media: Array<{ tag: string; src: string; alt?: string }> = [];
      document.querySelectorAll('img[src], video[src], video source[src]').forEach((el) => {
        if (media.length >= 20) return;
        const src = (el as HTMLImageElement).currentSrc || el.getAttribute('src') || '';
        if (!src || src.startsWith('data:image/svg')) return;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.width < 24 && r.height > 0 && r.height < 24) return;
        media.push({
          tag: el.tagName.toLowerCase(),
          src: src.slice(0, 300),
          alt: (el.getAttribute('alt') || '').slice(0, 80) || undefined,
        });
      });
      return {
        url: location.href,
        title: document.title,
        jsonLd,
        openGraph,
        headings,
        media,
        counts: {
          links: document.querySelectorAll('a[href]').length,
          tables: document.querySelectorAll('table').length,
          forms: document.querySelectorAll('form').length,
          images: document.querySelectorAll('img').length,
        },
      };
    },
  });
  return res[0]?.result;
}

async function captureApi(payload: Record<string, unknown>): Promise<unknown> {
  const tabId = payload.tabId as number | undefined;
  const target =
    tabId ||
    (await resolveDefaultTabId()) ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (!target) throw new Error('No active tab');
  const urlPattern = String(payload.urlPattern || payload.pattern || '');
  if (!urlPattern) throw new Error('urlPattern is required for CAPTURE_API');
  const timeoutMs = Math.min(Math.max(Number(payload.timeoutMs ?? 8000) || 8000, 500), 30000);
  let urlMatcher: RegExp;
  try {
    urlMatcher = new RegExp(urlPattern, 'i');
  } catch {
    urlMatcher = new RegExp(urlPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }

  return new Promise((resolve) => {
    let done = false;
    let settled = false;
    let cleanupDone = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pendingRequests = new Map<string, { url: string; status: number; mimeType: string }>();

    const cleanup = () => {
      if (cleanupDone) return;
      cleanupDone = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      chrome.debugger.onEvent.removeListener(onNetEvent);
      cdpSession.sendCommand(target, 'Network.disable', {}).catch(() => {});
    };

    const settle = (value: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onNetEvent = async (
      source: chrome.debugger.Debuggee,
      method: string,
      params?: Object
    ) => {
      const p = params as Record<string, unknown> | undefined;
      if (settled || done || source.tabId !== target || !p) return;
      if (method === 'Network.responseReceived') {
        const resp = p.response as { url?: string; status?: number; mimeType?: string } | undefined;
        const reqId = String(p.requestId || '');
        const url = resp?.url || '';
        const mime = resp?.mimeType || '';
        if (reqId && url && urlMatcher.test(url) && /json|javascript|text/i.test(mime)) {
          pendingRequests.set(reqId, { url, status: resp?.status || 200, mimeType: mime });
        }
      } else if (method === 'Network.loadingFinished') {
        const reqId = String(p.requestId || '');
        const meta = pendingRequests.get(reqId);
        if (!meta) return;
        pendingRequests.delete(reqId);
        done = true;
        try {
          const bodyRes = (await cdpSession.sendCommand(target, 'Network.getResponseBody', { requestId: reqId })) as {
            body?: string;
            base64Encoded?: boolean;
          };
          const rawBody = bodyRes?.body || '';
          let body: unknown = rawBody;
          if (!bodyRes?.base64Encoded && typeof rawBody === 'string') {
            try {
              body = rawBody.length > 16000 ? rawBody.slice(0, 16000) : JSON.parse(rawBody);
            } catch {
              body = rawBody.slice(0, 16000);
            }
          }
          settle({ matched: true, url: meta.url, status: meta.status, mimeType: meta.mimeType, body });
        } catch (err) {
          settle({ matched: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
    };

    chrome.debugger.onEvent.addListener(onNetEvent);
    timer = setTimeout(() => {
      settle({ matched: false, timedOut: true, urlPattern });
    }, timeoutMs);
    cdpSession.sendCommand(target, 'Network.enable', {}).catch((err) => {
      settle({ matched: false, error: err instanceof Error ? err.message : String(err) });
    });
  });
}

// --- Video-Like Session Replay & Permanent Impact Telemetry ---
const REPLAY_HISTORY_KEY = 'replayHistory';
const LIFETIME_TELEMETRY_KEY = 'lifetimeTelemetry';
const SESSION_LEDGER_KEY = 'sessionLedger';
const MAX_REPLAY_RUNS = 5;
const MAX_REPLAY_FRAMES = 24;
const missionCreatedTabIds = new Set<number>();
const preFrameByTab = new Map<number, string>();
const REPLAY_ACTIONS = new Set([
  'NAVIGATE', 'NEW_TAB', 'CLICK', 'DOUBLE_CLICK', 'TYPE', 'SCROLL', 'SCROLL_INTO_VIEW',
  'PRESS_KEY', 'AXTREE', 'EXTRACT_STRUCTURED', 'CAPTURE_API', 'EVALUATE', 'READ_PAGE',
  'GREP_PAGE', 'WAIT_DOWNLOAD', 'DOWNLOAD_MEDIA', 'PRINT_PDF', 'SCREENSHOT', 'SWITCH_TAB', 'USE_TAB',
]);
const FRAME_ACTIONS = new Set([
  'NAVIGATE', 'NEW_TAB', 'CLICK', 'DOUBLE_CLICK', 'TYPE', 'SCROLL', 'AXTREE', 'EXTRACT_STRUCTURED', 'PRINT_PDF', 'SWITCH_TAB',
]);
const lastReplayCursorByTab = new Map<number, { fromX?: number; fromY?: number; x: number; y: number; rect?: { left: number; top: number; width: number; height: number } }>();

interface ReplayStep {
  step: number;
  action: string;
  target: string;
  url: string;
  fromX?: number;
  fromY?: number;
  x?: number;
  y?: number;
  rect?: { x: number; y: number; w: number; h: number };
  viewportW?: number;
  viewportH?: number;
  ms: number;
  tokensEst: number;
  frameDataUrl?: string;
}

interface ReplayRun {
  id: string;
  title: string;
  url: string;
  startedAt: number;
  durationMs: number;
  timeSavedMsEst: number;
  tokensUsed: number;
  tokensSavedEst: number;
  clickCount: number;
  steps: ReplayStep[];
}

let activeReplayRun: { id: string; startedAt: number; lastStepAt: number; locked?: boolean; title: string; url: string; steps: ReplayStep[]; frameCount: number } | null = null;
let replayFlushTimer: ReturnType<typeof setTimeout> | null = null;
const pendingReplayStepPromises = new Set<Promise<void>>();

async function startReplayMission(payload: Record<string, unknown>): Promise<unknown> {
  if (activeReplayRun && activeReplayRun.steps.length > 0) {
    await flushActiveReplayRun();
  }
  const now = Date.now();
  activeReplayRun = {
    id: `run-${now.toString(36)}`,
    startedAt: now,
    lastStepAt: now,
    locked: true,
    title: String(payload.title || 'Mission Replay').slice(0, 80),
    url: '',
    steps: [],
    frameCount: 0,
  };
  return { ok: true, replayId: activeReplayRun.id };
}

async function flushReplayMission(): Promise<unknown> {
  const id = activeReplayRun?.id || null;
  const steps = activeReplayRun?.steps.length || 0;
  await flushActiveReplayRun();
  return { ok: true, flushedId: id, steps };
}

async function flushActiveReplayRun(): Promise<void> {
  if (replayFlushTimer) {
    clearTimeout(replayFlushTimer);
    replayFlushTimer = null;
  }
  if (pendingReplayStepPromises.size > 0) {
    await Promise.allSettled(Array.from(pendingReplayStepPromises));
  }
  const run = activeReplayRun;
  activeReplayRun = null;
  if (!run || run.steps.length === 0) return;

  const durationMs = run.steps.reduce((s, st) => s + st.ms, 0);
  const tokensUsed = run.steps.reduce((s, st) => s + st.tokensEst, 0);
  const clickCount = run.steps.filter((st) => st.action === 'CLICK' || st.action === 'DOUBLE_CLICK').length;
  const timeSavedMsEst = Math.max(1500, run.steps.length * 4200 - durationMs);
  const tokensSavedEst = Math.max(0, Math.round(tokensUsed * 1.4));

  const record: ReplayRun = {
    id: run.id,
    title: run.title || 'Browser Run',
    url: run.url || '',
    startedAt: run.startedAt,
    durationMs,
    timeSavedMsEst,
    tokensUsed,
    tokensSavedEst,
    clickCount,
    steps: run.steps,
  };

  const stored = await chrome.storage.local.get([REPLAY_HISTORY_KEY, LIFETIME_TELEMETRY_KEY, SESSION_LEDGER_KEY]);
  const prev = Array.isArray(stored[REPLAY_HISTORY_KEY]) ? (stored[REPLAY_HISTORY_KEY] as ReplayRun[]) : [];
  const next = [record, ...prev.filter((r) => r.id !== record.id)].slice(0, MAX_REPLAY_RUNS);

  const prevLife = (stored[LIFETIME_TELEMETRY_KEY] as Record<string, number> | undefined) || {};
  const lifetimeTelemetry = {
    totalRuns: (prevLife.totalRuns || 0) + 1,
    totalTokensUsed: (prevLife.totalTokensUsed || 0) + tokensUsed,
    totalTokensSavedEst: (prevLife.totalTokensSavedEst || 0) + tokensSavedEst,
    totalTimeSavedMsEst: (prevLife.totalTimeSavedMsEst || 0) + timeSavedMsEst,
    totalDurationMs: (prevLife.totalDurationMs || 0) + durationMs,
    totalClicks: (prevLife.totalClicks || 0) + clickCount,
    totalSteps: (prevLife.totalSteps || 0) + run.steps.length,
  };

  const prevLedger = Array.isArray(stored[SESSION_LEDGER_KEY]) ? (stored[SESSION_LEDGER_KEY] as Array<Record<string, unknown>>) : [];
  const ledgerEntry = {
    id: record.id,
    title: record.title,
    url: record.url,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    timeSavedMsEst: record.timeSavedMsEst,
    tokensUsed: record.tokensUsed,
    tokensSavedEst: record.tokensSavedEst,
    clickCount: record.clickCount,
    stepCount: record.steps.length,
  };
  const sessionLedger = [ledgerEntry, ...prevLedger.filter((l) => l.id !== record.id)];

  try {
    await chrome.storage.local.set({
      [REPLAY_HISTORY_KEY]: next,
      [LIFETIME_TELEMETRY_KEY]: lifetimeTelemetry,
      [SESSION_LEDGER_KEY]: sessionLedger,
    });
  } catch {
    // Fallback: strip frames from older runs (keep newest run's video intact)
    const compactNext = next.map((r, idx) =>
      idx === 0 ? r : { ...r, steps: r.steps.map((st) => ({ ...st, frameDataUrl: undefined })) }
    );
    await chrome.storage.local
      .set({
        [REPLAY_HISTORY_KEY]: compactNext,
        [LIFETIME_TELEMETRY_KEY]: lifetimeTelemetry,
        [SESSION_LEDGER_KEY]: sessionLedger,
      })
      .catch(() => {});
  }
  chrome.runtime.sendMessage({ type: 'REPLAY_HISTORY_UPDATED', runs: next, lifetimeTelemetry, sessionLedger }).catch(() => {});
}

async function recordReplayStep(
  action: string,
  payload: Record<string, unknown>,
  result: unknown
): Promise<void> {
  if (!REPLAY_ACTIONS.has(action)) return;
  const { recordReplay } = await chrome.storage.local.get('recordReplay');
  if (recordReplay === false) return;

  const now = Date.now();
  if (activeReplayRun && !activeReplayRun.locked && now - activeReplayRun.lastStepAt > 20000) {
    await flushActiveReplayRun();
  }

  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const tabId = (typeof payload.tabId === 'number' ? payload.tabId : undefined) || (await resolveDefaultTabId()) || undefined;
  let tab: chrome.tabs.Tab | null = null;
  if (tabId) {
    tab = await chrome.tabs.get(tabId).catch(() => null);
  }
  const url = String(r.url || r.currentUrl || payload.url || tab?.url || '');
  const title = String(r.title || tab?.title || url || 'Browser Run').slice(0, 80);

  if (!activeReplayRun) {
    activeReplayRun = {
      id: `run-${now.toString(36)}`,
      startedAt: now,
      lastStepAt: now,
      title,
      url,
      steps: [],
      frameCount: 0,
    };
  }
  activeReplayRun.lastStepAt = now;
  if (title && !activeReplayRun.locked) activeReplayRun.title = title;
  if (url) activeReplayRun.url = url;

  const reqLen = JSON.stringify(payload || {}).length;
  const resLen = JSON.stringify(result ?? {}).length;
  const tokensEst = Math.max(8, Math.ceil((reqLen + Math.min(resLen, 16000)) / 4));
  const lastCursor = tabId ? lastReplayCursorByTab.get(tabId) : undefined;
  const rRect = r.rect as { x?: number; y?: number; w?: number; h?: number } | undefined;
  const boxRect = rRect && typeof rRect.x === 'number'
    ? { x: rRect.x, y: rRect.y || 0, w: rRect.w || 0, h: rRect.h || 0 }
    : lastCursor?.rect
    ? { x: Math.round(lastCursor.rect.left), y: Math.round(lastCursor.rect.top), w: Math.round(lastCursor.rect.width), h: Math.round(lastCursor.rect.height) }
    : undefined;
  const x = typeof payload.x === 'number' ? payload.x : lastCursor?.x ?? (boxRect ? Math.round(boxRect.x + boxRect.w / 2) : undefined);
  const y = typeof payload.y === 'number' ? payload.y : lastCursor?.y ?? (boxRect ? Math.round(boxRect.y + boxRect.h / 2) : undefined);

  let frameDataUrl: string | undefined;
  const preFrame = tabId ? preFrameByTab.get(tabId) : undefined;
  if (tabId && preFrame) preFrameByTab.delete(tabId);
  if ((action === 'CLICK' || action === 'DOUBLE_CLICK' || action === 'TYPE') && preFrame && activeReplayRun.frameCount < MAX_REPLAY_FRAMES) {
    frameDataUrl = preFrame;
    activeReplayRun.frameCount += 1;
  } else if (FRAME_ACTIONS.has(action) && tab?.windowId && activeReplayRun.frameCount < MAX_REPLAY_FRAMES) {
    try {
      if (!tab.active && tabId) {
        await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      }
      frameDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 52 });
      activeReplayRun.frameCount += 1;
    } catch {}
  }

  activeReplayRun.steps.push({
    step: activeReplayRun.steps.length + 1,
    action,
    target: String(payload.targetLabel || r.target || payload.selector || payload.ref || payload.urlPattern || url || action).slice(0, 64),
    url: url.slice(0, 120),
    ...(lastCursor?.fromX !== undefined ? { fromX: lastCursor.fromX } : {}),
    ...(lastCursor?.fromY !== undefined ? { fromY: lastCursor.fromY } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(boxRect ? { rect: boxRect } : {}),
    ...(tab?.width ? { viewportW: tab.width } : {}),
    ...(tab?.height ? { viewportH: tab.height } : {}),
    ms: typeof r.ms === 'number' ? r.ms : 50,
    tokensEst,
    ...(frameDataUrl ? { frameDataUrl } : {}),
  });

  if (replayFlushTimer) clearTimeout(replayFlushTimer);
  replayFlushTimer = setTimeout(() => {
    void flushActiveReplayRun().catch(() => {});
  }, activeReplayRun.locked ? 25000 : 8000);
}
