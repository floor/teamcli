// Read-only allocation measurement. Source: the 2026-12-16 kept-folder incident:
// a four-level sample discarded its cursor and described GiB of data as 0.5 MiB.
// Reuse the 2048-node/2s/64-yield housekeeping budgets, and the cleanup walk's
// 64-directory descriptor ceiling. No payload bodies, links or other mounts.
import { lstatSync, opendirSync, type Dir, type Stats } from 'node:fs';
import { join } from 'node:path';
import { ownSizeRoot } from './disk-pressure.ts';
import { HYGIENE_ENTRY_LIMIT, HYGIENE_TURN_MS, HYGIENE_YIELD_CHUNK } from './disk-hygiene.ts';
export type KeptSizeProgress = {
  bytes: number; entries: number; selectedFolders: number; completedFolders: number;
  skippedEntries: number; skippedSubtrees: number; pendingDirectories: number; complete: boolean;
  statFailures: number; foreignOwnedEntries: number; multiplyLinkedFiles: number; invalidBlockCounts: number;
};
type EntryOmission = 'statFailures' | 'foreignOwnedEntries' | 'multiplyLinkedFiles' | 'invalidBlockCounts';
type Frame = { path: string; dir: Dir; stat: Stats; depth: number };
export function createKeptSize(input: { home: string; root: string; select: (name: string) => boolean }) {
  const stack: Frame[] = [];
  const progress: KeptSizeProgress = { bytes: 0, entries: 0, selectedFolders: 0, completedFolders: 0, skippedEntries: 0, skippedSubtrees: 0, pendingDirectories: 0, complete: false,
    statFailures: 0, foreignOwnedEntries: 0, multiplyLinkedFiles: 0, invalidBlockCounts: 0 };
  const omit = (reason: EntryOmission): void => { progress.skippedEntries++; progress[reason]++; };
  let started = false, closed = false, running = false;
  const snapshot = (): KeptSizeProgress => ({ ...progress, pendingDirectories: stack.length });
  const close = (): void => { closed = true; for (const frame of stack) try { frame.dir.closeSync(); } catch {} stack.length = 0; };
  const check = (): void => {
    if (!ownSizeRoot(input.home, input.root)) throw new Error('kept-size measurement boundary is unsafe');
    for (const frame of stack) {
      const st = lstatSync(frame.path);
      if (!st.isDirectory() || st.uid !== process.getuid?.() || st.dev !== frame.stat.dev || st.ino !== frame.stat.ino) throw new Error('kept-size measurement folder changed');
    }
  };
  const enter = (path: string, stat: Stats, depth: number): void => {
    const dir = opendirSync(path);
    stack.push({ path, stat, depth, dir }); check();
  };
  return {
    snapshot, close,
    async step(options: { deadline?: number; limit?: number } = {}) {
      let visited = 0;
      if (running || closed || progress.complete) return { ...snapshot(), visited };
      running = true;
      const deadline = options.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = options.limit ?? HYGIENE_ENTRY_LIMIT;
      try {
        if (limit <= 0 || Date.now() >= deadline) return { ...snapshot(), visited };
        if (!started) { check(); enter(input.root, lstatSync(input.root), 0); started = true; }
        while (stack.length > 0 && visited < limit && Date.now() < deadline && !closed) {
          check(); const frame = stack.at(-1)!;
          const entry = frame.dir.readSync(); visited++;
          if (visited % HYGIENE_YIELD_CHUNK === 0) { await new Promise<void>(resolve => setImmediate(resolve)); if (closed) break; check(); }
          if (entry === null) { frame.dir.closeSync(); stack.pop(); if (frame.depth === 1) progress.completedFolders++; }
          else if (frame.depth !== 0 || input.select(entry.name)) {
            const path = join(frame.path, entry.name);
            let st: Stats;
            try { st = lstatSync(path); } catch { omit('statFailures'); continue; }
            // Top-level inventory counts directories only. An owned link below
            // one contributes only its own blocks; its target is never opened.
            if (frame.depth === 0 && !st.isDirectory()) continue;
            if (st.uid !== process.getuid?.()) { omit('foreignOwnedEntries'); continue; }
            if (st.isFile() && st.nlink > 1) { omit('multiplyLinkedFiles'); continue; }
            if (!Number.isSafeInteger(st.blocks) || st.blocks < 0) { omit('invalidBlockCounts'); continue; }
            if (st.isDirectory() && st.dev !== stack[0]!.stat.dev) { progress.skippedSubtrees++; continue; }
            progress.entries++; progress.bytes += st.blocks * 512;
            if (st.isDirectory()) {
              if (frame.depth === 0) progress.selectedFolders++;
              if (stack.length >= HYGIENE_YIELD_CHUNK) { progress.skippedSubtrees++; continue; }
              try { enter(path, st, frame.depth + 1); }
              catch (error) {
                // A failed open contributes an explicit unknown subtree. A
                // changed ancestor is a refusal of the whole measurement.
                if (stack.at(-1)?.path === path) throw error;
                progress.skippedSubtrees++;
              }
            }
          }
        }
        progress.complete = !closed && stack.length === 0 && started;
        return { ...snapshot(), visited };
      } catch (error) { close(); throw error; }
      finally { running = false; }
    },
  };
}
export function keptSizeText(size: KeptSizeProgress, knownFolders: number): string {
  // st_blocks is counted in 512-byte units by the metadata adapter. MiB is
  // 1024*1024 bytes. This is a non-atomic observation, not file apparent length.
  const unfinished = Math.max(0, knownFolders - size.completedFolders);
  const full = size.complete && unfinished === 0 && size.skippedEntries === 0 && size.skippedSubtrees === 0;
  const measured = `${(size.bytes / (1024 * 1024)).toFixed(1)} MiB allocated observed`;
  if (full) return `${measured}; fully measured ${size.completedFolders} folders / ${size.entries} metadata entries (non-atomic scan)`;
  // Source: the 2026-12-16 kept-folder notice had no unfinished traversal but
  // 267145 omitted entries. Traversal completion is not allocation coverage:
  // retain each refusal's reason rather than implying the pass budget lost it.
  const reasons = [
    size.statFailures > 0 ? `${size.statFailures} metadata reads failed` : '',
    size.foreignOwnedEntries > 0 ? `${size.foreignOwnedEntries} entries owned by another user` : '',
    size.multiplyLinkedFiles > 0 ? `${size.multiplyLinkedFiles} multiply-linked files (allocation not attributed)` : '',
    size.invalidBlockCounts > 0 ? `${size.invalidBlockCounts} invalid allocated-block counts` : '',
  ].filter(Boolean).join(', ');
  return `at least ${measured}; not fully measured: ${unfinished} unfinished folders, ${size.pendingDirectories} open directory cursors, ${size.skippedSubtrees} skipped subtrees, ${size.skippedEntries} unmeasured entries${reasons ? '; ' + reasons : ''}${size.complete ? '; directory traversal finished' : ''}; unread remainder bytes unknown`;
}
