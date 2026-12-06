// A channel is a route only while it has evidence of working. Pushes that go unanswered on a seat
// seen idle at an empty prompt withdraw it; a seat in a long turn is not judged; an acknowledged
// offer restores it; each loss is told once. Fixtures only: no live pane.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { listenerKeyOf, proveOffer } from '../src/comms/offer.ts';
import { markChannelNotified } from '../src/mcp/channel.ts';
import { writeListener, type InboxListener } from '../src/mcp/inbox.ts';
import { CHANNEL_IDLE_CONFIRM_MS, channelWithdrawal } from '../src/queue/channel-liveness.ts';
import { CHANNEL_PROBE_RULE, placeChannelProbe } from '../src/queue/channel-probe.ts';
import { takeCopyNumber } from '../src/queue/handover.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signRecord, stampedPayload, writeRecord, type RecordPayload } from '../src/send/record.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import type { StatusClimb } from '../src/watch/status-events.ts';
import { bindingOf, cleanups, dropOf, FIRST, lossNotices, observe, pass, place, pushedMessage, SEAT, SECOND, SESSION, stampedOf, THIRD, unproven } from './channel-liveness-fixtures.ts';

afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

describe('a dead channel on an idle seat', () => {
  test('two unanswered pushes on two idle readings withdraw it, and the proof says so', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    expect(unproven(at)).toBe('unproven since launch');
    const t = Date.now();
    expect((await observe(at, t)).kind).toBe('suspect');
    expect((await observe(at, t + CHANNEL_IDLE_CONFIRM_MS - 1)).kind).toBe('suspect');
    const step = await observe(at, t + CHANNEL_IDLE_CONFIRM_MS);
    expect(step).toMatchObject({ kind: 'withdrawn', told: false });
    expect(unproven(at, t + CHANNEL_IDLE_CONFIRM_MS)).toBe('channel withdrawn');
  });

  test('one unanswered ordinary push is not enough, one unanswered probe is', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    const t = Date.now();
    await observe(at, t);
    expect((await observe(at, t + CHANNEL_IDLE_CONFIRM_MS)).kind).toBe('suspect');

    const probed = place();
    const placed = placeChannelProbe({ home: probed.home, root: probed.root, session: SESSION, seat: SEAT, listenerKey: probed.key, now: new Date() });
    if (!placed.ok) throw new Error(placed.reason);
    expect(takeCopyNumber(stampedOf(probed), placed.id, 'channel', Date.now() - 1_000, { token: 'c'.repeat(32), listener: probed.key })).not.toBeNull();
    expect(markChannelNotified(stampedOf(probed), placed.id)).toBe(true);
    const u = Date.now();
    await observe(probed, u);
    expect((await observe(probed, u + CHANNEL_IDLE_CONFIRM_MS)).kind).toBe('withdrawn');
    expect(CHANNEL_PROBE_RULE).toContain('probe');
  });

  test('a push whose line never left is no evidence', async () => {
    const at = place();
    for (const [id, token] of [[FIRST, 'a'], [SECOND, 'b']] as const) {
      const payload: RecordPayload = { kind: 'message', id, to: SEAT, to_id: null, root: at.root, session: SESSION, at: new Date().toISOString(), body: 'x', from: 'lead', from_id: at.leadId, rule: 'the owner', thread: id };
      writeRecord(dropOf(at), signRecord(stampedPayload(payload, at.home), at.home));
      takeCopyNumber(stampedOf(at), id, 'channel', Date.now() - 1_000, { token: token.repeat(32), listener: at.key });
    }
    expect((await observe(at, Date.now())).kind).toBe('steady');
  });
});

describe('a busy seat', () => {
  test('a seat working at either reading is not condemned, however old the pushes', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32), 3_600_000);
    pushedMessage(at, SECOND, 'b'.repeat(32), 3_600_000);
    const t = Date.now();
    expect((await observe(at, t)).kind).toBe('suspect');
    expect((await observe(at, t + 30_000, false)).kind).toBe('steady');
    // The working reading cleared the first one: the window starts again.
    expect((await observe(at, t + 2 * CHANNEL_IDLE_CONFIRM_MS)).kind).toBe('suspect');
    expect(unproven(at, t + 2 * CHANNEL_IDLE_CONFIRM_MS)).toBe('unproven since launch');
  });

  test('a screen that is not an empty prompt (a dialog, a draft) condemns nothing', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    const t = Date.now();
    expect((await observe(at, t, true, false)).kind).toBe('steady');
    expect((await observe(at, t + CHANNEL_IDLE_CONFIRM_MS, true, false)).kind).toBe('steady');
  });
});

describe('recovery', () => {
  test('a proving ack restores the channel, for the send and for the proof', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    const t = Date.now();
    await observe(at, t);
    await observe(at, t + CHANNEL_IDLE_CONFIRM_MS);
    const later = t + CHANNEL_IDLE_CONFIRM_MS + 1_000;
    expect(channelWithdrawal(dropOf(at), at.key, () => [], later)).not.toBeNull();
    expect(proveOffer(dropOf(at), SECOND, 'b'.repeat(32), at.key, bindingOf(at), later)).not.toBeNull();
    expect(unproven(at, later)).not.toBe('channel withdrawn');
    expect((await observe(at, later + 1)).kind).toBe('restored');
    expect(channelWithdrawal(dropOf(at), at.key, () => [], later + 2)).toBeNull();
  });

  test('a new listener starts with no withdrawal', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    const t = Date.now();
    await observe(at, t);
    await observe(at, t + CHANNEL_IDLE_CONFIRM_MS);
    const next: InboxListener = { ...at.listener, ts: new Date(Date.now() + 5_000).toISOString() };
    expect(writeListener(dropOf(at), next)).toBe(true);
    expect(unproven(at, t + CHANNEL_IDLE_CONFIRM_MS + 1)).toBe('unproven since launch');
  });
});

describe('the notice', () => {
  test('a seat\'s loss is told to its lead once, and a second loss is told again', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32), 10_000);
    pushedMessage(at, SECOND, 'b'.repeat(32), 10_000);
    const t = Date.now();
    const scene = pass(at, new Date(t), []);
    const notices: string[] = [];
    // The watch checks channel liveness even when a seat was already rung this pass.
    // Skip unrelated wake retries while exercising the real notice writer every time.
    const rung = new Set(scene.team.seats.map((seat) => seat.name));
    const look = (ms: number) => wakeUnreadDrops({
      ...scene, now: new Date(ms),
      say: (text) => { if (text.includes('its channel is not proven')) notices.push(text); },
    }, { unreadAfter: 600, rung, keysHeld: true });

    await look(t);
    expect(lossNotices(at)).toHaveLength(0);
    await look(t + CHANNEL_IDLE_CONFIRM_MS);
    expect(lossNotices(at)).toHaveLength(1);
    await look(t + 2 * CHANNEL_IDLE_CONFIRM_MS);
    await look(t + 3 * CHANNEL_IDLE_CONFIRM_MS);
    expect(lossNotices(at)).toHaveLength(1);
    expect(notices).toHaveLength(1);

    const back = t + 3 * CHANNEL_IDLE_CONFIRM_MS + 1_000;
    expect(proveOffer(dropOf(at), SECOND, 'b'.repeat(32), at.key, bindingOf(at), back)).not.toBeNull();
    await look(back + 1);
    expect(unproven(at, back + 2)).not.toBe('channel withdrawn');

    const after = back + 10_000;
    const later = (id: string, token: string): void => {
      const payload: RecordPayload = { kind: 'message', id, to: SEAT, to_id: null, root: at.root, session: SESSION, at: new Date(after).toISOString(), body: 'again', from: 'lead', from_id: at.leadId, rule: 'the owner', thread: id };
      writeRecord(dropOf(at), signRecord(stampedPayload(payload, at.home), at.home));
      takeCopyNumber(stampedOf(at), id, 'channel', after, { token, listener: at.key });
      markChannelNotified(stampedOf(at), id);
    };
    later(THIRD, 'c'.repeat(32));
    later('5c1a0d0e-0000-4000-8000-0000000ad104', 'd'.repeat(32));
    // A record's arrival is its file time: move both past the last ack.
    for (const id of [THIRD, '5c1a0d0e-0000-4000-8000-0000000ad104']) utimesSync(join(stampedOf(at), id), new Date(after), new Date(after));
    await look(after + 1_000);
    await look(after + 1_000 + CHANNEL_IDLE_CONFIRM_MS);
    expect(lossNotices(at)).toHaveLength(2);
    expect(notices).toHaveLength(2);
  });

  test('a lead\'s loss climbs to the entity\'s main orchestrator, once', async () => {
    const at = place();
    const teamId = teamIdOf(at.root);
    upsertTeam(at.home, teamId, { project: 'acme', entity: 'floor', session: SESSION, root: at.root, roster: [{ agent: at.leadId, seat: 'lead', role: 'coordinator' }] });
    const mainRoot = join(at.root, '..', 'main');
    mkdirSync(join(mainRoot, '.agents'), { recursive: true });
    upsertTeam(at.home, teamIdOf(mainRoot), { project: 'floor', entity: 'floor', session: 'floor', root: mainRoot, roster: [{ agent: 'agt_main00000000', seat: 'chief', role: 'coordinator', leads: true }] });
    const leadDrop = seatMailDirIn(at.dir, SESSION, 'lead');
    mkdirSync(leadDrop, { recursive: true, mode: 0o700 });
    const listener: InboxListener = { v: 1, seat: 'lead', session: SESSION, root: at.root, cli: 'claude-code', pid: process.pid, ts: new Date().toISOString(), channel: true, level: 3 };
    expect(writeListener(leadDrop, listener)).toBe(true);
    const key = listenerKeyOf(listener);
    for (const [id, token] of [[FIRST, 'a'], [SECOND, 'b']] as const) {
      const payload: RecordPayload = { kind: 'message', id, to: 'lead', to_id: null, root: at.root, session: SESSION, at: new Date().toISOString(), body: 'x', from: SEAT, from_id: null, rule: 'the owner', thread: id };
      writeRecord(leadDrop, signRecord(stampedPayload(payload, at.home), at.home));
      takeCopyNumber(seatMailDirIn(at.dir, SESSION, 'lead', 'stamped'), id, 'channel', Date.now() - 5_000, { token: token.repeat(32), listener: key });
      markChannelNotified(seatMailDirIn(at.dir, SESSION, 'lead', 'stamped'), id);
    }
    const climbs: StatusClimb[] = [];
    const t = Date.now();
    for (const offset of [0, CHANNEL_IDLE_CONFIRM_MS, 2 * CHANNEL_IDLE_CONFIRM_MS]) {
      await wakeUnreadDrops(pass(at, new Date(t + offset), [], { seat: 'lead', climbs }), { unreadAfter: 600 });
    }
    const told = climbs.filter((one) => one.text.includes('its channel is not proven'));
    expect(told).toHaveLength(1);
    expect(told[0]!.target).toMatchObject({ seat: 'chief', session: 'floor' });
  });
});
