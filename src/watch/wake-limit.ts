// The `wake-limit` policy: how many typed wake lines the watch's retry of older unread mail may
// put into one seat's pane in an hour, or `off`. The value comes from the ordinary policy chain, so
// a seat's own declaration wins over its team's. The limit is one of three things that pace these
// lines. The other two hold at `off`: the box check in the wake path (nothing is typed over an
// earlier wake's line) and each message's growing retry delay (`wakeRetryDelayMs`).
//
// This module never reads the main orchestrator's limit: that pane is served by its own last-resort
// path (src/send/main-pane-fallback.ts), which returns before this policy is asked.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { resolveProjectIdForTeam } from '../commands/policy.ts';
import type { TeamFile } from '../file/types.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { WAKE_LIMIT_DEFAULT, type PolicyLevel } from '../policy/types.ts';
import { findAgent } from '../registry/agents.ts';
import { teamIdOf } from '../registry/teams.ts';

export const WAKE_LIMIT_POLICY = 'wake-limit';

/** The cap a record written before this policy held a line under. */
const LEGACY_CAP = 6;

const HOUR_MS = 60 * 60_000;

/** The limit in force for one seat and where it came from. `unreadable`: the policy chain could
 *  not be read, so the default applies and the storm guard stays on. */
export type WakeLimit = { value: number | 'off'; from: PolicyLevel | 'default' | 'unreadable' };

/** The dot-named record of the retry's typed lines beside a seat's mail: never read as a message. */
export function wakeLinesPath(dropDir: string): string {
  return join(dropDir, '.wake-lines.json');
}

/** The dot-named record of the one clear a stuck wake line was given: never read as a message. */
export function wakeClearPath(dropDir: string): string {
  return join(dropDir, '.wake-clear.json');
}

/** Takes this line's one clear, written before the first key. False presses nothing: the line
 *  already had its clear, or the record cannot be read or written. */
export function claimLineClear(dropDir: string, line: string): boolean {
  const path = wakeClearPath(dropDir);
  try {
    if ((JSON.parse(readFileSync(path, 'utf8')) as { line?: unknown }).line === line) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  const next = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, `${JSON.stringify({ line })}\n`, { mode: 0o600 });
    renameSync(next, path);
    return true;
  } catch {
    return false;
  }
}

/** Gives the clear back: the line left the box, no key reached the pane, or a new line was typed. */
export function settleLineClear(dropDir: string): void {
  try {
    unlinkSync(wakeClearPath(dropDir));
  } catch {
    // Nothing to give back.
  }
}

/** The seat's limit from the policy chain, read when a retry is about to type. */
export function wakeLimitOf(home: string, root: string, team: TeamFile, seat: string, now: Date): WakeLimit {
  const declared = team.seats.find((one) => one.name === seat);
  try {
    const agent = findAgent(home, { team: teamIdOf(root), seat });
    const resolved = loadAndResolvePolicyChain(
      { home, entity: team.entity, projectId: resolveProjectIdForTeam(home, root, team), teamRoot: root, team, agentId: agent?.id ?? null, seat: declared ?? null },
      { now, upToLevel: 'seat' },
    );
    if (resolved.ok) {
      const effective = resolved.policies[WAKE_LIMIT_POLICY];
      if (effective?.value === 'off' || typeof effective?.value === 'number') return { value: effective.value, from: effective.level };
    }
  } catch {
    // The default below.
  }
  return { value: WAKE_LIMIT_DEFAULT, from: 'unreadable' };
}

function sourceWords(from: string): string {
  if (from === 'default') return 'the default';
  if (from === 'unreadable') return 'the default, because its policy could not be read';
  return `set on the ${from}`;
}

/** The value in force and where it came from, as the log, the reports and `team status` say it. */
export function wakeLimitWords(limit: WakeLimit): string {
  return `the hourly cap of ${String(limit.value)} typed wake lines (${sourceWords(limit.from)})`;
}

/** The hold on this seat in the last hour with no typed line since, or null. A record from before
 *  this policy names no source and held under the old fixed cap. */
export function wakeHoldOf(dropDir: string, nowMs: number): { at: number; words: string } | null {
  let parsed: { held?: unknown; limit?: unknown; from?: unknown };
  try {
    parsed = JSON.parse(readFileSync(wakeLinesPath(dropDir), 'utf8')) as typeof parsed;
  } catch {
    return null;
  }
  const at = parsed.held;
  if (typeof at !== 'number' || !Number.isFinite(at) || !(at > nowMs - HOUR_MS && at <= nowMs)) return null;
  if (typeof parsed.limit !== 'number' || typeof parsed.from !== 'string') {
    return { at, words: `the hourly cap of ${String(LEGACY_CAP)} typed wake lines` };
  }
  return { at, words: wakeLimitWords({ value: parsed.limit, from: parsed.from as WakeLimit['from'] }) };
}
