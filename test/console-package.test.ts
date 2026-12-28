// Offline packaging, version-guard, local-only console CLI, cold-cache separate & bundled installs,
// browser assets, SSE, and standalone `teamcli-console` tests strictly inside TMPDIR.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConsolePackage } from '../packages/console/scripts/build.ts';
import {
  parsePort, parseRemoteTeamsEnv, parseStandaloneArgs, resolveStandaloneCli, resolveVaultsRootEnv,
} from '../packages/console/src/runtime.ts';
import { checkConsolePackage, MIN_BUN_ENGINE, readReleaseMode, RELEASE_MODES } from '../scripts/check-console-package.ts';
import {
  createRealBetaPacks, freePort, startAndProbeRealConsole, writeSafeFixtureCli,
} from '../scripts/verify-console-pack.ts';
import { activeConsoleCliName, invokingCliArgv, parseConsolePort, resolveConsolePackage } from '../src/commands/console.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

describe('workspace manifests and version-match guard', () => {
  test('verifies publishable root team and packages/console invariants and clean tracked git tree', () => {
    const result = checkConsolePackage(REPO_ROOT);
    expect(result.errors).toEqual([]);
    expect(result.version).toBe('1.0.0-beta.1');
    expect(RELEASE_MODES).toContain(result.releaseMode!);
    expect(RELEASE_MODES).toContain(readReleaseMode(REPO_ROOT));
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { engines?: { bun?: string } };
    const consolePkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'console', 'package.json'), 'utf8')) as { engines?: { bun?: string } };
    expect(rootPkg.engines?.bun).toBe(MIN_BUN_ENGINE);
    expect(consolePkg.engines?.bun).toBe(MIN_BUN_ENGINE);

    // Ignored local builds under packages/console/dist/ may exist (e.g. CI builds before running tests),
    // but generated outputs must never be tracked in git.
    if (existsSync(join(REPO_ROOT, '.git'))) {
      const tracked = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', 'packages/console/dist'], { encoding: 'utf8' });
      expect(tracked.status).toBe(0);
      expect(tracked.stdout.trim()).toBe('');
    }
  });

  test('fails guard on version drift, private root, bad bin order, non-exact dep, cyclic dep, bad allowlist, or invalid release-mode', () => {
    const copy = tempDir('t1-guard-');
    for (const f of ['package.json', 'LICENSE', 'README.md', '.gitignore', 'bun.lock', 'release-mode.txt']) {
      cpSync(join(REPO_ROOT, f), join(copy, f));
    }
    mkdirSync(join(copy, 'packages', 'console'), { recursive: true });
    for (const f of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']) {
      cpSync(join(REPO_ROOT, 'packages', 'console', f), join(copy, 'packages', 'console', f));
    }
    expect(checkConsolePackage(copy, { checkGitTree: false }).errors).toEqual([]);

    const consolePkgPath = join(copy, 'packages', 'console', 'package.json');
    const origConsole = JSON.parse(readFileSync(consolePkgPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(consolePkgPath, JSON.stringify({ ...origConsole, version: '9.9.9' }, null, 2));
    expect(checkConsolePackage(copy, { checkGitTree: false, checkLockfile: false }).errors)
      .toEqual(expect.arrayContaining([expect.stringContaining('version mismatch')]));

    writeFileSync(consolePkgPath, JSON.stringify({
      ...origConsole,
      dependencies: { team: origConsole.version, material: '3.23.16' },
      files: [...(origConsole.files as string[]), 'src/'],
    }, null, 2));
    const errs = checkConsolePackage(copy, { checkGitTree: false, checkLockfile: false }).errors;
    expect(errs.some((e) => e.includes('zero runtime dependencies'))).toBe(true);
    expect(errs.some((e) => e.includes('cyclic dependency') && e.includes('"team"'))).toBe(true);
    expect(errs.some((e) => e.includes('must not ship "src/"'))).toBe(true);
    writeFileSync(consolePkgPath, JSON.stringify(origConsole, null, 2));

    const rootPkgPath = join(copy, 'package.json');
    const origRoot = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(rootPkgPath, JSON.stringify({
      ...origRoot,
      private: true,
      bin: { team1: 'src/main.ts', team: 'src/main.ts' },
      files: ['src', 'LICENSE', 'README.md', 'scripts'],
      dependencies: { ...(origRoot.dependencies as Record<string, string>), 'teamcli-console': 'workspace:*' },
    }, null, 2));
    const rootErrs = checkConsolePackage(copy, { checkGitTree: false, checkLockfile: false }).errors;
    expect(rootErrs.some((e) => e.includes('must be publishable'))).toBe(true);
    expect(rootErrs.some((e) => e.includes('must list "team" first'))).toBe(true);
    expect(rootErrs.some((e) => e.includes('must not ship "scripts"'))).toBe(true);
    expect(rootErrs.some((e) => e.includes('must be exact semver'))).toBe(true);
    writeFileSync(rootPkgPath, JSON.stringify(origRoot, null, 2));

    writeFileSync(join(copy, 'release-mode.txt'), 'invalid\n');
    expect(checkConsolePackage(copy, { checkGitTree: false, checkLockfile: false }).errors)
      .toEqual(expect.arrayContaining([expect.stringContaining('invalid release-mode.txt')]));
    for (const mode of RELEASE_MODES) {
      writeFileSync(join(copy, 'release-mode.txt'), `${mode}\n`);
      const checked = checkConsolePackage(copy, { checkGitTree: false, checkLockfile: false });
      expect(checked.errors).toEqual([]);
      expect(checked.releaseMode).toBe(mode);
    }
  });

  test('fails usefully when build script runs against a directory missing source files', async () => {
    const dir = tempDir('t1-empty-build-');
    cpSync(join(REPO_ROOT, 'packages', 'console', 'package.json'), join(dir, 'package.json'));
    await expect(buildConsolePackage({ packageDir: dir, outDir: join(dir, 'dist') }))
      .rejects.toThrow('missing source file(s)');
  });
});

describe('console CLI helpers and standalone runtime parsers', () => {
  test('validates ports, refuses --from, defaults env config cleanly without internal defaults, and derives active CLI name', () => {
    expect(parseConsolePort(undefined)).toBe(4401);
    expect(parseConsolePort('4512')).toBe(4512);
    expect(() => parseConsolePort('0')).toThrow('invalid port');
    expect(() => parseConsolePort('70000')).toThrow('invalid port');
    expect(() => parseConsolePort('4401abc')).toThrow('invalid port');

    expect(parsePort(undefined)).toBe(4401);
    expect(() => parsePort('bad')).toThrow('invalid port');
    expect(parseRemoteTeamsEnv(undefined)).toEqual([]);
    expect(parseRemoteTeamsEnv('')).toEqual([]);
    expect(parseRemoteTeamsEnv('alpha, @beta, alpha')).toEqual(['alpha', 'beta']);
    expect(() => parseRemoteTeamsEnv('bad team!')).toThrow('invalid CONSOLE_REMOTE_TEAMS');
    expect(resolveVaultsRootEnv(undefined)).toBeNull();
    expect(resolveVaultsRootEnv('')).toBeNull();
    expect(() => resolveVaultsRootEnv('relative/vaults')).toThrow('must be an absolute path');
    expect(resolveVaultsRootEnv('/tmp/example-vaults')).toBe(resolve('/tmp/example-vaults'));

    expect(() => parseStandaloneArgs(['--from', 'remote@host'])).toThrow('cannot be started with --from');
    expect(() => parseStandaloneArgs(['--from=remote@host'])).toThrow('cannot be started with --from');
    expect(parseStandaloneArgs(['--port', '4499', '--cli', '/bin/echo'])).toEqual({
      help: false, version: false, json: false, port: 4499, cli: '/bin/echo',
    });

    expect(activeConsoleCliName({ team: 'src/main.ts', team1: 'src/main.ts' }, '/path/to/main.ts')).toBe('team');
    expect(activeConsoleCliName({ team: 'src/main.ts', team1: 'src/main.ts' }, '/usr/local/bin/team')).toBe('team');
    expect(activeConsoleCliName({ team: 'src/main.ts', team1: 'src/main.ts' }, '/usr/local/bin/team1')).toBe('team1');
    expect(activeConsoleCliName({ team1: 'src/main.ts' }, '/path/to/main.ts')).toBe('team1');
    expect(invokingCliArgv('/abs/src/main.ts', '/usr/local/bin/bun')).toEqual(['/usr/local/bin/bun', '/abs/src/main.ts']);
  });

  test('resolves both separate and bundled layouts, and fails usefully on missing build or version drift in isolated TMPDIR fixtures', () => {
    const rootDir = tempDir('t1-missing-build-');
    const pkgDir = join(rootDir, 'console-pkg');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ name: 'team', version: '1.0.0-beta.1' }));
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'teamcli-console', version: '1.0.0-beta.1' }));

    expect(() => resolveConsolePackage({
      rootPkgPath: join(rootDir, 'package.json'),
      consolePkgPath: join(pkgDir, 'package.json'),
    })).toThrow('console assets are not built');

    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'teamcli-console', version: '2.0.0' }));
    expect(() => resolveConsolePackage({
      rootPkgPath: join(rootDir, 'package.json'),
      consolePkgPath: join(pkgDir, 'package.json'),
    })).toThrow('version mismatch');

    // Bundled layout resolves package-local `<root>/console/` and enforces THIRD_PARTY_NOTICES.md.
    const bundledRoot = tempDir('t1-bundled-layout-');
    mkdirSync(join(bundledRoot, 'console', 'dist', 'client'), { recursive: true });
    writeFileSync(join(bundledRoot, 'package.json'), JSON.stringify({ name: 'team', version: '1.0.0-beta.1' }));
    writeFileSync(join(bundledRoot, 'console', 'package.json'), JSON.stringify({ name: 'teamcli-console', version: '1.0.0-beta.1' }));
    writeFileSync(join(bundledRoot, 'console', 'dist', 'server.js'), 'export function startConsole() {}\n');
    writeFileSync(join(bundledRoot, 'console', 'dist', 'client', 'index.html'), '<!doctype html>\n');
    writeFileSync(join(bundledRoot, 'console', 'dist', 'client', 'app.js'), 'console.log(1);\n');
    writeFileSync(join(bundledRoot, 'console', 'dist', 'manifest.json'), JSON.stringify({
      name: 'teamcli-console',
      version: '1.0.0-beta.1',
      server: 'dist/server.js',
      bin: 'dist/bin.js',
      clientDir: 'dist/client',
      assets: ['index.html', 'app.js'],
    }));
    expect(() => resolveConsolePackage({ rootPkgPath: join(bundledRoot, 'package.json') }))
      .toThrow('THIRD_PARTY_NOTICES.md');
    writeFileSync(join(bundledRoot, 'THIRD_PARTY_NOTICES.md'), '# Notices\n');
    const resolvedBundled = resolveConsolePackage({ rootPkgPath: join(bundledRoot, 'package.json') });
    expect(resolvedBundled.layout).toBe('bundled');
    expect(resolvedBundled.version).toBe('1.0.0-beta.1');
    expect(resolvedBundled.serverPath).toBe(join(bundledRoot, 'console', 'dist', 'server.js'));

    const helpRun = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'main.ts'), 'help'], { encoding: 'utf8' });
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toContain('console');

    const consoleHelp = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'main.ts'), 'console', '--help'], { encoding: 'utf8' });
    expect(consoleHelp.status).toBe(0);
    expect(consoleHelp.stdout).toContain('team console');
    expect(consoleHelp.stdout).toContain('team1');
    expect(consoleHelp.stdout).toContain('127.0.0.1');
    expect(consoleHelp.stdout).toContain('4401');

    const fromRefused = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'main.ts'), '--from', 'user@other', 'console'], { encoding: 'utf8' });
    expect(fromRefused.status).toBe(1);
    expect(fromRefused.stderr).toContain('console is local-only and cannot be started with --from');

    // Test unbuilt CLI error strictly on an isolated unbuilt fixture in TMPDIR (never invokes
    // REPO_ROOT/src/main.ts console directly, since CI builds packages/console/dist before running tests).
    const unbuiltFixture = tempDir('t1-unbuilt-cli-');
    cpSync(join(REPO_ROOT, 'src'), join(unbuiltFixture, 'src'), { recursive: true });
    cpSync(join(REPO_ROOT, 'package.json'), join(unbuiltFixture, 'package.json'));
    mkdirSync(join(unbuiltFixture, 'node_modules', 'teamcli-console'), { recursive: true });
    symlinkSync(realpathSync(join(REPO_ROOT, 'node_modules', 'yaml')), join(unbuiltFixture, 'node_modules', 'yaml'), 'dir');
    cpSync(
      join(REPO_ROOT, 'packages', 'console', 'package.json'),
      join(unbuiltFixture, 'node_modules', 'teamcli-console', 'package.json'),
    );
    const unbuiltHome = tempDir('t1-unbuilt-home-');
    const unbuiltRun = spawnSync(process.execPath, [join(unbuiltFixture, 'src', 'main.ts'), 'console', '--port', '4498'], {
      cwd: unbuiltFixture,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: unbuiltHome,
        TEAM_HOME: join(unbuiltHome, 'team-home'),
        TALKYAI_HOME: join(unbuiltHome, 'talky-home'),
      },
    });
    expect(unbuiltRun.status).toBe(1);
    expect(unbuiltRun.stderr).toContain('console assets are not built');
    expect(unbuiltRun.stderr).toContain('bun run build:console');
  });
});

describe('real cold-cache separate & bundled installs and standalone teamcli-console', () => {
  test('packs real tarballs, installs cleanly with empty Bun cache, serves browser assets, API, and SSE without modifying repo dist state', async () => {
    const repoDistExistedBefore = existsSync(join(REPO_ROOT, 'packages', 'console', 'dist'));
    const packs = await createRealBetaPacks(REPO_ROOT);
    cleanup.push(packs.scratchDir);
    const daemonsToStop: Array<{ bin: string; env: Record<string, string | undefined> }> = [];

    try {
      const sepTeam = packs.separate.artifacts.find((a) => a.name === 'team')!;
      const sepConsole = packs.separate.artifacts.find((a) => a.name === 'teamcli-console')!;
      const bunTeam = packs.bundled.artifacts.find((a) => a.name === 'team')!;

      // 1. Strict separate console tarball allowlist.
      expect(sepConsole.entries).toEqual([
        'package/LICENSE',
        'package/README.md',
        'package/THIRD_PARTY_NOTICES.md',
        'package/dist/bin.js',
        'package/dist/client/app.css',
        'package/dist/client/app.js',
        'package/dist/client/index.html',
        'package/dist/manifest.json',
        'package/dist/server.js',
        'package/package.json',
      ]);

      const coldInstallEnv = { ...process.env, BUN_INSTALL_CACHE_DIR: packs.emptyCacheDir };
      const elsewhere = join(packs.scratchDir, 'elsewhere');
      const poisonedBin = join(packs.scratchDir, 'poisoned-bin');
      mkdirSync(elsewhere, { recursive: true });
      mkdirSync(poisonedBin, { recursive: true });
      for (const name of ['team', 'team1'] as const) {
        writeFileSync(join(poisonedBin, name), '#!/bin/sh\necho WRONG_PATH_BINARY >&2\nexit 99\n', { mode: 0o755 });
      }

      // 2. Clean cold-cache production install of `separate` release tarballs.
      const sepInstallDir = join(packs.scratchDir, 'prod-separate');
      mkdirSync(sepInstallDir, { recursive: true });
      writeFileSync(join(sepInstallDir, 'package.json'), `${JSON.stringify({
        name: 'prod-separate',
        private: true,
        dependencies: { team: `file:${sepTeam.path}` },
        overrides: {
          'teamcli-console': `file:${sepConsole.path}`,
          yaml: `file:${packs.yamlTgzPath}`,
        },
      }, null, 2)}\n`);

      const installSep = spawnSync(process.execPath, ['install', '--offline', '--production', '--ignore-scripts'], {
        cwd: sepInstallDir, env: coldInstallEnv, encoding: 'utf8',
      });
      expect(installSep.status).toBe(0);

      for (const dep of ['material', 'vlist', 'marked', 'highlight.js', 'typescript']) {
        expect(existsSync(join(sepInstallDir, 'node_modules', dep))).toBe(false);
      }
      expect(existsSync(join(sepInstallDir, 'node_modules', 'yaml'))).toBe(true);
      expect(existsSync(join(sepInstallDir, 'node_modules', 'teamcli-console', 'dist', 'server.js'))).toBe(true);
      const binStat = statSync(join(sepInstallDir, 'node_modules', 'teamcli-console', 'dist', 'bin.js'));
      expect((binStat.mode & 0o111) !== 0).toBe(true);

      const sepTeamBin = join(sepInstallDir, 'node_modules', '.bin', 'team');
      const sepTeam1Bin = join(sepInstallDir, 'node_modules', '.bin', 'team1');
      expect(existsSync(sepTeamBin)).toBe(true);
      expect(existsSync(sepTeam1Bin)).toBe(true);

      // Isolated safe fixture CLI home (separate TEAM_HOME + TALKYAI_HOME in TMPDIR) + poisoned PATH + unrelated cwd.
      const fixtureHome = join(packs.scratchDir, 'fake-home');
      const fixtureTeamHome = join(packs.scratchDir, 'team-home');
      const fixtureTalkyHome = join(packs.scratchDir, 'talky-home');
      const fixtureProject = join(packs.scratchDir, 'demo-project');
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
      const initRun = spawnSync(sepTeamBin, ['init', 'demo', '--entity', 'acme'], {
        cwd: fixtureProject, env: fixtureEnv, encoding: 'utf8',
      });
      expect(initRun.status).toBe(0);
      daemonsToStop.push({ bin: sepTeamBin, env: fixtureEnv });

      const port1 = await freePort();
      const res1 = await startAndProbeRealConsole({
        cmd: sepTeamBin,
        args: ['console', '--json'],
        cwd: elsewhere,
        env: { ...fixtureEnv, PORT: String(port1) },
        port: port1,
      });
      expect(res1.exitCode).toBe(0);
      expect(res1.html).toContain('TeamCLI 1.0 console');
      expect(res1.js.length).toBeGreaterThan(100_000);
      expect(res1.css.length).toBeGreaterThan(100_000);
      expect(res1.status.seats.some((s) => s.team === 'demo' && s.seat === 'lead')).toBe(true);
      expect(res1.vaults).toEqual({ vaults: [] });
      expect(res1.attention.remoteAlarmsNote).toContain('local machine');
      expect(res1.sseContentType).toContain('text/event-stream');
      expect(res1.sseSample).toContain(': connected');
      expect(res1.sseSample).toContain('events:local');
      expect(res1.badOriginStatus).toBe(403);

      const startupJson = JSON.parse(res1.stdout.trim()) as {
        ok: boolean; hostname: string; port: number; version: string; layout: string; cliName: string; cli: string[];
      };
      expect(startupJson).toMatchObject({
        ok: true,
        hostname: '127.0.0.1',
        port: port1,
        version: packs.version,
        layout: 'separate',
        cliName: 'team',
      });

      // Both primary `team` and alias `team1` work cleanly for other commands.
      const prodHelp = spawnSync(sepTeam1Bin, ['help'], { cwd: elsewhere, env: fixtureEnv, encoding: 'utf8' });
      expect(prodHelp.status).toBe(0);
      expect(prodHelp.stdout).toContain('console');

      // 3. Clean cold-cache production install of `bundled` release tarball (no `teamcli-console`).
      const bunInstallDir = join(packs.scratchDir, 'prod-bundled');
      mkdirSync(bunInstallDir, { recursive: true });
      writeFileSync(join(bunInstallDir, 'package.json'), `${JSON.stringify({
        name: 'prod-bundled',
        private: true,
        dependencies: { team: `file:${bunTeam.path}` },
        overrides: { yaml: `file:${packs.yamlTgzPath}` },
      }, null, 2)}\n`);

      const installBun = spawnSync(process.execPath, ['install', '--offline', '--production', '--ignore-scripts'], {
        cwd: bunInstallDir, env: coldInstallEnv, encoding: 'utf8',
      });
      expect(installBun.status).toBe(0);
      expect(existsSync(join(bunInstallDir, 'node_modules', 'teamcli-console'))).toBe(false);
      expect(existsSync(join(bunInstallDir, 'node_modules', 'team', 'THIRD_PARTY_NOTICES.md'))).toBe(true);
      expect(existsSync(join(bunInstallDir, 'node_modules', 'team', 'console', 'dist', 'server.js'))).toBe(true);

      const bunTeamBin = join(bunInstallDir, 'node_modules', '.bin', 'team');
      const bunTeam1Bin = join(bunInstallDir, 'node_modules', '.bin', 'team1');
      expect(existsSync(bunTeamBin)).toBe(true);
      expect(existsSync(bunTeam1Bin)).toBe(true);

      const portBun = await freePort();
      const resBun = await startAndProbeRealConsole({
        cmd: bunTeam1Bin,
        args: ['console', '--json'],
        cwd: elsewhere,
        env: { ...fixtureEnv, PORT: String(portBun) },
        port: portBun,
      });
      expect(resBun.exitCode).toBe(0);
      expect(resBun.html).toContain('TeamCLI 1.0 console');
      expect(resBun.status.seats.some((s) => s.team === 'demo' && s.seat === 'lead')).toBe(true);
      expect(resBun.vaults).toEqual({ vaults: [] });
      expect(resBun.badOriginStatus).toBe(403);
      expect(JSON.parse(resBun.stdout.trim())).toMatchObject({
        ok: true,
        hostname: '127.0.0.1',
        port: portBun,
        version: packs.version,
        layout: 'bundled',
        cliName: 'team',
      });

      // 4. Standalone install of `teamcli-console` tarball alone (no `team` or `yaml` dependency).
      const standaloneDir = join(packs.scratchDir, 'standalone-only');
      mkdirSync(standaloneDir, { recursive: true });
      writeFileSync(join(standaloneDir, 'package.json'), `${JSON.stringify({
        name: 'standalone-consumer',
        private: true,
        dependencies: { 'teamcli-console': `file:${sepConsole.path}` },
      }, null, 2)}\n`);

      const installStandalone = spawnSync(process.execPath, ['install', '--offline', '--production', '--ignore-scripts'], {
        cwd: standaloneDir, env: coldInstallEnv, encoding: 'utf8',
      });
      expect(installStandalone.status).toBe(0);
      expect(existsSync(join(standaloneDir, 'node_modules', 'team'))).toBe(false);
      expect(existsSync(join(standaloneDir, 'node_modules', 'teamcli'))).toBe(false);
      expect(existsSync(join(standaloneDir, 'node_modules', 'material'))).toBe(false);

      const standaloneBin = join(standaloneDir, 'node_modules', '.bin', 'teamcli-console');
      expect(existsSync(standaloneBin)).toBe(true);

      const verRun = spawnSync(standaloneBin, ['--version'], { cwd: elsewhere, encoding: 'utf8' });
      expect(verRun.status).toBe(0);
      expect(verRun.stdout.trim()).toBe(packs.version);

      const standaloneFromRefused = spawnSync(standaloneBin, ['--from', 'other@host'], { cwd: elsewhere, encoding: 'utf8' });
      expect(standaloneFromRefused.status).toBe(1);
      expect(standaloneFromRefused.stderr).toContain('cannot be started with --from');

      const noCliPort = await freePort();
      const noCli = spawnSync(standaloneBin, ['--port', String(noCliPort)], {
        cwd: elsewhere,
        encoding: 'utf8',
        env: { HOME: packs.scratchDir, PATH: `${packs.bunOnlyBinDir}:/usr/bin:/bin` },
      });
      expect(noCli.status).toBe(1);
      expect(noCli.stderr).toContain('no compatible TeamCLI 1.0 binary found');

      // Reject incompatible legacy `team` binary on PATH and invalid explicit overrides.
      const legacyBin = join(packs.scratchDir, 'legacy-bin');
      mkdirSync(legacyBin, { recursive: true });
      writeFileSync(join(legacyBin, 'team'), '#!/bin/sh\necho "legacy 0.5 drops"\n', { mode: 0o755 });
      expect(() => resolveStandaloneCli({
        env: { PATH: `${legacyBin}:${packs.bunOnlyBinDir}:/usr/bin:/bin` },
      })).toThrow('Found incompatible executable(s): team');
      expect(() => resolveStandaloneCli({
        cli: join(packs.scratchDir, 'missing-cli'),
        env: { PATH: `${packs.bunOnlyBinDir}:/usr/bin:/bin` },
      })).toThrow('does not exist');

      // Standalone works with (a) explicit TEAMCLI_BIN + configured remote teams & vault and (b) compatible `team` on PATH.
      const compatBin = join(packs.scratchDir, 'compat-bin');
      mkdirSync(compatBin, { recursive: true });
      const fixtureCli = join(compatBin, 'team');
      writeSafeFixtureCli(fixtureCli, { localMachine: 'local', remoteTeam: 'remote-demo' });

      const vaultsDir = join(packs.scratchDir, 'vaults');
      mkdirSync(join(vaultsDir, 'notes'), { recursive: true });
      writeFileSync(join(vaultsDir, 'notes', 'index.md'), '# Notes\nHello synthetic vault.\n');

      const port2 = await freePort();
      const standaloneEnvRes = await startAndProbeRealConsole({
        cmd: standaloneBin,
        args: ['--port', String(port2), '--json'],
        cwd: elsewhere,
        env: {
          ...process.env,
          PATH: `${packs.bunOnlyBinDir}:/usr/bin:/bin`,
          TEAMCLI_BIN: fixtureCli,
          CONSOLE_REMOTE_TEAMS: 'remote-demo',
          CONSOLE_VAULTS_ROOT: vaultsDir,
        },
        port: port2,
      });
      expect(standaloneEnvRes.exitCode).toBe(0);
      expect(standaloneEnvRes.status.seats.some((s) => s.team === 'demo')).toBe(true);
      expect(standaloneEnvRes.status.seats.some((s) => s.team === 'remote-demo')).toBe(true);
      expect(standaloneEnvRes.vaults).toEqual({ vaults: ['notes'] });
      expect(standaloneEnvRes.sseContentType).toContain('text/event-stream');
      expect(standaloneEnvRes.sseSample).toContain('events:@remote-demo');

      const port3 = await freePort();
      const standalonePathRes = await startAndProbeRealConsole({
        cmd: standaloneBin,
        args: ['--port', String(port3)],
        cwd: elsewhere,
        env: {
          ...process.env,
          PATH: `${compatBin}:${packs.bunOnlyBinDir}:/usr/bin:/bin`,
          TEAMCLI_BIN: undefined,
          CONSOLE_REMOTE_TEAMS: undefined,
          CONSOLE_VAULTS_ROOT: undefined,
        },
        port: port3,
      });
      expect(standalonePathRes.exitCode).toBe(0);
      expect(standalonePathRes.status.seats.some((s) => s.team === 'demo')).toBe(true);
      expect(standalonePathRes.status.seats.some((s) => s.team === 'remote-demo')).toBe(false);
      expect(standalonePathRes.vaults).toEqual({ vaults: [] });

      // Test must not create or delete repo-tree packages/console/dist.
      expect(existsSync(join(REPO_ROOT, 'packages', 'console', 'dist'))).toBe(repoDistExistedBefore);
    } finally {
      for (const daemon of daemonsToStop) {
        spawnSync(daemon.bin, ['daemon', 'stop'], {
          env: daemon.env,
          encoding: 'utf8',
          timeout: 10_000,
        });
      }
    }
  }, 45_000);
});
