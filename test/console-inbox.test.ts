import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { parse, stringify } from 'yaml';
import { Api, type Request } from '../src/api.ts';
import { inbox } from '../src/commands/see.ts';
import { Config } from '../src/config.ts';
import { UserError } from '../src/errors.ts';
import { paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { hash, shortId, Store, type MessageRow, type TurnRow } from '../src/store.ts';
import { machine, teamRunner, until } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');

describe('inbox command wiring and fail-closed --peek dispatch', () => {
  test('team inbox --help advertises --peek while preserving existing options', () => {
    const res = spawnSync(process.execPath, [MAIN, 'inbox', '--help'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('team inbox [seat | @team] [--all] [--peek] [--id <id>]');
    expect(res.stdout).toContain('--peek');
  });

  test('inbox.run sends distinct internal command "inbox peek" only when --peek is set, failing closed against old daemons', async () => {
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    const sample = {
      id: '11111111-2222-3333-4444-555555555555',
      sender: 'lead@demo',
      seat: 'team',
      text: 'hello owner',
      at: 1_700_000_000_000,
      kind: 'message',
      task: 0,
      replyTo: null,
      done: 0,
    };

    const runCase = async (words: string[], options: Record<string, string | boolean | undefined>) => {
      const printed: { result: unknown; text: string }[] = [];
      await inbox.run({
        words,
        options,
        call: async (command, args) => {
          calls.push({ command, args });
          return [sample];
        },
        print: (result, text) => printed.push({ result, text }),
      });
      return printed;
    };

    const peekDefault = await runCase(['@demo'], { peek: true });
    expect(peekDefault[0]!.result).toEqual([sample]);
    expect(peekDefault[0]!.text).toContain('waits');

    await runCase(['@demo'], { peek: true, all: true });
    await runCase(['lead@demo'], { peek: true });
    const peekId = await runCase(['@demo'], { peek: true, id: '55555555' });
    expect(peekId[0]!.result).toEqual(sample);
    expect(peekId[0]!.text).toContain('hello owner');

    await runCase(['@demo'], {});
    await runCase(['@demo'], { all: true });
    await runCase(['@demo'], { id: '55555555' });

    expect(calls).toEqual([
      { command: 'inbox peek', args: { seat: '@demo', all: false, id: undefined } },
      { command: 'inbox peek', args: { seat: '@demo', all: true, id: undefined } },
      { command: 'inbox peek', args: { seat: 'lead@demo', all: false, id: undefined } },
      { command: 'inbox peek', args: { seat: '@demo', all: false, id: '55555555' } },
      { command: 'inbox', args: { seat: '@demo', all: false, id: undefined } },
      { command: 'inbox', args: { seat: '@demo', all: true, id: undefined } },
      { command: 'inbox', args: { seat: '@demo', all: false, id: '55555555' } },
    ]);

    // Old daemon only knows "inbox" and throws on unknown command "inbox peek": fail closed without falling back.
    const oldDaemonCalls: string[] = [];
    await expect(inbox.run({
      words: ['@demo'],
      options: { peek: true },
      call: async (command) => {
        oldDaemonCalls.push(command);
        if (command !== 'inbox') throw new UserError(`there is no command "${command}"`);
        return [sample];
      },
      print: () => {},
    })).rejects.toThrow('there is no command "inbox peek"');
    expect(oldDaemonCalls).toEqual(['inbox peek']);
  });
});

for (const mode of ['off', 'on'] as const) {
  describe(`Api "inbox peek" behavior, side-effect absence, and permissions (security.callers: ${mode})`, () => {
    let home: string;
    let alphaRoot: string;
    let api: Api;
    let store: Store;
    let seats: Seats;
    let post: Post;
    let hubReads: { address: string; ids: string[] }[];

    const asClient = (token: string, command: string, args: Request['args'] = {}) =>
      api.answer({ command, args, cwd: alphaRoot, pid: 0, client: token });
    const asSeat = (command: string, args: Request['args'] = {}) =>
      api.answer({ command, args, cwd: alphaRoot, pid: 0, mark: 'alpha-lead-turn' });

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 't1-console-inbox-'));
      const place = paths({ HOME: home, TEAM_MACHINE: 'local' });
      const config = new Config(place);
      for (const team of ['alpha', 'beta']) {
        const root = join(home, team);
        mkdirSync(root);
        config.createTeam({ team, entity: 'example', root, lab: 'claude' });
      }
      alphaRoot = join(home, 'alpha');
      config.setPolicy(config.team('alpha'), 'entity', null, 'security.callers', mode);
      store = new Store(place.db);
      store.addClient({
        name: 'reader', entity: 'example', token: hash('reader-token'), secret: 'secret-1', url: null,
        allow: ['inbox'], teams: ['alpha'],
      });
      store.addClient({
        name: 'status-only', entity: 'example', token: hash('status-token'), secret: 'secret-2', url: null,
        allow: ['status'], teams: ['alpha'],
      });
      store.beginTurn({
        team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a',
        brief: 'test', mark: 'alpha-lead-turn', messages: [],
      });
      const turns = new Turns(place.turns);
      seats = new Seats({
        config, store, turns, paths: place,
        readKey: async () => { throw new Error('the test must not read a credential'); },
      });
      hubReads = [];
      const fakeHub = {
        read: async (address: string, ids: string[]) => { hubReads.push({ address, ids }); },
      };
      post = new Post({ config, store, seats, hub: fakeHub as unknown as ConstructorParameters<typeof Post>[0]['hub'] });
      api = new Api({ config, store, seats, turns, post, paths: place, stop: () => {} });
    });

    afterEach(() => {
      post.close();
      seats.close();
      store.close();
      rmSync(home, { recursive: true });
    });

    test('peeking owner and seat messages (default, --all, --id) returns store.inbox directly with zero side effects', async () => {
      const ownerDone = store.enqueue({ team: 'alpha', seat: 'team', sender: 'lead@alpha', text: 'already read', at: 1_700_000_000_001 });
      store.markDone([ownerDone.id]);
      const ownerUnread = store.enqueue({ team: 'alpha', seat: 'team', sender: 'lead@alpha', text: 'unread owner note', at: 1_700_000_000_002 });
      const seatDone = store.enqueue({ team: 'alpha', seat: 'lead', sender: 'team@alpha', text: 'old seat task', at: 1_700_000_000_003 });
      store.markDone([seatDone.id]);
      const seatUnread = store.enqueue({ team: 'alpha', seat: 'lead', sender: 'team@alpha', text: 'new seat task', at: 1_700_000_000_004 });

      const postInboxSpy = spyOn(post, 'inbox');
      const eventsBefore = store.events({ after: 0 }).length;

      // Default owner peek (@alpha and team@alpha) leaves ownerUnread done === 0.
      for (const seatArg of ['@alpha', 'team@alpha', undefined]) {
        const res = await asClient('reader-token', 'inbox peek', { seat: seatArg, all: false });
        expect(res).toMatchObject({ ok: true });
        expect((res as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([[ownerUnread.id, 0]]);
      }

      // --all owner peek returns both read and unread messages, still leaving ownerUnread unread!
      const allOwner = await asClient('reader-token', 'inbox peek', { seat: '@alpha', all: true });
      expect(allOwner).toMatchObject({ ok: true });
      expect((allOwner as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([
        [ownerDone.id, 1],
        [ownerUnread.id, 0],
      ]);

      // Per-seat peek (explicit lead@alpha and implicit seat caller) returns seat messages for default and --all.
      const seatDefault = await asClient('reader-token', 'inbox peek', { seat: 'lead@alpha', all: false });
      expect((seatDefault as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([[seatUnread.id, 0]]);
      const seatAll = await asClient('reader-token', 'inbox peek', { seat: 'lead@alpha', all: true });
      expect((seatAll as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([
        [seatDone.id, 1],
        [seatUnread.id, 0],
      ]);
      const ownSeat = await asSeat('inbox peek', { all: false });
      expect((ownSeat as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([[seatUnread.id, 0]]);

      // --id lookup is preserved and non-consuming.
      const byId = await asClient('reader-token', 'inbox peek', { seat: '@alpha', id: shortId(ownerUnread.id) });
      expect((byId as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([[ownerUnread.id, 0]]);
      const missingId = await asClient('reader-token', 'inbox peek', { seat: '@alpha', id: 'deadbeef' });
      expect(missingId).toMatchObject({ ok: false, error: 'alpha has no message deadbeef' });

      // Zero side effects: post.inbox never called, hub.read never called, no events added, DB done=0 intact.
      expect(postInboxSpy).not.toHaveBeenCalled();
      expect(hubReads).toEqual([]);
      expect(store.events({ after: 0 }).length).toBe(eventsBefore);
      expect(store.message(ownerUnread.id)?.done).toBe(0);
      expect(store.message(seatUnread.id)?.done).toBe(0);

      // Normal consuming inbox still marks ownerUnread as done=1 and notifies hub.read.
      const consumed = await asClient('reader-token', 'inbox', { seat: '@alpha', all: false });
      expect((consumed as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([[ownerUnread.id, 0]]);
      expect(postInboxSpy).toHaveBeenCalledTimes(1);
      expect(hubReads).toEqual([{ address: 'team@alpha', ids: [ownerUnread.id] }]);
      expect(store.message(ownerUnread.id)?.done).toBe(1);

      // Subsequent normal inbox and peek default are now empty; peek --all shows both as done=1.
      const afterDefault = await asClient('reader-token', 'inbox peek', { seat: '@alpha', all: false });
      expect((afterDefault as { ok: true; result: MessageRow[] }).result).toEqual([]);
      const afterAll = await asClient('reader-token', 'inbox peek', { seat: '@alpha', all: true });
      expect((afterAll as { ok: true; result: MessageRow[] }).result.map((m) => [m.id, m.done])).toEqual([
        [ownerDone.id, 1],
        [ownerUnread.id, 1],
      ]);

      postInboxSpy.mockRestore();
    });

    test('client and team permissions for "inbox peek" match "inbox" with no permission changes', async () => {
      // Client allowed "inbox" on alpha only: refused on beta.
      expect(await asClient('reader-token', 'inbox peek', { seat: '@beta', all: false })).toMatchObject({
        ok: false, error: 'refused: the client reader may not run "inbox peek" on beta',
      });
      // Client without "inbox" in allow: refused on alpha.
      expect(await asClient('status-token', 'inbox peek', { seat: '@alpha', all: false })).toMatchObject({
        ok: false, error: 'refused: the client status-only may not run "inbox peek" on alpha',
      });
      // Seat caller in entity "example" can peek alpha and beta (same right: 'seat' as inbox).
      expect(await asSeat('inbox peek', { seat: 'team@beta', all: false })).toEqual({ ok: true, result: [] });
    });
  });
}

describe('isolated real CLI tests with separate TEAM_HOME and TALKYAI_HOME under TMPDIR', () => {
  const box = machine();
  const teamHome = join(box.home, 'team');
  const talkyaiHome = join(box.home, 'talky');
  const env = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyaiHome };
  const runTeam = teamRunner(box);
  const team = (args: string[]) => runTeam(args, { env });

  async function ask<T>(...args: string[]): Promise<T> {
    const { code, out, err } = await team([...args, '--json']);
    if (code !== 0) throw new Error(`team ${args.join(' ')}: ${err}`);
    return JSON.parse(out) as T;
  }

  async function lastTurn(seat: string, wanted: (turn: TurnRow) => boolean): Promise<TurnRow> {
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(50)) {
      const last = (await ask<TurnRow[]>('log', `${seat}@demo`)).at(-1);
      if (last !== undefined && wanted(last)) return last;
    }
    throw new Error(`${seat}: turn did not reach expected state`);
  }

  beforeAll(async () => {
    const tmpRoot = realpathSync(tmpdir());
    expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
    expect(talkyaiHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
    expect(teamHome).not.toBe(talkyaiHome);

    const git = (...args: string[]) => spawnSync('git', ['-C', box.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');

    await ask('init', 'demo', '--entity', 'cedar');
    writeFileSync(join(teamHome, 'cedar/recipes.yaml'), 'claude: { cli: claude, model: claude-opus-5-5, account: a }\n');
    const proved = await ask<{ lab: string; ok: boolean; detail: string }[]>('doctor', '--recipes');
    expect(proved.map(({ lab, ok }) => ({ lab, ok }))).toEqual([{ lab: 'claude', ok: true }]);
    await ask('up', '@demo');
  }, 30_000);

  afterAll(async () => {
    await team(['daemon', 'stop']);
  }, 15_000);

  test('owner messages stay unread across --peek, --peek --all, plain text, and --peek --id, while normal inbox still consumes them', async () => {
    // Have lead@demo send two owner messages: consume the first, leave the second unread.
    await ask('send', 'lead@demo', 'team send team@demo first owner message');
    const firstMsg = await until('first owner message', async () =>
      (await ask<MessageRow[]>('inbox', '@demo', '--peek')).find((m) => m.text === 'first owner message'));
    // Consume the first via normal inbox.
    const consumedFirst = await ask<MessageRow[]>('inbox', '@demo');
    expect(consumedFirst.map((m) => m.id)).toContain(firstMsg.id);
    expect(await ask<MessageRow[]>('inbox', '@demo', '--peek')).toEqual([]);

    // Send a second owner message and verify repeated peeks do not consume it.
    await ask('send', 'lead@demo', 'team send team@demo second owner message');
    const secondMsg = await until('second owner message', async () =>
      (await ask<MessageRow[]>('inbox', '@demo', '--peek')).find((m) => m.text === 'second owner message'));
    expect(secondMsg).toMatchObject({ sender: 'lead@demo', seat: 'team', done: 0 });

    const eventsBefore = (await team(['events', '--json'])).out;

    // Repeated --peek (default, explicit team@demo, --all, plain text, --id) keeps it unread.
    expect((await ask<MessageRow[]>('inbox', '@demo', '--peek')).map((m) => [m.id, m.done])).toEqual([[secondMsg.id, 0]]);
    expect((await ask<MessageRow[]>('inbox', 'team@demo', '--peek')).map((m) => [m.id, m.done])).toEqual([[secondMsg.id, 0]]);
    expect((await ask<MessageRow[]>('inbox', '@demo', '--peek', '--all')).map((m) => [m.id, m.done])).toEqual([
      [firstMsg.id, 1],
      [secondMsg.id, 0],
    ]);

    const plainPeek = await team(['inbox', '@demo', '--peek']);
    expect(plainPeek.code).toBe(0);
    expect(plainPeek.out).toContain('waits');
    expect(plainPeek.out).toContain('second owner message');

    const byId = await ask<MessageRow>('inbox', '@demo', '--peek', '--id', shortId(secondMsg.id));
    expect(byId).toMatchObject({ id: secondMsg.id, text: 'second owner message', done: 0 });
    expect((await team(['events', '--json'])).out).toBe(eventsBefore);

    // Seat-level peek (default and --all): stop lead@demo so a queued message stays waiting.
    await ask('down', 'lead@demo');
    await ask('send', 'lead@demo', 'queued while stopped');
    const seatPeekDefault = await ask<MessageRow[]>('inbox', 'lead@demo', '--peek');
    expect(seatPeekDefault.map((m) => [m.text, m.done])).toEqual([['queued while stopped', 0]]);
    const seatPeekAll = await ask<MessageRow[]>('inbox', 'lead@demo', '--peek', '--all');
    expect(seatPeekAll.some((m) => m.text === 'queued while stopped' && m.done === 0)).toBe(true);
    expect(seatPeekAll.some((m) => m.done === 1)).toBe(true);

    // Owner message is STILL unread after all those peeks; normal inbox consumes it once.
    expect((await ask<MessageRow[]>('inbox', '@demo', '--peek')).map((m) => m.id)).toEqual([secondMsg.id]);
    const eventsAfterPeek = (await team(['events', '--json'])).out;
    // Only the down command event was added; inbox peeks created no events.
    const addedEvents = eventsAfterPeek.split('\n').slice(eventsBefore.split('\n').length).filter(Boolean).map((line) => JSON.parse(line) as { type: string; data: { command?: string } });
    expect(addedEvents.every((ev) => ev.data.command !== 'inbox' && ev.data.command !== 'inbox peek')).toBe(true);

    const consumedSecond = await ask<MessageRow[]>('inbox', '@demo');
    expect(consumedSecond.map((m) => [m.id, m.done])).toEqual([[secondMsg.id, 0]]);
    expect(await ask<MessageRow[]>('inbox', '@demo', '--peek')).toEqual([]);
    expect((await ask<MessageRow[]>('inbox', '@demo', '--peek', '--all')).map((m) => [m.id, m.done])).toEqual([
      [firstMsg.id, 1],
      [secondMsg.id, 1],
    ]);

    await ask('up', 'lead@demo');
    await lastTurn('lead', (turn) => turn.outcome === 'done' && turn.text === 'ok: queued while stopped');
  }, 45_000);

  test('CLI forwards inbox --peek (and --all / --id / --json) to remote teams over ssh', async () => {
    const file = join(teamHome, 'cedar/entity.yaml');
    const before = readFileSync(file, 'utf8');
    try {
      const entity = parse(before);
      entity.machines.far = { ssh: 'me@far', team: '/bin/echo' };
      entity.teams.away = 'far';
      writeFileSync(file, stringify(entity));

      expect(await team(['inbox', '@away', '--peek'])).toEqual({
        code: 0,
        out: '--from person inbox @away --peek',
        err: '',
      });
      expect(await team(['inbox', 'lead@away', '--peek', '--all', '--json'])).toEqual({
        code: 0,
        out: '--from person inbox lead@away --peek --all --json',
        err: '',
      });
      expect(await team(['inbox', '@away', '--peek', '--id', 'abcd1234'])).toEqual({
        code: 0,
        out: '--from person inbox @away --peek --id abcd1234',
        err: '',
      });
      const sshLog = readFileSync(join(box.home, 'ssh-calls.log'), 'utf8');
      expect(sshLog).toContain("me@far '/bin/echo' '--from' 'person' 'inbox' '@away' '--peek'");
      expect(sshLog).toContain("me@far '/bin/echo' '--from' 'person' 'inbox' 'lead@away' '--peek' '--all' '--json'");
    } finally {
      writeFileSync(file, before);
    }
  }, 30_000);
});
