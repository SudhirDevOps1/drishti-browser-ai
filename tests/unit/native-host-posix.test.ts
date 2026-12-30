import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPosixShellWrapper,
  getPosixHostDirs,
  installManifestsForDirs,
  removeManifestsForDirs,
} from '../../scripts/install-native-host.mjs';

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('POSIX native host installer helpers', () => {
  it('returns 4 browser NativeMessagingHosts dirs for darwin and linux', () => {
    const darwinDirs = getPosixHostDirs('darwin', '/Users/alice');
    const linuxDirs = getPosixHostDirs('linux', '/home/alice');
    expect(darwinDirs).toHaveLength(4);
    expect(linuxDirs).toHaveLength(4);
    expect(darwinDirs.some((d) => d.includes('Google') && d.includes('Chrome'))).toBe(true);
    expect(linuxDirs.some((d) => d.includes('google-chrome'))).toBe(true);
    expect(linuxDirs.some((d) => d.includes('Brave-Browser'))).toBe(true);
  });

  it('escapes spaces and quotes in the POSIX shell wrapper', () => {
    const sh = buildPosixShellWrapper('/opt/my "node"/bin/node', '/home/user/drishti app/index.js');
    expect(sh.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(sh).toContain('--native-host');
    expect(sh).toContain('\\"node\\"');
  });

  it('installs only for existing browser dirs unless installAll=true, then uninstalls cleanly', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'drishti-posix-test-'));
    tempRoots.push(root);
    const chromeDir = path.join(root, 'google-chrome', 'NativeMessagingHosts');
    const braveDir = path.join(root, 'Brave-Browser', 'NativeMessagingHosts');
    // Only Chrome parent dir exists initially
    fs.mkdirSync(path.dirname(chromeDir), { recursive: true });
    // Drop an unrelated file that uninstall must preserve
    const unrelated = path.join(chromeDir, 'other-extension.json');
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(unrelated, '{}', 'utf8');

    const manifestJson = JSON.stringify({ name: 'com.drishti.bridge' }, null, 2);

    const selective = installManifestsForDirs([chromeDir, braveDir], manifestJson, { installAll: false });
    expect(selective).toHaveLength(1);
    expect(fs.existsSync(path.join(chromeDir, 'com.drishti.bridge.json'))).toBe(true);
    expect(fs.existsSync(path.join(braveDir, 'com.drishti.bridge.json'))).toBe(false);

    const all = installManifestsForDirs([chromeDir, braveDir], manifestJson, { installAll: true });
    expect(all).toHaveLength(2);
    expect(fs.existsSync(path.join(braveDir, 'com.drishti.bridge.json'))).toBe(true);

    const removed = removeManifestsForDirs([chromeDir, braveDir]);
    expect(removed).toHaveLength(2);
    expect(fs.existsSync(path.join(chromeDir, 'com.drishti.bridge.json'))).toBe(false);
    expect(fs.existsSync(path.join(braveDir, 'com.drishti.bridge.json'))).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true);
  });
});
