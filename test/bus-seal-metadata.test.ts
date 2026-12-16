import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, eventLogPath, hydrateEventLog, openEventBriefCatalog, openEventBriefCatalogSteps } from '../src/bus/log.ts';
import { indexPathOf, sealPathOf, sealPayloadOf, sealDigestOf, SEAL_DOMAIN, type StoredSeal } from '../src/bus/seal.ts';
import { messageKeyOf, signDomain } from '../src/store/keys.ts';
import { enableSignedHistory } from './signed-history-fixture.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function world(session = 'synthetic') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seal-metadata-')));
  dirs.push(base);
  const root = join(base, 'root'), home = join(base, 'home');
  mkdirSync(root); mkdirSync(home);
  enableSignedHistory(root, home);
  for (const id of ['first', 'second']) {
    const result = appendEvent('synthetic', root, home, { ts: '2026-10-19T12:00:00Z',
      kind: 'message.arrived', session, record_id: id, reason: 'x'.repeat(2500) },
    { maxBytes: Math.max(2000, Buffer.byteLength(session)), kept: 4, retentionSeconds: 0 });
    if (!result.ok) throw new Error(result.reason);
  }
  return { root, home, segment: `${eventLogPath('synthetic', root, home)}.1` };
}
function catalog(w: ReturnType<typeof world>) {
  const result = openEventBriefCatalog('synthetic', w.root, w.home, { kept: 4 });
  if (!result.ok) throw new Error(result.reason);
  return result.catalog;
}

test('catalog and hydration report the verified closed tail and invalidate it when seals disappear', () => {
  const w = world();
  expect(catalog(w).sealedNewestSeq).toBe(1);
  const hydrated = hydrateEventLog('synthetic', w.root, w.home, { kept: 4 });
  expect(hydrated.ok).toBe(true);
  if (!hydrated.ok) return;
  expect(hydrated.sealedNewestSeq).toBe(1);
  expect(hydrated.unsealed).toBe(0);
  rmSync(sealPathOf(w.segment));
  expect(catalog(w).unsealed).toBe(1);
  expect(catalog(w).sealedNewestSeq).toBeNull();
});

test('a signed index digest does not admit a malformed index row', () => {
  const w = world();
  expect(catalog(w).sealedNewestSeq).toBe(1);
  const path = indexPathOf(w.segment);
  const text = readFileSync(path, 'utf8').replace('"seq":1', '"seq":0');
  writeFileSync(path, text);
  const seal = JSON.parse(readFileSync(sealPathOf(w.segment), 'utf8')) as StoredSeal;
  seal.index = { ...seal.index, bytes: Buffer.byteLength(text), digest: createHash('sha256').update(text).digest('hex') };
  const payload = sealPayloadOf(seal);
  writeFileSync(sealPathOf(w.segment), JSON.stringify({ ...payload,
    sealDigest: sealDigestOf(payload), signature: signDomain(SEAL_DOMAIN, payload, messageKeyOf(w.home)) }));
  expect(catalog(w).unsealed).toBe(1);
  expect(catalog(w).sealedNewestSeq).toBeNull();
});

test('an invalidated large Unicode sidecar yields while checking metadata, even with a warm source catalog', () => {
  const w = world(`synthetic-${'λ'.repeat(50000)}`);
  expect(catalog(w).sealedNewestSeq).toBe(1);
  const path = indexPathOf(w.segment), before = statSync(path);
  utimesSync(path, before.atime, new Date(before.mtimeMs + 2000));
  const steps = openEventBriefCatalogSteps('synthetic', w.root, w.home, { kept: 4 });
  const first = steps.next();
  expect(first.done).toBe(false);
  let next = first;
  while (!next.done) next = steps.next();
  expect(next.value.ok).toBe(true);
  if (next.value.ok) expect(next.value.catalog.sealedNewestSeq).toBe(1);
});


test('changing a sidecar during a sliced check refuses instead of returning an empty successful summary', () => {
  const w = world(`synthetic-${'λ'.repeat(50000)}`);
  expect(catalog(w).sealedNewestSeq).toBe(1);
  const path = indexPathOf(w.segment), before = statSync(path);
  utimesSync(path, before.atime, new Date(before.mtimeMs + 2000));
  const steps = openEventBriefCatalogSteps('synthetic', w.root, w.home, { kept: 4 });
  let next = steps.next();
  expect(next.done).toBe(false);
  writeFileSync(path, '{}\n');
  while (!next.done) next = steps.next();
  expect(next.value).toEqual({ ok: false, reason: 'the event log changed while checking its seals' });
});
