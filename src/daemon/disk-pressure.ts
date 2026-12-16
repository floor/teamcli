import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, opendirSync, realpathSync, type Dir } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { makeOwnFolder } from '../own-folder.ts';
import { HYGIENE_TURN_MS } from './disk-hygiene.ts';

// Source: owner's 2026-12-16 disk-hygiene instruction, alarm at 85% used,
// reporting five folders. Scan limits reuse the inbox archive's 2048-entry
// planning budget, the 2s housekeeping turn, and the approved depth-4 design.
export const DISK_USED_ALARM = 85;
export const DISK_SIZE_ENTRY_LIMIT = 2_048;
export const DISK_SIZE_DEPTH = 4;
export type FolderSize = { path: string; bytes: number; partial: boolean };
export type SizeScan = { folders: FolderSize[]; visited: number; partial: boolean; bytes: number };
type Frame = { path: string; dir: Dir; depth: number; row?: FolderSize; scope: FolderSize; dev: number; ino: number };
export function ownSizeRoot(home: string, root: string): boolean {
  const physical = realpathSync(home), part = relative(physical, resolve(root));
  if (!part || part === '..' || part.startsWith('..' + sep) || resolve(root) !== join(physical, part)) return false;
  let path = physical;
  for (const component of part.split(sep)) {
    path = join(path, component); const st = lstatSync(path);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0) return false;
  }
  return true;
}

/** At most one bounded-depth iterator stack per scope. Rotating the stacks
 * gives the trash, temporary folders and run trees a share of the scan budget.
 * File bodies and link targets are never read. Allocated blocks match disk use. */
export async function scanOwnedFolderSizes(input: { home: string; roots: string[]; limit?: number; depth?: number; deadline?: number; excludeTopLevel?: readonly string[]; includeTopLevel?: ReadonlySet<string> }): Promise<SizeScan> {
  const result: SizeScan = { folders: [], visited: 0, partial: false, bytes: 0 };
  const deadline = input.deadline ?? Date.now() + HYGIENE_TURN_MS, limit = input.limit ?? DISK_SIZE_ENTRY_LIMIT;
  const maxDepth = input.depth ?? DISK_SIZE_DEPTH;
  const stacks: Frame[][] = [];
  const scopeRows: FolderSize[] = [];
  const keep = (row: FolderSize): void => {
    const found = result.folders.findIndex(other => other.path === row.path);
    if (found >= 0) result.folders.splice(found, 1);
    result.folders.push({ ...row }); result.folders.sort((a, b) => b.bytes - a.bytes); result.folders.length = Math.min(5, result.folders.length);
  };
  try {
    for (const root of input.roots) {
      if (Date.now() >= deadline) { result.partial = true; break; }
      try {
        if (!ownSizeRoot(input.home, root)) { result.partial = true; continue; }
        const st = lstatSync(root), scope = { path: root, bytes: 0, partial: false }; scopeRows.push(scope);
        stacks.push([{ path: root, dir: opendirSync(root), depth: 0, scope, dev: st.dev, ino: st.ino }]);
      } catch { result.partial = true; }
    }
    let at = 0;
    while (stacks.some(stack => stack.length > 0) && result.visited < limit && Date.now() < deadline) {
      const stack = stacks[at++ % stacks.length]!;
      if (stack.length === 0) continue;
      const frame = stack.at(-1)!;
      try {
        for (const held of stack) {
          const current = lstatSync(held.path);
          if (!current.isDirectory() || current.dev !== held.dev || current.ino !== held.ino || current.uid !== process.getuid?.()) throw new Error('size scan folder changed');
        }
        const entry = frame.dir.readSync(); result.visited++;
        if (entry === null) { frame.dir.closeSync(); stack.pop(); if (frame.depth === 1 && frame.row) keep(frame.row); continue; }
        if (frame.depth === 0 && (input.excludeTopLevel?.includes(entry.name) || input.includeTopLevel && !input.includeTopLevel.has(entry.name))) continue;
        const path = join(frame.path, entry.name), stat = lstatSync(path);
        if (stat.isSymbolicLink() || stat.uid !== process.getuid?.()) continue;
        const row = frame.depth === 0 && stat.isDirectory() ? { path, bytes: 0, partial: false } : frame.row;
        result.bytes += stat.blocks * 512; frame.scope.bytes += stat.blocks * 512;
        if (row) row.bytes += stat.blocks * 512;
        if (stat.isDirectory()) {
          if (frame.depth + 1 > maxDepth || stat.dev !== frame.dev) { if (row) row.partial = true; result.partial = true; if (frame.depth === 0 && row) keep(row); continue; }
          stack.push({ path, dir: opendirSync(path), depth: frame.depth + 1, row, scope: frame.scope, dev: stat.dev, ino: stat.ino });
        }
      } catch {
        result.partial = true;
        try { frame.dir.closeSync(); } catch {} stack.pop();
      }
      if (result.visited % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (stacks.some(stack => stack.length > 0)) {
      result.partial = true;
      for (const stack of stacks) for (const frame of stack) if (frame.row) keep({ ...frame.row, partial: true });
    }
  } finally { for (const stack of stacks) for (const frame of stack) try { frame.dir.closeSync(); } catch {} }
  for (const scope of scopeRows) keep({ ...scope, partial: result.partial });
  return result;
}

export type DiskVolume = { id: string; used: number; roots: string[] };
type Episode = { id: string; text: string; sent: boolean };
export function createDiskPressure(input: { home: string; volumes: () => Promise<DiskVolume[]>; notify: (notice: { id: string; text: string }) => Promise<boolean>; keptRuns?: () => string }) {
  const dir = join(input.home, '.config', 'team'), path = join(dir, 'disk-pressure.json');
  let running = false;
  return { async pass(options: { deadline?: number; limit?: number } = {}) {
    const report = { sent: 0, failed: 0, visited: 0 };
    if (running) return report;
    running = true;
    try {
      makeOwnFolder(dir);
      const raw = readStateFile(path, 64 * 1024, dir);
      const ledger: Record<string, Episode> = raw === null ? {} : JSON.parse(raw);
      if (ledger === null || typeof ledger !== 'object' || Array.isArray(ledger)) throw new Error('disk-pressure ledger is unreadable');
      for (const [key, episode] of Object.entries(ledger)) {
        if (!/^[a-f0-9]{32}$/.test(key) || !episode || typeof episode.id !== 'string' || typeof episode.text !== 'string' || typeof episode.sent !== 'boolean') throw new Error('disk-pressure episode is unreadable');
      }
      const save = (): void => writeStateFile(path, JSON.stringify(ledger), { root: dir });
      for (const volume of await input.volumes()) {
        if (options.deadline !== undefined && Date.now() >= options.deadline) break;
        if (!Number.isFinite(volume.used) || volume.used < 0 || volume.used > 100) continue;
        const key = createHash('sha256').update(volume.id).digest('hex').slice(0, 32);
        if (volume.used < DISK_USED_ALARM) { if (ledger[key]) { delete ledger[key]; save(); } continue; }
        let episode = ledger[key];
        if (episode === undefined) {
          const sizes = await scanOwnedFolderSizes({ home: input.home, roots: volume.roots, deadline: options.deadline, limit: Math.max(0, (options.limit ?? DISK_SIZE_ENTRY_LIMIT) - report.visited) });
          report.visited += sizes.visited;
          const lines = sizes.folders.map(row => `${row.path}: ${(row.bytes / 1024 / 1024).toFixed(1)} MiB${row.partial ? ' (partial)' : ''}`);
          episode = { id: `disk-pressure-${randomUUID()}`, sent: false,
            text: `Disk is ${volume.used.toFixed(1)}% used (alarm threshold 85%). Largest sampled owned folders (bounded estimates${sizes.partial ? '; scan incomplete' : ''}):\n${lines.join('\n') || 'No folder estimate could be read within the scan budget.'}${input.keptRuns ? '\n' + input.keptRuns() : ''}` };
          ledger[key] = episode; save(); // Freeze the id before any delivery attempt.
        }
        if (episode.sent) continue;
        if (await input.notify({ id: episode.id, text: episode.text })) { episode.sent = true; save(); report.sent++; }
        else report.failed++;
      }
    } catch { report.failed++; }
    finally { running = false; }
    return report;
  } };
}
