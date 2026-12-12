import { lstatSync, realpathSync } from 'node:fs';
import { mkdirSync } from '../host/guarded-fs.ts';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { callerOf, callerVerdict, isOwner, standingOf } from '../caller.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { TEAM_FILE, findRoot } from '../file/load.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { Io } from '../io.ts';
import { addressedTeam } from '../registry/binding.ts';
import { withLock, writeAtomic } from '../state.ts';

function entry(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Copy the registry's exact YAML to its own checkout. Never read a linked destination. */
export function runConfigExport(io: Io, apply: boolean, home = homedir(), env = process.env): number {
  const fail = (why: string) => {
    io.stderr(`team config export: ${why}\n`);
    return 1;
  };
  try {
    const binding = addressedTeam(home, io.cwd, undefined, io);
    if (binding.kind === 'ambiguous' || binding.kind === 'unreadable') return fail(binding.message);
    const root = binding.kind === 'bound' ? binding.team.root : findRoot(io.cwd);
    if (root === null) return fail('no team is registered here');
    if (realpathSync(root) !== root) return fail('the registered path no longer names the team root');
    const file = join(root, TEAM_FILE);
    const dir = dirname(file);
    const inspect = () => {
      const parent = entry(dir);
      if (parent !== null && !parent.isDirectory()) throw new Error(`${dir} is not a directory`);
      const target = parent === null ? null : entry(file);
      if (target !== null && !target.isFile()) throw new Error(`${file} is not a regular file`);
      const loaded = readTeamConfig(root, { home, env });
      if (!loaded.ok || loaded.source !== 'registry' || loaded.root !== root) {
        throw new Error('there is no readable authoritative registry record for this checkout');
      }
      const caller = callerOf(io, loaded.team.session);
      const exportLite = isLite({ home, root, env: io.env, team: loaded.team });
      if (exportLite) noteLiteOnce({ home, root, env: io.env, team: loaded.team }, io);
      if (!isOwner(caller) && !exportLite && !(caller.kind === 'seat' && !caller.confined && isLeadSeat(loaded.team, caller.name)
        && callerVerdict(caller, caller.name, standingOf(dir, loaded.team.session, caller)).kind === 'ok')) {
        throw new Error('only the owner or a placed lead of this team exports its configuration');
      }
      return { loaded, parent };
    };
    const plan = inspect();
    if (plan.loaded.leftover?.matches === true) {
      io.stdout(`${file} already matches the registry\n`);
      return 0;
    }
    if (!apply) {
      io.stdout(`would export the registry record to ${file}; run team config export --apply to write it\n`);
      return 0;
    }
    if (plan.parent === null) mkdirSync(dir, { mode: 0o700 });
    return withLock(dir, () => {
      const { loaded } = inspect();
      if (loaded.leftover?.matches !== true) writeAtomic(file, loaded.text);
      io.stdout(`exported the registry record to ${file}\n`);
      return 0;
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
