#!/usr/bin/env bun
// Pre-release memory gate: realistic-volume daemon + chores memory soak.
//
// Runs ONLY on the check server (via `team check remote memory-gate` or directly there);
// never on a developer workstation.
//
// Isolation design (avoids measuring fixture-prep allocations inside the tested processes):
//   1. `--prepare <workdir>` runs in its own short-lived child process, constructs the entire
//      synthetic world on disk (12 roots, 96 seats, ~50 bus segments / ~100 MB with index files,
//      9 MB presence log, ~26k retired fallback proofs on root 1), writes `manifest.json`, and exits.
//   2. `--serve-daemon <manifest>` runs in a fresh OS process with HOME=<workdir>/home, starts
//      the real `startMachineDaemon` (hosting all 12 routes, real `chores` child in shared mode,
//      real `mailbox` child, presence, watch, send, bus, and alarm streams), and serves until SIGTERM.
//   3. The supervisor (this script) drives realistic traffic from OUTSIDE the measured processes
//      (30s presence ticks, sends/bus appends/drops, alarm frames, spool watch & observe events),
//      polls RSS peaks every 1s (plus kernel VmHWM high-water mark so mid-pass peaks are never
//      missed), and emits per-process RSS/heap CSV samples every 30s.
//
// Memory budgets (RSS, including per-pass peak):
//   - daemon:      250 MB RSS — source: 2026-12-16 daemon measurements at 12 roots / ~96 seats.
//   - chores:      200 MB RSS — source: owner's 200 MB target for chores (2026-12-15).
//   - other child: 100 MB RSS — source: 2026-12-16 child measurements (mailbox, reminders, etc.).
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { queueAlarm } from '../src/alarms/outbox.ts';
import { readAlarmFrames, writeAlarmFrame } from '../src/alarms/protocol.ts';
import { appendEvent, eventLogPath } from '../src/bus/log.ts';
import { indexPathOf } from '../src/bus/seal.ts';
import { startAlarmStreams } from '../src/daemon/alarm-stream.ts';
import { probeDaemonHealth } from '../src/daemon/health.ts';
import { appendDaemonLog, startMachineDaemon } from '../src/daemon/host.ts';
import { spawnMailboxChild } from '../src/daemon/mailbox/spawn.ts';
import { daemonSocketPath, machineConfigDir } from '../src/daemon/paths.ts';
import { readDaemonState } from '../src/daemon/state.ts';
import {
  PRESENCE_FORMAT,
  PRESENCE_STATE_OF,
  presenceId,
  type PresenceEvent,
  type PresenceLogLine,
  type PresenceReading,
} from '../src/daemon/presence/contract.ts';
import { presencePaths, stagePresenceRecord } from '../src/daemon/presence/spool.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { STATE_FILE, writeAtomic } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { storePath } from '../src/store/store.ts';

type ProcessRole = 'daemon' | 'chores' | 'other';

/** Cited RSS memory budgets in MiB (1 MiB = 1024 KiB). */
const BUDGET_MB: Readonly<Record<ProcessRole, number>> = {
  // Source: 2026-12-16 daemon measurements across 12 roots / ~96 seats.
  daemon: 250,
  // Source: owner's 200 MB target for chores (2026-12-15).
  chores: 200,
  // Source: 2026-12-16 child measurements (mailbox, reminders, auxiliary children).
  other: 100,
};

const DEFAULTS = {
  durationS: 1200, // 20 minutes
  sampleS: 30, // 30-second sampling & traffic cadence
  peakPollMs: 1000, // 1-second peak capture alongside kernel VmHWM
  roots: 12,
  seatsPerRoot: 8, // 12 * 8 = 96 seats
  heavySegments: 50, // ~50 segments totalling ~100 MB on the primary root
  heavySegmentBytes: 2 * 1024 * 1024, // 2 MB per segment -> ~100 MB across 50 segments
  lightSegments: 4, // 4 segments (~8 MB) on each remaining root
  presenceMb: 9, // 9 MB presence log on the primary root
  fallbackProofs: 26_000, // ~26k retired fallback proof files (13k markers + 13k attempt ledgers) on root 1
} as const;

type RootManifest = {
  index: number;
  name: string;
  project: string;
  session: string;
  root: string;
  store: string;
  seats: Array<{ name: string; pane: string; binding: string }>;
  lastSeq: number;
};

type FixtureManifest = {
  workdir: string;
  home: string;
  tmp: string;
  entity: string;
  roots: RootManifest[];
  stats: {
    totalRoots: number;
    totalSeats: number;
    primarySegments: number;
    primaryBusBytes: number;
    presenceLogBytes: number;
    fallbackProofFiles: number;
  };
};

type GateConfig = {
  durationS: number;
  sampleS: number;
  peakPollMs: number;
  roots: number;
  seatsPerRoot: number;
  heavySegments: number;
  lightSegments: number;
  presenceMb: number;
  fallbackProofs: number;
  csvOut: string | null;
  keepWorkdir: boolean;
};

function parsePositiveInt(flag: string, value: string | undefined): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return n;
}

function parseGateConfig(argv: readonly string[]): GateConfig {
  const cfg: GateConfig = {
    durationS: DEFAULTS.durationS,
    sampleS: DEFAULTS.sampleS,
    peakPollMs: DEFAULTS.peakPollMs,
    roots: DEFAULTS.roots,
    seatsPerRoot: DEFAULTS.seatsPerRoot,
    heavySegments: DEFAULTS.heavySegments,
    lightSegments: DEFAULTS.lightSegments,
    presenceMb: DEFAULTS.presenceMb,
    fallbackProofs: DEFAULTS.fallbackProofs,
    csvOut: null,
    keepWorkdir: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--duration-s') cfg.durationS = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--sample-s') cfg.sampleS = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--peak-poll-ms') cfg.peakPollMs = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--roots') cfg.roots = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--seats-per-root') cfg.seatsPerRoot = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--segments') cfg.heavySegments = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--light-segments') cfg.lightSegments = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--presence-mb') cfg.presenceMb = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--fallback-proofs') cfg.fallbackProofs = parsePositiveInt(arg, argv[++i]);
    else if (arg === '--csv-out') {
      const next = argv[++i];
      if (!next) throw new Error('--csv-out requires a file path');
      cfg.csvOut = next;
    } else if (arg === '--keep-workdir') {
      cfg.keepWorkdir = true;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        'Usage: bun scripts/memory-gate.ts [--duration-s 1200] [--sample-s 30] [--roots 12] [--seats-per-root 8]\n'
        + '                                  [--segments 50] [--presence-mb 9] [--fallback-proofs 26000] [--csv-out <path>]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return cfg;
}

function teamYamlFor(entity: string, project: string, session: string, seats: ReadonlyArray<{ name: string }>): string {
  const lead = seats[0]!.name;
  const rows = seats.map((seat, idx) => [
    `  - role: ${idx === 0 ? 'coordinator' : 'builder'}`,
    `    name: ${seat.name}`,
    `    cli: claude-code`,
    `    vendor: anthropic`,
    `    model: Claude Sonnet`,
    `    version: "5.5"`,
    `    launch: claude`,
    ...(idx === 0 ? ['    leads: true'] : []),
  ].join('\n'));
  return [
    'format: 1',
    `entity: ${entity}`,
    `project: ${project}`,
    `session: ${session}`,
    `coordinator: ${lead}`,
    `operator: ${lead}`,
    'workspace:',
    '  mode: shared',
    'seats:',
    ...rows,
    '',
  ].join('\n');
}

function writeChunked(path: string, writer: (emit: (chunk: string) => void) => void): number {
  const fd = openSync(path, 'w', 0o600);
  let total = 0;
  let buf = '';
  const flush = (): void => {
    if (buf.length === 0) return;
    const bytes = Buffer.from(buf, 'utf8');
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    total += bytes.length;
    buf = '';
  };
  try {
    writer((chunk) => {
      buf += chunk;
      if (buf.length >= 256 * 1024) flush();
    });
    flush();
  } finally {
    closeSync(fd);
  }
  return total;
}

/** Writes `segmentCount` bus segments (~2 MB each) with companion `.index.jsonl` files for sealed segments. */
function buildBusSegments(input: {
  livePath: string;
  session: string;
  seats: ReadonlyArray<{ name: string }>;
  segmentCount: number;
  bytesPerSegment: number;
  baseTsMs: number;
}): { lastSeq: number; totalBytes: number } {
  const { livePath, session, seats, segmentCount, bytesPerSegment, baseTsMs } = input;
  // Ordered oldest -> newest: events.jsonl.(N-1) ... events.jsonl.1, events.jsonl
  const padReason = 'r'.repeat(180);
  let seq = 0;
  let totalBytes = 0;

  for (let idx = 0; idx < segmentCount; idx++) {
    const sealedSlot = segmentCount - 1 - idx; // 0 means live segment
    const segPath = sealedSlot === 0 ? livePath : `${livePath}.${String(sealedSlot)}`;
    const idxPath = sealedSlot === 0 ? null : indexPathOf(segPath);
    const segFd = openSync(segPath, 'w', 0o600);
    const idxFd = idxPath !== null ? openSync(idxPath, 'w', 0o600) : null;
    let segOffset = 0;
    let segBuf = '';
    let idxBuf = '';

    const flushSeg = (): void => {
      if (segBuf.length > 0) {
        const b = Buffer.from(segBuf, 'utf8');
        let w = 0;
        while (w < b.length) w += writeSync(segFd, b, w, b.length - w);
        segBuf = '';
      }
      if (idxFd !== null && idxBuf.length > 0) {
        const b = Buffer.from(idxBuf, 'utf8');
        let w = 0;
        while (w < b.length) w += writeSync(idxFd, b, w, b.length - w);
        idxBuf = '';
      }
    };

    try {
      while (segOffset < bytesPerSegment) {
        seq += 1;
        const seat = seats[seq % seats.length]!.name;
        const ts = new Date(baseTsMs + seq * 1000).toISOString();
        const kind = seq % 5 === 0 ? 'message.arrived' : 'seat.working';
        const recordId = `mg-${session}-${String(seq)}`;
        const line = `${JSON.stringify({
          payload: {
            v: 1,
            seq,
            ts,
            kind,
            session,
            record_id: recordId,
            seat,
            reason: padReason,
          },
          signature: '',
        })}\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        segBuf += line;
        if (idxFd !== null) {
          idxBuf += `${JSON.stringify({
            seq,
            offset: segOffset,
            kind,
            record_id: recordId,
            session,
            seat,
            ts,
          })}\n`;
        }
        segOffset += lineBytes;
        if (segBuf.length >= 256 * 1024) flushSeg();
      }
      flushSeg();
      totalBytes += segOffset;
    } finally {
      closeSync(segFd);
      if (idxFd !== null) closeSync(idxFd);
    }
  }

  return { lastSeq: seq, totalBytes };
}

/** Writes ~`targetMb` MiB of valid presence log lines plus `current.json` and spool dirs on a root. */
function buildPresenceLogs(input: {
  stateDir: string;
  session: string;
  seats: ReadonlyArray<{ name: string; binding: string }>;
  targetBytes: number;
  baseTsMs: number;
}): number {
  const { stateDir, session, seats, targetBytes, baseTsMs } = input;
  const perSeatTarget = Math.max(0, Math.floor(targetBytes / seats.length));
  const events: readonly PresenceEvent[] = ['turn-start', 'turn-end', 'human-wait'];
  let totalBytes = 0;

  for (let sIdx = 0; sIdx < seats.length; sIdx++) {
    const seat = seats[sIdx]!;
    const paths = presencePaths(stateDir, session, seat.name);
    if (paths === null) throw new Error(`invalid presence path for ${session}/${seat.name}`);
    mkdirSync(paths.spool, { recursive: true, mode: 0o700 });

    if (perSeatTarget > 0) {
      let seq = 0;
      let lastLine: PresenceLogLine | null = null;
      const written = writeChunked(paths.log, (emit) => {
        let bytes = 0;
        while (bytes < perSeatTarget) {
          seq += 1;
          const ev = events[seq % events.length]!;
          const ts = new Date(baseTsMs + (sIdx * 10_000 + seq) * 1000).toISOString();
          const id = presenceId(ts);
          if (id === null) throw new Error(`invalid presence timestamp: ${ts}`);
          const line: PresenceLogLine = {
            v: PRESENCE_FORMAT,
            id,
            ts,
            session,
            seat: seat.name,
            binding: seat.binding,
            source: 'runtime-hook',
            event: ev,
            raw: `hook-${ev}-${'p'.repeat(48)}`,
            seq,
            observedAt: ts,
            state: PRESENCE_STATE_OF[ev],
            applied: true,
          };
          const serialized = `${JSON.stringify(line)}\n`;
          emit(serialized);
          bytes += Buffer.byteLength(serialized, 'utf8');
          lastLine = line;
        }
      });
      totalBytes += written;
      if (lastLine !== null) {
        const finalLine = lastLine as PresenceLogLine;
        const reading: PresenceReading = {
          v: PRESENCE_FORMAT,
          seq: finalLine.seq,
          id: finalLine.id,
          state: finalLine.state,
          source: finalLine.source,
          event: finalLine.event,
          raw: finalLine.raw,
          binding: finalLine.binding,
          since: finalLine.ts,
          observedAt: finalLine.observedAt,
        };
        writeAtomic(paths.current, `${JSON.stringify(reading)}\n`);
      }
    }

    // Seed one valid staged spool file so the ingester & spool watcher engage immediately.
    const staged = stagePresenceRecord(stateDir, {
      session,
      seat: seat.name,
      binding: seat.binding,
      source: 'runtime-hook',
      event: 'turn-end',
      raw: 'gate-seed',
      ts: new Date().toISOString(),
    });
    if (staged.kind !== 'staged') {
      throw new Error(`failed to seed presence spool for ${session}/${seat.name}: ${staged.why}`);
    }
  }
  return totalBytes;
}

/** Creates ~`totalProofFiles` retired fallback proof files (markers + attempt ledgers) on one root. */
function buildFallbackProofs(store: string, totalProofFiles: number): number {
  const archiveDir = join(store, 'fallback-archive');
  const markersDir = join(archiveDir, 'markers');
  const attemptsDir = join(archiveDir, 'attempts');
  const packsDir = join(archiveDir, 'packs');
  const locksDir = join(store, 'locks');
  for (const dir of [locksDir, archiveDir, markersDir, attemptsDir, packsDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const episodes = Math.max(1, Math.floor(totalProofFiles / 2));
  const archivedAt = new Date(Date.now() - 3600_000).toISOString();
  let created = 0;

  for (let i = 0; i < episodes; i++) {
    const hash = createHash('sha256').update(`mg-fallback-episode-${String(i)}`).digest('hex').slice(0, 16);
    const markerBody = JSON.stringify({
      format: 1,
      key: hash,
      status: 'delivered',
      archivedAt,
      attempts: 1,
    }) + '\n';
    const attemptsBody = JSON.stringify({
      at: archivedAt,
      route: 'socket',
      outcome: 'delivered',
      key: hash,
    }) + '\n';
    writeFileSync(join(markersDir, `${hash}.json`), markerBody, { mode: 0o600 });
    writeFileSync(join(attemptsDir, `fallback-attempts-${hash}.jsonl`), attemptsBody, { mode: 0o600 });
    created += 2;
  }
  return created;
}

/** Sub-mode 1: builds the entire synthetic fixture in an isolated process and exits. */
function runPrepare(workdir: string, cfg: GateConfig): void {
  const home = join(workdir, 'home');
  const tmp = join(workdir, 'tmp');
  const entity = 'acme';
  mkdirSync(machineConfigDir(home), { recursive: true, mode: 0o700 });
  mkdirSync(tmp, { recursive: true, mode: 0o700 });

  // Mint machine message key once inside fixture home.
  messageKeyOf(home);

  // Set entity policy: `daemon.chores: shared` so ONE chores child serves all 12 roots
  // (exercises the exact 200 MB chores budget across the full 12-root / 96-seat workload),
  // and `event-segment-mb: 2` matching the ~50 x 2 MB segment layout.
  const policyChores = writePolicySet(
    home,
    { level: 'entity', target: entity, name: 'daemon.chores', value: 'shared' },
    { now: new Date() },
  );
  if (!policyChores.ok) throw new Error(`failed to set daemon.chores policy: ${policyChores.why}`);

  const policySeg = writePolicySet(
    home,
    { level: 'entity', target: entity, name: 'event-segment-mb', value: 2 },
    { now: new Date() },
  );
  if (!policySeg.ok) throw new Error(`failed to set event-segment-mb policy: ${policySeg.why}`);

  const roots: RootManifest[] = [];
  const baseTsMs = Date.now() - 24 * 3600_000;
  let primaryBusBytes = 0;
  let presenceLogBytes = 0;
  let fallbackProofFiles = 0;

  for (let r = 1; r <= cfg.roots; r++) {
    const tag = String(r).padStart(2, '0');
    const name = `r${tag}`;
    const project = `acme-${name}`;
    const session = `s${tag}`;
    const root = join(workdir, name);
    const stateDir = join(root, '.agents');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q'], { cwd: root });

    const seats = Array.from({ length: cfg.seatsPerRoot }, (_, idx) => {
      const seatNum = String(idx + 1).padStart(2, '0');
      const seatName = idx === 0 ? `lead-${tag}` : `seat-${tag}-${seatNum}`;
      const binding = `prs_${createHash('sha256').update(`${session}:${seatName}`).digest('hex').slice(0, 12)}`;
      return { name: seatName, pane: `p-${tag}-${seatNum}`, binding };
    });

    const yaml = teamYamlFor(entity, project, session, seats);
    const validated = validateTeamFile(yaml);
    if (!validated.ok) throw new Error(`invalid team yaml for ${name}: ${JSON.stringify(validated.errors)}`);
    writeFileSync(join(stateDir, 'team.yaml'), yaml, { mode: 0o600 });

    const seatsState: Record<string, { id: string; stage: 'ready'; pane: string; presence_binding: string; last_active: string }> = {};
    const nowIso = new Date().toISOString();
    for (const seat of seats) {
      const seatId = `seat_${createHash('sha256').update(`${session}:${seat.name}:id`).digest('hex').slice(0, 12)}`;
      seatsState[seat.name] = { id: seatId, stage: 'ready', pane: seat.pane, presence_binding: seat.binding, last_active: nowIso };
    }
    writeAtomic(
      join(stateDir, STATE_FILE),
      JSON.stringify({ format: 1, sessions: { [session]: { seats: seatsState, worktrees: {} } } }),
    );

    upsertTeam(home, teamIdOf(root), {
      project,
      entity,
      session,
      root,
      roster: seats.map((seat, idx) => ({
        agent: `agt_${createHash('sha256').update(`${project}:${seat.name}`).digest('hex').slice(0, 12)}`,
        seat: seat.name,
        role: idx === 0 ? 'coordinator' : 'builder',
        ...(idx === 0 ? { leads: true } : {}),
      })),
      lifecycle: 'running',
    });

    const store = storePath(project, root, home);
    mkdirSync(store, { recursive: true, mode: 0o700 });
    const liveLog = eventLogPath(project, root, home);
    const segCount = r === 1 ? cfg.heavySegments : cfg.lightSegments;
    const built = buildBusSegments({
      livePath: liveLog,
      session,
      seats,
      segmentCount: segCount,
      bytesPerSegment: DEFAULTS.heavySegmentBytes,
      baseTsMs,
    });
    if (r === 1) primaryBusBytes = built.totalBytes;

    const presenceTarget = r === 1 ? cfg.presenceMb * 1024 * 1024 : 0;
    const pBytes = buildPresenceLogs({
      stateDir,
      session,
      seats,
      targetBytes: presenceTarget,
      baseTsMs,
    });
    if (r === 1) presenceLogBytes = pBytes;

    if (r === 1 && cfg.fallbackProofs > 0) {
      fallbackProofFiles = buildFallbackProofs(store, cfg.fallbackProofs);
    }

    roots.push({
      index: r,
      name,
      project,
      session,
      root,
      store,
      seats,
      lastSeq: built.lastSeq,
    });
  }

  const manifest: FixtureManifest = {
    workdir,
    home,
    tmp,
    entity,
    roots,
    stats: {
      totalRoots: roots.length,
      totalSeats: roots.reduce((sum, r) => sum + r.seats.length, 0),
      primarySegments: cfg.heavySegments,
      primaryBusBytes,
      presenceLogBytes,
      fallbackProofFiles,
    },
  };
  writeFileSync(join(workdir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  process.stdout.write(`PREPARED ${JSON.stringify(manifest.stats)}\n`);
}

/** Sub-mode 2: runs ONLY the real daemon + chores/mailbox children in a fresh OS process. */
async function runServeDaemon(manifestPath: string): Promise<void> {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as FixtureManifest;
  const home = manifest.home;
  const roots = manifest.roots.map((r) => r.root);

  let alarmStreams: ReturnType<typeof startAlarmStreams> | null = null;
  let fatalWhy: string | null = null;
  let stopWait: (() => void) | null = null;

  const started = await startMachineDaemon({
    home,
    roots,
    tempDir: manifest.tmp,
    startedBy: 'memory-gate',
    version: 'memory-gate',
    presenceHosting: true,
    watchHosting: true,
    choresHosting: true,
    mailboxHosting: true,
    mailboxFactory: spawnMailboxChild,
    restoreSweep: false,
    selfRestart: false,
    alarmStreams: () => alarmStreams?.status() ?? { sources: [], configurationError: null },
    onFatal: (why) => {
      fatalWhy = why;
      stopWait?.();
    },
  });

  if (started.kind !== 'serving') {
    process.stderr.write(`memory-gate daemon failed to start: ${JSON.stringify(started)}\n`);
    process.exit(2);
  }

  alarmStreams = startAlarmStreams({
    home,
    log: (line) => appendDaemonLog(home, line, new Date()),
  });

  process.stdout.write(`READY ${String(process.pid)}\n`);

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    stopWait = finish;
    process.on('SIGTERM', finish);
    process.on('SIGINT', finish);
  });

  await alarmStreams.stop();
  await started.daemon.close();
  if (fatalWhy !== null) {
    process.stderr.write(`memory-gate daemon fatal: ${fatalWhy}\n`);
    process.exit(1);
  }
}

export type ProcMemSample = {
  pid: number;
  role: ProcessRole;
  rssKb: number;
  hwmKb: number;
  heapKb: number;
};

/** Classifies a sampled descendant PID strictly from the daemon PID and daemon-recorded chores PIDs. */
export function classifyRole(pid: number, daemonPid: number, choresPids: ReadonlySet<number>): ProcessRole {
  if (pid === daemonPid) return 'daemon';
  if (choresPids.has(pid)) return 'chores';
  return 'other';
}

/** Reads the chores child PIDs that our synthetic daemon itself recorded in its state file. */
export function readRecordedChoresPids(home: string): Set<number> {
  const pids = new Set<number>();
  const state = readDaemonState(home);
  if (state.kind !== 'ok') return pids;
  for (const root of state.state.roots) {
    const pid = root.chores?.pid;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return pids;
}

function parseProcStatusKb(statusText: string, field: string): number {
  const re = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, 'm');
  const m = re.exec(statusText);
  return m?.[1] ? Number(m[1]) : 0;
}

/** Walks only descendants of `rootPid` via `/proc/<pid>/task/<tid>/children` (never scans `/proc` or command lines). */
function listDescendantPidsProc(rootPid: number): number[] {
  const tree: number[] = [];
  const queue: number[] = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (!existsSync(`/proc/${String(pid)}/status`)) continue;
    tree.push(pid);
    let tids: string[];
    try {
      tids = readdirSync(`/proc/${String(pid)}/task`);
    } catch {
      continue;
    }
    for (const tid of tids) {
      if (!/^\d+$/.test(tid)) continue;
      try {
        const text = readFileSync(`/proc/${String(pid)}/task/${tid}/children`, 'utf8').trim();
        if (!text) continue;
        for (const token of text.split(/\s+/)) {
          if (!/^\d+$/.test(token)) continue;
          const childPid = Number(token);
          if (childPid > 0 && !seen.has(childPid)) queue.push(childPid);
        }
      } catch {
        // Task or process exited mid-walk.
      }
    }
  }
  return tree;
}

/** Portable descendant walk using numeric child PIDs only (`pgrep -P`) — never reads process arguments or environments. */
function listDescendantPidsPortable(rootPid: number): number[] {
  const tree: number[] = [];
  const queue: number[] = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    tree.push(pid);
    const res = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (res.status !== 0 || !res.stdout) continue;
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!/^\d+$/.test(trimmed)) continue;
      const childPid = Number(trimmed);
      if (childPid > 0 && !seen.has(childPid)) queue.push(childPid);
    }
  }
  return tree;
}

/**
 * Samples only `daemonPid` and its live descendants using numeric PIDs, RSS/VmHWM status fields,
 * and daemon-recorded chores child PIDs. Never reads process command lines, arguments, or environments.
 */
export function sampleProcessTree(
  daemonPid: number,
  choresPids: ReadonlySet<number>,
): ProcMemSample[] {
  const useProc = existsSync('/proc/self/status');
  if (useProc) {
    const tree = listDescendantPidsProc(daemonPid);
    const samples: ProcMemSample[] = [];
    for (const pid of tree) {
      try {
        const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
        const rssKb = parseProcStatusKb(status, 'VmRSS');
        const hwmKb = Math.max(rssKb, parseProcStatusKb(status, 'VmHWM'));
        const rssAnon = parseProcStatusKb(status, 'RssAnon');
        const vmData = parseProcStatusKb(status, 'VmData');
        const heapKb = rssAnon > 0 ? rssAnon : vmData;
        const role = classifyRole(pid, daemonPid, choresPids);
        samples.push({ pid, role, rssKb, hwmKb, heapKb });
      } catch {
        // Process exited between walk and status read.
      }
    }
    return samples;
  }

  // Portable fallback: numeric PIDs and RSS only (no process args/command/environment).
  const tree = listDescendantPidsPortable(daemonPid);
  if (tree.length === 0) return [];
  const ps = spawnSync('ps', ['-o', 'pid=,rss=', '-p', tree.join(',')], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (ps.status !== 0 || !ps.stdout) return [];
  const samples: ProcMemSample[] = [];
  for (const line of ps.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const rssKb = Number(m[2]);
    samples.push({
      pid,
      role: classifyRole(pid, daemonPid, choresPids),
      rssKb,
      hwmKb: rssKb,
      heapKb: 0,
    });
  }
  return samples;
}

/** Realistic traffic tick executed from the external supervisor process every 30 s. */
async function driveTrafficTick(manifest: FixtureManifest, tick: number): Promise<void> {
  const nowIso = new Date().toISOString();
  const events: readonly PresenceEvent[] = ['turn-start', 'turn-end', 'human-wait'];
  const ev = events[tick % events.length]!;

  // 1. Presence ticks + spool watch across all 12 roots (rotate 2 seats per root per 30s tick).
  for (const r of manifest.roots) {
    const stateDir = join(r.root, '.agents');
    for (let offset = 0; offset < 2; offset++) {
      const seat = r.seats[(tick + offset) % r.seats.length]!;
      stagePresenceRecord(stateDir, {
        session: r.session,
        seat: seat.name,
        binding: seat.binding,
        source: 'runtime-hook',
        event: ev,
        raw: `tick-${String(tick)}`,
        ts: nowIso,
      });
    }
  }

  // 2. Sends: append bus events + write synthetic drop records across rotating roots.
  for (let k = 0; k < 4; k++) {
    const r = manifest.roots[(tick + k) % manifest.roots.length]!;
    const fromSeat = r.seats[0]!.name;
    const toSeat = r.seats[(tick % (r.seats.length - 1)) + 1]!.name;
    const recordId = `mg-live-${r.session}-${String(tick)}-${String(k)}`;
    appendEvent(
      r.project,
      r.root,
      manifest.home,
      {
        ts: nowIso,
        kind: 'message.arrived',
        session: r.session,
        record_id: recordId,
        from: fromSeat,
        to: toSeat,
        seat: toSeat,
      },
      { retain: false },
    );
    const dropDir = join(r.root, '.agents', 'send-drops', r.session, toSeat);
    mkdirSync(dropDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dropDir, `${recordId}.json`),
      `${JSON.stringify({ id: recordId, from: fromSeat, to: toSeat, at: nowIso, body: `tick ${String(tick)}` })}\n`,
      { mode: 0o600 },
    );
  }

  // 3. Alarm frames: queue one signed alarm into the machine alarm outbox and exercise framing.
  const alarmRoot = manifest.roots[tick % manifest.roots.length]!;
  queueAlarm(manifest.home, {
    id: `mg-alarm-${String(tick)}`,
    entity: manifest.entity,
    project: alarmRoot.project,
    seat: alarmRoot.seats[1]!.name,
    session: alarmRoot.session,
    text: `synthetic alarm frame at tick ${String(tick)}`,
    at: nowIso,
    machine: 'check-server',
  });
  const alarmStream = new PassThrough();
  const readingFrames = readAlarmFrames(alarmStream, async () => { /* frame parsed and released */ });
  writeAlarmFrame(alarmStream, {
    v: 1,
    type: 'alarm',
    id: `mg-alarm-${String(tick)}`,
    entity: manifest.entity,
    project: alarmRoot.project,
    seat: alarmRoot.seats[1]!.name,
    at: nowIso,
  });
  alarmStream.end();
  await readingFrames.catch(() => null);

  // 4. Observe events: update team.state.json on one rotating root so boot/state watchers fire.
  const obsRoot = manifest.roots[tick % manifest.roots.length]!;
  const statePath = join(obsRoot.root, '.agents', STATE_FILE);
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as {
      format: 1;
      sessions: Record<string, { seats: Record<string, { pane: string; presence_binding: string; last_active?: string }>; worktrees: Record<string, unknown> }>;
    };
    const seat = obsRoot.seats[tick % obsRoot.seats.length]!;
    const rec = raw.sessions[obsRoot.session]?.seats[seat.name];
    if (rec) {
      rec.last_active = nowIso;
      writeAtomic(statePath, JSON.stringify(raw));
    }
  } catch {
    // Ignore transient read overlap with daemon.
  }

  // 5. Daemon health probe over daemon.sock (verifies socket responsiveness under load).
  await probeDaemonHealth(manifest.home, { timeoutMs: 2_000 }).catch(() => null);
}

function kbToMb(kb: number): string {
  return (kb / 1024).toFixed(1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDaemonReady(child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`daemon did not become ready within ${String(timeoutMs)}ms (stderr: ${stderrBuf.trim()})`));
    }, timeoutMs);

    const onStdout = (chunk: Buffer): void => {
      stdoutBuf += chunk.toString('utf8');
      const m = /^READY\s+(\d+)\s*$/m.exec(stdoutBuf);
      if (m?.[1] && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    };
    const onStderr = (chunk: Buffer): void => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4000);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`daemon exited before ready (code=${String(code)}, signal=${String(signal)}, stderr=${stderrBuf.trim()})`));
    };

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
  });
}

async function runGate(cfg: GateConfig): Promise<number> {
  const workdir = realpathSync(mkdtempSync(join(tmpdir(), 'mg-')));
  const scriptPath = process.argv[1]!;
  let daemonChild: ChildProcess | null = null;

  try {
    // Phase 1: build synthetic fixture in a SEPARATE process that exits before measurement.
    const prepArgs = [
      scriptPath,
      '--prepare', workdir,
      '--roots', String(cfg.roots),
      '--seats-per-root', String(cfg.seatsPerRoot),
      '--segments', String(cfg.heavySegments),
      '--light-segments', String(cfg.lightSegments),
      '--presence-mb', String(cfg.presenceMb),
      '--fallback-proofs', String(cfg.fallbackProofs),
    ];
    const prep = spawnSync(process.execPath, prepArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: join(workdir, 'home'), TMPDIR: join(workdir, 'tmp') },
    });
    if (prep.status !== 0) {
      throw new Error(`fixture preparation failed (exit ${String(prep.status)}): ${prep.stderr || prep.stdout}`);
    }
    const manifestPath = join(workdir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as FixtureManifest;

    // Phase 2: start the real daemon + chores/mailbox children in fresh processes.
    daemonChild = spawn(process.execPath, [scriptPath, '--serve-daemon', manifestPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: manifest.home,
        TMPDIR: manifest.tmp,
      },
    });
    let stopping = false;
    let daemonExitedEarly: string | null = null;
    daemonChild.once('exit', (code, signal) => {
      if (!stopping) {
        daemonExitedEarly = `code=${String(code)} signal=${String(signal)}`;
      }
    });

    const daemonPid = await waitForDaemonReady(daemonChild, 60_000);
    // Confirm daemon.sock is bound before starting the soak clock.
    if (!existsSync(daemonSocketPath(manifest.home))) {
      throw new Error('daemon reported READY but daemon.sock does not exist');
    }

    const csvLines: string[] = ['elapsed_s,pid,role,budget_mb,rss_mb,peak_rss_mb,hwm_rss_mb,heap_mb,status'];
    const allTimePeakKbByRole: Record<ProcessRole, number> = { daemon: 0, chores: 0, other: 0 };
    const allTimePeakKbByPid = new Map<number, { role: ProcessRole; peakKb: number; hwmKb: number }>();
    const windowPeakKbByPid = new Map<number, number>();
    const knownChoresPids = new Set<number>();
    let sawChoresChild = false;
    let totalSamples = 0;

    const recordPoll = (): ProcMemSample[] => {
      for (const pid of readRecordedChoresPids(manifest.home)) {
        knownChoresPids.add(pid);
      }
      const live = sampleProcessTree(daemonPid, knownChoresPids);
      for (const s of live) {
        if (s.role === 'chores') sawChoresChild = true;
        const winPrev = windowPeakKbByPid.get(s.pid) ?? 0;
        const winPeak = Math.max(winPrev, s.rssKb);
        windowPeakKbByPid.set(s.pid, winPeak);

        const prev = allTimePeakKbByPid.get(s.pid);
        const role = prev?.role === 'chores' ? 'chores' : s.role;
        const peakKb = Math.max(prev?.peakKb ?? 0, winPeak, s.hwmKb, s.rssKb);
        const hwmKb = Math.max(prev?.hwmKb ?? 0, s.hwmKb);
        allTimePeakKbByPid.set(s.pid, { role, peakKb, hwmKb });
      }
      allTimePeakKbByRole.daemon = 0;
      allTimePeakKbByRole.chores = 0;
      allTimePeakKbByRole.other = 0;
      for (const entry of allTimePeakKbByPid.values()) {
        if (entry.peakKb > allTimePeakKbByRole[entry.role]) {
          allTimePeakKbByRole[entry.role] = entry.peakKb;
        }
      }
      return live;
    };

    const emitCsvAt = (elapsedS: number, live: ProcMemSample[]): void => {
      for (const s of live) {
        const budgetMb = BUDGET_MB[s.role];
        const budgetKb = budgetMb * 1024;
        const winPeakKb = Math.max(windowPeakKbByPid.get(s.pid) ?? 0, s.rssKb);
        const effectivePeakKb = Math.max(winPeakKb, s.hwmKb);
        const status = effectivePeakKb <= budgetKb ? 'OK' : 'OVER';
        csvLines.push(
          [
            String(elapsedS),
            String(s.pid),
            s.role,
            String(budgetMb),
            kbToMb(s.rssKb),
            kbToMb(winPeakKb),
            kbToMb(s.hwmKb),
            kbToMb(s.heapKb),
            status,
          ].join(','),
        );
        totalSamples += 1;
      }
      windowPeakKbByPid.clear();
    };

    // Baseline sample at t=0 + initial traffic tick.
    const startedAtMs = Date.now();
    let lastEmittedElapsedS = -1;
    await driveTrafficTick(manifest, 0);
    emitCsvAt(0, recordPoll());
    lastEmittedElapsedS = 0;

    let tick = 0;
    let nextSampleMs = startedAtMs + cfg.sampleS * 1000;
    const endAtMs = startedAtMs + cfg.durationS * 1000;

    while (Date.now() < endAtMs && daemonExitedEarly === null) {
      const sleepMs = Math.min(cfg.peakPollMs, Math.max(50, nextSampleMs - Date.now()), Math.max(50, endAtMs - Date.now()));
      await sleep(sleepMs);
      const live = recordPoll();
      const nowMs = Date.now();
      if (nowMs >= nextSampleMs || nowMs >= endAtMs) {
        tick += 1;
        await driveTrafficTick(manifest, tick);
        const afterTraffic = recordPoll();
        const elapsedS = Math.round((Date.now() - startedAtMs) / 1000);
        emitCsvAt(elapsedS, afterTraffic.length > 0 ? afterTraffic : live);
        lastEmittedElapsedS = elapsedS;
        nextSampleMs += cfg.sampleS * 1000;
      }
    }

    // Final sample before teardown if the loop ended between sample ticks.
    const finalElapsedS = Math.round((Date.now() - startedAtMs) / 1000);
    const finalLive = recordPoll();
    if (finalLive.length > 0 && finalElapsedS > lastEmittedElapsedS) {
      emitCsvAt(finalElapsedS, finalLive);
    }

    // Stop daemon cleanly.
    if (daemonChild && daemonExitedEarly === null) {
      stopping = true;
      daemonChild.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          daemonChild?.kill('SIGKILL');
          resolve();
        }, 10_000);
        daemonChild?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    const failures: string[] = [];
    if (daemonExitedEarly !== null) {
      failures.push(`daemon exited early (${daemonExitedEarly})`);
    }
    if (!sawChoresChild) {
      failures.push('no chores child process was observed');
    }
    for (const role of ['daemon', 'chores', 'other'] as const) {
      const peakKb = allTimePeakKbByRole[role];
      const budgetKb = BUDGET_MB[role] * 1024;
      if (peakKb > budgetKb) {
        failures.push(`${role} peak ${kbToMb(peakKb)}MB > ${String(BUDGET_MB[role])}MB budget`);
      }
    }

    const actualDurationS = Math.round((Date.now() - startedAtMs) / 1000);
    const verdict = failures.length === 0 ? 'PASS' : `FAIL (${failures.join('; ')})`;
    const verdictLine = [
      `VERDICT: ${verdict}`,
      `daemon_peak=${kbToMb(allTimePeakKbByRole.daemon)}MB/${String(BUDGET_MB.daemon)}MB`,
      `chores_peak=${kbToMb(allTimePeakKbByRole.chores)}MB/${String(BUDGET_MB.chores)}MB`,
      `other_peak=${kbToMb(allTimePeakKbByRole.other)}MB/${String(BUDGET_MB.other)}MB`,
      `roots=${String(manifest.stats.totalRoots)}`,
      `seats=${String(manifest.stats.totalSeats)}`,
      `bus_primary_mb=${(manifest.stats.primaryBusBytes / (1024 * 1024)).toFixed(1)}`,
      `presence_mb=${(manifest.stats.presenceLogBytes / (1024 * 1024)).toFixed(1)}`,
      `fallback_proofs=${String(manifest.stats.fallbackProofFiles)}`,
      `duration=${String(actualDurationS)}s`,
      `samples=${String(totalSamples)}`,
    ].join(' | ');

    const output = `${verdictLine}\n${csvLines.join('\n')}\n`;
    if (cfg.csvOut !== null) {
      writeFileSync(cfg.csvOut, `${csvLines.join('\n')}\n`, 'utf8');
    }
    process.stdout.write(output);
    return failures.length === 0 ? 0 : 1;
  } finally {
    if (daemonChild && daemonChild.exitCode === null) {
      try {
        daemonChild.kill('SIGKILL');
      } catch {
        // Ignore already-dead process.
      }
    }
    if (!cfg.keepWorkdir) {
      try {
        rmSync(workdir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const prepIdx = argv.indexOf('--prepare');
  if (prepIdx >= 0) {
    const workdir = argv[prepIdx + 1];
    if (!workdir) throw new Error('--prepare requires a workdir path');
    const rest = [...argv.slice(0, prepIdx), ...argv.slice(prepIdx + 2)];
    runPrepare(workdir, parseGateConfig(rest));
    return;
  }
  const serveIdx = argv.indexOf('--serve-daemon');
  if (serveIdx >= 0) {
    const manifestPath = argv[serveIdx + 1];
    if (!manifestPath) throw new Error('--serve-daemon requires a manifest path');
    await runServeDaemon(manifestPath);
    return;
  }

  const cfg = parseGateConfig(argv);
  const code = await runGate(cfg);
  process.exit(code);
}

const isEntrypoint = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main().catch((error: unknown) => {
    process.stderr.write(`memory-gate error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(2);
  });
}
