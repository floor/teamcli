import { IMPORTED_ALARM_RULE, RUNTIME_FROM, RUNTIME_RULE } from './endpoint-notice.ts';
import { SEAT_BLOCKED_RULE, SEAT_STATUS_RULE, STUCK_CHILD_RULE } from './main-pane-fallback.ts';
import type { RecordPayload } from './record.ts';

/** Signed admission rules written exclusively by TeamCLI's own daemon notices. */
export const DAEMON_NOTICE_RULES: ReadonlySet<string> = new Set([
  SEAT_STATUS_RULE,
  SEAT_BLOCKED_RULE,
  STUCK_CHILD_RULE,
  "the daemon's drops-archive notice",
  "the daemon's reminder authority",
]);

/**
 * Whether a verified signed message record is a runtime or daemon system notice rather than mail
 * from a seat or the owner. Call only after verifying the signature and the record's inbox
 * binding. Keyed strictly on the signed sender (`from`, `from_id === null`) and admission `rule`
 * written by the notice producers, never inferred from body text.
 */
export function isSystemNotice(payload: Pick<RecordPayload, 'from' | 'from_id' | 'rule'>): boolean {
  if (payload.from_id !== null) return false;
  return (payload.from === RUNTIME_FROM && (payload.rule === RUNTIME_RULE || payload.rule === IMPORTED_ALARM_RULE))
    || (payload.from === 'daemon' && DAEMON_NOTICE_RULES.has(payload.rule));
}
