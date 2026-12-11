// `team alarms`: alarms between machines (first slice).
//
// On a machine whose teams' entity has its main orchestrator elsewhere, a climb is kept in the
// alarm outbox (src/alarms/outbox.ts). `export` prints what waits and `ack` marks what another
// machine took; a seat may run neither, so no seat can read or silence its own team's alarms.
//
// On the machine that hosts the entity's orchestrator, `pull` reads a remote outbox over the ssh
// access this user already has (`ssh -o BatchMode=yes <target>`), checks each record against the
// remote machine's key, pinned the first time it is seen, writes each new alarm into the
// orchestrator's inbox as a signed runtime notice under an id derived from the alarm's own, and
// acknowledges what it took. An alarm already in the inbox is acknowledged and not written twice. The
// pin is not yet signed by the owner, and the output says so.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readArgs } from '../args.ts';
import { callerOf, describeCaller } from '../caller.ts';
import { ackAlarms, ALARM_PIN_STANDING, alarmPublicKeyPem, isSignedAlarm, noteFetched, verifyAlarm, type SignedAlarm } from '../alarms/outbox.ts';
import { alarmsForExport } from '../alarms/export.ts';
import { entityOrchestratorOf } from '../bus/seats.ts';
import { writeRuntimeNotice } from '../send/endpoint-notice.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { hostedCommit } from '../host/request-scope.ts';
import type { Command, Io } from '../io.ts';
import { cleanedIo } from '../io.ts';
import { plainLine } from '../launch/plain.ts';
import { hasJsonFlag, writeJson, writeJsonError } from '../output/index.ts';
import { resolveAlarmSources } from '../policy/alarm-sources.ts';
import { alarmSourcesValueProblem, parseAlarmSourcesValue } from '../settings/alarm-sources.ts';
import { projectIdOf } from '../registry/projects.ts';
import { readTeams, type TeamRecord } from '../registry/teams.ts';
import { pullMainOutbox, type MainPullResult } from '../remote-main/pull.ts';
import { realRemoteMainRun, type RemoteMainRun } from '../remote-main/route.ts';
import { homedir, hostname } from 'node:os';

export const USAGE = `Usage: team alarms export [--json]
       team alarms ack <id...> [--json]
       team alarms pull [--node <name>] [--from <ssh-target>] [--json]
       team alarms list [--json]

export  the alarms this machine keeps for an entity orchestrator on another machine, signed
ack     marks alarms another machine took
pull    reads each configured machine's alarms over ssh into each project grand orchestrator's
        mailbox (or the entity orchestrator's when the team has no project grand orchestrator);
        with --node and --from, one machine named here, otherwise the entity policy alarm-sources
list    prints the pulled alarms recorded on this machine (including project-routed alarms)

Exits 0 when done, 1 when refused or a machine could not be read, 2 when the invocation is wrong.
`;

/** Runs one command on a remote machine: the output, or why it failed. */
export type RemoteRun = (target: string, args: readonly string[]) => { ok: true; stdout: string } | { ok: false; why: string };

export type AlarmsSources = {
  home: string;
  now: () => Date;
  remote: RemoteRun;
  /** The `team remote-main` call the pull makes for each entity's main orchestrator outbox
   * . Absent: no outbox is pulled (the real sources set the real ssh). */
  remoteMain?: RemoteMainRun;
};

/** The remote side runs the installed `team` from the user's own bin folders. */
function sshRun(target: string, args: readonly string[]): { ok: true; stdout: string } | { ok: false; why: string } {
  const command = `PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" team alarms ${args.join(' ')}`;
  hostedCommit('node:child_process.execFileSync');
  try {
    const stdout = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, command], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, stdout };
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const why = (err.stderr ?? err.message ?? 'ssh failed').split('\n').filter((line) => line.trim() !== '' && !/post-quantum|vulnerable|upgraded|openssh\.com\/pq/i.test(line)).at(-1) ?? 'ssh failed';
    return { ok: false, why: plainLine(why).slice(0, 200) };
  }
}

export const realAlarmsSources: AlarmsSources = { home: homedir(), now: () => new Date(), remote: sshRun, remoteMain: realRemoteMainRun };

export const alarms: Command = (argv, io) => runAlarms(argv, io, realAlarmsSources);
export default alarms;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

export async function runAlarms(argv: string[], io: Io, sources: AlarmsSources): Promise<number> {
  const out = cleanedIo(io);
  const json = hasJsonFlag(argv);
  const args = readArgs(argv, ['node', 'from'], ['json']);
  if (args.error) return invocation(out, args.error, json);
  const verb = args.rest[0];
  const words = args.rest.slice(1);
  if (verb === 'export' || verb === 'ack') {
    const caller = callerOf(io);
    if (caller.kind === 'seat') {
      const message = `a seat neither reads nor acknowledges its machine's alarms; this call is ${describeCaller(caller)}`;
      if (json) writeJsonError(out, 'alarms.refused', message, null);
      else out.stderr(`team alarms: ${message}\n`);
      // exit: alarms.refused
      return 1;
    }
  }
  if (verb === 'export') {
    if (words.length > 0) return invocation(out, `unexpected "${plainLine(words[0]!)}"`, json);
    const now = sources.now();
    const publicKey = alarmPublicKeyPem(sources.home);
    const waiting = alarmsForExport(sources.home, now, createPublicKey(publicKey));
    noteFetched(sources.home, now);
    const doc = { format: 1, machine: hostname(), public_key: publicKey, standing: ALARM_PIN_STANDING, alarms: waiting };
    if (json) writeJson(out, 'team.alarms.export', doc);
    else out.stdout(waiting.length === 0 ? 'no alarms wait\n' : `${waiting.map((one) => `${one.payload.id}: ${one.payload.text}`).join('\n')}\n`);
    // exit: alarms.export
    return 0;
  }
  if (verb === 'ack') {
    const ids = words;
    if (ids.length === 0) return invocation(out, 'at least one alarm id is required', json);
    const bad = ids.find((id) => !ID.test(id));
    if (bad !== undefined) return invocation(out, `"${plainLine(bad)}" is not an alarm id`, json);
    const acked = ackAlarms(sources.home, ids, sources.now());
    if (json) writeJson(out, 'team.alarms.ack', { format: 1, acked });
    else out.stdout(`${String(acked)} acknowledged\n`);
    // exit: alarms.ack
    return 0;
  }
  if (verb === 'pull') {
    if (words.length > 0) return invocation(out, `unexpected "${plainLine(words[0]!)}"`, json);
    const named = args.values.node;
    const from = args.values.from;
    if ((named === undefined) !== (from === undefined)) return invocation(out, '--node and --from go together', json);
    let nodes: { node: string; target: string; entities: string[] }[];
    if (named !== undefined && from !== undefined) {
      const parsed = parseAlarmSourcesValue(`${named}=${from}`);
      if (parsed === null || parsed.length !== 1) return invocation(out, alarmSourcesValueProblem(`${named}=${from}`) ?? 'not a machine name and ssh target', json);
      nodes = parsed.map((one) => ({ ...one, entities: localEntities(sources.home) }));
    } else {
      nodes = configuredMachines(sources.home, sources.now());
    }
    // Each machine's alarms, then, for each entity that lists it, its main orchestrator outbox.
    // A machine that cannot answer the second (an older build there) keeps its alarms: the
    // outbox's own error is on the line and does not fail the pull.
    const results = nodes.map((one) => ({
      ...pullOne(sources, one.node, one.target),
      main: sources.remoteMain === undefined ? [] : one.entities.map((entity) => pullMainOutbox({
        home: sources.home, node: one.node, target: one.target, entity, run: sources.remoteMain!,
        pin: { read: () => readPin(sources.home, one.node)?.public_key ?? null, make: (key) => writePin(sources.home, one.node, { public_key: key, pinned_at: sources.now().toISOString(), owner_signed: false }) },
      })),
    }));
    if (json) writeJson(out, 'team.alarms.pull', { format: 1, standing: ALARM_PIN_STANDING, machines: results });
    else if (results.length === 0) out.stdout('no machine is configured: no entity sets alarm-sources\n');
    else for (const one of results) out.stdout(`${pullLine(one)}\n`);
    const failed = results.some((one) => one.error !== null);
    // exit: alarms.pull
    return failed ? 1 : 0;
  }
  if (verb === 'list') {
    if (words.length > 0) return invocation(out, `unexpected "${plainLine(words[0]!)}"`, json);
    const records = readPulledAlarms(sources.home);
    if (json) writeJson(out, 'team.alarms.list', { format: 1, alarms: records });
    else out.stdout(records.length === 0 ? 'no alarms recorded\n' : `${records.map((r) => `${r.at} [${r.node}] ${r.id} -> ${r.recipient}: ${r.text}`).join('\n')}\n`);
    // exit: alarms.list
    return 0;
  }
  return invocation(out, verb === undefined ? 'a verb is required: export, ack, pull or list' : `unknown verb "${plainLine(verb)}"`, json);
}

/** The machines every entity on this machine names in its alarm-sources policy, once each. */
export function configuredNodes(home: string, now: Date): { node: string; target: string }[] {
  return configuredMachines(home, now).map(({ node, target }) => ({ node, target }));
}

/** The entities this machine's teams name. */
function localEntities(home: string): string[] {
  try {
    return [...new Set(Object.values(readTeams(home)).map((team) => team.entity).filter((entity): entity is string => entity !== null))].sort();
  } catch {
    return [];
  }
}

/** The machines of each entity (its alarm-sources policy: the machines whose alarm outbox and
 *  main orchestrator outbox this machine pulls), once each, with the entities that list it. */
export function configuredMachines(home: string, now: Date): { node: string; target: string; entities: string[] }[] {
  const seen = new Map<string, { target: string; entities: string[] }>();
  for (const entity of localEntities(home)) {
    const sources = resolveAlarmSources(home, entity, now);
    if (!sources.ok) continue;
    for (const one of sources.nodes) {
      const held = seen.get(one.node);
      if (held === undefined) seen.set(one.node, { target: one.target, entities: [entity] });
      else if (!held.entities.includes(entity)) held.entities.push(entity);
    }
  }
  return [...seen.entries()].map(([node, held]) => ({ node, target: held.target, entities: held.entities }));
}

export type PullResult = { node: string; imported: number; already: number; refused: string[]; acked: number; pin: 'pinned' | 'matched' | 'mismatch' | null; error: string | null };

type Pin = { public_key: string; pinned_at: string; owner_signed: false };

function pinPath(home: string, node: string): string {
  return join(machineConfigDir(home), 'alarm-pins', `${node}.json`);
}

function readPin(home: string, node: string): Pin | null {
  try {
    const parsed = JSON.parse(readFileSync(pinPath(home, node), 'utf8')) as Partial<Pin>;
    return typeof parsed.public_key === 'string' && typeof parsed.pinned_at === 'string' ? { public_key: parsed.public_key, pinned_at: parsed.pinned_at, owner_signed: false } : null;
  } catch {
    return null;
  }
}

function writePin(home: string, node: string, pin: Pin): boolean {
  const path = pinPath(home, node);
  try {
    mkdirSync(join(machineConfigDir(home), 'alarm-pins'), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(pin, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    return true;
  } catch {
    return false;
  }
}

/** One machine's pull: read, check, write, acknowledge. Nothing is acknowledged that was not
 *  written or already present in the orchestrator's mailbox. */
export function pullOne(sources: AlarmsSources, node: string, target: string): PullResult {
  const result: PullResult = { node, imported: 0, already: 0, refused: [], acked: 0, pin: null, error: null };
  const read = sources.remote(target, ['export', '--json']);
  if (!read.ok) return { ...result, error: `the machine could not be read: ${read.why}` };
  let doc: { public_key?: unknown; alarms?: unknown };
  try {
    doc = JSON.parse(read.stdout) as { public_key?: unknown; alarms?: unknown };
  } catch {
    return { ...result, error: 'the machine answered with something that is not its alarm export' };
  }
  if (typeof doc.public_key !== 'string' || !Array.isArray(doc.alarms)) return { ...result, error: 'the machine answered with something that is not its alarm export' };
  const pinned = readPin(sources.home, node);
  if (pinned === null) {
    if (!writePin(sources.home, node, { public_key: doc.public_key, pinned_at: sources.now().toISOString(), owner_signed: false })) {
      return { ...result, error: 'the machine key could not be pinned' };
    }
    result.pin = 'pinned';
  } else if (pinned.public_key.trim() !== doc.public_key.trim()) {
    return { ...result, pin: 'mismatch', error: `the machine's key is not the one pinned on ${pinned.pinned_at}: nothing was taken` };
  } else {
    result.pin = 'matched';
  }
  let key;
  try {
    key = createPublicKey(doc.public_key);
  } catch {
    return { ...result, error: "the machine's key cannot be read" };
  }
  let teams: ReturnType<typeof readTeams>;
  try {
    teams = readTeams(sources.home);
  } catch (error) {
    return { ...result, error: `this machine's registry cannot be read: ${(error as Error).message}` };
  }
  const taken: string[] = [];
  for (const raw of doc.alarms as unknown[]) {
    if (!isSignedAlarm(raw) || !verifyAlarm(raw, key)) {
      result.refused.push(`${isSignedAlarm(raw) ? raw.payload.id : 'a record'}: the signature does not verify`);
      continue;
    }
    const alarm: SignedAlarm = raw;
    const recipient = alarmRecipientOf(teams, alarm.payload);
    if (recipient === null) {
      result.refused.push(`${alarm.payload.id}: no main team of the entity ${alarm.payload.entity} is registered on this machine`);
      continue;
    }
    // The recipient's real inbox: the signed runtime notice its watch wakes it for, named by a
    // UUID that is the same for the same alarm, so a second pull finds the first.
    const written = writeRuntimeNotice({
      home: sources.home, root: recipient.root, session: recipient.session, lead: recipient.seat, id: alarmNoticeId(node, alarm.payload.id), at: alarm.payload.at,
      importedAlarm: true,
      body: `${alarm.payload.text} (from ${node}, alarm ${alarm.payload.id}; ${ALARM_PIN_STANDING})`,
    });
    if (!written.ok) {
      result.refused.push(`${alarm.payload.id}: ${written.reason}`);
      continue;
    }
    if (written.existing === true) result.already += 1;
    else {
      result.imported += 1;
      recordPulledAlarm(sources.home, {
        id: alarm.payload.id,
        node,
        entity: alarm.payload.entity,
        team: alarm.payload.project,
        in_project: alarm.payload.in_project ?? null,
        seat: alarm.payload.seat,
        recipient: `${recipient.seat}@${recipient.team}`,
        at: alarm.payload.at,
        text: alarm.payload.text,
      });
    }
    taken.push(alarm.payload.id);
  }
  if (taken.length > 0) {
    const ack = sources.remote(target, ['ack', ...taken, '--json']);
    if (!ack.ok) return { ...result, error: `the alarms were written but not acknowledged: ${ack.why}; the next pull finds them already written` };
    try {
      const parsed = JSON.parse(ack.stdout) as { acked?: unknown };
      result.acked = typeof parsed.acked === 'number' ? parsed.acked : 0;
    } catch {
      result.acked = 0;
    }
  }
  return result;
}

type AlarmRecipient = { root: string; session: string; seat: string; team: string };

/** Routes a pulled alarm to its project's grand orchestrator on this machine when `in_project`
 *  names a project with a local grand team (team name equals the project, unique lead); falls back
 *  to the entity's main orchestrator when the team has no project, is an old-format alarm with no
 *  `in_project`, or no grand orchestrator runs on this machine. */
function alarmRecipientOf(teams: Record<string, TeamRecord>, payload: SignedAlarm['payload']): AlarmRecipient | null {
  if (payload.in_project !== undefined && payload.in_project !== '') {
    let wantProjectId: string | null = null;
    try { wantProjectId = projectIdOf(payload.in_project); } catch { wantProjectId = null; }
    if (wantProjectId !== null) {
      const grandMatches = Object.values(teams).filter((t) => {
        if (t.entity !== payload.entity) return false;
        let teamSlug: string | null = null;
        try { teamSlug = projectIdOf(t.project); } catch { teamSlug = null; }
        if (t.project !== payload.in_project && teamSlug !== wantProjectId) return false;
        if (t.projectId !== null && t.projectId !== wantProjectId) return false;
        return t.roster.filter((entry) => entry.leads === true).length === 1;
      });
      if (grandMatches.length === 1) {
        const hit = grandMatches[0]!;
        const lead = hit.roster.find((entry) => entry.leads === true)!;
        return { root: hit.root, session: hit.session, seat: lead.seat, team: hit.project };
      }
    }
  }
  const memberId = Object.keys(teams).find((id) => teams[id]?.entity === payload.entity);
  const main = memberId === undefined ? null : entityOrchestratorOf(teams, memberId);
  if (main === null) return null;
  const teamName = teams[main.team]?.project ?? payload.entity;
  return { root: main.root, session: main.session, seat: main.seat, team: teamName };
}

export type PulledAlarmRecord = {
  id: string;
  node: string;
  entity: string;
  team: string;
  in_project: string | null;
  seat: string;
  recipient: string;
  at: string;
  text: string;
};

function alarmLogPath(home: string): string {
  return join(machineConfigDir(home), 'alarm-log.jsonl');
}

function recordPulledAlarm(home: string, entry: PulledAlarmRecord): void {
  try {
    mkdirSync(machineConfigDir(home), { recursive: true, mode: 0o700 });
    appendFileSync(alarmLogPath(home), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Best-effort index for `team alarms list`; delivery to the recipient's inbox already succeeded.
  }
}

function readPulledAlarms(home: string): PulledAlarmRecord[] {
  try {
    const raw = readFileSync(alarmLogPath(home), 'utf8');
    const out: PulledAlarmRecord[] = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line) as Partial<PulledAlarmRecord>;
        if (typeof parsed.id === 'string' && typeof parsed.node === 'string' && typeof parsed.recipient === 'string' && typeof parsed.text === 'string') {
          out.push({
            id: parsed.id,
            node: parsed.node,
            entity: typeof parsed.entity === 'string' ? parsed.entity : '',
            team: typeof parsed.team === 'string' ? parsed.team : '',
            in_project: typeof parsed.in_project === 'string' ? parsed.in_project : null,
            seat: typeof parsed.seat === 'string' ? parsed.seat : '',
            recipient: parsed.recipient,
            at: typeof parsed.at === 'string' ? parsed.at : '',
            text: parsed.text,
          });
        }
      } catch {
        continue;
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** The notice id for one alarm from one machine: UUID-shaped, the same every time. */
export function alarmNoticeId(node: string, alarmId: string): string {
  const hex = createHash('sha256').update(`alarm\0${node}\0${alarmId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function pullLine(one: PullResult & { main?: MainPullResult[] }): string {
  const pin = one.pin === 'pinned' ? `; key pinned now (${ALARM_PIN_STANDING})` : one.pin === 'matched' ? `; ${ALARM_PIN_STANDING}` : '';
  const main = (one.main ?? []).filter((entry) => entry.allowed !== false).map((entry) => entry.error !== null
    ? `; main orchestrator outbox of ${entry.entity}: ${entry.error}`
    : `; messages for ${entry.entity}: ${String(entry.imported)} imported, ${String(entry.already)} already in the mailbox, ${String(entry.acked)} acknowledged${entry.refused.length === 0 ? '' : `, refused: ${entry.refused.join('; ')}`}`).join('');
  if (one.error !== null) return `${one.node}: ${one.error}${main}`;
  const refused = one.refused.length === 0 ? '' : `; refused: ${one.refused.join('; ')}`;
  return `${one.node}: ${String(one.imported)} imported, ${String(one.already)} already in the mailbox, ${String(one.acked)} acknowledged${refused}${pin}${main}`;
}

function invocation(io: Io, message: string, json: boolean): number {
  if (json) writeJsonError(io, 'alarms.invocation', message, null);
  else io.stderr(`team alarms: ${message}\n${USAGE}`);
  // exit: alarms.invocation
  return 2;
}
