import { fallbackLstatSync as lstatSync, fallbackOpendirSync as opendirSync } from '../diagnostics/fallback-stats.ts';
import { fallbackEntries } from '../diagnostics/fallback-stats.ts';
// Cache names and dirent types, never record/receipt/marker contents. A file changed in place
// must still reach its normal reader. Directory mtime alone is insufficient: ctime and inode
// identity also invalidate a listing, including replacement and a restored mtime.
import { type Dirent  } from 'node:fs';

// Decision: cap retained directory entries at 65,536 across all roots. This bounds memory
// independently of store growth. Oversized folders are always scanned normally.
const MAX_NAMES = 65_536;
// Decision: bound empty-folder entries too; the incident daemon hosted twelve roots.
const MAX_FOLDERS = 256;
// The existing fallback scanner yields every 64 entries (FALLBACK_STEP_CHUNK_ENTRIES).
const CHUNK_ENTRIES = 64;
const snapshots = new Map<string, { stamp: string; entries: readonly Dirent[] }>();
let namesHeld = 0;

function forget(dir: string): void {
  const held = snapshots.get(dir);
  if (held !== undefined) namesHeld -= held.entries.length;
  snapshots.delete(dir);
}

function stampOf(dir: string): string | null {
  try {
    const stat = lstatSync(dir, { bigint: true });
    // Preserve the caller's ordinary read for links; do not cache a followed link's target.
    if (!stat.isDirectory()) return null;
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch { return null; }
}

export function* directoryEntriesSteps(dir: string): Generator<void, readonly Dirent[], void> {
  const stamp = stampOf(dir);
  const held = snapshots.get(dir);
  if (stamp !== null && held?.stamp === stamp) {
    snapshots.delete(dir);
    snapshots.set(dir, held);
    fallbackEntries(held.entries.length, 1);
    return held.entries;
  }
  forget(dir);
  const entries: Dirent[] = [];
  const reader = opendirSync(dir);
  try {
    for (;;) {
      const entry = reader.readSync();
      if (entry === null) break;
      fallbackEntries();
      entries.push(entry);
      if (entries.length % CHUNK_ENTRIES === 0) yield;
    }
  } finally { reader.closeSync(); }
  // A mutation while enumerating cannot seed a cache for the new directory stamp.
  if (stamp !== null && entries.length <= MAX_NAMES && stampOf(dir) === stamp) {
    while (snapshots.size >= MAX_FOLDERS || namesHeld + entries.length > MAX_NAMES) {
      const oldest = snapshots.keys().next();
      if (oldest.done) break;
      forget(oldest.value);
    }
    snapshots.set(dir, { stamp, entries });
    namesHeld += entries.length;
  }
  return entries;
}
