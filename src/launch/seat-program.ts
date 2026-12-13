import { lstatSync } from 'node:fs';
import { mkdirSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { machineConfigDir } from '../daemon/paths.ts';
import { namesRuntimeCopy, readInstalledProgram } from '../daemon/runtime-entry.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { shellQuote } from '../profiles/profile.ts';

const here = fileURLToPath(import.meta.url);
const entry = join(dirname(here), '..', here.endsWith('.ts') ? 'cli.ts' : 'cli.js');
export const SEAT_GUARD = 'command-guard';
export const FAILED_SEAT_GUARD = '/bin/false';

export function seatProgramPath(home: string): string {
  return join(machineConfigDir(home), 'seat-programs', 'runner.sh');
}

/** Source checkouts keep their own executable. An installed seat records only this account path. */
export function seatRunner(home: string = homedir(), cli = entry): { command: string; entry: string } {
  return cli.endsWith('.ts') ? { command: process.execPath, entry: cli }
    : { command: '/bin/sh', entry: seatProgramPath(home) };
}

function packageRoots(home: string): string[] {
  const installed = readInstalledProgram(home)?.root;
  return [...new Set([
    ...(installed === undefined || namesRuntimeCopy(installed) ? [] : [installed]),
    join(home, '.local/node/lib/node_modules/team'),
    join(home, '.local/lib/node_modules/team'),
    '/opt/homebrew/lib/node_modules/team',
    '/usr/local/lib/node_modules/team',
    '/usr/lib/node_modules/team',
    join(home, '.bun/install/global/node_modules/team'),
  ])];
}

/** Recognize the older direct installed CLI invocation for an unlaunched seat's stored
 * channel pair. This is a shape check, never authority to run that stale program. */
export function historicalSeatRunner(home: string, command: unknown, entry: string): boolean {
  if (typeof command !== 'string') return false;
  const roots = packageRoots(home);
  if (!roots.some(root => entry === join(root, 'dist', 'cli.js'))) return false;
  const interpreters = [process.execPath, join(home, '.bun/bin/bun'), join(home, '.local/node/bin/node'),
    join(home, '.local/bin/node'), join(home, '.local/bin/bun'),
    '/opt/homebrew/bin/bun', '/usr/local/bin/bun', '/usr/bin/bun',
    '/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  if (interpreters.includes(command)) return true;
  return roots.some(root => [join(root, 'node_modules'), dirname(root)]
    .some(parent => /^@oven\/bun-[A-Za-z0-9_-]+\/bin\/bun$/.test(relative(parent, command))));
}

/** Only account install locations can select the package and Bun. A CLI run from a checkout
 * cannot nominate the program other seats execute. The chosen program keeps its I/O and argv. */
function scriptFor(home: string): string {
  const interpreters = [join(home, '.bun/bin/bun'), '/opt/homebrew/bin/bun', '/usr/local/bin/bun', '/usr/bin/bun'];
  return `#!/bin/sh
target=cli.js
if [ "${'${1-}'}" = ${SEAT_GUARD} ]; then
  target=launch/command-guard-hook.js
  shift
fi
for pkg in ${packageRoots(home).map(shellQuote).join(' ')}; do
  [ -f "$pkg/dist/$target" ] && [ -r "$pkg/dist/$target" ] || continue
  for bun in "$pkg"/node_modules/@oven/bun-*/bin/bun "${'${pkg%/*}'}"/@oven/bun-*/bin/bun; do
    [ -f "$bun" ] && [ -x "$bun" ] || continue
    "$bun" --version >/dev/null 2>&1 || continue
    exec "$bun" --no-env-file "$pkg/dist/$target" "$@"
  done
  for bun in ${[...new Set(interpreters)].map(shellQuote).join(' ')}; do
    [ -f "$bun" ] && [ -x "$bun" ] || continue
    version=$("$bun" --version 2>/dev/null) || continue
    case $version in
      0.*|1.[0-3].*|1.[0-3]-*) continue ;;
      [0-9]*.*) ;;
      *) continue ;;
    esac
    exec "$bun" --no-env-file "$pkg/dist/$target" "$@"
  done
done
echo 'team: no installed TeamCLI program and Bun found for this seat' >&2
exit 127
`;
}

/** Publish beside the account's TeamCLI state. Each replacement is complete before a live hook
 * can read it. Retained daemon copies can publish, but are never a candidate for execution. */
export function installSeatProgram(home: string = homedir(), cli = entry): boolean {
  if (cli.endsWith('.ts')) return true;
  const path = seatProgramPath(home);
  const folder = dirname(path);
  const content = scriptFor(home);
  const owner = process.getuid?.();
  try {
    for (const dir of [join(home, '.config'), machineConfigDir(home), folder]) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false; }
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== owner || (stat.mode & 0o022) !== 0) return false;
    }
    try {
      const current = lstatSync(path);
      if (!current.isFile() || current.uid !== owner || current.nlink !== 1 || (current.mode & 0o777) !== 0o600) return false;
      if (current.size === Buffer.byteLength(content) && readStateFile(path, 16 * 1024, folder) === content) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    try { writeStateFile(path, content, { root: folder }); }
    catch {
      // Another launch of the same installed build may already have published these bytes.
      if (readStateFile(path, 16 * 1024, folder) !== content) return false;
    }
    return true;
  } catch {
    return false;
  }
}
