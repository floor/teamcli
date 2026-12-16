// A seat whose live screen is out of tokens. One message to its lead — the seat, the vendor,
// what it was holding — and the seat marked unavailable so send and review routing skip it.
// The automatic swap is the hook and nothing else: this check does not restart the seat.
import { type SeatCheck } from '../check.ts';
import { resetInstant, resetKey } from '../../quota/limit-reset.ts';
import {
  heldWork,
  recordTokenMark,
  tokenLeadLine,
  tokenSwapHook,
  tokenMarkSeen,
} from '../../quota/token-fallback.ts';
import { formatHeldSummary, sanitizeAlarmText } from '../seat-held.ts';

export const outOfTokens: SeatCheck = {
  name: 'out-of-tokens',
  run(seat, ctx) {
    const screen = seat.screen;
    const dir = seat.agentsDir;
    // A cut or unreadable pane read cannot clear a quota wall observed on an earlier pass.
    if (seat.running && !seat.working && screen.kind === 'unknown') return [];
    if (!seat.running || seat.working || screen.kind !== 'rate limit' || screen.reason !== 'out of tokens') {
      if (dir !== undefined) recordTokenMark(dir, seat.name, null);
      return [];
    }
    const held = heldWork(seat.role);
    // The swap waits here. Nothing is written to the seat and nothing is re-sent.
    tokenSwapHook({ seat: seat.name, vendor: seat.vendor, held });
    const reset = screen.reset;
    if (dir !== undefined) {
      recordTokenMark(dir, seat.name, {
        vendor: seat.vendor,
        held,
        at: ctx.now,
        ...(reset === null ? {} : { reset: reset.value }),
        ...(seat.limit === 'unproven' ? { past: true as const } : {}),
      });
    }
    const seen = dir === undefined || reset === null ? null : tokenMarkSeen(dir, seat.name);
    const tokenResetAt = reset === null ? null : resetInstant(reset, seen?.since ?? ctx.now, seat.vendor);
    const key = `out-of-tokens:${seat.name}`;
    const resetWords = reset === null ? '' : `, resets ${resetKey(reset)}`;
    const heldClause = seat.held === undefined ? '' : `; ${formatHeldSummary(seat.held, { account: seat.account, vendor: seat.vendor, home: seat.held.home })}`;
    const text = sanitizeAlarmText(tokenLeadLine(seat.name, seat.vendor, held) + resetWords + heldClause, {
      account: seat.account,
      vendor: seat.vendor,
      home: seat.held?.home,
    });
    const report = ctx.once(`${key}:${seat.vendor}:${resetWords}`, text, 'orchestrator');
    const entityReport = ctx.once(`${key}:${seat.vendor}:${resetWords}:entity`, text, 'entity');
    return [
      ...(report === null ? [] : [{ ...report, key, tokenResetAt }]),
      ...(entityReport === null ? [] : [{ ...entityReport, key: `${key}:entity`, tokenResetAt }]),
    ];
  },
};
