// The owner's pane: the entity's main orchestrator takes a typed line only as the last resort.
// Each condition of the one shared check has its own scene, on a dark floor and after a rollback.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CHANNEL_FLAG_DROPPED, permittedEventLegs, runSend } from '../src/commands/send.ts';
import { serveWakeChild } from '../src/daemon/wake/child.ts';
import type { WakeChildRequest } from '../src/daemon/wake/token.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { lobbyDir, resolveLobby } from '../src/lobby/gate.ts';
import { activate, deactivate, type FloorActor } from '../src/queue/floor.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { CHANNEL_OVERDUE_MS } from '../src/queue/resend.ts';
import { incarnationOf, prepareAttemptAs } from '../src/queue/wake-attempt.ts';
import { readEventsMatching } from '../src/bus/log.ts';
import { appendHistory, readHistory } from '../src/send/history.ts';
import { isMainOrchestrator, LAST_RESORT_NOTE, lastResortRefusal, MAIN_PANE_LINES_PER_HOUR, MAIN_PANE_PUSH_BOUND_MS, mainPaneLedgerPath, pushTriedAtOf, SEAT_STATUS_RULE, spendLastResort, typedPaneRefusal } from '../src/send/main-pane-fallback.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { signRecord, stampedPayload, writeRecord, type RecordPayload } from '../src/send/record.ts';
import { deliverTypedWake, type TypedWakeHost, type TypedWakeResult } from '../src/send/typed-wake.ts';
import type { Live } from '../src/status/compare.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { fake, owner, world, type World } from './send-native-fixtures.ts';

const FIX = join(import.meta.dir, 'fixtures');
const CLAUDE = 'claude-code';
const IDLE = readFileSync(join(FIX, 'claude-code', '2.1.326', 'idle.txt'), 'utf8');
const UNSENT = readFileSync(join(FIX, 'claude-code', '2.1.326', 'unsent-typed.txt'), 'utf8');
const CURSOR_IDLE = readFileSync(join(FIX, 'cursor', '2026.10.22', 'idle.txt'), 'utf8');
const CURSOR_UNSENT = readFileSync(join(FIX, 'cursor', '2026.10.22', 'unsent.txt'), 'utf8');
const CURSOR_WORKING = readFileSync(join(FIX, 'cursor', '2026.10.22', 'working.txt'), 'utf8');
const PERMISSION = readFileSync(join(FIX, 'claude-code', '2.1.289', 'permission-create-plain.txt'), 'utf8');
const TRUST = readFileSync(join(FIX, 'claude-code', '2.1.289', 'trust-plain.txt'), 'utf8');
const SESSION = 'acme';
const A = '11111111-0000-4000-8000-00000000000a';
const B = '22222222-0000-4000-8000-00000000000b';
const C = '33333333-0000-4000-8000-00000000000c';
const daemon: FloorActor = { kind: 'daemon', name: 'daemon', pid: 1, build: 'b', level: 3 };

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** A team whose project is its entity, so `main` is the entity's main orchestrator. */
function entityTeam(cli: string = CLAUDE): World {
  const made = world(null, cli === CLAUDE ? [] : [{ name: 'scribe', role: 'implementer', cli, launch: 'cursor-agent' }]);
  cleanups.push(made.cleanup);
  const file = join(made.dir, 'team.yaml');
  const lobby = resolveLobby(made.home, { entity: 'acme' });
  mkdirSync(lobby, { recursive: true });
  let text = readFileSync(file, 'utf8').replace(lobbyDir(made.home), lobby);
  if (cli !== CLAUDE) {
    text = text.replace('coordinator: lead\noperator: lead', 'coordinator: scribe\noperator: scribe')
      .replace('role: coordinator\n    name: lead', 'role: implementer\n    name: lead')
      .replace('role: implementer\n    name: scribe', 'role: coordinator\n    name: scribe');
  }
  writeFileSync(file, `${text}entity: acme\n`);
  return { ...made, root: realpathSync(made.root) };
}

function mail(at: World, seat: string, id: string, sentAt: Date, stamped = false): void {
  const payload: RecordPayload = { kind: 'message', id, to: seat, to_id: null, root: at.root, session: SESSION, at: sentAt.toISOString(), body: `the secret body of ${id}`, from: 'helper', from_id: null, rule: 'the owner', thread: id };
  const dir = seatMailDirIn(at.dir, SESSION, seat);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  expect(writeRecord(dir, signRecord(stamped ? stampedPayload(payload, at.home) : payload, at.home)).ok).toBe(true);
}

function pushed(at: World, seat: string, id: string, sentAt: Date): void {
  appendHistory('acme', at.root, at.home, { ts: sentAt.toISOString(), from: 'helper', to: seat, body: 'x', id, thread: id, outcome: 'sent (channel)', via: 'channel' });
}

function scene(at: World, now: Date, lines: string[], options: { seat?: string; status?: string; screen?: string | null; result?: TypedWakeResult } = {}): RetryScene & { said: string[] } {
  const loaded = loadTeamFile(at.root, { home: at.home });
  if (!loaded.ok) throw new Error(`fixture team failed to load: ${JSON.stringify(loaded).slice(0, 400)}`);
  const seat = options.seat ?? 'lead';
  const status = options.status ?? 'idle';
  const screen = options.screen === undefined ? IDLE : options.screen;
  const said: string[] = [];
  const live: Live = { running: true, agents: [{ name: seat, agent: 'claude', pane: `pane-${seat}`, workspace: 'w', status, cwd: null }], workspaces: [], screens: {} };
  return {
    said, dir: at.dir, session: SESSION, root: at.root, home: at.home, team: loaded.team, live, ownPane: null, now,
    say: (text: string) => { said.push(text); },
    sources: {
      screen: () => screen,
      status: () => status,
      // A real binding refuses these two; here they would be seen.
      typeText: () => { lines.push('raw type'); return true; },
      pressEnter: () => { lines.push('raw enter'); return true; },
      sleep: async () => {},
      typedWake: async (_pane, line, _cli, _session, opts) => {
        if ((opts?.beforeEachKey !== undefined && !opts.beforeEachKey()) || (opts?.beforeFirstKey !== undefined && !opts.beforeFirstKey())) {
          return { delivered: false, typed: false, tries: 0, reason: 'refused before the first key' };
        }
        expect(opts?.emptyBoxOnly).toBe(true);
        lines.push(line);
        return options.result ?? { delivered: true, typed: true, tries: 1, reason: 'the working screen showed', lineWritten: true };
      },
    },
    eventLegs: (one: string) => permittedEventLegs({ dir: at.dir, root: at.root, home: at.home, session: SESSION, seat: one, team: loaded.team, now: () => now }),
  } as RetryScene & { said: string[] };
}

const T0 = new Date('2026-11-23T10:00:00.000Z');
const past = (ms: number): Date => new Date(T0.getTime() + ms);
const OVERDUE = MAIN_PANE_PUSH_BOUND_MS + 1_000;
const run = (s: RetryScene): Promise<void> => wakeUnreadDrops(s, { unreadAfter: 30 });

describe('the shared check, one condition at a time', () => {
  const drop = (): string => {
    const at = entityTeam();
    const dir = seatMailDirIn(at.dir, SESSION, 'lead');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const input = (dropDir: string, patch: Partial<Parameters<typeof lastResortRefusal>[0]> = {}) => ({
    cli: CLAUDE, dropDir, id: A, screen: IDLE, pushTriedAt: T0.getTime(), nowMs: T0.getTime() + OVERDUE, ...patch,
  });

  test('its bound is the channel\'s own overdue bound', () => {
    expect(MAIN_PANE_PUSH_BOUND_MS).toBe(CHANNEL_OVERDUE_MS);
  });
  test('every condition met: the line may go', () => {
    expect(lastResortRefusal(input(drop()))).toBeNull();
  });
  test('no push was tried', () => {
    expect(lastResortRefusal(input(drop(), { pushTriedAt: null }))).toContain('no push');
  });
  test('the push is still inside its bound', () => {
    expect(lastResortRefusal(input(drop(), { nowMs: T0.getTime() + MAIN_PANE_PUSH_BOUND_MS - 1 }))).toContain('inside its bound');
  });
  test('an unreadable screen', () => {
    expect(lastResortRefusal(input(drop(), { screen: null }))).toContain('could not be read');
  });
  test('text in the box', () => {
    expect(lastResortRefusal(input(drop(), { screen: UNSENT }))).toContain('holds text');
  });
  test('a screen no rule places is not an idle prompt', () => {
    expect(lastResortRefusal(input(drop(), { screen: 'nothing a profile knows' }))).toContain('not an empty idle prompt');
  });
  for (const [name, frame] of [
    ['permission', PERMISSION],
    ['login', 'Select login method:\n❯ 1. Claude account\n  2. Console account'],
    ['trust', TRUST],
  ] as const) {
    test(`a ${name} prompt`, () => {
      expect(lastResortRefusal(input(drop(), { screen: frame }))).toContain('not an empty idle prompt');
    });
  }
  test('one line per message', () => {
    const dir = drop();
    expect(spendLastResort(dir, A, T0.getTime())).toBe(true);
    expect(lastResortRefusal(input(dir, { nowMs: T0.getTime() + 2 * 60 * 60_000 }))).toContain('one line');
    expect(spendLastResort(dir, A, T0.getTime() + 1)).toBe(false);
  });
  test('the hourly cap', () => {
    const dir = drop();
    for (let i = 0; i < MAIN_PANE_LINES_PER_HOUR; i += 1) expect(spendLastResort(dir, `m-${String(i)}`, T0.getTime() + i)).toBe(true);
    expect(lastResortRefusal(input(dir))).toContain('hourly cap');
    expect(lastResortRefusal(input(dir, { nowMs: T0.getTime() + 60 * 60_000 + 10 }))).toBeNull();
  });
  test('a ledger that cannot be read refuses', () => {
    const dir = drop();
    writeFileSync(mainPaneLedgerPath(dir), 'not json');
    expect(lastResortRefusal(input(dir))).toContain('cannot be read');
    expect(spendLastResort(dir, A, T0.getTime())).toBe(false);
  });
  test('a first history line with no push leg is no evidence', () => {
    expect(pushTriedAtOf(undefined)).toBeNull();
    expect(pushTriedAtOf({ ts: T0.toISOString(), via: 'typed' })).toBeNull();
    expect(pushTriedAtOf({ ts: T0.toISOString(), via: 'channel' })).toBe(T0.getTime());
    expect(pushTriedAtOf({ ts: T0.toISOString(), failed: ['typed: no'] })).toBe(T0.getTime());
  });
});

describe('the watch\'s last-resort pointer', () => {
  for (const floor of ['dark', 'after a rollback'] as const) {
    const placed = (): World => {
      const at = entityTeam();
      if (floor === 'after a rollback') {
        expect(activate(at.root, { home: at.home, build: 'b', actors: () => [daemon] }).kind).toBe('activated');
        mail(at, 'lead', A, T0, true);
        expect(deactivate(at.root, at.home).kind).toBe('dark');
      } else {
        mail(at, 'lead', A, T0);
      }
      pushed(at, 'lead', A, T0);
      return at;
    };
    test(`${floor}: past the bound, one pointer, no body, recorded for the trace, and never a second`, async () => {
      const at = placed();
      const lines: string[] = [];
      await run(scene(at, past(OVERDUE), lines));
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('secret body');
      expect(lines[0]).toContain('lead');
      const read = readHistory('acme', at.root, at.home);
      expect(read.ok && read.entries.some((one) => one.id === A && one.via === 'typed' && one.note?.startsWith(LAST_RESORT_NOTE) === true)).toBe(true);
      // `team trace` reads the event log once the message has a staged step, so the pointer is a
      // step there too, with the note as its reason.
      const steps = readEventsMatching('acme', at.root, at.home, (entry) => entry.record_id.startsWith(`${A}:`));
      const pointer = steps.ok ? steps.events.map((one) => one.payload).filter((one) => one.record_id === `${A}:leg.tried:typed:last-resort`) : [];
      expect(pointer).toHaveLength(1);
      expect(pointer[0]).toMatchObject({ kind: 'leg.tried', via: 'typed', to: 'lead' });
      expect(String(pointer[0]!.reason)).toStartWith(LAST_RESORT_NOTE);
      await run(scene(at, past(OVERDUE + 10 * 60_000), lines));
      expect(lines).toHaveLength(1);
    });
    test(`${floor}: inside the bound nothing is typed`, async () => {
      const at = placed();
      const lines: string[] = [];
      await run(scene(at, past(MAIN_PANE_PUSH_BOUND_MS - 1_000), lines));
      expect(lines).toEqual([]);
    });
    for (const [what, patch] of [
      ['a box with text', { screen: UNSENT }],
      ['an unreadable screen', { screen: null }],
      ['a permission prompt', { screen: PERMISSION }],
      ['a working seat', { status: 'working' }],
    ] as const) {
      test(`${floor}: ${what} takes no key and spends nothing`, async () => {
        const at = placed();
        const lines: string[] = [];
        await run(scene(at, past(OVERDUE), lines, patch));
        expect(lines).toEqual([]);
        await run(scene(at, past(OVERDUE + 60_000), lines));
        expect(lines).toHaveLength(1);
      });
    }
  }

  test('a message no push was tried for takes no line', async () => {
    const at = entityTeam();
    mail(at, 'lead', A, T0);
    const lines: string[] = [];
    await run(scene(at, past(60 * 60_000), lines));
    expect(lines).toEqual([]);
  });

  test('a seat-status notice earns no line, and does not hide the mail behind it', async () => {
    const at = entityTeam();
    const dir = seatMailDirIn(at.dir, SESSION, 'lead');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const notice: RecordPayload = { kind: 'message', id: A, to: 'lead', to_id: null, root: at.root, session: SESSION, at: T0.toISOString(), body: 'builder is idle', from: 'daemon', from_id: null, rule: SEAT_STATUS_RULE, thread: A };
    expect(writeRecord(dir, signRecord(notice, at.home)).ok).toBe(true);
    pushed(at, 'lead', A, T0);
    const lines: string[] = [];
    await run(scene(at, past(OVERDUE), lines));
    expect(lines).toEqual([]);
    mail(at, 'lead', B, past(1_000));
    pushed(at, 'lead', B, past(1_000));
    await run(scene(at, past(OVERDUE + 2_000), lines));
    expect(lines).toHaveLength(1);
    const read = readHistory('acme', at.root, at.home);
    expect(read.ok && read.entries.some((one) => one.id === B && one.note?.startsWith(LAST_RESORT_NOTE) === true)).toBe(true);
    expect(read.ok && read.entries.some((one) => one.id === A && one.note?.startsWith(LAST_RESORT_NOTE) === true)).toBe(false);
  });

  test('the hourly cap holds across messages, and a failed line stays spent', async () => {
    const at = entityTeam();
    for (const id of [A, B, C]) { mail(at, 'lead', id, T0); pushed(at, 'lead', id, T0); }
    const lines: string[] = [];
    const failed: TypedWakeResult = { delivered: false, typed: true, tries: 1, reason: 'no working screen showed' };
    await run(scene(at, past(OVERDUE), lines, { result: failed }));
    await run(scene(at, past(OVERDUE + 1_000), lines));
    await run(scene(at, past(OVERDUE + 2_000), lines));
    expect(lines).toHaveLength(MAIN_PANE_LINES_PER_HOUR);
    // The held message is said once in the team log, with where the cap comes from.
    await run(scene(at, past(OVERDUE + 3_000), lines));
    const log = readFileSync(join(at.root, '.agents', 'team.log'), 'utf8').split('\n').filter((line) => line.includes('held a last-resort pointer back'));
    expect(log).toHaveLength(1);
    expect(log[0]).toContain(`the hourly cap of ${String(MAIN_PANE_LINES_PER_HOUR)} last-resort pointers (fixed for the main orchestrator's pane, not a policy) held a last-resort pointer back for message ${C}`);
  });

  test('the clear key never goes into the main orchestrator\'s pane, even for its own wake line', async () => {
    const at = entityTeam();
    mail(at, 'lead', A, T0);
    pushed(at, 'lead', A, T0);
    const box = IDLE.replace(/❯[^\n]*/, '❯ team: 1 unread message waiting — read them all with: team drops --read --seat lead');
    const lines: string[] = [];
    const cleared: string[][] = [];
    const placed = scene(at, past(OVERDUE), lines, { screen: box });
    placed.sources.clearWakeLine = async (_pane, _cli, _session, offered) => { cleared.push([...offered]); return null; };
    await run(placed);
    expect(cleared).toEqual([]);
    expect(lines).toEqual([]);
  });

  test('the wake-limit policy at off does not raise the main orchestrator\'s limit', async () => {
    const at = entityTeam();
    const wrote = writePolicySet(at.home, { level: 'team', target: teamIdOf(at.root), teamRoot: at.root, name: 'wake-limit', value: 'off' }, { now: T0 });
    expect(wrote.ok).toBe(true);
    expect(MAIN_PANE_LINES_PER_HOUR).toBe(2);
    for (const id of [A, B, C]) { mail(at, 'lead', id, T0); pushed(at, 'lead', id, T0); }
    const lines: string[] = [];
    const failed: TypedWakeResult = { delivered: false, typed: true, tries: 1, reason: 'no working screen showed' };
    await run(scene(at, past(OVERDUE), lines, { result: failed }));
    await run(scene(at, past(OVERDUE + 1_000), lines));
    await run(scene(at, past(OVERDUE + 2_000), lines));
    expect(lines).toHaveLength(2);
  });

  test('another team\'s lead keeps its ordinary path, and is not the main orchestrator', () => {
    const at = world(null);
    cleanups.push(at.cleanup);
    const loaded = loadTeamFile(at.root, { home: at.home });
    if (!loaded.ok) throw new Error('fixture team failed to load');
    expect(isMainOrchestrator(loaded.team, 'lead')).toBe(false);
    expect(typedPaneRefusal(at.root, at.home, 'helper')).toBeNull();
  });

  test('a person\'s pane that is not the main orchestrator\'s stays closed', () => {
    const at = entityTeam();
    const file = join(at.dir, 'team.yaml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('name: helper\n', 'name: helper\n    human: true\n'));
    expect(typedPaneRefusal(at.root, at.home, 'helper')).toContain('a person');
  });
});

describe('a main orchestrator restored without its channel flag', () => {
  const flagless = (at: World, seat: string): void => {
    writeFileSync(join(at.dir, 'team.state.json'), `${JSON.stringify({ format: 1, sessions: { [SESSION]: { seats: {
      [seat]: { stage: 'ready', pane: `pane-${seat}`, agent_session: `session-of-${seat}`, launched: { shell: 111, cli: [222] }, channel_launch: false },
    }, worktrees: {} } } })}\n`);
  };
  const sent = async (at: World, seat: string): Promise<{ failed?: string[] }> => {
    const host = fake(at, { sendId: () => A, now: () => T0, agents: () => [{ name: seat, pane: `pane-${seat}`, cli: 'claude' }] });
    await runSend([seat, 'hello'], owner(at.root), host);
    const read = readHistory('acme', at.root, at.home);
    if (!read.ok) throw new Error(read.reason);
    return read.entries.find((one) => one.id === A)!;
  };

  for (const floor of ['dark', 'active'] as const) {
    const placed = async (): Promise<World> => {
      const at = entityTeam();
      if (floor === 'active') expect(activate(at.root, { home: at.home, build: 'b', actors: () => [daemon] }).kind).toBe('activated');
      flagless(at, 'lead');
      const line = await sent(at, 'lead');
      expect(line.failed).toContain(`channel: ${CHANNEL_FLAG_DROPPED}`);
      return at;
    };

    test(`${floor}: past the bound it earns one pointer, with no body, and only one`, async () => {
      const at = await placed();
      const lines: string[] = [];
      await run(scene(at, past(MAIN_PANE_PUSH_BOUND_MS - 1_000), lines));
      expect(lines).toEqual([]);
      await run(scene(at, past(OVERDUE), lines));
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('hello');
      await run(scene(at, past(OVERDUE + 10 * 60_000), lines));
      expect(lines).toHaveLength(1);
    });

    for (const [what, patch] of [
      ['a box with text', { screen: UNSENT }],
      ['an unreadable screen', { screen: null }],
      ['a permission prompt', { screen: PERMISSION }],
      ['a working seat', { status: 'working' }],
    ] as const) {
      test(`${floor}: ${what} takes no key`, async () => {
        const at = await placed();
        const lines: string[] = [];
        await run(scene(at, past(OVERDUE), lines, patch));
        expect(lines).toEqual([]);
      });
    }

    test(`${floor}: the hourly limit holds`, async () => {
      const at = await placed();
      const dir = seatMailDirIn(at.dir, SESSION, 'lead');
      expect(spendLastResort(dir, B, T0.getTime())).toBe(true);
      expect(spendLastResort(dir, C, T0.getTime())).toBe(true);
      const lines: string[] = [];
      await run(scene(at, past(OVERDUE), lines));
      expect(lines).toEqual([]);
    });
  }

  test('any other seat with that record is walked as before', async () => {
    const at = entityTeam();
    flagless(at, 'helper');
    expect((await sent(at, 'helper')).failed ?? []).not.toContain(`channel: ${CHANNEL_FLAG_DROPPED}`);
  });
});

describe('every other typed path', () => {
  test('a send to a main orchestrator on a typed-wake CLI types nothing and keeps the message', async () => {
    const at = entityTeam('cursor');
    const typed: string[] = [];
    let enters = 0;
    const wake: TypedWakeHost = {
      read: () => (enters > 0 ? CURSOR_WORKING : CURSOR_IDLE),
      type: (_p, text) => { typed.push(text); return true; },
      enter: () => { enters += 1; return true; },
      wait: async () => {},
    };
    const host = fake(at, { agents: () => [{ name: 'scribe', pane: 'pane-scribe', cli: 'cursor' }], processInfo: () => ({ shell: 11, foreground: [22] }), typedWake: () => wake, wakeVerifyMs: 5, wakePollMs: 1 });
    const io = owner(at.root);
    await runSend(['scribe', 'hello'], io, host);
    expect(typed).toEqual([]);
    expect(enters).toBe(0);
    expect(`${io.err}${io.out}`).toContain('kept in scribe\'s inbox');
  });

  test('a daemon wake child refuses the main orchestrator before it looks at a pane', async () => {
    const at = entityTeam();
    const dropPath = join(seatMailDirIn(at.dir, SESSION, 'lead'), A);
    mkdirSync(seatMailDirIn(at.dir, SESSION, 'lead'), { recursive: true });
    writeFileSync(`${dropPath}.wake`, JSON.stringify({ id: A, at: T0.toISOString(), state: 'reserved' }));
    let walked = false;
    const request = { id: A, dropPath, root: at.root, dir: at.dir, home: at.home, project: 'acme', session: SESSION, seat: 'lead', from: 'helper', cli: CLAUDE, line: 'x', body: 'x', stagedAt: T0.getTime() } as unknown as WakeChildRequest;
    const outcome = await serveWakeChild(request, {
      agents: (() => { throw new Error('no pane is looked at'); }) as never,
      processes: () => null,
      walk: async () => { walked = true; return { delivered: true, typed: true, tries: 1, reason: 'x' }; },
      wakeHost: () => { throw new Error('no host is bound'); },
      now: () => T0,
    });
    expect(walked).toBe(false);
    expect(outcome).toMatchObject({ outcome: 'failed' });
  });

  test('the empty-box walk presses nothing into text, and takes no line back out', async () => {
    const keys: string[] = [];
    const host: TypedWakeHost = {
      read: () => CURSOR_UNSENT,
      type: () => { keys.push('type'); return true; },
      enter: () => { keys.push('enter'); return true; },
      key: (_p, key) => { keys.push(key); return true; },
      wait: async () => {},
    };
    const result = await deliverTypedWake(host, 'p', 'pointer', 'cursor', { emptyBoxOnly: true, verifyMs: 2, pollMs: 1 });
    expect(result.typed).toBe(false);
    expect(keys).toEqual([]);
  });

  test('an unsubmitted last-resort line is left in the box rather than cleared', async () => {
    const keys: string[] = [];
    const host: TypedWakeHost = {
      read: () => CURSOR_IDLE,
      type: () => { keys.push('type'); return true; },
      enter: () => { keys.push('enter'); return true; },
      key: (_p, key) => { keys.push(key); return true; },
      wait: async () => {},
    };
    await deliverTypedWake(host, 'p', 'pointer', 'cursor', { emptyBoxOnly: true, verifyMs: 2, pollMs: 1, ackSettleMs: 1, settleMs: 1, enterSettleMs: 1 });
    expect(keys).toEqual(['type']);
  });

  test('an earlier wake line left in the main orchestrator\'s box takes no key from the leftover pass', async () => {
    const at = entityTeam();
    mail(at, 'lead', A, T0);
    pushed(at, 'lead', A, T0);
    const scope = { root: at.root, session: SESSION, seat: 'lead', incarnation: incarnationOf(null, null) };
    const earlier = prepareAttemptAs(scope, { msg_id: A, seq: null }, at.home, 'shadow', undefined,
      (token) => `team: 1 unread message waiting — read them all with: team drops --read --seat lead [w:${token}]`)!;
    earlier.emit();
    const lines: string[] = [];
    const keys: string[] = [];
    const base = scene(at, past(OVERDUE), lines, { screen: IDLE.replace(/❯[^\n]*/, `❯ ${earlier.attempt.target.wake_line!}`) });
    await run({ ...base, sources: { ...base.sources, sendKey: (_pane: string, key: string) => { keys.push(key); return true; } } });
    expect(keys).toEqual([]);
    expect(lines).toEqual([]);
  });

  test('every source file that runs a typed walk asks the shared check', () => {
    const src = join(import.meta.dir, '..', 'src');
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });
    const callers = walk(src).filter((path) => !path.endsWith('send/typed-wake.ts') && /\bdeliver(?:Lead)?TypedWake\(/.test(readFileSync(path, 'utf8')));
    const named = callers.map((path) => relative(src, path)).sort();
    // The watch's source binding is reached only from the unread pass, which branches the main
    // orchestrator to the last resort first; the send and the wake child ask `typedPaneRefusal`.
    expect(named).toEqual(['commands/send.ts', 'commands/watch.ts', 'watch/unread.ts']);
    expect(readFileSync(join(src, 'commands/send.ts'), 'utf8')).toContain('typedPaneRefusal(root, host.home, seatName)');
    expect(readFileSync(join(src, 'daemon/wake/child.ts'), 'utf8')).toContain('typedPaneRefusal(request.root');
    expect(readFileSync(join(src, 'watch/unread.ts'), 'utf8')).toContain('if (isMainOrchestrator(scene.team, seat.name))');
  });
});
