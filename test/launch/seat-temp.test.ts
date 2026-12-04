import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSeatTemp, removeSeatTemp, seatTempOf, withSeatTemp } from '../../src/launch/seat-temp.ts';

test('temp folders are scoped by checkout, session and seat; cleanup does not follow links', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seat-temp-cleanup-')));
  try {
    const home = join(base, 'home');
    const root = join(base, 'repo');
    mkdirSync(home);
    mkdirSync(root);
    const outside = join(root, 'keep');
    writeFileSync(outside, 'outside the temp folder');
    const first = seatTempOf(home, root, 'scratch', 'worker');
    const paths = [first, seatTempOf(home, root, 'another', 'worker'), seatTempOf(home, root, 'scratch', 'other'),
      seatTempOf(home, join(base, 'another'), 'scratch', 'worker')].map(prepareSeatTemp);
    expect(new Set(paths).size).toBe(4);
    symlinkSync(outside, join(first.path, 'link'));
    await removeSeatTemp(first);
    await removeSeatTemp(first);
    expect(readFileSync(outside, 'utf8')).toBe('outside the temp folder');
    for (const path of paths.slice(1)) {
      expect(realpathSync(path)).toBe(path);
    }
    symlinkSync(root, first.path);
    expect(() => prepareSeatTemp(first)).toThrow('not private and owned');
    await expect(removeSeatTemp(first)).rejects.toThrow('not private and owned');
    expect(readFileSync(outside, 'utf8')).toBe('outside the temp folder');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('the per-seat temp environment replaces a leading launch override', () => {
  expect(withSeatTemp('X=1 TMPDIR="else where" cli --flag', '/an account/tmp'))
    .toBe("X=1 TMPDIR='/an account/tmp' cli --flag");
});
