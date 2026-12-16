import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { checkStaffingLimits, runningSummaryOf } from '../src/config/staffing-limits.ts';
import { recordDir } from '../src/commands/messages.ts';
import { runRemove, type RemoveSources } from '../src/commands/remove.ts';
import { runReply } from '../src/commands/reply.ts';
import { realHost, runSend, type SendHost } from '../src/commands/send.ts';
import { runWatch, type WatchSources } from '../src/commands/watch.ts';
import { withSignedIdentity } from '../src/comms/identity.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { getAgent, registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signRecord, stampedPayload, writeRecord } from '../src/send/record.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import type { Live } from '../src/status/compare.ts';
import { keyOf } from '../src/store/keys.ts';
import type { Machine } from '../src/watch/machine.ts';
import { hostedLoop } from './helpers/hosted-watch.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T20:45:00Z');
const IDLE_CODEX = readFileSync(join(import.meta.dir, 'fixtures/codex/0.161.0/idle-hint.txt'), 'utf8');
const FINE: Machine = { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTeamScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'temp-seat-end-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  keyOf(home);

  const teamText = [
    'format: 1',
    'project: demo',
    'entity: acme',
    'session: demo',
    'coordinator: lead',
    'operator: lead',
    `lobby: ${lobby}`,
    'trust:',
    `  - ${root}`,
    `  - ${lobby}`,
    'workspace:',
    '  mode: shared',
    '  base: main',
    'seats:',
    '  - name: lead',
    '    role: orchestrator',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '    cwd: .',
    '  - name: tester-1',
    '    role: tester',
    '    cli: codex',
    '    vendor: openai',
    '    model: GPT Sol',
    '    version: "6.1"',
    '    launch: codex',
    '    cwd: .',
  ].join('\n') + '\n';
  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(file, teamText);

  updateState(join(root, '.agents'), (state) => {
    const session = (state.sessions.demo ??= emptySession());
    session.seats.lead = { stage: 'ready', pane: 'pane-1', workspace: 'w1' };
    session.seats['tester-1'] = { stage: 'ready', pane: 'pane-2', workspace: 'w2' };
    session.seats['tester-1-tmp-01'] = {
      stage: 'ready',
      pane: 'pane-3',
      workspace: 'w3',
      cli: 'codex',
      worked: true,
      temporary: { like: 'tester-1', until: 'result:done.md' },
      codex_endpoint: {
        url: 'unix:///tmp/fake-codex-ep.sock',
        pid: 999999,
        started_at: NOW.toISOString(),
        binding: 'bind-temp-1',
      },
    };
  });

  const teamId = teamIdOf(root);
  const leadAgent = registerAgent(home, {
    name: 'lead',
    signing: { model: 'Claude Opus', version: '5.5', role: 'orchestrator' },
    lab: 'anthropic',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude',
    reach: { team: teamId, seat: 'lead', session: 'demo', pane: 'pane-1', address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'owner',
  });
  const tempAgent = registerAgent(home, {
    name: 'tester-1-tmp-01',
    signing: { model: 'GPT Sol', version: '6.1', role: 'tester' },
    lab: 'openai',
    cli: 'codex',
    launcher: null,
    launch: 'codex',
    reach: { team: teamId, seat: 'tester-1-tmp-01', session: 'demo', pane: 'pane-3', address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'owner',
  });
  upsertTeam(home, teamId, {
    project: 'demo',
    entity: 'acme',
    root,
    session: 'demo',
    roster: [
      { seat: 'lead', agent: leadAgent.id, role: 'orchestrator', leads: true },
      { seat: 'tester-1-tmp-01', agent: tempAgent.id, role: 'tester' },
    ],
  });

  const standing = (r: string) => {
    const parsed = validateTeamFile(teamText);
    return parsed.ok ? verifiedOf(parsed.team, teamText, r) : { kind: 'none' as const };
  };

  return { base, home, root, file, teamText, leadAgent, tempAgent, standing };
}

describe('temporary seat lifecycle at --until and lead remove', () => {
  test('when --until result file exists and seat is free, watch closes pane, stops endpoint, drops state, and retires agent in one step', async () => {
    const { home, root, file, tempAgent, standing } = makeTeamScene();
    writeFileSync(join(root, 'done.md'), 'done\n');

    const tmpHerdr: HerdrAgent = { name: 'tester-1-tmp-01', agent: 'codex', pane: 'pane-3', workspace: 'w3', status: 'idle', cwd: root };
    const leadHerdr: HerdrAgent = { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'working', cwd: root };
    const live: Live = {
      running: true,
      agents: [leadHerdr, tmpHerdr],
      workspaces: [{ id: 'w1', label: 'lead' }, { id: 'w3', label: 'tester-1-tmp-01' }],
      screens: { 'pane-1': IDLE_CODEX, 'pane-3': IDLE_CODEX },
    };

    const stoppedPanes: string[] = [];
    const stoppedEndpoints: string[] = [];
    const watchSources: WatchSources = {
      hosted: hostedLoop(),
      home,
      live: () => live,
      machine: () => FINE,
      standing,
      readChecks: () => [],
      screen: () => IDLE_CODEX,
      status: () => 'idle',
      foreground: () => ['codex'],
      typeText: () => true,
      pressEnter: () => true,
      sleep: async () => {},
      notify: () => {},
      now: () => NOW,
      wait: async () => false,
      alive: () => false,
      pid: 7,
      stopSeat: async (_session, seat) => {
        stoppedPanes.push(seat.name);
        return true;
      },
      codexEndpoint: {
        stop: ({ dir, session, seat }) => {
          stoppedEndpoints.push(seat);
          updateState(dir, (f) => {
            const s = f.sessions[session]?.seats[seat];
            if (s) delete s.codex_endpoint;
          });
          return { stopped: true };
        },
      },
    };

    const io = testIo(root, { kind: 'owner' });
    await runWatch(['--file', file, '--no-nudge'], io, watchSources);

    expect(stoppedPanes).toEqual(['tester-1-tmp-01']);
    expect(stoppedEndpoints).toEqual(['tester-1-tmp-01']);
    expect(readState(join(root, '.agents')).sessions.demo?.seats['tester-1-tmp-01']).toBeUndefined();
    expect(getAgent(home, tempAgent.id)?.lifecycle).toBe('retired');
  });

  test('temporary seat stays addressable by send and reply even after its --until result file exists', async () => {
    const { base, home, root, tempAgent } = makeTeamScene();
    writeFileSync(join(root, 'done.md'), 'done\n');

    const sendHost: SendHost = {
      ...realHost,
      home,
      now: () => NOW,
      agents: () => [
        { name: 'lead', pane: 'pane-1' },
        { name: 'tester-1', pane: 'pane-2' },
        { name: 'tester-1-tmp-01', pane: 'pane-3' },
      ],
      processInfo: () => ({ shell: 100, foreground: [200] }),
      socketsDir: join(base, 'sockets'),
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      native: {
        typeText: () => true,
        pressEnter: () => true,
        status: () => 'idle',
        paneText: () => IDLE_CODEX,
        wait: async () => {},
      },
    };
    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };

    const sendIo = testIo(root, leadCaller);
    const sendCode = await runSend(['--dry-run', 'tester-1-tmp-01', 'still reachable'], sendIo, sendHost);
    expect(sendCode, sendIo.out + sendIo.err).toBe(0);

    const leadDropDir = recordDir(root, 'demo', 'lead');
    mkdirSync(leadDropDir, { recursive: true, mode: 0o700 });
    const msgId = '55555555-5555-4555-8555-555555555555';
    const payload = withSignedIdentity(stampedPayload({
      kind: 'message',
      id: msgId,
      to: 'lead',
      to_id: null,
      root,
      session: 'demo',
      at: NOW.toISOString(),
      body: 'from tester-1-tmp-01 — admitted by: same team\n\nresult written',
      from: 'tester-1-tmp-01',
      from_id: tempAgent.id,
      rule: 'same team',
      thread: msgId,
      lvl: 3,
    }, home), home);
    expect(writeRecord(leadDropDir, signRecord(payload, home)).ok).toBe(true);

    const replyIo = testIo(root, leadCaller);
    const replyCode = await runReply([msgId, 'got it'], replyIo, { home, now: () => NOW, send: sendHost });
    expect(replyCode, replyIo.out + replyIo.err).toBe(0);
  });

  test('team lead removes a temporary seat with plain team remove (no owner, no --abandon), stopping pane and endpoint', async () => {
    const { home, root, tempAgent, standing } = makeTeamScene();
    writeFileSync(join(root, 'done.md'), 'done\n');

    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };
    const closedWorkspaces: string[] = [];
    const stoppedEndpoints: string[] = [];
    let liveAgents: HerdrAgent[] = [
      { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'working', cwd: root },
      { name: 'tester-1-tmp-01', agent: 'codex', pane: 'pane-3', workspace: 'w3', status: 'idle', cwd: root },
    ];
    let exited = false;

    const removeSources: RemoveSources = {
      home,
      now: () => NOW,
      sessionRunning: () => true,
      agents: () => liveAgents,
      alive: () => false,
      screen: () => ({ kind: 'idle' }),
      screenText: () => IDLE_CODEX,
      status: () => 'idle',
      foreground: () => (exited ? ['zsh'] : ['codex']),
      processes: () => ({ shell: 100, foreground: exited ? [100] : [200] }),
      standing,
      codexEndpoint: {
        stop: ({ dir, session, seat }) => {
          stoppedEndpoints.push(seat);
          updateState(dir, (f) => {
            const s = f.sessions[session]?.seats[seat];
            if (s) delete s.codex_endpoint;
          });
          return { stopped: true };
        },
      },
      launch: {
        typeText: () => true,
        sendKey: () => true,
        pressEnter: () => true,
        stopSession: () => true,
        deleteSession: () => true,
        kill: () => true,
        now: () => NOW,
        agentPanes: () => (exited ? ['pane-1'] : ['pane-1', 'pane-3']),
        closeWorkspace: (_session, workspace) => {
          closedWorkspaces.push(workspace);
          return true;
        },
        stopIo: () => ({
          processes: () => ({ shell: 100, foreground: exited ? [100] : [200] }),
          startOf: (pid) => (pid === 100 ? 1000 : 2000),
          readProcess: (pid) => (pid === 100 ? { ppid: 1, name: 'zsh' } : exited ? null : { ppid: 100, name: 'codex' }),
          namedHere: () => true,
          signal: () => {
            exited = true;
            liveAgents = liveAgents.filter((a) => a.name !== 'tester-1-tmp-01');
            return true;
          },
          shellText: () => '~/repo\n❯ ',
          panesOf: () => ['pane-3'],
          alive: () => !exited,
          sleep: async () => {},
          now: () => NOW.getTime(),
        }),
        sleep: async () => {},
      },
    };

    const dryIo = testIo(root, leadCaller);
    const dryCode = await runRemove(['tester-1-tmp-01', '--dry-run'], dryIo, removeSources);
    expect(dryCode, dryIo.out + dryIo.err).toBe(0);
    expect(dryIo.out).toContain('would remove temporary tester-1-tmp-01');

    const io = testIo(root, leadCaller);
    const code = await runRemove(['tester-1-tmp-01'], io, removeSources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).toContain('removed temporary tester-1-tmp-01');
    expect(closedWorkspaces).toEqual(['w3']);
    expect(stoppedEndpoints).toEqual(['tester-1-tmp-01']);
    expect(readState(join(root, '.agents')).sessions.demo?.seats['tester-1-tmp-01']).toBeUndefined();
    expect(getAgent(home, tempAgent.id)?.lifecycle).toBe('retired');
  });

  test('team lead removes an already-exited temporary seat whose codex_endpoint is still recorded (no owner, no --abandon)', async () => {
    const { home, root, tempAgent, standing } = makeTeamScene();
    writeFileSync(join(root, 'done.md'), 'done\n');
    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };
    const stoppedEndpoints: string[] = [];

    const removeSources: RemoveSources = {
      home,
      now: () => NOW,
      sessionRunning: () => true,
      agents: () => [
        { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'working', cwd: root },
      ],
      alive: () => false,
      screen: () => ({ kind: 'unknown' }),
      screenText: () => '~/repo\n❯ ',
      status: () => null,
      foreground: () => ['zsh'],
      processes: () => ({ shell: 100, foreground: [100] }),
      standing,
      codexEndpoint: {
        stop: ({ dir, session, seat }) => {
          stoppedEndpoints.push(seat);
          updateState(dir, (f) => {
            const s = f.sessions[session]?.seats[seat];
            if (s) delete s.codex_endpoint;
          });
          return { stopped: true };
        },
      },
    };

    const io = testIo(root, leadCaller);
    const code = await runRemove(['tester-1-tmp-01'], io, removeSources);
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).toContain('removed temporary tester-1-tmp-01');
    expect(stoppedEndpoints).toEqual(['tester-1-tmp-01']);
    expect(readState(join(root, '.agents')).sessions.demo?.seats['tester-1-tmp-01']).toBeUndefined();
    expect(getAgent(home, tempAgent.id)?.lifecycle).toBe('retired');
  });

  test('ending an exited --until temporary seat stops a recorded endpoint exactly once before the state drop even when stop does not mutate state', async () => {
    const { home, root, file, teamText, tempAgent, standing } = makeTeamScene();
    writeFileSync(join(root, 'done.md'), 'done\n');
    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };
    const seen: { seat: string; recordPresent: boolean; fileUnchanged: boolean }[] = [];

    const makeSources = (stopResult: { stopped: true } | { stopped: false; why: string }): RemoveSources => ({
      home,
      now: () => NOW,
      sessionRunning: () => true,
      agents: () => [
        { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'working', cwd: root },
      ],
      alive: () => false,
      screen: () => ({ kind: 'unknown' }),
      screenText: () => '~/repo\n❯ ',
      status: () => null,
      foreground: () => ['zsh'],
      processes: () => ({ shell: 100, foreground: [100] }),
      standing,
      codexEndpoint: {
        stop: ({ dir, session, seat }) => {
          seen.push({
            seat,
            recordPresent: readState(dir).sessions[session]?.seats[seat]?.codex_endpoint !== undefined,
            fileUnchanged: readFileSync(file, 'utf8') === teamText,
          });
          return stopResult;
        },
      },
    });

    // Refused stop: fails once with remove.endpoint before touching state or the team file.
    const failIo = testIo(root, leadCaller);
    expect(await runRemove(['tester-1-tmp-01', '--json'], failIo, makeSources({ stopped: false, why: 'not proven' }))).toBe(1);
    expect(JSON.parse(failIo.out).error.id).toBe('remove.endpoint');
    expect(seen).toEqual([{ seat: 'tester-1-tmp-01', recordPresent: true, fileUnchanged: true }]);
    expect(readState(join(root, '.agents')).sessions.demo?.seats['tester-1-tmp-01']?.codex_endpoint).toBeDefined();
    expect(readFileSync(file, 'utf8')).toBe(teamText);

    // Admitted stop without state mutation: stops exactly once, before state drop, then retires the seat.
    seen.length = 0;
    const io = testIo(root, leadCaller);
    expect(await runRemove(['tester-1-tmp-01'], io, makeSources({ stopped: true }))).toBe(0);
    expect(io.out).toContain('removed temporary tester-1-tmp-01');
    expect(seen).toEqual([{ seat: 'tester-1-tmp-01', recordPresent: true, fileUnchanged: true }]);
    expect(readState(join(root, '.agents')).sessions.demo?.seats['tester-1-tmp-01']).toBeUndefined();
    expect(getAgent(home, tempAgent.id)?.lifecycle).toBe('retired');
  });

  test('declared seat whose state entry carries a stale temporary record is never auto-closed when --until is met', async () => {
    const { home, root, file, standing } = makeTeamScene();
    writeFileSync(join(root, 'done.md'), 'done\n');
    updateState(join(root, '.agents'), (state) => {
      const session = (state.sessions.demo ??= emptySession());
      delete session.seats['tester-1-tmp-01'];
      session.seats['tester-1'] = {
        stage: 'ready',
        pane: 'pane-2',
        workspace: 'w2',
        cli: 'codex',
        worked: true,
        temporary: { like: 'tester-1', until: 'result:done.md' },
      };
    });

    const live: Live = {
      running: true,
      agents: [
        { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'working', cwd: root },
        { name: 'tester-1', agent: 'codex', pane: 'pane-2', workspace: 'w2', status: 'idle', cwd: root },
      ],
      workspaces: [{ id: 'w1', label: 'lead' }, { id: 'w2', label: 'tester-1' }],
      screens: { 'pane-1': IDLE_CODEX, 'pane-2': IDLE_CODEX },
    };

    const stoppedPanes: string[] = [];
    const watchSources: WatchSources = {
      hosted: hostedLoop(),
      home,
      live: () => live,
      machine: () => FINE,
      standing,
      readChecks: () => [],
      screen: () => IDLE_CODEX,
      status: () => 'idle',
      foreground: () => ['codex'],
      typeText: () => true,
      pressEnter: () => true,
      sleep: async () => {},
      notify: () => {},
      now: () => NOW,
      wait: async () => false,
      alive: () => false,
      pid: 7,
      stopSeat: async (_session, seat) => {
        stoppedPanes.push(seat.name);
        return true;
      },
    };

    const io = testIo(root, { kind: 'owner' });
    await runWatch(['--file', file, '--no-nudge'], io, watchSources);

    expect(stoppedPanes).toEqual([]);
    expect(readState(join(root, '.agents')).sessions.demo?.seats['tester-1']).toBeDefined();
  });

  test('temporary-slot count excludes a temporary seat whose --until is met even before closeEnded runs', () => {
    const { home, root, teamText } = makeTeamScene();
    const parsed = validateTeamFile(teamText);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const team = parsed.team;
    const state = readState(join(root, '.agents')).sessions.demo!;
    const agents: HerdrAgent[] = [
      { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'working', cwd: root },
      { name: 'tester-1', agent: 'codex', pane: 'pane-2', workspace: 'w2', status: 'idle', cwd: root },
      { name: 'tester-1-tmp-01', agent: 'codex', pane: 'pane-3', workspace: 'w3', status: 'idle', cwd: root },
    ];
    const nextTemp = { ...team.seats[1]!, name: 'tester-1-tmp-02' };
    const ceilings = { seats: 5, temporary: 1, vendors: {} };

    // Before done.md exists: tester-1-tmp-01 occupies the single temporary slot
    const beforeRunning = runningSummaryOf(agents, team, state, root);
    expect(beforeRunning.filter((r) => r.temporary).map((r) => r.name)).toEqual(['tester-1-tmp-01']);
    const refused = checkStaffingLimits({
      home, root, team, seat: nextTemp, now: NOW, running: beforeRunning, ceilings, isAdd: true, temporary: true,
    });
    expect(refused).toContain('the file allows 1 temporary seats');

    // Once done.md exists (before closeEnded runs): slot is freed immediately
    writeFileSync(join(root, 'done.md'), 'done\n');
    const afterRunning = runningSummaryOf(agents, team, state, root);
    expect(afterRunning.filter((r) => r.temporary)).toEqual([]);
    const allowed = checkStaffingLimits({
      home, root, team, seat: nextTemp, now: NOW, running: afterRunning, ceilings, isAdd: true, temporary: true,
    });
    expect(allowed).toBeNull();
  });
});
