// TalkyAI carrier part 2 tests:
// 1. Under TEAMCLI_LITE=1 + TALKYAI_CARRIER=1, an unplaced terminal auto-registers a bearer token
//    and completes send -> reply -> drops -> ack through the TalkyAI hub.
// 2. MCP inbox_check, inbox_read, and ack read/ack TalkyAI unread drops when TALKYAI_CARRIER=1,
//    and fail closed when the hub is unreachable.
// 3. Daemon MailPass prefetchTalkyUnread reads TalkyAI unread drops per seat and fails closed
//    with zero fallback to legacy drop folders when the hub is unreachable.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAck } from '../src/commands/ack.ts';
import { runDrops } from '../src/commands/drops.ts';
import { runReply } from '../src/commands/reply.ts';
import { runSend } from '../src/commands/send.ts';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import type { Io } from '../src/io.ts';
import { handleLine } from '../src/mcp/serve.ts';
import {
  createTalkyCarrier,
  readSeatEpoch,
  readSeatToken,
  registerSeatWithTalky,
  talkySeatAddress,
} from '../src/send/talky-carrier.ts';
import { MailPass, prefetchTalkyUnread } from '../src/watch/mail-pass.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(): { root: string; home: string; talkyHome: string; sock: string } {
  const base = mkdtempSync(join(tmpdir(), 'lite-carrier-'));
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
      '  - name: worker',
      '    role: builder',
      '    cli: codex',
      '    vendor: synthetic',
      '    model: Codex',
      '    version: "1"',
      '    launch: codex',
      '',
    ].join('\n'),
  );
  return { root, home, talkyHome, sock: join(talkyHome, 'hub.sock') };
}

function makeIo(cwd: string, env: Record<string, string | undefined>, caller: Io['caller']): {
  io: Io;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    cwd,
    env,
    caller,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    stdinIsTTY: false,
  };
  return { io, out, err };
}

describe('TalkyAI carrier part 2 (lite terminal token, MCP inbox, daemon MailPass)', () => {
  test('unplaced terminal under TEAMCLI_LITE=1 auto-registers token and exchanges send/reply/drops/ack', async () => {
    const { root, home, talkyHome, sock } = makeProject();
    hubs.push(startFakeTalkyHub(sock));

    const leadReg = await registerSeatWithTalky({
      sockPath: sock,
      root,
      session: 'demo',
      team: 'demo',
      seat: 'lead',
      cli: 'claude-code',
      cwd: root,
    });
    expect(leadReg.kind).toBe('registered');

    const env = { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome };
    const unplaced: Io['caller'] = { kind: 'unplaced', reason: 'not in a pane' };

    // 1. Unplaced terminal sends to lead -> auto-registers terminal token & epoch
    const sendRun = makeIo(root, env, unplaced);
    const sendCode = await runSend(['lead', 'hello from terminal'], sendRun.io, { home } as never);
    expect(sendCode).toBe(0);
    expect(sendRun.out.join('')).toContain('delivered (talky');
    expect(sendRun.out.join('')).toContain('proven=seat');
    const termToken = readSeatToken(root, 'demo', 'terminal');
    expect(termToken).not.toBeNull();
    expect(readSeatEpoch(root, 'demo', 'terminal')).toBeGreaterThan(0);

    // 2. Lead reads unread drops and replies to terminal
    const leadDrops = makeIo(root, env, { kind: 'seat', name: 'lead', pane: 'pane-1', session: 'demo' });
    expect(await runDrops(['--json'], leadDrops.io, { home } as never)).toBe(0);
    const parsedLead = JSON.parse(leadDrops.out.join('')) as { unread: Array<{ messageId: string; from: string; text: string }> };
    expect(parsedLead.unread).toHaveLength(1);
    expect(parsedLead.unread[0]?.from).toBe(talkySeatAddress('terminal', 'demo'));
    const origId = parsedLead.unread[0]!.messageId;

    const leadReply = makeIo(root, env, { kind: 'seat', name: 'lead', pane: 'pane-1', session: 'demo' });
    expect(await runReply([origId, 'pong from lead'], leadReply.io, { home } as never)).toBe(0);
    expect(leadReply.out.join('')).toContain('replied (talky');

    // 3. Unplaced terminal reads reply via drops and acks it
    const termDrops = makeIo(root, env, unplaced);
    expect(await runDrops(['--json'], termDrops.io, { home } as never)).toBe(0);
    const parsedTerm = JSON.parse(termDrops.out.join('')) as { unread: Array<{ messageId: string; text: string }> };
    expect(parsedTerm.unread).toHaveLength(1);
    expect(parsedTerm.unread[0]?.text).toBe('pong from lead');
    const replyId = parsedTerm.unread[0]!.messageId;

    const termAck = makeIo(root, env, unplaced);
    expect(await runAck([replyId], termAck.io, { home } as never)).toBe(0);
    expect(termAck.out.join('')).toContain(`${replyId}: read`);

    // 4. Token was reused (not re-minted)
    expect(readSeatToken(root, 'demo', 'terminal')).toBe(termToken);
  });

  test('MCP inbox_check, inbox_read, and ack read/ack TalkyAI unread drops and fail closed when hub is down', async () => {
    const { root, home, talkyHome, sock } = makeProject();
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const leadReg = await registerSeatWithTalky({
      sockPath: sock,
      root,
      session: 'demo',
      team: 'demo',
      seat: 'lead',
      cli: 'claude-code',
      cwd: root,
    });
    const workerReg = await registerSeatWithTalky({
      sockPath: sock,
      root,
      session: 'demo',
      team: 'demo',
      seat: 'worker',
      cli: 'codex',
      cwd: root,
    });
    expect(leadReg.kind).toBe('registered');
    expect(workerReg.kind).toBe('registered');
    if (leadReg.kind !== 'registered' || workerReg.kind !== 'registered') return;

    const carrier = createTalkyCarrier(sock);
    const sent = await carrier.send({
      from: leadReg.address,
      epoch: leadReg.epoch,
      messageId: 'mcp-msg-1',
      to: workerReg.address,
      text: 'check the build',
      bearerToken: leadReg.token,
    });
    expect(sent.ok).toBe(true);

    const loadedTeam = readTeamConfigForMail(root, { home });
    expect(loadedTeam.ok).toBe(true);
    if (!loadedTeam.ok) return;

    const dropDir = join(root, '.agents', 'send-drops', 'demo', 'worker');
    mkdirSync(dropDir, { recursive: true });
    const serving = {
      project: 'demo',
      seat: 'worker',
      session: 'demo',
      root,
      stateDir: join(root, '.agents'),
      dropDir,
      home,
      team: loadedTeam.team,
      loadTeam: () => null,
      channel: false,
      env: { TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome },
    };

    // inbox_check sees mcp-msg-1
    const checkRaw = await handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox_check', arguments: {} } }),
      serving,
      undefined,
    );
    const checkRes = JSON.parse(checkRaw!) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(checkRes.result.isError).toBeUndefined();
    const checkBody = JSON.parse(checkRes.result.content[0]!.text) as { unread: Array<{ id: string; from: string }> };
    expect(checkBody.unread).toHaveLength(1);
    expect(checkBody.unread[0]?.id).toBe('mcp-msg-1');

    // inbox_read returns body and marks read on hub
    const readRaw = await handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inbox_read', arguments: { id: 'mcp-msg-1' } } }),
      serving,
      undefined,
    );
    const readRes = JSON.parse(readRaw!) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(readRes.result.isError).toBeUndefined();
    expect(readRes.result.content[0]!.text).toContain('check the build');
    expect(readRes.result.content[0]!.text).toContain('[inbox: nothing else waits]');

    // Second inbox_check shows 0 unread
    const checkAfter = JSON.parse((await handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inbox_check', arguments: {} } }),
      serving,
      undefined,
    ))!) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(checkAfter.result.content[0]!.text).unread).toHaveLength(0);

    // Send a second message and test ack tool
    const sent2 = await carrier.send({
      from: leadReg.address,
      epoch: leadReg.epoch,
      messageId: 'mcp-msg-2',
      to: workerReg.address,
      text: 'second note',
      bearerToken: leadReg.token,
    });
    expect(sent2.ok).toBe(true);
    const ackRaw = await handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ack', arguments: { id: 'mcp-msg-2' } } }),
      serving,
      undefined,
    );
    const ackRes = JSON.parse(ackRaw!) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(ackRes.result.isError).toBeUndefined();
    expect(JSON.parse(ackRes.result.content[0]!.text)).toEqual({ acknowledged: 'mcp-msg-2', written: true });

    // Hub down -> fail closed with isError: true
    hub.close();
    const downRaw = await handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'inbox_check', arguments: {} } }),
      serving,
      undefined,
    );
    const downRes = JSON.parse(downRaw!) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(downRes.result.isError).toBe(true);
    expect(downRes.result.content[0]!.text).toContain('talky hub unreachable');
  });

  test('daemon MailPass prefetchTalkyUnread populates unread drops and fails closed when hub is down', async () => {
    const { root, home, talkyHome, sock } = makeProject();
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const leadReg = await registerSeatWithTalky({
      sockPath: sock,
      root,
      session: 'demo',
      team: 'demo',
      seat: 'lead',
      cli: 'claude-code',
      cwd: root,
    });
    const workerReg = await registerSeatWithTalky({
      sockPath: sock,
      root,
      session: 'demo',
      team: 'demo',
      seat: 'worker',
      cli: 'codex',
      cwd: root,
    });
    expect(leadReg.kind).toBe('registered');
    expect(workerReg.kind).toBe('registered');
    if (leadReg.kind !== 'registered' || workerReg.kind !== 'registered') return;

    const carrier = createTalkyCarrier(sock);
    await carrier.send({
      from: leadReg.address,
      epoch: leadReg.epoch,
      messageId: 'daemon-msg-1',
      to: workerReg.address,
      text: 'daemon sees this',
      bearerToken: leadReg.token,
    });

    const mail = new MailPass({ dir: join(root, '.agents'), root, session: 'demo', home, lead: 'lead' });
    const prefetched = await prefetchTalkyUnread(mail, {
      home,
      root,
      session: 'demo',
      project: 'demo',
      seats: ['lead', 'worker'],
      env: { TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome },
    });
    expect(prefetched.ok).toBe(true);
    expect(mail.unread('worker').map((m) => m.id)).toEqual(['daemon-msg-1']);
    expect(mail.unread('lead')).toEqual([]);
    expect(mail.unacked().map((m) => m.id)).toEqual(['daemon-msg-1']);

    // Hub down -> fails closed, seeds empty lists without touching legacy drop folders
    hub.close();
    expect(existsSync(sock)).toBe(false);
    const mailDown = new MailPass({ dir: join(root, '.agents'), root, session: 'demo', home, lead: 'lead' });
    const downRes = await prefetchTalkyUnread(mailDown, {
      home,
      root,
      session: 'demo',
      project: 'demo',
      seats: ['lead', 'worker'],
      env: { TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome },
    });
    expect(downRes.ok).toBe(false);
    expect(mailDown.unread('worker')).toEqual([]);
    expect(mailDown.unacked()).toEqual([]);
  });

  test('under lite, accepts a protocol-0 ok:true hub without capabilities while still failing closed on ok:false, wrong protocol, or non-lite', async () => {
    const base = mkdtempSync(join(tmpdir(), 'lite-carrier-caps-'));
    dirs.push(base);
    const okSock = join(base, 'ok.sock');
    const badOkSock = join(base, 'badok.sock');
    const badProtoSock = join(base, 'badproto.sock');

    const okSrv = Bun.serve({
      unix: okSock,
      fetch() {
        return Response.json({ protocol: 0, ok: true });
      },
    });
    const badOkSrv = Bun.serve({
      unix: badOkSock,
      fetch() {
        return Response.json({ protocol: 0, ok: false });
      },
    });
    const badProtoSrv = Bun.serve({
      unix: badProtoSock,
      fetch() {
        return Response.json({ protocol: 1, ok: true });
      },
    });
    try {
      // Lite accepts protocol 0 + ok: true without capabilities
      expect(await createTalkyCarrier(okSock, { lite: true }).checkCapabilities()).toEqual({
        ok: true,
        protocol: 0,
        tokenAuth: false,
        secretGuard: false,
      });
      // Non-lite still refuses hub without capabilities
      const strict = await createTalkyCarrier(okSock, { lite: false }).checkCapabilities();
      expect(strict.ok).toBe(false);
      // Lite still fails closed on ok: false, wrong protocol, and absent hub
      expect((await createTalkyCarrier(badOkSock, { lite: true }).checkCapabilities()).ok).toBe(false);
      expect((await createTalkyCarrier(badProtoSock, { lite: true }).checkCapabilities()).ok).toBe(false);
      expect((await createTalkyCarrier(join(base, 'missing.sock'), { lite: true }).checkCapabilities()).ok).toBe(false);
    } finally {
      okSrv.stop(true);
      badOkSrv.stop(true);
      badProtoSrv.stop(true);
    }
  });
});
