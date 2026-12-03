import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { installSeatProgram, seatProgramPath, seatRunner, SEAT_GUARD } from '../src/launch/seat-program.ts';
import { recordInstalledProgram } from '../src/daemon/runtime-entry.ts';
import { missingInboxFiles } from '../src/check/inbox-program.ts';
import { shellQuote } from '../src/profiles/profile.ts';

const worlds: string[] = [];
afterEach(() => { for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true }); });

function scratch() {
  const home = mkdtempSync(join(tmpdir(), 'seat programs '));
  worlds.push(home);
  return home;
}

function packageAt(root: string, label: string) {
  const bun = join(root, 'node_modules/@oven/bun-fixture/bin/bun');
  const cli = join(root, 'dist/cli.js');
  const hook = join(root, 'dist/launch/command-guard-hook.js');
  mkdirSync(dirname(bun), { recursive: true });
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(bun, '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.5; exit 0; fi\n[ "$1" = --no-env-file ] || exit 99\nshift\nexec /bin/sh "$@"\n', { mode: 0o700 });
  writeFileSync(cli, `printf '%s\\n' ${label} "$@"\n`);
  writeFileSync(hook, `read -r request\nprintf '%s\\n' ${label} "$request" "$@"\nexit 37\n`);
  return cli;
}

test('one live hook and inbox command survive the removal of both the old package and its Bun', () => {
  const home = scratch();
  const old = join(home, '.bun/install/global/node_modules/team');
  const active = join(home, '.local/node/lib/node_modules/team');
  const original = packageAt(old, 'old');
  const replacement = packageAt(active, 'current');
  expect(recordInstalledProgram(home, { root: old, entry: original })).toBe(true);
  expect(installSeatProgram(home, original)).toBe(true);
  const fixed = seatRunner(home, original);
  expect(seatRunner(home, replacement)).toEqual(fixed);
  expect(fixed).toEqual({ command: '/bin/sh', entry: seatProgramPath(home) });
  const call = (args: string[], input?: string) =>
    spawnSync(fixed.command, [fixed.entry, ...args], { input, encoding: 'utf8', cwd: home, env: {} });
  expect(call(['mcp', 'serve', '--seat', 'space seat']).stdout).toBe('old\nmcp\nserve\n--seat\nspace seat\n');

  renameSync(old, join(home, 'retired package and Bun'));
  expect(call(['mcp', 'serve']).stdout).toBe('current\nmcp\nserve\n');
  const guard = call([SEAT_GUARD, '--seat', 'space seat'], 'tool request\n');
  expect({ status: guard.status, stdout: guard.stdout }).toEqual({ status: 37, stdout: 'current\ntool request\n--seat\nspace seat\n' });
});

test('the publisher refuses a symlink at the stable runner path', () => {
  const home = scratch();
  const runner = seatProgramPath(home);
  mkdirSync(dirname(runner), { recursive: true });
  const other = join(home, 'other');
  writeFileSync(other, 'keep');
  symlinkSync(other, runner);
  expect(installSeatProgram(home, join(home, 'dist/cli.js'))).toBe(false);
  expect(readFileSync(other, 'utf8')).toBe('keep');
});

test('a bundled executable for an unavailable interpreter does not hide a working Bun', () => {
  const home = scratch();
  const pkg = join(home, '.local/node/lib/node_modules/team');
  const cli = packageAt(pkg, 'working');
  const unusable = join(pkg, 'node_modules/@oven/bun-aaa-other-platform/bin/bun');
  mkdirSync(dirname(unusable), { recursive: true });
  writeFileSync(unusable, '#!/no-such-interpreter-seat-program\n', { mode: 0o700 });
  expect(installSeatProgram(home, cli)).toBe(true);
  const runner = seatRunner(home, cli);
  const result = spawnSync(runner.command, [runner.entry, 'mcp', '--help'], { encoding: 'utf8' });
  expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: 'working\nmcp\n--help\n' });
});

test('a checkout build cannot select its own program for the account runner', () => {
  const home = scratch();
  const checkout = packageAt(join(home, 'worktree'), 'checkout');
  packageAt(join(home, '.local/node/lib/node_modules/team'), 'account-install');
  expect(installSeatProgram(home, checkout)).toBe(true);
  const runner = seatRunner(home, checkout);
  const result = spawnSync(runner.command, [runner.entry, 'mcp', '--help'], { encoding: 'utf8' });
  expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: 'account-install\nmcp\n--help\n' });
});

test('check reads the recorded Codex MCP words and reports only files for the named seat', () => {
  const home = scratch();
  const lost = join(home, 'previous install', 'bin', 'bun');
  const entry = join(home, 'previous install', 'dist', 'cli.js');
  const args = [entry, 'mcp', 'serve', '--seat', 'worker', '--session', 'fixture'];
  const launch = `codex -c ${shellQuote(`mcp_servers.team_inbox.command=${JSON.stringify(lost)}`)} -c ${shellQuote(`mcp_servers.team_inbox.args=${JSON.stringify(args)}`)}`;
  expect(missingInboxFiles({ cli: 'codex', seat: 'worker', home, launch })).toEqual([lost, entry]);
  expect(missingInboxFiles({ cli: 'codex', seat: 'other', home, launch })).toEqual([]);
});
