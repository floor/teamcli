// A lead hears when one of its seats stops: once per idle episode, silently when the seat already
// reported, grouped when seats stop together, at once when a seat is stuck.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { getPolicySpec } from '../src/policy/types.ts';
import type { HistoryEntry } from '../src/send/history.ts';
import { emptySession } from '../src/state.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import { newMemory, pass } from '../src/watch/pass.ts';
import type { Screen } from '../src/watch/screen.ts';
import { DRAFT_CONFIRM_MS, EXITED_CONFIRM_MS, NOTICE_TRIES, runSeatNotices, SEAT_NOTICE_DEFAULT_SECONDS, seatNoticePath, seatNoticeTold, seatReadingOf, STUCK_CONFIRM_MS, type NoticeTarget, type SeatNoticeInput } from '../src/watch/seat-notice.ts';
import { lastFinishedTurn, newProbeMemory, noteProbe, NOTICE_WAKE_MIN_MS, presenceLeftWorking, startSeatNoticeWake } from '../src/watch/seat-notice-wake.ts';

const SETTLE = SEAT_NOTICE_DEFAULT_SECONDS * 1000;
const T0 = Date.parse('2026-11-23T12:00:00.000Z');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'seat-notice-'));
  dirs.push(dir);
  return dir;
}

function seat(name: string, patch: Partial<SeatObservation> & { kind?: Screen['kind'] } = {}): SeatObservation {
  const { kind, ...rest } = patch;
  return {
    name, seat: { cli: 'codex', model: 'm', version: '1', display: name }, rule: undefined, agent: undefined, herdr: true,
    screen: { kind: kind ?? 'idle' } as Screen, cli: 'codex', vendor: 'v', account: 'v', quota: [], identity: 'same', launcher: false, continuity: 'other',
    running: true, recorded: 'ready', quiet: true, working: false, prompt: false, lead: false, parked: false, stopped: false, attention: null,
    dialogText: null, model: null, history: { lastWorking: undefined, idleSince: undefined }, queued: false,
    ...rest,
  } as SeatObservation;
}
const working = (name: string): SeatObservation => seat(name, { working: true, quiet: false, kind: 'working' });

type Sent = { target: NoticeTarget; body: string; id: string };
function world(options: Partial<SeatNoticeInput> & { refuse?: (target: NoticeTarget) => boolean } = {}) {
  const dir = folder();
  const sent: Sent[] = [];
  const logged: string[] = [];
  const history: HistoryEntry[] = [];
  const { refuse, ...over } = options;
  const at = (now: number, observations: SeatObservation[]) => runSeatNotices({
    dir, root: '/r', session: 's', project: 'acme', lead: 'lead', observations, nativeWorking: new Set(), now,
    delayOf: () => SETTLE,
    history: () => history,
    main: () => ({ root: '/main', session: 'm', seat: 'chief' }),
    send: async (target, body, id) => {
      if (refuse?.(target) === true) return { ok: false, text: 'refused' };
      sent.push({ target, body, id });
      return { ok: true, text: '' };
    },
    log: (line) => { logged.push(line); },
    ...over,
  });
  return { dir, sent, logged, history, at };
}
const line = (from: string, to: string, ts: number, body = 'x'): HistoryEntry => ({ ts: new Date(ts).toISOString(), from, to, body, id: `${from}-${String(ts)}`, outcome: 'sent' });

describe('idle', () => {
  test('working to idle tells the lead once, after the settle time, with who, since when and the task', async () => {
    const w = world();
    w.history.push(line('lead', 'a', T0 - 5_000, 'build the parser'));
    await w.at(T0, [seat('lead'), working('a')]);
    const due = await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    expect(due).toBe(T0 + 1_000 + SETTLE);
    expect(w.sent).toEqual([]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target).toEqual({ root: '/r', session: 's', seat: 'lead' });
    expect(w.sent[0]!.body).toContain('a is idle since 12:00:01Z');
    expect(w.sent[0]!.body).toContain('did not report');
    expect(w.sent[0]!.body).toContain('build the parser');
    await w.at(T0 + 60_000, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
  });

  test('a done seat a person then looks at (done turning idle) starts no new episode and tells the lead nothing more', async () => {
    const w = world();
    const done = (name: string): SeatObservation => seat(name, { agent: { name, pane: 'p', status: 'done' } as never });
    const looked = (name: string): SeatObservation => seat(name, { agent: { name, pane: 'p', status: 'idle' } as never });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), done('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), done('a')]);
    expect(w.sent).toHaveLength(1);
    await w.at(T0 + 60_000, [seat('lead'), looked('a')]);
    await w.at(T0 + 60_000 + SETTLE, [seat('lead'), looked('a')]);
    await w.at(T0 + 300_000, [seat('lead'), looked('a')]);
    expect(w.sent).toHaveLength(1);
  });

  test('a new turn is a new episode', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1, [seat('lead'), seat('a')]);
    await w.at(T0 + 1 + SETTLE, [seat('lead'), seat('a')]);
    await w.at(T0 + 20_000, [seat('lead'), working('a')]);
    await w.at(T0 + 30_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 30_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(2);
    expect(new Set(w.sent.map((one) => one.id)).size).toBe(2);
  });

  test('a turn too short for any pass to see running is still an episode, by the CLI\'s own events', async () => {
    let turn: { from: number; to: number } | null = { from: T0 - 70_000, to: T0 - 60_000 };
    const w = world({ nativeTurn: () => turn });
    await w.at(T0, [seat('lead'), seat('a')]);
    await w.at(T0 + 120_000, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
    turn = { from: T0 + 122_000, to: T0 + 125_000 };
    await w.at(T0 + 126_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 125_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('a is idle since 12:02:05Z');
    await w.at(T0 + 300_000, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
  });

  test('a bare idle a daemon restart wrote is no turn', () => {
    const root = folder();
    const stateDir = join(root, '.agents');
    const paths = presencePaths(stateDir, 's', 'a')!;
    mkdirSync(dirname(paths.log), { recursive: true });
    const row = (state: string, at: number, binding = 'b1') => JSON.stringify({ applied: true, state, binding, observedAt: new Date(at).toISOString() });
    writeFileSync(paths.log, `${row('working', T0)}\n${row('idle', T0 + 5_000)}\n`);
    expect(lastFinishedTurn(stateDir, 's', 'a')).toEqual({ from: T0, to: T0 + 5_000 });
    writeFileSync(paths.log, `${row('working', T0)}\n${row('idle', T0 + 5_000)}\n${row('idle', T0 + 60_000, 'b2')}\n`);
    expect(lastFinishedTurn(stateDir, 's', 'a')).toBeNull();
    writeFileSync(paths.log, `${row('working', T0, 'b1')}\n${row('idle', T0 + 5_000, 'b2')}\n`);
    expect(lastFinishedTurn(stateDir, 's', 'a')).toBeNull();
    expect(lastFinishedTurn(stateDir, 's', 'nobody')).toBeNull();
  });

  test('a seat back at work inside the settle time is not reported', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 3_000, [seat('lead'), working('a')]);
    await w.at(T0 + 3_000 + SETTLE, [seat('lead'), working('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a seat that reported to its lead this turn is silent', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000, [seat('lead'), working('a')]);
    w.history.push(line('a', 'lead', T0 + 2_000));
    await w.at(T0 + 3_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 3_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a report that only reached someone else, or an older one, does not silence it', async () => {
    const w = world();
    w.history.push(line('a', 'lead', T0 - 60_000));
    await w.at(T0, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000, [seat('lead'), working('a')]);
    w.history.push(line('a', 'b', T0 + 2_000));
    await w.at(T0 + 3_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 3_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
  });

  test('seats that stop in one window share one message', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), working('a'), working('b')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a'), working('b')]);
    await w.at(T0 + 5_000, [seat('lead'), seat('a'), seat('b')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toEqual([]);
    await w.at(T0 + 5_000 + SETTLE, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('2 seats');
    expect(w.sent[0]!.body).toContain('- a is idle');
    expect(w.sent[0]!.body).toContain('- b is idle');
  });

  test('a stream of stopping seats cannot hold the first past twice its settle time', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), working('a'), working('b')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a'), working('b')]);
    await w.at(T0 + 1_000 + 2 * SETTLE - 1_000, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toEqual([]);
    await w.at(T0 + 1_000 + 2 * SETTLE, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('a is idle');
    expect(w.sent[0]!.body).not.toContain('b is idle');
  });

  test('a watch restart repeats nothing and keeps an episode that began while it was down', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), working('a'), seat('b')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a'), seat('b')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toHaveLength(1);
    // The same ledger, a new process: the told seat stays told, an idle seat is no new episode.
    await w.at(T0 + 60_000, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toHaveLength(1);
    await w.at(T0 + 70_000, [seat('lead'), working('b'), seat('a')]);
    // Down while b finished: the first pass back sees it idle, and reports it once.
    await w.at(T0 + 200_000, [seat('lead'), seat('b'), seat('a')]);
    await w.at(T0 + 200_000 + SETTLE, [seat('lead'), seat('b'), seat('a')]);
    await w.at(T0 + 300_000, [seat('lead'), seat('b'), seat('a')]);
    expect(w.sent).toHaveLength(2);
  });

  test('a seat already idle when the watch first sees it is not reported', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), seat('a')]);
    await w.at(T0 + 10 * SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a launch turn nobody asked for is silent; a message after the launch makes the turn count', async () => {
    const launch = T0 - 5_000;
    const quietBoot = world({ launchOf: () => launch });
    await quietBoot.at(T0, [seat('lead'), working('a')]);
    await quietBoot.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await quietBoot.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(quietBoot.sent).toEqual([]);
    // The next turn is ordinary work.
    await quietBoot.at(T0 + 30_000, [seat('lead'), working('a')]);
    await quietBoot.at(T0 + 31_000, [seat('lead'), seat('a')]);
    await quietBoot.at(T0 + 31_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(quietBoot.sent).toHaveLength(1);

    const asked = world({ launchOf: () => launch });
    asked.history.push(line('lead', 'a', T0 - 1_000, 'first task'));
    await asked.at(T0, [seat('lead'), working('a')]);
    await asked.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await asked.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(asked.sent).toHaveLength(1);
  });

  test('a restart is a new launch: its first turn is silent too', async () => {
    let launch = T0 - 600_000;
    const w = world({ launchOf: () => launch });
    await w.at(T0, [seat('lead'), seat('a')]);
    launch = T0 + 1_000;
    await w.at(T0 + 2_000, [seat('lead'), working('a')]);
    await w.at(T0 + 3_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 3_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a pass that first reads a new launch after the seat\'s first real turn still reports that turn', async () => {
    let launch = T0 - 600_000;
    let turn: { from: number; to: number } | null = null;
    const w = world({ launchOf: () => launch, nativeTurn: () => turn });
    w.history.push(line('lead', 'a', T0 + 50_000, 'first task'));
    await w.at(T0, [seat('lead'), seat('a')]);
    launch = T0 + 10_000;
    turn = { from: T0 + 50_000, to: T0 + 55_000 };
    await w.at(T0 + 56_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 55_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('a is idle');
  });

  test('a lead is never told about itself, and a one-seat team hears nothing', async () => {
    const w = world();
    await w.at(T0, [working('lead')]);
    await w.at(T0 + 1_000, [seat('lead')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead')]);
    expect(w.sent).toEqual([]);
  });

  test('the policy turns it off for one seat', async () => {
    const w = world({ delayOf: (name) => (name === 'a' ? null : SETTLE) });
    await w.at(T0, [seat('lead'), working('a'), working('b')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a'), seat('b')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a'), seat('b')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).not.toContain('a is idle');
    expect(w.sent[0]!.body).toContain('b is idle');
  });

  test('the policy sets the delay', async () => {
    const w = world({ delayOf: () => 30_000 });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
    await w.at(T0 + 31_000, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
  });

  test('the policy\'s name, default and values', () => {
    const spec = getPolicySpec('seat-notice')!;
    expect(spec.defaultValue).toBe(SEAT_NOTICE_DEFAULT_SECONDS);
    expect(spec.levels).toEqual(['entity', 'project', 'team', 'seat']);
    expect(spec.parseValue('off')).toBe('off');
    expect(spec.parseValue('30s')).toBe(30);
    expect(spec.parseValue('never')).toBeNull();
  });
});

describe('stuck is not idle', () => {
  const mailFrame = (name: string) => readFileSync(new URL(`./fixtures/claude-code/2.1.333/mail-${name}.txt`, import.meta.url), 'utf8');

  function watchClaudeLead() {
    const checked = validateTeamFile(`format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "4.6"
    launch: claude
`);
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    const memory = newMemory();
    return (screen: string, now: number) => {
      let lead: SeatObservation | undefined;
      let unsentSince: number | null | undefined;
      pass({
        team: checked.team, watch: checked.team.watch, state: emptySession(), memory, now,
        machine: { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: null, swapFree: null, swapUsed: null },
        live: { running: true, agents: [{ name: 'lead', agent: 'claude', pane: 'w1:p1', workspace: 'w1', status: 'done', cwd: null }],
          workspaces: [], screens: { 'w1:p1': screen } },
        queued: new Set(['lead']),
        onUnsent: (_name, since) => { unsentSince = since; },
        onObservations: (seats) => { [lead] = seats; },
      });
      if (lead === undefined) throw new Error('the lead was not observed');
      return { lead, unsentSince };
    };
  }

  test('a captured Claude mail wake gives no draft or stuck alarm as it is staged, queued and answered', async () => {
    const w = world();
    const observe = watchClaudeLead();
    const staged = mailFrame('staged');
    const first = observe(staged, T0);
    expect(first.lead.screen.kind).toBe('unsent');
    expect(first.lead.ownBox).toBe('wake');
    await w.at(T0, [first.lead]);
    const held = observe(staged, T0 + STUCK_CONFIRM_MS);
    await w.at(T0 + STUCK_CONFIRM_MS, [held.lead]);
    const queued = observe(mailFrame('queued'), T0 + 6_000);
    expect(queued.lead.working).toBe(true);
    await w.at(T0 + 6_000, [queued.lead]);
    const settled = observe(mailFrame('settled'), T0 + 15_000);
    expect(settled.lead.screen.kind).toBe('idle');
    await w.at(T0 + 15_000, [settled.lead]);
    expect(w.sent).toEqual([]);
    expect(held.unsentSince).toBeNull();
  });

  test('a Claude mail wake interrupts a draft confirmation and added text still raises its own alarm', async () => {
    const w = world();
    const observe = watchClaudeLead();
    const staged = mailFrame('staged');
    const draft = staged.replace('[w:9ff9]', '[w:9ff9] check the command before running');
    const seen = observe(draft, T0);
    expect(seen.lead.ownBox).toBeUndefined();
    await w.at(T0, [seen.lead]);
    await w.at(T0 + STUCK_CONFIRM_MS, [observe(staged, T0 + STUCK_CONFIRM_MS).lead]);
    const returned = T0 + 6_000;
    await w.at(returned, [observe(draft, returned).lead]);
    expect(w.sent).toEqual([]);
    await w.at(returned + DRAFT_CONFIRM_MS, [observe(draft, returned + DRAFT_CONFIRM_MS).lead]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target.seat).toBe('chief');
    expect(w.sent[0]!.body).toContain('unsent text for 3 min');
  });

  test('typing into the lead pane does not raise an alarm until the same text holds for three minutes', async () => {
    const w = world();
    const observe = watchClaudeLead();
    const staged = mailFrame('staged');
    const first = staged.replace('[w:9ff9]', '[w:9ff9] first draft');
    const edited = staged.replace('[w:9ff9]', '[w:9ff9] longer draft');
    const now = Date.parse('2026-12-03T23:01:08Z');
    await w.at(now, [observe(first, now).lead]);
    await w.at(now + 5_000, [observe(first, now + 5_000).lead]);
    expect(w.sent).toEqual([]);
    const edit = now + 170_000;
    await w.at(edit, [observe(edited, edit).lead]);
    await w.at(now + 180_000, [observe(edited, now + 180_000).lead]);
    expect(w.sent).toEqual([]);
    await w.at(edit + 180_000, [observe(edited, edit + 180_000).lead]);
    expect(w.sent.map(({ body }) => body)).toEqual(['Team acme, its lead: lead has had unsent text for 3 min.']);
  });

  test('an unreadable second look cannot confirm unsent text', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), seat('a', { kind: 'unsent', draftSince: T0 })]);
    await w.at(T0 + DRAFT_CONFIRM_MS, [seat('lead'), seat('a', { kind: 'unknown' })]);
    expect(w.sent).toEqual([]);
  });

  const cases: [string, Partial<SeatObservation> & { kind?: Screen['kind'] }, string][] = [
    ['a permission dialog', { kind: 'permission', prompt: true, quiet: false, dialogText: 'Run this?' }, 'permission dialog'],
    ['a trust dialog', { kind: 'trust', prompt: true, quiet: false }, 'trust dialog'],
    ['a question', { kind: 'question', prompt: true, quiet: false }, 'question dialog'],
    ['a login screen', { kind: 'login', prompt: true, quiet: false }, 'login screen'],
    ['a limit screen', { screen: { kind: 'rate limit', reset: { kind: 'at', value: '3pm' } } }, 'usage limit'],
    ['a repeated API error', { screen: { kind: 'provider error', reason: 'repeated-api-error', status: '529' } }, 'API error'],
  ];
  for (const [name, patch, words] of cases) {
    test(`${name}: told after the short confirm, with the reason, once`, async () => {
      const w = world();
      await w.at(T0, [seat('lead'), seat('a', patch)]);
      expect(w.sent).toEqual([]);
      await w.at(T0 + STUCK_CONFIRM_MS, [seat('lead'), seat('a', patch)]);
      expect(w.sent).toHaveLength(1);
      expect(w.sent[0]!.body).toContain('a is stuck');
      expect(w.sent[0]!.body).toContain(words);
      await w.at(T0 + 60_000, [seat('lead'), seat('a', patch)]);
      expect(w.sent).toHaveLength(1);
    });
  }

  test('an unchanged draft reports once, and clearing the box starts a new clock', async () => {
    const w = world();
    const draft = (since: number) => seat('a', { kind: 'unsent', draftSince: since });
    await w.at(T0, [seat('lead'), draft(T0)]);
    await w.at(T0 + DRAFT_CONFIRM_MS, [seat('lead'), draft(T0)]);
    expect(w.sent.map(({ body }) => body)).toEqual(['a has had unsent text for 3 min.']);
    await w.at(T0 + DRAFT_CONFIRM_MS + SETTLE, [seat('lead'), draft(T0)]);
    expect(w.sent).toHaveLength(1);
    const next = T0 + DRAFT_CONFIRM_MS + 2 * SETTLE;
    await w.at(next - 1, [seat('lead'), seat('a')]);
    await w.at(next, [seat('lead'), draft(next)]);
    await w.at(next + DRAFT_CONFIRM_MS - 1, [seat('lead'), draft(next)]);
    expect(w.sent).toHaveLength(1);
    await w.at(next + DRAFT_CONFIRM_MS, [seat('lead'), draft(next)]);
    expect(w.sent).toHaveLength(2);
  });

  test('a dialog that flashes by inside a turn says nothing', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), seat('a', { kind: 'permission', prompt: true, quiet: false })]);
    await w.at(T0 + 1_000, [seat('lead'), working('a')]);
    await w.at(T0 + STUCK_CONFIRM_MS, [seat('lead'), working('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a CLI that exited: told with the exact restart command, and never restarted', async () => {
    const w = world();
    const gone = seat('a', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), gone]);
    await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), gone]);
    expect(w.sent).toEqual([]);
    await w.at(T0 + 1_000 + EXITED_CONFIRM_MS, [seat('lead'), gone]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('its CLI has exited');
    expect(w.sent[0]!.body).toContain('team restart a');
    expect(w.sent[0]!.body).toContain('was not restarted');
  });

  test('a swap that passes through no CLI says nothing', async () => {
    const w = world();
    const gone = seat('a', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), gone]);
    await w.at(T0 + 4_000, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000 + EXITED_CONFIRM_MS, [seat('lead'), working('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a seat a person stopped or parked is left alone', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), working('a')]);
    const stopped = seat('a', { running: false, stopped: true, quiet: false });
    await w.at(T0 + 1_000, [seat('lead'), stopped]);
    await w.at(T0 + 60_000, [seat('lead'), stopped]);
    expect(w.sent).toEqual([]);
    expect(seatReadingOf(seat('b', { parked: true }), new Set()).kind).toBe('off');
  });

  test('a seat restarted after an exit is not reported as a finished turn', async () => {
    const w = world();
    const gone = seat('a', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), gone]);
    await w.at(T0 + 1_000 + EXITED_CONFIRM_MS, [seat('lead'), gone]);
    await w.at(T0 + 30_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 30_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
  });

  test('an exited seat gets its restart command even if the older notice spoke first', async () => {
    const w = world({ toldElsewhere: () => true });
    const gone = seat('a', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [seat('lead'), gone]);
    await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), gone]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('team restart a');
  });

  test('a trouble the older notice already told is not told twice, either way round', async () => {
    const w = world({ toldElsewhere: () => true });
    const held = seat('a', { kind: 'permission', prompt: true, quiet: false });
    await w.at(T0, [seat('lead'), held]);
    await w.at(T0 + STUCK_CONFIRM_MS, [seat('lead'), held]);
    expect(w.sent).toEqual([]);
    expect(seatNoticeTold(w.dir, 's', 'a', ['dialog'])).toBe(true);
    expect(seatNoticeTold(w.dir, 's', 'a', ['limit'])).toBe(false);
  });
});

describe('a seat herdr lists without its name', () => {
  test('is not called exited while its recorded pane still runs a CLI', async () => {
    // After a reboot herdr can list a seat's CLI on its recorded pane with no name: the pass finds
    // no agent by the seat's name, but the CLI is there.
    const w = world({ recordedPaneRunsCli: (name) => name === 'a' });
    const unnamed = seat('a', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [seat('lead'), unnamed]);
    await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), unnamed]);
    await w.at(T0 + EXITED_CONFIRM_MS + 60_000, [seat('lead'), unnamed]);
    expect(w.sent).toEqual([]);
  });

  test('is called exited when its recorded pane runs no CLI', async () => {
    const w = world({ recordedPaneRunsCli: () => false });
    const gone = seat('a', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [seat('lead'), gone]);
    await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), gone]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('a is stuck since');
    expect(w.sent[0]!.body).toContain('its CLI has exited');
  });
});

describe('a trouble the older notice only kept in the lead\'s inbox', () => {
  test('is not written to the lead again; the main orchestrator hears the lead was not reached', async () => {
    const w = world({ toldElsewhere: () => 'kept' });
    const held = seat('a', { kind: 'permission', prompt: true, quiet: false });
    await w.at(T0, [seat('lead'), held]);
    await w.at(T0 + STUCK_CONFIRM_MS, [seat('lead'), held]);
    expect(w.sent.map((one) => one.target.seat)).toEqual(['chief']);
    expect(w.sent[0]!.body).toContain('its lead lead has this waiting in its inbox');
    expect(w.sent[0]!.body).toContain('a is stuck since');
    expect(seatNoticeTold(w.dir, 's', 'a', ['dialog'])).toBe(true);
    await w.at(T0 + STUCK_CONFIRM_MS + 60_000, [seat('lead'), held]);
    expect(w.sent).toHaveLength(1);
  });
});

describe('who is told', () => {
  test('a lead that exited with no live route: its seats\' notice goes to the main orchestrator', async () => {
    const w = world({ refuse: (target) => target.seat === 'lead' });
    const gone = seat('lead', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [gone, working('a')]);
    await w.at(T0 + 1_000, [gone, seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [gone, seat('a')]);
    const toMain = w.sent.filter((one) => one.body.includes('a is idle'));
    expect(toMain).toHaveLength(1);
    expect(toMain[0]!.target.seat).toBe('chief');
    expect(toMain[0]!.body).toContain('its lead lead cannot be reached');
  });

  test('a live lead with missing observation or stale pane identity still receives idle notices directly without escalating', async () => {
    // 1. Lead omitted from observations (e.g. watch read-pass budget ran out before reaching lead).
    const w1 = world();
    await w1.at(T0, [working('a')]);
    await w1.at(T0 + 1_000, [seat('a')]);
    await w1.at(T0 + 1_000 + SETTLE, [seat('a')]);
    expect(w1.sent).toHaveLength(1);
    expect(w1.sent[0]!.target.seat).toBe('lead');
    expect(w1.sent[0]!.body).not.toContain('cannot be reached');

    // 2. Lead whose pane identity looks gone, but whose live socket route still accepts delivery.
    const w2 = world();
    const staleLead = seat('lead', { identity: 'gone' });
    await w2.at(T0, [staleLead, working('a')]);
    await w2.at(T0 + 1_000, [staleLead, seat('a')]);
    await w2.at(T0 + 1_000 + SETTLE, [staleLead, seat('a')]);
    const idleNotices = w2.sent.filter((one) => one.body.includes('a is idle'));
    expect(idleNotices).toHaveLength(1);
    expect(idleNotices[0]!.target.seat).toBe('lead');
    expect(idleNotices[0]!.body).not.toContain('cannot be reached');
  });

  test('a model-drift hold on the lead never escalates as cannot be reached', async () => {
    const w = world({
      send: async (target, body, id) => {
        if (target.seat === 'lead') {
          return { ok: false, text: 'lead: not delivered: the model-drift policy holds every drift until the seat is repaired' };
        }
        w.sent.push({ target, body, id });
        return { ok: true, text: '' };
      },
    });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
  });

  test('a local notice delivery deadline timeout never escalates as cannot be reached and retries locally', async () => {
    let attempts = 0;
    const w = world({
      send: async (target, body, id) => {
        if (target.seat === 'lead') {
          attempts += 1;
          if (attempts === 1) {
            return { ok: false, text: "team send: lead: not delivered: the notice delivery deadline passed; kept in lead's inbox" };
          }
        }
        w.sent.push({ target, body, id });
        return { ok: true, text: '' };
      },
    });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    // First pass timed out locally: never escalated to chief.
    expect(w.sent).toEqual([]);
    // Next pass retries lead and delivers directly.
    await w.at(T0 + 1_000 + SETTLE + 5_000, [seat('lead'), seat('a')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target.seat).toBe('lead');
    expect(w.sent[0]!.body).not.toContain('cannot be reached');
  });

  test('a lead whose delivery failed: the main orchestrator is told instead', async () => {
    const w = world({ refuse: (target) => target.seat === 'lead' });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent.map((one) => one.target.seat)).toEqual(['chief']);
  });

  test('a lead that is itself stuck is reported to the main orchestrator, not to itself', async () => {
    const w = world();
    const held = seat('lead', { kind: 'permission', prompt: true, quiet: false });
    await w.at(T0, [held]);
    await w.at(T0 + STUCK_CONFIRM_MS, [held]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target.seat).toBe('chief');
  });

  test('the main orchestrator\'s own seats tell it, and it is not told about itself', async () => {
    const w = world({ lead: 'chief', main: () => ({ root: '/r', session: 's', seat: 'chief' }) });
    const held = seat('chief', { kind: 'permission', prompt: true, quiet: false });
    await w.at(T0, [held, working('a')]);
    await w.at(T0 + 1_000, [held, seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [held, seat('a')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('a is idle');
    expect(w.sent[0]!.body).not.toContain('chief is stuck');
  });

  test('a notice nobody took stops after its tries and says so', async () => {
    const w = world({ refuse: () => true });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    for (let i = 0; i < NOTICE_TRIES + 2; i += 1) await w.at(T0 + 1_000 + SETTLE + i, [seat('lead'), seat('a')]);
    expect(w.logged.filter((one) => one.includes('not delivered after'))).toHaveLength(1);
  });

  test('a damaged ledger starts quiet and repeats nothing', async () => {
    const w = world();
    writeFileSync(seatNoticePath(w.dir), 'not json');
    await w.at(T0, [seat('lead'), seat('a')]);
    await w.at(T0 + 60_000, [seat('lead'), seat('a')]);
    expect(w.sent).toEqual([]);
    expect(JSON.parse(readFileSync(seatNoticePath(w.dir), 'utf8')).v).toBe(1);
  });
});

describe('the main orchestrator runs on another machine', () => {
  type Kept = { seat: string; body: string; id: string };
  const remote = (answer: 'queued' | 'none' | 'failed' = 'queued') => {
    const kept: Kept[] = [];
    const keepRemote = (seat: string, body: string, id: string): 'queued' | 'none' | 'failed' => {
      if (answer === 'queued') kept.push({ seat, body, id });
      return answer;
    };
    return { kept, keepRemote };
  };

  test('a lead that exited with no live route: its seats\' notice is kept in the alarm outbox, once per episode', async () => {
    const r = remote();
    const w = world({ main: () => null, keepRemote: r.keepRemote, refuse: (target) => target.seat === 'lead' });
    const gone = seat('lead', { running: false, quiet: false, recorded: 'ready' });
    await w.at(T0, [gone, working('a')]);
    await w.at(T0 + 1_000, [gone, seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [gone, seat('a')]);
    await w.at(T0 + 1_000 + SETTLE + 60_000, [gone, seat('a')]);
    expect(w.sent).toEqual([]);
    expect(r.kept.filter((one) => one.body.includes('a is idle'))).toHaveLength(1);
    // The lead's own exit climbs too, with its restart command.
    expect(r.kept.filter((one) => one.seat === 'lead' && one.body.includes('team restart lead'))).toHaveLength(1);
    expect(r.kept).toHaveLength(2);
    const alarm = r.kept.find((one) => one.body.includes('a is idle'))!;
    expect(alarm.body).toContain('Team acme: its lead lead cannot be reached');
    expect(alarm.id).toMatch(/^evt-seat-notice-[0-9a-f-]{36}$/);
    expect(alarm.seat).toBe('a');
    expect(w.logged.some((one) => one.includes('alarm outbox'))).toBe(true);
  });

  test('a lead whose delivery failed: the same', async () => {
    const r = remote();
    const w = world({ main: () => null, keepRemote: r.keepRemote, refuse: (target) => target.seat === 'lead' });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(r.kept).toHaveLength(1);
  });

  test('the lead\'s own trouble, and a trouble only kept in its inbox, are kept for the main orchestrator too', async () => {
    const own = remote();
    const w1 = world({ main: () => null, keepRemote: own.keepRemote });
    const held = seat('lead', { kind: 'permission', prompt: true, quiet: false });
    await w1.at(T0, [held]);
    await w1.at(T0 + STUCK_CONFIRM_MS, [held]);
    expect(own.kept).toHaveLength(1);
    expect(own.kept[0]!.body).toContain('lead is stuck since');
    expect(own.kept[0]!.seat).toBe('lead');

    const inbox = remote();
    const w2 = world({ main: () => null, keepRemote: inbox.keepRemote, toldElsewhere: () => 'kept' });
    const stuck = seat('a', { kind: 'permission', prompt: true, quiet: false });
    await w2.at(T0, [seat('lead'), stuck]);
    await w2.at(T0 + STUCK_CONFIRM_MS, [seat('lead'), stuck]);
    expect(w2.sent).toEqual([]);
    expect(inbox.kept).toHaveLength(1);
    expect(inbox.kept[0]!.body).toContain('has this waiting in its inbox');
  });

  test('a lead that takes the notice: nothing is kept', async () => {
    const r = remote();
    const w = world({ main: () => null, keepRemote: r.keepRemote });
    await w.at(T0, [seat('lead'), working('a')]);
    await w.at(T0 + 1_000, [seat('lead'), seat('a')]);
    await w.at(T0 + 1_000 + SETTLE, [seat('lead'), seat('a')]);
    expect(w.sent.map((one) => one.target.seat)).toEqual(['lead']);
    expect(r.kept).toEqual([]);
  });

  test('no outbox applies (no entity): as before; an outbox that fails is tried again, then logged', async () => {
    const none = remote('none');
    const w1 = world({ main: () => null, keepRemote: none.keepRemote, refuse: (target) => target.seat === 'lead' });
    const stopped = seat('lead', { stopped: true, running: false, quiet: false, recorded: 'ready' });
    await w1.at(T0, [stopped, working('a')]);
    await w1.at(T0 + 1_000, [stopped, seat('a')]);
    for (let i = 0; i < NOTICE_TRIES + 2; i += 1) await w1.at(T0 + 1_000 + SETTLE + i, [stopped, seat('a')]);
    expect(w1.logged.filter((one) => one.includes('no main orchestrator is named'))).toHaveLength(1);

    const failed = remote('failed');
    const w2 = world({ main: () => null, keepRemote: failed.keepRemote, refuse: (target) => target.seat === 'lead' });
    const gone = seat('lead', { running: false, quiet: false, recorded: 'ready' });
    await w2.at(T0, [gone, working('a')]);
    await w2.at(T0 + 1_000, [gone, seat('a')]);
    for (let i = 0; i < NOTICE_TRIES + 2; i += 1) await w2.at(T0 + 1_000 + SETTLE + i, [gone, seat('a')]);
    // The seat's notice and the exited lead's own: each tried, then logged once.
    expect(w2.logged.filter((one) => one.includes('not delivered after')).sort()).toEqual([
      `a: the seat notice was not delivered after ${String(NOTICE_TRIES)} tries (the alarm outbox did not take it)`,
      `lead: the seat notice was not delivered after ${String(NOTICE_TRIES)} tries (the alarm outbox did not take it)`,
    ]);
  });
});

describe('the event wake', () => {
  test('the agent list wakes a pass when a seat leaves work, vanishes or turns blocked, and only then', () => {
    const memory = newProbeMemory();
    const row = (name: string, status: string) => ({ name, status });
    expect(noteProbe(memory, [row('a', 'working'), row('b', 'idle'), row('c', 'idle')], T0)).toBe(false);
    expect(noteProbe(memory, [row('a', 'working'), row('b', 'idle'), row('c', 'idle')], T0 + 10_000)).toBe(false);
    expect(noteProbe(memory, [row('a', 'done'), row('b', 'idle'), row('c', 'idle')], T0 + 20_000)).toBe(true);
    expect(memory.turns.get('a')).toEqual({ from: T0, to: T0 + 20_000 });
    expect(noteProbe(memory, [row('a', 'done'), row('b', 'blocked'), row('c', 'idle')], T0 + 30_000)).toBe(true);
    expect(noteProbe(memory, [row('a', 'done'), row('b', 'blocked'), row('c', 'idle')], T0 + 40_000)).toBe(false);
    expect(noteProbe(memory, [row('a', 'done'), row('b', 'blocked')], T0 + 50_000)).toBe(true);
  });

  test('a presence change away from working wakes the pass, within the rate limit', async () => {
    const root = folder();
    const stateDir = join(root, '.agents');
    let onName: (name: string) => void = () => {};
    let nudges = 0;
    let clock = T0;
    const { presenceSessionDir } = await import('../src/daemon/presence/spool.ts');
    const session = presenceSessionDir(stateDir, 's')!;
    mkdirSync(join(session, 'a'), { recursive: true });
    const file = join(session, 'a', 'current.json');
    const stop = startSeatNoticeWake({ stateDir, session: 's', nudge: () => { nudges += 1; }, now: () => clock, watchFolder: (_f, cb) => { onName = cb; return { close() {} }; } });
    writeFileSync(file, JSON.stringify({ state: 'working' }));
    onName(join('a', 'current.json'));
    expect(nudges).toBe(0);
    writeFileSync(file, JSON.stringify({ state: 'idle' }));
    onName(join('a', 'current.json'));
    expect(nudges).toBe(1);
    clock += NOTICE_WAKE_MIN_MS - 1;
    onName(join('a', 'current.json'));
    expect(nudges).toBe(1);
    stop();
    expect(presenceLeftWorking(join(session, 'nothing.json'))).toBe(false);
  });
});

describe('one quota wall is one notice', () => {
  const limit = { screen: { kind: 'rate limit', reset: { kind: 'at', value: '2026-11-29 16:33:28' }, reason: 'context full and out of quota: compaction failed on the usage limit' } as unknown as Screen };
  const walled = (name: string): SeatObservation => seat(name, limit);
  // Herdr says working over the same wall: a wake that failed into it, or a spinner.
  const blip = (name: string): SeatObservation => seat(name, { ...limit, working: true, quiet: false });

  test('herdr working blips over the wall start no new idle episode and repeat nothing', async () => {
    const w = world();
    for (let at = 0; at < 20; at += 1) {
      const a = at % 4 === 2 ? blip('a') : walled('a');
      await w.at(T0 + at * 30_000, [seat('lead'), a]);
    }
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('a is stuck');
  });

  test('a Zai wall produces one lead notice across turn blips and an empty redraw', async () => {
    const now = Date.parse('2026-12-03T23:10:27Z');
    const reset = '2026-12-06 16:33:28';
    const quota = (value: string | null) => seat('worker', {
      vendor: 'zai', screen: { kind: 'rate limit', reason: 'out of tokens', reset: value === null ? null : { kind: 'at', value } },
    });
    const w = world();
    w.history.push({ ...line('lead', 'worker', now - 60_000, ''), id: '9c347a38' });
    await w.at(now, [seat('lead'), quota(reset)]);
    await w.at(now + STUCK_CONFIRM_MS, [seat('lead'), quota(null)]);
    for (const [offset, observation] of [
      [60_000, working('worker')],
      [61_000, seat('worker')],
      [71_000, seat('worker')],
      [75_000, quota(null)],
      [85_000, quota(reset)],
      [240_000, working('worker')],
      [241_000, quota(reset)],
      [251_000, quota(reset)],
    ] as const) await w.at(now + offset, [seat('lead'), observation]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain(`a usage limit screen is up (resets ${reset})`);
    const after = Date.parse('2026-12-06T08:33:28Z');
    const next = quota('2026-12-13 16:33:28');
    await w.at(after, [seat('lead'), next]);
    await w.at(after + STUCK_CONFIRM_MS, [seat('lead'), next]);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]!.body).toContain('resets 2026-12-13 16:33:28');
  });

  test('a legacy idle notice that already named the wall survives an upgrade and a relaunch', async () => {
    const now = Date.parse('2026-12-03T23:10:27Z');
    const reset = '2026-12-06 16:33:28';
    let launch = now - 60_000;
    const w = world({ launchOf: () => launch });
    writeFileSync(seatNoticePath(w.dir), JSON.stringify({ v: 1, sessions: { s: { worker: {
      phase: 'idle', idleSince: now - 1_000, turnFrom: now - 5_000, launch,
      kept: { cause: 'limit', text: `a usage limit screen is up (resets ${reset})` }, told: true,
    } } } }));
    const quota = seat('worker', { vendor: 'zai', screen: { kind: 'rate limit', reason: 'out of tokens', reset: { kind: 'at', value: reset } } });
    await w.at(now, [seat('lead'), quota]);
    launch = now + 30_000;
    await w.at(launch, [seat('lead'), working('worker')]);
    await w.at(launch + STUCK_CONFIRM_MS, [seat('lead'), quota]);
    await w.at(launch + 2 * STUCK_CONFIRM_MS, [seat('lead'), quota]);
    expect(w.sent).toEqual([]);
  });

  test('a wall the quota ledger already told sends no limit or idle notice', async () => {
    const w = world({ walled: (name) => name === 'a' });
    await w.at(T0, [seat('lead'), working('a')]);
    for (let at = 1; at < 20; at += 1) {
      const a = at % 4 === 2 ? working('a') : walled('a');
      await w.at(T0 + at * 30_000, [seat('lead'), a]);
    }
    expect(w.sent).toEqual([]);
  });
});

test('a seat missing since machine restart is reported without a CLI exit or a restart instruction', async () => {
  const w = world();
  const missing = seat('a', { running: false, machineRestarted: true });
  await w.at(T0, [seat('lead'), missing]);
  await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), missing]);
  expect(w.sent).toHaveLength(1);
  expect(w.sent[0]!.body).toContain('a has not returned since the machine restarted');
  expect(w.sent[0]!.body).not.toContain('its CLI has exited');
  expect(w.sent[0]!.body).not.toContain('team restart a');
});

describe('permission-mode drift episodes', () => {
  const checked = validateTeamFile(`format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
${['lead', 'worker'].map(name => `  - name: ${name}\n    role: ${name === 'lead' ? 'coordinator' : 'implementer'}\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5\n`).join('')}`);
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  const team = checked.team;
  const bypassLaunch = 'claude --model claude-opus-5-5 --dangerously-skip-permissions';
  function observed(mode: string, opts: { launch?: string; registry?: string | null; foreign?: boolean } = {}): SeatObservation {
    const capture = readFileSync(new URL(`./fixtures/claude-code/2.1.346/permission-${mode === 'unread' ? 'manual' : mode}.txt`, import.meta.url), 'utf8');
    const screen = mode === 'unread' ? capture.replace(/^  ⏸.*$/m, '  ? for shortcuts') : capture;
    const state = emptySession();
    state.seats.worker = { stage: 'ready', pane: 'synthetic-mode-pane', cli: 'claude-code',
      agent_session: 'saved-conversation', launch_line: opts.launch ?? bypassLaunch };
    let observation: SeatObservation | undefined;
    pass({
      team, state, watch: team.watch, memory: newMemory(), now: T0,
      machine: { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: null, swapFree: null, swapUsed: null },
      live: { running: true, agents: [{ name: 'worker', agent: 'claude', pane: 'synthetic-mode-pane',
        workspace: 'synthetic-mode-workspace', status: 'working', cwd: null,
        session: opts.foreign ? 'another-conversation' : 'saved-conversation' }],
        workspaces: [], screens: { 'synthetic-mode-pane': screen } },
      ...(opts.registry === undefined ? {} : { signing: new Map([['worker', opts.registry === null ? null : {
        model: 'Claude Opus', version: '5.5', cli: 'claude-code', launch: opts.registry,
      }]]) }),
      onObservations: (seats) => { observation = seats.find(seat => seat.name === 'worker'); },
    });
    if (!observation) throw new Error('worker was not observed');
    return observation;
  }

  test('the pass reads captured footer modes against the registry before the runtime launch', () => {
    expect(observed('manual').permissionMode).toEqual({ recorded: 'bypass', measured: 'manual' });
    expect(observed('manual', { registry: 'claude --permission-mode default' }).permissionMode).toEqual({ recorded: 'manual', measured: 'manual' });
    expect(observed('manual', { registry: null }).permissionMode?.recorded).toBeNull();
    expect(observed('manual', { foreign: true }).permissionMode).toBeUndefined();
  });

  test('one lead notice per drift episode survives busy turns and unread redraws, with no automatic restart', async () => {
    let restarts = 0;
    const w = world({ nativeWorking: new Set(['worker']), restartPlain: async () => { restarts++; return { ok: true }; } });
    for (const [at, mode] of [[0, 'manual'], [1_000, 'auto'], [2_000, 'unread'], [3_000, 'manual']] as const) {
      await w.at(T0 + at, [working('lead'), observed(mode)]);
    }
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target).toEqual({ root: '/r', session: 's', seat: 'lead' });
    expect(w.sent[0]!.body).toContain('worker: permission mode manual; recorded launch says bypass; fix: team restart worker');
    expect(JSON.parse(readFileSync(seatNoticePath(w.dir), 'utf8')).sessions.s.worker.permissionMode.told).toBe(true);
    await w.at(T0 + 4_000, [working('lead'), observed('bypass')]);
    await w.at(T0 + 5_000, [working('lead'), observed('manual')]);
    expect(w.sent).toHaveLength(2);
    expect(new Set(w.sent.map(notice => notice.id)).size).toBe(2);
    expect(restarts).toBe(0);
  });

  test('matching, unread, unselected, foreign and unavailable registry modes send nothing', async () => {
    const w = world();
    const observations = [observed('bypass'), observed('unread'), observed('manual', { launch: 'claude' }),
      observed('manual', { foreign: true }), observed('manual', { registry: null }),
      observed('manual', { registry: 'claude --permission-mode default' })];
    for (let i = 0; i < observations.length; i++) await w.at(T0 + i * 1_000, [working('lead'), observations[i]!]);
    expect(w.sent).toEqual([]);
  });

  test('the lead own mode drift follows the existing escalation path', async () => {
    const w = world({ lead: 'worker' });
    await w.at(T0, [observed('manual')]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target).toEqual({ root: '/main', session: 'm', seat: 'chief' });
    expect(w.sent[0]!.body).toContain('fix: team restart worker');
  });
});

describe('stopped-seat race on team down', () => {
  test('a seat whose state record is dropped after CLI exit is not reported as stuck', async () => {
    const w = world();
    // Pass 1 (T0): watch ticks between CLI exit (`end`) and state drop (`close` -> `drop`).
    await w.at(T0, [seat('lead'), seat('worker-1', { running: false, herdr: true, recorded: 'ready', quiet: false })]);
    expect(w.sent).toEqual([]);
    // Pass 2 (T0 + 2s): team down finishes `drop()`, removing worker-1 from team.state.json.
    await w.at(T0 + 2_000, [seat('lead'), seat('worker-1', { running: false, herdr: true, recorded: undefined, quiet: false })]);
    // Pass 3 (T0 + EXITED_CONFIRM_MS): still stopped/dropped; must not fire an exited stuck alert.
    await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), seat('worker-1', { running: false, herdr: true, recorded: undefined, quiet: false })]);
    expect(w.sent).toEqual([]);
    const ledger = JSON.parse(readFileSync(seatNoticePath(w.dir), 'utf8'));
    expect(ledger.sessions.s['worker-1']).toBeUndefined();
  });

  test('an unreadable terminal host on the confirming pass cannot confirm an exited seat', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), seat('worker-2', { running: false, herdr: true, recorded: 'ready', quiet: false })]);
    await w.at(T0 + EXITED_CONFIRM_MS, [seat('lead'), seat('worker-2', { running: false, herdr: false, recorded: 'ready', quiet: false })]);
    expect(w.sent).toEqual([]);
    // Once the terminal host is readable again and still shows the seat exited, the alert fires.
    await w.at(T0 + EXITED_CONFIRM_MS + 1_000, [seat('lead'), seat('worker-2', { running: false, herdr: true, recorded: 'ready', quiet: false })]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.body).toContain('worker-2 is stuck');
    expect(w.sent[0]!.body).toContain('its CLI has exited');
  });
});

describe('unrecognised screen seat-status notice', () => {
  test('a scrolled viewport is named with its offset instead of an unexplained unknown screen', () => {
    const reading = seatReadingOf(seat('worker', {
      quiet: false, screen: { kind: 'unknown' }, screenTail: ['unread live bottom'],
      agent: { name: 'worker', agent: 'agy', pane: 'synthetic-pane', workspace: 'synthetic-room', status: 'done', cwd: null,
        viewport: { offsetFromBottom: 80, rows: 40 } },
    }), new Set());
    expect(reading).toMatchObject({ kind: 'stuck', cause: 'unknown-screen',
      text: 'viewport scrolled up 80 rows at the last inventory; live bottom unread; last lines: unread live bottom' });
  });

  test('alerts the lead after one check with unknown, once per episode, with sanitised tail lines', async () => {
    const w = world();
    const unknownObs = () => seat('worker', {
      quiet: false,
      screen: { kind: 'unknown' },
      screenTail: ['╭───╮', '│ ❯ │', '╰───╯', '[unified]'],
    });
    // First check with unknown: holds without notifying so a single redraw blip does not spam.
    await w.at(T0, [seat('lead'), unknownObs()]);
    expect(w.sent).toEqual([]);
    // Second check still unknown (even inside 5 s): alerts lead via seat-status notice.
    await w.at(T0 + 1_000, [seat('lead'), unknownObs()]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.target).toEqual({ root: '/r', session: 's', seat: 'lead' });
    expect(w.sent[0]!.body).toContain('worker is stuck');
    expect(w.sent[0]!.body).toContain('screen not recognised');
    expect(w.sent[0]!.body).toContain('last lines: ╭───╮ | │ ❯ │ | ╰───╯ | [unified]');
    // Subsequent checks in the same episode stay silent.
    await w.at(T0 + 2_000, [seat('lead'), unknownObs()]);
    await w.at(T0 + 10_000, [seat('lead'), unknownObs()]);
    expect(w.sent).toHaveLength(1);
    // Recovering to idle ends the episode; a later unknown episode notifies again after one check.
    await w.at(T0 + 11_000, [seat('lead'), seat('worker', { screen: { kind: 'idle' } })]);
    await w.at(T0 + 12_000, [seat('lead'), unknownObs()]);
    expect(w.sent).toHaveLength(1);
    await w.at(T0 + 13_000, [seat('lead'), unknownObs()]);
    expect(w.sent).toHaveLength(2);
  });

  test('a single-check unknown blip that clears sends nothing', async () => {
    const w = world();
    await w.at(T0, [seat('lead'), seat('worker', { quiet: false, screen: { kind: 'unknown' }, screenTail: ['transient line'] })]);
    await w.at(T0 + 1_000, [seat('lead'), seat('worker', { screen: { kind: 'idle' } })]);
    expect(w.sent).toEqual([]);
  });
});
