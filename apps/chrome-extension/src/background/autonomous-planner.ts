import { redactSecrets } from '../utils/secret-vault';

export type LlmProvider = 'mcp' | 'ollama' | 'gemini' | 'openai' | 'groq' | 'mistral' | 'cohere';

const OPENAI_COMPAT_PRESETS: Record<string, { baseUrl: string; defaultModel: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b-versatile' },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', defaultModel: 'mistral-small-latest' },
  cohere: { baseUrl: 'https://api.cohere.ai/compatibility/v1', defaultModel: 'command-a-03-2025' },
};

export type AutonomousActionName =
  | 'navigate'
  | 'click'
  | 'type'
  | 'scroll'
  | 'select_option'
  | 'hover'
  | 'drag'
  | 'press_key'
  | 'go_back'
  | 'new_tab'
  | 'switch_tab'
  | 'close_tab'
  | 'read_page'
  | 'download'
  | 'wait_idle'
  | 'ask_human'
  | 'done'
  | 'fail';

export interface LlmConfig {
  provider: LlmProvider;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  vision?: boolean;
}

export interface PlannerObservation {
  goal: string;
  step: number;
  maxSteps?: number;
  url: string;
  title: string;
  activeTabId?: number;
  tabs?: Array<{ id: number; title: string; url: string; active: boolean }>;
  history: string[];
  memory?: string[];
  learnedHints?: string[];
  userProfile?: string;
  stuckHint?: string;
  screenshotDataUrl?: string;
  elements: Array<{
    ref?: string;
    role?: string;
    tag?: string;
    text?: string;
    name?: string;
    ariaLabel?: string;
    placeholder?: string;
    value?: string;
    href?: string;
    src?: string;
    backendNodeId?: number;
  }>;
}

export interface PlannedAction {
  thought: string;
  action: AutonomousActionName;
  params: {
    url?: string;
    urls?: string[];
    selector?: string;
    ref?: string;
    backendNodeId?: number;
    text?: string;
    value?: string;
    key?: string;
    tabId?: number;
    maxChars?: number;
    pressEnter?: boolean;
    fromRef?: string;
    toRef?: string;
    fromSelector?: string;
    toSelector?: string;
    direction?: 'up' | 'down';
    amount?: number;
    prompt?: string;
  };
  saveMemory?: string;
  summary?: string;
}

const VALID_ACTIONS = new Set<AutonomousActionName>([
  'navigate',
  'click',
  'type',
  'scroll',
  'select_option',
  'hover',
  'drag',
  'press_key',
  'go_back',
  'new_tab',
  'switch_tab',
  'close_tab',
  'read_page',
  'download',
  'wait_idle',
  'ask_human',
  'done',
  'fail',
]);

const SYSTEM_PROMPT = `You are Drishti Autonomous Browser Agent (browser-use / Operator grade).
Given the user's goal, current page URL/title, open tabs, working memory, recent history, optional screenshot, and interactive elements (@eN refs or backendNodeIds), choose the SINGLE best next action.

Respond ONLY with valid JSON matching:
{
  "thought": "short reason",
  "action": "navigate|click|type|scroll|select_option|hover|drag|press_key|go_back|new_tab|switch_tab|close_tab|read_page|download|wait_idle|ask_human|done|fail",
  "params": {
    "url": "...",
    "ref": "@e1",
    "backendNodeId": 12,
    "selector": "...",
    "text": "...",
    "value": "...",
    "key": "Enter|Escape|Tab|ArrowDown",
    "tabId": 123,
    "maxChars": 1500,
    "pressEnter": true,
    "direction": "down",
    "amount": 500,
    "prompt": "reason when ask_human"
  },
  "saveMemory": "optional concise fact/extracted data to remember across steps/tabs",
  "summary": "required when action is done or fail"
}

Rules:
1. Prefer ref ("@eN") or backendNodeId over raw CSS selectors.
2. Use "read_page" when you need article/details text beyond interactive elements; use "saveMemory" to store key findings across tabs.
3. Use "new_tab", "switch_tab", "close_tab" for multi-site comparisons. Keep temporary tabs open until the goal is complete.
4. If an action failed or stuckHint is present, try a different approach (scroll, hover, press_key, or alternative element) instead of repeating the exact same action.
5. Never type passwords or bypass CAPTCHAs/payments: ONLY use "ask_human" for login, password, OTP, CAPTCHA, or payment. NEVER use "ask_human" for downloading images/files, scrolling, or clicking.
6. CRITICAL COMPLETION CHECK: Before choosing any action, check "recentSteps", current URL, and page title. If a previous step ALREADY achieved the user's request (for example: opened the requested site, navigated to a new song/video matching the request, or completed the search/click), IMMEDIATELY return "done" with a concise "summary". NEVER click another item or repeat the same goal again.
7. For video players (e.g. YouTube quality/volume), hover the player to reveal controls, click the Settings button to pick Quality (e.g. 1080p), or focus/click [role="slider"] and use press_key ArrowUp/ArrowDown for volume.
8. When the user asks to download images, PDFs, or files, use "download" with {"urls": ["...", "..."]} (up to 15 URLs from element src/href) or {"url": "..."} directly, then return "done".
9. When the user asks to explain, summarize, or answer a question about the current screen/page, provide the full, clear explanation directly in "summary" (matching the user's language: Hindi, Hinglish, or English, up to 1500 chars) and return "done" — never write just "Explained...".`;

export function parsePlannerJson(raw: string): PlannedAction {
  const trimmed = String(raw || '').trim();
  const candidates: string[] = [];
  const withoutFences = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  candidates.push(withoutFences);

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fencedMatch?.[1]) candidates.push(fencedMatch[1].trim());

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let parsed: Partial<PlannedAction> | null = null;
  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate) as Partial<PlannedAction>;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    throw lastErr instanceof Error ? lastErr : new Error('Planner did not return valid JSON');
  }

  const rawAction = String(parsed.action || '') as AutonomousActionName;
  const action: AutonomousActionName = VALID_ACTIONS.has(rawAction) ? rawAction : 'fail';
  return {
    thought: String(parsed.thought || '').slice(0, 200),
    action,
    params: (parsed.params && typeof parsed.params === 'object' ? parsed.params : {}) as PlannedAction['params'],
    ...(parsed.saveMemory ? { saveMemory: String(parsed.saveMemory).slice(0, 320) } : {}),
    ...(parsed.summary ? { summary: String(parsed.summary).slice(0, 2000) } : {}),
  };
}

function extractBase64FromDataUrl(dataUrl?: string): { mimeType: string; data: string } | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

export function buildObservationPayload(obs: PlannerObservation): string {
  const recentRaw = obs.history.slice(-8);
  const olderSteps = recentRaw.slice(0, Math.max(0, recentRaw.length - 2)).map((h) => h.replace(/\s+/g, ' ').trim().slice(0, 90));
  const latestSteps = recentRaw.slice(-2);
  const compactElements = obs.elements
    .slice(0, 70)
    .map((el) => {
      const ref = el.ref || (el.backendNodeId ? `#${el.backendNodeId}` : '');
      const role = el.role || 'el';
      const label = (el.text || el.ariaLabel || el.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      return `${ref} [${role}] "${label}"${el.href ? ` (${el.href.slice(0, 50)})` : ''}`;
    })
    .join('\n');

  const compactObs = {
    goal: obs.goal,
    step: obs.step,
    ...(obs.maxSteps ? { maxSteps: obs.maxSteps } : {}),
    url: obs.url,
    title: obs.title,
    ...(obs.activeTabId ? { activeTabId: obs.activeTabId } : {}),
    ...(obs.tabs?.length ? { tabs: obs.tabs.slice(0, 10) } : {}),
    ...(obs.memory?.length ? { memory: obs.memory.slice(-12) } : {}),
    ...(obs.learnedHints?.length ? { learnedHints: obs.learnedHints.slice(0, 4) } : {}),
    ...(obs.userProfile ? { userProfile: obs.userProfile.slice(0, 600) } : {}),
    ...(obs.stuckHint ? { stuckHint: obs.stuckHint } : {}),
    recentSteps: [...olderSteps, ...latestSteps],
    elements: compactElements,
  };
  return JSON.stringify(compactObs);
}

async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  const resp = await fetch(url, init);
  if (resp.status === 429 || resp.status === 503) {
    await new Promise((r) => setTimeout(r, 1200));
    return fetch(url, init);
  }
  return resp;
}

export async function planNextAction(config: LlmConfig, obs: PlannerObservation): Promise<PlannedAction> {
  const userContent = buildObservationPayload(obs);
  const image = config.vision !== false ? extractBase64FromDataUrl(obs.screenshotDataUrl) : null;

  if (config.provider === 'gemini') {
    if (!config.apiKey) throw new Error('Gemini API key is required for autonomous mode.');
    const model = config.model || 'gemini-2.5-flash';
    const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
    const parts: Array<Record<string, unknown>> = [{ text: userContent }];
    if (image) {
      parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
    }
    const resp = await fetchWithRetry(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
      }),
    });
    if (!resp.ok) throw new Error(redactSecrets(`Gemini error ${resp.status}: ${await resp.text()}`));
    const data = (await resp.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return parsePlannerJson(text);
  }

  const compatPreset = OPENAI_COMPAT_PRESETS[config.provider];
  if (compatPreset) {
    if (!config.apiKey) throw new Error(`${config.provider.toUpperCase()} API key is required for autonomous mode.`);
    const base = (config.baseUrl || compatPreset.baseUrl).replace(/\/+$/, '');
    const model = config.model || compatPreset.defaultModel;
    const userMessageContent = image
      ? [
          { type: 'text', text: userContent },
          { type: 'image_url', image_url: { url: obs.screenshotDataUrl, detail: 'low' } },
        ]
      : userContent;
    const resp = await fetchWithRetry(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userMessageContent },
        ],
      }),
    });
    if (!resp.ok) throw new Error(redactSecrets(`${config.provider} error ${resp.status}: ${await resp.text()}`));
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return parsePlannerJson(data?.choices?.[0]?.message?.content || '');
  }

  if (config.provider === 'ollama') {
    const base = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const model = config.model || 'qwen2.5:7b';
    const userMsg: Record<string, unknown> = { role: 'user', content: userContent };
    if (image) {
      userMsg.images = [image.data];
    }
    const resp = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        format: 'json',
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, userMsg],
      }),
    });
    if (!resp.ok) throw new Error(redactSecrets(`Ollama error ${resp.status}: ${await resp.text()}`));
    const data = (await resp.json()) as { message?: { content?: string } };
    return parsePlannerJson(data?.message?.content || '');
  }

  throw new Error(`Unsupported LLM provider: ${config.provider}`);
}

export async function listProviderModels(config: LlmConfig): Promise<string[]> {
  if (config.provider === 'gemini') {
    if (!config.apiKey) throw new Error('Gemini API key is required to detect models.');
    const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const resp = await fetch(`${base}/models?key=${encodeURIComponent(config.apiKey)}`);
    if (!resp.ok) throw new Error(redactSecrets(`Gemini models error ${resp.status}: ${await resp.text()}`));
    const data = (await resp.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    return (data.models || [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
  }

  const compatPreset = OPENAI_COMPAT_PRESETS[config.provider];
  if (compatPreset) {
    if (!config.apiKey) throw new Error(`${config.provider.toUpperCase()} API key is required to detect models.`);
    const base = (config.baseUrl || compatPreset.baseUrl).replace(/\/+$/, '');
    const resp = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
    });
    if (!resp.ok) throw new Error(redactSecrets(`Models endpoint error ${resp.status}: ${await resp.text()}`));
    const data = (await resp.json()) as { data?: Array<{ id?: string }> };
    return (data.data || []).map((m) => String(m.id || '')).filter(Boolean).sort();
  }

  if (config.provider === 'ollama') {
    const base = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const resp = await fetch(`${base}/api/tags`);
    if (!resp.ok) throw new Error(redactSecrets(`Ollama tags error ${resp.status}: ${await resp.text()}`));
    const data = (await resp.json()) as { models?: Array<{ name?: string }> };
    return (data.models || []).map((m) => String(m.name || '')).filter(Boolean);
  }

  return [];
}

export async function testProviderConnection(config: LlmConfig): Promise<{
  ok: boolean;
  latencyMs: number;
  models: string[];
  selectedModel: string;
  message: string;
}> {
  const started = Date.now();
  try {
    const models = await listProviderModels(config);
    const compatPreset = OPENAI_COMPAT_PRESETS[config.provider];
    const chosen =
      config.model?.trim() ||
      models[0] ||
      (config.provider === 'gemini'
        ? 'gemini-2.5-flash'
        : compatPreset
        ? compatPreset.defaultModel
        : 'qwen2.5:7b');

    if (config.provider === 'gemini' && config.apiKey) {
      const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const ping = await fetch(
        `${base}/models/${encodeURIComponent(chosen)}:generateContent?key=${encodeURIComponent(config.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }],
            generationConfig: { maxOutputTokens: 4 },
          }),
        }
      );
      if (!ping.ok) {
        const errText = redactSecrets(await ping.text());
        return {
          ok: false,
          latencyMs: Date.now() - started,
          models,
          selectedModel: chosen,
          message: `Model "${chosen}" failed (${ping.status}): ${errText.slice(0, 140)}`,
        };
      }
    } else if (compatPreset && config.apiKey) {
      const base = (config.baseUrl || compatPreset.baseUrl).replace(/\/+$/, '');
      const ping = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: chosen,
          max_tokens: 4,
          messages: [{ role: 'user', content: 'Reply OK' }],
        }),
      });
      if (!ping.ok) {
        const errText = redactSecrets(await ping.text());
        return {
          ok: false,
          latencyMs: Date.now() - started,
          models,
          selectedModel: chosen,
          message: `Model "${chosen}" failed (${ping.status}): ${errText.slice(0, 140)}`,
        };
      }
    }

    return {
      ok: true,
      latencyMs: Date.now() - started,
      models,
      selectedModel: chosen,
      message: `Connected & verified "${chosen}" (${models.length} models in ${Date.now() - started}ms)`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      models: [],
      selectedModel: config.model || '',
      message: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

export interface ChatAttachmentInput {
  name: string;
  mimeType: string;
  textContent?: string;
  dataUrl?: string;
}

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export function detectTaskIntent(prompt: string, hasAttachments = false): 'chat' | 'agent' {
  const p = String(prompt || '').trim().toLowerCase();
  if (!p) return 'chat';
  // Explicit browser automation verbs/targets -> agent
  const browserPattern =
    /(https?:\/\/|\b(kholo|open|navigate|click|press|scroll|type|fill|select|hover|drag|download|upload|play|pause|search|switch\s+tab|close\s+tab|new\s+tab|youtube|github|google|npmjs|amazon|flipkart|login|submit|form)\b)/i;
  if (browserPattern.test(p) && !/\b(html|code|script|css|react|python|write|likho|banao|explain|samjhao|summarize|summary)\b/i.test(p)) {
    return 'agent';
  }
  // If user explicitly asks to write code, chat, explain, or analyze attached files/tabs -> chat
  const chatPattern =
    /\b(code|html|css|javascript|typescript|python|json|csv|sql|function|component|likho|banao|explain|samjhao|summarize|summary|review|fix\s+this|debug|chat|batao|what\s+is|how\s+to|kyu|kaise)\b/i;
  if (chatPattern.test(p) || (hasAttachments && !/\b(open|click|navigate|play|download)\b/i.test(p))) {
    return 'chat';
  }
  return browserPattern.test(p) ? 'agent' : 'chat';
}

const CHAT_SYSTEM_PROMPT = `You are Drishti AI Workspace Assistant — a helpful, accurate ChatGPT-grade coding, research, and page-analysis assistant built into Chrome/Brave.
- Reply in the user's language (Hindi, Hinglish, or English).
- When writing code (HTML, CSS, JS, TS, Python, etc.), always wrap code in fenced markdown blocks with the language tag (e.g. \`\`\`html ... \`\`\`) so the user gets syntax highlighting, copy, download, and live HTML preview.
- When tabs or files are attached, analyze their provided contents directly and concisely.`;

async function readSseJsonLines(resp: Response, onJson: (obj: Record<string, unknown>) => void): Promise<void> {
  const reader = resp.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const jsonStr = line.startsWith('data:') ? line.slice(5).trim() : line;
      if (!jsonStr || jsonStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        onJson(parsed);
      } catch {
        // Ignore partial/keepalive SSE lines
      }
    }
  }
}

export async function runChatTurn(
  config: LlmConfig,
  input: {
    messages: ChatTurnMessage[];
    attachments?: ChatAttachmentInput[];
    tabContexts?: Array<{ title: string; url: string; content: string }>;
    userProfile?: string;
    onChunk?: (delta: string, accumulated: string) => void;
  }
): Promise<{ reply: string; usage: ChatTokenUsage }> {
  const systemPrompt = input.userProfile
    ? `${CHAT_SYSTEM_PROMPT}\n\n${input.userProfile}`
    : CHAT_SYSTEM_PROMPT;
  const contextBlocks: string[] = [];
  for (const tab of input.tabContexts || []) {
    contextBlocks.push(`[Attached Tab: ${tab.title} (${tab.url})]\n${tab.content.slice(0, 8000)}`);
  }
  const imageAttachments: ChatAttachmentInput[] = [];
  for (const att of input.attachments || []) {
    if (
      att.dataUrl &&
      (att.mimeType.startsWith('image/') || (config.provider === 'gemini' && att.mimeType === 'application/pdf'))
    ) {
      imageAttachments.push(att);
    } else if (att.textContent) {
      contextBlocks.push(`[Attached File: ${att.name}]\n${att.textContent.slice(0, 12000)}`);
    }
  }

  const msgs = [...input.messages];
  const lastIdx = msgs.length - 1;
  if (lastIdx >= 0 && contextBlocks.length > 0) {
    msgs[lastIdx] = {
      ...msgs[lastIdx],
      content: `${contextBlocks.join('\n\n')}\n\nUser Request:\n${msgs[lastIdx].content}`,
    };
  }

  const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));
  const fallbackPromptTok = estimateTokens(msgs.map((m) => m.content).join('\n'));

  if (config.provider === 'gemini') {
    if (!config.apiKey) throw new Error('Gemini API key is required.');
    const model = config.model || 'gemini-2.5-flash';
    const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const contents = msgs.map((m, idx) => {
      const parts: Array<Record<string, unknown>> = [{ text: m.content }];
      if (idx === lastIdx && m.role === 'user') {
        for (const img of imageAttachments) {
          const parsed = extractBase64FromDataUrl(img.dataUrl);
          if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
        }
      }
      return { role: m.role === 'assistant' ? 'model' : 'user', parts };
    });
    const endpoint = input.onChunk
      ? `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.apiKey)}`
      : `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
    const resp = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.3 },
      }),
    });
    if (!resp.ok) throw new Error(redactSecrets(`Gemini error ${resp.status}: ${await resp.text()}`));
    if (input.onChunk && resp.body) {
      let reply = '';
      let pt = fallbackPromptTok;
      let ct = 0;
      let tt = 0;
      await readSseJsonLines(resp, (chunk) => {
        const candidates = chunk.candidates as Array<{ content?: { parts?: Array<{ text?: string }> } }> | undefined;
        const delta = candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        if (delta) {
          reply += delta;
          input.onChunk?.(delta, reply);
        }
        const meta = chunk.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number } | undefined;
        if (meta?.promptTokenCount) pt = meta.promptTokenCount;
        if (meta?.candidatesTokenCount) ct = meta.candidatesTokenCount;
        if (meta?.totalTokenCount) tt = meta.totalTokenCount;
      });
      const finalCt = ct || estimateTokens(reply);
      return { reply, usage: { promptTokens: pt, completionTokens: finalCt, totalTokens: tt || pt + finalCt } };
    }
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    const pt = data?.usageMetadata?.promptTokenCount || fallbackPromptTok;
    const ct = data?.usageMetadata?.candidatesTokenCount || estimateTokens(reply);
    return { reply, usage: { promptTokens: pt, completionTokens: ct, totalTokens: data?.usageMetadata?.totalTokenCount || pt + ct } };
  }

  const compatPreset = OPENAI_COMPAT_PRESETS[config.provider];
  if (compatPreset) {
    if (!config.apiKey) throw new Error(`${config.provider.toUpperCase()} API key is required.`);
    const base = (config.baseUrl || compatPreset.baseUrl).replace(/\/+$/, '');
    const model = config.model || compatPreset.defaultModel;
    const formattedMsgs = msgs.map((m, idx) => {
      if (idx === lastIdx && m.role === 'user' && imageAttachments.length > 0) {
        const parts: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }];
        for (const img of imageAttachments) {
          if (img.dataUrl) parts.push({ type: 'image_url', image_url: { url: img.dataUrl, detail: 'low' } });
        }
        return { role: 'user', content: parts };
      }
      return { role: m.role, content: m.content };
    });
    const useStream = Boolean(input.onChunk);
    const resp = await fetchWithRetry(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        stream: useStream,
        messages: [{ role: 'system', content: systemPrompt }, ...formattedMsgs],
      }),
    });
    if (!resp.ok) throw new Error(redactSecrets(`${config.provider} error ${resp.status}: ${await resp.text()}`));
    if (useStream && resp.body) {
      let reply = '';
      let pt = fallbackPromptTok;
      let ct = 0;
      let tt = 0;
      await readSseJsonLines(resp, (chunk) => {
        const choices = chunk.choices as Array<{ delta?: { content?: string } }> | undefined;
        const delta = choices?.[0]?.delta?.content || '';
        if (delta) {
          reply += delta;
          input.onChunk?.(delta, reply);
        }
        const usage = chunk.usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
        if (usage?.prompt_tokens) pt = usage.prompt_tokens;
        if (usage?.completion_tokens) ct = usage.completion_tokens;
        if (usage?.total_tokens) tt = usage.total_tokens;
      });
      const finalCt = ct || estimateTokens(reply);
      return { reply, usage: { promptTokens: pt, completionTokens: finalCt, totalTokens: tt || pt + finalCt } };
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const reply = data?.choices?.[0]?.message?.content || '';
    const pt = data?.usage?.prompt_tokens || fallbackPromptTok;
    const ct = data?.usage?.completion_tokens || estimateTokens(reply);
    return { reply, usage: { promptTokens: pt, completionTokens: ct, totalTokens: data?.usage?.total_tokens || pt + ct } };
  }

  if (config.provider === 'ollama') {
    const base = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const model = config.model || 'qwen2.5:7b';
    const formattedMsgs = msgs.map((m, idx) => {
      if (idx === lastIdx && m.role === 'user' && imageAttachments.length > 0) {
        const imgs = imageAttachments
          .map((i) => extractBase64FromDataUrl(i.dataUrl)?.data)
          .filter((x): x is string => Boolean(x));
        if (imgs.length > 0) return { role: 'user', content: m.content, images: imgs };
      }
      return { role: m.role, content: m.content };
    });
    const useStream = Boolean(input.onChunk);
    const resp = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: useStream, messages: [{ role: 'system', content: systemPrompt }, ...formattedMsgs] }),
    });
    if (!resp.ok) throw new Error(redactSecrets(`Ollama error ${resp.status}: ${await resp.text()}`));
    if (useStream && resp.body) {
      let reply = '';
      let pt = fallbackPromptTok;
      let ct = 0;
      await readSseJsonLines(resp, (chunk) => {
        const msgObj = chunk.message as { content?: string } | undefined;
        const delta = msgObj?.content || '';
        if (delta) {
          reply += delta;
          input.onChunk?.(delta, reply);
        }
        if (typeof chunk.prompt_eval_count === 'number') pt = chunk.prompt_eval_count;
        if (typeof chunk.eval_count === 'number') ct = chunk.eval_count;
      });
      const finalCt = ct || estimateTokens(reply);
      return { reply, usage: { promptTokens: pt, completionTokens: finalCt, totalTokens: pt + finalCt } };
    }
    const data = (await resp.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    const reply = data?.message?.content || '';
    const pt = data?.prompt_eval_count || fallbackPromptTok;
    const ct = data?.eval_count || estimateTokens(reply);
    return { reply, usage: { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct } };
  }

  throw new Error(`Chat mode requires Gemini, OpenAI, Groq, Mistral, Cohere, or Ollama (current: ${config.provider}).`);
}

export async function synthesizeGeminiSpeech(
  apiKey: string,
  text: string,
  baseUrl?: string
): Promise<{ mimeType: string; data: string } | null> {
  if (!apiKey || !text.trim()) return null;
  const base = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const ttsModels = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts', 'gemini-2.0-flash'];

  for (const model of ttsModels) {
    try {
      const resp = await fetch(
        `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: text.slice(0, 1000) }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } },
            },
          }),
        }
      );
      if (!resp.ok) continue;
      const data = (await resp.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } }>;
      };
      const inline = data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
      if (inline?.data) {
        return { mimeType: inline.mimeType || 'audio/L16;rate=24000', data: inline.data };
      }
    } catch {}
  }
  return null;
}
