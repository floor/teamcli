// Each seat's row in `team status` says when a message last reached it, and flags a seat whose
// last send ended undelivered with no proof since. The reading comes from the project's message
// history, read once for the table.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTeamFile } from '../src/file/load.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { appendHistory, readHistory } from '../src/send/history.ts';
import { markPending, readPending } from '../src/send/pending.ts';
import { signReceiptPayload, signRecord, writeReceipt, writeRecord } from '../src/send/record.ts';
import { unconfirmedPushNote, wakeCell, wakeEvidenceOf, wakeHealthOf, type SeatWake } from '../src/status/wake.ts';
import { promoteInboxDrops, type RetryScene } from '../src/watch/retry.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = new Date('2026-11-15T09:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

test('the outcomes that prove a seat was reached, and those that say it was not', () => {
  for (const outcome of ['delivered', 'delivered (read)', 'delivered (typed wake)', 'delivered (late)', 'answered']) expect(wakeEvidenceOf(outcome)).toBe('proven');
  for (const outcome of ['not delivered', 'unreachable', 'wake not taken', 'queued, not woken', 'not-submitted']) expect(wakeEvidenceOf(outcome)).toBe('failed');
  for (const outcome of ['held', 'sent (unconfirmed)', 'awaiting receipt', 'delivered-but-blocked', 'timeout']) expect(wakeEvidenceOf(outcome)).toBeNull();
  // A reply wait that timed out after a live leg delivered the message is proof it got there;
  // after the stored inbox alone it is not.
  expect(wakeEvidenceOf('timeout', 'typed')).toBe('proven');
  expect(wakeEvidenceOf('timeout', 'socket')).toBe('proven');
  expect(wakeEvidenceOf('timeout', 'drop')).toBeNull();
  expect(wakeEvidenceOf('timeout', 'mcp-inbox')).toBeNull();
  // A channel push is the server's write, never a read: a reply wait that timed out behind it
  // proves nothing about the seat.
  expect(wakeEvidenceOf('timeout', 'channel')).toBeNull();
  expect(wakeEvidenceOf('sent (channel)', 'channel')).toBeNull();
});

test('a pushed message with no receipt past the deadline is said to be not confirmed', () => {
  const push: SeatWake = { class: 'push', wakeable: true, conversation: false, endpoint: false, listener: true, unread: 3, oldest_unread_seconds: 14 * 3600 };
  expect(unconfirmedPushNote('lead', push)).toBe('lead: not confirmed — 3 unread; the oldest was pushed 14h ago and no read receipt came back; a push is not a read, and it is offered again until the seat acknowledges it');
  expect(unconfirmedPushNote('lead', { ...push, oldest_unread_seconds: 89 })).toBeNull();
  expect(unconfirmedPushNote('lead', { ...push, oldest_unread_seconds: null, unread: 0 })).toBeNull();
  expect(unconfirmedPushNote('lead', { ...push, class: 'typed-wake' })).toBeNull();
});

test('a failure after the last proof is flagged; a proof after it clears the flag', () => {
  const history = [
    { ts: at(120), to: 'reviewer', outcome: 'delivered (typed wake)' },
    { ts: at(44), to: 'reviewer', outcome: 'not delivered' },
    { ts: at(5), to: 'other', outcome: 'delivered' },
  ];
  expect(wakeHealthOf(history, 'reviewer', NOW)).toEqual({ last_wake_seconds: 7200, wake_failed_seconds: 2640 });
  expect(wakeHealthOf([...history, { ts: at(3), to: 'reviewer', outcome: 'delivered (read)' }], 'reviewer', NOW)).toEqual({ last_wake_seconds: 180 });
  expect(wakeHealthOf(history, 'nobody', NOW)).toEqual({});
});

test('a receipt promoted late for an older message does not clear a newer failure', () => {
  const history = [
    { ts: at(90), to: 'reviewer', outcome: 'not delivered', id: 'old' },
    { ts: at(40), to: 'reviewer', outcome: 'not delivered', id: 'new' },
    // The watch noticed the old message's receipt only now: it proves the old one, not the new.
    { ts: at(2), to: 'reviewer', outcome: 'delivered (read)', id: 'old' },
  ];
  expect(wakeHealthOf(history, 'reviewer', NOW)).toEqual({ last_wake_seconds: 120, wake_failed_seconds: 2400 });
  // The newer message read: the failure is answered.
  expect(wakeHealthOf([...history, { ts: at(1), to: 'reviewer', outcome: 'delivered (read)', id: 'new' }], 'reviewer', NOW)).toEqual({ last_wake_seconds: 60 });
});

test('a send that waited for a reply and timed out after a typed delivery clears an earlier failure', () => {
  const history = [
    { ts: at(30), to: 'reviewer', outcome: 'not delivered', id: 'a' },
    { ts: at(10), to: 'reviewer', outcome: 'timeout', id: 'b', via: 'typed' },
  ];
  expect(wakeHealthOf(history, 'reviewer', NOW)).toEqual({ last_wake_seconds: 600 });
});

test('the status cell names the failure and the last time the seat was reached', () => {
  const wake: SeatWake = {
    class: 'pull-on-turn', wakeable: false, conversation: false, endpoint: false, listener: false,
    unread: 1, oldest_unread_seconds: 2640, last_wake_seconds: 7200, wake_failed_seconds: 2640,
  };
  expect(wakeCell(wake)).toBe('!pull-on-turn (unread 44m, last send not delivered 44m ago, last reached 2h ago)');
});

test('a native send promoted on its read receipt updates last reached in status', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'wake-native-')));
  roots.push(base);
  const home = join(base, 'home');
  const root = join(base, 'acme');
  const dir = join(root, '.agents');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'team.yaml'), `format: 1
project: acme
session: acme
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
    leads: true
  - name: worker
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex
`, { mode: 0o600 });
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  const dropDir = seatMailDirIn(dir, 'acme', 'worker');
  const msgId = '11111111-1111-4111-8111-111111111111';
  const sentAt = new Date(NOW.getTime() - 10 * 60_000).toISOString();
  const readAt = new Date(NOW.getTime() - 5 * 60_000).toISOString();

  // Earlier typed-wake delivery 16h ago.
  appendHistory('acme', root, home, {
    ts: new Date(NOW.getTime() - 16 * 3600_000).toISOString(),
    from: 'lead',
    to: 'worker',
    body: 'earlier task',
    id: '00000000-0000-4000-8000-000000000000',
    outcome: 'delivered (typed wake)',
    via: 'typed',
  });

  // Native send enqueued 10m ago: unconfirmed until receipt lands.
  const signed = signRecord({
    kind: 'message',
    id: msgId,
    to: 'worker',
    to_id: null,
    root,
    session: 'acme',
    at: sentAt,
    body: 'native task',
    from: 'lead',
    from_id: null,
    rule: 'a seat sends to a seat of its own team',
    thread: msgId,
  }, home);
  expect(writeRecord(dropDir, signed).ok).toBe(true);
  // @ts-expect-error PendingDrop['leg'] will accept 'native' once the fix lands
  markPending(dropDir, { id: msgId, from: 'lead', to: 'worker', body: 'native task', ts: sentAt, leg: 'native' });
  appendHistory('acme', root, home, {
    ts: sentAt,
    from: 'lead',
    to: 'worker',
    body: 'native task',
    id: msgId,
    outcome: 'sent (unconfirmed)',
    via: 'native',
  });

  const pending = readPending(dropDir);
  expect(pending).toHaveLength(1);
  expect(pending[0]?.leg).toBe('native');

  const said: string[] = [];
  const scene: RetryScene = {
    dir,
    root,
    home,
    session: 'acme',
    team: loaded.team,
    live: { running: true, agents: [], workspaces: [], screens: {} },
    now: new Date(readAt),
    sources: {
      status: () => 'idle',
      screen: () => null,
      typeText: () => false,
      sendKey: () => false,
      sleep: async () => {},
    },
    say: (line) => { said.push(line); },
  };

  // Before the receipt exists, nothing is promoted and last reached stays 16h ago.
  expect(promoteInboxDrops(scene).size).toBe(0);
  const before = readHistory('acme', root, home);
  expect(before.ok).toBe(true);
  if (!before.ok) return;
  expect(wakeHealthOf(before.entries, 'worker', NOW)).toEqual({ last_wake_seconds: 16 * 3600 });

  // Once the seat writes its signed read receipt, promoteInboxDrops promotes it to delivered (read).
  const receipt = signReceiptPayload({
    kind: 'receipt', status: 'read', id: msgId, to: 'worker', root, session: 'acme', at: readAt, read_by: 'worker',
  }, home);
  expect(writeReceipt(dropDir, receipt, home).ok).toBe(true);
  expect(promoteInboxDrops(scene)).toEqual(new Set([`worker\n${msgId}`]));
  expect(readPending(dropDir)).toEqual([]);
  expect(said.at(-1)).toBe('worker: a native send from lead was read (receipt)');

  const after = readHistory('acme', root, home);
  expect(after.ok).toBe(true);
  if (!after.ok) return;
  const health = wakeHealthOf(after.entries, 'worker', NOW);
  expect(health).toEqual({ last_wake_seconds: 300 });
  const cell = wakeCell({
    class: 'typed-wake', wakeable: true, conversation: false, endpoint: false, listener: false,
    unread: 0, oldest_unread_seconds: null, ...health,
  });
  expect(cell).toBe('typed-wake (last reached 5m ago)');
});
