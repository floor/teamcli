import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as send from '../src/commands/send.ts';
import { runStatus } from '../src/commands/status.ts';
import { ensureStateDirectory, readStateFile, writeStateFile } from '../src/file-write.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { setHerdrRun } from '../src/herdr.ts';
import { wakeableWhileIdle } from '../src/launch/delivery-class.ts';
import { listenerPath, pidAlive, writeListener, type InboxListener } from '../src/mcp/inbox.ts';
import { floorState } from '../src/queue/floor.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { claudeAdapterRoot } from '../src/queue/resend.ts';
import { RUNTIME_FROM, RUNTIME_RULE } from '../src/send/endpoint-notice.ts';
import { readRecord, verifyRecord } from '../src/send/record.ts';
import { updateState } from '../src/state.ts';
import { seatWakeReadingOf, wakeCell, type SeatWake } from '../src/status/wake.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { cleanups, dropOf, keyOf, pass, place, SEAT, SESSION, FIRST, SECOND, THIRD, type Place } from './channel-liveness-fixtures.ts';
import { testIo } from './helpers.ts';
import { fake, world, type World } from './send-native-fixtures.ts';

const LAUNCH = 'claude --dangerously-load-development-channels server:team-inbox';
const HINT = 'so its channel server reconnects';
const PENDING = '11111111-2222-4333-8444-555555555555';
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MUTATING = new Set(['send-keys', 'kill', 'close', 'paste', 'type', 'write', 'start', 'delete', 'rename', 'signal', 'run']);

beforeEach(() => {
  setHerdrRun((args) => {
    if (args.some((arg) => MUTATING.has(arg))) throw new Error('a live terminal host was called');
    if (args.includes('list')) return { sessions: [] };
    return [];
  });
});

afterEach(() => {
  setHerdrRun(null);
  for (const clean of cleanups.splice(0)) clean();
});

type WakeJson = {
  class?: string;
  wakeable?: boolean;
  delivery?: string;
  missing_listener?: boolean;
  walk?: string[];
};

type StatusRow = { name: string; seat_wake?: WakeJson };

type SendDoc = {
  status?: string;
  action_summary?: string;
  message?: string;
  id?: string;
  delivery?: { leg: string; state: string }[];
};

type RouteClass = {
  code: number;
  status: string | null;
  held: boolean;
  hint: boolean;
  refused: boolean;
  grantInvalid: boolean;
  frames: number;
  legs: string;
};

function fixture(): {
  at: Place;
  now: Date;
  input: {
    dir: string; root: string; home: string; session: string; seat: string;
    team: ReturnType<typeof teamOf>; now: () => Date; inspectWalk: true;
  };
  reading: (seat?: string) => ReturnType<typeof seatWakeReadingOf>;
  remove: () => void;
} {
  const at = place();
  updateState(at.dir, (state) => {
    const seat = state.sessions[SESSION]?.seats[SEAT];
    if (seat === undefined) throw new Error('fixture seat is missing');
    Object.assign(seat, { channel_launch: true, launch_line: LAUNCH });
  });
  const team = teamOf(at);
  expect(team.orchestrator).toBe('lead');
  const now = new Date();
  const input = {
    dir: at.dir, root: at.root, home: at.home, session: SESSION, seat: SEAT, team,
    now: () => now, inspectWalk: true as const,
  };
  const reading = (seat = SEAT) => {
    const declared = team.seats.find((one) => one.name === seat);
    if (declared === undefined) throw new Error('fixture seat is missing');
    return seatWakeReadingOf({
      ...input,
      seat,
      now,
      declared,
      state: seat === SEAT ? { launch_line: LAUNCH } : {},
    });
  };
  return { at, now, input, reading, remove: () => unlinkSync(listenerPath(dropOf(at))) };
}

function teamOf(at: { root: string; home: string }) {
  const loaded = loadTeamFile(at.root, { home: at.home });
  if (!loaded.ok) throw new Error('fixture team cannot be read');
  return loaded.team;
}

function markPath(root: string, seat = SEAT): string {
  return join(root, '.agents', 'channel-listener-health', SESSION, `${seat}.json`);
}

function heldMark(root: string, seat = SEAT): { id?: string; notified?: boolean } {
  const text = readStateFile(markPath(root, seat), 4096, root);
  if (text === null || text.trim() === '') return {};
  return JSON.parse(text) as { id?: string; notified?: boolean };
}

function plantPending(root: string, id: string): void {
  const path = markPath(root);
  ensureStateDirectory(join(root, '.agents', 'channel-listener-health', SESSION), root);
  writeStateFile(path, `${JSON.stringify({ id, notified: false })}\n`, { root });
}

function signedLossNotices(root: string, home: string): { id: string; body: string }[] {
  const folder = seatDropDir(root, SESSION, 'lead');
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const key = keyOf(home);
  const found: { id: string; body: string }[] = [];
  for (const name of names) {
    if (!ID.test(name)) continue;
    const read = readRecord(join(folder, name), name);
    if (!read.ok || read.record === null) continue;
    if (!verifyRecord(read.record, key)) continue;
    const payload = read.record.payload;
    if (!payload.body.includes('no listener')) continue;
    if (payload.from !== RUNTIME_FROM || payload.to !== 'lead' || payload.rule !== RUNTIME_RULE) continue;
    found.push({ id: payload.id, body: payload.body });
  }
  return found;
}

async function watch(at: Place, now: Date): Promise<string[]> {
  const scene = pass(at, now, []);
  const lines: string[] = [];
  const rung = new Set(scene.team.seats.map((seat) => seat.name));
  await wakeUnreadDrops(
    { ...scene, say: (text: string) => { if (text.includes('no listener')) lines.push(text); } },
    { unreadAfter: 600, rung, keysHeld: true },
  );
  return lines;
}

async function statusOf(at: Place, now: Date): Promise<{ text: string; rows: StatusRow[] }> {
  const scene = pass(at, now, []);
  const sources = {
    home: at.home,
    now: () => now,
    live: () => scene.live,
    branch: () => 'main',
    standing: () => ({ kind: 'none' as const }),
  };
  const text = testIo(at.root, { kind: 'owner' });
  await runStatus(['--file', join(at.dir, 'team.yaml')], text, sources);
  const json = testIo(at.root, { kind: 'owner' });
  await runStatus(['--file', join(at.dir, 'team.yaml'), '--json'], json, sources);
  const parsed = JSON.parse(json.out) as { rows: StatusRow[] };
  return { text: text.out, rows: parsed.rows };
}

function rowOf(rows: StatusRow[], name: string): StatusRow {
  const row = rows.find((one) => one.name === name);
  if (row === undefined) throw new Error(`status has no ${name} row`);
  return row;
}

async function sendTo(at: World, seat: string, now: Date, id: string): Promise<{ code: number; doc: SendDoc; frames: string[]; raw: string }> {
  const io = testIo(at.root, { kind: 'owner' });
  const host = fake(at, { sendId: () => id, channelGraceMs: 0, now: () => now });
  const code = await send.runSend([seat, 'hello', '--json'], io, host);
  const raw = io.out.trim() !== '' ? io.out : io.err;
  return { code, doc: JSON.parse(raw) as SendDoc, frames: host.frames, raw };
}

function routeClass(sent: { code: number; doc: SendDoc; frames: string[]; raw: string }): RouteClass {
  const summary = sent.doc.action_summary ?? sent.doc.message ?? '';
  return {
    code: sent.code,
    status: sent.doc.status ?? null,
    held: summary.includes('held, not woken: no live route'),
    hint: summary.includes(HINT),
    refused: summary.includes('refused'),
    grantInvalid: sent.raw.includes('grant-invalid'),
    frames: sent.frames.length,
    legs: (sent.doc.delivery ?? []).map((entry) => `${entry.leg}:${entry.state}`).join(','),
  };
}

function unchangedWake(wake: SeatWake, words: string): void {
  expect(wake.missing_listener).not.toBe(true);
  expect(wake.delivery).toBeUndefined();
  expect(words).not.toContain('no listener');
  expect(wake.wakeable).toBe(wakeableWhileIdle(wake.class));
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const pid = child.pid;
  if (pid === undefined || pid <= 1 || pidAlive(pid)) throw new Error('no dead pid for a stale listener');
  return pid;
}

function staleListener(at: Place): InboxListener {
  return { ...at.listener, pid: deadPid() };
}

test('a live listener keeps the old wake cell and the channel then drop walk', async () => {
  const w = fixture();
  const legs = send.permittedEventLegs(w.input);
  const reading = w.reading();
  expect(legs.walk).toEqual(['channel', 'drop']);
  expect(legs.missingListener).not.toBe(true);
  expect(wakeCell(reading.wake)).toBe('push (inbox)');
  expect(reading.wake.wakeable).toBe(true);
  expect(reading.wake.delivery).toBeUndefined();
  expect(reading.words).not.toContain('no listener');
  const status = await statusOf(w.at, w.now);
  const row = rowOf(status.rows, SEAT);
  expect(status.text).toContain('push (inbox)');
  expect(status.text).not.toContain(`restart ${SEAT}`);
  expect(row.seat_wake).toMatchObject({ walk: ['channel', 'drop'], wakeable: true });
  expect(row.seat_wake?.delivery).toBeUndefined();
  expect(row.seat_wake?.missing_listener).not.toBe(true);
});

test('a missing listener is drop only in status and JSON, one signed notice, and the sender hint', async () => {
  const w = fixture();
  w.remove();
  plantPending(w.at.root, PENDING);
  const legs = send.permittedEventLegs(w.input);
  const reading = w.reading();
  expect(legs.walk).toEqual(['drop']);
  expect(legs.missingListener).toBe(true);
  expect(wakeCell(reading.wake)).toContain('drop only: no listener');
  expect(reading.wake.wakeable).toBe(false);
  expect(reading.words).toContain(`restart ${SEAT}`);
  const status = await statusOf(w.at, w.now);
  const row = rowOf(status.rows, SEAT);
  expect(status.text).toContain('drop only: no listener');
  expect(status.text).toContain(`restart ${SEAT}`);
  expect(row.seat_wake).toMatchObject({
    missing_listener: true,
    delivery: 'drop only: no listener',
    walk: ['drop'],
    wakeable: false,
  });
  const first = await watch(w.at, w.now);
  const second = await watch(w.at, w.now);
  const notices = signedLossNotices(w.at.root, w.at.home);
  expect(first).toHaveLength(1);
  expect(first[0]).toContain(`restart ${SEAT}`);
  expect(second).toHaveLength(0);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.id).toBe(PENDING);
  expect(heldMark(w.at.root)).toEqual({ id: PENDING, notified: true });
  const sent = await sendTo(w.at, SEAT, w.now, THIRD);
  const route = routeClass(sent);
  expect(route).toMatchObject({ code: 0, status: 'queued', held: true, hint: true, refused: false, grantInvalid: false, frames: 0 });
  expect(sent.doc.action_summary).toContain('held, not woken: no live route');
  expect(sent.doc.action_summary).toContain(`restart ${SEAT}`);
  expect(notices).toHaveLength(1);
});

test('a serving listener ends the episode and the next loss writes a second notice', async () => {
  const w = fixture();
  w.remove();
  plantPending(w.at.root, PENDING);
  await watch(w.at, w.now);
  expect(signedLossNotices(w.at.root, w.at.home).map((notice) => notice.id)).toEqual([PENDING]);
  expect(writeListener(dropOf(w.at), w.at.listener)).toBe(true);
  expect(await watch(w.at, w.now)).toHaveLength(0);
  expect(heldMark(w.at.root)).toEqual({});
  expect(signedLossNotices(w.at.root, w.at.home)).toHaveLength(1);
  w.remove();
  const again = await watch(w.at, w.now);
  const quiet = await watch(w.at, w.now);
  const notices = signedLossNotices(w.at.root, w.at.home);
  expect(again).toHaveLength(1);
  expect(quiet).toHaveLength(0);
  expect(notices).toHaveLength(2);
  const ids = notices.map((notice) => notice.id);
  expect(ids).toContain(PENDING);
  expect(new Set(ids).size).toBe(2);
  const fresh = ids.find((id) => id !== PENDING);
  expect(heldMark(w.at.root).id).toBe(fresh);
  expect(heldMark(w.at.root).notified).toBe(true);
});

test('a non-Claude seat and a dark root keep the old wake words and omit the reconnect hint', async () => {
  const live = fixture();
  const nativeLegs = send.permittedEventLegs({ ...live.input, seat: 'native' });
  const native = live.reading('native');
  expect(nativeLegs.adapterRoot).not.toBe(true);
  expect(nativeLegs.missingListener).not.toBe(true);
  unchangedWake(native.wake, native.words);
  const nativeStatus = rowOf((await statusOf(live.at, live.now)).rows, 'native');
  expect(nativeStatus.seat_wake?.missing_listener).not.toBe(true);
  expect(nativeStatus.seat_wake?.delivery).toBeUndefined();
  expect(nativeStatus.seat_wake?.wakeable).toBe(wakeableWhileIdle(native.wake.class));
  const nativeSent = await sendTo(live.at, 'native', live.now, FIRST);
  expect(nativeSent.raw).not.toContain(HINT);
  expect(nativeSent.raw).not.toContain('grant-invalid');
  if ((nativeSent.doc.action_summary ?? nativeSent.doc.message ?? '').includes('no live route')) {
    expect(nativeSent.raw).not.toContain(HINT);
  }

  const dark = world(null);
  cleanups.push(dark.cleanup);
  expect(floorState(dark.root, dark.home).kind).toBe('dark');
  expect(claudeAdapterRoot('claude-code', dark.root, dark.home)).toBe(false);
  writeFileSync(join(dark.dir, 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: { [SESSION]: { seats: { [SEAT]: { stage: 'ready', pane: 'pane-helper', channel_launch: true, launch_line: LAUNCH } }, worktrees: {} } },
  })}\n`);
  const team = teamOf(dark);
  const now = new Date();
  const declared = team.seats.find((seat) => seat.name === SEAT);
  if (declared === undefined) throw new Error('fixture seat is missing');
  const input = {
    dir: dark.dir, root: dark.root, home: dark.home, session: SESSION, seat: SEAT, team,
    now: () => now, inspectWalk: true as const,
  };
  const legs = send.permittedEventLegs(input);
  const reading = seatWakeReadingOf({ ...input, now, declared, state: { launch_line: LAUNCH } });
  expect(legs.adapterRoot).not.toBe(true);
  expect(legs.missingListener).not.toBe(true);
  unchangedWake(reading.wake, reading.words);
  const sources = {
    home: dark.home,
    now: () => now,
    live: () => ({ running: true, agents: [], workspaces: [], screens: {} }),
    branch: () => 'main',
    standing: () => ({ kind: 'none' as const }),
  };
  const text = testIo(dark.root, { kind: 'owner' });
  await runStatus(['--file', join(dark.dir, 'team.yaml')], text, sources);
  expect(text.out).not.toContain('no listener');
  expect(text.out).not.toContain(HINT);
  const darkSent = await sendTo(dark, SEAT, now, SECOND);
  expect(darkSent.raw).not.toContain(HINT);
  expect(darkSent.raw).not.toContain('grant-invalid');
});

test('a listener file whose process is gone matches an absent listener, and admission stays the held route', async () => {
  const absent = fixture();
  absent.remove();
  const absentSent = await sendTo(absent.at, SEAT, absent.now, THIRD);
  const absentRoute = routeClass(absentSent);
  expect(absentRoute).toMatchObject({ code: 0, status: 'queued', held: true, hint: true, refused: false, grantInvalid: false, frames: 0 });

  const stale = fixture();
  const listener = staleListener(stale.at);
  expect(writeListener(dropOf(stale.at), listener)).toBe(true);
  expect(pidAlive(listener.pid)).toBe(false);
  const legs = send.permittedEventLegs(stale.input);
  const reading = stale.reading();
  expect(legs.walk).toEqual(['drop']);
  expect(legs.missingListener).toBe(true);
  expect(reading.wake).toMatchObject({
    missing_listener: true,
    delivery: 'drop only: no listener',
    walk: ['drop'],
    wakeable: false,
  });
  const status = await statusOf(stale.at, stale.now);
  expect(rowOf(status.rows, SEAT).seat_wake).toMatchObject({
    missing_listener: true,
    delivery: 'drop only: no listener',
    walk: ['drop'],
    wakeable: false,
  });
  expect(status.text).toContain(`restart ${SEAT}`);
  const staleSent = await sendTo(stale.at, SEAT, stale.now, THIRD);
  expect(routeClass(staleSent)).toEqual(absentRoute);
  expect(staleSent.frames).toEqual([]);
  expect(absentSent.frames).toEqual([]);
});
