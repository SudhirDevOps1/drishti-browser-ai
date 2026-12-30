#!/usr/bin/env node
/**
 * Drishti Browser AI (दृष्टि) — Universal Autonomous Automation CLI Runner
 * Production-grade CLI gateway for Google Antigravity, OpenCode, Claude Code, Cursor & Codex.
 * 
 * Usage:
 *   node drishti-exec.mjs status
 *   node drishti-exec.mjs tabs
 *   node drishti-exec.mjs navigate https://www.google.com
 *   node drishti-exec.mjs click "button[type='submit']"
 *   node drishti-exec.mjs type "input[name='q']" "Arijit Singh songs"
 *   node drishti-exec.mjs dom
 *   node drishti-exec.mjs info
 *   node drishti-exec.mjs screenshot [output_path.png]
 *   node drishti-exec.mjs run "Search Java DSA tutorials and compare top 3 links"
 */

import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = process.env.BRIDGE_WS_PORT || 7483;
function loadLocalToken() {
  if (process.env.BRIDGE_AUTH_TOKEN) return process.env.BRIDGE_AUTH_TOKEN;
  const candidates = [
    path.resolve(process.cwd(), '.drishti-token'),
    path.resolve(__dirname, '../.drishti-token'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const val = fs.readFileSync(p, 'utf8').trim();
        if (val) return val;
      }
    } catch {}
  }
  return '';
}
const DEFAULT_TOKEN = loadLocalToken();
const WS_URL = process.env.BRIDGE_WS_URL || `ws://127.0.0.1:${DEFAULT_PORT}`;
const PIPE_PATH = process.env.BRIDGE_PIPE_PATH || (process.platform === 'win32'
  ? '\\\\.\\pipe\\drishti-bridge'
  : path.join(os.tmpdir(), 'drishti-bridge.sock'));

function parseBoundedInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function executeViaNamedPipe(action, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(PIPE_PATH);
    let settled = false;
    let authenticated = false;
    let buf = '';
    const id = randomUUID();
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`Named Pipe command ${action} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    sock.on('connect', () => {
      sock.write(JSON.stringify({ type: 'auth', token: DEFAULT_TOKEN, client: 'mcp' }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let resp;
        try {
          resp = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authenticated) {
          const type = String(resp?.type || '');
          if (type === 'auth_ok' || type === 'auth:ok' || type === 'auth_ack') {
            authenticated = true;
            sock.write(JSON.stringify({ id, action, payload }) + '\n');
          } else if (type === 'auth_fail' || type === 'auth:fail') {
            finish(reject, new Error('Named Pipe authentication failed (check .drishti-token or BRIDGE_AUTH_TOKEN).'));
            return;
          }
          continue;
        }
        if (resp.id === id) {
          if (resp.success) finish(resolve, resp.result);
          else finish(reject, new Error(resp.error || 'Command failed'));
          return;
        }
      }
    });
    sock.on('error', (err) => finish(reject, err));
    sock.on('close', () => {
      if (!settled) finish(reject, new Error('Named Pipe closed before response'));
    });
  });
}

async function executeBridgeCommand(action, payload = {}, timeoutMs = 25000) {
  try {
    return await executeViaNamedPipe(action, payload, timeoutMs);
  } catch (pipeErr) {
    const msg = pipeErr instanceof Error ? pipeErr.message : String(pipeErr);
    if (!/ENOENT|ECONNREFUSED|EPIPE/i.test(msg)) {
      throw pipeErr;
    }
  }
  return new Promise((resolve, reject) => {
    let ws;
    let settled = false;
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      return reject(new Error(`Could not connect to WebSocket bridge at ${WS_URL}: ${err.message}`));
    }

    const cleanup = () => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const timer = setTimeout(() => {
      fail(new Error(`Command ${action} timed out after ${timeoutMs}ms. Is Chrome/Brave running with the extension active?`));
    }, timeoutMs);

    const id = randomUUID();
    let commandSent = false;
    let responseHandled = false;

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ type: 'auth', token: DEFAULT_TOKEN, client: 'mcp' }));
      } catch (err) {
        fail(new Error(`Failed to send auth to bridge: ${err instanceof Error ? err.message : String(err)}`));
      }
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (!commandSent && msg.type === 'auth:ok') {
          commandSent = true;
          ws.send(JSON.stringify({ id, action, payload }));
          return;
        }
        if (!commandSent && msg.type === 'auth:fail') {
          fail(new Error('Auth failed with bridge (check .drishti-token or BRIDGE_AUTH_TOKEN).'));
          return;
        }
        if (commandSent && !responseHandled && msg.id === id) {
          responseHandled = true;
          if (msg.success) succeed(msg.result);
          else fail(new Error(msg.error || 'Command failed'));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onerror = () => {
      fail(new Error(`Bridge connection refused on ${WS_URL}. Start bridge with 'pnpm bridge:start'.`));
    };
    ws.onclose = () => {
      if (!settled) fail(new Error(`Bridge connection closed before '${action}' completed.`));
    };
  });
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const pretty = rawArgs.includes('--pretty');
  const args = rawArgs.filter((a) => a !== '--pretty');
  const printOut = (obj) => console.log(pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
  const command = (args[0] || 'help').toLowerCase();

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
Drishti Browser AI (दृष्टि) — Universal Automation CLI Runner
==============================================================
Commands:
  status                     Get browser & bridge health, tab counts, and active/target tab
  tabs                       List all open tabs with IDs and titles
  navigate <url>             Navigate target/active tab to URL
  click <selector>           Click element matching CSS selector
  type <selector> <text>     Type text into input/textarea
  scroll <down|up> [amount]  Scroll target/active tab
  dom                        Get semantic DOM snapshot of target tab
  axtree [maxNodes]          Get compact CDP Accessibility Tree (@axN + backendNodeId)
  extract_structured         Extract JSON-LD, OpenGraph, headings, and media URLs
  capture_api <pattern> [ms] Capture matching XHR/Fetch JSON API response via CDP
  webmcp_discover            Discover native WebMCP tools on current page
  webmcp_call <name> [json]  Invoke a WebMCP tool on current page
  info                       Get page metadata, headings, and body text
  eval <js_fn>               Evaluate JS expression/function on target tab
  read [selector] [maxChars] Read scoped page markdown (default maxChars: 2000)
  grep <pattern>             Search visible page text by regex/substring
  wait_for <selector> [ms]   Wait for selector to appear in DOM
  wait_idle [quietMs] [ms]   Wait for SPA DOM mutations to settle (default 350ms quiet, 5s max)
  new_tab [url]              Open a new tab (optionally at URL)
  use_tab <tabId>            Pin commands to a specific tabId
  switch_tab <tabId>         Switch active browser tab
  close_created_tabs         Close all temporary tabs created during the mission (call only when final task finishes)
  replay_start [title]       Start 1 continuous mission video replay across multiple batches
  replay_flush               Finalize & save the active mission video replay
  screenshot [file.png]      Capture high-resolution screenshot
  print_pdf [file.pdf]       Save current page as A4 PDF
  wait_download [timeoutMs]  Wait for active browser download to complete and return file path
  download <url> [filename]  Download a URL directly to Downloads folder
  batch <json|@file.json>    Execute multi-step browser_run array in 1 compact call (--pretty optional)
  doctor                     Run full health check (token, Named Pipe, WS, extension, MCP config)
  run <mission_prompt>       Execute autonomous natural language goal
`);
    process.exit(0);
  }

  try {
    switch (command) {
      case 'status': {
        const status = await executeBridgeCommand('BROWSER_STATUS');
        printOut(status);
        break;
      }

      case 'diagnostics':
      case 'learned': {
        const stats = await executeBridgeCommand('GET_LEARNING_STATS');
        printOut(stats);
        break;
      }

      case 'missions': {
        const res = await executeBridgeCommand('GET_MISSIONS');
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'tabs': {
        const tabs = await executeBridgeCommand('GET_TABS');
        console.log(JSON.stringify(tabs, null, 2));
        break;
      }

      case 'navigate': {
        const url = args[1];
        if (!url) throw new Error('Usage: drishti-exec.mjs navigate <url>');
        const res = await executeBridgeCommand('NAVIGATE', { url });
        console.log(JSON.stringify({ success: true, navigatedTo: url, result: res }, null, 2));
        break;
      }

      case 'click': {
        const selector = args[1];
        if (!selector) throw new Error('Usage: drishti-exec.mjs click <selector>');
        const res = await executeBridgeCommand('CLICK', { selector });
        console.log(JSON.stringify({ success: true, clicked: selector, result: res }, null, 2));
        break;
      }

      case 'hover': {
        const selector = args[1];
        if (!selector) throw new Error('Usage: drishti-exec.mjs hover <selector>');
        const res = await executeBridgeCommand('HOVER', { selector });
        console.log(JSON.stringify({ success: true, hovered: selector, result: res }, null, 2));
        break;
      }

      case 'press': {
        const key = args[1] || 'Enter';
        const res = await executeBridgeCommand('PRESS_KEY', { key });
        console.log(JSON.stringify({ success: true, pressed: key, result: res }, null, 2));
        break;
      }

      case 'type': {
        const selector = args[1];
        const text = args.slice(2).join(' ');
        if (!selector || !text) throw new Error('Usage: drishti-exec.mjs type <selector> <text>');
        const res = await executeBridgeCommand('TYPE', { selector, text, clearFirst: true });
        console.log(JSON.stringify({ success: true, typed: text, selector, result: res }, null, 2));
        break;
      }

      case 'scroll': {
        const direction = String(args[1] || 'down').toLowerCase();
        if (direction !== 'down' && direction !== 'up') {
          throw new Error("Usage: drishti-exec.mjs scroll <down|up> [amount]");
        }
        const amount = parseBoundedInt(args[2], 300, 1, 10000);
        const res = await executeBridgeCommand('SCROLL', { direction, amount });
        console.log(JSON.stringify({ success: true, scrolled: direction, amount, result: res }, null, 2));
        break;
      }

      case 'dom': {
        const allFrames = args.includes('--all-frames');
        const res = await executeBridgeCommand('GET_DOM_SNAPSHOT', allFrames ? { allFrames: true } : {});
        printOut(res);
        break;
      }

      case 'axtree': {
        const pierce = args.includes('--pierce');
        const numArg = args.slice(1).find((a) => !a.startsWith('--'));
        const maxNodes = numArg ? parseInt(numArg, 10) : 120;
        const res = await executeBridgeCommand('AXTREE', {
          maxNodes: Number.isFinite(maxNodes) && maxNodes > 0 ? Math.min(maxNodes, 3000) : 120,
          ...(pierce ? { pierce: true } : {}),
        });
        printOut(res);
        break;
      }

      case 'vitals': {
        const tabIdx = args.indexOf('--tab');
        const tabId = tabIdx >= 0 && args[tabIdx + 1] ? parseInt(args[tabIdx + 1], 10) : undefined;
        const deep = args.includes('--deep');
        const res = await executeBridgeCommand('GET_PERF_VITALS', {
          ...(Number.isFinite(tabId) ? { tabId } : {}),
          ...(deep ? { deep: true } : {}),
        });
        printOut(res);
        break;
      }

      case 'replay_workflow': {
        const id = args[1] ? parseInt(args[1], 10) : NaN;
        if (!Number.isInteger(id) || id <= 0) {
          throw new Error('Usage: drishti-exec.mjs replay_workflow <workflowId> [--auto-heal] [--tab <tabId>]');
        }
        const tabIdx = args.indexOf('--tab');
        const tabId = tabIdx >= 0 && args[tabIdx + 1] ? parseInt(args[tabIdx + 1], 10) : undefined;
        const autoHeal = args.includes('--auto-heal');
        const res = await executeBridgeCommand('REPLAY_COMPILED_WORKFLOW', {
          workflowId: id,
          ...(autoHeal ? { autoHeal: true } : {}),
          ...(Number.isFinite(tabId) ? { tabId } : {}),
        });
        printOut(res);
        break;
      }

      case 'extract_structured': {
        const res = await executeBridgeCommand('EXTRACT_STRUCTURED');
        printOut(res);
        break;
      }

      case 'smart_extract': {
        const modeIdx = args.indexOf('--mode');
        const mode = modeIdx >= 0 && args[modeIdx + 1] ? args[modeIdx + 1] : 'auto';
        const tabIdx = args.indexOf('--tab');
        const tabId = tabIdx >= 0 && args[tabIdx + 1] ? parseInt(args[tabIdx + 1], 10) : undefined;
        const maxIdx = args.indexOf('--max');
        const maxItems = maxIdx >= 0 && args[maxIdx + 1] ? parseInt(args[maxIdx + 1], 10) : undefined;
        const mcIdx = args.indexOf('--max-chars');
        const maxChars = mcIdx >= 0 && args[mcIdx + 1] ? parseInt(args[mcIdx + 1], 10) : undefined;
        const res = await executeBridgeCommand('SMART_EXTRACT', {
          mode,
          ...(Number.isFinite(tabId) ? { tabId } : {}),
          ...(Number.isFinite(maxItems) ? { maxItems } : {}),
          ...(Number.isFinite(maxChars) ? { maxChars } : {}),
        });
        printOut(res);
        break;
      }

      case 'close_created_tabs': {
        const res = await executeBridgeCommand('CLOSE_CREATED_TABS', {});
        printOut(res);
        break;
      }

      case 'replay_start': {
        const title = args.slice(1).join(' ').trim() || 'Mission Replay';
        const res = await executeBridgeCommand('REPLAY_START', { title });
        printOut(res);
        break;
      }

      case 'replay_flush': {
        const res = await executeBridgeCommand('REPLAY_FLUSH', {});
        printOut(res);
        break;
      }

      case 'capture_api': {
        const urlPattern = args[1];
        if (!urlPattern) throw new Error('Usage: drishti-exec.mjs capture_api <urlPattern> [timeoutMs]');
        const timeoutMs = parseBoundedInt(args[2], 8000, 500, 60000);
        const res = await executeBridgeCommand('CAPTURE_API', { urlPattern, timeoutMs }, timeoutMs + 5000);
        printOut(res);
        break;
      }

      case 'webmcp_discover': {
        const res = await executeBridgeCommand('WEBMCP_DISCOVER');
        printOut(res);
        break;
      }

      case 'webmcp_call': {
        const toolName = args[1];
        if (!toolName) throw new Error('Usage: drishti-exec.mjs webmcp_call <toolName> [jsonArgs]');
        let jsonArgs = {};
        if (args[2]) {
          try {
            jsonArgs = JSON.parse(args.slice(2).join(' '));
          } catch {
            throw new Error('webmcp_call jsonArgs must be valid JSON object');
          }
        }
        const res = await executeBridgeCommand('WEBMCP_CALL', { toolName, args: jsonArgs });
        printOut(res);
        break;
      }

      case 'info': {
        const res = await executeBridgeCommand('GET_PAGE_INFO');
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'eval': {
        const fn = args.slice(1).join(' ');
        if (!fn) throw new Error('Usage: drishti-exec.mjs eval <js_fn>');
        const res = await executeBridgeCommand('EVALUATE', { fn });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'read': {
        const selector = args[1] || undefined;
        const maxChars = parseBoundedInt(args[2], 2000, 100, 100000);
        const res = await executeBridgeCommand('READ_PAGE', { ...(selector ? { selector } : {}), maxChars });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'grep': {
        const pattern = args.slice(1).join(' ');
        if (!pattern) throw new Error('Usage: drishti-exec.mjs grep <pattern>');
        const res = await executeBridgeCommand('GREP_PAGE', { pattern, maxMatches: 15 });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'wait_for': {
        const selector = args[1];
        if (!selector) throw new Error('Usage: drishti-exec.mjs wait_for <selector> [timeoutMs]');
        const timeoutMs = parseBoundedInt(args[2], 10000, 100, 60000);
        const res = await executeBridgeCommand('WAIT_FOR', { selector, timeoutMs }, timeoutMs + 5000);
        printOut(res);
        break;
      }

      case 'wait_idle': {
        const quietMs = parseBoundedInt(args[1], 350, 50, 10000);
        const timeoutMs = parseBoundedInt(args[2], 5000, 100, 60000);
        const res = await executeBridgeCommand('WAIT_IDLE', { quietMs, timeoutMs }, timeoutMs + 5000);
        printOut(res);
        break;
      }

      case 'new_tab': {
        const url = args[1];
        const res = await executeBridgeCommand('NEW_TAB', url ? { url } : {});
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'use_tab': {
        const tabId = parseBoundedInt(args[1], 0, 0, Number.MAX_SAFE_INTEGER);
        if (!tabId) throw new Error('Usage: drishti-exec.mjs use_tab <tabId>');
        const res = await executeBridgeCommand('USE_TAB', { tabId });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'switch_tab': {
        const tabId = parseBoundedInt(args[1], 0, 0, Number.MAX_SAFE_INTEGER);
        if (!tabId) throw new Error('Usage: drishti-exec.mjs switch_tab <tabId>');
        const res = await executeBridgeCommand('SWITCH_TAB', { tabId });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'close_tab': {
        const tabId = parseBoundedInt(args[1], 0, 0, Number.MAX_SAFE_INTEGER);
        if (!tabId) throw new Error('Usage: drishti-exec.mjs close_tab <tabId>');
        const res = await executeBridgeCommand('CLOSE_TAB', { tabId });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'print_pdf': {
        const outPath = path.resolve(args[1] || 'page.pdf');
        const res = await executeBridgeCommand('PRINT_PDF', { format: 'A4' }, 30000);
        if (res && res.base64) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, Buffer.from(res.base64, 'base64'));
          console.log(JSON.stringify({ success: true, savedTo: outPath, sizeBytes: Buffer.byteLength(res.base64, 'base64') }, null, 2));
        } else {
          console.log(JSON.stringify({ success: false, error: 'No PDF base64 returned' }));
        }
        break;
      }

      case 'screenshot': {
        const res = await executeBridgeCommand('SCREENSHOT', { format: 'png', quality: 90 });
        if (res && res.base64) {
          const defaultPath = path.resolve(args[1] || 'screenshot.png');
          fs.mkdirSync(path.dirname(defaultPath), { recursive: true });
          fs.writeFileSync(defaultPath, Buffer.from(res.base64, 'base64'));
          console.log(JSON.stringify({
            success: true,
            savedTo: defaultPath,
            size: res.size,
          }, null, 2));
        } else {
          console.log(JSON.stringify({ success: false, error: 'No screenshot base64 returned' }));
        }
        break;
      }

      case 'wait_download': {
        const timeoutMs = parseBoundedInt(args[1], 15000, 500, 120000);
        const res = await executeBridgeCommand('WAIT_DOWNLOAD', { timeoutMs }, timeoutMs + 5000);
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'download': {
        const url = args[1];
        const filename = args[2];
        if (!url) throw new Error('Usage: drishti-exec.mjs download <url> [filename]');
        const res = await executeBridgeCommand('DOWNLOAD_MEDIA', { url, ...(filename ? { filename } : {}) }, 30000);
        printOut(res);
        break;
      }

      case 'batch': {
        const specArg = args.slice(1).join(' ').trim();
        if (!specArg) throw new Error('Usage: drishti-exec.mjs batch <json_array|@steps.json>');
        const rawJson = specArg.startsWith('@')
          ? fs.readFileSync(path.resolve(specArg.slice(1)), 'utf8')
          : specArg;
        const parsed = JSON.parse(rawJson);
        const steps = Array.isArray(parsed) ? parsed : parsed.steps;
        if (!Array.isArray(steps) || steps.length === 0) throw new Error('batch requires non-empty steps array');
        const BATCH_MAP = {
          navigate: 'NAVIGATE', click: 'CLICK', type: 'TYPE', fill: 'TYPE',
          observe: 'OBSERVE', snapshot: 'GET_DOM_SNAPSHOT', extract: 'GET_TEXT',
          tables: 'GET_TABLES', links: 'GET_LINKS', wait: 'WAIT', wait_for: 'WAIT_FOR',
          wait_idle: 'WAIT_IDLE', screenshot: 'SCREENSHOT', verify: 'VERIFY_ACTION',
          evaluate: 'EVALUATE', read: 'READ_PAGE', grep: 'GREP_PAGE', scroll: 'SCROLL',
          scroll_into_view: 'SCROLL_INTO_VIEW', print_pdf: 'PRINT_PDF',
          new_tab: 'NEW_TAB', use_tab: 'USE_TAB', switch_tab: 'SWITCH_TAB', close_tab: 'CLOSE_TAB',
          close_created_tabs: 'CLOSE_CREATED_TABS', replay_start: 'REPLAY_START', replay_flush: 'REPLAY_FLUSH',
          wait_download: 'WAIT_DOWNLOAD', download: 'DOWNLOAD_MEDIA',
          axtree: 'AXTREE', webmcp_discover: 'WEBMCP_DISCOVER',
          webmcp_call: 'WEBMCP_CALL', extract_structured: 'EXTRACT_STRUCTURED',
          smart_extract: 'SMART_EXTRACT', vitals: 'GET_PERF_VITALS',
          replay_workflow: 'REPLAY_COMPILED_WORKFLOW',
          capture_api: 'CAPTURE_API',
        };
        const results = [];
        const vars = {};
        const interpolate = (val) => {
          if (typeof val === 'string') return val.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k) => (k in vars ? vars[k] : `{{${k}}}`));
          if (Array.isArray(val)) return val.map(interpolate);
          if (val && typeof val === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(val)) out[k] = interpolate(v);
            return out;
          }
          return val;
        };
        let prevUrl = '';
        let prevTitle = '';
        const createdTabIds = [];
        let activeBatchTabId = parsed.tabId;
        const closeCreatedTabs = Boolean(parsed.closeCreatedTabs || parsed.autoClose);
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const action = String(step.action || '').toLowerCase();
          const bridgeAction = BATCH_MAP[action];
          if (!bridgeAction) {
            results.push({ step: i + 1, action, ok: false, error: `Unknown batch action: ${action}`, ms: 0 });
            if (parsed.stopOnError !== false) break;
            continue;
          }
          const { action: _a, params: rawParams, saveAs: _s, saveTo: rawSaveTo, expect: stepExpect, ...rest } = step;
          const params = interpolate({ ...rest, ...(rawParams || {}) });
          if (typeof params.tabId === 'string' && /^\d+$/.test(params.tabId.trim())) {
            params.tabId = Number.parseInt(params.tabId.trim(), 10);
          }
          const saveToPath = typeof rawSaveTo === 'string' && rawSaveTo.trim() ? interpolate(rawSaveTo.trim()) : '';
          if (!params.tabId && activeBatchTabId) params.tabId = activeBatchTabId;
          const t0 = Date.now();
          try {
            const r = (await executeBridgeCommand(bridgeAction, params, 30000)) || {};
            if (action === 'new_tab' && typeof r.tabId === 'number') {
              activeBatchTabId = r.tabId;
              createdTabIds.push(r.tabId);
            } else if ((action === 'use_tab' || action === 'switch_tab') && typeof params.tabId === 'number') {
              activeBatchTabId = params.tabId;
            }
            if (step.saveAs) {
              const captured =
                action === 'new_tab' && typeof r.tabId === 'number'
                  ? r.tabId
                  : r.value ?? r.url ?? r.filename ?? r.content ?? r.text ?? r.markdown ?? r.compactText ?? r.tabId ?? '';
              vars[step.saveAs] = typeof captured === 'string' ? captured : JSON.stringify(captured);
            }
            const ms = Date.now() - t0;
            const diff = { ok: true };
            if (saveToPath && action !== 'screenshot' && action !== 'print_pdf') {
              const absOut = path.resolve(saveToPath);
              const payloadStr = typeof r.compactText === 'string'
                ? r.compactText
                : typeof r.content === 'string'
                  ? r.content
                  : JSON.stringify(r, null, 2);
              fs.mkdirSync(path.dirname(absOut), { recursive: true });
              fs.writeFileSync(absOut, payloadStr, 'utf8');
              diff.savedTo = absOut;
              diff.sizeBytes = Buffer.byteLength(payloadStr, 'utf8');
            } else if ((action === 'screenshot' || action === 'print_pdf') && typeof r.base64 === 'string') {
              const buf = Buffer.from(r.base64, 'base64');
              if (typeof params.path === 'string' && params.path.trim()) {
                const savedPath = path.resolve(params.path);
                fs.mkdirSync(path.dirname(savedPath), { recursive: true });
                fs.writeFileSync(savedPath, buf);
                diff.path = savedPath;
              }
              if (action === 'screenshot') diff.format = r.format ?? 'png';
              diff.sizeBytes = buf.length;
            } else {
              if (r.url && r.url !== prevUrl) { diff.urlChanged = { from: prevUrl || null, to: r.url }; prevUrl = String(r.url); }
              if (r.title && r.title !== prevTitle) { diff.titleChanged = { from: prevTitle || null, to: r.title }; prevTitle = String(r.title); }
              if (r.summary) diff.summary = String(r.summary).slice(0, 600);
              if (r.text) diff.text = String(r.text).slice(0, 1000);
              if (r.content) diff.content = String(r.content).slice(0, 2000);
              if (r.markdown) diff.markdown = String(r.markdown).slice(0, 2000);
              if (r.value !== undefined) diff.value = r.value;
              if (Array.isArray(r.matches)) diff.matches = r.matches.slice(0, 15);
              if (Array.isArray(r.elements)) diff.elementCount = r.elements.length;
              if (Array.isArray(r.nodes)) diff.nodes = r.nodes.slice(0, 60);
              if (typeof r.compactText === 'string') diff.compactText = r.compactText;
              if (Array.isArray(r.tools)) diff.tools = r.tools;
              if (r.jsonLd || r.openGraph || r.media) diff.structured = { jsonLd: r.jsonLd, openGraph: r.openGraph, headings: r.headings, media: r.media, counts: r.counts };
              if (r.matched !== undefined) diff.captured = r;
              if (r.clicked) diff.clicked = r.clicked;
              if (r.filename) diff.filename = r.filename;
              if (r.fileSize !== undefined) diff.fileSize = r.fileSize;
              if (r.state) diff.state = r.state;
              if (r.verified !== undefined) diff.verified = r.verified;
            }
            if (stepExpect && typeof stepExpect === 'object') {
              const urlOk = !stepExpect.urlContains || String(r.url || prevUrl).includes(String(stepExpect.urlContains));
              const bodyText = String(r.content || r.text || r.markdown || r.compactText || JSON.stringify(r.value ?? ''));
              const textOk = !stepExpect.textContains || bodyText.toLowerCase().includes(String(stepExpect.textContains).toLowerCase());
              if (!urlOk || !textOk) {
                results.push({
                  step: i + 1,
                  action,
                  ok: false,
                  validationFailed: true,
                  error: !urlOk
                    ? `Expected URL to contain "${stepExpect.urlContains}" (got "${r.url || prevUrl}")`
                    : `Expected output to contain "${stepExpect.textContains}"`,
                  diff,
                  ms,
                });
                if (parsed.stopOnError !== false) break;
                continue;
              }
              diff.expectPassed = true;
            }
            results.push({ step: i + 1, action, ok: true, diff, ms });
          } catch (err) {
            results.push({ step: i + 1, action, ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 });
            if (parsed.stopOnError !== false) break;
          }
        }
        const allOk = results.every((x) => x.ok);
        if (closeCreatedTabs && allOk && createdTabIds.length > 0) {
          for (const tid of createdTabIds) {
            await executeBridgeCommand('CLOSE_TAB', { tabId: tid }, 5000).catch(() => {});
          }
        }
        const totalMs = results.reduce((s, x) => s + x.ms, 0);
        const tokensEst = Math.ceil((rawJson.length + JSON.stringify(results).length) / 4);
        const tokensSavedEst = Math.max(0, Math.round(tokensEst * 1.6));
        const timeSavedMsEst = Math.max(1500, results.length * 4200 - totalMs);
        printOut({
          ok: allOk,
          steps: results.length,
          totalMs,
          ...(closeCreatedTabs && allOk && createdTabIds.length > 0 ? { closedTabIds: createdTabIds } : {}),
          ...(!allOk && createdTabIds.length > 0 ? { keptOpenTabIds: createdTabIds } : {}),
          telemetry: { tokensEst, tokensSavedEst, timeSavedMsEst },
          results,
        });
        break;
      }

      case 'doctor': {
        const home = os.homedir();
        const agyCfg = path.join(home, '.gemini', 'config', 'mcp_config.json');
        const skillPath = path.join(home, '.gemini', 'config', 'skills', 'drishti-browser-agent', 'SKILL.md');
        let mcpRegistered = false;
        let lazyTools = false;
        try {
          const cfg = JSON.parse(fs.readFileSync(agyCfg, 'utf8'));
          const entry = cfg?.mcpServers?.['drishti-browser-ai'];
          mcpRegistered = Boolean(entry);
          lazyTools = entry?.env?.DRISHTI_LAZY_TOOLS === '1';
        } catch {}
        let pipeAlive = false;
        let extStatus = null;
        let connectionError = '';
        try {
          extStatus = await executeViaNamedPipe('BROWSER_STATUS', {}, 2500);
          pipeAlive = true;
        } catch (err) {
          connectionError = err instanceof Error ? err.message : String(err);
          try {
            extStatus = await executeBridgeCommand('BROWSER_STATUS', {}, 2500);
          } catch (wsErr) {
            if (!connectionError) connectionError = wsErr instanceof Error ? wsErr.message : String(wsErr);
          }
        }
        const extensionReachable = Boolean(extStatus && typeof extStatus === 'object' && extStatus.connected);
        printOut({
          ok: extensionReachable && mcpRegistered,
          tokenPresent: /^[a-f0-9]{64}$/i.test(DEFAULT_TOKEN),
          pipePath: PIPE_PATH,
          pipeAlive,
          mcpRegistered,
          lazyTools,
          skillInstalled: fs.existsSync(skillPath),
          extension: extStatus,
          ...(connectionError ? { error: connectionError } : {}),
        });
        break;
      }

      case 'compare': {
        const urls = args.slice(1);
        if (urls.length === 0) throw new Error('Usage: drishti-exec.mjs compare <url1> [url2] [url3]');
        console.log(`[Drishti AI] Batch comparing ${urls.length} URLs concurrently...`);
        const res = await executeBridgeCommand('BATCH_COMPARE', { urls });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'run': {
        const prompt = args.slice(1).join(' ').trim();
        if (!prompt) throw new Error('Usage: drishti-exec.mjs run <mission prompt>');
        const res = await executeBridgeCommand('EXECUTE_NATURAL_TASK', { prompt, mode: 'auto' }, 30000);
        printOut(res);
        break;
      }

      default:
        throw new Error(`Unknown command "${command}". Run 'node drishti-exec.mjs help' for list of commands.`);
    }
  } catch (err) {
    console.error(JSON.stringify({
      success: false,
      error: err.message,
    }, null, 2));
    process.exit(1);
  }
}

main();
