import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liteRecordParseCountForTests, readLite, resetLiteLogForTests } from '../src/lite.ts';

const dirs: string[] = [];

afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeRecord(home: string, root: string, text: string, overrideDigest?: string): string {
  const id = createHash('sha256').update(root).digest('hex').slice(0, 12);
  const dir = join(home, '.config', 'team', 'team-config');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  const text_sha256 = overrideDigest ?? createHash('sha256').update(text, 'utf8').digest('hex');
  writeFileSync(path, JSON.stringify({ format: 1, id, root, text, text_sha256 }));
  return path;
}

describe('lite registry record mtime+size cache', () => {
  test('caches unchanged registry record across repeated readLite calls and invalidates on edit, tamper, or delete', () => {
    resetLiteLogForTests();
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-read-cache-')));
    dirs.push(base);
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(join(root, '.agents'), { recursive: true });

    const yamlOff = 'format: 1\nproject: demo\nseats: []\n';
    const recPath = writeRecord(home, root, yamlOff);
    writeFileSync(join(root, '.agents', 'team.yaml'), yamlOff);

    // First call parses and hashes once; subsequent calls hit the cache
    expect(readLite({ home, root, env: {} }).on).toBe(false);
    expect(liteRecordParseCountForTests()).toBe(1);
    for (let i = 0; i < 20; i++) {
      expect(readLite({ home, root, env: {} }).on).toBe(false);
    }
    expect(liteRecordParseCountForTests()).toBe(1);

    // Valid edit with lite: true invalidates cache (different size + mtime)
    const yamlOn = 'format: 1\nproject: demo\nlite: true\nseats: []\n';
    writeRecord(home, root, yamlOn);
    utimesSync(recPath, new Date('2026-12-12T20:01:00Z'), new Date('2026-12-12T20:01:00Z'));
    const rOn = readLite({ home, root, env: {} });
    expect(rOn).toEqual({ on: true, source: 'team', reason: 'lite' });
    expect(liteRecordParseCountForTests()).toBe(2);
    expect(readLite({ home, root, env: {} }).on).toBe(true);
    expect(liteRecordParseCountForTests()).toBe(2);

    // Tampered record (same length as yamlOn but bad digest, new mtime) invalidates and reads unset
    writeRecord(home, root, yamlOn, '0'.repeat(64));
    utimesSync(recPath, new Date('2026-12-12T20:02:00Z'), new Date('2026-12-12T20:02:00Z'));
    expect(readLite({ home, root, env: {} }).on).toBe(false);
    expect(liteRecordParseCountForTests()).toBe(3);

    // Valid lite: true again, then delete record -> falls back to unset
    writeRecord(home, root, yamlOn);
    utimesSync(recPath, new Date('2026-12-12T20:03:00Z'), new Date('2026-12-12T20:03:00Z'));
    expect(readLite({ home, root, env: {} }).on).toBe(true);
    expect(liteRecordParseCountForTests()).toBe(4);

    rmSync(recPath);
    expect(readLite({ home, root, env: {} }).on).toBe(false);
  });
});
