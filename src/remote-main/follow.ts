// Main messages share the alarm connection, but never borrow alarm-export admission. The
// source repeats the existing remote-main owner-record and SSH-ancestry checks for each read/ack.
import { alarmPublicKeyPem } from '../alarms/outbox.ts';
import { ALARM_LINE_BYTES, alarmAckIds } from '../alarms/protocol.ts';
import { systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { isEntityName } from '../file/sections/entity.ts';
import type { Io } from '../io.ts';
import { readTeams } from '../registry/teams.ts';
import { admitRemoteMain } from './admit.ts';
import { ackMainMessages, waitingMainMessages } from './outbox.ts';
import { splitUnqualifiedSeatAddress as splitSeatAddress, verifyRemoteMain } from './record.ts';

export type MainFollowSelector = { entity: string; as: string; fromMachine: string };
export function parseMainFollowSelectors(text: string): MainFollowSelector[] | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || Buffer.byteLength(text) > ALARM_LINE_BYTES) return null;
  try {
    const raw: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (!Array.isArray(raw)) return null;
    const entities = new Set<string>();
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'as,entity,fromMachine'
        || !isEntityName(item.entity) || typeof item.as !== 'string' || splitSeatAddress(item.as) === null
        || typeof item.fromMachine !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(item.fromMachine)
        || entities.has(item.entity)) return null;
      entities.add(item.entity);
    }
    return raw;
  } catch { return null; }
}

export function mainFollowSource(input: { home: string; io: Io; now: () => Date; selectors: readonly MainFollowSelector[]; store?: OwnerSeatKeyStore }) {
  const store = input.store ?? systemOwnerSeatKeyStore();
  const admit = (selector: MainFollowSelector) => admitRemoteMain(input.io, input.home,
    { entity: selector.entity, as: splitSeatAddress(selector.as)!, fromMachine: selector.fromMachine }, store, input.now());
  return {
    selectors: input.selectors,
    snapshot(selector: MainFollowSelector, ids?: readonly string[]) {
      // Exactly export's missing-record behavior, followed by the same admission and key read.
      const record = verifyRemoteMain(input.home, selector.entity, store, input.now());
      if (!record.ok && record.missing === true) return { allowed: false as const, teams: [], messages: [] };
      const admitted = admit(selector);
      if (!admitted.ok) throw new Error(admitted.why);
      const publicKey = alarmPublicKeyPem(input.home);
      const teams = [...new Set(Object.values(readTeams(input.home)).filter(team => team.entity === selector.entity).map(team => team.project))].sort();
      // Routing metadata only. The message hop never starts pane/status probes; read-only
      // status commands retain that responsibility and their original cache timestamps.
      return { allowed: true as const, public_key: publicKey, teams,
        messages: waitingMainMessages(input.home, selector.entity, ids) };
    },
    ack(entity: string, ids: unknown): number {
      const selector = input.selectors.find(one => one.entity === entity);
      if (!selector || !alarmAckIds(ids)) throw new Error('invalid main-outbox acknowledgement');
      const admitted = admit(selector);
      if (!admitted.ok) throw new Error(admitted.why);
      return ackMainMessages(input.home, entity, ids, input.now());
    },
  };
}
