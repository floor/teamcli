// Unified owner-signed staffing limits gate shared by `team add` and `team swap` (P1.5).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ceilingsOf } from '../approve/approval.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import type { HerdrAgent } from '../herdr.ts';
import { readEntityModelRule } from '../launch/model-guard.ts';
import { logLine } from '../log.ts';
import { modelRuleAllows } from '../policy/model-rule.ts';
import type { SessionState } from '../state.ts';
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
  /** Pre-edit team record for default `allowed-models` in-use tuple checks (defaults to `team`). */
  baselineTeam?: TeamFile;
};

export const DEFAULT_CHURN_PER_HOUR = 12;
export const LEAD_CHURN_TAG = 'lead-churn';

/** Writes one marker line to `team.log` for a lead-initiated `add` or `swap`. */
export function recordLeadChurn(
  dir: string,
  command: 'add' | 'swap',
  caller: string,
  seatName: string,
  now: Date,
): void {
  logLine(dir, LEAD_CHURN_TAG, caller, `${command} ${seatName}`, now);
}

/** Counts lead-initiated `add` and `swap` marker entries in `team.log` within the rolling hour ending at `now`.
 *  Best-effort cap against runaway add/swap loops; not a security bound on a compromised lead
 *  (a lead with a shell can rewrite team.log, and 1 MB rotation in log.ts shortens the window). */
export function recentLeadChurn(dir: string, now: Date): number {
  const logPath = join(dir, 'team.log');
  if (!existsSync(logPath)) return 0;
  let text: string;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return 0;
  }
  const cutoff = now.getTime() - 3_600_000;
  const end = now.getTime();
  let count = 0;
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\[/.exec(line);
    if (!m || m[2] !== LEAD_CHURN_TAG) continue;
    const ts = Date.parse(m[1]!);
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
    enforceInUseModelDefault: true,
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
    const used = recentLeadChurn(input.churnDir, now);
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
