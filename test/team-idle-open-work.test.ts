// A whole team idle with open work: when every automated seat that is neither stopped, parked
// nor paused, lead included, has been idle for `watch.team_idle` and some seat still has open work, the entity's
// main orchestrator is told once per idle episode, with what is open. A seat working again starts a
// new episode. A team with no open work, a team with a seat at work, and the entity's own main team
// (whose lead is the orchestrator to tell) send nothing. Homes, registries and screens are synthetic.
import { execFileSync } from 'node:child_process';
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTeamFile } from '../src/file/validate.ts';
import type { TeamFile } from '../src/file/types.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { climbTargetFindings } from '../src/commands/doctor.ts';
import { GENERAL_BRIEF_SHA256, generalBriefRecord } from '../src/launch/general-brief.ts';
import { probeUnreadWork } from '../src/mcp/inbox.ts';
import { quotaSeat, recordAccountQuotaHold } from '../src/quota/account-hold.ts';
import { recordTokenMark } from '../src/quota/token-fallback.ts';
import { signRecord } from '../src/send/record.ts';
import { emptySession, updateState } from '../src/state.ts';
import { createSeatStatusEngine, seatOpenWorkOnDisk, type StatusClimb, type StatusSource } from '../src/watch/status-events.ts';

import { gitEnv } from './helpers.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-11-24T12:00:00.000Z');
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

function team(teamIdle = 600): TeamFile {
  const parsed = validateTeamFile(`format: 1
project: crew
coordinator: lead
operator: lead
session: crew
workspace:
  mode: shared
watch:
  team_idle: ${String(teamIdle)}s
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
  - role: worker
    name: worker-1
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
  - role: worker
    name: parked-one
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude
    parked: true
`);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.team;
}

const source = (): StatusSource => ({
  waitStatus: async () => ({ outcome: 'timeout', at: 0 }),
  promptReading: () => ({ kind: 'unknown', text: null }),
});

/** `crew` in entity `floor`, whose main team is elsewhere; `main` makes crew the entity's own team. */
function world(main = false, withMainTeam = true): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-idle-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'crew');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  upsertTeam(home, teamIdOf(root), {
    project: 'crew', entity: main ? 'crew' : 'floor', session: 'crew', root,
    roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }], lifecycle: 'running',
  });
  if (!main && withMainTeam) {
    const other = join(base, 'floor');
    mkdirSync(join(other, '.agents'), { recursive: true });
    upsertTeam(home, teamIdOf(other), {
      project: 'floor', entity: 'floor', session: 'floor', root: other,
      roster: [{ agent: 'agt_chief0000000', seat: 'chief', role: 'coordinator', leads: true }], lifecycle: 'running',
    });
  }
  return { root, home };
}

function engineOf(at: { root: string; home: string }, clock: { now: number }, open: (seat: string) => boolean, climbs: StatusClimb[], file = team(), native: { held?: string[]; working?: string[] } = {}) {
  return createSeatStatusEngine({
    team: file, root: at.root, home: at.home, source: source(), now: () => clock.now,
    nativeHeld: () => new Set(native.held ?? []),
    nativeWorking: () => new Set(native.working ?? []),
    hasAssignedWork: (seat) => open(seat),
    deliverClimb: (climb) => { climbs.push(climb); return true; },
  });
}

const idleNotices = (climbs: StatusClimb[]): StatusClimb[] => climbs.filter((one) => one.id.startsWith('evt-team-idle-'));

for (const [sample, alarms] of [
  ['idle-cron', true], ['idle-timer', true], ['idle-high', true],
  ['idle-one-shot', false], ['idle-mixed-tasks', false], ['idle-tasks-footer-only', true],
  ['zero-tasks', true], ['working-task', false], ['working-spinner', false],
] as const) {
  test(`open work with an agy lead at ${sample}: idle-team alarm ${alarms ? 'fires' : 'waits'}`, async () => {
    const at = world();
    const file = team();
    file.seats[0] = { ...file.seats[0]!, cli: 'antigravity', launch: 'agy' };
    const frame = readFileSync(new URL(`./fixtures/antigravity/1.5.30/${sample === 'zero-tasks' ? 'idle-high' : sample}.txt`, import.meta.url), 'utf8');
    const text = sample === 'zero-tasks' ? frame.replace('? for shortcuts', '? for shortcuts · 0 task(s)') : frame;
    const climbs: StatusClimb[] = [];
    const engine = engineOf(at, { now: T0 }, () => true, climbs, file);
    await engine.observe('lead', 'idle', T0, 'fixture-lead-pane', text);
    await engine.observe('worker-1', 'idle', T0, 'fixture-worker-pane', '');
    await engine.tick(T0 + 10 * MIN);
    expect(idleNotices(climbs)).toHaveLength(alarms ? 1 : 0);
    if (!alarms && sample.startsWith('idle-')) {
      const empty = readFileSync(new URL('./fixtures/antigravity/1.5.30/idle-high.txt', import.meta.url), 'utf8');
      await engine.observe('lead', 'idle', T0 + 11 * MIN, 'fixture-lead-pane', empty);
      await engine.tick(T0 + 21 * MIN - 1);
      expect(idleNotices(climbs)).toHaveLength(0);
      await engine.tick(T0 + 21 * MIN);
      expect(idleNotices(climbs)).toHaveLength(1);
    }
  });
}
const MAIL_ID = '6ab62771-6dfc-4905-839c-04870c592447';
const mailFolder = (root: string, tree = 'send-drops'): string => join(root, '.agents', tree, 'crew', 'worker-1');

function writeSignedMail(at: { root: string; home: string }, folder: string, id = MAIL_ID, to = 'worker-1'): void {
  mkdirSync(folder, { recursive: true });
  const record = signRecord({
    kind: 'message', id, root: at.root, session: 'crew', to, to_id: null,
    at: new Date(T0).toISOString(), body: 'There is work to do.', from: 'lead', from_id: null,
    rule: 'test', thread: id,
  }, at.home, { stamp: false });
  writeFileSync(join(folder, id), JSON.stringify(record));
}

for (const mail of ['archive only', 'archived signed drop', 'old plaintext drop', 'signed unread drop'] as const) {
  test(`team-idle mail: ${mail}`, async () => {
    const at = world();
    const dropDir = mailFolder(at.root);
    mkdirSync(dropDir, { recursive: true });
    if (mail === 'archive only') {
      mkdirSync(join(dropDir, 'archive', '2026-11'), { recursive: true });
    } else if (mail === 'archived signed drop') {
      writeSignedMail(at, join(dropDir, 'archive', '2026-11'));
    } else if (mail === 'old plaintext drop') {
      writeFileSync(join(dropDir, MAIL_ID), 'from lead\n\nAn older plaintext message.\n');
    } else {
      writeSignedMail(at, dropDir);
    }

    const climbs: StatusClimb[] = [];
    const engine = engineOf(at, { now: T0 }, () => false, climbs);
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', 'idle', T0, 'p1', '');
    await engine.tick(T0 + 10 * MIN);
    expect(idleNotices(climbs).map((notice) => notice.text)).toEqual(mail === 'signed unread drop'
      ? ['crew: every seat, the lead included, has been idle for 10 minutes with open work: worker-1 (unread mail)']
      : []);
  });
}

test('a current launch brief stays out of the count and real mail beside it still raises the alarm', async () => {
  const at = world();
  const folder = mailFolder(at.root);
  const incarnation = 'inc_000000000012';
  const brief = generalBriefRecord({ to: 'worker-1', root: at.root, session: 'crew', at: new Date(T0).toISOString(), incarnation });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, brief.id), JSON.stringify(signRecord(brief, at.home, { stamp: false })));
  updateState(join(at.root, '.agents'), (state) => {
    const session = state.sessions.crew ??= emptySession();
    session.briefs = { 'worker-1': {
      id: brief.id, at: brief.at, incarnation, epoch: 'run_000000000012', sha256: GENERAL_BRIEF_SHA256,
      attempt: 0, stage: 'ready', superseded: [],
    } };
  });
  const climbs: StatusClimb[] = [];
  const engine = engineOf(at, { now: T0 }, () => false, climbs);
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  await engine.tick(T0 + 10 * MIN);
  expect(idleNotices(climbs)).toHaveLength(0);
  writeSignedMail(at, folder);
  await engine.tick(T0 + 11 * MIN);
  expect(idleNotices(climbs)[0]?.text).toContain('worker-1 (unread mail)');
});

for (const [bad, good] of [['send-drops', 'send-stamped'], ['send-stamped', 'send-drops']] as const) {
  test(`an unreadable ${bad} is logged once and cannot hide readable mail`, async () => {
    const at = world();
    const unreadable = mailFolder(at.root, bad);
    mkdirSync(join(unreadable, '..'), { recursive: true });
    writeFileSync(unreadable, 'not a directory');
    const climbs: StatusClimb[] = [];
    const engine = engineOf(at, { now: T0 }, () => false, climbs);
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', 'idle', T0, 'p1', '');
    await engine.tick(T0 + 10 * MIN);
    await engine.tick(T0 + 11 * MIN);
    expect(idleNotices(climbs)).toHaveLength(0);
    writeSignedMail(at, mailFolder(at.root, good));
    await engine.tick(T0 + 12 * MIN);
    expect(idleNotices(climbs)[0]?.text).toContain('worker-1 (unread mail)');
    const log = readFileSync(join(at.root, '.agents', 'team.log'), 'utf8');
    expect(log.split('\n').filter((line) => line.includes('unread mail is unknown'))).toHaveLength(1);
    expect(log).toContain(`.agents/${bad}/crew/worker-1 could not be read`);
  });
}

test('the unread-work probe stops examining candidates after the first verified message', () => {
  const at = world();
  const folder = mailFolder(at.root);
  writeSignedMail(at, folder);
  writeSignedMail(at, folder, '6ab62771-6dfc-4905-839c-04870c592448');
  let examined = 0;
  const result = probeUnreadWork(folder, { to: 'worker-1', root: at.root, session: 'crew' }, at.home, () => {
    examined += 1;
    return false;
  });
  expect(result).toEqual({ kind: 'unread', unreadable: [] });
  expect(examined).toBe(1);
});

for (const state of ['clean', 'dirty', 'drafts', 'tracked draft', 'drafts and mail', 'drafts lookalike',
  'unpushed', 'local-only', 'published', 'claimed', 'mail'] as const) {
  test(`team-idle worktree: ${state}`, async () => {
    const at = world();
    const git = (cwd: string, ...args: string[]) => execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
    ], { cwd, env: gitEnv(), stdio: 'pipe' });
    git(at.root, 'init', '-q', '-b', 'main');
    if (state === 'tracked draft') {
      mkdirSync(join(at.root, '.drafts'));
      writeFileSync(join(at.root, '.drafts', 'tracked.md'), 'published copy');
      git(at.root, 'add', '.drafts/tracked.md');
    }
    git(at.root, 'commit', '-q', '--allow-empty', '-m', 'base');
    if (state !== 'local-only') git(at.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const checkout = join(at.root, '..', 'tree');
    git(at.root, 'worktree', 'add', '-q', '-b', 'task/tree', checkout);
    updateState(join(at.root, '.agents'), (record) => {
      const session = record.sessions.crew ??= emptySession();
      session.worktrees.tree = { path: '../tree', branch: 'task/tree', seat: 'worker-1', setup: 'ok' };
    });
    if (state === 'dirty') writeFileSync(join(checkout, 'draft'), 'changes');
    if (state === 'drafts' || state === 'drafts and mail' || state === 'tracked draft') {
      mkdirSync(join(checkout, '.drafts'), { recursive: true });
      writeFileSync(join(checkout, '.drafts', 'waiting for review.md'), 'unfinished draft for the owner');
      if (state === 'tracked draft') writeFileSync(join(checkout, '.drafts', 'tracked.md'), 'a tracked change');
    }
    if (state === 'drafts lookalike') {
      mkdirSync(join(checkout, '.drafts-backup'));
      writeFileSync(join(checkout, '.drafts-backup', 'work.md'), 'real work');
    }
    if (state === 'unpushed' || state === 'local-only' || state === 'published') {
      git(checkout, 'commit', '-q', '--allow-empty', '-m', 'work on the branch');
      if (state === 'published') git(checkout, 'update-ref', 'refs/remotes/origin/task/tree', 'HEAD');
    }
    if (state === 'claimed') {
      writeFileSync(join(at.root, '.agents', 'events.jsonl'), `${JSON.stringify({ kind: 'work.claimed', seat: 'worker-1' })}\n`);
    }
    if (state === 'mail' || state === 'drafts and mail') writeSignedMail(at, mailFolder(at.root));

    const climbs: StatusClimb[] = [];
    const engine = engineOf(at, { now: T0 }, () => false, climbs);
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', 'idle', T0, 'p1', '');
    await engine.tick(T0 + 10 * MIN);
    const reason = {
      clean: '', dirty: 'uncommitted files', drafts: '', 'tracked draft': 'uncommitted files',
      'drafts and mail': 'unread mail', 'drafts lookalike': 'uncommitted files',
      unpushed: 'unpushed commits', 'local-only': 'unpushed commits',
      published: '', claimed: 'an open work claim', mail: 'unread mail',
    }[state];
    expect(idleNotices(climbs).map((climb) => climb.text)).toEqual(reason === '' ? []
      : [`crew: every seat, the lead included, has been idle for 10 minutes with open work: worker-1 (${reason})`]);
    // The alarm is a separate reading from the guards for an assigned seat.
    if (state === 'clean') expect(seatOpenWorkOnDisk(at.root, 'crew', 'worker-1', T0)).toBe('an assigned worktree');
  });
}

test('a live rate-limit choice is a blocked seat and its unread mail is not actionable', async () => {
  const at = world();
  writeSignedMail(at, mailFolder(at.root));
  const climbs: StatusClimb[] = [];
  const engine = createSeatStatusEngine({
    team: team(), root: at.root, home: at.home, source: source(),
    blockingScreens: () => new Map([['worker-1', 'rate-limit choice']]),
    deliverClimb: (climb) => { climbs.push(climb); return true; },
  });
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  await engine.tick(T0);
  await engine.tick(T0 + 10 * MIN);
  await engine.tick(T0 + 20 * MIN);
  expect(idleNotices(climbs)).toHaveLength(1);
  expect(idleNotices(climbs)[0]?.text).toContain('worker-1 waits at a rate-limit choice');
  expect(idleNotices(climbs)[0]?.text).not.toContain('worker-1 (unread mail)');
});

test('a status waiter tick between passes leaves the team-idle judgement to the pass, which reads the quota screens', async () => {
  // The waiter's timeout lands after the idle stretch is due but before the next pass reads the
  // screens: the quota wall worker-1 now shows is not in the last pass's reading yet.
  for (const quotaWall of [true, false]) {
    const at = world();
    writeSignedMail(at, mailFolder(at.root));
    const clock = { now: T0 };
    const shown = new Set<string>();
    const climbs: StatusClimb[] = [];
    const engine = createSeatStatusEngine({
      team: team(), root: at.root, home: at.home, source: source(), now: () => clock.now,
      quotaScreens: () => shown,
      deliverClimb: (climb) => { climbs.push(climb); return true; },
    });
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', 'idle', T0, 'p1', '');
    await engine.tick(T0);
    clock.now = T0 + 11 * MIN;
    const waited = await engine.waitSeatOnce('worker-1', 30_000, 'p1');
    expect(waited.outcome).toBe('timeout');
    expect(idleNotices(climbs)).toEqual([]);
    // The pass then reads the screens and ticks: a quota wall keeps the mail out of the alarm.
    if (quotaWall) shown.add('worker-1');
    await engine.tick(clock.now);
    expect(idleNotices(climbs).map((notice) => notice.text)).toEqual(quotaWall
      ? []
      : ['crew: every seat, the lead included, has been idle for 11 minutes with open work: worker-1 (unread mail)']);
  }
});

test.each(['token mark', 'account hold'] as const)('a quota-blocked operator’s unread mail does not count as idle open work (%s)', async (held) => {
  const at = world();
  const file = team();
  const operator = file.seats.find((seat) => seat.name === 'worker-1')!;
  operator.name = 'operator';
  file.operator = operator.name;
  const dir = join(at.root, '.agents');
  const mail = join(dir, 'send-drops', 'crew', operator.name);
  writeSignedMail(at, mail, MAIL_ID, operator.name);
  if (held === 'account hold') recordAccountQuotaHold(at.home, quotaSeat(at.root, 'crew', operator), null, T0);
  let leadHasWork = false;
  const climbs: StatusClimb[] = [];
  const engine = engineOf(at, { now: T0 }, (seat) => seat === 'lead' && leadHasWork, climbs, file);
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe(operator.name, 'idle', T0, 'p1', '');
  const tick = async (after: number) => {
    const now = T0 + after * MIN;
    if (held === 'token mark') recordTokenMark(dir, operator.name, { vendor: operator.vendor, held: 'task', at: now });
    await engine.tick(now);
  };
  for (const after of [10, 20, 30]) await tick(after);
  expect(idleNotices(climbs)).toEqual([]);
  expect(probeUnreadWork(mail, { root: at.root, session: 'crew', to: operator.name }, at.home, () => false).kind).toBe('unread');

  leadHasWork = true;
  await tick(31);
  expect(idleNotices(climbs).map((notice) => notice.text)).toEqual([
    'crew: every seat, the lead included, has been idle or out of quota for 31 minutes with open work: lead (assigned work)',
  ]);
});

test('every seat idle past team_idle with open work: the entity\'s orchestrator is told once, with what is open', async () => {
  const at = world();
  const clock = { now: T0 };
  const climbs: StatusClimb[] = [];
  const engine = engineOf(at, clock, (seat) => seat === 'lead', climbs);
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  clock.now = T0 + 9 * MIN;
  await engine.tick(clock.now);
  expect(idleNotices(climbs)).toHaveLength(0);
  clock.now = T0 + 10 * MIN;
  await engine.tick(clock.now);
  const told = idleNotices(climbs);
  expect(told).toHaveLength(1);
  expect(told[0]!.target).toMatchObject({ seat: 'chief', session: 'floor' });
  expect(told[0]!.text).toBe('crew: every seat, the lead included, has been idle for 10 minutes with open work: lead (assigned work)');
  for (const minutes of [12, 20, 40]) await engine.tick(T0 + minutes * MIN);
  expect(idleNotices(climbs)).toHaveLength(1);
});

test('a seat that works again ends the episode; the next whole-team stretch is told again', async () => {
  const at = world();
  const clock = { now: T0 };
  const climbs: StatusClimb[] = [];
  const engine = engineOf(at, clock, () => true, climbs);
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  await engine.tick(T0 + 10 * MIN);
  expect(idleNotices(climbs)).toHaveLength(1);
  await engine.observe('worker-1', 'working', T0 + 11 * MIN, 'p1', '');
  await engine.tick(T0 + 11 * MIN);
  await engine.observe('worker-1', 'idle', T0 + 12 * MIN, 'p1', '');
  await engine.tick(T0 + 21 * MIN);
  expect(idleNotices(climbs)).toHaveLength(1);
  await engine.tick(T0 + 22 * MIN);
  expect(idleNotices(climbs)).toHaveLength(2);
  expect(idleNotices(climbs)[1]!.text).toContain('lead (assigned work); worker-1 (assigned work)');
});

test('no notice: no open work, a seat at work, or the entity\'s own main team', async () => {
  for (const scene of ['no work', 'working', 'main team'] as const) {
    const at = world(scene === 'main team');
    const clock = { now: T0 };
    const climbs: StatusClimb[] = [];
    const engine = engineOf(at, clock, () => scene !== 'no work', climbs);
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', scene === 'working' ? 'working' : 'idle', T0, 'p1', '');
    await engine.tick(T0 + 30 * MIN);
    expect(idleNotices(climbs), scene).toHaveLength(0);
  }
});

test('the delay is the team_idle policy', async () => {
  const at = world();
  const clock = { now: T0 };
  const climbs: StatusClimb[] = [];
  const engine = engineOf(at, clock, () => true, climbs, team(120));
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  await engine.tick(T0 + 1 * MIN);
  expect(idleNotices(climbs)).toHaveLength(0);
  await engine.tick(T0 + 2 * MIN);
  expect(idleNotices(climbs)).toHaveLength(1);
});

const logLines = (root: string): string[] => {
  const path = join(root, '.agents', 'team.log');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line.includes('team idle with open work')) : [];
};

test('one line in the team log per episode: told, or kept in the alarm outbox when no main team is registered here', async () => {
  for (const scene of ['told', 'no main team'] as const) {
    const at = world(false, scene === 'told');
    const clock = { now: T0 };
    const climbs: StatusClimb[] = [];
    const engine = engineOf(at, clock, (seat) => seat === 'lead', climbs);
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', 'idle', T0, 'p1', '');
    for (const minutes of [10, 12, 20, 40]) await engine.tick(T0 + minutes * MIN);
    const lines = logLines(at.root);
    expect(lines, scene).toHaveLength(1);
    expect(idleNotices(climbs), scene).toHaveLength(scene === 'told' ? 1 : 0);
    expect(lines[0], scene).toContain(scene === 'told'
      ? "watch [lead] team idle with open work: the entity's orchestrator was told: every seat, the lead included, has been idle for 10 minutes with open work: lead (assigned work)"
      : "watch [lead] team idle with open work: kept in this machine's alarm outbox for the entity's orchestrator on another machine (signed by the server's machine key, pin not yet owner-signed): every seat");
  }
});

test('team doctor names the alarm outbox when the entity\'s main team is not registered on this machine, and only then', () => {
  const gap = world(false, false);
  expect(climbTargetFindings(gap.home, gap.root)).toEqual([{ level: 'warn', text: "this team's alarms wait in this machine's alarm outbox for the entity's orchestrator on another machine: 0 waiting, never fetched; signed by the server's machine key, pin not yet owner-signed" }]);
  const found = world();
  expect(climbTargetFindings(found.home, found.root)).toEqual([]);
  const main = world(true);
  expect(climbTargetFindings(main.home, main.root)).toEqual([]);
});

test('a seat the watch never observes (not running, or stopped since the engine\'s copy) does not block the notice', async () => {
  const at = world();
  const clock = { now: T0 };
  const climbs: StatusClimb[] = [];
  const file = team();
  const engine = engineOf(at, clock, () => true, climbs, file);
  // The file lists lead and worker-1; only the lead is ever observed.
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.tick(T0 + 10 * MIN);
  expect(idleNotices(climbs)).toHaveLength(1);
  expect(idleNotices(climbs)[0]!.text).toContain('open work: lead (assigned work)');
});

test('a refreshed file is what the engine judges from: its thresholds now, and no state for a seat it dropped', async () => {
  const at = world();
  const clock = { now: T0 };
  const climbs: StatusClimb[] = [];
  const engine = engineOf(at, clock, () => true, climbs, team(600));
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  await engine.tick(T0 + 3 * MIN);
  expect(idleNotices(climbs)).toHaveLength(0);
  // The record now says team_idle is two minutes, and worker-1 is gone from the file.
  const next = team(120);
  next.seats = next.seats.filter((seat) => seat.name !== 'worker-1');
  engine.refresh(next);
  expect(engine.statusOf('worker-1')).toBeUndefined();
  expect(engine.statusOf('lead')).toBe('idle');
  await engine.tick(T0 + 3 * MIN + 1);
  const told = idleNotices(climbs);
  expect(told).toHaveLength(1);
  expect(told[0]!.text).toContain('open work: lead (assigned work)');
  expect(told[0]!.text).not.toContain('worker-1');
});

test('a seat the native gate will not type into is judged by its status; one a proven presence says is mid-turn is at work', async () => {
  for (const scene of ['held, quiet', 'proven at work'] as const) {
    const at = world();
    const clock = { now: T0 };
    const climbs: StatusClimb[] = [];
    const native = scene === 'held, quiet' ? { held: ['lead', 'worker-1'] } : { held: ['worker-1'], working: ['worker-1'] };
    const engine = engineOf(at, clock, () => true, climbs, team(), native);
    await engine.observe('lead', 'idle', T0, 'p0', '');
    await engine.observe('worker-1', 'idle', T0, 'p1', '');
    await engine.tick(T0 + 10 * MIN);
    expect(idleNotices(climbs), scene).toHaveLength(scene === 'held, quiet' ? 1 : 0);
  }
});

test('the idle alarm leaves paused unread mail out until the seat resumes', async () => {
  const at = world();
  const clock = { now: T0 };
  const climbs: StatusClimb[] = [];
  const dir = join(at.root, '.agents');
  writeSignedMail(at, mailFolder(at.root));
  const engine = engineOf(at, clock, () => false, climbs);
  await engine.observe('lead', 'idle', T0, 'p0', '');
  await engine.observe('worker-1', 'idle', T0, 'p1', '');
  updateState(dir, (state) => {
    state.seat_pauses = { 'worker-1': { by: 'lead', at: new Date(T0 + MIN).toISOString(), stops: [{ seat: 'worker-1', stage: 'ready' }] } };
  });
  clock.now = T0 + 10 * MIN;
  await engine.tick(clock.now);
  expect(idleNotices(climbs)).toEqual([]);

  updateState(dir, (state) => { delete state.seat_pauses; });
  clock.now += MIN;
  await engine.tick(clock.now);
  expect(idleNotices(climbs).map((notice) => notice.text)).toEqual([expect.stringContaining('worker-1 (unread mail)')]);
});
