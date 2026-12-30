#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_NAME = 'com.drishti.bridge';
const HOST_DIR = path.join(ROOT, 'apps', 'local-bridge', 'native-host');
const MANIFEST_PATH = path.join(HOST_DIR, `${HOST_NAME}.json`);
const CMD_PATH = path.join(HOST_DIR, 'drishti-native-host.cmd');
const SH_PATH = path.join(HOST_DIR, 'drishti-native-host.sh');
const BRIDGE_ENTRY = path.join(ROOT, 'apps', 'local-bridge', 'dist', 'index.js');
const EXT_MANIFEST_PATH = path.join(ROOT, 'apps', 'chrome-extension', 'public', 'manifest.json');

const WINDOWS_REG_KEYS = [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
];

export function getPosixHostDirs(platform = process.platform, homeDir = os.homedir()) {
  if (platform === 'darwin') {
    const base = path.join(homeDir, 'Library', 'Application Support');
    return [
      path.join(base, 'Google', 'Chrome', 'NativeMessagingHosts'),
      path.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(base, 'Microsoft Edge', 'NativeMessagingHosts'),
      path.join(base, 'Chromium', 'NativeMessagingHosts'),
    ];
  }
  if (platform === 'linux') {
    const base = path.join(homeDir, '.config');
    return [
      path.join(base, 'google-chrome', 'NativeMessagingHosts'),
      path.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(base, 'microsoft-edge', 'NativeMessagingHosts'),
      path.join(base, 'chromium', 'NativeMessagingHosts'),
    ];
  }
  return [];
}

export function buildPosixShellWrapper(nodeExecPath, bridgeEntry) {
  const escapedNode = String(nodeExecPath).replace(/"/g, '\\"');
  const escapedEntry = String(bridgeEntry).replace(/"/g, '\\"');
  return `#!/usr/bin/env bash\nexec "${escapedNode}" "${escapedEntry}" --native-host\n`;
}

export function installManifestsForDirs(dirs, manifestJson, { installAll = false, hostName = HOST_NAME } = {}) {
  const written = [];
  for (const dir of dirs) {
    const parentDir = path.dirname(dir);
    if (!installAll && !fs.existsSync(parentDir)) continue;
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${hostName}.json`);
    fs.writeFileSync(target, manifestJson, 'utf8');
    written.push(target);
  }
  return written;
}

export function removeManifestsForDirs(dirs, { hostName = HOST_NAME } = {}) {
  const removed = [];
  for (const dir of dirs) {
    const target = path.join(dir, `${hostName}.json`);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
      removed.push(target);
    }
  }
  return removed;
}

function computeExtensionIdFromKey(base64Key) {
  const der = Buffer.from(base64Key, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    const b = hash[i];
    id += String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15));
  }
  return id;
}

function uninstall() {
  if (process.platform === 'win32') {
    for (const key of WINDOWS_REG_KEYS) {
      try {
        execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
        console.log(`[NativeHost] Removed registry key: ${key}`);
      } catch {
        // Key may not exist
      }
    }
  } else {
    for (const target of removeManifestsForDirs(getPosixHostDirs())) {
      console.log(`[NativeHost] Removed manifest: ${target}`);
    }
  }
  if (fs.existsSync(HOST_DIR)) {
    fs.rmSync(HOST_DIR, { recursive: true, force: true });
    console.log(`[NativeHost] Removed ${HOST_DIR}`);
  }
  console.log('[NativeHost] Uninstall complete.');
}

function install() {
  if (!fs.existsSync(EXT_MANIFEST_PATH)) {
    throw new Error(`Extension manifest not found: ${EXT_MANIFEST_PATH}`);
  }
  const extManifest = JSON.parse(fs.readFileSync(EXT_MANIFEST_PATH, 'utf8'));
  if (!extManifest.key) {
    throw new Error('apps/chrome-extension/public/manifest.json is missing deterministic "key"');
  }
  const extId = computeExtensionIdFromKey(extManifest.key);
  const installAll = process.argv.includes('--all');

  fs.mkdirSync(HOST_DIR, { recursive: true });

  if (process.platform === 'win32') {
    const cmdContent = `@echo off\r\n"${process.execPath}" "${BRIDGE_ENTRY}" --native-host\r\n`;
    fs.writeFileSync(CMD_PATH, cmdContent, 'utf8');
  } else {
    fs.writeFileSync(SH_PATH, buildPosixShellWrapper(process.execPath, BRIDGE_ENTRY), 'utf8');
    fs.chmodSync(SH_PATH, 0o755);
  }

  const nativeManifest = {
    name: HOST_NAME,
    description: 'Drishti Browser AI Native Messaging Host',
    path: process.platform === 'win32' ? CMD_PATH : SH_PATH,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extId}/`],
  };
  const manifestJson = JSON.stringify(nativeManifest, null, 2) + '\n';
  fs.writeFileSync(MANIFEST_PATH, manifestJson, 'utf8');

  if (process.platform === 'win32') {
    for (const key of WINDOWS_REG_KEYS) {
      execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', MANIFEST_PATH, '/f'], {
        stdio: 'ignore',
      });
      console.log(`[NativeHost] Registered: ${key}`);
    }
  } else {
    const written = installManifestsForDirs(getPosixHostDirs(), manifestJson, { installAll });
    for (const target of written) {
      console.log(`[NativeHost] Installed POSIX manifest: ${target}`);
    }
    if (written.length === 0) {
      console.log(
        `[NativeHost] No browser config directories found. Re-run with --all to create them, or copy ${MANIFEST_PATH}.`
      );
    }
  }

  console.log(`[NativeHost] Installed ${HOST_NAME} for Extension ID: ${extId}`);
  console.log(`[NativeHost] Manifest: ${MANIFEST_PATH}`);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  if (process.argv.includes('--uninstall')) {
    uninstall();
  } else {
    install();
  }
}
