import { enableSignedHistory } from './signed-history-fixture.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, eventLogPath, readEvents } from '../src/bus/log.ts';
import {
  buildSegmentIndex,
  indexPathOf,
  sealDigestOf,
  sealPathOf,
  type SealFields,
  type StoredSeal,
} from '../src/bus/seal.ts';
import { messageKeyOf, messageKeyPath } from '../src/store/keys.ts';

// Cross-process and in-process signed-history verification guarantees for the streaming design
// (in-memory prefix-digest cache in `src/bus/offsets.ts` + signed `.seal.json`/`.index.jsonl`
// sidecars in `src/bus/seal.ts`, which replaced the removed `verify-checkpoint.json` in 470650e01).
// Every cross-process read runs in a fresh process (bus-verify-checkpoint-run.ts) with no warm
// in-memory offset cache.

const dirs: string[] = [];

function makeScratch(): { base: string; root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-bus-verify-checkpoint-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  enableSignedHistory(root, home);
  return { base, root, home };
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TS = '2026-10-18T12:00:00.000Z';

function appendOne(root: string, home: string, id: string, maxBytes?: number): void {
  const appended = appendEvent(
    'acme',
    root,
    home,
    {
      ts: TS,
      kind: 'message.arrived',
      session: 'acme',
      record_id: id,
    },
    maxBytes === undefined ? undefined : { maxBytes },
  );
  expect(appended.ok).toBe(true);
}

/** Appends records into a rotated sealed segment (`events.jsonl.1` with `.seal.json` + `.index.jsonl`)
 *  plus one active tail record in `events.jsonl`. */
function makeSealedAndActive(root: string, home: string): { sealedPath: string; activePath: string } {
  appendOne(root, home, 'm-1');
  appendOne(root, home, 'm-2');
  appendOne(root, home, 'm-3');
  // Force rotation so m-1..m-3 move to events.jsonl.1 (sealed) and m-4 lands in events.jsonl.
  appendOne(root, home, 'm-4', 1);
  const activePath = eventLogPath('acme', root, home);
  const sealedPath = `${activePath}.1`;
  expect(existsSync(sealedPath)).toBe(true);
  expect(existsSync(sealPathOf(sealedPath))).toBe(true);
  expect(existsSync(indexPathOf(sealedPath))).toBe(true);
  return { sealedPath, activePath };
}

type Reading = {
  ok: boolean;
  kind?: string;
  full?: boolean;
  checked?: number;
  unverified?: number;
  seqs?: number[];
  ids?: string[];
  reason?: string;
};

async function readInFreshProcess(root: string, home: string, cursorSeq?: number): Promise<Reading> {
  const args = [process.execPath, join(import.meta.dir, 'bus-verify-checkpoint-run.ts'), root, home];
  if (cursorSeq !== undefined) args.push(String(cursorSeq));
  const child = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ err, code }).toEqual({ err: '', code: 0 });
  return JSON.parse(out.trim().split('\n').at(-1) ?? 'null') as Reading;
}

describe('streaming verification reuse: sealed sidecars across processes and prefix digest in-process', () => {
  test('a fresh process reuses sealed sidecars without scanning closed bytes, and in-process reads reuse the active prefix digest', async () => {
    const { root, home } = makeScratch();
    makeSealedAndActive(root, home);

    // Fresh process reading full log: closed sealed segment (3 records) skips raw scan verification
    // (hydrated from signed seal+index), so only selected payloads (3) + active scan+payload (2*1) = 5.
    const freshFull = await readInFreshProcess(root, home);
    expect(freshFull).toMatchObject({
      ok: true,
      checked: 5,
      unverified: 0,
      seqs: [1, 2, 3, 4],
      ids: ['m-1', 'm-2', 'm-3', 'm-4'],
    });

    // Fresh process cursor read past the sealed segment checks ONLY the appended active tail (0 checks on sealed).
    const freshTail = await readInFreshProcess(root, home, 3);
    expect(freshTail).toMatchObject({
      ok: true,
      kind: 'events',
      checked: 2,
      unverified: 0,
      seqs: [4],
      ids: ['m-4'],
    });

    // In-process: appendOne already advanced the in-memory active prefix-digest cache, so reads
    // reuse metadata (`full: false`) and verify only selected payloads (4, then 5 after an append).
    const first = readEvents('acme', root, home);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.full).toBe(false);
    expect(first.checked).toBe(4);
    expect(first.unverified).toBe(0);

    appendOne(root, home, 'm-5');
    const afterAppend = readEvents('acme', root, home);
    expect(afterAppend.ok).toBe(true);
    if (!afterAppend.ok) return;
    expect(afterAppend.full).toBe(false);
    expect(afterAppend.checked).toBe(5);
    expect(afterAppend.unverified).toBe(0);
    expect(afterAppend.events.map((event) => event.payload.record_id)).toEqual([
      'm-1',
      'm-2',
      'm-3',
      'm-4',
      'm-5',
    ]);
  }, 20_000);
});

describe('tamper and out-of-order detection across processes', () => {
  test('a record altered in place is refused across processes and never promoted on later reads', async () => {
    const { root, home } = makeScratch();
    for (const id of ['m-1', 'm-2', 'm-3']) appendOne(root, home, id);
    expect((await readInFreshProcess(root, home)).unverified).toBe(0);

    const path = eventLogPath('acme', root, home);
    const lines = readFileSync(path, 'utf8').split('\n');
    lines[0] = lines[0]!.replace('"m-1"', '"m-9"');
    writeFileSync(path, lines.join('\n'));

    const tampered = await readInFreshProcess(root, home);
    expect(tampered).toMatchObject({ ok: true, full: true, unverified: 1, seqs: [2, 3], ids: ['m-2', 'm-3'] });

    const again = await readInFreshProcess(root, home);
    expect(again).toMatchObject({ ok: true, full: true, unverified: 1, seqs: [2, 3], ids: ['m-2', 'm-3'] });
  }, 20_000);

  test('a forged record appended below an earlier sequence is caught and refused across processes', async () => {
    const { root, home } = makeScratch();
    for (const id of ['m-1', 'm-2']) appendOne(root, home, id);
    expect((await readInFreshProcess(root, home)).unverified).toBe(0);

    const path = eventLogPath('acme', root, home);
    const existing = readFileSync(path, 'utf8');
    const forged = JSON.parse(existing.split('\n')[0]!) as {
      payload: Record<string, unknown>;
      signature: string;
    };
    forged.payload.seq = 1;
    forged.payload.record_id = 'forged-below-seq';
    writeFileSync(path, `${existing}${JSON.stringify(forged)}\n`);

    const caught = await readInFreshProcess(root, home);
    expect(caught).toMatchObject({ ok: true, full: true, unverified: 1, ids: ['m-1', 'm-2'] });
  }, 20_000);
});

describe('signed sidecar security boundaries: forged, corrupt, foreign-key, and symlinked seals fail closed', () => {
  test('a forged seal digest is a miss and falls back to full verification of raw segment bytes', async () => {
    const { root, home } = makeScratch();
    const { sealedPath } = makeSealedAndActive(root, home);
    const genuine = JSON.parse(readFileSync(sealPathOf(sealedPath), 'utf8')) as StoredSeal;

    writeFileSync(sealPathOf(sealedPath), `${JSON.stringify({ ...genuine, digest: '0'.repeat(64) })}\n`);
    const fallback = await readInFreshProcess(root, home);
    // All 4 records are verified in full (scan + payload = 8), never trusting the forged seal.
    expect(fallback).toMatchObject({
      ok: true,
      full: true,
      checked: 8,
      unverified: 0,
      seqs: [1, 2, 3, 4],
    });
  }, 20_000);

  test('a same-user forgery recomputing segment digest, index, and sealDigest over an altered record while copying the genuine signature is rejected', async () => {
    const { root, home } = makeScratch();
    const { sealedPath } = makeSealedAndActive(root, home);
    const genuine = JSON.parse(readFileSync(sealPathOf(sealedPath), 'utf8')) as StoredSeal;

    // Edit record 1 in the sealed segment without signing it, rebuild the companion index,
    // recompute every digest (`digest`, `index.*`, `sealDigest`), and copy the genuine signature.
    const lines = readFileSync(sealedPath, 'utf8').trimEnd().split('\n');
    const changed = JSON.parse(lines[0]!) as { payload: Record<string, unknown> };
    changed.payload.record_id = 'forged-without-signing';
    lines[0] = JSON.stringify(changed);
    const alteredBytes = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
    writeFileSync(sealedPath, alteredBytes);

    const rebuiltIndex = buildSegmentIndex(alteredBytes);
    expect(rebuiltIndex).not.toBeNull();
    const indexBytes = Buffer.from(rebuiltIndex!.text, 'utf8');
    writeFileSync(indexPathOf(sealedPath), indexBytes);

    const forgedFields: SealFields = {
      format: genuine.format,
      keyPrint: genuine.keyPrint,
      store: genuine.store,
      segment: genuine.segment,
      firstSeq: genuine.firstSeq,
      lastSeq: genuine.lastSeq,
      lines: rebuiltIndex!.entries.length,
      bytes: alteredBytes.length,
      digest: createHash('sha256').update(alteredBytes).digest('hex'),
      previous: genuine.previous,
      sealedAt: genuine.sealedAt,
      index: {
        bytes: indexBytes.length,
        lines: rebuiltIndex!.entries.length,
        digest: createHash('sha256').update(indexBytes).digest('hex'),
      },
    };
    const forgedSeal: StoredSeal = {
      ...forgedFields,
      sealDigest: sealDigestOf(forgedFields),
      signature: genuine.signature,
    };
    expect(forgedSeal.digest).not.toBe(genuine.digest);
    expect(forgedSeal.sealDigest).not.toBe(genuine.sealDigest);
    writeFileSync(sealPathOf(sealedPath), `${JSON.stringify(forgedSeal)}\n`);

    // Only signature verification can reject this forgery: fresh process must reject the seal,
    // verify the raw segment in full, and refuse the altered record.
    const caught = await readInFreshProcess(root, home);
    expect(caught).toMatchObject({
      ok: true,
      full: true,
      unverified: 1,
      seqs: [2, 3, 4],
      ids: ['m-2', 'm-3', 'm-4'],
    });
    const again = await readInFreshProcess(root, home);
    expect(again).toMatchObject({ ok: true, full: true, unverified: 1, seqs: [2, 3, 4] });
  }, 20_000);

  test('an unreadable seal sidecar is ignored and falls back to full verification', async () => {
    const { root, home } = makeScratch();
    const { sealedPath } = makeSealedAndActive(root, home);
    writeFileSync(sealPathOf(sealedPath), '{ not json\n');

    const read = await readInFreshProcess(root, home);
    expect(read).toMatchObject({ ok: true, full: true, checked: 8, unverified: 0, seqs: [1, 2, 3, 4] });
  }, 20_000);

  test('a log and seal written under another message key are refused across processes and the seal is left alone', async () => {
    const { base, root, home } = makeScratch();
    const { sealedPath } = makeSealedAndActive(root, home);
    const sealBefore = readFileSync(sealPathOf(sealedPath), 'utf8');

    // Replace this checkout's message key with a different valid key.
    const spare = join(base, 'spare-home');
    messageKeyOf(spare);
    renameSync(messageKeyPath(spare), messageKeyPath(home));

    const other = await readInFreshProcess(root, home);
    expect(other).toMatchObject({ ok: true, full: true, unverified: 4, seqs: [] });
    expect(readFileSync(sealPathOf(sealedPath), 'utf8')).toBe(sealBefore);
  }, 20_000);

  test('a seal or companion index reached through a symbolic link is never followed (O_NOFOLLOW)', async () => {
    const { base, root, home } = makeScratch();
    const { sealedPath } = makeSealedAndActive(root, home);
    const sealFile = sealPathOf(sealedPath);
    const indexFile = indexPathOf(sealedPath);

    // 1. Replace `.seal.json` with a symlink pointing at the genuine seal file outside the store.
    const linkedSeal = join(base, 'linked.seal.json');
    const sealBytes = readFileSync(sealFile, 'utf8');
    renameSync(sealFile, linkedSeal);
    symlinkSync(linkedSeal, sealFile);

    const viaSealLink = await readInFreshProcess(root, home);
    // Symlinked seal must NOT be followed: segment falls back to full verification (checked === 8, not 5).
    expect(viaSealLink).toMatchObject({ ok: true, full: true, checked: 8, unverified: 0, seqs: [1, 2, 3, 4] });
    expect(readFileSync(linkedSeal, 'utf8')).toBe(sealBytes);

    // 2. Restore regular `.seal.json` and replace `.index.jsonl` with a symlink.
    rmSync(sealFile);
    renameSync(linkedSeal, sealFile);
    const linkedIndex = join(base, 'linked.index.jsonl');
    const indexBytes = readFileSync(indexFile, 'utf8');
    renameSync(indexFile, linkedIndex);
    symlinkSync(linkedIndex, indexFile);

    const viaIndexLink = await readInFreshProcess(root, home);
    // Symlinked index must NOT be followed: segment falls back to full verification (checked === 8, not 5).
    expect(viaIndexLink).toMatchObject({ ok: true, full: true, checked: 8, unverified: 0, seqs: [1, 2, 3, 4] });
    expect(readFileSync(linkedIndex, 'utf8')).toBe(indexBytes);
  }, 20_000);
});

describe('sidecar write safety: seal and index writes never follow a planted temporary link', () => {
  test('a link planted at a predictable pid-named temporary beside seal or index is left untouched during sealing', () => {
    const { base, root, home } = makeScratch();
    for (const id of ['m-1', 'm-2']) appendOne(root, home, id);

    const activePath = eventLogPath('acme', root, home);
    const futureSealed = `${activePath}.1`;
    const sentinel = join(base, 'unrelated-sentinel');
    writeFileSync(sentinel, 'keep-this-exact\n');

    const plantedSealTmp = `${sealPathOf(futureSealed)}.${String(process.pid)}.tmp`;
    const plantedIndexTmp = `${indexPathOf(futureSealed)}.${String(process.pid)}.tmp`;
    symlinkSync(sentinel, plantedSealTmp);
    symlinkSync(sentinel, plantedIndexTmp);

    // Trigger rotation + sealing in this process (`sealSegment` -> `writeAtomic`).
    appendOne(root, home, 'm-3', 1);

    expect(existsSync(sealPathOf(futureSealed))).toBe(true);
    expect(existsSync(indexPathOf(futureSealed))).toBe(true);
    expect(lstatSync(sealPathOf(futureSealed)).isSymbolicLink()).toBe(false);
    expect(lstatSync(indexPathOf(futureSealed)).isSymbolicLink()).toBe(false);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep-this-exact\n');
    expect(lstatSync(plantedSealTmp).isSymbolicLink()).toBe(true);
    expect(lstatSync(plantedIndexTmp).isSymbolicLink()).toBe(true);
  });
});
