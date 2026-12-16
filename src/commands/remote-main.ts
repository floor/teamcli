// `team remote-main`: the entity's main orchestrator of another machine.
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
import { lstatSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { readArgs } from '../args.ts';
import { REMOTE_SEAT_NAME, remoteSeatArgv, remoteSeatValues } from '../config/remote-seat.ts';
import type { ConfigSources } from './config.ts';
import type { StatusSources } from './status.ts';
import { isOwnerReservedConfigPath } from '../config/edit.ts';
import { callerOf, describeCaller } from '../caller.ts';
import { alarmPublicKeyPem } from '../alarms/outbox.ts';
import { ownerRequestDoor } from '../client/owner-action-step.ts';
import { defaultMachineName } from '../client/owner-pin.ts';
import { systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import type { Command, Io } from '../io.ts';
import { cleanedIo } from '../io.ts';
import { plainLine } from '../launch/plain.ts';
import { hasJsonFlag, refuse, writeJson } from '../output/index.ts';
import { isLegacyTrust } from '../file/paths.ts';
import { PROJECT_NAME } from '../file/sections/in_project.ts';
import { readSendWorkKind } from '../policy/cycle-gate.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { claudeChannelSeat, planChannelPair, publishChannelPair, samePlace } from '../mcp/launch-config.ts';
import { excludeLocally } from '../mcp/local-exclude.ts';
import { get as getProject, projectIdOf } from '../registry/projects.ts';
import { findTeams, readTeams, setTeamProjectMembership, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { admitRemoteMain } from '../remote-main/admit.ts';
import { ackLeadMessages, ackMainMessages, isSignedMainMessage, mainOutboxDir, verifyMainMessage, waitingLeadMessages, waitingMainMessages } from '../remote-main/outbox.ts';
import { LEAD_EXCHANGE_BATCH, type LeadReceiver } from '../remote-main/lead.ts';
import { readLeadMachineConfig } from '../remote-main/lead-config.ts';
import { createPublicKey } from 'node:crypto';
import { allowWords, answeredRequestOf, claimProblem, remoteMainDir, revokeRemoteMainRecord, splitUnqualifiedSeatAddress as splitSeatAddress, verifyRemoteMain, writeRemoteMainRecord, type RemoteMainClaim } from '../remote-main/record.ts';
import { parseRemoteTeamStatusRow, REMOTE_DEFAULT_TIMEOUT_MS, type RemoteTeamStatus, type RemoteTeamStatusRow } from '../remote-main/route.ts';
import type { DaemonCommandSources } from './daemon.ts';
import type { SendHost } from './send.ts';

export const USAGE = `Usage: team remote-main allow --entity <entity> --seat <address> --from-machine <name> --request [--lead-key <sha256>] [--local-lead-key <sha256>] [--reason <text>] [--json]
       team remote-main allow --entity <entity> --seat <address> --from-machine <name> --approval <request-id> [--lead-key <sha256>] [--local-lead-key <sha256>] [--json]
       team remote-main show --entity <entity> [--json]
       team remote-main revoke --entity <entity> [--json]
       team remote-main send <address> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--subject <text>] [--dry-run] [--json]
       team remote-main reply <id> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--json]
       team remote-main export --entity <entity> --as <address> --from-machine <name> [--json]
       team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> [--json]
       team remote-main daemon-refresh --entity <entity> --as <address> --from-machine <name> [--dry-run] [--json]
       team remote-main policy-set --entity <entity> --as <address> --from-machine <name> --team <team> --name <cycle|codex-thread-isolation> --value <value> [--level <entity|project|team|seat>] [--seat <seat>] [--until <iso>] [--dry-run] [--json]
       team remote-main project-join --entity <entity> --as <address> --from-machine <name> --team <team> --project <project> [--dry-run] [--json]
       team remote-main seat-restart --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]
       team remote-main seat-swap --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> --preset <preset> [--vendor <v>] [--model <m>] [--version <v>] [--effort <e>] [--plain-launch] [--dry-run] [--json]
       team remote-main seat-config-set --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> --value <settings-json> [--dry-run] [--json]
       team remote-main team-status --entity <entity> --as <address> --from-machine <name> --team <team> [--json]
       team remote-main channel-setup --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]
       team remote-main team-init --entity <entity> --as <address> --from-machine <name> --root <path> [--project <project>] [--json]
       team remote-main team-add --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--preset <p>] [--recipe <r>] [--vendor <v>] [--model <m>] [--version <v>] [--role <r>] [--access <a>] [--effort <e>] [--like <l>] [--worktree <w>] [--until <u>] [--temporary] [--dry-run] [--json]
       team remote-main team-up --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--dry-run] [--json]
       team remote-main team-down --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--wait] [--dry-run] [--json]
       team remote-main team-pause --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--reason <text>] [--json]
       team remote-main team-resume --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--json]
       team remote-main seat-remove --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]
       team remote-main entity-config-set --entity <entity> --as <address> --from-machine <name> --key <worktrees|root> --value <folder> [--dry-run] [--json]
       team remote-main legacy-trust --entity <entity> --as <address> --from-machine <name> [--json]
       team remote-main send <address> --entity <entity> --as <address> --from-machine <name> --lead --stdin
       team remote-main export --entity <entity> --as <address> --from-machine <name> --lead
       team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> --lead
       team remote-main signer --source-uid <uid> --private-key <absolute-path>
       team remote-main signer-key --source-uid <uid> --private-key <absolute-path>

An <address> is <seat>@<team>.
The entity's main orchestrator of another machine. allow records the owner's signed word that
<seat>@<team> on machine <name> is the entity's main orchestrator here (--request asks the owner,
--approval <id> writes the record once answered); show reads it; revoke moves it aside.
The optional pair --lead-key and --local-lead-key binds the two host lead-signing keys.
Each value is the full SHA-256 of that public key's Ed25519 SPKI DER.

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
  /** This host's machine binding, overridden in the two-host fixture. */
  machine?: string;
  /** The daemon command sources used by `daemon-refresh`. Absent: the real ones. */
  daemon?: DaemonCommandSources;
  /** Injected for tests: runs `team restart` on the target team root for `seat-restart`. */
  restartRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Injected for tests: runs `team swap` on the target team root for `seat-swap`. */
  swapRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Runs the validated seat-config edit with its checked snapshot capability. */
  configRunner?: (argv: string[], io: Io, sources: ConfigSources) => Promise<number>;
  statusRunner?: (argv: string[], io: Io, overrides?: Partial<StatusSources>) => Promise<number>;
  /** Injected for tests: runs `team init` on the target root for `team-init`. */
  initRunner?: (argv: string[], io: Io, opts: { entity: string }) => Promise<number>;
  /** Injected for tests: runs `team add` on the target team root for `team-add`. */
  addRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Injected for tests: runs `team up` on the target team root for `team-up`. */
  upRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Injected for tests: runs `team down` on the target team root for `team-down`. */
  downRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Injected for tests: runs `team pause` on the target team root for `team-pause`. */
  pauseRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Injected for tests: runs `team resume` on the target team root for `team-resume`. */
  resumeRunner?: (argv: string[], io: Io) => Promise<number>;
  /** Injected for tests: runs `team remove` on the target team root for `seat-remove`. */
  removeRunner?: (argv: string[], io: Io) => Promise<number>;
};

export const remoteMain: Command = (argv, io) => runRemoteMain(argv, io);
export default remoteMain;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const MAX_LEAD_INPUT = 512 * 1024;
/** Leave headroom inside the export timeout so per-team status reads never starve outbox export. */
const EXPORT_STATUS_BUDGET_MS = Math.max(1_000, REMOTE_DEFAULT_TIMEOUT_MS - 15_000);

/** JSON escaping may expand the body. Bound bytes before parsing, including on an SSH pipe. */
function readLeadInput(io: Io): unknown {
  if (io.stdin !== undefined) {
    const text = io.stdin();
    if (Buffer.byteLength(text) > MAX_LEAD_INPUT) throw new Error('lead envelope exceeds its limit');
    return JSON.parse(text);
  }
  const data = Buffer.alloc(MAX_LEAD_INPUT + 1);
  let at = 0;
  while (at < data.length) {
    const n = readSync(0, data, at, data.length - at, null);
    if (n === 0) break;
    at += n;
  }
  if (at > MAX_LEAD_INPUT) throw new Error('lead envelope exceeds its limit');
  return JSON.parse(data.subarray(0, at).toString('utf8'));
}

async function receiveLead(rawIo: Io, io: Io, home: string, address: string, route: LeadReceiver, sendHost: SendHost | undefined): Promise<number> {
  let packet: unknown;
  try { packet = readLeadInput(rawIo); }
  catch { return refused(io, true, 'the lead envelope on stdin could not be read'); }
  const { verifyLeadEnvelope } = await import('../remote-main/lead.ts');
  const verified = verifyLeadEnvelope(packet, route);
  if (!verified.ok) return refused(io, true, verified.why);
  const { to } = verified.message.payload;
  if (address !== `${to.seat}@${to.team}`) return refused(io, true, 'the address differs from the signed lead envelope');
  const { realHost } = await import('./send.ts');
  const { deliverLeadMessage } = await import('../remote-main/lead-delivery.ts');
  const result = await deliverLeadMessage({ packet, route, io, host: { ...(sendHost ?? realHost), home } });
  if (!result.ok) return refused(io, true, result.why);
  io.stdout(`${JSON.stringify({ format: 1, stored: true, id: verified.message.payload.id })}\n`);
  // exit: remote-main.sent
  return 0;
}

export async function runRemoteMain(argv: string[], rawIo: Io, sources: RemoteMainSources = {}): Promise<number> {
  return runRemoteMainNow(argv, rawIo, sources);
}

/** The command, run in this turn for every verb but send and reply, whose send it awaits: the
 *  alarm pull's own tests call export and ack through it with no event loop between. */
export function runRemoteMainNow(argv: string[], rawIo: Io, sources: RemoteMainSources = {}): number | Promise<number> {
  const io = cleanedIo(rawIo);
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['entity', 'seat', 'from-machine', 'as', 'for', 'approval', 'reason', 'subject', 'lead-key', 'local-lead-key', 'source-uid', 'private-key', 'team', 'project', 'preset', 'vendor', 'model', 'version', 'effort', 'root', 'recipe', 'role', 'access', 'like', 'worktree', 'until', 'key', 'value', 'name', 'level'], ['json', 'request', 'stdin', 'lead', 'dry-run', 'temporary', 'wait', 'plain-launch']);
  if (args.error) return invocation(io, json, args.error);
  const verb = args.rest[0];
  const words = args.rest.slice(1);
  const home = sources.home ?? homedir();
  const now = sources.now ?? (() => new Date());
  const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore();
  const entity = args.values.entity;
  if (verb === undefined) return invocation(io, json, 'a verb is required: allow, show, revoke, send, reply, export or ack');
  if (verb === 'signer' || verb === 'signer-key') {
    const uid = args.values['source-uid'];
    const key = args.values['private-key'];
    if (words.length !== 0 || Object.keys(args.values).length !== 2 || args.flags.size !== 0
      || uid === undefined || !/^[1-9][0-9]{0,8}$/.test(uid) || key === undefined) {
      return invocation(io, json, `${verb} needs only --source-uid and --private-key`);
    }
    return verb === 'signer' ? serveLeadSigner(io, Number(uid), key) : prepareSignerKey(io, Number(uid), key);
  }
  if (args.values['source-uid'] !== undefined || args.values['private-key'] !== undefined) {
    return invocation(io, json, 'signer settings are accepted only by signer and signer-key');
  }
  if (entity === undefined) return invocation(io, json, `${verb} needs --entity <entity>`);
  const leadKey = args.values['lead-key'];
  const localLeadKey = args.values['local-lead-key'];
  const leadTransport = args.flags.has('lead');
  if (leadTransport && verb !== 'send' && verb !== 'export' && verb !== 'ack') {
    return invocation(io, json, '--lead is accepted only by send, export or ack');
  }
  if (verb !== 'allow' && (leadKey !== undefined || localLeadKey !== undefined)) {
    return invocation(io, json, 'lead key fingerprints are accepted only by allow');
  }

  if (verb === 'allow') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const seat = args.values.seat === undefined ? null : splitSeatAddress(args.values.seat);
    const fromMachine = args.values['from-machine'];
    if (seat === null || fromMachine === undefined) return invocation(io, json, 'allow needs --seat <seat>@<team> and --from-machine <name>');
    if ((leadKey === undefined) !== (localLeadKey === undefined)) {
      return invocation(io, json, 'allow needs both --lead-key and --local-lead-key for lead transport');
    }
    const claim: RemoteMainClaim = {
      entity, seat: seat.seat, team: seat.team, fromMachine,
      ...(leadKey === undefined || localLeadKey === undefined ? {} : { leadKeys: { from: leadKey, local: localLeadKey } }),
    };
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

  const isAdminVerb = verb === 'daemon-refresh' || verb === 'project-join' || verb === 'seat-restart' || verb === 'seat-swap' || verb === 'seat-config-set' || verb === 'seat-remove' || verb === 'channel-setup' || verb === 'team-init' || verb === 'team-add' || verb === 'team-up' || verb === 'team-down' || verb === 'team-pause' || verb === 'team-resume' || verb === 'team-status' || verb === 'entity-config-set' || verb === 'policy-set' || verb === 'legacy-trust';
  if (verb !== 'send' && verb !== 'reply' && verb !== 'export' && verb !== 'ack' && !isAdminVerb) return invocation(io, json, `unknown verb "${plainLine(verb)}"`);
  if (isAdminVerb && (args.flags.has('request') || args.values.approval !== undefined || (args.values.reason !== undefined && verb !== 'team-pause'))) {
    return invocation(io, json, `--request, --approval and --reason are owner-only and not accepted by ${verb}`);
  }
  if (args.flags.has('dry-run') && verb !== 'send' && verb !== 'daemon-refresh' && verb !== 'project-join' && verb !== 'seat-restart' && verb !== 'seat-swap' && verb !== 'seat-config-set' && verb !== 'seat-remove' && verb !== 'channel-setup' && verb !== 'team-add' && verb !== 'team-up' && verb !== 'team-down' && verb !== 'entity-config-set' && verb !== 'policy-set') {
    return invocation(io, json, `--dry-run is not accepted by ${verb}`);
  }
  if (args.flags.has('plain-launch') && verb !== 'seat-swap') return invocation(io, json, '--plain-launch is accepted only by seat-swap');
  if (args.flags.has('wait') && verb !== 'team-down') {
    return invocation(io, json, `--wait is accepted only by team-down`);
  }
  if (args.values.team !== undefined && verb !== 'project-join' && verb !== 'seat-restart' && verb !== 'seat-swap' && verb !== 'seat-config-set' && verb !== 'seat-remove' && verb !== 'channel-setup' && verb !== 'team-add' && verb !== 'team-up' && verb !== 'team-down' && verb !== 'team-pause' && verb !== 'team-resume' && verb !== 'team-status' && verb !== 'policy-set') {
    return invocation(io, json, `--team is not accepted by ${verb}`);
  }
  if (args.values.project !== undefined && verb !== 'project-join' && verb !== 'team-init') return invocation(io, json, '--project is accepted only by project-join or team-init');
  if (args.values.root !== undefined && verb !== 'team-init') return invocation(io, json, '--root is accepted only by team-init');
  if ((args.values.key !== undefined || args.values.value !== undefined) && verb !== 'entity-config-set' && !(verb === 'seat-config-set' && args.values.key === undefined) && !(verb === 'policy-set' && args.values.key === undefined)) {
    return invocation(io, json, '--key and --value are accepted only by entity-config-set');
  }
  if (args.values.seat !== undefined && verb !== 'seat-restart' && verb !== 'seat-swap' && verb !== 'seat-config-set' && verb !== 'seat-remove' && verb !== 'channel-setup' && verb !== 'team-add' && verb !== 'team-up' && verb !== 'team-down' && verb !== 'team-pause' && verb !== 'team-resume' && verb !== 'policy-set') {
    return invocation(io, json, `--seat is not accepted by ${verb}`);
  }
  if ((args.values.preset !== undefined || args.values.vendor !== undefined || args.values.model !== undefined || args.values.version !== undefined || args.values.effort !== undefined) && verb !== 'seat-swap' && verb !== 'team-add') {
    return invocation(io, json, '--preset, --vendor, --model, --version and --effort are accepted only by seat-swap or team-add');
  }
  if ((args.values.recipe !== undefined || args.values.role !== undefined || args.values.access !== undefined || args.values.like !== undefined || args.values.worktree !== undefined || args.flags.has('temporary')) && verb !== 'team-add') {
    return invocation(io, json, '--recipe, --role, --access, --like, --worktree, --until and --temporary are accepted only by team-add');
  }
  if (args.values.until !== undefined && verb !== 'team-add' && verb !== 'policy-set') return invocation(io, json, '--until is accepted only by team-add or policy-set');
  if ((args.values.name !== undefined || args.values.level !== undefined) && verb !== 'policy-set') return invocation(io, json, '--name and --level are accepted only by policy-set');
  if (leadTransport && isAdminVerb) return invocation(io, json, `--lead is not accepted by ${verb}`);
  const as = args.values.as === undefined ? null : splitSeatAddress(args.values.as);
  const fromMachine = args.values['from-machine'];
  if (as === null || fromMachine === undefined) return invocation(io, json, `${verb} needs --as <seat>@<team> and --from-machine <name>`);
  const forOrigin = args.values.for === undefined ? null : splitSeatAddress(args.values.for);
  if (args.values.for !== undefined && forOrigin === null) {
    return invocation(io, json, `--for needs <seat>@<team>`);
  }
  if (forOrigin !== null && (leadTransport || (verb !== 'send' && verb !== 'reply' && verb !== 'team-down' && verb !== 'team-up'))) {
    return invocation(io, json, '--for is accepted only by send, reply, team-down or team-up');
  }
  const ask = { entity, as, fromMachine };
  if (leadTransport) {
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const keys = admitted.claim.leadKeys;
    if (keys === undefined) return refused(io, json, 'the owner route has no pinned host keys for lead traffic');
    const uid = process.getuid?.();
    const configured = uid === undefined ? null : readLeadMachineConfig(uid);
    if (sources.machine === undefined && (configured?.home !== home || configured.incoming.entity !== entity
      || configured.incoming.fromMachine !== fromMachine || configured.incoming.pin !== keys.from
      || configured.outgoing.pin !== keys.local)) {
      return refused(io, json, 'the host lead route differs from the signed owner route');
    }
    const machine = sources.machine ?? configured?.incoming.localMachine ?? defaultMachineName();
    const inbound: LeadReceiver = { entity, pin: keys.from, fromMachine, localMachine: machine };
    const outbound: LeadReceiver = { entity, pin: keys.local, fromMachine: machine, localMachine: fromMachine };
    if (verb === 'export') {
      if (words.length > 0) return invocation(io, json, 'lead export takes no arguments');
      io.stdout(`${JSON.stringify({ format: 1, entity, machine, messages: waitingLeadMessages(home, outbound).slice(0, LEAD_EXCHANGE_BATCH) })}\n`);
      // exit: remote-main.export
      return 0;
    }
    if (verb === 'ack') {
      if (words.length === 0 || !words.every((id) => ID.test(id))) return invocation(io, json, 'lead ack needs message ids');
      const acked = ackLeadMessages(home, outbound, words, now());
      writeJson(io, 'team.remote-main.ack', { format: 1, acked });
      // exit: remote-main.ack
      return 0;
    }
    if (words.length !== 1 || !args.flags.has('stdin') || args.values.subject !== undefined) {
      return invocation(io, json, 'lead send takes a target and the signed envelope on stdin');
    }
    return receiveLead(rawIo, io, home, words[0]!, inbound, sources.sendHost);
  }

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
    const teams = entityTeams(home, entity);
    const messages = waitingMainMessages(home, entity);
    if (teams.length === 0) {
      writeJson(io, 'team.remote-main.export', { format: 1, machine: hostname(), entity, allowed: true, public_key: key, teams, team_statuses: {}, messages });
      // exit: remote-main.export
      return 0;
    }
    return exportTeamStatuses(rawIo, sources, home, now, admitted.claim.entity, teams).then((teamStatuses) => {
      writeJson(io, 'team.remote-main.export', { format: 1, machine: hostname(), entity, allowed: true, public_key: key, teams, team_statuses: teamStatuses, messages });
      // exit: remote-main.export
      return 0;
    });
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

  if (verb === 'daemon-refresh') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    return runRemoteDaemonRefresh(rawIo, sources, home, { dryRun: args.flags.has('dry-run'), json });
  }

  if (verb === 'project-join') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const projectName = args.values.project;
    if (teamName === undefined || projectName === undefined) return invocation(io, json, 'project-join needs --team <team> and --project <project>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (!PROJECT_NAME.test(projectName)) return invocation(io, json, `"${plainLine(projectName)}" is not a valid project name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const found = (() => { try { return findTeams(home, teamName); } catch { return []; } })();
    const mine = found.filter((team) => team.entity === entity);
    if (mine.length !== 1) {
      return refused(io, json, mine.length === 0
        ? `no team "${teamName}" of entity ${entity} is registered on this machine`
        : `"${teamName}" names more than one team of entity ${entity} here`);
    }
    const targetTeam = mine[0]!;
    if (targetTeam.id === undefined) return refused(io, json, `team "${teamName}" has no registry id on this machine`);
    const projectId = projectIdOf(projectName);
    const existingProject = (() => { try { return getProject(home, projectId); } catch { return null; } })();
    if (existingProject !== null && existingProject.entity !== null && existingProject.entity !== entity) {
      return refused(io, json, `project "${projectName}" belongs to entity ${existingProject.entity}, not ${entity}`);
    }
    const dryRun = args.flags.has('dry-run');
    if (dryRun) {
      if (json) writeJson(io, 'team.remote-main.project-join', { format: 1, entity, team: targetTeam.project, project: projectName, project_id: projectId, dry_run: true });
      else io.stdout(`team remote-main: would join team ${targetTeam.project} to project ${projectName} (dry run)\n`);
      // exit: remote-main.project-join
      return 0;
    }
    const updated = setTeamProjectMembership(home, targetTeam.id, projectName, { entity, by: 'remote-main', at: now().toISOString() });
    if (json) writeJson(io, 'team.remote-main.project-join', { format: 1, entity, team: targetTeam.project, project: projectName, project_id: updated.projectId, projects: updated.projects, dry_run: false });
    else io.stdout(`team remote-main: team ${targetTeam.project} joined project ${projectName}\n`);
    // exit: remote-main.project-join
    return 0;
  }

  if (verb === 'policy-set') {
    const allowed = new Set(['entity', 'as', 'from-machine', 'team', 'name', 'value', 'level', 'seat', 'until']);
    if (words.length !== 0 || Object.keys(args.values).some((key) => !allowed.has(key))
      || [...args.flags].some((flag) => flag !== 'json' && flag !== 'dry-run')) {
      return invocation(io, json, 'policy-set accepts only its target, policy name, value, level, seat, expiry, dry-run and json');
    }
    const teamName = args.values.team;
    const name = args.values.name;
    const value = args.values.value;
    const level = args.values.level ?? 'team';
    const seatName = args.values.seat;
    const validCycle = name === 'cycle'
      && (value === 'build' || value === 'milestone')
      && ['entity', 'project', 'team'].includes(level)
      && seatName === undefined;
    const validIsolation = name === 'codex-thread-isolation'
      && (value === 'on' || value === 'off')
      && ['entity', 'project', 'team', 'seat'].includes(level)
      && (level === 'seat' ? seatName !== undefined && PROJECT_NAME.test(seatName) : seatName === undefined);
    if (teamName === undefined || !PROJECT_NAME.test(teamName) || (!validCycle && !validIsolation)) {
      return invocation(io, json, 'policy-set needs --team <team> --name <cycle|codex-thread-isolation> --value <val> [--level <level>] [--seat <seat>]');
    }
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    const policyIo: Io = { ...rawIo, cwd: bound.root, caller: {
      kind: 'remote-main', entity: admitted.claim.entity, seat: admitted.claim.seat,
      team: admitted.claim.team, machine: admitted.claim.fromMachine,
    } };
    return runRemotePolicySet(policyIo, ['set', level, name, value,
      ...(seatName === undefined ? [] : ['--seat', seatName]),
      ...(args.values.until === undefined ? [] : ['--until', args.values.until]),
      ...(args.flags.has('dry-run') ? ['--dry-run'] : []), ...(json ? ['--json'] : []),
    ], home, bound, now(), () => admitRemoteMain(rawIo, home, ask, store, now()));
  }

  if (verb === 'seat-restart') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined || seatName === undefined) return invocation(io, json, 'seat-restart needs --team <team> and --seat <seat>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (!PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    return runRemoteSeatRestart(rawIo, sources, home, bound, seatName, {
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'seat-config-set') {
    const accepted = new Set(['entity', 'as', 'from-machine', 'team', 'seat', 'value']);
    if (words.length > 0 || Object.keys(args.values).some(key => !accepted.has(key))
      || [...args.flags].some(flag => flag !== 'dry-run' && flag !== 'json')) {
      return invocation(io, json, 'seat-config-set takes only the admitted caller, team, seat, settings JSON, dry-run and json');
    }
    const teamName = args.values.team, seatName = args.values.seat, value = args.values.value;
    if (teamName === undefined || seatName === undefined || value === undefined
      || !PROJECT_NAME.test(teamName) || !REMOTE_SEAT_NAME.test(seatName)) {
      return invocation(io, json, 'seat-config-set needs --team <team>, --seat <seat> and --value <settings-json>');
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_LEAD_INPUT) return invocation(io, json, 'seat settings exceed the remote input limit');
    let decoded: unknown;
    try { decoded = JSON.parse(value); } catch { return invocation(io, json, 'seat settings must be a JSON object'); }
    const values = remoteSeatValues(decoded);
    if (values === null) return refused(io, json, 'remote seat config allows only launch, model, version, display, effort, nickname and label string values');
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    if (!bound.loaded.team.seats.some(seat => seat.name === seatName)) return refused(io, json, `team "${teamName}" has no seat "${seatName}"`);
    // The verified remote-main record admits staffing the lead's launch identity, just as
    // a local general-grant edit does. This exception is not authority over the seat's role,
    // privileges or any other protected record field; the ordinary editor still validates it.
    const leadIdentity = seatName === bound.loaded.team.orchestrator
      && !bound.loaded.team.seats.find(seat => seat.name === seatName)?.human;
    const identityKeys = new Set(['launch', 'model', 'version', 'display']);
    const reservedKeys = Object.keys(values).filter(key =>
      isOwnerReservedConfigPath(['seats', seatName, key], bound.loaded.team)
      && !(leadIdentity && identityKeys.has(key)));
    if (reservedKeys.length > 0) {
      const fields = reservedKeys.map(key => `seats.${seatName}.${key}`).join(', ');
      return refused(io, json, `seat "${seatName}" (${fields}) is owner-reserved; only the owner may set it (use --request where applicable)`);
    }
    const configArgv = [...remoteSeatArgv(seatName, values), ...(args.flags.has('dry-run') ? ['--dry-run'] : []), ...(json ? ['--json'] : [])];
    const editIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
    const configSources: ConfigSources = {
      home, now, ownerSeatStore: store,
      ...(args.flags.has('dry-run') ? { planOnly: true } : {}),
      remoteSeatConfig: { root: bound.root, path: bound.loaded.path, text: bound.loaded.text,
        source: bound.loaded.source === 'registry' ? 'registry' : 'file', entity: admitted.claim.entity },
    };
    if (sources.configRunner !== undefined) return sources.configRunner(configArgv, editIo, configSources);
    return import('./config.ts').then(({ runConfig }) => runConfig(configArgv, editIo, configSources));
  }

  if (verb === 'team-status') {
    const accepted = new Set(['entity', 'as', 'from-machine', 'team']);
    if (words.length > 0 || Object.keys(args.values).some(key => !accepted.has(key))
      || [...args.flags].some(flag => flag !== 'json')) {
      return invocation(io, json, 'team-status takes only the admitted caller, --team <team> and --json');
    }
    const teamName = args.values.team;
    if (teamName === undefined || !PROJECT_NAME.test(teamName)) {
      return invocation(io, json, 'team-status needs --team <team>');
    }
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    const statusArgv = json ? ['--json'] : [];
    return runRemoteTeamStatus(rawIo, sources, home, now, bound.root, statusArgv);
  }

  if (verb === 'seat-swap') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    const preset = args.values.preset;
    if (teamName === undefined || seatName === undefined || preset === undefined) {
      return invocation(io, json, 'seat-swap needs --team <team>, --seat <seat> and --preset <preset>');
    }
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (!PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const found = (() => { try { return findTeams(home, teamName); } catch { return []; } })();
    const mine = found.filter((team) => team.entity === entity);
    if (mine.length !== 1) {
      return refused(io, json, mine.length === 0
        ? `no team "${teamName}" of entity ${entity} is registered on this machine`
        : `"${teamName}" names more than one team of entity ${entity} here`);
    }
    const targetTeam = mine[0]!;
    return runRemoteSeatSwap(rawIo, sources, home, targetTeam.root, seatName, preset, {
      ...(args.values.vendor === undefined ? {} : { vendor: args.values.vendor }),
      ...(args.values.model === undefined ? {} : { model: args.values.model }),
      ...(args.values.version === undefined ? {} : { version: args.values.version }),
      ...(args.values.effort === undefined ? {} : { effort: args.values.effort }),
      plainLaunch: args.flags.has('plain-launch'),
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'channel-setup') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined || seatName === undefined) {
      return invocation(io, json, 'channel-setup needs --team <team> and --seat <seat>');
    }
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (!PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const found = (() => { try { return findTeams(home, teamName); } catch { return []; } })();
    const mine = found.filter((team) => team.entity === entity);
    if (mine.length !== 1) {
      return refused(io, json, mine.length === 0
        ? `no team "${teamName}" of entity ${entity} is registered on this machine`
        : `"${teamName}" names more than one team of entity ${entity} here`);
    }
    const targetTeam = mine[0]!;
    const loaded = readTeamConfig(targetTeam.root, { home });
    if (!loaded.ok) return refused(io, json, `team "${teamName}" config could not be read`);
    const declared = loaded.team.seats.find((s) => s.name === seatName);
    if (declared === undefined || !claudeChannelSeat(declared)) {
      return refused(io, json, `seat "${seatName}" of team "${teamName}" is not a Claude channel seat`);
    }
    if (isLegacyTrust(loaded.team.trust)) {
      return refused(io, json, `team "${teamName}" uses legacy trust; move trust to absolute paths first`);
    }
    const seatCwd = resolve(loaded.root, declared.cwd);
    if (!samePlace(seatCwd, loaded.root)) {
      return refused(io, json, `seat "${seatName}" does not use the project root as its cwd (no project channel pair needed)`);
    }
    const dryRun = args.flags.has('dry-run');
    if (dryRun) {
      if (json) writeJson(io, 'team.remote-main.channel-setup', { format: 1, entity, team: targetTeam.project, seat: seatName, root: loaded.root, dry_run: true });
      else io.stdout(`team remote-main: would write channel pair (.mcp.json and .claude/settings.local.json) for ${seatName}@${targetTeam.project} in ${loaded.root} (dry run)\n`);
      // exit: remote-main.channel-setup
      return 0;
    }
    try {
      const plan = planChannelPair({ root: loaded.root, home, seat: declared.name, session: loaded.team.session, cwd: loaded.root }, false);
      const published = publishChannelPair(plan, () => {});
      if (!published.ok) return refused(io, json, published.reason);
      published.lease.release();
      try { excludeLocally(loaded.root, ['.mcp.json', '.claude/settings.local.json']); } catch { /* non-git checkout */ }
    } catch (error) {
      return refused(io, json, error instanceof Error ? error.message : 'channel pair could not be written');
    }
    if (json) writeJson(io, 'team.remote-main.channel-setup', { format: 1, entity, team: targetTeam.project, seat: seatName, root: loaded.root, dry_run: false });
    else io.stdout(`team remote-main: wrote channel pair for ${seatName}@${targetTeam.project} in ${loaded.root}\n`);
    // exit: remote-main.channel-setup
    return 0;
  }

  if (verb === 'team-init') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const rootPath = args.values.root;
    const projectName = args.values.project;
    if (rootPath === undefined || !isAbsolute(rootPath)) return invocation(io, json, 'team-init needs an absolute --root <path>');
    if (projectName !== undefined && !PROJECT_NAME.test(projectName)) return invocation(io, json, `"${plainLine(projectName)}" is not a valid project name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    if (projectName !== undefined) {
      const existingProject = (() => { try { return getProject(home, projectIdOf(projectName)); } catch { return null; } })();
      if (existingProject !== null && existingProject.entity !== null && existingProject.entity !== entity) {
        return refused(io, json, `project "${projectName}" belongs to entity ${existingProject.entity}, not ${entity}`);
      }
    }
    return runRemoteTeamInit(rawIo, sources, home, rootPath, entity, projectName, { json, now });
  }

  if (verb === 'team-add') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined || seatName === undefined) return invocation(io, json, 'team-add needs --team <team> and --seat <seat>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (!PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const found = (() => { try { return findTeams(home, teamName); } catch { return []; } })();
    const mine = found.filter((team) => team.entity === entity);
    if (mine.length !== 1) {
      return refused(io, json, mine.length === 0
        ? `no team "${teamName}" of entity ${entity} is registered on this machine`
        : `"${teamName}" names more than one team of entity ${entity} here`);
    }
    const targetTeam = mine[0]!;
    return runRemoteTeamAdd(rawIo, sources, home, targetTeam.root, seatName, {
      ...(args.values.preset === undefined ? {} : { preset: args.values.preset }),
      ...(args.values.recipe === undefined ? {} : { recipe: args.values.recipe }),
      ...(args.values.vendor === undefined ? {} : { vendor: args.values.vendor }),
      ...(args.values.model === undefined ? {} : { model: args.values.model }),
      ...(args.values.version === undefined ? {} : { version: args.values.version }),
      ...(args.values.role === undefined ? {} : { role: args.values.role }),
      ...(args.values.access === undefined ? {} : { access: args.values.access }),
      ...(args.values.effort === undefined ? {} : { effort: args.values.effort }),
      ...(args.values.like === undefined ? {} : { like: args.values.like }),
      ...(args.values.worktree === undefined ? {} : { worktree: args.values.worktree }),
      ...(args.values.until === undefined ? {} : { until: args.values.until }),
      temporary: args.flags.has('temporary'),
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'team-up') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined) return invocation(io, json, 'team-up needs --team <team>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (seatName !== undefined && !PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    if (forOrigin !== null && !boundTeamInProject(bound.loaded.team, forOrigin.team)) {
      return refused(io, json, `team "${bound.loaded.team.project}" is not in project ${forOrigin.team}; nothing was started`);
    }
    return runRemoteTeamUp(rawIo, sources, home, bound, {
      ...(seatName === undefined ? {} : { seat: seatName }),
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'team-down') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    if (teamName === undefined) return invocation(io, json, 'team-down needs --team <team>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity, { unfilled: 'keep' });
    if (!bound.ok) return refused(io, json, bound.why);
    if (forOrigin !== null && !boundTeamInProject(bound.loaded.team, forOrigin.team)) {
      return refused(io, json, `team "${bound.loaded.team.project}" is not in project ${forOrigin.team}; nothing was stopped`);
    }
    return runRemoteTeamDown(rawIo, sources, home, bound, {
      ...(args.values.seat === undefined ? {} : { seat: args.values.seat }),
      wait: args.flags.has('wait'),
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'team-pause') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined) return invocation(io, json, 'team-pause needs --team <team>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (seatName !== undefined && !PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    return runRemoteTeamPause(rawIo, sources, home, bound, {
      ...(seatName === undefined ? {} : { seat: seatName }),
      ...(args.values.reason === undefined ? {} : { reason: args.values.reason }),
      json,
    });
  }

  if (verb === 'team-resume') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined) return invocation(io, json, 'team-resume needs --team <team>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (seatName !== undefined && !PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    return runRemoteTeamResume(rawIo, sources, home, bound, {
      ...(seatName === undefined ? {} : { seat: seatName }),
      json,
    });
  }

  if (verb === 'seat-remove') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const teamName = args.values.team;
    const seatName = args.values.seat;
    if (teamName === undefined || seatName === undefined) return invocation(io, json, 'seat-remove needs --team <team> and --seat <seat>');
    if (!PROJECT_NAME.test(teamName)) return invocation(io, json, `"${plainLine(teamName)}" is not a valid team name`);
    if (!PROJECT_NAME.test(seatName)) return invocation(io, json, `"${plainLine(seatName)}" is not a valid seat name`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    const bound = bindRemoteTargetConfig(home, teamName, admitted.claim.entity);
    if (!bound.ok) return refused(io, json, bound.why);
    if (seatName === bound.loaded.team.orchestrator || seatName === bound.loaded.team.operator) {
      return refused(io, json, `only the owner removes the orchestrator's or the operator's seat; "${seatName}" cannot be removed via remote-main`);
    }
    return runRemoteSeatRemove(rawIo, sources, home, bound, seatName, {
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'entity-config-set') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const key = args.values.key;
    const value = args.values.value;
    if (key === undefined || value === undefined) return invocation(io, json, 'entity-config-set needs --key <worktrees|root> and --value <folder>');
    if (key !== 'worktrees' && key !== 'root') {
      return refused(io, json, `only worktrees and root may be set via remote-main; "${plainLine(key)}" stays owner-only`);
    }
    if (!value.trim().startsWith('/')) {
      return refused(io, json, `"${plainLine(value)}" is not an absolute path: write /…`);
    }
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    return runRemoteEntityConfigSet(rawIo, sources, home, entity, key, value, {
      dryRun: args.flags.has('dry-run'),
      json,
    });
  }

  if (verb === 'legacy-trust') {
    if (words.length > 0) return invocation(io, json, `unexpected "${plainLine(words[0]!)}"`);
    const admitted = admitRemoteMain(rawIo, home, ask, store, now());
    if (!admitted.ok) return refused(io, json, admitted.why);
    return runRemoteLegacyTrust(io, home, entity, json);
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
    if (forOrigin !== null && (answered.toSeat !== forOrigin.seat || answered.toTeam !== forOrigin.team)) {
      return refused(io, json, `message ${head} was not addressed to ${forOrigin.seat}@${forOrigin.team}; nothing was sent`);
    }
    spec = `${answered.seat}@${answered.project}`;
    const work = readSendWorkKind(body);
    body = `(reply to your message ${head})\n${body}`;
    // Keep an explicit declaration ahead of the transport's reply preamble. Never clean an
    // invalid value into a valid build/merge declaration.
    if (work.declared) body = `Work-Kind: ${work.kind ?? 'unreadable'}\n\n${body}`;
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
  // SEND reaches declared seats across the admitted entity, as the ordinary receiver checks
  // again. Reply and lifecycle operations retain their existing project boundaries.
  if (verb !== 'send' && forOrigin !== null && !teamInProject(team, forOrigin.team)) {
    return refused(io, json, `${spec}: team ${team.project} is not in project ${forOrigin.team}; nothing was sent`);
  }
  return runRemoteSend(rawIo, sources, home, { entity, claim: admitted.claim, ...(forOrigin === null ? {} : { origin: forOrigin }), recheck: () => admitRemoteMain(rawIo, home, ask, store, now()) }, team.root,
    [address.seat, body, ...(subject === undefined ? [] : ['--subject', subject]), ...(args.flags.has('dry-run') ? ['--dry-run'] : []), ...(json ? ['--json'] : [])]);
}

async function serveLeadSigner(io: Io, sourceUid: number, key: string): Promise<number> {
  try {
    const { startConfiguredLeadSigner } = await import('../remote-main/lead-signer-server.ts');
    const service = startConfiguredLeadSigner(sourceUid, key);
    io.stdout('team remote-main: the isolated lead signer is listening\n');
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        service.stop(true);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    // exit: remote-main.sent
    return 0;
  } catch {
    return refused(io, false, 'the isolated lead signer could not start');
  }
}

async function prepareSignerKey(io: Io, sourceUid: number, key: string): Promise<number> {
  try {
    const { prepareLeadSignerKey } = await import('../remote-main/lead-signer-server.ts');
    io.stdout(`${prepareLeadSignerKey(sourceUid, key)}\n`);
    // exit: remote-main.sent
    return 0;
  } catch {
    return refused(io, false, 'the isolated lead signer key could not be prepared');
  }
}

/** The ordinary send, run in the receiving team's own folder as a reminder's is: the loaded file
 *  is that team's, and the caller is the remote main orchestrator principal, never this process's
 *  placement. Its admission is asked again before every transport. */
async function runRemoteSend(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  who: { entity: string; claim: RemoteMainClaim; origin?: { seat: string; team: string }; recheck: () => { ok: true } | { ok: false; why: string } },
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
      ...(who.origin === undefined ? {} : { origin: who.origin }),
      recheck: () => {
        const again = who.recheck();
        return again.ok ? { ok: true } : { ok: false, why: again.why };
      },
    },
  };
  // exit: remote-main.sent
  return runSend(sendArgv, { ...rawIo, cwd: root }, host);
}

/** Runs `team daemon install` (keeping the unit's current opt-ins) after `admitRemoteMain`
 *  verified ssh ancestry and the owner-signed entity record. */
async function runRemoteDaemonRefresh(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  options: { dryRun: boolean; json: boolean },
): Promise<number> {
  const { runDaemon } = await import('./daemon.ts');
  const argv = [
    'install',
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  return runDaemon(
    argv,
    { ...rawIo, caller: { kind: 'owner' } },
    {
      ...(sources.daemon ?? {}),
      home,
      registryRoots: true,
      ...(sources.now === undefined ? {} : { now: sources.now }),
    },
  );
}

async function runRemoteSeatRestart(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  bound: BoundRemoteTarget,
  seatName: string,
  options: { dryRun: boolean; json: boolean },
): Promise<number> {
  const argv = [
    seatName,
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const restartIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
  if (sources.restartRunner !== undefined) {
    return sources.restartRunner(argv, restartIo);
  }
  const { realSources, runRestart } = await import('./restart.ts');
  return runRestart(argv, restartIo, {
    ...realSources,
    home,
    boundConfig: bound.loaded,
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

type LoadedTeamConfig = Extract<ReturnType<typeof readTeamConfig>, { ok: true }>;

type BoundRemoteTarget = {
  ok: true;
  root: string;
  dir: string;
  record: TeamRecord;
  loaded: LoadedTeamConfig;
};

/** Resolve the target team's configuration and bind it to the admitted claim's entity (NFC) before
 *  any state change or owner-level runner executes. */
function bindRemoteTargetConfig(
  home: string,
  teamName: string,
  admittedEntity: string,
  readOptions?: { unfilled?: 'keep' },
): BoundRemoteTarget | { ok: false; why: string } {
  const found = (() => { try { return findTeams(home, teamName); } catch { return []; } })();
  const expectedEntity = admittedEntity.normalize('NFC');
  const mine = found.filter((team) => team.entity !== null && team.entity.normalize('NFC') === expectedEntity);
  if (mine.length !== 1) {
    return {
      ok: false,
      why: mine.length === 0
        ? `no team "${teamName}" of entity ${admittedEntity} is registered on this machine`
        : `"${teamName}" names more than one team of entity ${admittedEntity} here`,
    };
  }
  const targetTeam = mine[0]!;
  let resolvedRoot: string;
  try {
    if (lstatSync(targetTeam.root).isSymbolicLink()) {
      return { ok: false, why: `team "${teamName}" root must not be a symbolic link` };
    }
    resolvedRoot = realpathSync(targetTeam.root);
  } catch {
    return { ok: false, why: `team "${teamName}" root could not be resolved` };
  }
  if (targetTeam.id !== undefined && teamIdOf(resolvedRoot) !== targetTeam.id) {
    return { ok: false, why: `team "${teamName}" root resolves to a different team root` };
  }
  const loaded = readTeamConfig(resolvedRoot, { home, ...(readOptions ?? {}) });
  if (!loaded.ok) {
    return { ok: false, why: `team "${teamName}" configuration could not be read` };
  }
  if (loaded.root !== resolvedRoot) {
    return { ok: false, why: `team "${teamName}" configuration root does not match the registered root` };
  }
  const configEntity = loaded.team.entity?.normalize('NFC') ?? null;
  if (configEntity === null || configEntity !== expectedEntity) {
    return {
      ok: false,
      why: `team "${teamName}" configuration belongs to entity ${loaded.team.entity ?? 'none'}, not ${admittedEntity}`,
    };
  }
  return {
    ok: true,
    root: loaded.root,
    dir: dirname(loaded.path),
    record: targetTeam,
    loaded,
  };
}

async function runRemotePolicySet(io: Io, argv: string[], home: string, bound: BoundRemoteTarget, now: Date,
  recheck: () => ReturnType<typeof admitRemoteMain>): Promise<number> {
  const { runPolicy } = await import('./policy.ts');
  const current = recheck();
  if (!current.ok) return refused(io, argv.includes('--json'), current.why);
  return runPolicy(argv, io, { home, now, boundTarget: { root: bound.root, team: bound.loaded.team } });
}

async function runRemoteTeamPause(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  bound: BoundRemoteTarget,
  options: { seat?: string; reason?: string; json: boolean },
): Promise<number> {
  const argv = [
    ...(options.seat === undefined ? [] : ['--seat', options.seat]),
    ...(options.reason === undefined ? [] : ['--reason', options.reason]),
    ...(options.json ? ['--json'] : []),
  ];
  const pauseIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
  if (sources.pauseRunner !== undefined) {
    return sources.pauseRunner(argv, pauseIo);
  }
  const { runPause } = await import('./pause.ts');
  return runPause(argv, pauseIo, {
    home,
    boundTarget: { team: bound.loaded.team, root: bound.root, dir: bound.dir },
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

async function runRemoteTeamResume(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  bound: BoundRemoteTarget,
  options: { seat?: string; json: boolean },
): Promise<number> {
  const argv = [
    ...(options.seat === undefined ? [] : ['--seat', options.seat]),
    ...(options.json ? ['--json'] : []),
  ];
  const resumeIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
  if (sources.resumeRunner !== undefined) {
    return sources.resumeRunner(argv, resumeIo);
  }
  const { runResume } = await import('./resume.ts');
  return runResume(argv, resumeIo, {
    home,
    boundTarget: { team: bound.loaded.team, root: bound.root, dir: bound.dir },
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

async function runRemoteSeatRemove(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  bound: BoundRemoteTarget,
  seatName: string,
  options: { dryRun: boolean; json: boolean },
): Promise<number> {
  const argv = [
    seatName,
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const removeIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
  if (sources.removeRunner !== undefined) {
    return sources.removeRunner(argv, removeIo);
  }
  const { realSources, runRemove } = await import('./remove.ts');
  return runRemove(argv, removeIo, {
    ...realSources,
    home,
    boundConfig: bound.loaded,
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

async function runRemoteSeatSwap(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  root: string,
  seatName: string,
  preset: string,
  options: { vendor?: string; model?: string; version?: string; effort?: string; plainLaunch: boolean; dryRun: boolean; json: boolean },
): Promise<number> {
  const argv = [
    seatName,
    preset,
    ...(options.vendor === undefined ? [] : ['--vendor', options.vendor]),
    ...(options.model === undefined ? [] : ['--model', options.model]),
    ...(options.version === undefined ? [] : ['--version', options.version]),
    ...(options.effort === undefined ? [] : ['--effort', options.effort]),
    ...(options.plainLaunch ? ['--plain-launch'] : []),
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const swapIo: Io = { ...rawIo, cwd: root, caller: { kind: 'owner' } };
  if (sources.swapRunner !== undefined) {
    return sources.swapRunner(argv, swapIo);
  }
  const { runSwap } = await import('./swap.ts');
  return runSwap(argv, swapIo, { home, ...(sources.now === undefined ? {} : { now: sources.now }) });
}

async function runRemoteTeamInit(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  root: string,
  entity: string,
  projectName: string | undefined,
  options: { json: boolean; now: () => Date },
): Promise<number> {
  const argv = [...(options.json ? ['--json'] : [])];
  const initIo: Io = { ...rawIo, cwd: root, caller: { kind: 'owner' } };
  let code: number;
  if (sources.initRunner !== undefined) {
    code = await sources.initRunner(argv, initIo, { entity });
  } else {
    const { runInit } = await import('./init.ts');
    const { realSources: doctorSources } = await import('./doctor.ts');
    code = await runInit(argv, initIo, home, undefined, {
      ...doctorSources,
      registryHome: home,
      entity,
      ...(sources.now === undefined ? {} : { now: sources.now }),
    });
  }
  if (code === 0 && projectName !== undefined) {
    setTeamProjectMembership(home, teamIdOf(root), projectName, {
      entity,
      by: 'remote-main',
      at: options.now().toISOString(),
    });
  }
  return code;
}

async function runRemoteTeamAdd(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  root: string,
  seatName: string,
  options: {
    preset?: string;
    recipe?: string;
    vendor?: string;
    model?: string;
    version?: string;
    role?: string;
    access?: string;
    effort?: string;
    like?: string;
    worktree?: string;
    until?: string;
    temporary: boolean;
    dryRun: boolean;
    json: boolean;
  },
): Promise<number> {
  let preset = options.preset;
  if (preset === undefined && options.recipe === undefined && options.like === undefined
    && !options.temporary && options.vendor !== undefined && options.model !== undefined) {
    const current = readTeamConfig(root, { home });
    if (!current.ok) return refused(cleanedIo(rawIo), options.json, 'the target team record cannot be read; nothing was declared');
    if (!current.team.seats.some(seat => seat.name === seatName)) {
      const { modelDeclarationPreset } = await import('./add.ts');
      const picked = modelDeclarationPreset(options);
      if ('why' in picked) return refused(cleanedIo(rawIo), options.json, picked.why);
      preset = picked.preset;
    }
  }
  const argv = [
    seatName,
    ...(preset === undefined ? [] : ['--preset', preset]),
    ...(options.recipe === undefined ? [] : ['--recipe', options.recipe]),
    ...(options.vendor === undefined ? [] : ['--vendor', options.vendor]),
    ...(options.model === undefined ? [] : ['--model', options.model]),
    ...(options.version === undefined ? [] : ['--version', options.version]),
    ...(options.role === undefined ? [] : ['--role', options.role]),
    ...(options.access === undefined ? [] : ['--access', options.access]),
    ...(options.effort === undefined ? [] : ['--effort', options.effort]),
    ...(options.like === undefined ? [] : ['--like', options.like]),
    ...(options.worktree === undefined ? [] : ['--worktree', options.worktree]),
    ...(options.until === undefined ? [] : ['--until', options.until]),
    ...(options.temporary ? ['--temporary'] : []),
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const addIo: Io = { ...rawIo, cwd: root, caller: { kind: 'owner' } };
  if (sources.addRunner !== undefined) {
    return sources.addRunner(argv, addIo);
  }
  const { realSources, runAdd } = await import('./add.ts');
  return runAdd(argv, addIo, { ...realSources, home, ...(sources.now === undefined ? {} : { now: sources.now }) });
}

async function runRemoteTeamUp(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  bound: BoundRemoteTarget,
  options: { seat?: string; dryRun: boolean; json: boolean },
): Promise<number> {
  const argv = [
    ...(options.seat === undefined ? [] : [options.seat]),
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const upIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
  if (sources.upRunner !== undefined) {
    return sources.upRunner(argv, upIo);
  }
  const { realSources, runUp } = await import('./up.ts');
  return runUp(argv, upIo, {
    ...realSources,
    home,
    boundConfig: bound.loaded,
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

async function runRemoteTeamDown(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  bound: BoundRemoteTarget,
  options: { seat?: string; wait: boolean; dryRun: boolean; json: boolean },
): Promise<number> {
  const argv = [
    ...(options.seat === undefined ? [] : ['--seat', options.seat]),
    ...(options.wait ? ['--wait'] : []),
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const downIo: Io = { ...rawIo, cwd: bound.root, caller: { kind: 'owner' } };
  if (sources.downRunner !== undefined) {
    return sources.downRunner(argv, downIo);
  }
  const { realSources, runDown } = await import('./down.ts');
  return runDown(argv, downIo, {
    ...realSources,
    home,
    boundConfig: bound.loaded,
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

async function runRemoteEntityConfigSet(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  entity: string,
  key: 'worktrees' | 'root',
  value: string,
  options: { dryRun: boolean; json: boolean },
): Promise<number> {
  const argv = [
    'set',
    `${entity}.${key}`,
    value,
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
  ];
  const configIo: Io = { ...rawIo, caller: { kind: 'owner' } };
  const { runEntityRecordEdit } = await import('../config/entity-edit.ts');
  return runEntityRecordEdit(argv, configIo, {
    home,
    entityMainFolderOnly: true,
    ...(sources.now === undefined ? {} : { now: sources.now }),
  });
}

async function runRemoteLegacyTrust(io: Io, home: string, entity: string, json: boolean): Promise<number> {
  const { legacyTrustTeamsOf } = await import('./list.ts');
  const rows = legacyTrustTeamsOf(home, entity);
  if (json) {
    writeJson(io, 'team.remote-main.legacy-trust', { format: 1, machine: hostname(), entity, teams: rows });
  } else if (rows.length === 0) {
    io.stdout(`no teams of entity ${entity} with legacy trust\n`);
  } else {
    for (const row of rows) io.stdout(`${row.team}\t${row.reason}\t${row.root}\n`);
  }
  return 0;
}

/** Runs `team status` on a bound team root through the single `remoteMainRead` code path. */
async function runRemoteTeamStatus(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  now: () => Date,
  root: string,
  argv: string[],
): Promise<number> {
  const statusIo: Io = { ...rawIo, cwd: root };
  const statusOverrides: Partial<StatusSources> = { home, now, remoteMainRead: true };
  if (sources.statusRunner !== undefined) return sources.statusRunner(argv, statusIo, statusOverrides);
  const { realSources, runStatus } = await import('./status.ts');
  return runStatus(argv, statusIo, { ...realSources, ...statusOverrides });
}

async function readExportTeamStatus(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  now: () => Date,
  admittedEntity: string,
  teamName: string,
): Promise<RemoteTeamStatus> {
  const bound = bindRemoteTargetConfig(home, teamName, admittedEntity);
  if (!bound.ok) return { read_at: now().toISOString(), error: plainLine(bound.why) };
  let stdout = '';
  let stderr = '';
  const captureIo: Io = {
    ...rawIo,
    stdout: (chunk) => { stdout += chunk; },
    stderr: (chunk) => { stderr += chunk; },
    stdin: undefined,
    stdinIsTTY: false,
    stdoutIsTTY: false,
  };
  let code: number;
  try {
    code = await runRemoteTeamStatus(captureIo, sources, home, now, bound.root, ['--json']);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { read_at: now().toISOString(), error: plainLine(why) || 'status read failed' };
  }
  const readAt = now().toISOString();
  let parsed: { schema?: { name?: unknown }; rows?: unknown; error?: { message?: unknown } };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    const detail = stderr.split('\n').map((line) => line.trim()).find((line) => line !== '');
    return { read_at: readAt, error: plainLine(detail ?? `status returned unreadable output (exit ${String(code)})`) };
  }
  if (parsed.schema?.name === 'team.error') {
    const msg = typeof parsed.error?.message === 'string' && parsed.error.message.trim() !== ''
      ? parsed.error.message
      : `status failed (exit ${String(code)})`;
    return { read_at: readAt, error: plainLine(msg) };
  }
  if (parsed.schema?.name !== 'team.status' || !Array.isArray(parsed.rows)) {
    return { read_at: readAt, error: `status returned an unexpected document (exit ${String(code)})` };
  }
  const rows: RemoteTeamStatusRow[] = [];
  for (const item of parsed.rows) {
    const row = parseRemoteTeamStatusRow(item);
    if (row === null) {
      return { read_at: readAt, error: 'status returned a seat row that could not be read' };
    }
    rows.push(row);
  }
  return { read_at: readAt, rows };
}

/** Reads each entity team's status sequentially within the export time budget, never fanning out terminal-host calls. */
async function exportTeamStatuses(
  rawIo: Io,
  sources: RemoteMainSources,
  home: string,
  now: () => Date,
  admittedEntity: string,
  teams: readonly string[],
): Promise<Record<string, RemoteTeamStatus>> {
  const statuses: Record<string, RemoteTeamStatus> = {};
  const startedAt = Date.now();
  for (const teamName of teams) {
    if (Date.now() - startedAt >= EXPORT_STATUS_BUDGET_MS) {
      statuses[teamName] = { read_at: now().toISOString(), error: 'status read skipped: export time budget exceeded' };
      continue;
    }
    statuses[teamName] = await readExportTeamStatus(rawIo, sources, home, now, admittedEntity, teamName);
  }
  return statuses;
}

/** The names of this machine's teams of `entity`, for the other machine's routing. */
function entityTeams(home: string, entity: string): string[] {
  try {
    return [...new Set(Object.values(readTeams(home)).filter((team) => team.entity === entity).map((team) => team.project))].sort();
  } catch {
    return [];
  }
}

/** Whether the bound team configuration belongs to `projectName`: uses only the checked
 *  document's own `in_project` (when declared) or `project`, never a stale registry row. */
function boundTeamInProject(team: LoadedTeamConfig['team'], projectName: string): boolean {
  let id: string;
  try {
    id = projectIdOf(projectName);
  } catch {
    return false;
  }
  const declared = team.inProject ?? team.project;
  try {
    return projectIdOf(declared) === id;
  } catch {
    return false;
  }
}

/** Whether `team` (from this machine's registry) belongs to `projectName`. */
function teamInProject(team: TeamRecord, projectName: string): boolean {
  let id: string;
  try {
    id = projectIdOf(projectName);
  } catch {
    return false;
  }
  if (team.projectId === id) return true;
  if (team.projects?.includes(id) === true) return true;
  if (team.projectId === null) {
    try {
      return projectIdOf(team.project) === id;
    } catch {
      return false;
    }
  }
  return false;
}

/** One outbox message of `entity`, taken or not, by its id. */
function outboxMessage(home: string, entity: string, id: string): { seat: string; project: string; subject?: string; toSeat?: string; toTeam?: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(mainOutboxDir(home), `${id}.json`), 'utf8')) as unknown;
    if (!isSignedMainMessage(parsed) || parsed.payload.id !== id || parsed.payload.entity !== entity) return null;
    // Only a message this machine signed is answered: one written beside the outbox by hand is not.
    if (!verifyMainMessage(parsed, createPublicKey(alarmPublicKeyPem(home)))) return null;
    return {
      seat: parsed.payload.seat,
      project: parsed.payload.project,
      ...(parsed.payload.subject === undefined ? {} : { subject: parsed.payload.subject }),
      ...(parsed.payload.to_seat === undefined ? {} : { toSeat: parsed.payload.to_seat }),
      ...(parsed.payload.to_team === undefined ? {} : { toTeam: parsed.payload.to_team }),
    };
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
