import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../src/commands/check.ts';
import { parseRemoteCheckArgs, runRemoteCheckCommand } from '../src/commands/remote-check.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { daemonSocketPath, daemonStatePath, machineConfigDir } from '../src/daemon/paths.ts';
import { answerDaemonRequest, parseDaemonRequest, type DaemonHealthSnapshot } from '../src/daemon/protocol.ts';
import { askDaemonRemoteCheck, daemonRemoteCheckRequest } from '../src/daemon/remote-check-client.ts';
import {
  buildGitBundleArgs,
  buildGitHeadArgs,
  buildRemotePrepArgs,
  buildRemoteRunSshArgs,
  buildRemoteScpArgs,
  classifySshFailure,
  createRemoteCheckRunner,
  readCheckServerConfig,
  REMOTE_CHECK_SCRIPT,
  SSH_COMMON_OPTIONS,
  validateRemoteCheckSpec,
  verifyTestFilesInWorktree,
  type RemoteCheckExec,
} from '../src/daemon/remote-check.ts';
import type { Io } from '../src/io.ts';
import { writeAtomic } from '../src/state.ts';
import { intoRegistry } from './helpers/registry-team.ts';

const TEAM_YAML = `format: 1
project: acme
coordinator: clerk
operator: worker-1
session: acme
workspace:
  mode: shared
seats:
  - role: coordinator
    name: clerk
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "4.6"
    launch: claude
    leads: true
  - role: worker
    name: worker-1
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    launch: claude
  - role: worker
    name: worker-2
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    launch: claude
`;

const SNAPSHOT: DaemonHealthSnapshot = {
  pid: process.pid,
  uid: typeof process.getuid === 'function' ? process.getuid() : -1,
  since: '2026-12-16T00:00:00.000Z',
  startedBy: 'service-manager',
  version: '0.5.26-remote-check-test',
  heartbeatAt: '2026-12-16T00:01:00.000Z',
  stuck: [],
  features: { broker: 'absent' },
};

const bases: string[] = [];
const stops: Array<() => Promise<void>> = [];

function makeIo(cwd: string, overrides: Partial<Io> = {}): { io: Io; out: () => string; err: () => string } {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    stdout: (text: string) => { stdout += text; },
    stderr: (text: string) => { stderr += text; },
    cwd,
    env: {},
    stdinIsTTY: false,
    ...overrides,
  };
  return { io, out: () => stdout, err: () => stderr };
}

function initGitRepo(dir: string): string {
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"acme-fixture"}\n');
  writeFileSync(join(dir, 'test', 'sample.test.ts'), 'export const ok = true;\n');
  writeFileSync(join(dir, 'test', 'other.test.ts'), 'export const other = true;\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function makeFixture(options: { configureServer?: boolean } = {}): {
  base: string;
  root: string;
  home: string;
  sha: string;
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-remote-check-')));
  bases.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(machineConfigDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, '.agents', 'team.yaml'), TEAM_YAML);
  writeAtomic(join(root, '.agents', 'team.state.json'), JSON.stringify({
    format: 1,
    sessions: {
      acme: {
        seats: {
          'worker-1': { pane: 'pane-1' },
          'worker-2': { pane: 'pane-2' },
          clerk: { pane: 'pane-0' },
        },
        worktrees: {},
      },
    },
  }));
  const sha = initGitRepo(root);
  if (options.configureServer !== false) {
    const cfgPath = join(machineConfigDir(home), 'config.yaml');
    writeFileSync(cfgPath, 'check_server: builder@check-host\n', { mode: 0o600 });
  }
  intoRegistry(root, home);
  return { base, root, home, sha };
}

afterEach(async () => {
  for (const stop of stops.splice(0)) {
    try {
      await stop();
    } catch {
      // Ignore shutdown errors during cleanup.
    }
  }
  for (const base of bases.splice(0)) {
    rmSync(base, { recursive: true, force: true });
  }
});

describe('remote-check allowlist and path validation', () => {
  test('accepts only typecheck, build, memory-gate, and test <test/...>', () => {
    expect(validateRemoteCheckSpec('typecheck', undefined)).toEqual({ ok: true, check: 'typecheck', files: [] });
    expect(validateRemoteCheckSpec('build', [])).toEqual({ ok: true, check: 'build', files: [] });
    expect(validateRemoteCheckSpec('memory-gate', [])).toEqual({ ok: true, check: 'memory-gate', files: [] });
    expect(validateRemoteCheckSpec('memory-gate', ['test/a.test.ts']).ok).toBe(false);
    expect(validateRemoteCheckSpec('test', ['test/a.test.ts', 'test/sub/b_1-2.test.ts'])).toEqual({
      ok: true,
      check: 'test',
      files: ['test/a.test.ts', 'test/sub/b_1-2.test.ts'],
    });
  });

  test('refuses non-allowlisted checks and arbitrary commands', () => {
    for (const bad of ['lint', 'sh', 'exec', 'eval', 'bun', 'rm -rf /', 'typecheck;id', '', null, 123]) {
      const res = validateRemoteCheckSpec(bad, []);
      expect(res.ok).toBe(false);
    }
    expect(validateRemoteCheckSpec('typecheck', ['test/a.test.ts']).ok).toBe(false);
    expect(validateRemoteCheckSpec('build', ['test/a.test.ts']).ok).toBe(false);
    expect(validateRemoteCheckSpec('test', []).ok).toBe(false);
    expect(validateRemoteCheckSpec('test', undefined).ok).toBe(false);
  });

  test('refuses out-of-tree, traversal, option-like, and shell-injection test paths', () => {
    const badPaths = [
      '../package.json',
      'test/../package.json',
      'test/a/../../etc/passwd',
      '/etc/passwd',
      'src/cli.ts',
      'package.json',
      'test/./sample.test.ts',
      'test/-rf.test.ts',
      'test/sub/-flag.test.ts',
      'test/a;id.test.ts',
      'test/$(id).test.ts',
      'test/`id`.test.ts',
      'test/a|cat.test.ts',
      'test/a&b.test.ts',
      'test/a b.test.ts',
      'test/a\nid.test.ts',
      'test/a\'b.test.ts',
      'test/a"b.test.ts',
      'test/',
      'test',
    ];
    for (const bad of badPaths) {
      const res = validateRemoteCheckSpec('test', [bad]);
      expect(res.ok, `expected "${bad}" to be refused`).toBe(false);
    }
  });

  test('refuses symlinks inside test/ that escape the test/ directory', () => {
    const fx = makeFixture();
    symlinkSync(join(fx.root, 'package.json'), join(fx.root, 'test', 'escape.test.ts'));
    const checkEscape = verifyTestFilesInWorktree(fx.root, ['test/escape.test.ts']);
    expect(checkEscape.ok).toBe(false);
    if (!checkEscape.ok) {
      expect(checkEscape.message).toContain('outside test/');
    }
    expect(verifyTestFilesInWorktree(fx.root, ['test/missing.test.ts']).ok).toBe(false);
    expect(verifyTestFilesInWorktree(fx.root, ['test/sample.test.ts']).ok).toBe(true);
  });
});

describe('remote-check host restriction and machine config', () => {
  test('protocol parser refuses any host-selection field and unknown fields', () => {
    for (const field of ['host', 'server', 'target', 'remote', 'check_server', 'checkServer']) {
      const parsed = parseDaemonRequest(
        JSON.stringify({
          v: 2,
          id: 'rc-host-attempt',
          op: 'remote-check',
          scope: { root: '/tmp/wt', seat: 'worker-1', pane: 'pane-1' },
          worktree: '/tmp/wt',
          check: 'typecheck',
          [field]: 'attacker@evil.example',
        }),
      );
      expect(parsed.ok, `expected field "${field}" to be refused`).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe('daemon.bad-frame');
        expect(parsed.error.message).toContain('cannot choose the check server');
      }
    }

    const extra = parseDaemonRequest(
      JSON.stringify({
        v: 2,
        id: 'rc-extra',
        op: 'remote-check',
        worktree: '/tmp/wt',
        check: 'typecheck',
        command: 'whoami',
      }),
    );
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.error.code).toBe('daemon.bad-frame');
  });

  test('protocol parser refuses non-allowlisted check and out-of-tree path; v1 fails closed', () => {
    const badCheck = parseDaemonRequest(
      JSON.stringify({ v: 2, id: 'rc-bad', op: 'remote-check', worktree: '/tmp/wt', check: 'shell' }),
    );
    expect(badCheck.ok).toBe(false);

    const badPath = parseDaemonRequest(
      JSON.stringify({ v: 2, id: 'rc-path', op: 'remote-check', worktree: '/tmp/wt', check: 'test', files: ['src/cli.ts'] }),
    );
    expect(badPath.ok).toBe(false);

    const v1 = parseDaemonRequest(JSON.stringify({ v: 1, id: 'rc-v1', op: 'remote-check' }));
    expect(v1.ok).toBe(true);
    if (v1.ok) {
      const fallback = answerDaemonRequest(v1.request, SNAPSHOT);
      expect(fallback.ok).toBe(false);
      if (!fallback.ok) expect(fallback.error.code).toBe('daemon.auth-unsupported');
    }
  });

  test('CLI parser refuses any attempt to pick a host via flags', () => {
    for (const argv of [
      ['typecheck', '--host', 'evil.example'],
      ['typecheck', '--host=evil.example'],
      ['build', '--server', 'evil.example'],
      ['test', 'test/sample.test.ts', '--target=evil.example'],
      ['typecheck', '--remote', 'evil.example'],
      ['typecheck', '--check-server', 'evil.example'],
    ]) {
      const parsed = parseRemoteCheckArgs(argv);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.message).toContain('the check server is set in machine config, never by the caller');
      }
    }
  });

  test('machine config reads check_server from config.yaml or config.json and refuses bad modes/targets', () => {
    const fx = makeFixture({ configureServer: false });
    const missing = readCheckServerConfig(fx.home);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('remote-check.unconfigured');
      expect(missing.message).toContain('the check server is not configured');
    }

    const jsonPath = join(machineConfigDir(fx.home), 'config.json');
    writeFileSync(jsonPath, JSON.stringify({ check_server: 'ci@check-node' }), { mode: 0o600 });
    expect(readCheckServerConfig(fx.home)).toEqual({ ok: true, host: 'ci@check-node', source: jsonPath });

    // Refuses group-writable config file.
    chmodSync(jsonPath, 0o660);
    const badMode = readCheckServerConfig(fx.home);
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) expect(badMode.code).toBe('remote-check.config');
    rmSync(jsonPath);

    // Refuses option-like or shell-injection check_server values.
    const yamlPath = join(machineConfigDir(fx.home), 'config.yaml');
    for (const badHost of ['-oProxyCommand=id', 'host;id', 'host name', 'user@host:22']) {
      writeFileSync(yamlPath, `check_server: ${JSON.stringify(badHost)}\n`, { mode: 0o600 });
      const bad = readCheckServerConfig(fx.home);
      expect(bad.ok, `expected "${badHost}" to be refused`).toBe(false);
    }

    // Refuses symlinked machine config.
    rmSync(yamlPath);
    const target = join(fx.base, 'elsewhere.yaml');
    writeFileSync(target, 'check_server: ci@check-node\n', { mode: 0o600 });
    symlinkSync(target, yamlPath);
    expect(readCheckServerConfig(fx.home).ok).toBe(false);
  });
});

describe('exact git, scp, and ssh command construction (no shell injection)', () => {
  const sha = 'a'.repeat(40);
  const runId = 'rc-aaaaaaaaa-0123456789ab';

  test('builds exact argv arrays with BatchMode, StrictHostKeyChecking, and -- separator', () => {
    expect(buildGitHeadArgs('/wt/one')).toEqual(['-C', '/wt/one', 'rev-parse', '--verify', 'HEAD']);
    expect(buildGitBundleArgs('/wt/one', '/tmp/rc.bundle')).toEqual(['-C', '/wt/one', 'bundle', 'create', '/tmp/rc.bundle', 'HEAD']);
    expect(buildRemotePrepArgs('builder@check-host')).toEqual([
      ...SSH_COMMON_OPTIONS,
      '--',
      'builder@check-host',
      'mkdir -p -- "$HOME/worktrees/teamcli-runs/bundles"',
    ]);
    expect(buildRemoteScpArgs('builder@check-host', '/tmp/rc.bundle', runId)).toEqual([
      '-q',
      ...SSH_COMMON_OPTIONS,
      '--',
      '/tmp/rc.bundle',
      `builder@check-host:worktrees/teamcli-runs/bundles/${runId}.bundle`,
    ]);
    expect(buildRemoteRunSshArgs('builder@check-host', runId, sha, 'test', ['test/sample.test.ts', 'test/other.test.ts'])).toEqual([
      ...SSH_COMMON_OPTIONS,
      '--',
      'builder@check-host',
      '/bin/sh',
      '-s',
      '--',
      runId,
      sha,
      'test',
      'test/sample.test.ts',
      'test/other.test.ts',
    ]);
    expect(buildRemoteRunSshArgs('builder@check-host', runId, sha, 'typecheck', [])).toEqual([
      ...SSH_COMMON_OPTIONS,
      '--',
      'builder@check-host',
      '/bin/sh',
      '-s',
      '--',
      runId,
      sha,
      'typecheck',
    ]);
    expect(buildRemoteRunSshArgs('builder@check-host', runId, sha, 'build', [])).toEqual([
      ...SSH_COMMON_OPTIONS,
      '--',
      'builder@check-host',
      '/bin/sh',
      '-s',
      '--',
      runId,
      sha,
      'build',
    ]);
  });

  test('command builders throw on bad host, runId, sha, or shell-injection filenames', () => {
    expect(() => buildRemotePrepArgs('-oProxyCommand=id')).toThrow();
    expect(() => buildRemoteScpArgs('builder@check-host', '/tmp/a.bundle', '../evil')).toThrow();
    expect(() => buildRemoteRunSshArgs('builder@check-host', runId, 'not-a-sha', 'typecheck', [])).toThrow();
    expect(() => buildRemoteRunSshArgs('builder@check-host', runId, sha, 'test', ['test/a;id.test.ts'])).toThrow();
    expect(() => buildRemoteRunSshArgs('builder@check-host', runId, sha, 'test', ['test/$(id).test.ts'])).toThrow();
  });

  test('static remote script installs cleanup trap for scratch clone and bundle and preserves exit codes', () => {
    expect(REMOTE_CHECK_SCRIPT).toContain('trap cleanup EXIT INT TERM HUP');
    expect(REMOTE_CHECK_SCRIPT).toContain('rm -rf -- "$scratch" "$bundle"');
    expect(REMOTE_CHECK_SCRIPT).toContain('git clone -q -- "$bundle" "$scratch"');
    expect(REMOTE_CHECK_SCRIPT).toContain('git -C "$scratch" -c advice.detachedHead=false checkout -q --detach "$sha" --');
    expect(REMOTE_CHECK_SCRIPT).not.toContain('checkout -q -- "$sha"');
    expect(REMOTE_CHECK_SCRIPT).toContain('bun install');
    expect(REMOTE_CHECK_SCRIPT).toContain('bun run typecheck');
    expect(REMOTE_CHECK_SCRIPT).toContain('bun run build');
    expect(REMOTE_CHECK_SCRIPT).toContain('bun scripts/memory-gate.ts');
    expect(REMOTE_CHECK_SCRIPT).toContain('bun test "$f"');
    expect(REMOTE_CHECK_SCRIPT).toContain('exit "$overall"');
  });

  test('SSH failures name only "the check server" and never leak the configured host', () => {
    const auth = classifySshFailure('builder@secret-host.example: Permission denied (publickey).', 'builder@secret-host.example');
    expect(auth).toContain('the check server');
    expect(auth).not.toContain('secret-host.example');

    const hostKey = classifySshFailure('Host key verification failed.', 'builder@secret-host.example');
    expect(hostKey).toContain('the check server');
    expect(hostKey).not.toContain('secret-host.example');

    const other = classifySshFailure('ssh: connect to host secret-host.example port 22: Network is unreachable', 'builder@secret-host.example');
    expect(other).toContain('the check server');
    expect(other).not.toContain('secret-host.example');
  });
});

describe('end-to-end daemon remote-check verb, queueing, and CLI', () => {
  test('placed seat runs allowlisted check via daemon socket, gets real exit code and log, and cleans up temp bundle', async () => {
    const fx = makeFixture();
    const calls: Array<{ command: string; args: string[]; stdin?: string }> = [];
    let bundlePathSeen: string | null = null;
    let nextRemoteExit = 0;

    const fakeExec: RemoteCheckExec = async (command, args, options) => {
      calls.push({ command, args: [...args], ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}) });
      if (command === 'git' && args[2] === 'rev-parse') {
        return { exitCode: 0, stdout: `${fx.sha}\n`, stderr: '' };
      }
      if (command === 'git' && args[2] === 'bundle') {
        bundlePathSeen = args[4]!;
        writeFileSync(bundlePathSeen, 'synthetic-bundle-bytes');
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (command === 'ssh' && args[args.length - 1]?.startsWith('mkdir -p')) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (command === 'scp') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (command === 'ssh' && args.includes('/bin/sh')) {
        return {
          exitCode: nextRemoteExit,
          stdout: nextRemoteExit === 0 ? '=== test/sample.test.ts ===\n1 pass\nexit 0\n' : '=== test/sample.test.ts ===\n1 fail\nexit 1\n',
          stderr: '',
        };
      }
      throw new Error(`unexpected exec: ${command} ${args.join(' ')}`);
    };

    const started = await startMachineDaemon({
      home: fx.home,
      roots: [fx.root],
      version: 'test',
      startedBy: 'test',
      heartbeatMs: 60_000,
      restoreSweep: false,
      selfRestart: false,
      remoteCheckExec: fakeExec,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    stops.push(() => started.daemon.close());

    // Passing run via `team check remote test test/sample.test.ts`.
    const run1 = makeIo(fx.root, { caller: { kind: 'seat', name: 'worker-1', pane: 'pane-1', session: 'acme' } });
    const rc1 = await check(['remote', 'test', 'test/sample.test.ts'], run1.io, undefined, { home: fx.home } as never);
    expect(rc1).toBe(0);
    expect(run1.out()).toContain('1 pass');
    expect(run1.err()).toContain('exit 0 (test');
    expect(bundlePathSeen).not.toBeNull();
    // Local temp bundle folder must be cleaned up after the run.
    expect(existsSync(bundlePathSeen!)).toBe(false);

    // Verify exact command sequence sent by daemon.
    expect(calls.map((c) => c.command)).toEqual(['git', 'git', 'ssh', 'scp', 'ssh']);
    expect(calls[2]!.args).toEqual(buildRemotePrepArgs('builder@check-host'));
    expect(calls[3]!.args[0]).toBe('-q');
    expect(calls[3]!.args).toContain('BatchMode=yes');
    expect(calls[3]!.args[calls[3]!.args.length - 1]).toMatch(/^builder@check-host:worktrees\/teamcli-runs\/bundles\/rc-[0-9a-f]{9}-[0-9a-f]{12}\.bundle$/);
    const sshRun = calls[4]!;
    expect(sshRun.stdin).toBe(REMOTE_CHECK_SCRIPT);
    expect(sshRun.args.slice(0, SSH_COMMON_OPTIONS.length)).toEqual([...SSH_COMMON_OPTIONS]);
    expect(sshRun.args[SSH_COMMON_OPTIONS.length]).toBe('--');
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 1]).toBe('builder@check-host');
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 2]).toBe('/bin/sh');
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 3]).toBe('-s');
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 4]).toBe('--');
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 6]).toBe(fx.sha);
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 7]).toBe('test');
    expect(sshRun.args[SSH_COMMON_OPTIONS.length + 8]).toBe('test/sample.test.ts');

    // Failing run preserves real non-zero exit code (1) and writes log file.
    nextRemoteExit = 1;
    const run2 = makeIo(fx.root, { caller: { kind: 'seat', name: 'worker-1', pane: 'pane-1', session: 'acme' } });
    const rc2 = await runRemoteCheckCommand(['test', 'test/sample.test.ts', '--json'], run2.io, { home: fx.home });
    expect(rc2).toBe(1);
    const payload = JSON.parse(run2.out()) as { ok: boolean; exit_code: number; log: string; log_path: string };
    expect(payload.ok).toBe(false);
    expect(payload.exit_code).toBe(1);
    expect(payload.log).toContain('1 fail');
    expect(typeof payload.log_path).toBe('string');
    expect(readFileSync(payload.log_path, 'utf8')).toContain('1 fail');
  });

  test('daemon refuses wrong pane, undeclared seat, and foreign worktree without running ssh or scp', async () => {
    const fx = makeFixture();
    const otherDir = join(fx.base, 'unrelated-repo');
    initGitRepo(otherDir);
    let execCount = 0;

    const started = await startMachineDaemon({
      home: fx.home,
      roots: [fx.root],
      version: 'test',
      startedBy: 'test',
      heartbeatMs: 60_000,
      restoreSweep: false,
      selfRestart: false,
      remoteCheckExec: async () => {
        execCount += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    stops.push(() => started.daemon.close());

    const sock = daemonSocketPath(fx.home);

    // Wrong pane for worker-1.
    const wrongPane = await askDaemonRemoteCheck(
      sock,
      daemonRemoteCheckRequest({
        root: fx.root,
        session: 'acme',
        seat: 'worker-1',
        pane: 'pane-999',
        worktree: fx.root,
        check: 'typecheck',
      }),
    );
    expect(wrongPane.kind).toBe('refused');
    if (wrongPane.kind === 'refused') expect(wrongPane.code).toBe('daemon.auth-unsupported');

    // Undeclared seat: refused by route scope resolution before any check runs.
    const unknownSeat = await askDaemonRemoteCheck(
      sock,
      daemonRemoteCheckRequest({
        root: fx.root,
        session: 'acme',
        seat: 'intruder',
        pane: 'pane-1',
        worktree: fx.root,
        check: 'typecheck',
      }),
    );
    expect(unknownSeat.kind).toBe('refused');
    if (unknownSeat.kind === 'refused') expect(unknownSeat.code).toBe('daemon.scope-mismatch');

    // Unrelated repo outside the team.
    const foreignWt = await askDaemonRemoteCheck(
      sock,
      daemonRemoteCheckRequest({
        root: fx.root,
        session: 'acme',
        seat: 'worker-1',
        pane: 'pane-1',
        worktree: otherDir,
        check: 'typecheck',
      }),
    );
    expect(foreignWt.kind).toBe('refused');
    if (foreignWt.kind === 'refused') expect(foreignWt.code).toBe('daemon.scope-mismatch');

    expect(execCount).toBe(0);
  });

  test('queues one run at a time per worktree while different worktrees do not block each other', async () => {
    const fx = makeFixture();
    const otherWt = join(fx.base, 'second-wt');
    const sha2 = initGitRepo(otherWt);

    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let sshRunIndex = 0;

    const runner = createRemoteCheckRunner({
      home: fx.home,
      exec: async (command, args) => {
        if (command === 'git' && args[2] === 'rev-parse') {
          return { exitCode: 0, stdout: `${args[1] === fx.root ? fx.sha : sha2}\n`, stderr: '' };
        }
        if (command === 'git' && args[2] === 'bundle') {
          writeFileSync(args[4]!, 'bundle');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (command === 'ssh' && args.includes('/bin/sh')) {
          const checkArg = args[args.length - 1]!;
          const idx = ++sshRunIndex;
          events.push(`start:${idx}:${checkArg}`);
          if (idx === 1) {
            await firstGate;
          }
          events.push(`end:${idx}:${checkArg}`);
          return { exitCode: 0, stdout: `done ${checkArg}\n`, stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    // Start two concurrent runs on fx.root, and one concurrent run on otherWt.
    const p1 = runner.run({ worktree: fx.root, check: 'typecheck' });
    const p2 = runner.run({ worktree: fx.root, check: 'build' });
    const p3 = runner.run({ worktree: otherWt, check: 'typecheck' });

    // Wait for p3 (different worktree) to finish while p1 is still paused at firstGate.
    const r3 = await p3;
    expect(r3.ok).toBe(true);
    // p2 (same worktree as p1) must NOT have started yet!
    expect(events).toEqual(['start:1:typecheck', 'start:2:typecheck', 'end:2:typecheck']);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(events).toEqual([
      'start:1:typecheck',
      'start:2:typecheck',
      'end:2:typecheck',
      'end:1:typecheck',
      'start:3:build',
      'end:3:build',
    ]);
  });

  test('seat gets a clear error when machine daemon is unavailable and never calls direct network execution', async () => {
    const fx = makeFixture();
    let directCalled = false;
    const run = makeIo(fx.root, { caller: { kind: 'seat', name: 'worker-1', pane: 'pane-1', session: 'acme' } });
    const rc = await runRemoteCheckCommand(['typecheck'], run.io, {
      home: fx.home,
      runOwnerDirect: async () => {
        directCalled = true;
        return { ok: false, code: 'remote-check.failed', message: 'should not run' };
      },
    });
    expect(rc).toBe(2);
    expect(directCalled).toBe(false);
    expect(run.err()).toContain('cannot connect to the machine daemon');
    expect(run.err()).toContain('ENOENT');
    expect(run.err()).toContain(daemonSocketPath(fx.home));
    expect(run.err()).toContain('the check server');
  });

  test.each(['EPERM', 'EACCES', 'ENOENT', 'ECONNREFUSED', 'ENOTSUP'])('the socket client preserves pre-open %s', async (code) => {
    const error = Object.assign(new Error('synthetic connect refused'), { code });
    const connect = spyOn(Bun, 'connect').mockRejectedValue(error);
    try {
      const answer = await askDaemonRemoteCheck('/synthetic/daemon.sock', daemonRemoteCheckRequest({
        root: '/synthetic/project', seat: 'worker', pane: 'synthetic-pane', worktree: '/synthetic/project', check: 'typecheck',
      }));
      expect(answer).toEqual({ kind: 'unavailable', code, message: error.message });
    } finally { connect.mockRestore(); }
  });

  test.each(['EPERM', 'EACCES', 'ENOENT', 'ECONNREFUSED', 'ENOTSUP'])('dispatch names %s without claiming every refused socket means a stopped daemon', async (code) => {
    const fx = makeFixture();
    const denied = code === 'EPERM' || code === 'EACCES';
    for (const json of [false, true]) {
      let direct = false;
      const run = makeIo(fx.root, { caller: { kind: 'seat', name: 'worker-1', pane: 'pane-1', session: 'acme' } });
      expect(await runRemoteCheckCommand(['typecheck', ...(json ? ['--json'] : [])], run.io, {
        home: fx.home,
        askDaemon: async () => ({ kind: 'unavailable', code, message: 'synthetic connect refused' }),
        runOwnerDirect: async () => { direct = true; throw new Error('no direct network fallback'); },
      })).toBe(2);
      const text = run.err() + run.out();
      expect(text).toContain(code);
      expect(text).toContain(daemonSocketPath(fx.home));
      expect(text).toContain('cannot connect');
      if (denied) expect(text).toContain('sandbox or socket permissions');
      expect(text).not.toContain('the machine daemon is not running');
      expect(direct).toBe(false);
    }
  });

  test.each(['ECONNREFUSED', 'EPERM', 'EACCES'])('a live record and owned socket distinguish running from unreachable (%s)', async (code) => {
    const fx = makeFixture();
    const server = Bun.listen({ unix: daemonSocketPath(fx.home), socket: { data() {} } });
    stops.push(async () => { server.stop(true); });
    const heartbeatAt = new Date().toISOString();
    writeFileSync(daemonStatePath(fx.home), JSON.stringify({
      format: 1, pid: process.pid, uid: process.getuid!(), since: heartbeatAt, heartbeatAt,
      startedBy: 'test', version: 'fixture', socket: daemonSocketPath(fx.home), features: { broker: 'absent' }, stuck: [], roots: [],
    }));
    for (const json of [false, true]) {
      let direct = false;
      const run = makeIo(fx.root, { caller: { kind: 'seat', name: 'worker-1', pane: 'pane-1', session: 'acme' } });
      expect(await runRemoteCheckCommand(['typecheck', ...(json ? ['--json'] : [])], run.io, {
        home: fx.home, askDaemon: async () => ({ kind: 'unavailable', code, message: 'synthetic connect refused' }),
        runOwnerDirect: async () => { direct = true; throw new Error('no direct execution'); },
      })).toBe(2);
      const message = json ? JSON.parse(run.out()).error.message : run.err();
      expect(message).toContain('the machine daemon is running'); expect(message).toContain('this process could not connect');
      expect(message).toContain(code); expect(message).toContain(String(process.pid)); expect(message).toContain(heartbeatAt);
      expect(message).toContain('sandbox'); expect(message).not.toContain('not listening'); expect(direct).toBe(false);
      if (json) expect(JSON.parse(run.out()).error.id).toBe('remote-check.daemon-unavailable');
    }
  });

  test.each(['stale', 'future', 'invalid', 'missing-socket', 'regular-file', 'socket-link', 'wrong-socket', 'wrong-owner', 'dead-pid', 'record-link'])('incomplete running evidence stays unknown (%s)', async condition => {
    const fx = makeFixture();
    if (condition === 'regular-file') writeFileSync(daemonSocketPath(fx.home), 'not a socket');
    else if (condition === 'socket-link') symlinkSync(join(fx.home, 'absent.sock'), daemonSocketPath(fx.home));
    else if (condition !== 'missing-socket') {
      const server = Bun.listen({ unix: daemonSocketPath(fx.home), socket: { data() {} } });
      stops.push(async () => { server.stop(true); });
    }
    const heartbeatAt = condition === 'invalid' ? 'invalid' : new Date(Date.now() + (condition === 'future' ? 3600000 : condition === 'stale' ? -3600000 : 0)).toISOString();
    const record = JSON.stringify({ format: 1, pid: condition === 'dead-pid' ? 2147483647 : process.pid,
      uid: process.getuid!() + (condition === 'wrong-owner' ? 1 : 0), since: new Date().toISOString(), heartbeatAt,
      startedBy: 'test', version: 'fixture', socket: condition === 'wrong-socket' ? '/synthetic/other.sock' : daemonSocketPath(fx.home), features: { broker: 'absent' }, stuck: [], roots: [] });
    if (condition === 'record-link') { writeFileSync(join(fx.home, 'state.json'), record); symlinkSync(join(fx.home, 'state.json'), daemonStatePath(fx.home)); }
    else writeFileSync(daemonStatePath(fx.home), record);
    const run = makeIo(fx.root, { caller: { kind: 'seat', name: 'worker-1', pane: 'pane-1', session: 'acme' } });
    expect(await runRemoteCheckCommand(['typecheck'], run.io, { home: fx.home, askDaemon: async () => ({ kind: 'unavailable', code: 'ECONNREFUSED' }) })).toBe(2);
    expect(run.err()).toContain('running state could not be confirmed'); expect(run.err()).not.toContain('the machine daemon is running'); expect(run.err()).not.toContain('not listening');
  });

  test('CLI dispatch prints remote-check usage for `team check remote --help` and `-h`', async () => {
    const { main } = await import('../src/cli.ts');
    const fx = makeFixture();
    for (const flag of ['--help', '-h']) {
      const r = makeIo(fx.root);
      const rc = await main(['check', 'remote', flag], r.io);
      expect(rc).toBe(0);
      expect(r.out()).toContain('Usage: team check remote typecheck');
      expect(r.out()).toContain('memory-gate');
      expect(r.out()).not.toContain('--close-orphans');
    }
  });
});
