// The source machine's pull of a remote main orchestrator outbox, run by the alarm
// pull for every machine an entity lists in `alarm-sources`: one `team remote-main export` over
// ssh, each message checked against the machine key pinned for that machine's alarms, written
// into the entity main orchestrator's own mailbox as a signed record under an id derived from the
// message's own (so a second pull finds the first), and acknowledged there with `team remote-main
// ack`. A message already in the mailbox is acknowledged and not written twice. The pull also
// keeps the names of the machine's teams of the entity, which is how a send finds the machine.
import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { readAlarmPin } from '../alarms/pin.ts';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { entityOrchestratorOf } from '../bus/seats.ts';
import { defaultMachineName } from '../client/owner-pin.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { appendDeliverySync } from '../queue/append.ts';
import { queueLog } from '../queue/log.ts';
import { seatDropDir, seatMailDirIn } from '../queue/mail-tree.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import type { TeamFile } from '../file/types.ts';
import { cycleBuildRefusalMessage, cycleSendBlockedKind, logCycleRefusal } from '../policy/cycle-gate.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { projectIdOf } from '../registry/projects.ts';
import { findAgent } from '../registry/agents.ts';
import { readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { ensureFoldersBelow } from '../send/history.ts';
import { dropMessage } from '../send/native.ts';
import { readRecord, sameFolder, signRecord, verifyRecord, type RecordPayload } from '../send/record.ts';
import { messageKeyState } from '../store/keys.ts';
import { isSignedMainMessage, verifyMainMessage, type SignedMainMessage } from './outbox.ts';
import { parseRemoteTeamStatuses, writeRemoteTeams, type RemoteMainRun } from './route.ts';

/** The rule a pulled message carries in the orchestrator's mailbox. */
export const REMOTE_PULL_RULE = "a seat of the entity's team on another machine, pulled by the alarm pull";

export type MainPullResult = { entity: string; imported: number; already: number; acked: number; refused: string[]; allowed: boolean | null; error: string | null };

/** The pin the alarm pull keeps for a machine's key; this pull reads and makes the same one. */
export type MachinePin = { read(): string | null; make(publicKey: string): boolean };

/** Where a pulled message came from, by the id it has in the orchestrator's mailbox. */
export type PulledOrigin = { via?: 'stream' | 'pull'; node: string; entity: string; id: string; seat: string; project: string; toSeat?: string; toTeam?: string };

function originPath(home: string, localId: string): string {
  return join(machineConfigDir(home), 'remote-main-inbox', `${localId}.json`);
}

export function readPulledOrigin(home: string, localId: string): PulledOrigin | null {
  if (!/^[0-9a-f-]{36}$/.test(localId)) return null;
  try {
    const raw = JSON.parse(readFileSync(originPath(home, localId), 'utf8')) as Partial<PulledOrigin>;
    return typeof raw.node === 'string' && typeof raw.entity === 'string' && typeof raw.id === 'string' && typeof raw.seat === 'string' && typeof raw.project === 'string'
      ? {
          ...(raw.via === 'stream' || raw.via === 'pull' ? { via: raw.via } : {}),
          node: raw.node, entity: raw.entity, id: raw.id, seat: raw.seat, project: raw.project,
          ...(typeof raw.toSeat === 'string' && typeof raw.toTeam === 'string' ? { toSeat: raw.toSeat, toTeam: raw.toTeam } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

function writeOrigin(home: string, localId: string, origin: PulledOrigin): boolean {
  const path = originPath(home, localId);
  try {
    mkdirSync(join(machineConfigDir(home), 'remote-main-inbox'), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(origin, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    return true;
  } catch {
    return false;
  }
}

/** The mailbox id for one message of one machine: UUID-shaped, the same every time. */
export function pulledMessageId(node: string, messageId: string): string {
  const hex = createHash('sha256').update(`main-message\0${node}\0${messageId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-b${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The sender a pulled message names: the seat, its team and the machine. */
export function pulledSender(seat: string, project: string, node: string): string {
  return `${seat}@${project} (${node})`;
}

/** Writes one pulled message into the orchestrator's mailbox, once. */
export function writePulledMessage(input: { home: string; node: string; main: { root: string; session: string; seat: string }; message: SignedMainMessage; via?: 'stream' | 'pull' }): { ok: true; existing: boolean; id: string } | { ok: false; reason: string } {
  const { home, node, main, message } = input;
  const p = message.payload;
  const id = pulledMessageId(node, p.id);
  const from = pulledSender(p.seat, p.project, node);
  try {
    const root = realpathSync(main.root);
    const registered = readTeams(home)[teamIdOf(root)];
    const role = registered?.roster.find(seat => seat.seat === main.seat)?.role;
    const blockedKind = cycleSendBlockedKind(role, p.body);
    if (blockedKind !== null) {
      const loaded = readTeamConfigForMail(root, { home });
      const team = loaded.ok && loaded.root === root && loaded.team.session === main.session
        && loaded.team.entity === p.entity && registered?.entity === p.entity
        && loaded.team.seats.some(seat => seat.name === main.seat) ? loaded.team : null;
      const now = new Date();
      if (teamCyclePhase(home, root, now, team) === 'build') {
        logCycleRefusal(join(root, '.agents'), 'send', main.seat, from, now, blockedKind);
        return { ok: false, reason: cycleBuildRefusalMessage(registered?.project ?? main.session, blockedKind) };
      }
    }
    const what = p.in_reply_to === undefined ? `message ${p.id}` : `reply ${p.id} to your message ${p.in_reply_to}`;
    const payload: RecordPayload = {
      kind: 'message', id, to: main.seat, to_id: findAgent(home, { team: teamIdOf(root), seat: main.seat })?.id ?? null, root, session: main.session, at: p.at,
      body: `from ${from} — ${what}; answer it with team reply ${id}\n\n${p.body}`,
      from, from_id: null, rule: REMOTE_PULL_RULE, thread: id,
      ...(p.subject === undefined ? {} : { subject: p.subject }),
      ...(p.in_reply_to === undefined ? {} : { in_reply_to: p.in_reply_to }),
    };
    payload.remote_import = { node, message, body_sha256: createHash('sha256').update(payload.body).digest('hex') };
    const dir = seatDropDir(main.root, main.session, main.seat);
    const problem = ensureFoldersBelow(root, [seatMailDirIn('.agents', main.session, main.seat)]);
    if (problem !== null) return { ok: false, reason: problem };
    const existing = readRecord(join(dir, id), id);
    if (!existing.ok) return { ok: false, reason: existing.reason };
    if (!writeOrigin(home, id, {
      ...(existing.record === null ? { via: input.via ?? 'pull' } : { via: readPulledOrigin(home, id)?.via }),
      node, entity: p.entity, id: p.id, seat: p.seat, project: p.project,
      ...(p.to_seat !== undefined && p.to_team !== undefined ? { toSeat: p.to_seat, toTeam: p.to_team } : {}),
    })) return { ok: false, reason: 'where the message came from could not be recorded' };
    if (existing.record !== null) {
      const key = messageKeyState(home);
      const found = existing.record.payload;
      if (key.kind !== 'key' || !verifyRecord(existing.record, key.key) || found.to !== main.seat || found.session !== main.session || !sameFolder(found.root, root)) {
        return { ok: false, reason: 'a record already under its id does not verify for this recipient' };
      }
      return { ok: true, existing: true, id };
    }
    const signed = signRecord(payload, home);
    appendDeliverySync({ dropDir: dir, record: signed }, () => {
      dropMessage(dir, id, `${JSON.stringify(signed, null, 2)}\n`);
      return { ok: true, value: null };
    }, { home, log: queueLog(dir) });
    return { ok: true, existing: false, id };
  } catch {
    return { ok: false, reason: 'the message could not be written into the mailbox' };
  }
}

/** The entity's main orchestrator on this machine, with its team's name. */
function localMain(teams: Record<string, TeamRecord>, entity: string): { root: string; session: string; seat: string; project: string } | null {
  const memberId = Object.keys(teams).sort().find((id) => teams[id]?.entity === entity);
  const main = memberId === undefined ? null : entityOrchestratorOf(teams, memberId);
  if (main === null) return null;
  const project = teams[main.team]?.project;
  return project === undefined ? null : { root: main.root, session: main.session, seat: main.seat, project };
}

/** Resolve a project grand orchestrator target on this machine when a pulled outbox message is
 *  addressed to `to_seat@to_team`. Requires an entity match, a grand team (team name equals its
 *  project), and `to_seat` to be that team's declared lead. */
function localOriginRecipient(
  teams: Record<string, TeamRecord>, entity: string, toSeat: string, toTeam: string,
): { root: string; session: string; seat: string } | null {
  let wantProjectId: string;
  try {
    wantProjectId = projectIdOf(toTeam);
  } catch {
    return null;
  }
  const matches = Object.values(teams).filter((t) =>
    t.entity === entity
    && t.project === toTeam
    && (t.projectId === null || t.projectId === wantProjectId)
    && t.roster.some((entry) => entry.seat === toSeat && entry.leads === true),
  );
  if (matches.length !== 1) return null;
  const hit = matches[0]!;
  return { root: hit.root, session: hit.session, seat: toSeat };
}

/** A channel rechecks the original import's evidence, never trusting its display name or rule.
 * The remote signature is bound to the existing public-key pin, then projected onto the exact
 * local mailbox again. An older record without this signed proof remains pull-only. */
export function pulledChannelAdmits(input: {
  home: string; root: string; session: string; seat: string; team: TeamFile;
  payload: Partial<RecordPayload>;
}): boolean {
  try {
    const { home, root, session, seat, team, payload } = input;
    const id = payload.id;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return false;
    const proof = payload.remote_import;
    if (proof === undefined || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(proof.node)
      || !isSignedMainMessage(proof.message)) return false;
    const pin = readAlarmPin(home, proof.node);
    if (pin === null || !verifyMainMessage(proof.message, createPublicKey(pin.public_key))) return false;
    const p = proof.message.payload;
    if (p.entity !== team.entity || pulledMessageId(proof.node, p.id) !== id) return false;
    const teams = readTeams(home);
    const target = p.to_seat !== undefined && p.to_team !== undefined
      ? localOriginRecipient(teams, p.entity, p.to_seat, p.to_team) : localMain(teams, p.entity);
    if (target === null || !sameFolder(target.root, root) || target.session !== session || target.seat !== seat
      || team.session !== session || team.orchestrator !== seat || !team.seats.some(one => one.name === seat && !one.stopped && !one.human)) return false;
    const from = pulledSender(p.seat, p.project, proof.node);
    const what = p.in_reply_to === undefined ? `message ${p.id}` : `reply ${p.id} to your message ${p.in_reply_to}`;
    const recipient = findAgent(home, { team: teamIdOf(root), seat });
    if (recipient === null || payload.kind !== 'message' || payload.to !== seat || payload.to_id !== recipient.id
      || payload.root === undefined || !sameFolder(payload.root, root) || payload.session !== session
      || payload.at !== p.at || payload.from !== from || payload.from_id !== null
      || payload.rule !== REMOTE_PULL_RULE || payload.thread !== id
      || payload.subject !== p.subject || payload.in_reply_to !== p.in_reply_to
      || payload.body !== `from ${from} — ${what}; answer it with team reply ${id}\n\n${p.body}`) return false;
    if (createHash('sha256').update(payload.body).digest('hex') !== proof.body_sha256) return false;
    const role = teams[teamIdOf(root)]?.roster.find(one => one.seat === seat)?.role;
    const kind = cycleSendBlockedKind(role, p.body);
    return kind === null || teamCyclePhase(home, root, new Date(), team) !== 'build';
  } catch { return false; }
}

/** One machine's main orchestrator outbox for one entity: read, check, write, acknowledge. */
export function pullMainOutbox(input: { home: string; node: string; target: string; entity: string; run: RemoteMainRun; pin: MachinePin }): MainPullResult {
  const { home, node, target, entity, run, pin } = input;
  const result: MainPullResult = { entity, imported: 0, already: 0, acked: 0, refused: [], allowed: null, error: null };
  let teams: Record<string, TeamRecord>;
  try {
    teams = readTeams(home);
  } catch (error) {
    return { ...result, error: `this machine's registry cannot be read: ${(error as Error).message}` };
  }
  const main = localMain(teams, entity);
  if (main === null) return { ...result, error: `no main team of the entity ${entity} is registered on this machine` };
  const who = ['--entity', entity, '--as', `${main.seat}@${main.project}`, '--from-machine', defaultMachineName()];
  const read = run(target, ['export', ...who, '--json'], '');
  if (!read.ok) return { ...result, error: `the main orchestrator outbox could not be read: ${read.why}` };
  let doc: { allowed?: unknown; public_key?: unknown; teams?: unknown; team_statuses?: unknown; messages?: unknown; error?: { message?: unknown } };
  try {
    doc = JSON.parse(read.stdout) as typeof doc;
  } catch {
    // An older build there has no `remote-main` verb: nothing to take, and the alarms still are.
    return { ...result, error: `the machine answered with something that is not its main orchestrator outbox (exit ${String(read.code)})` };
  }
  if (read.code !== 0) return { ...result, error: `the machine refused the main orchestrator outbox: ${typeof doc.error?.message === 'string' ? doc.error.message : `exit ${String(read.code)}`}` };
  const accepted = receiveMainExport({ home, node, entity, pin, doc, teams, main });
  Object.assign(result, accepted.result);
  const taken = accepted.taken;
  if (taken.length > 0) {
    const ack = run(target, ['ack', ...taken, ...who, '--json'], '');
    if (!ack.ok || ack.code !== 0) return { ...result, error: `the messages were written but not acknowledged${ack.ok ? '' : `: ${ack.why}`}; the next pull finds them already written` };
    try {
      const parsed = JSON.parse(ack.stdout) as { acked?: unknown };
      result.acked = typeof parsed.acked === 'number' ? parsed.acked : 0;
    } catch {
      result.acked = 0;
    }
  }
  return result;
}

export type MainExportDocument = { allowed?: unknown; public_key?: unknown; teams?: unknown; team_statuses?: unknown; messages?: unknown; error?: { message?: unknown } };

/** The same checked main-outbox import for one-shot pull and the persistent stream. */
export function receiveMainExport(input: { home: string; node: string; entity: string; pin: MachinePin; doc: MainExportDocument;
  via?: 'stream' | 'pull'; teams?: Record<string, TeamRecord>; main?: ReturnType<typeof localMain> }): { result: MainPullResult; taken: string[] } {
  const { home, node, entity, pin, doc } = input;
  const result: MainPullResult = { entity, imported: 0, already: 0, acked: 0, refused: [], allowed: null, error: null };
  let teams: Record<string, TeamRecord>;
  try { teams = input.teams ?? readTeams(home); }
  catch (error) { return { result: { ...result, error: `this machine's registry cannot be read: ${(error as Error).message}` }, taken: [] }; }
  const main = input.main ?? localMain(teams, entity);
  if (main === null) return { result: { ...result, error: `no main team of the entity ${entity} is registered on this machine` }, taken: [] };
  if (doc.allowed === false) return { result: { ...result, allowed: false }, taken: [] };
  if (doc.allowed !== true || typeof doc.public_key !== 'string' || !Array.isArray(doc.messages)) return { result: { ...result, error: 'the machine answered with something that is not its main orchestrator outbox' }, taken: [] };
  result.allowed = true;
  const pinned = pin.read();
  if (pinned === null) {
    if (!pin.make(doc.public_key)) return { result: { ...result, error: 'the machine key could not be pinned' }, taken: [] };
  } else if (pinned.trim() !== doc.public_key.trim()) {
    return { result: { ...result, error: "the machine's key is not the one pinned for it: nothing was taken" }, taken: [] };
  }
  let key: KeyObject;
  try {
    key = createPublicKey(doc.public_key);
  } catch {
    return { result: { ...result, error: "the machine's key cannot be read" }, taken: [] };
  }
  if (Array.isArray(doc.teams) && doc.teams.every((one) => typeof one === 'string')) {
    writeRemoteTeams(home, node, entity, doc.teams as string[], new Date().toISOString(), parseRemoteTeamStatuses(doc.team_statuses));
  }
  const taken: string[] = [];
  for (const raw of doc.messages as unknown[]) {
    if (!isSignedMainMessage(raw) || !verifyMainMessage(raw, key)) {
      result.refused.push(`${isSignedMainMessage(raw) ? raw.payload.id : 'a record'}: the signature does not verify`);
      continue;
    }
    if (raw.payload.entity !== entity) {
      result.refused.push(`${raw.payload.id}: it is for entity ${raw.payload.entity}`);
      continue;
    }
    const recipient = raw.payload.to_seat !== undefined && raw.payload.to_team !== undefined
      ? localOriginRecipient(teams, entity, raw.payload.to_seat, raw.payload.to_team)
      : main;
    if (recipient === null) {
      result.refused.push(`${raw.payload.id}: no project grand orchestrator ${raw.payload.to_seat}@${raw.payload.to_team} of entity ${entity} is registered on this machine`);
      continue;
    }
    const written = writePulledMessage({ home, node, main: recipient, message: raw, via: input.via });
    if (!written.ok) {
      result.refused.push(`${raw.payload.id}: ${written.reason}`);
      continue;
    }
    if (written.existing) result.already += 1;
    else result.imported += 1;
    taken.push(raw.payload.id);
  }
  return { result, taken };
}

/** The existing main identity, used to request the same admitted export over a stream. */
export function mainPullIdentity(home: string, entity: string): { entity: string; as: string; fromMachine: string } | null {
  const main = localMain(readTeams(home), entity);
  return main === null ? null : { entity, as: `${main.seat}@${main.project}`, fromMachine: defaultMachineName() };
}
