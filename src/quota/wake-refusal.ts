import type { Reset, Screen } from '../watch/screen.ts';

export type WakeRefusal = { key: string; quota: boolean; reset: Reset | null };

export function wakeRefusalText(refusal: WakeRefusal, since: number): string {
  const at = new Date(since).toISOString();
  if (!refusal.quota) return `seat held on ${refusal.key} since ${at}`;
  const reset = refusal.reset === null ? 'no reset known' : `resets ${refusal.reset.kind} ${refusal.reset.value}`;
  return `seat out of quota since ${at} (${reset})`;
}

/** Only a usage wall or a non-transient client refusal repeated on consecutive turns. */
export function wakeRefusalOf(screen: Screen): WakeRefusal | null {
  if (screen.kind === 'provider error' && screen.wakeRefusal === true && screen.status !== undefined) {
    return { key: `API Error ${screen.status}`, quota: false, reset: null };
  }
  if (screen.kind !== 'rate limit' || (screen.reason !== undefined
    && screen.reason !== 'monthly usage limit'
    && screen.reason !== 'repeated HTTP 429'
    && screen.reason !== 'vendor limit'
    && screen.reason !== 'out of tokens')) return null;
  return { key: screen.reason ?? 'usage limit', quota: true, reset: screen.reset };
}
