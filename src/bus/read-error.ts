/** A checked source snapshot changed. This is metadata only, never record content.
 * Ordinary I/O, ownership and verification failures must not request a retry. */
export class EventSourceChangedError extends Error {
  constructor() { super('the event log source changed during read'); }
}

export type EventReadFailure = {
  ok: false;
  reason: string;
  cause?: 'source-changed';
  retryable?: true;
};

export function eventReadFailure(error: unknown, reason: string): EventReadFailure {
  return error instanceof EventSourceChangedError
    ? { ok: false, reason: error.message, cause: 'source-changed', retryable: true }
    : { ok: false, reason };
}
