// End-to-end offline, cold-cache-safe production packaging verification strictly inside TMPDIR.
// Builds the real `packages/console` application inside an isolated TMPDIR workspace (reusing
// already-installed workspace devDeps without touching the repo tree or npm registry manifests),
// packs BOTH `separate` and `bundled` beta release modes via `scripts/pack-beta.ts`, and verifies:
// 1) Clean cold-cache production install of `separate` (`team` + `teamcli-console` tarballs):
//    both `team` (primary) and `team1` (alias) bins, `layout: "separate"`, browser assets,
//    JSON APIs, disabled-by-default vaults, origin check, SSE, and zero devDeps.
// 2) Clean cold-cache production install of `bundled` (`team` tarball ONLY, no `teamcli-console`
//    dependency): local bundled console + notices, both `team` and `team1` bins, `layout: "bundled"`,
//    browser assets, JSON APIs, disabled-by-default vaults, origin check, and SSE.
// 3) Clean cold-cache standalone install of `teamcli-console` alone (zero `team` or `yaml` deps)
//    against a safe fixture CLI with configured remote teams and vaults.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_ONLY_CONSOLE_DEPS, checkConsolePackage } from './check-console-package.ts';
import { createDeterministicTgz, packBeta, type PackBetaResult, type TarFileInput } from './pack-beta.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close();
        reject(new Error('failed to allocate free loopback port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
  });
}

function runChecked(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const out = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
  if (out.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${out.status}):\n${out.stdout}\n${out.stderr}`);
  }
  return `${out.stdout ?? ''}`;
}

/** Packs an already-installed local `node_modules/<pkg>` directory into a deterministic `.tgz` for cold-cache installs. */
export function packInstalledDepTgz(pkgDir: string, outPath: string): string {
  if (!existsSync(join(pkgDir, 'package.json'))) {
    throw new Error(`missing installed dependency at ${pkgDir} (run bun install --frozen-lockfile first)`);
  }
  const entries: TarFileInput[] = [];
  const walk = (absDir: string, relDir: string): void => {
    for (const name of readdirSync(absDir).sort()) {
      if (name === '.DS_Store') continue;
      const abs = join(absDir, name);
      const st = lstatSync(abs);
      const rel = relDir === '' ? name : `${relDir}/${name}`;
      if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) {
        entries.push({ path: `package/${rel}`, data: readFileSync(abs), mode: (st.mode & 0o111) !== 0 ? 0o755 : 0o644 });
      }
    }
  };
  walk(pkgDir, '');
  writeFileSync(outPath, createDeterministicTgz(entries));
  return outPath;
}

function findInstalledDep(repoRoot: string, dep: string): string {
  const candidates = [
    join(repoRoot, 'packages', 'console', 'node_modules', dep),
    join(repoRoot, 'node_modules', dep),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json'))) return realpathSync(dir);
  }
  throw new Error(`dependency "${dep}" is not installed under ${repoRoot}/node_modules`);
}

export interface RealBetaPacksResult {
  scratchDir: string;
  workspaceDir: string;
  emptyCacheDir: string;
  bunOnlyBinDir: string;
  yamlTgzPath: string;
  version: string;
  separate: PackBetaResult;
  bundled: PackBetaResult;
  cleanup(): void;
}

/**
 * Copies the repo sources into an isolated TMPDIR workspace, builds `packages/console` using
 * already-installed build devDeps (zero npm manifest lookups, zero repo mutations), and packs
 * BOTH `separate` and `bundled` release tarballs via `packBeta()`.
 */
export async function createRealBetaPacks(repoRoot = REPO_ROOT): Promise<RealBetaPacksResult> {
  const guard = checkConsolePackage(repoRoot);
  if (guard.errors.length > 0) {
    throw new Error(`packaging guard failed:\n${guard.errors.join('\n')}`);
  }

  const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), 'team-beta-pack-')));
  const workspaceDir = join(scratchDir, 'workspace');
  const consoleDir = join(workspaceDir, 'packages', 'console');
  mkdirSync(join(consoleDir, 'scripts'), { recursive: true });
  mkdirSync(join(consoleDir, 'node_modules'), { recursive: true });

  for (const file of ['package.json', 'LICENSE', 'README.md', '.gitignore', 'bun.lock', 'release-mode.txt']) {
    cpSync(join(repoRoot, file), join(workspaceDir, file));
  }
  cpSync(join(repoRoot, 'src'), join(workspaceDir, 'src'), { recursive: true });

  const srcConsoleDir = join(repoRoot, 'packages', 'console');
  for (const file of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']) {
    cpSync(join(srcConsoleDir, file), join(consoleDir, file));
  }
  cpSync(join(srcConsoleDir, 'scripts', 'build.ts'), join(consoleDir, 'scripts', 'build.ts'));
  cpSync(join(srcConsoleDir, 'src'), join(consoleDir, 'src'), { recursive: true });

  // Symlink ONLY the four declared console build-only devDeps from the workspace install so
  // building inside TMPDIR needs zero network and zero cached npm manifests.
  for (const dep of BUILD_ONLY_CONSOLE_DEPS) {
    symlinkSync(findInstalledDep(repoRoot, dep), join(consoleDir, 'node_modules', dep), 'dir');
  }

  // Bun labels source files relative to the build process's cwd. Run the same
  // command as the package build so those labels never include the fixture path.
  runChecked(process.execPath, ['scripts/build.ts'], consoleDir);

  const separateOutDir = join(scratchDir, 'out-separate');
  const bundledOutDir = join(scratchDir, 'out-bundled');
  const emptyCacheDir = join(scratchDir, 'empty-bun-cache');
  const bunOnlyBinDir = join(scratchDir, 'bun-only-bin');
  for (const dir of [separateOutDir, bundledOutDir, emptyCacheDir, bunOnlyBinDir]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(process.execPath, join(bunOnlyBinDir, 'bun'));

  const separate = packBeta({ mode: 'separate', outDir: separateOutDir, repoRoot: workspaceDir });
  const bundled = packBeta({ mode: 'bundled', outDir: bundledOutDir, repoRoot: workspaceDir });

  const yamlTgzPath = packInstalledDepTgz(findInstalledDep(repoRoot, 'yaml'), join(scratchDir, 'yaml.tgz'));

  return {
    scratchDir,
    workspaceDir,
    emptyCacheDir,
    bunOnlyBinDir,
    yamlTgzPath,
    version: separate.version,
    separate,
    bundled,
    cleanup: () => rmSync(scratchDir, { recursive: true, force: true }),
  };
}

/** Creates an isolated, safe fixture CLI wrapper script inside TMPDIR (never touches live homes). */
export function writeSafeFixtureCli(binPath: string, options: { localMachine?: string; remoteTeam?: string } = {}): void {
  const localMachine = options.localMachine ?? 'local';
  const remoteTeam = options.remoteTeam ?? 'remote-demo';
  const script = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const cmd = args[0] ?? '';

if (cmd === 'help' || args.includes('--help')) {
  console.log('team <command>\\n  status   daemon   events   inbox   usage   log   send   model   console');
  process.exit(0);
}

if (cmd === 'status') {
  if (args[1] === '--all') {
    console.log(JSON.stringify([{
      seat: 'lead',
      team: 'demo',
      machine: ${JSON.stringify(localMachine)},
      project: 'acme',
      projectOrchestrator: 'demo',
      state: 'idle',
      since: 1767225600000,
      reason: null,
      role: 'lead',
      model: 'claude-opus-5-5',
      modelLab: 'anthropic',
      cli: 'claude',
      recipe: 'claude',
      waiting: 0,
      folder: '/workspace/acme/demo',
    }]));
    process.exit(0);
  }
  if (args[1] === '@' + ${JSON.stringify(remoteTeam)}) {
    console.log(JSON.stringify([{
      seat: 'worker',
      team: ${JSON.stringify(remoteTeam)},
      machine: 'remote',
      project: 'acme',
      projectOrchestrator: 'demo',
      state: 'idle',
      since: 1767225605000,
      reason: null,
      role: 'builder',
      model: 'gpt-6.3-astra',
      modelLab: 'openai',
      cli: 'codex',
      recipe: 'astra',
      waiting: 0,
      folder: '/workspace/acme/remote-demo',
    }]));
    process.exit(0);
  }
  console.log('[]');
  process.exit(0);
}

if (cmd === 'usage') {
  console.log(JSON.stringify([{
    account: 'account-1',
    labs: ['acme/claude'],
    windows: [{ window: 'seven_day', used: 0.15, resetsAt: '2026-12-31T20:00:00.000Z', pace: 0.3, fullAt: null, at: '2026-12-28T15:00:00.000Z' }],
    wall: null,
    tokens: [{ day: '2026-12-28', tokens: 1200 }],
  }]));
  process.exit(0);
}

if (cmd === 'inbox') {
  console.log(JSON.stringify([]));
  process.exit(0);
}

if (cmd === 'events') {
  const row = { id: 1, at: '2026-12-28T16:00:00.000Z', type: 'seat.state', team: 'demo', seat: 'lead', data: { from: 'starting', to: 'idle' } };
  process.stdout.write(JSON.stringify(row) + '\\n');
  if (args.includes('-f')) {
    const keep = setInterval(() => {}, 60_000);
    process.on('SIGTERM', () => { clearInterval(keep); process.exit(0); });
    process.on('SIGINT', () => { clearInterval(keep); process.exit(0); });
  } else {
    process.exit(0);
  }
} else {
  console.error('unsupported fixture command: ' + args.join(' '));
  process.exit(1);
}
`;
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
}

export interface ConsoleProbeResult {
  stdout: string;
  html: string;
  js: string;
  css: string;
  status: { seats: Array<{ seat: string; team: string; machine: string }>; warnings: unknown[] };
  vaults: { vaults: string[] };
  attention: { remoteAlarmsNote: string; items: unknown[] };
  inbox: { teams: unknown[]; warnings: unknown[] };
  usage: unknown[];
  sseContentType: string;
  sseSample: string;
  badOriginStatus: number;
  exitCode: number | null;
}

async function readSseSample(url: string, timeoutMs = 5_000): Promise<{ contentType: string; sample: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`SSE ${url} returned ${res.status}`);
    const contentType = res.headers.get('content-type') ?? '';
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sample = '';
    while (sample.length < 4096) {
      const { value, done } = await reader.read();
      if (done) break;
      sample += decoder.decode(value, { stream: true });
      if (sample.includes(': connected') && sample.includes('event: feed')) break;
    }
    ctrl.abort();
    try { await reader.cancel(); } catch { /* closed */ }
    return { contentType, sample };
  } finally {
    clearTimeout(timer);
  }
}

export async function startAndProbeRealConsole(options: {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  port: number;
}): Promise<ConsoleProbeResult> {
  const child = spawn(options.cmd, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const exited = new Promise<number | null>((resolveExit) => {
    child.once('exit', (code) => resolveExit(code));
  });

  const baseUrl = `http://127.0.0.1:${options.port}`;
  try {
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`console exited prematurely (${child.exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
      }
      try {
        const res = await fetch(`${baseUrl}/`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // still starting
      }
      await Bun.sleep(40);
    }
    if (!ready) {
      throw new Error(`timed out waiting for ${baseUrl}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    }

    const [htmlRes, jsRes, cssRes, statusRes, vaultsRes, attentionRes, inboxRes, usageRes, badOriginRes, sse] =
      await Promise.all([
        fetch(`${baseUrl}/`),
        fetch(`${baseUrl}/app.js`),
        fetch(`${baseUrl}/app.css`),
        fetch(`${baseUrl}/api/status`),
        fetch(`${baseUrl}/api/vaults`),
        fetch(`${baseUrl}/api/attention`),
        fetch(`${baseUrl}/api/inbox`),
        fetch(`${baseUrl}/api/usage`),
        fetch(`${baseUrl}/api/status`, { headers: { Origin: 'http://evil.example' } }),
        readSseSample(`${baseUrl}/api/live`),
      ]);

    if (!htmlRes.ok || !jsRes.ok || !cssRes.ok || !statusRes.ok || !vaultsRes.ok || !attentionRes.ok || !inboxRes.ok || !usageRes.ok) {
      throw new Error(
        `console probe failed: /=${htmlRes.status} /app.js=${jsRes.status} /app.css=${cssRes.status}`
        + ` /api/status=${statusRes.status} /api/vaults=${vaultsRes.status}`
        + ` /api/attention=${attentionRes.status} /api/inbox=${inboxRes.status} /api/usage=${usageRes.status}`,
      );
    }

    const [html, js, css, status, vaults, attention, inbox, usage] = await Promise.all([
      htmlRes.text(),
      jsRes.text(),
      cssRes.text(),
      statusRes.json() as Promise<ConsoleProbeResult['status']>,
      vaultsRes.json() as Promise<ConsoleProbeResult['vaults']>,
      attentionRes.json() as Promise<ConsoleProbeResult['attention']>,
      inboxRes.json() as Promise<ConsoleProbeResult['inbox']>,
      usageRes.json() as Promise<ConsoleProbeResult['usage']>,
    ]);

    child.kill('SIGTERM');
    const exitCode = await Promise.race([
      exited,
      Bun.sleep(5_000).then(() => {
        child.kill('SIGKILL');
        return null;
      }),
    ]);
    return {
      stdout,
      html,
      js,
      css,
      status,
      vaults,
      attention,
      inbox,
      usage,
      sseContentType: sse.contentType,
      sseSample: sse.sample,
      badOriginStatus: badOriginRes.status,
      exitCode,
    };
  } catch (error) {
    child.kill('SIGKILL');
    await exited;
    throw error;
  }
}

async function verifyInstalledTeamLayout(options: {
  label: 'separate' | 'bundled';
  installDir: string;
  packs: RealBetaPacksResult;
  elsewhere: string;
  poisonedBin: string;
  daemonsToStop: Array<{ bin: string; env: Record<string, string | undefined> }>;
}): Promise<void> {
  const { label, installDir, packs, elsewhere, poisonedBin, daemonsToStop } = options;
  const teamBin = join(installDir, 'node_modules', '.bin', 'team');
  const team1Bin = join(installDir, 'node_modules', '.bin', 'team1');
  if (!existsSync(teamBin) || !existsSync(team1Bin)) {
    throw new Error(`${label}: missing installed bin team/team1 in ${installDir}/node_modules/.bin`);
  }

  for (const dep of [...BUILD_ONLY_CONSOLE_DEPS, 'typescript']) {
    if (existsSync(join(installDir, 'node_modules', dep))) {
      throw new Error(`${label}: build-only devDependency "${dep}" leaked into production install`);
    }
  }
  if (!existsSync(join(installDir, 'node_modules', 'yaml'))) {
    throw new Error(`${label}: runtime dependency "yaml" missing from production install`);
  }
  if (label === 'separate') {
    if (!existsSync(join(installDir, 'node_modules', 'teamcli-console', 'dist', 'server.js'))) {
      throw new Error('separate: missing node_modules/teamcli-console/dist/server.js');
    }
  } else {
    if (existsSync(join(installDir, 'node_modules', 'teamcli-console'))) {
      throw new Error('bundled: node_modules/teamcli-console must not be installed');
    }
    if (!existsSync(join(installDir, 'node_modules', 'team', 'THIRD_PARTY_NOTICES.md'))) {
      throw new Error('bundled: missing THIRD_PARTY_NOTICES.md inside team package');
    }
    if (!existsSync(join(installDir, 'node_modules', 'team', 'console', 'dist', 'server.js'))) {
      throw new Error('bundled: missing package-local console/dist/server.js inside team package');
    }
  }

  const fixtureRoot = join(packs.scratchDir, `fixture-${label}`);
  const fixtureHome = join(fixtureRoot, 'home');
  const fixtureTeamHome = join(fixtureRoot, 'team-home');
  const fixtureTalkyHome = join(fixtureRoot, 'talky-home');
  const fixtureProject = join(fixtureRoot, 'demo-project');
  for (const dir of [fixtureHome, fixtureTeamHome, fixtureTalkyHome, fixtureProject]) {
    mkdirSync(dir, { recursive: true });
  }

  const fixtureEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: fixtureHome,
    TEAM_HOME: fixtureTeamHome,
    TALKYAI_HOME: fixtureTalkyHome,
    TEAM_MACHINE: 'local',
    PATH: `${poisonedBin}:${packs.bunOnlyBinDir}:/usr/bin:/bin`,
    CONSOLE_REMOTE_TEAMS: undefined,
    CONSOLE_VAULTS_ROOT: undefined,
  };

  for (const bin of [teamBin, team1Bin]) {
    const version = runChecked(bin, ['--version'], elsewhere, fixtureEnv).trim();
    if (version !== packs.version) {
      throw new Error(`${label}: ${bin} --version returned ${version}, expected ${packs.version}`);
    }
  }

  runChecked(teamBin, ['init', 'demo', '--entity', 'acme'], fixtureProject, fixtureEnv);
  daemonsToStop.push({ bin: teamBin, env: fixtureEnv });

  // Verify alias `team1` works cleanly for non-console commands and help.
  const aliasHelp = runChecked(team1Bin, ['console', '--help'], elsewhere, fixtureEnv);
  if (!aliasHelp.includes('team console') || !aliasHelp.includes('team1')) {
    throw new Error(`${label}: team1 alias help did not mention primary team console and team1 alias`);
  }
  const aliasStatus = JSON.parse(runChecked(team1Bin, ['status', '--all', '--json'], elsewhere, fixtureEnv)) as Array<{
    team: string;
    seat: string;
  }>;
  if (!aliasStatus.some((s) => s.team === 'demo' && s.seat === 'lead')) {
    throw new Error(`${label}: team1 alias status did not return fixture demo lead seat`);
  }

  const port = await freePort();
  const res = await startAndProbeRealConsole({
    cmd: teamBin,
    args: ['console', '--json'],
    cwd: elsewhere,
    env: { ...fixtureEnv, PORT: String(port) },
    port,
  });
  if (!res.html.includes('TeamCLI 1.0 console') || res.js.length < 100_000 || res.css.length < 100_000) {
    throw new Error(`${label}: unexpected console assets: html=${res.html.length} js=${res.js.length} css=${res.css.length}`);
  }
  if (!res.status.seats.some((s) => s.team === 'demo' && s.seat === 'lead')) {
    throw new Error(`${label}: expected fixture demo lead seat in /api/status, got ${JSON.stringify(res.status)}`);
  }
  if (res.vaults.vaults.length !== 0) {
    throw new Error(`${label}: vaults must be disabled by default, got ${JSON.stringify(res.vaults)}`);
  }
  if (!res.sseContentType.includes('text/event-stream') || !res.sseSample.includes('events:local')) {
    throw new Error(`${label}: unexpected SSE response: type=${res.sseContentType} sample=${res.sseSample.slice(0, 200)}`);
  }
  if (res.badOriginStatus !== 403 || res.exitCode !== 0) {
    throw new Error(`${label}: origin/exit check failed: badOrigin=${res.badOriginStatus} exitCode=${String(res.exitCode)}`);
  }
  const startup = JSON.parse(res.stdout.trim()) as {
    ok: boolean;
    hostname: string;
    port: number;
    version: string;
    layout: string;
    cliName: string;
  };
  if (
    !startup.ok
    || startup.hostname !== '127.0.0.1'
    || startup.port !== port
    || startup.version !== packs.version
    || startup.layout !== label
    || startup.cliName !== 'team'
  ) {
    throw new Error(`${label}: unexpected console startup JSON: ${JSON.stringify(startup)}`);
  }
}

export async function runFullPackedVerification(repoRoot = REPO_ROOT): Promise<void> {
  const packs = await createRealBetaPacks(repoRoot);
  const daemonsToStop: Array<{ bin: string; env: Record<string, string | undefined> }> = [];
  try {
    const sepTeam = packs.separate.artifacts.find((a) => a.name === 'team')!;
    const sepConsole = packs.separate.artifacts.find((a) => a.name === 'teamcli-console')!;
    const bunTeam = packs.bundled.artifacts.find((a) => a.name === 'team')!;

    if (packs.separate.artifacts.length !== 2 || !sepTeam || !sepConsole) {
      throw new Error('separate pack must emit both team and teamcli-console tarballs');
    }
    if (packs.bundled.artifacts.length !== 1 || !bunTeam) {
      throw new Error('bundled pack must emit team tarball only');
    }

    const elsewhere = join(packs.scratchDir, 'elsewhere');
    const poisonedBin = join(packs.scratchDir, 'poison-bin');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(poisonedBin, { recursive: true });
    for (const name of ['team', 'team1'] as const) {
      writeFileSync(join(poisonedBin, name), '#!/bin/sh\necho POISONED >&2\nexit 99\n', { mode: 0o755 });
    }

    const coldInstallEnv = { ...process.env, BUN_INSTALL_CACHE_DIR: packs.emptyCacheDir };

    // 1. Clean cold-cache production install of `separate` release tarballs.
    const sepInstallDir = join(packs.scratchDir, 'install-separate');
    mkdirSync(sepInstallDir, { recursive: true });
    writeFileSync(join(sepInstallDir, 'package.json'), `${JSON.stringify({
      name: 'verify-separate',
      private: true,
      dependencies: { team: `file:${sepTeam.path}` },
      overrides: {
        'teamcli-console': `file:${sepConsole.path}`,
        yaml: `file:${packs.yamlTgzPath}`,
      },
    }, null, 2)}\n`);
    runChecked(process.execPath, ['install', '--offline', '--production', '--ignore-scripts'], sepInstallDir, coldInstallEnv);
    await verifyInstalledTeamLayout({
      label: 'separate',
      installDir: sepInstallDir,
      packs,
      elsewhere,
      poisonedBin,
      daemonsToStop,
    });

    // 2. Clean cold-cache production install of `bundled` release tarball (no `teamcli-console`).
    const bunInstallDir = join(packs.scratchDir, 'install-bundled');
    mkdirSync(bunInstallDir, { recursive: true });
    writeFileSync(join(bunInstallDir, 'package.json'), `${JSON.stringify({
      name: 'verify-bundled',
      private: true,
      dependencies: { team: `file:${bunTeam.path}` },
      overrides: {
        yaml: `file:${packs.yamlTgzPath}`,
      },
    }, null, 2)}\n`);
    runChecked(process.execPath, ['install', '--offline', '--production', '--ignore-scripts'], bunInstallDir, coldInstallEnv);
    await verifyInstalledTeamLayout({
      label: 'bundled',
      installDir: bunInstallDir,
      packs,
      elsewhere,
      poisonedBin,
      daemonsToStop,
    });

    // 3. Clean cold-cache standalone install of `teamcli-console` tarball alone (zero `team` or `yaml` deps).
    const standaloneDir = join(packs.scratchDir, 'install-standalone');
    mkdirSync(standaloneDir, { recursive: true });
    writeFileSync(join(standaloneDir, 'package.json'), `${JSON.stringify({
      name: 'verify-standalone',
      private: true,
      dependencies: { 'teamcli-console': `file:${sepConsole.path}` },
    }, null, 2)}\n`);
    runChecked(process.execPath, ['install', '--offline', '--production', '--ignore-scripts'], standaloneDir, coldInstallEnv);

    if (existsSync(join(standaloneDir, 'node_modules', 'team')) || existsSync(join(standaloneDir, 'node_modules', 'teamcli'))) {
      throw new Error('standalone teamcli-console install unexpectedly pulled team/teamcli');
    }
    const standaloneBin = join(standaloneDir, 'node_modules', '.bin', 'teamcli-console');
    if (!existsSync(standaloneBin)) throw new Error('missing standalone executable node_modules/.bin/teamcli-console');

    const fixtureCli = join(packs.scratchDir, 'safe-fixture-cli');
    writeSafeFixtureCli(fixtureCli, { localMachine: 'local', remoteTeam: 'remote-demo' });
    const vaultsRoot = join(packs.scratchDir, 'vaults');
    mkdirSync(join(vaultsRoot, 'notes'), { recursive: true });
    writeFileSync(join(vaultsRoot, 'notes', 'index.md'), '# Notes\nHello from synthetic vault.\n');

    const port = await freePort();
    const res = await startAndProbeRealConsole({
      cmd: standaloneBin,
      args: ['--port', String(port), '--cli', fixtureCli],
      cwd: elsewhere,
      env: {
        ...process.env,
        PATH: `${packs.bunOnlyBinDir}:/usr/bin:/bin`,
        CONSOLE_REMOTE_TEAMS: 'remote-demo',
        CONSOLE_VAULTS_ROOT: vaultsRoot,
      },
      port,
    });
    if (!res.status.seats.some((s) => s.team === 'demo') || !res.status.seats.some((s) => s.team === 'remote-demo')) {
      throw new Error(`standalone console missing fixture local/remote seats: ${JSON.stringify(res.status)}`);
    }
    if (res.vaults.vaults.join(',') !== 'notes') {
      throw new Error(`standalone console expected configured vault "notes", got ${JSON.stringify(res.vaults)}`);
    }
    if (!res.sseContentType.includes('text/event-stream') || !res.sseSample.includes('events:@remote-demo')) {
      throw new Error(`standalone SSE missing remote feed status: ${res.sseSample.slice(0, 200)}`);
    }
    if (res.exitCode !== 0) {
      throw new Error(`standalone console exit failed: ${String(res.exitCode)}`);
    }
  } finally {
    for (const daemon of daemonsToStop) {
      spawnSync(daemon.bin, ['daemon', 'stop'], {
        env: daemon.env,
        encoding: 'utf8',
        timeout: 10_000,
      });
    }
    packs.cleanup();
  }
}

if (import.meta.main) {
  await runFullPackedVerification();
  console.log(
    'ok: real offline cold-cache build, separate & bundled beta installs, standalone console install, browser assets, API, and SSE verified',
  );
}
