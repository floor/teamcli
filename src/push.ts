// `team config push <host>`: the coordinator's machine holds the original of entity.yaml,
// recipes.yaml and roles/, and copies them to another machine of the entity (design, section 6).
// One tar stream over ssh; ssh never asks a question, so a missing key is an error, not a prompt.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { UserError } from './errors.ts';
import { which } from './process.ts';
import { WITH_AGENT } from './runner.ts';

const SSH = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

/** A word for the far shell, quoted whole. */
const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

export interface Pushed {
  host: string;
  to: string;
  files: string[];
  /** Roles there that are not here: a push adds and replaces, and never deletes. */
  stale: string[];
}

export async function push(config: Config, entityName: string, host: string): Promise<Pushed> {
  const entity = config.entity(entityName);
  const here = config.thisMachine(entity);
  const coordinatorTeam = entity.coordinator?.split('@')[1];
  const originals = coordinatorTeam === undefined ? here : entity.teams[coordinatorTeam];
  if (here === undefined || originals !== here) {
    throw new UserError(`the originals of ${entityName} are on ${originals ?? 'the coordinator\'s machine'}, not on this machine`, `run team config push there`);
  }
  if (host === here) throw new UserError(`${host} is this machine`);
  const machine = entity.machines[host];
  if (machine === undefined) throw new UserError(`${entityName} has no machine "${host}"`, `its machines: ${Object.keys(entity.machines).join(', ')}`);
  if (machine.ssh === undefined) throw new UserError(`machines.${host} in entity.yaml gives no ssh address`, 'add one, such as ssh: user@host');
  const ssh = which('ssh');
  const tar = which('tar');
  if (ssh === null || tar === null) throw new UserError('ssh and tar must be on the PATH');

  const files = ['entity.yaml', 'recipes.yaml', 'roles'].filter((name) => existsSync(join(entity.dir, name)));
  const to = `.team/${entityName}`;
  const env = Object.fromEntries(WITH_AGENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));

  const listed = Bun.spawn([ssh, ...SSH, machine.ssh, `ls -1 ${quote(`${to}/roles`)} 2>/dev/null; exit 0`], { env, stdout: 'pipe', stderr: 'pipe' });
  const [there, listErr, listCode] = await Promise.all([new Response(listed.stdout).text(), new Response(listed.stderr).text(), listed.exited]);
  if (listCode !== 0) throw new UserError(`ssh ${machine.ssh} failed: ${listErr.trim() || `exit ${listCode}`}`);
  const ours = new Set(config.roles(entityName));
  const stale = there.split('\n').map((line) => line.trim()).filter((name) => name !== '' && !ours.has(name));

  const packed = Bun.spawn([tar, '-C', entity.dir, '-cf', '-', ...files], { env, stdout: 'pipe', stderr: 'pipe' });
  const sent = Bun.spawn([ssh, ...SSH, machine.ssh, `mkdir -p ${quote(to)} && tar -C ${quote(to)} -xf -`], { env, stdin: packed.stdout, stdout: 'ignore', stderr: 'pipe' });
  const [packCode, sendErr, sendCode] = await Promise.all([packed.exited, new Response(sent.stderr).text(), sent.exited]);
  if (packCode !== 0) throw new UserError(`tar could not read ${entity.dir}: ${(await new Response(packed.stderr).text()).trim()}`);
  if (sendCode !== 0) throw new UserError(`the copy to ${host} failed: ${sendErr.trim() || `exit ${sendCode}`}`);
  return { host, to: `${machine.ssh}:~/${to}`, files, stale };
}
