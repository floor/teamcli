// Direct daemon requests, without the command line parser or a live hub.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Api } from '../src/api.ts';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { machine } from './sandbox.ts';

let place: Paths;
let config: Config;
let store: Store;
let seats: Seats;
let post: Post;
let api: Api;
let cwd: string;

beforeEach(() => {
  const box = machine();
  cwd = box.root;
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: cwd, lab: 'claude' });
  store = new Store(place.db);
  const turns = new Turns(place.turns);
  seats = new Seats({ config, store, turns, paths: place });
  post = new Post({ config, store, seats, hub: null });
  api = new Api({ config, store, seats, turns, post, paths: place, stop: () => {} });
});

afterEach(() => {
  post.close();
  seats.close();
  store.close();
});

test('a remote send names the entity with no local sender', async () => {
  mkdirSync(join(place.home, 'other'));
  writeFileSync(join(place.home, 'other/entity.yaml'), 'machines: { far: {} }\nteams: { remote: far }\n');
  const reply = await api.answer({ command: 'send', args: { seat: 'lead@remote', text: 'hello' }, cwd, pid: 0 });
  expect(reply).toMatchObject({ ok: false, error: 'no local team in entity other can send to remote' });
});

test('remove distinguishes an empty successor from an omitted one', async () => {
  config.addSeat(config.team('demo'), { name: 'helper', role: 'builder', lab: 'claude' });
  const remove = (args: Record<string, unknown>) => api.answer({ command: 'remove', args, cwd, pid: 0 });
  for (const seat of ['helper@demo', 'lead@demo']) {
    for (const successor of ['', null, false]) {
      expect(await remove({ seat, successor })).toMatchObject({ ok: false, error: '--successor needs a seat name' });
    }
  }
  expect(config.team('demo').seats.helper).toBeDefined();
  expect(await remove({ seat: 'lead@demo' })).toMatchObject({ ok: false, error: 'lead is the lead of demo' });
  expect(await remove({ seat: 'helper@demo' })).toMatchObject({ ok: true });
  expect(config.team('demo').seats.helper).toBeUndefined();
});

test('a 0.5 label is only metadata and never a native sender or a wait permission', async () => {
  const request = (command: string, args: Record<string, unknown>, mark?: string) =>
    api.answer({ command, args, cwd, pid: 0, mark });
  const args = { seat: 'lead@demo', text: 'hello', legacy: 'lead@old' };
  expect(await request('send', { ...args, legacy: 'lead@old@demo' })).toMatchObject({ ok: false });
  expect(await request('send', { ...args, task: true })).toMatchObject({ ok: false });
  expect(store.inbox('demo', 'lead', true)).toHaveLength(0);
  expect(await request('send', args)).toMatchObject({ ok: true });
  const { id } = store.inbox('demo', 'lead', true)[0]!;
  expect(await request('send answer', { id, legacy: 'other@old' })).toMatchObject({ ok: false });
  expect(await request('send answer', { id })).toMatchObject({ ok: false });
  store.beginTurn({ team: 'demo', seat: 'lead', mark: 'native', cli: 'claude', account: 'a', brief: '', lab: 'claude', messages: [] });
  expect(await request('send answer', { id, legacy: args.legacy }, 'native')).toMatchObject({ ok: false });
  expect(await request('send', { ...args, seat: 'team@demo' }, 'native')).toMatchObject({ ok: true });
  expect(store.inbox('demo', 'team', true)[0]!.sender).toBe('lead@demo');
});
