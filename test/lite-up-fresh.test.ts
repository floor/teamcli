import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runUp } from '../src/commands/up.ts';
import { formatPlan, upPlan } from '../src/launch/plan.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T09:25:00Z');
const dirs: string[] = [];
afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

const OLD_ID = '11111111-2222-4333-8444-555555555555';
const RECORDED_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('lite and dev mode: up/add drop pinned dead resume id and start fresh', () => {
  test('upPlan: strict skips pinned different resume; freshUnresumable and TEAMCLI_LITE=1 strip it and report fresh: conversation not resumable', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-up-fresh-')));
    dirs.push(base);
    const root = join(base, 'teamtest');
    const home = join(base, 'home');
    mkdirSync(root, { recursive: true });
    mkdirSync(home, { recursive: true });

    const baseInput = {
      root,
      home,
      session: 'teamtest',
      sessionRunning: false,
      watchLabel: 'Watch',
      startWatch: false,
      seats: [{
        name: 's-claude',
        role: 'builder',
        label: 's-claude · builder',
        cli: 'claude-code',
        cwd: root,
        launch: `claude --resume ${OLD_ID}`,
        repairLine: `claude --resume ${OLD_ID}`,
        stopped: false,
        rules: '',
        resume: RECORDED_ID,
      }],
    };

    const prevLite = process.env.TEAMCLI_LITE;
    try {
      // Strict (lite off, freshUnresumable off): skips with the existing refusal
      process.env.TEAMCLI_LITE = '0';
      const strictText = formatPlan(upPlan(baseInput));
      expect(strictText).toContain('its launch line resumes a different conversation');
      expect(strictText).not.toContain('fresh: conversation not resumable');

      // Dev mode (freshUnresumable: true): strips --resume <OLD_ID>, starts fresh with note
      const devText = formatPlan(upPlan({ ...baseInput, freshUnresumable: true }));
      expect(devText).toContain('fresh: conversation not resumable');
      expect(devText).not.toContain(OLD_ID);
      expect(devText).not.toContain(RECORDED_ID);

      // Lite ON (via TEAMCLI_LITE=1): same fresh start without needing explicit flag
      process.env.TEAMCLI_LITE = '1';
      const liteText = formatPlan(upPlan(baseInput));
      expect(liteText).toContain('fresh: conversation not resumable');
      expect(liteText).not.toContain(OLD_ID);
      expect(liteText).not.toContain(RECORDED_ID);
    } finally {
      if (prevLite === undefined) delete process.env.TEAMCLI_LITE;
      else process.env.TEAMCLI_LITE = prevLite;
    }
  });

  test('runUp --dry-run: lite ON strips dead pinned resume id and prints fresh: conversation not resumable', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-up-dry-')));
    dirs.push(base);
    const root = join(base, 'teamtest');
    const home = join(base, 'home');
    const lobby = join(home, '.config', 'team', 'lobby');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: teamtest
session: teamtest
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
  - name: s-claude
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude --resume ${OLD_ID}
`);
    updateState(join(root, '.agents'), (s) => {
      const sess = (s.sessions.teamtest ??= emptySession());
      sess.seats['s-claude'] = {
        stage: 'ready',
        pane: 'pane-old',
        workspace: 'ws-old',
        agent_session: RECORDED_ID,
      };
    });
    const tid = teamIdOf(root);
    const workerAgent = registerAgent(home, {
      name: 's-claude',
      signing: { model: 'Claude Sonnet', version: '4.6', role: 'builder' },
      lab: 'anthropic',
      cli: 'claude-code',
      launcher: null,
      launch: `claude --resume ${OLD_ID}`,
      mcp: [],
      skills: [],
      reach: { team: tid, seat: 's-claude', session: 'teamtest', pane: 'pane-old', address: null, agent_session: RECORDED_ID },
      lifecycle: 'running',
      by: 'test',
    });
    upsertTeam(home, tid, {
      root,
      project: 'teamtest',
      session: 'teamtest',
      lobby,
      lobbies: { teamtest: lobby },
      lifecycle: 'running',
      roster: [
        { seat: 'lead', role: 'coordinator', leads: true, agent: 'agt_000000000001' },
        { seat: 's-claude', role: 'builder', agent: workerAgent.id },
      ],
    });

    const upSources = {
      home,
      now: () => NOW,
      sessionRunning: () => false,
      sessionState: () => 'absent' as const,
      agents: () => [],
      standing: () => ({ kind: 'none' as const }),
      doctor: {
        home,
        now: () => NOW,
        which: () => '/usr/bin/fake-claude',
        version: () => '2.0.0',
        loggedIn: () => true,
        herdrVersion: () => '0.9.5',
        sessionRunning: () => false,
        sessionState: () => 'absent',
        agents: () => [],
      } as never,
      launch: {
        sessionRunning: () => false,
        agents: () => [],
        agentList: () => [],
        workspaceList: () => [],
        workspacePanes: () => [],
        sleep: async () => {},
        now: () => NOW,
      } as never,
    };

    const ownerCaller: Caller = { kind: 'owner' };
    const offIo = makeIo(root, ownerCaller, { TEAMCLI_LITE: '0', TEAMCLI_DEV_MODE: '0' });
    await runUp(['--dry-run'], offIo, upSources);
    expect(offIo.out).toContain('its launch line resumes a different conversation');
    expect(offIo.out).not.toContain('fresh: conversation not resumable');

    const unplacedCaller: Caller = { kind: 'unplaced', reason: 'test' };
    const onIo = makeIo(root, unplacedCaller, { TEAMCLI_LITE: '1' });
    await runUp(['--dry-run'], onIo, upSources);
    expect(onIo.out).toContain('fresh: conversation not resumable');
    expect(onIo.out).not.toContain(OLD_ID);
    expect(onIo.out).not.toContain(RECORDED_ID);
  });
});
