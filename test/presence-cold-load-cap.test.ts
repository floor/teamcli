import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PRESENCE_FORMAT,
  PRESENCE_STATE_OF,
  type PresenceEvent,
  type PresenceLogLine,
} from '../src/daemon/presence/contract.ts';
import {
  createPresenceIngester,
  PRESENCE_COLD_LOAD_MAX_CONCURRENT,
} from '../src/daemon/presence/ingest.ts';
import { presencePaths, stagePresenceRecord } from '../src/daemon/presence/spool.ts';
import { STATE_FILE } from '../src/state.ts';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writePresenceLogBytes(
  path: string,
  session: string,
  seat: string,
  binding: string,
  targetBytes: number,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const events: readonly PresenceEvent[] = ['turn-start', 'turn-end', 'human-wait'];
  const baseMs = Date.parse('2026-12-16T00:00:00.000Z');
  const fd = openSync(path, 'w', 0o600);
  let seq = 0;
  let totalBytes = 0;
  let buf = '';
  const flush = () => {
    if (!buf) return;
    const b = Buffer.from(buf, 'utf8');
    let at = 0;
    while (at < b.length) at += writeSync(fd, b, at, b.length - at);
    buf = '';
  };
  try {
    while (totalBytes < targetBytes) {
      seq += 1;
      const event = events[seq % events.length]!;
      const ts = new Date(baseMs + seq * 1000).toISOString();
      const id = `${ts}-${seq.toString(16).padStart(8, '0')}`;
      const line: PresenceLogLine = {
        v: PRESENCE_FORMAT,
        id,
        ts,
        session,
        seat,
        binding,
        source: 'runtime-hook',
        event,
        raw: `hook-${event}-${'p'.repeat(48)}`,
        seq,
        observedAt: ts,
        state: PRESENCE_STATE_OF[event],
        applied: true,
      };
      const serialized = `${JSON.stringify(line)}\n`;
      buf += serialized;
      totalBytes += Buffer.byteLength(serialized, 'utf8');
      if (buf.length >= 256 * 1024) flush();
    }
    flush();
  } finally {
    closeSync(fd);
  }
}

describe('presence cold-load concurrency cap', () => {
  test('96 uncheckpointed seats across 12 roots keep cold-start peak RSS under 250 MB', () => {
    const base = tempDir('presence-cold-cap-96-');
    const roots: Array<{ stateDir: string; session: string }> = [];
    const nowIso = '2026-12-16T12:00:00.000Z';

    // Mac-scale distribution: 12 roots x 8 seats = 96 uncheckpointed seats (264 MB total presence logs).
    for (let r = 1; r <= 12; r++) {
      const tag = String(r).padStart(2, '0');
      const session = `s${tag}`;
      const stateDir = join(base, `r${tag}`, '.agents');
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const perSeatMb = r === 1 ? 9 : r === 2 ? 6 : r <= 6 ? 3 : 1;
      const targetBytes = perSeatMb * 1024 * 1024;
      const seatsState: Record<string, { id: string; stage: 'ready'; presence_binding: string }> = {};

      for (let s = 1; s <= 8; s++) {
        const seat = `seat-${tag}-${String(s).padStart(2, '0')}`;
        const binding = `prs_${tag}00000000${String(s).padStart(2, '0')}`;
        seatsState[seat] = { id: `seat_${tag}${String(s).padStart(2, '0')}00000000`, stage: 'ready', presence_binding: binding };
        const paths = presencePaths(stateDir, session, seat)!;
        mkdirSync(paths.spool, { recursive: true, mode: 0o700 });
        writePresenceLogBytes(paths.log, session, seat, binding, targetBytes);
        const staged = stagePresenceRecord(stateDir, {
          session,
          seat,
          binding,
          source: 'runtime-hook',
          event: 'turn-end',
          raw: 'cold-seed',
          ts: nowIso,
        });
        expect(staged.kind).toBe('staged');
      }

      writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
        format: 1,
        sessions: { [session]: { seats: seatsState, worktrees: {} } },
      }));
      roots.push({ stateDir, session });
    }

    const manifestPath = join(base, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ roots, nowIso }));

    // Measure ONLY the cold-loading worker in a fresh process so fixture-prep allocations are excluded.
    const ingestModule = join(import.meta.dir, '..', 'src', 'daemon', 'presence', 'ingest.ts');
    const workerScript = `
      import { existsSync, readFileSync } from 'node:fs';
      import { createPresenceIngester } from ${JSON.stringify(ingestModule)};
      const { roots, nowIso } = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
      const ingesters = roots.map((r) => createPresenceIngester({
        stateDir: r.stateDir,
        session: r.session,
        now: () => new Date(nowIso),
      }));
      const baseRss = process.memoryUsage().rss;
      let maxSampleRss = baseRss;
      const sample = () => {
        const rss = process.memoryUsage().rss;
        if (rss > maxSampleRss) maxSampleRss = rss;
      };
      const t0 = performance.now();
      for (let round = 0; round < 600; round++) {
        const results = await Promise.all(ingesters.map((ing) => ing.step()));
        sample();
        if (results.every((r) => r.healthy && !r.pending)) break;
        await new Promise((res) => setTimeout(res, 50));
      }
      const elapsedMs = performance.now() - t0;
      sample();
      await Promise.all(ingesters.map((ing) => ing.close()));
      let hwmBytes = maxSampleRss;
      if (existsSync('/proc/self/status')) {
        const st = readFileSync('/proc/self/status', 'utf8');
        const m = /^VmHWM:\\s*(\\d+)\\s*kB/m.exec(st);
        if (m) hwmBytes = Math.max(hwmBytes, Number(m[1]) * 1024);
      }
      console.log(JSON.stringify({
        baseMb: Number((baseRss / (1024 * 1024)).toFixed(1)),
        peakMb: Number((hwmBytes / (1024 * 1024)).toFixed(1)),
        deltaMb: Number(((hwmBytes - baseRss) / (1024 * 1024)).toFixed(1)),
        samplePeakMb: Number((maxSampleRss / (1024 * 1024)).toFixed(1)),
        elapsedMs: Number(elapsedMs.toFixed(1)),
      }));
    `;
    const workerPath = join(base, 'worker.ts');
    writeFileSync(workerPath, workerScript);

    const run = spawnSync(process.execPath, [workerPath, manifestPath], {
      cwd: join(import.meta.dir, '..'),
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (run.status !== 0) {
      throw new Error(`worker exited ${String(run.status)}: ${run.stderr}`);
    }
    expect(run.status).toBe(0);
    const line = run.stdout.trim().split('\n').pop() ?? '';
    const stats = JSON.parse(line) as { baseMb: number; peakMb: number; deltaMb: number; samplePeakMb: number; elapsedMs: number };
    console.log(
      `COLD_LOAD_96_SEATS baseMb=${String(stats.baseMb)} peakMb=${String(stats.peakMb)} deltaMb=${String(stats.deltaMb)} elapsedMs=${String(stats.elapsedMs)}`,
    );
    // Source: 2026-12-16 daemon 250 MB RSS budget with ~175 MB steady daemon baseline across
    // 12 roots / 96 seats -> cold-load transient headroom must stay under 75 MB (total < 140 MB
    // in this standalone worker so the full daemon stays under 250 MB).
    expect(stats.deltaMb).toBeLessThan(75);
    expect(stats.peakMb).toBeLessThan(140);
  }, 120_000);

  test('process-wide semaphore caps concurrent multi-chunk cold loads and close cancels queued waiters', async () => {
    const base = tempDir('presence-cold-cap-unit-');
    const nowIso = '2026-12-16T12:00:00.000Z';
    const ingesters: ReturnType<typeof createPresenceIngester>[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let startedCount = 0;

    for (let r = 1; r <= 3; r++) {
      const tag = String(r).padStart(2, '0');
      const session = `s${tag}`;
      const stateDir = join(base, `r${tag}`, '.agents');
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const seatsState: Record<string, { id: string; stage: 'ready'; presence_binding: string }> = {};
      for (let s = 1; s <= 4; s++) {
        const seat = `seat-${tag}-${String(s).padStart(2, '0')}`;
        const binding = `prs_${tag}00000000${String(s).padStart(2, '0')}`;
        seatsState[seat] = { id: `seat_${tag}${String(s).padStart(2, '0')}00000000`, stage: 'ready', presence_binding: binding };
        const paths = presencePaths(stateDir, session, seat)!;
        mkdirSync(paths.spool, { recursive: true, mode: 0o700 });
        writePresenceLogBytes(paths.log, session, seat, binding, 512 * 1024);
        const staged = stagePresenceRecord(stateDir, {
          session,
          seat,
          binding,
          source: 'runtime-hook',
          event: 'turn-end',
          raw: 'cap-seed',
          ts: nowIso,
        });
        expect(staged.kind).toBe('staged');
      }
      writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
        format: 1,
        sessions: { [session]: { seats: seatsState, worktrees: {} } },
      }));
      ingesters.push(createPresenceIngester({
        stateDir,
        session,
        now: () => new Date(nowIso),
        onColdLoad: (phase) => {
          if (phase === 'start') {
            inFlight += 1;
            startedCount += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
          } else {
            inFlight -= 1;
          }
        },
      }));
    }

    for (let round = 0; round < 300; round++) {
      const results = await Promise.all(ingesters.map((ing) => ing.step()));
      if (results.every((r) => r.healthy && !r.pending)) break;
      await new Promise((res) => setTimeout(res, 15));
    }
    await Promise.all(ingesters.map((ing) => ing.close()));

    expect(startedCount).toBe(12);
    expect(inFlight).toBe(0);
    expect(maxInFlight).toBeGreaterThanOrEqual(1);
    expect(maxInFlight).toBeLessThanOrEqual(PRESENCE_COLD_LOAD_MAX_CONCURRENT);
  }, 60_000);

  test('close cancels queued cold-load waiters promptly without leaking semaphore slots', async () => {
    const base = tempDir('presence-cold-cap-close-');
    const nowIso = '2026-12-16T12:00:00.000Z';
    const session = 's01';
    const stateDir = join(base, 'r01', '.agents');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const seatsState: Record<string, { id: string; stage: 'ready'; presence_binding: string }> = {};
    for (let s = 1; s <= 8; s++) {
      const seat = `seat-01-${String(s).padStart(2, '0')}`;
      const binding = `prs_0100000000${String(s).padStart(2, '0')}`;
      seatsState[seat] = { id: `seat_01${String(s).padStart(2, '0')}00000000`, stage: 'ready', presence_binding: binding };
      const paths = presencePaths(stateDir, session, seat)!;
      mkdirSync(paths.spool, { recursive: true, mode: 0o700 });
      writePresenceLogBytes(paths.log, session, seat, binding, 2 * 1024 * 1024);
      expect(stagePresenceRecord(stateDir, {
        session,
        seat,
        binding,
        source: 'runtime-hook',
        event: 'turn-end',
        raw: 'close-seed',
        ts: nowIso,
      }).kind).toBe('staged');
    }
    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify({
      format: 1,
      sessions: { [session]: { seats: seatsState, worktrees: {} } },
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    const ing = createPresenceIngester({
      stateDir,
      session,
      now: () => new Date(nowIso),
      onColdLoad: (phase) => {
        if (phase === 'start') {
          inFlight += 1;
          started += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
        } else {
          inFlight -= 1;
        }
      },
    });

    await ing.step();
    const startedBeforeClose = started;
    const tClose = performance.now();
    await ing.close();
    const closeMs = performance.now() - tClose;

    expect(inFlight).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(PRESENCE_COLD_LOAD_MAX_CONCURRENT);
    expect(started).toBe(startedBeforeClose);
    expect(started).toBeLessThan(8);
    expect(closeMs).toBeLessThan(2000);
  }, 60_000);
});
