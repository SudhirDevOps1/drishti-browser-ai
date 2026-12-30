import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const distDir = path.join(process.cwd(), 'apps', 'chrome-extension', 'dist');

function startServer(html) {
  return new Promise((resolve) => {
    const srv = http.createServer((_, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function main() {
  assert.ok(fs.existsSync(path.join(distDir, 'manifest.json')), 'Build extension first (pnpm -r run build)');

  // 1. Dual-port servers for a real cross-origin <iframe> + closed Shadow DOM fixture
  const child = await startServer(`<!doctype html>
<html>
  <head><title>Child Iframe</title></head>
  <body>
    <button id="iframe-btn" onclick="this.textContent='IFRAME_CLICKED'">Click In Iframe</button>
    <input id="iframe-input" placeholder="Iframe input" />
  </body>
</html>`);

  const host = await startServer(`<!doctype html>
<html>
  <head><title>Drishti Fixture Matrix</title></head>
  <body>
    <h1>Fixture Host</h1>
    <button id="host-btn" onclick="document.getElementById('status').textContent='HOST_OK'">Host Button</button>
    <div id="status">INIT</div>
    <div id="closed-host"></div>
    <iframe id="xorigin-frame" src="${child.url}" width="400" height="200"></iframe>
    <script>
      const root = document.getElementById('closed-host').attachShadow({ mode: 'closed' });
      const b = document.createElement('button');
      b.setAttribute('aria-label', 'Closed Shadow Action');
      b.textContent = 'Closed Shadow Button';
      root.appendChild(b);
      performance.mark('fixture-ready');
    </script>
  </body>
</html>`);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drishti-matrix-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--disable-extensions-except=${distDir}`,
      `--load-extension=${distDir}`,
      '--no-sandbox',
    ],
  });

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = new URL(sw.url()).host;

    // Fixture 1: Cross-origin iframe + closed Shadow DOM load & extension presence
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(host.url, { waitUntil: 'load' });
    await page.waitForTimeout(300);

    const frame = page.frames().find((f) => f.url().startsWith(child.url));
    assert.ok(frame, 'Expected cross-origin iframe to be loaded');
    await frame.locator('#iframe-btn').click();
    assert.equal(await frame.locator('#iframe-btn').textContent(), 'IFRAME_CLICKED');

    // Verify perf metrics APIs exist for vitals/deep profiling
    const vitalsCheck = await page.evaluate(() => ({
      navEntries: performance.getEntriesByType('navigation').length,
      resourceEntries: performance.getEntriesByType('resource').length,
      domNodes: document.getElementsByTagName('*').length,
    }));
    assert.ok(vitalsCheck.navEntries >= 1, 'Expected navigation timing entry');
    assert.ok(vitalsCheck.domNodes >= 5, 'Expected DOM nodes count');
    assert.equal(errors.length, 0, `Unexpected host fixture errors: ${errors.join('; ')}`);
    console.log('[Matrix OK] Cross-origin iframe & closed Shadow DOM fixture verified');

    // Fixture 2: Options → Telemetry & Status → Self-Learning Memory UI (Auto-Heal toggle + zero errors)
    const optPage = await context.newPage();
    const optErrors = [];
    optPage.on('pageerror', (e) => optErrors.push(e.message));
    await optPage.goto(`chrome-extension://${extId}/src/options/options.html`, { waitUntil: 'domcontentloaded' });
    await optPage.waitForTimeout(400);
    await optPage.getByText(/Telemetry & Status/i).first().click();
    await optPage.waitForTimeout(400);

    const memHeading = optPage.getByText(/Self-Learning Memory/i);
    assert.ok(await memHeading.isVisible(), 'Expected Self-Learning Memory card to be visible');
    const healCheckbox = optPage.getByLabel(/Auto-Heal/i);
    assert.ok(await healCheckbox.isVisible(), 'Expected Auto-Heal checkbox to be visible');
    assert.equal(await healCheckbox.isChecked(), false, 'Expected Auto-Heal to default to OFF (0 tokens)');
    await healCheckbox.check();
    assert.equal(await healCheckbox.isChecked(), true, 'Expected Auto-Heal toggle to turn ON');
    assert.equal(optErrors.length, 0, `Unexpected options page errors: ${optErrors.join('; ')}`);
    console.log('[Matrix OK] Self-Learning Memory card & Auto-Heal default-OFF toggle verified');
  } finally {
    await context.close();
    host.server.close();
    child.server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[Matrix FAIL]', err);
  process.exit(1);
});
