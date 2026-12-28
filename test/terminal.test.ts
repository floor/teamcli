// The terminal runner: a fake interactive Claude in a real tmux, whose server lives in the test's
// home, joined to a real TalkyAI hub there. Skipped where tmux or talky is missing.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { identify } from '../src/caller.ts';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { SILENT_MS, Seats } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { Hub } from '../src/talky.ts';
import { JOIN_MS, pretrust, sessionOf, SOCKET, Terminals } from '../src/terminal.ts';
import { machine, proveLabs, restoreEnv, until, type Machine } from './sandbox.ts';

const TMUX = Bun.which('tmux');
const TALKY = Bun.which('talky');
const ready = TMUX !== null && TALKY !== null;
const before = { ...process.env };

let box: Machine;
let place: Paths;
let config: Config;
let store: Store;
let seats: Seats;
let post: Post;
let hub: Hub;
let env: Record<string, string>;
let hubProcess: ChildProcess;

beforeEach(async () => {
  if (!ready) return;
  box = machine();
  Object.assign(process.env, box.env);
  const talkyHome = join(box.home, 'talky');
  const tmuxHome = join(box.home, 'tmux');
  mkdirSync(talkyHome, { recursive: true });
  mkdirSync(tmuxHome, { recursive: true });
  // `claude` here is the fake terminal; `talky` is the real one, for its hook entries.
  const bin = join(box.home, 'terminal-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-terminal.ts')}" "$@"\n`, { mode: 0o755 });
  env = {
    ...box.env, PATH: `${bin}:${dirname(TALKY!)}:${dirname(process.execPath)}:/usr/bin:/bin`,
    TALKYAI_HOME: talkyHome, TMUX_TMPDIR: tmuxHome, TEAM_HOME: join(box.home, '.team'),
  };
  hubProcess = spawn(TALKY!, ['hub'], { env, stdio: 'ignore' });
  hub = new Hub(talkyHome);
  for (const end = Date.now() + 10_000; !await hub.running(); await Bun.sleep(50)) if (Date.now() > end) throw new Error('no hub');
  place = paths(env);
  config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');
  store = new Store(place.db);
  proveLabs(store, config);
  seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place, terminals: new Terminals({ tmux: TMUX!, talky: TALKY!, hub, paths: place, env }) });
  post = new Post({ config, store, seats, hub });
  await seats.open();
  await post.open();
});

afterEach(() => {
  try {
    if (!ready) return;
    post?.close();
    seats?.close();
    if (env) spawnSync(TMUX!, ['-L', SOCKET, 'kill-server'], { env: { ...env, TMUX: '' } });
    hubProcess?.kill();
  } finally {
    restoreEnv(before);
  }
});

const team = () => config.team('demo');
const state = () => store.seat('demo', 'lead')?.state;
const started = () => until('the terminal', () => existsSync(join(box.root, '.terminal.json')) && JSON.parse(readFileSync(join(box.root, '.terminal.json'), 'utf8')));
const tick = async (now = Date.now()) => {
  seats.tick(now);
  await Bun.sleep(150); // the checks of terminals run after the tick returns
};

describe.skipIf(!ready)('a terminal seat', () => {
  setDefaultTimeout(20_000);
  test('launches in tmux with its address, its mark and TalkyAI hooks, its effort, and its folder trusted', async () => {
    config.setPolicy(team(), 'seat', 'lead', 'effort', 'low');
    const file = join(place.home, 'cedar/entity.yaml');
    writeFileSync(file, readFileSync(file, 'utf8') + 'author: {name: Example, email: test@example.com}\n');
    seats.up(team());
    const launched = await started();
    expect(launched.seat).toBe('lead@demo');
    expect(launched).toMatchObject({ author: 'Example', ghDir: join(place.home, 'gh/demo/lead'), global: '/dev/null' });
    expect(launched.talkyHome).toBe(join(box.home, 'talky'));
    const argv: string[] = launched.argv;
    expect(argv).toContain('--session-id');
    expect(argv.slice(argv.indexOf('--effort'), argv.indexOf('--effort') + 2)).toEqual(['--effort', 'low']);
    const settings = JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1]!, 'utf8'));
    expect(Object.keys(settings.hooks)).toEqual(expect.arrayContaining(['SessionStart', 'Stop', 'Notification', 'SessionEnd']));
    expect(JSON.stringify(settings.hooks.SessionStart)).toContain('hook SessionStart --cli auto --listen');
    // Its commands are its own: the mark names the seat.
    expect(identify({ mark: launched.mark, pid: process.pid }, store)).toEqual({ kind: 'seat', team: 'demo', seat: 'lead' });
    const trusted = JSON.parse(readFileSync(join(box.home, '.claude.json'), 'utf8'));
    expect(trusted.projects[box.root].hasTrustDialogAccepted).toBe(true);

    await until('joined', async () => (await hub.who('lead@demo')) !== null);
    await tick();
    await until('idle', () => state() === 'idle');
  });

  test('a message to it is queued in TalkyAI, never in a turn', async () => {
    seats.up(team());
    await started();
    await until('joined', async () => (await hub.who('lead@demo'))?.state === 'idle');
    const sent = await post.send({ from: 'team@demo', to: 'lead@demo', text: 'hello' });
    expect(sent.word).toBe('queued');
    expect(store.waiting('demo', 'lead')).toEqual([]);
    expect(await hub.borrow('lead@demo')).toBe(true);
    expect(await hub.unread('lead@demo')).toHaveLength(1);
  });

  test('a dialog left open blocks it, with one alarm', async () => {
    await seats.add(team(), { name: 'helper', role: 'builder', lab: 'claude' });
    seats.up(team());
    await started();
    await until('joined', async () => (await hub.who('lead@demo'))?.state === 'idle');
    writeFileSync(join(box.root, 'dialog'), '');
    await until('the hub sees it', async () => (await hub.who('lead@demo'))?.state === 'blocked');
    await tick();
    await until('blocked', () => state() === 'blocked');
    expect(store.seat('demo', 'lead')?.reason).toStartWith('a dialog is open: permission prompt');
    await tick();
    expect(store.events({ type: 'alarm' }).filter((event) => event.seat === 'lead')).toHaveLength(1);

    writeFileSync(join(box.root, 'answer'), '');
    await until('the hub sees it', async () => (await hub.who('lead@demo'))?.state === 'idle');
    await tick();
    await until('idle again', () => state() === 'idle');
    expect(store.episode('demo', 'lead')).toBeNull();
  });

  test('a failed removal of a blocked terminal reports the closure and allows restart', async () => {
    await seats.add(team(), { name: 'helper', role: 'builder', lab: 'claude' });
    seats.up(team(), 'lead');
    const { mark } = await started();
    writeFileSync(join(box.root, 'dialog'), '');
    await until('the dialog', async () => (await hub.who('lead@demo'))?.state === 'blocked');
    await tick();
    await until('blocked', () => state() === 'blocked' && store.episode('demo', 'lead'));
    config.removeSeat = () => { throw new Error('roster write failed'); };
    await expect(seats.remove(team(), 'lead', 'helper')).rejects.toThrow('roster write failed');
    expect(team().lead).toBe('lead');
    expect(store.turnByMark(mark)).toBeNull();
    expect(state()).toBe('failed');
    expect(store.seat('demo', 'lead')!.reason).toContain('team restart lead@demo');
    await until('the stale dialog alarm is replaced', () => store.episode('demo', 'lead')?.state === 'failed');
    writeFileSync(join(box.root, 'answer'), '');
    await seats.restart(team(), 'lead', { fresh: false, now: true });
    await until('resumed terminal', () => readFileSync(join(box.root, '.terminal.json'), 'utf8').includes('--resume'));
    await until('idle terminal', async () => (await hub.who('lead@demo'))?.state === 'idle');
    await tick();
    await until('idle seat', () => state() === 'idle');
    expect(store.episode('demo', 'lead')).toBeNull();
  });

  test('a message unread for twenty minutes is an alarm, whatever its hooks say', async () => {
    seats.up(team());
    await started();
    await until('joined', async () => (await hub.who('lead@demo'))?.state === 'idle');
    await post.send({ from: 'team@demo', to: 'lead@demo', text: 'are you there' });
    const now = Date.now();
    await tick(now);
    expect(store.episode('demo', 'lead', true)).toBeNull();
    await tick(now + SILENT_MS + 1000);
    await until('the alarm', () => store.episode('demo', 'lead', true));
    expect(store.episode('demo', 'lead', true)?.reason).toStartWith('1 message unread for 20 minutes');
  });

  test('one that never joins has failed after a minute; one whose CLI ends has failed', async () => {
    writeFileSync(join(box.root, 'no-join'), '');
    seats.up(team());
    await started();
    await tick();
    expect(state()).toBe('starting');
    await tick(Date.now() + JOIN_MS + 1000);
    await until('failed', () => state() === 'failed');
    expect(store.seat('demo', 'lead')?.reason).toStartWith('it has not joined TalkyAI a minute after launch: open it to see why');

    await seats.restart(team(), 'lead', { fresh: false, now: true });
    await until('launched again', () => readFileSync(join(box.root, '.terminal.json'), 'utf8').includes('--resume'));
    writeFileSync(join(box.root, 'quit'), '');
    await until('closed', () => spawnSync(TMUX!, ['-L', SOCKET, 'has-session', '-t', `=${sessionOf('demo', 'lead')}`], { env }).status !== 0);
    await tick();
    await until('failed', () => state() === 'failed');
    expect(store.seat('demo', 'lead')?.reason).toStartWith('its terminal closed');
    expect(store.openTurns()).toEqual([]);
  });

  test('down closes its terminal, and its mark with it', async () => {
    seats.up(team());
    const { mark } = await started();
    await seats.down(team(), undefined, false);
    expect(spawnSync(TMUX!, ['-L', SOCKET, 'has-session', '-t', `=${sessionOf('demo', 'lead')}`], { env }).status).not.toBe(0);
    expect(identify({ mark, pid: process.pid }, store).kind).not.toBe('seat'); // the closed mark names no seat
    expect(() => identify({ mark, pid: process.pid }, store, undefined, true)).toThrow('belongs to no running turn'); // with the caller check on
  });
});

describe('pretrust', () => {
  test('leaves a file it does not understand alone', () => {
    const home = machine().home;
    writeFileSync(join(home, '.claude.json'), '[1]');
    expect(() => pretrust(home, join(home, '..'))).toThrow('does not hold an object');
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe('[1]');
  });

  test('keeps what else the file holds, and never trusts the home folder for good', () => {
    const box = machine();
    writeFileSync(join(box.home, '.claude.json'), JSON.stringify({ theme: 'dark', projects: { '/elsewhere': { allowedTools: [] } } }));
    pretrust(box.home, box.home);
    expect(JSON.parse(readFileSync(join(box.home, '.claude.json'), 'utf8')).projects[box.home]).toBeUndefined();
    pretrust(box.home, box.root);
    const doc = JSON.parse(readFileSync(join(box.home, '.claude.json'), 'utf8'));
    expect(doc.theme).toBe('dark');
    expect(doc.projects['/elsewhere']).toEqual({ allowedTools: [] });
    expect(doc.projects[box.root]).toEqual({ hasTrustDialogAccepted: true });
  });
});
