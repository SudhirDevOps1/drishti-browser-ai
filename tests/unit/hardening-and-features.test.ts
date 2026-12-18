import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { BridgeServer } from '../../apps/local-bridge/src/bridge-server.js';
import { CommandRouter, ALLOWED_ACTIONS } from '../../apps/local-bridge/src/command-router.js';
import { buildSaveAsTargetPath } from '../../apps/local-bridge/src/os-dialog.js';
import { BridgeClient } from '../../apps/mcp-server/src/bridge-client.js';
import { MemoryStore, sanitizeMemoryValue } from '../../apps/mcp-server/src/db/memory-store.js';
import { INTERACTION_TOOLS, handleInteractionTool } from '../../apps/mcp-server/src/tools/interaction.tools.js';
import { BROWSER_TOOLS } from '../../apps/mcp-server/src/tools/browser.tools.js';
import { COMPOSITE_TOOLS } from '../../apps/mcp-server/src/tools/composite.tools.js';

const ROOT = process.cwd();

function uniquePipePath(): string {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\drishti-test-${suffix}`
    : path.join(process.env.TMPDIR || '/tmp', `drishti-test-${suffix}.sock`);
}

class PipeSession {
  private sock: net.Socket;
  private buf = '';
  private lines: any[] = [];
  private waiters: Array<(line: any) => void> = [];

  constructor(sock: net.Socket) {
    this.sock = sock;
    sock.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        const waiter = this.waiters.shift();
        if (waiter) waiter(parsed);
        else this.lines.push(parsed);
      }
    });
  }

  next(timeoutMs = 1500): Promise<any> {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for pipe message')), timeoutMs);
      this.waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  }

  send(obj: unknown): void {
    this.sock.write(JSON.stringify(obj) + '\n');
  }

  close(): void {
    try {
      this.sock.destroy();
    } catch {}
  }
}

async function openPipe(pipePath: string): Promise<PipeSession> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(pipePath);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('Timed out connecting to test pipe'));
    }, 1500);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(new PipeSession(sock));
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('Security hardening: Named Pipe auth & controller policy', () => {
  const servers: BridgeServer[] = [];
  const sessions: PipeSession[] = [];

  afterEach(async () => {
    for (const s of sessions.splice(0)) s.close();
    for (const srv of servers.splice(0)) await srv.stop();
  });

  async function setup() {
    const pipePath = uniquePipePath();
    const server = new BridgeServer({ port: 0, authToken: 'test-secret-token', pipePath });
    servers.push(server);
    await server.start();
    const forwarded: any[] = [];
    const mockNative = {
      isOpen: () => true,
      send: (payload: any) => {
        forwarded.push(payload);
        if (payload?.id && payload?.action === 'BROWSER_STATUS') {
          setTimeout(() => {
            void server.handleNativeMessage({
              type: 'response',
              id: payload.id,
              result: { connected: true, transport: 'pipe-test' },
            });
          }, 5);
        }
        return true;
      },
      close: () => {},
    };
    server.attachNativeExtension(mockNative);
    return { server, pipePath, forwarded };
  }

  it('rejects unauthenticated and wrong-token Named Pipe commands', async () => {
    const { pipePath, forwarded } = await setup();

    const noAuth = await openPipe(pipePath);
    sessions.push(noAuth);
    noAuth.send({ id: 'cmd-1', action: 'BROWSER_STATUS', payload: {} });
    const fail1 = await noAuth.next();
    expect(fail1.type).toBe('auth_fail');
    expect(forwarded).toHaveLength(0);

    const badAuth = await openPipe(pipePath);
    sessions.push(badAuth);
    badAuth.send({ type: 'auth', token: 'wrong-token', client: 'mcp' });
    const fail2 = await badAuth.next();
    expect(fail2.type).toBe('auth_fail');
    expect(forwarded).toHaveLength(0);
  });

  it('enforces controller action allowlist and forwards valid actions after auth', async () => {
    const { pipePath, forwarded } = await setup();
    const session = await openPipe(pipePath);
    sessions.push(session);

    session.send({ type: 'auth', token: 'test-secret-token', client: 'mcp' });
    const authed = await session.next();
    expect(authed.type).toBe('auth:ok');

    session.send({ id: 'bad-action', action: 'EVIL_ACTION', payload: { x: 1 } });
    const rejected = await session.next();
    expect(rejected.id).toBe('bad-action');
    expect(rejected.success).toBe(false);
    expect(String(rejected.error)).toContain('not allowed');
    expect(forwarded).toHaveLength(0);

    session.send({ id: 'good-action', action: 'BROWSER_STATUS', payload: {} });
    const okResp = await session.next();
    expect(okResp.id).toBe('good-action');
    expect(okResp.success).toBe(true);
    expect(okResp.result).toEqual({ connected: true, transport: 'pipe-test' });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].action).toBe('BROWSER_STATUS');
  });

  it('validates UPDATE_MISSION status values and keeps pipe alive across detach', async () => {
    const { server, pipePath } = await setup();
    server.detachNativeExtension({
      isOpen: () => false,
      send: () => false,
      close: () => {},
    });

    const session = await openPipe(pipePath);
    sessions.push(session);
    session.send({ type: 'auth', token: 'test-secret-token', client: 'mcp' });
    expect((await session.next()).type).toBe('auth:ok');

    session.send({ id: 'm-1', action: 'UPDATE_MISSION', payload: { missionId: 'missing', status: 'hacked' } });
    const notFound = await session.next();
    expect(notFound.success).toBe(false);
  });
});

describe('CommandRouter allowlist & interactions', () => {
  it('allows newer CDP/WebMCP/workflow actions and rejects unknown actions before dispatch', async () => {
    for (const action of [
      'AXTREE',
      'WEBMCP_DISCOVER',
      'WEBMCP_CALL',
      'EXTRACT_STRUCTURED',
      'CAPTURE_API',
      'WAIT_IDLE',
      'OS_SAVE_DIALOG',
      'GET_MISSIONS',
      'UPDATE_MISSION',
      'EXECUTE_NATURAL_TASK',
    ]) {
      expect(ALLOWED_ACTIONS.has(action), `missing ${action}`).toBe(true);
    }

    const sendCommand = vi.fn(async () => ({ ok: true }));
    const fakeBridge = { isExtensionConnected: true, sendCommand };
    const router = new CommandRouter(fakeBridge as any);
    const rejected = await router.route('EVIL_ACTION', {});
    expect(rejected.success).toBe(false);
    expect(rejected.error).toMatch(/not allowed/i);
    expect(sendCommand).not.toHaveBeenCalled();

    const allowed = await router.route('EXECUTE_NATURAL_TASK', { prompt: 'test' });
    expect(allowed).toEqual({ success: true, data: { ok: true } });
    expect(sendCommand).toHaveBeenCalledWith('EXECUTE_NATURAL_TASK', { prompt: 'test' });
  });

  it('dispatches browser_double_click as DOUBLE_CLICK and forwards backendNodeId', async () => {
    const sendCommand = vi.fn(async () => ({ clicked: true }));
    const bridge = { sendCommand } as unknown as BridgeClient;

    await handleInteractionTool('browser_double_click', { selector: '#row-1' }, bridge);
    expect(sendCommand).toHaveBeenLastCalledWith('DOUBLE_CLICK', expect.objectContaining({ selector: '#row-1' }));

    await handleInteractionTool('browser_click', { backendNodeId: 42 }, bridge);
    expect(sendCommand).toHaveBeenLastCalledWith('CLICK', expect.objectContaining({ backendNodeId: 42 }));
  });
});

describe('Published MCP schemas expose new options', () => {
  const byName = (tools: Array<{ name: string }>, name: string) => tools.find((t) => t.name === name) as any;

  it('publishes backendNodeId, snapshot caps, inline screenshot, saveAs and scroll', () => {
    expect(byName(INTERACTION_TOOLS, 'browser_click').inputSchema.properties.backendNodeId).toBeTruthy();
    expect(byName(INTERACTION_TOOLS, 'browser_double_click').inputSchema.properties.backendNodeId).toBeTruthy();
    expect(byName(INTERACTION_TOOLS, 'browser_hover').inputSchema.properties.ref).toBeTruthy();
    expect(byName(INTERACTION_TOOLS, 'browser_type').inputSchema.properties.ref).toBeTruthy();
    expect(byName(INTERACTION_TOOLS, 'browser_fill').inputSchema.properties.ref).toBeTruthy();

    const snapshotProps = byName(BROWSER_TOOLS, 'browser_snapshot').inputSchema.properties;
    expect(snapshotProps.includeHidden).toBeTruthy();
    expect(snapshotProps.compact).toBeTruthy();
    expect(snapshotProps.maxElements).toBeTruthy();
    expect(byName(BROWSER_TOOLS, 'browser_screenshot').inputSchema.properties.inline).toBeTruthy();
    expect(byName(BROWSER_TOOLS, 'browser_axtree').inputSchema.properties.maxNodes).toBeTruthy();
    expect(byName(BROWSER_TOOLS, 'browser_webmcp_discover')).toBeTruthy();
    expect(byName(BROWSER_TOOLS, 'browser_webmcp_call')).toBeTruthy();
    expect(byName(BROWSER_TOOLS, 'browser_extract_structured')).toBeTruthy();
    expect(byName(BROWSER_TOOLS, 'browser_capture_api')).toBeTruthy();

    const runProps = byName(COMPOSITE_TOOLS, 'browser_run').inputSchema.properties;
    expect(runProps.steps.items.properties.saveAs).toBeTruthy();
    expect(runProps.steps.items.properties.action.enum).toContain('scroll');
    expect(runProps.steps.items.properties.action.enum).toContain('capture_api');
    expect(byName(COMPOSITE_TOOLS, 'browser_tools').inputSchema.properties.category).toBeTruthy();
  });
});

describe('Memory sanitization & safe save-dialog paths', () => {
  it('redacts secrets recursively in workflow steps and undo targets', () => {
    expect(sanitizeMemoryValue('note', 'mail me at dev@example.com')).toBe('mail me at [REDACTED]');
    expect(sanitizeMemoryValue('authToken', 'plain-value')).toBe('[REDACTED]');
    expect(
      sanitizeMemoryValue('steps', [
        { action: 'TYPE', payload: { selector: '#p', text: 'hunter2@example.com', password: 'p@ss' } },
      ])
    ).toEqual([
      {
        action: 'TYPE',
        payload: { selector: '#p', text: '[REDACTED]', password: '[REDACTED]' },
      },
    ]);

    const store = new MemoryStore(':memory:');
    try {
      store.saveWorkflow({
        name: 'secret-flow',
        queryPattern: 'login user@example.com from flow',
        domain: 'example.com',
        steps: [
          {
            action: 'TYPE',
            payload: { token: 'abc123', text: 'user@example.com' },
            durationMs: 10,
            timestamp: Date.now(),
          },
        ],
      });
      const saved = store.getWorkflow('secret-flow');
      expect(saved?.queryPattern).toContain('[REDACTED]');
      expect(JSON.stringify(saved?.steps)).not.toContain('user@example.com');
      expect(JSON.stringify(saved?.steps)).not.toContain('abc123');

      store.saveUndoSnapshot({
        id: 'undo-secret',
        domain: 'example.com',
        action: 'DELETE',
        target: { token: 'abc123', selector: '#ok', email: 'a@b.com' },
      });
      const snaps = store.getRecentUndoSnapshots('example.com');
      const serialized = JSON.stringify(snaps);
      expect(serialized).not.toContain('abc123');
      expect(serialized).not.toContain('a@b.com');
      expect(serialized).toContain('#ok');
    } finally {
      store.close();
    }
  });

  it('sanitizes Save As filenames and confines folders to Downloads/known roots', () => {
    expect(buildSaveAsTargetPath(undefined, '../../escape:name?.mp4')).toBe('escape_name_.mp4');
    const outside = buildSaveAsTargetPath(process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc', 'evil.bin');
    expect(outside).toBeTruthy();
    expect(outside).not.toContain('System32');
    expect(outside).not.toContain('/etc/');
    const downloads = buildSaveAsTargetPath(path.join('C:', 'Users', 'x', 'Downloads', 'nested'), 'ok.pdf');
    expect(path.basename(downloads!)).toBe('ok.pdf');
  });
});

describe('CLI & bridge source regressions', () => {
  const execSrc = fs.readFileSync(path.join(ROOT, 'scripts/drishti-exec.mjs'), 'utf8');
  const legacyCliSrc = fs.readFileSync(path.join(ROOT, 'scripts/browser-exec.mjs'), 'utf8');
  const setupSrc = fs.readFileSync(path.join(ROOT, 'scripts/setup-agent.mjs'), 'utf8');
  const bridgeIndexSrc = fs.readFileSync(path.join(ROOT, 'apps/local-bridge/src/index.ts'), 'utf8');
  const backgroundSrc = fs.readFileSync(path.join(ROOT, 'apps/chrome-extension/src/background/background.ts'), 'utf8');
  const cdpSrc = fs.readFileSync(path.join(ROOT, 'apps/chrome-extension/src/background/cdp-session.ts'), 'utf8');

  it('authenticates Named Pipe CLI calls and never logs token prefixes', () => {
    expect(execSrc).toContain("type: 'auth'");
    expect(execSrc).toContain('auth:ok');
    expect(execSrc).not.toContain('DEFAULT_TOKEN.slice(0, 8)');
    expect(execSrc).toContain('randomUUID');
    expect(execSrc).toContain('fs.mkdirSync(path.dirname(defaultPath), { recursive: true })');
    expect(execSrc).toContain("EXECUTE_NATURAL_TASK");
    expect(legacyCliSrc).not.toContain('Sudhir Browser AI');
    expect(legacyCliSrc).not.toContain('YOUR_64_CHARACTER_BRIDGE_TOKEN');
    expect(legacyCliSrc).not.toContain('DEFAULT_TOKEN.slice');
    expect(bridgeIndexSrc).not.toContain('AUTH_TOKEN.slice(-4)');
    expect(setupSrc).not.toContain("tokenPreview: `****${token.slice(-4)}`");
  });

  it('contains hardened background & CDP behaviors', () => {
    expect(backgroundSrc).toContain("case 'DOUBLE_CLICK':");
    expect(backgroundSrc).toContain("case 'EXECUTE_NATURAL_TASK':");
    expect(backgroundSrc).toContain('activeBlobNonces');
    expect(backgroundSrc).toContain("msg.type === 'DEV_TELEMETRY'");
    expect(backgroundSrc).toContain('persistTelemetryEntry');
    expect(backgroundSrc).toContain("case 'EXECUTE_WORKFLOW':");
    expect(backgroundSrc).toContain('WORKFLOW_TOOL_ACTION_MAP');
    expect(cdpSrc).toContain('isRetryableCdpMethod');
    expect(cdpSrc).toContain('RETRYABLE_CDP_METHODS');
  });
});
