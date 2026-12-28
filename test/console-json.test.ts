import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { events, log } from '../src/commands/see.ts';
import type { TurnRow } from '../src/store.ts';
import { machine, teamRunner, until } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');

class StopFollow extends Error {}

function makeTurn(overrides: Partial<TurnRow> = {}): TurnRow {
  return {
    id: 1,
    team: 'demo',
    seat: 'lead',
    pid: 100,
    start: '2026-12-28T16:00:00.000Z',
    lab: 'claude',
    cli: 'claude',
    account: 'a',
    brief: 'hash',
    model: 'claude-opus-5-5',
    outcome: null,
    tokens: 15,
    text: '',
    began: 1_700_000_000_000,
    started: 1_700_000_000_100,
    ended: null,
    ...overrides,
  };
}

describe('help advertises --json for log and events', () => {
  const runHelp = (args: string[]) => spawnSync(process.execPath, [MAIN, ...args], {
    encoding: 'utf8',
    timeout: 5_000,
  });

  test('team log --help advertises --json and preserves existing options', () => {
    const res = runHelp(['log', '--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('team log [seat | @team] [-f] [--turn <id>] [--json]');
    expect(res.stdout).toContain('--json');
    expect(res.stdout).toContain('NDJSON');
  });

  test('team events --help advertises --json and preserves existing options', () => {
    const res = runHelp(['events', '--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('team events [@team] [-f] [--after <id>] [--type <type>] [--json]');
    expect(res.stdout).toContain('--json');
    expect(res.stdout).toContain('NDJSON');
  });

  test('team --help lists log and events with --json noted in summaries', () => {
    const res = runHelp(['--help']);
    expect(res.status).toBe(0);
    const lines = res.stdout.split('\n');
    const logLine = lines.find((line) => /^\s+log\s+/.test(line));
    const eventsLine = lines.find((line) => /^\s+events\s+/.test(line));
    expect(logLine).toBeDefined();
    expect(eventsLine).toBeDefined();
    expect(logLine!).toContain('--json');
    expect(eventsLine!).toContain('--json');
  });
});

describe('log and events command-level JSON / NDJSON and plain text behavior', () => {
  test('log -f emits start/work/end NDJSON rows and plain text through Input.print without calling console.log directly', async () => {
    const printed: { result: unknown; text: string }[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    let listPoll = 0;

    const oldEnded = makeTurn({ id: 1, outcome: 'done', ended: 1_700_000_000_500, text: 'old' });
    const running = makeTurn({ id: 2, seat: 'builder', lab: 'claude', outcome: null, ended: null });
    const finishedRunning = makeTurn({ id: 2, seat: 'builder', lab: 'claude', outcome: 'done', ended: 1_700_000_002_000, text: 'done' });
    const quickError = makeTurn({ id: 3, seat: 'reviewer', lab: 'glm', outcome: 'error', ended: 1_700_000_003_000, text: 'boom' });

    const call = async (command: string, args: Record<string, unknown>): Promise<unknown> => {
      expect(command).toBe('log');
      if (args.turn === undefined) {
        listPoll += 1;
        if (listPoll === 1) return [oldEnded, running];
        if (listPoll === 2) return [oldEnded, finishedRunning, quickError];
        if (listPoll === 3) return [oldEnded, finishedRunning, quickError];
        throw new StopFollow();
      }
      if (args.turn === '2') {
        if (listPoll === 1) {
          return { ...running, input: 'go', work: ['reading files'] };
        }
        return { ...finishedRunning, input: 'go', work: ['reading files', 'line one\nline two'] };
      }
      if (args.turn === '3') {
        return { ...quickError, input: 'check', work: ['failed step'] };
      }
      throw new Error(`unexpected turn ${String(args.turn)}`);
    };

    try {
      await expect(log.run({
        words: ['@demo'],
        options: { follow: true },
        call,
        print: (result, text) => printed.push({ result, text }),
      })).rejects.toThrow(StopFollow);
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }

    // Old ended turn (id=1) is skipped on initial poll; turn 2 streams incrementally across polls;
    // turn 3 starts and ends on poll 2; poll 3 emits zero duplicate rows.
    expect(printed.map((entry) => entry.result)).toEqual([
      { type: 'start', turn: 2, team: 'demo', seat: 'builder', lab: 'claude' },
      { type: 'work', turn: 2, team: 'demo', seat: 'builder', line: 'reading files' },
      { type: 'work', turn: 2, team: 'demo', seat: 'builder', line: 'line one\nline two' },
      { type: 'end', turn: 2, team: 'demo', seat: 'builder', outcome: 'done' },
      { type: 'start', turn: 3, team: 'demo', seat: 'reviewer', lab: 'glm' },
      { type: 'work', turn: 3, team: 'demo', seat: 'reviewer', line: 'failed step' },
      { type: 'end', turn: 3, team: 'demo', seat: 'reviewer', outcome: 'error' },
    ]);

    // Every JSON-serialized row is a single line of valid NDJSON even when `line` contains '\n'.
    const ndjsonLines = printed.map((entry) => JSON.stringify(entry.result));
    for (const raw of ndjsonLines) {
      expect(raw).not.toContain('\n');
      expect(() => JSON.parse(raw)).not.toThrow();
    }

    // Exact plain-text output is preserved.
    expect(printed.map((entry) => entry.text)).toEqual([
      '--- turn 2 · builder@demo · claude',
      'reading files',
      'line one\nline two',
      '--- turn 2 · done',
      '--- turn 3 · reviewer@demo · glm',
      'failed step',
      '--- turn 3 · error',
    ]);
  });

  test('non-follow log preserves JSON array/object output and plain text formatting', async () => {
    const turn = makeTurn({ id: 7, outcome: 'done', ended: 1_700_000_001_000, text: 'all good' });
    const fullTurn = { ...turn, input: 'do work\n', work: ['step 1', 'step 2'] };

    const listOut: { result: unknown; text: string }[] = [];
    await log.run({
      words: ['lead@demo'],
      options: {},
      call: async () => [turn],
      print: (result, text) => listOut.push({ result, text }),
    });
    expect(listOut).toHaveLength(1);
    expect(listOut[0]!.result).toEqual([turn]);
    expect(listOut[0]!.text).toContain('TURN');
    expect(listOut[0]!.text).toContain('all good');

    const emptyOut: { result: unknown; text: string }[] = [];
    await log.run({
      words: ['lead@demo'],
      options: {},
      call: async () => [],
      print: (result, text) => emptyOut.push({ result, text }),
    });
    expect(emptyOut).toEqual([{ result: [], text: 'no turns yet' }]);

    const singleOut: { result: unknown; text: string }[] = [];
    await log.run({
      words: ['lead@demo'],
      options: { turn: '7' },
      call: async () => fullTurn,
      print: (result, text) => singleOut.push({ result, text }),
    });
    expect(singleOut).toHaveLength(1);
    expect(singleOut[0]!.result).toEqual(fullTurn);
    expect(singleOut[0]!.text).toBe([
      'turn 7 · lead@demo · claude · claude-opus-5-5 · done',
      '', 'do work', '', '--- work', 'step 1', 'step 2', '', '--- answer', 'all good',
    ].join('\n'));
  });

  test('events preserves existing NDJSON and plain text output for both snapshot and follow', async () => {
    const e1 = { id: 10, at: '2026-12-28T16:10:00.000Z', type: 'command', entity: 'cedar', team: 'demo', seat: null, data: { command: 'up', by: 'a person' } };
    const e2 = { id: 11, at: '2026-12-28T16:10:01.000Z', type: 'turn.ended', entity: 'cedar', team: 'demo', seat: 'lead', data: { turn: 1, outcome: 'done' } };

    const snap: { result: unknown; text: string }[] = [];
    await events.run({
      words: [],
      options: {},
      call: async () => [e1, e2],
      print: (result, text) => snap.push({ result, text }),
    });
    expect(snap.map((entry) => entry.result)).toEqual([e1, e2]);
    expect(snap[0]!.text).toContain('command');
    expect(snap[1]!.text).toContain('lead@demo');

    let poll = 0;
    const afterSeen: Array<string | undefined> = [];
    const followed: unknown[] = [];
    await expect(events.run({
      words: [],
      options: { follow: true, after: '9' },
      call: async (_cmd, args) => {
        afterSeen.push(args.after as string | undefined);
        poll += 1;
        if (poll === 1) return [e1];
        if (poll === 2) return [e2];
        throw new StopFollow();
      },
      print: (result) => followed.push(result),
    })).rejects.toThrow(StopFollow);

    expect(afterSeen).toEqual(['9', '10', '11']);
    expect(followed).toEqual([e1, e2]);
  });
});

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

  function spawnFollow(args: string[]) {
    const lines: string[] = [];
    let partial = '';
    let stderr = '';
    const child = spawn(process.execPath, [MAIN, ...args], {
      cwd: box.root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      partial += chunk;
      const parts = partial.split('\n');
      partial = parts.pop()!;
      for (const line of parts) lines.push(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const exited = await Promise.race([
          new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
          Bun.sleep(2_000).then(() => false),
        ]);
        if (!exited && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        }
      }
    };
    return { child, lines, stderr: () => stderr, stop };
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

    // Seed one completed turn so follow tests prove historical finished turns are not replayed.
    await ask('send', 'lead@demo', 'seed turn');
    await lastTurn('lead', (turn) => turn.outcome === 'done' && turn.text === 'ok: seed turn');
  }, 30_000);

  afterAll(async () => {
    await team(['daemon', 'stop']);
  }, 15_000);

  test('non-follow log --json and log --turn --json preserve single-JSON responses', async () => {
    const turns = await ask<TurnRow[]>('log', 'lead@demo');
    expect(turns.length).toBeGreaterThanOrEqual(1);
    const seed = turns.at(-1)!;
    expect(seed).toMatchObject({ team: 'demo', seat: 'lead', outcome: 'done', text: 'ok: seed turn' });

    const full = await ask<TurnRow & { input: string; work: string[] }>('log', 'lead@demo', '--turn', String(seed.id));
    expect(full).toMatchObject({ id: seed.id, team: 'demo', seat: 'lead', outcome: 'done', work: ['…'] });
  }, 15_000);

  test('team log -f --json streams NDJSON start/work/end rows and skips prior ended turns', async () => {
    const beforeId = (await ask<TurnRow[]>('log', 'lead@demo')).at(-1)!.id;
    const proc = spawnFollow(['log', 'lead@demo', '-f', '--json']);
    try {
      // Allow initial poll to record the already-ended seed turn.
      await Bun.sleep(600);
      expect(proc.lines).toEqual([]);

      await ask('send', 'lead@demo', 'sleep 300');
      const rows = await until('end NDJSON row from log -f --json', () => {
        const parsed = proc.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
        return parsed.some((row) => row.type === 'end') ? parsed : null;
      }, 15_000);

      expect(proc.stderr()).toBe('');
      const expectedTurn = beforeId + 1;
      expect(rows[0]).toEqual({ type: 'start', turn: expectedTurn, team: 'demo', seat: 'lead', lab: 'claude' });
      expect(rows).toContainEqual({ type: 'work', turn: expectedTurn, team: 'demo', seat: 'lead', line: '…' });
      expect(rows.at(-1)).toEqual({ type: 'end', turn: expectedTurn, team: 'demo', seat: 'lead', outcome: 'done' });
      expect(rows.every((row) => row.turn === expectedTurn)).toBe(true);
    } finally {
      await proc.stop();
    }
  }, 25_000);

  test('team log -f without --json preserves plain text output', async () => {
    const beforeId = (await ask<TurnRow[]>('log', 'lead@demo')).at(-1)!.id;
    const proc = spawnFollow(['log', 'lead@demo', '-f']);
    try {
      await Bun.sleep(600);
      expect(proc.lines).toEqual([]);

      await ask('send', 'lead@demo', 'sleep 300');
      const expectedTurn = beforeId + 1;
      await until('end plain text line from log -f', () =>
        proc.lines.includes(`--- turn ${expectedTurn} · done`), 15_000);

      expect(proc.stderr()).toBe('');
      expect(proc.lines[0]).toBe(`--- turn ${expectedTurn} · lead@demo · claude`);
      expect(proc.lines).toContain('…');
      expect(proc.lines.at(-1)).toBe(`--- turn ${expectedTurn} · done`);
    } finally {
      await proc.stop();
    }
  }, 25_000);

  test('team events --json and events -f --json preserve existing NDJSON output', async () => {
    const snap = await team(['events', '--type', 'command', '--json']);
    expect(snap.code).toBe(0);
    const snapEvents = snap.out.split('\n').map((line) => JSON.parse(line) as { id: number; type: string; team: string | null });
    expect(snapEvents.length).toBeGreaterThanOrEqual(1);
    expect(snapEvents.every((event) => event.type === 'command')).toBe(true);

    const lastId = snapEvents.at(-1)!.id;
    const proc = spawnFollow(['events', '-f', '--after', String(lastId), '--type', 'command', '--json']);
    try {
      await Bun.sleep(300);
      await ask('up', '@demo');
      const streamed = await until('streamed NDJSON command event', () => {
        if (proc.lines.length === 0) return null;
        return proc.lines.map((line) => JSON.parse(line) as { id: number; type: string; team: string | null; data: { command: string } });
      }, 15_000);

      expect(proc.stderr()).toBe('');
      expect(streamed.some((event) => event.id > lastId && event.type === 'command' && event.team === 'demo' && event.data.command === 'up')).toBe(true);
    } finally {
      await proc.stop();
    }
  }, 25_000);
});
