// When a seat cannot go on: the account-wide limit, one alarm for each episode, the automatic swap,
// the warning at 80%, silence, and refused commands. Fake CLIs, as in seats.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { authorize } from '../src/caller.ts';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { RETRY_MS, Seats, SILENT_MS } from '../src/seats.ts';
import { Store, type SeatState } from '../src/store.ts';
import { machine, proveLabs, restoreEnv, until, type Machine } from './sandbox.ts';

const before = { ...process.env };
let box: Machine;
let place: Paths;
let config: Config;
let store: Store;
let seats: Seats;
let runner: Turns;

const RECIPES = `boss:    { cli: claude, model: claude-opus-5-5, account: other }
claude:  { cli: claude, model: claude-opus-5-5, account: anthropic }
sonnet:  { cli: claude, model: claude-sonnet-5-5, account: anthropic }
gpt:     { cli: codex, model: gpt-6, account: openai }
gemini:  { cli: agy, model: gemini-4-neon, account: google }
grok:    { cli: grok, model: grok-4.7, account: xai }
mistral: { cli: vibe, model: devstral-3, account: mistral }
`;

/** Changes one key of a settings file, as a person would. */
function set(file: string, key: string[], value: unknown): void {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  doc.setIn(key, value);
  writeFileSync(file, doc.toString());
}
const teamFile = () => join(place.home, 'cedar/teams/demo.yaml');
const labs = (...list: string[]) => set(teamFile(), ['policies', 'labs'], list);

beforeEach(async () => {
  box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  writeFileSync(join(place.home, 'cedar/recipes.yaml'), RECIPES);
  set(teamFile(), ['seats', 'lead', 'lab'], 'boss'); // the lead pays from an account no test fills
  store = new Store(place.db);
  proveLabs(store, config);
  runner = new Turns(place.turns);
  seats = new Seats({ config, store, turns: runner, paths: place, readKey: async () => ({ ok: true, value: 'k' }) });
  await seats.open();
});
afterEach(async () => {
  try {
    seats?.close();
    if (store) {
      for (const turn of store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch { /* it ended */ }
    }
  } finally {
    runner?.close();
    restoreEnv(before);
  }
});

const team = () => config.team('demo');
const state = (seat: string) => store.seat('demo', seat)!.state;
const is = (wanted: SeatState, seat: string) => until(`${seat} to be ${wanted}`, () => state(seat) === wanted);
const send = (seat: string, text: string) => seats.send(team(), seat, 'a person', text).word;
const events = (type: string, seat: string) => store.events({ after: 0, type }).filter((event) => event.seat === seat);
const done = (seat: string, count: number) =>
  until(`${count} answered turns of ${seat}`, () => store.turns('demo', seat, 50).filter((turn) => turn.outcome === 'done').length >= count);
/** What the stopped lead was told by TeamCLI. */
const told = (seat = 'lead') => store.waiting('demo', seat).filter((message) => message.sender === 'team@demo').map((message) => message.text);

describe('a limit or an error nobody has seen gives one alarm and one swap', () => {
  const cases = [
    ['claude', 'limit', 'out of quota'], ['gpt', 'limit', 'out of quota'], ['grok', 'limit', 'out of quota'],
    ['gemini', 'limit', 'out of quota'], ['mistral', 'limit', 'out of quota'],
    ['claude', 'odd', 'failed'], ['gpt', 'odd', 'failed'], ['gemini', 'odd', 'failed'], ['grok', 'odd', 'failed'], ['mistral', 'odd', 'failed'],
  ] as const;
  test.each(cases)('%s, %s', async (lab, word, wanted) => {
    const cli = config.recipe('cedar', lab).cli;
    const next = lab === 'gpt' ? 'grok' : 'gpt';
    await seats.down(team(), 'lead', false);
    labs(lab, next);
    await seats.add(team(), { name: 'w', role: 'builder', lab });
    send('w', `${word} ${cli}`);
    await done('w', 1);
    const turns = store.turns('demo', 'w', 10);
    expect(turns.at(-1)).toMatchObject({ outcome: 'done', lab: next, text: `ok: ${word} ${cli}` });
    expect(turns.slice(0, -1).every((turn) => turn.lab === lab && turn.outcome === (word === 'limit' ? 'quota' : 'error'))).toBe(true);
    expect(events('alarm.opened', 'w').map((event) => event.data.state)).toEqual([wanted]);
    expect(events('seat.swapped', 'w').map((event) => event.data)).toEqual([{ from: lab, to: next }]);
    expect(events('alarm.closed', 'w')).toHaveLength(1);
    const [alarm, ...more] = told();
    expect(more).toEqual([]);
    expect(alarm).toContain(`w@demo is ${wanted}: `);
    expect(alarm).toContain(word === 'limit' ? '' : 'the moon is full');
    expect(alarm).toContain(`Next: it moved to ${next}, and goes on with what it holds.`);
    expect(team().seats.w!.lab).toBe(next);
  });
});

describe('a limit belongs to the account', () => {
  test('every seat on it stops; one with work moves, one without waits for a message', async () => {
    await seats.down(team(), 'lead', false);
    labs('claude', 'gpt');
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    await seats.add(team(), { name: 'b', role: 'builder', lab: 'sonnet' }); // another model, the same account
    await seats.add(team(), { name: 'c', role: 'builder', lab: 'gpt' });
    send('a', 'limit claude');
    await done('a', 1);
    expect(team().seats.a!.lab).toBe('gpt');
    await is('out of quota', 'b');
    expect(store.seat('demo', 'b')!.reason).toStartWith('reset time unknown: API Error');
    expect(team().seats.b!.lab).toBe('sonnet');
    expect(state('c')).toBe('idle');
    expect(store.turns('demo', 'b', 5)).toEqual([]); // it spent no turn to learn it
    await until('two alarms', () => told().length === 2);
    const alarm = (seat: string) => told().find((text) => text.startsWith(`${seat}@demo is out of quota: `));
    expect(alarm('a')).toContain('Next: it moved to gpt');
    expect(alarm('b')).toContain('Next: it tries again every hour, or moves to gpt when a message comes.');

    send('b', 'hello');
    await done('b', 1);
    expect(store.turns('demo', 'b', 5).at(-1)).toMatchObject({ lab: 'gpt', text: 'ok: hello' });
    await until('a third notice', () => told().length === 3);
    expect(told()[2]).toStartWith('b@demo is out of quota');
    expect(told()[2]).toContain('Next: it moved to gpt');
    expect(events('alarm.opened', 'b')).toHaveLength(1);
  });

  test('with no lab to go to, a seat tries again each hour, and the episode lasts until it works', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'limit');
    await is('out of quota', 'a');
    await until('the alarm', () => told().length === 1);
    expect(told()[0]).toContain('Next: it tries again every hour. The team lists no other lab.');
    seats.tick(Date.now() + RETRY_MS);
    await until('a second try', () => store.turns('demo', 'a', 5).length === 2);
    await is('out of quota', 'a');
    expect(told()).toHaveLength(1);
    expect(events('alarm.opened', 'a')).toHaveLength(1);
    expect(events('alarm.closed', 'a')).toHaveLength(0);
    await seats.restart(team(), 'a', { fresh: false, now: false }); // a person knows better: it tries now
    await until('a third try', () => store.turns('demo', 'a', 5).length === 3);
  });

  test('the share used warns once at 80%; the wall stops the seat until the reset it gave', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'usage 0.85');
    await done('a', 1);
    send('a', 'usage 0.9 jitter'); // the same window, its reset a second later
    await done('a', 2);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatch(/^The account anthropic has used 85% of its five hour limit, until 2\d{3}-\d\d-\d\d \d\d:\d\d UTC\.$/);
    send('a', 'usage 1');
    await is('out of quota', 'a');
    const limit = store.limit('anthropic')!;
    expect(limit.resets).toBeGreaterThan(Date.now());
    expect(store.seat('demo', 'a')!.reason).toStartWith('until ');
    expect(events('seat.state', 'a').at(-1)!.data.resetsAt).toBe(new Date(limit.resets!).toISOString());
    send('a', 'after the reset');
    seats.tick(limit.resets! + 1);
    await done('a', 4);
    expect(events('alarm.closed', 'a')).toHaveLength(1);
  });

  test('a failed removal restores the reset time of a seat out of quota', async () => {
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'usage 1');
    await is('out of quota', 'a');
    const limit = store.limit('anthropic')!;
    const reason = store.seat('demo', 'a')!.reason;
    config.removeSeat = () => { throw new Error('roster write failed'); };
    await expect(seats.remove(team(), 'a')).rejects.toThrow('roster write failed');
    expect(store.limit('anthropic')).toEqual(limit);
    expect(store.seat('demo', 'a')).toMatchObject({ state: 'out of quota', reason });
    expect(events('seat.state', 'a').at(-1)!.data).toMatchObject({
      from: 'stopped', to: 'out of quota', resetsAt: new Date(limit.resets!).toISOString(),
    });
  });

  test('a turn on paid overage is stopped, and its message waits for the reset', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'overage');
    await is('out of quota', 'a');
    expect(store.turns('demo', 'a', 5).at(-1)).toMatchObject({ outcome: 'cut' });
    expect(store.waiting('demo', 'a').map((message) => message.text)).toEqual(['overage']);
    expect(store.seat('demo', 'a')!.reason).toContain('the turn ran on paid overage');
  });
});

describe('the policies change what happens', () => {
  const entityFile = () => join(place.home, 'cedar/entity.yaml');

  test('quota.swap: ask moves nothing, and the alarm names the lab with room', async () => {
    await seats.down(team(), 'lead', false);
    labs('claude', 'gpt');
    set(teamFile(), ['policies', 'quota.swap'], 'ask');
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'limit claude');
    await is('out of quota', 'a');
    await until('the alarm', () => told().length === 1);
    expect(team().seats.a!.lab).toBe('claude');
    expect(told()[0]).toContain('The policy quota.swap is ask, so it stays: gpt has room. To move it: team swap a@demo --lab gpt');
    expect(events('seat.swapped', 'a')).toEqual([]);
  });

  test('quota.warn and alarm.to: the warning comes earlier, and to whom the team names', async () => {
    await seats.down(team(), 'lead', false);
    set(entityFile(), ['policies'], { quota: { warn: '50%' } });
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    await seats.add(team(), { name: 'b', role: 'builder', lab: 'boss' });
    await seats.down(team(), 'b', false);
    set(teamFile(), ['policies', 'alarm.to'], ['b@demo']);
    send('a', 'usage 0.6');
    await done('a', 1);
    await until('the warning', () => told('b').length === 1);
    expect(told('b')[0]).toStartWith('The account anthropic has used 60% of its five hour limit');
    expect(told()).toEqual([]);
  });

  test('quota.overage, set by the owner at the entity, lets a turn on overage finish', async () => {
    await seats.down(team(), 'lead', false);
    set(entityFile(), ['policies'], { 'quota.overage': true });
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'overage');
    await done('a', 1);
    expect(state('a')).toBe('idle');
    expect(store.limit('anthropic')).toBeNull();
  }, 15_000); // the fake's overage turn lasts five seconds

  test('turn.silent on one seat: its silence is an alarm sooner', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    set(teamFile(), ['seats', 'a', 'policies'], { turn: { silent: '1m' } });
    send('a', 'sleep 3000');
    await until('the turn', () => store.openTurns().find((turn) => turn.seat === 'a'));
    seats.tick(Date.now() + 61_000);
    await until('the alarm', () => store.episode('demo', 'a', true));
    expect(store.episode('demo', 'a', true)!.reason).toMatch(/has printed nothing for 1 minutes$/);
  });
});

describe('an account with no reading in its turns', () => {
  const left = (share: number) => writeFileSync(join(place.home, '..', 'fake-agy-usage'), String(share));

  test('Gemini\'s usage is read after a turn: its fullest bucket warns at 80%', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'g', role: 'builder', lab: 'gemini' });
    left(0.15);
    send('g', 'hello');
    await done('g', 1);
    await until('the warning', () => told().length === 1);
    expect(told()[0]).toMatch(/^The account google has used 85% of its five hour limit, until 2\d{3}-/);
    expect(store.usage('google').map((row) => [row.window, row.used])).toEqual(expect.arrayContaining([['five_hour', 0.85], ['seven_day', expect.closeTo(0.05, 5)]]));
  });

  test('a full bucket stops its seats at the wall it foresaw, until the reset it gave', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'g', role: 'builder', lab: 'gemini' });
    left(0);
    send('g', 'hello');
    await done('g', 1);
    await is('out of quota', 'g');
    expect(store.limit('google')!.resets).toBeGreaterThan(Date.now());
    expect(store.seat('demo', 'g')!.reason).toStartWith('until ');
  });
});

describe('who is told', () => {
  test('coordinator rights and alarms follow the new address before the old seat is removed', async () => {
    // The fake login fails on every lab. A fallback would send a second
    // alarm to the new coordinator before the first one can be observed.
    labs('boss');
    const file = join(place.home, 'cedar/entity.yaml');
    for (const name of ['old', 'next']) {
      await seats.add(team(), { name, role: 'builder', lab: 'boss' });
      await seats.down(team(), name, false);
    }
    const list = (seat: string) => authorize({ kind: 'seat', team: 'demo', seat }, 'coordinator', 'client list', {}, config);
    set(file, ['coordinator'], 'old@demo');
    expect(() => list('old')).not.toThrow();
    await expect(seats.remove(team(), 'old')).rejects.toThrow('coordinator');
    set(file, ['coordinator'], 'next@demo');
    expect(() => list('next')).not.toThrow();
    expect(() => list('old')).toThrow('refused');
    seats.up(team(), 'lead');
    send('lead', 'login');
    await until('alarm at the new coordinator', () => told('next').length > 0);
    expect(events('seat.swapped', 'lead')).toEqual([]);
    expect(told('next')).toHaveLength(1);
    expect(told('next')[0]).toContain('lead@demo is blocked');
    expect(told('old')).toEqual([]);
    await seats.remove(team(), 'old');
    expect(config.entity('cedar').coordinator).toBe('next@demo');
  });

  test('a lead in trouble is not told about itself; the coordinator is', async () => {
    // This test checks a single alarm's recipients. A fallback lab would also
    // fail the same input and queue a second notice for the stalled swap.
    labs('boss');
    set(join(place.home, 'cedar/entity.yaml'), ['coordinator'], 'coord@demo');
    await seats.add(team(), { name: 'coord', role: 'lead', lab: 'boss' });
    await seats.down(team(), 'coord', false);
    seats.up(team(), 'lead');
    send('lead', 'odd');
    await is('failed', 'lead');
    await until('the alarm', () => told('coord').length === 1);
    expect(events('seat.swapped', 'lead')).toEqual([]);
    expect(told('coord')[0]).toContain('lead@demo is failed: the moon is full');
    expect(told('coord')[0]).toContain('To see why: team log lead@demo. Once it is fixed: team restart lead@demo.');
    expect(store.waiting('demo', 'lead').filter((message) => message.sender === 'team@demo')).toEqual([]);
  });

  test('a sign-in alarm names the command a person runs', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'login');
    await is('blocked', 'a');
    await until('the alarm', () => told().length === 1);
    expect(told()[0]).toContain('For claude, a person runs `claude auth login` on this machine, then: team restart a@demo.');
  });

  test('a burst to a busy seat reaches its next turn without delivery alarms', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'sleep 900');
    await is('working', 'a');
    const pending = ['one', 'two', 'three'];
    for (const text of pending) expect(send('a', text)).toBe('queued');
    seats.tick(Date.now() + 6 * 60_000); // longer than a wake timeout, inside turn.silent
    expect(events('alarm.opened', 'a')).toEqual([]);
    await done('a', 2);
    const turns = store.turns('demo', 'a', 10);
    expect(turns).toHaveLength(2);
    expect(store.messagesOf(turns[1]!.id).map((message) => message.text)).toEqual(pending);
    expect(store.waiting('demo', 'a')).toEqual([]);
    expect(events('alarm.opened', 'a')).toEqual([]);
    expect(events('alarm.closed', 'a')).toEqual([]);
    expect(told()).toEqual([]);
  });

  test('an empty Gemini answer after TOOL_ERROR fails once and keeps the message', async () => {
    labs('gemini');
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'gemini' });
    send('a', 'toolerror');
    await until('the end of the turn', () => events('turn.ended', 'a').length > 0);
    expect(events('turn.ended', 'a')[0]!.data).toMatchObject({ outcome: 'error', tokens: 15 });
    expect(state('a')).toBe('failed');
    await until('the alarm', () => told().length === 1);
    seats.tick();
    expect(told()[0]).toContain('TOOL_ERROR');
    expect(told()[0]).not.toContain('private command');
    expect(events('alarm.opened', 'a')).toHaveLength(1);
    expect(store.turns('demo', 'a', 5)).toHaveLength(1);
    expect(store.waiting('demo', 'a').map((message) => message.text)).toEqual(['toolerror']);
  });

  test('a silent turn gives one alarm, and the episode ends with its output', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    send('a', 'sleep 800');
    await is('working', 'a');
    seats.tick(Date.now() + SILENT_MS);
    seats.tick(Date.now() + SILENT_MS + 60_000);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatch(/a@demo is silent: turn \d+ has printed nothing for 2\d minutes/);
    await done('a', 1);
    expect(events('alarm.closed', 'a')).toHaveLength(1);
    expect(state('a')).toBe('idle');
  });

  test('the lead hears of each refused command once', async () => {
    await seats.down(team(), 'lead', false);
    await seats.add(team(), { name: 'a', role: 'builder', lab: 'claude' });
    for (const [count, order] of [[1, 'deny rm -rf /'], [2, 'deny rm -rf /'], [3, 'deny curl x']] as const) {
      send('a', order);
      await done('a', count);
    }
    await until('two notices', () => told().length === 2);
    expect(told().map((text) => text.split('\n')[0])).toEqual(['a@demo was refused Bash: rm -rf /', 'a@demo was refused Bash: curl x']);
    expect(events('seat.denied', 'a')).toHaveLength(3);
    expect(state('a')).toBe('idle');
  });
});

test('the events read back by type, newest first or after an id', async () => {
  seats.up(team());
  await seats.down(team(), 'lead', false);
  const all = store.events({ after: 0 });
  expect(store.events({ type: 'seat' }).every((event) => event.type.startsWith('seat.'))).toBe(true);
  expect(store.events({ limit: 1 })).toEqual([all.at(-1)!]);
  expect(store.events({ after: all.at(-2)!.id })).toEqual([all.at(-1)!]);
});
