import { lstatSync, opendirSync, type Dir, type Stats } from 'node:fs';
import { join } from 'node:path';
import { readStateFile } from '../file-write.ts';
import { CleanupRoot, CleanupTree } from './cleanup-tree.ts';
import { userTrashRoot } from './disk-platform.ts';

// Source: the owner's 2026-12-16 disk-hygiene instruction: keep user trash 24h.
export const TRASH_KEEP_MS = 24 * 60 * 60 * 1000;
// Sources: existing machine beat (5s), housekeeping turn (2s), inbox archive
// scan/pass/chunk budgets (2048 nodes / 256 top-level items / 64-node yields).
export const HYGIENE_PERIOD_MS = 5_000;
export const HYGIENE_TURN_MS = 2_000;
export const HYGIENE_ENTRY_LIMIT = 2_048;
export const HYGIENE_TOP_LEVEL_LIMIT = 256;
export const HYGIENE_YIELD_CHUNK = 64;
export type PurgeReport = { visited: number; removed: number; entries: number; pending: boolean; refused: string[] };
export type PurgeOptions = { home: string; platform?: NodeJS.Platform; now?: () => Date; limit?: number; budgetMs?: number; uid?: () => number | undefined; beforeRemove?: () => void };

/** Trash format source: https://specifications.freedesktop.org/trash/latest/
 * DeletionDate is local time, and the first repeated key wins. An original
 * Path field never selects a cleanup target. Invalid civil dates stay unknown. */
export function trashDeletionDate(text: string): number | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '[Trash Info]' || !lines.some(line => line.startsWith('Path='))) return null;
  const date = lines.find(line => line.startsWith('DeletionDate='))?.slice(13);
  const match = date?.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const parsed = new Date(year, month - 1, day, hour, minute, second);
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day
    && parsed.getHours() === hour && parsed.getMinutes() === minute && parsed.getSeconds() === second ? parsed.getTime() : null;
}
function unchanged(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
export function createTrashPurge(input: PurgeOptions) {
  const selected = userTrashRoot(input.home, input.platform);
  const trash = selected ?? join(input.home, '.local', 'share', 'Trash'), files = join(trash, 'files'), info = join(trash, 'info');
  let listing: Dir | null = null;
  let active: { tree: CleanupTree; info: CleanupRoot; name: string; stamp: Stats } | null = null;
  let running = false;
  const closeActive = (): void => { active?.tree.close(); active?.info.close(); active = null; };
  const close = (): void => { closeActive(); try { listing?.closeSync(); } catch {} listing = null; };
  return { close, async pass(options: { deadline?: number; limit?: number } = {}): Promise<PurgeReport> {
    const report: PurgeReport = { visited: 0, removed: 0, entries: 0, pending: active !== null, refused: [] };
    if (selected === null || running) return report;
    running = true;
    const budget = { left: options.limit ?? input.limit ?? HYGIENE_ENTRY_LIMIT, deadline: options.deadline ?? Date.now() + (input.budgetMs ?? HYGIENE_TURN_MS), beforeRemove: input.beforeRemove };
    let topLevel = 0;
    try {
      while (budget.left > 0 && Date.now() < budget.deadline) {
        if (active !== null) {
          const held = active;
          const check = (): void => {
            held.info.check();
            if (!unchanged(held.stamp, lstatSync(join(info, held.name)))) throw new Error('trash metadata changed; payload left pending');
          };
          try {
            const step = held.tree.step({ ...budget, left: Math.min(budget.left, HYGIENE_YIELD_CHUNK), check });
            budget.left -= step.visited; report.visited += step.visited; report.removed += step.removed;
            if (step.done) { check(); held.info.removeFile(held.name, held.stamp); closeActive(); report.entries++; }
            if (step.visited === 0) break;
          } catch (error) {
            // One unreadable/orphaned payload must not pin the whole trash
            // iterator ahead of other eligible entries. Its metadata stays.
            if (report.refused.length < HYGIENE_YIELD_CHUNK) report.refused.push(error instanceof Error ? error.message : String(error));
            closeActive(); budget.left--; report.visited++;
          }
          await new Promise<void>(resolve => setImmediate(resolve));
          continue;
        }
        if (topLevel >= HYGIENE_TOP_LEVEL_LIMIT) break;
        topLevel++;
        const checked = new CleanupRoot(input.home, info, input.uid?.());
        try {
          checked.check(); listing ??= opendirSync(info);
          const next = listing.readSync();
          if (next === null) { listing.closeSync(); listing = null; break; }
          report.visited++; budget.left--;
          if (!next.name.endsWith('.trashinfo')) continue;
          const path = join(info, next.name), stamp = lstatSync(path);
          if (!stamp.isFile() || stamp.nlink !== 1 || stamp.uid !== checked.uid || stamp.size > 16 * 1024) continue;
          const text = readStateFile(path, 16 * 1024, trash), deleted = text === null ? null : trashDeletionDate(text);
          if (deleted === null || deleted >= (input.now?.() ?? new Date()).getTime() - TRASH_KEEP_MS) continue;
          const name = next.name.slice(0, -'.trashinfo'.length);
          const root = new CleanupRoot(input.home, files, input.uid?.());
          try { active = { tree: new CleanupTree(root, name), info: new CleanupRoot(input.home, info, input.uid?.()), name: next.name, stamp }; }
          catch (error) { root.close(); throw error; }
        } finally { checked.close(); }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report.refused.push(error instanceof Error ? error.message : String(error));
      close();
    } finally { running = false; report.pending = active !== null; }
    return report;
  } };
}
