import { NO_PANE_MESSAGING } from '../src/send/no-pane-messaging.ts';
// The channel leg as the sender and the watch see it: a Claude Code seat whose launch carries the
// development channel, whose own inbox server is listening with `channel` declared, takes the
// written record as a push. The server's `<id>.channel-push.json` marker ends the walk
// `notified, not yet read` only once it records that the notification was written; a
// reservation alone does not. Nothing is typed and no pane is read. The marker is not a receipt
// and the summary never says woken. The push is not a read: the marker stays
// pending until a signed receipt follows, and a promotion settles it `delivered (read)` without a
// keystroke. A push whose confirmation window ends with no receipt is redelivered exactly once —
// the socket first, then the typed trigger — with `redelivered: channel unconfirmed` written
// before either attempt, so no later pass can redeliver it again. An acknowledged record is never
// touched: a receipt that lands after the redelivery settles the marker and types nothing more.
//
// Fixtures only: a synthetic team, a listener written by this test, a pane this test scripts, and
// a push marker written where the seat's server would write it. No live session is touched, and
// the server's own half (capability, notification, ack, unknown-id refusal) is
// `test/mcp-channel-server.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import { busSocket } from '../src/bus/server.ts';
import { plantRecord } from '../src/commands/messages.ts';
import { runReply } from '../src/commands/reply.ts';
import { redeliverChannelOnSocket, runSend } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { lobbyDir, resolveLobby } from '../src/lobby/gate.ts';
import {
  CHANNEL_CONFIRM_MS,
  CHANNEL_HELD_RECEIPT,
  CHANNEL_LOOK_MS,
  CHANNEL_UNCONFIRMED,
  CHANNEL_UNCONFIRMED_REASON,
  channelPushHeld,
  channelPushPath,
  channelPushed,
  markChannelNotified,
  recordChannelPush,
  type ChannelPushReceipt,
} from '../src/mcp/channel.ts';
import { MESSAGE_ID, receiptPath, writeListener } from '../src/mcp/inbox.ts';
import { SEND_OUTPUT_SCHEMA } from '../src/output/schema.ts';
import { publishRecordRead } from '../src/send/read-receipt.ts';
import { readHistory } from '../src/send/history.ts';
import { dropMessage } from '../src/send/native.ts';
import { markPending, readPending } from '../src/send/pending.ts';
import { isRead, signRecord, verifyReceipt, type SignedReceipt } from '../src/send/record.ts';
import { messageKeyState } from '../src/store/keys.ts';
import type { Live } from '../src/status/compare.ts';
import { promoteInboxDrops, retryHeldDrops, type RetryScene, type RetrySources } from '../src/watch/retry.ts';
import type { SeatObservation } from '../src/watch/check.ts';
import type { Screen } from '../src/watch/screen.ts';
import { runSeatNotices } from '../src/watch/seat-notice.ts';
import { acquireLockAt } from '../src/launch/seat-lock.ts';
import { queueBaseOf } from '../src/queue/append.ts';
import { deferredStepsFolder } from '../src/send/steps.ts';
import { LOCK_FILE } from '../src/state.ts';
import { storePath } from '../src/store/store.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { claudeBox, recordBody } from './helpers.ts';
import { NOW, dropDir, fake, owner, world, type World } from './send-native-fixtures.ts';
import { assertMatchesOutputSchema, withoutSendId } from './helpers/output.ts';

const SESSION = 'acme';
const CHANNEL_LAUNCH = 'claude --dangerously-load-development-channels server:team-inbox';
const SEND_ID = 'aaaaaaaa-0000-4000-8000-000000000201';
const REDELIVER_ID = 'bbbbbbbb-0000-4000-8000-000000000202';
const ACK_LATE_ID = 'cccccccc-0000-4000-8000-000000000203';
const SOCKET_ID = 'dddddddd-0000-4000-8000-000000000204';
const HEADER = 'from the owner — admitted by: the owner\n\n';
const BODY = `${HEADER}hello`;
/** What the retry's own trigger line names: the body after the display header. */
const TRIGGER = 'hello';
const TRIGGER_TAKEN = 'trigger taken, no read receipt yet';

let cleanup: () => void = () => {};
afterEach(() => {
  cleanup();
  cleanup = () => {};
});

/** A channel seat's world: no declared delivery order, and the lead's launch carries the flag. */
function channelWorld(order: readonly string[] | null = null): World {
  const made = world(order, [], { lead: CHANNEL_LAUNCH });
  cleanup = made.cleanup;
  return made;
}

/** The listener marker a serving inbox leaves, with `channel` declared. The pid is this
 *  process's, so the liveness check sees a live server. */
function listening(made: World, seat = 'lead'): string {
  const dir = dropDir(made.dir, seat);
  mkdirSync(dir, { recursive: true });
  writeListener(dir, {
    v: 1,
    seat,
    session: SESSION,
    root: realpathSync(made.root),
    cli: 'claude-code',
    pid: process.pid,
    ts: NOW.toISOString(),
    channel: true,
  });
  return dir;
}

/** The marker of a channel server running another install: a live pid, an older version and
 *  another packed commit, so a sender or a retry of this build cannot vouch for its code. */
function staleListening(made: World, seat = 'lead'): string {
  const dir = dropDir(made.dir, seat);
  mkdirSync(dir, { recursive: true });
  writeListener(dir, {
    v: 1,
    seat,
    session: SESSION,
    root: realpathSync(made.root),
    cli: 'claude-code',
    pid: process.pid,
    ts: NOW.toISOString(),
    version: '0.5.4-hotfix.9',
    build: 'a'.repeat(16),
    head: 'a'.repeat(40),
    channel: true,
  });
  return dir;
}

/** The marker the seat's server writes after one push. Only its id matters to the sender's wait;
 *  the rest is what the server records, kept whole so the fixture is the real shape. */
function pushMarker(made: World, id: string): ChannelPushReceipt {
  return {
    v: 1,
    kind: 'channel-push',
    id,
    at: NOW.toISOString(),
  };
}

type Watched = { typed: string[]; enters: string[] };

/** The host a channel send is handed: a pane that records every keystroke, and — when `push` is
 *  set — a server that writes the push marker the first time the sender waits. */
function senderHost(made: World, one: Watched, push: boolean, patch: Record<string, unknown> = {}) {
  const dir = dropDir(made.dir, 'lead');
  return fake(made, {
    sendId: () => SEND_ID,
    native: {
      typeText: (_session: string, _pane: string, text: string) => {
        one.typed.push(text);
        return true;
      },
      pressEnter: () => {
        one.enters.push('lead');
        return true;
      },
      status: () => 'idle',
      paneText: () => null,
      wait: async () => {
        if (!push) return;
        const names = existsSync(dir) ? readdirSync(dir) : [];
        const id = names.find((name) => MESSAGE_ID.test(name));
        if (id !== undefined) {
          recordChannelPush(dir, pushMarker(made, id));
          markChannelNotified(dir, id);
        }
      },
    },
    ...patch,
  });
}

type Pane = { screen: string | null; status: string; typed: string[]; enters: number };

function pane(screen: string | null, status = 'idle'): Pane {
  return { screen, status, typed: [], enters: 0 };
}

function scripts(one: Pane): RetrySources {
  return {
    screen: () => one.screen,
    status: () => one.status,
    typeText: (_pane, text) => {
      one.typed.push(text);
      const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(text);
      one.screen = claudeBox(pasted ? pasted[1] ?? '' : text);
      return true;
    },
    pressEnter: () => {
      one.enters += 1;
      one.screen = claudeBox('');
      return true;
    },
    sleep: async () => {},
  };
}

function liveWith(name: string, paneId: string): Live {
  return {
    running: true,
    agents: [
      { name, agent: 'claude', pane: paneId, workspace: 'first', status: 'idle', cwd: null },
      { name: null, agent: 'claude', pane: 'lead:pane', workspace: 'lead', status: 'working', cwd: null },
    ],
    workspaces: [],
    screens: {},
  };
}

/** The watch scene both passes are handed: the channel seat's team, one scripted pane, and the
 *  pass's own clock. */
function sceneOf(made: World, one: Pane, now: Date, said: string[], extra: Partial<RetryScene> = {}): RetryScene {
  const loaded = loadTeamFile(made.root, { home: made.home });
  if (!loaded.ok) throw new Error('fixture team.yaml failed to load');
  return {
    dir: made.dir,
    session: SESSION,
    root: made.root,
    home: made.home,
    team: loaded.team,
    live: liveWith('lead', 'w1:p1'),
    ownPane: null,
    sources: scripts(one),
    now,
    say: (text: string) => said.push(text),
    ...extra,
  };
}

/** A signed record and the channel marker the channel leg leaves, as the sender wrote them. */
function seedChannel(made: World, id: string, body: string, ts = NOW): string {
  const dir = dropDir(made.dir, 'lead');
  const record = signRecord({
    kind: 'message',
    id,
    to: 'lead',
    to_id: null,
    root: realpathSync(made.root),
    session: SESSION,
    at: ts.toISOString(),
    body,
    from: 'owner',
    from_id: null,
    rule: 'the owner',
    thread: id,
  }, made.home);
  dropMessage(dir, id, `${JSON.stringify(record, null, 2)}\n`);
  markPending(dir, { id, from: 'owner', to: 'lead', body, ts: ts.toISOString(), leg: 'channel', thread: id });
  return dir;
}

/** The ack the channel tool writes: the same signed receipt `team ack` publishes, with the
 *  channel's own `read_by`. */
function ack(made: World, dir: string, id: string, at: Date): void {
  const key = messageKeyState(made.home);
  expect(key.kind).toBe('key');
  if (key.kind !== 'key') throw new Error('the fixture home holds no message key');
  const written = publishRecordRead({
    dropDir: dir,
    id,
    to: 'lead',
    root: realpathSync(made.root),
    session: SESSION,
    home: made.home,
    key: key.key,
    at: at.toISOString(),
    readBy: 'channel',
  });
  expect(written).toEqual({ kind: 'published' });
}

function lastEntry(made: World): Record<string, unknown> {
  const history = readHistory(SESSION, made.root, made.home);
  if (!history.ok) throw new Error('the history could not be read');
  const entry = history.entries[history.entries.length - 1];
  if (entry === undefined) throw new Error('no history entry');
  return entry as unknown as Record<string, unknown>;
}

function entries(made: World): Record<string, unknown>[] {
  const history = readHistory(SESSION, made.root, made.home);
  if (!history.ok) throw new Error('the history could not be read');
  return history.entries as unknown as Record<string, unknown>[];
}

describe('the channel leg', () => {
  test('a fresh reply nudges the idle Claude lead channel before the first receipt wait expires', async () => {
    const made = channelWorld();
    const dir = listening(made);
    plantRecord(made.home, made.root, SESSION, 'owner', ACK_LATE_ID, 'question', {
      from: 'lead', at: NOW.toISOString(),
    });
    const arrivals: unknown[] = [];
    const server = createServer(socket => {
      socket.setEncoding('utf8');
      let received = '';
      socket.on('data', chunk => {
        received += chunk;
        if (!received.endsWith('\n')) return;
        const request = JSON.parse(received);
        arrivals.push(request);
        if (request.record_id === SEND_ID && existsSync(join(dir, SEND_ID))) {
          recordChannelPush(dir, pushMarker(made, SEND_ID));
          markChannelNotified(dir, SEND_ID);
        }
      });
    });
    await new Promise<void>(resolve => server.listen(busSocket(made.root), resolve));
    try {
      const typed: Watched = { typed: [], enters: [] };
      const host = senderHost(made, typed, false, { channelGraceMs: 200 });
      host.native.wait = async () => { await new Promise(resolve => setTimeout(resolve, 2)); };
      const io = owner(made.root);
      const code = await runReply([ACK_LATE_ID, 'the answer'], io, {
        home: made.home, now: () => NOW, newId: () => SEND_ID, send: host,
      });
      expect(code, io.err).toBe(0);
      expect(io.out).toContain('lead: notified, not yet read (channel');
      expect(arrivals).toEqual([{ op: 'nudge', session: SESSION, seat: 'lead', record_id: SEND_ID }]);
      expect(typed).toEqual({ typed: [], enters: [] });
      expect(lastEntry(made)).toMatchObject({ via: 'channel', in_reply_to: ACK_LATE_ID });
      expect(readFileSync(join(made.dir, 'team.log'), 'utf8')).toContain(`nudge ${SEND_ID} started_at=${NOW.toISOString()} result=sent`);
    } finally {
      server.close();
    }
  });

  test('the push marker ends the walk sent (channel), with the record and marker left for the receipt', async () => {
    const made = channelWorld();
    const dir = listening(made);
    const one: Watched = { typed: [], enters: [] };
    const host = senderHost(made, one, true, { channelGraceMs: 500 });
    const io = owner(made.root);

    const code = await runSend(['lead', TRIGGER], io, host);

    expect(code).toBe(0);
    expect(io.err).toBe('');
    expect(withoutSendId(io.out)).toBe(`team acme, session "acme"\nlead: notified, not yet read (channel, 0 ms)\n`);
    expect(io.out).not.toContain('woken');
    // Nothing was typed and no pane was read: the push is the delivery.
    expect(one.typed).toEqual([]);
    expect(one.enters).toEqual([]);
    expect(host.frames).toEqual([]);
    expect(recordBody(join(dir, SEND_ID))).toBe(BODY);
    const marker = JSON.parse(readFileSync(channelPushPath(dir, SEND_ID), 'utf8')) as Record<string, unknown>;
    expect(marker.id).toBe(SEND_ID);
    expect(marker.notified).toBe(true);
    // The marker waits for the seat's signed receipt; the push itself proved only that the
    // notification was written.
    expect(readPending(dir)).toEqual([
      { id: SEND_ID, from: 'owner', to: 'lead', body: BODY, ts: NOW.toISOString(), tries: 0, leg: 'channel', thread: SEND_ID },
    ]);
    expect(existsSync(receiptPath(dir, SEND_ID))).toBe(false);
    expect(lastEntry(made)).toEqual({
      ts: NOW.toISOString(),
      from: 'owner',
      to: 'lead',
      from_team: teamIdOf(made.root),
      body: BODY,
      id: SEND_ID,
      thread: SEND_ID,
      outcome: 'sent (channel)',
      ms: 0,
      via: 'channel',
      // The admission rule rides on a first-leg delivery's line: `team trace` reads its staging there.
      rule: 'the owner',
      failed: [`typed: ${NO_PANE_MESSAGING}`],
    });
  });

  test('an overrun on the first timer spends the channel grace without repeating the poll', async () => {
    const made = channelWorld();
    const dir = listening(made);
    let elapsed = 0;
    let waits = 0;
    const host = senderHost(made, { typed: [], enters: [] }, false, {
      channelGraceMs: 2000, now: () => new Date(NOW.getTime() + elapsed),
    });
    host.native.wait = async () => {
      waits += 1;
      elapsed += 2010;
    };
    // A legacy drop is stored but its exit reports no live wake.
    expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(1);
    expect(waits).toBe(1);
    expect(lastEntry(made)).toMatchObject({ via: 'drop', ms: 2010 });
    expect(recordBody(join(dir, SEND_ID))).toBe(BODY);
  });

  test('an expired notice budget skips live routes and preserves the durable drop', async () => {
    const made = channelWorld();
    const dir = listening(made);
    const host = senderHost(made, { typed: [], enters: [] }, false, { noticeTimeLeft: () => 0 });
    host.native.wait = async () => { throw new Error('an expired notice must not wait'); };
    expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(1);
    expect(recordBody(join(dir, SEND_ID))).toBe(BODY);
    expect(lastEntry(made)).toMatchObject({ via: 'drop' });
    expect(lastEntry(made).failed).toContain('channel: the notice delivery deadline passed');
  });

  test('a deadline-bound notice stores a drop without waiting for its busy queue', async () => {
    const made = channelWorld();
    const dir = listening(made);
    const queue = queueBaseOf(dir)!;
    const lock = acquireLockAt(join(queue, 'lock'), queue);
    if (!('release' in lock)) throw new Error('test could not hold the queue');
    const host = senderHost(made, { typed: [], enters: [] }, false, { noticeTimeLeft: () => 0 });
    try {
      const started = performance.now();
      expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(1);
      expect(performance.now() - started).toBeLessThan(4000);
      expect(recordBody(join(dir, SEND_ID))).toBe(BODY);
      expect(lastEntry(made).via).toBe('drop');
    } finally {
      lock.release();
    }
  }, 10000);

  test('a deadline-bound notice defers trace steps when the event log is held', async () => {
    const made = channelWorld();
    const dir = listening(made);
    const store = { project: 'acme', root: made.root, home: made.home };
    const lock = join(storePath(store.project, store.root, store.home), 'locks', 'events');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, LOCK_FILE), `${String(process.pid)}\n`);
    const host = senderHost(made, { typed: [], enters: [] }, false, { noticeTimeLeft: () => 0 });
    const started = performance.now();
    expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(1);
    expect(performance.now() - started).toBeLessThan(4000);
    expect(recordBody(join(dir, SEND_ID))).toBe(BODY);
    expect(readdirSync(deferredStepsFolder(store)).length).toBeGreaterThan(0);
  }, 10000);

  test('a deadline-bound channel notice does not spend the remaining time on another live route', async () => {
    const made = channelWorld();
    declareSeat(made, 'lead', 'accept');
    const dir = listening(made);
    const host = senderHost(made, { typed: [], enters: [] }, false, {
      channelGraceMs: 0, noticeTimeLeft: () => 2000,
    });
    expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(1);
    expect(host.frames).toEqual([]);
    expect(recordBody(join(dir, SEND_ID))).toBe(BODY);
    expect(lastEntry(made).via).toBe('drop');
  });

  test('a deadline-bound notice to a live socket lead (without channel) delivers over socket and never escalates cannot be reached', async () => {
    const made = channelWorld();
    declareSeat(made, 'lead', 'accept');
    // No channel listener: lead's live route is socket (`chosen = ['socket', 'drop']`).
    const host = senderHost(made, { typed: [], enters: [] }, false, {
      noticeTimeLeft: () => 10_000,
    });
    const escalated: string[] = [];
    const T0 = NOW.getTime();
    const obs = (name: string, working: boolean): SeatObservation => ({
      name,
      seat: { cli: 'claude-code', model: 'Claude Opus', version: '5.5', display: name },
      rule: undefined,
      agent: undefined,
      herdr: true,
      screen: { kind: working ? 'working' : 'idle' } as Screen,
      cli: 'claude-code',
      vendor: 'anthropic',
      account: 'anthropic',
      quota: [],
      identity: 'same',
      launcher: false,
      continuity: 'other',
      running: true,
      recorded: 'ready',
      quiet: !working,
      working,
      prompt: false,
      lead: name === 'lead',
      parked: false,
      stopped: false,
      attention: null,
      dialogText: null,
      model: null,
      history: { lastWorking: undefined, idleSince: undefined },
      queued: false,
    }) as unknown as SeatObservation;
    const runAt = (at: number, working: boolean) => runSeatNotices({
      dir: join(made.root, '.agents'),
      root: made.root,
      session: 'acme',
      project: 'acme',
      lead: 'lead',
      observations: [obs('lead', false), obs('worker', working)],
      nativeWorking: new Set(),
      now: at,
      delayOf: () => 10_000,
      history: () => [],
      main: () => ({ root: '/main', session: 'm', seat: 'chief' }),
      send: async (target, body) => {
        if (target.seat === 'chief') {
          escalated.push(body);
          return { ok: true, text: '' };
        }
        const io = owner(made.root);
        const code = await runSend([target.seat, body], io, host);
        return { ok: code === 0, text: io.out + io.err };
      },
      log: () => {},
    });
    await runAt(T0, true);
    await runAt(T0 + 1_000, false);
    await runAt(T0 + 11_000, false);
    expect(escalated).toEqual([]);
    expect(host.frames).toHaveLength(1);
  });

  test('the sender looks for the push marker every CHANNEL_LOOK_MS, not on the server\'s names tick', async () => {
    const made = channelWorld();
    const dir = listening(made);
    const waited: number[] = [];
    const host = senderHost(made, { typed: [], enters: [] }, false, { channelGraceMs: 2_000 });
    host.native.wait = async (ms: number) => {
      waited.push(ms);
      // The server's push lands on the third look.
      if (waited.length === 3) {
        recordChannelPush(dir, pushMarker(made, SEND_ID));
        markChannelNotified(dir, SEND_ID);
      }
    };
    expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(0);
    expect(waited.slice(0, 3)).toEqual([CHANNEL_LOOK_MS, CHANNEL_LOOK_MS, CHANNEL_LOOK_MS]);
    expect(CHANNEL_LOOK_MS).toBeLessThanOrEqual(2);
  });

  test('a live channel walks ahead of a socket the team opted in to (comms roadmap, 2026-11-17)', async () => {
    // The seat declares `inbound: accept` and its launch accepts the frame, so the socket is
    // eligible; the channel still takes the send first and the socket is never dialed.
    const made = channelWorld();
    // The fixture's lead already declares `inbound: accept` in its team file.
    expect(readFileSync(join(made.dir, 'team.yaml'), 'utf8')).toContain('    inbound: accept\n');
    declareSeat(made, 'lead', 'accept');
    listening(made);
    const one: Watched = { typed: [], enters: [] };
    const host = senderHost(made, one, true, { channelGraceMs: 500 });
    const io = owner(made.root);

    const code = await runSend(['lead', TRIGGER], io, host);

    expect(io.err).toBe('');
    expect(code).toBe(0);
    expect(withoutSendId(io.out)).toBe(`team acme, session "acme"\nlead: notified, not yet read (channel, 0 ms)\n`);
    expect(host.frames).toEqual([]);
    expect(lastEntry(made).via).toBe('channel');
  });

  test('a channel walk names that leg in --json and the send schema accepts it', async () => {
    const made = channelWorld();
    listening(made);
    const one: Watched = { typed: [], enters: [] };
    const host = senderHost(made, one, true, { channelGraceMs: 500 });
    const io = owner(made.root);

    const code = await runSend(['lead', TRIGGER, '--json'], io, host);

    expect(code).toBe(0);
    const doc = assertMatchesOutputSchema<{ delivery?: { leg: string; state: string; reason?: string }[] }>(io.out, SEND_OUTPUT_SCHEMA);
    expect(doc.delivery?.some((entry) => entry.leg === 'channel')).toBe(true);
  });

  test('a push then its ack is one delivery: the marker settles delivered (read) and the watch types nothing', async () => {
    const made = channelWorld();
    const dir = listening(made);
    const one: Watched = { typed: [], enters: [] };
    const host = senderHost(made, one, true, { channelGraceMs: 500 });
    expect(await runSend(['lead', TRIGGER], owner(made.root), host)).toBe(0);

    ack(made, dir, SEND_ID, NOW);
    const receipt = JSON.parse(readFileSync(receiptPath(dir, SEND_ID), 'utf8')) as SignedReceipt;
    expect(receipt.payload).toMatchObject({ kind: 'receipt', status: 'read', id: SEND_ID, to: 'lead', read_by: 'channel' });
    const key = messageKeyState(made.home);
    if (key.kind !== 'key') throw new Error('the fixture home holds no message key');
    expect(verifyReceipt(receipt, key.key)).toBe(true);

    // No pane is needed to promote: the signed receipt is the whole proof.
    const box = pane(claudeBox(''));
    const said: string[] = [];
    const scene = sceneOf(made, box, NOW, said, { live: { running: true, agents: [], workspaces: [], screens: {} } });
    expect(promoteInboxDrops(scene)).toEqual(new Set([`lead\n${SEND_ID}`]));
    expect(readPending(dir)).toEqual([]);
    expect(said).toEqual([`lead: a channel send from owner was read (receipt)`]);
    // The one history line the ack adds, after the send's own.
    expect(entries(made)).toHaveLength(2);
    expect(entries(made)[1]).toEqual({
      ts: NOW.toISOString(),
      from: 'owner',
      to: 'lead',
      body: BODY,
      id: SEND_ID,
      outcome: 'delivered (read)',
      via: 'channel',
    });

    // A later watch pass has nothing to ring: the acknowledged record is never redelivered.
    const watch = sceneOf(made, box, new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1), said);
    await retryHeldDrops(watch);
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(said).toEqual([`lead: a channel send from owner was read (receipt)`]);
  });
});

describe('the channel redelivery', () => {
  test('no pane messaging, the watch types nothing and the bus inbox keeps it; was: a push with no ack waits out the window, then one typed redelivery ends it for good', async () => {
    const made = channelWorld();
    const dir = seedChannel(made, REDELIVER_ID, BODY);
    const box = pane(claudeBox(''));
    const said: string[] = [];
    const early = sceneOf(made, box, new Date(NOW.getTime() + CHANNEL_CONFIRM_MS - 1_000), said);

    // Before the window ends the push still belongs to the seat's own client: nothing is typed.
    await retryHeldDrops(early);
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([
      { id: REDELIVER_ID, from: 'owner', to: 'lead', body: BODY, ts: NOW.toISOString(), tries: 0, leg: 'channel', thread: REDELIVER_ID },
    ]);
    expect(entries(made)).toEqual([]);

    const due = new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1);
    const scene = sceneOf(made, box, due, said);
    await retryHeldDrops(scene);
    // The redelivery is recorded once, and it types nothing: no socket wake is configured and
    // the retry never writes into a pane. The marker carries the reason and there is no history
    // line — the send is neither confirmed nor given up on.
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([
      {
        id: REDELIVER_ID,
        from: 'owner',
        to: 'lead',
        body: BODY,
        ts: NOW.toISOString(),
        tries: 0,
        leg: 'channel',
        thread: REDELIVER_ID,
        redelivered: CHANNEL_UNCONFIRMED,
      },
    ]);
    expect(entries(made)).toEqual([]);
    expect(said).toEqual([]);

    // The one redelivery is spent: a later pass types nothing, even though the send was never
    // confirmed as read.
    const later = sceneOf(made, box, new Date(due.getTime() + CHANNEL_CONFIRM_MS), said);
    await retryHeldDrops(later);
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
  });

  test('a redelivery the box cannot take stays marked once, and a later ack settles it without typing', async () => {
    const made = channelWorld();
    const dir = seedChannel(made, ACK_LATE_ID, BODY);
    const box = pane(claudeBox('a draft only its author can send'));
    const said: string[] = [];
    const due = new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1);

    await retryHeldDrops(sceneOf(made, box, due, said));
    // The draft holds the box: no keystroke, and the marker records the one attempt made.
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([
      {
        id: ACK_LATE_ID,
        from: 'owner',
        to: 'lead',
        body: BODY,
        ts: NOW.toISOString(),
        tries: 0,
        leg: 'channel',
        thread: ACK_LATE_ID,
        redelivered: CHANNEL_UNCONFIRMED,
      },
    ]);
    expect(entries(made)).toEqual([]);

    // The ack arrives after the redelivery: the marker is settled as the read it is, with the
    // redelivery noted on the line, and nothing is typed for the acknowledged message.
    ack(made, dir, ACK_LATE_ID, due);
    const scene = sceneOf(made, box, due, said);
    expect(promoteInboxDrops(scene)).toEqual(new Set([`lead\n${ACK_LATE_ID}`]));
    expect(readPending(dir)).toEqual([]);
    expect(entries(made)).toEqual([
      {
        ts: due.toISOString(),
        from: 'owner',
        to: 'lead',
        body: BODY,
        id: ACK_LATE_ID,
        outcome: 'delivered (read)',
        via: 'channel',
        failed: [CHANNEL_UNCONFIRMED_REASON],
      },
    ]);
    expect(said).toEqual([`lead: a channel send from owner was read (receipt)`]);

    // And a later pass still types nothing: the acknowledged record is never touched again.
    await retryHeldDrops(sceneOf(made, box, new Date(due.getTime() + CHANNEL_CONFIRM_MS), said));
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
  });

  test('the socket redelivery holds the push name first, so a stale channel server cannot push it too', async () => {
    const made = channelWorld();
    staleListening(made);
    const dir = seedChannel(made, SOCKET_ID, BODY);
    const box = pane(claudeBox(''));
    const said: string[] = [];
    const due = new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1);
    // The socket leg reads the push name as it is handed the drop: the reservation must already
    // be there, before any wake, or a later tick of the stale server would find the id free.
    let heldAtSocket: boolean | undefined;
    const scene = sceneOf(made, box, due, said, {
      socketRedeliver: async (dropDir, drop) => {
        heldAtSocket = channelPushHeld(dropDir, drop.id);
        return { ok: true };
      },
    });

    await retryHeldDrops(scene);

    expect(heldAtSocket).toBe(true);
    const marker = JSON.parse(readFileSync(channelPushPath(dir, SOCKET_ID), 'utf8')) as Record<string, unknown>;
    expect(marker).toMatchObject({ v: 1, kind: CHANNEL_HELD_RECEIPT, id: SOCKET_ID });
    // The held marker is not a push: the socket delivery is the one wake that happened.
    expect(channelPushed(dir, SOCKET_ID)).toBe(false);
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([]);
    expect(said).toEqual([`lead: a channel send from owner was redelivered on the socket`]);
  });

  test('an install that changes at the socket wake finds the push name already held', async () => {
    const made = channelWorld();
    // Nothing serves this seat when the pass starts, and a legacy channel listener appears inside
    // the socket leg. A reservation made after judging the listener would see nothing to judge
    // and leave the name free; the retry reserves before the leg instead, so the listener that
    // appears mid-wake still finds the id held.
    const dir = seedChannel(made, SOCKET_ID, BODY);
    const box = pane(claudeBox(''));
    const said: string[] = [];
    const due = new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1);
    let heldWhenChanged: boolean | undefined;
    const scene = sceneOf(made, box, due, said, {
      socketRedeliver: async (dropDir, drop) => {
        staleListening(made);
        heldWhenChanged = channelPushHeld(dropDir, drop.id);
        return { ok: true };
      },
    });

    await retryHeldDrops(scene);

    expect(heldWhenChanged).toBe(true);
    expect(channelPushed(dir, SOCKET_ID)).toBe(false);
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([]);
    expect(said).toEqual([`lead: a channel send from owner was redelivered on the socket`]);
  });

  test('a live channel listener the launch no longer names holds the push name before the socket wake', async () => {
    // The team file no longer names the channel, but the listener started with the flag is still
    // running and can still push. The socket leg must find the name held before it wakes.
    const made = world(null, [], {});
    cleanup = made.cleanup;
    staleListening(made);
    const dir = seedChannel(made, SOCKET_ID, BODY);
    const box = pane(claudeBox(''));
    const said: string[] = [];
    const due = new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1);
    let heldAtSocket: boolean | undefined;
    const scene = sceneOf(made, box, due, said, {
      socketRedeliver: async (dropDir, drop) => {
        heldAtSocket = channelPushHeld(dropDir, drop.id);
        return { ok: true };
      },
    });

    await retryHeldDrops(scene);

    expect(heldAtSocket).toBe(true);
    const marker = JSON.parse(readFileSync(channelPushPath(dir, SOCKET_ID), 'utf8')) as Record<string, unknown>;
    expect(marker).toMatchObject({ v: 1, kind: CHANNEL_HELD_RECEIPT, id: SOCKET_ID });
    expect(channelPushed(dir, SOCKET_ID)).toBe(false);
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([]);
    expect(said).toEqual([`lead: a channel send from owner was redelivered on the socket`]);
  });

  test('no pane messaging, the watch types nothing and the bus inbox keeps it; was: a socket that will not take the frame falls to the typed trigger, with the reason said', async () => {
    const made = channelWorld();
    const dir = seedChannel(made, SOCKET_ID, BODY);
    const box = pane(claudeBox(''));
    const said: string[] = [];
    const due = new Date(NOW.getTime() + CHANNEL_CONFIRM_MS + 1);
    const scene = sceneOf(made, box, due, said, {
      socketRedeliver: async () => ({ ok: false, reason: 'the receiving seat does not declare crossSessionInbound accept' }),
    });

    await retryHeldDrops(scene);

    // The socket's refusal is the one word the watch gives, and the fallback types nothing:
    // the box is untouched, the marker keeps the reason the channel is unconfirmed, and no
    // history line claims either delivery or a retry.
    expect(box.typed).toEqual([]);
    expect(box.enters).toBe(0);
    expect(readPending(dir)).toEqual([
      {
        id: SOCKET_ID,
        from: 'owner',
        to: 'lead',
        body: BODY,
        ts: NOW.toISOString(),
        tries: 0,
        leg: 'channel',
        thread: SOCKET_ID,
        redelivered: CHANNEL_UNCONFIRMED,
      },
    ]);
    expect(entries(made)).toEqual([]);
    expect(said).toEqual([
      'lead: a channel send from owner was not confirmed; the socket was not taken (the receiving seat does not declare crossSessionInbound accept); the message waits in the bus inbox',
    ]);
  });
});

/** The team file with an entity, and the entity's own lobby in its trust list: a team that names
 *  an entity starts in `<home>/.config/team/lobbies/<slug>`, and that is the lobby the file must
 *  trust. */
function declareEntity(made: World, entity: string): void {
  const path = join(made.dir, 'team.yaml');
  const lobby = resolveLobby(made.home, { entity });
  mkdirSync(lobby, { recursive: true });
  const text = readFileSync(path, 'utf8').replace(lobbyDir(made.home), lobby);
  writeFileSync(path, `${text}entity: ${entity}\n`);
}

/** The receiving seat's own settings declaration, and the socket its pane exposes. The file
 *  predates the socket: the session was started after the launcher declared the policy. */
function declareSeat(made: World, seat: string, policy: string): void {
  const path = cliHookSettingsPath(made.dir, SESSION, seat);
  if (path === null) throw new Error(`the fixture declares no settings path for ${seat}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ crossSessionInbound: policy }));
  writeFileSync(join(made.sockets, '222.sock'), '');
  const settingsAt = Date.now() - 60_000;
  utimesSync(path, new Date(settingsAt), new Date(settingsAt));
}
