// Plain text for a person or an agent to read: aligned columns, short times, no color.

export function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]!.length))) ?? [];
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n');
}

export function ago(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** One line, cut at `width`. */
export function short(text: string, width = 100): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > width ? `${line.slice(0, width - 1)}…` : line;
}

/**
 * A path as a person reads it: under the home, as `~/…`. For text only; `--json` keeps the whole
 * path. Ported from 0.5's output/text.ts, whose other helpers served commands 1.0 does not have.
 */
export function displayPath(path: string, home = process.env.HOME ?? ''): string {
  const clean = home.length > 1 && home.endsWith('/') ? home.slice(0, -1) : home;
  if (clean === '' || clean === '/') return path;
  if (path === clean) return '~';
  return path.startsWith(`${clean}/`) ? `~${path.slice(clean.length)}` : path;
}
