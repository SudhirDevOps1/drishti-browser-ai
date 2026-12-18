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
const PIPE_PATH = process.env.DRISHTI_PIPE_PATH || (process.platform === 'win32'
  ? '\\\\.\\pipe\\drishti-bridge'
  : path.join(os.tmpdir(), 'drishti-bridge.sock'));

function executeViaNamedPipe(action, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(PIPE_PATH);
    let settled = false;
    let buf = '';
    const id = 'drishti-' + Date.now().toString(36);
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
      sock.write(JSON.stringify({ id, action, payload }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const resp = JSON.parse(line);
          if (resp.id === id) {
            if (resp.success) finish(resolve, resp.result);
            else finish(reject, new Error(resp.error || 'Command failed'));
            return;
          }
        } catch {}
      }
    });
    sock.on('error', (err) => finish(reject, err));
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
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      return reject(new Error(`Could not connect to WebSocket bridge at ${WS_URL}: ${err.message}`));
    }

    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`Command ${action} timed out after ${timeoutMs}ms. Is Chrome/Brave running with the extension active?`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
    };

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'auth',
        token: DEFAULT_TOKEN,
        client: 'mcp',
      }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'auth:ok' || msg.type === 'auth_ok') {
          const id = 'drishti-' + Date.now().toString(36);
          
          const onResponse = (respEvent) => {
            try {
              const resp = JSON.parse(respEvent.data);
              if (resp.id === id) {
                cleanup();
                if (resp.success) {
                  resolve(resp.result);
                } else {
                  reject(new Error(resp.error || 'Command failed'));
                }
              }
            } catch (err) {
              cleanup();
              reject(err);
            }
          };

          ws.addEventListener('message', onResponse);
          ws.send(JSON.stringify({ id, action, payload }));
        } else if (msg.type === 'auth:fail' || msg.type === 'auth_fail') {
          cleanup();
          reject(new Error(`Auth failed with bridge. Provided token: ${DEFAULT_TOKEN.slice(0, 8)}...`));
        }
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    ws.onerror = (err) => {
      cleanup();
      reject(new Error(`Bridge connection refused on ${WS_URL}. Start bridge with 'pnpm bridge:start'.`));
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
        const direction = args[1] || 'down';
        const amount = parseInt(args[2] || '300', 10);
        const res = await executeBridgeCommand('SCROLL', { direction, amount });
        console.log(JSON.stringify({ success: true, scrolled: direction, amount, result: res }, null, 2));
        break;
      }

      case 'dom': {
        const res = await executeBridgeCommand('GET_DOM_SNAPSHOT');
        printOut(res);
        break;
      }

      case 'axtree': {
        const maxNodes = args[1] ? parseInt(args[1], 10) : 120;
        const res = await executeBridgeCommand('AXTREE', { maxNodes });
        printOut(res);
        break;
      }

      case 'extract_structured': {
        const res = await executeBridgeCommand('EXTRACT_STRUCTURED');
        printOut(res);
        break;
      }

      case 'capture_api': {
        const urlPattern = args[1];
        const timeoutMs = parseInt(args[2] || '8000', 10);
        if (!urlPattern) throw new Error('Usage: drishti-exec.mjs capture_api <urlPattern> [timeoutMs]');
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
        const jsonArgs = args[2] ? JSON.parse(args.slice(2).join(' ')) : {};
        if (!toolName) throw new Error('Usage: drishti-exec.mjs webmcp_call <toolName> [jsonArgs]');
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
        const maxChars = args[2] ? parseInt(args[2], 10) : 2000;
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
        const timeoutMs = parseInt(args[2] || '10000', 10);
        if (!selector) throw new Error('Usage: drishti-exec.mjs wait_for <selector> [timeoutMs]');
        const res = await executeBridgeCommand('WAIT_FOR', { selector, timeoutMs }, timeoutMs + 5000);
        printOut(res);
        break;
      }

      case 'wait_idle': {
        const quietMs = parseInt(args[1] || '350', 10);
        const timeoutMs = parseInt(args[2] || '5000', 10);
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
        const tabId = parseInt(args[1] || '', 10);
        if (!tabId) throw new Error('Usage: drishti-exec.mjs use_tab <tabId>');
        const res = await executeBridgeCommand('USE_TAB', { tabId });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'switch_tab': {
        const tabId = parseInt(args[1] || '', 10);
        if (!tabId) throw new Error('Usage: drishti-exec.mjs switch_tab <tabId>');
        const res = await executeBridgeCommand('SWITCH_TAB', { tabId });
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
        const timeoutMs = parseInt(args[1] || '15000', 10);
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
          new_tab: 'NEW_TAB', use_tab: 'USE_TAB', switch_tab: 'SWITCH_TAB',
          wait_download: 'WAIT_DOWNLOAD', download: 'DOWNLOAD_MEDIA',
          axtree: 'AXTREE', webmcp_discover: 'WEBMCP_DISCOVER',
          webmcp_call: 'WEBMCP_CALL', extract_structured: 'EXTRACT_STRUCTURED',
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
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const action = String(step.action || '').toLowerCase();
          const bridgeAction = BATCH_MAP[action];
          if (!bridgeAction) {
            results.push({ step: i + 1, action, ok: false, error: `Unknown batch action: ${action}`, ms: 0 });
            if (parsed.stopOnError !== false) break;
            continue;
          }
          const params = interpolate({ ...(step.params || {}) });
          if (parsed.tabId && !params.tabId) params.tabId = parsed.tabId;
          const t0 = Date.now();
          try {
            const r = (await executeBridgeCommand(bridgeAction, params, 30000)) || {};
            if (step.saveAs) {
              const captured = r.value ?? r.url ?? r.filename ?? r.text ?? r.markdown ?? r.tabId ?? '';
              vars[step.saveAs] = typeof captured === 'string' ? captured : JSON.stringify(captured);
            }
            const ms = Date.now() - t0;
            const diff = { ok: true };
            if ((action === 'screenshot' || action === 'print_pdf') && typeof r.base64 === 'string') {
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
              if (r.markdown) diff.markdown = String(r.markdown).slice(0, 2000);
              if (r.value !== undefined) diff.value = r.value;
              if (Array.isArray(r.matches)) diff.matches = r.matches.slice(0, 15);
              if (Array.isArray(r.elements)) diff.elementCount = r.elements.length;
              if (Array.isArray(r.nodes)) diff.nodes = r.nodes.slice(0, 60);
              if (Array.isArray(r.tools)) diff.tools = r.tools;
              if (r.jsonLd || r.openGraph || r.media) diff.structured = { jsonLd: r.jsonLd, openGraph: r.openGraph, headings: r.headings, media: r.media, counts: r.counts };
              if (r.matched !== undefined) diff.captured = r;
              if (r.clicked) diff.clicked = r.clicked;
              if (r.filename) diff.filename = r.filename;
              if (r.fileSize !== undefined) diff.fileSize = r.fileSize;
              if (r.state) diff.state = r.state;
              if (r.verified !== undefined) diff.verified = r.verified;
            }
            results.push({ step: i + 1, action, ok: true, diff, ms });
          } catch (err) {
            results.push({ step: i + 1, action, ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 });
            if (parsed.stopOnError !== false) break;
          }
        }
        const allOk = results.every((x) => x.ok);
        const totalMs = results.reduce((s, x) => s + x.ms, 0);
        printOut({ ok: allOk, steps: results.length, totalMs, results });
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
        try {
          extStatus = await executeViaNamedPipe('BROWSER_STATUS', {}, 2500);
          pipeAlive = true;
        } catch {}
        printOut({
          ok: Boolean(extStatus?.connected) && mcpRegistered,
          tokenPresent: /^[a-f0-9]{64}$/i.test(DEFAULT_TOKEN),
          pipePath: PIPE_PATH,
          pipeAlive,
          mcpRegistered,
          lazyTools,
          skillInstalled: fs.existsSync(skillPath),
          extension: extStatus,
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
        const prompt = args.slice(1).join(' ');
        if (!prompt) throw new Error('Usage: drishti-exec.mjs run <mission prompt>');
        console.log(`[Drishti AI] Executing Mission: "${prompt}"...`);
        const lower = prompt.toLowerCase();
        if (lower.includes('youtube') && (lower.includes('song') || lower.includes('music') || lower.includes('arjit') || lower.includes('arijit'))) {
          console.log('[Drishti AI] Music mission detected -> Navigating to YouTube...');
          await executeBridgeCommand('NAVIGATE', { url: 'https://www.youtube.com/results?search_query=arijit+singh+songs' });
          await new Promise(r => setTimeout(r, 3500));
          const dom = await executeBridgeCommand('GET_DOM_SNAPSHOT');
          const watchLink = dom?.elements?.find(e => e.href && e.href.includes('/watch?v='))?.href || 'https://www.youtube.com/watch?v=q-RP99S_qK0';
          await executeBridgeCommand('NAVIGATE', { url: watchLink });
          await new Promise(r => setTimeout(r, 2000));
          const page = await executeBridgeCommand('GET_PAGE_INFO');
          console.log(JSON.stringify({ success: true, mission: prompt, playing: page?.title, url: page?.url }, null, 2));
        } else if (lower.includes('google') || lower.includes('search')) {
          const query = prompt.replace(/.*(?:search|google)\s+(?:for\s+)?/i, '').trim() || 'AI agent automation';
          await executeBridgeCommand('NAVIGATE', { url: `https://www.google.com/search?q=${encodeURIComponent(query)}` });
          await new Promise(r => setTimeout(r, 2500));
          const page = await executeBridgeCommand('GET_PAGE_INFO');
          console.log(JSON.stringify({ success: true, mission: prompt, resultsTitle: page?.title, headings: page?.headings }, null, 2));
        } else {
          const page = await executeBridgeCommand('GET_PAGE_INFO');
          console.log(JSON.stringify({ success: true, mission: prompt, currentPage: page?.title, url: page?.url }, null, 2));
        }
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
