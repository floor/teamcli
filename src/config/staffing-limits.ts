// Unified owner-signed staffing limits gate shared by `team add` and `team swap` (P1.5).
import { dirname, join } from 'node:path';
import { ceilingsOf } from '../approve/approval.ts';
import { readStateFile, stateFileStat, writeStateFile } from '../file-write.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import type { HerdrAgent } from '../herdr.ts';
import { mkdirSync } from '../host/guarded-fs.ts';
import { readEntityModelRule } from '../launch/model-guard.ts';
import { plainLine } from '../launch/plain.ts';
import { logLine } from '../log.ts';
import { modelRuleAllows } from '../policy/model-rule.ts';
import { withLock, type SessionState } from '../state.ts';
import type { Ceilings } from '../store/store.ts';
import { readEnd } from '../watch/end.ts';
import { seatDeclarationPolicyProblem } from './seat-limits.ts';

/** True when `name` is an undeclared temporary seat in `state` whose `--until` condition is
 *  already met (`result:` file exists, or `merged:` branch is proven merged). */
export function isTemporaryEndMet(root: string, team: TeamFile, state: SessionState, name: string): boolean {
  if (team.seats.some((seat) => seat.name === name)) return false;
  const recorded = state.seats[name];
  const temporary = recorded?.temporary;
  if (!temporary) return false;
  const work = temporary.task ? state.worktrees[temporary.task] : undefined;
  const ownBefore = work ? work.own_commits === true : temporary.own_commits === true;
  const end = readEnd(root, temporary.until, team.workspace.base, ownBefore, name);
  if (end.kind === 'result') return end.exists;
  return ownBefore && end.verdict === 'merged';
}

export type RunningSeatSummary = {
  name: string;
  vendor: string;
  temporary: boolean;
};

/** Builds the live running-seat summary from herdr agents and session state. When `root` is
 *  given, temporary seats whose `--until` condition is already met are excluded so they free
 *  their slot immediately even before `watch` closes them. */
export function runningSummaryOf(
  agents: readonly HerdrAgent[],
  team: TeamFile,
  state: SessionState,
  root?: string,
): RunningSeatSummary[] {
  const seats = new Map(team.seats.map((seat) => [seat.name, seat]));
  const running: RunningSeatSummary[] = [];
  for (const agent of agents) {
    if (!agent.name) continue;
    const seat = seats.get(agent.name);
    const known = state.seats[agent.name];
    if (root !== undefined && !seat && known?.temporary && isTemporaryEndMet(root, team, state, agent.name)) {
      continue;
    }
    const like = known?.temporary ? seats.get(known.temporary.like) : undefined;
    running.push({
      name: agent.name,
      vendor: seat?.vendor ?? like?.vendor ?? 'unknown',
      temporary: !seat || Boolean(known?.temporary),
    });
  }
  return running;
}

export type StaffingLimitsInput = {
  home: string;
  root: string;
  team: TeamFile;
  seat: Seat;
  now: Date;
  projectId?: string | null;
  accountModels?: readonly string[];
  /** Present when checking live capacity (`add` or `swap`). `null` means the host could not be
   *  read and fails closed instead of skipping capacity and strict `limits.vendors` checks. */
  running?: readonly RunningSeatSummary[] | null;
  /** Defaults to `ceilingsOf(team)` when omitted. */
  ceilings?: Ceilings;
  /** True on `team add` (increments total seat count); false on `team swap` (replaces seat). */
  isAdd?: boolean;
  /** True on `team add --temporary`. */
  temporary?: boolean;
  /** Team `.agents` directory to count rolling-1h lead add/swap churn against `limits.churn_per_hour`. */
  churnDir?: string;
  /** Pre-edit team record for unchanged-role checks (defaults to `team`). */
  baselineTeam?: TeamFile;
};

export const DEFAULT_CHURN_PER_HOUR = 12;
export const LEAD_CHURN_TAG = 'lead-churn';
export const LEAD_CHURN_FILE = 'lead-churn.json';
export const LEAD_CHURN_LOCK = 'lead-churn.lock';

const LEAD_CHURN_WINDOW_MS = 3_600_000;
const LEAD_CHURN_MAX_BYTES = 256 * 1024;
const LEAD_CHURN_MAX_ENTRIES = 1_024;

type LeadChurnEntry = {
  at: string;
  command: 'add' | 'swap';
  caller: string;
  seat: string;
};

type LeadChurnLedger = {
  v: 1;
  entries: LeadChurnEntry[];
};

export class LeadChurnLedgerError extends Error {
  readonly path: string;
  readonly why: string;
  constructor(path: string, why: string) {
    super(
      `lead churn ledger ${plainLine(path)} could not be verified (${plainLine(why)}); refusing to bypass limits.churn_per_hour — remove ${plainLine(path)} as the owner to reset the 1-hour counter`,
    );
    this.path = path;
    this.why = why;
  }
}

export function leadChurnPath(dir: string): string {
  return join(dir, LEAD_CHURN_FILE);
}

function readLeadChurnEntries(dir: string): LeadChurnEntry[] {
  const path = leadChurnPath(dir);
  const root = dirname(dir);
  let raw: string | null;
  try {
    const stat = stateFileStat(path, root);
    if (stat !== null && process.getuid !== undefined && stat.uid !== process.getuid()) {
      throw new Error('the ledger file has another owner');
    }
    raw = readStateFile(path, LEAD_CHURN_MAX_BYTES, root);
  } catch (error) {
    throw new LeadChurnLedgerError(path, error instanceof Error ? error.message : String(error));
  }
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new LeadChurnLedgerError(path, 'invalid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LeadChurnLedgerError(path, 'expected a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || obj.v !== 1 || !Array.isArray(obj.entries)) {
    throw new LeadChurnLedgerError(path, 'unexpected ledger schema');
  }
  const entries: LeadChurnEntry[] = [];
  for (const item of obj.entries) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new LeadChurnLedgerError(path, 'malformed ledger entry');
    }
    const row = item as Record<string, unknown>;
    const rowKeys = Object.keys(row);
    if (
      rowKeys.length !== 4
      || typeof row.at !== 'string'
      || !Number.isFinite(Date.parse(row.at))
      || (row.command !== 'add' && row.command !== 'swap')
      || typeof row.caller !== 'string'
      || typeof row.seat !== 'string'
    ) {
      throw new LeadChurnLedgerError(path, 'malformed ledger entry');
    }
    entries.push({
      at: row.at,
      command: row.command,
      caller: row.caller,
      seat: row.seat,
    });
  }
  return entries;
}

/** Records one lead-initiated `add` or `swap` in the lock-owned `lead-churn.json` ledger,
 *  and emits the corresponding human-readable evidence line to `team.log`. */
export function recordLeadChurn(
  dir: string,
  command: 'add' | 'swap',
  caller: string,
  seatName: string,
  now: Date,
): void {
  const path = leadChurnPath(dir);
  const root = dirname(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  withLock(join(dir, LEAD_CHURN_LOCK), () => {
    const existing = readLeadChurnEntries(dir);
    const cutoff = now.getTime() - LEAD_CHURN_WINDOW_MS;
    const retained = existing.filter((entry) => {
      const ts = Date.parse(entry.at);
      return Number.isFinite(ts) && ts >= cutoff;
    });
    const nextEntry: LeadChurnEntry = {
      at: now.toISOString(),
      command,
      caller: plainLine(caller),
      seat: plainLine(seatName),
    };
    const bounded = retained.length >= LEAD_CHURN_MAX_ENTRIES
      ? retained.slice(retained.length - (LEAD_CHURN_MAX_ENTRIES - 1))
      : retained;
    bounded.push(nextEntry);
    const ledger: LeadChurnLedger = { v: 1, entries: bounded };
    writeStateFile(path, `${JSON.stringify(ledger, null, 2)}\n`, { root });
  });
  logLine(dir, LEAD_CHURN_TAG, caller, `${command} ${seatName}`, now);
}

/** Counts lead-initiated `add` and `swap` entries in `lead-churn.json` within the rolling hour
 *  ending at `now`. Never reads `team.log`. Throws `LeadChurnLedgerError` when `lead-churn.json`
 *  exists but is corrupt, linked, oversized, or unreadable. */
export function recentLeadChurn(dir: string, now: Date): number {
  const cutoff = now.getTime() - LEAD_CHURN_WINDOW_MS;
  const end = now.getTime();
  let count = 0;
  for (const entry of readLeadChurnEntries(dir)) {
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts) || ts < cutoff || ts > end) continue;
    count += 1;
  }
  return count;
}

/**
 * Evaluates all owner-signed staffing limits for adding or swapping a seat:
 *   1. Policy chain (`allowed-models`, `seat-effort-max`) via `seatDeclarationPolicyProblem`.
 *   2. Entity lab rule (`model-rule`), fail-closed if unreadable.
 *   3. Seat, temporary, and vendor caps (`ceilings`): when `limits.vendors` is explicitly set
 *      (non-empty), unlisted vendors cap at 0; when omitted/empty, any vendor permitted by
 *      `allowed-models` and `model-rule` is allowed within `limits.seats`.
 * Returns `null` when permitted, or a plain refusal reason when blocked.
 */
export function checkStaffingLimits(input: StaffingLimitsInput): string | null {
  const { home, root, team, seat, now, projectId, accountModels } = input;

  const policyProblem = seatDeclarationPolicyProblem({
    home,
    root,
    team,
    seat,
    projectId,
    now,
    ...(accountModels !== undefined ? { accountModels } : {}),
    ...(input.baselineTeam !== undefined ? { baselineTeam: input.baselineTeam } : {}),
    isAdd: input.isAdd === true,
  });
  if (policyProblem !== null) return policyProblem;

  const rule = readEntityModelRule(home, team);
  if (rule.kind === 'unreadable') return `the entity model-rule could not be verified (${rule.why})`;
  if (rule.kind === 'rule' && !modelRuleAllows(rule.entries, { name: seat.name, role: seat.role, vendor: seat.vendor })) {
    return `the entity model-rule does not allow vendor "${seat.vendor}" for ${seat.role}`;
  }

  if (input.churnDir !== undefined) {
    const churnCap = team.limits.churn_per_hour ?? DEFAULT_CHURN_PER_HOUR;
    let used: number;
    try {
      used = recentLeadChurn(input.churnDir, now);
    } catch (error) {
      return error instanceof LeadChurnLedgerError
        ? error.message
        : `lead churn ledger ${plainLine(leadChurnPath(input.churnDir))} could not be verified (${plainLine(error instanceof Error ? error.message : String(error))}); refusing to bypass limits.churn_per_hour — remove ${plainLine(leadChurnPath(input.churnDir))} as the owner to reset the 1-hour counter`;
    }
    if (used >= churnCap) {
      return `churn ${used}/h exceeds limit limits.churn_per_hour (${churnCap}); owner widens: team config set limits.churn_per_hour=${churnCap + 1}`;
    }
  }

  if (input.running === null) {
    return 'the running seat list could not be read to verify staffing limits';
  }
  if (input.running !== undefined) {
    const ceilings = input.ceilings ?? ceilingsOf(team);
    const isAdd = input.isAdd === true;
    const totalAfter = isAdd ? input.running.length + 1 : input.running.length;
    if (totalAfter > ceilings.seats) {
      return `the file allows ${ceilings.seats} seats (limit limits.seats); ${totalAfter} would be running; owner widens: team config set limits.seats=${totalAfter}`;
    }
    if (isAdd && input.temporary === true) {
      const tempAfter = input.running.filter((item) => item.temporary).length + 1;
      if (tempAfter > ceilings.temporary) {
        return `the file allows ${ceilings.temporary} temporary seats (limit limits.temporary); ${tempAfter} would be running; owner widens: team config set limits.temporary=${tempAfter}`;
      }
    }
    const vendorCaps = ceilings.vendors;
    if (Object.keys(vendorCaps).length > 0) {
      const cap = Object.hasOwn(vendorCaps, seat.vendor) ? vendorCaps[seat.vendor]! : 0;
      const vendorAfter = input.running.filter((item) => item.vendor === seat.vendor && (isAdd || item.name !== seat.name)).length + 1;
      if (vendorAfter > cap) {
        return `the file allows ${cap} ${seat.vendor} seats (limit limits.vendors.${seat.vendor}); ${vendorAfter} would be running; owner widens: team config set limits.vendors.${seat.vendor}=${vendorAfter}`;
      }
    }
  }

  return null;
}
