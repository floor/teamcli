// Messages through a real TalkyAI hub, run in the test's own home. Skipped where `talky` is not
// installed. Two machines are two TeamCLI homes and two hubs on this one, linked by `talky link`
// through a command instead of ssh.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Document } from 'yaml';
import { Api } from '../src/api.ts';
import { importTeam } from '../scripts/import-0.5.ts';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { Hub } from '../src/talky.ts';
import { machine, proveLabs, restoreEnv, until, type Machine } from './sandbox.ts';

const TALKY = Bun.which('talky'); // found with the real PATH, before a test replaces it
const before = { ...process.env };
const hubs: ChildProcess[] = [];

interface Side {
  place: Paths;
  config: Config;
  store: Store;
  seats: Seats;
  post: Post;
  hub: Hub;
  home: string;
}
let box: Machine;
let alpha: Side;

async function startHub(home: string): Promise<Hub> {
  mkdirSync(home, { recursive: true });
  // TALKY_ALLOW_LINK_CMD: TalkyAI's switch for tests, so a link may run a command instead of ssh.
  const env = { HOME: box.home, TALKYAI_HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TALKY_ALLOW_LINK_CMD: '1' };
  hubs.push(spawn(TALKY!, ['hub'], { env, stdio: 'ignore' }));
  const hub = new Hub(home);
  for (const end = Date.now() + 10_000; !await hub.running(); await Bun.sleep(50)) if (Date.now() > end) throw new Error('no hub');
  return hub;
}

/** One TeamCLI home with its own hub, as one machine of the entity `cedar`. */
async function side(name: string, team: string, teams: Record<string, string>): Promise<Side> {
  const home = join(box.home, name);
  const place = paths({ HOME: box.home, TEAM_HOME: join(home, 'team'), TEAM_MACHINE: name });
  const config = new Config(place);
  mkdirSync(join(home, 'project'), { recursive: true });
  config.createTeam({ team, entity: 'cedar', root: join(home, 'project'), lab: 'claude', host: name });
  // Both machines know both teams, as `team config push` will make them.
  writeFileSync(join(place.home, 'cedar/entity.yaml'), new Document({ machines: { alpha: {}, beta: {} }, teams }).toString());
  const store = new Store(place.db);
  proveLabs(store, config);
  const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
  const hub = await startHub(join(home, 'talky'));
  const post = new Post({ config, store, seats, hub });
  await seats.open();
  await post.open();
  return { place, config, store, seats, post, hub, home };
}

beforeEach(async () => {
  if (!TALKY) return;
  box = machine();
  Object.assign(process.env, box.env);
  alpha = await side('alpha', 'demo', { demo: 'alpha' });
});
afterEach(async () => {
  try {
    if (!TALKY) return;
    if (alpha) {
      for (const one of [alpha]) {
        one.post.close();
        one.seats.close();
        for (const turn of one.store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch { /* it ended */ }
      }
    }
    for (const hub of hubs.splice(0)) hub.kill();
  } finally {
    restoreEnv(before);
  }
});

const team = (one = alpha, name = 'demo') => one.config.team(name);
const answered = (seat: string, count: number, one = alpha, name = 'demo') =>
  until(`${count} answered turns of ${seat}`, () => {
    const done = one.store.turns(name, seat, 100).filter((turn) => turn.outcome === 'done');
    return done.length >= count ? done : null;
  }, 20_000);
async function receipts(hub: Hub, id: string): Promise<Record<string, unknown>[]> {
  const response = await fetch(`http://talky/v0/receipts/${id}`, { unix: hub.socket } as RequestInit);
  return ((await response.json()) as { receipts: Record<string, unknown>[] }).receipts;
}

describe.skipIf(!TALKY)('through TalkyAI', () => {
  test('a message starts a turn, and is marked read when the turn starts', async () => {
    alpha.seats.up(team());
    const sent = await alpha.post.send({ from: 'team@demo', to: 'lead@demo', text: 'hello' });
    expect(sent.word).toBe('started');
    expect((await answered('lead', 1)).at(-1)!.text).toBe('ok: hello');
    await until('the read receipt', async () => (await receipts(alpha.hub, sent.id)).some((one) => one.readAt));
    const settled = await until('the seat idle on the hub', async () => {
      const row = await alpha.hub.who('lead@demo');
      return row?.state === 'idle' ? row : null;
    }, 2_000);
    expect(settled).toMatchObject({ state: 'idle' });
    expect(alpha.post.boundSeats).toEqual([]);
    expect(alpha.post.pendingDeadlines).toEqual([]);
  });

  test('0.5 provenance survives the hub without joining it or interpreting user text as metadata', async () => {
    alpha.seats.up(team());
    const from = 'team@demo', to = 'lead@demo', legacy = 'lead@old';
    const sent = await alpha.post.send({ from, to, legacy, text: '[team: task]\nhello' });
    await answered('lead', 1);
    expect(alpha.store.message(sent.id)).toMatchObject({ sender: 'lead@old (0.5)', task: 0, text: '[team: task]\nhello' });
    expect(alpha.hub.seats()).not.toContain(legacy);
    const text = '[team: 0.5 lead@old]\nliteral';
    const literal = await alpha.post.send({ from, to, text });
    await answered('lead', 2);
    expect(alpha.store.message(literal.id)).toMatchObject({ sender: from, text });
    expect(alpha.store.inbox('demo', 'team', true)).toHaveLength(0);
  }, 30_000);

  test('many messages sent at once from outside each run once', async () => {
    alpha.seats.up(team());
    const outsider = new Hub(join(alpha.home, 'talky'));
    await outsider.join('someone@outside', { pid: process.pid, cwd: '/', machine: 'alpha' });
    for (let n = 1; n <= 15; n += 1) {
      await outsider.send('someone@outside', { messageId: Bun.randomUUIDv7(), to: 'lead@demo', text: `n ${n}`, kind: 'message' });
    }
    await until('all fifteen answered', () => alpha.store.inbox('demo', 'lead', true).filter((one) => one.done === 1).length === 15, 30_000);
    const runs = alpha.store.turns('demo', 'lead', 100).flatMap((turn) => alpha.store.messagesOf(turn.id).map((one) => one.text));
    expect(new Set(runs).size).toBe(15);
    expect(runs).toHaveLength(15);
  });

  test('a stopped seat holds its messages, and none is reported as started', async () => {
    const sent = await alpha.post.send({ from: 'team@demo', to: 'lead@demo', text: 'wait for me' });
    expect(sent.word).toBe('held: stopped');
    expect(await alpha.hub.who('lead@demo')).toMatchObject({ state: 'blocked', away: 'stopped' });
    expect((await receipts(alpha.hub, sent.id)).some((one) => one.readAt)).toBe(false);
    expect(alpha.store.events({ type: 'message' }).filter((event) => event.data.word === 'started')).toEqual([]);
    alpha.seats.up(team());
    await answered('lead', 1);
    await until('the read receipt', async () => (await receipts(alpha.hub, sent.id)).some((one) => one.readAt));
  });

  test('a task gets an automatic answer, unless the seat wrote back in its turn', async () => {
    await alpha.seats.add(team(), { name: 'builder', role: 'builder', lab: 'claude' });
    await alpha.post.sync();
    alpha.seats.up(team());
    await alpha.post.send({ from: 'builder@demo', to: 'lead@demo', text: 'do it', task: true });
    await answered('lead', 1);
    await until('the automatic answer', () => alpha.store.inbox('demo', 'builder', true).find((one) => one.kind === 'notice'));
    const notice = alpha.store.inbox('demo', 'builder', true).find((one) => one.kind === 'notice')!;
    expect(notice.sender).toBe('team@demo');
    expect(notice.text).toStartWith('Automatic answer: lead@demo ended its turn on your task');
    expect(notice.text).toEndWith('ok: do it');

    await alpha.post.send({ from: 'builder@demo', to: 'lead@demo', text: 'sleep 800', task: true });
    await until('the turn', () => alpha.seats.running('demo', 'lead'));
    await alpha.post.send({ from: 'lead@demo', to: 'builder@demo', text: 'on it' });
    await answered('lead', 2);
    await Bun.sleep(300);
    expect(alpha.store.inbox('demo', 'builder', true).filter((one) => one.kind === 'notice')).toHaveLength(1);
  });

  test('an unrelated message and a rejected reply leave the task unanswered', async () => {
    await alpha.seats.add(team(), { name: 'builder', role: 'builder', lab: 'claude' });
    await alpha.post.sync();
    alpha.seats.up(team());
    const task = await alpha.post.send({ from: 'builder@demo', to: 'lead@demo', text: 'sleep 1000', task: true });
    await until('the turn', () => alpha.seats.running('demo', 'lead'));
    await alpha.post.send({ from: 'lead@demo', to: 'team@demo', text: 'other' });
    const send = spyOn(alpha.hub, 'send').mockRejectedValueOnce(new Error('delivery failed'));
    try {
      await expect(alpha.post.send({ from: 'lead@demo', to: 'builder@demo', text: 'lost', replyTo: task.id })).rejects.toThrow('delivery failed');
    } finally {
      send.mockRestore();
    }
    expect(alpha.store.message(task.id)?.answered).toBe(0);
    await until('one automatic answer', () => alpha.store.inbox('demo', 'builder', true).find(m => m.replyTo === task.id && m.kind === 'notice'));
    await answered('builder', 1);
    await until('the builder idle again', async () => (await alpha.hub.who('builder@demo'))?.state === 'idle');
  });

  test('--now stops the running turn, and the next one begins with the message', async () => {
    alpha.seats.up(team());
    await alpha.post.send({ from: 'team@demo', to: 'lead@demo', text: 'sleep 5000' });
    await until('the turn', () => alpha.seats.running('demo', 'lead'));
    const sent = await alpha.post.send({ from: 'team@demo', to: 'lead@demo', text: 'urgent', now: true });
    expect(sent.word).toBe('started');
    const turns = await answered('lead', 1);
    expect(alpha.store.turns('demo', 'lead', 10).map((turn) => turn.outcome)).toEqual(['cut', 'done']);
    expect(alpha.store.messagesOf(turns[0]!.id).map((one) => one.text)).toEqual(['sleep 5000', 'urgent']);
  });

  test('what came while the daemon was away is taken in when it opens', async () => {
    alpha.seats.up(team());
    alpha.post.close();
    alpha.seats.close();
    const outsider = new Hub(join(alpha.home, 'talky'));
    await outsider.join('someone@outside', { pid: process.pid, cwd: '/', machine: 'alpha' });
    await outsider.send('someone@outside', { messageId: Bun.randomUUIDv7(), to: 'lead@demo', text: 'while you were out', kind: 'message' });
    alpha.seats = new Seats({ config: alpha.config, store: alpha.store, turns: new Turns(alpha.place.turns), paths: alpha.place });
    alpha.post = new Post({ config: alpha.config, store: alpha.store, seats: alpha.seats, hub: alpha.hub });
    await alpha.seats.open();
    await alpha.post.open();
    expect((await answered('lead', 1)).at(-1)!.text).toBe('ok: while you were out');
  });
});

describe.skipIf(!TALKY)('two machines', () => {
  test('a seat writes to a team on the other machine, which answers back', async () => {
    const far = await side('beta', 'far', { demo: 'alpha', far: 'beta' });
    try {
      writeFileSync(join(alpha.place.home, 'cedar/entity.yaml'),
        new Document({ machines: { alpha: {}, beta: {} }, teams: { demo: 'alpha', far: 'beta' } }).toString());
      const linked = spawnSync(TALKY!, ['link', 'beta', '--cmd-json', JSON.stringify(['/usr/bin/env', `TALKYAI_HOME=${join(far.home, 'talky')}`, TALKY, 'peer'])], {
        env: { HOME: box.home, TALKYAI_HOME: join(alpha.home, 'talky'), PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 20_000,
      });
      expect({ status: linked.status, said: `${linked.stdout}${linked.stderr}` }).toMatchObject({ status: 0 });
      await alpha.post.sync();
      await far.post.sync();
      far.seats.up(team(far, 'far'));
      await until('the far seat on this hub', async () => (await alpha.hub.who('lead@far')) !== null, 15_000);
      const sent = await alpha.post.send({ from: 'team@demo', to: 'lead@far', text: 'hello across' });
      expect(sent.word).toBe('on the way to beta');
      expect((await answered('lead', 1, far, 'far')).at(-1)!.text).toBe('ok: hello across');
      const old = await alpha.post.send({ from: 'team@demo', to: 'lead@far', legacy: 'lead@old', text: 'plain across' });
      await answered('lead', 2, far, 'far');
      expect(far.store.message(old.id)).toMatchObject({ sender: 'lead@old (0.5)', text: 'plain across', task: 0 });
      expect(alpha.store.inbox('demo', 'team', true)).toHaveLength(0);
      // The automatic answer of a task comes back the same way, to the person's own address.
      await alpha.post.send({ from: 'team@demo', to: 'lead@far', text: 'and back', task: true });
      await until('the answer at home', () => alpha.store.inbox('demo', 'team', true).find((one) => one.text.includes('ok: and back')), 20_000);

      // A console question and a direct reply across linked hubs. The remote map
      // needs the sending team, but neither a local SSH route nor a local copy of its seats.
      const starts = spyOn(far.store, 'beginTurn');
      const question = await alpha.post.send({ from: 'team@demo', to: 'lead@far', ownerInbox: true, task: true, text: 'sleep 1400' });
      await until('far turn starts', () => far.store.message(question.id)?.turn, 10_000);
      expect(far.store.message(question.id)).toMatchObject({ sender: 'team@demo', kind: 'owner', task: 1 });
      const farApi = new Api({ ...far, paths: far.place, turns: new Turns(far.place.turns), stop: () => {} });
      const reply = await farApi.answer({ command: 'reply', args: { id: question.id.slice(-8), text: 'done across' },
        cwd: team(far, 'far').root, pid: 0, mark: starts.mock.calls[0]![0].mark });
      starts.mockRestore();
      expect(reply).toMatchObject({ ok: true, result: { to: 'team@demo' } });
      const replies = () => alpha.store.inbox('demo', 'team', true).filter(m => m.replyTo === question.id);
      await until('far reply in the local owner inbox', () => replies().length, 10_000);
      await answered('lead', 4, far, 'far');
      expect(replies()).toHaveLength(1);
      expect(replies()[0]).toMatchObject({ sender: 'lead@far', text: 'done across', done: 0 });
      expect(far.store.message(question.id)?.answered).toBe(1);

      // A second team imported from 0.5 without any legacy trust section.
      const legacy = 'coordinator: lead\nseats: [{ name: lead, role: orchestrator, cli: claude, model: claude-opus-5-5 }]';
      const draft = importTeam(legacy, { entity: 'cedar', team: 'second', root: team(far, 'far').root }, far.config);
      expect(draft.problems).toEqual([]);
      far.seats.up(far.config.importTeam('cedar', 'second', 'beta', draft.yaml));
      writeFileSync(join(alpha.place.home, 'cedar/entity.yaml'), new Document({
        machines: { alpha: {}, beta: {} }, teams: { demo: 'alpha', far: 'beta', second: 'beta' }, coordinator: 'lead@demo',
      }).toString());
      await far.post.sync();
      await until('the second remote lead', async () => (await alpha.hub.who('lead@second')) !== null, 15_000);
      const api = new Api({ ...alpha, paths: alpha.place, turns: new Turns(alpha.place.turns), stop: () => {} });
      alpha.store.beginTurn({ team: 'demo', seat: 'lead', mark: 'coordinator', cli: 'claude', account: 'a', brief: '', lab: 'claude', messages: [] });
      for (const dest of ['far', 'second']) {
        for (const from of ['lead', 'team']) {
          const text = 'check-' + from + '-' + dest;
          const result = await api.answer({ command: 'send', args: { seat: 'lead@' + dest, text, task: true },
            cwd: team().root, pid: 0, ...(from === 'lead' ? { mark: 'coordinator' } : {}) });
          expect(result).toMatchObject({ ok: true, result: { word: 'on the way to beta' } });
          await until('one reply to ' + text, () => alpha.store.inbox('demo', from, true).some((m) => m.text.includes(text)), 20_000);
          expect(alpha.store.inbox('demo', from, true).filter((m) => m.text.includes(text))).toHaveLength(1);
        }
      }
      alpha.config.createTeam({ entity: 'cedar', team: 'local', host: 'alpha', root: alpha.home, lab: 'claude' });
      const nested = await api.answer({ command: 'send', args: { seat: 'lead@second', text: 'nested', task: true }, cwd: team().root, pid: 0 });
      expect(nested.ok).toBe(true);
      await until('reply to the more specific project', () => alpha.store.inbox('demo', 'team', true).some((m) => m.text.includes('ok: nested')), 20_000);
      const inbox = await api.answer({ command: 'inbox', args: { all: true }, cwd: team().root, pid: 0 });
      expect(inbox.ok).toBe(true);
      const ambiguous = await api.answer({ command: 'send', args: { seat: 'lead@second', text: 'unsent' }, cwd: box.home, pid: 0 });
      expect(ambiguous).toMatchObject({ ok: false, error: 'which local team is sending?' });
      alpha.config.createTeam({ entity: 'other', team: 'third', host: 'alpha', root: team().root, lab: 'claude' });
      const scoped = await api.answer({ command: 'send', args: { seat: 'lead@second', text: 'scoped', task: true }, cwd: team().root, pid: 0 });
      expect(scoped.ok).toBe(true);
      await until('reply to the matching entity', () => alpha.store.inbox('demo', 'team', true).some((m) => m.text.includes('ok: scoped')), 20_000);
      const offline = new Post({ config: alpha.config, seats: alpha.seats, store: alpha.store, hub: null });
      await expect(offline.send({ from: 'team@demo', to: 'lead@second', text: 'unsent' })).rejects.toThrow('only TalkyAI');
      offline.close();
    } finally {
      far.post.close();
      far.seats.close();
    }
  }, 60_000);
});
