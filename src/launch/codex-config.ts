// The Codex config overrides a launch line carries, read the way codex-cli reads them
// (codex-rs/utils/cli/src/config_override.rs): `-c`/`--config` is one clap option, so its value is
// the next argument, or attached to the flag (`-ck=v`, `-c=k=v`, `--config=k=v`). A value is split
// at its first `=`, and both halves are trimmed. The value is read as TOML (`_x_ = <value>`), and
// text that is no TOML value stays a string. Each override replaces whatever its path held before
// it, a whole table included, so a later `-c notice={...}` replaces an earlier `notice.x` pair and
// a later `notice.x` pair goes into an earlier `notice={...}` table. One reader serves every
// caller: the TUI words, the managed app-server's start words, and the attached TUI's line.
//
// Every key and value is decoded by the repository's own TOML reader (src/launch/toml.ts): bare,
// quoted and dotted keys alike, every escape TOML gives (`\u`, `\U` and the rest), in the `-c`
// key and inside an inline table. The CLI splits a `-c` key on `.` without unquoting it, so a
// quoted `-c` key the TOML reading names as a TUI-only key is one the CLI would not apply to it.
// Taking it as that key anyway is the safe side both ways: the line's own word stands on the TUI,
// and the server never gets it.
import { parseToml, type TomlTable } from './toml.ts';

/** One config override taken from an argument and the one after it: `-c k=v`, `--config k=v`,
 *  `-ck=v`, `-c=k=v` or `--config=k=v`. `took` is 1 when the value is the next argument. Null for
 *  any other argument, and for a flag with no value after it. The words are already decoded, as
 *  the CLI receives them. */
export function codexConfigArg(word: string, next: string | undefined): { value: string; took: 0 | 1 } | null {
  if (word === '-c' || word === '--config') return next === undefined ? null : { value: next, took: 1 };
  if (word.startsWith('--config=')) return { value: word.slice('--config='.length), took: 0 };
  // clap's attached short value: `-ck=v`, and `-c=k=v` with its `=` dropped.
  if (word.startsWith('-c') && !word.startsWith('--') && word.length > 2) {
    const rest = word.slice(2);
    return { value: rest.startsWith('=') ? rest.slice(1) : rest, took: 0 };
  }
  return null;
}

/** Every override value on decoded words, in order. A bare `--` ends option parsing. */
export function codexConfigOverrides(decoded: readonly string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < decoded.length; i++) {
    const word = decoded[i]!;
    if (word === '--') break;
    const option = codexConfigArg(word, decoded[i + 1]);
    if (option === null) continue;
    values.push(option.value);
    i += option.took;
  }
  return values;
}

/** One override's key and value, split at the first `=` and trimmed; null for one with no `=` or
 *  no key, which the CLI refuses. */
export function configPair(pair: string): { key: string; value: string } | null {
  const at = pair.indexOf('=');
  if (at < 0) return null;
  const key = pair.slice(0, at).trim();
  return key === '' ? null : { key, value: pair.slice(at + 1).trim() };
}

/** A key path as TOML reads it, by the repository's own reader: bare, quoted and dotted parts,
 *  escapes decoded. Null for text that is no TOML key. */
function tomlKeyPath(text: string): string[] | null {
  // One line holds one key: a line break could make the text a header and a key.
  if (/[\r\n]/.test(text)) return null;
  let at: unknown;
  try {
    at = parseToml(`${text} = 0\n`);
  } catch {
    return null;
  }
  const path: string[] = [];
  while (isTable(at)) {
    const keys = Object.keys(at);
    if (keys.length !== 1) return null;
    path.push(keys[0]!);
    at = at[keys[0]!];
  }
  return at === 0 && path.length > 0 ? path : null;
}

/** A `-c` key's path: as TOML reads it, or split on every `.` as the CLI splits it when the text
 *  is no TOML key. */
function pathOf(key: string): string[] {
  return tomlKeyPath(key) ?? key.split('.');
}

function isTable(value: unknown): value is TomlTable {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An override's value as the CLI reads it: the TOML value, by the repository's reader, or null
 *  for text that is none (the CLI then keeps it as a string). */
function tomlValue(text: string): { value: unknown } | null {
  try {
    return { value: parseToml(`_x_ = ${text}\n`)['_x_'] };
  } catch {
    return null;
  }
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => path[index] === part);
}

/** Whether a decoded table holds a value at `rest`. */
function holds(table: unknown, rest: readonly string[]): boolean {
  let at = table;
  for (const part of rest) {
    if (!isTable(at) || !Object.prototype.hasOwnProperty.call(at, part)) return false;
    at = at[part];
  }
  return true;
}

/** Every value of a decoded table as `path -> value`, a table with no field being a value of its
 *  own. Keys are joined by JSON so a key holding a `.` stays one part. */
function leaves(table: TomlTable, path: string[] = [], out = new Map<string, string>()): Map<string, string> {
  const keys = Object.keys(table);
  if (keys.length === 0 && path.length > 0) out.set(JSON.stringify(path), '{}');
  for (const key of keys) {
    const value = table[key];
    if (isTable(value)) leaves(value, [...path, key], out);
    else out.set(JSON.stringify([...path, key]), canonical(value));
  }
  return out;
}

/** A decoded value as text that does not depend on its tables' key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isTable(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  if (typeof value === 'number') return Number.isNaN(value) ? 'nan' : String(value);
  return JSON.stringify(value);
}

type Entry = { path: string[]; start: number; valueStart: number; end: number };

/**
 * An inline table's entries, each with its key path and its span in `text`, for a text the
 * repository's TOML reader has already read as one inline table. The scan only finds where each
 * entry starts and ends; every key is decoded by that reader. Null when the scan cannot place the
 * entries.
 */
function inlineEntries(text: string): Entry[] | null {
  let at = 0;
  const space = () => {
    while (at < text.length && (text[at] === ' ' || text[at] === '\t')) at++;
  };
  // A basic string's end (past its closing quote), or -1.
  const basic = (from: number): number => {
    for (let i = from + 1; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') return i + 1;
    }
    return -1;
  };
  const literal = (from: number): number => {
    const close = text.indexOf("'", from + 1);
    return close < 0 ? -1 : close + 1;
  };
  const multiline = (from: number, quote: string): number => {
    for (let i = from + 3; i <= text.length - 3; i++) {
      if (quote === '"""' && text[i] === '\\') { i++; continue; }
      if (text.startsWith(quote, i)) {
        // Up to two quotes may close the content itself: `""""` ends one later.
        let end = i + 3;
        while (end < text.length && text[end] === quote[0] && end - i < 5) end++;
        return end;
      }
    }
    return -1;
  };
  // A string of any form at `at`: its end, or -1.
  const string = (): number => {
    if (text.startsWith('"""', at) || text.startsWith("'''", at)) return multiline(at, text.slice(at, at + 3));
    return text[at] === '"' ? basic(at) : literal(at);
  };
  // The key's text, up to its `=`.
  const key = (): string | null => {
    const start = at;
    for (;;) {
      const c = text[at];
      if (c === undefined) return null;
      if (c === '=') return text.slice(start, at);
      if (c === '"' || c === "'") {
        const end = c === '"' ? basic(at) : literal(at);
        if (end < 0) return null;
        at = end;
        continue;
      }
      at++;
    }
  };
  // Moves past one value, or fails.
  const value = (): boolean => {
    space();
    const c = text[at];
    if (c === '{') return table() !== null;
    if (c === '"' || c === "'") {
      const end = string();
      if (end < 0) return false;
      at = end;
      return true;
    }
    if (c === '[') {
      let depth = 0;
      while (at < text.length) {
        const d = text[at]!;
        if (d === '"' || d === "'") {
          const end = string();
          if (end < 0) return false;
          at = end;
          continue;
        }
        // An array may hold comments, to the end of their line.
        if (d === '#') {
          while (at < text.length && text[at] !== '\n') at++;
          continue;
        }
        if (d === '[' || d === '{') depth++;
        else if (d === ']' || d === '}') {
          depth--;
          if (depth === 0) {
            at++;
            return d === ']';
          }
        }
        at++;
      }
      return false;
    }
    // A number, a boolean or a date: up to the entry's end. A date may hold one space.
    const bare = /^[^,}\s]+(?: [0-9][^,}\s]*)?/.exec(text.slice(at));
    if (bare === null) return false;
    at += bare[0].length;
    return true;
  };
  const table = (): Entry[] | null => {
    space();
    if (text[at] !== '{') return null;
    at++;
    const entries: Entry[] = [];
    space();
    if (text[at] === '}') {
      at++;
      return entries;
    }
    for (;;) {
      space();
      const start = at;
      const written = key();
      const path = written === null ? null : tomlKeyPath(written);
      if (path === null) return null;
      at++;
      space();
      const valueStart = at;
      if (!value()) return null;
      entries.push({ path, start, valueStart, end: at });
      space();
      if (text[at] === ',') {
        at++;
        continue;
      }
      if (text[at] === '}') {
        at++;
        return entries;
      }
      return null;
    }
  };
  const entries = table();
  if (entries === null) return null;
  space();
  return at === text.length ? entries : null;
}

/** Whether an override's value is an inline table holding a value at `rest`. */
function tableHolds(text: string, rest: readonly string[]): boolean {
  const read = tomlValue(text);
  return read !== null && isTable(read.value) && holds(read.value, rest);
}

/** The inline table without every value at `rest` or below it, its other entries as they were
 *  written: `none` when it holds none, `drop` when it does and its entries cannot be placed. */
function tableWithout(text: string, rest: readonly string[]): { text: string } | 'none' | 'drop' {
  const trimmed = text.trim();
  if (!tableHolds(trimmed, rest)) return 'none';
  const entries = inlineEntries(trimmed);
  if (entries === null) return 'drop';
  const kept: string[] = [];
  for (const entry of entries) {
    if (startsWith(entry.path, rest)) continue;
    if (startsWith(rest, entry.path)) {
      const inner = tableWithout(trimmed.slice(entry.valueStart, entry.end), rest.slice(entry.path.length));
      if (inner === 'drop') return 'drop';
      if (inner !== 'none') {
        kept.push(`${trimmed.slice(entry.start, entry.valueStart)}${inner.text}`);
        continue;
      }
    }
    kept.push(trimmed.slice(entry.start, entry.end).trim());
  }
  return { text: `{${kept.join(', ')}}` };
}

/** Whether `after` is `before` with every value at `rest` or below it taken out, as the
 *  repository's TOML reader decodes both: no value there, and every other value the same. */
function strippedOf(before: string, after: string, rest: readonly string[]): boolean {
  const was = tomlValue(before);
  const now = tomlValue(after);
  if (was === null || now === null || !isTable(was.value) || !isTable(now.value) || holds(now.value, rest)) return false;
  const wanted = [...leaves(was.value)].filter(([path]) => !startsWith(JSON.parse(path) as string[], rest));
  const got = leaves(now.value);
  return wanted.length === got.size && wanted.every(([path, value]) => got.get(path) === value);
}

/** Whether the overrides, read in order, leave `key` set: by a pair for it or below it, or by a
 *  parent's inline table that holds it. A later parent pair replaces the whole table, so a
 *  later one without the key unsets it. */
export function codexConfigSets(overrides: readonly string[], key: string): boolean {
  const target = pathOf(key);
  let sets = false;
  for (const override of overrides) {
    const pair = configPair(override);
    if (pair === null) continue;
    const path = pathOf(pair.key);
    if (startsWith(path, target)) sets = true;
    else if (startsWith(target, path)) sets = tableHolds(pair.value, target.slice(path.length));
  }
  return sets;
}

/** One override without the values under `keys`: null when the override sets one of them or a
 *  value below one; a parent's inline table with those fields taken out and its other fields
 *  kept as written; any other override exactly as it was. A table that holds one of them but
 *  whose rewrite the TOML reader does not read back as exactly that table without them is
 *  dropped whole: the field never passes. */
export function codexConfigWithout(override: string, keys: readonly string[]): string | null {
  const pair = configPair(override);
  if (pair === null) return override;
  const path = pathOf(pair.key);
  let value = pair.value;
  let changed = false;
  for (const key of keys) {
    const target = pathOf(key);
    if (startsWith(path, target)) return null;
    if (!startsWith(target, path)) continue;
    const rest = target.slice(path.length);
    const stripped = tableWithout(value, rest);
    if (stripped === 'none') continue;
    if (stripped === 'drop' || !strippedOf(value, stripped.text, rest)) return null;
    value = stripped.text;
    changed = true;
  }
  return changed ? `${pair.key}=${value}` : override;
}
