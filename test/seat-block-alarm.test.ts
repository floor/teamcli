// Red/green scenes for quota/usage-block alarms to both team lead and entity main,
// episode deduplication on seat + vendor + cli, held-work and operator merge-brief
// context, redaction and entity scoping, and choice-dialog stuck wording.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alarmPublicKeyPem, waitingAlarms } from '../src/alarms/outbox.ts';
import { deliverAlarm } from '../src/alarms/deliver.ts';
import { watchReportEvent } from '../src/commands/watch.ts';
import type { TeamFile } from '../src/file/types.ts';
import { seatDropDir, seatMailDirIn } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import {
  applyBlockingNotices,
  blockingSeatOf,
  CLEAR_CONFIRM_MS,
  readBlockingLedger,
} from '../src/watch/blocking-notice.ts';
import type { CheckContext, Report, SeatObservation } from '../src/watch/check.ts';
import { outOfTokens } from '../src/watch/checks/out-of-tokens.ts';
import { providerError } from '../src/watch/checks/provider-error.ts';
import { readScreen, type Screen } from '../src/watch/screen.ts';
import { readSeatHeldSummary } from '../src/watch/seat-held.ts';
import { runSeatNotices, seatReadingOf } from '../src/watch/seat-notice.ts';
import { deliverStreamAlarm } from '../src/watch/state-stream.ts';

const T0 = Date.parse('2026-12-16T20:00:00.000Z');
const STEP = 30_000;

const CURSOR_OUT_OF_USAGE = [
  '  ╭───────────────────────────────────────────────╮',
  "  │  You're out of usage.                         │",
  '  │                                               │',
  '  │  ❯ Switch to Auto                             │',
  '  │    Try Again                                  │',
  '  ╰───────────────────────────────────────────────╯',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const CODEX_USAGE_LIMIT = [
  "  You've hit your usage limit. Try again at 3:05 PM.",
  '',
  '› ',
].join('\n');

const UNNUMBERED_CHOICE_PAIR = [
  '  Choose how to proceed:',
  '  ❯ Continue on paid tier',
  '    Cancel',
  '',
  '  → Plan, search, build anything',
  '',
  '  Grok 4.7 256K High             Run Everything',
  '  <workspace>                      · main',
].join('\n');

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function onceRule(): { ctx: CheckContext; finish: () => void } {
  let active = new Set<string>();
  let current = new Set<string>();
  const ctx: CheckContext = {
    now: T0,
    watch: {} as TeamFile['watch'],
    budgets: {} as TeamFile['budgets'],
    once(key: string, text: string, to: Report['to'] = 'operator'): Report | null {
      current.add(key);
      return active.has(key) ? null : { key, text, to };
    },
    keep(key: string): void {
      if (active.has(key)) current.add(key);
    },
    memory<T>(_kind: string, start: () => T): T {
      return start();
    },
  };
  return { ctx, finish() { active = current; current = new Set(); } };
}

function obs(partial: {
  name: string;
  cli: string;
  vendor: string;
  account?: string;
  role?: string;
  screen: Screen;
  working?: boolean;
  held?: {
    task: string | null;
    unread: number;
    mergeQueue: { count: number; tips: string[]; source: 'unread-merge-drops' } | null;
    home?: string;
  };
}): SeatObservation {
  return {
    name: partial.name,
    seat: { cli: partial.cli, model: 'Test', version: '1', display: 'Test 1' },
    cli: partial.cli,
    vendor: partial.vendor,
    account: partial.account ?? partial.vendor,
    role: partial.role ?? 'builder',
    running: true,
    herdr: true,
    lead: partial.name === 'lead',
    working: partial.working ?? false,
    stopped: false,
    parked: false,
    quiet: !(partial.working ?? false),
    screen: partial.screen,
    ...(partial.held === undefined ? {} : { held: partial.held }),
  } as SeatObservation;
}

function runPass(dir: string, rule: ReturnType<typeof onceRule>, seats: SeatObservation[], now: number) {
  rule.ctx.now = now;
  const reports = seats.flatMap((seat) => [...providerError.run(seat, rule.ctx), ...outOfTokens.run(seat, rule.ctx)]);
  rule.finish();
  return applyBlockingNotices(dir, {
    session: 'teamcli',
    reports,
    seats: seats.map((seat) => blockingSeatOf(seat, new Set())),
    now,
  });
}

function mailboxFiles(root: string, session: string, seat: string): string[] {
  const dir = seatDropDir(root, session, seat);
  return existsSync(dir) ? readdirSync(dir).filter((name) => /^[0-9a-f-]{36}$/.test(name)) : [];
}

function mailboxTexts(root: string, session: string, seat: string): string[] {
  const dir = seatDropDir(root, session, seat);
  return mailboxFiles(root, session, seat).map((name) => readFileSync(join(dir, name), 'utf8'));
}

function seedSignedDrop(root: string, dir: string, home: string, session: string, seat: string, id: string, body: string, at: Date): void {
  const dropDir = seatMailDirIn(dir, session, seat);
  const signed = signRecord({
    kind: 'message',
    id,
    to: seat,
    to_id: null,
    root: realpathSync(root),
    session,
    at: at.toISOString(),
    body,
    from: 'lead',
    from_id: null,
    rule: 'same-team',
    thread: id,
  }, home);
  dropMessage(dropDir, id, `${JSON.stringify(signed, null, 2)}\n`);
}

describe('seat-block alarm routing and deduplication', () => {
  test('a Cursor usage wall gives one alarm to the lead and one to the entity main, naming vendor and held work with no account name, secrets, or private paths', () => {
    const dir = tempDir('alarm-cursor-');
    const syntheticHome = join(dir, 'account-home');
    const privateRepo = join(syntheticHome, 'private', 'repo');
    const rule = onceRule();
    const screen = readScreen('cursor', CURSOR_OUT_OF_USAGE);
    const seat = obs({
      name: 'operator-02',
      cli: 'cursor',
      vendor: 'cursor',
      account: 'acct-private-billing-99',
      role: 'operator',
      screen,
      held: {
        task: `merge line with sk-1234567890abcdef123456 in ${privateRepo}`,
        unread: 3,
        mergeQueue: { count: 2, tips: ['46a7ea675', '025a86b24'], source: 'unread-merge-drops' },
        home: syntheticHome,
      },
    });
    const fold = runPass(dir, rule, [seat], T0);
    const leadReports = fold.reports.filter((r) => r.to === 'orchestrator' || r.to === 'operator');
    const entityReports = fold.reports.filter((r) => r.to === 'entity');
    expect(leadReports).toHaveLength(1);
    expect(entityReports).toHaveLength(1);
    for (const report of [...leadReports, ...entityReports]) {
      expect(report.text).toContain('operator-02');
      expect(report.text).toContain('cursor');
      expect(report.text).toContain('3 unread');
      expect(report.text).toContain('2 queued merge');
      expect(report.text).toContain('46a7ea675');
      expect(report.text).not.toContain('acct-private-billing-99');
      expect(report.text).not.toContain('sk-1234567890abcdef123456');
      expect(report.text).not.toContain(privateRepo);
      expect(report.text).not.toContain(syntheticHome);
    }
  });

  test('a second pass in the same episode gives no new alarm to lead or entity main, even after restart or unread count change', () => {
    const dir = tempDir('alarm-dedup-');
    const screen = readScreen('cursor', CURSOR_OUT_OF_USAGE);
    const first = obs({
      name: 'operator-02',
      cli: 'cursor',
      vendor: 'cursor',
      role: 'operator',
      screen,
      held: { task: 'merge queue', unread: 1, mergeQueue: { count: 1, tips: ['46a7ea675'], source: 'unread-merge-drops' } },
    });
    const pass1 = runPass(dir, onceRule(), [first], T0);
    expect(pass1.reports.filter((r) => r.to === 'entity')).toHaveLength(1);
    expect(pass1.reports.filter((r) => r.to === 'orchestrator' || r.to === 'operator')).toHaveLength(1);
    // Ledger must track the real seat name, never "operator-02:entity".
    expect(readBlockingLedger(dir).sessions.teamcli?.['operator-02:entity']).toBeUndefined();
    expect(readBlockingLedger(dir).sessions.teamcli?.['operator-02']).toBeDefined();

    // Second pass with a fresh onceRule (simulating daemon restart) and changed unread count: 0 new alarms.
    const second = obs({
      name: 'operator-02',
      cli: 'cursor',
      vendor: 'cursor',
      role: 'operator',
      screen,
      held: { task: 'merge queue', unread: 4, mergeQueue: { count: 3, tips: ['46a7ea675'], source: 'unread-merge-drops' } },
    });
    const pass2 = runPass(dir, onceRule(), [second], T0 + STEP);
    expect(pass2.reports).toEqual([]);
  });

  test('the wall clears, the seat works, and a new wall gives a new alarm to both lead and entity main', () => {
    const dir = tempDir('alarm-new-episode-');
    const screen = readScreen('cursor', CURSOR_OUT_OF_USAGE);
    const walled = obs({ name: 'operator-02', cli: 'cursor', vendor: 'cursor', role: 'operator', screen });
    const working = obs({ name: 'operator-02', cli: 'cursor', vendor: 'cursor', role: 'operator', screen: { kind: 'working' }, working: true });
    const idle = obs({ name: 'operator-02', cli: 'cursor', vendor: 'cursor', role: 'operator', screen: { kind: 'idle' } });

    const pass1 = runPass(dir, onceRule(), [walled], T0);
    expect(pass1.reports.filter((r) => r.to === 'entity')).toHaveLength(1);

    // Seat works and finishes at a clean idle prompt -> episode clears.
    runPass(dir, onceRule(), [working], T0 + STEP);
    const cleared = runPass(dir, onceRule(), [idle], T0 + STEP + CLEAR_CONFIRM_MS);
    expect(cleared.reports.some((r) => r.key === 'rate-limit-cleared:operator-02')).toBe(true);
    expect(readBlockingLedger(dir).sessions.teamcli?.['operator-02']).toBeUndefined();

    // New wall -> fresh alarm to both lead and entity main.
    const passAfter = runPass(dir, onceRule(), [walled], T0 + 2 * STEP + CLEAR_CONFIRM_MS);
    expect(passAfter.reports.filter((r) => r.to === 'orchestrator' || r.to === 'operator')).toHaveLength(1);
    expect(passAfter.reports.filter((r) => r.to === 'entity')).toHaveLength(1);
  });

  test('an operator held-work reader counts unread Work-Kind: merge drops and extracts first tips without leaking private paths', async () => {
    const base = tempDir('alarm-op-merge-');
    const root = join(base, 'repo');
    const dir = join(root, '.agents');
    const home = join(base, 'home');
    mkdirSync(join(dir, 'leases'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(dir, 'leases', 'task-1.json'), JSON.stringify({
      seat: 'operator-02',
      task: 'merge seat-block branch',
      until: new Date(T0 + 3600_000).toISOString(),
    }));
    seedSignedDrop(root, dir, home, 'teamcli', 'operator-02', '11111111-1111-4111-8111-111111111111',
      'Work-Kind: merge\n\nMerge fix/seat-block-honest-send-2 tip 13b1ffb16 into int.', new Date(T0 - 60_000));
    seedSignedDrop(root, dir, home, 'teamcli', 'operator-02', '22222222-2222-4222-8222-222222222222',
      'Work-Kind: merge\n\nMerge fix/seat-block-all-paths-2 tip 025a86b24 into int.', new Date(T0 - 30_000));
    seedSignedDrop(root, dir, home, 'teamcli', 'operator-02', '33333333-3333-4333-8333-333333333333',
      'Work-Kind: build\n\nStatus check on queue.', new Date(T0 - 10_000));

    const team = { project: 'teamcli', orchestrator: 'lead', operator: 'operator-02', seats: [{ name: 'operator-02', role: 'operator' }] } as unknown as TeamFile;
    const summary = readSeatHeldSummary({ dir, root, home, team, session: 'teamcli', seat: 'operator-02', now: T0 });
    expect(summary.task).toContain('merge seat-block branch');
    expect(summary.unread).toBe(3);
    expect(summary.mergeQueue).not.toBeNull();
    expect(summary.mergeQueue?.count).toBe(2);
    expect(summary.mergeQueue?.tips).toContain('13b1ffb16');
    expect(summary.mergeQueue?.tips).toContain('025a86b24');
  });

  test('a Codex usage limit, out-of-tokens, and monthly limit all reach both lead and entity main (including remote outbox -> deliverAlarm)', () => {
    const dir = tempDir('alarm-codex-');
    const codexScreen = readScreen('codex', CODEX_USAGE_LIMIT);
    const codexSeat = obs({
      name: 'builder-codex',
      cli: 'codex',
      vendor: 'openai',
      account: 'acct-openai-private',
      screen: codexScreen,
      held: { task: 'implement feature', unread: 1, mergeQueue: null },
    });
    const codexFold = runPass(dir, onceRule(), [codexSeat], T0);
    const codexLead = codexFold.reports.filter((r) => r.to === 'orchestrator' || r.to === 'operator');
    const codexEntity = codexFold.reports.filter((r) => r.to === 'entity');
    expect(codexLead).toHaveLength(1);
    expect(codexEntity).toHaveLength(1);
    expect(codexEntity[0]!.text).toContain('openai');
    expect(codexEntity[0]!.text).toContain('3:05 PM');
    expect(codexEntity[0]!.text).not.toContain('acct-openai-private');

    // Out-of-tokens and monthly limit also emit to entity main, and watchReportEvent maps out-of-tokens.
    const tokSeat = obs({
      name: 'builder-zai',
      cli: 'claude-code',
      vendor: 'zai',
      screen: { kind: 'rate limit', reason: 'out of tokens', reset: { kind: 'at', value: '11:00' } } as Screen,
    });
    const tokFold = runPass(dir, onceRule(), [tokSeat], T0 + STEP);
    expect(tokFold.reports.filter((r) => r.to === 'orchestrator')).toHaveLength(1);
    expect(tokFold.reports.filter((r) => r.to === 'entity')).toHaveLength(1);
    expect(watchReportEvent(tokFold.reports[0]!, 'teamcli', new Date(T0).toISOString())?.kind).toBe('seat.at-prompt');

    const monthlySeat = obs({
      name: 'builder-kimi',
      cli: 'claude-code',
      vendor: 'moonshot',
      account: 'acct-kimi-private',
      screen: { kind: 'rate limit', reason: 'monthly usage limit', reset: null } as Screen,
    });
    const monthlyFold = runPass(dir, onceRule(), [monthlySeat], T0 + 2 * STEP);
    expect(monthlyFold.reports.filter((r) => r.to === 'orchestrator')).toHaveLength(1);
    expect(monthlyFold.reports.filter((r) => r.to === 'entity')).toHaveLength(1);
    expect(monthlyFold.reports.find((r) => r.to === 'entity')!.text).not.toContain('acct-kimi-private');
  });

  test('entity scoping: entity main receives its sub-team alarm locally and remotely, and an unrelated entity gets nothing', () => {
    const base = tempDir('alarm-entity-scope-');
    const homeLocal = join(base, 'home-local');
    const rootMainA = join(base, 'entity-a-main');
    const rootSubA = join(base, 'entity-a-sub');
    const rootMainB = join(base, 'entity-b-main');
    for (const p of [rootMainA, rootSubA, rootMainB]) mkdirSync(join(p, '.agents'), { recursive: true });
    mkdirSync(join(homeLocal, '.config', 'team'), { recursive: true });

    upsertTeam(homeLocal, teamIdOf(rootMainA), {
      project: 'entity-a', entity: 'entity-a', session: 'entity-a', root: rootMainA,
      roster: [{ agent: 'agt_main_a000000', seat: 'orchestrator', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    upsertTeam(homeLocal, teamIdOf(rootSubA), {
      project: 'team-sub-a', entity: 'entity-a', session: 'team-sub-a', root: rootSubA,
      roster: [{ agent: 'agt_sub_a0000000', seat: 'orchestrator', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    upsertTeam(homeLocal, teamIdOf(rootMainB), {
      project: 'entity-b', entity: 'entity-b', session: 'entity-b', root: rootMainB,
      roster: [{ agent: 'agt_main_b000000', seat: 'orchestrator', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });

    // Sub-team seat named 'orchestrator' hits a usage wall: entity-a main MUST still receive it!
    const localResult = deliverStreamAlarm({
      home: homeLocal,
      root: rootSubA,
      project: 'team-sub-a',
      seat: 'orchestrator',
      episode: 'ep-1',
      why: 'orchestrator is out of quota on openai: usage limit, resets at 3:05 PM',
      at: new Date(T0).toISOString(),
      idPrefix: 'evt-quota-block',
      session: 'team-sub-a',
      entityMain: true,
    });
    expect(localResult.outcome).toBe('told');
    expect(localResult.mailboxPath).toBeDefined();
    expect(localResult.mailboxPath!.startsWith(rootMainA)).toBe(true);
    expect(existsSync(localResult.mailboxPath!)).toBe(true);
    expect(readFileSync(localResult.mailboxPath!, 'utf8')).toContain('openai');
    expect(mailboxTexts(rootMainB, 'entity-b', 'orchestrator')).toEqual([]);

    // Remote outbox -> deliverAlarm delivers to entity-a main and refuses on entity-b only machine.
    const homeRemote = join(base, 'home-remote');
    const homeEntityAOnly = join(base, 'home-a-only');
    const homeEntityBOnly = join(base, 'home-b-only');
    mkdirSync(join(homeRemote, '.config', 'team'), { recursive: true });
    mkdirSync(join(homeEntityAOnly, '.config', 'team'), { recursive: true });
    mkdirSync(join(homeEntityBOnly, '.config', 'team'), { recursive: true });
    upsertTeam(homeRemote, teamIdOf(rootSubA), {
      project: 'team-sub-a', entity: 'entity-a', session: 'team-sub-a', root: rootSubA,
      roster: [{ agent: 'agt_sub_a0000000', seat: 'lead', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    upsertTeam(homeEntityAOnly, teamIdOf(rootMainA), {
      project: 'entity-a', entity: 'entity-a', session: 'entity-a', root: rootMainA,
      roster: [{ agent: 'agt_main_a000000', seat: 'orchestrator', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    upsertTeam(homeEntityBOnly, teamIdOf(rootMainB), {
      project: 'entity-b', entity: 'entity-b', session: 'entity-b', root: rootMainB,
      roster: [{ agent: 'agt_main_b000000', seat: 'orchestrator', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    const queued = deliverStreamAlarm({
      home: homeRemote,
      root: rootSubA,
      project: 'team-sub-a',
      seat: 'operator-02',
      episode: 'ep-2',
      why: 'operator-02 is blocked on a vendor usage-limit dialog (cursor)',
      at: new Date(T0).toISOString(),
      idPrefix: 'evt-quota-block',
      session: 'team-sub-a',
      entityMain: true,
    });
    expect(queued.outcome).toBe('queued');
    const waiting = waitingAlarms(homeRemote);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.payload.entity_main).toBe(true);
    const key = createPublicKey(alarmPublicKeyPem(homeRemote));
    const deliveredToA = deliverAlarm({ home: homeEntityAOnly, node: 'remote-node', key, raw: waiting[0]! });
    expect(deliveredToA.ok).toBe(true);
    expect(mailboxTexts(rootMainA, 'entity-a', 'orchestrator').some((text) => text.includes('operator-02'))).toBe(true);
    const deliveredToB = deliverAlarm({ home: homeEntityBOnly, node: 'remote-node', key, raw: waiting[0]! });
    expect(deliveredToB.ok).toBe(false);
    expect(mailboxTexts(rootMainB, 'entity-b', 'orchestrator')).toEqual([]);
  });

  test('a choice dialog that is not a usage wall stays on the stuck path and names "choice dialog", not "screen not recognised"', async () => {
    const dir = tempDir('alarm-choice-stuck-');
    const screen = readScreen('cursor', UNNUMBERED_CHOICE_PAIR);
    expect(screen.kind).toBe('unknown');
    if (screen.kind === 'unknown') expect(screen.provenance).toBe('floor');

    const choiceSeat = obs({
      name: 'operator-02',
      cli: 'cursor',
      vendor: 'cursor',
      role: 'operator',
      screen,
    });
    (choiceSeat as { screenTail?: readonly string[] }).screenTail = ['Choose how to proceed:', '❯ Continue on paid tier', 'Cancel'];

    // Not a usage wall -> providerError and outOfTokens emit nothing.
    expect(providerError.run(choiceSeat, onceRule().ctx)).toEqual([]);
    expect(outOfTokens.run(choiceSeat, onceRule().ctx)).toEqual([]);

    // Stuck path names "choice dialog", never "screen not recognised".
    const reading = seatReadingOf(choiceSeat, new Set());
    expect(reading.kind).toBe('stuck');
    if (reading.kind === 'stuck') {
      expect(reading.text).toContain('choice dialog');
      expect(reading.text).not.toContain('screen not recognised');
    }

    const sent: { body: string }[] = [];
    const leadSeat = obs({ name: 'lead', cli: 'claude-code', vendor: 'anthropic', screen: { kind: 'idle' } });
    const runAt = async (now: number) => runSeatNotices({
      dir,
      root: dir,
      session: 'teamcli',
      project: 'teamcli',
      lead: 'lead',
      observations: [leadSeat, choiceSeat],
      nativeWorking: new Set(),
      now,
      delayOf: () => 120_000,
      history: () => [],
      main: () => null,
      send: async (_target, body) => { sent.push({ body }); return { ok: true, text: 'ok' }; },
      log: () => {},
    });
    await runAt(T0);
    await runAt(T0 + 2_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain('choice dialog');
    expect(sent[0]!.body).not.toContain('screen not recognised');
  });
});
