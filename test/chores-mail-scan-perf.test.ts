// Operation counts are the regression gate; elapsed times are benchmark observations only.
// Run alone: fs module mocks must be installed before the scanners are imported.
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = await import('node:fs');
const real = { ...fs };
let root = '';
const stattedFiles = new Set<string>();
const openPaths = new Map<number, string>();
let counts = { stats: 0, fstats: 0, otherStats: 0, missingReceiptStats: 0, listings: 0, storeListings: 0, enumerated: 0 };
mock.module('node:fs', () => ({
  ...real,
  lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
    const observed = root !== '' && String(args[0]).startsWith(root);
    if (observed) counts.stats++;
    try {
      const value = real.lstatSync(...args);
      if (observed && value?.isFile()) stattedFiles.add(String(args[0]));
      return value;
    }
    catch (error) {
      if (observed && /\.(read|replied|ack|cleared)\.json$/.test(String(args[0]))) counts.missingReceiptStats++;
      throw error;
    }
  },
  statSync: (...args: Parameters<typeof fs.statSync>) => {
    const path = String(args[0]);
    const observed = root !== '' && path.startsWith(root);
    if (observed) counts.otherStats++;
    const value = real.statSync(...args);
    if (observed && value?.isFile()) stattedFiles.add(path);
    return value;
  },
  openSync: (...args: Parameters<typeof fs.openSync>) => {
    const fd = real.openSync(...args);
    openPaths.set(fd, String(args[0]));
    return fd;
  },
  closeSync: (fd: number) => {
    try { return real.closeSync(fd); }
    finally { openPaths.delete(fd); }
  },
  fstatSync: (...args: Parameters<typeof fs.fstatSync>) => {
    const path = openPaths.get(args[0]);
    const observed = root !== '' && path !== undefined && path.startsWith(root);
    if (observed) counts.fstats++;
    const value = real.fstatSync(...args);
    if (observed && value?.isFile()) stattedFiles.add(path!);
    return value;
  },
  readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
    if (root !== '' && String(args[0]).startsWith(root)) { counts.listings++; if (/\/send-(drops|stamped)(\/|$)/.test(String(args[0]))) counts.storeListings++; }
    const value = real.readdirSync(...args);
    if (root !== '' && String(args[0]).startsWith(root)) counts.enumerated++;
    return value;
  },
  opendirSync: (...args: Parameters<typeof fs.opendirSync>) => {
    if (root !== '' && String(args[0]).startsWith(root)) { counts.listings++; if (/\/send-(drops|stamped)(\/|$)/.test(String(args[0]))) counts.storeListings++; }
    const value = real.opendirSync(...args);
    if (root !== '' && String(args[0]).startsWith(root)) counts.enumerated++;
    return value;
  },
}));
afterAll(() => mock.module('node:fs', () => real));
const { MailPass } = await import('../src/watch/mail-pass.ts');
const { plantRecord } = await import('../src/commands/messages.ts');
const { signReceiptPayload, writeReceipt } = await import('../src/send/record.ts');
const { sweepFallbackEscalations } = await import('../src/daemon/fallback-sweep.ts');
const { sweepFallbackEscalationsSliced } = await import('../src/daemon/fallback-sweep.ts');
const { sliceReadSteps } = await import('../src/file/read-steps.ts');
const { validateTeamFile } = await import('../src/file/validate.ts');
const bases: string[] = [];
afterEach(() => {
  root = '';
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

const id = (i: number) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`;

function world(size: number) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-scan-perf-')));
  bases.push(base);
  const project = join(base, 'project');
  const home = join(base, 'home');
  const dir = join(project, '.agents');
  const folder = join(dir, 'send-drops', 'acme-dev', 'worker');
  mkdirSync(folder, { recursive: true });
  mkdirSync(home);
  for (let i = 0; i < size; i++) plantRecord(home, project, 'acme-dev', 'worker', id(i), 'hello');
  return { project, home, dir, folder };
}

function measured<T>(name: string, operation: () => T): { value: T; counts: typeof counts } {
  stattedFiles.clear();
  counts = { stats: 0, fstats: 0, otherStats: 0, missingReceiptStats: 0, listings: 0, storeListings: 0, enumerated: 0 };
  const at = performance.now();
  const cpu = process.cpuUsage();
  const value = operation();
  const used = process.cpuUsage(cpu);
  const result = { ...counts };
  console.log(JSON.stringify({ scan: name, ...result, uniqueFilesStatted: stattedFiles.size, elapsedMs: performance.now() - at, cpuMs: (used.user + used.system) / 1000 }));
  return { value, counts: result };
}

test('recurring mail passes avoid absent receipt stats and reuse unchanged directory listings', () => {
  // Decision: 128 records exercise repeated lookups without a scale-suite-sized fixture.
  const w = world(128);
  const pass = () => {
    const mail = new MailPass({ root: w.project, dir: w.dir, home: w.home, session: 'acme-dev' });
    return [mail.unacked().length, mail.unread('worker').length];
  };
  root = w.project;
  expect(measured('mail cold', pass).value).toEqual([128, 128]);
  const warm = measured('mail unchanged', pass);
  expect(warm.value).toEqual([128, 128]);
  expect(warm.counts.missingReceiptStats).toBe(0);
  expect(warm.counts.enumerated).toBe(0);

  const receipt = signReceiptPayload({ kind: 'receipt', status: 'read', id: id(0), to: 'worker', root: w.project, session: 'acme-dev', at: new Date().toISOString() }, w.home);
  expect(writeReceipt(w.folder, receipt, w.home).ok).toBe(true);
  expect(measured('mail new receipt', pass).value).toEqual([127, 127]);
  // Existing names changing in place must be reverified even when the directory is unchanged.
  writeFileSync(join(w.folder, `${id(0)}.read.json`), '{}');
  expect(measured('mail receipt invalidated in place', pass).value).toEqual([128, 128]);
  plantRecord(w.home, w.project, 'acme-dev', 'worker', id(128), 'new mail');
  expect(measured('mail new message', pass).value).toEqual([129, 129]);
  const before = real.lstatSync(w.folder);
  unlinkSync(join(w.folder, id(128)));
  utimesSync(w.folder, before.atime, before.mtime);
  expect(measured('mail deleted message with restored folder mtime', pass).value).toEqual([128, 128]);
});

test('recurring fallback sweeps skip unchanged directory enumeration without caching marker contents', () => {
  const w = world(128);
  const parsed = validateTeamFile(`format: 1
entity: floor
project: acme
session: acme-dev
coordinator: worker
operator: worker
workspace:
  mode: shared
seats:
  - name: worker
    role: coordinator
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex
`);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const pass = () => sweepFallbackEscalations({ home: w.home, roots: [{ root: w.project, team: parsed.team }], now: () => new Date() });
  root = w.project;
  measured('fallback cold', pass);
  const warm = measured('fallback unchanged', pass);
  expect(warm.value.roots[0]?.report?.scanned).toBe(0);
  expect(warm.counts.enumerated).toBe(0);
  writeFileSync(join(w.folder, `${id(0)}.fallback.json`), '{}');
  expect(measured('fallback new marker', pass).value.roots[0]?.report?.unreadable).toEqual([join(w.folder, `${id(0)}.fallback.json`)]);
});

test('duplicate names in both mail trees keep the existing legacy-first receipt lookup', () => {
  const w = world(1);
  const twin = join(w.dir, 'send-stamped', 'acme-dev', 'worker');
  mkdirSync(twin, { recursive: true });
  copyFileSync(join(w.folder, id(0)), join(twin, id(0)));
  const receipt = signReceiptPayload({ kind: 'receipt', status: 'read', id: id(0), to: 'worker', root: w.project, session: 'acme-dev', at: new Date().toISOString() }, w.home);
  expect(writeReceipt(w.folder, receipt, w.home).ok).toBe(true);
  const pass = () => new MailPass({ root: w.project, dir: w.dir, home: w.home, session: 'acme-dev' }).unacked();
  expect(pass()).toEqual([]);
  expect(pass()).toEqual([]);
});

// Decision: allow a large explicitly requested fixture one minute, including setup under load.
test('benchmark recurring mailbox and fallback passes', async () => {
  // Decision: the default is small enough for a targeted test. The dedicated benchmark can
  // set TEAM_SCAN_BENCH_RECORDS to reproduce a larger measured store without changing the test.
  const size = Number(process.env.TEAM_SCAN_BENCH_RECORDS ?? 128);
  if (!Number.isSafeInteger(size) || size < 1) throw new Error('positive benchmark record count required');
  const w = world(size);
  const parsed = validateTeamFile(`format: 1
entity: floor
project: acme
session: acme-dev
coordinator: worker
operator: worker
workspace:
  mode: shared
seats:
  - name: worker
    role: coordinator
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex
`);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  root = w.project;
  // Source: daemon/chores/fallback.ts runs escalation at the existing five-second beat.
  const cadenceMs = 5_000;
  // Decision: one cold and four recurring observations, not a wall-time assertion under load.
  for (let pass = 0; pass < 5; pass++) {
    const at = new Date(Date.parse('2026-12-13T15:00:00Z') + pass * cadenceMs);
    const mail = new MailPass({ root: w.project, dir: w.dir, home: w.home, session: 'acme-dev' });
    const scan = function* () {
      const unacked = yield* mail.unackedSteps();
      const unread = yield* mail.unreadSteps('worker');
      return [unacked.length, unread.length];
    };
    const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (const phase of ['mailbox', 'fallback'] as const) {
      stattedFiles.clear();
  counts = { stats: 0, fstats: 0, otherStats: 0, missingReceiptStats: 0, listings: 0, storeListings: 0, enumerated: 0 };
      const began = performance.now();
      const cpu = process.cpuUsage();
      if (phase === 'mailbox') {
        expect(await sliceReadSteps(scan(), yieldTurn, () => false)).toEqual([size, size]);
      } else {
        const swept = await sweepFallbackEscalationsSliced({
          home: w.home, roots: [{ root: w.project, team: parsed.team }], now: () => at,
          slices: { sliceMs: 50, stopping: () => false, yield: async () => { await yieldTurn(); return true; } },
        });
        expect(swept.roots[0]?.report?.scanned).toBe(0);
      }
      const spent = process.cpuUsage(cpu);
      console.log(JSON.stringify({ scan: `profile ${phase}`, pass, records: size, fixtureAt: at.toISOString(), fixtureCadenceMs: cadenceMs, ...counts, uniqueFilesStatted: stattedFiles.size, elapsedMs: performance.now() - began, cpuMs: (spent.user + spent.system) / 1000 }));
    }
  }
}, 60_000);
