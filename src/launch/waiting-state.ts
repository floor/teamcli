import type { SeatState } from '../state.ts';

/** A free composer or running turn proves an ordinary dialog is no longer waiting.
 * Sent-answer recovery records keep their receipt obligations and are never cleared here. */
export function waitIsOver(waiting: SeatState['waiting'], kind: string): boolean {
  if (waiting?.state !== 'waiting-owner') return false;
  if (waiting.classification === 'trust' || waiting.classification === 'question' || waiting.classification === 'confirmation') {
    return kind === 'idle' || kind === 'working';
  }
  return (waiting.classification === 'provider error' || waiting.classification === 'rate limit') && kind === 'idle';
}
