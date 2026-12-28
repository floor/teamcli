import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Launch, RunEvent } from '../src/cli/adapter.ts';
import { claude } from '../src/cli/claude.ts';
import { isSameProcess } from '../src/process.ts';
import { Turns, turnEnv } from '../src/runner.ts';
import { machine, until } from './sandbox.ts';

const box = machine();
const before = { ...process.env };
const turns = new Turns(join(box.home, 'turns'));
let next = 1;

beforeAll(() => { Object.assign(process.env, box.env); });
afterAll(() => { Object.assign(process.env, before); });

const launch = (id: string, resume = false): Omit<Launch, 'promptFile'> => ({
  recipe: { lab: 'claude', cli: 'claude', model: 'm1', account: 'main' },
  role: { name: 'r', dir: '/nowhere', brief: '', read: [], write: [], run: [], deny: [], extra: {}, ssh: false },
  bypass: false, cwd: box.root, read: [], write: [], socket: '/s', conversation: { id, resume },
});

function begin(input: string, id: string = crypto.randomUUID(), resume = false) {
  const events: RunEvent[] = [];
  const turn = { id: next++, team: 'demo', seat: 'lead', mark: 'mark-1', input };
  const run = turns.begin(turn, claude, launch(id, resume), (event) => events.push(event));
  return { turn, run, events, id };
}

describe('a turn', () => {
  test('starts, answers and ends; the next one continues the conversation', async () => {
    const first = begin('hello');
    expect(await first.run.ended).toEqual({ type: 'ended', outcome: 'done', text: 'ok: hello', tokens: 15 });
    expect(first.events.map((event) => event.type)).toEqual(['started', 'usage', 'activity']);
    expect(first.events[0]).toEqual({ type: 'started', conversation: first.id, model: 'm1' });
    expect((await begin('recall', first.id, true).run.ended).text).toBe('2');
  });

  test('gets its mark and a short list of variables, and nothing else', async () => {
    process.env.SECRET_OF_ANOTHER = 'x';
    const names = (await begin('env').run.ended).text.split(' ');
    expect(names).toContain('TEAM_TURN');
    expect(names).toContain('TALKY_OFF');
    expect(names).not.toContain('SECRET_OF_ANOTHER');
    delete process.env.SECRET_OF_ANOTHER;
    expect(turnEnv({ A: '1' }, { HOME: '/h', CLAUDECODE: '1' })).toEqual({ HOME: '/h', TALKY_OFF: '1', A: '1' });
  });

  test('runs in its folder', async () => {
    expect((await begin('where').run.ended).text).toBe(box.root);
  });

  test('an interrupted one is cut, and its conversation goes on', async () => {
    const { run, events, id } = begin('sleep 30000');
    await until('the start', () => events.some((event) => event.type === 'started'));
    run.interrupt();
    expect((await run.ended).outcome).toBe('cut');
    expect((await begin('recall', id, true).run.ended).text).toBe('2');
  });

  test('one that ends without a result is an error, in the words of the CLI', async () => {
    expect(await begin('crash').run.ended).toMatchObject({ outcome: 'error', text: 'fake: it broke' });
  });

  test('a limit, a sign-in and a lost conversation are told apart', async () => {
    expect((await begin('limit').run.ended).outcome).toBe('quota');
    expect((await begin('login').run.ended).outcome).toBe('login');
    const lost = await begin('hello', 'never-was', true).run.ended;
    expect(claude.lostConversation(lost.text)).toBe(true);
  });
});

describe('a turn whose daemon was killed', () => {
  // A second process starts the turn and is killed, as a daemon could be.
  async function orphan(input: string): Promise<{ id: number; team: string; seat: string; pid: number; start: string }> {
    const turn = { id: next++, team: 'demo', seat: 'lead', mark: 'm', input };
    const script = `
      import { Turns } from ${JSON.stringify(join(import.meta.dir, '../src/runner.ts'))};
      import { claude } from ${JSON.stringify(join(import.meta.dir, '../src/cli/claude.ts'))};
      const run = new Turns(${JSON.stringify(join(box.home, 'turns'))})
        .begin(${JSON.stringify(turn)}, claude, ${JSON.stringify(launch(crypto.randomUUID()))}, () => {});
      console.log(JSON.stringify({ pid: run.pid, start: run.start }));
      await run.ended;
    `;
    const daemon = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const line = await new Promise<string>((resolve) => daemon.stdout.once('data', (data) => resolve(String(data))));
    const gone = new Promise((resolve) => daemon.once('exit', resolve));
    daemon.kill('SIGKILL');
    await gone;
    return { ...turn, ...JSON.parse(line) as { pid: number; start: string } };
  }

  test('goes on running, and is followed to its end', async () => {
    const turn = await orphan('sleep 700');
    expect(isSameProcess(turn.pid, turn.start)).toBe(true);
    const events: RunEvent[] = [];
    const run = turns.adopt(turn, claude, (event) => events.push(event))!;
    expect(await run.ended).toMatchObject({ outcome: 'done', text: 'ok: sleep 700' });
    expect(events[0]).toMatchObject({ type: 'started' });
  });

  test('one that ended meanwhile ends as it did', async () => {
    const turn = await orphan('hello');
    await until('its end', () => !isSameProcess(turn.pid, turn.start));
    expect(await turns.adopt(turn, claude, () => {})!.ended).toMatchObject({ outcome: 'done', text: 'ok: hello' });
  });

  test('its process id is on disk even when the store never got it', async () => {
    const turn = await orphan('sleep 500');
    const file = turns.file(turn, 'pid');
    expect(await until('the process id', () => existsSync(file) && Number(readFileSync(file, 'utf8')))).toBe(turn.pid);
    expect(await turns.adopt({ ...turn, pid: null, start: null }, claude, () => {})!.ended).toMatchObject({ outcome: 'done' });
  });

  test('one that never started is nothing', () => {
    expect(turns.adopt({ id: 9999, team: 'demo', seat: 'lead', pid: null, start: null }, claude, () => {})).toBeNull();
  });
});
