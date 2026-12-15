// The shared alarm receiver. Pull and follow use the same pin, signature, routing and
// exact external-recipient checks, and the same deterministic durable mailbox identity.
import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALARM_PIN_STANDING, isSignedAlarm, verifyAlarm, type SignedAlarm } from './outbox.ts';
import { readAlarmPin, writeAlarmPin } from './pin.ts';
import { entityOrchestratorOf } from '../bus/seats.ts';
import { writeRuntimeNotice } from '../send/endpoint-notice.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { appendFileSync, mkdirSync } from '../host/guarded-fs.ts';
import { projectIdOf } from '../registry/projects.ts';
import { readTeams, type TeamRecord } from '../registry/teams.ts';

export function pinAlarmSource(home: string, node: string, publicKey: string, now: Date):
  | { ok: true; key: KeyObject; pin: 'pinned' | 'matched' }
  | { ok: false; pin: 'pinned' | 'matched' | 'mismatch' | null; error: string } {
  const pinned = readAlarmPin(home, node);
  let pin: 'pinned' | 'matched';
  if (pinned === null) {
    if (!writeAlarmPin(home, node, { public_key: publicKey, pinned_at: now.toISOString(), owner_signed: false }))
      return { ok: false, pin: null, error: 'the machine key could not be pinned' };
    pin = 'pinned';
  } else if (pinned.public_key.trim() !== publicKey.trim()) {
    return { ok: false, pin: 'mismatch', error: `the machine's key is not the one pinned on ${pinned.pinned_at}: nothing was taken` };
  } else pin = 'matched';
  try { return { ok: true, key: createPublicKey(publicKey), pin }; }
  catch { return { ok: false, pin, error: "the machine's key cannot be read" }; }
}

export function deliverAlarm(input: { home: string; node: string; key: KeyObject; raw: unknown; via?: 'stream' | 'pull'; teams?: Record<string, TeamRecord> }):
  | { ok: true; id: string; existing: boolean }
  | { ok: false; reason: string } {
  const { home, node, key, raw } = input;
  if (!isSignedAlarm(raw) || !verifyAlarm(raw, key))
    return { ok: false, reason: `${isSignedAlarm(raw) ? raw.payload.id : 'a record'}: the signature does not verify` };
  const alarm: SignedAlarm = raw;
  let teams: Record<string, TeamRecord>;
  try { teams = input.teams ?? readTeams(home); }
  catch (error) { return { ok: false, reason: `this machine's registry cannot be read: ${(error as Error).message}` }; }
  const recipient = alarmRecipientOf(teams, alarm.payload);
  if (recipient === null) return { ok: false, reason: `${alarm.payload.id}: no main team of the entity ${alarm.payload.entity} is registered on this machine` };
  if (alarm.payload.external_alarm !== undefined) {
    const loaded = readTeamConfigForMail(recipient.root, { home });
    const seats = loaded.ok ? loaded.team.seats.filter(seat => seat.name === recipient.seat) : [];
    if (`${recipient.seat}@${recipient.team}` !== alarm.payload.external_alarm.target || alarm.payload.in_project !== undefined
      || !loaded.ok || loaded.team.entity !== alarm.payload.entity || loaded.team.session !== recipient.session
      || loaded.team.project !== recipient.team || seats.length !== 1 || seats[0]!.human || seats[0]!.role === 'owner' || recipient.seat === 'owner')
      return { ok: false, reason: `${alarm.payload.id}: the exact external alarm recipient is unavailable or owner-reserved` };
  }
  const written = writeRuntimeNotice({ home, root: recipient.root, session: recipient.session, lead: recipient.seat,
    id: alarmNoticeId(node, alarm.payload.id), at: alarm.payload.at, importedAlarm: true,
    body: `${alarm.payload.text} (from ${node}, alarm ${alarm.payload.id}; ${ALARM_PIN_STANDING})` });
  if (!written.ok) return { ok: false, reason: `${alarm.payload.id}: ${written.reason}` };
  if (written.existing !== true) recordPulledAlarm(home, { id: alarm.payload.id, node, entity: alarm.payload.entity,
    via: input.via ?? 'pull', team: alarm.payload.project, in_project: alarm.payload.in_project ?? null, seat: alarm.payload.seat,
    recipient: `${recipient.seat}@${recipient.team}`, at: alarm.payload.at, text: alarm.payload.text });
  return { ok: true, id: alarm.payload.id, existing: written.existing === true };
}

type AlarmRecipient = { root: string; session: string; seat: string; team: string };

/** Routes a pulled alarm to its project's grand orchestrator on this machine when `in_project`
 *  names a project with a local grand team (team name equals the project, unique lead); falls back
 *  to the entity's main orchestrator when the team has no project, is an old-format alarm with no
 *  `in_project`, or no grand orchestrator runs on this machine. */
export function alarmRecipientOf(teams: Record<string, TeamRecord>, payload: SignedAlarm['payload']): AlarmRecipient | null {
  if (payload.entity_main !== true && payload.in_project !== undefined && payload.in_project !== '') {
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
  /** Local delivery provenance, outside the source signature. Absent for older imports. */
  via?: 'stream' | 'pull';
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

export function recordPulledAlarm(home: string, entry: PulledAlarmRecord): void {
  try {
    mkdirSync(machineConfigDir(home), { recursive: true, mode: 0o700 });
    appendFileSync(alarmLogPath(home), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Best-effort index for `team alarms list`; delivery to the recipient's inbox already succeeded.
  }
}

export function readPulledAlarms(home: string): PulledAlarmRecord[] {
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
            ...(parsed.via === 'stream' || parsed.via === 'pull' ? { via: parsed.via } : {}),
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
