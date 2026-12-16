import { fallbackFileKind } from '../diagnostics/fallback-stats.ts';
import { fallbackParse } from '../diagnostics/fallback-stats.ts';
import { fallbackFstatSync as fstatSync, fallbackLstatSync as lstatSync, fallbackOpendirSync as opendirSync } from '../diagnostics/fallback-stats.ts';
import { fallbackSync, fallbackEntries, fallbackRead, fallbackCheck } from '../diagnostics/fallback-stats.ts';
// Compact retired episode files without dropping their replay-lifetime proofs.
// Publication ledgers stay separate and unchanged. Each pack is bounded; no
// process retains its contents between lookups or housekeeping turns.
import type { Stats } from 'node:fs';
import { closeSync, constants, readSync, type Dir  } from 'node:fs';
import { openSync, rmdirSync, unlinkSync } from '../host/guarded-fs.ts';
import { join, dirname, basename } from 'node:path';
import { ensureFoldersBelow } from './history.ts';
import { writeStateFile, readStateFile, FileWriteRefusal } from '../file-write.ts';
import { fsyncFolder } from '../queue/durable.ts';
import { withLock, LockBusyError } from '../state.ts';

const MAX_PACK_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_BYTES = 1024 * 1024;
const EPISODES_PER_PASS = 64;
const SCAN_PER_PASS = 4096;
const MAX_PROGRESS_BYTES = 1024 * 1024;
type Candidates = Map<string, Map<string, string[]>>;
type Scan = { readers: [Dir | null, Dir | null]; ended: [boolean, boolean]; next: number; identity: string; expected: string; wrote: boolean; retry: boolean; done: string | null; pending: Candidates };
const scans = new Map<string, Scan>();
const active = new Set<string>();
const totals = { scanned: 0, skipped: 0, writtenPacks: 0, maxStagedBytes: 0, budgetYields: 0 };
export const fallbackArchiveStats = () => ({ ...totals });
function closeReader(scan: Scan, at: number): void { try { scan.readers[at]?.closeSync(); } catch { /* Already exhausted. */ } scan.readers[at] = null; }
function closeScan(scan: Scan): void { closeReader(scan, 0); closeReader(scan, 1); }
function resetScan(scan: Scan): void { closeScan(scan); scan.ended = [false, false]; scan.wrote = false; scan.retry = false; scan.done = null; }
function directoryStamp(folder: string): string {
  const s = lstatSync(folder, { bigint: true });
  if (!s.isDirectory()) throw new ArchiveRefusal('not-directory');
  if (process.getuid && s.uid !== BigInt(process.getuid())) throw new ArchiveRefusal('foreign-directory-owner');
  return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
}
function snapshot(archive: string): string { return `${directoryStamp(join(archive, 'markers'))}|${directoryStamp(join(archive, 'attempts'))}|${directoryStamp(join(archive, 'packs'))}`; }
function directoryIdentity(archive: string): string {
  return ['markers', 'attempts', 'packs'].map((name) => { const s = lstatSync(join(archive, name), { bigint: true }); return `${s.dev}:${s.ino}`; }).join('|');
}
// Exact JSON string size, without first creating a possibly six-times-larger
// escaped string. Lone surrogates have the same escaped spelling as stringify.
function quotedBytes(text: string): number {
  let bytes = 2;
  for (let at = 0; at < text.length; at++) {
    const n = text.charCodeAt(at);
    if (n === 34 || n === 92 || n === 8 || n === 9 || n === 10 || n === 12 || n === 13) bytes += 2;
    else if (n < 32) bytes += 6;
    else if (n < 128) bytes++;
    else if (n < 2048) bytes += 2;
    else if (n >= 0xd800 && n <= 0xdbff && text.charCodeAt(at + 1) >= 0xdc00 && text.charCodeAt(at + 1) <= 0xdfff) { bytes += 4; at++; }
    else if (n >= 0xd800 && n <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}
function packBytes(pack: Pack): number {
  let bytes = Buffer.byteLength('{"format":1,"files":{}}\n'), count = 0;
  for (const [name, text] of Object.entries(pack.files)) { bytes += quotedBytes(name) + 1 + quotedBytes(text) + (count++ === 0 ? 0 : 1); }
  return bytes;
}
type Pack = { format: 1; files: Record<string, string> };
const markerHash = (name: string): string | null => /^([0-9a-f]{16})\.json$/.exec(name)?.[1] ?? null;
const attemptsHash = (name: string): string | null => /^fallback-attempts-([0-9a-f]{16})\.jsonl$/.exec(name)?.[1] ?? null;
const hashOf = (name: string) => markerHash(name) ?? attemptsHash(name);
class ArchiveRefusal extends Error {}
// Diagnostic reasons never copy a parser's input fragment, a payload or an arbitrary path.
function refusalCode(error: unknown): string {
  if (error instanceof ArchiveRefusal) return error.message;
  if (error instanceof FileWriteRefusal) return 'unsafe-state-file';
  if (error instanceof SyntaxError) return 'invalid-json';
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,24}$/.test(code) ? code : 'guard-or-io';
}
function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function textAt(path: string, maximum: number): string {
  const before = lstatSync(path);
  if (!before.isFile()) throw new ArchiveRefusal('not-regular');
  if (before.nlink !== 1) throw new ArchiveRefusal('hard-linked');
  if (process.getuid && before.uid !== process.getuid()) throw new ArchiveRefusal('foreign-owner');
  if (before.size > maximum) throw new ArchiveRefusal('oversized');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(before, fstatSync(fd))) throw new ArchiveRefusal('changed-on-open');
    const fileKind = fallbackFileKind(path); fallbackRead(0, 1, fileKind);
    const bytes = Buffer.alloc(before.size);
    let at = 0;
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      if (n === 0) throw new ArchiveRefusal('short-read');
      fallbackRead(n, 0, fileKind);
      at += n;
    }
    if (!same(before, fstatSync(fd)) || !same(before, lstatSync(path))) throw new ArchiveRefusal('changed-on-read');
    return bytes.toString('utf8');
  } finally { closeSync(fd); }
}
function folderOk(path: string): boolean {
  try { const s = lstatSync(path); return s.isDirectory() && (!process.getuid || s.uid === process.getuid()); }
  catch { return false; }
}
function packPath(store: string, hash: string): string { return join(store, 'fallback-archive', 'packs', `${hash}.json`); }
function readPack(path: string): Pack {
  let text: string;
  try { text = textAt(path, MAX_PACK_BYTES); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { format: 1, files: Object.create(null) as Record<string, string> }; throw error; }
  const value = fallbackParse(text) as Partial<Pack>;
  if (value?.format !== 1 || value.files === null || typeof value.files !== 'object' || Array.isArray(value.files)) throw new ArchiveRefusal('pack-shape');
  for (const [name, text] of Object.entries(value.files)) if (hashOf(name) === null || typeof text !== 'string') throw new ArchiveRefusal('pack-entry');
  return value as Pack;
}

/** A missing individual marker can have been compacted. An unreadable pack is
 * never reported as an absent proof, so replay fails closed as it did before. */
export function readPackedFallback(store: string, name: string): string | null {
  return fallbackSync('archive-lookups', () => readPackedFallbackInner(store, name));
}
function readPackedFallbackInner(store: string, name: string): string | null {
  const hash = hashOf(name);
  if (hash === null) return null;
  const archive = join(store, 'fallback-archive'), folder = join(archive, 'packs');
  try {
    // Missing archive/packs means the legacy layout, not a missing inbox.
    for (const path of [store, archive, folder]) {
      try { if (!folderOk(path)) { lstatSync(path); return null; } }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
    }
    for (let width = 2; width <= 16; width += 2) {
      const text = readPack(packPath(store, hash.slice(0, width))).files[name];
      if (text !== undefined) return text;
    }
    return '';
  } catch { return null; }
}

type CompactReport = { compacted: number; reason: string | null };
// Only bounded relative names are checkpointed, never file contents. A restart
// reopens its directory walk from the beginning, so this hint cannot skip proofs.
function progressAt(path: string, store: string, archive: string, refused: (error: unknown) => void): {done: string | null; pending: Candidates} {
  const pending: Candidates = new Map();
  try {
    const text = readStateFile(path, MAX_PROGRESS_BYTES, store), state = text === null ? null : fallbackParse(text);
    if (state === null) return {done: null, pending};
    if (state.format !== 1) throw new ArchiveRefusal('progress-shape');
    if (state.pending !== undefined) {
      if (!Array.isArray(state.pending) || state.pending.length > SCAN_PER_PASS) throw new Error('invalid progress');
      for (const row of state.pending) {
        if (!Array.isArray(row) || row.length !== 3) throw new Error('invalid progress');
        const [prefix, folder, name] = row;
        if (typeof prefix !== 'string' || !/^(?:[0-9a-f]{2}){1,8}$/.test(prefix) || typeof name !== 'string') throw new Error('invalid progress');
        const hash = folder === 'markers' ? markerHash(name) : folder === 'attempts' ? attemptsHash(name) : null;
        if (hash === null || !hash.startsWith(prefix)) throw new Error('invalid progress');
        const group = pending.get(prefix) ?? new Map<string, string[]>(), files = group.get(hash) ?? [];
        const file = join(archive, folder, name);
        if (!files.includes(file)) files.push(file);
        group.set(hash, files); pending.set(prefix, group);
      }
    }
    return {done: pending.size === 0 && typeof state.done === 'string' ? state.done : null, pending};
  } catch (error) { refused(error); return {done: null, pending: new Map()}; }
}
function saveProgress(path: string, store: string, scan: Scan): void {
  const pending: string[][] = [];
  for (const [prefix, group] of scan.pending) for (const files of group.values()) for (const file of files) pending.push([prefix, basename(dirname(file)), basename(file)]);
  const text = `${JSON.stringify({format: 1, done: scan.done, pending})}\n`;
  if (pending.length > SCAN_PER_PASS || Buffer.byteLength(text) > MAX_PROGRESS_BYTES) throw new ArchiveRefusal('progress-bound');
  writeStateFile(path, text, {root: store}); fsyncFolder(dirname(path));
}
/** Stream a bounded number of loose names, keeping progress between turns.
 * Empty/unchanged archives are skipped across restarts too. This stamp is only
 * a housekeeping hint; message replay never consults it. */
export function* compactFallbackArchiveSteps(store: string, options: {deadline?: number} = {}): Generator<void, CompactReport, void> {
  const archive = join(store, 'fallback-archive');
  const report: CompactReport = { compacted: 0, reason: null };
  fallbackCheck('compaction-called', true);
  const busy = active.has(store); fallbackCheck('compaction-active', busy);
  if (busy) return report;
  active.add(store);
  let completed = false;
  let preflight = false;
  const progressRefused = (error: unknown) => {
    fallbackCheck('compaction-progress-refused', true);
    report.reason ??= `the archive progress checkpoint was refused (${refusalCode(error)}); proofs stay protected and this process keeps its cursor`;
  };
  try {
    try { lstatSync(archive); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { fallbackCheck('compaction-missing', true); completed = true; return report; }
      throw error;
    }
    fallbackCheck('compaction-missing', false);
    const problem = ensureFoldersBelow(store, ['locks', 'fallback-archive', 'fallback-archive/markers', 'fallback-archive/attempts', 'fallback-archive/packs']);
    if (problem !== null) throw new ArchiveRefusal(problem.slice(problem.lastIndexOf(': ') + 2).replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 160));
    const before = snapshot(archive), statePath = join(archive, 'compaction-state.json');
    preflight = true;
    let scan = scans.get(store);
    if (!scan) {
      const progress = progressAt(statePath, store, archive, progressRefused);
      scan = { readers: [null, null], ended: [false, false], next: 0, identity: directoryIdentity(archive), expected: before, wrote: false, retry: false, ...progress };
      scans.set(store, scan);
      while (scans.size > 64) { const key = scans.keys().next().value!; closeScan(scans.get(key)!); scans.delete(key); }
    }
    const unchanged = scan.done === before; fallbackCheck('compaction-unchanged', unchanged);
    if (unchanged) { totals.skipped++; completed = true; return report; }
    const identity = directoryIdentity(archive);
    if (scan.identity !== identity) {
      resetScan(scan); scan.pending.clear(); scan.identity = identity;
    } else if (scan.expected !== before) {
      // New arrivals must not rewind a large flat-folder walk every turn. Only replacement
      // of a directory invalidates its cursor; additions force a final verification cycle.
      if (scan.done !== null) resetScan(scan);
      else scan.retry = true;
    }
    scan.expected = before;
    const candidates = scan.pending;
    const checkpoint = () => {
      try { saveProgress(statePath, store, scan!); }
      catch (error) {
        // A failed hint write is recoverable; an internal size-bound violation must still
        // drop the scan through the outer refusal path rather than retain oversized state.
        if (error instanceof ArchiveRefusal && error.message === 'progress-bound') throw error;
        progressRefused(error);
      }
    };
    const expired = () => {
      if (options.deadline === undefined) return false;
      const hit = performance.now() >= options.deadline;
      fallbackCheck('compaction-deadline', hit);
      return hit;
    };
    const defer = () => {
      scan!.expected = snapshot(archive);
      checkpoint();
      totals.budgetYields++; completed = true;
      return report;
    };
    // No whole-folder readdir result. Each root retains only its directory
    // cursor; this turn's filename map is bounded independently of store size.
    let scannedThisTurn = 0;
    for (let count = 0, collecting = candidates.size === 0; collecting && count < SCAN_PER_PASS && !scan.ended.every(Boolean); count++) {
      if (expired()) return defer();
      const phase = scan.ended[scan.next] ? 1 - scan.next : scan.next;
      scan.next = 1 - phase;
      const folder = join(archive, phase === 0 ? 'markers' : 'attempts');
      scan.readers[phase] ??= opendirSync(folder);
      const entry = scan.readers[phase]!.readSync();
      if (entry === null) { closeReader(scan, phase); scan.ended[phase] = true; count--; continue; }
      totals.scanned++; scannedThisTurn++; fallbackEntries(1, 0, phase === 0 ? 'markers' : 'attempts');
      const hash = phase === 0 ? markerHash(entry.name) : attemptsHash(entry.name);
      fallbackCheck('compaction-entry-skipped', hash === null || !entry.isFile());
      if (hash !== null && !entry.isFile()) {
        fallbackCheck('compaction-file-refused', true); scan.retry = true;
        report.reason ??= `archive proof ${entry.name} is not a regular file; it stays and other proofs continue`;
      }
      if (hash !== null && entry.isFile()) {
        const prefix = hash.slice(0, 2), group = candidates.get(prefix) ?? new Map<string, string[]>();
        const files = group.get(hash) ?? []; files.push(join(folder, entry.name)); group.set(hash, files); candidates.set(prefix, group);
      }
      if (count % 64 === 63) yield;
    }
    fallbackCheck('compaction-scan-limit', scannedThisTurn >= SCAN_PER_PASS, SCAN_PER_PASS);
    while (candidates.size > 0) {
      if (expired()) return defer();
      const prefix = candidates.keys().next().value!;
      const group = candidates.get(prefix)!;
      const entries = [...group];
      for (let first = 0; first < entries.length; first += EPISODES_PER_PASS) {
        if (expired()) return defer();
        const lock = join(store, 'locks', `archive-pack-${prefix.slice(0, 2)}`);
        const overflow: {hash: string; path: string}[] = [];
        try {
          withLock(lock, () => {
            fallbackCheck('compaction-pack-lock', false);
            const path = packPath(store, prefix), pack = readPack(path);
            let bytes = packBytes(pack), fileCount = Object.keys(pack.files).length;
            const held: { path: string; stat: Stats }[] = [];
            const batch = entries.slice(first, first + EPISODES_PER_PASS);
            const collect = (at: number): void => {
              if (at < batch.length) {
                const [hash, files] = batch[at]!;
                try {
                  withLock(join(store, 'locks', `fallback-${hash}`), () => {
                    fallbackCheck('compaction-episode-lock', false);
                    for (const source of files) {
                      try {
                        let before: Stats;
                        try { before = lstatSync(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { fallbackCheck('compaction-source-missing', true); continue; } throw error; }
                        fallbackCheck('compaction-input-size', before.size > MAX_INPUT_BYTES, MAX_INPUT_BYTES);
                        if (before.size > MAX_INPUT_BYTES) { report.reason ??= 'the archived input exceeds its byte limit; the individual proof stays'; continue; }
                        const name = basename(source), old = pack.files[name];
                        const removedBytes = old === undefined ? 0 : quotedBytes(name) + 1 + quotedBytes(old);
                        // UTF-8 input bytes are a lower bound for its JSON-string
                        // encoding. Refuse an impossible fit before reading it.
                        const room = MAX_PACK_BYTES - bytes + removedBytes;
                        const noRoom = before.size + quotedBytes(name) + 3 > room;
                        fallbackCheck('compaction-pack-size', noRoom, MAX_PACK_BYTES);
                        if (noRoom) {
                          if (prefix.length < 16) overflow.push({hash, path: source});
                          else report.reason ??= 'the fallback archive pack is full; the individual proofs stay';
                          continue;
                        }
                        const text = textAt(source, MAX_INPUT_BYTES);
                        if (!same(before, lstatSync(source))) throw new ArchiveRefusal('changed-before-stage');
                        const entryBytes = quotedBytes(name) + 1 + quotedBytes(text);
                        const next = bytes - removedBytes + entryBytes + (old === undefined && fileCount > 0 ? 1 : 0);
                        fallbackCheck('compaction-pack-size', next > MAX_PACK_BYTES, MAX_PACK_BYTES);
                        if (next > MAX_PACK_BYTES) {
                          if (entryBytes + 24 <= MAX_PACK_BYTES && prefix.length < 16) overflow.push({hash, path: source});
                          else report.reason ??= 'the encoded archive entry exceeds its pack limit; the individual proof stays';
                          continue;
                        }
                        pack.files[name] = text; bytes = next; if (old === undefined) fileCount++;
                        totals.maxStagedBytes = Math.max(totals.maxStagedBytes, bytes);
                        held.push({ path: source, stat: before });
                        fallbackCheck('compaction-file-refused', false);
                      } catch (error) {
                        fallbackCheck('compaction-file-refused', true); scan!.retry = true;
                        report.reason ??= `archive proof ${basename(source)} was refused (${refusalCode(error)}); it stays and other proofs continue`;
                      }
                    }
                    collect(at + 1);
                  }, { waitMs: 0 });
                } catch (error) { if (!(error instanceof LockBusyError)) throw error;
                  fallbackCheck('compaction-episode-lock', true); scan!.retry = true;
                  report.reason ??= 'an archive episode lock is busy; its proofs stay and other episodes continue';
                  collect(at + 1);
                }
                return;
              }
              if (held.length === 0) return;
              const text = `${JSON.stringify(pack)}\n`;
              if (Buffer.byteLength(text) !== bytes || bytes > MAX_PACK_BYTES) throw new Error('the fallback archive size accounting disagrees');
              writeStateFile(path, text, { root: store }); fsyncFolder(dirname(path)); totals.writtenPacks++;
              fallbackCheck('compaction-pack-written', true);
              for (const file of held) {
                try {
                  if (!same(file.stat, lstatSync(file.path))) throw new ArchiveRefusal('changed-before-unlink');
                  unlinkSync(file.path); report.compacted++; scan!.wrote = true;
                  fallbackCheck('compaction-proof-removed', true);
                } catch (error) {
                  fallbackCheck('compaction-file-refused', true); scan!.retry = true;
                  report.reason ??= `archive proof ${basename(file.path)} was not removed (${refusalCode(error)}); its durable pack stays and other proofs continue`;
                }
              }
              for (const folder of ['markers', 'attempts']) fsyncFolder(join(archive, folder));
            };
            collect(0);
          }, { waitMs: 0 });
        } catch (error) { scan.retry = true;
          fallbackCheck(error instanceof LockBusyError ? 'compaction-pack-lock' : 'compaction-pack-refused', true);
          report.reason ??= error instanceof LockBusyError
            ? `archive bucket ${prefix} is locked; its loose proofs stay and other buckets continue`
            : `archive bucket ${prefix} was refused (${refusalCode(error)}); its loose proofs stay and other buckets continue`;
        }
        finally { try { rmdirSync(lock); } catch { /* A concurrent holder keeps its lock. */ } }
        // Full packs split by more bits of the same episode hash. Lookup
        // checks the legacy pack first, then its bounded-depth descendants.
        for (const item of overflow) {
          const next = item.hash.slice(0, prefix.length + 2), group = candidates.get(next) ?? new Map<string, string[]>();
          const files = group.get(item.hash) ?? []; files.push(item.path); group.set(item.hash, files); candidates.set(next, group);
        }
        for (const [hash] of entries.slice(first, first + EPISODES_PER_PASS)) group.delete(hash);
        if (group.size === 0) candidates.delete(prefix);
        yield;
      }
    }
    const after = snapshot(archive);
    scan.expected = after;
    if (scan.ended.every(Boolean)) {
      if (!scan.wrote && !scan.retry && before === after) {
        scan.done = after;
        checkpoint();
      } else {
        // A final no-write verification pass notices additions that appeared
        // while a directory cursor was open, including after a crash.
        resetScan(scan);
      }
    }
    if (scan.done === null) checkpoint();
    completed = true;
    return report;
  } catch (error) {
    fallbackCheck(preflight ? 'compaction-pass-refused' : 'compaction-preflight-refused', true);
    report.reason ??= `the archive pass was refused (${refusalCode(error)}); no unsafe proof was removed`;
    const scan = scans.get(store); if (scan) { closeScan(scan); scans.delete(store); }
    completed = true;
    return report;
  } finally {
    active.delete(store);
    // An abandoned slice has not processed its collected names. Reset the
    // cursor so a resumed caller cannot mark those untouched proofs complete.
    if (!completed) { const scan = scans.get(store); if (scan) closeScan(scan); scans.delete(store); }
  }
}
export function compactFallbackArchive(store: string): CompactReport {
  const steps = compactFallbackArchiveSteps(store);
  for (;;) { const next = steps.next(); if (next.done) return next.value; }
}
export async function compactFallbackArchiveSliced(store: string, slices: {sliceMs: number; stopping(): boolean; yield(): Promise<boolean>}, options: {deadline?: number} = {}): Promise<CompactReport> {
  const steps = compactFallbackArchiveSteps(store, options); let since = performance.now();
  try {
    for (;;) {
      if (slices.stopping()) { fallbackCheck('compaction-stop', true); return {compacted: 0, reason: null}; }
      const next = steps.next(); if (next.done) return next.value;
      if (performance.now() - since >= Math.min(50, slices.sliceMs)) {
        if (!await slices.yield()) { fallbackCheck('compaction-stop', true); return {compacted: 0, reason: null}; }
        since = performance.now();
      }
    }
  } finally { steps.return({compacted: 0, reason: null}); }
}
