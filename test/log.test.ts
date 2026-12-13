import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { linkSync, mkdirSync, renameSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logLine } from '../src/log.ts';
import { LOG_FILE } from '../src/state.ts';

describe('the log is evidence, never a decision', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'team-log-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const agents = () => join(dir, '.agents');

  test('a line lands whole when it can be written', () => {
    logLine(agents(), 'up', 'owner', 'refused: something', new Date('2026-10-07T12:00:00.000Z'));
    expect(readFileSync(join(agents(), LOG_FILE), 'utf8')).toBe('2026-10-07T12:00:00.000Z up [owner] refused: something\n');
  });

  test('a refused hard-linked log names its path and link count; moving it aside permits a fresh log', () => {
    mkdirSync(agents());
    const path = join(agents(), LOG_FILE);
    const sibling = join(dir, 'archive.log');
    writeFileSync(path, 'archived evidence\n');
    linkSync(path, sibling);
    const warnings: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { warnings.push(String(chunk)); return true; });
    try {
      logLine(agents(), 'up', 'owner', 'first refusal');
      logLine(agents(), 'up', 'owner', 'same refusal');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(path);
      expect(warnings[0]).toContain('2 hard links');
      expect(readFileSync(sibling, 'utf8')).toBe('archived evidence\n');
      renameSync(path, join(dir, 'moved-aside.log'));
      logLine(agents(), 'up', 'owner', 'fresh evidence');
      expect(statSync(path).nlink).toBe(1);
      expect(statSync(path).ino).not.toBe(statSync(sibling).ino);
      expect(readFileSync(path, 'utf8')).toContain('fresh evidence');
      expect(readFileSync(sibling, 'utf8')).toBe('archived evidence\n');
    } finally { stderr.mockRestore(); }
  });

  test('a log path that is a directory is dropped, never thrown', () => {
    // A write that can only fail is the owner's business, not the command's: nothing here throws.
    mkdirSync(join(agents(), LOG_FILE), { recursive: true });
    expect(() => logLine(agents(), 'up', 'owner', 'refused: something')).not.toThrow();
    expect(statSync(join(agents(), LOG_FILE)).isDirectory()).toBe(true);
  });

  test('a `.agents` that is a file is dropped, never thrown', () => {
    writeFileSync(agents(), 'not a directory\n');
    expect(() => logLine(agents(), 'watch', 'watch', 'readings: unread')).not.toThrow();
  });
});
