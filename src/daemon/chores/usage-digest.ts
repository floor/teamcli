// Once-a-day, entity-scoped usage digest chore (beside disk.ts).
// Reuses `machineUsage` + `reportOf` + `adviceOf` + `marginWord` + `windowState` from team usage
// directly (never a second calculation), strips account names and private paths, persists the
// last sent UTC day durably so daemon restarts never resend, and delivers to each entity's main
// orchestrator through the existing local mailbox / signed alarm outbox paths.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { queueAlarm } from '../../alarms/outbox.ts';
import { writeRuntimeMailboxRecord } from '../../bus/owner.ts';
import { entityOrchestratorOf } from '../../bus/seats.ts';
import { readStateFile, writeStateFile } from '../../file-write.ts';
import { adviceOf, marginWord, windowState, type QuotaState, type ReportQuotaLab, type ReportQuotaWindow } from '../../information/quota.ts';
import {
  machineUsage,
  paceWord,
  reportOf,
  type QuotaFacts,
  type ReportAccount,
  type RunningModels,
  type SessionLiveness,
} from '../../information/usage.ts';
import { makeOwnFolder } from '../../own-folder.ts';
import { resolvePolicy } from '../../policy/resolve.ts';
import { readEntityPolicySource } from '../../policy/sources.ts';
import { normalizePolicyName } from '../../policy/types.ts';
import { readTeams } from '../../registry/teams.ts';

/** Policy key governing each entity's daily UTC digest time (`HH:MM` or `off`). */
export const USAGE_DIGEST_POLICY_KEY = 'usage-digest.time' as const;
/** Provisional default UTC time-of-day (decision to confirm; overridable per entity via
 *  `team policy set entity usage-digest.time <HH:MM|off>`). */
export const USAGE_DIGEST_DEFAULT_TIME = '08:00';
/** Once-a-day bound: one digest per entity per UTC calendar day (`YYYY-MM-DD`). */
export const USAGE_DIGEST_CHECK_MS = 60_000;

export type DigestWindowSummary = {
  window: ReportQuotaWindow['window'];
  left: number | null;
  used: number | null;
  resetsIn: string | null;
  margin: number | null;
  runsOutIn: string | null;
  pacePerHour: number | null;
  state: QuotaState;
  paceText: string;
};

export type DigestLabSummary = {
  lab: string;
  state: QuotaState;
  seats: string[];
  windows: DigestWindowSummary[];
};

export type EntityUsageDigest = {
  entity: string;
  day: string;
  labs: DigestLabSummary[];
  advice: string;
  text: string;
};

type LedgerEntry = { day: string; id: string; sentAt: string };
type DigestLedger = Record<string, LedgerEntry>;

function utcDayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function parseUtcMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function entityKeyOf(entity: string): string {
  return createHash('sha256').update(entity).digest('hex').slice(0, 32);
}

function entitySuffixOf(entity: string): string {
  return createHash('sha256').update(entity).digest('hex').slice(0, 12);
}

/** Resolves the configured UTC digest schedule (`HH:MM` or `off`) for `entity` from its signed
 *  entity policy record, falling back to `USAGE_DIGEST_DEFAULT_TIME` when unset. Fails closed if
 *  the entity policy source cannot be verified. */
export function usageDigestTimeForEntity(
  home: string,
  entity: string,
  now: Date,
): { ok: true; time: string } | { ok: false; why: string } {
  const source = readEntityPolicySource(home, entity);
  if (!source.ok) return { ok: false, why: source.why };
  const declarations = source.policies.filter((p) => normalizePolicyName(p.name) === USAGE_DIGEST_POLICY_KEY);
  if (declarations.length === 0) return { ok: true, time: USAGE_DIGEST_DEFAULT_TIME };
  const resolved = resolvePolicy(USAGE_DIGEST_POLICY_KEY, declarations, { now });
  if (!resolved.ok) return { ok: false, why: resolved.refusals.map((r) => r.message).join('; ') };
  const value = resolved.effective.value;
  return typeof value === 'string' ? { ok: true, time: value } : { ok: true, time: USAGE_DIGEST_DEFAULT_TIME };
}

function machinePaceFor(
  reportAccounts: readonly ReportAccount[],
  account: string,
  pool: 'gemini' | 'claude-gpt' | undefined,
  window: ReportQuotaWindow['window'],
): number | null {
  for (const entry of reportAccounts) {
    if (entry.kind !== 'subscription') continue;
    if (entry.account !== account || entry.pool !== pool) continue;
    if (entry.machine.window === window) return entry.machine.pace;
  }
  return null;
}

function windowPaceText(one: ReportQuotaWindow, pacePerHour: number | null): string {
  if (one.wall) return 'walled';
  if (one.runsOutIn !== null) {
    return one.resetsIn === null
      ? `runs out in about ${one.runsOutIn}`
      : `runs out in about ${one.runsOutIn}, before the reset in ${one.resetsIn}`;
  }
  if (one.margin !== null) return marginWord(one.margin);
  return paceWord(pacePerHour);
}

function formatWindowSummary(one: DigestWindowSummary): string {
  const left = one.left === null ? 'left unknown' : `left ${one.left}%`;
  const used = one.used === null ? 'used unknown' : `used ${one.used}%`;
  const reset = one.resetsIn === null ? 'resets not printed' : `resets in ${one.resetsIn}`;
  if (one.state === 'walled' && one.left === null && one.used === null) {
    return `${one.window}: walled, ${reset}`;
  }
  return `${one.window}: ${left}, ${used}, ${reset}, ${one.paceText}`;
}

/** Builds one entity's usage digest directly from `team usage`'s own `machineUsage` + `reportOf`
 *  computation, strictly isolated to `entity` and stripped of account names, credits, and paths. */
export function buildEntityUsageDigest(input: {
  home: string;
  entity: string;
  now: Date;
  live?: QuotaFacts | null;
  sessions?: SessionLiveness;
  running?: RunningModels;
}): EntityUsageDigest | null {
  const nowMs = input.now.getTime();
  const view = { full: true, mine: null } as const;
  const machine = machineUsage(input.home, nowMs, view, input.sessions, input.running, { entity: input.entity });
  if (machine.teams.length === 0) return null;
  const report = reportOf(machine, view, nowMs, [], true, input.live ?? null);
  if (report.quota.labs.length === 0 && report.labs.length === 0) return null;

  const labs: DigestLabSummary[] = [];
  const redactedQuotaLabs: ReportQuotaLab[] = [];
  const seenLabs = new Set<string>();

  for (const qLab of report.quota.labs) {
    seenLabs.add(qLab.lab);
    const reportLab = report.labs.find((candidate) => candidate.lab === qLab.lab);
    const seatSet = new Set<string>();
    const windows: DigestWindowSummary[] = [];

    for (const account of qLab.accounts) {
      for (const seat of account.seats) seatSet.add(seat);
      for (const one of account.windows) {
        const pacePerHour = reportLab ? machinePaceFor(reportLab.accounts, account.account, account.pool, one.window) : null;
        windows.push({
          window: one.window,
          left: one.left,
          used: one.used,
          resetsIn: one.resetsIn,
          margin: one.margin,
          runsOutIn: one.runsOutIn,
          pacePerHour,
          state: windowState(one),
          paceText: windowPaceText(one, pacePerHour),
        });
      }
      if (account.windows.length === 0 && reportLab) {
        for (const entry of reportLab.accounts) {
          if (entry.kind !== 'subscription' || entry.account !== account.account || entry.pool !== account.pool) continue;
          const m = entry.machine;
          if (m.window === null || (m.window !== 'session' && m.window !== 'weekly' && m.window !== 'monthly')) continue;
          if (m.left === null && m.used === null) continue;
          const state: QuotaState = m.state !== 'fresh' || m.used === null ? 'unknown' : m.used >= 100 ? 'walled' : m.used >= 90 ? 'near cap' : 'ok';
          windows.push({
            window: m.window,
            left: m.left,
            used: m.used,
            resetsIn: m.resetsIn,
            margin: null,
            runsOutIn: null,
            pacePerHour: m.pace,
            state,
            paceText: paceWord(m.pace),
          });
        }
      }
      if (account.windows.length === 0 && account.state === 'walled') {
        windows.push({
          window: 'weekly',
          left: null,
          used: null,
          resetsIn: account.wallResets,
          margin: null,
          runsOutIn: null,
          pacePerHour: null,
          state: 'walled',
          paceText: 'walled',
        });
      }
    }

    // Also include seats declared on this entity's teams for this vendor even when no account row names them.
    for (const team of machine.teams) {
      const teamName = team.usage.project ?? team.recorded ?? '';
      for (const seat of team.usage.seatAccounts) {
        if (seat.vendor !== qLab.lab) continue;
        seatSet.add(teamName ? `${seat.seat} (${teamName})` : seat.seat);
      }
    }

    labs.push({
      lab: qLab.lab,
      state: qLab.state,
      seats: [...seatSet].sort(),
      windows,
    });

    // Lab-named copy for adviceOf: preserves exact team usage advice logic with zero account names.
    redactedQuotaLabs.push({
      lab: qLab.lab,
      state: qLab.state,
      accounts: qLab.accounts.map((account) => ({
        account: qLab.lab,
        ...(account.pool === undefined ? {} : { pool: account.pool }),
        state: account.state,
        wallResets: account.wallResets,
        windows: account.windows,
        seats: account.seats,
      })),
    });
  }

  // Include any entity lab that had seats in report.labs without a quota block entry.
  for (const rLab of report.labs) {
    if (seenLabs.has(rLab.lab)) continue;
    const seatSet = new Set<string>();
    for (const team of machine.teams) {
      const teamName = team.usage.project ?? team.recorded ?? '';
      for (const seat of team.usage.seatAccounts) {
        if (seat.vendor !== rLab.lab) continue;
        seatSet.add(teamName ? `${seat.seat} (${teamName})` : seat.seat);
      }
    }
    if (seatSet.size === 0) continue;
    labs.push({
      lab: rLab.lab,
      state: 'unknown',
      seats: [...seatSet].sort(),
      windows: [],
    });
  }

  if (labs.length === 0) return null;

  const advice = adviceOf(redactedQuotaLabs, [], {});
  const day = utcDayOf(input.now);
  const lines = [`Daily usage digest for ${input.entity} (${day} UTC):`];
  for (const lab of labs) {
    const seatPart = lab.seats.length === 0 ? 'seats: none' : `seats: ${lab.seats.join(', ')}`;
    if (lab.windows.length === 0) {
      lines.push(`- ${lab.lab} [${lab.state}]: no reading yet | ${seatPart}`);
      continue;
    }
    const winSummary = lab.windows.map(formatWindowSummary).join('; ');
    lines.push(`- ${lab.lab} [${lab.state}]: ${winSummary} | ${seatPart}`);
  }
  lines.push(`Advice: ${advice}`);

  return {
    entity: input.entity,
    day,
    labs,
    advice,
    text: lines.join('\n'),
  };
}

export type UsageDigestDelivery = {
  entity: string;
  id: string;
  text: string;
  at: string;
};

export type MachineUsageDigestInput = {
  home: string;
  now?: () => Date;
  note?: (line: string) => void;
  checkIntervalMs?: number;
  sessions?: SessionLiveness;
  running?: RunningModels;
  observe?: (entity: string, now: Date) => QuotaFacts | null | Promise<QuotaFacts | null>;
  deliver?: (notice: UsageDigestDelivery) => Promise<boolean>;
};

export function createMachineUsageDigest(input: MachineUsageDigestInput) {
  const { home } = input;
  const now = input.now ?? (() => new Date());
  const checkIntervalMs = input.checkIntervalMs ?? USAGE_DIGEST_CHECK_MS;
  const dir = join(home, '.config', 'team');
  const statePath = join(dir, 'usage-digest-state.json');

  const defaultDeliver = async (notice: UsageDigestDelivery): Promise<boolean> => {
    const teams = readTeams(home);
    const matching = Object.entries(teams).filter(([, team]) => team.entity === notice.entity);
    if (matching.length === 0) return false;
    let target: ReturnType<typeof entityOrchestratorOf> = null;
    for (const [id] of matching) {
      const candidate = entityOrchestratorOf(teams, id);
      if (candidate !== null) {
        target = candidate;
        break;
      }
    }
    if (target !== null) {
      const written = writeRuntimeMailboxRecord({
        home,
        root: target.root,
        to: target.seat,
        session: target.session,
        id: notice.id,
        text: notice.text,
        at: notice.at,
      });
      return written.ok;
    }
    const fallbackProject = matching[0]![1].project;
    return queueAlarm(home, {
      id: notice.id,
      entity: notice.entity,
      entity_main: true,
      project: fallbackProject,
      seat: 'machine',
      text: notice.text,
      at: notice.at,
    }) !== 'failed';
  };

  const deliver = input.deliver ?? defaultDeliver;
  let lastCheck = Number.NEGATIVE_INFINITY;
  let work: Promise<void> | null = null;
  let stopping = false;
  const said = new Set<string>();
  const note = (text: string): void => {
    if (!said.has(text)) {
      if (said.size >= 64) said.clear();
      said.add(text);
      input.note?.(text);
    }
  };

  const readLedger = (): DigestLedger => {
    makeOwnFolder(dir);
    const raw = readStateFile(statePath, 64 * 1024, dir);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('usage-digest ledger is unreadable');
    }
    const ledger: DigestLedger = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        !/^[a-f0-9]{32}$/.test(key)
        || entry === null
        || typeof entry !== 'object'
        || typeof (entry as LedgerEntry).day !== 'string'
        || typeof (entry as LedgerEntry).id !== 'string'
        || typeof (entry as LedgerEntry).sentAt !== 'string'
      ) {
        throw new Error('usage-digest ledger entry is unreadable');
      }
      ledger[key] = entry as LedgerEntry;
    }
    return ledger;
  };

  const saveLedger = (ledger: DigestLedger): void => {
    makeOwnFolder(dir);
    writeStateFile(statePath, `${JSON.stringify(ledger, null, 2)}\n`, { root: dir });
  };

  return {
    beat(): Promise<void> {
      const current = now();
      if (stopping || work !== null) return work ?? Promise.resolve();
      if (checkIntervalMs > 0 && current.getTime() - lastCheck < checkIntervalMs) return Promise.resolve();
      lastCheck = current.getTime();
      work = (async () => {
        const teams = readTeams(home);
        const entities = [...new Set(
          Object.values(teams)
            .map((team) => team.entity)
            .filter((entity): entity is string => typeof entity === 'string' && entity.trim() !== ''),
        )].sort();
        if (entities.length === 0) return;

        const ledger = readLedger();
        const today = utcDayOf(current);
        const nowMinutes = current.getUTCHours() * 60 + current.getUTCMinutes();
        const at = current.toISOString();

        for (const entity of entities) {
          if (stopping) break;
          const schedule = usageDigestTimeForEntity(home, entity, current);
          if (!schedule.ok) {
            note(`usage digest: skipped ${entity}: ${schedule.why}`);
            continue;
          }
          if (schedule.time === 'off') continue;
          const scheduledMinutes = parseUtcMinutes(schedule.time);
          if (scheduledMinutes === null || nowMinutes < scheduledMinutes) continue;

          const key = entityKeyOf(entity);
          if (ledger[key]?.day === today) continue;

          const live = input.observe ? await input.observe(entity, current) : null;
          const digest = buildEntityUsageDigest({
            home,
            entity,
            now: current,
            live,
            sessions: input.sessions,
            running: input.running,
          });
          if (digest === null) continue;

          const id = `usage-digest-${today}-${entitySuffixOf(entity)}`;
          const ok = await deliver({ entity, id, text: digest.text, at });
          if (ok) {
            ledger[key] = { day: today, id, sentAt: at };
            saveLedger(ledger);
          } else {
            note(`usage digest: delivery pending for ${entity}; next beat retries`);
          }
        }
      })()
        .catch((error) => note(`usage digest: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => { work = null; });
      return work;
    },
    async close(): Promise<void> {
      stopping = true;
      if (work !== null) await work;
    },
  };
}
