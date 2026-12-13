import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { runSend } from '../src/commands/send.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { admitSend, REPLY_RULE, RULE_SUMMARY, type AdmitTeams, type SendGrant } from '../src/send/admit.ts';
import { emptySession, updateState } from '../src/state.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { testIo, type TestIo } from './helpers.ts';
import { fake } from './send-native-fixtures.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const SAME_ENTITY_RULE = 'a seat to any seat of its own entity';

function withLiteEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.TEAMCLI_LITE;
  if (value === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TEAMCLI_LITE;
    else process.env.TEAMCLI_LITE = prev;
  }
}

const TEAMS: AdmitTeams = {
  alpha: {
    entity: 'acme',
    project: 'alpha',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'agt_a_lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'agt_a_b1', seat: 'builder-1', role: 'builder' },
      { agent: 'agt_a_r1', seat: 'reviewer-1', role: 'reviewer' },
    ],
  },
  beta: {
    entity: 'acme',
    project: 'beta',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'agt_b_lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'agt_b_b1', seat: 'builder-1', role: 'builder' },
      { agent: 'agt_b_t1', seat: 'tester-1', role: 'tester' },
    ],
  },
  other: {
    entity: 'other-org',
    project: 'other',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'agt_o_lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'agt_o_b1', seat: 'builder-1', role: 'builder' },
    ],
  },
  unaffiliatedA: {
    entity: null,
    project: 'unaffiliated-a',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'agt_ua_lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'agt_ua_b1', seat: 'builder-1', role: 'builder' },
    ],
  },
  unaffiliatedB: {
    entity: null,
    project: 'unaffiliated-b',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'agt_ub_lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'agt_ub_b1', seat: 'builder-1', role: 'builder' },
    ],
  },
  emptyEntityA: {
    entity: '',
    project: 'empty-a',
    orchestrator: 'orchestrator',
    roster: [{ agent: 'agt_ea_b1', seat: 'builder-1', role: 'builder' }],
  },
  emptyEntityB: {
    entity: '',
    project: 'empty-b',
    orchestrator: 'orchestrator',
    roster: [{ agent: 'agt_eb_b1', seat: 'builder-1', role: 'builder' }],
  },
};

describe('same-entity send admission (lite on and off)', () => {
  test('admits non-lite cross-team same-entity sends between declared seats', () => {
    const from = { seat: 'builder-1', team: 'alpha' };
    const to = { seat: 'tester-1', team: 'beta' };
    const toLead = { seat: 'orchestrator', team: 'beta' };

    for (const liteVal of [undefined, '0', '1']) {
      const peer = withLiteEnv(liteVal, () => admitSend(from, to, TEAMS));
      expect(peer).toEqual({ ok: true, rule: SAME_ENTITY_RULE });

      const lead = withLiteEnv(liteVal, () => admitSend(from, toLead, TEAMS));
      expect(lead).toEqual({ ok: true, rule: SAME_ENTITY_RULE });
    }
  });

  test('refuses cross-entity pairs without a grant, and still admits them with an owner-signed grant', () => {
    const from = { seat: 'builder-1', team: 'alpha' };
    const to = { seat: 'builder-1', team: 'other' };

    for (const liteVal of [undefined, '0', '1']) {
      const denied = withLiteEnv(liteVal, () => admitSend(from, to, TEAMS));
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.why).toContain('no rule admits it');
        expect(denied.why).toContain(RULE_SUMMARY);
      }
    }

    const grant: SendGrant = { name: 'cross-org-grant' };
    const granted = withLiteEnv('0', () => admitSend(from, to, TEAMS, grant));
    expect(granted).toEqual({ ok: true, rule: 'an owner-signed grant naming send (cross-org-grant)' });
  });

  test('refuses entity-less pairs (null or empty entity), and still admits them with an owner-signed grant', () => {
    const ua = { seat: 'builder-1', team: 'unaffiliatedA' };
    const ub = { seat: 'builder-1', team: 'unaffiliatedB' };
    const ea = { seat: 'builder-1', team: 'emptyEntityA' };
    const eb = { seat: 'builder-1', team: 'emptyEntityB' };
    const alpha = { seat: 'builder-1', team: 'alpha' };

    for (const [from, to] of [
      [ua, ub],
      [ua, alpha],
      [alpha, ua],
      [ea, eb],
    ] as const) {
      const denied = withLiteEnv('0', () => admitSend(from, to, TEAMS));
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.why).toContain('no rule admits it');
    }

    const grant: SendGrant = { name: 'unaffiliated-grant' };
    expect(withLiteEnv('0', () => admitSend(ua, ub, TEAMS, grant))).toEqual({
      ok: true,
      rule: 'an owner-signed grant naming send (unaffiliated-grant)',
    });
  });

  test('refuses off-roster seats on the same-entity rule', () => {
    const ghostAlpha = { seat: 'ghost', team: 'alpha' };
    const ghostBeta = { seat: 'ghost', team: 'beta' };
    const realAlpha = { seat: 'builder-1', team: 'alpha' };
    const realBeta = { seat: 'tester-1', team: 'beta' };

    for (const liteVal of [undefined, '0', '1']) {
      const badCaller = withLiteEnv(liteVal, () => admitSend(ghostAlpha, realBeta, TEAMS));
      expect(badCaller.ok).toBe(false);

      const badTarget = withLiteEnv(liteVal, () => admitSend(realAlpha, ghostBeta, TEAMS));
      expect(badTarget.ok).toBe(false);
    }
  });

  test('admits replies between cross-team same-entity seats on open threads and without open-thread context', () => {
    const from = { seat: 'tester-1', team: 'beta' };
    const to = { seat: 'builder-1', team: 'alpha' };

    const openReply = withLiteEnv('0', () =>
      admitSend(from, to, TEAMS, undefined, { projects: {}, crossTeams: {}, reply: 'open-thread' }),
    );
    expect(openReply).toEqual({ ok: true, rule: REPLY_RULE });

    const newThreadReply = withLiteEnv('0', () =>
      admitSend(from, to, TEAMS, undefined, { projects: {}, crossTeams: {} }),
    );
    expect(newThreadReply).toEqual({ ok: true, rule: SAME_ENTITY_RULE });
  });
});

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NOW = new Date('2026-12-13T08:00:00Z');
const MAC = 'dev-mac.local';
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];

function sshIo(cwd: string): TestIo {
  const io = testIo(cwd, { kind: 'unplaced', reason: "this machine's owner signs on another machine", pinned: true } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => SSH_CHAIN,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

describe('peer-side same-entity send via remote-main', () => {
  test('admits a declared seat of a same-entity team and refuses another entity or undeclared seat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamcli-same-entity-peer-'));
    dirs.push(dir);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const store = seatOwner(home);

    const root = join(dir, 'web');
    mkdirSync(join(root, '.agents'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const lobby = resolveLobby(home, { entity: 'acme' });
    mkdirSync(lobby, { recursive: true });
    const seats = ['lead', 'helper'];
    const lines = seats
      .map(
        (seat, at) =>
          `  - role: ${at === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
      )
      .join('');
    writeFileSync(
      join(root, '.agents', 'team.yaml'),
      `format: 1\nproject: web\nentity: acme\ncoordinator: lead\noperator: lead\nsession: web\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n${lines}`,
    );
    updateState(join(root, '.agents'), (state) => {
      const session = (state.sessions['web'] ??= emptySession());
      for (const seat of seats) session.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
    });
    upsertTeam(home, teamIdOf(root), {
      project: 'web',
      entity: 'acme',
      session: 'web',
      root,
      roster: seats.map((seat, at) => ({
        agent: `agt_${createHash('sha256').update(`web/${seat}`).digest('hex').slice(0, 12)}`,
        seat,
        role: at === 0 ? 'coordinator' : 'implementer',
        ...(at === 0 ? { leads: true } : {}),
      })),
      lifecycle: 'running',
      at: NOW.toISOString(),
    });

    const allowWords = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
    const asked = testIo(home, { kind: 'owner-no-tty' });
    const pendingStore = { ...store, available: () => false };
    expect(await runRemoteMain([...allowWords, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
    const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
    expect(id).not.toBe('');
    expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
    const approved = testIo(home, { kind: 'owner-no-tty' });
    expect(await runRemoteMain([...allowWords, '--approval', id], approved, { home, now: () => NOW, ownerSeatStore: store }), approved.err).toBe(0);

    const host = fake({ root, dir: join(root, '.agents'), sockets: join(home, 'sockets'), home, cleanup: () => {} });
    const drop = seatDropDir(root, 'web', 'helper');
    const ids = () => (existsSync(drop) ? readdirSync(drop).filter((name) => /^[0-9a-f-]{36}$/.test(name)) : []);

    // Same-entity declared seat: admitted and written to the seat's drop folder.
    const sameIo = sshIo(home);
    await withLiteEnv('0', () =>
      runRemoteMain(
        ['send', 'helper@web', 'hello', 'peer', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC],
        sameIo,
        { home, now: () => NOW, ownerSeatStore: store, sendHost: host },
      ),
    );
    expect(sameIo.err).toContain("kept in helper's inbox");
    expect(ids()).toHaveLength(1);

    // Cross-entity: refused.
    const otherIo = sshIo(home);
    expect(
      await withLiteEnv('0', () =>
        runRemoteMain(
          ['send', 'helper@web', 'no', '--entity', 'other-org', '--as', 'chief@acme', '--from-machine', MAC],
          otherIo,
          { home, now: () => NOW, ownerSeatStore: store, sendHost: host },
        ),
      ),
    ).toBe(1);

    // Undeclared seat: refused.
    const ghostIo = sshIo(home);
    expect(
      await withLiteEnv('0', () =>
        runRemoteMain(
          ['send', 'ghost@web', 'no', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC],
          ghostIo,
          { home, now: () => NOW, ownerSeatStore: store, sendHost: host },
        ),
      ),
    ).toBe(1);
  });
});

describe('production overlay path: running agent record without declaration is refused', () => {
  test('a ghost with a running agent record and no live or registered roster declaration is refused on both caller and target sides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamcli-same-entity-overlay-'));
    dirs.push(dir);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const lobby = resolveLobby(home, { entity: 'acme' });
    mkdirSync(lobby, { recursive: true });

    const makeTeam = (project: string, liveSeats: string[]) => {
      const root = join(dir, project);
      mkdirSync(join(root, '.agents'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
      const seatYaml = liveSeats
        .map(
          (seat, idx) =>
            `  - role: ${idx === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
        )
        .join('');
      writeFileSync(
        join(root, '.agents', 'team.yaml'),
        `format: 1\nproject: ${project}\nentity: acme\ncoordinator: ${liveSeats[0]}\noperator: ${liveSeats[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n${seatYaml}`,
      );
      const teamId = teamIdOf(root);
      // Registered team roster intentionally empty: only live team.yaml declares seats.
      upsertTeam(home, teamId, {
        project,
        entity: 'acme',
        session: project,
        root,
        roster: [],
        lifecycle: 'running',
        at: NOW.toISOString(),
      });
      return { root, teamId };
    };

    const alpha = makeTeam('alpha', ['lead', 'writer']);
    const beta = makeTeam('beta', ['lead', 'reader']);

    // State records live seats plus a ghost seat on each team.
    updateState(join(alpha.root, '.agents'), (state) => {
      const s = (state.sessions['alpha'] ??= emptySession());
      s.seats['lead'] = { stage: 'ready', pane: 'pane-a-lead' };
      s.seats['writer'] = { stage: 'ready', pane: 'pane-a-writer' };
      s.seats['ghost'] = { stage: 'ready', pane: 'pane-a-ghost' };
    });
    updateState(join(beta.root, '.agents'), (state) => {
      const s = (state.sessions['beta'] ??= emptySession());
      s.seats['lead'] = { stage: 'ready', pane: 'pane-b-lead' };
      s.seats['reader'] = { stage: 'ready', pane: 'pane-b-reader' };
      s.seats['ghost-target'] = { stage: 'ready', pane: 'pane-b-ghost' };
    });

    const addRunningAgent = (teamId: string, session: string, seat: string, pane: string) =>
      registerAgent(home, {
        name: `${seat}@${session}`,
        signing: { model: 'Test', version: '1', role: 'implementer' },
        lab: 'test',
        cli: 'claude-code',
        launch: 'claude',
        launcher: 'herdr',
        mcp: [],
        skills: [],
        lifecycle: 'running',
        reach: { team: teamId, session, seat, pane, address: null },
        by: 'owner',
      });

    addRunningAgent(alpha.teamId, 'alpha', 'writer', 'pane-a-writer');
    addRunningAgent(alpha.teamId, 'alpha', 'ghost', 'pane-a-ghost');
    addRunningAgent(beta.teamId, 'beta', 'reader', 'pane-b-reader');
    addRunningAgent(beta.teamId, 'beta', 'ghost-target', 'pane-b-ghost');

    const host = fake({
      root: alpha.root,
      dir: join(alpha.root, '.agents'),
      sockets: join(home, 'sockets'),
      home,
      cleanup: () => {},
    });

    // 1. Declared writer@alpha -> declared reader@beta: admitted (dry-run exit 0).
    const writerIo = testIo(alpha.root, { kind: 'seat', name: 'writer', session: 'alpha', pane: 'pane-a-writer' });
    const writerCode = await withLiteEnv('0', () => runSend(['reader@beta', 'hello', '--dry-run'], writerIo, host));
    expect(writerCode, `${writerIo.out}\n${writerIo.err}`).toBe(0);

    // 2. Ghost caller (running agent record + ready pane, but undeclared in live file and registered roster): refused!
    const ghostCallerIo = testIo(alpha.root, { kind: 'seat', name: 'ghost', session: 'alpha', pane: 'pane-a-ghost' });
    const ghostCallerCode = await withLiteEnv('0', () => runSend(['reader@beta', 'hello', '--dry-run'], ghostCallerIo, host));
    expect(ghostCallerCode).toBe(1);
    expect(ghostCallerIo.err).toContain('no rule admits it');

    // 3. Declared caller -> ghost target (running agent record, undeclared in beta): refused!
    const ghostTargetIo = testIo(alpha.root, { kind: 'seat', name: 'writer', session: 'alpha', pane: 'pane-a-writer' });
    const ghostTargetCode = await withLiteEnv('0', () => runSend(['ghost-target@beta', 'hello', '--dry-run'], ghostTargetIo, host));
    expect(ghostTargetCode).toBe(1);
    expect(ghostTargetIo.err).toContain('no rule admits it');
  });
});
