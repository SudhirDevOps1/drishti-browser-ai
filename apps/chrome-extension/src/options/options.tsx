import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { GitHubMetaBadge } from '../components/GitHubMetaBadge';
import { AboutLicensePanel } from '../components/AboutLicensePanel';
import { LearningMemoryCard } from '../components/LearningMemoryCard';
import {
  Key,
  Shield,
  Sliders,
  Check,
  Copy,
  Eye,
  EyeOff,
  Save,
  Radio,
  Sparkles,
  Terminal,
  Activity,
  Globe,
  Lock,
  AlertTriangle,
  ChevronRight,
  Info,
  FlaskConical,
  Camera,
  Search,
  FileText,
  Play,
  Pause,
  ChevronLeft,
  Clock,
  Zap,
  MousePointer2,
  Download,
  Mic,
} from 'lucide-react';
import { exportReplayToWebM } from '../utils/replay-exporter';
import '../styles.css';
import { encryptSecret } from '../utils/secret-vault';

type SettingsTab = 'connection' | 'test-lab' | 'ai-prompt' | 'modes' | 'security' | 'diagnostics' | 'about';

function buildSystemPrompt(wsPort: string): string {
  return `<SYSTEM_INSTRUCTION>
You are an expert AI Browser Automation Agent empowered to inspect, navigate, and control the user's live browser via the Drishti Browser AI Model Context Protocol (MCP) server.

## 1. PLATFORM TOPOLOGY
- Local MCP Server: <path-to-drishti-browser-ai>/apps/mcp-server/dist/index.js
- Primary Transport: Native Messaging (com.drishti.bridge) + Named Pipe (\\\\.\\pipe\\drishti-bridge) — Zero-Token Auto-Start
- Fallback Transport: WebSocket ws://127.0.0.1:${wsPort || '7483'}
- Extension: Drishti Browser AI (v0.1.4) for Chrome, Brave, Edge & Chromium (Persistent CDP)
- Mode: Daily browser profile with user's real sessions, cookies & logins

## 2. MCP CONFIGURATION
Add this to your MCP settings (Antigravity, OpenCode, Claude, Cursor, Codex):
{
  "mcpServers": {
    "drishti-browser-ai": {
      "command": "node",
      "args": ["<path-to-drishti-browser-ai>/apps/mcp-server/dist/index.js"]
    }
  }
}

## 0. ZERO-CLONE SETUP & NATIVE HOST INSTALL (DO NOT CLONE IF ALREADY INSTALLED)
1. First check if Drishti Browser AI is already on disk (look for \`apps/mcp-server/dist/index.js\`). Only clone https://github.com/SudhirDevOps1/drishti-browser-ai.git into a dedicated tools folder if it is NOT installed anywhere on this machine.
2. Inside the Drishti folder, run:
   \`pnpm install && pnpm -r run build && pnpm native:install && pnpm setup:agent -- --client auto\`
   - Registers Native Messaging for Chrome, Brave, Edge & Chromium (no manual bridge start or token copy-paste needed).
   - Configures your AI client MCP entry and installs the \`drishti-browser-agent\` Skill.
3. Tell the user to reload \`extension-ready-to-install/\` once in \`chrome://extensions\` or \`brave://extensions\`.

## 3. TOKEN-EFFICIENT EXECUTION (51 MCP TOOLS · DRISHTI_LAZY_TOOLS=1)
1. **Check Cached Workflows First**: Call \`workflow_match({ query })\` or \`browser_task({ goal })\` to replay cached SQLite flows.
2. **Use \`browser_run({ steps, goal })\` for Multi-Step Flows**: Batch \`navigate\`, \`wait_for\`, \`click\`, \`type\`, \`extract\`, \`tables\`, and \`verify\` into ONE call.
3. **Avoid Redundant Screenshots**: Use \`browser_observe()\`, \`browser_snapshot()\` (\`@eN\` refs), \`browser_read()\`, \`browser_grep()\`, and \`browser_evaluate()\` for targeted extraction; \`browser_screenshot({ path })\` saves to disk with compact ~50-token JSON (pass \`inline: true\` only if image bytes are needed in context), and \`browser_print_pdf({ path })\` exports PDFs.
4. **Tab Isolation, Bridge Power & Human Handoff**: \`browser_new_tab\` returns \`tabId\`; pin your target tab with \`browser_use_tab({ tabId })\`. Users can pause AI or click **Turn OFF** in the Popup to disconnect the Native Host completely. Use \`browser_download()\`, \`browser_confirm()\`, \`browser_request_human_help({ kind, reason })\`, and \`browser_audit({ tool, outcome, since, limit })\`.

## 4. SAFETY & KNOWN LIMITS
- Never read or extract values from type="password" fields; passwords/tokens are redacted from memory.
- Always ask user confirmation before submitting financial checkouts or payments.
- Limits: no \`chrome://\` scripting, no cross-origin iframes, \`browser_batch_compare\` capped at 3 URLs.
</SYSTEM_INSTRUCTION>`;
}

export function OptionsApp() {
  const [activeTab, setActiveTab] = useState<SettingsTab>('connection');
  const [authToken, setAuthToken] = useState<string>('');
  const [showToken, setShowToken] = useState<boolean>(false);
  const [wsPort, setWsPort] = useState<string>('7483');
  const [bridgeTransport, setBridgeTransport] = useState<'auto' | 'websocket'>('auto');
  const [showAdvancedWs, setShowAdvancedWs] = useState<boolean>(false);
  const [automationMode, setAutomationMode] = useState<string>('auto');
  const [browserMode, setBrowserMode] = useState<string>('existing');
  const [allowlist, setAllowlist] = useState<string>('*');
  const [blocklist, setBlocklist] = useState<string>('bank.*, paypal.com, accounts.google.com/signin');
  const [llmProvider, setLlmProvider] = useState<'mcp' | 'ollama' | 'gemini' | 'openai' | 'groq' | 'mistral' | 'cohere'>('mcp');
  const [llmModel, setLlmModel] = useState<string>('');
  const [llmBaseUrl, setLlmBaseUrl] = useState<string>('');
  const [llmApiKey, setLlmApiKey] = useState<string>('');
  const [llmKeyStoredEncrypted, setLlmKeyStoredEncrypted] = useState<boolean>(false);
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
  const [detectingModels, setDetectingModels] = useState<boolean>(false);
  const [testingLlm, setTestingLlm] = useState<boolean>(false);
  const [llmTestResult, setLlmTestResult] = useState<{ ok: boolean; message: string; latencyMs?: number } | null>(null);
  const [llmVision, setLlmVision] = useState<boolean>(true);
  const [llmMaxSteps, setLlmMaxSteps] = useState<number>(30);
  const [llmGuidanceMode, setLlmGuidanceMode] = useState<'do' | 'show'>('do');
  const [hasChanges, setHasChanges] = useState<boolean>(false);
  const [saved, setSaved] = useState<boolean>(false);
  const [testingPing, setTestingPing] = useState<boolean>(false);
  const [pingResult, setPingResult] = useState<{ status: 'idle' | 'success' | 'error'; message: string; latency?: number } | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState<boolean>(false);

  // Live Test Lab states
  const [testingScreenshot, setTestingScreenshot] = useState<boolean>(false);
  const [screenshotData, setScreenshotData] = useState<string | null>(null);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  const [testingDom, setTestingDom] = useState<boolean>(false);
  const [domSnapshotData, setDomSnapshotData] = useState<any | null>(null);
  const [domFilter, setDomFilter] = useState<'all' | 'buttons' | 'inputs' | 'links' | 'headings'>('all');
  const [domSearch, setDomSearch] = useState<string>('');
  const [domViewMode, setDomViewMode] = useState<'tree' | 'json'>('tree');
  const [copiedSelector, setCopiedSelector] = useState<string | null>(null);
  const [testingMission, setTestingMission] = useState<boolean>(false);
  const [missionSteps, setMissionSteps] = useState<string[]>([]);
  const [labFullPage, setLabFullPage] = useState<boolean>(false);
  const [labMissionPrompt, setLabMissionPrompt] = useState<string>('Open Google & search Drishti Browser AI MCP');
  const [labSuiteRunning, setLabSuiteRunning] = useState<boolean>(false);
  const [screenshotSizeKb, setScreenshotSizeKb] = useState<number | null>(null);
  const [micStatus, setMicStatus] = useState<'idle' | 'granted' | 'denied'>('idle');
  const [showMicPromptCard, setShowMicPromptCard] = useState<boolean>(false);
  const [replayRuns, setReplayRuns] = useState<any[]>([]);
  const [sessionLedger, setSessionLedger] = useState<any[]>([]);
  const [lifetimeTelemetry, setLifetimeTelemetry] = useState<any>({
    totalRuns: 0, totalTokensUsed: 0, totalTokensSavedEst: 0, totalTimeSavedMsEst: 0, totalDurationMs: 0, totalClicks: 0, totalSteps: 0,
  });
  const [activeReplayId, setActiveReplayId] = useState<string | null>(null);
  const [replayStepIdx, setReplayStepIdx] = useState<number>(0);
  const [isPlayingReplay, setIsPlayingReplay] = useState<boolean>(false);
  const [replaySpeed, setReplaySpeed] = useState<1 | 2>(1);

  const requestMicrophoneAccess = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setMicStatus('granted');
      setShowMicPromptCard(false);
    } catch {
      setMicStatus('denied');
    }
  };

  useEffect(() => {
    if (window.location.search.includes('mic=1')) {
      setShowMicPromptCard(true);
    }
    chrome.storage.local.get(
      [
        'bridgeAuthToken',
        'bridgeWsPort',
        'bridgeTransport',
        'automationMode',
        'browserMode',
        'domainAllowlist',
        'domainBlocklist',
        'llmProvider',
        'llmModel',
        'llmBaseUrl',
        'llmApiKeyEnc',
        'llmApiKey',
        'llmVision',
        'llmMaxSteps',
        'llmGuidanceMode',
      ],
      (res) => {
        if (res.bridgeAuthToken) setAuthToken(res.bridgeAuthToken);
        if (res.bridgeWsPort) setWsPort(String(res.bridgeWsPort));
        if (res.bridgeTransport === 'websocket' || res.bridgeTransport === 'auto') {
          setBridgeTransport(res.bridgeTransport);
        }
        if (res.automationMode) setAutomationMode(res.automationMode);
        if (res.browserMode) setBrowserMode(res.browserMode);
        if (res.domainAllowlist) setAllowlist(res.domainAllowlist);
        if (res.domainBlocklist) setBlocklist(res.domainBlocklist);
        if (res.llmProvider) setLlmProvider(res.llmProvider);
        if (res.llmModel) setLlmModel(res.llmModel);
        if (res.llmBaseUrl) setLlmBaseUrl(res.llmBaseUrl);
        if (res.llmApiKeyEnc || res.llmApiKey) setLlmKeyStoredEncrypted(true);
        if (typeof res.llmVision === 'boolean') setLlmVision(res.llmVision);
        if (typeof res.llmMaxSteps === 'number') setLlmMaxSteps(res.llmMaxSteps);
        if (res.llmGuidanceMode === 'show' || res.llmGuidanceMode === 'do') setLlmGuidanceMode(res.llmGuidanceMode);
      }
    );
    chrome.runtime.sendMessage({ type: 'GET_REPLAY_HISTORY' }, (res) => {
      if (res?.success) {
        if (Array.isArray(res.runs)) {
          setReplayRuns(res.runs);
          if (res.runs[0]?.id) setActiveReplayId(res.runs[0].id);
        }
        if (res.lifetimeTelemetry) setLifetimeTelemetry(res.lifetimeTelemetry);
        if (Array.isArray(res.sessionLedger)) setSessionLedger(res.sessionLedger);
      }
    });
    const storageListener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      if (changes.replayHistory?.newValue) setReplayRuns(changes.replayHistory.newValue);
      if (changes.lifetimeTelemetry?.newValue) setLifetimeTelemetry(changes.lifetimeTelemetry.newValue);
      if (changes.sessionLedger?.newValue) setSessionLedger(changes.sessionLedger.newValue);
    };
    chrome.storage.onChanged.addListener(storageListener);
    return () => chrome.storage.onChanged.removeListener(storageListener);
  }, []);

  useEffect(() => {
    const activeRun = replayRuns.find((r) => r.id === activeReplayId) || replayRuns[0];
    if (!isPlayingReplay || !activeRun?.steps?.length) return;
    const t = setInterval(() => {
      setReplayStepIdx((idx) => {
        if (idx + 1 >= activeRun.steps.length) {
          setIsPlayingReplay(false);
          return idx;
        }
        return idx + 1;
      });
    }, replaySpeed === 2 ? 450 : 900);
    return () => clearInterval(t);
  }, [isPlayingReplay, replaySpeed, activeReplayId, replayRuns]);

  const handleSave = async () => {
    const payload: Record<string, unknown> = {
      bridgeAuthToken: authToken.trim(),
      bridgeWsPort: parseInt(wsPort, 10) || 7483,
      bridgeTransport,
      automationMode,
      browserMode,
      domainAllowlist: allowlist.trim(),
      domainBlocklist: blocklist.trim(),
      llmProvider,
      llmModel: llmModel.trim(),
      llmBaseUrl: llmBaseUrl.trim(),
      llmVision,
      llmMaxSteps,
      llmGuidanceMode,
    };
    if (llmApiKey.trim()) {
      payload.llmApiKeyEnc = await encryptSecret(llmApiKey.trim());
      setLlmKeyStoredEncrypted(true);
      setLlmApiKey('');
    }
    chrome.storage.local.set(payload, () => {
      chrome.storage.local.remove('llmApiKey');
      setSaved(true);
      setHasChanges(false);
      setTimeout(() => setSaved(false), 3000);
      chrome.runtime.sendMessage({ type: 'RECONNECT' });
    });
  };

  const handleDetectModels = () => {
    setDetectingModels(true);
    setLlmTestResult(null);
    chrome.runtime.sendMessage(
      {
        type: 'DETECT_LLM_MODELS',
        provider: llmProvider,
        baseUrl: llmBaseUrl.trim(),
        apiKey: llmApiKey.trim(),
      },
      (res) => {
        setDetectingModels(false);
        if (res?.ok && Array.isArray(res.models)) {
          setDetectedModels(res.models);
          if (!llmModel.trim() && res.models[0]) {
            setLlmModel(res.models[0]);
            setHasChanges(true);
          }
          setLlmTestResult({ ok: true, message: `Detected ${res.models.length} models` });
        } else {
          setLlmTestResult({ ok: false, message: res?.message || 'Failed to detect models' });
        }
      }
    );
  };

  const handleTestLlm = () => {
    setTestingLlm(true);
    setLlmTestResult(null);
    chrome.runtime.sendMessage(
      {
        type: 'TEST_LLM_CONNECTION',
        provider: llmProvider,
        baseUrl: llmBaseUrl.trim(),
        model: llmModel.trim(),
        apiKey: llmApiKey.trim(),
      },
      (res) => {
        setTestingLlm(false);
        if (res?.models?.length) setDetectedModels(res.models);
        setLlmTestResult({
          ok: !!res?.ok,
          message: res?.message || 'Connection test failed',
          latencyMs: res?.latencyMs,
        });
      }
    );
  };

  const handleTestBridge = () => {
    setTestingPing(true);
    setPingResult(null);

    const token = authToken.trim();
    const port = parseInt(wsPort, 10) || 7483;

    // Immediately persist current credentials to chrome.storage
    chrome.storage.local.set({ bridgeAuthToken: token, bridgeWsPort: port });

    chrome.runtime.sendMessage(
      { type: 'TEST_CONNECTION', token, port },
      (res) => {
        setTestingPing(false);
        if (res && res.success) {
          setPingResult({
            status: 'success',
            message: `Bridge connected & authenticated (${res.latency}ms) — Ready for Antigravity & OpenCode!`,
            latency: res.latency,
          });
        } else {
          setPingResult({
            status: 'error',
            message: res?.error || `Connection refused on ws://127.0.0.1:${port}. Make sure bridge is running with 'pnpm bridge:start'`,
          });
        }
      }
    );
  };

  const handleTestScreenshot = () => {
    setTestingScreenshot(true);
    setScreenshotData(null);
    setScreenshotError(null);
    setScreenshotSizeKb(null);
    chrome.runtime.sendMessage({ type: 'TAKE_SCREENSHOT_LIVE', fullPage: labFullPage }, (res) => {
      setTestingScreenshot(false);
      if (res && res.success && res.data) {
        const b64 = res.data.base64 || (typeof res.data === 'string' ? res.data : null);
        if (b64) {
          const formatted = b64.startsWith('data:image') ? b64 : `data:image/png;base64,${b64}`;
          setScreenshotData(formatted);
          setScreenshotSizeKb(Math.round((b64.length * 0.75) / 1024));
        } else {
          setScreenshotError('No viewport image captured');
        }
      } else {
        setScreenshotError(res?.error || 'Viewport capture failed (ensure browser window is visible)');
      }
    });
  };

  const handleTestDom = () => {
    setTestingDom(true);
    setDomSnapshotData(null);
    chrome.runtime.sendMessage({ type: 'GET_DOM_SNAPSHOT_LIVE' }, (res) => {
      setTestingDom(false);
      if (res && res.success && res.data) {
        setDomSnapshotData(res.data);
      }
    });
  };

  const handleCopySelector = (sel: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    navigator.clipboard.writeText(sel);
    setCopiedSelector(sel);
    setTimeout(() => setCopiedSelector(null), 2000);
  };

  const handleTestHighlight = (sel: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    chrome.runtime.sendMessage({
      type: 'COMMAND',
      action: 'CLICK',
      payload: { selector: sel },
    });
  };

  const handleTestMission = () => {
    const goal = labMissionPrompt.trim() || 'Open Google & search Drishti Browser AI MCP';
    setTestingMission(true);
    setMissionSteps([`Initializing autonomous mission: ${goal}`]);

    chrome.runtime.sendMessage(
      {
        type: 'EXECUTE_NATURAL_TASK',
        payload: { prompt: goal, mode: 'auto' },
      },
      (res) => {
        setTestingMission(false);
        if (res && res.steps) {
          setMissionSteps(res.steps);
        } else {
          setMissionSteps(['Mission completed successfully']);
        }
      }
    );
  };

  const handleRunAllLabTests = () => {
    setLabSuiteRunning(true);
    handleTestBridge();
    setTimeout(() => handleTestScreenshot(), 250);
    setTimeout(() => {
      handleTestDom();
      setLabSuiteRunning(false);
    }, 650);
  };

  const handleClearLab = () => {
    setPingResult(null);
    setScreenshotData(null);
    setScreenshotError(null);
    setScreenshotSizeKb(null);
    setDomSnapshotData(null);
    setMissionSteps([]);
  };

  const handleCopyPrompt = () => {
    navigator.clipboard.writeText(buildSystemPrompt(wsPort));
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 2500);
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setAuthToken(text.trim());
        setHasChanges(true);
      }
    } catch {
      // Ignore
    }
  };

  return (
    <div className="min-h-screen bg-[#060a12] text-slate-100 font-sans selection:bg-blue-600 selection:text-white">
      {/* Top Application Bar */}
      <header className="border-b border-slate-800/80 bg-[#090e1a]/80 backdrop-blur-md sticky top-0 z-40">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-cyan-500 via-blue-600 to-indigo-600 p-[1.5px] shadow-[0_0_20px_rgba(56,189,248,0.3)] flex items-center justify-center">
              <div className="w-full h-full bg-[#080d19] rounded-[10px] flex items-center justify-center">
                <Sparkles className="w-4 h-4 text-cyan-400" />
              </div>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-extrabold text-sm tracking-tight text-white">Drishti Browser AI</span>
                <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-400 border border-blue-500/30">
                  v0.1.4
                </span>
              </div>
              <p className="text-[11px] text-slate-400 font-medium">Native MCP Browser Gateway (Chrome, Brave, Edge)</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={requestMicrophoneAccess}
              className={`btn-interactive flex items-center gap-1.5 text-xs font-bold py-2 px-3.5 rounded-xl border transition ${
                micStatus === 'granted'
                  ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                  : micStatus === 'denied'
                  ? 'bg-rose-950/60 border-rose-500/40 text-rose-300'
                  : showMicPromptCard
                  ? 'bg-cyan-600 border-cyan-400 text-white animate-pulse'
                  : 'bg-slate-900 border-slate-700 text-slate-300 hover:text-cyan-300'
              }`}
              title="Grant microphone permission for Sidepanel Voice Commands"
            >
              <Mic className="w-3.5 h-3.5" />
              <span>
                {micStatus === 'granted'
                  ? 'Mic Granted'
                  : micStatus === 'denied'
                  ? 'Mic Blocked'
                  : 'Enable Voice Mic'}
              </span>
            </button>
            {hasChanges && (
              <span className="text-[11px] font-bold text-amber-400 animate-pulse flex items-center gap-1.5 bg-amber-950/40 px-2.5 py-1 rounded-full border border-amber-500/30">
                <AlertTriangle className="w-3 h-3 text-amber-400" />
                Unsaved changes
              </span>
            )}
            <button
              onClick={handleSave}
              className="btn-interactive flex items-center gap-2 bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-500 text-white font-bold text-xs py-2 px-5 rounded-xl shadow-[0_4px_15px_rgba(59,130,246,0.35)]"
            >
              {saved ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Save className="w-3.5 h-3.5" />}
              <span>{saved ? 'Saved Successfully!' : 'Save Changes'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Two-Column Layout */}
      <main className="max-w-6xl mx-auto px-6 py-8">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-8 items-start">
          {/* Left Navigation Sidebar */}
          <aside className="md:col-span-3 space-y-1.5">
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-400 px-3 py-1 mb-2">
              Settings Catalog
            </div>

            {[
              { id: 'connection', label: 'Connection & Bridge', icon: Key, badge: 'Auto' },
              { id: 'test-lab', label: 'Interactive Live Test Lab', icon: FlaskConical, badge: 'LIVE' },
              { id: 'ai-prompt', label: 'AI Agent Auto-Connect', icon: Sparkles, badge: 'v0.1.4' },
              { id: 'modes', label: 'Automation Scopes', icon: Sliders },
              { id: 'security', label: 'Security & Boundaries', icon: Shield },
              { id: 'diagnostics', label: 'Telemetry & Status', icon: Activity },
              { id: 'about', label: 'About & License', icon: Info, badge: 'MIT' },
            ].map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id as SettingsTab)}
                  className={`btn-interactive w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all text-left ${
                    isActive
                      ? 'bg-blue-600/15 border border-blue-500/40 text-blue-300 shadow-sm'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/60 border border-transparent'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <Icon className={`w-4 h-4 ${isActive ? 'text-blue-400' : 'text-slate-400'}`} />
                    <span>{tab.label}</span>
                  </div>
                  {tab.badge ? (
                    <span className="text-[9px] uppercase px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/30">
                      {tab.badge}
                    </span>
                  ) : (
                    <ChevronRight className={`w-3.5 h-3.5 opacity-40 ${isActive ? 'opacity-100 text-blue-400' : ''}`} />
                  )}
                </button>
              );
            })}

            <div className="pt-6 px-3 space-y-3">
              <div className="p-3.5 rounded-xl bg-slate-900/50 border border-slate-800 text-[11px] text-slate-400 space-y-2">
                <div className="font-bold text-slate-300 flex items-center gap-1.5">
                  <Info className="w-3.5 h-3.5 text-blue-400" />
                  Quick Tip
                </div>
                <p className="leading-relaxed">
                  Start your local MCP server with <code className="text-cyan-400 font-mono">pnpm mcp:start</code> to begin automating Chrome.
                </p>
              </div>
              <GitHubMetaBadge variant="card" />
            </div>
          </aside>

          {/* Right Active Content Panel */}
          <section className="md:col-span-9 space-y-6">
            {/* Tab: Interactive Live Test Lab */}
            {activeTab === 'test-lab' && (
              <div className="card-linear rounded-2xl p-6 space-y-6 animate-in fade-in duration-200">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-5">
                  <div>
                    <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                      <FlaskConical className="w-5 h-5 text-cyan-400" />
                      Interactive Live AI Test Lab
                    </h2>
                    <p className="text-xs text-slate-400 mt-1">
                      Directly verify how AI agents interact with your Chrome/Brave browser in real time.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleRunAllLabTests}
                      disabled={labSuiteRunning || testingPing || testingScreenshot || testingDom}
                      className="btn-interactive text-[11px] font-bold px-3 py-1.5 rounded-lg bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white shadow disabled:opacity-50 inline-flex items-center gap-1.5"
                    >
                      <Play className="w-3.5 h-3.5" />
                      {labSuiteRunning ? 'Running Suite...' : 'Run Full Suite'}
                    </button>
                    <button
                      type="button"
                      onClick={handleClearLab}
                      className="btn-interactive text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 transition"
                    >
                      Clear
                    </button>
                    <span className="px-2.5 py-1 rounded-full text-[10px] font-black uppercase bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                      Live Diagnostics
                    </span>
                  </div>
                </div>

                {/* 4 Interactive Test Cards */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Test 1: Ping & Handshake */}
                  <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-white flex items-center gap-1.5">
                        <Radio className="w-4 h-4 text-cyan-400" />
                        1. Bridge Handshake
                      </span>
                      <button
                        onClick={handleTestBridge}
                        disabled={testingPing}
                        className="btn-interactive text-[11px] font-bold px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white shadow"
                      >
                        {testingPing ? 'Testing...' : 'Run Ping'}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Measures round-trip latency to local WebSocket bridge (:7483) and verifies auth token.
                    </p>
                    {pingResult && (
                      <div className={`p-2.5 rounded-lg text-[11px] font-mono ${pingResult.status === 'success' ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-800/50' : 'bg-rose-950/40 text-rose-300 border border-rose-800/50'}`}>
                        {pingResult.message}
                      </div>
                    )}
                  </div>

                  {/* Test 2: Live Viewport / Full-Page CDP Screenshot */}
                  <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 hover:border-indigo-500/30 transition space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-white flex items-center gap-1.5">
                        <Camera className="w-4 h-4 text-indigo-400" />
                        2. Live Tab Screenshot
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setLabFullPage((v) => !v)}
                          className={`text-[10px] font-bold px-2 py-1 rounded-md border transition ${
                            labFullPage
                              ? 'bg-cyan-950/70 border-cyan-500/50 text-cyan-300'
                              : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                          }`}
                          title="Toggle CDP Full-Page Capture (captureBeyondViewport)"
                        >
                          {labFullPage ? 'Full-Page' : 'Viewport'}
                        </button>
                        <button
                          onClick={handleTestScreenshot}
                          disabled={testingScreenshot}
                          className="btn-interactive text-[11px] font-bold px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white shadow"
                        >
                          {testingScreenshot ? 'Capturing...' : labFullPage ? 'Capture Full' : 'Capture'}
                        </button>
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Captures either the visible viewport or full scrollable page via CDP <code className="text-indigo-300">Page.captureScreenshot</code>.
                    </p>
                    {screenshotData ? (
                      <div className="mt-2 rounded-lg overflow-hidden border border-slate-700 max-h-48 relative group shadow-lg">
                        <img src={screenshotData} alt="Live Tab Capture" className="w-full object-cover" />
                        <div className="absolute bottom-1.5 right-1.5 flex items-center gap-1.5">
                          {screenshotSizeKb !== null && (
                            <span className="bg-black/85 text-[9px] text-cyan-300 px-2 py-0.5 rounded font-mono border border-cyan-500/30">
                              {screenshotSizeKb} KB {labFullPage ? 'Full' : 'View'}
                            </span>
                          )}
                          <a
                            href={screenshotData}
                            download={`drishti-capture-${Date.now().toString(36)}.png`}
                            className="bg-black/85 hover:bg-indigo-900 text-[9px] text-emerald-300 px-2 py-0.5 rounded font-mono border border-emerald-500/30 transition"
                          >
                            Save PNG
                          </a>
                        </div>
                      </div>
                    ) : screenshotError ? (
                      <div className="mt-2 p-2.5 rounded-lg bg-amber-950/40 border border-amber-800/50 text-[11px] text-amber-300 flex items-center gap-2">
                        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                        <span>{screenshotError}</span>
                      </div>
                    ) : (
                      <div
                        onClick={handleTestScreenshot}
                        className="mt-2 p-3 rounded-lg border border-dashed border-slate-800 hover:border-indigo-500/40 bg-[#060a12]/50 text-center text-slate-500 hover:text-indigo-400 text-[11px] cursor-pointer transition flex items-center justify-center gap-2"
                      >
                        <Camera className="w-3.5 h-3.5" />
                        <span>Click "Capture Viewport" to render live screenshot</span>
                      </div>
                    )}
                  </div>

                  {/* Test 3: Semantic DOM Snapshot */}
                  <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-white flex items-center gap-1.5">
                        <FileText className="w-4 h-4 text-emerald-400" />
                        3. Extract Semantic DOM
                      </span>
                      <button
                        onClick={handleTestDom}
                        disabled={testingDom}
                        className="btn-interactive text-[11px] font-bold px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white shadow"
                      >
                        {testingDom ? 'Inspecting...' : 'Extract DOM'}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Extracts page title, headings, links count, and structure without sending raw HTML.
                    </p>
                    {domSnapshotData && (
                      <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800 text-xs space-y-3">
                        {/* Title & URL Banner */}
                        <div className="flex items-center justify-between border-b border-slate-800/80 pb-2 gap-2">
                          <div className="flex items-center gap-1.5 text-white font-medium truncate max-w-xs">
                            <Globe className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                            <span className="truncate">{domSnapshotData.title || 'Untitled Page'}</span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <div className="flex items-center bg-slate-900 rounded-lg p-0.5 border border-slate-800 text-[10px]">
                              <button
                                onClick={() => setDomViewMode('tree')}
                                className={`px-2 py-0.5 rounded font-semibold transition ${
                                  domViewMode === 'tree'
                                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                                    : 'text-slate-400 hover:text-white'
                                }`}
                              >
                                Tree View
                              </button>
                              <button
                                onClick={() => setDomViewMode('json')}
                                className={`px-2 py-0.5 rounded font-semibold transition ${
                                  domViewMode === 'json'
                                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                                    : 'text-slate-400 hover:text-white'
                                }`}
                              >
                                JSON View
                              </button>
                            </div>
                          </div>
                        </div>

                        {/* Search & Filter Bar */}
                        <div className="space-y-2">
                          <div className="relative">
                            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                            <input
                              type="text"
                              value={domSearch}
                              onChange={(e) => setDomSearch(e.target.value)}
                              placeholder="Search elements by text, tag or selector..."
                              className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-900/80 border border-slate-700/80 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                            />
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                            {(
                              [
                                { key: 'all', label: `All (${domSnapshotData.elements?.length || 0})` },
                                { key: 'buttons', label: `Buttons (${domSnapshotData.elements?.filter((e: any) => e.tag === 'button' || e.role === 'button').length || 0})` },
                                { key: 'inputs', label: `Inputs (${domSnapshotData.elements?.filter((e: any) => e.tag === 'input' || e.tag === 'textarea' || e.tag === 'select').length || 0})` },
                                { key: 'links', label: `Links (${domSnapshotData.elements?.filter((e: any) => e.tag === 'a' || e.role === 'link').length || 0})` },
                                { key: 'headings', label: `Headings (${domSnapshotData.headings?.length || 0})` },
                              ] as const
                            ).map((tab) => (
                              <button
                                key={tab.key}
                                onClick={() => setDomFilter(tab.key)}
                                className={`px-2 py-1 rounded-md font-semibold transition ${
                                  domFilter === tab.key
                                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                                    : 'bg-slate-900 text-slate-400 hover:text-slate-200 border border-slate-800'
                                }`}
                              >
                                {tab.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* Elements List View OR JSON View */}
                        {domViewMode === 'json' ? (
                          <div className="space-y-2">
                            <div className="flex justify-end">
                              <button
                                onClick={(e) => handleCopySelector(JSON.stringify(domSnapshotData, null, 2), e)}
                                className="btn-interactive flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-cyan-300 font-semibold"
                              >
                                <Copy className="w-3 h-3" />
                                <span>Copy JSON</span>
                              </button>
                            </div>
                            <pre className="max-h-56 overflow-y-auto p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-[10px] font-mono text-emerald-300 whitespace-pre-wrap select-all">
                              {JSON.stringify(
                                {
                                  title: domSnapshotData.title,
                                  url: domSnapshotData.url,
                                  headings: domSnapshotData.headings?.slice(0, 15),
                                  elements: (domSnapshotData.elements || [])
                                    .filter((el: any) =>
                                      !domSearch.trim() ||
                                      (el.text || '').toLowerCase().includes(domSearch.toLowerCase()) ||
                                      (el.selector || '').toLowerCase().includes(domSearch.toLowerCase())
                                    )
                                    .slice(0, 30),
                                },
                                null,
                                2
                              )}
                            </pre>
                          </div>
                        ) : (
                        <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1 font-mono text-[11px]">
                          {domFilter === 'headings' ? (
                            (domSnapshotData.headings || [])
                              .filter((h: any) => !domSearch || (h.text || '').toLowerCase().includes(domSearch.toLowerCase()))
                              .map((h: any, idx: number) => (
                                <div key={idx} className="p-2 rounded-lg bg-slate-900/40 border border-slate-800 flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 truncate">
                                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase bg-amber-950 text-amber-300 border border-amber-800">
                                      {h.level}
                                    </span>
                                    <span className="text-slate-200 font-sans truncate">{h.text || 'Empty heading'}</span>
                                  </div>
                                </div>
                              ))
                          ) : (
                            (domSnapshotData.elements || [])
                              .filter((el: any) => {
                                if (domFilter === 'buttons' && !(el.tag === 'button' || el.role === 'button')) return false;
                                if (domFilter === 'inputs' && !(el.tag === 'input' || el.tag === 'textarea' || el.tag === 'select')) return false;
                                if (domFilter === 'links' && !(el.tag === 'a' || el.role === 'link')) return false;
                                if (domSearch.trim()) {
                                  const q = domSearch.toLowerCase();
                                  const mText = (el.text || '').toLowerCase().includes(q);
                                  const mSel = (el.selector || '').toLowerCase().includes(q);
                                  const mAria = (el.ariaLabel || '').toLowerCase().includes(q);
                                  const mPlace = (el.placeholder || '').toLowerCase().includes(q);
                                  return mText || mSel || mAria || mPlace;
                                }
                                return true;
                              })
                              .slice(0, 40)
                              .map((el: any, idx: number) => {
                                const isBtn = el.tag === 'button' || el.role === 'button';
                                const isInput = el.tag === 'input' || el.tag === 'textarea';
                                const isLink = el.tag === 'a' || el.role === 'link';
                                const badgeColor = isBtn
                                  ? 'bg-purple-950 text-purple-300 border-purple-800'
                                  : isInput
                                  ? 'bg-blue-950 text-blue-300 border-blue-800'
                                  : isLink
                                  ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                  : 'bg-slate-800 text-slate-300 border-slate-700';

                                return (
                                  <div
                                    key={idx}
                                    className="p-2 rounded-lg bg-slate-900/40 hover:bg-slate-900/80 border border-slate-800/80 transition flex items-center justify-between gap-2 group"
                                  >
                                    <div className="flex items-center gap-2 truncate min-w-0">
                                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 border ${badgeColor}`}>
                                        {el.tag}
                                      </span>
                                      <span className="text-white font-sans text-xs truncate">
                                        {el.text || el.placeholder || el.ariaLabel || el.selector}
                                      </span>
                                      <span className="text-cyan-400/60 text-[10px] truncate hidden md:inline">
                                        {el.selector}
                                      </span>
                                    </div>

                                    <div className="flex items-center gap-1 shrink-0">
                                      <button
                                        onClick={(e) => handleTestHighlight(el.selector, e)}
                                        className="btn-interactive p-1 rounded bg-slate-800 hover:bg-cyan-900/60 text-slate-400 hover:text-cyan-300 text-[10px]"
                                        title="Flash Highlight on Page"
                                      >
                                        <Sparkles className="w-3 h-3" />
                                      </button>
                                      <button
                                        onClick={(e) => handleCopySelector(el.selector, e)}
                                        className="btn-interactive p-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white text-[10px]"
                                        title="Copy Selector"
                                      >
                                        {copiedSelector === el.selector ? (
                                          <Check className="w-3 h-3 text-emerald-400" />
                                        ) : (
                                          <Copy className="w-3 h-3" />
                                        )}
                                      </button>
                                    </div>
                                  </div>
                                );
                              })
                          )}
                        </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Test 4: End-to-End Autonomous Mission */}
                  <div className="p-4 rounded-xl bg-slate-900/50 border border-slate-800 hover:border-purple-500/30 transition space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-white flex items-center gap-1.5">
                        <Play className="w-4 h-4 text-purple-400" />
                        4. Autonomous AI Mission
                      </span>
                      <button
                        onClick={handleTestMission}
                        disabled={testingMission}
                        className="btn-interactive text-[11px] font-bold px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white shadow"
                      >
                        {testingMission ? 'Executing...' : 'Run Live Mission'}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Customize any end-to-end task goal and verify live execution steps directly inside Chrome/Brave.
                    </p>
                    <input
                      type="text"
                      value={labMissionPrompt}
                      onChange={(e) => setLabMissionPrompt(e.target.value)}
                      placeholder="Enter custom mission goal..."
                      className="w-full px-3 py-1.5 rounded-lg bg-[#060a12] border border-slate-800 focus:border-purple-500/60 focus:outline-none text-[11px] text-slate-200 placeholder-slate-500 font-mono"
                    />
                    {missionSteps.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-purple-950/30 border border-purple-800/40 text-[11px] space-y-1 text-purple-300 font-mono max-h-40 overflow-y-auto">
                        {missionSteps.map((s, idx) => (
                          <div key={idx} className="flex items-start gap-1.5">
                            <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                            <span>{s}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Tab: AI Agent Auto-Connect Prompt */}
            {activeTab === 'ai-prompt' && (
              <div className="card-linear rounded-2xl p-6 space-y-6 animate-in fade-in duration-200">
                <div className="flex items-start justify-between border-b border-slate-800/80 pb-5">
                  <div>
                    <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                      <Sparkles className="w-5 h-5 text-cyan-400" />
                      Universal AI Agent Auto-Setup Prompt
                    </h2>
                    <p className="text-xs text-slate-400 mt-1">
                      Give this prompt to Antigravity, OpenCode, Claude Code, Cursor, or Codex. The AI will automatically read your token, connect to the bridge, and know how to control Chrome!
                    </p>
                  </div>

                  <button
                    onClick={handleCopyPrompt}
                    className="btn-interactive flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-xs font-bold text-white shadow-lg shadow-blue-500/25"
                  >
                    {copiedPrompt ? <Check className="w-4 h-4 text-emerald-300" /> : <Copy className="w-4 h-4" />}
                    <span>{copiedPrompt ? 'Copied to Clipboard!' : '1-Click Copy AI Prompt'}</span>
                  </button>
                </div>

                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs text-slate-300">
                    <span className="font-bold flex items-center gap-1.5">
                      <Terminal className="w-4 h-4 text-blue-400" />
                      Ready-to-Paste System Prompt (Zero-Token Native Pipe):
                    </span>
                    <span className="text-[10px] text-slate-500">Auto-connects via com.drishti.bridge</span>
                  </div>

                  <div className="relative">
                    <pre className="p-4 rounded-xl bg-[#060a12] border border-slate-800 text-cyan-300 font-mono text-[11px] leading-relaxed max-h-96 overflow-y-auto whitespace-pre-wrap select-all">
                      {buildSystemPrompt(wsPort)}
                    </pre>

                    <button
                      onClick={handleCopyPrompt}
                      className="absolute top-3 right-3 btn-interactive px-3 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 shadow"
                    >
                      {copiedPrompt ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedPrompt ? 'Copied!' : 'Copy'}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'connection' && (
              <div className="card-linear rounded-2xl p-6 space-y-6 animate-in fade-in duration-200">
                <div className="flex items-start justify-between border-b border-slate-800/80 pb-5">
                  <div>
                    <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                      <Key className="w-5 h-5 text-cyan-400" />
                      Native Browser Bridge (Zero-Token)
                    </h2>
                    <p className="text-xs text-slate-400 mt-1">
                      Auto-connects via OS Native Messaging (<code className="text-cyan-400 font-mono">com.drishti.bridge</code>) &amp; Named Pipe across Chrome, Brave, Edge, and Chromium.
                    </p>
                  </div>

                  <button
                    onClick={handleTestBridge}
                    disabled={testingPing}
                    className="btn-interactive flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-xs font-bold text-slate-200 disabled:opacity-50"
                  >
                    <Radio className={`w-3.5 h-3.5 text-blue-400 ${testingPing ? 'animate-pulse' : ''}`} />
                    <span>{testingPing ? 'Measuring...' : 'Test Bridge Ping'}</span>
                  </button>
                </div>

                {/* Radar Ping Banner */}
                {pingResult && (
                  <div
                    className={`p-4 rounded-xl border text-xs flex items-center justify-between ${
                      pingResult.status === 'success'
                        ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                        : 'bg-rose-950/60 border-rose-500/40 text-rose-300'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div className="relative flex items-center justify-center">
                        <span className={`w-3 h-3 rounded-full ${pingResult.status === 'success' ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                        {pingResult.status === 'success' && (
                          <span className="radar-ping absolute w-6 h-6 rounded-full bg-emerald-400/40" />
                        )}
                      </div>
                      <span className="font-semibold">{pingResult.message}</span>
                    </div>
                    {pingResult.latency && (
                      <span className="font-mono text-[11px] font-bold bg-emerald-900/60 px-2 py-0.5 rounded border border-emerald-500/30">
                        {pingResult.latency}ms latency
                      </span>
                    )}
                  </div>
                )}

                <div className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="p-4 rounded-xl bg-emerald-950/20 border border-emerald-500/25">
                      <div className="text-xs font-bold text-emerald-300">Primary Transport: Native Pipe</div>
                      <p className="text-[11px] text-slate-400 mt-1">
                        Run <code className="text-cyan-300 font-mono">pnpm native:install</code> once. No auth token copy-paste or manual <code className="text-cyan-300 font-mono">pnpm bridge:start</code> required.
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-200 mb-1.5">
                        Transport Mode
                      </label>
                      <select
                        value={bridgeTransport}
                        onChange={(e) => {
                          setBridgeTransport(e.target.value as 'auto' | 'websocket');
                          setHasChanges(true);
                        }}
                        className="w-full bg-[#060a12] border border-slate-700/90 rounded-xl px-4 py-2.5 text-slate-100 text-xs focus:outline-none focus:border-blue-500"
                      >
                        <option value="auto">Auto (Native Messaging First, WS Fallback)</option>
                        <option value="websocket">WebSocket Only (ws://127.0.0.1:{wsPort})</option>
                      </select>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowAdvancedWs(!showAdvancedWs)}
                    className="flex items-center gap-2 text-xs font-bold text-slate-400 hover:text-cyan-300 transition pt-1"
                  >
                    <ChevronRight className={`w-3.5 h-3.5 transition-transform ${showAdvancedWs ? 'rotate-90' : ''}`} />
                    <span>Advanced / WebSocket Fallback Settings (Optional)</span>
                  </button>

                  {showAdvancedWs && (
                    <div className="space-y-4 p-4 rounded-xl bg-[#060a12]/70 border border-slate-800/80">
                      <div>
                        <label className="block text-xs font-bold text-slate-200 mb-1.5">
                          Fallback WebSocket Token (64-hex, optional)
                        </label>
                        <div className="flex gap-2">
                          <div className="relative flex-1">
                            <input
                              type={showToken ? 'text' : 'password'}
                              value={authToken}
                              onChange={(e) => {
                                setAuthToken(e.target.value);
                                setHasChanges(true);
                              }}
                              placeholder="Only needed if using WebSocket fallback without Native Host..."
                              className="w-full bg-[#060a12] border border-slate-700/90 rounded-xl px-4 py-2.5 font-mono text-slate-100 placeholder-slate-600 focus:outline-none focus:border-blue-500 text-xs pr-10"
                            />
                            <button
                              type="button"
                              onClick={() => setShowToken(!showToken)}
                              className="absolute right-3 top-2.5 text-slate-400 hover:text-white transition"
                            >
                              {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const bytes = new Uint8Array(32);
                              crypto.getRandomValues(bytes);
                              const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
                              setAuthToken(hex);
                              setShowToken(true);
                              setHasChanges(true);
                            }}
                            className="btn-interactive px-3.5 py-2 rounded-xl bg-cyan-950/60 hover:bg-cyan-900/70 border border-cyan-500/40 text-cyan-300 font-bold text-xs flex items-center gap-1.5"
                          >
                            <Key className="w-3.5 h-3.5" />
                            <span>Generate</span>
                          </button>
                          <button
                            type="button"
                            onClick={handlePasteClipboard}
                            className="btn-interactive px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 font-bold text-xs flex items-center gap-1.5"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            <span>Paste</span>
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-bold text-slate-200 mb-1.5">
                            WebSocket Port
                          </label>
                          <input
                            type="number"
                            value={wsPort}
                            onChange={(e) => {
                              setWsPort(e.target.value);
                              setHasChanges(true);
                            }}
                            className="w-full bg-[#060a12] border border-slate-700/90 rounded-xl px-4 py-2 font-mono text-slate-100 text-xs focus:outline-none focus:border-blue-500"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-bold text-slate-200 mb-1.5">
                            Fallback Endpoint
                          </label>
                          <div className="bg-[#060a12] border border-slate-800 rounded-xl px-4 py-2 text-xs text-slate-400 font-mono">
                            ws://127.0.0.1:{wsPort}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Tab 2: Automation Scopes */}
            {activeTab === 'modes' && (
              <div className="card-linear rounded-2xl p-6 space-y-6 animate-in fade-in duration-200">
                <div className="border-b border-slate-800/80 pb-5">
                  <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                    <Sliders className="w-5 h-5 text-indigo-400" />
                    Automation Scopes & Browser Sessions
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    Select how aggressively the AI agent operates and whether it attaches to existing logged-in browser tabs.
                  </p>
                </div>

                <div className="space-y-4">
                  <div className="text-xs font-bold text-slate-300 uppercase tracking-wider">
                    Autonomous Brain (Voice / Skyvern Goal Loop)
                  </div>
                  <div className="p-4 rounded-xl bg-[#060a12] border border-slate-800 space-y-3">
                    <p className="text-xs text-slate-400">
                      Configure an optional LLM brain so speaking via Voice Mic or typing in Control Deck automatically runs Observe → Think → Click/Type → Verify loops inside Chrome/Brave.
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {([
                        { id: 'mcp', label: 'MCP Inbox Only' },
                        { id: 'ollama', label: 'Local Ollama (Free)' },
                        { id: 'gemini', label: 'Gemini (BYOK)' },
                        { id: 'openai', label: 'OpenAI / Custom' },
                        { id: 'groq', label: 'Groq (Fast)' },
                        { id: 'mistral', label: 'Mistral' },
                        { id: 'cohere', label: 'Cohere' },
                      ] as const).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            setLlmProvider(p.id);
                            setDetectedModels([]);
                            setLlmTestResult(null);
                            setHasChanges(true);
                          }}
                          className={`px-3 py-2 rounded-lg text-xs font-semibold border transition ${
                            llmProvider === p.id
                              ? 'bg-cyan-950/70 border-cyan-400/60 text-cyan-200'
                              : 'bg-[#0b101e] border-slate-800 text-slate-400 hover:text-white'
                          }`}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                    {llmProvider !== 'mcp' && (
                      <div className="space-y-3 pt-1">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              list="drishti-detected-models"
                              value={llmModel}
                              onChange={(e) => { setLlmModel(e.target.value); setHasChanges(true); }}
                              placeholder={
                                llmProvider === 'gemini'
                                  ? 'gemini-2.5-flash'
                                  : llmProvider === 'groq'
                                  ? 'llama-3.3-70b-versatile'
                                  : llmProvider === 'mistral'
                                  ? 'mistral-small-latest'
                                  : llmProvider === 'cohere'
                                  ? 'command-a-03-2025'
                                  : llmProvider === 'openai'
                                  ? 'gpt-4o-mini'
                                  : 'qwen2.5:7b'
                              }
                              className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-[#0b101e] border border-slate-800 text-xs text-white focus:border-cyan-500 outline-none"
                            />
                            <datalist id="drishti-detected-models">
                              {detectedModels.map((m) => (
                                <option key={m} value={m} />
                              ))}
                            </datalist>
                          </div>
                          <input
                            type="text"
                            value={llmBaseUrl}
                            onChange={(e) => { setLlmBaseUrl(e.target.value); setHasChanges(true); }}
                            placeholder={
                              llmProvider === 'ollama'
                                ? 'http://127.0.0.1:11434'
                                : llmProvider === 'gemini'
                                ? 'https://generativelanguage.googleapis.com/v1beta'
                                : llmProvider === 'groq'
                                ? 'https://api.groq.com/openai/v1'
                                : llmProvider === 'mistral'
                                ? 'https://api.mistral.ai/v1'
                                : llmProvider === 'cohere'
                                ? 'https://api.cohere.ai/compatibility/v1'
                                : 'https://api.openai.com/v1 (or custom)'
                            }
                            className="px-3 py-2 rounded-lg bg-[#0b101e] border border-slate-800 text-xs text-white focus:border-cyan-500 outline-none"
                          />
                          {llmProvider !== 'ollama' && (
                            <input
                              type="password"
                              value={llmApiKey}
                              onChange={(e) => { setLlmApiKey(e.target.value); setHasChanges(true); }}
                              placeholder={llmKeyStoredEncrypted ? '•••••••• (AES-GCM Encrypted)' : 'Paste API Key (AES-GCM Encrypted)'}
                              className="px-3 py-2 rounded-lg bg-[#0b101e] border border-slate-800 text-xs text-white focus:border-cyan-500 outline-none"
                            />
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={detectingModels}
                            onClick={handleDetectModels}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-cyan-300 disabled:opacity-50"
                          >
                            {detectingModels ? 'Detecting...' : 'Detect Models'}
                          </button>
                          <button
                            type="button"
                            disabled={testingLlm}
                            onClick={handleTestLlm}
                            className="px-3 py-1.5 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/40 text-xs font-semibold text-cyan-200 disabled:opacity-50"
                          >
                            {testingLlm ? 'Testing...' : 'Test Connection'}
                          </button>
                          {llmKeyStoredEncrypted && llmProvider !== 'ollama' && (
                            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400">
                              <Lock className="w-3 h-3" />
                              AES-GCM Vault
                            </span>
                          )}
                          {llmTestResult && (
                            <span className={`text-[11px] font-medium ${llmTestResult.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                              {llmTestResult.message}
                            </span>
                          )}
                        </div>
                        {detectedModels.length > 0 && (
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] text-slate-400 shrink-0">Detected ({detectedModels.length}):</span>
                            <select
                              value={llmModel}
                              onChange={(e) => { setLlmModel(e.target.value); setHasChanges(true); }}
                              className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#0b101e] border border-slate-800 text-xs text-white outline-none focus:border-cyan-500"
                            >
                              {detectedModels.map((m) => (
                                <option key={m} value={m}>{m}</option>
                              ))}
                            </select>
                          </div>
                        )}
                        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-800/70">
                          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={llmVision}
                              onChange={(e) => { setLlmVision(e.target.checked); setHasChanges(true); }}
                              className="rounded border-slate-700 bg-[#0b101e] text-cyan-500"
                            />
                            <span>Send Page Screenshot to Vision LLM (recommended)</span>
                          </label>
                          <div className="flex items-center gap-2 text-xs text-slate-400">
                            <span>Mode:</span>
                            {[
                              { id: 'do' as const, label: 'Do It' },
                              { id: 'show' as const, label: 'Show Me' },
                            ].map((m) => (
                              <button
                                key={m.id}
                                type="button"
                                onClick={() => { setLlmGuidanceMode(m.id); setHasChanges(true); }}
                                className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${
                                  llmGuidanceMode === m.id
                                    ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-300'
                                    : 'bg-[#0b101e] border-slate-800 text-slate-400 hover:border-slate-700'
                                }`}
                              >
                                {m.label}
                              </button>
                            ))}
                            <span className="ml-2">Max Steps:</span>
                            {[15, 30, 45].map((n) => (
                              <button
                                key={n}
                                type="button"
                                onClick={() => { setLlmMaxSteps(n); setHasChanges(true); }}
                                className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${
                                  llmMaxSteps === n
                                    ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300'
                                    : 'bg-[#0b101e] border-slate-800 text-slate-400 hover:border-slate-700'
                                }`}
                              >
                                {n}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="text-xs font-bold text-slate-300 uppercase tracking-wider">
                    Browser Profile Mode
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {[
                      {
                        id: 'existing',
                        title: 'Mode A: Existing Chrome',
                        desc: 'Attach to active daily tabs, preserving existing cookies, logins, and sessions.',
                      },
                      {
                        id: 'dedicated',
                        title: 'Mode B: Dedicated Profile',
                        desc: 'Spawns an isolated sandbox window dedicated strictly to AI agent execution.',
                      },
                    ].map((item) => (
                      <div
                        key={item.id}
                        onClick={() => {
                          setBrowserMode(item.id);
                          setHasChanges(true);
                        }}
                        className={`btn-interactive p-4 rounded-xl border cursor-pointer transition-all ${
                          browserMode === item.id
                            ? 'bg-blue-600/15 border-blue-500 text-white shadow-md'
                            : 'bg-[#060a12]/60 border-slate-800 text-slate-400 hover:border-slate-700'
                        }`}
                      >
                        <div className="font-bold text-xs text-white mb-1 flex items-center justify-between">
                          <span>{item.title}</span>
                          <input
                            type="radio"
                            checked={browserMode === item.id}
                            onChange={() => {}}
                            className="accent-blue-500"
                          />
                        </div>
                        <p className="text-[11px] text-slate-400 leading-relaxed">{item.desc}</p>
                      </div>
                    ))}
                  </div>

                  <div className="text-xs font-bold text-slate-300 uppercase tracking-wider pt-4">
                    Default Automation Level
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {[
                      { id: 'auto', title: 'Auto Mode', desc: 'AI executes complete action sequences independently within boundaries.' },
                      { id: 'assisted', title: 'Assisted Mode', desc: 'Routine actions proceed; sensitive actions require user approval.' },
                      { id: 'manual', title: 'Manual Mode', desc: 'User manually approves every individual step before execution.' },
                    ].map((tier) => (
                      <div
                        key={tier.id}
                        onClick={() => {
                          setAutomationMode(tier.id);
                          setHasChanges(true);
                        }}
                        className={`btn-interactive p-3.5 rounded-xl border cursor-pointer ${
                          automationMode === tier.id
                            ? 'bg-indigo-600/15 border-indigo-500 text-white shadow-sm'
                            : 'bg-[#060a12]/60 border-slate-800 text-slate-400 hover:border-slate-700'
                        }`}
                      >
                        <div className="font-bold text-xs text-white mb-1 flex items-center justify-between">
                          <span>{tier.title}</span>
                          <input
                            type="radio"
                            checked={automationMode === tier.id}
                            onChange={() => {}}
                            className="accent-indigo-500"
                          />
                        </div>
                        <p className="text-[11px] text-slate-400 leading-relaxed">{tier.desc}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Tab 3: Security & Boundaries */}
            {activeTab === 'security' && (
              <div className="card-linear rounded-2xl p-6 space-y-6 animate-in fade-in duration-200">
                <div className="border-b border-slate-800/80 pb-5">
                  <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                    <Shield className="w-5 h-5 text-emerald-400" />
                    Security Safeguards & Domain Protection
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    Hard boundaries that protect your banking, payment, and sensitive authentication sites from automation.
                  </p>
                </div>

                <div className="space-y-5 text-xs">
                  <div>
                    <label className="block text-xs font-bold text-slate-200 mb-1.5">
                      Domain Blocklist (Strictly Forbidden from AI Control)
                    </label>
                    <input
                      type="text"
                      value={blocklist}
                      onChange={(e) => {
                        setBlocklist(e.target.value);
                        setHasChanges(true);
                      }}
                      className="w-full bg-[#060a12] border border-slate-700/90 rounded-xl px-4 py-2.5 font-mono text-slate-200 text-xs focus:outline-none focus:border-blue-500"
                    />
                    <p className="text-[11px] text-slate-500 mt-1.5">
                      Clicks, typing, and form submissions are blocked on all matching domains.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-200 mb-1.5">
                      Domain Allowlist ('*' allows all non-blocked domains)
                    </label>
                    <input
                      type="text"
                      value={allowlist}
                      onChange={(e) => {
                        setAllowlist(e.target.value);
                        setHasChanges(true);
                      }}
                      className="w-full bg-[#060a12] border border-slate-700/90 rounded-xl px-4 py-2.5 font-mono text-slate-200 text-xs focus:outline-none focus:border-blue-500"
                    />
                  </div>

                  <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-2 text-[11px]">
                    <div className="font-bold text-slate-300 flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-emerald-400" />
                      Zero-Trust Password & Credit Card Shield Active
                    </div>
                    <p className="text-slate-400 leading-relaxed">
                      Drishti Browser AI permanently ignores password fields (<code className="text-cyan-400 font-mono">type="password"</code>) and credit card inputs. Automated tools cannot read or extract passwords under any circumstance.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* Tab 4: Diagnostics, Video Replay & Permanent Impact Telemetry */}
            {activeTab === 'diagnostics' && (
              <div className="space-y-6 animate-in fade-in duration-200">
                <LearningMemoryCard />
                {/* Permanent Lifetime Impact Cards (Never Auto-Deleted) */}
                <div className="card-linear rounded-2xl p-6 space-y-5">
                  <div className="border-b border-slate-800/80 pb-4 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                        <Activity className="w-5 h-5 text-cyan-400" />
                        Lifetime Impact Telemetry &amp; Video Replay Studio
                      </h2>
                      <p className="text-xs text-slate-400 mt-1">
                        Permanent session ledger (never auto-deleted) + rolling 5-run widescreen video replay.
                      </p>
                    </div>
                    <span className="px-2.5 py-1 rounded-full bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">
                      PERSISTENT STORAGE ACTIVE
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
                    <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
                      <div className="text-[11px] text-slate-400 flex items-center gap-1.5"><Play className="w-3.5 h-3.5 text-cyan-400" /> Total Sessions</div>
                      <div className="text-xl font-extrabold text-white mt-1">{lifetimeTelemetry.totalRuns || 0}</div>
                      <div className="text-[10px] text-slate-500">{lifetimeTelemetry.totalSteps || 0} total steps</div>
                    </div>
                    <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
                      <div className="text-[11px] text-slate-400 flex items-center gap-1.5"><Zap className="w-3.5 h-3.5 text-amber-400" /> Tokens Saved</div>
                      <div className="text-xl font-extrabold text-emerald-400 mt-1">{(lifetimeTelemetry.totalTokensSavedEst || 0).toLocaleString()}</div>
                      <div className="text-[10px] text-slate-500">{(lifetimeTelemetry.totalTokensUsed || 0).toLocaleString()} used</div>
                    </div>
                    <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
                      <div className="text-[11px] text-slate-400 flex items-center gap-1.5"><Clock className="w-3.5 h-3.5 text-cyan-400" /> Time Saved</div>
                      <div className="text-xl font-extrabold text-cyan-300 mt-1">{((lifetimeTelemetry.totalTimeSavedMsEst || 0) / 1000).toFixed(1)}s</div>
                      <div className="text-[10px] text-slate-500">{((lifetimeTelemetry.totalDurationMs || 0) / 1000).toFixed(1)}s run time</div>
                    </div>
                    <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
                      <div className="text-[11px] text-slate-400 flex items-center gap-1.5"><MousePointer2 className="w-3.5 h-3.5 text-purple-400" /> Clicks Executed</div>
                      <div className="text-xl font-extrabold text-white mt-1">{lifetimeTelemetry.totalClicks || 0}</div>
                      <div className="text-[10px] text-slate-500">CDP + Shadow Cursor</div>
                    </div>
                  </div>

                  {/* Widescreen Video Replay Player + Session Ledger */}
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                    <div className="lg:col-span-7 space-y-3">
                      {replayRuns.length === 0 ? (
                        <div className="h-64 rounded-xl border border-dashed border-slate-800 bg-[#060a12] flex items-center justify-center text-xs text-slate-500 px-6 text-center">
                          Run any MCP, CLI, or Control Deck task to watch its widescreen video-like replay here.
                        </div>
                      ) : (() => {
                        const activeRun = replayRuns.find((r) => r.id === activeReplayId) || replayRuns[0];
                        const step = activeRun?.steps?.[Math.min(replayStepIdx, Math.max(0, (activeRun.steps?.length || 1) - 1))];
                        const frameSrc = step?.frameDataUrl || [...(activeRun?.steps || [])].slice(0, replayStepIdx + 1).reverse().find((s: any) => s.frameDataUrl)?.frameDataUrl;
                        const vw = step?.viewportW || 1280;
                        const vh = step?.viewportH || 720;
                        const cursorLeft = step?.x ? `${Math.min(96, Math.max(4, (step.x / vw) * 100))}%` : '50%';
                        const cursorTop = step?.y ? `${Math.min(94, Math.max(6, (step.y / vh) * 100))}%` : '50%';
                        const fxPct = step?.fromX ? Math.min(96, Math.max(4, (step.fromX / vw) * 100)) : 50;
                        const fyPct = step?.fromY ? Math.min(94, Math.max(6, (step.fromY / vh) * 100)) : 50;
                        const txPct = step?.x ? Math.min(96, Math.max(4, (step.x / vw) * 100)) : 50;
                        const tyPct = step?.y ? Math.min(94, Math.max(6, (step.y / vh) * 100)) : 50;
                        const boxStyle = step?.rect && step.rect.w > 0 && step.rect.h > 0
                          ? {
                              left: `${Math.max(0, (step.rect.x / vw) * 100)}%`,
                              top: `${Math.max(0, (step.rect.y / vh) * 100)}%`,
                              width: `${Math.min(100, (step.rect.w / vw) * 100)}%`,
                              height: `${Math.min(100, (step.rect.h / vh) * 100)}%`,
                            }
                          : null;
                        return (
                          <div className="space-y-2.5">
                            <div className="flex gap-1.5 overflow-x-auto pb-1">
                              {replayRuns.map((run: any, idx: number) => (
                                <button
                                  key={run.id}
                                  onClick={() => { setActiveReplayId(run.id); setReplayStepIdx(0); setIsPlayingReplay(false); }}
                                  className={`chip-interactive px-2.5 py-1 rounded-xl text-[11px] font-semibold border shrink-0 ${
                                    run.id === activeRun.id
                                      ? 'bg-cyan-950/80 border-cyan-400/50 text-cyan-200'
                                      : 'bg-[#060a12] border-slate-800 text-slate-400 hover:text-white'
                                  }`}
                                >
                                  #{idx + 1} · {String(run.title || 'Run').slice(0, 22)}
                                </button>
                              ))}
                            </div>
                            <div className="relative rounded-xl overflow-hidden outline outline-1 -outline-offset-1 outline-white/10 bg-[#060a12] h-72 flex items-center justify-center">
                              {frameSrc ? (
                                <img src={frameSrc} alt="Replay frame" className="w-full h-full object-cover" />
                              ) : (
                                <span className="text-xs text-slate-600">No frame captured for this step</span>
                              )}
                              {boxStyle && (
                                <div
                                  className="absolute pointer-events-none border-2 border-cyan-400 bg-cyan-400/15 rounded shadow-[0_0_16px_rgba(34,211,238,0.7)] transition-all duration-300"
                                  style={boxStyle}
                                />
                              )}
                              {step?.x !== undefined && (
                                <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
                                  <path
                                    d={`M ${fxPct} ${fyPct} Q ${(fxPct + txPct) / 2} ${Math.max(4, Math.min(fyPct, tyPct) - 10)} ${txPct} ${tyPct}`}
                                    fill="none"
                                    stroke="rgba(34, 211, 238, 0.85)"
                                    strokeWidth="1.2"
                                    strokeDasharray="2.5 1.5"
                                  />
                                </svg>
                              )}
                              {step && (
                                <div
                                  className="absolute pointer-events-none transition-all duration-300 -translate-x-1/2 -translate-y-1/2"
                                  style={{ left: cursorLeft, top: cursorTop }}
                                >
                                  <div className="w-7 h-7 rounded-full border-2 border-cyan-400 bg-cyan-400/20 animate-ping absolute -inset-1" />
                                  <MousePointer2 className="w-5 h-5 text-cyan-300 drop-shadow" />
                                </div>
                              )}
                              {step && (
                                <div className="absolute bottom-2 left-2 right-2 px-3 py-1.5 rounded-lg bg-black/80 backdrop-blur-md text-[11px] text-slate-100 flex items-center justify-between gap-2 tabular-nums">
                                  <span className="truncate font-mono">{step.step}/{activeRun.steps.length} · {step.action} → {step.target}</span>
                                  <span className="text-cyan-300 shrink-0">{step.ms}ms · ~{step.tokensEst}t</span>
                                </div>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <button onClick={() => { setIsPlayingReplay(false); setReplayStepIdx((i) => Math.max(0, i - 1)); }} className="btn-interactive p-1.5 rounded-lg bg-[#060a12] border border-slate-800 text-slate-300 hover:text-white"><ChevronLeft className="w-4 h-4" /></button>
                              <button
                                onClick={() => { if (!isPlayingReplay && replayStepIdx + 1 >= activeRun.steps.length) setReplayStepIdx(0); setIsPlayingReplay(!isPlayingReplay); }}
                                className="btn-interactive px-3 py-1.5 rounded-lg bg-cyan-950/80 hover:bg-cyan-900 border border-cyan-500/50 text-cyan-200 text-xs font-bold flex items-center gap-1.5"
                              >
                                {isPlayingReplay ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                                {isPlayingReplay ? 'Pause' : 'Play'}
                              </button>
                              <button onClick={() => { setIsPlayingReplay(false); setReplayStepIdx((i) => Math.min(activeRun.steps.length - 1, i + 1)); }} className="btn-interactive p-1.5 rounded-lg bg-[#060a12] border border-slate-800 text-slate-300 hover:text-white"><ChevronRight className="w-4 h-4" /></button>
                              <input type="range" min={0} max={Math.max(0, activeRun.steps.length - 1)} value={replayStepIdx} onChange={(e) => { setIsPlayingReplay(false); setReplayStepIdx(Number(e.target.value)); }} className="flex-1 accent-cyan-400 h-1.5" />
                              <button onClick={() => setReplaySpeed(replaySpeed === 1 ? 2 : 1)} className="btn-interactive px-2.5 py-1 rounded-lg bg-[#060a12] border border-slate-800 text-slate-300 text-xs font-mono tabular-nums">{replaySpeed}x</button>
                              <button onClick={() => { void exportReplayToWebM(activeRun); }} className="btn-interactive px-2.5 py-1.5 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-500/40 text-emerald-300 text-xs font-semibold flex items-center gap-1.5 shrink-0"><Download className="w-3.5 h-3.5" />Export .webm</button>
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    <div className="lg:col-span-5 bg-[#060a12] border border-slate-800/90 rounded-xl p-3 flex flex-col max-h-[360px]">
                      <div className="text-xs font-bold text-white mb-2 flex items-center justify-between">
                        <span>Permanent Session Ledger ({sessionLedger.length})</span>
                        <span className="text-[10px] text-emerald-400 font-normal">Never Auto-Deleted</span>
                      </div>
                      <div className="space-y-2 overflow-y-auto pr-1 flex-1 tabular-nums">
                        {sessionLedger.length === 0 ? (
                          <div className="text-[11px] text-slate-500 py-8 text-center">No sessions recorded yet.</div>
                        ) : sessionLedger.map((item: any) => (
                          <div key={item.id} className="p-2.5 rounded-lg bg-[#0b101e] border border-slate-800/80 text-[11px] space-y-1">
                            <div className="text-white font-semibold truncate">{item.title || 'Browser Run'}</div>
                            <div className="text-[10px] text-slate-500 truncate">{item.url}</div>
                            <div className="flex items-center justify-between text-[10px] pt-0.5">
                              <span className="text-emerald-400">~{item.tokensSavedEst}t saved ({item.tokensUsed}t used)</span>
                              <span className="text-cyan-300">~{(item.timeSavedMsEst / 1000).toFixed(1)}s saved</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="card-linear rounded-2xl p-6 space-y-4">
                  <div className="border-b border-slate-800/80 pb-4">
                    <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                      <Terminal className="w-5 h-5 text-cyan-400" />
                      Agent MCP Configuration
                    </h2>
                    <p className="text-xs text-slate-400 mt-1">
                      Verified configuration template for Antigravity, Claude Code, Cursor, OpenCode &amp; Codex.
                    </p>
                  </div>

                  <div className="space-y-4 text-xs font-mono">
                    <div className="space-y-2">
                      <span className="font-bold text-slate-300 font-sans">Antigravity / Claude Code / Cursor Config:</span>
                      <pre className="p-4 rounded-xl bg-[#060a12] border border-slate-800 text-cyan-300 overflow-x-auto text-[11px] leading-relaxed">
{JSON.stringify(
  {
    mcpServers: {
      'drishti-browser-ai': {
        command: 'node',
        args: ['<path-to-drishti-browser-ai>/apps/mcp-server/dist/index.js'],
        env: {
          BRIDGE_AUTH_TOKEN: authToken || 'YOUR_AUTH_TOKEN',
          BRIDGE_WS_URL: `ws://127.0.0.1:${wsPort}`,
          DRISHTI_LAZY_TOOLS: '1',
        },
      },
    },
  },
  null,
  2
)}
                      </pre>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'about' && <AboutLicensePanel />}
          </section>
        </div>
      </main>
    </div>
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(<OptionsApp />);
