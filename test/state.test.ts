import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logLine } from '../src/log.ts';
import {
  LOCK_FILE,
  LOG_FILE,
  LockBusyError,
  SEAT_ID_PATTERN,
  STATE_FILE,
  emptySession,
  isSeatId,
  mintSeatId,
  readState,
  readStateShared,
  storedWatchRecord,
  updateState,
  withLock,
  writeAtomic,
} from '../src/state.ts';

const realReadFileSync = fs.readFileSync;
const realExistsSync = fs.existsSync;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'team-state-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the state file', () => {
  test('a missing file is an empty state', () => {
    expect(readState(dir)).toEqual({ format: 1, sessions: {} });
  });

  test('is keyed by session, and written whole', () => {
    updateState(dir, (state) => {
      state.sessions.one = { ...emptySession(), seats: { a: { stage: 'ready' } } };
      state.sessions.two = emptySession();
    });
    const state = readState(dir);
    expect(Object.keys(state.sessions)).toEqual(['one', 'two']);
    expect(state.sessions.one?.seats.a?.stage).toBe('ready');
    expect(readdirSync(dir)).toEqual([STATE_FILE]);
  });

  test('an old seat record loads with neither field, with one, or with both', () => {
    const neither = { stage: 'ready' as const };
    const startOnly = { stage: 'ready' as const, start_cwd: '/lobby' };
    const waitingOnly = {
      stage: 'launched' as const,
      waiting: { state: 'waiting-owner' as const, classification: 'trust' as const },
    };
    const both = {
      stage: 'ready' as const,
      start_cwd: '/lobby',
      waiting: { state: 'trust-sent-recovery' as const, classification: 'trust' as const },
    };
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        neither: { seats: { a: neither }, worktrees: {} },
        started: { seats: { a: startOnly }, worktrees: {} },
        held: { seats: { a: waitingOnly }, worktrees: {} },
        both: { seats: { a: both }, worktrees: {} },
      },
    }));
    const state = readState(dir);
    expect(state.sessions.neither?.seats.a).toEqual(neither);
    expect(state.sessions.started?.seats.a).toEqual(startOnly);
    expect(state.sessions.held?.seats.a).toEqual(waitingOnly);
    expect(state.sessions.both?.seats.a).toEqual(both);
  });

  test('a seat record from before the process identity loads as it is, and is written back without one', () => {
    // The field is additive: an old file — a seat with a pane and a workspace, no `launched` —
    // reads name by name, and a command that writes another field leaves it with no identity.
    writeFileSync(
      join(dir, STATE_FILE),
      JSON.stringify({
        format: 1,
        sessions: { one: { seats: { a: { stage: 'ready', pane: 'w1:p1', workspace: 'w1' } }, worktrees: {} } },
      }),
    );
    expect(readState(dir).sessions.one?.seats.a).toEqual({ stage: 'ready', pane: 'w1:p1', workspace: 'w1' });
    updateState(dir, (state) => {
      const seat = state.sessions.one?.seats.a;
      if (seat) seat.worked = true;
    });
    expect(readState(dir).sessions.one?.seats.a).toEqual({ stage: 'ready', pane: 'w1:p1', workspace: 'w1', worked: true });
  });

  test('a file that is not a state is an error, never replaced', () => {
    writeFileSync(join(dir, STATE_FILE), '{"format": 2}');
    expect(() => readState(dir)).toThrow(/not a team state of format 1/);
    expect(() => updateState(dir, () => {})).toThrow();
    expect(readFileSync(join(dir, STATE_FILE), 'utf8')).toBe('{"format": 2}');
    writeFileSync(join(dir, STATE_FILE), '{half');
    expect(() => readState(dir)).toThrow(/not valid JSON/);
  });

  test('a stored classification outside the closed list reads as unknown; the closed list reads as itself', () => {
    // The state file is the one door a classification from outside the program enters through.
    // A probe carrying an escape sequence and a fake line, a wrong case, a trailing space, an
    // empty string, a number, a null and a missing field all read as `unknown` — the log line,
    // the status row and the prompt take their words from here, so none can print the raw value.
    const probes: Record<string, unknown> = {
      injected: 'trust\x1b[2J\r\ninjected',
      case: 'Trust',
      spaced: 'permission ',
      empty: '',
      number: 7,
      nothing: null,
      missing: undefined,
    };
    const closed = ['trust', 'permission', 'question', 'provider error', 'rate limit', 'vendor notice', 'login', 'unknown', 'unsent', 'timeout'] as const;
    const seats: Record<string, unknown> = {};
    for (const [seat, classification] of Object.entries(probes)) {
      seats[seat] = { stage: 'launched', waiting: { state: 'waiting-owner', classification } };
    }
    for (const classification of closed) {
      seats[`ok-${classification.replace(' ', '-')}`] = { stage: 'launched', waiting: { state: 'waiting-owner', classification } };
    }
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ format: 1, sessions: { one: { seats, worktrees: {} } } }));
    const state = readState(dir);
    for (const seat of Object.keys(probes)) {
      expect([seat, state.sessions.one?.seats[seat]?.waiting?.classification]).toEqual([seat, 'unknown']);
    }
    for (const classification of closed) {
      const seat = `ok-${classification.replace(' ', '-')}`;
      expect([seat, state.sessions.one?.seats[seat]?.waiting?.classification]).toEqual([seat, classification]);
    }
  });

  test('a webhook delivery record enters only as the bus writes it; anything else is dropped', () => {
    // The record is evidence a note is printed from, so the door keeps only the closed outcome,
    // a whole count, a fixed-words reason and a parseable instant. A hand-edited file cannot make
    // check or status print a failure the bus never reported.
    const good = {
      record_id: 'msg-1',
      at: '2026-11-01T00:00:00.000Z',
      outcome: 'failed' as const,
      attempts: 3,
      reason: 'could not connect (ConnectionRefused)',
    };
    const probes: Record<string, unknown> = {
      outcome: { ...good, outcome: 'woken' },
      attempts: { ...good, attempts: 1.5 },
      negative: { ...good, attempts: -1 },
      reason: { ...good, reason: '' },
      at: { ...good, at: 'not a time' },
      id: { ...good, record_id: '' },
      array: [good],
      text: 'failed',
      nothing: null,
    };
    const seats: Record<string, unknown> = { good: { stage: 'ready', webhook_delivery: good } };
    for (const [seat, record] of Object.entries(probes)) {
      seats[seat] = { stage: 'ready', webhook_delivery: record };
    }
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ format: 1, sessions: { one: { seats, worktrees: {} } } }));
    const state = readState(dir);
    expect(state.sessions.one?.seats.good?.webhook_delivery).toEqual(good);
    for (const seat of Object.keys(probes)) {
      expect([seat, state.sessions.one?.seats[seat]?.webhook_delivery]).toEqual([seat, undefined]);
    }
  });

  test('mints seat_<12 lowercase hex> handles and validates seat registry fields at readState', () => {
    const first = mintSeatId();
    const second = mintSeatId();
    const third = mintSeatId();
    const fourthRetained = mintSeatId();
    expect(SEAT_ID_PATTERN.test(first)).toBe(true);
    expect(isSeatId(first)).toBe(true);
    expect(first).not.toBe(second);
    expect(isSeatId('seat_ABCDEF123456')).toBe(false);
    expect(isSeatId('seat_12345')).toBe(false);
    expect(isSeatId(42)).toBe(false);

    writeFileSync(
      join(dir, STATE_FILE),
      JSON.stringify({
        format: 1,
        sessions: {
          one: {
            seats: {
              valid: {
                id: first,
                stage: 'ready',
                model: 'opus',
                version: '4.7',
                effort: 'max',
                launch_line: 'claude --model claude-opus-4-7',
                last_active: '2026-10-14T12:00:00.000Z',
              },
              corrupt: {
                id: 'not-a-seat-id',
                stage: 'ready',
                model: 99,
                version: null,
                effort: ['high'],
                launch_line: 123,
                last_active: false,
              },
            },
            retained_seats: {
              kept: { id: second, last_active: '2026-10-14T11:00:00.000Z' },
              badId: { id: 'bad', last_active: '2026-10-14T11:00:00.000Z' },
              badTime: { id: third, last_active: 12345, agent_session: 42 },
              withSession: { id: fourthRetained, agent_session: 'ses_abc123def456' },
            },
            worktrees: {},
          },
        },
      }),
    );
    const loaded = readState(dir).sessions.one;
    expect(loaded?.seats.valid).toEqual({
      id: first,
      stage: 'ready',
      model: 'opus',
      version: '4.7',
      effort: 'max',
      launch_line: 'claude --model claude-opus-4-7',
      last_active: '2026-10-14T12:00:00.000Z',
    });
    expect(loaded?.seats.corrupt).toEqual({ stage: 'ready' });
    expect(loaded?.retained_seats).toEqual({
      kept: { id: second, last_active: '2026-10-14T11:00:00.000Z' },
      badTime: { id: third },
      withSession: { id: fourthRetained, agent_session: 'ses_abc123def456' },
    });
  });

  test('an idle claim enters only as a claim; a malformed one stays as an unreadable hold', () => {
    // The claim decides whether an idle episode's one attempt was already spent, so a value this
    // build cannot read must never read as absence. A well-formed entry keeps its fields and
    // drops the ones this build does not know; a malformed one keeps its seat as a hold.
    writeFileSync(
      join(dir, STATE_FILE),
      JSON.stringify({
        format: 1,
        sessions: {
          one: {
            seats: { good: { stage: 'ready' }, bad: { stage: 'ready' } },
            worktrees: {},
            idle_claims: {
              good: {
                claim_id: '0123456789abcdef',
                idle_since: '2026-10-20T02:50:00.000Z',
                state: 'pending',
                claimed_at: '2026-10-20T03:00:00.000Z',
                body: 'not part of a claim',
              },
              bad: {
                claim_id: '0123',
                idle_since: '2026-10-20T02:50:00.000Z',
                state: 'pending',
                claimed_at: '2026-10-20T03:00:00.000Z',
              },
            },
          },
        },
      }),
    );
    const claims = readState(dir).sessions.one?.idle_claims;
    expect(claims?.good).toEqual({
      claim_id: '0123456789abcdef',
      idle_since: '2026-10-20T02:50:00.000Z',
      state: 'pending',
      claimed_at: '2026-10-20T03:00:00.000Z',
    });
    expect(claims?.bad).toEqual({ unreadable: true });
  });

  test('an idle claim map that is not a map holds every seat the session records', () => {
    writeFileSync(
      join(dir, STATE_FILE),
      JSON.stringify({
        format: 1,
        sessions: {
          one: {
            seats: { a: { stage: 'ready' }, b: { stage: 'ready' } },
            worktrees: {},
            idle_claims: ['not', 'a', 'map'],
          },
        },
      }),
    );
    expect(readState(dir).sessions.one?.idle_claims).toEqual({
      a: { unreadable: true },
      b: { unreadable: true },
    });
  });

  test('an atomic write leaves no temporary file', () => {
    writeAtomic(join(dir, 'x.json'), 'one');
    writeAtomic(join(dir, 'x.json'), 'two');
    expect(readFileSync(join(dir, 'x.json'), 'utf8')).toBe('two');
    expect(readdirSync(dir)).toEqual(['x.json']);
  });
});

describe('the shared read', () => {
  test('one frozen object until a write replaces the file', () => {
    expect(readStateShared(dir)).toEqual({ format: 1, sessions: {} });
    updateState(dir, (state) => { state.sessions.one = { ...emptySession(), seats: { a: { stage: 'ready' } } }; });
    const first = readStateShared(dir);
    expect(first.sessions.one?.seats.a?.stage).toBe('ready');
    expect(readStateShared(dir)).toBe(first);
    expect(Object.isFrozen(first.sessions.one!.seats.a)).toBe(true);
    expect(() => { (first.sessions.one!.seats.a as { stage: string }).stage = 'named'; }).toThrow();
    updateState(dir, (state) => { state.sessions.one!.seats.a!.stage = 'named'; });
    const second = readStateShared(dir);
    expect(second).not.toBe(first);
    expect(second.sessions.one?.seats.a?.stage).toBe('named');
    // The editing door still hands out its own copy.
    readState(dir).sessions.one!.seats.a!.stage = 'ready';
    expect(readStateShared(dir)).toBe(second);
  });

  test('an absent file is kept as the empty state it was observed as, not a file seen by a later look', () => {
    const path = join(dir, STATE_FILE);
    const populated = JSON.stringify({ format: 1, sessions: { one: { ...emptySession(), seats: { a: { stage: 'ready' } } } } });
    // A file is created right after the first look finds none, and removed before the next poll.
    const exists = spyOn(fs, 'existsSync').mockImplementation(((file: unknown) => file === path || realExistsSync(file as string)) as typeof fs.existsSync);
    const read = spyOn(fs, 'readFileSync').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (file === path) return populated;
      return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    try {
      readStateShared(dir);
    } finally {
      exists.mockRestore();
      read.mockRestore();
    }
    expect(readStateShared(dir)).toEqual({ format: 1, sessions: {} });
  });

  test('the state kept is parsed from the bytes it is compared by (A, then B, then A again)', () => {
    const text = (stage: string): string => JSON.stringify({ format: 1, sessions: { one: { ...emptySession(), seats: { a: { stage } } } } });
    const path = join(dir, STATE_FILE);
    writeFileSync(path, text('ready'));
    // Every path read after the first sees B, as when B lands between two reads of A and A
    // comes back into the same key before the last one.
    let reads = 0;
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (file === path && (reads += 1) === 2) return text('named');
      return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    try {
      expect(readStateShared(dir).sessions.one?.seats.a?.stage).toBe('ready');
    } finally {
      spy.mockRestore();
    }
    expect(readStateShared(dir).sessions.one?.seats.a?.stage).toBe('ready');
  });
});

describe('the raw watch record', () => {
  test('an absent state file is an absent holder', () => {
    expect(storedWatchRecord(dir, 'crew')).toBeUndefined();
  });

  test('a record the read door would clean is still visible here', () => {
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: { crew: { watch: { pid: 4242, heartbeat: 42 } } },
    }));
    expect(storedWatchRecord(dir, 'crew')).toEqual({ pid: 4242, heartbeat: 42 });
  });

  test('a corrupt state file is not read as an absent holder', () => {
    writeFileSync(join(dir, STATE_FILE), '{not json');
    expect(() => storedWatchRecord(dir, 'crew')).toThrow();
  });

  test('a state path that cannot be read is not an absent holder', () => {
    mkdirSync(join(dir, STATE_FILE));
    expect(() => storedWatchRecord(dir, 'crew')).toThrow();
  });
});

describe('the lock', () => {
  test('holds the pid while the work runs, and is gone after', () => {
    const seen = withLock(dir, () => readFileSync(join(dir, LOCK_FILE), 'utf8').trim());
    expect(seen).toBe(String(process.pid));
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  test('is released when the work throws', () => {
    expect(() => withLock(dir, () => { throw new Error('boom'); })).toThrow('boom');
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  test('a lock whose holder is alive is waited for, then refused', () => {
    // pid 1 is always alive and is never this process.
    writeFileSync(join(dir, LOCK_FILE), '1\n');
    expect(() => withLock(dir, () => 'ran', { waitMs: 120 })).toThrow(/another team command \(pid 1\) holds/);
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toBe('1\n');
  });

  test('a lock whose holder is dead is taken over, and that is reported', () => {
    const dead = Bun.spawnSync(['sh', '-c', 'echo $$']).stdout.toString().trim();
    writeFileSync(join(dir, LOCK_FILE), `${dead}\n`);
    const stale: number[] = [];
    expect(withLock(dir, () => 'ran', { onStale: (pid) => stale.push(pid) })).toBe('ran');
    expect(stale).toEqual([Number(dead)]);
  });

  test('a lock file just created and still empty is not taken over', () => {
    // `openSync(path, 'wx')` creates the file before its writer writes the pid; for that moment
    // it reads as 0, which names no process.
    writeFileSync(join(dir, LOCK_FILE), '');
    const path = join(dir, LOCK_FILE);
    const before = statSync(path);
    expect(() => withLock(dir, () => 'ran', { waitMs: 0 })).toThrow(LockBusyError);
    const after = statSync(path);
    expect(after.ino).toBe(before.ino);
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  test('a young lock file holding 0 is not taken over either', () => {
    writeFileSync(join(dir, LOCK_FILE), '0\n');
    expect(() => withLock(dir, () => 'ran', { waitMs: 0 })).toThrow(LockBusyError);
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toBe('0\n');
  });

  test('an old lock file with no pid is taken over', () => {
    writeFileSync(join(dir, LOCK_FILE), '');
    const past = new Date(Date.now() - 5_000);
    utimesSync(join(dir, LOCK_FILE), past, past);
    expect(withLock(dir, () => 'ran', { waitMs: 0 })).toBe('ran');
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  test('waitMs 0 refuses at the first held lock with LockBusyError', () => {
    writeFileSync(join(dir, LOCK_FILE), '1\n');
    expect(() => withLock(dir, () => 'ran', { waitMs: 0 })).toThrow(LockBusyError);
    expect(() => withLock(dir, () => 'ran', { waitMs: 0 })).toThrow(/another team command \(pid 1\) holds/);
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toBe('1\n');
  });

  test('waitMs 0 does not take over a young lock file whose holder cannot be read', () => {
    writeFileSync(join(dir, LOCK_FILE), 'not a pid\n');
    expect(() => withLock(dir, () => 'ran', { waitMs: 0 })).toThrow(LockBusyError);
    expect(readFileSync(join(dir, LOCK_FILE), 'utf8')).toBe('not a pid\n');
  });

  test('an update can ask for the one-attempt lock, and writes nothing when it is held', () => {
    writeFileSync(join(dir, LOCK_FILE), '1\n');
    expect(() => updateState(dir, (state) => { state.sessions.crew = emptySession(); }, { waitMs: 0 })).toThrow(LockBusyError);
    expect(existsSync(join(dir, STATE_FILE))).toBe(false);
  });

  test('a link to a real folder at the lock path is refused, and nothing is written through it', () => {
    const target = join(dir, 'target');
    const link = join(dir, 'lock');
    mkdirSync(target);
    symlinkSync(target, link);
    const ran: string[] = [];
    expect(() => withLock(link, () => ran.push('ran'), { waitMs: 0 }))
      .toThrow(/a symbolic link was found and not followed/);
    expect(ran).toEqual([]);
    expect(existsSync(join(target, LOCK_FILE))).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test('a FIFO at the lock path is refused instead of waited on', () => {
    const fifo = join(dir, 'lock');
    execFileSync('mkfifo', [fifo]);
    const ran: string[] = [];
    expect(() => withLock(fifo, () => ran.push('ran'), { waitMs: 0 }))
      .toThrow(/a FIFO was found and not followed/);
    expect(ran).toEqual([]);
  });

  test('a file at the lock path is refused as not a directory', () => {
    const file = join(dir, 'lock');
    writeFileSync(file, 'not a lock\n');
    const ran: string[] = [];
    expect(() => withLock(file, () => ran.push('ran'), { waitMs: 0 }))
      .toThrow(/the lock folder path is not a directory/);
    expect(ran).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('not a lock\n');
  });
});

describe('the log', () => {
  test('one line per change: when, which command, who, what', () => {
    logLine(dir, 'init', 'owner', 'wrote the\nfile', new Date('2026-10-03T14:00:00Z'));
    expect(readFileSync(join(dir, LOG_FILE), 'utf8')).toBe('2026-10-03T14:00:00.000Z init [owner] wrote the file\n');
  });

  test('the line is cleaned at the function: the gate reason\'s CR and escape bytes, and each class of the rule', () => {
    // A caller that logs a gate reason holding a carriage return and `ESC[31m` used to write
    // the escape sequence raw — the file's bytes held `1b 5b 33 31 6d`, the CR alone being
    // folded to a space by the old whitespace collapse. The cleaning is here now, at the one
    // sink every command logs through, so the same call writes the cleaned words whatever
    // calls it.
    logLine(dir, 'watch', 'watch', 'gate\r\x1b[31mWORD', new Date('2026-10-03T14:00:00Z'));
    // Each class of the rule: the soft hyphen U+00AD, U+180E, the tag characters, a bidi
    // override — all gone; U+2028/U+2029 fold to one space as a line feed does.
    logLine(dir, 'init', 'owner', 'soft\u00adhyphen U+180E:\u180e tag \u{e0001}\u{e0020}\u{e007f} rlo \u202e bidi\u2028sep\u2029end', new Date('2026-10-03T14:00:01Z'));
    // The variation selectors stay: they only choose how the character before them is drawn.
    logLine(dir, 'up', 'owner', 'keeps \u{fe0f}\u{e0100} selectors', new Date('2026-10-03T14:00:02Z'));
    const log = readFileSync(join(dir, LOG_FILE), 'utf8');
    expect(log).toBe(
      '2026-10-03T14:00:00.000Z watch [watch] gateWORD\n'
        + '2026-10-03T14:00:01.000Z init [owner] softhyphen U+180E: tag rlo bidi sep end\n'
        + '2026-10-03T14:00:02.000Z up [owner] keeps \u{fe0f}\u{e0100} selectors\n',
    );
    for (const byte of Buffer.from(log, 'utf8')) expect(byte === 0x0a || byte >= 0x20).toBe(true);
  });

  test('the caller is cleaned like the text, and ordinary text is written byte for byte', () => {
    // The caller is a caller-built string too (`describeCaller` reads the environment), so it
    // is cleaned with the text; and a line that holds none of the removed characters is the
    // bytes it always was.
    logLine(dir, 'up', 'own\u202eer', 'ready', new Date('2026-10-03T14:00:00Z'));
    logLine(dir, 'add', 'owner', 'worker-tmp-1: ready', new Date('2026-10-03T14:00:01Z'));
    expect(readFileSync(join(dir, LOG_FILE), 'utf8')).toBe(
      '2026-10-03T14:00:00.000Z up [owner] ready\n'
        + '2026-10-03T14:00:01.000Z add [owner] worker-tmp-1: ready\n',
    );
  });

  test('rotates at 1 MB and keeps three files', () => {
    const path = join(dir, LOG_FILE);
    for (let round = 1; round <= 4; round++) {
      writeFileSync(path, `${String(round).repeat(1_000_000)}\n`);
      logLine(dir, 'watch', 'watch', `round ${round}`);
    }
    expect(readdirSync(dir).sort()).toEqual([LOG_FILE, `${LOG_FILE}.1`, `${LOG_FILE}.2`, `${LOG_FILE}.lock`]);
    const lockDir = join(dir, `${LOG_FILE}.lock`);
    expect(lstatSync(lockDir).isDirectory()).toBe(true);
    expect(readdirSync(lockDir)).toEqual([]);
    expect(statSync(path).size).toBeLessThan(200);
    expect(readFileSync(`${path}.1`, 'utf8')[0]).toBe('4');
    expect(readFileSync(`${path}.2`, 'utf8')[0]).toBe('3');
  });

  test('a refused oversized line releases its holder key and permits the next writer', () => {
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => logLine(dir, 'watch', 'watch', 'x'.repeat(1_000_001))).not.toThrow();
      expect(stderr).toHaveBeenCalledTimes(1);
    } finally { stderr.mockRestore(); }
    expect(existsSync(join(dir, LOG_FILE))).toBe(false);
    const lockDir = join(dir, `${LOG_FILE}.lock`);
    expect(lstatSync(lockDir).isDirectory()).toBe(true);
    expect(readdirSync(lockDir)).toEqual([]);
    logLine(dir, 'watch', 'watch', 'next writer', new Date('2026-01-01T00:00:00Z'));
    expect(readFileSync(join(dir, LOG_FILE), 'utf8')).toBe('2026-01-01T00:00:00.000Z watch [watch] next writer\n');
    expect(readdirSync(lockDir)).toEqual([]);
  });
});
