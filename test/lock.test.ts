// team lock: one holder at a time, freed at the end whatever happens.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { machine } from './sandbox.ts';

setDefaultTimeout(20_000);
const MAIN = join(import.meta.dir, '../src/main.ts');
const box = machine();
const BUN = process.execPath;
/** A command: bun running a line of JavaScript. */
const js = (line: string) => [BUN, '-e', line];
const run = (...args: string[]) => spawnSync(BUN, [MAIN, 'lock', ...args], { env: box.env, encoding: 'utf8' });
const start = (...args: string[]) => spawn(BUN, [MAIN, 'lock', ...args], { env: box.env, stdio: ['ignore', 'pipe', 'pipe'] });
const ended = (child: ReturnType<typeof spawn>) => new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
/** Waits until the lock file names a holder. */
async function heldBy(name: string): Promise<number> {
  for (let tries = 0; tries < 200; tries++) {
    try {
      const pid = Number(readFileSync(join(box.home, '.team/locks', name), 'utf8').trim());
      if (pid > 0) return pid;
    } catch {}
    await Bun.sleep(25);
  }
  throw new Error(`no holder of ${name}`);
}

describe('team lock', () => {
  test('two that wait take turns; neither runs inside the other', async () => {
    const log = join(box.home, 'order.log');
    const step = (who: string) => js(`const fs=require('fs');fs.appendFileSync('${log}','${who} in\\n');await Bun.sleep(400);fs.appendFileSync('${log}','${who} out\\n')`);
    const one = start('build', '--wait', '--', ...step('one'));
    await heldBy('build');
    const two = start('build', '--wait', '--', ...step('two'));
    expect(await Promise.all([ended(one), ended(two)])).toEqual([0, 0]);
    expect(readFileSync(log, 'utf8')).toBe('one in\none out\ntwo in\ntwo out\n');
  });

  test('without --wait a held lock is refused, naming its holder; the exit code is the command\'s', async () => {
    const holder = start('deploy', '--', ...js('await Bun.sleep(2000)'));
    const pid = await heldBy('deploy');
    const refused = run('deploy', '--', ...js('0'));
    expect({ status: refused.status, err: refused.stderr.split('\n')[0] }).toEqual({ status: 1, err: `team: the lock deploy is held by process ${pid}` });
    holder.kill('SIGTERM');
    expect(await ended(holder)).toBe(128 + 15);
    expect(run('deploy', '--', ...js('process.exit(3)')).status).toBe(3);
    expect(run('deploy', '--', 'no-such-program-here').status).toBe(127);
  });

  test('a killed holder frees it, and a process its command leaves behind does not keep it', async () => {
    const holder = start('db', '--', ...js('await Bun.sleep(30000)'));
    const pid = await heldBy('db');
    expect(pid).toBe(holder.pid!);
    holder.kill('SIGKILL');
    await ended(holder);
    // The command it ran outlives it, without the lock.
    expect(run('db', '--', ...js('0')).status).toBe(0);
    const leaver = run('db', '--', ...js(`require('child_process').spawn('${BUN}',['-e','await Bun.sleep(3000)'],{detached:true,stdio:'ignore'}).unref()`));
    expect(leaver.status).toBe(0);
    expect(run('db', '--', ...js('0')).status).toBe(0);
  });

  test('a lock name is a plain name', () => {
    const bad = run('../etc', '--', ...js('0'));
    expect({ status: bad.status, err: bad.stderr.split('\n')[0] }).toEqual({ status: 1, err: 'team: "../etc" is no lock name: lowercase letters, digits and dashes' });
  });
});
