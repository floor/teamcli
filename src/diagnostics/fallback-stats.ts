// Numeric diagnostics for the 2026-12-16 live fallback-pass incident. Never retain a filename,
// message, marker, receipt or buffer. The fixed phase/check vocabulary bounds each pass record.
import { lstatSync, fstatSync, statSync, readdirSync, opendirSync, type PathLike } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';

export const FALLBACK_PHASES = ['other', 'preflight', 'sweep', 'deferred-notes', 'marker-scan', 'retirement-plan',
  'retirement', 'lock-reclaim', 'drop-retirement', 'receipts', 'log-sealing', 'inbox-archive',
  'proof-listing', 'archive-lookups', 'compaction', 'notes'] as const;
export type FallbackPhase = typeof FALLBACK_PHASES[number];
export const FALLBACK_CHECKS = ['slice', 'stop', 'compaction-deadline', 'retirement-limit',
  'drop-retirement-limit', 'compaction-scan-limit', 'compaction-pack-size',
  'compaction-not-due', 'compaction-route-refused', 'compaction-called', 'compaction-active',
  'compaction-missing', 'compaction-unchanged', 'compaction-preflight-refused',
  'compaction-entry-skipped', 'compaction-source-missing', 'compaction-file-refused',
  'compaction-input-size', 'compaction-episode-lock', 'compaction-pack-lock',
  'compaction-pack-refused', 'compaction-progress-refused', 'compaction-stop',
  'compaction-pass-refused', 'compaction-pack-written', 'compaction-proof-removed'] as const;
export type FallbackCheck = typeof FALLBACK_CHECKS[number];
export type FallbackPhaseRow = { phase: FallbackPhase; calls: number; wallMs: number; activeMs: number;
  entriesVisited: number; filesRead: number; bytesRead: number; cacheHits: number;
  readdirCalls: number; directoryOpens: number; statCalls: number; parseCalls: number;
  markerEntries: number; attemptEntries: number; markerFilesRead: number; attemptFilesRead: number;
  markerBytesRead: number; attemptBytesRead: number; markerParses: number; attemptParses: number;
  heapDeltaBytes: number; rssDeltaBytes: number; memorySamples: number };
export type FallbackCheckRow = { check: FallbackCheck; checks: number; hits: number;
  firstAtMs: number | null; lastAtMs: number | null; limit: number | null };
export type FallbackPassStats = { at: string; wallMs: number; turnBudgetMs: number;
  memoryScope: 'process'; overlappingPasses: number; outcome: 'complete' | 'failed';
  heapDeltaBytes: number; rssDeltaBytes: number; phases: FallbackPhaseRow[]; checks: FallbackCheckRow[] };
type Collector = { active: boolean; started: number; result: FallbackPassStats; memoryAt: Map<FallbackPhase, number>; row(phase: FallbackPhase): FallbackPhaseRow };
const scope = new AsyncLocalStorage<{ collector: Collector; phase: FallbackPhase }>();
const active = new Set<Collector>();
const memory = () => { const m = process.memoryUsage(); return { heap: m.heapUsed, rss: m.rss }; };

export function createFallbackStats(at: string, turnBudgetMs: number) {
  const rows = new Map<FallbackPhase, FallbackPhaseRow>();
  const collector: Collector = { active: false, started: 0, memoryAt: new Map(), result: { at, turnBudgetMs, wallMs: 0,
    memoryScope: 'process', overlappingPasses: 1, outcome: 'complete', heapDeltaBytes: 0, rssDeltaBytes: 0,
    phases: [], checks: FALLBACK_CHECKS.map(check => ({ check, checks: 0, hits: 0, firstAtMs: null, lastAtMs: null, limit: null })) },
    row(phase) {
      let row = rows.get(phase);
      if (row === undefined) { row = { phase, calls: 0, wallMs: 0, activeMs: 0, entriesVisited: 0,
        filesRead: 0, bytesRead: 0, cacheHits: 0, readdirCalls: 0, directoryOpens: 0, statCalls: 0, parseCalls: 0,
        markerEntries: 0, attemptEntries: 0, markerFilesRead: 0, attemptFilesRead: 0,
        markerBytesRead: 0, attemptBytesRead: 0, markerParses: 0, attemptParses: 0, heapDeltaBytes: 0, rssDeltaBytes: 0, memorySamples: 0 }; rows.set(phase, row); }
      return row;
    } };
  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      collector.active = true; collector.started = performance.now(); const before = memory();
      active.add(collector);
      for (const one of active) one.result.overlappingPasses = Math.max(one.result.overlappingPasses, active.size);
      try { return await scope.run({ collector, phase: 'other' }, operation); }
      catch (error) { collector.result.outcome = 'failed'; throw error; }
      finally {
        collector.active = false; active.delete(collector); const after = memory();
        collector.result.wallMs = Math.max(0, performance.now() - collector.started);
        collector.result.heapDeltaBytes = after.heap - before.heap;
        collector.result.rssDeltaBytes = after.rss - before.rss;
        collector.result.phases = FALLBACK_PHASES.flatMap(phase => rows.has(phase) ? [rows.get(phase)!] : []);
      }
    },
    reading(): FallbackPassStats { return collector.result; },
  };
}

function span(phase: FallbackPhase) {
  const parent = scope.getStore(); if (parent === undefined || !parent.collector.active) return null;
  const context = { collector: parent.collector, phase }, row = parent.collector.row(phase);
  const began = performance.now();
  // Repeated receipt/archive lookups must not query process memory per file. Reuse the existing
  // fallback slice's 50 ms cadence (FALLBACK_STEP_CHUNK_MS); single-call outer phases are exact
  // boundary samples, repeated subphases expose memorySamples separately from calls.
  const sample = row.calls === 0 || began - (parent.collector.memoryAt.get(phase) ?? 0) >= 50;
  const before = sample ? memory() : undefined;
  if (sample) parent.collector.memoryAt.set(phase, began);
  row.calls++;
  return { context, row, end() { row.wallMs += Math.max(0, performance.now() - began);
    if (before !== undefined) { const after = memory(); row.memorySamples++;
      row.heapDeltaBytes += after.heap - before.heap; row.rssDeltaBytes += after.rss - before.rss; } } };
}
export function fallbackSync<T>(phase: FallbackPhase, operation: () => T): T {
  const one = span(phase); if (one === null) return operation();
  const began = performance.now();
  try { return scope.run(one.context, operation); }
  finally { one.row.activeMs += Math.max(0, performance.now() - began); one.end(); }
}
export async function fallbackAsync<T>(phase: FallbackPhase, operation: () => Promise<T>): Promise<T> {
  const one = span(phase); if (one === null) return operation();
  try { return await scope.run(one.context, operation); } finally { one.end(); }
}
export function* fallbackSteps<T, Y = void>(phase: FallbackPhase, steps: Generator<Y, T, void>): Generator<Y, T, void> {
  const one = span(phase); if (one === null) return yield* steps;
  try {
    for (;;) {
      const began = performance.now(); let next: IteratorResult<Y, T>;
      try { next = scope.run(one.context, () => steps.next()); }
      finally { one.row.activeMs += Math.max(0, performance.now() - began); }
      if (next.done) return next.value;
      yield next.value;
    }
  } finally { try { scope.run(one.context, () => steps.return(undefined as T)); } finally { one.end(); } }
}
/** Count actual returned directory entries, or entries exposed by a cached directory snapshot. */
export type FallbackFileKind = 'markers' | 'attempts' | 'other';
export function fallbackEntries(count = 1, cacheHits = 0, kind: FallbackFileKind = 'other'): void {
  const current = scope.getStore(); if (!current || !current.collector.active) return;
  const row = current.collector.row(current.phase); row.entriesVisited += count; row.cacheHits += cacheHits;
  if (kind === 'markers') row.markerEntries += count; else if (kind === 'attempts') row.attemptEntries += count;
}
/** Bytes actually read, including a partial read that is later refused; no extra stat/read. */
export function fallbackRead(bytes: number, files = 0, kind: FallbackFileKind = 'other'): void {
  const current = scope.getStore(); if (!current || !current.collector.active) return;
  const row = current.collector.row(current.phase); row.bytesRead += bytes; row.filesRead += files;
  if (kind === 'markers') { row.markerBytesRead += bytes; row.markerFilesRead += files; }
  else if (kind === 'attempts') { row.attemptBytesRead += bytes; row.attemptFilesRead += files; }
}
export function fallbackCheck(check: FallbackCheck, hit: boolean, limit: number | null = null): void {
  const current = scope.getStore(); if (!current || !current.collector.active) return;
  const row = current.collector.result.checks[FALLBACK_CHECKS.indexOf(check)]!;
  const at = Math.max(0, performance.now() - current.collector.started);
  row.checks++; if (hit) row.hits++; row.firstAtMs ??= at; row.lastAtMs = at; row.limit = check === 'compaction-deadline' ? current.collector.result.turnBudgetMs : limit;
}

export function fallbackFileKind(path: string): FallbackFileKind {
  if (path.endsWith('.fallback.json') || /[/\\]markers[/\\][0-9a-f]{16}\.json$/.test(path)) return 'markers';
  if (/(?:^|[/\\])fallback-attempts-[0-9a-f]{16}\.jsonl$/.test(path)) return 'attempts';
  return 'other';
}
function operationCount(field: 'statCalls' | 'readdirCalls' | 'directoryOpens' | 'parseCalls', kind: FallbackFileKind = 'other'): void {
  const current = scope.getStore(); if (!current || !current.collector.active) return;
  const row = current.collector.row(current.phase); row[field]++;
  if (field === 'parseCalls') { if (kind === 'markers') row.markerParses++; else if (kind === 'attempts') row.attemptParses++; }
}
// These aliases observe calls only. They neither replace global functions nor change file guards.
export const fallbackLstatSync = ((path: Parameters<typeof lstatSync>[0], options?: Parameters<typeof lstatSync>[1]) => {
  operationCount('statCalls'); return lstatSync(path, options);
}) as typeof lstatSync;
export const fallbackFstatSync = ((fd: number, options?: Parameters<typeof fstatSync>[1]) => {
  operationCount('statCalls'); return fstatSync(fd, options);
}) as typeof fstatSync;
// The native function has encoding/Dirent overloads. This type-only bridge forwards both
// arguments verbatim; callers retain the complete native overload contract.
const readDirectory = readdirSync as (path: PathLike, options?: unknown) => unknown;
export const fallbackReaddirSync = ((path: PathLike, options?: unknown) => {
  operationCount('readdirCalls'); return readDirectory(path, options);
}) as typeof readdirSync;
export const fallbackStatSync = ((path: Parameters<typeof statSync>[0], options?: Parameters<typeof statSync>[1]) => {
  operationCount('statCalls'); return statSync(path, options);
}) as typeof statSync;
export const fallbackOpendirSync = ((path: Parameters<typeof opendirSync>[0], options?: Parameters<typeof opendirSync>[1]) => {
  operationCount('directoryOpens'); return opendirSync(path, options);
}) as typeof opendirSync;
export function fallbackParse(text: string, kind: FallbackFileKind = 'other'): ReturnType<typeof JSON.parse> {
  operationCount('parseCalls', kind); return JSON.parse(text);
}

/** Accept only fixed-vocabulary numeric records from a child or a saved daemon state. */
export function readFallbackStats(raw: unknown): FallbackPassStats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const positive = (v: unknown) => number(v) && (v as number) >= 0;
  if (typeof r.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.at) || !Number.isFinite(Date.parse(r.at)) || r.memoryScope !== 'process'
    || !positive(r.wallMs) || !positive(r.turnBudgetMs) || !Number.isInteger(r.overlappingPasses) || (r.overlappingPasses as number) < 1
    || !['complete', 'failed'].includes(r.outcome as string) || !number(r.heapDeltaBytes) || !number(r.rssDeltaBytes)
    || !Array.isArray(r.phases) || r.phases.length > FALLBACK_PHASES.length
    || !Array.isArray(r.checks) || r.checks.length !== FALLBACK_CHECKS.length) return null;
  const phases: FallbackPhaseRow[] = [], checks: FallbackCheckRow[] = [];
  for (const item of r.phases) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const p = item as Record<string, unknown>;
    if (!FALLBACK_PHASES.includes(p.phase as FallbackPhase) || phases.some(row => row.phase === p.phase)
      || !['calls','wallMs','activeMs','entriesVisited','filesRead','bytesRead','cacheHits','memorySamples','readdirCalls','directoryOpens','statCalls','parseCalls','markerEntries','attemptEntries','markerFilesRead','attemptFilesRead','markerBytesRead','attemptBytesRead','markerParses','attemptParses'].every(k => positive(p[k]))
      || !number(p.heapDeltaBytes) || !number(p.rssDeltaBytes)) return null;
    phases.push({ phase: p.phase as FallbackPhase, calls: p.calls as number, wallMs: p.wallMs as number, activeMs: p.activeMs as number,
      entriesVisited: p.entriesVisited as number, filesRead: p.filesRead as number, bytesRead: p.bytesRead as number,
      readdirCalls: p.readdirCalls as number, directoryOpens: p.directoryOpens as number, statCalls: p.statCalls as number, parseCalls: p.parseCalls as number, markerEntries: p.markerEntries as number, attemptEntries: p.attemptEntries as number, markerFilesRead: p.markerFilesRead as number, attemptFilesRead: p.attemptFilesRead as number, markerBytesRead: p.markerBytesRead as number, attemptBytesRead: p.attemptBytesRead as number, markerParses: p.markerParses as number, attemptParses: p.attemptParses as number,
      cacheHits: p.cacheHits as number, memorySamples: p.memorySamples as number, heapDeltaBytes: p.heapDeltaBytes as number, rssDeltaBytes: p.rssDeltaBytes as number });
  }
  for (const item of r.checks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const p = item as Record<string, unknown>;
    if (!FALLBACK_CHECKS.includes(p.check as FallbackCheck) || checks.some(row => row.check === p.check)
      || !positive(p.checks) || !positive(p.hits) || (p.hits as number) > (p.checks as number)
      || !(p.firstAtMs === null || positive(p.firstAtMs)) || !(p.lastAtMs === null || positive(p.lastAtMs))
      || !(p.limit === null || positive(p.limit))) return null;
    checks.push({ check: p.check as FallbackCheck, checks: p.checks as number, hits: p.hits as number,
      firstAtMs: p.firstAtMs as number | null, lastAtMs: p.lastAtMs as number | null, limit: p.limit as number | null });
  }
  return { at: r.at, wallMs: r.wallMs as number, turnBudgetMs: r.turnBudgetMs as number,
    memoryScope: 'process', overlappingPasses: r.overlappingPasses as number, outcome: r.outcome as FallbackPassStats['outcome'],
    heapDeltaBytes: r.heapDeltaBytes as number, rssDeltaBytes: r.rssDeltaBytes as number, phases, checks };
}
