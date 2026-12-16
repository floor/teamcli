// Compact retired episode files without dropping their replay-lifetime proofs.
// Publication ledgers stay separate and unchanged. Each pack is bounded; no
// process retains its contents between lookups or housekeeping turns.
import { closeSync, constants, fstatSync, lstatSync, readSync, readdirSync } from 'node:fs';
import { openSync, rmdirSync, unlinkSync } from '../host/guarded-fs.ts';
import { join, dirname, basename } from 'node:path';
import { ensureFoldersBelow } from './history.ts';
import { writeStateFile } from '../file-write.ts';
import { fsyncFolder } from '../queue/durable.ts';
import { withLock, LockBusyError } from '../state.ts';

const MAX_PACK_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_BYTES = 1024 * 1024;
const EPISODES_PER_PASS = 64;
const turns = new Map<string, number>();
type Pack = { format: 1; files: Record<string, string> };
const markerHash = (name: string): string | null => /^([0-9a-f]{16})\.json$/.exec(name)?.[1] ?? null;
const attemptsHash = (name: string): string | null => /^fallback-attempts-([0-9a-f]{16})\.jsonl$/.exec(name)?.[1] ?? null;
const hashOf = (name: string) => markerHash(name) ?? attemptsHash(name);
function same(a: ReturnType<typeof lstatSync>, b: ReturnType<typeof lstatSync>): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function textAt(path: string, maximum: number): string {
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || (process.getuid && before.uid !== process.getuid()) || before.size > maximum) throw new Error('the archived file is not a bounded owned single-link file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(before, fstatSync(fd))) throw new Error('the archived file changed while opening it');
    const bytes = Buffer.alloc(before.size);
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      if (n === 0) throw new Error('the archived file ended during its read');
      at += n;
    }
    if (!same(before, fstatSync(fd)) || !same(before, lstatSync(path))) throw new Error('the archived file changed during its read');
    return bytes.toString('utf8');
  } finally { closeSync(fd); }
}
function folderOk(path: string): boolean {
  try { const s = lstatSync(path); return s.isDirectory() && (!process.getuid || s.uid === process.getuid()); }
  catch { return false; }
}
function packPath(store: string, hash: string): string { return join(store, 'fallback-archive', 'packs', `${hash.slice(0, 2)}.json`); }
function readPack(path: string): Pack {
  let text: string;
  try { text = textAt(path, MAX_PACK_BYTES); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { format: 1, files: Object.create(null) as Record<string, string> }; throw error; }
  const value = JSON.parse(text) as Partial<Pack>;
  if (value?.format !== 1 || value.files === null || typeof value.files !== 'object' || Array.isArray(value.files)) throw new Error('the fallback archive pack has an unknown shape');
  for (const [name, text] of Object.entries(value.files)) if (hashOf(name) === null || typeof text !== 'string') throw new Error('the fallback archive pack has an unknown entry');
  return value as Pack;
}

/** A missing individual marker can have been compacted. An unreadable pack is
 * never reported as an absent proof, so replay fails closed as it did before. */
export function readPackedFallback(store: string, name: string): string | null {
  const hash = hashOf(name);
  if (hash === null) return null;
  const archive = join(store, 'fallback-archive'), folder = join(archive, 'packs');
  try {
    // Missing archive/packs means the legacy layout, not a missing inbox.
    for (const path of [store, archive, folder]) {
      try { if (!folderOk(path)) { lstatSync(path); return null; } }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
    }
    return readPack(packPath(store, hash)).files[name] ?? '';
  } catch { return null; }
}

/** One hash bucket per housekeeping turn. Locks use the same episode keys as
 * transport facts and retirement. Packs are atomically fsynced before any old
 * name is removed; a crash leaves the pack, the old file, or both, never neither.
 * A full pack leaves extra files in the legacy layout rather than losing proof. */
export function compactFallbackArchive(store: string): { compacted: number; reason: string | null } {
  const archive = join(store, 'fallback-archive');
  try { lstatSync(archive); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { compacted: 0, reason: null } : { compacted: 0, reason: 'the fallback archive could not be inspected' };
  }
  const problem = ensureFoldersBelow(store, ['locks', 'fallback-archive', 'fallback-archive/markers', 'fallback-archive/attempts', 'fallback-archive/packs']);
  if (problem !== null) return { compacted: 0, reason: problem };
  const turn = turns.get(store) ?? 0;
  turns.delete(store); turns.set(store, (turn + 1) % 256);
  while (turns.size > 64) turns.delete(turns.keys().next().value!);
  const prefix = turn.toString(16).padStart(2, '0');
  const lock = join(store, 'locks', `archive-pack-${prefix}`);
  let compacted = 0;
  try {
    return withLock(lock, () => {
      const candidates = new Map<string, string[]>();
      for (const folder of ['markers', 'attempts']) {
        const path = join(archive, folder);
        if (!folderOk(path)) throw new Error('the fallback archive folder changed');
        for (const entry of readdirSync(path, { withFileTypes: true })) {
          const hash = folder === 'markers' ? markerHash(entry.name) : attemptsHash(entry.name);
          if (hash === null || !hash.startsWith(prefix) || !entry.isFile()) continue;
          if (!candidates.has(hash) && candidates.size >= EPISODES_PER_PASS) continue;
          const files = candidates.get(hash) ?? [];
          files.push(join(path, entry.name)); candidates.set(hash, files);
        }
      }
      if (candidates.size === 0) return { compacted, reason: null };
      const path = packPath(store, prefix), pack = readPack(path);
      const held: { path: string; stat: ReturnType<typeof lstatSync> }[] = [];
      const entries = [...candidates];
      const collect = (at: number): void => {
        if (at < entries.length) {
          const [hash, files] = entries[at]!;
          try {
            withLock(join(store, 'locks', `fallback-${hash}`), () => {
              for (const source of files) {
                const before = lstatSync(source), text = textAt(source, MAX_INPUT_BYTES);
                if (!same(before, lstatSync(source))) throw new Error('the archived episode changed');
                pack.files[basename(source)] = text; held.push({ path: source, stat: before });
              }
              collect(at + 1);
            }, { waitMs: 0 });
          } catch (error) {
            if (!(error instanceof LockBusyError)) throw error;
            collect(at + 1);
          }
          return;
        }
        if (held.length === 0) return;
        const text = `${JSON.stringify(pack)}\n`;
        if (Buffer.byteLength(text) > MAX_PACK_BYTES) throw new Error('the fallback archive pack is full; the individual proofs stay');
        writeStateFile(path, text, { root: store });
        // Flush the rename before removing any individual proof.
        fsyncFolder(dirname(path));
        for (const file of held) {
          if (!same(file.stat, lstatSync(file.path))) throw new Error('the archived episode changed before compaction');
          unlinkSync(file.path); compacted++;
        }
        for (const folder of ['markers', 'attempts']) fsyncFolder(join(archive, folder));
      };
      collect(0);
      return { compacted, reason: null };
    }, { waitMs: 0 });
  } catch (error) {
    return { compacted, reason: error instanceof LockBusyError ? null : error instanceof Error ? error.message : 'the fallback archive was left unchanged' };
  } finally { try { rmdirSync(lock); } catch { /* A concurrent holder keeps its lock. */ } }
}
