// Opt-in, read-only JSC heap census for the machine daemon and its chores children.
//
// Strict privacy contract: counts and runtime type names ONLY — never object contents,
// filesystem paths, seat payloads, or message text. No heap-snapshot files are written.
import { createRequire } from 'node:module';

/** Maximum number of object types reported per process, sorted by count descending. */
export const HEAP_CENSUS_TOP_TYPES = 40;

/** Maximum number of `(phase, root)` growth entries reported per chores child, sorted by retained growth descending. */
export const HEAP_CENSUS_TOP_PHASES = 10;

/**
 * Source: 2026-12-16 Bun 1.4.5 benchmark on a 1.23 GB (35.5M object) live JS heap:
 * `bun:jsc` `heapStats()` took 863.2 ms median / 1,016.5 ms max with +0.75 MB RSS delta.
 * 5 s allows a 2.5+ GB live chores child to answer cleanly without hanging `daemon status --heap`.
 */
export const HEAP_CENSUS_CHILD_TIMEOUT_MS = 5_000;

/**
 * Source: 5 s chores child deadline + ~2 s daemon `heapStats()` budget on a 1–2 GB live heap + margin.
 */
export const HEAP_CENSUS_PROBE_TIMEOUT_MS = 8_000;

/** Fixed allowlist of chores phase keywords; arbitrary strings and paths are rejected. */
export const CHORES_PHASE_NAMES = [
  'fallback',
  'sidebar',
  'presence',
  'presence-publish',
  'watch',
  'seat-health',
  'reminders',
  'ci',
] as const;

export type ChoresPhaseName = (typeof CHORES_PHASE_NAMES)[number];

/** Fixed allowlist of watch pass substeps reported on active `watch` phases. */
export const WATCH_SUBSTEPS = [
  'bus-sync',
  'live',
  'status-engine',
  'checks',
  'machine',
  'scan-mail',
  'fold',
  'dispatch',
  'unread-recovery',
  'close-ended',
] as const;

export type WatchSubstep = (typeof WATCH_SUBSTEPS)[number];

const CHORES_PHASE_SET = new Set<string>(CHORES_PHASE_NAMES);
const WATCH_SUBSTEP_SET = new Set<string>(WATCH_SUBSTEPS);
const SAFE_TEAM_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SAFE_TYPE_NAME = /^[^\x00-\x1f\x7f/\\]{1,80}$/;

export type HeapTypeCount = {
  type: string;
  count: number;
};

/** One currently executing chores phase. `root` is the team/project label (never a filesystem path) or null. */
export type ChoresActivePhase = {
  phase: ChoresPhaseName;
  root: string | null;
  startedAt: string;
  substep?: WatchSubstep;
};

/**
 * Cumulative retained memory growth observed across runs of one `(phase, root)` pair inside a chores child.
 * Counts and allowlisted/sanitized labels only — never object contents or filesystem paths.
 */
export type ChoresPhaseGrowth = {
  phase: ChoresPhaseName;
  root: string | null;
  /** Non-overlapping runs whose memory deltas are attributed to this bucket. */
  runs: number;
  /** Runs that overlapped another instrumented phase and were excluded from delta attribution. */
  overlappingRuns?: number;
  heapUsedDeltaBytes: number;
  rssDeltaBytes: number;
  maxHeapDeltaBytes: number;
  lastAt: string;
};

/** Allocator-reported counters from the same raw capture. They may lag cross-thread activity;
 *  they are diagnostic counters, not a live-heap or resident-memory measurement. */
export type HeapAllocatorRaw = {
  malloc_normal?: { current?: number; total?: number; peak?: number };
  malloc_huge?: { current?: number; total?: number; peak?: number };
  reserved?: { current?: number };
  committed?: { current?: number };
};

/** One process's opt-in heap census: numeric sizes, total object count, and top 40 JSC type counts. */
export type ProcessHeapCensus = {
  pid: number;
  at: string;
  rssBytes: number;
  heapSizeBytes: number;
  heapCapacityBytes: number;
  extraMemoryBytes: number;
  /** `process.memoryUsage().arrayBuffers`: JS ArrayBuffer backing stores counted in `extraMemoryBytes`. */
  arrayBuffersBytes?: number;
  /** `max(0, extraMemoryBytes - arrayBuffersBytes)`: out-of-line JS string buffers and other JSC extra memory. */
  extraNonArrayBufferBytes?: number;
  /** Allocator-reported outstanding normal + huge bytes; rounded/lazily updated, not resident bytes. */
  mallocCurrentBytes?: number;
  /** Cumulative normal + huge bytes allocated; not retained memory or a total of JavaScript object sizes. */
  mallocTotalAllocatedBytes?: number;
  /** Numeric allowlist only; missing counters stay missing, including on an older runtime. */
  allocatorRaw?: HeapAllocatorRaw;
  objectCount: number;
  topTypes: HeapTypeCount[];
};

export type ChoresChildHeapCensus = {
  /** Group label (`shared`, `machine`, or a sanitized team name; never a filesystem path). */
  group: string;
  mode: 'shared' | 'per-root' | 'machine';
  /** Sanitized team labels served by this child (never filesystem paths). */
  teams: string[];
  pid: number | null;
  state: 'answered' | 'unavailable';
  why?: string;
  heap: ProcessHeapCensus | null;
  activePhases: ChoresActivePhase[];
  /** Top `(phase, root)` pairs by retained `heapUsed`/RSS growth since child start (up to 10). */
  phaseGrowth?: ChoresPhaseGrowth[];
};

export type DaemonHeapCensus = {
  at: string;
  daemon: ProcessHeapCensus | null;
  chores: ChoresChildHeapCensus[];
};

type BunJscMimallocBucket = {
  current?: unknown;
  total?: unknown;
  peak?: unknown;
};

type BunJscHeapStats = {
  heapSize?: unknown;
  heapCapacity?: unknown;
  extraMemorySize?: unknown;
  objectCount?: unknown;
  objectTypeCounts?: unknown;
  mimalloc?: {
    malloc_normal?: BunJscMimallocBucket;
    malloc_huge?: BunJscMimallocBucket;
    reserved?: BunJscMimallocBucket;
    committed?: BunJscMimallocBucket;
  };
};

type BunJscModule = {
  heapStats?: () => BunJscHeapStats;
};

let cachedHeapStatsFn: (() => BunJscHeapStats) | null | undefined;

function loadHeapStatsFn(): (() => BunJscHeapStats) | null {
  if (cachedHeapStatsFn !== undefined) return cachedHeapStatsFn;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('bun:jsc') as BunJscModule | undefined;
    cachedHeapStatsFn = typeof mod?.heapStats === 'function' ? mod.heapStats : null;
  } catch {
    cachedHeapStatsFn = null;
  }
  return cachedHeapStatsFn;
}

/** Sanitizes a team/project label so no filesystem path or free text ever crosses the heap census. */
export function sanitizeHeapTeamLabel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!SAFE_TEAM_LABEL.test(trimmed)) return null;
  return trimmed;
}

function sanitizeTypeName(raw: string): string | null {
  if (!SAFE_TYPE_NAME.test(raw)) return null;
  return raw;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function finiteInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

/** Source: 2026-12-16 check-server calibration on Bun 1.4.5: three 64 MiB
 * allocation/release cycles reduced current to about 3 MB; total reached about 206 MB.
 * Read each metric independently; a missing bucket cannot prove a complete sum. */
function allocatorBytes(raw: BunJscHeapStats, field: 'current' | 'total'): number | undefined {
  const normal = nonNegInt(raw.mimalloc?.malloc_normal?.[field]);
  const huge = nonNegInt(raw.mimalloc?.malloc_huge?.[field]);
  return normal === null || huge === null ? undefined : nonNegInt(normal + huge) ?? undefined;
}

function readAllocatorRaw(raw: unknown): HeapAllocatorRaw | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>, result: HeapAllocatorRaw = {};
  for (const name of ['malloc_normal', 'malloc_huge', 'reserved', 'committed'] as const) {
    const bucket = source[name];
    if (bucket === null || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const fields = name === 'malloc_normal' || name === 'malloc_huge' ? ['current', 'total', 'peak'] as const : ['current'] as const;
    const counters: { current?: number; total?: number; peak?: number } = {};
    for (const field of fields) {
      const value = (bucket as Record<string, unknown>)[field];
      // Preserve signed and fractional diagnostic values as reported, so an accounting defect
      // is visible. Never forward arbitrary fields, coerce a value or invent a missing zero.
      if (typeof value === 'number' && Number.isFinite(value)) counters[field] = value;
    }
    if (Object.keys(counters).length > 0) result[name] = counters;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Collects a read-only heap census of the current process via `bun:jsc` `heapStats()`.
 * Never writes files and never inspects object contents. Returns `null` if unavailable.
 */
export function collectHeapCensus(
  now: () => Date = () => new Date(),
  overrideStats?: () => BunJscHeapStats,
): ProcessHeapCensus | null {
  const fn = overrideStats ?? loadHeapStatsFn();
  if (fn === null) return null;
  let raw: BunJscHeapStats;
  try {
    raw = fn();
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const heapSizeBytes = nonNegInt(raw.heapSize);
  const heapCapacityBytes = nonNegInt(raw.heapCapacity);
  const extraMemoryBytes = nonNegInt(raw.extraMemorySize);
  const objectCount = nonNegInt(raw.objectCount);
  if (heapSizeBytes === null || heapCapacityBytes === null || extraMemoryBytes === null || objectCount === null) {
    return null;
  }
  const topTypes: HeapTypeCount[] = [];
  if (raw.objectTypeCounts && typeof raw.objectTypeCounts === 'object' && !Array.isArray(raw.objectTypeCounts)) {
    for (const [key, value] of Object.entries(raw.objectTypeCounts as Record<string, unknown>)) {
      const safeType = sanitizeTypeName(key);
      const count = nonNegInt(value);
      if (safeType !== null && count !== null && count > 0) {
        topTypes.push({ type: safeType, count });
      }
    }
    topTypes.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
    if (topTypes.length > HEAP_CENSUS_TOP_TYPES) topTypes.length = HEAP_CENSUS_TOP_TYPES;
  }
  const mem = process.memoryUsage();
  const rssBytes = Math.max(0, Math.floor(mem.rss));
  const arrayBuffersBytes = nonNegInt(mem.arrayBuffers);
  const extraNonArrayBufferBytes = arrayBuffersBytes === null
    ? undefined
    : Math.max(0, extraMemoryBytes - arrayBuffersBytes);
  const mallocCurrentBytes = allocatorBytes(raw, 'current');
  const mallocTotalAllocatedBytes = allocatorBytes(raw, 'total');
  const allocatorRaw = readAllocatorRaw(raw.mimalloc);
  return {
    pid: process.pid,
    at: now().toISOString(),
    rssBytes,
    heapSizeBytes,
    heapCapacityBytes,
    extraMemoryBytes,
    ...(arrayBuffersBytes === null ? {} : { arrayBuffersBytes }),
    ...(extraNonArrayBufferBytes === undefined ? {} : { extraNonArrayBufferBytes }),
    ...(mallocCurrentBytes === undefined ? {} : { mallocCurrentBytes }),
    ...(mallocTotalAllocatedBytes === undefined ? {} : { mallocTotalAllocatedBytes }),
    ...(allocatorRaw === undefined ? {} : { allocatorRaw }),
    objectCount,
    topTypes,
  };
}

export function readProcessHeapCensus(raw: unknown): ProcessHeapCensus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (!Number.isInteger(row.pid) || (row.pid as number) <= 0) return null;
  if (typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at))) return null;
  const rssBytes = nonNegInt(row.rssBytes);
  const heapSizeBytes = nonNegInt(row.heapSizeBytes);
  const heapCapacityBytes = nonNegInt(row.heapCapacityBytes);
  const extraMemoryBytes = nonNegInt(row.extraMemoryBytes);
  const objectCount = nonNegInt(row.objectCount);
  if (
    rssBytes === null
    || heapSizeBytes === null
    || heapCapacityBytes === null
    || extraMemoryBytes === null
    || objectCount === null
  ) {
    return null;
  }
  if (!Array.isArray(row.topTypes) || row.topTypes.length > HEAP_CENSUS_TOP_TYPES) return null;
  const topTypes: HeapTypeCount[] = [];
  for (const item of row.topTypes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (typeof entry.type !== 'string') return null;
    const safeType = sanitizeTypeName(entry.type);
    const count = nonNegInt(entry.count);
    if (safeType === null || count === null) return null;
    topTypes.push({ type: safeType, count });
  }
  const arrayBuffersBytes = row.arrayBuffersBytes === undefined ? undefined : nonNegInt(row.arrayBuffersBytes);
  const extraNonArrayBufferBytes = row.extraNonArrayBufferBytes === undefined ? undefined : nonNegInt(row.extraNonArrayBufferBytes);
  // During an install either endpoint may be older. The old optional field always
  // carried current bytes; accept it as current only, and emit the precise names.
  const current = row.mallocCurrentBytes === undefined ? row.mallocBytes : row.mallocCurrentBytes;
  const mallocCurrentBytes = current === undefined ? undefined : nonNegInt(current);
  const mallocTotalAllocatedBytes = row.mallocTotalAllocatedBytes === undefined
    ? undefined : nonNegInt(row.mallocTotalAllocatedBytes);
  const allocatorRaw = readAllocatorRaw(row.allocatorRaw);
  if (
    arrayBuffersBytes === null
    || extraNonArrayBufferBytes === null
    || mallocCurrentBytes === null
    || mallocTotalAllocatedBytes === null
  ) {
    return null;
  }
  return {
    pid: row.pid as number,
    at: row.at,
    rssBytes,
    heapSizeBytes,
    heapCapacityBytes,
    extraMemoryBytes,
    ...(arrayBuffersBytes === undefined ? {} : { arrayBuffersBytes }),
    ...(extraNonArrayBufferBytes === undefined ? {} : { extraNonArrayBufferBytes }),
    ...(mallocCurrentBytes === undefined ? {} : { mallocCurrentBytes }),
    ...(mallocTotalAllocatedBytes === undefined ? {} : { mallocTotalAllocatedBytes }),
    ...(allocatorRaw === undefined ? {} : { allocatorRaw }),
    objectCount,
    topTypes,
  };
}

export function readChoresActivePhases(raw: unknown): ChoresActivePhase[] | null {
  if (!Array.isArray(raw) || raw.length > 64) return null;
  const phases: ChoresActivePhase[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (typeof entry.phase !== 'string' || !CHORES_PHASE_SET.has(entry.phase)) return null;
    let root: string | null = null;
    if (entry.root !== null && entry.root !== undefined) {
      if (typeof entry.root !== 'string') return null;
      const safe = sanitizeHeapTeamLabel(entry.root);
      if (safe === null) return null;
      root = safe;
    }
    if (typeof entry.startedAt !== 'string' || !Number.isFinite(Date.parse(entry.startedAt))) return null;
    let substep: WatchSubstep | undefined;
    if (entry.substep !== undefined) {
      if (typeof entry.substep !== 'string' || !WATCH_SUBSTEP_SET.has(entry.substep)) return null;
      substep = entry.substep as WatchSubstep;
    }
    phases.push({
      phase: entry.phase as ChoresPhaseName,
      root,
      startedAt: entry.startedAt,
      ...(substep === undefined ? {} : { substep }),
    });
  }
  return phases;
}

/** Ranks `(phase, root)` growth entries by retained `heapUsed` delta descending, capped at 10. */
export function topChoresPhaseGrowth(
  entries: Iterable<ChoresPhaseGrowth>,
  limit: number = HEAP_CENSUS_TOP_PHASES,
): ChoresPhaseGrowth[] {
  const ranked = [...entries].sort(
    (a, b) =>
      b.heapUsedDeltaBytes - a.heapUsedDeltaBytes
      || b.rssDeltaBytes - a.rssDeltaBytes
      || b.maxHeapDeltaBytes - a.maxHeapDeltaBytes
      || (b.overlappingRuns ?? 0) - (a.overlappingRuns ?? 0)
      || a.phase.localeCompare(b.phase)
      || (a.root ?? '').localeCompare(b.root ?? ''),
  );
  if (ranked.length > limit) ranked.length = limit;
  return ranked;
}

export function readChoresPhaseGrowth(raw: unknown): ChoresPhaseGrowth[] | null {
  if (!Array.isArray(raw) || raw.length > HEAP_CENSUS_TOP_PHASES) return null;
  const rows: ChoresPhaseGrowth[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (typeof entry.phase !== 'string' || !CHORES_PHASE_SET.has(entry.phase)) return null;
    let root: string | null = null;
    if (entry.root !== null && entry.root !== undefined) {
      if (typeof entry.root !== 'string') return null;
      const safe = sanitizeHeapTeamLabel(entry.root);
      if (safe === null) return null;
      root = safe;
    }
    const runs = nonNegInt(entry.runs);
    const overlappingRuns = entry.overlappingRuns === undefined ? 0 : nonNegInt(entry.overlappingRuns);
    const heapUsedDeltaBytes = finiteInt(entry.heapUsedDeltaBytes);
    const rssDeltaBytes = finiteInt(entry.rssDeltaBytes);
    const maxHeapDeltaBytes = nonNegInt(entry.maxHeapDeltaBytes);
    if (
      runs === null
      || overlappingRuns === null
      || (runs === 0 && overlappingRuns === 0)
      || heapUsedDeltaBytes === null
      || rssDeltaBytes === null
      || maxHeapDeltaBytes === null
    ) {
      return null;
    }
    if (typeof entry.lastAt !== 'string' || !Number.isFinite(Date.parse(entry.lastAt))) return null;
    rows.push({
      phase: entry.phase as ChoresPhaseName,
      root,
      runs,
      ...(overlappingRuns > 0 || entry.overlappingRuns !== undefined ? { overlappingRuns } : {}),
      heapUsedDeltaBytes,
      rssDeltaBytes,
      maxHeapDeltaBytes,
      lastAt: entry.lastAt,
    });
  }
  return rows;
}

export function readChoresChildHeapCensus(raw: unknown): ChoresChildHeapCensus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.group !== 'string') return null;
  const group = sanitizeHeapTeamLabel(row.group);
  if (group === null) return null;
  if (row.mode !== 'shared' && row.mode !== 'per-root' && row.mode !== 'machine') return null;
  if (!Array.isArray(row.teams) || row.teams.length > 128) return null;
  const teams: string[] = [];
  for (const t of row.teams) {
    if (typeof t !== 'string') return null;
    const safe = sanitizeHeapTeamLabel(t);
    if (safe === null) return null;
    teams.push(safe);
  }
  if (!(row.pid === null || (Number.isInteger(row.pid) && (row.pid as number) > 0))) return null;
  if (row.state !== 'answered' && row.state !== 'unavailable') return null;
  let why: string | undefined;
  if (row.why !== undefined) {
    if (typeof row.why !== 'string' || row.why.length > 160 || /[\x00-\x1f\x7f/\\]/.test(row.why)) return null;
    why = row.why;
  }
  let heap: ProcessHeapCensus | null = null;
  if (row.heap !== null) {
    heap = readProcessHeapCensus(row.heap);
    if (heap === null) return null;
  }
  const activePhases = readChoresActivePhases(row.activePhases);
  if (activePhases === null) return null;
  let phaseGrowth: ChoresPhaseGrowth[] | undefined;
  if (row.phaseGrowth !== undefined) {
    const parsedGrowth = readChoresPhaseGrowth(row.phaseGrowth);
    if (parsedGrowth === null) return null;
    phaseGrowth = parsedGrowth;
  }
  return {
    group,
    mode: row.mode,
    teams,
    pid: row.pid as number | null,
    state: row.state,
    ...(why === undefined ? {} : { why }),
    heap,
    activePhases,
    ...(phaseGrowth === undefined ? {} : { phaseGrowth }),
  };
}

export function readDaemonHeapCensus(raw: unknown): DaemonHeapCensus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at))) return null;
  let daemon: ProcessHeapCensus | null = null;
  if (row.daemon !== null) {
    daemon = readProcessHeapCensus(row.daemon);
    if (daemon === null) return null;
  }
  if (!Array.isArray(row.chores) || row.chores.length > 64) return null;
  const chores: ChoresChildHeapCensus[] = [];
  for (const item of row.chores) {
    const child = readChoresChildHeapCensus(item);
    if (child === null) return null;
    chores.push(child);
  }
  return { at: row.at, daemon, chores };
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function signedMb(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)} MB`;
}

function formatPhaseGrowth(growth: readonly ChoresPhaseGrowth[]): string {
  return growth
    .map((g) => {
      const overlap = (g.overlappingRuns ?? 0) > 0 ? ` overlap=${String(g.overlappingRuns)}` : '';
      return `${g.phase}${g.root === null ? '' : `@${g.root}`} (runs=${String(g.runs)}${overlap} heap=${signedMb(g.heapUsedDeltaBytes)} rss=${signedMb(g.rssDeltaBytes)} maxHeap=${signedMb(g.maxHeapDeltaBytes)})`;
    })
    .join(', ');
}

function formatExtraBreakdown(h: ProcessHeapCensus): string {
  const parts: string[] = [];
  if (h.extraNonArrayBufferBytes !== undefined) parts.push(`nonAB=${mb(h.extraNonArrayBufferBytes)}`);
  if (h.arrayBuffersBytes !== undefined) parts.push(`ab=${mb(h.arrayBuffersBytes)}`);
  const detail = parts.length > 0 ? ` (${parts.join(' ')})` : '';
  const current = h.mallocCurrentBytes === undefined ? '' : ` mallocCurrent=${mb(h.mallocCurrentBytes)}`;
  const total = h.mallocTotalAllocatedBytes === undefined ? '' : ` mallocTotalAllocated=${mb(h.mallocTotalAllocatedBytes)}`;
  return `extra=${mb(h.extraMemoryBytes)}${detail}${current}${total}`;
}

function formatTopTypes(topTypes: readonly HeapTypeCount[]): string {
  if (topTypes.length === 0) return '(none)';
  return topTypes.map((entry) => `${entry.type}=${String(entry.count)}`).join(', ');
}

/** Formats a daemon + chores heap census into concise operator-readable lines (counts & types only). */
export function formatHeapCensusLines(census: DaemonHeapCensus): string[] {
  const lines: string[] = [];
  if (census.daemon === null) {
    lines.push('heap daemon: unavailable');
  } else {
    const d = census.daemon;
    lines.push(
      `heap daemon (pid ${String(d.pid)}): heap=${mb(d.heapSizeBytes)} cap=${mb(d.heapCapacityBytes)} ${formatExtraBreakdown(d)} rss=${mb(d.rssBytes)} objects=${String(d.objectCount)}`,
    );
    lines.push(`  top ${String(d.topTypes.length)} types: ${formatTopTypes(d.topTypes)}`);
  }
  for (const child of census.chores) {
    const teamTag = child.teams.length > 0 ? ` teams=${child.teams.join(',')}` : '';
    const pidTag = child.pid === null ? '' : ` pid=${String(child.pid)}`;
    const phasesText = child.activePhases.length === 0
      ? 'idle'
      : child.activePhases
          .map((p) => `${p.phase}${p.root === null ? '' : `@${p.root}`}${p.substep === undefined ? '' : `:${p.substep}`} since ${p.startedAt}`)
          .join(', ');
    if (child.state !== 'answered' || child.heap === null) {
      lines.push(
        `heap chores ${child.group} [${child.mode}${teamTag}${pidTag}]: unavailable (${child.why ?? 'no answer'}) | active: ${phasesText}`,
      );
      continue;
    }
    const h = child.heap;
    lines.push(
      `heap chores ${child.group} [${child.mode}${teamTag}${pidTag}]: heap=${mb(h.heapSizeBytes)} cap=${mb(h.heapCapacityBytes)} ${formatExtraBreakdown(h)} rss=${mb(h.rssBytes)} objects=${String(h.objectCount)} | active: ${phasesText}`,
    );
    lines.push(`  top ${String(h.topTypes.length)} types: ${formatTopTypes(h.topTypes)}`);
    if (child.phaseGrowth !== undefined && child.phaseGrowth.length > 0) {
      lines.push(`  top ${String(child.phaseGrowth.length)} phase growth: ${formatPhaseGrowth(child.phaseGrowth)}`);
    }
  }
  return lines;
}
