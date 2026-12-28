// Tests run fake CLIs only. Bun.which alone reads the PATH the process started with, so tests that
// gave the process the PATH of their fakes found the real CLIs, and ran their --version.
import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { which } from '../src/process.ts';
import { machine } from './sandbox.ts';

const before = { ...process.env };
afterEach(() => {
  Object.assign(process.env, before);
});

describe('finding a program', () => {
  test('uses the PATH the process has now: in a test, the fakes', () => {
    const box = machine();
    Object.assign(process.env, box.env);
    for (const cli of ['claude', 'codex', 'agy', 'grok', 'vibe']) expect(which(cli)).toBe(join(box.home, 'bin', cli));
    expect(which('tmux-that-is-not-there')).toBeNull();
  });

  test('every lookup in the source goes through it, or names its PATH', () => {
    const src = join(import.meta.dir, '../src');
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []));
    const bare = files(src).flatMap((file) => readFileSync(file, 'utf8').split('\n')
      .filter((line) => /Bun\.which\(/.test(line) && !/\{ PATH: /.test(line))
      .map((line) => `${file.slice(src.length + 1)}: ${line.trim()}`));
    expect(bare).toEqual([]);
  });
});
