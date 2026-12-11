// Synthetic test: a seat added to a running team gets its first brief walked once it reaches ready,
// never before its route is live, and with no duplicate send.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import type { SendHost } from '../src/commands/send.ts';
import type { Io } from '../src/io.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { installKey } from '../src/store/keys.ts';
import { emptySession, readState } from '../src/state.ts';
import { CLAUDE_IDLE, gitEnv } from './helpers.ts';

const TEST_KEY = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8'));
const CODEX_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'codex', '0.167.0', 'idle.txt'), 'utf8');
const CODEX_WORKING = readFileSync(join(import.meta.dir, 'fixtures', 'codex', '0.167.0', 'working.txt'), 'utf8');
const NOW = new Date('2026-12-11T13:15:00.000Z');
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'new-seat-brief-')));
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

  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1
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
`);
  const set = writePolicySet(home, { level: 'team', target: root, teamRoot: root, name: 'brief-transport', value: 'message' }, { now: NOW });
  if (!set.ok) throw new Error(set.why);
  return { base, home, root, dir, sockets, file };
}

describe('new-seat first brief delivery on add to a running session', () => {
  test('brief is walked once after the new seat reaches ready (route live post-launch), with no premature failure and no duplicate', async () => {
    const w = makeWorld();
    let routeLive = false;
    let typedAfterReady = 0;
    let typedBeforeReady = 0;
    let typedText = '';
    let typedWorking = false;

    const briefSendHost: SendHost = {
      agents: () => routeLive
        ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }]
        : [],
      processInfo: () => ({ shell: 100, foreground: [100, 200] }),
      socketsDir: w.sockets,
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      typedWake: () => ({
        read: () => {
          if (typedWorking) return CODEX_WORKING;
          if (typedText) return CODEX_IDLE.replace(/›.*/, `› ${typedText}`);
          return CODEX_IDLE;
        },
        prompt: () => {
          if (routeLive) typedAfterReady++;
          else typedBeforeReady++;
          typedWorking = true;
          return true;
        },
        type: (_pane, text) => {
          if (routeLive) typedAfterReady++;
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
      inboxGraceMs: 0,
    };

    const sources: AddSources = {
      home: w.home,
      now: () => NOW,
      sessionState: () => 'running',
      agents: () => [{ name: 'lead', agent: 'claude', cwd: w.root, pane: 'pane-1', workspace: 'ws-1', status: 'idle' }],
      workspaces: () => [{ id: 'ws-1' }],
      doctor: {
        onPath: () => '/usr/bin/fake',
        herdr: () => true,
        herdrVersion: () => '0.8.0',
        sessionRunning: () => true,
        version: () => '2.0.0',
        agents: () => [],
        running: () => [],
        now: () => NOW,
        home: w.home,
        loggedIn: () => true,
      } as never,
      launch: {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => ({ pane: 'pane-2', workspace: 'ws-2' }),
        paneRun: () => {
          // Route (MCP inbox listener) becomes live only once the new seat is launched
          routeLive = true;
          const workerDrop = join(w.dir, 'send-drops', 'acme', 'worker');
          mkdirSync(workerDrop, { recursive: true });
          writeListener(workerDrop, {
            v: 1,
            seat: 'worker',
            session: 'acme',
            root: w.root,
            cli: 'codex',
            pid: process.pid,
            ts: NOW.toISOString(),
          });
          return true;
        },
        typeLine: () => true,
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agentPanes: () => ['pane-1', 'pane-2'],
        agentList: () => [
          { name: 'lead', agent: 'claude', cwd: w.root, pane: 'pane-1', workspace: 'ws-1', status: 'idle' },
          ...(routeLive ? [{ name: 'worker', agent: 'codex', cwd: w.root, pane: 'pane-2', workspace: 'ws-2', status: 'idle' }] : []),
        ],
        workspaces: () => [{ id: 'ws-1', label: 'lead' }, { id: 'ws-2', label: 'worker' }],
        workspacePanes: () => ['pane-2'],
        seatStates: () => readState(w.dir).sessions.acme?.seats ?? emptySession().seats,
        processInfo: () => ({ shell: 100, foreground: [100, 200] }),
        classify: () => 'idle',
        paneText: () => CODEX_IDLE,
        foreground: () => ['codex'],
        pressEnter: () => true,
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as never,
      briefSendHost,
    };

    const io = makeIo(w.root, w.home);
    const code = await runAdd(['worker'], io, sources);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(routeLive).toBe(true);
    // No premature "general seat brief was not delivered" error
    expect(io.err).not.toContain('general seat brief was not delivered');
    // Woken exactly once, strictly after the new seat reached ready, with no duplicate
    expect(typedBeforeReady).toBe(0);
    expect(typedAfterReady).toBe(1);
    const log = readFileSync(join(w.dir, 'team.log'), 'utf8');
    expect(log).not.toContain('the general seat brief was not delivered');
  });
});
