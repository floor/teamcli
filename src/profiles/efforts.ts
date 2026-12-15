import { readFileSync } from 'node:fs';

/**
 * Effort words a lab allows, format 1. A lab is the seat's `vendor`.
 *
 * Words come from that lab's CLI help. A lab whose help or model list does not
 * list them is absent. A vendor with no entry accepts any effort: the field is
 * free text in the file (`meridian`, `deepseek`, `xai`, `openai`), and inventing
 * a list would refuse a seat this build cannot check.
 *
 *   `claude --version` (2026-10-12) printed `2.1.296 (Claude Code)`.
 *   `claude --help` names `--effort <level>` `(low, medium, high, xhigh, max)`.
 *   `agy --version` (2026-10-12) printed `1.3.3`.
 *   `agy --help` names `--effort` `(low|medium|high|xhigh|max)`.
 *
 *   `muse --version` (2026-10-16) printed `Muse Code 1.4.9 (1.4.9-R6297.1)`.
 *   `muse serve` answered `model/list` with `supportedReasoningEfforts`
 *   `minimal, low, medium, high, xhigh, max` for the Wonder and Spark 1.3 models. Spark 1.2
 *   stops at `xhigh`, and `muse exec --help` also names `none` and `ultra`; the list keeps the
 *   words every listed model takes.
 *
 * Left out the same day: `grok --help` names `--reasoning-effort <EFFORT>`
 * (alias `--effort`) and lists no words, and `grok models` lists model ids.
 * `codex --help` and `codex exec --help` do not name an effort. `cursor-agent
 * --help` does not list effort levels; `cursor-agent --list-models` prints
 * model ids, and one `--model` example contains `effort=high` inside a model id.
 */
export const EFFORT_FORMAT = 1;

export type EffortLabs = Readonly<Record<string, readonly string[]>>;

export type EffortVocabulary =
  | { ok: true; format: number; labs: EffortLabs }
  | { ok: false; message: string };

function wordsOf(lab: string, value: unknown): readonly string[] | string {
  if (!Array.isArray(value) || value.some((word) => typeof word !== 'string' || word === '')) {
    return `effort vocabulary labs.${lab} must be a list of words`;
  }
  return value;
}

/** The vocabulary a document declares. Format other than {@link EFFORT_FORMAT} is refused. */
export function parseEfforts(value: unknown): EffortVocabulary {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'effort vocabulary must be an object with format and labs' };
  }
  const record = value as Record<string, unknown>;
  if (record.format !== EFFORT_FORMAT) {
    const seen = typeof record.format === 'number' ? String(record.format) : JSON.stringify(record.format ?? null);
    return { ok: false, message: `effort vocabulary format is ${seen}; this build reads ${EFFORT_FORMAT}` };
  }
  if (record.labs === null || typeof record.labs !== 'object' || Array.isArray(record.labs)) {
    return { ok: false, message: 'effort vocabulary labs must be an object of lab names to word lists' };
  }
  const labs: Record<string, readonly string[]> = {};
  for (const [lab, words] of Object.entries(record.labs as Record<string, unknown>)) {
    const parsed = wordsOf(lab, words);
    if (typeof parsed === 'string') return { ok: false, message: parsed };
    labs[lab] = parsed;
  }
  return { ok: true, format: EFFORT_FORMAT, labs };
}

/** The vocabulary shipped beside this module. A file this build cannot read is a warning, not a failed check. */
export function shippedEfforts(): EffortVocabulary {
  let text: string;
  try {
    text = readFileSync(new URL('./efforts.json', import.meta.url), 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `effort vocabulary could not be read: ${message}` };
  }
  try {
    return parseEfforts(JSON.parse(text) as unknown);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `effort vocabulary is not JSON: ${message}` };
  }
}

/** Ordered effort words used by the owner ceiling. The launch vocabulary is CLI-specific. */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type EffortLevel = typeof EFFORT_LEVELS[number];

/** OD-20261215-02: unset imposes no owner cap. The highest vocabulary rank permits every
 * supported word; this is a policy bound, never a default effort to put on a launch.
 * CLI-specific launchEffortLevels still decides which words the seat may actually use. */
export const UNCAPPED_EFFORT_LEVEL = EFFORT_LEVELS[EFFORT_LEVELS.length - 1]!;
export const DEFAULT_SEAT_EFFORT_CAP = `default=${UNCAPPED_EFFORT_LEVEL}`;

export function effortRank(word: string): number {
  return EFFORT_LEVELS.indexOf(word as EffortLevel);
}

/** A default ceiling and optional per-role ceilings, e.g. `default=high,builder=medium`. */
export function parseEffortCap(raw: unknown): Map<string, EffortLevel> | null {
  if (typeof raw !== 'string') return null;
  const caps = new Map<string, EffortLevel>();
  for (const word of raw.split(',')) {
    const [role, level, extra] = word.includes('=') ? word.trim().split('=') : ['default', word.trim()];
    if (role === undefined || !/^[a-z][a-z0-9-]*$/.test(role) || level === undefined || effortRank(level) < 0 || extra !== undefined || caps.has(role)) return null;
    caps.set(role, level as EffortLevel);
  }
  return caps;
}

export function formatEffortCap(caps: Map<string, EffortLevel>): string {
  return [...caps].sort(([left], [right]) => left.localeCompare(right)).map(([role, level]) => `${role}=${level}`).join(',');
}

export function seatEffortCap(raw: unknown, role: string): EffortLevel {
  const caps = parseEffortCap(raw);
  return caps?.get(role) ?? caps?.get('default') ?? UNCAPPED_EFFORT_LEVEL;
}

export function inheritEffortCap(higher: unknown, lower: unknown): string {
  return formatEffortCap(new Map([...(parseEffortCap(higher) ?? []), ...(parseEffortCap(lower) ?? [])]));
}

export function effortCapWithin(lower: string, higher: string): boolean {
  const roles = new Set(['default', ...parseEffortCap(lower)!.keys(), ...parseEffortCap(higher)!.keys()]);
  return [...roles].every((role) => effortRank(seatEffortCap(lower, role)) <= effortRank(seatEffortCap(higher, role)));
}

/** The CLI spellings that the profiles can put on a launch, with the seat vendor when known. */
export function launchEffortLevels(cli: string, vendor?: string): readonly string[] {
  const basic = ['low', 'medium', 'high'];
  switch (cli) {
    case 'codex': return vendor === undefined || vendor === 'openai' ? [...basic, 'xhigh', 'max'] : [];
    case 'cursor': return [...basic, 'xhigh'];
    case 'antigravity':
    case 'grok': return basic;
    case 'claude-code':
    case 'muse': {
      if (cli === 'claude-code' && vendor !== undefined && vendor !== 'anthropic') return [];
      const shipped = shippedEfforts();
      return shipped.ok ? shipped.labs[cli === 'claude-code' ? 'anthropic' : 'meta'] ?? [] : [];
    }
    default: return [];
  }
}
