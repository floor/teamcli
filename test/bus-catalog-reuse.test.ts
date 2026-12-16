import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { appendEvent, appendIndexReads, eventLogPath, openEventBriefCatalog, resetAppendIndexReads } from '../src/bus/log.ts';
import { indexPathOf, sealPathOf } from '../src/bus/seal.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { enableSignedHistory } from './signed-history-fixture.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function world(signing: boolean, plain = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-reuse-')));
  dirs.push(base);
  const root = join(base, 'root'), home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  enableSignedHistory(root, home);
  if (plain) {
    const result = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root,
      name: 'bus-signed-history', value: 'off' });
    if (!result.ok) throw new Error(result.why);
  }
  for (const id of ['first', 'second']) {
    const result = appendEvent('synthetic', root, home, { ts: '2026-12-16T00:00:00Z',
      kind: 'message.arrived', session: 'synthetic', record_id: id, reason: 'x'.repeat(2500) },
    { maxBytes: 2000, kept: 4, retentionSeconds: 0 });
    if (!result.ok) throw new Error(result.reason);
  }
  if (!signing) {
    const result = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root,
      name: 'bus-signed-history', value: 'off' });
    if (!result.ok) throw new Error(result.why);
  }
  const path = eventLogPath('synthetic', root, home);
  if (plain) {
    // Keep these as legacy unindexed fixtures: new rotations now prepare the
    // cache proactively, but the lazy-backfill/racing-reader controls still
    // need a closed source with neither derived sidecar present.
    for (const suffix of ['.plain.index.json', '.plain.index.jsonl']) rmSync(`${path}.1${suffix}`, {force:true});
  }
  return { root, home, path, segment: `${path}.1` };
}

function freshAppend(w: ReturnType<typeof world>) {
  const module = new URL('../src/bus/log.ts', import.meta.url).href;
  const code = `import {appendEvent,appendIndexReads,resetAppendIndexReads} from ${JSON.stringify(module)};
    resetAppendIndexReads();
    const result=appendEvent('synthetic',process.argv[1],process.argv[2],{ts:'2026-12-16T00:00:02Z',kind:'message.arrived',session:'synthetic',record_id:'fourth'}, {maxBytes:1000000,kept:4,retentionSeconds:0});
    console.log(JSON.stringify({ok:result.ok,reads:appendIndexReads()}));`;
  return JSON.parse(execFileSync(process.execPath, ['--eval', code, w.root, w.home],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: w.home } })) as { ok: boolean; reads: { bytes: number } };
}

test('a fresh OFF process reuses a plain closed index after its first streamed scan', () => {
  const w = world(false, true);
  append(w);
  const activeBytes = statSync(w.path).size;
  const result = freshAppend(w);
  expect(result.ok).toBe(true);
  // Two <=64-byte source fingerprints are counted as real IO; no closed
  // payload scan is hidden by the shortcut's diagnostics.
  expect(result.reads.bytes).toBeLessThanOrEqual(activeBytes + 128);
});

test('a torn plain index is rejected and rebuilt from the original OFF history', () => {
  const w = world(false, true);
  append(w);
  writeFileSync(`${w.segment}.plain.index.jsonl`, '{"seq":');
  const result = freshAppend(w);
  expect(result.ok).toBe(true);
  expect(result.reads.bytes).toBeGreaterThanOrEqual(statSync(w.segment).size);
  const opened = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
  expect(opened.ok).toBe(true);
  if (opened.ok) expect([...opened.catalog.entries()].map(entry => entry.record_id)).toEqual(['first', 'second', 'third', 'fourth']);
});

test('a partial plain manifest is rejected and rebuilt', () => {
  const w = world(false, true);
  append(w);
  writeFileSync(`${w.segment}.plain.index.json`, '{"format":');
  const result = freshAppend(w);
  expect(result.ok).toBe(true);
  expect(result.reads.bytes).toBeGreaterThanOrEqual(statSync(w.segment).size);
  expect(JSON.parse(readFileSync(`${w.segment}.plain.index.json`, 'utf8')).index.lines).toBe(1);
});

test('two first readers publish one complete plain sidecar under the store lock', async () => {
  const w = world(false, true), module = new URL('../src/bus/log.ts', import.meta.url).href;
  const code = `import {openEventBriefCatalog} from ${JSON.stringify(module)};
    const r=openEventBriefCatalog('synthetic',process.argv[1],process.argv[2],{kept:4});
    console.log(JSON.stringify({ok:r.ok,ids:r.ok?[...r.catalog.entries()].map(x=>x.record_id):[]}));`;
  const run = () => new Promise<{ok:boolean;ids:string[]}>((resolve, reject) => {
    const child = spawn(process.execPath, ['--eval', code, w.root, w.home], { env: { PATH: process.env.PATH, HOME: w.home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject); child.on('close', status => { if (status !== 0) reject(new Error(error)); else { try { resolve(JSON.parse(output)); } catch (e) { reject(e); } } });
  });
  const results = await Promise.all([run(), run()]);
  expect(results).toEqual([{ok:true,ids:['first','second']},{ok:true,ids:['first','second']}]);
  const manifest = JSON.parse(readFileSync(`${w.segment}.plain.index.json`, 'utf8'));
  expect(manifest.index.lines).toBe(1);
  expect(statSync(`${w.segment}.plain.index.jsonl`).size).toBe(manifest.index.bytes);
});

test('plain indexes follow their original inode through rotation', () => {
  const w = world(false, true);
  append(w);
  const original = readFileSync(`${w.segment}.plain.index.jsonl`, 'utf8');
  const rotated = appendEvent('synthetic', w.root, w.home, { ts:'2026-12-16T00:00:02Z', kind:'message.arrived', session:'synthetic', record_id:'rotation' },
    { maxBytes:2000, kept:4, retentionSeconds:0 });
  expect(rotated.ok).toBe(true);
  expect(readFileSync(`${w.path}.2.plain.index.jsonl`, 'utf8')).toBe(original);
  const result = freshAppend(w);
  expect(result.ok).toBe(true);
  // The newly closed .1 may need its first scan; the older .2 must not.
  expect(result.reads.bytes).toBeLessThan(statSync(`${w.path}.2`).size + statSync(`${w.path}.1`).size + statSync(w.path).size);
});

test('OFF rotation preserves sealed and checked active metadata with zero cold closed-source bytes', () => {
  const w = world(false);
  // The old closed file is signed/sealed; the active file has an exact checked
  // in-process catalog from its append. OFF must preserve both before rename.
  resetAppendIndexReads();
  const rotated = appendEvent('synthetic', w.root, w.home, {ts:'2026-12-16T00:00:02Z',kind:'message.arrived',session:'synthetic',record_id:'rotation'},
    {maxBytes:2000,kept:4,retentionSeconds:0});
  expect(rotated.ok).toBe(true);
  // Two source fingerprints per segment (publication and post-rename bind)
  // are allowed and counted; neither complete payload may be scanned.
  expect(appendIndexReads().bytes).toBeLessThanOrEqual(2 * 2 * 128);
  const activeBytes = statSync(w.path).size;
  const result = freshAppend(w);
  expect(result.ok).toBe(true);
  // This includes fingerprint IO. A fully bound post-rename descriptor needs
  // no source bytes; changed/legacy stamps still take fingerprint/raw fallback.
  expect(result.reads.bytes).toBe(activeBytes);
  const opened = openEventBriefCatalog('synthetic', w.root, w.home, {kept:4});
  expect(opened.ok).toBe(true);
  if(opened.ok) expect([...opened.catalog.entries()].map(row=>row.record_id)).toEqual(['first','second','rotation','fourth']);
});

test('a legacy plain descriptor still reads source fingerprints', () => {
  const w = world(false, true); append(w);
  const metaPath = `${w.segment}.plain.index.json`, meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  delete meta.source.ctimeMs; writeFileSync(metaPath, JSON.stringify(meta));
  const activeBytes = statSync(w.path).size;
  expect(freshAppend(w)).toEqual({ok:true,reads:expect.objectContaining({bytes:activeBytes+128})});
});

test('a changed source never reuses a stale exact-stamp plain descriptor', () => {
  const w = world(false, true); append(w);
  const before = statSync(w.segment), text = readFileSync(w.segment, 'utf8');
  writeFileSync(w.segment, text.replace('"first"','"other"'));
  utimesSync(w.segment, before.atime, new Date(before.mtimeMs+2000));
  const activeBytes = statSync(w.path).size, result = freshAppend(w);
  expect(result.ok).toBe(true); expect(result.reads.bytes).toBeGreaterThanOrEqual(activeBytes+before.size);
  const opened = openEventBriefCatalog('synthetic',w.root,w.home,{kept:4});
  expect(opened.ok).toBe(true);
  if(opened.ok) expect([...opened.catalog.entries()].map(row=>row.record_id)).toEqual(['other','second','third','fourth']);
});

test('a fresh rotating process keeps the raw fallback for an uncached active segment', () => {
  const w = world(false), activeBytes = statSync(w.path).size;
  const module = new URL('../src/bus/log.ts',import.meta.url).href;
  const code = `import {appendEvent,appendIndexReads,resetAppendIndexReads} from ${JSON.stringify(module)};
    resetAppendIndexReads();const r=appendEvent('synthetic',process.argv[1],process.argv[2],{ts:'2026-12-16T00:00:02Z',kind:'message.arrived',session:'synthetic',record_id:'rotation'},{maxBytes:2000,kept:4,retentionSeconds:0});
    console.log(JSON.stringify({ok:r.ok,reads:appendIndexReads()}));`;
  const result = JSON.parse(execFileSync(process.execPath,['--eval',code,w.root,w.home],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:w.home}}));
  expect(result.ok).toBe(true);
  expect(result.reads.bytes).toBeGreaterThanOrEqual(activeBytes);
  expect(result.reads.bytes).toBeLessThanOrEqual(activeBytes+512);
});

test('ON readers ignore plain indexes rather than accepting unsigned history', () => {
  const w = world(false, true);
  append(w);
  enableSignedHistory(w.root, w.home);
  const opened = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
  expect(opened.ok).toBe(true);
  if (opened.ok) { expect([...opened.catalog.entries()]).toEqual([]); expect(opened.catalog.unverified).toBe(3); }
});
function append(w: ReturnType<typeof world>) {
  resetAppendIndexReads();
  const result = appendEvent('synthetic', w.root, w.home, { ts: '2026-12-16T00:00:01Z',
    kind: 'message.arrived', session: 'synthetic', record_id: 'third' },
  { maxBytes: 1_000_000, kept: 4, retentionSeconds: 0 });
  expect(result.ok).toBe(true);
  return appendIndexReads();
}

test('history off reuses an existing verified seal without reading raw closed bytes', () => {
  const w = world(false), activeBytes = statSync(w.path).size;
  // This is an old ON segment retained after the owner turns signing OFF,
  // matching the 2026-12-16 Mac stores. OFF rotation itself creates no seal.
  expect(append(w)).toEqual({ files: 1, lines: 0, bytes: activeBytes });
  const opened = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
  expect(opened.ok).toBe(true);
  if (opened.ok) expect([...opened.catalog.entries()].map(entry => entry.record_id)).toEqual(['first', 'second', 'third']);
});

for (const signing of [false, true]) {
  for (const sidecar of ['seal', 'index'] as const) {
    test(`history ${signing ? 'on' : 'off'} falls back to original bytes after a changed ${sidecar}`, () => {
      const w = world(signing);
      const sidecarPath = sidecar === 'seal' ? sealPathOf(w.segment) : indexPathOf(w.segment);
      const original = readFileSync(sidecarPath, 'utf8');
      writeFileSync(sidecarPath, original.replace('"first"', '"other"') === original ? '{}\n' : original.replace('"first"', '"other"'));
      const rawBytes = statSync(w.path).size + statSync(w.segment).size;
      // OFF additionally fingerprints the original before publishing a plain
      // replacement index; ON never creates or consults a plain index.
      expect(append(w).bytes).toBe(rawBytes + (signing ? 0 : 128));
      const opened = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
      expect(opened.ok).toBe(true);
      if (opened.ok) expect([...opened.catalog.entries()].map(entry => entry.record_id)).toEqual(['first', 'second', 'third']);
    });
  }
}
