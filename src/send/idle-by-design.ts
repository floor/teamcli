// Idle-by-design seat classification shared between seat-notice digests and wake paths.
//
// Roles in `IDLE_BY_DESIGN_ROLES` (`tester`, `reviewer`, `assistant` — the same read-only /
// on-demand set named in `src/file/types.ts:150-151`), seats marked `assistant: true`
// (`src/file/types.ts:194`), `standby` seats, `parked` seats (`src/file/types.ts:127`), and seats
// with `watch_wake: off` (`src/file/types.ts:222`) do not receive periodic watch unread-retry or
// arrival wakes (`isIdleByDesignSeat`), so idle backlogs only surface through the daily digest.
//
// `assistant` (by role or `assistant: true`), `standby`, `parked`, and `watch_wake: off` seats
// also skip all typed and live wakes including explicit `team send` (`skipsAllTypedWakes`), while
// `tester` and `reviewer` seats can still be woken on demand by an explicit `team send` (and a
// drop whose send-time typed wake was attempted and not delivered is retried by the watch under
// the normal retry ledger until delivered or read; mail that never asked for a wake stays skipped).

export const IDLE_BY_DESIGN_ROLES: ReadonlySet<string> = new Set(['tester', 'reviewer', 'assistant']);

export type WakePolicySeat = {
  role?: string;
  assistant?: boolean;
  parked?: boolean;
  watchWake?: boolean;
};

export function isIdleByDesignRole(role: string | undefined): boolean {
  return role !== undefined && IDLE_BY_DESIGN_ROLES.has(role.trim().toLowerCase());
}

export function isAssistantRole(role: string | undefined): boolean {
  return role !== undefined && role.trim().toLowerCase() === 'assistant';
}

export function isStandbyRole(role: string | undefined): boolean {
  return role !== undefined && role.trim().toLowerCase() === 'standby';
}

/** Seats that get no typed or live wake at all — neither periodic watch wakes nor explicit
 *  `team send` typed wakes: `assistant` (role or `assistant: true`), `standby`, `parked`, and
 *  `watch_wake: off`. */
export function skipsAllTypedWakes(seat: WakePolicySeat | undefined | null): boolean {
  if (seat === undefined || seat === null) return false;
  return seat.assistant === true
    || seat.parked === true
    || seat.watchWake === false
    || isAssistantRole(seat.role)
    || isStandbyRole(seat.role);
}

/** Seats skipped by periodic watch unread-retry and arrival wakes so idle backlogs only get the
 *  daily digest: every `skipsAllTypedWakes` seat plus on-demand `tester` and `reviewer` seats. */
export function isIdleByDesignSeat(seat: WakePolicySeat | undefined | null): boolean {
  if (seat === undefined || seat === null) return false;
  return skipsAllTypedWakes(seat) || isIdleByDesignRole(seat.role);
}
