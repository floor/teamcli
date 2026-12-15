// The alarm outbox: alarms ("climbs") a team on this machine could not deliver because the
// entity's main orchestrator runs on another machine. Each is one signed record, named by the
// climb's own id, so an episode's alarm is kept once however often its climb is tried again.
//
// The record is signed with this machine's message key (an Ed25519 pair held by the user the
// daemon runs as). The machine that pulls the outbox pins the public key the first time it sees
// it; that pin is not yet signed by the owner (a follow-up), and `team doctor` says so.
//
// The machine that hosts the entity's orchestrator pulls with `team alarms pull`, over the ssh
// access it already has, and acknowledges what it took. An acknowledged alarm stays on disk with
// its mark; nothing here deletes.
import { createPublicKey, type KeyObject } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { renameSync, writeFileSync } from '../host/guarded-fs.ts';
import { createExclusive } from '../queue/durable.ts';
import { messageKeyOf, signDomain, verifyDomain, type Json } from '../store/keys.ts';

/** The signing domain of an alarm: never a message, a receipt or an approval. */
export const ALARM_DOMAIN = 'team-alarm-v1\n';

/** The words `team doctor` and the record give for the key's standing until the owner signs it. */
export const ALARM_PIN_STANDING = "signed by the server's machine key, pin not yet owner-signed";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

export type AlarmPayload = {
  /** Preserve an entity-main destination even when the source belongs to a project. */
  entity_main?: true;
  v: 1;
  kind: 'alarm';
  /** The climb's own id: one per episode. */
  id: string;
  /** The entity whose main orchestrator the alarm is for. */
  entity: string;
  /** The team the alarm is about, and the seat it names. */
  project: string;
  seat: string;
  text: string;
  at: string;
  /** Source session, captured by the watch for team-idle alarms. */
  session?: string;
  /** The project the team belongs to (`project_id` / `in_project`), when it sits in a project. */
  in_project?: string;
  /** This machine's name, for the reader: never an address. */
  machine: string;
  /** Exact externally granted recipient; the pulling machine must not reroute it. */
  external_alarm?: { target: string };
};

export type SignedAlarm = { payload: AlarmPayload; signature: string };

export function alarmOutboxDir(home: string): string {
  return join(machineConfigDir(home), 'alarm-outbox');
}

/** This machine's alarm public key, as SPKI PEM: what the pulling machine pins. */
export function alarmPublicKeyPem(home: string): string {
  return createPublicKey(messageKeyOf(home)).export({ type: 'spki', format: 'pem' }).toString();
}

export function signAlarm(home: string, payload: AlarmPayload): SignedAlarm {
  return { payload, signature: signDomain(ALARM_DOMAIN, payload as unknown as Json, messageKeyOf(home)) };
}

export function verifyAlarm(alarm: SignedAlarm, publicKey: KeyObject): boolean {
  return verifyDomain(ALARM_DOMAIN, alarm.payload as unknown as Json, alarm.signature, publicKey);
}

/** Whether a parsed value is a signed alarm of this shape; never a judgement of its signature. */
export function isSignedAlarm(value: unknown): value is SignedAlarm {
  if (value === null || typeof value !== 'object') return false;
  const { payload, signature } = value as { payload?: Record<string, unknown>; signature?: unknown };
  if (typeof signature !== 'string' || payload === undefined || payload === null || typeof payload !== 'object') return false;
  return payload.v === 1 && payload.kind === 'alarm' && typeof payload.id === 'string' && ID.test(payload.id)
    && (payload.entity_main === undefined || payload.entity_main === true)
    && (payload.external_alarm === undefined || (payload.external_alarm !== null && typeof payload.external_alarm === 'object'
      && !Array.isArray(payload.external_alarm) && Object.keys(payload.external_alarm).join(',') === 'target'
      && typeof (payload.external_alarm as Record<string, unknown>).target === 'string'
      && /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9-]{0,63}$/.test((payload.external_alarm as { target: string }).target)))
    && (payload.session === undefined || typeof payload.session === 'string')
    && (payload.in_project === undefined || typeof payload.in_project === 'string')
    && ['entity', 'project', 'seat', 'text', 'at', 'machine'].every((field) => typeof payload[field] === 'string');
}

/**
 * Keeps one alarm in the outbox, signed, once per id: a second try of the same episode finds the
 * first. `failed` when the id is not a file name or the record cannot be written.
 */
export function queueAlarm(home: string, input: Omit<AlarmPayload, 'v' | 'kind' | 'machine'> & { machine?: string }): 'queued' | 'exists' | 'failed' {
  if (!ID.test(input.id)) return 'failed';
  const payload: AlarmPayload = { v: 1, kind: 'alarm', id: input.id, entity: input.entity, project: input.project, seat: input.seat, text: input.text, at: input.at, machine: input.machine ?? hostname(),
    ...(input.entity_main === undefined ? {} : { entity_main: true }),
    ...(input.external_alarm === undefined ? {} : { external_alarm: input.external_alarm }),
    ...(input.session === undefined ? {} : { session: input.session }),
    ...(input.in_project === undefined ? {} : { in_project: input.in_project }) };
  let signed: SignedAlarm;
  try {
    signed = signAlarm(home, payload);
  } catch {
    return 'failed';
  }
  const made = createExclusive(join(alarmOutboxDir(home), `${input.id}.json`), `${JSON.stringify(signed)}\n`);
  return made === 'created' ? 'queued' : made === 'exists' ? 'exists' : 'failed';
}

/** The alarms not yet acknowledged, oldest first. An unreadable record is left out. */
export function waitingAlarms(home: string, ids?: readonly string[]): SignedAlarm[] {
  const dir = alarmOutboxDir(home);
  let names: string[];
  try {
    names = ids === undefined ? readdirSync(dir) : ids.filter(id => ID.test(id)).map(id => `${id}.json`);
  } catch {
    return [];
  }
  const out: SignedAlarm[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const id = name.slice(0, -'.json'.length);
    if (existsSync(join(dir, `${id}.acked`)) || existsSync(join(dir, `${id}.superseded`))) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
      if (isSignedAlarm(parsed) && parsed.payload.id === id) out.push(parsed);
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => (a.payload.at < b.payload.at ? -1 : a.payload.at > b.payload.at ? 1 : 0));
}

/** Marks these ids taken. Returns how many were waiting and are now marked. */
export function ackAlarms(home: string, ids: readonly string[], now: Date): number {
  const dir = alarmOutboxDir(home);
  let marked = 0;
  for (const id of ids) {
    if (!ID.test(id) || !existsSync(join(dir, `${id}.json`))) continue;
    if (createExclusive(join(dir, `${id}.acked`), `${now.toISOString()}\n`) === 'created') marked += 1;
  }
  return marked;
}

/** The source proved the work named by this alarm no longer waits. Keep the signed record for audit. */
export function supersedeIdleAlarm(home: string, id: string, now: Date): void {
  if (!ID.test(id)) return;
  createExclusive(join(alarmOutboxDir(home), `${id}.superseded`), `${now.toISOString()} no unread mail remains\n`);
}

const FETCHED = '.fetched';

/** Records that another machine read the outbox now. Best effort. */
export function noteFetched(home: string, now: Date): void {
  const dir = alarmOutboxDir(home);
  if (!existsSync(dir)) return;
  const path = join(dir, FETCHED);
  try {
    writeFileSync(`${path}.tmp`, `${now.toISOString()}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  } catch {
    // The doctor row reads "never fetched" until a write lands.
  }
}

/** How many alarms wait, and when the outbox was last read, or null for never. */
export function outboxStanding(home: string): { waiting: number; lastFetched: string | null } {
  let lastFetched: string | null = null;
  try {
    const text = readFileSync(join(alarmOutboxDir(home), FETCHED), 'utf8').trim();
    lastFetched = Number.isFinite(Date.parse(text)) ? text : null;
  } catch {
    lastFetched = null;
  }
  return { waiting: waitingAlarms(home).length, lastFetched };
}
