// `team usage`: each account's share used, when it resets, and its pace (design, section 7).
import type { Config } from './config.ts';
import type { Store } from './store.ts';

const HOUR = 3_600_000;
/** How long each window lasts, by the names Claude Code gives them. */
const WINDOWS: Record<string, number> = {
  five_hour: 5 * HOUR, seven_day: 168 * HOUR, seven_day_opus: 168 * HOUR, seven_day_sonnet: 168 * HOUR, weekly: 168 * HOUR,
};

export interface WindowUse {
  window: string;
  used: number | null;
  resetsAt: string | null;
  /** The share used over the share of the window gone: above 1, the wall comes before the reset. */
  pace: number | null;
  /** When the wall comes at this pace, if before the reset. */
  fullAt: string | null;
  /** When it was read. */
  at: string;
}

export interface AccountUse {
  account: string;
  /** The labs that use it, as `<entity>/<lab>`. */
  labs: string[];
  windows: WindowUse[];
  /** Its wall now: until when, and why. */
  wall: { until: string | null; reason: string } | null;
  tokens: { day: string; tokens: number }[];
}

/**
 * The pace of one window: how much faster than even it is used. Null when its length or its reset
 * is unknown, or less than a twentieth of it has gone, which is too soon to say.
 */
export function pace(window: string, used: number | null, resets: number | null, now: number): { pace: number | null; fullAt: number | null } {
  const length = WINDOWS[window];
  if (length === undefined || used === null || resets === null || resets <= now) return { pace: null, fullAt: null };
  const gone = length - (resets - now);
  if (gone < length / 20) return { pace: null, fullAt: null };
  const rate = used / gone; // share per millisecond
  const fullAt = rate > 0 && used < 1 ? now + (1 - used) / rate : null;
  return { pace: Math.round((used / (gone / length)) * 100) / 100, fullAt: fullAt !== null && fullAt < resets ? fullAt : null };
}

export function usageReport(store: Store, config: Config, days: number, now = Date.now()): AccountUse[] {
  const labs = new Map<string, string[]>();
  for (const entity of config.entities()) {
    for (const lab of config.labs(entity.name)) {
      const { account } = config.recipe(entity.name, lab);
      labs.set(account, [...labs.get(account) ?? [], `${entity.name}/${lab}`]);
    }
  }
  const tokens = store.tokensByDay(now - days * 24 * HOUR);
  for (const { account } of tokens) if (!labs.has(account)) labs.set(account, []);
  const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());
  return [...labs].sort(([a], [b]) => a.localeCompare(b)).map(([account, used]) => {
    const limit = store.limit(account);
    const current = limit !== null && (limit.resets === null || limit.resets > now);
    return {
      account,
      labs: used,
      windows: store.usage(account).map((row) => {
        const { pace: speed, fullAt } = pace(row.window, row.used, row.resets, now);
        return { window: row.window, used: row.used, resetsAt: iso(row.resets), pace: speed, fullAt: iso(fullAt), at: iso(row.at)! };
      }),
      wall: current ? { until: iso(limit.resets), reason: limit.reason } : null,
      tokens: tokens.filter((row) => row.account === account).map(({ day, tokens: count }) => ({ day, tokens: count })),
    };
  });
}
