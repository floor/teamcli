// Shared seat-cause and seat-block readings, kept lean (no watch/status-events imports) so the
// send, wake, delivery, watch, and launch paths all consult one fail-closed reading without
// widening the send module graph. Re-exported from `src/status/state-reading.ts`.
import { stripSgr } from '../ansi.ts';
import { limitStateOf, type LimitContext, type LimitState } from '../quota/limit-reset.ts';
import { boxUnderError, readScreen, type Reset, type Screen, type ScreenOptions } from './screen.ts';

/** The screens that wait on a person or a key: the reason a blocked row names. */
export function isDialogKind(kind: Screen['kind']): boolean {
  switch (kind) {
    case 'permission':
    case 'plan approval':
    case 'confirmation':
    case 'login':
    case 'resume picker':
    case 'trust':
    case 'question':
    case 'exit question':
    case 'vendor notice':
    case 'feedback survey':
      return true;
    default:
      return false;
  }
}

/**
 * What a screen says about its seat, before any word of the terminal host.
 *
 * - `cause`: `quota` while a usage wall or a full context holds (`limit` says which way), an
 *   `error` when the last turn ended in a provider or model error, a `dialog` for a screen that
 *   waits on a person or a key, else null. A wall whose reset is past is no cause: `limit` then
 *   reads `unproven`.
 * - `box`: what the CLI's own input box holds under whatever the screen shows: `empty` (the CLI's
 *   own placeholder included), `text`, or `unread` where no box can be read.
 */
export type SeatCause = {
  screen: Screen;
  cause: 'quota' | 'error' | 'dialog' | null;
  limit: LimitState;
  /** The conversation is full. Waiting for a reset alone does not clear it. */
  contextFull: boolean;
  box: 'empty' | 'text' | 'unread';
};

export function readSeatCause(cli: string, text: string | null | undefined, limits?: LimitContext, options?: ScreenOptions): SeatCause {
  return seatCauseOf(cli, text, readScreen(cli, text ?? undefined, options), limits, options);
}

/** The same, of a screen the caller has already read. */
export function seatCauseOf(cli: string, text: string | null | undefined, screen: Screen, limits?: LimitContext, options?: ScreenOptions): SeatCause {
  const limit = limitStateOf(cli, text, screen, limits);
  const composer = typeof text === 'string' ? boxUnderError(cli, text, options) : 'unknown';
  return {
    screen,
    cause: limit === 'holds' || limit === 'raised' ? 'quota'
      : screen.kind === 'provider error' ? 'error'
        : isDialogKind(screen.kind) ? 'dialog' : null,
    limit,
    contextFull: screen.kind === 'rate limit' && screen.reason?.startsWith('context full') === true,
    box: composer === 'idle' ? 'empty' : composer === 'unsent' ? 'text' : 'unread',
  };
}

/** Fast cause reading for `readSeatBlock` that skips `boxUnderError` (which `readSeatBlock` does
 *  not need on normal idle/working/unsent screens). */
function blockCauseOf(cli: string, text: string | null | undefined, screen: Screen, limits?: LimitContext): SeatCause {
  const limit = limitStateOf(cli, text, screen, limits);
  return {
    screen,
    cause: limit === 'holds' || limit === 'raised' ? 'quota'
      : screen.kind === 'provider error' ? 'error'
        : isDialogKind(screen.kind) ? 'dialog' : null,
    limit,
    contextFull: screen.kind === 'rate limit' && screen.reason?.startsWith('context full') === true,
    box: screen.kind === 'idle' ? 'empty' : screen.kind === 'unsent' ? 'text' : 'unread',
  };
}

/** Whether the seat's last turn ended in a model, provider or quota error and left the CLI at its
 *  own empty prompt: nothing waits for an answer, and nothing typed would be lost by a restart. */
export function endedOnError(reading: SeatCause): boolean {
  return (reading.screen.kind === 'rate limit' || reading.cause === 'error') && reading.box === 'empty';
}

const HELD_FRAME_PHRASE = 'Held message from another session';

function hasHeldFrame(text: string): boolean {
  return stripSgr(text).replace(/[─-╿|]/g, ' ').replace(/\s+/g, ' ').includes(HELD_FRAME_PHRASE);
}

export type SeatBlockCategory =
  | 'quota'
  | 'dialog'
  | 'choice-dialog'
  | 'error'
  | 'login'
  | 'dead-connection'
  | 'unrecognised'
  | 'unread';

/** The single shared block reading every send, wake, delivery, watch, and launch path consults
 *  before typing or claiming delivery. Fail-closed on unreadable, unrecognised, dialog, and
 *  quota-walled screens. */
export type SeatBlock =
  | { blocked: false; screen: Screen; cause: SeatCause }
  | {
      blocked: true;
      category: SeatBlockCategory;
      reason: string;
      reset: Reset | null;
      since?: number;
      screen: Screen;
      cause: SeatCause;
    };

export type SeatBlockInput = {
  cli: string;
  screenText: string | null | undefined;
  /** Pre-classified screen when the caller already ran `readScreen`, avoiding a duplicate parse. */
  screen?: Screen;
  limits?: LimitContext;
  options?: ScreenOptions;
  /** True only when the caller explicitly knows how to dismiss a declared post-turn feedback
   *  survey with its profile skip key (typed-wake.ts). Every other caller keeps it blocked. */
  allowFeedbackSurveySkip?: boolean;
};

function quotaReasonOf(screen: Extract<Screen, { kind: 'rate limit' }>): string {
  if (screen.reason === 'vendor limit') return 'out of usage';
  if (screen.reason === 'out of tokens') return 'out of tokens';
  if (screen.reason === 'monthly usage limit') return 'monthly usage limit';
  if (screen.reason === 'repeated HTTP 429') return 'repeated HTTP 429';
  if (screen.reason !== undefined && screen.reason !== '') return screen.reason;
  return 'out of quota';
}

export function readSeatBlock(input: SeatBlockInput): SeatBlock {
  const { cli, screenText, limits, options } = input;
  const classified = input.screen ?? readScreen(cli, screenText ?? undefined, options);
  const reading = blockCauseOf(cli, screenText, classified, limits);
  const { screen } = reading;
  const accountHold = limits?.accountHold;
  if (accountHold !== undefined) {
    return {
      blocked: true,
      category: 'quota',
      reason: 'out of quota',
      reset: accountHold.reset,
      since: accountHold.since,
      screen,
      cause: reading,
    };
  }
  const refusal = limits?.refusal?.();
  if (refusal !== undefined) {
    if (refusal.quota === true) {
      return {
        blocked: true,
        category: 'quota',
        reason: refusal.key === 'vendor limit' ? 'out of usage' : refusal.key === 'out of tokens' ? 'out of tokens' : 'out of quota',
        reset: refusal.reset,
        since: refusal.since,
        screen,
        cause: reading,
      };
    }
    return {
      blocked: true,
      category: 'error',
      reason: refusal.key,
      reset: null,
      since: refusal.since,
      screen,
      cause: reading,
    };
  }
  if (screenText === null || screenText === undefined) {
    return {
      blocked: true,
      category: 'unread',
      reason: 'screen unreadable',
      reset: null,
      screen,
      cause: reading,
    };
  }
  if (reading.cause === 'quota' && screen.kind === 'rate limit') {
    const wallSince = screen.reset === null ? undefined : limits?.seenAt?.(screen.reset.value) ?? undefined;
    return {
      blocked: true,
      category: 'quota',
      reason: quotaReasonOf(screen),
      reset: screen.reset,
      ...(wallSince === undefined ? {} : { since: wallSince }),
      screen,
      cause: reading,
    };
  }
  if (screen.kind === 'feedback survey' && input.allowFeedbackSurveySkip === true) {
    return { blocked: false, screen, cause: reading };
  }
  if (reading.cause === 'dialog') {
    return {
      blocked: true,
      category: screen.kind === 'login' ? 'login' : 'dialog',
      reason: screen.kind === 'login' ? 'login screen' : `${screen.kind} dialog`,
      reset: null,
      screen,
      cause: reading,
    };
  }
  if (screen.kind === 'dead connection') {
    return {
      blocked: true,
      category: 'dead-connection',
      reason: 'dead connection',
      reset: null,
      screen,
      cause: reading,
    };
  }
  if (reading.cause === 'error' && screen.kind === 'provider error') {
    const reason = screen.reason === 'model'
      ? 'model error'
      : screen.reason === 'repeated-api-error'
        ? `API Error ${screen.status ?? '?'}`
        : 'provider error';
    return {
      blocked: true,
      category: 'error',
      reason,
      reset: null,
      screen,
      cause: reading,
    };
  }
  if (screen.kind === 'unknown') {
    if (hasHeldFrame(screenText)) {
      return {
        blocked: true,
        category: 'dialog',
        reason: 'held message dialog',
        reset: null,
        screen,
        cause: reading,
      };
    }
    if (screen.provenance === 'floor') {
      return {
        blocked: true,
        category: 'choice-dialog',
        reason: 'choice dialog',
        reset: null,
        screen,
        cause: reading,
      };
    }
    return {
      blocked: true,
      category: 'unrecognised',
      reason: 'screen not recognised',
      reset: null,
      screen,
      cause: reading,
    };
  }
  return { blocked: false, screen, cause: reading };
}

/** Formats a blocked reading for send/wake refusal output:
 *  `seat blocked (<reason> until <reset>)` when reset is known, else `seat blocked (<reason>)`. */
export function formatSeatBlocked(block: Extract<SeatBlock, { blocked: true }>): string {
  if (block.reset !== null) {
    return `seat blocked (${block.reason} until ${block.reset.value})`;
  }
  return `seat blocked (${block.reason})`;
}
