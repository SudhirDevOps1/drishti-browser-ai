#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { client: 'auto', port: '7483', token: '', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--client' && argv[i + 1]) args.client = argv[++i];
    else if (a === '--port' && argv[i + 1]) args.port = argv[++i];
    else if (a === '--token' && argv[i + 1]) args.token = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
  }
  return args;
}

function isPredictableToken(token) {
  if (!/^[a-f0-9]{64}$/i.test(token)) return true;
  if (/^(.)\1{63}$/.test(token)) return true;
  if (/^(0123456789abcdef)+$/i.test(token)) return true;
  return false;
}

function writePrivateFile(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

function ensureToken(explicitToken, dryRun) {
  const tokenFile = path.join(repoRoot, '.drishti-token');
  if (explicitToken && /^[a-f0-9]{64}$/i.test(explicitToken)) {
    if (!dryRun) writePrivateFile(tokenFile, explicitToken);
    return explicitToken;
  }
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (isPredictableToken(existing)) {
      console.error('ERROR: .drishti-token contains a predictable placeholder token (e.g. repeated chars). Delete .drishti-token or regenerate a random 64-hex token.');
      process.exit(1);
    }
    if (!dryRun) {
      try { fs.chmodSync(tokenFile, 0o600); } catch {}
    }
    return existing;
  }
  const fresh = crypto.randomBytes(32).toString('hex');
  if (!dryRun) writePrivateFile(tokenFile, fresh);
  return fresh;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeJsonSafe(filePath, data, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function installSkill(targetDir, dryRun) {
  const cliPath = path.join(repoRoot, 'scripts', 'drishti-exec.mjs');
  const skillContent = `---
name: drishti-browser-agent
description: >-
  Production-grade autonomous browser controller for the user's live Chrome and Brave browser via Drishti Browser AI (दृष्टि). Use whenever the user asks to browse websites, open URLs, search, play media, click buttons, fill forms, download generated assets (e.g. Google Flow), extract data/tables, inspect tabs, or automate web tasks. Supports both Drishti MCP tools (browser_run, browser_click, browser_wait_download) and the unified CLI runner (drishti-exec.mjs).
---

# Drishti Browser AI — Agent Protocol (v0.1.4, 71 MCP Tools / 20 Core + BYOK Subagent)

## 1. Transport, Health & Parity
- **Zero-Token Native Pipe**: Connects automatically via Native Messaging (\`com.drishti.bridge\`) + Named Pipe (\`\\\\.\\pipe\\drishti-bridge\`) across Chrome, Brave, Edge, and Chromium (WebSocket \`ws://127.0.0.1:7483\` is automatic fallback).
- **1-Command Health Check**:
  \`\`\`powershell
  node "${cliPath}" doctor --pretty
  \`\`\`
- **MCP Mode (\`DRISHTI_LAZY_TOOLS=1\`)**: Use \`browser_run({ steps, goal })\` to batch \`replay_start\`, \`new_tab\`, \`navigate\`, \`wait_idle\`, \`wait_for\`, \`click\`, \`type\`, \`scroll_into_view\`, \`axtree\`, \`extract_structured\`, \`capture_api\`, \`webmcp_discover\`, \`webmcp_call\`, \`evaluate\`, \`read\`, \`grep\`, \`wait_download\`, \`screenshot({ path, fullPage })\`, \`print_pdf({ path })\`, \`replay_flush\`, and \`close_created_tabs\` in 1 call.
- **CLI Mode Parity (Zero Scratch Scripts)**: NEVER write one-off \`.mjs\`/\`.js\` browser scripts. Use \`drishti-exec.mjs batch "@steps.json"\` (supports flat or \`params\` step fields, \`saveAs\`/\`{{var}}\`, \`saveTo\` file offloading, and \`expect: { urlContains, textContains }\` validation):
  \`\`\`powershell
  node "${cliPath}" batch "@steps.json"
  \`\`\`

## 2. Variable Interpolation, Validation & SPA Waiting
- Any step in \`browser_run\` or \`drishti-exec.mjs batch\` can set \`"saveAs": "varName"\` (captures \`value ?? url ?? filename ?? content ?? text ?? markdown ?? compactText ?? tabId\`) and reuse \`"{{varName}}"\` in later steps with **zero extra LLM round-trips**.
- Use \`"saveTo": "path"\` to offload large \`axtree\`/\`read\`/\`evaluate\` results directly to disk (~30 tokens returned).
- Use \`"expect": { "urlContains": "...", "textContains": "..." }\` on \`click\`/\`navigate\` steps to fail loudly if a SPA click had no effect.
- Prefer \`wait_idle\` (\`quietMs: 350, timeoutMs: 5000\`) over blind \`wait({ ms: 2000 })\` on React/Next.js/Flow SPAs.

## 3. Next-Gen Standout Tools (Token-Minimal & 99% Reliable)
| Capability | MCP Tool / \`browser_run\` Step | CLI Command | Best For |
|---|---|---|---|
| **CDP AXTree** | \`browser_axtree\` / \`axtree\` | \`axtree [maxNodes] [--pierce]\` | \`depth: 12\` default, \`compact: true\` single-line \`@axN [role] "name" #id\` (~45% fewer tokens); \`--pierce\` traverses closed Shadow DOM & iframes via CDP |
| **DOM Snapshot** | \`browser_snapshot\` / \`snapshot\` | \`dom [--all-frames]\` | \`--all-frames\` scans cross-origin iframes with \`@fN-eM\` refs (default \`false\` for 0 extra tokens) |
| **Web Vitals & Perf** | \`browser_vitals\` | \`vitals [--deep] [--tab <id>]\` | ~90 tok \`TTFB/FCP/LCP/CLS/DOM/JS heap/errors\`; \`--deep\` adds long tasks, top 5 slow resources & CDP \`Performance.getMetrics\` |
| **0-Token Replay** | \`REPLAY_COMPILED_WORKFLOW\` | \`replay_workflow <id> [--auto-heal]\` | Replays learned Dexie workflow steps with 0 LLM tokens; \`--auto-heal\` caps at 2 targeted repairs & updates Dexie |
| **Auto-Extract Cascade** | \`browser_smart_extract\` | \`smart_extract [--mode auto\\|jsonld\\|hydration\\|api\\|table\\|cards\\|article] [--max-chars N]\` | Universal lowest-token scraper: priority-sorted JSON-LD (\`Product\`/\`Article\` first) → hydration → noise-free APIs → tables/cards → real-DOM Markdown + recipe cache |
| **Smart Extractor** | \`browser_extract_structured\` / \`extract_structured\` | \`extract_structured\` | 1-shot \`jsonLd\`, \`openGraph\`, visible \`headings\`, and \`<img>\`/\`<video>\` URLs |
| **Live API Capture** | \`browser_capture_api\` / \`capture_api\` | \`capture_api <pattern> [ms]\` | Intercept XHR/Fetch JSON via \`Network.getResponseBody\` without DOM scraping |
| **WebMCP** | \`browser_webmcp_discover\` / \`browser_webmcp_call\` | \`webmcp_discover\` / \`webmcp_call <name> [json]\` | Discover & invoke native \`navigator.modelContext\` / \`[toolname]\` page tools in 1 call |

## 4. Asynchronous Downloads (Google Flow, Export, Media)
- Never assume a download failed right after clicking a \`Download\` button — browsers fetch/encode assets into \`.tmp\` files for 2–8 seconds.
- **Always** follow a download click with \`browser_wait_download({ timeoutMs: 15000 })\` (MCP) or:
  \`\`\`powershell
  node "${cliPath}" wait_download 15000
  \`\`\`
- For direct media URLs, use \`browser_download({ url, filename })\` or \`drishti-exec.mjs download <url> [filename]\`.

## 5. Self-Learning Memory, Cleanup & Safety
- **Self-Improving Memory (Dexie.js IndexedDB):** Extension persists up to 5,000 learned workflows, 2,000 \`avoidSelectors\`, automatic site context classification (\`media | code | docs | search | shopping | social\`), and personalized user preferences (\`userPreferences\`).
- **Disk Screenshots & PDFs:** Pass \`path\` to \`browser_screenshot({ path, fullPage: true })\` or \`browser_print_pdf({ path })\` to write directly to disk without base64 bloat.
- **Final-Only Tab Cleanup:** Do **NOT** close tabs mid-task (\`closeCreatedTabs\` defaults to \`false\`). Only call \`browser_close_created_tabs\` / \`drishti-exec.mjs close_created_tabs\` (or \`close_tab <tabId>\`) **once at the very end** after the entire mission succeeds.
- **Continuous Video Replay:** Wrap multi-batch tasks with \`replay_start\` -> actions -> \`replay_flush\` to record 1 continuous replay with Bezier cursor flow and \`.webm\` export.
- **Hybrid Coordinator + BYOK Subagent:** Delegate autonomous multi-step tasks via \`drishti-exec.mjs run "<goal>"\` while using \`batch\`/MCP for deterministic steps. Sidepanel supports \`Auto | Chat | Task\` lock, SSE streaming, multi-thread History, \`file://\`/PDF fallback, Gemini Native TTS, AES-GCM Vault, and \`About & License\` hub.
- Never script \`chrome://\` URLs, bypass CAPTCHAs, or commit \`.drishti-token\`. Use \`browser_request_human_help({ kind, reason })\` for logins/payments/2FA and \`browser_audit({ tool, outcome, since, limit })\` for diagnostics.
`;
  if (!dryRun) {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'SKILL.md'), skillContent, 'utf8');
  }
}

function upsertCodexToml(tomlPath, mcpEntry, token, wsUrl, dryRun) {
  const existing = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
  const cleanEntry = mcpEntry.replace(/\\/g, '/');
  const block = [
    '[mcp_servers.drishti-browser-ai]',
    'command = "node"',
    `args = ["${cleanEntry}"]`,
    '',
    '[mcp_servers.drishti-browser-ai.env]',
    `BRIDGE_AUTH_TOKEN = "${token}"`,
    `BRIDGE_WS_URL = "${wsUrl}"`,
    '',
  ].join('\n');

  const sectionRe = /\[mcp_servers\.drishti-browser-ai\][\s\S]*?(?=\n\[(?!mcp_servers\.drishti-browser-ai\.)|$)/;
  const next = sectionRe.test(existing)
    ? existing.replace(sectionRe, block.trimEnd())
    : (existing ? existing.trimEnd() + '\n\n' : '') + block;

  if (!dryRun) {
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    fs.writeFileSync(tomlPath, next, 'utf8');
  }
}

export function runSetup(options = {}) {
  const home = options.homeDir || os.homedir();
  const client = (options.client || 'auto').toLowerCase();
  const port = options.port || '7483';
  const dryRun = Boolean(options.dryRun);
  const token = ensureToken(options.token || '', dryRun);
  const mcpEntry = path.join(repoRoot, 'apps', 'mcp-server', 'dist', 'index.js');
  const wsUrl = `ws://127.0.0.1:${port}`;
  const configured = [];

  const want = (name, detectDir) => {
    if (client === 'all' || client === name) return true;
    if (client === 'auto' && detectDir) return fs.existsSync(detectDir);
    return false;
  };

  // 1. Google Antigravity (~/.gemini/config/mcp_config.json or ~/.gemini/antigravity/mcp_config.json + skill)
  if (want('antigravity', path.join(home, '.gemini', 'antigravity'))) {
    const configDir = path.join(home, '.gemini', 'config');
    const agyPath = fs.existsSync(configDir)
      ? path.join(configDir, 'mcp_config.json')
      : path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
    const agy = readJsonSafe(agyPath);
    agy.mcpServers = agy.mcpServers || {};
    agy.mcpServers['drishti-browser-ai'] = {
      command: 'node',
      args: [mcpEntry],
      env: { BRIDGE_AUTH_TOKEN: token, BRIDGE_WS_URL: wsUrl, DRISHTI_LAZY_TOOLS: '1' },
    };
    writeJsonSafe(agyPath, agy, dryRun);
    installSkill(path.join(home, '.gemini', 'config', 'skills', 'drishti-browser-agent'), dryRun);
    configured.push({ client: 'antigravity', config: agyPath });
  }

  // 2. Gemini CLI (~/.gemini/settings.json + skill)
  if (want('gemini', path.join(home, '.gemini'))) {
    const geminiPath = path.join(home, '.gemini', 'settings.json');
    const gemini = readJsonSafe(geminiPath);
    gemini.mcpServers = gemini.mcpServers || {};
    gemini.mcpServers['drishti-browser-ai'] = {
      command: 'node',
      args: [mcpEntry],
      env: { BRIDGE_AUTH_TOKEN: token, BRIDGE_WS_URL: wsUrl },
    };
    writeJsonSafe(geminiPath, gemini, dryRun);
    installSkill(path.join(home, '.gemini', 'skills', 'drishti-browser-agent'), dryRun);
    configured.push({ client: 'gemini', config: geminiPath });
  }

  // 3. OpenCode (~/.config/opencode/opencode.json + skill)
  if (want('opencode', path.join(home, '.config', 'opencode'))) {
    const ocConfigPath = path.join(home, '.config', 'opencode', 'opencode.json');
    const ocConfig = readJsonSafe(ocConfigPath);
    ocConfig.mcp = ocConfig.mcp || {};
    ocConfig.mcp['drishti-browser-ai'] = {
      type: 'local',
      command: ['node', mcpEntry],
      enabled: true,
      environment: {
        BRIDGE_AUTH_TOKEN: token,
        BRIDGE_WS_URL: wsUrl,
      },
    };
    writeJsonSafe(ocConfigPath, ocConfig, dryRun);
    installSkill(path.join(home, '.config', 'opencode', 'skills', 'drishti-browser-agent'), dryRun);
    configured.push({ client: 'opencode', config: ocConfigPath });
  }

  // 4. Claude Code (~/.claude/mcp.json + skill)
  if (want('claude', path.join(home, '.claude'))) {
    const claudePath = path.join(home, '.claude', 'mcp.json');
    const claude = readJsonSafe(claudePath);
    claude.mcpServers = claude.mcpServers || {};
    claude.mcpServers['drishti-browser-ai'] = {
      command: 'node',
      args: [mcpEntry],
      env: { BRIDGE_AUTH_TOKEN: token, BRIDGE_WS_URL: wsUrl },
    };
    writeJsonSafe(claudePath, claude, dryRun);
    installSkill(path.join(home, '.claude', 'skills', 'drishti-browser-agent'), dryRun);
    configured.push({ client: 'claude', config: claudePath });
  }

  // 5. Cursor (~/.cursor/mcp.json)
  if (want('cursor', path.join(home, '.cursor'))) {
    const cursorPath = path.join(home, '.cursor', 'mcp.json');
    const cursor = readJsonSafe(cursorPath);
    cursor.mcpServers = cursor.mcpServers || {};
    cursor.mcpServers['drishti-browser-ai'] = {
      command: 'node',
      args: [mcpEntry],
      env: { BRIDGE_AUTH_TOKEN: token, BRIDGE_WS_URL: wsUrl },
    };
    writeJsonSafe(cursorPath, cursor, dryRun);
    configured.push({ client: 'cursor', config: cursorPath });
  }

  // 6. OpenAI Codex (~/.codex/config.toml + skill)
  if (want('codex', path.join(home, '.codex'))) {
    const codexPath = path.join(home, '.codex', 'config.toml');
    upsertCodexToml(codexPath, mcpEntry, token, wsUrl, dryRun);
    installSkill(path.join(home, '.codex', 'skills', 'drishti-browser-agent'), dryRun);
    configured.push({ client: 'codex', config: codexPath });
  }

  return {
    repoRoot,
    mcpEntry,
    wsUrl,
    token,
    tokenPreview: '****',
    tokenFile: path.join(repoRoot, '.drishti-token'),
    configured,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = parseArgs(process.argv.slice(2));
  const summary = runSetup(args);
  console.log('[Drishti Setup] Completed zero-clone MCP & Skill registration:');
  console.log(JSON.stringify({ ...summary, token: undefined }, null, 2));
  console.log('\n[Drishti Setup] Next step: run `pnpm native:install` once for zero-token Chrome/Brave/Edge auto-connect, then reload `extension-ready-to-install/`.');
  console.log('[Drishti Setup] (Fallback WebSocket token saved silently in .drishti-token if needed.)');
}
