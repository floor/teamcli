// The webhook, against a receiver of its own: order, the secret, a receiver that fails, and teams.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../src/config.ts';
import { paths } from '../src/paths.ts';
import { Store } from '../src/store.ts';
import { Webhooks, type PublicEvent } from '../src/webhook.ts';
import { machine, until } from './sandbox.ts';

const got: { event: PublicEvent; secret: string | null }[] = [];
let down = false;
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(request) {
    if (down) return new Response('no', { status: 503 });
    got.push({ event: await request.json() as PublicEvent, secret: request.headers.get('x-team-secret') });
    return new Response('ok');
  },
});
afterAll(() => server.stop(true));

let store: Store;
let hooks: Webhooks;
beforeEach(() => {
  const box = machine();
  const place = paths(box.env);
  const config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  mkdirSync(join(box.root, 'other'));
  config.createTeam({ team: 'other', entity: 'cedar', root: join(box.root, 'other'), lab: 'claude' });
  store = new Store(place.db);
  store.event('before', 'demo', null, {}); // before the client: never sent
  hooks = new Webhooks({ store, config });
  store.addClient({ name: 'n8n', entity: 'cedar', token: 'hash', url: `http://127.0.0.1:${server.port}/hook`, secret: 's3cret', allow: [], teams: ['demo'] });
  got.length = 0;
  down = false;
});

describe('the webhook', () => {
  test('sends each new event of its teams, in order, with the secret and the entity', async () => {
    store.event('seat.state', 'demo', 'lead', { to: 'working' });
    store.event('seat.state', 'other', 'lead', { to: 'working' });
    store.event('usage', null, null, { account: 'a', used: 0.5 });
    store.event('alarm.opened', 'demo', 'lead', { reason: 'the moon is full' });
    await until('four events sent', () => store.clients()[0]!.sent === store.events().at(-1)!.id);
    expect(got.map(({ event }) => [event.type, event.team])).toEqual([['seat.state', 'demo'], ['usage', null], ['alarm.opened', 'demo']]);
    expect(got[2]).toMatchObject({ secret: 's3cret', event: { entity: 'cedar', seat: 'lead', data: { reason: 'the moon is full' } } });
    expect(got[2]!.event.at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  test('a receiver that fails is marked, holds the rest back, and gets them in order at the next tick', async () => {
    down = true;
    store.event('alarm.opened', 'demo', 'lead', {});
    await until('failing', () => store.clients()[0]!.failing !== null);
    expect(store.clients()[0]).toMatchObject({ failing: expect.stringContaining('got HTTP 503') });
    store.event('alarm.closed', 'demo', 'lead', {});
    await hooks.deliver(false); // a new event does not try a failing client again
    down = false;
    await hooks.deliver(false);
    expect(got).toEqual([]);
    await hooks.deliver(true); // the tick
    expect(got.map(({ event }) => event.type)).toEqual(['alarm.opened', 'alarm.closed']);
    expect(store.clients()[0]).toMatchObject({ failing: null, failed: null });
  });

  test('a receiver that does not answer is a failure too', async () => {
    store.removeClient('n8n');
    store.addClient({ name: 'gone', entity: 'cedar', token: 'h2', url: 'http://127.0.0.1:9/nowhere', secret: 's', allow: [], teams: ['demo'] });
    store.event('alarm.opened', 'demo', 'lead', {});
    await until('failing', () => store.clients()[0]!.failing !== null);
    expect(store.clients()[0]!.failing).toContain('was not sent');
  });
});
