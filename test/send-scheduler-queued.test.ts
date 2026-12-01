import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSend } from '../src/commands/send.ts';
import { SEND_OUTPUT_SCHEMA } from '../src/output/schema.ts';
import { activate, type FloorActor } from '../src/queue/floor.ts';
import { copyHistory, EXPOSURES, takeExactCopyNumber } from '../src/queue/handover.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { acquireSeatLock } from '../src/launch/seat-lock.ts';
import { recordStampAt } from '../src/send/record.ts';
import { assertMatchesOutputSchema } from './helpers/output.ts';
import { fake, owner, world, type World } from './send-native-fixtures.ts';

const ID = '7c1a0d0e-0000-4000-8000-0000000ad001';
const daemon: FloorActor = { kind: 'daemon', name: 'daemon', pid: 1, build: 'b', level: 3 };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });
function place(active = true) {
  const at = world(['drop']);
  cleanups.push(at.cleanup);
  if (active) expect(activate(at.root, { home: at.home, build: 'b', actors: () => [daemon] }).kind).toBe('activated');
  return at;
}
function host(at: World) { return fake(at, { agents: () => [], sendId: () => ID }); }
function folder(at: World, seat = 'helper') { return seatMailDirIn(at.dir, 'acme', seat, 'stamped'); }

test('an active Claude send is queued for delivery 1, with no failure wording or new copy', async () => {
  const at = place();
  const io = owner(at.root);
  const code = await runSend(['helper', 'one durable message'], io, host(at));
  expect(code).toBe(0);
  expect(io.out).toContain(`helper: queued: delivery 1 will follow (up to two automatic reoffers); do not resend (id ${ID})`);
  expect(io.err).toBe('');
  expect(io.out).not.toContain('not delivered');
  expect(recordStampAt(folder(at), ID)).toBe(true);
  expect(copyHistory(folder(at), ID)).toEqual({ copies: 0, lastMs: null });
});

test('JSON carries queued state and the next delivery number from existing copy history', async () => {
  const at = place();
  expect(takeExactCopyNumber(folder(at), ID, 'read', 4)).toBe(true);
  const io = owner(at.root);
  expect(await runSend(['helper', 'same record', '--json'], io, host(at))).toBe(0);
  const doc = assertMatchesOutputSchema<{ status: string; next_delivery: number; ids: { sent: string } }>(io.out, SEND_OUTPUT_SCHEMA);
  expect(doc.status).toBe('queued');
  expect(doc.next_delivery).toBe(5);
  expect(doc.ids.sent).toBe(ID);
  expect(copyHistory(folder(at), ID)).toMatchObject({ copies: 4 });
  expect(io.err).toBe('');
});

test('a busy Claude record uses the same queued acceptance', async () => {
  const at = place();
  const lock = acquireSeatLock(at.dir, 'acme', 'helper');
  if (!('release' in lock)) throw new Error('fixture lock unavailable');
  try {
    const io = owner(at.root);
    expect(await runSend(['helper', 'one queued message'], io, host(at))).toBe(0);
    expect(io.out).toContain('queued: delivery 1 will follow (up to two automatic reoffers); do not resend');
    expect(io.err).toBe('');
  } finally { lock.release(); }
});

test('a dark root retains the exact not-delivered line and exit', async () => {
  const at = place(false);
  const io = owner(at.root);
  expect(await runSend(['helper', 'legacy delivery'], io, host(at))).toBe(1);
  expect(io.err).toBe(`team send: helper: not delivered: no live route; kept in helper's inbox (id ${ID})\n`);
  expect(io.out).not.toContain('queued:');
});

test('an active non-Claude record without a route stays not delivered, including JSON', async () => {
  const at = place();
  const io = owner(at.root);
  expect(await runSend(['native', 'no route', '--json'], io, host(at))).toBe(1);
  const doc = JSON.parse(io.out);
  expect(doc.error.id).toBe('send.not-delivered');
  expect(doc.error.message).toBe(`native: not delivered: no live route; kept in native's inbox (id ${ID})`);
  expect(doc.next_delivery).toBeUndefined();
});

test('an unreadable copy history cannot promise a next delivery number', async () => {
  const at = place();
  const path = join(folder(at), EXPOSURES);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, ID), 'not a history folder');
  const io = owner(at.root);
  expect(await runSend(['helper', 'unknown history'], io, host(at))).toBe(1);
  expect(io.err).toContain('the delivery history folder could not be made durable');
  expect(io.out).not.toContain('queued:');
});

test('store none on an active root cannot be accepted as scheduled', async () => {
  const at = place();
  const io = owner(at.root);
  expect(await runSend(['helper', 'not durable'], io, { ...host(at), store: 'none' })).toBe(1);
  expect(io.err).toContain('messaging.store is none and no route the order names carries the body itself');
  expect(io.out).not.toContain('queued:');
});
