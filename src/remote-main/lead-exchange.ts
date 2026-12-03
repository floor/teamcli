import { deliverLeadMessage } from './lead-delivery.ts';
import { LEAD_EXCHANGE_BATCH, type LeadReceiver } from './lead.ts';
import { ackLeadMessages, waitingLeadMessages } from './outbox.ts';
import type { PlacedMain, RemoteMainRun } from './route.ts';
import type { SendHost } from '../commands/send.ts';
import type { Io } from '../io.ts';

export type LeadLink = {
  /** The signed main transport identity, which authenticates SSH export and ack. */
  ownerRoute: PlacedMain;
  target: string;
  peerMachine: string;
  peerPin: string;
  localPin: string;
};
export type LeadRemoteRun = (...args: Parameters<RemoteMainRun>) => ReturnType<RemoteMainRun> | Promise<ReturnType<RemoteMainRun>>;

/** One independently scheduled exchange over the Mac's existing SSH connection. A refused
 * import is left pending. Neither side acknowledges a message merely for reading it. */
export async function exchangeLeadMessages(input: { link: LeadLink; run: LeadRemoteRun; io: Io; host: SendHost }): Promise<{
  pushed: number; pulled: number; error: string | null;
}> {
  const { link, run, io, host } = input;
  const { entity, machine, seat, team } = link.ownerRoute;
  const args = ['--entity', entity, '--as', `${seat}@${team}`, '--from-machine', machine, '--lead'];
  const outgoing: LeadReceiver = { entity, pin: link.localPin, fromMachine: machine, localMachine: link.peerMachine };
  const incoming: LeadReceiver = { entity, pin: link.peerPin, fromMachine: link.peerMachine, localMachine: machine };
  const result = { pushed: 0, pulled: 0, error: null as string | null };
  const read = await run(link.target, ['export', ...args], '');
  if (!read.ok || read.code !== 0) return { ...result, error: 'the peer lead outbox could not be read' };
  let doc: { entity?: unknown; machine?: unknown; format?: unknown; messages?: unknown };
  try { doc = JSON.parse(read.stdout) as typeof doc; } catch { return { ...result, error: 'the peer lead export is invalid' }; }
  if (doc === null || doc.format !== 1 || doc.entity !== entity || doc.machine !== link.peerMachine
    || !Array.isArray(doc.messages) || doc.messages.length > LEAD_EXCHANGE_BATCH) {
    return { ...result, error: 'the peer lead export is for a different route or is invalid' };
  }
  const taken: string[] = [];
  for (const packet of doc.messages) {
    const written = await deliverLeadMessage({ packet, route: incoming, io, host });
    if (!written.ok) { result.error = written.why; continue; }
    if (!written.existing) result.pulled += 1;
    taken.push(written.remoteId);
  }
  if (taken.length > 0) {
    const ack = await run(link.target, ['ack', ...taken, ...args], '');
    if (!ack.ok || ack.code !== 0) result.error = 'the peer could not acknowledge the imported lead messages';
  }
  for (const packet of waitingLeadMessages(host.home, outgoing).slice(0, LEAD_EXCHANGE_BATCH)) {
    const p = packet.payload;
    const push = await run(link.target, ['send', `${p.to.seat}@${p.to.team}`, ...args, '--stdin'], JSON.stringify(packet));
    if (!push.ok) { result.error = 'the peer lead link went down; the message remains queued'; break; }
    if (push.code !== 0) { result.error = 'the peer refused a lead message; it remains queued'; continue; }
    let receipt: { format?: unknown; stored?: unknown; id?: unknown };
    try { receipt = JSON.parse(push.stdout) as typeof receipt; } catch { receipt = {}; }
    if (receipt === null || receipt.format !== 1 || receipt.stored !== true || receipt.id !== p.id) {
      result.error = 'the peer did not confirm the stored lead message';
      continue;
    }
    result.pushed += ackLeadMessages(host.home, outgoing, [p.id], host.now());
  }
  return result;
}
