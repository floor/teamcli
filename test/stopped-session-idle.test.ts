// A team whose session is not running (or has no live panes) raises no seat.idle or team-idle
// alarm; stale mail for such a team is reported once to the entity main as "stale mail for a
// team that is not running" and is not repeated until the team is up again. A running team is
// unchanged. Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TeamFile } from '../src/file/types.ts';
import { createSeatStatusEngine, seatHasAssignedWorkOnDisk, type StatusClimb } from '../src/watch/status-events.ts';
import { inboxLive, listUnread, listenerRuntime, probeUnreadWork, writeListener } from '../src/mcp/inbox.ts';
import { missingRouteEpisodesPath, reportUnreadDrops, type MissingRouteReports } from '../src/watch/unread.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { RECORD_KIND, signRecord, signReceiptPayload, ackedFile, recordFile, writeReceipt } from '../src/send/record.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const CLAUDE_IDLE = '────────────────────\n❯ \n────────────────────\n? for shortcuts';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stopped-session-idle-')));
  dirs.push(base);
  const home = join(base, 'home');
  const mainRoot = join(base, 'entity-main');
  const teamRoot = join(base, 'sub-team');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
  mkdirSync(join(teamRoot, '.agents'), { recursive: true });

  writeFileSync(join(mainRoot, '.agents', 'team.yaml'), [
    'format: 1',
    'project: acme',
    'entity: acme',
    'session: acme',
    'coordinator: chief',
    'operator: chief',
    'workspace:',
    '  mode: shared',
    'trust:',
    `  - ${mainRoot}`,
    'seats:',
    '  - name: chief',
    '    role: coordinator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    launch: claude',
    '',
  ].join('\n'));
  writeFileSync(join(teamRoot, '.agents', 'team.yaml'), [
    'format: 1',
    'project: alpha',
    'entity: acme',
    'session: acme-alpha',
    'coordinator: orchestrator',
    'operator: orchestrator',
    'seats:',
    '  - name: orchestrator',
    '    role: orchestrator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    launch: claude',
    '  - name: worker',
    '    role: builder',
    '    cli: codex',
    '    vendor: synthetic',
    '    model: Codex',
    '    version: "1"',
    '    launch: codex',
    '',
  ].join('\n'));

  upsertTeam(home, teamIdOf(mainRoot), {
    project: 'acme',
    root: mainRoot,
    entity: 'acme',
    session: 'acme',
    roster: [{ agent: 'agt_000000000001', seat: 'chief', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  upsertTeam(home, teamIdOf(teamRoot), {
    project: 'alpha',
    root: teamRoot,
    entity: 'acme',
    session: 'acme-alpha',
    roster: [
      { agent: 'agt_alpha_lead', seat: 'orchestrator', role: 'coordinator', leads: true },
      { agent: 'agt_alpha_worker', seat: 'worker', role: 'implementer' },
    ],
    lifecycle: 'running',
  });

  const team = {
    project: 'alpha',
    entity: 'acme',
    session: 'acme-alpha',
    orchestrator: 'orchestrator',
    operator: 'orchestrator',
    workspace: { mode: 'shared', base: 'main' },
    seats: [
      { name: 'orchestrator', role: 'orchestrator', leads: true, cli: 'codex', cwd: '.', launch: 'codex' },
      { name: 'worker', role: 'builder', cli: 'codex', cwd: '.', launch: 'codex' },
    ],
    watch: { interval: 10, idleFirst: 300, idleRepeat: 1200, teamIdle: 600 },
  } as unknown as TeamFile;

  return { home, mainRoot, teamRoot, team };
}

describe('stopped-session idle suppression and once-only stale mail notice', () => {
  test('stopped session raises no seat.idle or team-idle alarm and reports stale mail once until team is up again', () => {
    const w = makeWorld();
    let live = true;
    const climbs: StatusClimb[] = [];
    const t0 = Date.parse('2026-12-11T21:00:00.000Z');
    const engine = createSeatStatusEngine({
      team: w.team,
      session: 'acme-alpha',
      root: w.teamRoot,
      home: w.home,
      idleThresholdSeconds: 60,
      hasAssignedWork: (seat) => seat === 'orchestrator' || seat === 'worker',
      sessionLive: () => live,
      deliverClimb: (climb) => { climbs.push(climb); return true; },
    });

    // Team was observed idle while running
    engine.observeSync('orchestrator', 'working', t0 - 10_000);
    engine.observeSync('worker', 'working', t0 - 10_000);
    engine.observeSync('orchestrator', 'idle', t0);
    engine.observeSync('worker', 'idle', t0);

    // Session stops (no lifecycle: stopped, no pause record — e.g. stopped herdr session / 0 live panes)
    live = false;

    // Tick past both idleFirst (60s) and teamIdle (600s) -> zero seat.idle, zero team-idle, 1 stale-mail notice
    const ev1 = engine.tickSync(t0 + 700_000);
    expect(ev1.filter((e) => e.input.kind === 'seat.idle')).toHaveLength(0);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);
    const stale1 = climbs.filter((c) => c.id.startsWith('evt-stale-mail'));
    expect(stale1).toHaveLength(1);
    expect(stale1[0]!.text).toContain('stale mail for a team that is not running');
    expect(stale1[0]!.text).toContain('orchestrator');
    expect(stale1[0]!.target.seat).toBe('chief');

    // Subsequent ticks while still stopped -> NO repeat stale-mail notice, NO idle alarms
    const ev2 = engine.tickSync(t0 + 1_400_000);
    expect(ev2.filter((e) => e.input.kind === 'seat.idle')).toHaveLength(0);
    expect(climbs.filter((c) => c.id.startsWith('evt-stale-mail'))).toHaveLength(1);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);

    // Team comes back up -> clears stale-mail latch
    live = true;
    engine.observeSync('orchestrator', 'working', t0 + 1_500_000, 'pane-lead');
    engine.observeSync('worker', 'working', t0 + 1_500_000, 'pane-worker');
    engine.tickSync(t0 + 1_510_000);

    // Team stops again -> reports stale mail once for the new stopped episode
    live = false;
    engine.tickSync(t0 + 1_600_000);
    expect(climbs.filter((c) => c.id.startsWith('evt-stale-mail'))).toHaveLength(2);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);
  });

  test('running team is unchanged: emits seat.idle and team-idle on schedule', () => {
    const w = makeWorld();
    const climbs: StatusClimb[] = [];
    const t0 = Date.parse('2026-12-11T21:00:00.000Z');
    const engine = createSeatStatusEngine({
      team: w.team,
      session: 'acme-alpha',
      root: w.teamRoot,
      home: w.home,
      idleThresholdSeconds: 60,
      hasAssignedWork: (seat) => seat === 'orchestrator' || seat === 'worker',
      sessionLive: () => true,
      deliverClimb: (climb) => { climbs.push(climb); return true; },
    });

    engine.observeSync('orchestrator', 'working', t0 - 10_000);
    engine.observeSync('worker', 'working', t0 - 10_000);
    engine.observeSync('orchestrator', 'idle', t0);
    engine.observeSync('worker', 'idle', t0);
    const ev = engine.tickSync(t0 + 700_000);
    expect(ev.some((e) => e.input.kind === 'seat.idle')).toBe(true);
    const teamIdle = climbs.filter((c) => c.id.startsWith('evt-team-idle'));
    expect(teamIdle).toHaveLength(1);
    // Alarm names the team (acme-alpha), not its project (alpha)
    expect(teamIdle[0]!.text).toMatch(/^acme-alpha: every seat, the lead included/);
    expect(climbs.filter((c) => c.id.startsWith('evt-stale-mail'))).toHaveLength(0);
  });

  test('watch unread check agrees with team drops --read on files without .read.json (legacy, replied, acked, other-session)', () => {
    const w = makeWorld();
    const session = 'acme-alpha';
    const dropDir = join(w.teamRoot, '.agents', 'send-drops', session, 'orchestrator');
    mkdirSync(dropDir, { recursive: true });
    const at = '2026-12-11T18:20:00.000Z';

    // 1. Legacy plain-text drop with no .read.json
    const legacyId = '11111111-1111-4111-8111-111111111111';
    writeFileSync(join(dropDir, legacyId), 'from: chief\nlegacy plain text drop\n');

    const rec = (id: string, recSession: string, body: string) => JSON.stringify(signRecord({
      kind: RECORD_KIND, id, from: 'chief', from_id: null,
      to: 'orchestrator', to_id: null, root: w.teamRoot, session: recSession, at, body,
      rule: 'entity-main', thread: id,
    }, w.home, { stamp: false }));

    // 2. Signed drop with .replied.json only (no .read.json)
    const repliedId = '22222222-2222-4222-8222-222222222222';
    writeFileSync(join(dropDir, repliedId), rec(repliedId, session, 'already replied'));
    writeReceipt(dropDir, signReceiptPayload({
      kind: 'receipt', status: 'replied', id: repliedId, to: 'orchestrator',
      root: w.teamRoot, session, at,
    }, w.home), w.home);

    // 3. Signed drop with .ack.json (read_by: 'ack') only (no .read.json)
    const ackedId = '33333333-3333-4333-8333-333333333333';
    writeFileSync(join(dropDir, ackedId), rec(ackedId, session, 'already acked'));
    writeFileSync(ackedFile(dropDir, ackedId), JSON.stringify(signReceiptPayload({
      kind: 'receipt', status: 'read', id: ackedId, to: 'orchestrator',
      root: w.teamRoot, session, at, read_by: 'ack',
    }, w.home)));

    // 4. Signed drop belonging to a pre-rename session ('alpha' != 'acme-alpha')
    const oldSessionId = '44444444-4444-4444-8444-444444444444';
    writeFileSync(join(dropDir, oldSessionId), rec(oldSessionId, 'alpha', 'pre-rename session drop'));

    const context = { to: 'orchestrator', root: w.teamRoot, session, lead: 'orchestrator' };
    expect(listUnread(dropDir, context, w.home)).toHaveLength(0);
    expect(probeUnreadWork(dropDir, context, w.home, () => false).kind).toBe('empty');
    expect(seatHasAssignedWorkOnDisk(w.teamRoot, session, 'orchestrator', Date.parse(at), {
      project: 'alpha', home: w.home, lead: 'orchestrator',
    })).toBe(false);

    // Now add one real unread signed message for this session -> all three agree it IS unread
    const liveId = '55555555-5555-4555-8555-555555555555';
    writeFileSync(join(dropDir, liveId), rec(liveId, session, 'real unread work'));
    expect(listUnread(dropDir, context, w.home)).toHaveLength(1);
    expect(probeUnreadWork(dropDir, context, w.home, () => false).kind).toBe('unread');
    expect(seatHasAssignedWorkOnDisk(w.teamRoot, session, 'orchestrator', Date.parse(at), {
      project: 'alpha', home: w.home, lead: 'orchestrator',
    })).toBe(true);
  });

  test('runtime and daemon notices never count as unread mail for open work or idle alarms, and never self-feed', () => {
    const w = makeWorld();
    const session = 'acme-alpha';
    const dropDir = join(w.teamRoot, '.agents', 'send-drops', session, 'orchestrator');
    mkdirSync(dropDir, { recursive: true });
    const at = '2026-12-11T22:37:00.000Z';

    const writeNotice = (id: string, from: string, rule: string, body: string) => {
      writeFileSync(join(dropDir, id), JSON.stringify(signRecord({
        kind: RECORD_KIND, id, from, from_id: null,
        to: 'orchestrator', to_id: null, root: w.teamRoot, session, at, body,
        rule, thread: id,
      }, w.home, { stamp: false })));
    };

    // All four notice classes seen on the server:
    writeNotice('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'runtime', "the team's unread-message report", 'unread report 1');
    writeNotice('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'daemon', "the daemon's drops-archive notice", 'archived 3 drops');
    writeNotice('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'daemon', "the daemon's blocked-episode notice", 'seat blocked');
    writeNotice('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', 'the launch', 'the launch delivers it to every seat of its team', 'launch brief');

    const context = { to: 'orchestrator', root: w.teamRoot, session, lead: 'orchestrator' };
    expect(probeUnreadWork(dropDir, context, w.home, () => false).kind).toBe('empty');
    expect(seatHasAssignedWorkOnDisk(w.teamRoot, session, 'orchestrator', Date.parse(at), {
      project: 'alpha', home: w.home, lead: 'orchestrator',
    })).toBe(false);

    // Idle engine with only those notices raises zero team-idle alarms
    const climbs: StatusClimb[] = [];
    const t0 = Date.parse('2026-12-11T22:40:00.000Z');
    const engine = createSeatStatusEngine({
      team: w.team,
      session,
      root: w.teamRoot,
      home: w.home,
      idleThresholdSeconds: 60,
      sessionLive: () => true,
      deliverClimb: (climb) => { climbs.push(climb); return true; },
    });
    engine.observeSync('orchestrator', 'working', t0 - 10_000);
    engine.observeSync('worker', 'working', t0 - 10_000);
    engine.observeSync('orchestrator', 'idle', t0);
    engine.observeSync('worker', 'idle', t0);
    engine.tickSync(t0 + 700_000);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);

    // Writing another unread-message report still does not feed a next alarm
    writeNotice('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5', 'runtime', "the team's unread-message report", 'unread report 2');
    engine.tickSync(t0 + 1_400_000);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);

    // Real mail from a seat or the owner STILL counts as unread work and raises the idle alarm
    writeNotice('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'chief', "the entity's main orchestrator to any seat of the entity's teams", 'real task');
    expect(probeUnreadWork(dropDir, context, w.home, () => false).kind).toBe('unread');
    expect(seatHasAssignedWorkOnDisk(w.teamRoot, session, 'orchestrator', t0 + 1_500_000, {
      project: 'alpha', home: w.home, lead: 'orchestrator',
    })).toBe(true);
    engine.tickSync(t0 + 1_500_000);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(1);
  });

  test('same-version listener on another build is a live route and raises no notice', () => {
    const w = makeWorld();
    const dropDir = join(w.teamRoot, '.agents', 'send-drops', 'acme-alpha', 'orchestrator');
    mkdirSync(dropDir, { recursive: true });
    writeListener(dropDir, {
      v: 1,
      seat: 'orchestrator',
      session: 'acme-alpha',
      root: w.teamRoot,
      cli: 'claude-code',
      pid: process.pid,
      ts: '2026-12-12T02:00:00.000Z',
      version: '0.5.26',
      build: 'aaaa1111bbbb2222',
      head: '1111111111111111111111111111111111111111',
    });

    const newerSameVersion = {
      version: '0.5.26',
      build: 'cccc3333dddd4444',
      head: '2222222222222222222222222222222222222222',
      builtAt: Date.parse('2026-12-12T04:00:00.000Z'),
    };
    expect(inboxLive(dropDir, w.teamRoot, 'acme-alpha', 'orchestrator', newerSameVersion).live).toBe(true);
    expect(listenerRuntime({
      v: 1, seat: 'orchestrator', session: 'acme-alpha', root: w.teamRoot, cli: 'claude-code',
      pid: process.pid, ts: '2026-12-12T02:00:00.000Z', version: '0.5.26', build: 'aaaa', head: '1111',
    }, newerSameVersion)).toEqual({ kind: 'current' });

    // A different version is still stale
    expect(inboxLive(dropDir, w.teamRoot, 'acme-alpha', 'orchestrator', {
      ...newerSameVersion, version: '0.5.27',
    }).live).toBe(false);
  });

  test('dead-route notice for the lead climbs to entity main once per persisted episode (never into own inbox) and names the team', () => {
    const w = makeWorld();
    messageKeyOf(w.home);
    const session = 'acme-alpha';
    const leadDropDir = join(w.teamRoot, '.agents', 'send-drops', session, 'orchestrator');
    const mainDropDir = join(w.mainRoot, '.agents', 'send-drops', 'acme', 'chief');
    mkdirSync(leadDropDir, { recursive: true });
    mkdirSync(mainDropDir, { recursive: true });

    // Seed one real unread message for the lead
    const msgId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const rec = signRecord({
      kind: RECORD_KIND,
      id: msgId,
      to: 'orchestrator',
      to_id: 'agt_alpha_lead',
      root: w.teamRoot,
      session,
      at: '2026-12-12T04:00:00.000Z',
      body: 'please check status',
      from: 'worker',
      from_id: 'agt_alpha_worker',
      rule: 'any seat to the team orchestrator',
      thread: msgId,
    }, w.home);
    writeFileSync(recordFile(leadDropDir, msgId), `${JSON.stringify(rec)}\n`);

    const ownerNotices: string[] = [];
    const reason = 'the inbox listener runs 0.5.24, this build is 0.5.26; restart the seat\'s CLI host so its MCP server reloads this build';
    let routeDead = true;

    const runPass = (atIso: string, freshReports = false, existing?: MissingRouteReports): MissingRouteReports => {
      const reports: MissingRouteReports = freshReports || existing === undefined
        ? { episodes: new Map(), notifyOwner: (text) => ownerNotices.push(text) }
        : existing;
      const scene: RetryScene = {
        team: w.team,
        root: w.teamRoot,
        dir: join(w.teamRoot, '.agents'),
        session,
        home: w.home,
        now: new Date(atIso),
        live: { running: true, agents: [] },
        eventLegs: (seat: string) => seat === 'orchestrator' && routeDead
          ? { noLiveRoute: reason }
          : {},
        say: () => {},
      } as unknown as RetryScene;
      reportUnreadDrops(scene, { unreadAfter: 300 }, undefined, reports);
      return reports;
    };

    // Pass 1 at 04:06Z: emits once to entity main (chief@acme), never into orchestrator's own inbox
    const r1 = runPass('2026-12-12T04:06:00.000Z');
    expect(ownerNotices).toHaveLength(1);
    expect(ownerNotices[0]?.startsWith('acme-alpha: orchestrator has no live message route')).toBe(true);
    expect(existsSync(missingRouteEpisodesPath(join(w.teamRoot, '.agents')))).toBe(true);

    const leadDeadRouteNotices = () => readdirSync(leadDropDir)
      .filter((f) => !f.startsWith('.') && !f.endsWith('.json') && !f.endsWith('.reported'))
      .filter((f) => readFileSync(join(leadDropDir, f), 'utf8').includes('has no live message route'));

    // Lead's own inbox has ZERO dead-route notices dropped into it!
    expect(leadDeadRouteNotices()).toEqual([]);

    // Entity main (chief@acme) received exactly 1 runtime notice naming the team acme-alpha
    const mainFiles1 = readdirSync(mainDropDir).filter((f) => !f.startsWith('.') && !f.endsWith('.json'));
    expect(mainFiles1).toHaveLength(1);
    const mainBody = readFileSync(join(mainDropDir, mainFiles1[0]!), 'utf8');
    expect(mainBody).toContain('acme-alpha: orchestrator has no live message route');

    // Pass 2 (+8 min, same in-memory reports) and Pass 3 (+16 min, fresh reports simulating restart/child):
    // ZERO additional dead-route notices emitted!
    runPass('2026-12-12T04:14:00.000Z', false, r1);
    runPass('2026-12-12T04:22:00.000Z', true);
    expect(ownerNotices).toHaveLength(1);
    expect(leadDeadRouteNotices()).toEqual([]);
    expect(readdirSync(mainDropDir).filter((f) => !f.startsWith('.') && !f.endsWith('.json'))).toHaveLength(1);

    // Route recovers -> clears persisted episode; subsequent outage starts one new episode
    routeDead = false;
    runPass('2026-12-12T04:25:00.000Z', true);
    routeDead = true;
    runPass('2026-12-12T04:33:00.000Z', true);
    expect(ownerNotices).toHaveLength(2);
    expect(leadDeadRouteNotices()).toEqual([]);
    expect(readdirSync(mainDropDir).filter((f) => !f.startsWith('.') && !f.endsWith('.json'))).toHaveLength(2);
  });
});
