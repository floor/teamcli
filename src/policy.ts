// Policies (design, section 10). The closest level wins: seat, then team, project, entity, and
// TeamCLI's default. An entity can lock a key, and then no lower level changes it.
// `team config explain` gives every key's value and the file it comes from.
import { UserError } from './errors.ts';

export type Level = 'seat' | 'team' | 'project' | 'entity' | 'default';
export const LEVELS: Level[] = ['seat', 'team', 'project', 'entity'];

/** One level's policies, as written, with the file they are in. */
export interface Layer {
  level: Level;
  file: string;
  values: Record<string, unknown>;
}

interface Key<T> {
  meaning: string;
  fallback: T;
  /** Where it may be set; every level when absent. */
  levels?: Level[];
  parse(value: unknown): T;
  show(value: T): string;
}

const list = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((one) => typeof one === 'string' && one !== '')) throw new Error('must be a list of names');
  return value as string[];
};
const oneOf = <T extends string>(...words: T[]) => (value: unknown): T => {
  if (typeof value !== 'string' || !words.includes(value as T)) throw new Error(`must be ${words.join(' or ')}`);
  return value as T;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== 'boolean') throw new Error('must be true or false');
  return value;
};
const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** `90s`, `20m`, `2h`, `14d`. */
const duration = (value: unknown): number => {
  const found = typeof value === 'string' ? /^(\d+)\s*([smhd])$/.exec(value.trim()) : null;
  if (found === null || Number(found[1]) === 0) throw new Error('must be a time such as 90s, 20m, 2h or 14d');
  return Number(found[1]) * UNITS[found[2]!]!;
};
const showTime = (ms: number): string => {
  for (const unit of ['d', 'h', 'm', 's']) if (ms % UNITS[unit]! === 0) return `${ms / UNITS[unit]!}${unit}`;
  return `${ms}ms`;
};
const share = (value: unknown): number => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d+)?%$/.test(value) ? Number(value.slice(0, -1)) / 100 : NaN;
  if (!(number > 0 && number <= 1)) throw new Error('must be a share such as 80% or 0.8');
  return number;
};

export const KEYS = {
  labs: { meaning: 'The labs a seat may use, in fallback order', fallback: [] as string[], parse: list, show: (v: string[]) => (v.length === 0 ? 'none: an alarm, no swap' : v.join(', ')) },
  'quota.swap': { meaning: 'auto, or ask the coordinator: every swap TeamCLI starts by itself', fallback: 'auto' as 'auto' | 'ask', parse: oneOf('auto', 'ask'), show: String },
  'quota.warn': { meaning: 'The share used that gives a warning', fallback: 0.8, parse: share, show: (v: number) => `${Math.round(v * 100)}%` },
  'quota.overage': { meaning: 'Allow paid overage; only the owner sets it', fallback: false, levels: ['entity'] as Level[], parse: flag, show: String },
  'turn.silent': { meaning: 'Time without output, or with a message unread in a terminal seat, before an alarm', fallback: 20 * 60_000, parse: duration, show: showTime },
  'turns.max': {
    meaning: 'Turns running at once on a machine; others wait as queued', fallback: 8, levels: ['entity'] as Level[],
    parse: (value: unknown) => {
      if (!Number.isInteger(value) || (value as number) < 1) throw new Error('must be a whole number, 1 or more');
      return value as number;
    },
    show: String,
  },
  effort: { meaning: 'Reasoning effort', fallback: null as string | null, parse: (value: unknown) => { if (typeof value !== 'string' || value === '') throw new Error('must be an effort word'); return value; }, show: (v: string | null) => v ?? "the role's" },
  confine: { meaning: 'worktree, sandbox or container', fallback: 'sandbox' as 'worktree' | 'sandbox' | 'container', parse: oneOf('worktree', 'sandbox', 'container'), show: String },
  'security.callers': {
    meaning: 'on: each command needs its right, or an owner grant (design, section 9); off: every caller runs every command',
    fallback: 'off' as 'on' | 'off', levels: ['entity'] as Level[], parse: oneOf('on', 'off'), show: String,
  },
  bypass: { meaning: 'Run a seat without permission checks', fallback: false, levels: ['seat'] as Level[], parse: flag, show: String },
  'alarm.to': {
    meaning: 'Who gets alarms: lead, coordinator, or addresses', fallback: ['lead', 'coordinator'],
    parse: (value: unknown) => {
      const names = list(value);
      for (const name of names) if (name !== 'lead' && name !== 'coordinator' && !/^[a-z0-9-]+@[a-z0-9-]+$/.test(name)) throw new Error(`"${name}" is not lead, coordinator or <seat>@<team>`);
      return names;
    },
    show: (v: string[]) => v.join(', '),
  },
  'send.entities': { meaning: 'Other entities a seat may write to', fallback: [] as string[], parse: list, show: (v: string[]) => (v.length === 0 ? 'none' : v.join(', ')) },
  'keep.turns': { meaning: 'How long turn logs are kept', fallback: 14 * 86_400_000, parse: duration, show: showTime },
} satisfies Record<string, Key<never> | Key<unknown> | object>;

export type PolicyKey = keyof typeof KEYS;
export type PolicyValue<K extends PolicyKey> = (typeof KEYS)[K]['fallback'];

export interface Resolved<K extends PolicyKey = PolicyKey> {
  key: K;
  value: PolicyValue<K>;
  shown: string;
  level: Level;
  /** The file it comes from; none for TeamCLI's default. */
  file: string | null;
  /** A lower level that set it, and was overruled by the entity's lock. */
  overruled?: { level: Level; file: string };
}

/** `quota: { swap: ask }` and `quota.swap: ask` say the same. */
export function flatten(values: unknown, where: string): Record<string, unknown> {
  if (values === undefined || values === null) return {};
  if (typeof values !== 'object' || Array.isArray(values)) throw new UserError(`${where}: policies must be a map of keys`);
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [inner, one] of Object.entries(flatten(value, where))) flat[`${key}.${inner}`] = one;
    } else {
      flat[key] = value;
    }
  }
  return flat;
}

/** Checks every key of one level; a wrong one is refused with its file and what it must be. */
export function check(layer: Layer): void {
  for (const [key, value] of Object.entries(layer.values)) {
    const known = KEYS[key as PolicyKey] as Key<unknown> | undefined;
    if (known === undefined) throw new UserError(`${layer.file}: there is no policy "${key}"`, `the policies are: ${Object.keys(KEYS).join(', ')}`);
    if (known.levels !== undefined && !known.levels.includes(layer.level)) {
      throw new UserError(`${layer.file}: ${key} is set at the ${known.levels.join(' or ')} level only, not the ${layer.level}'s`);
    }
    try {
      known.parse(value);
    } catch (error) {
      throw new UserError(`${layer.file}: ${key} ${(error as Error).message}`);
    }
  }
}

/** The value of a key: the closest level that sets it, unless the entity locks it. */
export function resolve<K extends PolicyKey>(key: K, layers: Layer[], locked: string[]): Resolved<K> {
  const known = KEYS[key] as unknown as Key<PolicyValue<K>>;
  const ordered = LEVELS.flatMap((level) => layers.filter((layer) => layer.level === level));
  const setting = ordered.filter((layer) => layer.values[key] !== undefined);
  const entity = setting.find((layer) => layer.level === 'entity');
  const lower = setting.find((layer) => layer.level !== 'entity');
  // A locked key is the entity's, or TeamCLI's default if the entity sets none: nothing below counts.
  const lock = locked.includes(key);
  const chosen = lock ? entity : setting[0];
  const overruled = lock && lower !== undefined ? { overruled: { level: lower.level, file: lower.file } } : {};
  if (chosen === undefined) return { key, value: known.fallback, shown: known.show(known.fallback), level: 'default', file: null, ...overruled };
  const value = known.parse(chosen.values[key]);
  return { key, value, shown: known.show(value), level: chosen.level, file: chosen.file, ...overruled };
}

/** Writes a value given on the command line in the form the file keeps. */
export function parseWord(key: PolicyKey, word: string): unknown {
  const known = KEYS[key] as Key<unknown>;
  let value: unknown = word;
  if (word === 'true' || word === 'false') value = word === 'true';
  else if (/^\d+$/.test(word) && key === 'turns.max') value = Number(word);
  else if (Array.isArray(known.fallback)) value = word === '' || word === 'none' ? [] : word.split(',').map((one) => one.trim());
  try {
    known.parse(value);
  } catch (error) {
    throw new UserError(`${key} ${(error as Error).message}`);
  }
  return value;
}
