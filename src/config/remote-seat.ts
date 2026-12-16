import { parseValue } from './team-record.ts';

/** The remote-main config capability is deliberately smaller than the local record editor. */
export const REMOTE_SEAT_KEYS = ['launch', 'model', 'version', 'display', 'effort', 'nickname', 'label'] as const;
export type RemoteSeatValues = Partial<Record<(typeof REMOTE_SEAT_KEYS)[number], string>>;
const keys: ReadonlySet<string> = new Set(REMOTE_SEAT_KEYS);
export const REMOTE_SEAT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function remoteSeatValues(value: unknown): RemoteSeatValues | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.some(([key, word]) => !keys.has(key) || typeof word !== 'string')) return null;
  return value as RemoteSeatValues;
}

export function remoteSeatInput(words: string[]): { seat: string; values: RemoteSeatValues } | { error: string } {
  const edits: Array<[string, string]> = [];
  if (words.length === 2 && !words[0]!.includes('=')) edits.push([words[0]!, words[1]!]);
  else for (const word of words) {
    const at = word.indexOf('=');
    if (at < 0) return { error: 'give seats.<seat>.<key> <value>, or paired seat assignments' };
    edits.push([word.slice(0, at), word.slice(at + 1)]);
  }
  let seat: string | undefined;
  const values: Record<string, string> = {};
  for (const [path, value] of edits) {
    const parts = path.split('.');
    if (parts.length !== 3 || parts[0] !== 'seats' || !REMOTE_SEAT_NAME.test(parts[1]!) || !keys.has(parts[2]!)) {
      return { error: `remote seat config allows only seats.<seat>.${REMOTE_SEAT_KEYS.join('|')}` };
    }
    if (seat !== undefined && seat !== parts[1]) return { error: 'one remote config call edits one named seat' };
    seat = parts[1]!;
    if (Object.hasOwn(values, parts[2]!)) return { error: 'a remote seat setting was given more than once' };
    values[parts[2]!] = value;
  }
  if (seat === undefined) return { error: 'a seat setting is required' };
  return { seat, values };
}

export function remoteSeatArgv(seat: string, values: RemoteSeatValues): string[] {
  const entries = Object.entries(values);
  // A version is an identifier. Keep a single remote version write a YAML string, just
  // as the paired version/display editor does (4.10 must never become numeric 4.1).
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    const parsed = key === 'version' ? parseValue(value) : undefined;
    const word = key === 'version' ? JSON.stringify(typeof parsed === 'string' ? parsed : value) : value;
    return ['set', `seats.${seat}.${key}`, word];
  }
  return ['set', ...entries.map(([key, value]) => `seats.${seat}.${key}=${value}`)];
}
