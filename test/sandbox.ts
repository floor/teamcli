// A machine of its own for a test: an empty home, fake CLIs first on PATH, a project folder.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS } from '../src/cli/index.ts';
import type { Config } from '../src/config.ts';
import { forgetVersions, versionOf } from '../src/doctor.ts';
import { which } from '../src/process.ts';
import type { Store } from '../src/store.ts';

export interface Machine {
  home: string;
  root: string;
  env: Record<string, string>;
}

/** Restores `process.env` exactly to `before`, deleting any keys added afterward (e.g. unset TMPDIR). */
export function restoreEnv(before: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in before) || before[key] === undefined) delete process.env[key];
  }
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export function machine(): Machine {
  // A short path: a Unix socket's own path may not be longer than about 100 characters.
  const home = realpathSync(mkdtempSync(join(tmpdir(), 't1-')));
  const bin = join(home, 'bin');
  const root = join(home, 'project');
  mkdirSync(bin);
  mkdirSync(root);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-claude.ts')}" "$@"\n`, { mode: 0o755 });
  for (const cli of ['codex', 'agy', 'grok', 'vibe']) {
    writeFileSync(join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-cli.ts')}" ${cli} "$@"\n`, { mode: 0o755 });
  }
  // The real ssh sits in /usr/bin, on this PATH: a fake goes first.
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-ssh.ts')}" "$@"\n`, { mode: 0o755 });
  // The real service managers sit in /bin and /usr/bin, on this PATH: fakes go first.
  for (const manager of ['launchctl', 'systemctl', 'loginctl']) {
    writeFileSync(join(bin, manager), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-service.ts')}" ${manager} "$@"\n`, { mode: 0o755 });
  }
  return { home, root, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: home, USER: 'tester', LANG: 'en_US.UTF-8', TEAM_NO_SECRETS: '1' } };
}

/** Waits until `ask` answers something true; an async `ask` is awaited. */
export async function until<T>(what: string, ask: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
    const answer = await ask();
    if (answer) return answer;
  }
  throw new Error(`waited ${ms} ms for ${what}`);
}

/**
 * Records every lab of the entity as proved for the fake CLI's version, as `team doctor --recipes`
 * would. The test of that command itself runs the two turns.
 */
export function proveLabs(store: Store, config: Config, entity = 'cedar'): void {
  forgetVersions();
  for (const lab of config.labs(entity)) {
    const recipe = config.recipe(entity, lab);
    const command = ADAPTERS[recipe.cli]!.command;
    // A real CLI here would be run with --version: a test sets the fakes' PATH first.
    if (!which(command)?.startsWith(`${process.env.HOME}/`)) throw new Error(`proveLabs would run ${which(command) ?? command}, not a fake`);
    const version = versionOf(command);
    if (version !== null) store.setProof({ entity, lab, cli: recipe.cli, version, model: recipe.model, reported: 1 });
  }
}

/**
 * Runs `team` as the child of nobody: the shell that starts it ends at once, so the agent or the
 * terminal that runs the test is not among its parents. With a terminal of its own (the default),
 * it is what a person at a terminal is.
 */
export function teamRunner(box: Machine) {
  let count = 0;
  const main = join(import.meta.dir, '../src/main.ts');
  return async (args: string[], options: { terminal?: boolean; env?: Record<string, string> } = {}) => {
    const out = join(box.home, `run-${count += 1}`);
    const script = `${out}.sh`;
    const quoted = [process.execPath, main, ...args].map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(' ');
    writeFileSync(script, `cd '${box.root}'\n${quoted} > '${out}.out' 2> '${out}.err'\necho $? > '${out}.code'\n`);
    const run = options.terminal === false ? `/bin/sh '${script}'`
      : process.platform === 'darwin' ? `/usr/bin/script -q /dev/null /bin/sh '${script}'`
        : `script -qec "/bin/sh '${script}'" /dev/null`;
    spawn('/bin/sh', ['-c', `${run} < /dev/null > /dev/null 2>&1 &`], { env: { ...box.env, ...options.env }, detached: true, stdio: 'ignore' });
    const code = await until(`team ${args.join(' ')}`, () => existsSync(`${out}.code`) && readFileSync(`${out}.code`, 'utf8').trim(), 20_000);
    return { code: Number(code), out: readFileSync(`${out}.out`, 'utf8').trim(), err: readFileSync(`${out}.err`, 'utf8').trim() };
  };
}
