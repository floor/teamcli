// The Codex config overrides a launch line carries, read the way codex-cli reads them
// (codex-rs/utils/cli/src/config_override.rs): `-c`/`--config` is one clap option, so its value is
// the next argument, or attached to the flag (`-ck=v`, `-c=k=v`, `--config=k=v`). A value is split
// at its first `=`, and both halves are trimmed. The key is a dotted path, split on `.`, and the
// value is read as TOML. Each override replaces whatever its path held before it, a whole table
// included, so a later `-c notice={...}` replaces an earlier `notice.x` pair and a later
// `notice.x` pair goes into an earlier `notice={...}` table. One reader serves every caller: the
// TUI words, the managed app-server's start words, and the attached TUI's line.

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

/** A key path as the CLI splits it: on every `.`, with nothing trimmed or unquoted. */
function pathOf(key: string): string[] {
  return key.split('.');
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => path[index] === part);
}

type Entry = { path: string[]; start: number; valueStart: number; end: number };

/**
 * A TOML inline table's entries, each with its key path (a dotted key, with its bare or quoted
 * parts) and its span in `text`. Null when `text` is not one inline table. The CLI then reads
 * the value as some other TOML value, or as a plain string when it is not TOML at all, and
 * neither holds a table. The grammar is TOML 1.0's single-line inline table: no trailing comma,
 * no newline between entries.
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
      else if (text[i] === '\n') return -1;
    }
    return -1;
  };
  const literal = (from: number): number => {
    const close = text.indexOf("'", from + 1);
    return close < 0 || text.slice(from + 1, close).includes('\n') ? -1 : close + 1;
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
  const key = (): string[] | null => {
    const path: string[] = [];
    for (;;) {
      space();
      const c = text[at];
      if (c === '"') {
        const end = basic(at);
        if (end < 0) return null;
        try {
          path.push(JSON.parse(text.slice(at, end)) as string);
        } catch {
          return null;
        }
        at = end;
      } else if (c === "'") {
        const end = literal(at);
        if (end < 0) return null;
        path.push(text.slice(at + 1, end - 1));
        at = end;
      } else {
        const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(at));
        if (bare === null) return null;
        path.push(bare[0]);
        at += bare[0].length;
      }
      space();
      if (text[at] !== '.') return path;
      at++;
    }
  };
  // Moves past one value, or fails.
  const value = (): boolean => {
    space();
    const c = text[at];
    if (c === '{') {
      const inner = table();
      return inner !== null;
    }
    if (text.startsWith('"""', at) || text.startsWith("'''", at)) {
      const end = multiline(at, text.slice(at, at + 3));
      if (end < 0) return false;
      at = end;
      return true;
    }
    if (c === '"' || c === "'") {
      const end = c === '"' ? basic(at) : literal(at);
      if (end < 0) return false;
      at = end;
      return true;
    }
    if (c === '[') {
      let depth = 0;
      while (at < text.length) {
        const d = text[at]!;
        if (text.startsWith('"""', at) || text.startsWith("'''", at)) {
          const end = multiline(at, text.slice(at, at + 3));
          if (end < 0) return false;
          at = end;
          continue;
        }
        if (d === '"' || d === "'") {
          const end = d === '"' ? basic(at) : literal(at);
          if (end < 0) return false;
          at = end;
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
      const path = key();
      if (path === null || text[at] !== '=') return null;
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

/** Whether an inline table holds a value at `rest` or below it, its own dotted keys and nested
 *  tables both read. */
function tableHolds(text: string, rest: readonly string[]): boolean {
  const entries = inlineEntries(text);
  if (entries === null) return false;
  return entries.some((entry) => startsWith(entry.path, rest)
    || (startsWith(rest, entry.path) && tableHolds(text.slice(entry.valueStart, entry.end), rest.slice(entry.path.length))));
}

/** The inline table without every value at `rest` or below it, with its other entries as they
 *  were written. Null when the table holds none: nothing to take out. */
function tableWithout(text: string, rest: readonly string[]): string | null {
  const entries = inlineEntries(text.trim());
  if (entries === null) return null;
  const trimmed = text.trim();
  let changed = false;
  const kept: string[] = [];
  for (const entry of entries) {
    if (startsWith(entry.path, rest)) {
      changed = true;
      continue;
    }
    const raw = trimmed.slice(entry.start, entry.end).trim();
    if (startsWith(rest, entry.path)) {
      const inner = tableWithout(trimmed.slice(entry.valueStart, entry.end), rest.slice(entry.path.length));
      if (inner !== null) {
        changed = true;
        kept.push(`${trimmed.slice(entry.start, entry.valueStart)}${inner}`);
        continue;
      }
    }
    kept.push(raw);
  }
  return changed ? `{${kept.join(', ')}}` : null;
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
 *  kept; any other override exactly as it was. */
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
    const stripped = tableWithout(value, target.slice(path.length));
    if (stripped !== null) {
      value = stripped;
      changed = true;
    }
  }
  return changed ? `${pair.key}=${value}` : override;
}
