// A version/display correction changes one seat's recorded identity atomically. It does not
// select a new launch model: the checked model/effort editors keep those operations.
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseYaml, toValue, type YamlNode, type YamlValue } from '../yaml.ts';
import { parseValue, type RecordPath } from './team-record.ts';

const FIELD = /^seats\.([A-Za-z0-9][A-Za-z0-9._-]*)\.(version|display)$/;
const MAX_YAML = 64 * 1024;
export type VersionDisplayInput = { edits: Array<{ path: RecordPath; value: YamlValue }> };

function yamlValue(path: string, node: YamlNode): YamlValue {
  // Versions are identifiers, not measurements: preserve 4.10 rather than round it to 4.1.
  return FIELD.test(path) && path.endsWith('.version') && node.kind === 'scalar' && typeof node.value === 'number'
    ? node.raw : toValue(node);
}

/** Recognize a pair before the model and effort parsers; leave their inputs unchanged. */
export function versionDisplayInput(words: string[], from: string | undefined, cwd: string): VersionDisplayInput | string | null {
  if (words[0] !== 'set') return null;
  let entries: Array<[string, YamlValue]> = [];
  if (from !== undefined) {
    if (words.length !== 1) return 'pass either version/display assignments or --from <yaml>';
    try {
      const file = resolve(cwd, from);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_YAML) return '--from requires a regular YAML file of at most 64 KiB';
      const yaml = parseYaml(readFileSync(file, 'utf8'));
      if (yaml.kind !== 'map') return '--from requires a map of seat settings';
      for (const entry of yaml.entries) {
        if (entry.key === 'seats' && entry.value.kind === 'map') {
          for (const seat of entry.value.entries) {
            if (seat.value.kind !== 'map') return '--from seats must map seat names to fields';
            for (const field of seat.value.entries) {
              const path = `seats.${seat.key}.${field.key}`;
              entries.push([path, yamlValue(path, field.value)]);
            }
          }
        } else entries.push([entry.key, yamlValue(entry.key, entry.value)]);
      }
    } catch {
      return '--from could not read a YAML map of seat settings';
    }
  } else {
    if (!words.slice(1).some(word => FIELD.test(word.slice(0, word.indexOf('='))))) return null;
    entries = words.slice(1).map(word => {
      const at = word.indexOf('=');
      if (at < 0) return [word, null];
      const path = word.slice(0, at), raw = word.slice(at + 1);
      const value = parseValue(raw);
      return [path, FIELD.test(path) && path.endsWith('.version') && typeof value === 'number' ? raw.trim() : value];
    });
  }
  // Model/version and effort changes retain their dedicated catalogue and policy checks.
  if (!entries.some(([path]) => FIELD.test(path) && path.endsWith('.display'))
    && entries.some(([path]) => /\.(model|effort)$/.test(path))) return null;
  if (!entries.some(([path]) => FIELD.test(path))) return null;
  let name: string | undefined;
  const fields = new Set<string>();
  const edits: VersionDisplayInput['edits'] = [];
  for (const [path, value] of entries) {
    const match = FIELD.exec(path);
    if (match === null || /^\d+$/.test(match[1]!)) return 'change only seats.<seat>.version and seats.<seat>.display together';
    if (name !== undefined && name !== match[1]) return 'change version and display for one seat at a time';
    name = match[1]!;
    const field = match[2]!;
    if (fields.has(field)) return `${name} names ${field} twice`;
    fields.add(field);
    edits.push({ path: ['seats', name, field], value });
  }
  if (!fields.has('version') || !fields.has('display')) return 'give both seats.<seat>.version and seats.<seat>.display';
  return { edits };
}
