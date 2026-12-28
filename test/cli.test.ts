// The program itself, against a real daemon in a home of its own, with a fake `claude`. These are
// the "done when" checks of slice 1. TEAM_ROUNDS=20 runs the full acceptance; the default is short.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { KEYS } from '../src/policy.ts';
import type { SeatStatus } from '../src/seats.ts';
import type { TurnRow } from '../src/store.ts';
import { machine, teamRunner, until } from './sandbox.ts';

const ROUNDS = Number(process.env.TEAM_ROUNDS ?? 2);
const box = machine();

const team = teamRunner(box);

async function ask<T>(...args: string[]): Promise<T> {
  const { code, out, err } = await team([...args, '--json']);
  if (code !== 0) throw new Error(`team ${args.join(' ')}: ${err}`);
  return JSON.parse(out) as T;
}

const turns = (seat: string) => ask<TurnRow[]>('log', `${seat}@demo`);
const daemonPid = (): number => Number(readFileSync(join(box.home, '.team/daemon.pid'), 'utf8'));
/** Runs `body` with the caller check on for the entity (security.callers: on), then puts the file back. */
async function securely<T>(body: () => Promise<T>): Promise<T> {
  const entity = join(box.home, '.team/cedar/entity.yaml');
  const before = readFileSync(entity, 'utf8');
  const doc = parseDocument(before);
  doc.setIn(['policies', 'security.callers'], 'on');
  writeFileSync(entity, doc.toString());
  try {
    return await body();
  } finally {
    writeFileSync(entity, before);
  }
}
async function lastTurn(seat: string, wanted: (turn: TurnRow) => boolean): Promise<TurnRow> {
  for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(50)) {
    const last = (await turns(seat)).at(-1);
    if (last !== undefined && wanted(last)) return last;
  }
  throw new Error(`${seat}: the turn did not come: ${JSON.stringify((await turns(seat)).at(-1))}`);
}

beforeAll(async () => {
  const git = (...args: string[]) => spawnSync('git', ['-C', box.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  await ask('init', 'demo', '--entity', 'cedar');
  // The key of the GLM recipe is taken away: a test may not open the machine's secret store.
  writeFileSync(join(box.home, '.team/cedar/recipes.yaml'),
    'claude: { cli: claude, model: claude-opus-5-5, account: a }\nglm: { cli: claude, model: glm-5.3, account: z }\n');
  // Each lab is proved by its two turns: the model answers, a made-up one does not.
  const proved = await ask<{ lab: string; ok: boolean; detail: string }[]>('doctor', '--recipes');
  expect(proved.map(({ lab, ok }) => ({ lab, ok }))).toEqual([{ lab: 'claude', ok: true }, { lab: 'glm', ok: true }]);
  expect(proved[0]!.detail).toBe('claude 2.1.352 (Claude Code); claude-opus-5-5 reported');
});
afterAll(async () => { await team(['daemon', 'stop']); });

describe('the program', () => {
  test(`a three-seat team does each command in a row, ${ROUNDS} times`, async () => {
    for (let round = 1; round <= ROUNDS; round += 1) {
      await ask('up', '@demo');
      await ask('add', 'builder@demo', '--role', 'builder', '--lab', 'claude');
      await ask('add', 'reviewer@demo', '--role', 'reviewer', '--lab', 'glm');
      for (const seat of ['lead', 'builder', 'reviewer']) await ask('send', `${seat}@demo`, `round ${round}`);
      for (const seat of ['lead', 'builder', 'reviewer']) {
        expect(await lastTurn(seat, (turn) => turn.ended !== null && turn.text === `ok: round ${round}`)).toMatchObject({ outcome: 'done' });
      }
      expect(await ask('swap', 'builder@demo', '--lab', 'glm')).toEqual({ from: 'claude', to: 'glm' });
      await ask('send', 'builder@demo', `swapped ${round}`);
      expect(await lastTurn('builder', (turn) => turn.text === `ok: swapped ${round}`)).toMatchObject({ outcome: 'done', model: 'glm-5.3' });
      expect(await ask('restart', 'reviewer@demo', '--fresh')).toEqual({ when: 'now' });
      await ask('down', 'reviewer@demo');
      const seats = await ask<SeatStatus[]>('status', '@demo');
      expect(seats.map((seat) => [seat.seat, seat.state, seat.waiting])).toEqual([['lead', 'idle', 0], ['builder', 'idle', 0], ['reviewer', 'stopped', 0]]);
      expect(await ask('remove', 'builder@demo')).toEqual({ kept: null });
      expect(await ask('remove', 'reviewer@demo')).toEqual({ kept: null });
      await ask('down', '@demo');
    }
  }, 20_000 + ROUNDS * 20_000);

  test('killing the daemon during a turn loses nothing', async () => {
    await ask('up', '@demo');
    await ask('send', 'lead@demo', 'sleep 1500');
    const running = await lastTurn('lead', (turn) => turn.started !== null && turn.ended === null);
    await ask('send', 'lead@demo', 'waited through it');
    const killed = daemonPid();
    process.kill(killed, 'SIGKILL');
    const after = await lastTurn('lead', (turn) => turn.text === 'ok: waited through it');
    expect(daemonPid()).not.toBe(killed);
    expect(after.id).toBe(running.id + 1);
    expect((await turns('lead')).at(-2)).toMatchObject({ id: running.id, outcome: 'done', text: 'ok: sleep 1500' });
  }, 30_000);

  test('a command with no mark and no terminal runs, recorded as an agent; with the caller check on, it is refused', async () => {
    expect((await team(['status'], { terminal: false })).code).toBe(0);
    expect((await team(['status'], { terminal: false, env: { TEAM_TURN: 'made-up' } })).code).toBe(0);
    await securely(async () => {
      for (const args of [['status'], ['send', 'lead@demo', 'x'], ['down', '@demo']]) {
        const { code, err } = await team(args, { terminal: false });
        expect(code).toBe(1);
        expect(err).toContain('refused: no mark in TEAM_TURN, and no terminal');
      }
      expect((await team(['status'], { terminal: false, env: { TEAM_TURN: 'made-up' } })).err).toContain('belongs to no running turn');
    });
  });

  test('a seat runs team with its own mark: any command, or only its rights with the caller check on', async () => {
    // The fake CLI runs the words after "team" through the `team` on its PATH.
    await ask('add', 'helper@demo', '--role', 'reviewer', '--lab', 'claude');
    const says = async (order: string) => {
      await ask('send', 'helper@demo', order);
      return (await lastTurn('helper', (turn) => turn.ended !== null && turn.text.startsWith(`${order}: `))).text;
    };
    expect(await says('team send lead hello')).toContain('started'); // the lead was idle: its turn began with it
    expect((await lastTurn('lead', (turn) => turn.text === 'ok: hello')).outcome).toBe('done');
    expect(await says('team config set turn.silent 20m helper@demo')).not.toContain('refused');
    expect(await securely(() => says('team down lead'))).toContain('refused: helper@demo may not run "down" on demo');
    await ask('remove', 'helper@demo');
  }, 30_000);

  test('a placed 0.5 seat can wait for a plain send without creating a task for the owner', async () => {
    const dir = join(box.home, 'legacy');
    mkdirSync(dir);
    writeFileSync(join(dir, 'team'), `#!/bin/sh
[ "$*" = "drops --json" ] || exit 1
echo '{"schema":{"name":"team.drops","version":1},"seat":"lead","project":"old","drops":[]}'
`, { mode: 0o755 });
    const pane = { terminal: false, env: { HERDR_PANE_ID: 'legacy', PATH: dir + ':' + box.env.PATH } };
    const owners = () => ask('inbox', '@demo', '--peek', '--all');
    const before = await owners();
    const unknown = await team(['send', 'lead@demo', 'should never arrive'], { terminal: false, env: { HERDR_PANE_ID: 'unknown' } });
    expect(unknown.err).toContain('cannot identify this pane');
    const refused = await team(['send', 'lead@demo', 'should never arrive', '--task'], pane);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('use plain send');
    const sent = await team(['send', 'lead@demo', 'from old', '--wait', '--json'], pane);
    expect(sent.code).toBe(0);
    const { id, answer } = JSON.parse(sent.out);
    expect(answer).toBe('ok: from old');
    const rows = await ask<{ id: string; text: string; sender: string; task: number }[]>('inbox', 'lead@demo', '--peek', '--all');
    expect(rows.some(m => m.text === 'should never arrive')).toBe(false);
    expect(rows.find(m => m.id === id)).toMatchObject({ sender: 'lead@old (0.5)', task: 0 });
    await expect(ask('reply', id, 'answer')).rejects.toThrow('answer through 0.5 to lead@old');
    expect(await owners()).toEqual(before);
  }, 30_000);

  test('the console asks for an answer as Owner, with a routable mailbox and no label for an outside agent', async () => {
    const args = ['send', 'lead@demo', '--owner-inbox', 'status please'];
    expect((await team(args, { terminal: false })).err).toContain('requires a local person');
    const sent = await ask<{ id: string }>(...args);
    const read = () => ask<{ replyTo: string; done: number; text: string }[]>('inbox', '@demo', '--peek', '--all');
    const answer = await until('the console answer', async () => (await read()).find(m => m.replyTo === sent.id));
    expect(answer.done).toBe(0);
    expect(answer.text).toBe(`lead@demo replied to ${sent.id.slice(-8)}\n\nok: status please`);
    const turn = await lastTurn('lead', row => row.text === 'ok: status please');
    const full = await ask<{ input: string }>('log', '@demo', '--turn', String(turn.id));
    expect(full.input).toContain('TeamCLI delivers your final text');
    expect(full.input).not.toContain('team1 reply');
    expect((await read()).find(m => m.replyTo === sent.id)?.done).toBe(0);
    expect((await team(['inbox', 'lead@demo', '--peek', '--id', sent.id])).out).toContain('from Owner');
    const row = await ask<{ sender: string; task: number; kind: string }>('inbox', 'lead@demo', '--peek', '--id', sent.id);
    expect(row).toMatchObject({ sender: 'team@demo', task: 1, kind: 'owner' });
  }, 30_000);

  test('a person and a seat write to each other through the inbox, and a task never ends in silence', async () => {
    type Message = { id: string; sender: string; text: string; kind: string };
    await ask('add', 'helper@demo', '--role', 'reviewer', '--lab', 'claude');
    await ask('send', 'helper@demo', 'team send team@demo hi there');
    const mine = await until('the message', async () => (await ask<Message[]>('inbox', '@demo')).find((one) => one.text === 'hi there'));
    expect(mine.sender).toBe('helper@demo');
    const sent = await ask<{ to: string; word: string }>('reply', mine.id.slice(-8), 'thanks');
    expect(sent.to).toBe('helper@demo');
    expect((await lastTurn('helper', (turn) => turn.text === 'ok: thanks')).outcome).toBe('done');

    await ask('send', 'lead@demo', '--task', 'do it');
    const answer = await until('the automatic answer', async () => (await ask<Message[]>('inbox', '@demo')).find((one) => one.kind === 'notice'));
    expect(answer.sender).toBe('team@demo');
    expect((await team(['inbox', '@demo', '--peek', '--all'])).out).toContain('TeamCLI');
    expect((await team(['inbox', '@demo', '--peek', '--all', '--id', answer.id])).out).toContain('from TeamCLI');
    expect(answer.text).toStartWith('Automatic answer: lead@demo ended its turn on your task');
    await expect(ask('reply', answer.id.slice(-8), 'no')).rejects.toThrow('is a notice: it asks for no answer');
    await ask('remove', 'helper@demo');
  }, 30_000);

  test('role list shows the roles, and role check passes the default roles on every CLI', async () => {
    const roles = await ask<{ name: string }[]>('role', 'list');
    expect(roles.map((one) => one.name)).toEqual(expect.arrayContaining(['builder', 'reviewer']));
    for (const { name } of roles) {
      const checks = await ask<{ cli: string; leaks: unknown[] }[]>('role', 'check', name);
      expect(checks.map((check) => check.cli)).toEqual(['claude', 'codex', 'agy', 'grok', 'vibe']);
      expect(checks.flatMap((check) => check.leaks)).toEqual([]);
    }
    const builder = join(box.home, '.team/cedar/roles/builder/role.yaml');
    const before = readFileSync(builder, 'utf8');
    writeFileSync(builder, before.replace('run: [git, gh, bun, team]', 'run: [git, gh, bun, team, timeout]'));
    const { code, err } = await team(['role', 'check', 'builder', '--cli', 'claude']);
    writeFileSync(builder, before);
    expect(code).toBe(1);
    expect(err).toContain('would get through builder');
  });

  test('a broken entity keeps checks strict without disabling healthy teams or daemon commands', async () => {
    const folder = join(box.home, '.team/broken');
    const file = join(folder, 'entity.yaml');
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, 'machines: [');
    try {
      expect((await team(['daemon', 'status'])).code).toBe(0);
      expect((await team(['status', '@demo'])).code).toBe(0);
      expect((await team(['up', '@demo'], { terminal: false })).err).toContain('refused:');
      expect((await team(['daemon', 'stop'])).code).toBe(0);
    } finally {
      renameSync(file, join(folder, 'invalid.yaml'));
    }
  }, 30_000);

  test('config explain gives every policy its value and the file it comes from; config set writes one level', async () => {
    type Explained = { key: string; shown: string; level: string; file: string | null };
    const all = await ask<Explained[]>('config', 'explain', '@demo');
    expect(all.map((one) => one.key)).toEqual(Object.keys(KEYS));
    for (const one of all) expect({ key: one.key, sourced: one.shown !== '' && (one.file === null) === (one.level === 'default') }).toEqual({ key: one.key, sourced: true });
    expect(await ask('config', 'set', 'turn.silent', '5m', '@demo')).toEqual({ file: join(box.home, '.team/cedar/teams/demo.yaml') });
    const single = await ask<Explained[]>('config', 'explain', 'turn.silent', 'lead@demo');
    expect(single.map((one) => one.key)).toEqual(['turn.silent']);
    expect((await team(['config', 'get', 'turn.silent', 'lead@demo'])).out).toBe('5m');
    expect((await ask<Explained[]>('config', 'explain', 'lead@demo')).map((one) => one.key)).toEqual([...Object.keys(KEYS), 'ssh']);
    expect(single[0])
      .toMatchObject({ shown: '5m', level: 'team', file: join(box.home, '.team/cedar/teams/demo.yaml') });
    await ask('config', 'set', 'turn.silent', '--unset', '@demo');
    expect((await ask<Explained[]>('config', 'explain', 'turn.silent', '@demo'))[0]).toMatchObject({ shown: '20m', level: 'default', file: null });
    // ssh is the role's: off unless the role turns it on, and shown for a seat.
    expect((await ask<Explained[]>('config', 'explain', 'ssh', 'lead@demo'))[0]).toMatchObject({ key: 'ssh', shown: 'off', level: 'default', file: null });
    const lead = join(box.home, '.team/cedar/roles/lead/role.yaml');
    const before = readFileSync(lead, 'utf8');
    writeFileSync(lead, `${before}\nssh: true\n`);
    try {
      expect((await ask<Explained[]>('config', 'explain', 'ssh', 'lead@demo'))[0]).toMatchObject({ key: 'ssh', shown: 'on', level: 'role', file: lead });
    } finally {
      writeFileSync(lead, before);
    }
    const { code, err } = await team(['config', 'set', 'turn.silent', 'soon', '@demo']);
    expect(code).toBe(1);
    expect(err).toContain('turn.silent must be a time such as 90s, 20m, 2h or 14d');
    // A person locks a key; then no team sets it.
    await ask('config', 'set', 'keep.turns', '--lock', '@demo');
    const locked = await team(['config', 'set', 'keep.turns', '7d', '@demo']);
    expect({ code: locked.code, refused: locked.err.includes('refused: cedar locks keep.turns') }).toEqual({ code: 1, refused: true });
    await ask('config', 'set', 'keep.turns', '--unlock', '@demo');
    await ask('config', 'set', 'keep.turns', '7d', '@demo');
  });

  test('the n8n alarm: a coordinator in trouble reaches an outside program by the webhook; the program runs only its commands', async () => {
    const got: { type: string; seat: string | null; secret: string | null }[] = [];
    const n8n = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(request) {
        const event = await request.json() as { type: string; seat: string | null };
        got.push({ type: event.type, seat: event.seat, secret: request.headers.get('x-team-secret') });
        return new Response('ok');
      },
    });
    const entity = join(box.home, '.team/cedar/entity.yaml');
    const before = readFileSync(entity, 'utf8');
    try {
      const made = await ask<{ token: string; secret: string }>('client', 'add', 'n8n', '--team', 'demo', '--allow', 'status,restart', '--events', `http://127.0.0.1:${n8n.port}/webhook/team`);
      const doc = parseDocument(before);
      doc.set('coordinator', 'lead@demo');
      writeFileSync(entity, doc.toString());
      await ask('up', '@demo');
      // It fails until the fault ends below; its message waits, and is answered after the restart.
      await ask('send', 'lead@demo', 'oddtill');
      await until('the alarm at n8n', () => got.some((event) => event.type === 'alarm.opened' && event.seat === 'lead'), 15_000);
      expect(got.find((event) => event.type === 'alarm.opened')!.secret).toBe(made.secret);

      const as = (...args: string[]) => team(args, { env: { TEAM_CLIENT: made.token } });
      expect((await as('status', '--json')).code).toBe(0);
      const swap = await as('swap', 'lead@demo', '--lab', 'glm');
      expect({ code: swap.code, err: swap.err.split('\n')[0] }).toEqual({ code: 1, err: 'team: refused: the client n8n may not run "swap" on demo' });
      expect((await as('client', 'list')).err).toStartWith('team: refused: the client n8n may not run "client list"');
      writeFileSync(join(box.home, 'odd-ends'), '');
      expect((await as('restart', 'lead@demo', '--fresh', '--now')).code).toBe(0);
      await lastTurn('lead', (turn) => turn.outcome === 'done' && turn.text === 'ok: oddtill');
      expect((await team(['status', '--all'], { env: { TEAM_CLIENT: 'made-up' } })).err).toBe('team: refused: the token in TEAM_CLIENT belongs to no client');
    } finally {
      writeFileSync(entity, before);
      await team(['client', 'remove', 'n8n']);
      // The team stays up, as the tests after this one expect it.
      await team(['up', '@demo']);
      n8n.stop(true);
    }
  }, 60_000);

  test('usage names each account of the recipes, with the tokens of its turns', async () => {
    const accounts = await ask<{ account: string; labs: string[]; tokens: { tokens: number }[] }[]>('usage', '--days', '3');
    expect(accounts.map(({ account, labs }) => ({ account, labs }))).toEqual([{ account: 'a', labs: ['cedar/claude'] }, { account: 'z', labs: ['cedar/glm'] }]);
    expect(accounts[0]!.tokens.length).toBeGreaterThan(0);
    expect((await team(['usage', '--days', '99'])).err).toStartWith('team: --days takes a whole number from 1 to 30');
  });

  test.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('daemon install is a person\'s, and goes through the service manager', async () => {
    const refused = await team(['daemon', 'install'], { terminal: false });
    expect(refused.code).toBe(1);
    const done = await ask<{ file: string; installed: boolean }>('daemon', 'install');
    expect(done.installed).toBe(true);
    expect(existsSync(done.file)).toBe(true);
    expect((await ask<{ installed: boolean }>('daemon', 'status')).installed).toBe(true);
    await ask('daemon', 'install', '--remove');
    expect(existsSync(done.file)).toBe(false);
    expect(readFileSync(join(box.home, 'service-calls.log'), 'utf8')).toMatch(process.platform === 'darwin' ? /launchctl bootstrap gui\/\d+ / : /systemctl --user enable /);
  });

  // It takes the ten seconds of grace, so it runs with the full acceptance only.
  test.skipIf(ROUNDS < 20)('a turn that ignores the stop is stopped harder, and the command still answers', async () => {
    await ask('up', 'lead@demo');
    await ask('send', 'lead@demo', 'stubborn');
    await lastTurn('lead', (turn) => turn.started !== null && turn.ended === null);
    const seats = await ask<SeatStatus[]>('down', 'lead@demo', '--now');
    expect(seats[0]).toMatchObject({ state: 'stopped', waiting: 1, turn: null });
    expect((await turns('lead')).at(-1)).toMatchObject({ outcome: 'cut' });
    expect(await ask('restart', 'lead@demo', '--fresh', '--now')).toEqual({ when: 'now' });
    await ask('down', 'lead@demo', '--now');
  }, 60_000);

  test('two first commands at the same moment make one daemon', async () => {
    await ask('daemon', 'stop');
    const all = await Promise.all([1, 2, 3, 4].map(() => ask<{ pid: number }>('daemon', 'status')));
    expect(new Set(all.map(({ pid }) => pid)).size).toBe(1);
  }, 30_000);

  test('events come one per line, by type, after an id', async () => {
    await ask('up', '@demo');
    await ask('down', '@demo');
    const { code, out } = await team(['events', '--type', 'command', '--json']);
    expect(code).toBe(0);
    type Found = { id: number; type: string; entity: string | null; team: string | null; data: { by: string } };
    const found = out.split('\n').map((line) => JSON.parse(line) as Found);
    expect(found.length).toBeGreaterThan(1);
    // `daemon stop` touches no team, so it names no entity.
    expect(found.every((event) => event.type === 'command' && event.entity === (event.team ? 'cedar' : null))).toBe(true);
    // Each names who ran it: a person, the seat of an earlier test, or the client of the test before.
    expect([...new Set(found.map((event) => event.data.by))].sort()).toEqual(['a person', 'helper@demo', 'the client n8n']);
    const after = await team(['events', '--type', 'command', '--after', String(found.at(-2)!.id), '--json']);
    expect(after.out.split('\n').map((line) => (JSON.parse(line) as { id: number }).id)).toEqual([found.at(-1)!.id]);
    expect((await team(['events', '--after', 'soon'])).err).toContain('--after takes an event id');
  });

  test('a mistake is one line with what to do, and exit 1', async () => {
    const unknown = await team(['remove', 'ghost@demo']);
    expect(unknown).toMatchObject({ code: 1, out: '' });
    expect(unknown.err).toBe('team: demo has no seat "ghost"\n  it has: lead');
    expect((await team(['up', '--wat'])).err).toContain("Unknown option '--wat'");
    expect((await team(['dance'])).err).toContain('no command "dance"');
  });
});
