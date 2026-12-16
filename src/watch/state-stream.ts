// Unified seat-state and team-lifecycle event stream (0.5.x slice 3):
// One emitter writes signed `seat.state.changed` and `team.lifecycle.changed` records into a
// dedicated durable outbox (`<machineConfigDir(home)>/state-outbox`), separate from `alarm-outbox`
// so `team alarms pull` (`isSignedAlarm`, `team-alarm-v1`) stays intact while every machine
// (local or remote) emits the full state stream for workflow consumers.
//
// Invariants:
// - One event per state transition per seat (episode deduplication); never repeated while the state holds.
// - A paused, stopped, or down team emits zero `seat.state.changed` events.
// - A turn end emits `idle`, never `done`. `done` comes only from an explicit task-completion record
//   keyed by `taskId` under `<teamRoot>/.agents/completions/<taskId>.json`.
// - Quota notices stay separate (never turned into `blocked`).
import { createHash, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { queueAlarm } from '../alarms/outbox.ts';
import { writeRuntimeMailboxRecord } from '../bus/owner.ts';
import { readEntityOrchestrator } from '../bus/seats.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { createExclusive } from '../queue/durable.ts';
import { readTeams, teamIdOf } from '../registry/teams.ts';
import { messageKeyOf, messageKeyState, signDomain, verifyDomain, type Json } from '../store/keys.ts';

/** Signing domain for state-stream events: distinct from alarms, messages, receipts, and approvals. */
export const STATE_EVENT_DOMAIN = 'team-state-event-v1\n';

/** Retention cap for acknowledged state-outbox events: acked events older than 7 days are pruned. */
export const STATE_OUTBOX_RETENTION_DAYS = 7;

/** Retention cap for acknowledged state-outbox events: at most 500 acked events are kept. */
export const STATE_OUTBOX_MAX_ACKED_FILES = 500;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

export const BLOCKED_REASONS = ['trust', 'permission', 'login', 'provider error', 'rate limit'] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

export const SEAT_STATES = ['blocked', 'working', 'idle', 'done'] as const;
export type SeatStateKind = (typeof SEAT_STATES)[number];

export const TEAM_LIFECYCLE_STATES = ['up', 'down', 'paused', 'stopped'] as const;
export type TeamLifecycleKind = (typeof TEAM_LIFECYCLE_STATES)[number];

export type SeatStateChangedPayload = {
  v: 1;
  kind: 'seat.state.changed';
  id: string;
  team: string;
  session: string;
  seat: string;
  state: SeatStateKind;
  reason?: BlockedReason;
  excerpt?: string;
  taskId?: string;
  at: string;
  machine: string;
  entity?: string;
  in_project?: string;
};

export type TeamLifecycleChangedPayload = {
  v: 1;
  kind: 'team.lifecycle.changed';
  id: string;
  team: string;
  session: string;
  state: TeamLifecycleKind;
  at: string;
  machine: string;
  entity?: string;
  in_project?: string;
};

export type StateStreamPayload = SeatStateChangedPayload | TeamLifecycleChangedPayload;
export type SignedStateEvent = { payload: StateStreamPayload; signature: string };

export type SeatStateObservation =
  | { state: 'blocked'; reason: BlockedReason; excerpt?: string }
  | { state: 'working' }
  | { state: 'idle' };

export type TaskCompletionRecord = {
  v: 1;
  taskId: string;
  seat: string;
  at: string;
  summary?: string;
};

export function stateOutboxDir(home: string): string {
  return join(machineConfigDir(home), 'state-outbox');
}

/** Persisted dedupe ledger stored beside `state-outbox` so episode memory survives restarts and child processes. */
export function stateOutboxDedupePath(home: string): string {
  return join(machineConfigDir(home), 'state-outbox-dedupe.json');
}

type PersistedDedupe = {
  v: 1;
  seats: Record<string, string>;
  lifecycles: Record<string, TeamLifecycleKind>;
};

function readPersistedDedupe(home: string): PersistedDedupe {
  const path = stateOutboxDedupePath(home);
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PersistedDedupe>;
    const seats: Record<string, string> = {};
    if (raw.seats && typeof raw.seats === 'object') {
      for (const [k, v] of Object.entries(raw.seats)) {
        if (typeof v === 'string') seats[k] = v;
      }
    }
    const lifecycles: Record<string, TeamLifecycleKind> = {};
    if (raw.lifecycles && typeof raw.lifecycles === 'object') {
      for (const [k, v] of Object.entries(raw.lifecycles)) {
        if (typeof v === 'string' && (TEAM_LIFECYCLE_STATES as readonly string[]).includes(v)) {
          lifecycles[k] = v as TeamLifecycleKind;
        }
      }
    }
    return { v: 1, seats, lifecycles };
  } catch {
    return { v: 1, seats: {}, lifecycles: {} };
  }
}

function writePersistedDedupe(home: string, state: PersistedDedupe): void {
  const path = stateOutboxDedupePath(home);
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.state-outbox-dedupe.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Best-effort persistence: never fail event emission on a transient write error.
  }
}

export function completionsDir(root: string): string {
  return join(root, '.agents', 'completions');
}

export function signStateEvent(home: string, payload: StateStreamPayload): SignedStateEvent {
  return { payload, signature: signDomain(STATE_EVENT_DOMAIN, payload as unknown as Json, messageKeyOf(home)) };
}

export function verifyStateEvent(event: SignedStateEvent, publicKey: KeyObject): boolean {
  return verifyDomain(STATE_EVENT_DOMAIN, event.payload as unknown as Json, event.signature, publicKey);
}

export function isSignedStateEvent(value: unknown): value is SignedStateEvent {
  if (value === null || typeof value !== 'object') return false;
  const { payload, signature } = value as { payload?: Record<string, unknown>; signature?: unknown };
  if (typeof signature !== 'string' || payload === undefined || payload === null || typeof payload !== 'object') return false;
  if (payload.v !== 1 || typeof payload.id !== 'string' || !ID.test(payload.id)) return false;
  if (!['team', 'session', 'at', 'machine'].every((field) => typeof payload[field] === 'string')) return false;
  if (payload.entity !== undefined && typeof payload.entity !== 'string') return false;
  if (payload.in_project !== undefined && typeof payload.in_project !== 'string') return false;
  if (payload.kind === 'team.lifecycle.changed') {
    return typeof payload.state === 'string' && (TEAM_LIFECYCLE_STATES as readonly string[]).includes(payload.state);
  }
  if (payload.kind === 'seat.state.changed') {
    if (typeof payload.seat !== 'string' || payload.seat === '') return false;
    if (typeof payload.state !== 'string' || !(SEAT_STATES as readonly string[]).includes(payload.state)) return false;
    if (payload.state === 'blocked') {
      if (typeof payload.reason !== 'string' || !(BLOCKED_REASONS as readonly string[]).includes(payload.reason)) return false;
    } else if (payload.reason !== undefined) {
      return false;
    }
    if (payload.state === 'done') {
      if (typeof payload.taskId !== 'string' || !ID.test(payload.taskId)) return false;
    } else if (payload.taskId !== undefined) {
      return false;
    }
    if (payload.excerpt !== undefined && typeof payload.excerpt !== 'string') return false;
    return true;
  }
  return false;
}

export function queueStateEvent(home: string, payload: StateStreamPayload): 'queued' | 'exists' | 'failed' {
  if (!ID.test(payload.id)) return 'failed';
  let signed: SignedStateEvent;
  try {
    signed = signStateEvent(home, payload);
  } catch {
    return 'failed';
  }
  const made = createExclusive(join(stateOutboxDir(home), `${payload.id}.json`), `${JSON.stringify(signed)}\n`);
  if (made === 'created') {
    const atMs = Date.parse(payload.at);
    pruneAckedStateEvents(home, Number.isFinite(atMs) ? new Date(atMs) : new Date());
  }
  return made === 'created' ? 'queued' : made === 'exists' ? 'exists' : 'failed';
}

/** Waiting (unacknowledged) state-stream events, oldest first. */
export function waitingStateEvents(home: string): SignedStateEvent[] {
  const dir = stateOutboxDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: SignedStateEvent[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const id = name.slice(0, -'.json'.length);
    if (existsSync(join(dir, `${id}.acked`))) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
      if (isSignedStateEvent(parsed) && parsed.payload.id === id) out.push(parsed);
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => (a.payload.at < b.payload.at ? -1 : a.payload.at > b.payload.at ? 1 : a.payload.id < b.payload.id ? -1 : a.payload.id > b.payload.id ? 1 : 0));
}

/** Marks state-stream event ids acknowledged and enforces the acked retention cap. Returns how many were newly marked. */
export function ackStateEvents(home: string, ids: readonly string[], now: Date): number {
  const dir = stateOutboxDir(home);
  let marked = 0;
  for (const id of ids) {
    if (!ID.test(id) || !existsSync(join(dir, `${id}.json`))) continue;
    if (createExclusive(join(dir, `${id}.acked`), `${now.toISOString()}\n`) === 'created') marked += 1;
  }
  pruneAckedStateEvents(home, now);
  return marked;
}

/**
 * Prunes acknowledged state-outbox events older than `maxAgeDays` (default {@link STATE_OUTBOX_RETENTION_DAYS})
 * or beyond `maxAcked` files (default {@link STATE_OUTBOX_MAX_ACKED_FILES}), oldest first.
 * Unacknowledged events are never pruned.
 */
export function pruneAckedStateEvents(
  home: string,
  now: Date = new Date(),
  options: { maxAgeDays?: number; maxAcked?: number } = {},
): number {
  const dir = stateOutboxDir(home);
  const maxAgeDays = options.maxAgeDays ?? STATE_OUTBOX_RETENTION_DAYS;
  const maxAcked = options.maxAcked ?? STATE_OUTBOX_MAX_ACKED_FILES;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const acked: { id: string; ackedMs: number }[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!ID.test(id)) continue;
    const ackPath = join(dir, `${id}.acked`);
    if (!existsSync(ackPath)) continue;
    let ackedMs = Number.NaN;
    try {
      ackedMs = Date.parse(readFileSync(ackPath, 'utf8').trim());
    } catch {
      // fall through to mtime
    }
    if (!Number.isFinite(ackedMs)) {
      try {
        ackedMs = statSync(ackPath).mtimeMs;
      } catch {
        continue;
      }
    }
    acked.push({ id, ackedMs });
  }
  if (acked.length === 0) return 0;
  acked.sort((a, b) => (a.ackedMs !== b.ackedMs ? a.ackedMs - b.ackedMs : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cutoffMs = now.getTime() - maxAgeDays * 86_400_000;
  const toDelete = new Set<string>();
  const kept: { id: string; ackedMs: number }[] = [];
  for (const entry of acked) {
    if (entry.ackedMs < cutoffMs) toDelete.add(entry.id);
    else kept.push(entry);
  }
  const excess = kept.length - maxAcked;
  if (excess > 0) {
    for (let i = 0; i < excess; i += 1) toDelete.add(kept[i]!.id);
  }
  let pruned = 0;
  for (const id of toDelete) {
    let removed = false;
    try {
      unlinkSync(join(dir, `${id}.json`));
      removed = true;
    } catch {
      // ignore already-removed
    }
    try {
      unlinkSync(join(dir, `${id}.acked`));
    } catch {
      // ignore already-removed
    }
    if (removed) pruned += 1;
  }
  return pruned;
}

/**
 * Records an explicit task completion keyed by `taskId` under `<teamRoot>/.agents/completions/<taskId>.json`.
 * This is the only source of `seat.state.changed` with `state: 'done'`.
 */
export function recordTaskCompletion(
  root: string,
  input: { taskId: string; seat: string; at?: string; summary?: string },
): { status: 'created' | 'exists' | 'failed'; path?: string } {
  if (!ID.test(input.taskId) || input.seat.trim() === '') return { status: 'failed' };
  const record: TaskCompletionRecord = {
    v: 1,
    taskId: input.taskId,
    seat: input.seat,
    at: input.at ?? new Date().toISOString(),
    ...(input.summary === undefined ? {} : { summary: input.summary }),
  };
  const path = join(completionsDir(root), `${input.taskId}.json`);
  const made = createExclusive(path, `${JSON.stringify(record)}\n`);
  return made === 'failed' ? { status: 'failed' } : { status: made, path };
}

export function readTaskCompletions(root: string): TaskCompletionRecord[] {
  const dir = completionsDir(root);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: TaskCompletionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const taskId = name.slice(0, -'.json'.length);
    if (!ID.test(taskId)) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<TaskCompletionRecord>;
      if (parsed.v === 1 && parsed.taskId === taskId && typeof parsed.seat === 'string' && parsed.seat !== '' && typeof parsed.at === 'string') {
        out.push({
          v: 1,
          taskId,
          seat: parsed.seat,
          at: parsed.at,
          ...(typeof parsed.summary === 'string' ? { summary: parsed.summary } : {}),
        });
      }
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.taskId < b.taskId ? -1 : 1));
}

/** Maps a prompt/dialog classification onto the canonical 5-value `BlockedReason`. */
export function blockedReasonOfPrompt(kind: string): BlockedReason {
  if (kind === 'trust') return 'trust';
  if (kind === 'login') return 'login';
  if (kind === 'rate limit') return 'rate limit';
  if (kind === 'vendor notice' || kind === 'provider error') return 'provider error';
  return 'permission';
}

function safeToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'x' : cleaned.slice(0, 48);
}

function teamMeta(home: string, root: string | undefined): { entity?: string; in_project?: string } {
  if (root === undefined) return {};
  try {
    const team = readTeams(home)[teamIdOf(root)];
    return {
      ...(team?.entity ? { entity: team.entity } : {}),
      ...(team?.projectId ? { in_project: team.projectId } : {}),
    };
  } catch {
    return {};
  }
}

export type StateStreamEmitter = {
  observeLifecycle(state: TeamLifecycleKind, atMs: number): SignedStateEvent | null;
  observeSeat(seat: string, obs: SeatStateObservation, atMs: number): SignedStateEvent | null;
  pollCompletions(atMs?: number): SignedStateEvent[];
  lifecycle(): TeamLifecycleKind | null;
};

export function createStateStreamEmitter(input: {
  home: string;
  root?: string;
  team: string;
  session: string;
  machine?: string;
}): StateStreamEmitter {
  let currentLifecycle: TeamLifecycleKind | null = readPersistedDedupe(input.home).lifecycles[input.team] ?? null;
  const emittedTasks = new Set<string>();
  let seq = 0;

  const isSuppressed = (): boolean => currentLifecycle !== null && currentLifecycle !== 'up';
  const hasKey = (): boolean => messageKeyState(input.home).kind === 'key';
  const seatDedupeKey = (seat: string): string => `${input.team}\0${seat}`;

  function makeId(prefix: string, seed: string): string {
    seq += 1;
    const hash = createHash('sha256').update(`${prefix}\0${input.session}\0${seed}\0${seq}`).digest('hex').slice(0, 16);
    return `${prefix}-${safeToken(input.session)}-${hash}`;
  }

  function observeLifecycle(state: TeamLifecycleKind, atMs: number): SignedStateEvent | null {
    const dedupe = readPersistedDedupe(input.home);
    const already = dedupe.lifecycles[input.team] ?? currentLifecycle;
    currentLifecycle = state;
    if (already === state) return null;
    if (!hasKey()) return null;
    const at = new Date(atMs).toISOString();
    const meta = teamMeta(input.home, input.root);
    const payload: TeamLifecycleChangedPayload = {
      v: 1,
      kind: 'team.lifecycle.changed',
      id: makeId('evt-life', `${state}\0${at}`),
      team: input.team,
      session: input.session,
      state,
      at,
      machine: input.machine ?? hostname(),
      ...meta,
    };
    const outcome = queueStateEvent(input.home, payload);
    if (outcome !== 'queued') return null;
    dedupe.lifecycles[input.team] = state;
    writePersistedDedupe(input.home, dedupe);
    return signStateEvent(input.home, payload);
  }

  function observeSeat(seat: string, obs: SeatStateObservation, atMs: number): SignedStateEvent | null {
    if (isSuppressed()) return null;
    const episodeKey = obs.state === 'blocked' ? `blocked:${obs.reason}` : obs.state;
    const dedupe = readPersistedDedupe(input.home);
    const key = seatDedupeKey(seat);
    if (dedupe.seats[key] === episodeKey) return null;
    if (!hasKey()) return null;
    const at = new Date(atMs).toISOString();
    const meta = teamMeta(input.home, input.root);
    const payload: SeatStateChangedPayload = {
      v: 1,
      kind: 'seat.state.changed',
      id: makeId('evt-seat', `${seat}\0${episodeKey}\0${at}`),
      team: input.team,
      session: input.session,
      seat,
      state: obs.state,
      ...(obs.state === 'blocked' ? { reason: obs.reason } : {}),
      ...(obs.state === 'blocked' && obs.excerpt !== undefined && obs.excerpt !== '' ? { excerpt: obs.excerpt.slice(0, 240) } : {}),
      at,
      machine: input.machine ?? hostname(),
      ...meta,
    };
    const outcome = queueStateEvent(input.home, payload);
    if (outcome !== 'queued') return null;
    dedupe.seats[key] = episodeKey;
    writePersistedDedupe(input.home, dedupe);
    return signStateEvent(input.home, payload);
  }

  function pollCompletions(atMs?: number): SignedStateEvent[] {
    if (isSuppressed() || input.root === undefined || !hasKey()) return [];
    const emitted: SignedStateEvent[] = [];
    for (const rec of readTaskCompletions(input.root)) {
      if (emittedTasks.has(rec.taskId)) continue;
      emittedTasks.add(rec.taskId);
      const meta = teamMeta(input.home, input.root);
      const id = `evt-done-${safeToken(input.session)}-${safeToken(rec.taskId)}`;
      const payload: SeatStateChangedPayload = {
        v: 1,
        kind: 'seat.state.changed',
        id,
        team: input.team,
        session: input.session,
        seat: rec.seat,
        state: 'done',
        taskId: rec.taskId,
        at: rec.at || new Date(atMs ?? Date.now()).toISOString(),
        machine: input.machine ?? hostname(),
        ...meta,
      };
      const outcome = queueStateEvent(input.home, payload);
      if (outcome === 'queued') {
        const dedupe = readPersistedDedupe(input.home);
        dedupe.seats[seatDedupeKey(rec.seat)] = `done:${rec.taskId}`;
        writePersistedDedupe(input.home, dedupe);
        emitted.push(signStateEvent(input.home, payload));
      }
    }
    return emitted;
  }

  return {
    observeLifecycle,
    observeSeat,
    pollCompletions,
    lifecycle: () => currentLifecycle,
  };
}

export type StreamAlarmTarget = { seat: string; root: string; session: string };
export type StreamAlarmDelivery = { seat: string; id: string; text: string; at?: string; target: StreamAlarmTarget };

/**
 * Single alarm-climb delivery bridge on top of the state stream: delivers to the entity's
 * orchestrator locally (via `deliver` or runtime mailbox) or queues into `alarm-outbox` when
 * the entity's main team runs on another machine. Replaces the split climb special cases.
 */
export function deliverStreamAlarm(input: {
  home: string;
  root: string;
  project: string;
  seat: string;
  episode: string;
  why: string;
  at: string;
  deliver?: (climb: StreamAlarmDelivery) => boolean;
  idPrefix?: string;
  session?: string;
  teamName?: string;
  /** Route directly to the entity's main orchestrator even when the source team sits in a project. */
  entityMain?: true;
}): { outcome: 'told' | 'queued' | 'nobody'; mailboxPath?: string } {
  const target = readEntityOrchestrator(input.home, teamIdOf(input.root));
  const id = `${input.idPrefix ?? 'evt-prompt-lead'}-${input.seat}-${input.episode}`;
  const text = `${input.teamName ?? input.project}: ${input.why}`;
  if (target === null) {
    let entity: string | null = null;
    let inProject: string | null = null;
    try {
      const team = readTeams(input.home)[teamIdOf(input.root)];
      entity = team?.entity ?? null;
      inProject = team?.projectId ?? null;
    } catch {
      return { outcome: 'nobody' };
    }
    if (entity === null) return { outcome: 'nobody' };
    const queued = queueAlarm(input.home, {
      id,
      entity,
      project: input.project,
      seat: input.seat,
      text,
      at: input.at,
      ...(input.entityMain === true ? { entity_main: true as const } : {}),
      ...(input.session === undefined ? {} : { session: input.session }),
      ...(inProject === null ? {} : { in_project: inProject }),
    }) !== 'failed';
    return { outcome: queued ? 'queued' : 'nobody' };
  }
  const sameTeam = target.root === input.root && (input.session === undefined || target.session === input.session);
  if (sameTeam && target.seat === input.seat) return { outcome: 'nobody' };
  if (input.deliver?.({ seat: input.seat, id, text, at: input.at, target }) === true) return { outcome: 'told' };
  const written = writeRuntimeMailboxRecord({
    root: target.root,
    home: input.home,
    to: target.seat,
    id,
    text,
    session: target.session,
    at: input.at,
  });
  return written.ok ? { outcome: 'told', mailboxPath: written.path } : { outcome: 'told' };
}
