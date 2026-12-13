// Tests that a seat sending or replying under the TalkyAI carrier resolves its
// sender as the seat (via placeCaller / judgeCallerIn or TALKY_TOKEN_FILE proof),
// never trusts TALKY_SEAT alone, and keeps 'terminal' only for genuinely unplaced callers.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Io } from '../src/io.ts';
import {
  createTalkyCarrier,
  registerSeatWithTalky,
  seatTokenPath,
  talkySeatAddress,
} from '../src/send/talky-carrier.ts';
import { maybeRouteReplyViaTalky, maybeRouteSendViaTalky } from '../src/send/talky-route.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(): { root: string; home: string; talkyHome: string; sock: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'carrier-seat-sender-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const talkyHome = join(base, 'talky');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(talkyHome, { recursive: true });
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
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude',
      '  - name: s-deepseek',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: DeepSeek',
      '    version: "3"',
      '    launch: claude',
      '',
    ].join('\n'),
  );
  return { root, home, talkyHome, sock: join(talkyHome, 'hub.sock') };
}

function makeIo(
  cwd: string,
  env: Record<string, string | undefined>,
  callerSources?: Io['callerSources'],
): { io: Io; out: () => string; err: () => string } {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    cwd,
    env,
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stdout(text) { stdout += text; },
    stderr(text) { stderr += text; },
    ...(callerSources ? { callerSources } : {}),
  };
  return { io, out: () => stdout, err: () => stderr };
}

describe('carrier seat sender resolution', () => {
  test('seat launched with TALKY_TOKEN_FILE sends and replies as s-deepseek@demo, never terminal@demo', async () => {
    const { root, home, talkyHome, sock } = makeProject();
    const hub = await startFakeTalkyHub(sock);
    hubs.push(hub);

    // Register s-deepseek and terminal on the hub
    const regSeat = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo',
      seat: 's-deepseek', cli: 'claude-code', cwd: root, lite: true,
    });
    expect(regSeat.kind).toBe('registered');
    if (regSeat.kind !== 'registered') return;

    const regTerm = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo',
      seat: 'terminal', cli: 'terminal', cwd: root, lite: true,
    });
    expect(regTerm.kind).toBe('registered');
    if (regTerm.kind !== 'registered') return;

    // Unplaced terminal sends a PING to s-deepseek
    const termEnv = { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome };
    const unplacedSources: Io['callerSources'] = () => ({
      ancestors: () => [{ pid: 99999, ppid: 1, name: 'zsh' }],
      agents: () => [],
      paneRootPid: () => null,
      env: {},
      stdinIsTTY: false,
    });
    const termSend = makeIo(root, termEnv, unplacedSources);
    const pingExit = await maybeRouteSendViaTalky(['s-deepseek', 'PING'], termSend.io, home);
    expect(pingExit, termSend.err()).toBe(0);

    // Inspect PING on hub: must come from terminal@demo
    const carrier = createTalkyCarrier(sock, { lite: true });
    const seatHist = await carrier.history(talkySeatAddress('s-deepseek', 'demo'), regSeat.epoch, regSeat.token);
    expect(seatHist.ok).toBe(true);
    if (!seatHist.ok) return;
    expect(seatHist.messages.length).toBe(1);
    const ping = seatHist.messages[0]!;
    expect(ping.from).toBe('terminal@demo');

    // Now s-deepseek runs team reply + team send with io.caller unset (real CLI path),
    // unplaced process tree (wrapper/sandbox), and TALKY_TOKEN_FILE pointing to its own token.
    const seatTokenFile = seatTokenPath(root, 'demo', 's-deepseek');
    const seatEnv = {
      TEAMCLI_LITE: '1',
      TALKYAI_CARRIER: '1',
      TALKYAI_HOME: talkyHome,
      TALKY_TOKEN_FILE: seatTokenFile,
    };

    const seatReply = makeIo(root, seatEnv, unplacedSources);
    const replyExit = await maybeRouteReplyViaTalky([ping.messageId, 'PONG'], seatReply.io, home);
    expect(replyExit, seatReply.err()).toBe(0);

    const seatSend = makeIo(root, seatEnv, unplacedSources);
    const sendExit = await maybeRouteSendViaTalky(['terminal', 'FOLLOWUP'], seatSend.io, home);
    expect(sendExit, seatSend.err()).toBe(0);

    // Both messages arriving in terminal's history must be from s-deepseek@demo!
    const termHist = await carrier.history(talkySeatAddress('terminal', 'demo'), regTerm.epoch, regTerm.token);
    expect(termHist.ok).toBe(true);
    if (!termHist.ok) return;
    const pong = termHist.messages.find((m) => m.text === 'PONG');
    const followup = termHist.messages.find((m) => m.text === 'FOLLOWUP');
    expect(pong?.from).toBe('s-deepseek@demo');
    expect(pong?.replyTo).toBe(ping.messageId);
    expect(followup?.from).toBe('s-deepseek@demo');
  });

  test('TALKY_SEAT alone without TALKY_TOKEN_FILE or pane placement is never trusted (resolves as terminal)', async () => {
    const { root, home, talkyHome, sock } = makeProject();
    const hub = await startFakeTalkyHub(sock);
    hubs.push(hub);

    const regLead = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo',
      seat: 'lead', cli: 'claude-code', cwd: root, lite: true,
    });
    expect(regLead.kind).toBe('registered');
    if (regLead.kind !== 'registered') return;

    const spoofEnv = {
      TEAMCLI_LITE: '1',
      TALKYAI_CARRIER: '1',
      TALKYAI_HOME: talkyHome,
      TALKY_SEAT: 's-deepseek@demo',
    };
    const unplacedSources: Io['callerSources'] = () => ({
      ancestors: () => [{ pid: 99999, ppid: 1, name: 'zsh' }],
      agents: () => [],
      paneRootPid: () => null,
      env: {},
      stdinIsTTY: false,
    });
    const spoofSend = makeIo(root, spoofEnv, unplacedSources);
    const exit = await maybeRouteSendViaTalky(['lead', 'SPOOF'], spoofSend.io, home);
    expect(exit, spoofSend.err()).toBe(0);

    const carrier = createTalkyCarrier(sock, { lite: true });
    const leadHist = await carrier.history(talkySeatAddress('lead', 'demo'), regLead.epoch, regLead.token);
    expect(leadHist.ok).toBe(true);
    if (!leadHist.ok) return;
    const msg = leadHist.messages.find((m) => m.text === 'SPOOF');
    expect(msg?.from).toBe('terminal@demo');
  });

  test('pane-placed seat (via placeCaller) resolves as s-deepseek@demo even without TALKY_TOKEN_FILE', async () => {
    const { root, home, talkyHome, sock } = makeProject();
    const hub = await startFakeTalkyHub(sock);
    hubs.push(hub);

    const regSeat = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo',
      seat: 's-deepseek', cli: 'claude-code', cwd: root, lite: true,
    });
    expect(regSeat.kind).toBe('registered');
    if (regSeat.kind !== 'registered') return;

    const regLead = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo',
      seat: 'lead', cli: 'claude-code', cwd: root, lite: true,
    });
    expect(regLead.kind).toBe('registered');
    if (regLead.kind !== 'registered') return;

    const env = { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome };
    const placedSources: Io['callerSources'] = () => ({
      ancestors: () => [
        { pid: 4242, ppid: 4200, name: 'claude' },
        { pid: 4200, ppid: 4100, name: 'zsh' },
        { pid: 4100, ppid: 1, name: 'herdr' },
      ],
      agents: () => [{ name: 's-deepseek', pane: 'pane-1', workspace: 'w1', status: 'idle', agent: 'claude-code', cwd: root }],
      paneRootPid: (pane) => (pane === 'pane-1' ? 4200 : null),
      env,
      stdinIsTTY: false,
    });
    const placedSend = makeIo(root, env, placedSources);
    const exit = await maybeRouteSendViaTalky(['lead', 'FROM_PANE'], placedSend.io, home);
    expect(exit, placedSend.err()).toBe(0);

    const carrier = createTalkyCarrier(sock, { lite: true });
    const leadHist = await carrier.history(talkySeatAddress('lead', 'demo'), regLead.epoch, regLead.token);
    expect(leadHist.ok).toBe(true);
    if (!leadHist.ok) return;
    const msg = leadHist.messages.find((m) => m.text === 'FROM_PANE');
    expect(msg?.from).toBe('s-deepseek@demo');
  });
});
