import { useEffect, useState, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Play,
  Pause,
  ChevronLeft,
  ChevronRight,
  Clock,
  MousePointer2,
  Square,
  RefreshCw,
  Settings,
  Sparkles,
  Radio,
  Terminal,
  Layers,
  X,
  Zap,
  Crosshair,
  Power,
  Camera,
  Eye,
  FileText,
  Code,
  RotateCcw,
  History,
  Download,
  Check,
  Copy,
  Mic,
  MicOff,
  Plus,
  Trash2,
  Bookmark,
  AlertTriangle,
  WifiOff,
  Hand,
  Volume2,
  VolumeX,
  Send,
  Paperclip,
} from 'lucide-react';
import { exportSessionScript, ExportFormat } from '../utils/script-exporter';
import { exportReplayToWebM } from '../utils/replay-exporter';
import { speakNaturalReply, stopSpeaking } from '../utils/voice-engine';
import { detectTaskIntent } from '../background/autonomous-planner';
import {
  MarkdownCodeView,
  sanitizeMemoryLine,
  stripMarkdownInline,
} from '../components/MarkdownCodeView';
import { GitHubMetaBadge } from '../components/GitHubMetaBadge';
import '../styles.css';

interface TabItem {
  id?: number;
  title?: string;
  url?: string;
  favIconUrl?: string;
  active?: boolean;
}

interface ActionLog {
  id: string;
  action: string;
  timestamp: string;
  status: 'pending' | 'success' | 'error';
  category?: string;
  details?: string;
  meta?: {
    rawAction?: string;
    url?: string;
    selector?: string;
    text?: string;
    key?: string;
    amount?: number;
  };
}

interface ReplayStepItem {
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

interface ReplayRunItem {
  id: string;
  title: string;
  url: string;
  startedAt: number;
  durationMs: number;
  timeSavedMsEst: number;
  tokensUsed: number;
  tokensSavedEst: number;
  clickCount: number;
  steps: ReplayStepItem[];
}

interface DownloadedFileItem {
  id: number;
  filename: string;
  fileSize: number;
  state: string;
  startTime: string;
}

export interface MissionHistoryItem {
  id: string;
  prompt: string;
  timestamp: string;
  durationSeconds: number;
  status: 'success' | 'stopped' | 'failed';
  stepCount: number;
}

export interface CustomMacroItem {
  id: string;
  label: string;
  prompt: string;
}

export interface DevConsoleItem {
  level: string;
  message: string;
  timestamp: number;
  url?: string;
}

export interface DevNetworkErrorItem {
  method: string;
  url: string;
  status: number;
  message: string;
  timestamp: number;
}

const QUICK_PROMPTS = [
  { label: 'Deep Research & Report', prompt: 'Search Google for Java DSA complete guide, extract top resources and synthesize comparison report' },
  { label: 'PDF & Doc Analysis', prompt: 'Analyze current PDF/Document structure, summarize all chapters and key algorithms' },
  { label: 'Extract Tables to JSON', prompt: 'Scan active webpage for all HTML data tables and extract as clean structured JSON' },
  { label: 'YouTube Media Player', prompt: 'Open YouTube and play latest Arijit Singh hit songs playlist' },
  { label: 'Verify DOM & Buttons', prompt: 'Inspect interactive DOM, list all clickable buttons and accessibility inputs' },
];

export function SidePanelApp() {
  const [connected, setConnected] = useState<boolean>(false);
  const [automationEnabled, setAutomationEnabled] = useState<boolean>(true);
  const [bridgeEnabled, setBridgeEnabled] = useState<boolean>(true);
  const [lockedTabId, setLockedTabId] = useState<number | null>(null);
  const [mode, setMode] = useState<'manual' | 'assisted' | 'auto'>('auto');
  const [taskPrompt, setTaskPrompt] = useState<string>('');
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [tabs, setTabs] = useState<TabItem[]>([]);
  const [logs, setLogs] = useState<ActionLog[]>([]);
  const [activeTabId, setActiveTabId] = useState<number | undefined>(undefined);
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState<boolean>(false);
  const [history, setHistory] = useState<MissionHistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState<boolean>(false);
  const [replayRuns, setReplayRuns] = useState<ReplayRunItem[]>([]);
  const [showReplays, setShowReplays] = useState<boolean>(true);
  const [activeReplayId, setActiveReplayId] = useState<string | null>(null);
  const [replayStepIdx, setReplayStepIdx] = useState<number>(0);
  const [isPlayingReplay, setIsPlayingReplay] = useState<boolean>(false);
  const [replaySpeed, setReplaySpeed] = useState<1 | 2>(1);
  const [dispatchBanner, setDispatchBanner] = useState<{ text: string; tone: 'info' | 'success' | 'error' } | null>(null);
  const [brainState, setBrainState] = useState<{
    active: boolean;
    step?: number;
    maxSteps?: number;
    thought?: string;
    action?: string;
    memoryCount?: number;
    lastMemory?: string;
    humanPrompt?: string | null;
  } | null>(null);
  const [guidanceMode, setGuidanceMode] = useState<'do' | 'show'>('do');
  const [redirectText, setRedirectText] = useState<string>('');
  const [missionResult, setMissionResult] = useState<{
    goal: string;
    summary: string;
    memory: string[];
    steps: string[];
  } | null>(null);
  const [copiedResult, setCopiedResult] = useState<boolean>(false);
  const [downloads, setDownloads] = useState<DownloadedFileItem[]>([]);
  const [showDownloads, setShowDownloads] = useState<boolean>(false);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('playwright-ts');
  const [copiedCode, setCopiedCode] = useState<boolean>(false);

  // Voice Command Input & Natural Hindi TTS state
  const [isListening, setIsListening] = useState<boolean>(false);
  const [voiceLang, setVoiceLang] = useState<'en-IN' | 'hi-IN'>('en-IN');
  const [micPermissionNeeded, setMicPermissionNeeded] = useState<boolean>(false);
  const [voiceReplyEnabled, setVoiceReplyEnabled] = useState<boolean>(true);
  const [autoRunVoice, setAutoRunVoice] = useState<boolean>(false);
  const [speechRate, setSpeechRate] = useState<number>(1.0);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [followUpText, setFollowUpText] = useState<string>('');
  const [intentMode, setIntentMode] = useState<'auto' | 'chat' | 'agent'>('auto');
  const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<'chat' | 'task'>('task');
  const [attachedFiles, setAttachedFiles] = useState<
    Array<{ id: string; name: string; mimeType: string; textContent?: string; dataUrl?: string }>
  >([]);
  const [attachedTabIds, setAttachedTabIds] = useState<number[]>([]);
  const [showTabPicker, setShowTabPicker] = useState<boolean>(false);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [chatMessages, setChatMessages] = useState<
    Array<{
      id: string;
      role: 'user' | 'assistant';
      content: string;
      attachments?: string[];
      tabTitles?: string[];
      tokens?: { promptTokens: number; completionTokens: number; totalTokens: number };
    }>
  >([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<any>(null);
  const voicePrefsRef = useRef({
    voiceReplyEnabled: true,
    voiceLang: 'en-IN' as 'en-IN' | 'hi-IN',
    autoRunVoice: false,
    speechRate: 1.0,
    isSpeaking: false,
    isListening: false,
  });
  const toggleVoiceRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    voicePrefsRef.current = { voiceReplyEnabled, voiceLang, autoRunVoice, speechRate, isSpeaking, isListening };
  }, [voiceReplyEnabled, voiceLang, autoRunVoice, speechRate, isSpeaking, isListening]);

  interface ChatThreadSummary {
    id: string;
    title: string;
    updatedAt: number;
    messages: typeof chatMessages;
  }
  const [chatThreads, setChatThreads] = useState<ChatThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>(() => `t-${Date.now().toString(36)}`);
  const [showThreadList, setShowThreadList] = useState<boolean>(false);

  useEffect(() => {
    if (chatMessages.length > 0) {
      const sliced = chatMessages.slice(-20);
      const firstUser = sliced.find((m) => m.role === 'user')?.content || 'Chat Session';
      const threadTitle = firstUser.replace(/\s+/g, ' ').trim().slice(0, 36) || 'Chat Session';
      setChatThreads((prev) => {
        const next = [
          { id: activeThreadId, title: threadTitle, updatedAt: Date.now(), messages: sliced },
          ...prev.filter((t) => t.id !== activeThreadId),
        ].slice(0, 12);
        chrome.storage.local
          .set({ drishtiChatHistory: sliced, drishtiChatThreads: next, drishtiActiveThreadId: activeThreadId })
          .catch(() => {});
        return next;
      });
    }
  }, [chatMessages, activeThreadId]);

  // Custom Saved Macros state
  const [customMacros, setCustomMacros] = useState<CustomMacroItem[]>([]);
  const [showMacroForm, setShowMacroForm] = useState<boolean>(false);
  const [macroLabel, setMacroLabel] = useState<string>('');
  const [macroPrompt, setMacroPrompt] = useState<string>('');

  // Human Takeover & Cursor Speed state
  const [humanTakeoverActive, setHumanTakeoverActive] = useState<boolean>(false);
  const [cursorSpeed, setCursorSpeed] = useState<'natural' | 'demo' | 'fast'>('natural');
  const [trustedCdpMode, setTrustedCdpMode] = useState<boolean>(true);

  // Live Console & Network Error Drawer state
  const [showDevDrawer, setShowDevDrawer] = useState<boolean>(false);
  const [devFilter, setDevFilter] = useState<'all' | 'console' | 'network'>('all');
  const [devConsoleLogs, setDevConsoleLogs] = useState<DevConsoleItem[]>([]);
  const [devNetworkErrors, setDevNetworkErrors] = useState<DevNetworkErrorItem[]>([]);

  const logContainerRef = useRef<HTMLDivElement>(null);

  const refreshDevTelemetry = () => {
    chrome.runtime.sendMessage(
      { type: 'GET_DEV_TELEMETRY', tabId: lockedTabId || activeTabId },
      (res) => {
        if (res?.success) {
          setDevConsoleLogs(Array.isArray(res.consoleLogs) ? res.consoleLogs : []);
          setDevNetworkErrors(Array.isArray(res.networkErrors) ? res.networkErrors : []);
        }
      }
    );
  };

  const clearDevTelemetry = () => {
    chrome.runtime.sendMessage({ type: 'CLEAR_DEV_TELEMETRY' }, () => {
      setDevConsoleLogs([]);
      setDevNetworkErrors([]);
    });
  };

  const toggleVoiceInput = async () => {
    if (isListening && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsListening(false);
      return;
    }

    const SpeechRec =
      (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: any }).webkitSpeechRecognition;

    if (!SpeechRec) {
      setDispatchBanner({ text: 'Voice recognition not supported in this browser context.', tone: 'error' });
      return;
    }

    // Unlock microphone permission directly in Sidepanel before SpeechRecognition.start()
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
      }
    } catch {
      setMicPermissionNeeded(true);
      setDispatchBanner({ text: 'Microphone permission required — click Enable Mic to grant access.', tone: 'error' });
      return;
    }

    try {
      const recognition = new SpeechRec();
      recognition.lang = voiceLang;
      recognition.interimResults = true;
      recognition.continuous = false;

      const baseText = taskPrompt.trim() ? taskPrompt.trim() + ' ' : '';
      let latestTranscript = '';

      recognition.onstart = () => {
        setIsListening(true);
        setMicPermissionNeeded(false);
      };
      recognition.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        latestTranscript = (baseText + transcript).trim();
        setTaskPrompt(latestTranscript);
      };
      recognition.onerror = (event: any) => {
        setIsListening(false);
        const errCode = event?.error || 'unknown';
        const needsMic = errCode === 'not-allowed' || errCode === 'service-not-allowed';
        setMicPermissionNeeded(needsMic);
        setDispatchBanner({
          text: needsMic
            ? 'Microphone permission required for Voice Input.'
            : errCode === 'network'
            ? 'Voice STT blocked by browser network/privacy setting (Brave blocks Google STT by default).'
            : `Voice input error: ${errCode}`,
          tone: 'error',
        });
      };
      recognition.onend = () => {
        setIsListening(false);
        recognitionRef.current = null;
        if (autoRunVoice && latestTranscript.trim()) {
          setIsRunning(true);
          chrome.runtime.sendMessage(
            {
              type: 'EXECUTE_NATURAL_TASK',
              payload: { prompt: latestTranscript.trim(), mode, tabId: lockedTabId || activeTabId },
            },
            () => setIsRunning(false)
          );
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      setIsListening(false);
      setDispatchBanner({ text: `Could not start voice input: ${String(err)}`, tone: 'error' });
    }
  };
  toggleVoiceRef.current = toggleVoiceInput;

  const handleSaveMacro = () => {
    const label = macroLabel.trim();
    const prompt = macroPrompt.trim();
    if (!label || !prompt) return;
    const next: CustomMacroItem[] = [
      { id: 'mac-' + Date.now().toString(36), label, prompt },
      ...customMacros,
    ].slice(0, 20);
    setCustomMacros(next);
    chrome.storage.local.set({ customMacros: next });
    setMacroLabel('');
    setMacroPrompt('');
    setShowMacroForm(false);
  };

  const handleDeleteMacro = (id: string) => {
    const next = customMacros.filter((m) => m.id !== id);
    setCustomMacros(next);
    chrome.storage.local.set({ customMacros: next });
  };

  const captureLivePreview = () => {
    setIsPreviewLoading(true);
    chrome.runtime.sendMessage({ type: 'TAKE_SCREENSHOT_LIVE' }, (res) => {
      setIsPreviewLoading(false);
      if (res && res.success && res.data?.base64) {
        setPreviewUrl(`data:image/png;base64,${res.data.base64}`);
      }
    });
  };

  const refreshDownloads = () => {
    if (chrome.downloads?.search) {
      chrome.downloads.search({ limit: 8, orderBy: ['-startTime'] }, (items) => {
        if (items) {
          setDownloads(
            items.map((d) => ({
              id: d.id,
              filename: d.filename.split(/[/\\]/).pop() || d.filename || 'Downloaded File',
              fileSize: d.fileSize || 0,
              state: d.state,
              startTime: d.startTime,
            }))
          );
        }
      });
    }
  };

  const refreshTabs = () => {
    chrome.tabs.query({}, (allTabs) => {
      setTabs(
        allTabs.map((t) => ({
          id: t.id,
          title: t.title,
          url: t.url,
          favIconUrl: t.favIconUrl,
          active: t.active,
        }))
      );
      const active = allTabs.find((t) => t.active);
      if (active) setActiveTabId(active.id);
    });
  };

  const toggleAutomation = () => {
    const next = !automationEnabled;
    setAutomationEnabled(next);
    chrome.storage.local.set({ automationEnabled: next });
    chrome.runtime.sendMessage({ type: 'SET_AUTOMATION_ENABLED', enabled: next }).catch(() => {});
    if (!next) {
      setIsRunning(false);
      setDispatchBanner({ text: 'AI Automation Paused. Click "AI: ON" to resume.', tone: 'info' });
    } else {
      setDispatchBanner({ text: 'AI Automation Resumed.', tone: 'success' });
    }
  };

  const toggleBridgePower = () => {
    const next = !bridgeEnabled;
    setBridgeEnabled(next);
    chrome.runtime.sendMessage({ type: 'SET_BRIDGE_ENABLED', enabled: next }, (res) => {
      if (res) {
        setConnected(Boolean(res.connected));
        if (res.bridgeEnabled !== undefined) setBridgeEnabled(Boolean(res.bridgeEnabled));
      } else if (!next) {
        setConnected(false);
      }
      setDispatchBanner({
        text: next ? 'Local Bridge turning ON & connecting...' : 'Local Bridge turned OFF & Native Host closed.',
        tone: next ? 'info' : 'error',
      });
    });
  };

  const toggleLockTab = (tabId: number) => {
    const nextLocked = lockedTabId === tabId ? null : tabId;
    setLockedTabId(nextLocked);
    chrome.storage.local.set({ lockedTabId: nextLocked });
    chrome.runtime.sendMessage({ type: 'SET_LOCKED_TAB', tabId: nextLocked }).catch(() => {});
  };

  useEffect(() => {
    chrome.storage.local.get(['bridgeConnected', 'bridgeEnabled', 'automationMode', 'automationEnabled', 'lockedTabId', 'missionHistory', 'customMacros', 'cursorSpeed', 'trustedCdpMode'], (res) => {
      setConnected(!!res.bridgeConnected);
      if (res.bridgeEnabled !== undefined) setBridgeEnabled(!!res.bridgeEnabled);
      if (res.automationMode) setMode(res.automationMode);
      if (res.automationEnabled !== undefined) setAutomationEnabled(!!res.automationEnabled);
      if (res.lockedTabId) setLockedTabId(res.lockedTabId);
      if (res.missionHistory) setHistory(res.missionHistory);
      if (Array.isArray(res.customMacros)) setCustomMacros(res.customMacros);
      if (res.cursorSpeed === 'fast' || res.cursorSpeed === 'demo' || res.cursorSpeed === 'natural') {
        setCursorSpeed(res.cursorSpeed);
      }
      if (res.trustedCdpMode !== undefined) {
        setTrustedCdpMode(!!res.trustedCdpMode);
      }
    });

    refreshTabs();
    refreshDownloads();
    refreshDevTelemetry();
    chrome.runtime.sendMessage({ type: 'GET_REPLAY_HISTORY' }, (res) => {
      if (res?.success && Array.isArray(res.runs)) {
        setReplayRuns(res.runs);
        if (res.runs[0]?.id) setActiveReplayId(res.runs[0].id);
      }
    });
    chrome.storage.local.get(
      [
        'llmGuidanceMode',
        'voiceReplyEnabled',
        'voiceLang',
        'autoRunVoice',
        'speechRate',
        'intentMode',
        'activeWorkspaceTab',
        'drishtiChatHistory',
        'drishtiChatThreads',
        'drishtiActiveThreadId',
      ],
      (res) => {
        if (res.llmGuidanceMode === 'show' || res.llmGuidanceMode === 'do') {
          setGuidanceMode(res.llmGuidanceMode);
        }
        if (typeof res.voiceReplyEnabled === 'boolean') setVoiceReplyEnabled(res.voiceReplyEnabled);
        if (res.voiceLang === 'en-IN' || res.voiceLang === 'hi-IN') setVoiceLang(res.voiceLang);
        if (typeof res.autoRunVoice === 'boolean') setAutoRunVoice(res.autoRunVoice);
        if (typeof res.speechRate === 'number') setSpeechRate(res.speechRate);
        if (res.intentMode === 'auto' || res.intentMode === 'chat' || res.intentMode === 'agent') {
          setIntentMode(res.intentMode);
          if (res.intentMode === 'chat') setActiveWorkspaceTab('chat');
          else if (res.intentMode === 'agent') setActiveWorkspaceTab('task');
          else if (res.activeWorkspaceTab === 'chat' || res.activeWorkspaceTab === 'task') {
            setActiveWorkspaceTab(res.activeWorkspaceTab);
          }
        } else if (res.activeWorkspaceTab === 'chat' || res.activeWorkspaceTab === 'task') {
          setActiveWorkspaceTab(res.activeWorkspaceTab);
        }
        if (Array.isArray(res.drishtiChatThreads)) {
          setChatThreads(res.drishtiChatThreads.slice(0, 12));
        }
        if (typeof res.drishtiActiveThreadId === 'string' && res.drishtiActiveThreadId) {
          setActiveThreadId(res.drishtiActiveThreadId);
        }
        if (Array.isArray(res.drishtiChatHistory)) {
          setChatMessages(res.drishtiChatHistory.slice(-20));
        }
      }
    );

    const listener = (msg: {
      type: string;
      connected?: boolean;
      action?: string;
      status?: string;
      category?: string;
      meta?: ActionLog['meta'];
      payload?: any;
    }) => {
      if (msg.type === 'CONNECTION_STATUS') {
        setConnected(!!msg.connected);
      }
      if (msg.type === 'HUMAN_ACTIVITY') {
        setHumanTakeoverActive(true);
        setTimeout(() => setHumanTakeoverActive(false), 3500);
      }
      if (msg.type === 'BRIDGE_ACTION') {
        if (msg.category === 'TAKEOVER') {
          setHumanTakeoverActive(true);
          setTimeout(() => setHumanTakeoverActive(false), 3500);
        }
        if (msg.category === 'AGENT' && msg.action) {
          setDispatchBanner({
            text: msg.action,
            tone: msg.status === 'error' ? 'error' : msg.status === 'success' ? 'success' : 'info',
          });
        }
        setLogs((prev) => [
          {
            id: String(Date.now() + Math.random()),
            action: msg.action || 'Unknown Action',
            category: msg.category || 'MCP',
            timestamp: new Date().toLocaleTimeString(),
            status: (msg.status as any) || 'success',
            meta: msg.meta,
          },
          ...prev.slice(0, 79),
        ]);
        refreshTabs();
        refreshDownloads();
      }
      if (msg.type === 'AUTONOMOUS_BRAIN_STATUS' && msg.payload) {
        setBrainState(msg.payload);
        if (msg.payload.active) {
          setDispatchBanner(null);
          if (voicePrefsRef.current.voiceReplyEnabled) {
            if (msg.payload.humanPrompt) {
              void speakNaturalReply(String(msg.payload.humanPrompt).slice(0, 220), voicePrefsRef.current.voiceLang, {
                rate: voicePrefsRef.current.speechRate,
                onStart: () => setIsSpeaking(true),
                onEnd: () => setIsSpeaking(false),
              });
            } else if (
              msg.payload.thought &&
              msg.payload.action !== 'done' &&
              msg.payload.action !== 'fail' &&
              !voicePrefsRef.current.isSpeaking
            ) {
              void speakNaturalReply(String(msg.payload.thought).slice(0, 140), voicePrefsRef.current.voiceLang, {
                rate: voicePrefsRef.current.speechRate,
                onStart: () => setIsSpeaking(true),
                onEnd: () => setIsSpeaking(false),
              });
            }
          }
        }
      }
      if (msg.type === 'AUTONOMOUS_MISSION_RESULT' && msg.payload) {
        setMissionResult(msg.payload);
        if (voicePrefsRef.current.voiceReplyEnabled && msg.payload.summary) {
          void speakNaturalReply(String(msg.payload.summary), voicePrefsRef.current.voiceLang, {
            rate: voicePrefsRef.current.speechRate,
            onStart: () => setIsSpeaking(true),
            onEnd: () => {
              setIsSpeaking(false);
              if (voicePrefsRef.current.autoRunVoice && voicePrefsRef.current.voiceReplyEnabled && !voicePrefsRef.current.isListening) {
                setTimeout(() => toggleVoiceRef.current?.(), 350);
              }
            },
          });
        }
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    const storageListener = (changes: { [key: string]: chrome.storage.StorageChange }, area: string) => {
      if (area === 'local') {
        if (changes.automationEnabled !== undefined) {
          setAutomationEnabled(!!changes.automationEnabled.newValue);
        }
        if (changes.bridgeEnabled !== undefined) {
          setBridgeEnabled(!!changes.bridgeEnabled.newValue);
        }
        if (changes.bridgeConnected !== undefined) {
          setConnected(!!changes.bridgeConnected.newValue);
        }
        if (changes.lockedTabId !== undefined) {
          setLockedTabId(changes.lockedTabId.newValue || null);
        }
      }
      if (area === 'local' && changes.replayHistory && Array.isArray(changes.replayHistory.newValue)) {
        const nextRuns = changes.replayHistory.newValue as ReplayRunItem[];
        setReplayRuns(nextRuns);
        if (nextRuns[0]?.id) {
          setActiveReplayId(nextRuns[0].id);
          setReplayStepIdx(0);
        }
      }
      if (area === 'session') {
        if (changes.consoleLogs !== undefined && Array.isArray(changes.consoleLogs.newValue)) {
          setDevConsoleLogs(changes.consoleLogs.newValue);
        }
        if (changes.networkErrors !== undefined && Array.isArray(changes.networkErrors.newValue)) {
          setDevNetworkErrors(changes.networkErrors.newValue);
        }
      }
    };
    chrome.storage.onChanged.addListener(storageListener);
    const interval = setInterval(refreshTabs, 4000);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      chrome.storage.onChanged.removeListener(storageListener);
      clearInterval(interval);
    };
  }, []);

  // Timer for running tasks
  useEffect(() => {
    let timer: any;
    if (isRunning) {
      timer = setInterval(() => setElapsedSeconds((s) => s + 1), 1000);
    } else {
      setElapsedSeconds(0);
    }
    return () => clearInterval(timer);
  }, [isRunning]);

  // Video-like replay playback loop
  useEffect(() => {
    const activeRun = replayRuns.find((r) => r.id === activeReplayId) || replayRuns[0];
    if (!isPlayingReplay || !activeRun || activeRun.steps.length === 0) return;
    const intervalMs = replaySpeed === 2 ? 450 : 900;
    const t = setInterval(() => {
      setReplayStepIdx((idx) => {
        if (idx + 1 >= activeRun.steps.length) {
          setIsPlayingReplay(false);
          return idx;
        }
        return idx + 1;
      });
    }, intervalMs);
    return () => clearInterval(t);
  }, [isPlayingReplay, replaySpeed, activeReplayId, replayRuns]);

  const saveMissionToHistory = (status: 'success' | 'stopped' | 'failed') => {
    if (!taskPrompt.trim()) return;
    const item: MissionHistoryItem = {
      id: 'm-' + Date.now().toString(36),
      prompt: taskPrompt.trim(),
      timestamp: new Date().toLocaleTimeString(),
      durationSeconds: elapsedSeconds,
      status,
      stepCount: logs.length,
    };
    const next = [item, ...history.filter(h => h.prompt !== item.prompt)].slice(0, 10);
    setHistory(next);
    chrome.storage.local.set({ missionHistory: next });
  };

  const handleReplayMission = (item: MissionHistoryItem) => {
    setTaskPrompt(item.prompt);
  };

  const readAttachedFiles = async (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList || []).slice(0, 5);
    const loaded: Array<{ id: string; name: string; mimeType: string; textContent?: string; dataUrl?: string }> = [];
    for (const file of incoming) {
      const id = `f-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      if (file.type.startsWith('image/')) {
        if (file.size > 4 * 1024 * 1024) continue;
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => resolve('');
          reader.readAsDataURL(file);
        });
        if (dataUrl) loaded.push({ id, name: file.name, mimeType: file.type, dataUrl });
      } else {
        const text = await file.text().catch(() => '');
        if (text) loaded.push({ id, name: file.name, mimeType: file.type || 'text/plain', textContent: text.slice(0, 12000) });
      }
    }
    if (loaded.length > 0) {
      setAttachedFiles((prev) => [...prev, ...loaded].slice(0, 6));
    }
  };

  const handleStart = (overridePrompt?: string, forceIntent?: 'chat' | 'agent') => {
    const promptText = (overridePrompt ?? taskPrompt).trim();
    if (!promptText || isRunning) return;
    const hasContext = attachedFiles.length > 0 || attachedTabIds.length > 0;
    const resolvedIntent = forceIntent ?? (intentMode === 'auto' ? detectTaskIntent(promptText, hasContext) : intentMode);

    if (resolvedIntent === 'chat') {
      setActiveWorkspaceTab('chat');
      setIsRunning(true);
      setElapsedSeconds(0);
      const userMsgId = `u-${Date.now().toString(36)}`;
      const tabTitles = attachedTabIds
        .map((id) => tabs.find((t) => t.id === id)?.title || `Tab ${id}`)
        .filter(Boolean);
      const nextHistory = [
        ...chatMessages.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user' as const, content: promptText },
      ].slice(-12);

      setChatMessages((prev) => [
        ...prev,
        {
          id: userMsgId,
          role: 'user',
          content: promptText,
          attachments: attachedFiles.map((f) => f.name),
          tabTitles,
        },
      ]);
      const filesSnapshot = [...attachedFiles];
      const tabsSnapshot = [...attachedTabIds];
      if (!overridePrompt) setTaskPrompt('');
      setAttachedFiles([]);
      setAttachedTabIds([]);
      setShowTabPicker(false);

      const streamMsgId = `a-${Date.now().toString(36)}`;
      setChatMessages((prev) => [
        ...prev,
        {
          id: streamMsgId,
          role: 'assistant',
          content: '...',
        },
      ]);

      let settled = false;
      const port = chrome.runtime.connect({ name: 'drishti-chat-stream' });
      port.onMessage.addListener(
        (ev: { type?: string; text?: string; reply?: string; usage?: { promptTokens: number; completionTokens: number; totalTokens: number }; error?: string }) => {
          if (ev.type === 'CHUNK' && typeof ev.text === 'string') {
            setChatMessages((prev) =>
              prev.map((m) => (m.id === streamMsgId ? { ...m, content: ev.text || '...' } : m))
            );
            return;
          }
          if (ev.type === 'DONE') {
            settled = true;
            setIsRunning(false);
            const finalReply = String(ev.reply || '');
            setChatMessages((prev) =>
              prev.map((m) =>
                m.id === streamMsgId
                  ? { ...m, content: finalReply || '(Empty response)', tokens: ev.usage }
                  : m
              )
            );
            try {
              port.disconnect();
            } catch {}
            if (finalReply && voicePrefsRef.current.voiceReplyEnabled) {
              void speakNaturalReply(finalReply, voicePrefsRef.current.voiceLang, {
                rate: voicePrefsRef.current.speechRate,
                onStart: () => setIsSpeaking(true),
                onEnd: () => {
                  setIsSpeaking(false);
                  if (voicePrefsRef.current.autoRunVoice && voicePrefsRef.current.voiceReplyEnabled && !voicePrefsRef.current.isListening) {
                    setTimeout(() => toggleVoiceRef.current?.(), 350);
                  }
                },
              });
            }
            return;
          }
          if (ev.type === 'ERROR') {
            settled = true;
            setIsRunning(false);
            setChatMessages((prev) => prev.filter((m) => m.id !== streamMsgId));
            setDispatchBanner({ text: ev.error || 'Chat failed', tone: 'error' });
            try {
              port.disconnect();
            } catch {}
          }
        }
      );
      port.onDisconnect.addListener(() => {
        if (!settled) {
          setIsRunning(false);
        }
      });
      port.postMessage({
        type: 'CHAT_TURN_STREAM',
        messages: nextHistory,
        attachments: filesSnapshot.map(({ name, mimeType, textContent, dataUrl }) => ({
          name,
          mimeType,
          textContent,
          dataUrl,
        })),
        tabIds: tabsSnapshot,
      });
      return;
    }

    setActiveWorkspaceTab('task');
    setIsRunning(true);
    setElapsedSeconds(0);
    setDispatchBanner({ text: connected ? 'Sending mission to AI Agent...' : 'Running local quick mission...', tone: 'info' });

    const newLog: ActionLog = {
      id: String(Date.now()),
      action: `Dispatched [${mode.toUpperCase()}]: ${promptText}`,
      category: 'TASK',
      timestamp: new Date().toLocaleTimeString(),
      status: 'pending',
    };
    setLogs((prev) => [newLog, ...prev]);

    chrome.runtime.sendMessage(
      {
        type: 'EXECUTE_NATURAL_TASK',
        payload: { prompt: promptText, mode, tabId: lockedTabId || activeTabId },
      },
      (res) => {
        setIsRunning(false);
        saveMissionToHistory(res && res.success !== false ? 'success' : 'failed');
        if (res?.dispatchedTo) {
          const bannerMsg =
            res.dispatchedTo === 'antigravity'
              ? `Sent to Antigravity (${res.missionId}) — Check Antigravity sidebar or Live Stream below!`
              : `Queued in MCP Inbox (${res.missionId}) — Ready for Claude/OpenCode/Cursor`;
          setDispatchBanner({ text: bannerMsg, tone: 'success' });
          setTaskPrompt('');
          setLogs((prev) => [
            {
              id: String(Date.now() + Math.random()),
              action: bannerMsg,
              category: 'AGENT',
              timestamp: new Date().toLocaleTimeString(),
              status: 'success',
            },
            ...prev,
          ]);
        } else if (res?.error) {
          setDispatchBanner({ text: res.error, tone: 'error' });
        }
      }
    );
  };

  const handleStop = () => {
    setIsRunning(false);
    setAutomationEnabled(false);
    stopSpeaking();
    setIsSpeaking(false);
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {}
    }
    setIsListening(false);
    saveMissionToHistory('stopped');
    chrome.runtime.sendMessage({ type: 'STOP_TASK' });
    setLogs((prev) => [
      {
        id: String(Date.now()),
        action: 'Task Halted (Emergency Stop Activated)',
        category: 'SAFETY',
        timestamp: new Date().toLocaleTimeString(),
        status: 'error',
      },
      ...prev,
    ]);
  };

  const generatedScript = exportSessionScript(
    [...logs]
      .reverse()
      .filter((l) => l.status === 'success' && (l.meta?.rawAction || !l.action.startsWith('Executing')))
      .map((l) => ({
        action: l.meta?.rawAction || l.action,
        url: l.meta?.url,
        selector: l.meta?.selector,
        text: l.meta?.text,
        key: l.meta?.key,
        amount: l.meta?.amount,
        timestamp: l.timestamp,
      })),
    exportFormat
  );

  const handleCopyExportCode = () => {
    navigator.clipboard.writeText(generatedScript);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  const handleDownloadExportCode = () => {
    const ext =
      exportFormat === 'playwright-py'
        ? 'py'
        : exportFormat === 'puppeteer-js'
        ? 'js'
        : exportFormat === 'drishti-cli'
        ? 'sh'
        : 'ts';
    const blob = new Blob([generatedScript], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `drishti-mission.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSwitchTab = (tabId?: number) => {
    if (!tabId) return;
    chrome.tabs.update(tabId, { active: true }, () => refreshTabs());
  };

  const handleCloseTab = (tabId?: number, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!tabId) return;
    chrome.tabs.remove(tabId, () => refreshTabs());
  };

  return (
    <div className="flex flex-col h-screen bg-[#070b14] text-slate-100 font-sans select-none overflow-hidden">
      {/* Top Navbar */}
      <div className="flex items-center justify-between px-4 py-3 bg-[#0a0f1c] border-b border-slate-800/90 shadow-md">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-cyan-500 via-blue-600 to-indigo-600 p-[1.5px] shadow-[0_0_15px_rgba(59,130,246,0.3)] flex items-center justify-center">
            <div className="w-full h-full bg-[#080d19] rounded-[10px] flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-cyan-400" />
            </div>
          </div>
          <div>
            <div className="font-extrabold text-sm tracking-tight text-white flex items-center gap-2">
              Drishti Control Deck
              <span className="text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 border border-blue-500/30">
                PRO
              </span>
            </div>
            <p className="text-[10px] text-slate-400 font-medium">Autonomous Multi-Agent Controller (दृष्टि नियंत्रण कक्ष)</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Master AI Toggle */}
          <button
            onClick={toggleAutomation}
            className={`btn-tactile flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold border transition ${
              automationEnabled
                ? 'bg-blue-950/70 border-blue-500/50 text-blue-300 hover:bg-blue-900/60 shadow-[0_0_10px_rgba(59,130,246,0.2)]'
                : 'bg-amber-950/70 border-amber-500/50 text-amber-300 hover:bg-amber-900/60'
            }`}
            title={automationEnabled ? 'AI Automation is Active (Click to Pause)' : 'AI Automation is Paused (Click to Resume)'}
          >
            <Power className={`w-3 h-3 ${automationEnabled ? 'text-blue-400' : 'text-amber-400'}`} />
            <span>{automationEnabled ? 'AI: ON' : 'AI: PAUSED'}</span>
          </button>

          {/* Clickable Bridge Power Toggle */}
          <button
            type="button"
            onClick={toggleBridgePower}
            className={`btn-tactile flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold border transition ${
              !bridgeEnabled
                ? 'bg-slate-900/80 border-slate-600/60 text-slate-300 hover:bg-slate-800/80'
                : connected
                ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-300 hover:bg-emerald-900/60'
                : 'bg-rose-950/70 border-rose-500/40 text-rose-300 hover:bg-rose-900/60'
            }`}
            title={
              !bridgeEnabled
                ? 'Local Bridge is OFF (Click to Turn ON)'
                : connected
                ? 'Local Bridge Connected (Click to Turn OFF & close Native Host)'
                : 'Local Bridge Offline (Click to Turn OFF)'
            }
          >
            <span
              className={`w-2 h-2 rounded-full ${
                !bridgeEnabled
                  ? 'bg-slate-500'
                  : connected
                  ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]'
                  : 'bg-rose-500'
              }`}
            />
            <span>{!bridgeEnabled ? 'Bridge OFF' : connected ? 'Bridge 7483' : 'Bridge Offline'}</span>
          </button>

          <button
            onClick={() => chrome.runtime.openOptionsPage()}
            className="btn-tactile p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
            title="Open Options"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main Scrollable Canvas */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {/* Task Creator Card */}
        <div className="bg-gradient-to-b from-[#0f172a]/90 to-[#0a101f]/90 border border-slate-800/90 rounded-2xl p-4 shadow-xl space-y-3 relative overflow-hidden">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-2">
              <Zap className="w-3.5 h-3.5 text-blue-400" />
              Natural Language Mission
            </label>

            {/* Mode & Cursor Speed Controls */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const next = !trustedCdpMode;
                  setTrustedCdpMode(next);
                  chrome.storage.local.set({ trustedCdpMode: next });
                }}
                className={`px-2 py-1 rounded-lg border text-[9px] font-bold uppercase transition ${
                  trustedCdpMode
                    ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                    : 'bg-[#060a12] border-slate-800 text-slate-400'
                }`}
                title="Trusted CDP Input: Uses real mouse & keyboard events."
              >
                Trusted CDP Input: {trustedCdpMode ? 'ON' : 'OFF'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = cursorSpeed === 'natural' ? 'demo' : cursorSpeed === 'demo' ? 'fast' : 'natural';
                  setCursorSpeed(next);
                  chrome.storage.local.set({ cursorSpeed: next });
                }}
                className="px-2 py-1 rounded-lg bg-[#060a12] border border-slate-800 text-[9px] font-bold uppercase text-cyan-300 hover:border-cyan-500/50 transition"
                title="Cycle Human Cursor Speed (Natural / Demo Slow / Fast)"
              >
                Cursor: {cursorSpeed}
              </button>
              <div className="flex items-center gap-1 bg-[#060a12] p-1 rounded-xl border border-slate-800">
              {(['manual', 'assisted', 'auto'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => {
                  setMode(m);
                  chrome.storage.local.set({ automationMode: m });
                }}
                  className={`btn-tactile px-2.5 py-1 rounded-lg capitalize text-[10px] font-bold transition-all duration-200 ${
                    mode === m
                      ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-md shadow-blue-500/25'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {m}
                </button>
              ))}
              </div>
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center p-0.5 rounded-full bg-[#060a12] border border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setIntentMode('auto');
                  chrome.storage.local.set({ intentMode: 'auto' });
                }}
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition ${
                  intentMode === 'auto'
                    ? 'bg-cyan-600/90 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title="AI automatically detects whether to Chat or run a Browser Task"
              >
                Auto
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveWorkspaceTab('chat');
                  setIntentMode('chat');
                  chrome.storage.local.set({ activeWorkspaceTab: 'chat', intentMode: 'chat' });
                }}
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition ${
                  intentMode === 'chat'
                    ? 'bg-emerald-600/90 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title="Lock to Chat mode (never auto-switches to Task)"
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveWorkspaceTab('task');
                  setIntentMode('agent');
                  chrome.storage.local.set({ activeWorkspaceTab: 'task', intentMode: 'agent' });
                }}
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition ${
                  intentMode === 'agent'
                    ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title="Lock to Task mode (always runs Browser Automation)"
              >
                Task
              </button>
            </div>
            <p className="text-[10px] text-slate-400 truncate">
              {intentMode === 'auto'
                ? 'Auto-Detect: Chat or Browser Task'
                : intentMode === 'chat'
                ? 'Chat Locked (Code, Tabs & Files)'
                : 'Task Locked (Browser Automation)'}
            </p>
          </div>

          {/* Textarea + Drag-and-Drop Attachments */}
          <div
            className={`relative rounded-xl transition ${isDragOver ? 'ring-2 ring-cyan-400 bg-cyan-950/20' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragOver(false);
              if (e.dataTransfer?.files?.length) {
                void readAttachedFiles(e.dataTransfer.files);
              }
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.txt,.md,.html,.css,.js,.ts,.tsx,.jsx,.json,.csv,.py,.sql,.xml,.yaml,.yml"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void readAttachedFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />
            <textarea
              value={taskPrompt}
              onChange={(e) => setTaskPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  handleStart();
                }
              }}
              placeholder="Chat, generate HTML/code, drop files/tabs, or automate browser (e.g., 'HTML calculator likho', 'Attached tab summarize kro', 'YouTube song play kro')..."
              rows={3}
              className="w-full bg-[#060a12]/90 border border-slate-700/80 rounded-xl p-3 text-slate-100 placeholder-slate-500 text-xs focus:outline-none focus:border-blue-500/80 focus:ring-1 focus:ring-blue-500/50 resize-none transition-all leading-relaxed"
            />
            {(attachedFiles.length > 0 || attachedTabIds.length > 0) && (
              <div className="flex flex-wrap gap-1.5 px-1 pt-1.5">
                {attachedFiles.map((f) => (
                  <span
                    key={f.id}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-950/60 border border-cyan-500/40 text-[10px] text-cyan-200"
                  >
                    <Paperclip className="w-2.5 h-2.5" />
                    <span className="max-w-[110px] truncate">{f.name}</span>
                    <button
                      type="button"
                      onClick={() => setAttachedFiles((prev) => prev.filter((x) => x.id !== f.id))}
                      className="text-slate-400 hover:text-white"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                ))}
                {attachedTabIds.map((tid) => {
                  const t = tabs.find((x) => x.id === tid);
                  return (
                    <span
                      key={tid}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-950/60 border border-indigo-500/40 text-[10px] text-indigo-200"
                    >
                      <Layers className="w-2.5 h-2.5" />
                      <span className="max-w-[110px] truncate">{t?.title || `Tab ${tid}`}</span>
                      <button
                        type="button"
                        onClick={() => setAttachedTabIds((prev) => prev.filter((x) => x !== tid))}
                        className="text-slate-400 hover:text-white"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap justify-between items-center gap-1.5 px-1 mt-1.5 text-[10px] text-slate-500">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700/80 text-[9px] font-bold text-slate-300 hover:text-cyan-300 transition"
                  title="Attach file (or drag & drop onto box)"
                >
                  <Paperclip className="w-2.5 h-2.5" />
                  File
                </button>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowTabPicker(!showTabPicker)}
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700/80 text-[9px] font-bold text-slate-300 hover:text-indigo-300 transition"
                    title="Attach open browser tab as chat context"
                  >
                    <Layers className="w-2.5 h-2.5" />
                    Tab ({attachedTabIds.length})
                  </button>
                  {showTabPicker && (
                    <div className="absolute left-0 bottom-7 z-30 w-60 max-h-40 overflow-y-auto rounded-xl bg-[#0b101e] border border-slate-700 shadow-2xl p-1.5 space-y-1">
                      {tabs.map((t) => {
                        const tid = t.id;
                        if (typeof tid !== 'number') return null;
                        const selected = attachedTabIds.includes(tid);
                        return (
                          <button
                            key={tid}
                            type="button"
                            onClick={() => {
                              setAttachedTabIds((prev) =>
                                selected ? prev.filter((x) => x !== tid) : [...prev, tid].slice(0, 4)
                              );
                            }}
                            className={`w-full text-left px-2 py-1 rounded-lg text-[10px] truncate ${
                              selected ? 'bg-indigo-600/30 text-indigo-200 border border-indigo-500/40' : 'text-slate-300 hover:bg-slate-800'
                            }`}
                          >
                            {selected ? '✓ ' : ''}
                            {t.title || t.url || `Tab ${tid}`}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                {activeTabId && (
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => {
                      const targetId = lockedTabId || activeTabId;
                      if (targetId && !attachedTabIds.includes(targetId)) {
                        setAttachedTabIds((prev) => [...prev, targetId].slice(0, 4));
                      }
                      setActiveWorkspaceTab('chat');
                      handleStart('Is open tab ka clear summary aur key points batao', 'chat');
                    }}
                    className="px-1.5 py-0.5 rounded border border-cyan-500/30 bg-cyan-950/40 text-[9px] font-bold text-cyan-300 hover:bg-cyan-900/40 disabled:opacity-40 transition"
                    title="Attach current tab & summarize immediately"
                  >
                    Summarize Tab
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const next = !voiceReplyEnabled;
                    setVoiceReplyEnabled(next);
                    chrome.storage.local.set({ voiceReplyEnabled: next });
                    if (!next) {
                      stopSpeaking();
                      setIsSpeaking(false);
                    }
                  }}
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-bold transition ${
                    voiceReplyEnabled
                      ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                      : 'bg-slate-800/80 border-slate-700/80 text-slate-400'
                  }`}
                  title="Auto-Speak Replies in Natural Google Hindi"
                >
                  {voiceReplyEnabled ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
                  <span>TTS</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const rates = [0.9, 1.0, 1.15, 1.25];
                    const next = rates[(rates.indexOf(speechRate) + 1) % rates.length] || 1.0;
                    setSpeechRate(next);
                    chrome.storage.local.set({ speechRate: next });
                  }}
                  className="px-1.5 py-0.5 rounded border border-slate-700/80 bg-slate-800/80 text-[9px] font-bold text-slate-300 hover:text-cyan-300 transition"
                  title="Cycle Voice Speed"
                >
                  {speechRate}x
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = !autoRunVoice;
                    setAutoRunVoice(next);
                    chrome.storage.local.set({ autoRunVoice: next });
                  }}
                  className={`px-1.5 py-0.5 rounded border text-[9px] font-bold transition ${
                    autoRunVoice
                      ? 'bg-cyan-950/60 border-cyan-500/40 text-cyan-300'
                      : 'bg-slate-800/80 border-slate-700/80 text-slate-400'
                  }`}
                  title="Automatically run mission after speaking"
                >
                  Auto-Run
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const nextLang = voiceLang === 'en-IN' ? 'hi-IN' : 'en-IN';
                    setVoiceLang(nextLang);
                    chrome.storage.local.set({ voiceLang: nextLang });
                  }}
                  className="px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700/80 text-[9px] font-bold text-slate-300 hover:text-cyan-300 transition"
                  title="Switch Voice Recognition Language (English / Hindi)"
                >
                  {voiceLang === 'en-IN' ? 'EN' : 'HI'}
                </button>
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-bold transition ${
                    isListening
                      ? 'bg-rose-950/80 border-rose-500/60 text-rose-300 animate-pulse'
                      : 'bg-slate-800/80 border-slate-700/80 text-slate-300 hover:text-cyan-300 hover:border-cyan-500/40'
                  }`}
                  title={isListening ? 'Stop Voice Input' : 'Speak Mission (Hindi / English)'}
                >
                  {isListening ? <MicOff className="w-3 h-3 text-rose-400" /> : <Mic className="w-3 h-3 text-cyan-400" />}
                  <span>{isListening ? 'Listening...' : 'Voice'}</span>
                </button>
                <span>{taskPrompt.length} chars</span>
              </div>
            </div>
          </div>

          {/* Quick Prompt Chips + Custom Saved Macros (Zero Emojis, pure vector icons) */}
          <div className="space-y-1.5 pt-1">
            <div className="flex flex-wrap gap-1.5">
              {QUICK_PROMPTS.map((item, idx) => (
                <button
                  key={idx}
                  onClick={() => setTaskPrompt(item.prompt)}
                  className="chip-tactile text-[10px] text-slate-300 hover:text-cyan-300 bg-slate-800/60 hover:bg-slate-800 border border-slate-700/60 hover:border-cyan-500/40 px-2.5 py-1.5 rounded-lg transition-all text-left truncate max-w-full flex items-center gap-1.5"
                >
                  <Sparkles className="w-3 h-3 text-cyan-400 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
              {customMacros.map((macro) => (
                <div
                  key={macro.id}
                  className="chip-tactile text-[10px] text-emerald-200 bg-emerald-950/40 hover:bg-emerald-950/70 border border-emerald-500/40 px-2 py-1 rounded-lg transition-all flex items-center gap-1.5 max-w-full"
                >
                  <button
                    type="button"
                    onClick={() => setTaskPrompt(macro.prompt)}
                    className="flex items-center gap-1 truncate text-left"
                    title={macro.prompt}
                  >
                    <Bookmark className="w-3 h-3 text-emerald-400 shrink-0" />
                    <span className="truncate">{macro.label}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteMacro(macro.id)}
                    className="text-slate-400 hover:text-rose-400 shrink-0"
                    title="Delete Macro"
                  >
                    <Trash2 className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() => {
                  if (!showMacroForm && taskPrompt.trim()) {
                    setMacroPrompt(taskPrompt.trim());
                  }
                  setShowMacroForm(!showMacroForm);
                }}
                className="chip-tactile text-[10px] text-cyan-300 bg-cyan-950/40 hover:bg-cyan-950/70 border border-cyan-500/40 px-2.5 py-1.5 rounded-lg transition-all flex items-center gap-1"
              >
                <Plus className="w-3 h-3" />
                <span>Add Macro</span>
              </button>
            </div>

            {showMacroForm && (
              <div className="p-2.5 rounded-xl bg-[#060a12]/90 border border-cyan-500/30 space-y-2">
                <input
                  type="text"
                  value={macroLabel}
                  onChange={(e) => setMacroLabel(e.target.value)}
                  placeholder="Macro label (e.g., Check GitHub PRs)"
                  className="w-full bg-slate-900/90 border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                />
                <textarea
                  value={macroPrompt}
                  onChange={(e) => setMacroPrompt(e.target.value)}
                  placeholder="Macro instruction prompt..."
                  rows={2}
                  className="w-full bg-slate-900/90 border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500 resize-none"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowMacroForm(false)}
                    className="px-2.5 py-1 rounded-lg text-[10px] font-semibold text-slate-400 hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveMacro}
                    disabled={!macroLabel.trim() || !macroPrompt.trim()}
                    className="px-3 py-1 rounded-lg text-[10px] font-bold bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-40"
                  >
                    Save Macro
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Execution Controls */}
          <div className="flex items-center gap-2 pt-1">
            <button
              onClick={() => handleStart()}
              disabled={isRunning || !taskPrompt.trim()}
              className="btn-tactile flex-1 py-2.5 px-4 rounded-xl font-bold text-xs bg-gradient-to-r from-cyan-600 via-blue-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 text-white shadow-lg shadow-blue-600/30 disabled:opacity-40 transition-all flex items-center justify-center gap-2"
            >
              <Play className={`w-3.5 h-3.5 ${isRunning ? 'animate-pulse text-cyan-300' : ''}`} />
              <span>{isRunning ? `Running (${elapsedSeconds}s)...` : connected ? 'Send to AI Agent' : 'Execute Mission'}</span>
            </button>

            <button
              onClick={handleStop}
              className="btn-tactile py-2.5 px-4 rounded-xl font-bold text-xs bg-rose-950/80 hover:bg-rose-900 border border-rose-500/50 text-rose-200 transition-all flex items-center gap-1.5 shadow-md shadow-rose-950/50"
            >
              <Square className="w-3.5 h-3.5 text-rose-400 fill-rose-400" />
              <span>Stop</span>
            </button>
          </div>

          {humanTakeoverActive && (
            <div className="p-2.5 rounded-xl text-[11px] font-medium border bg-amber-950/50 border-amber-500/40 text-amber-300 flex items-center gap-2">
              <Hand className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Human activity detected — AI politely yielding</span>
            </div>
          )}

          {dispatchBanner && (
            <div
              className={`p-2.5 rounded-xl text-[11px] font-medium border flex items-center justify-between gap-2 animate-in fade-in duration-200 ${
                dispatchBanner.tone === 'success'
                  ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
                  : dispatchBanner.tone === 'error'
                  ? 'bg-rose-950/50 border-rose-500/40 text-rose-300'
                  : 'bg-cyan-950/50 border-cyan-500/40 text-cyan-300'
              }`}
            >
              <span className="truncate">{stripMarkdownInline(dispatchBanner.text)}</span>
              <div className="flex items-center gap-1.5 shrink-0">
                {micPermissionNeeded && (
                  <button
                    type="button"
                    onClick={() => {
                      chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html?mic=1') });
                    }}
                    className="px-2 py-0.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-[10px] font-bold"
                  >
                    Enable Mic
                  </button>
                )}
                <button
                  onClick={() => {
                    setDispatchBanner(null);
                    setMicPermissionNeeded(false);
                  }}
                  className="text-slate-400 hover:text-white shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>
          )}

          {brainState?.active && (
            <div className="p-2.5 rounded-xl bg-indigo-950/40 border border-indigo-500/35 text-[11px] space-y-2 animate-in fade-in duration-200">
              <div className="flex items-center justify-between gap-2 text-indigo-300 font-semibold">
                <span className="flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                  <span>
                    Autonomous Brain{brainState.step ? ` · Step ${brainState.step}/${brainState.maxSteps || 30}` : ''}
                  </span>
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const next = guidanceMode === 'do' ? 'show' : 'do';
                      setGuidanceMode(next);
                      chrome.storage.local.set({ llmGuidanceMode: next });
                    }}
                    className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold ${
                      guidanceMode === 'show'
                        ? 'bg-amber-500/20 border-amber-500/40 text-amber-200'
                        : 'bg-indigo-500/20 border-indigo-500/40 text-indigo-200'
                    }`}
                    title="Toggle between Do It (autonomous) and Show Me (spotlight guide)"
                  >
                    {guidanceMode === 'show' ? 'Show Me' : 'Do It'}
                  </button>
                  {typeof brainState.memoryCount === 'number' && brainState.memoryCount > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-200">
                      Mem: {brainState.memoryCount}
                    </span>
                  )}
                </div>
              </div>
              {brainState.thought && (
                <div className="text-slate-300 leading-snug line-clamp-2">{brainState.thought}</div>
              )}
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={redirectText}
                  onChange={(e) => setRedirectText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && redirectText.trim()) {
                      chrome.runtime.sendMessage({ type: 'AUTONOMOUS_REDIRECT', goal: redirectText.trim() });
                      setRedirectText('');
                    }
                  }}
                  placeholder="Redirect mid-task (e.g. sort by lowest price)..."
                  className="flex-1 px-2 py-1 rounded-md bg-slate-950/70 border border-indigo-500/30 text-[10px] text-white placeholder-slate-500 focus:border-indigo-400 outline-none"
                />
                <button
                  type="button"
                  disabled={!redirectText.trim()}
                  onClick={() => {
                    if (!redirectText.trim()) return;
                    chrome.runtime.sendMessage({ type: 'AUTONOMOUS_REDIRECT', goal: redirectText.trim() });
                    setRedirectText('');
                  }}
                  className="px-2 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-[10px] font-bold"
                >
                  Redirect
                </button>
              </div>
              {brainState.humanPrompt && (
                <div className="p-2 rounded-lg bg-amber-950/50 border border-amber-500/40 space-y-2">
                  <div className="flex items-start gap-1.5 text-amber-200 font-medium">
                    <Hand className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                    <span>{brainState.humanPrompt}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => chrome.runtime.sendMessage({ type: 'AUTONOMOUS_HUMAN_RESPONSE', resume: true })}
                      className="flex-1 flex items-center justify-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-bold"
                    >
                      <Play className="w-3 h-3" />
                      Resume Agent
                    </button>
                    <button
                      type="button"
                      onClick={() => chrome.runtime.sendMessage({ type: 'AUTONOMOUS_HUMAN_RESPONSE', resume: false })}
                      className="px-2.5 py-1 rounded-md bg-rose-600/80 hover:bg-rose-500 text-white text-[10px] font-bold"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeWorkspaceTab === 'chat' && (chatMessages.length > 0 || chatThreads.length > 0) && (
            <div className="p-2.5 rounded-xl bg-[#070b14] border border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between text-[10px] text-slate-400 font-bold uppercase tracking-wider">
                <span>AI Chat &amp; Code Thread ({chatMessages.length})</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      stopSpeaking();
                      setIsSpeaking(false);
                      setActiveThreadId(`t-${Date.now().toString(36)}`);
                      setChatMessages([]);
                      chrome.storage.local.remove('drishtiChatHistory').catch(() => {});
                    }}
                    className="text-emerald-400 hover:text-emerald-300"
                    title="Start a new chat thread (saves current thread in History)"
                  >
                    + New
                  </button>
                  {chatThreads.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowThreadList((v) => !v)}
                      className="text-indigo-400 hover:text-indigo-300"
                      title="Switch between saved chat threads"
                    >
                      History ({chatThreads.length})
                    </button>
                  )}
                  {chatMessages.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const md = chatMessages
                          .map((m) => `### ${m.role === 'user' ? 'You' : 'Drishti AI'}\n\n${m.content}`)
                          .join('\n\n---\n\n');
                        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `drishti-chat-${Date.now().toString(36)}.md`;
                        a.click();
                        setTimeout(() => URL.revokeObjectURL(url), 4000);
                      }}
                      className="text-cyan-400 hover:text-cyan-300 inline-flex items-center gap-1"
                      title="Export full chat as Markdown"
                    >
                      <Download className="w-3 h-3" />
                      Export
                    </button>
                  )}
                  {chatMessages.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        stopSpeaking();
                        setIsSpeaking(false);
                        setChatMessages([]);
                        setChatThreads((prev) => {
                          const next = prev.filter((t) => t.id !== activeThreadId);
                          chrome.storage.local.set({ drishtiChatThreads: next }).catch(() => {});
                          return next;
                        });
                        chrome.storage.local.remove('drishtiChatHistory').catch(() => {});
                      }}
                      className="text-slate-500 hover:text-rose-400"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              {showThreadList && chatThreads.length > 0 && (
                <div className="p-2 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1 max-h-32 overflow-y-auto">
                  {chatThreads.map((th) => (
                    <div key={th.id} className="flex items-center justify-between gap-2 text-[10px]">
                      <button
                        type="button"
                        onClick={() => {
                          setActiveThreadId(th.id);
                          setChatMessages(th.messages);
                          setShowThreadList(false);
                          chrome.storage.local.set({ drishtiChatHistory: th.messages, drishtiActiveThreadId: th.id }).catch(() => {});
                        }}
                        className={`flex-1 text-left truncate px-2 py-1 rounded ${
                          th.id === activeThreadId
                            ? 'bg-cyan-950/60 text-cyan-200 border border-cyan-500/30'
                            : 'text-slate-300 hover:bg-slate-800/70'
                        }`}
                      >
                        {th.title} ({th.messages.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setChatThreads((prev) => {
                            const next = prev.filter((x) => x.id !== th.id);
                            chrome.storage.local.set({ drishtiChatThreads: next }).catch(() => {});
                            return next;
                          });
                        }}
                        className="text-slate-500 hover:text-rose-400 px-1"
                        title="Delete thread"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                {chatMessages.map((m) => (
                  <div
                    key={m.id}
                    className={`p-2.5 rounded-xl text-[11px] ${
                      m.role === 'user'
                        ? 'bg-blue-950/35 border border-blue-500/30 text-blue-100'
                        : 'bg-slate-900/70 border border-slate-800 text-slate-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1 text-[10px]">
                      <span className="font-bold uppercase tracking-wider text-cyan-300">
                        {m.role === 'user' ? 'You' : 'Drishti AI'}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {m.tokens && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-emerald-300 font-mono text-[9px]">
                            {m.tokens.promptTokens}in / {m.tokens.completionTokens}out ({m.tokens.totalTokens})
                          </span>
                        )}
                        {m.role === 'assistant' && (
                          <button
                            type="button"
                            onClick={() => {
                              if (isSpeaking) {
                                stopSpeaking();
                                setIsSpeaking(false);
                              } else {
                                speakNaturalReply(m.content, voiceLang, {
                                  onStart: () => setIsSpeaking(true),
                                  onEnd: () => setIsSpeaking(false),
                                });
                              }
                            }}
                            className="px-1.5 py-0.5 rounded bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 text-[9px] font-semibold inline-flex items-center gap-1"
                          >
                            <Volume2 className="w-2.5 h-2.5" />
                            Speak
                          </button>
                        )}
                      </div>
                    </div>
                    {(m.attachments?.length || m.tabTitles?.length) ? (
                      <div className="flex flex-wrap gap-1 mb-1 text-[9px] text-slate-400">
                        {m.attachments?.map((a, idx) => (
                          <span key={`a-${idx}`} className="px-1.5 py-0.5 rounded bg-slate-800">
                            File: {a}
                          </span>
                        ))}
                        {m.tabTitles?.map((t, idx) => (
                          <span key={`t-${idx}`} className="px-1.5 py-0.5 rounded bg-indigo-950/60">
                            Tab: {t}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {m.role === 'assistant' ? (
                      <MarkdownCodeView content={m.content} />
                    ) : (
                      <div className="whitespace-pre-wrap">{m.content}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeWorkspaceTab === 'task' && missionResult && !brainState?.active && (
            <div className="p-2.5 rounded-xl bg-emerald-950/30 border border-emerald-500/30 text-[11px] space-y-2 animate-in fade-in duration-200">
              <div className="flex items-center justify-between gap-2 text-emerald-300 font-semibold">
                <span className="truncate">Mission Result</span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      if (isSpeaking) {
                        stopSpeaking();
                        setIsSpeaking(false);
                      } else {
                        speakNaturalReply(missionResult.summary, voiceLang, {
                          onStart: () => setIsSpeaking(true),
                          onEnd: () => setIsSpeaking(false),
                        });
                      }
                    }}
                    className="px-2 py-0.5 rounded bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 text-[10px] font-semibold inline-flex items-center gap-1"
                    title="Speak / Stop Reply in Google Hindi"
                  >
                    {isSpeaking ? <Square className="w-2.5 h-2.5" /> : <Volume2 className="w-3 h-3" />}
                    {isSpeaking ? 'Stop' : 'Speak'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const md = `# ${missionResult.goal}\n\n${missionResult.summary}\n\n## Memory\n${missionResult.memory.map((m) => `- ${m}`).join('\n')}`;
                      navigator.clipboard?.writeText(md);
                      setCopiedResult(true);
                      setTimeout(() => setCopiedResult(false), 1800);
                    }}
                    className="px-2 py-0.5 rounded bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 text-[10px] font-semibold inline-flex items-center gap-1"
                  >
                    <Copy className="w-3 h-3" />
                    {copiedResult ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const md = `# ${missionResult.goal}\n\n${missionResult.summary}\n\n## Memory\n${missionResult.memory.map((m) => `- ${m}`).join('\n')}\n\n## Steps\n${missionResult.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
                      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `drishti-report-${Date.now().toString(36)}.md`;
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 4000);
                    }}
                    className="px-2 py-0.5 rounded bg-cyan-600/25 hover:bg-cyan-600/40 text-cyan-200 text-[10px] font-semibold inline-flex items-center gap-1"
                  >
                    <Download className="w-3 h-3" />
                    .md
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      stopSpeaking();
                      setIsSpeaking(false);
                      setMissionResult(null);
                    }}
                    className="text-slate-400 hover:text-white"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
              <div className="max-h-56 overflow-y-auto pr-1">
                <MarkdownCodeView content={missionResult.summary} />
              </div>
              {missionResult.memory.length > 0 && (
                <div className="text-[10px] text-slate-400 border-t border-emerald-500/20 pt-1.5 space-y-0.5 max-h-24 overflow-y-auto">
                  {missionResult.memory
                    .slice(-4)
                    .map((m) => sanitizeMemoryLine(m))
                    .filter(Boolean)
                    .map((clean, i) => (
                      <div key={i} className="truncate">• {clean}</div>
                    ))}
                </div>
              )}
              <div className="flex items-center gap-1.5 pt-1 border-t border-emerald-500/20">
                <input
                  type="text"
                  value={followUpText}
                  onChange={(e) => setFollowUpText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && followUpText.trim() && !isRunning) {
                      const nextQ = followUpText.trim();
                      setFollowUpText('');
                      setTaskPrompt(nextQ);
                      setIsRunning(true);
                      chrome.runtime.sendMessage(
                        {
                          type: 'EXECUTE_NATURAL_TASK',
                          payload: { prompt: nextQ, mode, tabId: lockedTabId || activeTabId },
                        },
                        () => setIsRunning(false)
                      );
                    }
                  }}
                  placeholder="Ask follow-up / reply..."
                  className="flex-1 px-2 py-1 rounded-md bg-slate-950/70 border border-emerald-500/30 text-[10px] text-white placeholder-slate-500 focus:border-emerald-400 outline-none"
                />
                <button
                  type="button"
                  disabled={!followUpText.trim() || isRunning}
                  onClick={() => {
                    const nextQ = followUpText.trim();
                    if (!nextQ) return;
                    setFollowUpText('');
                    setTaskPrompt(nextQ);
                    setIsRunning(true);
                    chrome.runtime.sendMessage(
                      {
                        type: 'EXECUTE_NATURAL_TASK',
                        payload: { prompt: nextQ, mode, tabId: lockedTabId || activeTabId },
                      },
                      () => setIsRunning(false)
                    );
                  }}
                  className="px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-[10px] font-bold inline-flex items-center gap-1"
                >
                  <Send className="w-2.5 h-2.5" />
                  Reply
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Live Viewport Snapshot Preview Card */}
        <div className="bg-[#0b101e] border border-slate-800/90 rounded-2xl p-3.5 shadow-xl space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Camera className="w-3.5 h-3.5 text-cyan-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Live Viewport Snapshot
              </span>
            </div>
            <button
              onClick={captureLivePreview}
              disabled={isPreviewLoading}
              className="btn-tactile flex items-center gap-1 text-[10px] font-semibold text-cyan-400 hover:text-cyan-300 bg-cyan-950/60 px-2 py-1 rounded-lg border border-cyan-500/30 transition disabled:opacity-50"
              title="Capture Live Viewport Preview"
            >
              <RefreshCw className={`w-3 h-3 ${isPreviewLoading ? 'animate-spin' : ''}`} />
              <span>{isPreviewLoading ? 'Capturing...' : 'Capture View'}</span>
            </button>
          </div>

          {previewUrl ? (
            <div className="relative rounded-xl overflow-hidden border border-slate-700/80 shadow-md group">
              <img src={previewUrl} alt="Target Tab Snapshot" className="w-full h-32 object-cover object-top transition group-hover:scale-105" />
              <div className="absolute bottom-1 right-1.5 bg-black/80 px-1.5 py-0.5 rounded text-[9px] text-slate-300 font-mono">
                Live Viewport
              </div>
            </div>
          ) : (
            <div
              onClick={captureLivePreview}
              className="h-16 rounded-xl border border-dashed border-slate-800 hover:border-cyan-500/50 bg-[#060a12]/50 flex flex-col items-center justify-center gap-1 cursor-pointer text-slate-500 hover:text-cyan-400 transition group"
            >
              <Eye className="w-4 h-4 text-slate-600 group-hover:text-cyan-400 transition-colors" />
              <span className="text-[11px] font-medium">Click to inspect active viewport</span>
            </div>
          )}
        </div>

        {/* Video-Like Session Replay & Impact Telemetry (Last 5 Runs) */}
        <div className="card-linear rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <button
              onClick={() => setShowReplays(!showReplays)}
              className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider hover:text-cyan-300 transition"
            >
              <Play className="w-4 h-4 text-cyan-400" />
              <span>Session Replay (Last {replayRuns.length}/5)</span>
            </button>
            {replayRuns.length > 0 && (
              <button
                onClick={() => {
                  chrome.runtime.sendMessage({ type: 'DELETE_REPLAY_RUN' }, () => {
                    setReplayRuns([]);
                    setActiveReplayId(null);
                    setIsPlayingReplay(false);
                  });
                }}
                className="btn-interactive text-[10px] text-slate-500 hover:text-rose-400 flex items-center gap-1"
                title="Clear replay history"
              >
                <Trash2 className="w-3 h-3" />
                Clear
              </button>
            )}
          </div>

          {showReplays && (
            replayRuns.length === 0 ? (
              <div className="text-[11px] text-slate-500 py-2">
                Run any MCP, CLI, or Control Deck task to record a 5-run rolling video-like replay with click highlights, token usage &amp; time saved.
              </div>
            ) : (() => {
              const activeRun = replayRuns.find((r) => r.id === activeReplayId) || replayRuns[0];
              const step = activeRun?.steps[Math.min(replayStepIdx, Math.max(0, activeRun.steps.length - 1))];
              const frameSrc = step?.frameDataUrl || [...(activeRun?.steps || [])].slice(0, replayStepIdx + 1).reverse().find((s) => s.frameDataUrl)?.frameDataUrl;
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
                  {/* Run Selector Pills (Max 5) */}
                  <div className="flex gap-1.5 overflow-x-auto pb-1">
                    {replayRuns.map((run, idx) => (
                      <button
                        key={run.id}
                        onClick={() => {
                          setActiveReplayId(run.id);
                          setReplayStepIdx(0);
                          setIsPlayingReplay(false);
                        }}
                        className={`chip-interactive px-2.5 py-1 rounded-xl text-[10px] font-semibold border shrink-0 ${
                          run.id === activeRun.id
                            ? 'bg-cyan-950/80 border-cyan-400/50 text-cyan-200 shadow-sm'
                            : 'bg-[#060a12]/90 border-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        #{idx + 1} · {run.title.slice(0, 18)}
                      </button>
                    ))}
                  </div>

                  {/* Impact Metrics HUD */}
                  <div className="grid grid-cols-3 gap-2 text-[10px] tabular-nums">
                    <div className="p-2.5 rounded-xl bg-[#060a12]/90 border border-slate-800/80">
                      <div className="text-slate-500 flex items-center gap-1"><Zap className="w-3 h-3 text-amber-400" /> Tokens</div>
                      <div className="text-white font-bold mt-0.5">{activeRun.tokensUsed} <span className="text-emerald-400 font-normal">(~{activeRun.tokensSavedEst} saved)</span></div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[#060a12]/90 border border-slate-800/80">
                      <div className="text-slate-500 flex items-center gap-1"><Clock className="w-3 h-3 text-cyan-400" /> Time Saved</div>
                      <div className="text-emerald-400 font-bold mt-0.5">~{(activeRun.timeSavedMsEst / 1000).toFixed(1)}s <span className="text-slate-400 font-normal">({(activeRun.durationMs / 1000).toFixed(1)}s run)</span></div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[#060a12]/90 border border-slate-800/80">
                      <div className="text-slate-500 flex items-center gap-1"><MousePointer2 className="w-3 h-3 text-purple-400" /> Clicks</div>
                      <div className="text-white font-bold mt-0.5">{activeRun.clickCount} <span className="text-slate-400 font-normal">({activeRun.steps.length} steps)</span></div>
                    </div>
                  </div>

                  {/* Keyframe + Target Highlight + Animated Cursor Viewport */}
                  <div className="relative rounded-xl overflow-hidden outline outline-1 -outline-offset-1 outline-white/10 bg-[#060a12] h-44 flex items-center justify-center">
                    {frameSrc ? (
                      <img src={frameSrc} alt="Replay frame" className="w-full h-full object-cover opacity-95" />
                    ) : (
                      <span className="text-[11px] text-slate-600">No visual frame captured for this step</span>
                    )}
                    {boxStyle && (
                      <div
                        className="absolute pointer-events-none border-2 border-cyan-400 bg-cyan-400/15 rounded shadow-[0_0_12px_rgba(34,211,238,0.65)] transition-all duration-300"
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
                        <div className="w-6 h-6 rounded-full border-2 border-cyan-400 bg-cyan-400/20 animate-ping absolute -inset-1" />
                        <MousePointer2 className="w-4 h-4 text-cyan-300 drop-shadow-[0_2px_6px_rgba(0,0,0,0.9)]" />
                      </div>
                    )}
                    {step && (
                      <div className="absolute bottom-1.5 left-1.5 right-1.5 px-2.5 py-1 rounded-lg bg-black/80 backdrop-blur-md text-[10px] text-slate-100 flex items-center justify-between gap-2 tabular-nums">
                        <span className="truncate font-mono">{step.step}/{activeRun.steps.length} · {step.action} → {step.target}</span>
                        <span className="text-cyan-300 shrink-0">{step.ms}ms · ~{step.tokensEst}t</span>
                      </div>
                    )}
                  </div>

                  {/* Player Controls & Scrubber */}
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => { setIsPlayingReplay(false); setReplayStepIdx((i) => Math.max(0, i - 1)); }}
                      className="btn-interactive p-1 rounded-lg bg-[#060a12] border border-slate-800 text-slate-300 hover:text-white"
                      title="Previous step"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => {
                        if (!isPlayingReplay && replayStepIdx + 1 >= activeRun.steps.length) setReplayStepIdx(0);
                        setIsPlayingReplay(!isPlayingReplay);
                      }}
                      className="btn-interactive px-2.5 py-1 rounded-lg bg-cyan-950/80 hover:bg-cyan-900 border border-cyan-500/50 text-cyan-200 text-[10px] font-bold flex items-center gap-1"
                    >
                      {isPlayingReplay ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                      {isPlayingReplay ? 'Pause' : 'Play'}
                    </button>
                    <button
                      onClick={() => { setIsPlayingReplay(false); setReplayStepIdx((i) => Math.min(activeRun.steps.length - 1, i + 1)); }}
                      className="btn-interactive p-1 rounded-lg bg-[#060a12] border border-slate-800 text-slate-300 hover:text-white"
                      title="Next step"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, activeRun.steps.length - 1)}
                      value={replayStepIdx}
                      onChange={(e) => {
                        setIsPlayingReplay(false);
                        setReplayStepIdx(Number(e.target.value));
                      }}
                      className="flex-1 accent-cyan-400 h-1.5"
                    />
                    <button
                      onClick={() => setReplaySpeed(replaySpeed === 1 ? 2 : 1)}
                      className="btn-interactive px-2 py-1 rounded-lg bg-[#060a12] border border-slate-800 text-slate-300 text-[10px] font-mono tabular-nums"
                    >
                      {replaySpeed}x
                    </button>
                    <button
                      onClick={() => { void exportReplayToWebM(activeRun); }}
                      className="btn-interactive px-2 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold flex items-center gap-1 shrink-0"
                      title="Download playable .webm video"
                    >
                      <Download className="w-3 h-3" />
                      .webm
                    </button>
                  </div>

                  {/* Clickable Step Timeline Strip */}
                  <div className="flex gap-1 overflow-x-auto pb-0.5">
                    {activeRun.steps.map((s, idx) => (
                      <button
                        key={s.step}
                        onClick={() => { setIsPlayingReplay(false); setReplayStepIdx(idx); }}
                        className={`px-2 py-0.5 rounded-md text-[9px] font-mono shrink-0 border transition ${
                          idx === replayStepIdx
                            ? 'bg-cyan-500/20 border-cyan-400/60 text-cyan-200'
                            : 'bg-[#060a12] border-slate-800/80 text-slate-500 hover:text-slate-300'
                        }`}
                      >
                        {s.step}.{s.action.toLowerCase()}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()
          )}
        </div>

        {/* Mission History & Replay Dashboard */}
        {history.length > 0 && (
          <div className="bg-[#0b101e] border border-slate-800/90 rounded-2xl p-4 shadow-xl space-y-3">
            <div className="flex items-center justify-between">
              <button
                onClick={() => setShowHistory(!showHistory)}
                className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider hover:text-cyan-300 transition"
              >
                <History className="w-4 h-4 text-purple-400" />
                <span>Mission History ({history.length})</span>
                <span className="text-[10px] text-slate-500 font-normal">
                  {showHistory ? '▲ Hide' : '▼ View'}
                </span>
              </button>
              <button
                onClick={() => {
                  setHistory([]);
                  chrome.storage.local.set({ missionHistory: [] });
                }}
                className="text-[10px] text-slate-500 hover:text-slate-300"
              >
                Clear
              </button>
            </div>

            {showHistory && (
              <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="p-2.5 rounded-xl bg-[#060a12]/80 border border-slate-800 flex items-center justify-between gap-2 text-xs hover:border-slate-700 transition"
                  >
                    <div className="truncate min-w-0 flex-1">
                      <div className="text-white truncate font-medium">{item.prompt}</div>
                      <div className="flex items-center gap-2 text-[10px] text-slate-500 mt-0.5">
                        <span className={`px-1.5 py-0.2 rounded font-bold uppercase ${
                          item.status === 'success'
                            ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                            : item.status === 'stopped'
                            ? 'bg-amber-950 text-amber-400 border border-amber-800'
                            : 'bg-rose-950 text-rose-400 border border-rose-800'
                        }`}>
                          {item.status}
                        </span>
                        <span>{item.durationSeconds}s</span>
                        <span>•</span>
                        <span>{item.stepCount} steps</span>
                        <span>•</span>
                        <span>{item.timestamp}</span>
                      </div>
                    </div>
                    <button
                      onClick={() => handleReplayMission(item)}
                      className="btn-tactile p-1.5 rounded-lg bg-purple-950/60 hover:bg-purple-900 border border-purple-800/60 text-purple-300 text-[10px] font-bold flex items-center gap-1 shrink-0"
                      title="Load and replay this mission"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Replay</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Downloaded Files Direct List */}
        {downloads.length > 0 && (
          <div className="bg-[#0b101e] border border-slate-800/90 rounded-2xl p-4 shadow-xl space-y-3">
            <div className="flex items-center justify-between">
              <button
                onClick={() => setShowDownloads(!showDownloads)}
                className="flex items-center gap-2 text-xs font-bold text-white uppercase tracking-wider hover:text-cyan-300 transition"
              >
                <Download className="w-4 h-4 text-emerald-400" />
                <span>Downloaded Files ({downloads.length})</span>
                <span className="text-[10px] text-slate-500 font-normal">
                  {showDownloads ? '▲ Hide' : '▼ View'}
                </span>
              </button>
              <button
                onClick={refreshDownloads}
                className="btn-tactile text-[10px] text-slate-400 hover:text-emerald-300 transition"
                title="Refresh Downloads"
              >
                <RefreshCw className="w-3 h-3" />
              </button>
            </div>

            {showDownloads && (
              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                {downloads.map((dl) => (
                  <div
                    key={dl.id}
                    className="p-2 rounded-xl bg-[#060a12]/80 border border-slate-800 flex items-center justify-between gap-2 text-xs hover:border-slate-700 transition"
                  >
                    <div className="truncate min-w-0 flex-1">
                      <div className="text-slate-200 truncate font-medium flex items-center gap-1.5">
                        <FileText className="w-3 h-3 text-emerald-400 shrink-0" />
                        <span className="truncate">{dl.filename}</span>
                      </div>
                      <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                        {dl.fileSize > 0 ? `${Math.round(dl.fileSize / 1024)} KB` : 'Unknown size'} • {dl.state}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => chrome.downloads?.show?.(dl.id)}
                        className="btn-tactile px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[10px] font-semibold"
                        title="Show in Folder"
                      >
                        Folder
                      </button>
                      <button
                        onClick={() => chrome.downloads?.open?.(dl.id)}
                        className="btn-tactile px-2 py-1 rounded bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-800/60 text-emerald-300 text-[10px] font-semibold"
                        title="Open File"
                      >
                        Open
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Managed Chrome Tabs List */}
        <div className="bg-[#0b101e] border border-slate-800/90 rounded-2xl p-4 shadow-xl space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-blue-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Managed Tabs ({tabs.length})
              </span>
            </div>
            <button
              onClick={refreshTabs}
              className="btn-tactile flex items-center gap-1 text-[11px] font-semibold text-blue-400 hover:text-blue-300 transition"
              title="Refresh Tab List"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          </div>

          {/* Locked Target Banner */}
          {lockedTabId && tabs.some(t => t.id === lockedTabId) && (
            <div className="flex items-center justify-between p-2 rounded-xl bg-cyan-950/40 border border-cyan-500/40 text-cyan-300 text-xs shadow-inner">
              <span className="flex items-center gap-1.5 truncate">
                <Crosshair className="w-3.5 h-3.5 text-cyan-400 shrink-0 animate-pulse" />
                <span className="text-[11px] truncate">
                  AI Target Locked: <b className="text-white">{tabs.find(t => t.id === lockedTabId)?.title || 'Target Tab'}</b>
                </span>
              </span>
              <button
                onClick={() => toggleLockTab(lockedTabId)}
                className="btn-tactile text-[10px] bg-cyan-900/60 hover:bg-cyan-800 text-cyan-200 px-2 py-0.5 rounded border border-cyan-500/30 transition shrink-0 ml-2"
                title="Unlock Target Tab"
              >
                Unlock
              </button>
            </div>
          )}

          <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                onClick={() => handleSwitchTab(tab.id)}
                className={`flex items-center justify-between p-2.5 rounded-xl border transition-all cursor-pointer group ${
                  lockedTabId === tab.id
                    ? 'bg-cyan-950/30 border-cyan-500/60 shadow-sm shadow-cyan-500/10 text-white'
                    : tab.active
                    ? 'bg-blue-950/40 border-blue-500/50 shadow-sm shadow-blue-500/10 text-white'
                    : 'bg-[#060a12]/60 border-slate-800/80 text-slate-300 hover:border-slate-700 hover:bg-slate-900/60'
                }`}
              >
                <div className="flex items-center gap-2.5 truncate flex-1 pr-2">
                  {tab.favIconUrl ? (
                    <img src={tab.favIconUrl} alt="" className="w-4 h-4 rounded-sm shrink-0" />
                  ) : (
                    <Radio className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  )}
                  <div className="truncate">
                    <div className="text-xs font-semibold truncate group-hover:text-blue-300 transition-colors">
                      {tab.title || 'Untitled Tab'}
                    </div>
                    <div className="text-[10px] text-slate-500 font-mono truncate">{tab.url}</div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {/* Pin / Target Lock Button */}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      if (tab.id) toggleLockTab(tab.id);
                    }}
                    className={`btn-tactile p-1 rounded transition ${
                      lockedTabId === tab.id
                        ? 'bg-cyan-500/30 text-cyan-300 border border-cyan-500/50'
                        : 'text-slate-500 hover:text-cyan-400 hover:bg-cyan-950/40'
                    }`}
                    title={lockedTabId === tab.id ? 'Unlock this Target Tab' : 'Lock as Automation Target Tab'}
                  >
                    <Crosshair className="w-3.5 h-3.5" />
                  </button>

                  {lockedTabId === tab.id ? (
                    <span className="text-[9px] font-black uppercase bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 px-1.5 py-0.5 rounded-full">
                      Target
                    </span>
                  ) : tab.active ? (
                    <span className="text-[9px] font-black uppercase bg-blue-500/20 text-blue-300 border border-blue-500/40 px-1.5 py-0.5 rounded-full">
                      Active
                    </span>
                  ) : null}

                  <button
                    onClick={(e) => handleCloseTab(tab.id, e)}
                    className="btn-tactile p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-950/40 transition"
                    title="Close Tab"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Live Console & Network Error Drawer */}
        <div className="bg-[#0b101e] border border-slate-800/90 rounded-2xl p-4 shadow-xl space-y-2.5">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                const next = !showDevDrawer;
                setShowDevDrawer(next);
                if (next) refreshDevTelemetry();
              }}
              className="flex items-center gap-2 text-left"
            >
              <AlertTriangle className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Console & Network Errors
              </span>
              <span className="px-1.5 py-0.5 rounded bg-rose-950/70 border border-rose-500/40 text-[10px] font-bold text-rose-300">
                {devConsoleLogs.filter((l) => l.level === 'error').length + devNetworkErrors.length}
              </span>
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={refreshDevTelemetry}
                className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300 flex items-center gap-1"
                title="Attach & Refresh Page Telemetry"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Sync</span>
              </button>
              <button
                type="button"
                onClick={clearDevTelemetry}
                className="text-[10px] font-semibold text-slate-500 hover:text-slate-300"
              >
                Clear
              </button>
            </div>
          </div>

          {showDevDrawer && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-1 bg-[#060a12] p-1 rounded-xl border border-slate-800 text-[10px] font-bold">
                {(['all', 'console', 'network'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setDevFilter(tab)}
                    className={`flex-1 py-1 rounded-lg uppercase transition ${
                      devFilter === tab
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>

              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1 font-mono text-[10px]">
                {devFilter !== 'network' &&
                  devConsoleLogs
                    .filter((l) => l.level === 'error' || l.level === 'warn')
                    .slice(-20)
                    .reverse()
                    .map((item, idx) => (
                      <div
                        key={`c-${idx}`}
                        className="p-2 rounded-lg bg-[#060a12]/90 border border-rose-500/30 text-rose-200 flex items-start gap-2"
                      >
                        <AlertTriangle className="w-3 h-3 text-rose-400 shrink-0 mt-0.5" />
                        <div className="min-w-0 flex-1 break-all">
                          <span className="uppercase font-bold text-[9px] text-rose-400 mr-1.5">[{item.level}]</span>
                          <span>{item.message}</span>
                        </div>
                      </div>
                    ))}
                {devFilter !== 'console' &&
                  devNetworkErrors
                    .slice(-20)
                    .reverse()
                    .map((item, idx) => (
                      <div
                        key={`n-${idx}`}
                        className="p-2 rounded-lg bg-[#060a12]/90 border border-amber-500/30 text-amber-200 flex items-start gap-2"
                      >
                        <WifiOff className="w-3 h-3 text-amber-400 shrink-0 mt-0.5" />
                        <div className="min-w-0 flex-1 break-all">
                          <span className="font-bold text-amber-400 mr-1.5">
                            {item.method} {item.status || 'ERR'}
                          </span>
                          <span className="text-slate-300">{item.url}</span>
                        </div>
                      </div>
                    ))}
                {devConsoleLogs.filter((l) => l.level === 'error' || l.level === 'warn').length === 0 &&
                  devNetworkErrors.length === 0 && (
                    <div className="py-4 text-center text-slate-500 italic font-sans text-xs">
                      No console or network errors captured yet. Click Sync on an active webpage.
                    </div>
                  )}
              </div>
            </div>
          )}
        </div>

        {/* Live MCP & Agent Telemetry Stream */}
        <div className="bg-[#0b101e] border border-slate-800/90 rounded-2xl p-4 shadow-xl space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4 text-cyan-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Live Agent Action Stream
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setShowExportModal(true)}
                disabled={logs.length === 0}
                className="btn-tactile flex items-center gap-1 text-[10px] font-bold text-cyan-400 hover:text-cyan-300 disabled:opacity-40 transition"
                title="Export session actions as Playwright/Puppeteer script"
              >
                <Code className="w-3 h-3" />
                <span>Export Script</span>
              </button>
              <button
                onClick={() => setLogs([])}
                className="text-[10px] font-semibold text-slate-500 hover:text-slate-300 transition"
              >
                Clear Feed
              </button>
            </div>
          </div>

          <div
            ref={logContainerRef}
            className="space-y-1.5 max-h-48 overflow-y-auto pr-1 font-mono text-[11px]"
          >
            {logs.length === 0 ? (
              <div className="py-8 text-center text-slate-600 text-xs italic">
                No MCP actions dispatched yet. As AI agents interact with Chrome, real-time telemetry will appear here.
              </div>
            ) : (
              logs.map((log) => (
                <div
                  key={log.id}
                  className="p-2 rounded-xl bg-[#060a12]/80 border border-slate-800/80 flex items-start justify-between gap-2.5 animate-in fade-in duration-200"
                >
                  <div className="flex items-start gap-2 truncate flex-1">
                    <span
                      className={`font-black text-[9px] uppercase px-1.5 py-0.5 rounded shrink-0 ${
                        log.status === 'success'
                          ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-500/30'
                          : log.status === 'pending'
                          ? 'bg-blue-950/80 text-blue-400 border border-blue-500/30 animate-pulse'
                          : 'bg-rose-950/80 text-rose-400 border border-rose-500/30'
                      }`}
                    >
                      {log.category || 'MCP'}
                    </span>
                    <span className="text-slate-300 truncate font-sans text-xs">{log.action}</span>
                  </div>
                  <span className="text-[10px] text-slate-500 shrink-0 font-mono">{log.timestamp}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Script Exporter Modal */}
      {showExportModal && (
        <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm p-4 flex flex-col justify-end animate-in fade-in duration-200">
          <div className="bg-[#0b101e] border border-slate-800 rounded-2xl p-4 shadow-2xl space-y-3 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <div className="flex items-center gap-2">
                <Code className="w-4 h-4 text-cyan-400" />
                <span className="text-xs font-bold text-white uppercase">One-Click Script Exporter</span>
              </div>
              <button
                onClick={() => setShowExportModal(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Format Selector Tabs */}
            <div className="flex items-center gap-1 bg-[#060a12] p-1 rounded-xl border border-slate-800 text-[10px] font-bold">
              {[
                { id: 'playwright-ts', label: 'Playwright (TS)' },
                { id: 'playwright-py', label: 'Playwright (Py)' },
                { id: 'puppeteer-js', label: 'Puppeteer (JS)' },
                { id: 'drishti-cli', label: 'Drishti CLI' },
              ].map((fmt) => (
                <button
                  key={fmt.id}
                  onClick={() => setExportFormat(fmt.id as ExportFormat)}
                  className={`flex-1 py-1 rounded-lg text-center transition ${
                    exportFormat === fmt.id
                      ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {fmt.label}
                </button>
              ))}
            </div>

            {/* Code Preview */}
            <pre className="flex-1 p-3 rounded-xl bg-[#060a12] border border-slate-800/80 text-cyan-300 font-mono text-[10px] leading-relaxed overflow-y-auto whitespace-pre select-all max-h-60">
              {generatedScript}
            </pre>

            {/* Action Buttons */}
            <div className="flex items-center gap-2 pt-1">
              <button
                onClick={handleCopyExportCode}
                className="btn-tactile flex-1 py-2 px-3 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs flex items-center justify-center gap-1.5 shadow"
              >
                {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedCode ? 'Copied to Clipboard!' : 'Copy Code'}</span>
              </button>

              <button
                onClick={handleDownloadExportCode}
                className="btn-tactile py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs flex items-center justify-center gap-1.5 border border-slate-700"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Footer System Status Bar */}
      <div className="px-4 py-2.5 bg-[#0a0f1c] border-t border-slate-800/90 text-[11px] text-slate-400 flex justify-between items-center">
        <span className="flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
          Native WebSocket Engine
        </span>
        <span className="font-mono text-slate-500">127.0.0.1:7483</span>
      </div>
      <GitHubMetaBadge variant="bar" />
    </div>
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(<SidePanelApp />);
