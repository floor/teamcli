import { reported, type SeatCheck, type SeatObservation } from '../check.ts';
import { wakeRefusalOf } from '../../quota/wake-refusal.ts';
import { isCodexModelChooser } from '../codex-limit-choice.ts';
import type { Reset, Screen } from '../screen.ts';
import { formatHeldSummary, sanitizeAlarmText, type SeatHeldSummary } from '../seat-held.ts';

// A seat stopped on its CLI's provider error or usage limit. herdr calls that seat done, and the
// pane is back at its prompt, so without this reading it looks idle. A provider error is one
// line per pass per episode, addressed to the owner, with the operator on that same event.
// A rate limit is reported to each of them. Either clears when the seat leaves the state: a
// pass that stops calling `once` drops the key. A seat that is working is not this report, even
// while the sentence is still in the window: the key clears, and a later stop is reported again. Nothing
// is typed. The report names a retry only when a capture has shown one. None has. A usage limit
// is reported as quota out, naming the account the seat spends — its pool — and the reset
// exactly as the screen words it (a clock after `at`, a span after `in`), or saying plainly that
// the screen names none.

type Held = { kind: 'provider error'; reason?: 'model' | 'repeated-api-error'; status?: string } | { kind: 'rate limit'; reset: Reset | null; reason?: string; line?: string };

function held(screen: Screen): Held | null {
  if (screen.kind === 'provider error') return screen;
  // An out-of-tokens screen has its own check and its own one line to the lead, and Codex's
  // rate-limit model chooser is a prompt the always-on attention check reports
  // (src/watch/checks/attention.ts). This report stays the usage wall the profile already
  // classified.
  if (screen.kind === 'rate limit' && screen.reason !== 'out of tokens' && !isCodexModelChooser(screen)) return screen;
  return null;
}

/** The account the seat spends (RFC 0003 § 3b), as the counting rules resolve it. Null when the
 *  observation names neither its own `account:` nor a vendor, and the report then omits the pool. */
function accountOf(seat: SeatObservation): string | null {
  return seat.account === undefined || seat.account === '' ? null : seat.account;
}

function textOf(
  name: string,
  account: string | null,
  vendor: string | null,
  state: Held,
  heldSummary?: SeatHeldSummary,
): string {
  if (state.kind === 'provider error' && state.reason === 'model') {
    return `${name} fails on its model ("issue with the selected model"): a launch or model fault, not quota; a seat restored without its launcher is relaunched by team up`;
  }
  if (state.kind === 'provider error' && state.reason === 'repeated-api-error') {
    return `${name} is not done: its turns keep failing with API Error ${state.status ?? ''}. Nothing was restarted; a resume carries the same conversation, a fresh restart does not: team restart ${name} --fresh`;
  }
  if (state.kind === 'provider error') return `${name} shows a provider error: connection lost, and no capture names a retry`;
  const heldClause = heldSummary === undefined ? '' : `; ${formatHeldSummary(heldSummary, { account, vendor, home: heldSummary.home })}`;
  const redact = (value: string): string => sanitizeAlarmText(value, { account, vendor, home: heldSummary?.home });
  if (state.reason === 'vendor limit') {
    const on = vendor === null ? '' : ` (${vendor})`;
    const cleanLine = state.line === undefined ? '' : redact(state.line);
    const dialog = cleanLine === '' ? '' : `: "${cleanLine}"`;
    const resetWords = state.reset ? `, resets ${state.reset.kind} ${state.reset.value}` : '';
    return `${name} is blocked on a vendor usage-limit dialog${on}${dialog}${resetWords} — spending belongs to the owner; nothing was selected${heldClause}`;
  }
  const on = vendor === null ? '' : ` on ${vendor}`;
  if (state.reason === 'monthly usage limit') return `${name} is out of quota${on}: monthly usage limit reached for this billing cycle, no reset known${heldClause}`;
  if (state.reason === 'repeated HTTP 429') return `${name} is out of quota${on}: two wakes ended in HTTP 429, no reset known${heldClause}`;
  if (state.reason !== undefined) return `${name} ${state.reason}${state.reset ? `, resets ${state.reset.kind} ${state.reset.value}` : ''}${heldClause}`;
  if (state.reset) return `${name} is out of quota${on}: usage limit, resets ${state.reset.kind} ${state.reset.value}${heldClause}`;
  return `${name} is out of quota${on}: usage limit, and the screen names no reset time${heldClause}`;
}

export const providerError: SeatCheck = {
  name: 'provider-error',
  run(seat, ctx) {
    const state = seat.running && (!seat.working || wakeRefusalOf(seat.screen)?.quota === true) ? held(seat.screen) : null;
    if (!state) return [];
    const vendor = seat.vendor === undefined || seat.vendor === '' ? null : seat.vendor;
    const text = textOf(seat.name, accountOf(seat), vendor, state, seat.held);
    // The two states are different events — a prompt (the owner waits on a reset) and a blocked
    // seat — so each has its own key. The bus mapping reads the key, never the prose.
    const key = state.kind === 'rate limit' ? `rate-limit:${seat.name}` : `provider-error:${seat.name}`;
    // Turns that keep failing are the lead's to act on: it can restart the seat.
    if (state.kind === 'provider error' && state.reason === 'repeated-api-error') return reported(ctx.once(key, text, 'orchestrator'));
    // A provider error is one episode and one line. The report is addressed to the owner, and
    // the blocked-seat routing still carries the operator, so both see that one event.
    if (state.kind === 'provider error') return reported(ctx.once(key, text, 'owner'));
    if (state.reason === 'vendor limit' || state.reason === 'monthly usage limit' || state.reason === 'repeated HTTP 429') {
      return [
        ...reported(ctx.once(key, text, 'orchestrator')),
        ...reported(ctx.once(`${key}:entity`, text, 'entity')),
      ];
    }
    // Every usage/quota wall raises one episode at once to the lead, owner, and entity main.
    return [
      ...reported(ctx.once(key, text)),
      ...reported(ctx.once(`${key}:owner`, text, 'owner')),
      ...reported(ctx.once(`${key}:entity`, text, 'entity')),
    ];
  },
};
