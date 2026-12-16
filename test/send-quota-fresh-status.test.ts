// Synthetic screens and hosts only. The active typed wake uses an injected in-memory host;
// the legacy trigger remains retired, and no key leaves the process.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { readMessage } from '../src/mcp/inbox.ts';
import { quotaFor } from '../src/profiles/profile.ts';
import { markAfterReading } from '../src/quota/out-of-tokens.ts';
import { recordTokenMark } from '../src/quota/token-fallback.ts';
import { figuresOf } from '../src/profiles/quota.ts';
import { requestDaemon, startSendDaemon, type DaemonHost, type SendDaemonHandle } from '../src/send/daemon.ts';
import { dialogKind } from '../src/send/deliver.ts';
import { quotaOutOf } from '../src/send/quota-out.ts';
import { readHistory } from '../src/send/history.ts';
import type { TypedWakeHost } from '../src/send/typed-wake.ts';
import { storePath } from '../src/store/store.ts';
import { readScreen, screenWord, statusRow } from '../src/watch/screen.ts';
import { claudeBox } from './helpers.ts';
import { dropDir, fake, NOW, owner, quietNative, world, type World } from './send-native-fixtures.ts';

const LIMIT = 'You’ve hit your usage limit for 5h. Switch to another model now, or try again at 3:05 PM.';
const RESET = { kind: 'at', value: '3:05 PM' } as const;
const PANE = 'synthetic-recipient-pane';
const FULL = '  GPT-6.1-Sol ultra · Context 100% left · weekly 100% left';
const EMPTY = '  GPT-6.1-Sol ultra · Context 100% left · weekly 0% left';
const UNREADABLE = '  Remaining quota: weekly 100% left';

function frame(row: string | null, history = false): string {
  return [
    ...(history ? ['Previous response:', '', LIMIT] : [LIMIT]),
    '',
    '› ',
    '',
    ...(row === null ? [] : [row]),
  ].join('\n');
}

const cleanups: Array<() => void> = [];
const handles: SendDaemonHandle[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(): World {
  const made = world(['typed']);
  cleanups.push(made.cleanup);
  return made;
}

function paneHost(made: World, initial: string) {
  let screen = initial;
  const reads: Array<{ session: string; pane: string }> = [];
  const writes: string[] = [];
  const typed: Array<{ pane: string; text: string }> = [];
  const entered: string[] = [];
  const wakeReads: string[] = [];
  const wake: TypedWakeHost = {
    read: (pane) => {
      wakeReads.push(pane);
      if (entered.length > 0) return ['• Working (esc to interrupt)', '', '› ', '', FULL].join('\n');
      const line = typed.at(-1)?.text;
      return line === undefined ? screen : screen.replace(/^›\s*$/m, `› ${line}`);
    },
    type: (pane, text) => { typed.push({ pane, text }); return true; },
    enter: (pane) => { entered.push(pane); return true; },
    wait: async () => {},
  };
  const host = fake(made, {
    agents: () => [{ name: 'native', pane: PANE }],
    native: {
      ...quietNative(),
      status: () => 'idle',
      paneText: (session, pane) => {
        reads.push({ session, pane });
        return screen;
      },
      typeText: () => { writes.push('type'); throw new Error('unexpected pane write'); },
      pressEnter: () => { writes.push('enter'); throw new Error('unexpected pane write'); },
    },
    typedWake: (session) => {
      expect(session).toBe('acme');
      return wake;
    },
  });
  return { host, reads, writes, typed, entered, wakeReads, show: (next: string) => { screen = next; } };
}

async function daemonFor(made: World, host: DaemonHost) {
  const loaded = loadTeamFile(made.root, { home: made.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  // Keep the endpoint address short even when the gate's synthetic home has a long path.
  const socketDir = mkdtempSync('/tmp/send-quota-socket-');
  cleanups.push(() => rmSync(socketDir, { recursive: true, force: true }));
  const home = join(socketDir, 'home');
  mkdirSync(home);
  const started = await startSendDaemon({
    root: made.root, dir: made.dir, team: loaded.team,
    host: { ...host, home, deliverWaitMs: 1, pollReadyMs: 1 },
    socketPath: join(socketDir, 'daemon.sock'),
    alive: () => true,
  });
  if (started.kind !== 'serving') throw new Error(started.kind);
  handles.push(started.handle);
  return { team: loaded.team, home, socketPath: started.handle.socketPath };
}

describe('a fresh quota reading on the same pane', () => {
  test('the newer positive status replaces the earlier quota-out classification', () => {
    const before = frame(EMPTY);
    const after = frame(FULL);
    expect(quotaOutOf('codex', before)).toEqual({ reset: RESET });
    expect(dialogKind('codex', before)).toBe('rate limit');
    expect(statusRow('codex', after)).toBe(FULL);
    expect(quotaOutOf('codex', after)).toBeNull();
    expect(dialogKind('codex', after)).toBeNull();
    expect(readScreen('codex', after)).toEqual({ kind: 'idle' });
    // The replacement does not mutate a cached reading or clear another pane's wall.
    expect(quotaOutOf('codex', before)).toEqual({ reset: RESET });
  });

  for (const [name, row] of [
    ['zero quota', EMPTY],
    ['no status row', null],
    ['a quota sentence outside the profile status grammar', UNREADABLE],
  ] as const) {
    test(`${name} preserves the quota wall and dialog guard`, () => {
      const screen = frame(row);
      expect(quotaOutOf('codex', screen)).toEqual({ reset: RESET });
      expect(dialogKind('codex', screen)).toBe('rate limit');
      expect(readScreen('codex', screen)).toEqual({ kind: 'rate limit', reset: RESET });
      if (row !== EMPTY) expect(statusRow('codex', screen)).toBeNull();
    });
  }

  test('a quota-looking transcript row cannot replace an exhausted status row', () => {
    const screen = [FULL, '', frame(EMPTY)].join('\n');
    expect(statusRow('codex', screen)).toBe(EMPTY);
    expect(quotaOutOf('codex', screen)).toEqual({ reset: RESET });
    expect(dialogKind('codex', screen)).toBe('rate limit');
  });

  test('a positive status row without a current prompt keeps the quota wall', () => {
    const screen = [LIMIT, '', FULL].join('\n');
    expect(readScreen('codex', screen)).toEqual({ kind: 'rate limit', reset: RESET });
    expect(quotaOutOf('codex', screen)).toEqual({ reset: RESET });
    expect(dialogKind('codex', screen)).toBe('rate limit');
  });

  for (const [empty, sessionUsed, weeklyUsed] of [
    ['five-hour', 100, 20],
    ['weekly', 20, 100],
  ] as const) {
    test(`an exhausted ${empty} window keeps its wall despite headroom in the other window`, () => {
      const screen = [
        'API Error: Request rejected (429) · Usage limit reached for 5 hour. Your limit will reset at 11:00',
        claudeBox(''),
        ` L: ${sessionUsed}% (1h) · W: ${weeklyUsed}% (40h)`,
      ].join('\n');
      const figures = figuresOf(quotaFor('claude-code'), statusRow('claude-code', screen));
      expect(figures).toEqual(expect.arrayContaining([
        expect.objectContaining({ window: 'session', left: 100 - sessionUsed }),
        expect.objectContaining({ window: 'weekly', left: 100 - weeklyUsed }),
      ]));
      expect(quotaOutOf('claude-code', screen)).toEqual({ reset: { kind: 'at', value: '11:00' } });
      expect(readScreen('claude-code', screen).kind).toBe('rate limit');
      expect(dialogKind('claude-code', screen)).toBe('rate limit');
    });
  }
});

describe('send availability with a synthetic recipient', () => {

  for (const [name, row] of [
    ['zero quota', EMPTY],
    ['no status row', null],
    ['an unreadable status row', UNREADABLE],
  ] as const) {
    test(`${name} keeps a signed message in the inbox without reaching a transport`, async () => {
      const made = fixture();
      const pane = paneHost(made, frame(row));
      const io = owner(made.root);
      expect(await runSend(['native', 'held note'], io, pane.host)).toBe(1);
      expect(io.err).toContain('not delivered: seat blocked (out of quota until 3:05 PM)');
      expect(io.err).toContain("kept in native's inbox");
      expect(io.out).toBe('');
      expect(existsSync(dropDir(made.dir))).toBe(true);
      const messages = readdirSync(dropDir(made.dir)).filter((id) => !id.includes('.'));
      expect(messages).toHaveLength(1);
      const id = messages[0]!;
      expect(readFileSync(join(dropDir(made.dir), id), 'utf8')).toContain('held note');
      expect(existsSync(join(dropDir(made.dir), `${id}.read.json`))).toBe(false);
      const history = readHistory('acme', made.root, made.home);
      expect(history.ok).toBe(true);
      if (history.ok) {
        expect(history.entries).toHaveLength(1);
        expect(history.entries[0]).toMatchObject({ to: 'native', outcome: 'queued, not woken', via: 'drop' });
      }
      expect(pane.host.frames).toEqual([]);
      expect(pane.writes).toEqual([]);
      expect(pane.typed).toEqual([]);
      expect(pane.entered).toEqual([]);
      expect(pane.wakeReads).toEqual([]);
    });
  }
});

/** A stale mark: the watch marks a seat out of tokens and clears the mark only on its next pass. A
 *  send's own reading of the pane, taken after the mark, is the newer word. */
describe('a stored out-of-tokens mark and the send\'s own reading', () => {
  const CLEAR = ['• Done.', '', '› ', '', FULL].join('\n');
  const mark = (made: World, at: number): void =>
    recordTokenMark(made.dir, 'native', { vendor: 'openai', held: 'task', at });

  test('a mark older than a clear reading does not refuse the send: it goes exactly as with no mark', async () => {
    const run = async (marked: boolean) => {
      const made = fixture();
      if (marked) mark(made, NOW.getTime() - 60_000);
      const pane = paneHost(made, CLEAR);
      const io = owner(made.root);
      const code = await runSend(['native', 'after the reset'], io, pane.host);
      return { code, err: io.err.replace(/\(id [0-9a-f-]+\)/g, '(id)'), out: io.out.replace(/\(id [0-9a-f-]+\)/g, '(id)'), typed: pane.typed.map((one) => one.pane) };
    };
    const withMark = await run(true);
    expect(withMark.err).not.toContain('out of tokens');
    // The wake reached the pane: the mark held nothing back.
    expect(withMark.typed).toEqual([PANE]);
    expect(withMark).toEqual(await run(false));
  });

  test('only a later, readable, non-limit reading outranks a timed mark', () => {
    const timed = { reason: 'out of tokens' as const, at: 1_000 };
    expect(markAfterReading({ reason: 'out of tokens' }, 'codex', { text: CLEAR, at: 2_000 })).toEqual({ reason: 'out of tokens' });
    expect(markAfterReading(timed, 'codex', { text: CLEAR, at: 1_000 })).toBe(timed);
    expect(markAfterReading(timed, 'codex', { text: '', at: 2_000 })).toBe(timed);
    expect(markAfterReading(timed, 'codex', { text: frame(EMPTY), at: 2_000 })).toBe(timed);
    expect(markAfterReading(timed, 'codex', { text: CLEAR, at: 2_000 })).toBeUndefined();
    expect(markAfterReading(undefined, 'codex', { text: CLEAR, at: 2_000 })).toBeUndefined();
  });

  test('a mark with no readable screen, or newer than the reading, still refuses', async () => {
    for (const [name, at, screen] of [
      ['no readable screen', NOW.getTime() - 60_000, null],
      ['a mark written after the reading', NOW.getTime() + 60_000, CLEAR],
    ] as const) {
      const made = fixture();
      mark(made, at);
      const pane = paneHost(made, CLEAR);
      if (screen === null) pane.host.native = { ...pane.host.native, paneText: () => null };
      const io = owner(made.root);
      expect(await runSend(['native', 'held note'], io, pane.host), name).toBe(1);
      expect(io.err, name).toContain('not delivered: seat blocked (out of tokens)');
      expect(pane.typed, name).toEqual([]);
    }
  });
});

describe('the restart and status screen reading', () => {
  test('an earlier usage limit is history when the current idle prompt has quota left', () => {
    const screen = readScreen('codex', frame(FULL, true));
    expect(screen).toEqual({ kind: 'idle' });
    expect(screenWord(screen)).toBe('idle');
    expect(dialogKind('codex', frame(FULL, true))).toBeNull();
  });

  for (const [name, row] of [['zero quota', EMPTY], ['no readable row', null]] as const) {
    test(`history without a newer positive reading stays blocked with ${name}`, () => {
      const screen = readScreen('codex', frame(row, true));
      expect(screen).toEqual({ kind: 'rate limit', reset: RESET });
      expect(screenWord(screen)).toBe('blocked');
    });
  }
});

describe('the daemon quota preflight', () => {
  test('a fresh row passes both daemon quota guards and reaches the independent presence hold', async () => {
    const made = fixture();
    const pane = paneHost(made, frame(FULL));
    const daemon = await daemonFor(made, pane.host);
    const answer = await requestDaemon(daemon.socketPath, {
      v: 1, op: 'send', from: 'owner', to: 'native', body: 'fresh daemon note',
    });
    expect(answer && 'outcome' in answer ? answer.outcome : null).toBe('held');
    expect(answer && 'detail' in answer ? answer.detail : '').toContain('native presence');
    expect(answer && 'detail' in answer ? answer.detail : '').not.toContain('rate limit');
    expect(existsSync(join(storePath(daemon.team.project, made.root, daemon.home), 'drops'))).toBe(true);
    expect(pane.reads.length).toBeGreaterThanOrEqual(3);
    expect(pane.writes).toEqual([]);
    expect(pane.typed).toEqual([]);
    expect(pane.entered).toEqual([]);
  });

  for (const [name, row] of [['zero quota', EMPTY], ['no readable row', null]] as const) {
    test(`${name} refuses without a staged daemon drop`, async () => {
      const made = fixture();
      const pane = paneHost(made, frame(row));
      const daemon = await daemonFor(made, pane.host);
      const answer = await requestDaemon(daemon.socketPath, {
        v: 1, op: 'send', from: 'owner', to: 'native', body: 'daemon note',
      });
      expect(answer && 'outcome' in answer ? answer.outcome : null).toBe('refused');
      expect(answer && 'detail' in answer ? answer.detail : '').toContain('seat blocked (out of quota');
      expect(existsSync(join(storePath(daemon.team.project, made.root, daemon.home), 'drops'))).toBe(false);
      expect(pane.writes).toEqual([]);
      expect(pane.host.frames).toEqual([]);
    });
  }
});
