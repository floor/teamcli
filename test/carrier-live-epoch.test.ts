import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Io } from '../src/io.ts';
import {
  createTalkyCarrier,
  mintSeatToken,
  readSeatEpoch,
  talkySeatAddress,
  writeSeatEpochFile,
} from '../src/send/talky-carrier.ts';
import {
  maybeRouteAckViaTalky,
  maybeRouteDropsViaTalky,
  maybeRouteReplyViaTalky,
  maybeRouteSendViaTalky,
} from '../src/send/talky-route.ts';
import { MailPass, prefetchTalkyUnread } from '../src/watch/mail-pass.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';
import { gitEnv } from './helpers.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];

afterEach(() => {
  for (const h of hubs.splice(0)) h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'carrier-live-epoch-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const sock = join(base, 'hub.sock');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root,
    env: gitEnv(),
  });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      'lite: true',
      'carrier: talkyai',
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: coordinator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '  - name: s-claude',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '',
    ].join('\n'),
  );
  const hub = startFakeTalkyHub(sock, { enforceEpoch: true });
  hubs.push(hub);
  return { base, root, home, sock, hub };
}

function makeIo(cwd: string, env: Record<string, string | undefined>): { io: Io; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  const io: Io = {
    cwd,
    env,
    stdin: () => '',
    stdinIsTTY: false,
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
  };
  return { io, out: () => out, err: () => err };
}

describe('carrier learns live seat epoch from TalkyAI hub (/v0/who)', () => {
  test('when hub epoch moves to 3 after hook rejoins, drops/unread, ack/markReceipt, reply, and daemon prefetch all succeed', async () => {
    const { base, root, home, sock, hub } = makeFixture();
    const carrier = createTalkyCarrier(sock, { lite: true });
    const seatAddr = talkySeatAddress('s-claude', 'demo');

    // Local token minted by launch (no pre-register), stale sidecar epoch = 1
    const seatTok = mintSeatToken(root, 'demo', 's-claude');
    writeSeatEpochFile(root, 'demo', 's-claude', 1);

    // Simulate SessionStart hook joining 3 times so hub epoch advances to 3
    for (let i = 1; i <= 3; i++) {
      const joined = await carrier.join({ seat: seatAddr, cli: 'claude-code', cwd: root, hook: true });
      expect(joined.ok).toBe(true);
      if (joined.ok) expect(joined.epoch).toBe(i);
    }

    // 1. Terminal sends a ping to s-claude
    const termEnv = { HOME: home, TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1', TALKYAI_HOME: base };
    const sendRun = makeIo(root, termEnv);
    const sendCode = await maybeRouteSendViaTalky(['s-claude', 'PING-epoch3'], sendRun.io, home);
    expect(sendCode, sendRun.err()).toBe(0);
    const sentMsg = hub.messages()[0]!;
    expect(sentMsg.to).toBe(seatAddr);
    expect(sentMsg.text).toBe('PING-epoch3');

    // 2. Daemon prefetchTalkyUnread reads unread at epoch 3 (not stale 1)
    const mail = new MailPass({ dir: join(root, '.agents'), root, session: 'demo', home, lead: 'lead' });
    const prefetched = await prefetchTalkyUnread(mail, {
      home,
      root,
      session: 'demo',
      project: 'demo',
      seats: ['s-claude'],
      env: termEnv,
    });
    expect(prefetched.ok).toBe(true);
    if (prefetched.ok) expect(prefetched.count).toBe(1);
    expect(readSeatEpoch(root, 'demo', 's-claude')).toBe(3);

    // Reset sidecar back to stale 1 to prove CLI commands also learn epoch 3 live from /v0/who
    writeSeatEpochFile(root, 'demo', 's-claude', 1);

    const seatEnv = {
      HOME: home,
      TEAMCLI_LITE: '1',
      TALKYAI_CARRIER: '1',
      TALKYAI_HOME: base,
      TALKY_TOKEN_FILE: seatTok.path,
    };

    // 3. team drops --seat s-claude succeeds at epoch 3
    const dropsRun = makeIo(root, termEnv);
    const dropsCode = await maybeRouteDropsViaTalky(['--seat', 's-claude', '--read'], dropsRun.io, home);
    expect(dropsCode, dropsRun.err()).toBe(0);
    expect(dropsRun.out()).toContain('PING-epoch3');

    // 4. team reply <id> "PONG-epoch3" from s-claude succeeds at epoch 3
    writeSeatEpochFile(root, 'demo', 's-claude', 1);
    const replyRun = makeIo(root, seatEnv);
    const replyCode = await maybeRouteReplyViaTalky([sentMsg.messageId, 'PONG-epoch3'], replyRun.io, home);
    expect(replyCode, replyRun.err()).toBe(0);
    const replyMsg = hub.messages().find((m) => m.text === 'PONG-epoch3');
    expect(replyMsg).toBeDefined();
    expect(replyMsg?.from).toBe(seatAddr);
    expect(replyMsg?.to).toBe(talkySeatAddress('terminal', 'demo'));
    expect(replyMsg?.replyTo).toBe(sentMsg.messageId);

    // 5. team ack <id> (markReceipt) from s-claude succeeds at epoch 3
    writeSeatEpochFile(root, 'demo', 's-claude', 1);
    const ackRun = makeIo(root, seatEnv);
    const ackCode = await maybeRouteAckViaTalky([sentMsg.messageId], ackRun.io, home);
    expect(ackCode, ackRun.err()).toBe(0);
    expect(readSeatEpoch(root, 'demo', 's-claude')).toBe(3);
  });
});
