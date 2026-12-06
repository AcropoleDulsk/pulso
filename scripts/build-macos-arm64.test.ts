// @vitest-environment node
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TARGET_TRIPLE,
  buildTauriArgs,
  hasSeaSupport,
  isRustVersionAtLeast,
  parseArgs,
  parseNodeSha256Sums,
  parseRustcVersion,
  resolveAppBundlePath,
  resolveCachedNodeSeaPath,
} from './build-macos-arm64.mjs';

describe('scripts/build-macos-arm64.mjs', () => {
  it('parses default and combined CLI flags', () => {
    expect(parseArgs([])).toEqual({
      help: false,
      dryRun: false,
      flavor: 'local',
      debug: false,
      dmg: false,
      open: false,
      skipSidecar: false,
      forceFetch: false,
      nodeSeaBin: null,
    });

    const parsed = parseArgs([
      '--flavor',
      'tor',
      '--debug',
      '--dmg',
      '--open',
      '--skip-sidecar',
      '--force-fetch',
      '--dry-run',
      '--node-sea-bin',
      '/tmp/custom-node',
    ]);
    expect(parsed).toEqual({
      help: false,
      dryRun: true,
      flavor: 'tor',
      debug: true,
      dmg: true,
      open: true,
      skipSidecar: true,
      forceFetch: true,
      nodeSeaBin: path.resolve(process.cwd(), '/tmp/custom-node'),
    });
  });

  it('rejects invalid flavors and unknown arguments', () => {
    expect(() => parseArgs(['--flavor', 'server'])).toThrow(/Invalid flavor/);
    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--node-sea-bin'])).toThrow(/Missing path/);
  });

  it('parses and compares rustc semver tuples numerically', () => {
    expect(parseRustcVersion('rustc 1.83.0 (90b35a623 2024-11-26)')).toEqual([1, 83, 0]);
    expect(parseRustcVersion('rustc 1.100.1 (20ddd0171 2026-11-25)')).toEqual([1, 100, 1]);
    expect(parseRustcVersion('unknown output')).toBeNull();

    expect(isRustVersionAtLeast([1, 83, 0])).toBe(false);
    expect(isRustVersionAtLeast([1, 92, 0])).toBe(true);
    expect(isRustVersionAtLeast([1, 100, 1])).toBe(true);
    expect(isRustVersionAtLeast(null)).toBe(false);
  });

  it('parses Node.js SHASUMS256.txt digests cleanly', () => {
    const sample = [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  node-v26.11.1-darwin-x64.tar.gz',
      'D916511B55965E91BE7A88E17F88D895B6793CEABA3E6C9B194AEFE51C2C65AC  node-v26.11.1-darwin-arm64.tar.gz',
      'not-a-valid-line',
    ].join('\n');

    expect(parseNodeSha256Sums(sample, 'node-v26.11.1-darwin-arm64.tar.gz')).toBe(
      'd916511b55965e91be7a88e17f88d895b6793ceaba3e6c9b194aefe51c2c65ac',
    );
    expect(parseNodeSha256Sums(sample, 'missing.tar.gz')).toBeNull();
  });

  it('detects SEA capability from Node config variables', () => {
    expect(hasSeaSupport({ single_executable_application: true })).toBe(true);
    expect(hasSeaSupport({ single_executable_application: false })).toBe(false);
    expect(hasSeaSupport(undefined)).toBe(false);

    const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'config');
    Object.defineProperty(process, 'config', {
      value: { variables: { single_executable_application: true } },
      configurable: true,
    });
    try {
      expect(hasSeaSupport()).toBe(true);
      expect(hasSeaSupport(undefined)).toBe(false);
      expect(hasSeaSupport(null as unknown as undefined)).toBe(false);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, 'config', originalDescriptor);
      }
    }
  });

  it('resolves bundle path, Tauri args, and cached Node SEA path', () => {
    expect(resolveAppBundlePath({ flavor: 'local', debug: false, cwd: '/repo' })).toBe(
      `/repo/src-tauri/target/${TARGET_TRIPLE}/release/bundle/macos/PULSO Local.app`,
    );
    expect(resolveAppBundlePath({ flavor: 'tor', debug: true, cwd: '/repo' })).toBe(
      `/repo/src-tauri/target/${TARGET_TRIPLE}/debug/bundle/macos/PULSO Tor.app`,
    );

    expect(buildTauriArgs({ flavor: 'local', debug: false })).toEqual([
      'build',
      '--config',
      'src-tauri/tauri.local.conf.json',
      '--target',
      TARGET_TRIPLE,
      '--features',
      'flavor-local',
      '--bundles',
      'app',
    ]);
    expect(buildTauriArgs({ flavor: 'tor', debug: true })).toEqual([
      'build',
      '--debug',
      '--config',
      'src-tauri/tauri.tor.conf.json',
      '--target',
      TARGET_TRIPLE,
      '--features',
      'flavor-tor',
      '--bundles',
      'app',
    ]);

    expect(resolveCachedNodeSeaPath('v26.11.1', os.tmpdir())).toBe(
      path.join(os.tmpdir(), 'pulso-node-sea-cache', 'node-v26.11.1-darwin-arm64', 'bin', 'node'),
    );
  });
});
