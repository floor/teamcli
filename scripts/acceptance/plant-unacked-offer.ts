// Acceptance fixture (scripts/acceptance/lead-everyday.sh, point 4): one channel probe for a Claude
// seat, recorded as already pushed to its live listener and then read without the offer token, as
// a seat reached only by the typed pointer leaves it. The push is never acknowledged on the
// channel: the unanswered offer a dead channel leaves. Prints the probe's id only.
//
//   bun scripts/acceptance/plant-unacked-offer.ts <root> <session> <seat>
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { listenerKeyOf, newOfferToken } from '../../src/comms/offer.ts';
import { inboxLive } from '../../src/mcp/inbox.ts';
import { markChannelNotified } from '../../src/mcp/channel.ts';
import { CHANNEL_PROBE_BODY, CHANNEL_PROBE_FROM, CHANNEL_PROBE_RULE, probeSubject } from '../../src/queue/channel-probe.ts';
import { takeCopyNumber } from '../../src/queue/handover.ts';
import { seatMailDirs } from '../../src/queue/mail-tree.ts';
import { publishRecordRead } from '../../src/send/read-receipt.ts';
import { messageKeyState } from '../../src/store/keys.ts';
import { signRecord, withDeliveryStamp, writeRecord, type RecordPayload } from '../../src/send/record.ts';

const [rootArg, session, seat] = process.argv.slice(2);
if (rootArg === undefined || session === undefined || seat === undefined) {
  console.log('usage: plant-unacked-offer.ts <root> <session> <seat>');
  process.exit(2);
}
const fail = (why: string): never => {
  console.log(`not planted: ${why}`);
  process.exit(1);
};
const root = realpathSync(rootArg);
const home = process.env.HOME;
if (home === undefined) fail('no HOME');
const { legacy: dropDir, stamped: stampedDir } = seatMailDirs(root, session, seat);
const live = inboxLive(dropDir, root, session, seat);
if (!live.live || live.listener.channel !== true) fail('the seat has no live channel listener');
const listenerKey = listenerKeyOf(live.live ? live.listener : (undefined as never));
const id = randomUUID();
const payload: RecordPayload = withDeliveryStamp({
  kind: 'message', id, to: seat, to_id: null, root, session, at: new Date().toISOString(),
  body: CHANNEL_PROBE_BODY, from: CHANNEL_PROBE_FROM, from_id: null, rule: CHANNEL_PROBE_RULE, thread: id,
  subject: probeSubject(listenerKey),
});
const signed = signRecord(payload, home!);
if (takeCopyNumber(stampedDir, id, 'channel', Date.now(), { token: newOfferToken(), listener: listenerKey }) === null) fail('no copy number');
if (!markChannelNotified(stampedDir, id)) fail('the push could not be marked');
const written = writeRecord(dropDir, signed);
if (!written.ok) fail(`the record was not written: ${written.reason}`);
const key = messageKeyState(home!);
if (key.kind !== 'key') fail('no message key');
const read = publishRecordRead({ dropDir, id, to: seat, root, session, home: home!, key: key.kind === 'key' ? key.key : (undefined as never), at: new Date().toISOString(), readBy: 'ack' });
if (read.kind !== 'published') fail(`the read was not published: ${read.kind}`);
console.log(id);
