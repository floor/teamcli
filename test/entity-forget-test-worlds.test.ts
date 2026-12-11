import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { issueOwnerGeneralGrant } from '../src/client/general-grant.ts';
import { clientKeyDir, newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { runDown, type DownSources } from '../src/commands/down.ts';
import { runForget } from '../src/commands/forget.ts';
import type { Io } from '../src/io.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';

const NOW = new Date('2026-12-11T21:00:00Z');
const OLD = '2026-11-01T12:00:00.000Z';
const RECENT = '2026-12-10T12:00:00.000Z';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function gitInit(root: string): void {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
}

function makeIo(cwd: string, home: string, caller: Caller): Io & { out: string; err: string } {
  const rec = {
    cwd,
    env: { HOME: home, PATH: process.env.PATH },
    stdinIsTTY: false,
    caller,
    out: '',
    err: '',
    stdout(s: string) { rec.out += s; },
    stderr(s: string) { rec.err += s; },
  };
  return rec;
}

function makeWorld(opts: { withGeneralGrant?: boolean; targetActivity?: string; targetEntity?: string | null; targetOutside?: boolean; noRemote?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'entity-forget-')));
  dirs.push(base);
  const home = join(base, 'home');
  const mainRoot = join(base, 'acme');
  const targetRoot = opts.targetOutside
    ? join(base, 'outside-team')
    : join(mainRoot, 'worktrees', 'test-world');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  gitInit(mainRoot);
  gitInit(targetRoot);

  // Main entity team (acme)
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
  writeFileSync(join(mainRoot, '.agents', 'team.yaml'), `format: 1
project: acme
entity: acme
session: acme
coordinator: orchestrator
operator: orchestrator
lobby: ${lobby}
trust:
  - ${mainRoot}
  - ${lobby}
workspace:
  mode: shared
seats:
  - name: orchestrator
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5
  - name: worker
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5
`);
  updateState(join(mainRoot, '.agents'), (s) => {
    (s.sessions.acme ??= emptySession()).seats.orchestrator = { stage: 'ready', pane: 'pane-main', workspace: 'w1' };
    s.sessions.acme.seats.worker = { stage: 'ready', pane: 'pane-worker', workspace: 'w2' };
  });
  const mainId = teamIdOf(mainRoot);
  const orchAgent = registerAgent(home, {
    name: 'orchestrator',
    signing: { model: 'Claude Opus', version: '5.5', role: 'coordinator' },
    lab: 'anthropic',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude --model claude-opus-5-5',
    mcp: [],
    skills: [],
    reach: { team: mainId, seat: 'orchestrator', session: 'acme', pane: 'pane-main', address: null, agent_session: null },
    lifecycle: 'running',
    by: 'test',
  });
  upsertTeam(home, mainId, {
    root: mainRoot,
    project: 'acme',
    entity: 'acme',
    session: 'acme',
    lobby,
    lifecycle: 'running',
    roster: [
      { seat: 'orchestrator', role: 'coordinator', leads: true, agent: orchAgent.id },
      { seat: 'worker', role: 'implementer', agent: 'agt_000000000002' },
    ],
    at: OLD,
  });

  // Target test world (inactive by default, entity-less legacy registration inside mainRoot)
  mkdirSync(join(targetRoot, '.agents'), { recursive: true });
  writeFileSync(join(targetRoot, '.agents', 'team.yaml'), `format: 1
project: test-world
${opts.targetEntity ? `entity: ${opts.targetEntity}\n` : ''}session: test-world
coordinator: orchestrator
operator: orchestrator
lobby: ${lobby}
trust:
  - ${targetRoot}
  - ${lobby}
workspace:
  mode: shared
seats:
  - name: orchestrator
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5
  - name: worker-codex
    role: implementer
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    cwd: .
    launch: codex -m gpt-6.1-sol
`);
  writeFileSync(join(targetRoot, '.gitignore'), '.agents/team.state.json\n.agents/team.log\n');
  execFileSync('git', ['add', '.gitignore', '.agents/team.yaml'], { cwd: targetRoot });
  execFileSync('git', ['commit', '-q', '-m', 'add team config'], { cwd: targetRoot });
  if (opts.noRemote !== true) {
    const bareOrigin = join(base, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', bareOrigin]);
    execFileSync('git', ['remote', 'add', 'origin', bareOrigin], { cwd: targetRoot });
    execFileSync('git', ['push', '-q', '-u', 'origin', 'main'], { cwd: targetRoot });
  }
  const ts = opts.targetActivity ?? OLD;
  const targetId = teamIdOf(targetRoot);
  upsertTeam(home, targetId, {
    root: targetRoot,
    project: 'test-world',
    entity: opts.targetEntity === undefined ? null : opts.targetEntity,
    session: 'test-world',
    lobby,
    at: ts,
  });

  if (opts.withGeneralGrant !== false) {
    const pair = newClientKeyPair();
    const keyDir = clientKeyDir(home, 'entity-main-client');
    writeClientKeyFiles(keyDir, pair);
    const issued = issueOwnerGeneralGrant(home, {
      clientId: 'entity-main-client',
      publicKey: pair.publicKey,
      entities: ['*'],
      ops: ['*'],
      mayIssue: false,
      expires: new Date(NOW.getTime() + 7 * 86_400_000),
    }, NOW);
    if (!issued.ok) throw new Error(issued.why);
  }

  const mainCaller: Caller = { kind: 'seat', name: 'orchestrator', pane: 'pane-main', session: 'acme' };
  const workerCaller: Caller = { kind: 'seat', name: 'worker', pane: 'pane-worker', session: 'acme' };
  return { home, mainRoot, targetRoot, targetId, mainCaller, workerCaller };
}

describe('entity main forgets inactive test teams and stops unlaunched test worlds', () => {
  test('entity main forgets an inactive team inside its checkout by checkout path under general grant (dev mode off)', async () => {
    const w = makeWorld({ withGeneralGrant: true, targetActivity: OLD, targetEntity: null });
    const dryIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const dryCode = await runForget([w.targetRoot, '--dry-run'], dryIo, {
      home: w.home,
      now: () => NOW,
      sessionState: () => 'stopped',
    });
    expect(dryCode, `${dryIo.out}\n${dryIo.err}`).toBe(0);
    expect(dryIo.out).toContain('would forget');
    expect(dryIo.out).toContain('test-world');

    const realIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const realCode = await runForget([w.targetRoot], realIo, {
      home: w.home,
      now: () => NOW,
      sessionState: () => 'stopped',
    });
    expect(realCode, `${realIo.out}\n${realIo.err}`).toBe(0);
    expect(getTeam(w.home, w.targetId)).toBeNull();
  });

  test('forget still refuses active teams, teams outside the entity checkout, and non-main callers', async () => {
    // Active team (< 14 days)
    const active = makeWorld({ withGeneralGrant: true, targetActivity: RECENT });
    const io1 = makeIo(active.mainRoot, active.home, active.mainCaller);
    expect(await runForget([active.targetRoot, '--dry-run'], io1, {
      home: active.home, now: () => NOW, sessionState: () => 'stopped',
    })).toBe(1);
    expect(io1.err).toContain('less than 14 days');

    // Outside checkout
    const outside = makeWorld({ withGeneralGrant: true, targetActivity: OLD, targetOutside: true, targetEntity: null });
    const io2 = makeIo(outside.mainRoot, outside.home, outside.mainCaller);
    expect(await runForget([outside.targetRoot, '--dry-run'], io2, {
      home: outside.home, now: () => NOW, sessionState: () => 'stopped',
    })).toBe(1);
    expect(io2.err).toContain('must be inside');

    // Non-main caller
    const nonMain = makeWorld({ withGeneralGrant: true, targetActivity: OLD });
    const io3 = makeIo(nonMain.mainRoot, nonMain.home, nonMain.workerCaller);
    expect(await runForget([nonMain.targetRoot, '--dry-run'], io3, {
      home: nonMain.home, now: () => NOW, sessionState: () => 'stopped',
    })).toBe(1);
  });

  test('entity main stops an inactive test world whose panes TeamCLI did not launch via session stop (no --abandon, no typing)', async () => {
    const w = makeWorld({ withGeneralGrant: true, targetActivity: OLD, targetEntity: null });
    updateState(join(w.targetRoot, '.agents'), (s) => {
      (s.sessions['test-world'] ??= emptySession()).seats['worker-codex'] = {
        stage: 'ready',
        pane: 'pane-foreign',
        workspace: 'w2',
        launched: { shell: 999, cli: [1000] },
      };
    });

    const stoppedSessions: string[] = [];
    const deletedSessions: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let running = true;

    const sources: DownSources = {
      home: w.home,
      now: () => NOW,
      sessionRunning: () => running,
      sessionState: () => (running ? 'running' : 'stopped'),
      agents: () => [{ name: null, agent: 'codex', pane: 'pane-foreign', workspace: 'w2', status: 'idle', cwd: w.targetRoot }],
      screen: () => ({ kind: 'idle' }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => ['codex'],
      processes: () => ({ shell: 555, foreground: [556] }),
      launch: {
        stopSession: (name: string) => { stoppedSessions.push(name); running = false; return true; },
        deleteSession: (name: string) => { deletedSessions.push(name); return true; },
        closeWorkspace: () => true,
        kill: () => true,
        typeLine: (_s: string, _p: string, text: string) => { typed.push(text); return true; },
        sendKey: (_s: string, _p: string, key: string) => { keys.push(key); return true; },
        agentPanes: () => [],
        sleep: async () => {},
      },
    } as unknown as DownSources;

    // Owner-only flag --abandon stays refused for entity main
    const abandonIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    expect(await runDown(['--team', 'test-world', '--abandon'], abandonIo, sources)).toBe(1);
    expect(stoppedSessions).toEqual([]);

    // Dry-run plans stopping the session
    const dryIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const dryCode = await runDown(['--team', 'test-world', '--dry-run'], dryIo, sources);
    expect(dryCode, `${dryIo.out}\n${dryIo.err}`).toBe(0);
    expect(dryIo.out).toContain('session stop');
    expect(stoppedSessions).toEqual([]);

    // Real down closes the session via adapter stopSession, with zero typing
    const realIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const realCode = await runDown(['--team', 'test-world'], realIo, sources);
    expect(realCode, `${realIo.out}\n${realIo.err}`).toBe(0);
    expect(stoppedSessions).toEqual(['test-world']);
    expect(deletedSessions).toEqual(['test-world']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
  });

  test('clean local git worktree with no upstream/remotes can be forgotten; dirty one still refuses', async () => {
    const w = makeWorld({ withGeneralGrant: true, targetActivity: OLD, targetEntity: null, noRemote: true });

    const cleanIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const cleanCode = await runForget([w.targetRoot, '--dry-run'], cleanIo, {
      home: w.home,
      now: () => NOW,
      sessionState: () => 'stopped',
    });
    expect(cleanCode, `${cleanIo.out}\n${cleanIo.err}`).toBe(0);
    expect(cleanIo.out).toContain('would forget');

    // Adding an untracked file must still refuse
    writeFileSync(join(w.targetRoot, 'unsaved.txt'), 'draft\n');
    const dirtyIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const dirtyCode = await runForget([w.targetRoot, '--dry-run'], dirtyIo, {
      home: w.home,
      now: () => NOW,
      sessionState: () => 'stopped',
    });
    expect(dirtyCode).toBe(1);
    expect(dirtyIo.err).toContain('uncommitted files');
  });

  test('down --dry-run and real down stop a local-only test world whose 1 unlaunched agent holds a declared seat name', async () => {
    const w = makeWorld({ withGeneralGrant: true, targetActivity: OLD, targetEntity: null, noRemote: true });

    const stoppedSessions: string[] = [];
    const deletedSessions: string[] = [];
    const typed: string[] = [];
    const keys: string[] = [];
    let running = true;

    // 1 agent in the session holding a declared seat name (`orchestrator`), NOT launched by TeamCLI
    const sources: DownSources = {
      home: w.home,
      now: () => NOW,
      sessionRunning: () => running,
      sessionState: () => (running ? 'running' : 'stopped'),
      agents: () => [{ name: 'orchestrator', agent: 'claude', pane: 'pane-unlaunched', workspace: 'ws-1', status: 'idle', cwd: w.targetRoot }],
      screen: () => ({ kind: 'unknown' }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => ['claude'],
      processes: () => ({ shell: 777, foreground: [778] }),
      launch: {
        stopSession: (name: string) => { stoppedSessions.push(name); running = false; return true; },
        deleteSession: (name: string) => { deletedSessions.push(name); return true; },
        closeWorkspace: () => true,
        kill: () => true,
        typeLine: (_s: string, _p: string, text: string) => { typed.push(text); return true; },
        sendKey: (_s: string, _p: string, key: string) => { keys.push(key); return true; },
        agentPanes: () => [],
        sleep: async () => {},
      },
    } as unknown as DownSources;

    const dryIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const dryCode = await runDown(['--team', 'test-world', '--dry-run'], dryIo, sources);
    expect(dryCode, `${dryIo.out}\n${dryIo.err}`).toBe(0);
    expect(dryIo.out).toContain('session stop');
    expect(dryIo.out).not.toContain('not stopped');

    const realIo = makeIo(w.mainRoot, w.home, w.mainCaller);
    const realCode = await runDown(['--team', 'test-world'], realIo, sources);
    expect(realCode, `${realIo.out}\n${realIo.err}`).toBe(0);
    expect(stoppedSessions).toEqual(['test-world']);
    expect(deletedSessions).toEqual(['test-world']);
    expect(typed).toEqual([]);
    expect(keys).toEqual([]);
  });
});
