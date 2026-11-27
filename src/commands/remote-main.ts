// `team remote-main`: the entity's main orchestrator of another machine (FLO-1665).
//
// On a machine that runs some of an entity's teams while the entity's main orchestrator runs on
// another machine (a server, with the orchestrator on the Mac):
//
//   allow   the owner's signed word that `<seat>@<team>` on machine `<name>` is the entity's main
//           orchestrator here: `--request` records the owner card (carried with `team approvals
//           export/sign/answer` where the owner seat is pinned), `--approval <id>` writes the
//           record once the owner answered. No other way writes it.
//   show    the record and whether it verifies now. Reading only.
//   revoke  moves the record aside; it admits nothing from then on. Refused to a seat.
//
// And the verbs the orchestrator's own machine calls over ssh, each admitted by
// `admitRemoteMain` (src/remote-main/admit.ts) — the record verifies, the call arrived over ssh
// with no terminal host or agent between, and it names the record's entity, seat and machine:
//
//   send    one message to a declared seat of a team of the entity on this machine, through the
//           ordinary send (same admission tables' place, same delivery walk, receipts and lines);
//   reply   one answer to a message the main orchestrator outbox carried from a seat here;
//   export  the main orchestrator outbox of the entity, signed, and the entity's teams here;
//   ack     marks outbox messages the other machine wrote into the orchestrator's mailbox.
import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { readArgs } from '../args.ts';
import { callerOf, describeCaller } from '../caller.ts';
import { alarmPublicKeyPem } from '../alarms/outbox.ts';
import { ownerRequestDoor } from '../client/owner-action-step.ts';
import { systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import type { Command, Io } from '../io.ts';
import { cleanedIo } from '../io.ts';
import { plainLine } from '../launch/plain.ts';
import { hasJsonFlag, refuse, writeJson } from '../output/index.ts';
import { findTeams, readTeams } from '../registry/teams.ts';
import { admitRemoteMain } from '../remote-main/admit.ts';
import { ackMainMessages, isSignedMainMessage, mainOutboxDir, verifyMainMessage, waitingMainMessages } from '../remote-main/outbox.ts';
import { createPublicKey } from 'node:crypto';
import { allowWords, answeredRequestOf, claimProblem, remoteMainDir, revokeRemoteMainRecord, splitSeatAddress, verifyRemoteMain, writeRemoteMainRecord, type RemoteMainClaim } from '../remote-main/record.ts';
import { join } from 'node:path';
import type { SendHost } from './send.ts';

export const USAGE = `Usage: team remote-main allow --entity <entity> --seat <address> --from-machine <name> --request [--reason <text>] [--json]
       team remote-main allow --entity <entity> --seat <address> --from-machine <name> --approval <request-id> [--json]
       team remote-main show --entity <entity> [--json]
       team remote-main revoke --entity <entity> [--json]
       team remote-main send <address> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--subject <text>] [--json]
       team remote-main reply <id> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--json]
       team remote-main export --entity <entity> --as <address> --from-machine <name> [--json]
       team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> [--json]

An <address> is <seat>@<team>.
The entity's main orchestrator of another machine. allow records the owner's signed word that
<seat>@<team> on machine <name> is the entity's main orchestrator here (--request asks the owner,
--approval <id> writes the record once answered); show reads it; revoke moves it aside.

send, reply, export and ack are what the orchestrator's own machine runs over ssh. Each is
admitted only when the record verifies against this machine's owner key, the call arrived over
ssh with no terminal host or agent between, and it names the record's entity, seat and machine.

Exits 0 when done, 1 when refused, 2 when the invocation is wrong; send and reply exit as the
send they run.
`;

export type RemoteMainSources = {
  home?: string;
  now?: () => Date;
  ownerSeatStore?: OwnerSeatKeyStore;
  /** The send host the remote send runs on. Absent: the real one. */
  sendHost?: SendHost;
};

export const remoteMain: Command = (argv, io) => runRemoteMain(argv, io);
export default remoteMain;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

export async function runRemoteMain(argv: string[], rawIo: Io, sources: RemoteMainSources = {}): Promise<number> {
  return runRemoteMainNow(argv, rawIo, sources);
}

/** The command, run in this turn for every verb but send and reply, whose send it awaits: the
 *  alarm pull's own tests call export and ack through it with no event loop between. */
export function runRemoteMainNow(argv: string[], rawIo: Io, sources: RemoteMainSources = {}): number | Promise<number> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['entity', 'seat', 'from-machine', 'as', 'approval', 'reason', 'subject'], ['json', 'request', 'stdin']);
  if (args.error) return invocation(io, json, args.error);
  const verb = args.rest[0];
  const words = args.rest.slice(1);
  const home = sources.home ?? homedir();
  const now = sources.now ?? (() => new Date());
  const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore();
  const entity = args.values.entity;
  if (verb === undefined) return invocation(io, json, 'a verb is required: allow, show, revoke, send, reply, export or ack');
  if (entity === undefined) return invocation(io, json, `${verb} needs --entity <entity>`);

  if (verb === 'allow') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const seat = args.values.seat === undefined ? null : splitSeatAddress(args.values.seat);
    const fromMachine = args.values['from-machine'];
    if (seat === null || fromMachine === undefined) return invocation(io, json, 'allow needs --seat <seat>@<team> and --from-machine <name>');
    const claim: RemoteMainClaim = { entity, seat: seat.seat, team: seat.team, fromMachine };
    const shape = claimProblem(claim);
    if (shape !== null) return invocation(io, json, shape);
    const request = args.flags.has('request');
    const approval = args.values.approval;
    if (!request && approval === undefined) {
      refuse(io, json, 'remote-main', { id: 'remote-main.refused', message: "only the owner's signed answer allows a main orchestrator of another machine: run this with --request, then with --approval <id> once the owner answered", repair: null });
      // exit: remote-main.refused
      return 1;
    }
    // The request binds the folder the records live in, the entity and exactly the claim's words.
    try { mkdirSync(remoteMainDir(home), { recursive: true, mode: 0o700 }); } catch { /* the door refuses an unreadable folder */ }
    const door = (dry: boolean) => ownerRequestDoor(
      'remote-main', 'team-remote-main', argv,
      { request, approval, dry, json, ...(args.values.reason === undefined ? {} : { reason: args.values.reason }) },
      io, { home, now, ownerSeatStore: store },
      { root: remoteMainDir(home), team: entity, head: null, words: allowWords(claim) },
    );
    const first = door(true);
    if (first.kind === 'requested') {
      // exit: remote-main.approval-requested
      return 0;
    }
    if (first.kind !== 'admitted') {
      // exit: remote-main.approval-refused
      return 1;
    }
    const answered = answeredRequestOf(home, approval!);
    if ('why' in answered) {
      refuse(io, json, 'remote-main', { id: 'remote-main.approval-refused', message: `${answered.why}; nothing was written`, repair: null });
      // exit: remote-main.approval-refused
      return 1;
    }
    if (door(false).kind !== 'admitted') {
      // exit: remote-main.approval-refused
      return 1;
    }
    const written = writeRemoteMainRecord(home, claim, answered.request, answered.answer, now());
    if (!written.ok) {
      refuse(io, json, 'remote-main', { id: 'remote-main.refused', message: written.why, repair: null });
      // exit: remote-main.refused
      return 1;
    }
    const verified = verifyRemoteMain(home, entity, store, now());
    if (!verified.ok) {
      refuse(io, json, 'remote-main', { id: 'remote-main.refused', message: `the record was written and does not verify: ${verified.why}`, repair: null });
      // exit: remote-main.refused
      return 1;
    }
    if (json) writeJson(io, 'team.remote-main.allow', { format: 1, entity, seat: `${claim.seat}@${claim.team}`, from_machine: claim.fromMachine, request_id: verified.requestId, signer: verified.signer, record: written.path });
    else io.stdout(`team remote-main: ${claim.seat}@${claim.team} on ${claim.fromMachine} is the main orchestrator of entity ${entity} on this machine, signed by ${verified.signer} (request ${verified.requestId})\n`);
    // exit: remote-main.allowed
    return 0;
  }

  if (verb === 'show') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const verified = verifyRemoteMain(home, entity, store, now());
    if (json) {
      writeJson(io, 'team.remote-main.show', verified.ok
        ? { format: 1, entity, allowed: true, seat: `${verified.claim.seat}@${verified.claim.team}`, from_machine: verified.claim.fromMachine, request_id: verified.requestId, signer: verified.signer }
        : { format: 1, entity, allowed: false, why: verified.why });
    } else if (verified.ok) {
      io.stdout(`entity ${entity}: main orchestrator ${verified.claim.seat}@${verified.claim.team} on ${verified.claim.fromMachine}, signed by ${verified.signer} (request ${verified.requestId}); admitted over ssh only, so keep this account's own key out of its authorized_keys\n`);
    } else {
      io.stdout(`entity ${entity}: ${verified.why}\n`);
    }
    // exit: remote-main.show
    return 0;
  }

  if (verb === 'revoke') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const caller = callerOf(rawIo);
    if (caller.kind === 'seat' || caller.kind === 'pane') {
      refuse(io, json, 'remote-main', { id: 'remote-main.refused', message: `a seat does not revoke the entity's main orchestrator; this call is ${describeCaller(caller)}`, repair: null });
      // exit: remote-main.refused
      return 1;
    }
    const revoked = revokeRemoteMainRecord(home, entity, now());
    if (!revoked.ok) {
      refuse(io, json, 'remote-main', { id: 'remote-main.refused', message: revoked.why, repair: null });
      // exit: remote-main.refused
      return 1;
    }
    if (json) writeJson(io, 'team.remote-main.revoke', { format: 1, entity, kept: revoked.kept });
    else io.stdout(`team remote-main: the main orchestrator of entity ${entity} is no longer admitted here; the record is kept at ${revoked.kept}\n`);
    // exit: remote-main.revoked
    return 0;
  }

  if (verb !== 'send' && verb !== 'reply' && verb !== 'export' && verb !== 'ack') return invocation(io, json, `unknown verb "${plainLine(verb)}"`);
  const as = args.values.as === undefined ? null : splitSeatAddress(args.values.as);
  const fromMachine = args.values['from-machine'];
  if (as === null || fromMachine === undefined) return invocation(io, json, `${verb} needs --as <seat>@<team> and --from-machine <name>`);
  const ask = { entity, as, fromMachine };

  if (verb === 'export') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    // No record is no main orchestrator here: an empty export, so the other machine's pull is quiet.
    const record = verifyRemoteMain(home, entity, store, now());
    if (!record.ok && record.missing === true) {
      writeJson(io, 'team.remote-main.export', { format: 1, machine: hostname(), entity, allowed: false, teams: [], messages: [] });
      // exit: remote-main.export
      return 0;
    }
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    let key: string;
    try {
      key = alarmPublicKeyPem(home);
    } catch {
      return refused(io, json, "this machine's message key cannot be read");
    }
    writeJson(io, 'team.remote-main.export', { format: 1, machine: hostname(), entity, allowed: true, public_key: key, teams: entityTeams(home, entity), messages: waitingMainMessages(home, entity) });
    // exit: remote-main.export
    return 0;
  }

  if (verb === 'ack') {
    if (words.length === 0) return invocation(io, json, 'at least one message id is required');
    const bad = words.find((id) => !ID.test(id));
    if (bad !== undefined) return invocation(io, json, `"${plainLine(bad)}" is not a message id`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const acked = ackMainMessages(home, entity, words, now());
    if (json) writeJson(io, 'team.remote-main.ack', { format: 1, acked });
    else io.stdout(`${String(acked)} acknowledged\n`);
    // exit: remote-main.ack
    return 0;
  }

  // send and reply: the body is the line's words, or standard input with --stdin.
  const head = words[0];
  if (head === undefined) return invocation(io, json, verb === 'send' ? 'a <seat>@<team> address is required' : 'an outbox message id is required');
  const inline = words.slice(1);
  if (args.flags.has('stdin') && inline.length > 0) return invocation(io, json, 'a message and --stdin cannot both be given');
  let body: string;
  try {
    body = args.flags.has('stdin') ? (rawIo.stdin?.() ?? readFileSync(0, 'utf8')) : inline.join(' ');
  } catch {
    return invocation(io, json, 'standard input cannot be read');
  }
  if (body.trim() === '') return invocation(io, json, 'a message is required');
  const admitted = admitRemoteMain(rawIo, home, ask, store, now());
  if (!admitted.ok) return refused(io, json, admitted.why);

  let spec: string;
  let subject = args.values.subject;
  if (verb === 'reply') {
    if (!ID.test(head)) return invocation(io, json, `"${plainLine(head)}" is not a message id`);
    const answered = outboxMessage(home, entity, head);
    if (answered === null) return refused(io, json, `no message ${head} of entity ${entity} is in this machine's main orchestrator outbox; nothing was sent`);
    spec = `${answered.seat}@${answered.project}`;
    body = `(reply to your message ${head})\n${body}`;
    if (subject === undefined && answered.subject !== undefined) subject = `re: ${answered.subject}`;
  } else {
    spec = head;
  }
  const address = splitSeatAddress(spec);
  if (address === null) return invocation(io, json, `"${plainLine(spec)}" is not a <seat>@<team> address`);
  const found = (() => { try { return findTeams(home, address.team); } catch { return []; } })();
  const mine = found.filter((team) => team.entity === entity);
  if (mine.length !== 1) {
    return refused(io, json, mine.length === 0
      ? `${spec}: no team "${address.team}" of entity ${entity} is registered on this machine; nothing was sent`
      : `${spec}: "${address.team}" names more than one team of entity ${entity} here; nothing was sent`);
  }
  const team = mine[0]!;
  return runRemoteSend(rawIo, sources, home, { entity, claim: admitted.claim, recheck: () => admitRemoteMain(rawIo, home, ask, store, now()) }, team.root,
    [address.seat, body, ...(subject === undefined ? [] : ['--subject', subject]), ...(json ? ['--json'] : [])]);
}

/** The ordinary send, run in the receiving team's own folder as a reminder's is: the loaded file
 *  is that team's, and the caller is the remote main orchestrator principal, never this process's
 *  placement. Its admission is asked again before every transport. */
async function runRemoteSend(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  who: { entity: string; claim: RemoteMainClaim; recheck: () => { ok: true } | { ok: false; why: string } },
  root: string,
  sendArgv: string[],
): Promise<number> {
  const { realHost, runSend } = await import('./send.ts');
  const base = sources.sendHost ?? realHost;
  const host: SendHost = {
    ...base,
    home,
    remoteMain: {
      entity: who.entity, seat: who.claim.seat, team: who.claim.team, machine: who.claim.fromMachine,
      recheck: () => {
        const again = who.recheck();
        return again.ok ? { ok: true } : { ok: false, why: again.why };
      },
    },
  };
  // exit: remote-main.sent
  return runSend(sendArgv, { ...rawIo, cwd: root }, host);
}

/** The names of this machine's teams of `entity`, for the other machine's routing. */
function entityTeams(home: string, entity: string): string[] {
  try {
    return [...new Set(Object.values(readTeams(home)).filter((team) => team.entity === entity).map((team) => team.project))].sort();
  } catch {
    return [];
  }
}

/** One outbox message of `entity`, taken or not, by its id. */
function outboxMessage(home: string, entity: string, id: string): { seat: string; project: string; subject?: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(mainOutboxDir(home), `${id}.json`), 'utf8')) as unknown;
    if (!isSignedMainMessage(parsed) || parsed.payload.id !== id || parsed.payload.entity !== entity) return null;
    // Only a message this machine signed is answered: one written beside the outbox by hand is not.
    if (!verifyMainMessage(parsed, createPublicKey(alarmPublicKeyPem(home)))) return null;
    return { seat: parsed.payload.seat, project: parsed.payload.project, ...(parsed.payload.subject === undefined ? {} : { subject: parsed.payload.subject }) };
  } catch {
    return null;
  }
}

function refused(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'remote-main', { id: 'remote-main.refused', message, repair: null });
  // exit: remote-main.refused
  return 1;
}

function invocation(io: Io, json: boolean, message: string): number {
  refuse(io, json, 'remote-main', { id: 'remote-main.invocation', message, repair: null, usage: USAGE });
  // exit: remote-main.invocation
  return 2;
}
