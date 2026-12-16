// Shared screen-plus-host reading in status and swap:
// - team status uses readScreenHost only to resolve an explicit `unknown` host word from a
//   recognised screen, keeping every known-host display rule untouched;
// - team swap uses the full stop decision (observeSwap, preset swap, queued swap) so a seat
//   right after launch (host unknown, screen idle) is accepted cleanly;
// - a cross-CLI swap delivers its general brief against the launched declaration's CLI rather
//   than the replaced CLI.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { runSwap } from '../src/commands/swap.ts';
import type { RestartSources } from '../src/commands/restart.ts';
import type { SendHost } from '../src/commands/send.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { Io } from '../src/io.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { conditionOfRow, readSeatState } from '../src/status/state-reading.ts';
import { installKey } from '../src/store/keys.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { enqueueSwap } from '../src/swap/queue.ts';
import { observeSwap } from '../src/swap/run.ts';
import { readScreen } from '../src/watch/screen.ts';
import { gitEnv } from './helpers.ts';

const TEST_KEY = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8'));
const CLAUDE_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'claude-code', '2.1.289', 'idle-suggestion-plain.txt'), 'utf8');
const CLAUDE_WORKING = readFileSync(join(import.meta.dir, 'fixtures', 'claude-code', '2.1.302', 'working.txt'), 'utf8');
const CLAUDE_SCROLLED = readFileSync(join(import.meta.dir, 'fixtures', 'claude-code', 'scrolled-shortcuts.txt'), 'utf8');
const CODEX_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'codex', '0.167.0', 'idle.txt'), 'utf8');
const AGY_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'antigravity', '1.5.30', 'idle-high.txt'), 'utf8');
const AGY_WORKING = readFileSync(join(import.meta.dir, 'fixtures', 'antigravity', '1.5.30', 'working-spinner.txt'), 'utf8');
const CLAUDE_DRAFT = `${'─'.repeat(40)}\n❯ finish this note\n${'─'.repeat(40)}\n  main · …/acme · Opus 5.5 · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on\n`;
const CLAUDE_MODEL_ERROR = `There's an issue with the selected model (claude-opus-5-5). It may not exist or you may not have access to it. Run --model to pick a different model.\n${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  main · …/acme · Opus 5.5 · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on\n`;

const NOW = new Date('2026-12-16T18:00:00.000Z');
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

function makeRepoWorld(yaml: string, opts?: { briefMessage?: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'screen-host-slice-b-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  const sockets = join(base, 'sockets');
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { recursive: true });
  mkdirSync(sockets, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, env: gitEnv() });
  writeFileSync(join(root, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, env: gitEnv() });
  installKey(home, TEST_KEY);

  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  writeApproval(storePath('acme', root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);
  if (opts?.briefMessage) {
    const set = writePolicySet(home, { level: 'team', target: root, teamRoot: root, name: 'brief-transport', value: 'message' }, { now: NOW });
    if (!set.ok) throw new Error(set.why);
  }
  return { base, home, root, dir, sockets, file, team: parsed.team };
}

describe('team status resolves an unknown host word from a recognised screen while keeping known-host rules', () => {
  test('readSeatState resolves status=unknown across recognised screens without setting odd', () => {
    const idle = readSeatState({ cli: 'claude-code', name: 'worker', status: 'unknown', screenText: CLAUDE_IDLE, unsentSince: undefined, now: NOW });
    expect(idle.state).toBe('ready');
    expect(idle.odd).toBeUndefined();
    expect(idle.unread).toBeUndefined();
    expect(conditionOfRow(idle)).toEqual({ state: 'ready', reason: null, reason_text: null, since: null });

    const working = readSeatState({ cli: 'claude-code', name: 'worker', status: 'unknown', screenText: CLAUDE_WORKING, unsentSince: undefined, now: NOW });
    expect(working.state).toBe('working');
    expect(working.odd).toBeUndefined();

    const draft = readSeatState({ cli: 'claude-code', name: 'worker', status: 'unknown', screenText: CLAUDE_DRAFT, unsentSince: '2026-12-16T17:59:00.000Z', now: NOW });
    expect(draft.state).toBe('draft 1m');
    expect(draft.odd).toBeUndefined();

    const modelErr = readSeatState({ cli: 'claude-code', name: 'worker', status: 'unknown', screenText: CLAUDE_MODEL_ERROR, unsentSince: undefined, now: NOW });
    expect(modelErr.state).toBe('blocked: model error');
    expect(modelErr.odd).toBeUndefined();
  });

  test('readSeatState keeps unknown for unrecognised or scrolled screens and non-unknown host words', () => {
    const unrecognised = readSeatState({ cli: 'claude-code', name: 'worker', status: 'unknown', screenText: 'Unrecognised terminal output\n', unsentSince: undefined, now: NOW });
    expect(unrecognised.state).toBe('unknown');
    expect(unrecognised.odd).toBe('unknown');

    const scrolled = readSeatState({ cli: 'claude-code', name: 'worker', status: 'unknown', screenText: CLAUDE_SCROLLED, unsentSince: undefined, now: NOW });
    expect(scrolled.state).toBe('unknown');
    expect(scrolled.odd).toBe('unknown');

    const emptyHost = readSeatState({ cli: 'claude-code', name: 'worker', status: '', screenText: CLAUDE_IDLE, unsentSince: undefined, now: NOW });
    expect(emptyHost.state).toBe('unknown');
    expect(emptyHost.odd).toBeUndefined();

    const bogusHost = readSeatState({ cli: 'claude-code', name: 'worker', status: 'bogus', screenText: CLAUDE_IDLE, unsentSince: undefined, now: NOW });
    expect(bogusHost.state).toBe('unknown');
    expect(bogusHost.odd).toBe('bogus');
  });

  test('readSeatState preserves known-host display rules unchanged', () => {
    const idleUnrecognised = readSeatState({ cli: 'claude-code', name: 'worker', status: 'idle', screenText: 'Unrecognised terminal output\n', unsentSince: undefined, now: NOW });
    expect(idleUnrecognised.state).toBe('ready: screen not recognised');
    expect(idleUnrecognised.unread).toBe(true);

    const workingBlank = readSeatState({ cli: 'claude-code', name: 'worker', status: 'working', screenText: '', unsentSince: undefined, now: NOW });
    expect(workingBlank.state).toBe('unknown: screen unread');
    expect(workingBlank.unread).toBe(true);

    const doneIdle = readSeatState({ cli: 'claude-code', name: 'worker', status: 'done', screenText: CLAUDE_IDLE, unsentSince: undefined, now: NOW });
    expect(doneIdle.state).toBe('ready');
    expect(doneIdle.unread).toBeUndefined();
  });

  test('team status --json reports ready with no unknown-status note when host reports unknown over an idle screen', async () => {
    const yaml = `format: 1
project: acme
operator: lead
workspace:
  mode: shared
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
`;
    const w = makeRepoWorld(yaml);
    updateState(w.dir, (state) => {
      state.sessions.acme = {
        ...emptySession(),
        seats: {
          lead: {
            stage: 'ready',
            pane: 'pane-lead-1',
            workspace: 'ws-lead-1',
            cli: 'claude-code',
            model: 'Claude Opus',
            version: '5.5',
            start_cwd: w.root,
            launched: { shell: 100, cli: [200] },
          },
        },
      };
    });
    const sources: StatusSources = {
      live: () => ({
        running: true,
        agents: [{ name: 'lead', agent: 'claude', pane: 'pane-lead-1', workspace: 'ws-lead-1', status: 'unknown', cwd: w.root }],
        workspaces: [{ id: 'ws-lead-1', label: 'lead' }],
        screens: { 'pane-lead-1': CLAUDE_IDLE },
        processes: { 'pane-lead-1': { shell: 100, foreground: [100, 200] } },
      }),
      branch: () => 'main',
      standing: () => approvalStanding(w.root, w.home),
      now: () => NOW,
      home: w.home,
    };
    const io = makeIo(w.root, w.home);
    const code = await runStatus(['--json'], io, sources);
    expect(code === 0 || code === 1, `${io.out}\n${io.err}`).toBe(true);
    const doc = JSON.parse(io.out) as {
      rows: Array<{ name: string; state_text: string; seat_condition: { state: string } }>;
      notes: string[];
    };
    const row = doc.rows.find((candidate) => candidate.name === 'lead');
    expect(row?.state_text).toBe('ready');
    expect(row?.seat_condition.state).toBe('ready');
    expect(doc.notes.some((note) => note.includes('herdr reports the status "unknown"'))).toBe(false);
  });
});

describe('team swap uses the full stop decision from screen-host', () => {
  const BASE_YAML = `format: 1
project: acme
operator: lead
workspace:
  mode: shared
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

  function makeObserveSources(home: string, root: string, status: string, screenKind: ReturnType<typeof readScreen>['kind']): RestartSources {
    return {
      home,
      now: () => NOW,
      agents: () => [{ name: 'worker', agent: 'codex', pane: 'pane-worker-1', workspace: 'ws-worker-1', status, cwd: root }],
      screen: () => ({ kind: screenKind } as ReturnType<typeof readScreen>),
      foreground: () => ['codex'],
      foregroundCwd: () => root,
      shellBack: () => false,
    } as unknown as RestartSources;
  }

  test('observeSwap admits unknown host + idle screen as a boundary and rejects unrecognised, scrolled, blocked or unreadable host states', () => {
    const w = makeRepoWorld(BASE_YAML);
    const worker = w.team.seats.find((seat) => seat.name === 'worker')!;

    const settlingIdle = observeSwap(makeObserveSources(w.home, w.root, 'unknown', 'idle'), 'acme', worker, w.root, NOW, 'acme');
    expect(settlingIdle).toMatchObject({ running: true, quiet: true, working: false, prompt: false, unsent: false, boundary: true });

    const idleUnrecognised = observeSwap(makeObserveSources(w.home, w.root, 'idle', 'unknown'), 'acme', worker, w.root, NOW, 'acme');
    expect(idleUnrecognised).toMatchObject({ running: true, quiet: false, working: false, prompt: false, unsent: false, boundary: false });

    const idleScrolled = observeSwap(makeObserveSources(w.home, w.root, 'idle', 'scroll back'), 'acme', worker, w.root, NOW, 'acme');
    expect(idleScrolled).toMatchObject({ running: true, quiet: false, working: false, prompt: false, unsent: false, boundary: false });

    const hostBlocked = observeSwap(makeObserveSources(w.home, w.root, 'blocked', 'idle'), 'acme', worker, w.root, NOW, 'acme');
    expect(hostBlocked).toMatchObject({ running: true, quiet: false, working: false, prompt: true, unsent: false, boundary: false });

    const hostWorking = observeSwap(makeObserveSources(w.home, w.root, 'working', 'idle'), 'acme', worker, w.root, NOW, 'acme');
    expect(hostWorking).toMatchObject({ running: true, quiet: false, working: true, prompt: false, unsent: false, boundary: false });

    const hostUnreadable = observeSwap(makeObserveSources(w.home, w.root, '', 'idle'), 'acme', worker, w.root, NOW, 'acme');
    expect(hostUnreadable).toMatchObject({ running: true, quiet: false, working: false, prompt: false, unsent: false, boundary: false });

    const unknownUnsent = observeSwap(makeObserveSources(w.home, w.root, 'unknown', 'unsent'), 'acme', worker, w.root, NOW, 'acme');
    expect(unknownUnsent).toMatchObject({ running: true, quiet: false, working: false, prompt: false, unsent: true, boundary: false });
  });

  function makeSwapHarness(
    w: ReturnType<typeof makeRepoWorld>,
    opts: { initialStatus: string; postLaunchStatus: string; targetCli: 'codex' | 'antigravity' },
  ) {
    updateState(w.dir, (state) => {
      state.sessions.acme = {
        ...emptySession(),
        seats: {
          worker: {
            stage: 'ready',
            pane: 'pane-worker-1',
            workspace: 'ws-worker-1',
            cli: 'codex',
            model: 'GPT Sol',
            version: '6.1',
            start_cwd: w.root,
            launched: { shell: 100, cli: [200] },
          },
        },
      };
    });

    let phase: 'old' | 'stopped' | 'new' = 'old';
    let briefTyped = 0;
    let briefDraft = '';
    let briefWorking = false;
    const newIdle = opts.targetCli === 'antigravity' ? AGY_IDLE : CODEX_IDLE;
    const newWorking = opts.targetCli === 'antigravity' ? AGY_WORKING : CODEX_IDLE;
    const newProc = opts.targetCli === 'antigravity' ? 'agy' : 'codex';
    const curPane = () => (phase === 'new' ? 'pane-worker-2' : 'pane-worker-1');
    const curWs = () => (phase === 'new' ? 'ws-worker-2' : 'ws-worker-1');
    const curStatus = () => (phase === 'old' ? opts.initialStatus : phase === 'new' ? opts.postLaunchStatus : '');
    const curScreenText = () => (phase === 'old' ? CODEX_IDLE : phase === 'new' ? newIdle : `${w.root}\n❯ `);

    const briefSendHost: SendHost = {
      agents: () => (phase === 'stopped'
        ? []
        : [{ name: 'worker', agent: phase === 'new' ? opts.targetCli : 'codex', cwd: w.root, pane: curPane(), workspace: curWs(), status: curStatus() }]),
      processInfo: () => (phase === 'stopped'
        ? { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } }
        : { shell: 100, shellBirth: 1000, foreground: [100, phase === 'new' ? 300 : 200], births: { 100: 1000, [phase === 'new' ? 300 : 200]: phase === 'new' ? 3000 : 2000 } }),
      socketsDir: w.sockets,
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      typedWake: () => ({
        read: () => {
          if (briefWorking) return newWorking;
          if (briefDraft) return newIdle.replace(/^> ?$/m, `> ${briefDraft}`);
          return newIdle;
        },
        prompt: () => {
          briefTyped += 1;
          briefWorking = true;
          return true;
        },
        type: (_pane, text) => {
          briefTyped += 1;
          briefDraft = text;
          return true;
        },
        enter: () => {
          briefWorking = true;
          return true;
        },
        wait: async () => {},
      }),
      native: {
        typeText: () => true,
        pressEnter: () => true,
        status: () => curStatus(),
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
      workspaces: () => (phase === 'stopped' ? [] : [{ id: curWs(), label: 'worker' }]),
      agents: () => (phase === 'stopped'
        ? []
        : [{ name: 'worker', agent: phase === 'new' ? opts.targetCli : 'codex', cwd: w.root, pane: curPane(), workspace: curWs(), status: curStatus() }]),
      screen: (_session, _pane, cli) => (phase === 'stopped' ? { kind: 'unknown' } : readScreen(cli, curScreenText())),
      status: () => (phase === 'stopped' ? null : curStatus()),
      screenText: () => curScreenText(),
      foreground: () => (phase === 'stopped' ? ['zsh'] : [phase === 'new' ? newProc : 'codex']),
      foregroundCwd: () => w.root,
      processes: () => (phase === 'stopped'
        ? { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } }
        : { shell: 100, shellBirth: 1000, foreground: [100, phase === 'new' ? 300 : 200], births: { 100: 1000, [phase === 'new' ? 300 : 200]: phase === 'new' ? 3000 : 2000 } }),
      shellBack: () => phase === 'stopped',
      launch: {
        stopIo: () => ({
          processes: () => (phase === 'stopped'
            ? { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } }
            : { shell: 100, shellBirth: 1000, foreground: [100, 200], births: { 100: 1000, 200: 2000 } }),
          startOf: (pid: number) => (pid === 100 ? 1000 : pid === 200 && phase === 'old' ? 2000 : null),
          readProcess: (pid: number) => (pid === 100 ? { ppid: 1, name: 'zsh' } : pid === 200 && phase === 'old' ? { ppid: 100, name: 'codex' } : null),
          namedHere: () => phase !== 'stopped',
          signal: () => {
            phase = 'stopped';
            return true;
          },
          shellText: () => curScreenText(),
          shellCwd: () => w.root,
          panesOf: () => [curPane()],
          sleep: async () => {},
          now: () => NOW.getTime(),
        }),
        agentPanes: () => (phase === 'stopped' ? [] : [{ name: 'worker', pane: curPane(), workspace: curWs() }]),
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
        version: (cli) => (cli === 'antigravity' ? '1.5.30' : '0.167.0'),
        onPath: () => true,
        loggedIn: () => true,
      },
      upLaunch: {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => {
          phase = 'new';
          return { pane: 'pane-worker-2', workspace: 'ws-worker-2' };
        },
        paneRun: () => {
          phase = 'new';
          return true;
        },
        deliverRules: async () => true,
        typeLine: () => true,
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agents: () => (phase === 'stopped'
          ? []
          : [{ name: 'worker', agent: phase === 'new' ? opts.targetCli : 'codex', cwd: w.root, pane: curPane(), workspace: curWs(), status: curStatus() }]),
        agentStatus: () => (phase === 'stopped' ? null : curStatus()),
        agentPanes: () => (phase === 'stopped' ? [] : [curPane()]),
        classify: (_session: string, _pane: string, cli: string) => (phase === 'stopped' ? 'unknown' : readScreen(cli, curScreenText()).kind),
        paneText: () => curScreenText(),
        processInfo: () => (phase === 'stopped'
          ? { shell: 100, shellBirth: 1000, foreground: [100], births: { 100: 1000 } }
          : { shell: 100, shellBirth: 1000, foreground: [100, phase === 'new' ? 300 : 200], births: { 100: 1000, [phase === 'new' ? 300 : 200]: phase === 'new' ? 3000 : 2000 } }),
        foreground: () => (phase === 'stopped' ? ['zsh'] : [phase === 'new' ? newProc : 'codex']),
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as unknown as RestartSources['upLaunch'],
      briefSendHost,
    };

    return { sources, briefTyped: () => briefTyped };
  }

  test('queued team swap --run completes immediately at boundary when host reports unknown over an idle screen', async () => {
    const w = makeRepoWorld(BASE_YAML);
    enqueueSwap(w.dir, {
      seat: 'worker',
      from: { cli: 'codex', vendor: 'openai', model: 'GPT Sol', version: '6.1', display: 'GPT Sol 6.1' },
      to: { cli: 'antigravity', vendor: 'google', model: 'Gemini Neon', version: '4', display: 'Gemini Neon 4', launch: 'agy --model gemini-4-neon', effort: 'high' },
      reason: 'config',
      waitSeconds: 300,
      waitFor: 'boundary',
      now: NOW,
    });
    const { sources } = makeSwapHarness(w, { initialStatus: 'unknown', postLaunchStatus: 'unknown', targetCli: 'antigravity' });
    const io = makeIo(w.root, w.home);
    const code = await runSwap(['--run', '--json'], io, {
      home: w.home,
      now: NOW,
      sources,
      credentialProbe: () => 'present',
      profileCheckRuns: true,
    });
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { results: Array<{ seat: string; result: string; why?: string }> };
    expect(doc.results).toEqual([expect.objectContaining({ seat: 'worker', result: 'swapped' })]);
  });

  test('preset team swap right after launch (host unknown, screen idle) succeeds and delivers the general brief using the new CLI', async () => {
    const w = makeRepoWorld(BASE_YAML, { briefMessage: true });

    // Dry-run with unreadable host word refuses with host-status cause, not wrong screen.
    const unreadable = makeSwapHarness(w, { initialStatus: '', postLaunchStatus: 'unknown', targetCli: 'antigravity' });
    const dryBadIo = makeIo(w.root, w.home);
    expect(await runSwap(['worker', 'antigravity', '--plain-launch', '--dry-run'], dryBadIo, {
      home: w.home,
      now: NOW,
      sources: unreadable.sources,
      credentialProbe: () => 'present',
      profileCheckRuns: true,
    })).toBe(1);
    expect(dryBadIo.out + dryBadIo.err).toContain('has no readable terminal host status');
    expect(dryBadIo.out + dryBadIo.err).not.toContain('screen the profile does not recognise');

    // Dry-run with host unknown + recognised idle succeeds.
    const settlingDry = makeSwapHarness(w, { initialStatus: 'unknown', postLaunchStatus: 'unknown', targetCli: 'antigravity' });
    const dryOkIo = makeIo(w.root, w.home);
    expect(await runSwap(['worker', 'antigravity', '--plain-launch', '--dry-run'], dryOkIo, {
      home: w.home,
      now: NOW,
      sources: settlingDry.sources,
      credentialProbe: () => 'present',
      profileCheckRuns: true,
    }), `${dryOkIo.out}\n${dryOkIo.err}`).toBe(0);

    // Live cross-CLI swap from codex -> antigravity with host unknown on both panes:
    // stops cleanly AND delivers the general brief via the new antigravity profile (no "first read showed unknown").
    const live = makeSwapHarness(w, { initialStatus: 'unknown', postLaunchStatus: 'unknown', targetCli: 'antigravity' });
    const liveIo = makeIo(w.root, w.home);
    const code = await runSwap(['worker', 'antigravity', '--plain-launch'], liveIo, {
      home: w.home,
      now: NOW,
      sources: live.sources,
      credentialProbe: () => 'present',
      profileCheckRuns: true,
    });
    expect(code, `${liveIo.out}\n${liveIo.err}`).toBe(0);
    expect(liveIo.err).not.toContain('the general seat brief was not delivered');
    expect(liveIo.err).not.toContain('the first read showed unknown');
    expect(live.briefTyped()).toBe(1);
    const log = readFileSync(join(w.dir, 'team.log'), 'utf8');
    expect(log).not.toContain('the first read showed unknown');
    expect(log).not.toContain('the general seat brief was not delivered');
  });

  test('launch readiness treats a readable agentList missing the new pane as unknown, while an unreadable agentList still fails closed', async () => {
    const w = makeRepoWorld(BASE_YAML);
    // Readable agentList returns [] while the fresh pane is starting up (so bound agentStatus
    // returns null just like herdr.agentStatus does) -> recognised idle + live process reaches
    // ready, and renameAgent then lists the named pane.
    const unlisted = makeSwapHarness(w, { initialStatus: 'unknown', postLaunchStatus: 'unknown', targetCli: 'antigravity' });
    let renamed = false;
    const baseAgents = unlisted.sources.upLaunch.agents;
    const baseRename = unlisted.sources.upLaunch.renameAgent;
    unlisted.sources.upLaunch.renameAgent = (session, pane, name) => {
      renamed = true;
      return baseRename(session, pane, name);
    };
    unlisted.sources.upLaunch.agents = (session) => (baseAgents(session) ?? []).filter((agent) => renamed || agent.pane !== 'pane-worker-2');
    unlisted.sources.upLaunch.agentStatus = (_session, pane) => (!renamed && pane === 'pane-worker-2' ? null : 'unknown');
    const okIo = makeIo(w.root, w.home);
    const okCode = await runSwap(['worker', 'antigravity', '--plain-launch'], okIo, {
      home: w.home,
      now: NOW,
      sources: unlisted.sources,
      credentialProbe: () => 'present',
      profileCheckRuns: true,
    });
    expect(okCode, `${okIo.out}\n${okIo.err}`).toBe(0);
    expect(renamed).toBe(true);

    // Unreadable agentList (returns null) must still fail closed on readiness.
    const w2 = makeRepoWorld(BASE_YAML);
    const unreadable = makeSwapHarness(w2, { initialStatus: 'unknown', postLaunchStatus: 'unknown', targetCli: 'antigravity' });
    unreadable.sources.upLaunch.agents = () => null;
    unreadable.sources.upLaunch.agentStatus = () => null;
    const failIo = makeIo(w2.root, w2.home);
    const failCode = await runSwap(['worker', 'antigravity', '--plain-launch'], failIo, {
      home: w2.home,
      now: NOW,
      sources: unreadable.sources,
      credentialProbe: () => 'present',
      profileCheckRuns: true,
    });
    expect(failCode).toBe(1);
    expect(failIo.out + failIo.err).toContain('has no readable terminal host status');
  });
});
