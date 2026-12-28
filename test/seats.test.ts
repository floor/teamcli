import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { sameModel, Seats } from '../src/seats.ts';
import type { Key } from '../src/secrets.ts';
import { Store, type SeatState } from '../src/store.ts';
import { machine, proveLabs, restoreEnv, until, type Machine } from './sandbox.ts';

const before = { ...process.env };
let box: Machine;
let place: Paths;
let config: Config;
let store: Store;
let seats: Seats;
let key: Key;

const open = async (): Promise<void> => {
  store = new Store(place.db);
  seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place, readKey: async () => key });
  await seats.open();
};

beforeEach(async () => {
  box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  key = { ok: true, value: 'made-up' };
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  await open();
  proveLabs(store, config);
});
afterEach(async () => {
  try {
    seats?.close();
    if (store) {
      for (const turn of store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch { /* it ended */ }
    }
  } finally {
    restoreEnv(before);
  }
});

const team = () => config.team('demo');
const state = (seat = 'lead') => store.seat('demo', seat)!.state;
const is = (wanted: SeatState, seat = 'lead') => until(`${seat} to be ${wanted}`, () => state(seat) === wanted);
const send = (text: string, seat = 'lead') => seats.send(team(), seat, 'a person', text).word;
const turns = (seat = 'lead') => store.turns('demo', seat, 50);
const answered = async (count: number, seat = 'lead') => {
  await until(`${count} turns of ${seat}`, () => turns(seat).filter((turn) => turn.ended !== null).length >= count);
  return turns(seat).at(-1)!;
};
const git = (...args: string[]) => {
  const done = spawnSync('git', ['-C', box.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (done.status !== 0) throw new Error(done.stderr);
};
const repository = () => {
  git('init', '-q');
  writeFileSync(join(box.root, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'first');
};

describe('a seat', () => {
  test('holds messages while it is stopped, and answers them in one turn when it is up', async () => {
    expect(send('one')).toBe('held: stopped');
    expect(send('two')).toBe('held: stopped');
    seats.up(team());
    const turn = await answered(1);
    expect(turn).toMatchObject({ outcome: 'done', text: 'ok: two', model: 'claude-opus-5-5' });
    expect(store.messagesOf(turn.id).map((message) => message.text)).toEqual(['one', 'two']);
    expect(state()).toBe('idle');
    expect(seats.status(team())[0]).toMatchObject({ seat: 'lead', waiting: 0, turn: null, effort: 'high', oldBrief: false });
  });

  test('gets a changed brief once, as the head of its next turn, and shows `old brief` until a new conversation', async () => {
    seats.up(team());
    send('one');
    await answered(1);
    const file = join(place.home, 'cedar/roles/lead/brief.md');
    writeFileSync(file, 'A new brief: answer in French.\n');
    expect(seats.status(team())[0]!.oldBrief).toBe(true);
    send('two');
    const second = await answered(2);
    const input = (turn: { id: number }) => readFileSync(join(place.turns, 'demo', 'lead', `${turn.id}.in`), 'utf8');
    expect(input(second)).toStartWith('Your role brief has changed since this conversation began.');
    expect(input(second)).toContain('A new brief: answer in French.');
    send('three');
    expect(input(await answered(3))).not.toContain('Your role brief has changed');
    expect(seats.status(team())[0]!.oldBrief).toBe(true);
    await seats.restart(team(), 'lead', { fresh: true, now: true });
    send('four');
    await answered(4);
    expect(seats.status(team())[0]!.oldBrief).toBe(false);
  });

  test('keeps its conversation from turn to turn, through down and up', async () => {
    seats.up(team());
    send('hello');
    await answered(1);
    await seats.down(team(), undefined, false);
    seats.up(team());
    send('recall');
    expect((await answered(2)).text).toBe('2');
  });

  test('a message during a turn is queued for the next one', async () => {
    seats.up(team());
    send('sleep 400');
    await is('working');
    expect(send('later')).toBe('queued');
    expect((await answered(2)).text).toBe('ok: later');
  });

  test('down lets the turn end; down --now cuts it, and its message runs again', async () => {
    seats.up(team());
    send('sleep 400');
    await is('working');
    await seats.down(team(), 'lead', false);
    expect(state()).toBe('stopped');
    expect((await answered(1)).outcome).toBe('done');
    expect(state()).toBe('stopped');

    seats.up(team());
    send('sleep 600');
    await is('working');
    await seats.down(team(), 'lead', true);
    expect(turns().at(-1)).toMatchObject({ outcome: 'cut' });
    expect(store.waiting('demo', 'lead')).toHaveLength(1);
    seats.up(team());
    const again = await answered(3);
    expect(again).toMatchObject({ outcome: 'done', text: 'ok: sleep 600' });
    expect(readFileSync(new Turns(place.turns).file(again, 'in'), 'utf8')).toStartWith('Your last turn was cut');
  });

  test('a turn that breaks is tried once more, then the seat has failed, and restart clears it', async () => {
    seats.up(team());
    send('crash');
    await is('failed');
    expect(turns().map((turn) => turn.outcome)).toEqual(['error', 'error']);
    expect(store.seat('demo', 'lead')!.reason).toBe('fake: it broke');
    expect(send('more')).toBe('held: failed, fake: it broke');
    expect(await seats.restart(team(), 'lead', { fresh: false, now: false })).toEqual({ when: 'now' });
    expect(await answered(3)).toMatchObject({ outcome: 'done', text: 'ok: more' });
  });

  test('a limit, a sign-in and a wrong model each stop it, with the reason', async () => {
    for (const [word, wanted, reason] of [
      ['limit', 'out of quota', 'Usage limit reached'], ['login', 'blocked', '/login'], ['othermodel', 'blocked', 'got another-model'],
    ] as const) {
      store.removeSeat('demo', 'lead');
      store.clearLimit('anthropic-main'); // the limit of the first round is the account's
      seats.up(team());
      send(word);
      await is(wanted);
      expect(store.seat('demo', 'lead')!.reason).toContain(reason);
      expect(store.waiting('demo', 'lead')).toHaveLength(1);
    }
  });

  test('a conversation the CLI lost is started again by itself', async () => {
    seats.up(team());
    store.setConversation('demo', 'lead', 'never-was', null, { cli: 'claude', cwd: box.root, realpath: box.root });
    send('hello');
    expect((await answered(2)).outcome).toBe('done');
    expect(state()).toBe('idle');
  });

  test('a DeepSeek lead uses its endpoint and a Codex add checks only the requested seat', async () => {
    const file = join(place.home, 'cedar/recipes.yaml');
    writeFileSync(file, readFileSync(file, 'utf8') +
      'deep: { cli: claude, model: deepseek, account: d, endpoint: https://deep.example.test, key: { store: sops, item: fake } }\n' +
      'sol: { cli: codex, model: gpt-test, account: o }\n');
    config.setSeat(team(), 'lead', 'lab', 'deep');
    proveLabs(store, config);
    store.clearProof('cedar', 'claude');
    seats.up(team());
    send('endpoint');
    expect(await answered(1)).toMatchObject({ lab: 'deep', text: 'https://deep.example.test' });
    await seats.add(team(), { name: 'builder', role: 'builder', lab: 'sol' });
    expect(state('builder')).toBe('idle');
    store.clearProof('cedar', 'sol');
    await expect(seats.add(team(), { name: 'next', role: 'builder', lab: 'sol' }))
      .rejects.toThrow('next@demo: sol is not proved yet');
    expect(team().seats.next).toBeUndefined();
  });

  test('a key that cannot be read blocks the seat before a turn begins, and it moves', async () => {
    await seats.add(team(), { name: 'g', role: 'lead', lab: 'glm' });
    key = { ok: false, reason: 'key glm-api-key: the keychain lookup failed' };
    send('hello', 'g');
    // Even a slow observer that first checks after fallback must see why the seat moved.
    const answer = await answered(1, 'g');
    const events = store.events().filter((event) => event.seat === 'g');
    expect(events.filter((event) => event.type === 'seat.swapped' ||
      (event.type === 'seat.state' && event.data.to === 'blocked'))).toMatchObject([
      { type: 'seat.state', data: { to: 'blocked', reason: key.reason } },
      { type: 'seat.swapped', data: { from: 'glm', to: 'claude' } },
    ]);
    expect(answer).toMatchObject({ lab: 'claude', outcome: 'done', text: 'ok: hello' });
    expect(turns('g')).toHaveLength(1); // none ran on glm
  });
});

describe('restart', () => {
  test('waits for the running turn; --fresh forgets the conversation', async () => {
    seats.up(team());
    send('sleep 400');
    await is('working');
    expect(await seats.restart(team(), 'lead', { fresh: true, now: false })).toEqual({ when: 'after its turn' });
    expect((await answered(1)).outcome).toBe('done');
    send('recall');
    expect((await answered(2)).text).toBe('1');
  });

  test('--now cuts the turn and runs its message again', async () => {
    seats.up(team());
    send('sleep 500');
    await is('working');
    expect(await seats.restart(team(), 'lead', { fresh: false, now: true })).toEqual({ when: 'now' });
    await answered(2);
    expect(turns().map((turn) => turn.outcome)).toEqual(['cut', 'done']);
  });
});

describe('add, swap and remove', () => {
  test('a builder gets its own worktree, which is kept while it holds changes', async () => {
    repository();
    const folder = join(place.worktrees, 'demo/builder');
    await seats.add(team(), { name: 'builder', role: 'builder', lab: 'claude' });
    send('where', 'builder');
    expect((await answered(1, 'builder')).text).toBe(folder);
    writeFileSync(join(folder, 'new.txt'), 'work');
    expect(await seats.remove(team(), 'builder')).toEqual({ kept: folder });
    expect(store.seat('demo', 'builder')).toBeNull();
    await seats.add(team(), { name: 'builder', role: 'builder', lab: 'claude' });
    expect(readFileSync(join(folder, 'new.txt'), 'utf8')).toBe('work');
  });

  test('a lead handoff validates the successor and keeps a dirty worktree', async () => {
    repository();
    await seats.add(team(), { name: 'maker', role: 'builder', lab: 'claude' });
    const file = join(place.home, 'cedar/teams/demo.yaml');
    const before = readFileSync(file, 'utf8').replace('lead: lead', 'lead: maker');
    writeFileSync(file, before);
    const folder = join(place.worktrees, 'demo/maker');
    writeFileSync(join(folder, 'a.txt'), 'unfinished');
    for (const successor of ['maker', 'absent']) {
      await expect(seats.remove(team(), 'maker', successor)).rejects.toThrow('successor');
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(state('maker')).toBe('idle');
    }
    await expect(seats.remove(team(), 'lead', 'maker')).rejects.toThrow('not the lead');
    const entity = join(place.home, 'cedar/entity.yaml');
    const original = readFileSync(entity, 'utf8');
    writeFileSync(entity, original + 'coordinator: maker@demo\n');
    await expect(seats.remove(team(), 'maker', 'lead')).rejects.toThrow('coordinator');
    expect(state('maker')).toBe('idle');
    writeFileSync(entity, original);
    const remove = config.removeSeat.bind(config);
    config.removeSeat = (...args) => {
      // A file editor withdraws the proposed successor just before the atomic roster update.
      const doc = parseDocument(before);
      doc.deleteIn(['seats', 'lead']);
      writeFileSync(file, doc.toString());
      return remove(...args);
    };
    try {
      await expect(seats.remove(team(), 'maker', 'lead')).rejects.toThrow('successor');
      expect(state('maker')).toBe('idle');
      expect(team().lead).toBe('maker');
    } finally {
      config.removeSeat = remove;
      writeFileSync(file, before);
    }
    const stale = team();
    expect(await seats.remove(team(), 'maker', 'lead@demo')).toEqual({ kept: folder });
    await expect(seats.remove(stale, 'lead')).rejects.toThrow('is the lead');
    expect(team().lead).toBe('lead');
    expect(team().seats.maker).toBeUndefined();
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('unfinished');
  });

  test('a clean worktree goes with its seat', async () => {
    repository();
    await seats.add(team(), { name: 'builder', role: 'builder', lab: 'claude' });
    expect(await seats.remove(team(), 'builder')).toEqual({ kept: null });
    expect(existsSync(join(place.worktrees, 'demo/builder'))).toBe(false);
  });

  test('a swap cuts the turn, hands over the work, and finishes the message on the new lab', async () => {
    repository();
    await seats.add(team(), { name: 'builder', role: 'builder', lab: 'claude' });
    writeFileSync(join(place.worktrees, 'demo/builder/a.txt'), 'two\n');
    send('hello', 'builder');
    await answered(1, 'builder');
    send('sleep 500', 'builder');
    await is('working', 'builder');
    expect(await seats.swap(team(), 'builder', 'glm')).toEqual({ from: 'claude', to: 'glm' });
    const turn = await answered(3, 'builder');
    expect(turn).toMatchObject({ outcome: 'done', lab: 'glm', model: 'glm-5.3', text: 'ok: sleep 500' });
    const input = readFileSync(new Turns(place.turns).file(turn, 'in'), 'utf8');
    expect(input).toContain('You take over the seat builder@demo');
    expect(input).toContain('+two');
    expect(input).toContain('ok: hello');
    expect(store.seat('demo', 'builder')!.handover).toBeNull();
  });

  test('what cannot work is refused, and nothing changes', async () => {
    await expect(seats.remove(team(), 'lead')).rejects.toThrow('is the lead');
    await expect(seats.swap(team(), 'lead')).rejects.toThrow('no other lab');
    await expect(seats.swap(team(), 'lead', 'claude')).rejects.toThrow('already on claude');
    await expect(seats.swap(team(), 'lead', 'gpt')).rejects.toThrow('no lab "gpt"');
    await expect(seats.add(team(), { name: 'lead', role: 'lead', lab: 'claude' })).rejects.toThrow('already has');
    expect(() => send('x', 'nobody')).toThrow('no seat "nobody"');
    expect(team().seats.lead!.lab).toBe('claude');
  });
});

describe('a daemon that starts again', () => {
  test('follows the turn that runs, then the messages that came', async () => {
    seats.up(team());
    send('sleep 800');
    await is('working');
    send('after');
    seats.close();
    await open(); // the old one only stopped launching, so both would see the same end
    expect((await answered(2)).text).toBe('ok: after');
    expect(turns().map((turn) => turn.outcome)).toEqual(['done', 'done']);
  });

  test('gives back the messages of a turn that never started', async () => {
    seats.up(team());
    seats.close();
    const { id } = store.enqueue({ team: 'demo', seat: 'lead', sender: 'x', text: 'hello' });
    store.beginTurn({ team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'anthropic-main', brief: 'b', mark: 'm', messages: [id] });
    store.setState('demo', 'lead', 'starting');
    await open();
    expect((await answered(2)).text).toBe('ok: hello');
  });
});

test('the same model under a longer name', () => {
  expect(sameModel('claude-opus-5-5', 'claude-opus-5-5[1m]')).toBe(true);
  expect(sameModel('claude-haiku-5-5', 'claude-haiku-5-5-20261001')).toBe(true);
  expect(sameModel('claude-opus-5-5', 'claude-sonnet-5-5')).toBe(false);
});
