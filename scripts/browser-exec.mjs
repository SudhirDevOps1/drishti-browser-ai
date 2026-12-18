#!/usr/bin/env node
/**
 * Drishti Browser AI — Universal Automation CLI Runner
 * Legacy alias entrypoint for Google Antigravity & Multi-Agent systems (prefer drishti-exec.mjs).
 * 
 * Usage:
 *   node browser-exec.mjs status
 *   node browser-exec.mjs tabs
 *   node browser-exec.mjs navigate https://www.google.com
 *   node browser-exec.mjs click "button[type='submit']"
 *   node browser-exec.mjs type "input[name='q']" "Arijit Singh songs"
 *   node browser-exec.mjs dom
 *   node browser-exec.mjs info
 *   node browser-exec.mjs screenshot [output_path.png]
 *   node browser-exec.mjs run "Search Java DSA tutorials and compare top 3 links"
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadLocalToken() {
  if (process.env.BRIDGE_AUTH_TOKEN) return process.env.BRIDGE_AUTH_TOKEN;
  for (const p of [path.resolve(process.cwd(), '.drishti-token'), path.resolve(__dirname, '../.drishti-token')]) {
    try {
      if (fs.existsSync(p)) {
        const val = fs.readFileSync(p, 'utf8').trim();
        if (val) return val;
      }
    } catch {}
  }
  return '';
}

const DEFAULT_PORT = process.env.BRIDGE_WS_PORT || 7483;
const DEFAULT_TOKEN = loadLocalToken();
const WS_URL = process.env.BRIDGE_WS_URL || `ws://127.0.0.1:${DEFAULT_PORT}`;

function executeBridgeCommand(action, payload = {}, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      return reject(new Error(`Could not connect to WebSocket bridge at ${WS_URL}: ${err.message}`));
    }

    let settled = false;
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
        if (commandSent && msg.id === id) {
          if (msg.success) succeed(msg.result);
          else fail(new Error(msg.error || 'Command failed'));
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onerror = () => {
      fail(new Error(`Bridge connection refused on ${WS_URL}. Ensure local bridge daemon is running ('pnpm bridge:start').`));
    };
    ws.onclose = () => {
      if (!settled) fail(new Error(`Bridge connection closed before '${action}' completed.`));
    };
  });
}

async function main() {
  const args = process.argv.slice(2);
  const command = (args[0] || 'help').toLowerCase();

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`
Drishti Browser AI — Universal Automation CLI Runner (legacy alias, prefer drishti-exec.mjs)
============================================================================================
Commands:
  status                     Get browser & bridge health, tab counts, and active/target tab
  tabs                       List all open tabs
  navigate <url>             Navigate target/active tab to URL
  click <selector>           Click element matching CSS selector
  type <selector> <text>     Type text into input/textarea
  scroll <down|up> [amount]  Scroll target/active tab
  dom                        Get semantic DOM snapshot of target tab
  info                       Get page metadata, headings, and body text
  screenshot [file.png]      Capture high-resolution screenshot
  run <mission_prompt>       Execute autonomous natural language goal
`);
    process.exit(0);
  }

  try {
    switch (command) {
      case 'status': {
        const status = await executeBridgeCommand('BROWSER_STATUS');
        console.log(JSON.stringify(status, null, 2));
        break;
      }

      case 'tabs': {
        const tabs = await executeBridgeCommand('GET_TABS');
        console.log(JSON.stringify(tabs, null, 2));
        break;
      }

      case 'navigate': {
        const url = args[1];
        if (!url) throw new Error('Usage: browser-exec.mjs navigate <url>');
        const res = await executeBridgeCommand('NAVIGATE', { url });
        console.log(JSON.stringify({ success: true, navigatedTo: url, result: res }, null, 2));
        break;
      }

      case 'click': {
        const selector = args[1];
        if (!selector) throw new Error('Usage: browser-exec.mjs click <selector>');
        const res = await executeBridgeCommand('CLICK', { selector });
        console.log(JSON.stringify({ success: true, clicked: selector, result: res }, null, 2));
        break;
      }

      case 'type': {
        const selector = args[1];
        const text = args.slice(2).join(' ');
        if (!selector || !text) throw new Error('Usage: browser-exec.mjs type <selector> <text>');
        const res = await executeBridgeCommand('TYPE', { selector, text, clearFirst: true });
        console.log(JSON.stringify({ success: true, typed: text, selector, result: res }, null, 2));
        break;
      }

      case 'scroll': {
        const direction = String(args[1] || 'down').toLowerCase();
        if (direction !== 'down' && direction !== 'up') {
          throw new Error('Usage: browser-exec.mjs scroll <down|up> [amount]');
        }
        const parsedAmount = parseInt(args[2] || '300', 10);
        const amount = Number.isFinite(parsedAmount) ? Math.min(10000, Math.max(1, parsedAmount)) : 300;
        const res = await executeBridgeCommand('SCROLL', { direction, amount });
        console.log(JSON.stringify({ success: true, scrolled: direction, amount, result: res }, null, 2));
        break;
      }

      case 'dom': {
        const res = await executeBridgeCommand('GET_DOM_SNAPSHOT');
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'info': {
        const res = await executeBridgeCommand('GET_PAGE_INFO');
        console.log(JSON.stringify(res, null, 2));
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

      case 'run': {
        const prompt = args.slice(1).join(' ').trim();
        if (!prompt) throw new Error('Usage: browser-exec.mjs run <mission prompt>');
        const res = await executeBridgeCommand('EXECUTE_NATURAL_TASK', { prompt, mode: 'auto' }, 30000);
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      default:
        throw new Error(`Unknown command "${command}". Run 'node browser-exec.mjs help' for list of commands.`);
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
