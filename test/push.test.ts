// team config push: the entity's settings copied to another machine, through a fake ssh.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { push } from '../src/push.ts';
import { machine, type Machine } from './sandbox.ts';

const before = { ...process.env };
let box: Machine;
let place: Paths;
let config: Config;
const entityFile = () => join(place.home, 'cedar/entity.yaml');
function machines(value: Record<string, unknown>): void {
  const doc = parseDocument(readFileSync(entityFile(), 'utf8'));
  for (const [name, one] of Object.entries(value)) doc.setIn(['machines', name], one);
  writeFileSync(entityFile(), doc.toString());
}
const far = (...parts: string[]) => join(box.home, 'far', 'me@far', '.team', 'cedar', ...parts);

beforeEach(() => {
  box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  writeFileSync(join(place.home, 'cedar/recipes.yaml'), 'claude: { cli: claude, model: claude-opus-5-5, account: a }\n');
  machines({ far: { ssh: 'me@far' }, cold: {}, gone: { ssh: 'nobody@unreachable' } });
});
afterEach(() => {
  Object.assign(process.env, before);
});

describe('config push', () => {
  test('copies entity.yaml, recipes.yaml and roles/ into ~/.team/<entity> there, with ssh that never asks', async () => {
    const done = await push(config, 'cedar', 'far');
    expect(done).toEqual({ host: 'far', to: 'me@far:~/.team/cedar', files: ['entity.yaml', 'recipes.yaml', 'roles'], stale: [] });
    expect(readFileSync(far('entity.yaml'), 'utf8')).toBe(readFileSync(entityFile(), 'utf8'));
    expect(readFileSync(far('recipes.yaml'), 'utf8')).toBe(readFileSync(join(place.home, 'cedar/recipes.yaml'), 'utf8'));
    expect(readdirSync(far('roles')).sort()).toEqual(config.roles('cedar').sort());
    expect(existsSync(far('teams'))).toBe(false); // a team file stays on the machine that runs it
    const calls = readFileSync(join(box.home, 'ssh-calls.log'), 'utf8').trim().split('\n');
    expect(calls.every((call) => call.startsWith('-o BatchMode=yes -o ConnectTimeout=15 me@far '))).toBe(true);
  });

  test('names the roles there that are not here, and deletes none', async () => {
    mkdirSync(far('roles', 'old-role'), { recursive: true });
    expect((await push(config, 'cedar', 'far')).stale).toEqual(['old-role']);
    expect(existsSync(far('roles', 'old-role'))).toBe(true);
  });

  test('refuses an unknown machine, one with no ssh, this one, and says why ssh failed', async () => {
    await expect(push(config, 'cedar', 'moon')).rejects.toThrow('cedar has no machine "moon"');
    await expect(push(config, 'cedar', 'cold')).rejects.toThrow('machines.cold in entity.yaml gives no ssh address');
    await expect(push(config, 'cedar', config.thisMachine(config.entity('cedar'))!)).rejects.toThrow('is this machine');
    await expect(push(config, 'cedar', 'gone')).rejects.toThrow('ssh nobody@unreachable failed: ssh: connect to host unreachable port 22: Connection refused');
  });

  test('runs only where the originals are: the machine of the coordinator\'s team', async () => {
    const doc = parseDocument(readFileSync(entityFile(), 'utf8'));
    doc.set('coordinator', 'boss@hq');
    doc.setIn(['teams', 'hq'], 'far');
    writeFileSync(entityFile(), doc.toString());
    await expect(push(config, 'cedar', 'far')).rejects.toThrow('the originals of cedar are on far, not on this machine');
  });
});
