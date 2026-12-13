// A fresh Codex seat's rules reach its thread over the app-server's socket and in no process
// argument. The thread is made resumable, the TUI attaches to it, the brief it holds gets its signed
// read, a thread that cannot start falls back to the rules turn, and a late inbox is said.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CARRIED_BRIEF_READ_BY, recordCarriedBrief } from '../../src/launch/carried-brief.ts';
import { codexLineModel, resumeCodexEffort, STANDING_THREAD_MARK, startStandingThread } from '../../src/launch/codex-standing-thread.ts';
import type { RpcCall, RpcSession } from '../../src/launch/codex-thread-release.ts';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import { mailFirstTurn } from '../../src/launch/first-turn.ts';
import { GENERAL_BRIEF, GENERAL_BRIEF_SHA256, generalBriefRecord } from '../../src/launch/general-brief.ts';
import { MAIL_FIRST_TURN, type Step } from '../../src/launch/plan.ts';
import { listUnread, receiptPath, writeListener, type InboxListener } from '../../src/mcp/inbox.ts';
import { seatDropDir } from '../../src/queue/mail-tree.ts';
import { signRecord, verifyReceipt, type SignedReceipt } from '../../src/send/record.ts';
import { emptySession, updateState } from '../../src/state.ts';
import { messageKeyState } from '../../src/store/keys.ts';

const THREAD = '01a207cc-cb97-7f40-aefb-720ca41a420e';
const URL = 'unix:///tmp/acme/app.sock';
const RULES = `Private rule text 7f3a.\n\n${GENERAL_BRIEF}`;
const FALLBACK = "codex -m gpt-6.1-sol 'Read /state/rules/coder.md: your standing rules.'";

const folders: string[] = [];
afterEach(() => { for (const one of folders.splice(0)) rmSync(one, { recursive: true, force: true }); });
function folder(): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), 'standing-thread-')));
  folders.push(made);
  return made;
}

function rpcOf(calls: { socket: string; call: RpcCall }[], fail?: string): (socket: string, sent: RpcCall[]) => Promise<RpcSession> {
  return async (socket, sent) => {
    const call = sent[0]!;
    calls.push({ socket, call });
    if (fail === call.method) return { ok: false, why: `${call.method} refused`, replies: [] };
    return { ok: true, replies: [{ ok: true, result: call.method === 'thread/start' ? { thread: { id: THREAD } } : {} }] };
  };
}

describe('the standing thread', () => {
  test('carries the text in the protocol request, on the line\'s model, and is made resumable', async () => {
    const calls: { socket: string; call: RpcCall }[] = [];
    const got = await startStandingThread({ url: URL, cwd: '/w', instructions: RULES, model: 'gpt-6.1-sol', rpc: rpcOf(calls) as never });
    expect(got).toEqual({ ok: true, threadId: THREAD });
    expect(calls.map((one) => one.call.method)).toEqual(['thread/start', 'thread/inject_items']);
    expect(calls[0]?.socket).toBe('/tmp/acme/app.sock');
    expect(calls[0]?.call.params).toEqual({ developerInstructions: RULES, cwd: '/w', model: 'gpt-6.1-sol' });
    expect(JSON.stringify(calls[1]?.call.params)).toContain(STANDING_THREAD_MARK);
    expect(JSON.stringify(calls[1]?.call.params)).not.toContain('Private rule text');
  });

  for (const method of ['thread/start', 'thread/inject_items']) {
    test(`a refused ${method} is no thread`, async () => {
      const got = await startStandingThread({ url: URL, instructions: RULES, rpc: rpcOf([], method) as never });
      expect(got.ok).toBe(false);
    });
  }

  test('reads the model from the line in each spelling', () => {
    expect(codexLineModel('codex -m gpt-6.1-sol')).toBe('gpt-6.1-sol');
    expect(codexLineModel('AGENT_UNATTENDED=1 codex --model gpt-6.1-sol -a never')).toBe('gpt-6.1-sol');
    expect(codexLineModel('codex --model=gpt-6.1-sol')).toBe('gpt-6.1-sol');
    expect(codexLineModel('codex -a never')).toBeNull();
    expect(codexLineModel("codex -- '-m not-a-flag'")).toBeNull();
  });
});

test('a resumed thread confirms both its identity and the saved reasoning effort', async () => {
  const resume = (id: string, effort?: string) => resumeCodexEffort({
    url: URL, threadId: THREAD, effort: 'medium', model: 'gpt-6.2-sol', cwd: '/seat/folder',
    rpc: async (socket, calls) => {
      expect(socket).toBe('/tmp/acme/app.sock');
      expect(calls).toEqual([{
        method: 'thread/resume',
        params: { threadId: THREAD, config: { model_reasoning_effort: 'medium' }, excludeTurns: true, model: 'gpt-6.2-sol', cwd: '/seat/folder' },
      }]);
      return { ok: true, replies: [{ ok: true, result: { thread: { id }, reasoningEffort: effort } }] };
    },
  });
  expect(await resume(THREAD, 'medium')).toBeNull();
  expect(await resume(THREAD, 'xhigh')).toContain('did not read back the saved effort');
  expect(await resume(THREAD)).toContain('did not read back the saved effort');
  expect(await resume('other', 'medium')).toContain('did not name the selected conversation');
});

test('resumeCodexEffort handles >1MiB thread/resume replies, 0.177.3 reply shapes, and preserves RPC failure why', async () => {
  // 1. Real 0.177.3 ThreadResumeResponse with thread.reasoningEffort / collaborationMode fallback
  const fallbackOk = await resumeCodexEffort({
    url: URL, threadId: THREAD, effort: 'medium',
    rpc: async () => ({
      ok: true,
      replies: [{
        ok: true,
        result: {
          thread: { id: THREAD, reasoningEffort: 'medium', turns: [] },
          reasoningEffort: null,
          collaborationMode: { mode: 'default', settings: { model: 'gpt-6.2-sol', reasoning_effort: 'medium' } },
        },
      }],
    }),
  });
  expect(fallbackOk).toBeNull();

  // Top-level mismatch still fails closed even if nested fields match
  const topMismatch = await resumeCodexEffort({
    url: URL, threadId: THREAD, effort: 'medium',
    rpc: async () => ({
      ok: true,
      replies: [{
        ok: true,
        result: {
          thread: { id: THREAD, reasoningEffort: 'medium', turns: [] },
          reasoningEffort: 'high',
        },
      }],
    }),
  });
  expect(topMismatch).toContain('did not read back the saved effort');

  // 2. Preserves rpc failure reason when !resumed.ok
  const rpcErr = await resumeCodexEffort({
    url: URL, threadId: THREAD, effort: 'medium',
    rpc: async () => ({ ok: false, why: 'no answer within 5000 ms', replies: [] }),
  });
  expect(rpcErr).toContain('no answer within 5000 ms');

  // 3. >1MiB WebSocket frame from thread/resume succeeds instead of hitting the 1MiB relay cap
  const { createServer } = await import('node:net');
  const { createHash } = await import('node:crypto');
  const dir = folder();
  const sock = join(dir, 'big-resume.sock');
  const bigPreview = 'A'.repeat(1_200_000);
  const wsFrame = (text: string): Buffer => {
    const payload = Buffer.from(text, 'utf8');
    if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    if (payload.length < 65536) {
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, payload]);
    }
    const hdr = Buffer.alloc(10);
    hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(payload.length), 2);
    return Buffer.concat([hdr, payload]);
  };
  const server = createServer((conn) => {
    let upgraded = false;
    let buf = Buffer.alloc(0);
    conn.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('utf8');
        buf = buf.subarray(end + 4);
        const key = /^sec-websocket-key:\s*(\S+)\s*$/im.exec(head)?.[1] ?? '';
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        conn.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        upgraded = true;
      }
      while (buf.length >= 2) {
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) break;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
        buf = buf.subarray(off + maskLen + len);
        const msg = JSON.parse(payload.toString('utf8')) as { id?: string; method?: string };
        if (msg.id === 'initialize') conn.write(wsFrame(JSON.stringify({ id: 'initialize', result: {} })));
        else if (msg.method === 'thread/resume') {
          conn.write(wsFrame(JSON.stringify({
            id: msg.id,
            result: { thread: { id: THREAD, preview: bigPreview, reasoningEffort: 'medium', turns: [] }, reasoningEffort: 'medium' },
          })));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    expect(await resumeCodexEffort({ url: `unix://${sock}`, threadId: THREAD, effort: 'medium' })).toBeNull();
  } finally {
    server.close();
  }
});

function launchSteps(extra: { standingPrompt?: string; awaitInbox?: string; standingRoot?: string } = {}): Step[] {
  const { awaitInbox, ...launch } = extra;
  return [
    {
      kind: 'run',
      argv: [],
      do: {
        do: 'launch', seat: 'coder', label: 'coder', command: 'codex -m gpt-6.1-sol', pane: 'p1', cli: 'codex', cwd: '/w',
        codexEndpoint: { dir: extra.standingRoot === undefined ? '/tmp/acme/.agents' : join(extra.standingRoot, '.agents') },
        rulesCarried: true, standingRules: RULES, standingFallback: FALLBACK, ...launch,
      },
    },
    {
      kind: 'run',
      argv: [],
      do: { do: 'deliver', seat: 'coder', label: 'coder', cli: 'codex', rules: 'Rules.', path: '/state/rules/coder.md', line: 'Read the rules.', seconds: 1, pane: 'p1', ...(awaitInbox === undefined ? {} : { awaitInbox }) },
    },
  ];
}

function hostOf(input: { ran: string[]; said: string[]; endpointWords: string[][]; thread?: Host['standingThread']; clock?: () => number; home?: string }): Host {
  return {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: 'p1', workspace: 'w1' }),
    paneRun: (_session, _pane, command) => { input.ran.push(command); return true; },
    managedCodexEndpoint: async (seen) => { input.endpointWords.push(seen.config ?? []); return { kind: 'up', url: URL, started: true }; },
    standingThread: input.thread ?? (async () => ({ ok: true, threadId: THREAD })),
    ...(input.home === undefined ? {} : { home: input.home }),
    deliverRules: async () => true,
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    classify: () => 'idle',
    sleep: async () => {},
    now: input.clock ?? (() => 0),
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: (line) => { input.said.push(line); },
    log: () => {},
  };
}

describe('a launch on a standing thread', () => {
  test('the rules text is in no launch word: not the TUI\'s line and not the endpoint\'s', async () => {
    const ran: string[] = [];
    const endpointWords: string[][] = [];
    let given = '';
    await executePlan(launchSteps(), 'acme', hostOf({
      ran, said: [], endpointWords,
      thread: async (one) => { given = one.instructions; return { ok: true, threadId: THREAD }; },
    }));
    expect(given).toBe(RULES);
    expect(ran).toEqual([`codex -m gpt-6.1-sol resume ${THREAD} --remote ${URL}`]);
    for (const word of [...ran, ...endpointWords.flat()]) {
      expect(word).not.toContain('Private rule text');
      expect(word).not.toContain('developer_instructions');
    }
  });

  test('a first prompt follows the resume', async () => {
    const ran: string[] = [];
    await executePlan(launchSteps({ standingPrompt: 'Read your inbox.' }), 'acme', hostOf({ ran, said: [], endpointWords: [] }));
    expect(ran).toEqual([`codex -m gpt-6.1-sol resume ${THREAD} --remote ${URL} 'Read your inbox.'`]);
  });

  test('a thread that cannot start falls back to the rules turn, and says so', async () => {
    const ran: string[] = [];
    const said: string[] = [];
    await executePlan(launchSteps(), 'acme', hostOf({ ran, said, endpointWords: [], thread: async () => ({ ok: false, why: 'no answer' }) }));
    expect(ran).toEqual([`${FALLBACK} --remote ${URL}`]);
    expect(said.join('')).toContain('its rules could not be given to its thread (no answer); it takes them as its first turn');
  });
});

describe('the "still starting" line', () => {
  const listener = (root: string, ts: string): InboxListener => ({
    v: 1, seat: 'coder', session: 'acme', root, cli: 'codex', pid: process.pid, ts, version: '0.0.0', build: 'test', level: 1,
  } as InboxListener);
  const ticking = () => { let at = 0; return () => { at += 1000; return at; }; };

  test('is said when no inbox server of this launch answers, and the seat is still ready', async () => {
    const root = folder();
    const said: string[] = [];
    await executePlan(launchSteps({ awaitInbox: root }), 'acme', hostOf({ ran: [], said, endpointWords: [], clock: ticking() }));
    expect(said.join('')).toContain('coder: still starting: its inbox did not answer within 10 s; a message sent now waits in its inbox');
    expect(said.join('')).toContain('coder: ready');
  });

  test('a listener from before this launch does not count', async () => {
    const root = folder();
    const drops = seatDropDir(root, 'acme', 'coder');
    mkdirSync(drops, { recursive: true });
    expect(writeListener(drops, listener(root, '2020-01-01T00:00:00.000Z'))).toBe(true);
    const said: string[] = [];
    await executePlan(launchSteps({ awaitInbox: root }), 'acme', hostOf({ ran: [], said, endpointWords: [], clock: ticking() }));
    expect(said.join('')).toContain('coder: still starting');
  });

  test('is not said once this launch\'s own listener is up', async () => {
    const root = folder();
    const drops = seatDropDir(root, 'acme', 'coder');
    mkdirSync(drops, { recursive: true });
    const said: string[] = [];
    const host = hostOf({ ran: [], said, endpointWords: [], clock: ticking() });
    // The listener lands once the line has run, as the seat's own inbox server does.
    host.paneRun = () => writeListener(drops, listener(root, new Date(Date.now() + 1000).toISOString()));
    await executePlan(launchSteps({ awaitInbox: root }), 'acme', host);
    expect(said.join('')).not.toContain('still starting');
    expect(said.join('')).toContain('coder: ready');
  });
});

describe('mail that lands during the launch', () => {
  const listenerOf = (root: string): InboxListener => ({
    v: 1, seat: 'coder', session: 'acme', root, cli: 'codex', pid: process.pid, ts: new Date(Date.now() + 1000).toISOString(), version: '0.0.0', build: 'test', level: 1,
  } as InboxListener);
  function mail(root: string, home: string, drops: string): void {
    const id = '33333333-4444-4555-8666-777777777777';
    const record = signRecord({ kind: 'message', id, to: 'coder', to_id: null, root, session: 'acme', at: '2026-11-23T01:00:00.000Z', body: 'hello', from: 'lead', from_id: null, rule: 'the owner', thread: id }, home);
    writeFileSync(join(drops, id), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }
  function bed() {
    const root = folder();
    const home = join(root, 'home');
    mkdirSync(home, { mode: 0o700 });
    const drops = seatDropDir(root, 'acme', 'coder');
    mkdirSync(drops, { recursive: true, mode: 0o700 });
    return { root, home, drops };
  }

  test('starts a turn on the thread once the inbox is up, carrying the mail itself', async () => {
    const { root, home, drops } = bed();
    const turns: { threadId: string; text: string }[] = [];
    const host = hostOf({ ran: [], said: [], endpointWords: [], clock: (() => { let at = 0; return () => { at += 1000; return at; }; })(), home });
    host.paneRun = () => { mail(root, home, drops); return writeListener(drops, listenerOf(root)); };
    host.standingTurn = async (one) => { turns.push({ threadId: one.threadId, text: one.text }); return { ok: true }; };
    await executePlan(launchSteps({ awaitInbox: root }), 'acme', host);
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
    // The seat answers from this turn: the message's own copy, not a pointer to go and read it.
    const text = turns[0]!.text;
    expect(text).toContain('hello');
    expect(text).toContain('team ack 33333333');
    expect(text).not.toContain(MAIL_FIRST_TURN);
    // A copy is not a read: the message stays unread until the seat settles it.
    expect(listUnread(drops, { to: 'coder', root, session: 'acme' }, home).map((one) => one.id)).toEqual(['33333333-4444-4555-8666-777777777777']);
  });

  test('the seat is recorded ready before its inbox is looked at for the first turn', async () => {
    // A send reads the seat's stage after writing its drop. A seat still starting holds the
    // message for this turn; a ready one is woken by the send. Ready first closes the gap.
    const { root, home, drops } = bed();
    const events: string[] = [];
    const host = hostOf({ ran: [], said: [], endpointWords: [], clock: (() => { let at = 0; return () => { at += 1000; return at; }; })(), home });
    host.paneRun = () => writeListener(drops, listenerOf(root));
    host.record = (seat, patch) => {
      if (patch.stage === undefined) return;
      events.push(`${seat}:${patch.stage}`);
      // The message lands the moment the seat reads as ready, as a send racing the launch would.
      if (patch.stage === 'ready') mail(root, home, drops);
    };
    host.standingTurn = async (one) => { events.push(`turn:${one.text.includes('hello') ? 'mail' : 'other'}`); return { ok: true }; };
    await executePlan(launchSteps({ awaitInbox: root }), 'acme', host);
    expect(events.filter((event) => event === 'coder:ready' || event.startsWith('turn:'))).toEqual(['coder:ready', 'turn:mail']);
  });

  test('copies that pass the turn\'s limit are left to the inbox, and the turn says mail waits', () => {
    const { root, home, drops } = bed();
    mail(root, home, drops);
    const whole = mailFirstTurn(root, 'acme', 'coder', home);
    expect(whole).toContain('hello');
    expect(mailFirstTurn(root, 'acme', 'coder', home, 16)).toBe(MAIL_FIRST_TURN);
    expect(mailFirstTurn(root, 'acme', 'coder', home, Buffer.byteLength(whole!, 'utf8'))).toBe(whole);
    expect(mailFirstTurn(root, 'acme', 'coder', home, Buffer.byteLength(whole!, 'utf8') - 1)).toBe(MAIL_FIRST_TURN);
  });

  test('an empty inbox starts no turn, and a launch that already has its prompt starts no second one', async () => {
    for (const standingPrompt of [undefined, MAIL_FIRST_TURN]) {
      const { root, home, drops } = bed();
      const turns: string[] = [];
      const host = hostOf({ ran: [], said: [], endpointWords: [], clock: (() => { let at = 0; return () => { at += 1000; return at; }; })(), home });
      host.paneRun = () => {
        if (standingPrompt !== undefined) mail(root, home, drops);
        return writeListener(drops, listenerOf(root));
      };
      host.standingTurn = async (one) => { turns.push(one.text); return { ok: true }; };
      await executePlan(launchSteps({ awaitInbox: root, ...(standingPrompt === undefined ? {} : { standingPrompt }) }), 'acme', host);
      expect(turns).toEqual([]);
    }
  });
});

describe('the brief a thread carries', () => {
  const BRIEF_ID_SEED = 'inc_0123456789ab';
  function world() {
    const root = folder();
    const home = join(root, 'home');
    mkdirSync(home, { mode: 0o700 });
    const dir = join(root, '.agents');
    mkdirSync(dir, { recursive: true });
    const payload = generalBriefRecord({ to: 'coder', root, session: 'acme', at: '2026-11-23T01:00:00.000Z', incarnation: BRIEF_ID_SEED });
    const drops = seatDropDir(root, 'acme', 'coder');
    mkdirSync(drops, { recursive: true, mode: 0o700 });
    writeFileSync(join(drops, payload.id), `${JSON.stringify(signRecord(payload, home), null, 2)}\n`, { mode: 0o600 });
    updateState(dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.briefs = { coder: { id: payload.id, at: payload.at, incarnation: BRIEF_ID_SEED, epoch: 'run_0123456789ab', sha256: GENERAL_BRIEF_SHA256, attempt: 0, stage: 'ready' } };
    });
    return { root, home, dir, drops, id: payload.id };
  }

  test('gets a signed read receipt bound to its claim, and is no longer unread', () => {
    const { root, home, dir, drops, id } = world();
    expect(listUnread(drops, { to: 'coder', root, session: 'acme' }, home, undefined, undefined, { queue: 'skip' }).map((one) => one.id)).toEqual([id]);
    expect(recordCarriedBrief({ dir, root, session: 'acme', seat: 'coder', home })).toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath(drops, id), 'utf8')) as SignedReceipt;
    const key = messageKeyState(home);
    if (key.kind !== 'key') throw new Error('the fixture home holds no message key');
    expect(verifyReceipt(receipt, key.key)).toBe(true);
    expect(receipt.payload.status).toBe('read');
    expect(receipt.payload.read_by).toBe(CARRIED_BRIEF_READ_BY);
    expect(receipt.payload.brief_sha256).toBe(GENERAL_BRIEF_SHA256);
    expect(receipt.payload.incarnation).toBe(BRIEF_ID_SEED);
    expect(receipt.payload.brief_epoch).toBe('run_0123456789ab');
    expect(listUnread(drops, { to: 'coder', root, session: 'acme' }, home, undefined, undefined, { queue: 'skip' })).toEqual([]);
  });

  test('a second launch of the same claim changes nothing', () => {
    const { root, home, dir, drops, id } = world();
    expect(recordCarriedBrief({ dir, root, session: 'acme', seat: 'coder', home })).toBe(true);
    const first = readFileSync(receiptPath(drops, id), 'utf8');
    expect(recordCarriedBrief({ dir, root, session: 'acme', seat: 'coder', home })).toBe(true);
    expect(readFileSync(receiptPath(drops, id), 'utf8')).toBe(first);
  });
});
