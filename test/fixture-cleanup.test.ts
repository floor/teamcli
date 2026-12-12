import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const made: string[] = [];
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});

function scene(refuseOutside: boolean): { temporary: string; shared: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'fixture-cleanup-test-'));
  made.push(root);
  const temporary = join(root, 'temporary');
  const shared = join(temporary, 'shared');
  const outside = join(root, 'outside');
  mkdirSync(temporary);
  mkdirSync(outside);
  writeFileSync(join(outside, 'kept.txt'), 'outside fixture\n');
  const helper = pathToFileURL(join(import.meta.dir, 'fixture-cleanup.ts')).href;
  const child = Bun.spawnSync([
    process.execPath, '-e', `
      import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { discardFixtures } from ${JSON.stringify(helper)};
      const shared = ${JSON.stringify(shared)};
      const outside = ${JSON.stringify(outside)};
      const mask = process.umask(0);
      try { mkdirSync(shared, { mode: 0o777 }); }
      finally { process.umask(mask); }
      const fixture = join(shared, 'owned');
      mkdirSync(fixture);
      writeFileSync(join(fixture, 'note.txt'), 'fixture');
      symlinkSync(outside, join(fixture, 'outside-link'));
      try {
        discardFixtures(${refuseOutside ? '[fixture, outside]' : '[fixture]'});
        if (${refuseOutside}) throw new Error('outside path was accepted');
      } catch (error) {
        if (!${refuseOutside} || !String(error).includes('refusing to remove')) throw error;
      }
    `,
  ], {
    env: { ...process.env, PATH: join(root, 'no-tools'), TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    stdout: 'pipe', stderr: 'pipe',
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return { temporary, shared, outside };
}

test('fallback cleanup leaves no private staging home and does not follow fixture symlinks', () => {
  const { temporary, shared, outside } = scene(false);
  expect(existsSync(join(shared, 'owned'))).toBe(false);
  expect(readFileSync(join(outside, 'kept.txt'), 'utf8')).toBe('outside fixture\n');
  expect(readdirSync(temporary).filter((name) => name.startsWith('team-fixture-trash-'))).toEqual([]);
});

test('a later refused path still cleans the staging home without deleting that path', () => {
  const { temporary, shared, outside } = scene(true);
  expect(existsSync(join(shared, 'owned'))).toBe(false);
  expect(readFileSync(join(outside, 'kept.txt'), 'utf8')).toBe('outside fixture\n');
  expect(readdirSync(temporary).filter((name) => name.startsWith('team-fixture-trash-'))).toEqual([]);
});
