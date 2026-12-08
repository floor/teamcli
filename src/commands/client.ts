import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readArgs, type Args } from '../args.ts';
import { KEY_ISOLATION_LINE, clientKeyPlacementProblem, newClientKeyPair, writeClientKeyFiles } from '../client/records.ts';
import { issueHeldGeneralGrant, issueOwnerGeneralGrant, issuePinnedGeneralGrant, parseEntities, parseOps, SCOPED_GRANT_REFUSAL } from '../client/general-grant.ts';
import { readOwnerActionRecord } from '../client/owner-action.ts';
import { ownerRequestDoor, ownerSeatStep } from '../client/owner-action-step.ts';
import { ownerMachinePinned } from '../client/owner-pin-path.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import type { SignedOwnerAnswer } from '../client/owner-signature.ts';
import { PINNED_GRANT_TEAM, pinnedGrantProblem } from '../client/pinned-grant.ts';
import { parsePinnedGrantWords, pinnedGrantWords, type PinnedGrantTerms } from '../client/pinned-grant-words.ts';
import { actionRequestsFolder } from '../client/team-create.ts';
import { runClientBridge } from '../client/bridge.ts';
import { clientPaneGuard } from '../client/pane-guard.ts';
import { cleanedIo, type Command, type Io } from '../io.ts';
import { plainText } from '../launch/plain.ts';
import { writeJson, writeJsonError } from '../output/index.ts';

export const USAGE = `Usage: team client keygen --out <dir> [--json]
       team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --request [--reason <text>] [--json]
       team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --approval <id> [--json]
       team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --via <grant.json> --key <client.key> [--json]
       team client bridge --client <grant-file> --key <client.key> --sink <sink.json> --state <dir> [--from <latest|reply-id>] [--once] [--ping]
       team client bridge --status --state <dir> [--json]

keygen writes an Ed25519 client key pair into <dir> (created when absent, mode 700): client.key
holds the private half 0600 and client.pub holds the public half and the key id. The directory
must sit under ~/.config/team-client, outside every project, lobby and the OS temp folder.
key isolation: enforced against team panes (key file still readable by same-user processes).

general-grant issues a general grant: every entity and every op (or the listed
ones: any command's name, or abandon for down --abandon), applied with no per-action request: every
command but this one takes --general <grant.json> --key <client.key>. A grant that lists entities is not
supported in this release: --entities takes the wildcard \`*\` alone, and a list is refused before any
request is recorded, any approval is claimed, or anything is signed or written. Without --ops the grant carries the wildcard \`*\`: every op, including ops later releases add.
The owner issues one through the owner seat. --request records the card and issues nothing in
that run (--reason <text> is the short reason the card shows); --approval issues it once the
owner has answered. A charter never admits this grant. A holder whose grant may issue
gives another principal a grant within its own (--via, --key): never to itself, never wider.
On a machine whose owner seat is pinned, the same --request and --approval make a grant signed by
the owner's pinned signer, bound to that machine and account; the request is carried with team
approvals export, sign and answer.

bridge carries a client's replies to it with no seat in the path: it follows the client's inbox
under its own grant and key and hands each new reply to the sink the file names (a connector
outbox, or an HTTPS endpoint). It runs until stopped, from a job outside the panes; --once makes
one pass. A first run starts at the newest reply and posts nothing older, unless --from names the
reply to continue after. A sink accepting a reply means it took it, not that the client read it.

Exits 0 when the key is written or the bridge's pass worked, 1 when refused, 2 when the invocation is invalid.
`;
export const clientArgs = (argv: string[]): Args => readArgs(argv, ['out', 'to', 'public-key', 'entities', 'ops', 'days', 'approval', 'via', 'key', 'reason', 'client', 'sink', 'state', 'from'], ['json', 'request', 'may-issue', 'once', 'ping', 'status']);

export const client: Command = async (argv, io) => {
  const args = clientArgs(argv);
  const sub = args.rest[0];
  if (sub === 'bridge') return runClientBridge(args, cleanedIo(io), homedir());
  return runClient(argv, io);
};
export default client;

export function runClient(argv: string[], rawIo: Io, home: string = homedir(), ownerSeatStore?: OwnerSeatKeyStore): number {
  const io = cleanedIo(rawIo);
  const args = clientArgs(argv);
  const sub = args.rest[0];
  if (sub === undefined) {
    io.stderr(`team client: a subcommand is required\n${USAGE}`);
    return 2; // exit: client.usage
  }
  if (sub === 'keygen') return runKeygen(args, rawIo, io, home);
  if (sub === 'general-grant') return runGeneralGrant(argv, args, io, home, ownerSeatStore);
  io.stderr(`team client: unknown subcommand "${sub}"\n${USAGE}`);
  return 2; // exit: client.unknown
}

function runKeygen(args: Args, rawIo: Io, io: Io, home: string): number {
  const json = args.flags.has('json');
  const problem = args.error ?? (args.rest.length > 1 ? 'keygen takes no positional arguments' : undefined) ?? (args.values.out === undefined ? '--out is required' : null);
  if (problem !== null) {
    if (json) writeJsonError(rawIo, 'client.keygen.invocation', plainText(problem), null);
    else io.stderr(`team client keygen: ${problem}\n${USAGE}`);
    return 2; // exit: client.keygen.invocation
  }
  // The pane guard, before any directory is checked or written: a seat never mints a client key.
  const pane = clientPaneGuard(rawIo);
  if (!pane.ok) {
    if (json) writeJsonError(rawIo, 'client.keygen.pane', plainText(pane.why), null);
    else io.stderr(`team client keygen: refused: ${pane.why}\n`);
    return 1; // exit: client.keygen.pane
  }
  const dir = resolve(io.cwd, args.values.out as string);
  const placement = clientKeyPlacementProblem(home, dir);
  if (placement !== null) {
    if (json) writeJsonError(rawIo, 'client.keygen.refused', plainText(placement), null);
    else io.stderr(`team client keygen: ${placement}\n`);
    return 1; // exit: client.keygen.refused
  }
  const pair = newClientKeyPair();
  const written = writeClientKeyFiles(dir, pair);
  if (!written.ok) {
    if (json) writeJsonError(rawIo, 'client.keygen.write', plainText(written.why), null);
    else io.stderr(`team client keygen: ${written.why}\n`);
    return 1; // exit: client.keygen.write
  }
  if (json) {
    writeJson(io, 'team.client.keygen', {
      format: 1 as const,
      status: 'created' as const,
      key_path: written.keyPath,
      public_key_path: written.pubPath,
      key_dir: dir,
      public_key: pair.publicKey,
      key_id: pair.keyId,
      key_isolation: KEY_ISOLATION_LINE,
    });
  } else {
    io.stdout(`client key: ${written.keyPath}\nclient public key: ${written.pubPath}\nclient public key id: ${pair.keyId}\n${KEY_ISOLATION_LINE}\n`);
  }
  return 0; // exit: client.keygen.done
}

function runGeneralGrant(argv: string[], args: Args, io: Io, home: string, ownerSeatStore?: OwnerSeatKeyStore): number {
  const json = args.flags.has('json');
  const bad = (why: string): number => {
    io.stderr(`team client general-grant: ${why}\n`);
    return 2; // exit: client.general-grant.invocation
  };
  if (args.error !== undefined) return bad(args.error);
  const to = args.values.to;
  const pubPath = args.values['public-key'];
  if (to === undefined || pubPath === undefined) return bad('--to and --public-key are required');
  const entities = parseEntities(args.values.entities);
  if (typeof entities === 'string') return bad(entities);
  const ops = parseOps(args.values.ops);
  if (typeof ops === 'string') return bad(ops);
  const days = args.values.days === undefined ? 30 : Number(args.values.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) return bad('--days is a whole number from 1 to 365');
  // An entity list is refused before anything moves: no owner request is filed, no approval is
  // claimed, no signer is called and no grant is published, on every route below — the owner
  // seat's, a holder's `--via`, and the pinned machine's door. Admission is wildcard-only.
  if (!(entities.length === 1 && entities[0] === '*')) {
    io.stderr(`team client general-grant: ${SCOPED_GRANT_REFUSAL}\n`);
    return 1; // exit: client.general-grant.refused
  }
  let publicKey: string;
  try {
    publicKey = String((JSON.parse(readFileSync(resolve(io.cwd, pubPath), 'utf8')) as { public_key?: unknown }).public_key ?? '');
  } catch {
    return bad(`"${pubPath}" is not a client.pub file`);
  }
  const now = new Date();
  const input = { clientId: to, publicKey, entities, ops, mayIssue: args.flags.has('may-issue'), expires: new Date(now.getTime() + days * 86_400_000) };
  const held = args.values.via !== undefined || args.values.key !== undefined;
  let out: ReturnType<typeof issueOwnerGeneralGrant>;
  if (held) {
    if (args.values.via === undefined || args.values.key === undefined) return bad('--via and --key go together');
    if (args.flags.has('request') || args.values.approval !== undefined) return bad('--via issues from a held grant; it takes no owner-seat flags');
    // The pane guard, judged before the parent grant or the holder's key is opened (see
    // ../client/pane-guard.ts): a caller inside a team pane never issues from a client key. It is a
    // machine guard: no dev-mode setting lifts it.
    const pane = clientPaneGuard(io);
    out = pane.ok
      ? issueHeldGeneralGrant(home, resolve(io.cwd, args.values.via), resolve(io.cwd, args.values.key), input, now)
      : { ok: false, why: pane.why };
  } else {
    if (!args.flags.has('request') && args.values.approval === undefined) return bad('the owner issues through the owner seat (--request), or a holder issues with --via and --key');
    if (ownerMachinePinned(home)) return issueOnPinnedMachine(argv, args, io, home, { to, publicKey, entities, ops, mayIssue: input.mayIssue, days }, now, ownerSeatStore);
    const step = ownerSeatStep('client', 'team-general-grant', argv, { request: args.flags.has('request'), approval: args.values.approval, dry: false, json, reason: args.values.reason }, io, { home, ...(ownerSeatStore === undefined ? {} : { ownerSeatStore }) }, []);
    if (step.kind === 'requested') return 0; // exit: client.general-grant.requested
    if (step.kind !== 'admitted') {
      return 1; // exit: client.general-grant.refused
    }
    out = issueOwnerGeneralGrant(home, input, now);
  }
  if (!out.ok) {
    io.stderr(`team client general-grant: ${out.why}\n`);
    return 1; // exit: client.general-grant.failed
  }
  const g = out.grant;
  if (json) io.stdout(`${JSON.stringify({ format: 1, status: 'issued', grant_id: g.grant_id, path: out.path, client_id: g.client_id, entities: g.entities, ops: g.ops, may_issue: g.may_issue, parent: g.parent, expires: g.expires })}\n`);
  else io.stdout(`general grant ${g.grant_id} issued to ${g.client_id}: entities ${g.entities.join(',')}; ops ${g.ops.join(',')}${g.may_issue ? '; may issue' : ''}; expires ${g.expires}\ngrant file: ${out.path}\n`);
  return 0; // exit: client.general-grant.issued
}

/** The owner's issue where her signer is on another machine: the grant's fields are the words she signs. */
function issueOnPinnedMachine(argv: string[], args: Args, io: Io, home: string, terms: PinnedGrantTerms, now: Date, ownerSeatStore?: OwnerSeatKeyStore): number {
  const json = args.flags.has('json');
  const refused = (why: string): number => {
    io.stderr(`team client general-grant: ${why}\n`);
    return 1; // exit: client.general-grant.refused
  };
  const problem = pinnedGrantProblem(home);
  if (problem !== null) return refused(problem);
  const words = pinnedGrantWords(terms);
  const read = parsePinnedGrantWords(words);
  if (typeof read === 'string') return refused(read);
  const step = ownerRequestDoor('client', 'team-general-grant', argv, { request: args.flags.has('request'), approval: args.values.approval, dry: false, json, ...(args.values.reason === undefined ? {} : { reason: args.values.reason }) }, io, { home, now: () => now, ...(ownerSeatStore === undefined ? {} : { ownerSeatStore }) }, { root: home, team: PINNED_GRANT_TEAM, head: null, words });
  if (step.kind === 'requested') return 0; // exit: client.general-grant.requested
  if (step.kind !== 'admitted') return 1; // exit: client.general-grant.refused
  const id = args.values.approval!;
  const record = readOwnerActionRecord(home, id);
  if (typeof record === 'string') return refused(record);
  let answer: SignedOwnerAnswer;
  try {
    answer = JSON.parse(readFileSync(join(actionRequestsFolder(home), `${id}.seat-answer.json`), 'utf8')) as SignedOwnerAnswer;
  } catch {
    return refused(`the owner's answer to ${id} cannot be read`);
  }
  const out = issuePinnedGeneralGrant(home, read, record, answer, now);
  if (!out.ok) return refused(out.why);
  const g = out.grant;
  if (json) io.stdout(`${JSON.stringify({ format: 1, status: 'issued', grant_id: g.grant_id, path: out.path, client_id: g.client_id, entities: g.entities, ops: g.ops, may_issue: g.may_issue, parent: g.parent, expires: g.expires })}\n`);
  else io.stdout(`general grant ${g.grant_id} issued to ${g.client_id}: entities ${g.entities.join(',')}; ops ${g.ops.join(',')}${g.may_issue ? '; may issue' : ''}; expires ${g.expires}\ngrant file: ${out.path}\n`);
  return 0; // exit: client.general-grant.issued
}
