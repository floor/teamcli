// Legacy `.agents/messages/<seat>/` scan cache & streaming guarantees:
// - Per legacy folder, cache only the compact unacked result keyed by
//   (dev, ino, mtimeNs, ctimeNs, keyPrint, session, realRoot).
// - A cold or changed scan streams without entering the shared 65,536-name
//   directory-snapshot cache and without building >32k arrays or Sets.
// - An unchanged 34k-name folder is neither relisted nor re-read on pass 2,
//   even alongside another >32k folder and an active send-drops folder.
// - Any folder change (new file, receipt write, delete with restored mtime
//   changing ctimeNs, different session, or different key) invalidates and rescans.
// Run alone: fs module mocks must be installed before scanners are imported.
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = await import('node:fs');
const real = { ...fs };
let watchedPrefix = '';
let counts = {
  legacyDirOpens: 0,
  legacyFileStats: 0,
  legacyFileReads: 0,
  dropDirOpens: 0,
};

function trackDirOpen(path: string): void {
  if (watchedPrefix === '' || !path.startsWith(watchedPrefix)) return;
  if (/\/\.agents\/messages(\/|$)/.test(path)) counts.legacyDirOpens += 1;
  else if (/\/\.agents\/send-(drops|stamped)(\/|$)/.test(path)) counts.dropDirOpens += 1;
}

mock.module('node:fs', () => ({
  ...real,
  opendirSync: (...args: Parameters<typeof fs.opendirSync>) => {
    trackDirOpen(String(args[0]));
    return real.opendirSync(...args);
  },
  readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
    trackDirOpen(String(args[0]));
    return real.readdirSync(...args);
  },
  lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
    const p = String(args[0]);
    const value = real.lstatSync(...args);
    if (watchedPrefix !== '' && p.startsWith(watchedPrefix) && /\/\.agents\/messages\/[^/]+\//.test(p)) {
      counts.legacyFileStats += 1;
    }
    return value;
  },
  readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    const p = String(args[0]);
    if (watchedPrefix !== '' && p.startsWith(watchedPrefix) && /\/\.agents\/messages\/[^/]+\//.test(p)) {
      counts.legacyFileReads += 1;
    }
    return real.readFileSync(...args);
  },
}));
afterAll(() => mock.module('node:fs', () => real));

const { listUnackedMessages, plantMessage, plantRecord, receiptFile } = await import('../src/commands/messages.ts');
const { messageKeyOf, RECEIPT_DOMAIN, signDomain } = await import('../src/store/keys.ts');
const { MailPass, MailStartupOrder } = await import('../src/watch/mail-pass.ts');

const bases: string[] = [];
afterEach(() => {
  watchedPrefix = '';
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

const SESSION = 'legacy-cache-session';
const AT = '2026-12-06T00:00:00.000Z';

function resetCounts(): void {
  counts = { legacyDirOpens: 0, legacyFileStats: 0, legacyFileReads: 0, dropDirOpens: 0 };
}

function makeUuid(prefix: number, i: number): string {
  return `${String(prefix).padStart(4, '0')}${String(i).padStart(4, '0')}-1111-4111-8111-111111111111`;
}

function seedSignedLegacyReadPair(
  home: string,
  root: string,
  seat: string,
  id: string,
  session: string,
  key: ReturnType<typeof messageKeyOf>,
): void {
  const seatDir = join(root, '.agents', 'messages', seat);
  const msgPath = join(seatDir, `${id}.json`);
  const receiptPath = join(seatDir, `${id}.read.json`);
  const receiptPayload = { kind: 'receipt', id, to: seat, root, session, at: AT };
  const receiptSig = signDomain(RECEIPT_DOMAIN, receiptPayload, key);
  writeFileSync(msgPath, '{"payload":{"kind":"message"}}\n');
  writeFileSync(receiptPath, `${JSON.stringify({ payload: receiptPayload, signature: receiptSig })}\n`);
}

function seedLargeLegacyFolder(
  home: string,
  root: string,
  seat: string,
  totalFiles: number,
  session: string,
): { seatDir: string; unackedId: string } {
  const key = messageKeyOf(home);
  const seatDir = join(root, '.agents', 'messages', seat);
  mkdirSync(seatDir, { recursive: true });
  // Create 34,000+ entries: 200 signed read pairs + non-json/read-receipt filler entries up to
  // totalFiles - 1, plus 1 signed unacked legacy message so the folder has >34k directory entries
  // without spending tens of seconds on redundant fixture setup.
  const signedPairs = 200;
  for (let i = 0; i < signedPairs; i += 1) {
    seedSignedLegacyReadPair(home, root, seat, makeUuid(1, i), session, key);
  }
  const remaining = Math.max(0, totalFiles - 1 - signedPairs * 2);
  for (let i = 0; i < remaining; i += 1) {
    writeFileSync(join(seatDir, `${makeUuid(2, i)}.read.json`), '{}\n');
  }
  const unackedId = makeUuid(9, 1);
  plantMessage(home, root, seat, unackedId, {
    kind: 'message',
    id: unackedId,
    to: seat,
    root,
    session,
    at: AT,
    body: 'waiting legacy message',
    from: 'lead',
  });
  return { seatDir, unackedId };
}

test('unchanged 34k-name legacy folder is neither relisted nor re-read on pass 2, does not evict send-drops, and rescans when changed', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'legacy-mail-scan-cache-')));
  bases.push(base);
  try {
    const home = join(base, 'home');
    const home2 = join(base, 'home2');
    const root1 = join(base, 'root-1');
    const root2 = join(base, 'root-2');
    mkdirSync(home, { recursive: true });
    mkdirSync(home2, { recursive: true });
    mkdirSync(join(root1, '.agents'), { recursive: true });
    mkdirSync(join(root2, '.agents'), { recursive: true });

    // Active send-drops folder on root1 that must stay warm in directory-snapshot.ts.
    const dropId = makeUuid(7, 1);
    plantRecord(home, root1, SESSION, 'seat-0', dropId, 'active drop');

    // Two 34,100-entry legacy folders across root1 and root2 (>65,536 combined names, which
    // previously thrashed directory-snapshot.ts and evicted both legacy and active send-drops).
    const f1 = seedLargeLegacyFolder(home, root1, 'seat-0', 34_100, SESSION);
    seedLargeLegacyFolder(home, root2, 'seat-0', 34_100, SESSION);

    watchedPrefix = base;

    // Pass 1 (cold): lists and verifies both roots, and MailStartupOrder does not defer legacy reads.
    resetCounts();
    const order1 = new MailStartupOrder();
    const pass1Root1 = new MailPass(
      { root: root1, dir: join(root1, '.agents'), home, session: SESSION },
      { order: order1, now: Date.now() },
    );
    const unacked1 = pass1Root1.unacked();
    pass1Root1.finishStartupPass();
    expect(unacked1.map((m) => m.id).sort()).toEqual([dropId, f1.unackedId].sort());
    expect(order1.active).toBe(false);

    // Scan root2 to push combined legacy names past 65,536.
    const pass1Root2 = new MailPass({ root: root2, dir: join(root2, '.agents'), home, session: SESSION });
    expect(pass1Root2.unacked()).toHaveLength(1);

    // Pass 2 (unchanged): root1 must NOT relist legacy folders, must NOT re-stat/re-read legacy files,
    // and root1's active send-drops folder must NOT have been evicted from directory-snapshot.ts!
    resetCounts();
    const pass2Root1 = new MailPass({ root: root1, dir: join(root1, '.agents'), home, session: SESSION });
    const unacked2 = pass2Root1.unacked();
    expect(unacked2.map((m) => m.id).sort()).toEqual([dropId, f1.unackedId].sort());
    expect(counts.legacyDirOpens).toBe(0);
    expect(counts.legacyFileStats).toBe(0);
    expect(counts.legacyFileReads).toBe(0);
    expect(counts.dropDirOpens).toBe(0);

    // Change 1: write a new signed legacy message -> folder stamp changes -> rescans and finds it.
    const addedId = makeUuid(9, 2);
    plantMessage(home, root1, 'seat-0', addedId, {
      kind: 'message',
      id: addedId,
      to: 'seat-0',
      root: root1,
      session: SESSION,
      at: AT,
      body: 'second legacy message',
      from: 'lead',
    });
    resetCounts();
    const afterAdd = listUnackedMessages(root1, SESSION, home);
    expect(afterAdd.map((m) => m.id).sort()).toEqual([dropId, f1.unackedId, addedId].sort());
    expect(counts.legacyDirOpens).toBeGreaterThanOrEqual(1);

    // Change 2: write a signed read receipt for f1.unackedId -> rescans and clears it.
    const key = messageKeyOf(home);
    const receiptPayload = { kind: 'receipt', id: f1.unackedId, to: 'seat-0', root: root1, session: SESSION, at: AT };
    writeFileSync(
      receiptFile(root1, 'seat-0', f1.unackedId),
      `${JSON.stringify({ payload: receiptPayload, signature: signDomain(RECEIPT_DOMAIN, receiptPayload, key) })}\n`,
    );
    resetCounts();
    const afterReceipt = listUnackedMessages(root1, SESSION, home);
    expect(afterReceipt.map((m) => m.id).sort()).toEqual([dropId, addedId].sort());
    expect(counts.legacyDirOpens).toBeGreaterThanOrEqual(1);

    // Change 3: delete addedId and restore folder mtime (only ctimeNs changes) -> must still rescan.
    const beforeUnlink = real.lstatSync(f1.seatDir);
    unlinkSync(join(f1.seatDir, `${addedId}.json`));
    utimesSync(f1.seatDir, beforeUnlink.atime, beforeUnlink.mtime);
    resetCounts();
    const afterDelete = listUnackedMessages(root1, SESSION, home);
    expect(afterDelete.map((m) => m.id)).toEqual([dropId]);
    expect(counts.legacyDirOpens).toBeGreaterThanOrEqual(1);

    // Scope isolation: different session or different message key must never reuse cached result.
    resetCounts();
    expect(listUnackedMessages(root1, 'other-session', home)).toEqual([]);
    expect(counts.legacyDirOpens).toBeGreaterThanOrEqual(1);

    messageKeyOf(home2);
    resetCounts();
    expect(listUnackedMessages(root1, SESSION, home2)).toEqual([]);
    expect(counts.legacyDirOpens).toBeGreaterThanOrEqual(1);
  } finally {
    // Remove the 68,200-file fixture inside the test's own 60 s budget (measured >5 s on macOS
    // APFS, which exceeds bun:test's default 5 s afterEach hook timeout when left in afterEach).
    watchedPrefix = '';
    const idx = bases.indexOf(base);
    if (idx !== -1) bases.splice(idx, 1);
    rmSync(base, { recursive: true, force: true });
  }
}, 60_000);
