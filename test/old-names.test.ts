// 0.5's command names print their 1.0 form, and do nothing else.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { oldName } from '../src/old-names.ts';
import { machine } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');

describe('an old name', () => {
  test('says what to run instead, or why it is gone', () => {
    expect(oldName('drops')).toBe('"team drops" is now: team inbox');
    expect(oldName('resume')).toBe('"team resume" is now: team up');
    expect(oldName('grant')).toStartWith('"team grant" is not in 1.0. Gone: by default every caller runs every command');
    expect(oldName('rename')).toContain('It comes in 1.1.');
    expect(oldName('nonsense')).toBeNull();
  });

  test('exits 1 without starting the daemon, and no old name hides a command of 1.0', () => {
    const box = machine();
    const run = (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { env: box.env, encoding: 'utf8' });
    const drops = run('drops', '--read', '--seat', 'x');
    expect({ status: drops.status, err: drops.stderr.trim() }).toEqual({ status: 1, err: 'team: "team drops" is now: team inbox' });
    expect(existsSync(join(box.home, '.team', 'daemon.log'))).toBe(false);
    const commands = run('help').stdout.split('\n').flatMap((line) => /^ {2}(\S+)/.exec(line)?.[1] ?? []);
    expect(commands).toContain('status');
    for (const command of commands) expect({ command, old: oldName(command) }).toEqual({ command, old: null });
  });
});
