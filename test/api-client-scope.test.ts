import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api, type Request } from '../src/api.ts';
import { Config } from '../src/config.ts';
import { paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { hash, shortId, Store } from '../src/store.ts';

for (const mode of ['off', 'on'] as const) {
  describe(`client team scope with security.callers ${mode}`, () => {
    let home: string;
    let otherRoot: string;
    let api: Api;
    let store: Store;
    let seats: Seats;
    let post: Post;

    const asClient = (command: string, args: Request['args'] = {}) =>
      api.answer({ command, args, cwd: otherRoot, pid: 0, client: 'fake-alpha-token' });
    const asSeat = (command: string, args: Request['args'] = {}) =>
      api.answer({ command, args, cwd: otherRoot, pid: 0, mark: 'fake-alpha-turn' });

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 't1-client-scope-'));
      const place = paths({ HOME: home, TEAM_MACHINE: 'local' });
      const config = new Config(place);
      for (const team of ['alpha', 'beta']) {
        const root = join(home, team);
        mkdirSync(root);
        config.createTeam({ team, entity: 'example', root, lab: 'claude' });
      }
      otherRoot = join(home, 'beta');
      config.setPolicy(config.team('alpha'), 'entity', null, 'security.callers', mode);
      store = new Store(place.db);
      for (const name of ['alpha', 'beta']) {
        store.addClient({
          name, entity: 'example', token: hash(`fake-${name}-token`), secret: 'fake-secret', url: null,
          allow: ['send', 'reply', 'status', 'usage', 'events'], teams: [name],
        });
      }
      store.beginTurn({ team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'fake-account', brief: 'test', mark: 'fake-alpha-turn', messages: [] });
      const turns = new Turns(place.turns);
      seats = new Seats({ config, store, turns, paths: place, readKey: async () => { throw new Error('the test must not read a credential'); } });
      post = new Post({ config, store, seats, hub: null });
      api = new Api({ config, store, seats, turns, post, paths: place, stop: () => {} });
    });

    afterEach(() => {
      post.close();
      seats.close();
      store.close();
      rmSync(home, { recursive: true });
    });

    test('a send and its answer belong to an allowed team', async () => {
      expect(await asClient('send', { seat: 'lead@beta', text: 'blocked' })).toMatchObject({
        ok: false, error: 'refused: the client alpha may not run "send" on beta',
      });
      expect(store.waiting('beta', 'lead')).toEqual([]);
      expect(await asClient('send', { seat: 'lead', text: 'allowed' })).toMatchObject({ ok: true, result: { to: 'lead@alpha' } });
      const [sent] = store.waiting('alpha', 'lead');
      expect(sent).toMatchObject({ sender: 'team@alpha', text: 'allowed' });
      expect(await asClient('send answer', { id: sent!.id })).toMatchObject({ ok: true, result: { state: 'waiting' } });

      const { id } = store.enqueue({ team: 'beta', seat: 'lead', sender: 'team@beta', text: 'another sender’s message' });
      const turn = store.beginTurn({ team: 'beta', seat: 'lead', lab: 'claude', cli: 'claude', account: 'fake-account', brief: 'test', mark: 'fake-beta-turn', messages: [id] });
      store.endTurn(turn.id, { outcome: 'done', text: 'beta’s answer', tokens: 10, answered: true });
      expect(await asClient('send answer', { id })).toMatchObject({
        ok: false, error: 'refused: the client alpha may not run "send answer" on beta',
      });
    });

    test('a reply can only go to a sender in an allowed team', async () => {
      const outside = store.enqueue({ team: 'alpha', seat: 'team', sender: 'lead@beta', text: 'from beta' });
      expect(await asClient('reply', { id: shortId(outside.id), text: 'blocked' })).toMatchObject({
        ok: false, error: 'refused: the client alpha may not run "reply" on beta',
      });
      expect(store.waiting('beta', 'lead')).toEqual([]);

      const inside = store.enqueue({ team: 'alpha', seat: 'team', sender: 'lead@alpha', text: 'from alpha' });
      expect(await asClient('reply', { id: shortId(inside.id), text: 'allowed' })).toMatchObject({ ok: true, result: { to: 'lead@alpha' } });
      expect(store.waiting('alpha', 'lead')).toEqual([expect.objectContaining({ sender: 'team@alpha', replyTo: inside.id })]);
    });

    test('status is scoped to allowed teams and reports only the client’s own delivery failures', async () => {
      expect(await asClient('status', { team: 'beta' })).toMatchObject({
        ok: false, error: 'refused: the client alpha may not run "status" on beta',
      });
      for (const args of [{}, { team: 'alpha' }, { all: true }]) {
        expect(await asClient('status', args)).toEqual({ ok: true, result: [expect.objectContaining({ team: 'alpha' })] });
      }
      expect(await asSeat('status', { all: true })).toEqual({
        ok: true, result: [expect.objectContaining({ team: 'alpha' }), expect.objectContaining({ team: 'beta' })],
      });

      store.clientSent('alpha', 0, 'alpha webhook failed');
      store.clientSent('beta', 0, 'beta webhook failed');
      expect(await asClient('status clients')).toEqual({
        ok: true, result: [expect.objectContaining({ name: 'alpha', failing: 'alpha webhook failed' })],
      });
      expect(await asSeat('status clients')).toEqual({
        ok: true, result: [expect.objectContaining({ name: 'alpha' }), expect.objectContaining({ name: 'beta' })],
      });
    });

    test('events filter the team before either limit and usage excludes clients', async () => {
      store.atomic(() => {
        store.event('activity.global', null, null, {});
        for (let i = 0; i < 1000; i += 1) store.event('activity.beta', 'beta', 'lead', {});
        store.event('activity.alpha', 'alpha', 'lead', {});
        for (let i = 0; i < 50; i += 1) store.event('activity.beta', 'beta', 'lead', {});
      });
      for (const args of [{}, { after: '0' }]) {
        expect(await asClient('events', { type: 'activity', ...args })).toEqual({
          ok: true, result: [expect.objectContaining({ team: 'alpha', type: 'activity.alpha' })],
        });
      }
      expect(await asSeat('events', { type: 'activity.global' })).toEqual({
        ok: true, result: [expect.objectContaining({ team: null, type: 'activity.global' })],
      });
      expect(await asClient('usage')).toMatchObject({ ok: false, error: 'refused: usage is account-wide and has no team scope' });
      expect(await asSeat('usage')).toMatchObject({ ok: true });
    });
  });
}
