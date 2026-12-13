// A seat stopped at a dialog reaches its lead in the mailbox the lead's turn reads. A hosted
// watch sends the daemon's own notice for a prompt and for a screen nobody recognises, each under
// its own id, so a seat whose cause changes is told again; the climb after the escalation window
// and one reminder after a long stretch go the same way when the entity's lead is the team's own
// lead. Nothing here answers a dialog: every line is a report. Screens, homes and panes are
// synthetic.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { verifiedOf } from '../src/approve/approval.ts';
import { daemonLockPath } from '../src/daemon/paths.ts';
import { writeDaemonState } from '../src/daemon/state.ts';
import { holdClimb, HELD_CLIMB_STALE_MS, hostedClimbTakes, loadHeldClimbs, releaseHeldClimb, runWatch, screenExcerpt, supersededClimbs } from '../src/commands/watch.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { TeamFile } from '../src/file/types.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { Live } from '../src/status/compare.ts';
import { forgetIdleEpisodes } from '../src/watch/dispatch.ts';
import { unreadMachine } from '../src/watch/machine.ts';
import { readPending } from '../src/send/pending.ts';
import {
  createSeatStatusEngine,
  PROMPT_REMINDER_MS,
  type StatusClimb,
  type StatusSource,
} from '../src/watch/status-events.ts';
import { withHostedLoop } from './helpers/hosted-watch.ts';
import { owner, world } from './send-native-fixtures.ts';
import { codexChoiceFrame } from './helpers/codex-limit-choice.ts';

const GROK_PERMISSION = readFileSync(join(import.meta.dir, 'fixtures', 'grok', '1.0.77', 'permission.txt'), 'utf8');
const GROK_PRIVACY = readFileSync(join(import.meta.dir, 'fixtures', 'grok', 'help-improve-idle.txt'), 'utf8');
const MIN = 60_000;

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function team(): TeamFile {
  const parsed = validateTeamFile(`format: 1
project: crew
coordinator: lead
operator: lead
session: crew
workspace:
  mode: shared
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
    cli: grok
    vendor: test
    model: Test
    version: "1"
    launch: grok
`);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.team;
}

const blockedSource = (): StatusSource => ({
  waitStatus: async () => ({ outcome: 'timeout', at: 0 }),
  promptReading: () => ({ kind: 'unknown', text: null }),
});

test('the excerpt is the last rows the pane shows, without the frame marks, and null with no screen', () => {
  const live: Live = {
    running: true,
    agents: [{ name: 'worker-1', agent: 'grok', pane: 'p1', workspace: 'w', status: 'blocked', cwd: '/x' }],
    workspaces: [],
    screens: { p1: GROK_PERMISSION },
  };
  const shown = screenExcerpt(live, 'worker-1');
  expect(shown).not.toBeNull();
  const rows = (shown as string).split('\n');
  expect(rows.length).toBeLessThanOrEqual(8);
  expect(shown).toContain('2 (●) Yes, proceed');
  expect(shown).toContain('1/3:select');
  expect(shown).not.toContain('┃');
  expect(screenExcerpt(live, 'nobody')).toBeNull();
  expect(screenExcerpt(null, 'worker-1')).toBeNull();
  expect(screenExcerpt({ ...live, screens: {} }, 'worker-1')).toBeNull();
});

test('a hosted climb is taken to this team\'s own lead, or across teams to the entity\'s orchestrator', () => {
  const crew = team();
  const climb = (seat: string, root: string, session: string): StatusClimb => ({
    seat: 'worker-1', id: 'evt-prompt-climb-x', text: 'crew: x', target: { seat, root, session },
  });
  expect(hostedClimbTakes(climb('lead', '/r/crew', 'crew'), '/r/crew', 'crew', crew)).toBe(true);
  // 2026-11-15: a climb to the entity's orchestrator in another checkout went to a runtime record
  // nobody reads. It now goes out as the daemon's notice to that seat's real inbox.
  expect(hostedClimbTakes(climb('orchestrator', '/r/other', 'other'), '/r/crew', 'crew', crew)).toBe(true);
  expect(hostedClimbTakes(climb('', '/r/other', 'other'), '/r/crew', 'crew', crew)).toBe(false);
  expect(hostedClimbTakes(climb('lead', '/r/crew', 'other'), '/r/crew', 'crew', crew)).toBe(false);
  expect(hostedClimbTakes(climb('worker-1', '/r/crew', 'crew'), '/r/crew', 'crew', crew)).toBe(false);
});

test('an unrecognised prompt escalates, then reminds once after the long window, and a taken climb writes no runtime record', async () => {
  const climbs: StatusClimb[] = [];
  const crew = team();
  // The team is its own entity: its lead is the entity's lead, as a main team's is.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blocked-prompt-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'crew');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  upsertTeam(home, teamIdOf(root), {
    project: 'crew',
    entity: 'crew',
    session: 'crew',
    root,
    roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  let clock = Date.parse('2026-11-14T18:18:00.000Z');
  const engine = createSeatStatusEngine({
    team: crew,
    root,
    home,
    source: blockedSource(),
    now: () => clock,
    promptEscalationSeconds: 300,
    deliverClimb: (climb) => {
      climbs.push(climb);
      return true;
    },
  });
  await engine.observe('worker-1', 'blocked', clock, 'p1', GROK_PERMISSION.replace(/1\/3:select/, 'xx'));
  clock += 5 * MIN;
  const escalated = await engine.tick(clock);
  expect(escalated.map((event) => event.input.record_id).filter((id) => id.startsWith('status:prompt-escalated:'))).toHaveLength(1);
  expect(climbs).toHaveLength(1);
  expect(climbs[0]?.target.seat).toBe('lead');
  expect(climbs[0]?.text).toContain('worker-1 is still at a blocked prompt after 5 minutes');
  expect(climbs[0]?.text).toContain('attempt 1');
  const epMatch = /episode (dialog-[A-Za-z0-9._-]+), attempt 1/.exec(climbs[0]?.text ?? '');
  expect(epMatch).not.toBeNull();
  const episode = epMatch![1]!;
  expect(escalated.flatMap((event) => event.escalatedMailboxPaths)).toHaveLength(0);
  expect(existsSync(join(root, '.agents', 'messages', 'lead'))).toBe(false);
  // Before the next 5-minute interval: quiet.
  clock += 4 * MIN;
  expect((await engine.tick(clock)).filter((event) => event.input.record_id.startsWith('status:prompt-reminder:'))).toHaveLength(0);
  // At 10 minutes (5 min after attempt 1): attempt 2 with the same persistent episode id.
  clock += 1 * MIN;
  const second = (await engine.tick(clock)).filter((event) => event.input.record_id.startsWith('status:prompt-reminder:'));
  expect(second).toHaveLength(1);
  expect(second[0]?.input.reason).toContain(`worker-1 is still at a blocked prompt after 10 minutes (episode ${episode}, attempt 2)`);
  expect(second[0]?.escalatedMailboxPaths).toHaveLength(0);
  expect(climbs).toHaveLength(2);
  expect(climbs[1]?.id).toBe(`evt-prompt-remind-worker-1-${episode}-a2`);
  // Repeated `observe('blocked')` at 15 minutes also triggers attempt 3 (no suppression at status === 'blocked').
  clock += 5 * MIN;
  const thirdStep = await engine.observe('worker-1', 'blocked', clock, 'p1', GROK_PERMISSION.replace(/1\/3:select/, 'xx'));
  expect(thirdStep.events.filter((event) => event.input.record_id.startsWith('status:prompt-reminder:'))).toHaveLength(1);
  expect(climbs).toHaveLength(3);
  expect(climbs[2]?.text).toContain(`episode ${episode}, attempt 3`);
  expect(climbs[2]?.id).toBe(`evt-prompt-remind-worker-1-${episode}-a3`);
  // Clearing the dialog stops all further re-notifications.
  clock += 1 * MIN;
  await engine.observe('worker-1', 'working', clock, 'p1', '');
  clock += 10 * MIN;
  expect((await engine.tick(clock)).filter((event) => event.input.kind === 'seat.prompt-escalated')).toHaveLength(0);
  expect(climbs).toHaveLength(3);
  expect(PROMPT_REMINDER_MS).toBe(5 * MIN);
});

function entityWorld(): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blocked-prompt-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'crew');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  upsertTeam(home, teamIdOf(root), {
    project: 'crew',
    entity: 'crew',
    session: 'crew',
    root,
    roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  return { root, home };
}

test('an overdue tick raises the escalation and the reminder under two mailbox identities', async () => {
  const climbs: StatusClimb[] = [];
  const { root, home } = entityWorld();
  let clock = Date.parse('2026-11-14T18:18:00.000Z');
  const engine = createSeatStatusEngine({
    team: team(),
    root,
    home,
    source: blockedSource(),
    now: () => clock,
    promptEscalationSeconds: 300,
    promptReminderMs: 60 * MIN,
    deliverClimb: (climb) => {
      climbs.push(climb);
      return true;
    },
  });
  await engine.observe('worker-1', 'blocked', clock, 'p1', '');
  clock += 90 * MIN;
  const emitted = await engine.tick(clock);
  expect(emitted.filter((event) => event.input.kind === 'seat.prompt-escalated')).toHaveLength(2);
  expect(climbs).toHaveLength(2);
  expect(new Set(climbs.map((climb) => climb.id)).size).toBe(2);
  expect(climbs.some((climb) => climb.id.startsWith('evt-prompt-remind-worker-1-'))).toBe(true);
});

test("the lead's own prompt climbs at once and re-notifies every 5 minutes until cleared (OD-20261213-11)", async () => {
  const climbs: StatusClimb[] = [];
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'blocked-prompt-lead-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'app');
  const mainRoot = join(base, 'crew');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  upsertTeam(home, teamIdOf(root), {
    project: 'app',
    entity: 'crew',
    session: 'app',
    root,
    roster: [{ agent: 'agt_lead00000000', seat: 'lead', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  upsertTeam(home, teamIdOf(mainRoot), {
    project: 'crew',
    entity: 'crew',
    session: 'crew',
    root: mainRoot,
    roster: [{ agent: 'agt_main00000000', seat: 'entity-main', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  let clock = Date.parse('2026-11-14T18:18:00.000Z');
  const engine = createSeatStatusEngine({
    team: team(),
    root,
    home,
    source: blockedSource(),
    now: () => clock,
    promptEscalationSeconds: 300,
    deliverClimb: (climb) => {
      climbs.push(climb);
      return true;
    },
  });
  await engine.observe('lead', 'blocked', clock, 'p0', '');
  expect(climbs).toHaveLength(1);
  expect(climbs[0]?.target.seat).toBe('entity-main');
  expect(climbs[0]?.text).toContain('attempt 1');
  const epMatch = /episode (dialog-[A-Za-z0-9._-]+), attempt 1/.exec(climbs[0]?.text ?? '');
  expect(epMatch).not.toBeNull();
  const episode = epMatch![1]!;
  clock += 5 * MIN;
  const second = await engine.tick(clock);
  expect(second.filter((event) => event.input.record_id.startsWith('status:prompt-reminder:'))).toHaveLength(1);
  expect(climbs).toHaveLength(2);
  expect(climbs[1]?.text).toContain(`episode ${episode}, attempt 2`);
  expect(climbs[1]?.id).toBe(`evt-prompt-remind-lead-${episode}-a2`);
  clock += 5 * MIN;
  await engine.tick(clock);
  expect(climbs).toHaveLength(3);
  expect(climbs[2]?.text).toContain(`episode ${episode}, attempt 3`);
  // Clearing the lead's dialog stops re-notification.
  clock += 1 * MIN;
  await engine.observe('lead', 'working', clock, 'p0', '');
  clock += 10 * MIN;
  expect((await engine.tick(clock)).filter((event) => event.input.kind === 'seat.prompt-escalated')).toHaveLength(0);
  expect(climbs).toHaveLength(3);
});

test.each([
  { cli: 'grok', prompt: 'command approval', screen: GROK_PERMISSION, status: 'blocked', off: [] as string[], notice: 'gravel waits at a permission prompt', excerpt: 'Yes, proceed' },
  { cli: 'grok', prompt: 'privacy banner', screen: GROK_PRIVACY, status: 'idle', off: [] as string[], notice: 'answer Opt out via /privacy and verify the ● Opt out row', excerpt: 'Help improve Grok' },
  // The watch never types: Codex's rate-limit model chooser is one notice to the lead, naming the
  // answer it recommends, whatever herdr calls the seat, and whichever of the two limit checks a
  // file may turn off (provider-error, out-of-tokens) its approved record turns off.
  ...[[], ['provider-error'], ['out-of-tokens']].flatMap((off) => ['blocked', 'idle'].map((status) => ({
    cli: 'codex', prompt: `rate-limit model chooser (${[status, ...off.map((name) => `${name} off`)].join(', ')})`, screen: codexChoiceFrame(1), status, off,
    notice: 'gravel waits at Codex\'s "Approaching rate limits" model chooser, and the watch does not answer it; recommended answer: 2. Keep current model',
    excerpt: '2. Keep current model',
  }))),
])('a hosted watch tells the lead about its $cli $prompt once, with the screen and no input', async ({ cli, screen, status, off, notice, excerpt }) => {
  const when = new Date('2026-11-14T18:18:00.000Z');
  const made = world(null, [{ name: 'gravel', role: 'implementer', cli, launch: cli }]);
  cleanups.push(made.cleanup);
  // A check is off only under an approved record: the file names it, and the standing is verified.
  const teamPath = join(made.dir, 'team.yaml');
  if (off.length > 0) {
    writeFileSync(teamPath, `${readFileSync(teamPath, 'utf8')}watch:\n  checks:\n${off.map((name) => `    ${name}: off\n`).join('')}`);
  }
  const written = validateTeamFile(readFileSync(teamPath, 'utf8'));
  if (!written.ok) throw new Error(JSON.stringify(written.errors));
  expect(written.team.watch.checks).toEqual(off);
  const standing = off.length > 0 ? verifiedOf(written.team, teamPath, made.root, when) : ({ kind: 'none' } as const);
  updateState(made.dir, (state) => {
    const session = (state.sessions.acme ??= emptySession());
    session.seats.gravel = {
      stage: 'ready',
      cli,
      pane: 'pane-gravel',
      last_active: when.toISOString(),
      launched: { shell: 31, cli: [32], cli_start: [11] },
    };
  });
  const live: Live = {
    running: true,
    agents: [{ name: 'gravel', agent: cli, pane: 'pane-gravel', workspace: 'gravel', status, cwd: made.root }],
    workspaces: [],
    screens: { 'pane-gravel': screen },
    processes: { 'pane-gravel': { shell: 31, foreground: [32] } },
    foreground: { 'pane-gravel': [cli] },
  };
  forgetIdleEpisodes();
  writeDaemonState(made.home, {
    format: 1,
    pid: process.pid,
    uid: typeof process.getuid === 'function' ? process.getuid() : -1,
    since: when.toISOString(),
    startedBy: 'manual',
    version: 'test',
    heartbeatAt: when.toISOString(),
    socket: join(made.home, 'daemon.sock'),
    features: { broker: 'absent' },
    stuck: [],
    roots: [{ root: made.root, team: 'acme', send: 'serving', bus: 'serving', why: null }],
  });
  mkdirSync(dirname(daemonLockPath(made.home)), { recursive: true });
  writeFileSync(daemonLockPath(made.home), `${String(process.pid)}\n`);
  const keys: string[] = [];
  const leadDrops = join(made.dir, 'send-drops', 'acme', 'lead');
  const run = async (): Promise<number> => {
    const io = owner(made.root);
    return runWatch([], io, withHostedLoop({
      live: () => live,
      machine: () => unreadMachine(),
      standing: () => standing,
      readChecks: () => [],
      screen: () => null,
      status: () => null,
      foreground: () => null,
      typeText: () => { keys.push('text'); return false; },
      pressEnter: () => { keys.push('enter'); return false; },
      sendKey: (_pane, key) => { keys.push(key); return false; },
      typedWake: async () => { keys.push('wake'); return { delivered: false, why: 'test' } as never; },
      clearWakeLine: async () => { keys.push('clear'); return false as never; },
      sleep: async () => {},
      notify: () => {},
      now: () => when,
      async wait() {
        // The cycle completes before a notice delivers. Keep this synthetic host alive until
        // the worker finishes the drop, then end it before checking the record.
        const deadline = performance.now() + 3000;
        while (!readPending(leadDrops).some((entry) => entry.id.startsWith('blocked-episode-gravel-'))) {
          if (performance.now() >= deadline) throw new Error('the hosted notice did not reach the lead');
          await Bun.sleep(10);
        }
        return false;
      },
      alive: () => false,
      pid: 1,
      home: made.home,
      pushWork: async () => ({ ok: false, refused: 'the route refused' }),
      busPublish: async () => ({ kind: 'unavailable' }),
    }));
  };
  expect(await run()).toBe(0);
  forgetIdleEpisodes();
  const notices = existsSync(leadDrops)
    ? readdirSync(leadDrops).filter((name) => name.startsWith('blocked-episode-gravel-') && !name.includes('.'))
    : [];
  expect(notices).toHaveLength(1);
  const body = (JSON.parse(readFileSync(join(leadDrops, notices[0] as string), 'utf8')) as { payload: { body: string } }).payload.body;
  expect(body).toContain(notice);
  expect(body).toContain('On its screen:');
  expect(body).toContain(excerpt);
  expect(keys).toEqual([]);
  // One trouble, one message: no other notice about the seat reached the lead.
  const others = existsSync(leadDrops)
    ? readdirSync(leadDrops).filter((name) => !name.includes('.') && readFileSync(join(leadDrops, name), 'utf8').includes('gravel'))
    : [];
  expect(others).toEqual(notices);
});

test('a taken climb is held on disk until it is sent, so a restarted daemon still sends it', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'climbs-held-')));
  try {
    const climb: StatusClimb = { seat: 'worker-1', id: 'evt-prompt-lead-worker-1-abc', text: 'crew: x', target: { seat: 'orchestrator', root: '/r/main', session: 'main' } };
    const first: { climb: StatusClimb; tries: number }[] = [];
    holdClimb(dir, first, climb);
    holdClimb(dir, first, climb);
    expect(first).toHaveLength(1);
    // A new process: its queue starts empty and reads the held climb back, once.
    const after: { climb: StatusClimb; tries: number }[] = [];
    loadHeldClimbs(dir, after);
    loadHeldClimbs(dir, after);
    expect(after.map((held) => held.climb)).toEqual([climb]);
    releaseHeldClimb(dir, climb.id);
    const released: { climb: StatusClimb; tries: number }[] = [];
    loadHeldClimbs(dir, released);
    expect(released).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only the newest climb per seat and prompt is sent, and none a run held more than 30 minutes ago', () => {
  // 2026-11-15: a climb held by the run before a restart went out beside the new run's climb for
  // the same prompt, and the lead got the escalation twice.
  const now = new Date('2026-11-15T11:40:00.000Z');
  const target = { seat: 'orchestrator', root: '/r/main', session: 'main' };
  const climb = (id: string, at: string): { climb: StatusClimb; tries: number } => ({ climb: { seat: 'worker-1', id, text: 'x', at, target }, tries: 0 });
  const dropped: string[] = [];
  const kept = supersededClimbs([
    climb('evt-prompt-climb-worker-1-a', '2026-11-15T11:20:00.000Z'),
    climb('evt-prompt-climb-worker-1-b', '2026-11-15T11:38:00.000Z'),
    climb('evt-prompt-remind-worker-1-c', '2026-11-15T11:39:00.000Z'),
    climb('evt-prompt-climb-worker-2-d', new Date(now.getTime() - HELD_CLIMB_STALE_MS - 1).toISOString()),
  ], now, (one) => dropped.push(one.id));
  expect(kept.map((one) => one.climb.id)).toEqual(['evt-prompt-climb-worker-1-b', 'evt-prompt-remind-worker-1-c']);
  expect(dropped).toEqual(['evt-prompt-climb-worker-1-a', 'evt-prompt-climb-worker-2-d']);
  // A lead's unread climb is raised once per episode: it never expires.
  const lead = supersededClimbs([climb('evt-prompt-lead-worker-3-e', '2026-11-15T09:00:00.000Z')], now, () => {});
  expect(lead).toHaveLength(1);
  // An undated climb reads its id's stamp, and never outranks a newer dated one.
  const undated = { climb: { seat: 'worker-1', id: 'evt-prompt-climb-worker-1-20261115T113000000Z', text: 'x', target }, tries: 2 };
  const order = supersededClimbs([undated, climb('evt-prompt-climb-worker-1-f', '2026-11-15T11:39:00.000Z')], now, () => {});
  expect(order.map((one) => one.climb.id)).toEqual(['evt-prompt-climb-worker-1-f']);
});
