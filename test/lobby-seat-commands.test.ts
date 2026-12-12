import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import type { Io } from '../src/io.ts';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { setRoster, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { createTalkyCarrier, mintSeatToken, talkySeatAddress } from '../src/send/talky-carrier.ts';
import {
  maybeRouteAckViaTalky,
  maybeRouteDropsViaTalky,
  maybeRouteReplyViaTalky,
  maybeRouteSendViaTalky,
} from '../src/send/talky-route.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';
import { gitEnv } from './helpers.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];
const prevLite = process.env.TEAMCLI_LITE;
const prevHome = process.env.HOME;

afterEach(() => {
  resetLiteLogForTests();
  if (prevLite === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = prevLite;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const h of hubs.splice(0)) h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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

function makeLobbyFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lobby-seat-cmds-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const seatLobbyDir = join(lobby, 's-kimi');
  const subDir = join(root, 'packages', 'sub');
  const unrelatedDir = join(base, 'unrelated');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(subDir, { recursive: true });
  mkdirSync(seatLobbyDir, { recursive: true, mode: 0o700 });
  mkdirSync(unrelatedDir, { recursive: true });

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
      'trust:',
      '  - ~/.config/team/lobby',
      `  - ${root}`,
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
      '  - name: s-kimi',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: moonshot',
      '    model: Kimi',
      '    version: "3"',
      '    launch: /usr/local/bin/claude-kimi.sh',
      '',
    ].join('\n'),
  );

  const id = teamIdOf(root);
  upsertTeam(home, id, {
    project: 'demo',
    session: 'demo',
    root,
    lobby,
    at: new Date('2026-12-12T18:35:00Z').toISOString(),
  });
  setRoster(home, id, [
    { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' },
    { agent: 'agt_000000000002', seat: 's-kimi', role: 'builder' },
  ]);

  return { base, root, home, lobby, seatLobbyDir, subDir, unrelatedDir };
}

describe('lobby seat cwd resolution and lite Claude settings allow list', () => {
  test('Item 1: seat running from its lobby folder resolves team root and succeeds on drops, reply, and ack; checkout cwd unchanged', async () => {
    const { base, root, home, seatLobbyDir, subDir, unrelatedDir } = makeLobbyFixture();
    const sock = join(base, 'hub.sock');
    const hub = startFakeTalkyHub(sock, { enforceEpoch: true });
    hubs.push(hub);

    // 1. readTeamConfig from lobby seat folder resolves to repo root
    const fromLobby = readTeamConfig(seatLobbyDir, { home });
    expect(fromLobby.ok).toBe(true);
    if (fromLobby.ok) {
      expect(fromLobby.root).toBe(root);
      expect(fromLobby.team.project).toBe('demo');
    }

    // 2. Checkout cwd and subfolder remain unchanged; unrelated folder still refuses
    const fromCheckout = readTeamConfig(subDir, { home });
    expect(fromCheckout.ok).toBe(true);
    if (fromCheckout.ok) expect(fromCheckout.root).toBe(root);

    const fromUnrelated = readTeamConfig(unrelatedDir, { home });
    expect(fromUnrelated.ok).toBe(false);

    // 3. Real drops, reply, and ack from seatLobbyDir succeed via TalkyAI carrier
    const carrier = createTalkyCarrier(sock, { lite: true });
    const kimiAddr = talkySeatAddress('s-kimi', 'demo');
    const kimiTok = mintSeatToken(root, 'demo', 's-kimi');
    await carrier.join({ seat: kimiAddr, cli: 'claude-code', cwd: seatLobbyDir, hook: true });

    const termEnv = { HOME: home, TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1', TALKYAI_HOME: base };
    const sendRun = makeIo(root, termEnv);
    expect(await maybeRouteSendViaTalky(['s-kimi', 'PING-from-lobby'], sendRun.io, home), sendRun.err()).toBe(0);
    const msgId = hub.messages()[0]!.messageId;

    const seatEnv = {
      HOME: home,
      TEAMCLI_LITE: '1',
      TALKYAI_CARRIER: '1',
      TALKYAI_HOME: base,
      TALKY_TOKEN_FILE: kimiTok.path,
    };

    const dropsRun = makeIo(seatLobbyDir, seatEnv);
    expect(await maybeRouteDropsViaTalky(['--read'], dropsRun.io, home), dropsRun.err()).toBe(0);
    expect(dropsRun.out()).toContain('PING-from-lobby');

    const replyRun = makeIo(seatLobbyDir, seatEnv);
    expect(await maybeRouteReplyViaTalky([msgId, 'PONG-from-lobby'], replyRun.io, home), replyRun.err()).toBe(0);
    expect(hub.messages().some((m) => m.from === kimiAddr && m.text === 'PONG-from-lobby')).toBe(true);

    const ackRun = makeIo(seatLobbyDir, seatEnv);
    expect(await maybeRouteAckViaTalky([msgId], ackRun.io, home), ackRun.err()).toBe(0);
  });

  test('Item 2: lite ON adds team reply/ack/drops/send permissions.allow for every Claude role while keeping reviewer/tester denies; lite OFF is byte-identical', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-claude-allow-')));
    dirs.push(base);
    const root = join(base, 'repo');
    const dir = join(root, '.agents');
    const home = join(base, 'home');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    process.env.HOME = home;

    const seats = [
      {
        name: 's-kimi',
        cli: 'claude-code',
        launch: '/usr/local/bin/claude-kimi.sh',
        role: 'builder',
      },
      {
        name: 's-tester',
        cli: 'claude-code',
        launch: 'claude',
        launcher: 'claude-code',
        role: 'tester',
      },
      {
        name: 's-reviewer',
        cli: 'claude-code',
        launch: 'claude',
        launcher: 'claude-code',
        role: 'reviewer',
      },
    ];

    // 1. Lite OFF: builder has no permissions block; tester & reviewer keep deny Edit(**) and have no allow
    process.env.TEAMCLI_LITE = '0';
    const off1 = installCliHooks(dir, 'demo', seats, { project: 'demo', home, root }, root, '/bin/echo');
    const offKimi1 = readFileSync(off1['s-kimi']!, 'utf8');
    const offTester1 = readFileSync(off1['s-tester']!, 'utf8');
    const offReviewer1 = readFileSync(off1['s-reviewer']!, 'utf8');

    expect(JSON.parse(offKimi1).permissions).toBeUndefined();
    expect(JSON.parse(offTester1).permissions).toEqual({ deny: ['Edit(**)'] });
    expect(JSON.parse(offReviewer1).permissions).toEqual({ deny: ['Edit(**)'] });

    // Re-running lite OFF produces byte-identical files
    const off2 = installCliHooks(dir, 'demo', seats, { project: 'demo', home, root }, root, '/bin/echo');
    expect(readFileSync(off2['s-kimi']!, 'utf8')).toBe(offKimi1);
    expect(readFileSync(off2['s-tester']!, 'utf8')).toBe(offTester1);
    expect(readFileSync(off2['s-reviewer']!, 'utf8')).toBe(offReviewer1);

    // 2. Lite ON: every Claude role gets team reply/ack/drops/send allow; tester & reviewer still keep deny Edit(**)
    process.env.TEAMCLI_LITE = '1';
    const on = installCliHooks(dir, 'demo', seats, { project: 'demo', home, root }, root, '/bin/echo');
    const onKimi = JSON.parse(readFileSync(on['s-kimi']!, 'utf8')) as { permissions?: { allow?: string[]; deny?: string[] } };
    const onTester = JSON.parse(readFileSync(on['s-tester']!, 'utf8')) as { permissions?: { allow?: string[]; deny?: string[] } };
    const onReviewer = JSON.parse(readFileSync(on['s-reviewer']!, 'utf8')) as { permissions?: { allow?: string[]; deny?: string[] } };

    for (const parsed of [onKimi, onTester, onReviewer]) {
      expect(parsed.permissions?.allow).toContain('Bash(team reply *)');
      expect(parsed.permissions?.allow).toContain('Bash(team ack *)');
      expect(parsed.permissions?.allow).toContain('Bash(team drops *)');
      expect(parsed.permissions?.allow).toContain('Bash(team drops)');
      expect(parsed.permissions?.allow).toContain('Bash(team send *)');
    }
    expect(onKimi.permissions?.deny).toBeUndefined();
    expect(onTester.permissions?.deny).toEqual(['Edit(**)']);
    expect(onReviewer.permissions?.deny).toEqual(['Edit(**)']);
  });
});
