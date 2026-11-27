// The one admission of the entity's main orchestrator of another machine (FLO-1665). Every verb
// of `team remote-main` that acts for it (send, reply, export, ack) asks this, and admits only
// when ALL of these hold:
//
//   1. the caller is no seat, pane or internal principal of this machine;
//   2. the process descends from an sshd session, with no terminal host and no agent CLI between
//      it and that session (src/remote-main/ancestry.ts);
//   3. the owner-signed remote-main record for the named entity exists and verifies now against
//      this machine's owner key source (src/remote-main/record.ts);
//   4. the call names that record's seat, team and machine exactly.
//
// Anything else is refused with its reason, and nothing is written.
import { callerAncestors, callerOf, describeCaller } from '../caller.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import type { Io } from '../io.ts';
import { sshAncestry } from './ancestry.ts';
import { verifyRemoteMain, type RemoteMainClaim } from './record.ts';

export type RemoteMainAdmission = { ok: true; claim: RemoteMainClaim; requestId: string; signer: string } | { ok: false; why: string };

export type RemoteMainAsk = { entity: string; as?: { seat: string; team: string }; fromMachine?: string };

export function admitRemoteMain(io: Pick<Io, 'env' | 'stdinIsTTY' | 'caller' | 'callerSources'>, home: string, ask: RemoteMainAsk, store: OwnerSeatKeyStore, now: Date): RemoteMainAdmission {
  const caller = callerOf(io);
  if (caller.kind === 'seat' || caller.kind === 'pane' || caller.kind === 'watch' || caller.kind === 'daemon' || caller.kind === 'remote-main') {
    return { ok: false, why: `the main orchestrator of another machine is never a caller of this machine; this call is ${describeCaller(caller)}` };
  }
  const ancestry = sshAncestry(callerAncestors(io));
  if (!ancestry.ok) return { ok: false, why: `this call is not the entity's main orchestrator of another machine: ${ancestry.why}` };
  const verdict = verifyRemoteMain(home, ask.entity, store, now);
  if (!verdict.ok) return { ok: false, why: verdict.why };
  const claim = verdict.claim;
  if (ask.as !== undefined && (ask.as.seat !== claim.seat || ask.as.team !== claim.team)) {
    return { ok: false, why: `the record of entity ${claim.entity} names ${claim.seat}@${claim.team} as its main orchestrator, not ${ask.as.seat}@${ask.as.team}` };
  }
  if (ask.fromMachine !== undefined && ask.fromMachine !== claim.fromMachine) {
    return { ok: false, why: `the record of entity ${claim.entity} names machine ${claim.fromMachine}, not ${ask.fromMachine}` };
  }
  return { ok: true, claim, requestId: verdict.requestId, signer: verdict.signer };
}
