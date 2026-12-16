// A usage wall once its own reset is past (src/quota/limit-reset.ts): never a clean word, never
// read early. The wall rows are the ones the panes drew on 2026-11-28 (a GLM endpoint's refusal,
// its time printed with no zone) and the Codex plan message the profile's captures carry.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { accountQuotaHold, accountQuotaProbeDue, claimAccountQuotaProbe, observeAccountQuotaTurn, quotaRefusalOf, recordAccountQuotaHold } from '../src/quota/account-hold.ts';
import {
  claimLimitWake, LIMIT_WAKE_GRACE_MS, limitContextOf, limitStateOf, pastWall, readLimitWake, refusalProbeOf, releaseLimitWake, resetInstant, wallOf,
  type LimitContext,
} from '../src/quota/limit-reset.ts';
import { recordTokenMark, tokenUnavailable } from '../src/quota/token-fallback.ts';
import { quotaOutOf } from '../src/send/quota-out.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { deliverLeadTypedWake, deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { blockingNoticePath } from '../src/watch/blocking-notice.ts';
import { readScreen, type Reset } from '../src/watch/screen.ts';
import { claudeBox } from './helpers.ts';
import { fake, NOW, owner, quietNative, world } from './send-native-fixtures.ts';

const at = (value: string): Reset => ({ kind: 'at', value });
const utc = (text: string): number => Date.parse(text);
const HOUR = 3_600_000;

const ECHO = '❯ team: 11 unread messages waiting — read them all with: team drops --read --seat worker [w:9cfb]';
const FULL_ROW = '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh';
const LIMIT_ROW = '  ⎿  API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7]';
const pane = (row: string, box = ''): string => `${ECHO}\n${row}\n\n${claudeBox(box)}`;
const RESET = at('2026-11-29 16:33:28');
// The same clock, in the zone furthest behind UTC.
const LATE = utc('2026-11-30T04:33:28Z');
const ZAI_RESET = '2026-11-30 16:03:05';
const ZAI_AT = utc('2026-11-30T08:03:05Z');
const ZAI_ROW = LIMIT_ROW.replace(RESET.value, ZAI_RESET);

const CODEX_WALL = ['You’ve hit your usage limit for 5h. Switch to another model now, or try again at 3:05 PM.', '', '› ', '', '  GPT-6.1-Sol ultra · Context 100% left · weekly 0% left'].join('\n');

const dirs: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('the Zai reset clock', () => {
  test('an omitted zone uses UTC+8 only for Zai', () => {
    expect(resetInstant(at(ZAI_RESET), null, 'zai')).toBe(ZAI_AT);
    expect(resetInstant(at(ZAI_RESET), null, 'anthropic')).toBe(utc('2026-12-01T04:03:05Z'));
    expect(resetInstant(at(`${ZAI_RESET} UTC`), null, 'zai')).toBe(utc('2026-11-30T16:03:05Z'));
    expect(resetInstant(at(`${ZAI_RESET} CET`), null, 'zai')).toBe(utc('2026-12-01T04:03:05Z'));
  });

  test('a dated clock and the next bare clock cross midnight in Zai local time', () => {
    const localMidnight = at('00:03:05');
    const instant = utc('2026-11-30T16:03:05Z');
    expect(resetInstant(at('2026-12-01 00:03:05'), null, 'zai')).toBe(instant);
    expect(resetInstant(localMidnight, utc('2026-11-30T15:59:00Z'), 'zai')).toBe(instant);
    expect(resetInstant(localMidnight, utc('2026-11-30T16:03:06Z'), 'zai')).toBe(instant + 24 * HOUR);
    expect(resetInstant(localMidnight, utc('2026-11-30T15:59:00Z'), 'anthropic')).toBe(utc('2026-12-01T15:59:00Z'));
  });
});
function agentsDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'limit-reset-')));
  dirs.push(dir);
  return dir;
}

describe('machine account quota holds', () => {
  const kimi = { name: 'kimi-a', root: '/example', session: 'team-a', account: 'moonshot', vendor: 'kimi' };

  test('two undeclared seats using the same CLI have independent named holds', () => {
    const home = agentsDir();
    const now = NOW.getTime();
    const a = { name: kimi.name, root: kimi.root, session: kimi.session, vendor: kimi.vendor };
    const b = { ...a, name: 'kimi-b' };
    recordAccountQuotaHold(home, a, null, now);
    expect(accountQuotaHold(home, b, now)).toBeUndefined();
    expect(accountQuotaHold(home, { ...a, root: '/another' }, now)).toBeUndefined();
    expect(accountQuotaHold(home, a, now)?.account).toBe('kimi-a');
  });

  test('a wall without a reset holds other seats and survives a missing launch', () => {
    const home = agentsDir();
    const now = NOW.getTime();
    const peer = { ...kimi, name: 'kimi-b', root: '/another', session: 'team-b' };
    recordAccountQuotaHold(home, kimi, null, now);
    recordAccountQuotaHold(home, peer, { kind: 'in', value: '1h' }, now + HOUR);
    expect(accountQuotaHold(home, peer, now + 30 * 24 * HOUR)).toEqual({ account: 'moonshot', shared: true, since: now, reset: null, until: null });
    expect(accountQuotaHold(home, { ...peer, account: 'separate-subscription' }, now)).toBeUndefined();
    expect(accountQuotaHold(home, { name: peer.name, root: peer.root, session: peer.session }, now)).toBeUndefined();
  });

  test('two peers get one daily probe and a successful turn clears the shared hold', () => {
    const home = agentsDir();
    const now = NOW.getTime();
    const peer = { ...kimi, name: 'kimi-b' };
    const day = 24 * HOUR;
    recordAccountQuotaHold(home, kimi, null, now);
    recordAccountQuotaHold(home, peer, null, now + 1);
    expect(claimAccountQuotaProbe(home, kimi, now, now + day - 1)).toBe(false);
    expect(claimAccountQuotaProbe(home, peer, now, now + day)).toBe(true);
    expect(claimAccountQuotaProbe(home, kimi, now, now + day + 1)).toBe(false);
    expect(accountQuotaProbeDue(accountQuotaHold(home, kimi, now + 2 * day)!, now + 2 * day)).toBe(true);
    expect(observeAccountQuotaTurn(home, peer, 'idle', now + day + 1)).toBe(false);
    expect(observeAccountQuotaTurn(home, peer, 'working', now + day + 1, 'old-launch')).toBe(false);
    expect(observeAccountQuotaTurn(home, peer, 'idle', now + day + 2, 'new-launch')).toBe(false);
    expect(observeAccountQuotaTurn(home, peer, 'working', now + day + 2)).toBe(false);
    expect(observeAccountQuotaTurn(home, peer, 'idle', now + day + 3)).toBe(true);
    recordAccountQuotaHold(home, kimi, null, now + day + 4);
    expect(accountQuotaHold(home, kimi, now + day + 4)).toBeUndefined();
    expect(quotaRefusalOf(home, kimi, { key: 'monthly usage limit', quota: true, reset: null, since: now })).toBeUndefined();
    recordAccountQuotaHold(home, peer, null, now + day + 5);
    expect(accountQuotaHold(home, kimi, now + day + 5)?.since).toBe(now + day + 5);
  });

  test('repeated reads use the original reset and cannot rearm the same screen', () => {
    const home = agentsDir();
    const now = NOW.getTime();
    const reset: Reset = { kind: 'in', value: '2h' };
    recordAccountQuotaHold(home, kimi, reset, now);
    recordAccountQuotaHold(home, kimi, reset, now + HOUR);
    expect(accountQuotaHold(home, kimi, now + HOUR)?.until).toBe(now + 2 * HOUR);
    recordAccountQuotaHold(home, kimi, reset, now + 3 * HOUR);
    expect(accountQuotaHold(home, kimi, now + 3 * HOUR)).toBeUndefined();
  });
});

function ledger(dir: string, session: string, seat: string, condition: string, since: number): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(blockingNoticePath(dir), JSON.stringify({ v: 1, sessions: { [session]: { [seat]: { condition, since, loggedAt: since } } } }));
}

describe('the latest instant a printed reset can be', () => {
  for (const [name, reset, seenAt, expected] of [
    ['a date and clock with no zone is read in the zone furthest behind', RESET, null, LATE],
    ['a date and clock in UTC', at('2026-11-29 16:33:28 UTC'), null, utc('2026-11-29T16:33:28Z')],
    ['a date and clock with an offset', at('2026-11-29T16:33:28+02:00'), null, utc('2026-11-29T14:33:28Z')],
    ['a zone nothing here knows is read late, never early', at('2026-11-29 16:33:28 CET'), null, LATE],
    ['a worded date', at('Oct 23rd, 2026 3:05 PM'), null, utc('2026-10-24T03:05:00Z')],
    ['a clock with an offset is the next one after the wall was first read', at('2:10 PM GMT+2'), utc('2026-11-28T11:00:00Z'), utc('2026-11-28T12:10:00Z')],
    ['the same clock, the wall first read after it, is the next day\'s', at('2:10 PM GMT+2'), utc('2026-11-28T12:30:00Z'), utc('2026-11-29T12:10:00Z')],
    ['a clock with no zone is a day after the wall was first read', at('11:00'), utc('2026-11-28T10:59:00Z'), utc('2026-11-29T10:59:00Z')],
    ['a span is counted from the first reading', { kind: 'in', value: '47h31m' } as Reset, 0, 47 * HOUR + 31 * 60_000],
    ['a clock nobody saw drawn is never placed', at('11:00'), null, null],
    ['a span nobody saw drawn is never placed', { kind: 'in', value: '2h' } as Reset, null, null],
    ['words that name no time are never placed', at('the end of your billing period'), 0, null],
    ['a day that does not exist is never placed', at('2026-02-31 10:00'), null, null],
  ] as const) {
    test(name, () => expect(resetInstant(reset, seenAt)).toBe(expected));
  }
});

describe('a wall past its reset', () => {
  const state = (row: string, context: LimitContext | undefined, box = '', status = 'idle'): string => readSeatState({
    cli: 'claude-code', name: 'worker', status, screenText: pane(row, box), unsentSince: undefined, now: new Date(context?.now ?? 0),
    ...(context === undefined ? {} : { limits: context }),
  }).state;

  test('it holds until the latest instant its time can be, and then reads limit reset, unproven', () => {
    expect(state(LIMIT_ROW, { now: LATE - 1 })).toBe('blocked: quota, resets at 2026-11-29 16:33:28');
    expect(state(LIMIT_ROW, { now: LATE })).toBe('ready: limit reset, unproven');
    expect(state(LIMIT_ROW, undefined)).toBe('blocked: quota, resets at 2026-11-29 16:33:28');
  });

  test('a full context is said separately, before and after', () => {
    expect(state(FULL_ROW, { now: LATE - 1 })).toBe('blocked: context full and out of quota: compaction failed on the usage limit, resets at 2026-11-29 16:33:28');
    expect(state(FULL_ROW, { now: LATE })).toBe('ready: limit reset, unproven; context full');
    // A compaction that failed on anything else names no reset: nothing passes.
    expect(state('  ⎿  Prompt is too long · automatic compaction failed: API Error: 500 {"type":"error"}', { now: LATE + 1000 * HOUR }))
      .toBe('blocked: context full: compaction failed, needs a fresh start');
  });

  test('the one wake ran and the same wall still stands: it is raised again', () => {
    const woken = { wall: wallOf(RESET, { now: LATE }), at: LATE };
    expect(state(LIMIT_ROW, { now: LATE + LIMIT_WAKE_GRACE_MS - 1, woken })).toBe('ready: limit reset, unproven');
    expect(state(LIMIT_ROW, { now: LATE + LIMIT_WAKE_GRACE_MS, woken })).toBe('blocked: quota, resets at 2026-11-29 16:33:28, refused again after its reset');
    // A wake for another reset says nothing about this one.
    expect(state(LIMIT_ROW, { now: LATE + HOUR, woken: { wall: wallOf(at('2026-11-22 16:33:28'), { now: LATE }), at: LATE } })).toBe('ready: limit reset, unproven');
  });

  test('a running turn is working, and a person\'s text under the old refusal is a draft', () => {
    expect(state(LIMIT_ROW, { now: LATE }, '', 'working')).toBe('working');
    expect(state(LIMIT_ROW, { now: LATE }, 'keep this thought')).toBe('draft ?');
  });

  test('a wall with no input box under it holds', () => {
    const text = `${LIMIT_ROW}\n`;
    const wall = { kind: 'rate limit', reset: RESET } as const;
    expect(limitStateOf('claude-code', text, wall, { now: LATE + HOUR })).toBe('holds');
    expect(limitStateOf('claude-code', pane(LIMIT_ROW), wall, { now: LATE + HOUR })).toBe('unproven');
  });

  test('a send is refused while it holds and allowed once it is past', () => {
    expect(quotaOutOf('claude-code', pane(LIMIT_ROW), { now: LATE - 1 })).toEqual({ reset: { kind: 'at', value: '2026-11-29 16:33:28' } });
    expect(quotaOutOf('claude-code', pane(LIMIT_ROW), { now: LATE })).toBeNull();
    expect(quotaOutOf('claude-code', pane(LIMIT_ROW))).not.toBeNull();
    expect(quotaOutOf('claude-code', pane(LIMIT_ROW), { now: LATE + HOUR, woken: { wall: wallOf(RESET, { now: LATE }), at: LATE } })).not.toBeNull();
  });

  test('the wake reads its box without this refusal, and only this one', () => {
    for (const row of [LIMIT_ROW, FULL_ROW]) {
      expect(readScreen('claude-code', pastWall('claude-code', pane(row), RESET)).kind).toBe('idle');
      expect(readScreen('claude-code', pastWall('claude-code', pane(row, 'a thought'), RESET)).kind).toBe('unsent');
      const next = pane(row.replace('2026-11-29', '2026-12-06'));
      expect(pastWall('claude-code', next, RESET)).toBe(next);
    }
    const clean = claudeBox('');
    expect(pastWall('claude-code', clean, RESET)).toBe(clean);
  });
});

// Cross-lab review of 2026-11-29: the lead's legacy wake captures and clears a draft. Past a reset
// nothing has shown the CLI takes a line again, so no key of any kind goes to a box that holds text.
describe('a typed wake past a reset', () => {
  const past = { past: RESET, settleMs: 1, enterSettleMs: 1, pollMs: 1, ackSettleMs: 1, verifyMs: 1, rereadMs: 1 };
  function paneHost(reads: string[]): { host: TypedWakeHost; keys: string[] } {
    const keys: string[] = [];
    let at = 0;
    return {
      keys,
      host: {
        read: () => reads[Math.min(at++, reads.length - 1)] ?? null,
        type: (_pane, text) => { keys.push(`type ${text}`); return true; },
        enter: () => { keys.push('enter'); return true; },
        prompt: () => { keys.push('prompt'); return true; },
        key: (_pane, key) => { keys.push(key); return true; },
        wait: async () => {},
      },
    };
  }

  for (const [name, wake] of [['the lead\'s legacy wake', deliverLeadTypedWake], ['the shared wake', deliverTypedWake]] as const) {
    test(`${name} presses nothing into a box that holds a person's text`, async () => {
      const { host, keys } = paneHost([pane(LIMIT_ROW, 'a thought nobody sent')]);
      expect(await wake(host, 'p1', 'the wake line', 'claude-code', past)).toMatchObject({ delivered: false, typed: false });
      expect(keys).toEqual([]);
    });

    test(`${name} presses nothing when the text comes between its own looks`, async () => {
      const { host, keys } = paneHost([pane(LIMIT_ROW), pane(LIMIT_ROW), pane(LIMIT_ROW, 'a thought')]);
      expect(await wake(host, 'p1', 'the wake line', 'claude-code', past)).toMatchObject({ delivered: false });
      expect(keys.filter((key) => !key.startsWith('type '))).toEqual([]);
    });
  }
});

describe('what is known of one seat\'s wall', () => {
  test('one probe at a printed reset, with a different claim on a new launch', () => {
    const refusal = { key: 'usage limit', quota: true, reset: { kind: 'in', value: '2h' } as const, since: HOUR, launch: 'one' };
    const due = 3 * HOUR;
    expect(refusalProbeOf(refusal, { now: due - 1 })).toBeNull();
    const probe = refusalProbeOf(refusal, { now: due });
    expect(probe).not.toBeNull();
    const woken = { wall: probe!.wall, at: due };
    expect(refusalProbeOf(refusal, { now: due + 24 * HOUR, woken })).toBeNull();
    expect(refusalProbeOf({ ...refusal, since: due, launch: 'two', relaunched: true }, { now: due, woken })?.wall).not.toBe(probe!.wall);
  });
  test('the ledger says when a wall was first read; the mark says it for a wall the ledger does not hold', () => {
    const dir = agentsDir();
    const now = NOW.getTime();
    expect(limitContextOf(dir, 's', 'worker', now).seenAt?.('3:05 PM')).toBeNull();
    recordTokenMark(dir, 'worker', { vendor: 'openai', held: 'task', at: now - 5, reset: '3:05 PM' });
    recordTokenMark(dir, 'worker', { vendor: 'openai', held: 'task', at: now, reset: '3:05 PM' });
    expect(limitContextOf(dir, 's', 'worker', now).seenAt?.('3:05 PM')).toBe(now - 5);
    expect(limitContextOf(dir, 's', 'worker', now).seenAt?.('4:05 PM')).toBeNull();
    ledger(dir, 's', 'worker', 'worker is out of quota: usage limit, resets at 3:05 PM', now - 50);
    expect(limitContextOf(dir, 's', 'worker', now).seenAt?.('3:05 PM')).toBe(now - 50);
  });

  test('the next wall that prints the same span is another wall, and so is one on another launch', () => {
    const span: Reset = { kind: 'in', value: '5h' };
    const first: LimitContext = { now: 0, seenAt: () => 0, launch: 'one' };
    const woken = { wall: wallOf(span, first), at: 5 * HOUR };
    const wall = { kind: 'rate limit', reset: span } as const;
    const read = (context: LimitContext) => limitStateOf('codex', CODEX_WALL, wall, context);
    expect(read({ ...first, now: 5 * HOUR + LIMIT_WAKE_GRACE_MS, woken })).toBe('raised');
    // The seat worked; a day later it meets the same sentence, first read then.
    const later = { now: 30 * HOUR, seenAt: () => 24 * HOUR, launch: 'one', woken };
    expect(read(later)).toBe('unproven');
    expect(wallOf(span, later)).not.toBe(woken.wall);
    expect(read({ ...first, now: 6 * HOUR, launch: 'two', woken })).toBe('unproven');
    // A dated reset is its own episode: reading it again later opens no second wake.
    expect(wallOf(RESET, { now: 0, seenAt: () => 1 })).toBe(wallOf(RESET, { now: 0, seenAt: () => 2 }));
  });

  test('one wake per reset, and one given back that pressed no key', () => {
    const mail = seatMailDirIn(agentsDir(), 's', 'worker');
    const wall = wallOf(RESET, { now: 0 });
    expect(claimLimitWake(mail, wall, 5)).toBe(true);
    expect(claimLimitWake(mail, wall, 6)).toBe(false);
    expect(readLimitWake(mail)).toEqual({ wall, at: 5 });
    expect(claimLimitWake(mail, wallOf(at('2026-12-06 16:33:28'), { now: 0 }), 7)).toBe(true);
    releaseLimitWake(mail);
    expect(readLimitWake(mail)).toBeNull();
    expect(claimLimitWake(mail, wall, 8)).toBe(true);
  });

  test('a mark whose reset is past stops no send', () => {
    const dir = agentsDir();
    recordTokenMark(dir, 'worker', { vendor: 'openai', held: 'task', at: 1, reset: '3:05 PM' });
    expect(tokenUnavailable(dir, 'worker')).not.toBeNull();
    recordTokenMark(dir, 'worker', { vendor: 'openai', held: 'task', at: 2, reset: '3:05 PM', past: true });
    expect(tokenUnavailable(dir, 'worker')).toBeNull();
  });
});

describe('team send to a seat at its wall', () => {
  test('the Kimi wall tells the sender and keeps the message', async () => {
    const made = world(['drop']);
    cleanups.push(made.cleanup);
    const retry = "✻ 429 You've reached your monthly usage limit for this billing cycle. Your quota will reset in … · retrying in 34s · attempt 7/10";
    const host = fake(made, {
      agents: () => [{ name: 'helper', pane: 'p1' }],
      native: { ...quietNative(), status: () => 'idle', paneText: () => pane(retry) },
    });
    const io = owner(made.root);
    await runSend(['helper', 'please keep this'], io, host);
    expect(io.err).toContain(`seat blocked (monthly usage limit); kept in helper's inbox`);
  });
  async function send(since: number): Promise<{ err: string; out: string; typed: string[] }> {
    const made = world(['typed']);
    cleanups.push(made.cleanup);
    ledger(made.dir, 'acme', 'native', 'native is out of quota: usage limit, resets at 3:05 PM', since);
    const typed: string[] = [];
    const host = fake(made, {
      agents: () => [{ name: 'native', pane: 'p1' }],
      native: { ...quietNative(), status: () => 'idle', paneText: () => CODEX_WALL },
      typedWake: () => ({ read: () => CODEX_WALL, type: (_pane, text) => { typed.push(text); return true; }, enter: () => true, wait: async () => {} }),
    });
    const io = owner(made.root);
    await runSend(['native', 'a note'], io, host);
    return { err: io.err, out: io.out, typed };
  }

  test('a wall read two hours ago refuses it', async () => {
    expect((await send(NOW.getTime() - 2 * HOUR)).err).toContain('not delivered: seat blocked (out of quota until 3:05 PM)');
  });

  test('a wall whose clock has come round everywhere does not, and the send itself types nothing past it', async () => {
    const sent = await send(NOW.getTime() - 25 * HOUR);
    expect(sent.err + sent.out).not.toContain('out of tokens');
    expect(sent.typed).toEqual([]);
  });

  test('a send uses the receiving vendor and stops honoring the Zai token mark at the reset', async () => {
    const trySend = async (vendor: string, now: number): Promise<string> => {
      const made = world(['drop']);
      cleanups.push(made.cleanup);
      const teamFile = join(made.dir, 'team.yaml');
      const helper = 'name: helper\n    cli: claude-code\n    vendor: ';
      writeFileSync(teamFile, readFileSync(teamFile, 'utf8').replace(`${helper}test`, `${helper}${vendor}`));
      recordTokenMark(made.dir, 'helper', { vendor, held: 'task', at: ZAI_AT - HOUR, reset: ZAI_RESET });
      const host = fake(made, {
        agents: () => [{ name: 'helper', pane: 'p1' }],
        native: { ...quietNative(), status: () => 'idle', paneText: () => pane(ZAI_ROW) },
        now: () => new Date(now),
      });
      const io = owner(made.root);
      await runSend(['helper', 'a note'], io, host);
      return io.err + io.out;
    };

    expect(await trySend('zai', ZAI_AT - 1)).toContain('not delivered: seat blocked (out of quota until');
    expect(await trySend('zai', ZAI_AT)).toContain("no live route; kept in helper's inbox");
    expect(await trySend('anthropic', ZAI_AT)).toContain('not delivered: seat blocked (out of quota until');
  });
});
