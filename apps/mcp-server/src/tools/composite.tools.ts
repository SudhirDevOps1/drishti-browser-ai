import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BridgeClient } from '../bridge-client.js';
import { MemoryStore } from '../db/memory-store.js';
import { sanitizeMemoryValue } from '../db/memory-store.js';
import { ToolResponse } from './browser.tools.js';

function ok(result: unknown): ToolResponse {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
}

const StepSchema = z.object({
  action: z.enum([
    'navigate',
    'click',
    'type',
    'fill',
    'observe',
    'snapshot',
    'extract',
    'tables',
    'links',
    'wait',
    'wait_for',
    'wait_idle',
    'screenshot',
    'verify',
    'evaluate',
    'read',
    'grep',
    'scroll_into_view',
    'scroll',
    'print_pdf',
    'new_tab',
    'use_tab',
    'switch_tab',
    'close_tab',
    'close_created_tabs',
    'replay_start',
    'replay_flush',
    'wait_download',
    'download',
    'axtree',
    'webmcp_discover',
    'webmcp_call',
    'extract_structured',
    'capture_api',
  ]),
  params: z.record(z.string(), z.unknown()).optional(),
  saveAs: z.string().optional().describe('Optional variable name to store this step result for {{var}} interpolation in later steps.'),
});

const RunSchema = z.object({
  steps: z.array(StepSchema).min(1).max(20).describe('Ordered sequence of actions. Max 20 steps, 30s total.'),
  tabId: z.number().int().optional().describe('Target tab ID. Defaults to active tab.'),
  stopOnError: z.boolean().optional().describe('Stop sequence on first error. Default: true.'),
  closeCreatedTabs: z.boolean().optional().describe('Automatically close any tabs created by new_tab in this run after completion. Default: false.'),
  goal: z.string().optional().describe('Optional goal label; when set and all steps succeed, auto-saves workflow to SQLite cache.'),
});

const DiscoverToolsSchema = z.object({
  query: z.string().optional().describe('Optional keyword filter (e.g. "download", "tab", "network", "workflow").'),
  category: z.string().optional().describe('Optional category filter.'),
});

const ACTION_MAP: Record<string, string> = {
  navigate: 'NAVIGATE',
  click: 'CLICK',
  type: 'TYPE',
  fill: 'TYPE',
  observe: 'OBSERVE',
  snapshot: 'GET_DOM_SNAPSHOT',
  extract: 'GET_TEXT',
  tables: 'GET_TABLES',
  links: 'GET_LINKS',
  wait: 'WAIT',
  wait_for: 'WAIT_FOR',
  wait_idle: 'WAIT_IDLE',
  screenshot: 'SCREENSHOT',
  verify: 'VERIFY_ACTION',
  evaluate: 'EVALUATE',
  read: 'READ_PAGE',
  grep: 'GREP_PAGE',
  scroll_into_view: 'SCROLL_INTO_VIEW',
  scroll: 'SCROLL',
  print_pdf: 'PRINT_PDF',
  new_tab: 'NEW_TAB',
  use_tab: 'USE_TAB',
  switch_tab: 'SWITCH_TAB',
  close_tab: 'CLOSE_TAB',
  close_created_tabs: 'CLOSE_CREATED_TABS',
  replay_start: 'REPLAY_START',
  replay_flush: 'REPLAY_FLUSH',
  wait_download: 'WAIT_DOWNLOAD',
  download: 'DOWNLOAD_MEDIA',
  axtree: 'AXTREE',
  webmcp_discover: 'WEBMCP_DISCOVER',
  webmcp_call: 'WEBMCP_CALL',
  extract_structured: 'EXTRACT_STRUCTURED',
  capture_api: 'CAPTURE_API',
};

export const COMPOSITE_TOOLS = [
  {
    name: 'browser_run',
    description:
      'Execute a bounded sequence of browser actions (navigate, click, type, fill, observe, snapshot, extract, tables, links, wait, wait_for, verify) in a SINGLE call. ' +
      'Returns compact diffs (never full DOM dumps or screenshots after every click) within a 30s budget. Prefer this over separate round-trips.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        steps: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: [
                  'navigate',
                  'click',
                  'type',
                  'fill',
                  'observe',
                  'snapshot',
                  'extract',
                  'tables',
                  'links',
                  'wait',
                  'wait_for',
                  'wait_idle',
                  'screenshot',
                  'verify',
                  'evaluate',
                  'read',
                  'grep',
                  'scroll_into_view',
                  'scroll',
                  'print_pdf',
                  'new_tab',
                  'use_tab',
                  'switch_tab',
                  'close_tab',
                  'close_created_tabs',
                  'replay_start',
                  'replay_flush',
                  'wait_download',
                  'download',
                  'axtree',
                  'webmcp_discover',
                  'webmcp_call',
                  'extract_structured',
                  'capture_api',
                ],
              },
              params: { type: 'object', description: 'Action parameters (url, selector, ref, text, ms, etc.).' },
              saveAs: { type: 'string', description: 'Optional variable name to capture the step result for {{var}} interpolation in later steps.' },
            },
            required: ['action'],
          },
        },
        tabId: { type: 'number', description: 'Target tab ID.' },
        stopOnError: { type: 'boolean', description: 'Stop on first error. Default: true.' },
        closeCreatedTabs: { type: 'boolean', description: 'Close tabs opened via new_tab once the run finishes.' },
        goal: { type: 'string', description: 'Optional goal name to auto-cache this flow in SQLite on success.' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'browser_tools',
    description:
      'Discover available Drishti MCP tools on demand by keyword or category (use when lazy tool discovery is enabled or to inspect full capabilities).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Filter tools by name or description.' },
        category: { type: 'string', description: 'Filter by category.' },
      },
      required: [],
    },
  },
];

export type DiscoverableTool = { name: string; description: string; category?: string };

const TOOL_CATEGORY_RULES: Array<{ category: string; pattern: RegExp }> = [
  { category: 'TABS', pattern: /^(browser_list_tabs|browser_new_tab|browser_switch_tab|browser_close_tab|browser_group_tabs|browser_use_tab)$/ },
  { category: 'NAVIGATION', pattern: /^(browser_navigate|browser_back|browser_forward|browser_reload|browser_wait|browser_wait_for)$/ },
  { category: 'INTERACTION', pattern: /^(browser_click|browser_double_click|browser_hover|browser_type|browser_fill|browser_press_key|browser_scroll|browser_select|browser_drag|browser_scroll_into_view)$/ },
  { category: 'CONTENT', pattern: /^(browser_get_text|browser_evaluate|browser_read|browser_grep|browser_get_links|browser_find_element|browser_get_tables|browser_get_forms)$/ },
  { category: 'DEBUGGING', pattern: /^(browser_console|browser_get_errors|browser_network_inspect|browser_audit|browser_memory|browser_confirm)$/ },
  { category: 'AUTOMATION', pattern: /^(workflow_|browser_execute_workflow|browser_verify_action|browser_task|browser_task_status|browser_stop_task|browser_batch_compare|browser_get_missions|browser_update_mission|browser_download|browser_wait_download|browser_handle_save_dialog|browser_request_human_help)/ },
];

function inferToolCategory(name: string): string {
  for (const rule of TOOL_CATEGORY_RULES) {
    if (rule.pattern.test(name)) return rule.category;
  }
  return 'BROWSER';
}

export async function handleCompositeTool(
  name: string,
  args: unknown,
  bridge: BridgeClient,
  store?: MemoryStore,
  allTools?: DiscoverableTool[],
): Promise<ToolResponse | undefined> {
  if (name === 'browser_tools') {
    const { query = '', category } = DiscoverToolsSchema.parse(args ?? {});
    const q = query.trim().toLowerCase();
    const cat = (category || '').trim().toLowerCase();
    const list = (allTools ?? [])
      .map((t) => ({ ...t, category: (t.category || inferToolCategory(t.name)).toUpperCase() }))
      .filter((t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
      .filter((t) => !cat || t.category.toLowerCase() === cat || t.category.toLowerCase().includes(cat))
      .map((t) => ({ name: t.name, category: t.category, description: t.description.slice(0, 140) }));
    return ok({ count: list.length, category: category ?? null, tools: list });
  }

  if (name !== 'browser_run') return undefined;

  const { steps, tabId, stopOnError = true, closeCreatedTabs = false, goal } = RunSchema.parse(args ?? {});
  const deadline = Date.now() + 30_000;
  const results: Array<{ step: number; action: string; ok: boolean; diff?: unknown; error?: string; ms: number }> = [];
  const createdTabIds: number[] = [];
  let activeRunTabId = tabId;
  const vars: Record<string, string> = {};
  const interpolate = (val: unknown): unknown => {
    if (typeof val === 'string') {
      return val.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k: string) => (k in vars ? vars[k] : `{{${k}}}`));
    }
    if (Array.isArray(val)) return val.map(interpolate);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) out[k] = interpolate(v);
      return out;
    }
    return val;
  };
  let prevUrl = '';
  let prevTitle = '';

  for (let i = 0; i < steps.length; i++) {
    if (Date.now() > deadline) {
      results.push({ step: i + 1, action: steps[i].action, ok: false, error: 'browser_run: 30s deadline exceeded', ms: 0 });
      break;
    }
    const { action, params = {}, saveAs } = steps[i];
    const bridgeAction = ACTION_MAP[action] ?? action.toUpperCase();
    const resolvedParams = interpolate({ ...params }) as Record<string, unknown>;
    if (
      store &&
      prevUrl &&
      (action === 'click' || action === 'type' || action === 'fill') &&
      typeof resolvedParams.selector === 'string'
    ) {
      try {
        const domain = new URL(prevUrl).hostname;
        const cached = store.lookupSelector(domain, resolvedParams.selector);
        if (cached?.selector && !resolvedParams.cachedSelector) {
          resolvedParams.cachedSelector = cached.selector;
        }
      } catch {}
    }
    const payload = resolvedParams.tabId ? resolvedParams : activeRunTabId ? { ...resolvedParams, tabId: activeRunTabId } : resolvedParams;
    const t0 = Date.now();
    try {
      const result = await bridge.sendCommand(bridgeAction, payload);
      const ms = Date.now() - t0;
      const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
      if (action === 'new_tab' && typeof r.tabId === 'number') {
        activeRunTabId = r.tabId;
        createdTabIds.push(r.tabId);
      } else if ((action === 'use_tab' || action === 'switch_tab') && typeof resolvedParams.tabId === 'number') {
        activeRunTabId = resolvedParams.tabId;
      }
      if (saveAs) {
        const captured = r.value ?? r.url ?? r.filename ?? r.content ?? r.text ?? r.markdown ?? r.compactText ?? r.tabId ?? '';
        vars[saveAs] = typeof captured === 'string' ? captured : JSON.stringify(captured);
      }
      if (
        store &&
        prevUrl &&
        (action === 'click' || action === 'type' || action === 'fill') &&
        typeof resolvedParams.selector === 'string'
      ) {
        try {
          const domain = new URL(prevUrl).hostname;
          const verifiedSel = typeof r.resolvedSelector === 'string' ? r.resolvedSelector : resolvedParams.selector;
          store.cacheSelector({ domain, intent: resolvedParams.selector, selector: verifiedSel });
        } catch {}
      }
      const diff: Record<string, unknown> = { ok: true };
      if ((action === 'screenshot' || action === 'print_pdf') && typeof r.base64 === 'string') {
        const buf = Buffer.from(r.base64, 'base64');
        if (typeof resolvedParams.path === 'string' && resolvedParams.path.trim()) {
          const savedPath = path.resolve(resolvedParams.path);
          mkdirSync(path.dirname(savedPath), { recursive: true });
          writeFileSync(savedPath, buf);
          diff.path = savedPath;
        }
        if (action === 'screenshot') diff.format = r.format ?? 'png';
        diff.sizeBytes = buf.length;
      } else {
        if (r.url && r.url !== prevUrl) {
          diff.urlChanged = { from: prevUrl || null, to: r.url };
          prevUrl = String(r.url);
        }
        if (r.title && r.title !== prevTitle) {
          diff.titleChanged = { from: prevTitle || null, to: r.title };
          prevTitle = String(r.title);
        }
        if (r.summary) diff.summary = String(r.summary).slice(0, 600);
        if (r.text) diff.text = String(r.text).slice(0, 1000);
        if (r.content) diff.content = String(r.content).slice(0, 2000);
        if (r.markdown) diff.markdown = String(r.markdown).slice(0, 2000);
        if (r.value !== undefined) diff.value = r.value;
        if (Array.isArray(r.matches)) diff.matches = r.matches.slice(0, 15);
        if (Array.isArray(r.tables)) diff.tables = r.tables.slice(0, 5);
        if (Array.isArray(r.links)) diff.links = r.links.slice(0, 25);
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
        if (r.waited) diff.waited = r.waited;
      }
      results.push({ step: i + 1, action, ok: true, diff, ms });
    } catch (err) {
      const ms = Date.now() - t0;
      const error = err instanceof Error ? err.message : String(err);
      results.push({ step: i + 1, action, ok: false, error, ms });
      if (stopOnError) break;
    }
  }

  const allOk = results.every((r) => r.ok);
  if (allOk && goal && store) {
    try {
      const domain = prevUrl ? new URL(prevUrl).hostname : '*';
      const rawSteps = steps.map((s) => ({
        action: ACTION_MAP[s.action] ?? s.action.toUpperCase(),
        payload: s.params ?? {},
        durationMs: 0,
        timestamp: Date.now(),
      }));
      const safeSteps = sanitizeMemoryValue('steps', rawSteps) as typeof rawSteps;
      const safeQuery = sanitizeMemoryValue('queryPattern', goal) as string;
      const safeDomain = sanitizeMemoryValue('domain', domain) as string;
      store.saveWorkflow({
        name: safeQuery.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48),
        queryPattern: safeQuery,
        domain: safeDomain,
        steps: safeSteps,
      });
    } catch {
      // non-fatal cache save
    }
  }

  if (closeCreatedTabs && allOk && createdTabIds.length > 0) {
    for (const tid of createdTabIds) {
      await bridge.sendCommand('CLOSE_TAB', { tabId: tid }).catch(() => {});
    }
  }

  const totalMs = results.reduce((s, r) => s + r.ms, 0);
  const summaryPayload = {
    ok: allOk,
    steps: results.length,
    totalMs,
    cached: Boolean(allOk && goal && store),
    ...(closeCreatedTabs && allOk && createdTabIds.length > 0 ? { closedTabIds: createdTabIds } : {}),
    ...(!allOk && createdTabIds.length > 0 ? { keptOpenTabIds: createdTabIds } : {}),
    results,
  };
  const tokensEst = Math.ceil((JSON.stringify(args ?? {}).length + JSON.stringify(summaryPayload).length) / 4);
  const tokensSavedEst = Math.max(0, Math.round(tokensEst * 1.6));
  const timeSavedMsEst = Math.max(1500, results.length * 4200 - totalMs);
  return ok({ ...summaryPayload, telemetry: { tokensEst, tokensSavedEst, timeSavedMsEst } });
}
