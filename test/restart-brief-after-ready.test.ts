import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { SendHost } from '../src/commands/send.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { Io } from '../src/io.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { installKey } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { gitEnv } from './helpers.ts';

const TEST_KEY = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8'));
const CODEX_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'codex', '0.167.0', 'idle.txt'), 'utf8');
const CODEX_WORKING = readFileSync(join(import.meta.dir, 'fixtures', 'codex', '0.167.0', 'working.txt'), 'utf8');
const NOW = new Date('2026-12-13T11:15:35.000Z');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeIo(cwd: string, home: string): Io & { out: string; err: string } {
  let out = '';
  let err = '';
  return {
    get out() { return out; },
    get err() { return err; },
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    stdin: () => '',
    stdinIsTTY: false,
    stdoutIsTTY: false,
    cwd,
    env: { HOME: home },
    caller: { kind: 'owner' },
  };
}

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'restart-brief-ready-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  const sockets = join(base, 'sockets');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(dir, { recursive: true });
  mkdirSync(sockets, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  installKey(home, TEST_KEY);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  writeFileSync(join(root, 'README.md'), 'demo\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, env: gitEnv() });

  const yaml = `format: 1
project: acme
session: acme
operator: lead
workspace:
  mode: shared
trust:
  - ${lobby}
  - ${root}
seats:
  - name: lead
    role: orchestrator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5
  - name: worker
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    cwd: .
    launch: codex --model gpt-6.1-sol
`;
  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  writeApproval(storePath('acme', root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);
  const set = writePolicySet(home, { level: 'team', target: root, teamRoot: root, name: 'brief-transport', value: 'message' }, { now: NOW });
  if (!set.ok) throw new Error(set.why);

  updateState(dir, (state) => {
    state.sessions.acme = {
      ...emptySession(),
      seats: {
        worker: {
          stage: 'ready',
          pane: 'pane-2',
          workspace: 'ws-2',
          cli: 'codex',
          model: 'GPT Sol',
          version: '6.1',
          start_cwd: root,
          launched: { shell: 100, cli: [200] },
        },
      },
    };
  });

  return { base, home, root, dir, sockets, file };
}

describe('team restart delivers general seat brief after relaunched CLI reaches ready', () => {
  test('same-pane restart does not hit "not delivered: no CLI" while stopped at shell and delivers once ready', async () => {
    const w = makeWorld();
    let cliRunning = true;
    let typedAfterReady = 0;
    let typedBeforeReady = 0;
    let typedText = '';
    let typedWorking = false;

    const briefSendHost: SendHost = {
      agents: () => cliRunning
        ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }]
        : [],
      processInfo: () => cliRunning
        ? { shell: 100, shellBirth: 1000, foreground: [100, 300], births: { 100: 1000, 300: 3000 } }
        : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
      socketsDir: w.sockets,
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      typedWake: () => ({
        read: () => {
          if (typedWorking) return CODEX_WORKING;
          if (typedText) return CODEX_IDLE.replace(/›.*/, `› ${typedText}`);
          return CODEX_IDLE;
        },
        prompt: () => {
          if (cliRunning) typedAfterReady++;
          else typedBeforeReady++;
          typedWorking = true;
          return true;
        },
        type: (_pane, text) => {
          if (cliRunning) typedAfterReady++;
          else typedBeforeReady++;
          typedText = text;
          return true;
        },
        enter: () => {
          typedWorking = true;
          return true;
        },
        wait: async () => {},
      }),
      native: {
        typeText: () => true,
        pressEnter: () => true,
        status: () => 'idle',
        wait: async () => {},
      },
      now: () => NOW,
      home: w.home,
    };

    const sources: RestartSources = {
      home: w.home,
      now: () => NOW,
      sockets: [w.sockets],
      sessionState: () => 'running',
      sessionRunning: () => true,
      alive: () => false,
      workspaces: () => [{ id: 'ws-2', label: 'worker' }],
      agents: () => cliRunning
        ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }]
        : [],
      screen: () => (cliRunning ? { kind: 'idle' } : { kind: 'unknown' }),
      status: () => (cliRunning ? 'idle' : null),
      screenText: () => (cliRunning ? CODEX_IDLE : `${w.root}\n❯ `),
      foreground: () => (cliRunning ? ['codex'] : ['zsh']),
      foregroundCwd: () => w.root,
      processes: () => cliRunning
        ? { shell: 100, shellBirth: 1000, foreground: [100, 200], births: { 100: 1000, 200: 2000 } }
        : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
      shellBack: () => !cliRunning,
      launch: {
        stopIo: () => ({
          processes: () => cliRunning
            ? { shell: 100, shellBirth: 1000, foreground: [100, 200], births: { 100: 1000, 200: 2000 } }
            : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
          startOf: (pid: number) => (pid === 100 ? 1000 : pid === 200 && cliRunning ? 2000 : null),
          readProcess: (pid: number) => (pid === 100 ? { ppid: 1, name: 'zsh' } : pid === 200 && cliRunning ? { ppid: 100, name: 'codex' } : null),
          namedHere: () => cliRunning,
          signal: () => {
            cliRunning = false;
            return true;
          },
          shellText: () => (cliRunning ? CODEX_IDLE : `${w.root}\n❯ `),
          shellCwd: () => w.root,
          panesOf: () => ['pane-2'],
          sleep: async () => {},
          now: () => NOW.getTime(),
        }),
        agentPanes: () => (cliRunning ? [{ name: 'worker', pane: 'pane-2', workspace: 'ws-2' }] : []),
        closeWorkspace: () => true,
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as unknown as RestartSources['launch'],
      sleep: async () => {},
      doctor: {
        home: w.home,
        now: () => NOW,
        herdrVersion: () => '0.5.0',
        sessionRunning: () => true,
        agentList: () => [],
        version: () => '0.167.0',
        onPath: () => true,
        loggedIn: () => true,
      },
      upLaunch: {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => ({ pane: 'pane-2', workspace: 'ws-2' }),
        paneRun: () => {
          cliRunning = true;
          return true;
        },
        deliverRules: async () => true,
        typeLine: () => true,
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agents: () => cliRunning
          ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }]
          : [],
        agentPanes: () => (cliRunning ? ['pane-2'] : []),
        classify: () => (cliRunning ? 'idle' : 'unknown'),
        paneText: () => (cliRunning ? CODEX_IDLE : `${w.root}\n❯ `),
        processInfo: () => cliRunning
          ? { shell: 100, shellBirth: 1000, foreground: [100, 300], births: { 100: 1000, 300: 3000 } }
          : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
        foreground: () => (cliRunning ? ['codex'] : ['zsh']),
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as unknown as RestartSources['upLaunch'],
      briefSendHost,
    };

    const io = makeIo(w.root, w.home);
    const code = await runRestart(['worker'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.err).not.toContain('not delivered');
    expect(typedBeforeReady).toBe(0);
    expect(typedAfterReady).toBe(1);
    const brief = readState(w.dir).sessions.acme?.briefs?.worker;
    expect(brief?.stage).toBe('ready');
    const log = readFileSync(join(w.dir, 'team.log'), 'utf8');
    expect(log).not.toContain('not delivered: no CLI');
  });

  test('a delivery failure after the relaunched CLI is ready is still reported', async () => {
    const w = makeWorld();
    let cliRunning = true;

    const failingSendHost: SendHost = {
      agents: () => [],
      processInfo: () => ({ shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } }),
      socketsDir: w.sockets,
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      typedWake: () => ({
        read: () => `${w.root}\n❯ `,
        prompt: () => false,
        type: () => false,
        enter: () => false,
        wait: async () => {},
      }),
      native: {
        typeText: () => false,
        pressEnter: () => false,
        status: () => null,
        wait: async () => {},
      },
      now: () => NOW,
      home: w.home,
    };

    const sources: RestartSources = {
      home: w.home,
      now: () => NOW,
      sockets: [w.sockets],
      sessionState: () => 'running',
      sessionRunning: () => true,
      alive: () => false,
      workspaces: () => [{ id: 'ws-2', label: 'worker' }],
      agents: () => cliRunning
        ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }]
        : [],
      screen: () => (cliRunning ? { kind: 'idle' } : { kind: 'unknown' }),
      status: () => (cliRunning ? 'idle' : null),
      screenText: () => (cliRunning ? CODEX_IDLE : `${w.root}\n❯ `),
      foreground: () => (cliRunning ? ['codex'] : ['zsh']),
      foregroundCwd: () => w.root,
      processes: () => cliRunning
        ? { shell: 100, shellBirth: 1000, foreground: [100, 200], births: { 100: 1000, 200: 2000 } }
        : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
      shellBack: () => !cliRunning,
      launch: {
        stopIo: () => ({
          processes: () => cliRunning
            ? { shell: 100, shellBirth: 1000, foreground: [100, 200], births: { 100: 1000, 200: 2000 } }
            : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
          startOf: (pid: number) => (pid === 100 ? 1000 : pid === 200 && cliRunning ? 2000 : null),
          readProcess: (pid: number) => (pid === 100 ? { ppid: 1, name: 'zsh' } : pid === 200 && cliRunning ? { ppid: 100, name: 'codex' } : null),
          namedHere: () => cliRunning,
          signal: () => {
            cliRunning = false;
            return true;
          },
          shellText: () => (cliRunning ? CODEX_IDLE : `${w.root}\n❯ `),
          shellCwd: () => w.root,
          panesOf: () => ['pane-2'],
          sleep: async () => {},
          now: () => NOW.getTime(),
        }),
        agentPanes: () => (cliRunning ? [{ name: 'worker', pane: 'pane-2', workspace: 'ws-2' }] : []),
        closeWorkspace: () => true,
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as unknown as RestartSources['launch'],
      sleep: async () => {},
      doctor: {
        home: w.home,
        now: () => NOW,
        herdrVersion: () => '0.5.0',
        sessionRunning: () => true,
        agentList: () => [],
        version: () => '0.167.0',
        onPath: () => true,
        loggedIn: () => true,
      },
      upLaunch: {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => ({ pane: 'pane-2', workspace: 'ws-2' }),
        paneRun: () => {
          cliRunning = true;
          return true;
        },
        deliverRules: async () => true,
        typeLine: () => true,
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agents: () => cliRunning
          ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }]
          : [],
        agentPanes: () => (cliRunning ? ['pane-2'] : []),
        classify: () => (cliRunning ? 'idle' : 'unknown'),
        paneText: () => (cliRunning ? CODEX_IDLE : `${w.root}\n❯ `),
        processInfo: () => cliRunning
          ? { shell: 100, shellBirth: 1000, foreground: [100, 300], births: { 100: 1000, 300: 3000 } }
          : { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } },
        foreground: () => (cliRunning ? ['codex'] : ['zsh']),
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as unknown as RestartSources['upLaunch'],
      briefSendHost: failingSendHost,
    };

    const io = makeIo(w.root, w.home);
    const code = await runRestart(['worker'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.err).toContain('worker: the general seat brief was not delivered');
    const log = readFileSync(join(w.dir, 'team.log'), 'utf8');
    expect(log).toContain('worker: the general seat brief was not delivered');
  });
});
