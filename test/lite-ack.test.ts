import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { runAck } from '../src/commands/ack.ts';
import { runMessages } from '../src/commands/messages.ts';
import { runQueue } from '../src/commands/queue.ts';
import { runShow } from '../src/commands/show.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { signRecord, writeRecord } from '../src/send/record.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T09:38:00Z');
const dirs: string[] = [];
afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeIo(cwd: string, caller: Caller, env: Record<string, string>) {
  const io = testIo(cwd, caller);
  io.env = { ...io.env, ...env };
  return io;
}

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-ack-')));
  dirs.push(base);
  const root = join(base, 'teamtest');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: teamtest
session: teamtest
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "4.6"
    cwd: .
    launch: claude
`);
  const dropDir = join(root, '.agents', 'send-drops', 'teamtest', 'worker');
  mkdirSync(dropDir, { recursive: true });
  const msgId = '01950000-0000-7000-8000-000000000099';
  const signed = signRecord(
    {
      kind: 'message',
      id: msgId,
      to: 'worker',
      to_id: null,
      root,
      session: 'teamtest',
      at: NOW.toISOString(),
      body: 'hello from lite ack test',
      from: 'lead',
      from_id: 'agt_000000000001',
      rule: 'leads',
      thread: msgId,
      lvl: 3,
    },
    home,
  );
  writeRecord(dropDir, signed);
  return { base, root, home, msgId };
}

describe('lite mode admits unplaced callers for ack, show, messages, and queue', () => {
  test('team ack <id>: lite OFF refuses unplaced caller, lite ON acknowledges the message', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const host = { home: w.home, now: () => NOW };

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    const offCode = await runAck([w.msgId], offIo, host);
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('only the owner or a seat of this team acknowledges a message');

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    const onCode = await runAck([w.msgId], onIo, host);
    expect(onCode, `${onIo.out}\n${onIo.err}`).toBe(0);
    expect(onIo.out).toContain(`${w.msgId}: read`);
  });

  test('team show <id> and team messages: lite OFF refuses unplaced caller, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };
    const host = { home: w.home, now: () => NOW };

    const showOff = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    expect(await runShow([w.msgId], showOff, host)).toBe(1);
    expect(showOff.err).toContain('only the owner or a seat of this team shows a message');

    const showOn = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    expect(await runShow([w.msgId], showOn, host), `${showOn.out}\n${showOn.err}`).toBe(0);
    expect(showOn.out).toContain('hello from lite ack test');

    const msgOff = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    expect(await runMessages([], msgOff, { home: w.home, now: () => NOW })).toBe(1);
    expect(msgOff.err).toContain('only the owner or a seat of this session reads a mailbox');

    const msgOn = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    expect(await runMessages([], msgOn, { home: w.home, now: () => NOW }), `${msgOn.out}\n${msgOn.err}`).toBe(0);
  });

  test('team queue add: lite OFF refuses unplaced caller, lite ON admits', async () => {
    const w = makeWorld();
    const caller: Caller = { kind: 'unplaced', reason: 'test' };

    const offIo = makeIo(w.root, caller, { TEAMCLI_LITE: '0' });
    expect(await runQueue(['add', 'test task', '--id', 'T-1'], offIo, { home: w.home, now: () => NOW.getTime() })).toBe(1);
    expect(offIo.err).toContain('only the owner or a seat of this team adds to the queue');

    const onIo = makeIo(w.root, caller, { TEAMCLI_LITE: '1' });
    expect(await runQueue(['add', 'test task', '--id', 'T-1'], onIo, { home: w.home, now: () => NOW.getTime() }), `${onIo.out}\n${onIo.err}`).toBe(0);
  });
});
