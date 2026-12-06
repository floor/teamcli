// A team `team init` makes starts on at-least-once delivery: there is no older process of the root
// to prove against and no old mail to migrate. A folder that held a team before keeps its dark
// floor, and a live actor below the floor still refuses.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInit } from '../src/commands/init.ts';
import { activate, floorState } from '../src/queue/floor.ts';
import { installKey } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

let base: string;
let home: string;
let project: string;
const owner = { kind: 'owner' } as const;
const sources = () => ({ loggedIn: () => false, registryHome: home });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-init-floor-')));
  home = join(base, 'home');
  project = join(base, 'acme');
  mkdirSync(home);
  mkdirSync(project);
  installKey(home, JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'key.json'), 'utf8')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project, env: gitEnv() });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test('a new team starts active, with no daemon up, and its floor is kept out of git', async () => {
  const io = testIo(project, owner);
  expect(await runInit([], io, home, undefined, sources())).toBe(0);
  expect(floorState(project, home).kind).toBe('active');
  expect(readFileSync(join(project, '.git', 'info', 'exclude'), 'utf8')).toContain('.agents/queues/\n');
  expect(readFileSync(join(project, '.agents', 'team.log'), 'utf8')).toContain('starts on at-least-once delivery');
});

for (const earlier of ['send-drops', 'send-stamped', 'messages', 'team.state.json']) {
  test(`a folder holding ${earlier} from an earlier team stays dark`, async () => {
    mkdirSync(join(project, '.agents'), { recursive: true });
    if (earlier.endsWith('.json')) writeFileSync(join(project, '.agents', earlier), '{}\n');
    else mkdirSync(join(project, '.agents', earlier));
    expect(await runInit([], testIo(project, owner), home, undefined, sources())).toBe(0);
    expect(floorState(project, home).kind).toBe('dark');
  });
}

test('a new root is still refused by a live actor below the floor, and nothing is written', () => {
  const outcome = activate(project, {
    home,
    build: null,
    newRoot: true,
    actors: () => [{ kind: 'daemon', name: 'daemon', pid: 1, build: null, level: 2 }],
  });
  expect(outcome.kind).toBe('refused');
  expect(floorState(project, home).kind).toBe('dark');
});

test('without newRoot, activation still needs a live daemon', () => {
  const outcome = activate(project, { home, build: null, actors: () => [] });
  expect(outcome).toMatchObject({ kind: 'refused', why: 'no live daemon reports a level' });
});
