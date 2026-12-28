import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import type { Key } from '../src/secrets.ts';
import { hash, Store, type SeatState } from '../src/store.ts';
import { machine, proveLabs, until, type Machine } from './sandbox.ts';

const before = { ...process.env };
let box: Machine;
let isolated: string;
let place: Paths;
let config: Config;
let store: Store;
let seats: Seats;
let key: Key;
const stores: Store[] = [];
const cleanup: string[] = [];

const open = async (): Promise<void> => {
  store = new Store(place.db);
  stores.push(store);
  seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place, readKey: async () => key });
  await seats.open();
};

const close = (): void => {
  seats.close();
  for (const turn of store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch { /* ended */ }
  while (stores.length > 0) stores.pop()!.close();
};

beforeEach(async () => {
  box = machine();
  isolated = realpathSync(mkdtempSync(join(tmpdir(), 't1rb-')));
  const teamHome = join(isolated, 'team');
  const talkyHome = join(isolated, 'talky');
  mkdirSync(teamHome);
  mkdirSync(talkyHome);
  cleanup.push(box.home, isolated);

  const env = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
  Object.assign(process.env, env);
  place = paths(env);
  config = new Config(place);
  key = { ok: true, value: 'made-up' };
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
    'claude: { cli: claude, model: claude-opus-5-5, account: a }',
    'gemini: { cli: agy, model: gemini-4-neon, account: g }',
    'secret: { cli: agy, model: gemini-4-neon, account: s, endpoint: https://example.test, key: { store: sops, item: k } }',
  ].join('\n') + '\n');
  await open();
  proveLabs(store, config);
});

afterEach(() => {
  close();
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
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
const turnInput = (id: number, seat = 'lead') => readFileSync(join(place.turns, 'demo', seat, `${id}.in`), 'utf8');
const setRoot = (root: string, lab = 'gemini') => {
  writeFileSync(join(place.home, 'cedar/teams/demo.yaml'), [
    'host: local',
    `root: ${root}`,
    'lead: lead',
    'policies:',
    `  labs: [${lab}]`,
    'seats:',
    `  lead: { role: lead, lab: ${lab} }`,
  ].join('\n') + '\n');
};

describe('durable turn conversation binding', () => {
  test('resumes across turns and daemon restart when CLI, path and realpath match', async () => {
    setRoot(box.root, 'gemini');
    seats.up(team());
    send('recall');
    expect((await answered(1)).text).toBe('1');
    const firstConv = store.seat('demo', 'lead')!.conversation!;
    expect(turnInput(1)).toContain('You run the team');
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: firstConv, cli: 'agy', cwd: resolve(box.root), realpath: realpathSync(box.root),
    });

    send('recall');
    expect((await answered(2)).text).toBe('2');
    expect(store.seat('demo', 'lead')!.conversation).toBe(firstConv);
    expect(turnInput(2)).not.toContain('You run the team');

    // Simulate a full daemon restart on the same SQLite store.
    close();
    await open();
    send('recall');
    expect((await answered(3)).text).toBe('3');
    expect(store.seat('demo', 'lead')!.conversation).toBe(firstConv);
  });

  test('starts fresh with full brief on folder change while keeping messages and history', async () => {
    const folderA = join(isolated, 'folder-a');
    const folderB = join(isolated, 'folder-b');
    mkdirSync(folderA);
    mkdirSync(folderB);
    setRoot(folderA, 'gemini');
    seats.up(team());

    send('recall');
    expect((await answered(1)).text).toBe('1');
    const convA = store.seat('demo', 'lead')!.conversation!;

    // Also change the brief to verify a fresh start uses the full brief, not BRIEF_NOTE.
    writeFileSync(join(place.home, 'cedar/roles/lead/brief.md'), 'Fresh folder brief.\n');
    setRoot(folderB, 'gemini');
    expect(seats.status(team())[0]!.oldBrief).toBe(false);

    send('recall');
    const second = await answered(2);
    expect(second.text).toBe('1');
    const convB = store.seat('demo', 'lead')!.conversation!;
    expect(convB).not.toBe(convA);
    expect(turnInput(2)).toContain('Fresh folder brief.');
    expect(turnInput(2)).not.toContain('Your role brief has changed');
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convB, cli: 'agy', cwd: resolve(folderB), realpath: realpathSync(folderB),
    });
    expect(turns()).toHaveLength(2);
    expect(store.inbox('demo', 'lead', true)).toHaveLength(2);

    // Subsequent turns in folderB resume convB normally.
    send('recall');
    expect((await answered(3)).text).toBe('2');
    expect(store.seat('demo', 'lead')!.conversation).toBe(convB);
  });

  test('detects symlink target change (same path, different realpath)', async () => {
    const targetA = join(isolated, 'target-a');
    const targetB = join(isolated, 'target-b');
    const link = join(isolated, 'current');
    mkdirSync(targetA);
    mkdirSync(targetB);
    symlinkSync(targetA, link);
    setRoot(link, 'gemini');
    seats.up(team());

    send('recall');
    expect((await answered(1)).text).toBe('1');
    const convA = store.seat('demo', 'lead')!.conversation!;
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convA, cli: 'agy', cwd: resolve(link), realpath: realpathSync(targetA),
    });

    unlinkSync(link);
    symlinkSync(targetB, link);

    send('recall');
    expect((await answered(2)).text).toBe('1');
    const convB = store.seat('demo', 'lead')!.conversation!;
    expect(convB).not.toBe(convA);
    expect(turnInput(2)).toContain('You run the team');
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convB, cli: 'agy', cwd: resolve(link), realpath: realpathSync(targetB),
    });
  });

  test('detects symlink alias change (different path, same realpath)', async () => {
    const target = join(isolated, 'shared-target');
    const aliasA = join(isolated, 'alias-a');
    const aliasB = join(isolated, 'alias-b');
    mkdirSync(target);
    symlinkSync(target, aliasA);
    symlinkSync(target, aliasB);
    setRoot(aliasA, 'gemini');
    seats.up(team());

    send('recall');
    expect((await answered(1)).text).toBe('1');
    const convA = store.seat('demo', 'lead')!.conversation!;
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convA, cli: 'agy', cwd: resolve(aliasA), realpath: realpathSync(target),
    });

    setRoot(aliasB, 'gemini');
    send('recall');
    expect((await answered(2)).text).toBe('1');
    const convB = store.seat('demo', 'lead')!.conversation!;
    expect(convB).not.toBe(convA);
    expect(turnInput(2)).toContain('You run the team');
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convB, cli: 'agy', cwd: resolve(aliasB), realpath: realpathSync(target),
    });
  });

  test('detects adapter CLI change on the same recipe and folder', async () => {
    setRoot(box.root, 'gemini');
    seats.up(team());
    send('recall');
    expect((await answered(1)).text).toBe('1');
    const agyConv = store.seat('demo', 'lead')!.conversation!;
    expect(store.conversationBinding('demo', 'lead')!.cli).toBe('agy');

    // Edit recipes.yaml so the same recipe name runs a different CLI adapter in the same folder.
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: a }',
      'gemini: { cli: claude, model: claude-opus-5-5, account: a }',
    ].join('\n') + '\n');

    send('recall');
    expect((await answered(2)).text).toBe('1');
    const claudeConv = store.seat('demo', 'lead')!.conversation!;
    expect(claudeConv).not.toBe(agyConv);
    expect(store.conversationBinding('demo', 'lead')!.cli).toBe('claude');
  });

  test('starts fresh on unrecorded binding and after rollback drift without bumping DB version', async () => {
    const db = new Database(place.db, { readonly: true });
    expect(db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version).toBe(1);
    db.close();

    setRoot(box.root, 'gemini');
    seats.up(team());
    // Legacy state: conversation id exists in seats, but no conversation_bindings row exists.
    store.setConversation('demo', 'lead', 'legacy-unproven-id', hash('old brief'));
    expect(store.conversationBinding('demo', 'lead')).toBeNull();
    expect(seats.status(team())[0]!.oldBrief).toBe(false);

    send('recall');
    expect((await answered(1)).text).toBe('1');
    const bound = store.conversationBinding('demo', 'lead')!;
    expect(bound.conversation).not.toBe('legacy-unproven-id');
    expect(turnInput(1)).toContain('You run the team');

    // Simulate rollback to an older binary that overwrote seats.conversation without touching conversation_bindings.
    const raw = new Database(place.db);
    raw.query('UPDATE seats SET conversation = ? WHERE team = ? AND seat = ?').run('older-binary-conv', 'demo', 'lead');
    raw.close();

    send('recall');
    expect((await answered(2)).text).toBe('1');
    const refreshed = store.seat('demo', 'lead')!.conversation!;
    expect(refreshed).not.toBe('older-binary-conv');
    expect(store.conversationBinding('demo', 'lead')!.conversation).toBe(refreshed);
  });

  test('failed launch after folder change never attaches the old conversation to the new folder', async () => {
    const folderA = join(isolated, 'fail-a');
    const folderB = join(isolated, 'fail-b');
    mkdirSync(folderA);
    mkdirSync(folderB);
    setRoot(folderA, 'secret');
    seats.up(team());

    send('recall');
    expect((await answered(1)).text).toBe('1');
    const convA = store.seat('demo', 'lead')!.conversation!;
    const bindingA = store.conversationBinding('demo', 'lead')!;
    expect(bindingA).toEqual({
      conversation: convA, cli: 'agy', cwd: resolve(folderA), realpath: realpathSync(folderA),
    });

    // Fail before launch in folderB via unreadable key.
    setRoot(folderB, 'secret');
    key = { ok: false, reason: 'key lookup failed' };
    send('recall');
    await is('blocked');
    expect(store.seat('demo', 'lead')!.conversation).toBe(convA);
    expect(store.conversationBinding('demo', 'lead')).toEqual(bindingA);

    // Fix the key and restart without --fresh: folderB still starts fresh instead of resuming convA.
    key = { ok: true, value: 'made-up' };
    await seats.restart(team(), 'lead', { fresh: false, now: false });
    expect((await answered(2)).text).toBe('1');
    const convB = store.seat('demo', 'lead')!.conversation!;
    expect(convB).not.toBe(convA);
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convB, cli: 'agy', cwd: resolve(folderB), realpath: realpathSync(folderB),
    });

    // Fail after spawn in folderC (missing directory ENOENT) — binding stays on folderB, never folderC.
    const folderC = join(isolated, 'missing-folder-c');
    setRoot(folderC, 'secret');
    send('recall');
    await is('blocked');
    expect(store.seat('demo', 'lead')!.conversation).toBe(convB);
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convB, cli: 'agy', cwd: resolve(folderB), realpath: realpathSync(folderB),
    });
  });

  test('in-flight turn adopted across daemon restart binds to its launch folder, not a later config change', async () => {
    const folderA = join(isolated, 'adopt-a');
    const folderB = join(isolated, 'adopt-b');
    mkdirSync(folderA);
    mkdirSync(folderB);
    setRoot(folderA, 'gemini');
    seats.up(team());

    send('sleep 600');
    await until('turn pid recorded', () => turns()[0]?.pid != null);
    // Daemon stops while Turn 1 is still running (before init); folder changes to folderB before daemon restarts.
    seats.close();
    setRoot(folderB, 'gemini');
    await open();

    expect((await answered(1)).outcome).toBe('done');
    const convA = store.seat('demo', 'lead')!.conversation!;
    expect(store.conversationBinding('demo', 'lead')).toEqual({
      conversation: convA, cli: 'agy', cwd: resolve(folderA), realpath: realpathSync(folderA),
    });

    // Next turn runs in folderB and must start fresh rather than resuming convA.
    send('recall');
    expect((await answered(2)).text).toBe('1');
    expect(store.seat('demo', 'lead')!.conversation).not.toBe(convA);
    expect(store.conversationBinding('demo', 'lead')!.cwd).toBe(resolve(folderB));
  });

  test('preserves --fresh, bound lost-conversation recovery, removeSeat and pruneTurns cleanup', async () => {
    setRoot(box.root, 'claude');
    seats.up(team());
    send('recall');
    expect((await answered(1)).text).toBe('1');
    const firstConv = store.seat('demo', 'lead')!.conversation!;

    // --fresh clears both conversation and binding.
    await seats.restart(team(), 'lead', { fresh: true, now: true });
    expect(store.seat('demo', 'lead')!.conversation).toBeNull();
    expect(store.conversationBinding('demo', 'lead')).toBeNull();

    // A proven-bound conversation that the CLI lost still fails once, clears its binding, and recovers on retry.
    store.setConversation('demo', 'lead', 'never-was', null, {
      cli: 'claude', cwd: resolve(box.root), realpath: realpathSync(box.root),
    });
    send('hello');
    const recovered = await answered(3);
    expect(recovered.outcome).toBe('done');
    expect(turns().map((turn) => turn.outcome)).toEqual(['done', 'error', 'done']);
    expect(store.conversationBinding('demo', 'lead')!.conversation).not.toBe('never-was');
    expect(store.conversationBinding('demo', 'lead')!.conversation).not.toBe(firstConv);

    // pruneTurns removes turn_bindings; removeSeat removes conversation_bindings.
    const id = turns()[0]!.id;
    expect(store.turnBinding(id)).not.toBeNull();
    store.pruneTurns('demo', Date.now() + 60_000);
    expect(store.turnBinding(id)).toBeNull();
    store.removeSeat('demo', 'lead');
    expect(store.conversationBinding('demo', 'lead')).toBeNull();
  });
});
