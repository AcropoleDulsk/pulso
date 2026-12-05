#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeFileSha256, extractTarGz, isDirectExecution } from './lib/cli-utils.mjs';
import { formatReleaseArtifactName } from './package-desktop.mjs';

export const TARGET_TRIPLE = 'aarch64-apple-darwin';
export const MIN_RUST_VERSION = [1, 92, 0];
export const CLOUDFLARED_TARGET = 'darwin-arm64';
export const TOR_TARGET = 'macos-aarch64';

/**
 * Parses CLI flags for the local macOS arm64 desktop build script.
 */
export function parseArgs(argv) {
  const opts = {
    help: false,
    dryRun: false,
    flavor: 'local',
    debug: false,
    dmg: false,
    open: false,
    skipSidecar: false,
    forceFetch: false,
    nodeSeaBin: process.env.PULSO_NODE_SEA_BIN?.trim() || null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--flavor') {
      const value = argv[++i];
      if (value !== 'local' && value !== 'tor') {
        throw new Error(`Invalid flavor '${value ?? ''}' (expected 'local' or 'tor')`);
      }
      opts.flavor = value;
    } else if (arg === '--debug') {
      opts.debug = true;
    } else if (arg === '--dmg') {
      opts.dmg = true;
    } else if (arg === '--open') {
      opts.open = true;
    } else if (arg === '--skip-sidecar') {
      opts.skipSidecar = true;
    } else if (arg === '--force-fetch') {
      opts.forceFetch = true;
    } else if (arg === '--node-sea-bin') {
      const value = argv[++i];
      if (!value) {
        throw new Error('Missing path after --node-sea-bin');
      }
      opts.nodeSeaBin = path.resolve(process.cwd(), value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export function printHelp() {
  console.log(`PULSO macOS arm64 Local Build Script (${TARGET_TRIPLE})

Usage:
  node scripts/build-macos-arm64.mjs [options]
  npm run build:mac-arm64 -- [options]

Options:
  --flavor <local|tor>     Desktop flavor to compile (default: local)
  --debug                  Use Cargo/Tauri debug profile for faster local builds
  --dmg                    Also package a compressed .dmg under dist-packages/
  --open                   Open the compiled .app bundle when finished
  --skip-sidecar           Reuse existing pulso-sidecar-${TARGET_TRIPLE} if present
  --force-fetch            Re-download cloudflared or Tor bundle even if already cached
  --node-sea-bin <path>    Explicit SEA-capable arm64 Node binary (or PULSO_NODE_SEA_BIN)
  --dry-run                Print the resolved build plan without executing commands
  -h, --help               Show this help message`);
}

/**
 * Extracts `[major, minor, patch]` from `rustc --version` output, or `null` if unparseable.
 */
export function parseRustcVersion(stdout) {
  const match = /\brustc\s+(\d+)\.(\d+)\.(\d+)\b/.exec(String(stdout));
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

/**
 * Compares two `[major, minor, patch]` tuples numerically.
 */
export function isRustVersionAtLeast(version, minVersion = MIN_RUST_VERSION) {
  if (!Array.isArray(version) || version.length < 3) return false;
  for (let i = 0; i < 3; i++) {
    if (version[i] > minVersion[i]) return true;
    if (version[i] < minVersion[i]) return false;
  }
  return true;
}

/**
 * Parses a Node.js `SHASUMS256.txt` document and returns the digest for `filename`.
 */
export function parseNodeSha256Sums(sumsText, filename) {
  if (!sumsText || !filename) return null;
  for (const rawLine of String(sumsText).split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(rawLine.trim());
    if (match && match[2] === filename) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/**
 * Returns true when the running Node.js binary was compiled with Single Executable Application support.
 */
export function hasSeaSupport(...args) {
  const configVars = args.length > 0 ? args[0] : process.config?.variables;
  return Boolean(configVars?.single_executable_application);
}

/**
 * Returns the cache path under `tmpDir` for an official `darwin-arm64` Node.js binary.
 */
export function resolveCachedNodeSeaPath(nodeVersion = process.version, tmpDir = os.tmpdir()) {
  const normalized = String(nodeVersion).trim().replace(/^v/i, '');
  return path.join(
    tmpDir,
    'pulso-node-sea-cache',
    `node-v${normalized}-darwin-arm64`,
    'bin',
    'node',
  );
}

/**
 * Resolves the compiled `.app` bundle path for the requested flavor and Cargo profile.
 */
export function resolveAppBundlePath({ flavor, debug = false, cwd = process.cwd() }) {
  const profile = debug ? 'debug' : 'release';
  const productName = flavor === 'tor' ? 'PULSO Tor.app' : 'PULSO Local.app';
  return path.join(cwd, 'src-tauri', 'target', TARGET_TRIPLE, profile, 'bundle', 'macos', productName);
}

/**
 * Builds the CLI arguments passed to Tauri CLI for compiling the `.app` bundle.
 */
export function buildTauriArgs({ flavor, debug = false }) {
  return [
    'build',
    ...(debug ? ['--debug'] : []),
    '--config',
    `src-tauri/tauri.${flavor}.conf.json`,
    '--target',
    TARGET_TRIPLE,
    '--features',
    `flavor-${flavor}`,
    '--bundles',
    'app',
  ];
}

function defaultCommandExists(binaryName) {
  try {
    execFileSync('which', [binaryName], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Selects the fastest available Tauri v2 CLI runner without mutating `package.json`.
 */
export function resolveTauriRunner(cwd = process.cwd(), commandExistsFn = defaultCommandExists) {
  const localTauri = path.join(cwd, 'node_modules', '.bin', 'tauri');
  if (existsSync(localTauri)) {
    return { command: localTauri, prefixArgs: [] };
  }
  if (commandExistsFn('cargo-tauri')) {
    return { command: 'cargo', prefixArgs: ['tauri'] };
  }
  return { command: 'npx', prefixArgs: ['--yes', '@tauri-apps/cli@2'] };
}

/**
 * Downloads, SHA-256-verifies, and caches an official `darwin-arm64` Node.js binary when
 * the local Node installation (such as Homebrew Node) has SEA disabled.
 */
export async function ensureOfficialNodeSeaBinary({
  nodeVersion = process.version,
  tmpDir = os.tmpdir(),
  fetchFn = globalThis.fetch,
  execFileSyncFn = execFileSync,
} = {}) {
  const normalized = String(nodeVersion).trim().replace(/^v/i, '');
  const versionTag = `v${normalized}`;
  const cachedBin = resolveCachedNodeSeaPath(versionTag, tmpDir);
  if (existsSync(cachedBin)) {
    return cachedBin;
  }

  const cacheRoot = path.join(tmpDir, 'pulso-node-sea-cache');
  const archiveName = `node-${versionTag}-darwin-arm64.tar.gz`;
  const sumsUrl = `https://nodejs.org/dist/${versionTag}/SHASUMS256.txt`;
  const archiveUrl = `https://nodejs.org/dist/${versionTag}/${archiveName}`;
  const archivePath = path.join(cacheRoot, archiveName);

  await mkdir(cacheRoot, { recursive: true });

  try {
    console.log(`Downloading official Node.js ${versionTag} (darwin-arm64) for SEA packaging...`);
    const sumsRes = await fetchFn(sumsUrl);
    if (!sumsRes.ok) {
      throw new Error(`Failed to fetch ${sumsUrl}: HTTP ${sumsRes.status} ${sumsRes.statusText}`);
    }
    const expectedSha = parseNodeSha256Sums(await sumsRes.text(), archiveName);
    if (!expectedSha) {
      throw new Error(`Could not find ${archiveName} checksum in ${sumsUrl}`);
    }

    const archiveRes = await fetchFn(archiveUrl);
    if (!archiveRes.ok) {
      throw new Error(`Failed to fetch ${archiveUrl}: HTTP ${archiveRes.status} ${archiveRes.statusText}`);
    }
    await writeFile(archivePath, Buffer.from(await archiveRes.arrayBuffer()));

    const actualSha = await computeFileSha256(archivePath);
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`);
    }

    extractTarGz(archivePath, cacheRoot, { platform: 'darwin', execFileSyncFn });
    if (!existsSync(cachedBin)) {
      throw new Error(`Extracted Node.js binary not found at ${cachedBin}`);
    }
    return cachedBin;
  } finally {
    await rm(archivePath, { force: true });
  }
}

function runStep(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function readPackageVersion(cwd) {
  const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  return String(pkg.version || '0.1.0').trim();
}

function checkRustToolchain(cwd) {
  let stdout = '';
  try {
    stdout = execFileSync('rustc', ['--version'], { cwd, encoding: 'utf8' });
  } catch (err) {
    throw new Error(`Rust compiler ('rustc') not found on PATH: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = parseRustcVersion(stdout);
  if (!parsed || !isRustVersionAtLeast(parsed, MIN_RUST_VERSION)) {
    throw new Error(
      `Rust >= ${MIN_RUST_VERSION.join('.')} is required to build Tauri v2 (found '${stdout.trim()}'). Run: rustup update stable`,
    );
  }
  return stdout.trim();
}

export async function runBuild(opts, cwd = process.cwd()) {
  if (!opts.dryRun && (process.platform !== 'darwin' || process.arch !== 'arm64')) {
    throw new Error(`This script targets macOS arm64 (${TARGET_TRIPLE}); current host is ${process.platform}/${process.arch}`);
  }

  const version = readPackageVersion(cwd);
  const appPath = resolveAppBundlePath({ flavor: opts.flavor, debug: opts.debug, cwd });
  const dmgPath = path.join(
    cwd,
    'dist-packages',
    formatReleaseArtifactName({ flavor: opts.flavor, version, targetTriple: TARGET_TRIPLE, ext: 'dmg' }),
  );
  const sidecarPath = path.join(cwd, 'src-tauri', 'binaries', `pulso-sidecar-${TARGET_TRIPLE}`);
  const externalDepPath =
    opts.flavor === 'tor'
      ? path.join(cwd, '.tor-bin', 'tor', 'tor')
      : path.join(cwd, '.cloudflared-bin', 'cloudflared');
  const needsFetch = opts.forceFetch || !existsSync(externalDepPath);
  const needsSidecar = !(opts.skipSidecar && existsSync(sidecarPath));
  const tauriRunner = resolveTauriRunner(cwd);
  const tauriArgs = buildTauriArgs({ flavor: opts.flavor, debug: opts.debug });
  const seaNodePlan = !needsSidecar
    ? `skip (reusing ${sidecarPath})`
    : hasSeaSupport()
      ? process.execPath
      : opts.nodeSeaBin ?? `${resolveCachedNodeSeaPath()} (auto-download if uncached)`;

  if (opts.dryRun) {
    console.log(`Flavor:         ${opts.flavor}`);
    console.log(`Version:        ${version}`);
    console.log(`Target triple:  ${TARGET_TRIPLE}`);
    console.log(`Cargo profile:  ${opts.debug ? 'debug' : 'release'}`);
    console.log(`External bin:   ${needsFetch ? `fetch (${externalDepPath})` : `cached (${externalDepPath})`}`);
    console.log(`Node SEA bin:   ${seaNodePlan}`);
    console.log(`Tauri command:  ${tauriRunner.command} ${[...tauriRunner.prefixArgs, ...tauriArgs].join(' ')}`);
    console.log(`App bundle:     ${appPath}`);
    console.log(`Create DMG:     ${opts.dmg ? dmgPath : 'no'}`);
    console.log(`Open app:       ${opts.open ? 'yes' : 'no'}`);
    return { appPath, dmgPath: opts.dmg ? dmgPath : null };
  }

  const rustcLabel = checkRustToolchain(cwd);
  console.log(`Using ${rustcLabel}`);

  if (needsFetch) {
    if (opts.flavor === 'tor') {
      runStep(process.execPath, ['scripts/fetch-tor-bundle.mjs', '--target', TOR_TARGET, '--require-pgp'], cwd);
    } else {
      runStep(process.execPath, ['scripts/fetch-cloudflared.mjs', '--target', CLOUDFLARED_TARGET], cwd);
    }
  } else {
    console.log(`Reusing cached external dependency at ${externalDepPath}`);
  }

  runStep('npm', ['run', 'build'], cwd);
  runStep('npm', ['run', 'build:desktop-ui'], cwd);

  if (needsSidecar) {
    const seaNode = hasSeaSupport()
      ? process.execPath
      : opts.nodeSeaBin || (await ensureOfficialNodeSeaBinary());
    runStep(seaNode, ['scripts/build-sidecar.mjs', '--target', TARGET_TRIPLE], cwd);
    execFileSync(sidecarPath, ['--help'], { cwd, stdio: 'ignore' });
  } else {
    console.log(`Skipping sidecar build; reusing ${sidecarPath}`);
  }

  runStep(
    process.execPath,
    ['scripts/package-desktop.mjs', '--flavor', opts.flavor, '--target', TARGET_TRIPLE, '--version', version],
    cwd,
  );

  runStep(tauriRunner.command, [...tauriRunner.prefixArgs, ...tauriArgs], cwd);

  runStep(
    process.execPath,
    ['scripts/package-desktop.mjs', '--flavor', opts.flavor, '--verify-app', appPath],
    cwd,
  );

  if (opts.dmg) {
    runStep(
      process.execPath,
      [
        'scripts/package-desktop.mjs',
        '--flavor',
        opts.flavor,
        '--target',
        TARGET_TRIPLE,
        '--version',
        version,
        '--create-dmg',
        appPath,
        '--out-dmg',
        dmgPath,
      ],
      cwd,
    );
    const dmgSha = await computeFileSha256(dmgPath);
    console.log(`DMG SHA-256: ${dmgSha}`);
  }

  if (opts.open) {
    runStep('open', [appPath], cwd);
  }

  const executablePath = path.join(appPath, 'Contents', 'MacOS', 'pulso-desktop');
  console.log('');
  console.log(`Build ready (${opts.flavor}, ${TARGET_TRIPLE}):`);
  console.log(`  App bundle:  ${appPath}`);
  console.log(`  Executable:  ${executablePath}`);
  if (opts.dmg) {
    console.log(`  DMG package: ${dmgPath}`);
  }
  console.log(`  Launch:      open "${appPath}"`);

  return { appPath, dmgPath: opts.dmg ? dmgPath : null };
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return;
  }
  await runBuild(opts);
}

if (isDirectExecution(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
