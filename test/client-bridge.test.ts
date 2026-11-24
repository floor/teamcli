// `team client bridge` on temporary homes, throwaway keys and a local HTTP sink only: where a first
// run starts, what a restart may post, how an unsure post is held, and that its logs carry ids and
// states. Nothing here reaches a real webhook, front or client.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBridgeSink, standardWebhookKey, standardWebhookSignature } from '../src/client/bridge-sink.ts';
import { bridgeNonce, framedReplyBody, inboxSigningBytes, INBOX_HEADER, INBOX_MAX_BODY_BYTES, signInboxRecord, type InboxRecord } from '../src/client/bridge-wire.ts';
import { readBridgeState, readFloor, runClientBridge, type BridgeCommandDeps } from '../src/client/bridge.ts';
import { clientInboxFolder, ensureClientInbox, runClientMessages, writeClientInboxFile } from '../src/client/inbox.ts';
import { readArgs } from '../src/args.ts';
import { clientKeyDir, newClientKeyPair, readClientGrantFile, writeClientBundleGrant, writeClientKeyFiles } from '../src/client/records.ts';
import { clientArgs } from '../src/commands/client.ts';
import { runGrant } from '../src/commands/grant.ts';
import { runReply } from '../src/commands/reply.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { CLIENT_REPLY_RULE, signRecord, type RecordPayload } from '../src/send/record.ts';
import { updateState } from '../src/state.ts';
import { keyOf, messageKeyOf } from '../src/store/keys.ts';
import { fixtureBase, testIo } from './helpers.ts';

const CLIENT = 'bot-one';
const SESSION = 'acme';
const THREAD = '88888888-8888-4888-8888-888888888888';
const SECRET = 'fixture-sink-secret-value';
const BODY_MARK = 'PRIVATE-BODY-TEXT';
const T0 = Date.now() - 3_600_000;
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const uuid = (n: number): string => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;

const TEAM = `format: 1
project: acme
coordinator: orchestrator
operator: orchestrator
session: ${SESSION}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: orchestrator
    label: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;

type Received = { headers: Headers; doc: Record<string, unknown> };
const received: Received[] = [];
let answer = 202;
let server: ReturnType<typeof Bun.serve>;
const made: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const doc = (await request.json()) as Record<string, unknown>;
      if (answer >= 200 && answer < 300) received.push({ headers: request.headers, doc });
      return new Response('', { status: answer });
    },
  });
});

afterAll(() => {
  void server.stop(true);
  for (const base of made) rmSync(base, { recursive: true, force: true });
});

type World = { root: string; home: string; grantPath: string; keyPath: string; pubPath: string; agentId: string; grantId: string; stateDir: string; sinkPath: string; base: string };

async function world(options: { sink?: 'http' | 'outbox'; pingHours?: number } = {}): Promise<World & { outbox: string }> {
  received.length = 0;
  answer = 202;
  const base = fixtureBase('.team-client-bridge-');
  made.push(base);
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'team-client-bridge-')));
  made.push(outside);
  const root = join(outside, 'acme');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(root, '.agents', 'team.yaml'), TEAM);
  keyOf(home);
  messageKeyOf(home);
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  clients:\n    ${CLIENT}:\n      seats: [orchestrator]\n`);
  const teamId = teamIdOf(root);
  const agent = registerAgent(home, {
    name: 'Orchestrator',
    signing: { model: 'Claude Opus', version: '5.5', role: 'orchestrator' },
    lab: 'test',
    cli: 'claude-code',
    launcher: null,
    launch: 'true',
    reach: { team: teamId, seat: 'orchestrator', session: SESSION, pane: 'w1:p1', address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'test',
  });
  upsertTeam(home, teamId, {
    project: 'acme',
    entity: 'acme',
    session: SESSION,
    root,
    lobby: join(base, 'lobby'),
    roster: [{ agent: agent.id, seat: 'orchestrator', role: 'orchestrator', leads: true }],
    lifecycle: 'running',
  });
  updateState(join(root, '.agents'), (state) => {
    state.sessions[SESSION] = { seats: { orchestrator: { stage: 'ready' as const, pane: 'w1:p1' } } } as never;
  });
  const keys = writeClientKeyFiles(clientKeyDir(home, CLIENT), newClientKeyPair());
  if (!keys.ok) throw new Error(keys.why);
  const io = testIo(root, { kind: 'owner' });
  expect(await runGrant(['--client', CLIENT, '--entity', 'acme', '--public-key', keys.pubPath, '--inbox'], io, { home })).toBe(0);
  const grantPath = /^grant file: (.+)$/m.exec(io.out)?.[1] as string;
  const grant = readClientGrantFile(home, grantPath);
  if (!grant.ok) throw new Error(grant.why);

  const send = testIo(root, { kind: 'owner' });
  const host = { home, now: () => new Date(T0 - 60_000), sendId: () => THREAD } as unknown as SendHost;
  expect(await runSend(['--client', grantPath, '--key', keys.keyPath, `orchestrator@${SESSION}`, 'status?'], send, host)).toBe(0);

  const config = join(base, 'config');
  mkdirSync(config, { mode: 0o700 });
  const secretFile = join(config, 'secret');
  writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  const outbox = join(base, 'outbox');
  mkdirSync(outbox, { mode: 0o700 });
  const sinkPath = join(config, 'sink.json');
  const ping = { self_ping_hours: options.pingHours ?? 0 };
  const sink = options.sink === 'outbox'
    ? { format: 1, kind: 'signed-outbox', dir: outbox, ...ping }
    : { format: 1, kind: 'http', url: `http://127.0.0.1:${server.port}/hook/token-in-path`, header: 'Authorization', secret_file: secretFile, ...ping };
  writeFileSync(sinkPath, JSON.stringify(sink), { mode: 0o600 });
  return { base, root, home, grantPath, keyPath: keys.keyPath, pubPath: keys.pubPath, agentId: agent.id, grantId: grant.grant.grantId, stateDir: join(config, 'state'), sinkPath, outbox };
}

/** One verified reply on the client's thread, as `team reply` writes it. */
function plantReply(w: World, id: string, when: string, body = `${BODY_MARK} ${id}`, grantId = w.grantId): void {
  const payload: RecordPayload = {
    kind: 'message',
    id,
    to: `client:${CLIENT}`,
    to_id: null,
    root: w.root,
    session: SESSION,
    at: when,
    body,
    from: 'orchestrator',
    from_id: w.agentId,
    rule: CLIENT_REPLY_RULE,
    thread: THREAD,
    in_reply_to: THREAD,
    to_client: { client_id: CLIENT, grant_id: grantId },
  };
  const inbox = ensureClientInbox(w.root, SESSION, CLIENT);
  if (!inbox.ok) throw new Error(inbox.why);
  expect(writeClientInboxFile(inbox.dir, id, `${JSON.stringify(signRecord(payload, w.home), null, 2)}\n`)).toBe('written');
}

async function pass(w: World, extra: string[] = [], deps: BridgeCommandDeps = {}): Promise<{ code: number; out: string; err: string }> {
  const io = testIo(w.root, { kind: 'owner' });
  const argv = ['bridge', '--client', w.grantPath, '--key', w.keyPath, '--sink', w.sinkPath, '--state', w.stateDir, '--once', ...extra];
  const code = await runClientBridge(clientArgs(argv), io, w.home, deps);
  return { code, out: io.out, err: io.err };
}

const posted = (): string[] => received.map((item) => item.doc.id as string);

function saved(w: World) {
  const read = readBridgeState(w.stateDir);
  if (!read.ok || read.state === null) throw new Error('no bridge state');
  return read.state;
}

describe('the signed-inbox wire', () => {
  test('a record carries the wire framing and verifies under the client public key', () => {
    const pair = newClientKeyPair();
    const { record, text } = signInboxRecord(
      { keyId: pair.keyId, alias: 'teamcli', createdAt: '2026-11-23T10:00:00.000Z', body: 'hello', nonce: bridgeNonce('c', 'reply', 'r1') },
      pair.privatePem,
    );
    expect(text.startsWith(`${INBOX_HEADER}\n`)).toBe(true);
    const raw = text.slice(INBOX_HEADER.length + 1);
    expect(Object.keys(JSON.parse(raw) as object)).toEqual(['wire_version', 'key_id', 'seat_alias', 'kind', 'created_at', 'body', 'nonce', 'signature']);
    const { signature, ...unsigned } = record;
    const publicKey = createPublicKey(pair.privatePem);
    expect(verify(null, inboxSigningBytes(unsigned), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(Buffer.from(record.nonce, 'base64url').length).toBe(16);
  });

  test('the signed bytes are the published layout', () => {
    const bytes = inboxSigningBytes({ wire_version: 1, key_id: 'k1', seat_alias: 'a', kind: 'info', created_at: '2026-11-23T10:00:00.000Z', body: 'b', nonce: 'AAAAAAAAAAAAAAAAAAAAAA' });
    const expected: Buffer[] = [Buffer.from('TeamCLI:inbox:v1\0')];
    for (const [name, value] of [['wire_version', '1'], ['key_id', '"k1"'], ['seat_alias', '"a"'], ['kind', '"info"'], ['created_at', '"2026-11-23T10:00:00.000Z"'], ['body', '"b"'], ['nonce', '"AAAAAAAAAAAAAAAAAAAAAA"']] as const) {
      const nameLength = Buffer.alloc(4);
      const valueLength = Buffer.alloc(4);
      nameLength.writeUInt32BE(name.length);
      valueLength.writeUInt32BE(value.length);
      expected.push(nameLength, Buffer.from(name), valueLength, Buffer.from(value));
    }
    expect(bytes.equals(Buffer.concat(expected))).toBe(true);
  });

  test('the same reply always has the same nonce, and another reply or client does not', () => {
    expect(bridgeNonce('c', 'reply', 'r1')).toBe(bridgeNonce('c', 'reply', 'r1'));
    expect(bridgeNonce('c', 'reply', 'r2')).not.toBe(bridgeNonce('c', 'reply', 'r1'));
    expect(bridgeNonce('d', 'reply', 'r1')).not.toBe(bridgeNonce('c', 'reply', 'r1'));
    expect(bridgeNonce('c', 'ping', 'r1')).not.toBe(bridgeNonce('c', 'reply', 'r1'));
  });

  test('a long reply is clipped inside the limit on a character boundary and names where it stays', () => {
    const body = framedReplyBody({ id: 'r1', sent: at(0), body: 'é'.repeat(5000) });
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(INBOX_MAX_BODY_BYTES);
    expect(body).toContain('the whole reply stays');
    expect(body).not.toContain('�');
  });
});

describe('a readable first line', () => {
  test('the posted reply opens with who wrote it and the start of the message, then names the reply', async () => {
    const w = await world();
    expect((await pass(w)).code).toBe(0);
    plantReply(w, uuid(41), at(0), 'Atlas, wake test, token abc123.\nAnswer with pong.');
    expect((await pass(w)).code).toBe(0);
    const body = String(received[received.length - 1]?.doc.body);
    const lines = body.split('\n');
    expect(lines[0]).toMatch(/^orchestrator(?: @\S+)?: Atlas, wake test, token abc123\. Answer with pong\.$/);
    expect(lines[1]).toBe('');
    expect(lines[2]).toBe(`TeamCLI reply ${uuid(41)} at ${at(0)}`);
    expect(body).toContain('Atlas, wake test, token abc123.\nAnswer with pong.');
  });

  test('the client\'s own reading carries the same first line', async () => {
    const w = await world();
    plantReply(w, uuid(42), at(0), 'Short status: all green.');
    const io = testIo(w.root, { kind: 'owner' });
    runClientMessages(readArgs(['--client', w.grantPath, '--key', w.keyPath, '--json'], ['client', 'key', 'since', 'ack', 'limit', 'request-id'], ['json', 'follow']), io, { home: w.home, now: () => new Date(T0 + 60_000) }, true);
    const doc = JSON.parse(io.out) as { rows: { id: string; first_line?: string }[] };
    expect(doc.rows.find((row) => row.id === uuid(42))?.first_line).toMatch(/^orchestrator(?: @\S+)?: Short status: all green\.$/);
    const text = testIo(w.root, { kind: 'owner' });
    runClientMessages(readArgs(['--client', w.grantPath, '--key', w.keyPath], ['client', 'key', 'since', 'ack', 'limit', 'request-id'], ['json', 'follow']), text, { home: w.home, now: () => new Date(T0 + 60_000) }, false);
    expect(text.out).toMatch(/\norchestrator(?: @\S+)?: Short status: all green\.\n/);
  });

  test('framing without a first line keeps the old shape', () => {
    expect(framedReplyBody({ id: 'r1', sent: at(0), body: 'x' })).toBe(`TeamCLI reply r1 at ${at(0)}\n\nx`);
    expect(framedReplyBody({ id: 'r1', sent: at(0), body: 'x', firstLine: 'Robin @acme: x' })).toBe(`Robin @acme: x\n\nTeamCLI reply r1 at ${at(0)}\n\nx`);
  });
});

describe('the first run', () => {
  test('posts nothing old, then posts the next reply exactly once', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    plantReply(w, uuid(2), at(10));
    const first = await pass(w);
    expect(first.code).toBe(0);
    expect(posted()).toEqual([]);
    expect(saved(w).cursor?.id).toBe(uuid(2));
    expect(first.out).toContain('started');
    expect(first.out).toContain('skipped=2');

    plantReply(w, uuid(3), at(20));
    expect((await pass(w)).code).toBe(0);
    expect((await pass(w)).code).toBe(0);
    expect(posted()).toEqual([uuid(3)]);
    expect(received[0]?.headers.get('authorization')).toBe(SECRET);
    expect(received[0]?.headers.get('idempotency-key')).toBe(bridgeNonce(CLIENT, 'reply', uuid(3)));
    expect(saved(w).cursor?.id).toBe(uuid(3));
  });

  test('an empty inbox starts empty, and the first reply is posted', async () => {
    const w = await world();
    expect((await pass(w)).code).toBe(0);
    expect(saved(w).cursor).toBeNull();
    plantReply(w, uuid(1), at(0));
    expect((await pass(w)).code).toBe(0);
    expect(posted()).toEqual([uuid(1)]);
  });

  test('--from continues after the named reply and posts what follows, in order', async () => {
    const w = await world();
    for (const n of [1, 2, 3, 4]) plantReply(w, uuid(n), at(n));
    expect((await pass(w, ['--from', uuid(2)])).code).toBe(0);
    expect(posted()).toEqual([uuid(3), uuid(4)]);
  });

  test('--from with an id the inbox does not hold is refused and leaves no state', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    const run = await pass(w, ['--from', uuid(9)]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(uuid(9));
    expect(existsSync(join(w.stateDir, 'state.json'))).toBe(false);
    expect(posted()).toEqual([]);
  });

  test('--from on a bridge that already started rewinds nothing: the saved state wins', async () => {
    const w = await world();
    for (const n of [1, 2]) plantReply(w, uuid(n), at(n));
    expect((await pass(w, ['--from', uuid(1)])).code).toBe(0);
    expect(posted()).toEqual([uuid(2)]);
    const again = await pass(w, ['--from', uuid(1)]);
    expect(again.code).toBe(0);
    expect(again.out).toContain('from-ignored');
    expect(posted()).toEqual([uuid(2)]);
  });
});

describe('restarts and unsure posts', () => {
  test('a restart resumes from the saved state and posts nothing twice', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    plantReply(w, uuid(2), at(10));
    await pass(w);
    plantReply(w, uuid(3), at(20));
    await pass(w);
    await pass(w);
    expect(posted()).toEqual([uuid(2), uuid(3)]);
  });

  test('a crash during an http post holds that reply in doubt and never posts it again', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    plantReply(w, uuid(2), at(10));
    plantReply(w, uuid(3), at(20));
    const state = saved(w);
    writeFileSync(join(w.stateDir, 'state.json'), JSON.stringify({ ...state, pending: { id: uuid(2), at: at(10) } }), { mode: 0o600 });
    const run = await pass(w);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`in-doubt client=${CLIENT} id=${uuid(2)}`);
    expect(posted()).toEqual([uuid(3)]);
    expect(saved(w).doubts).toEqual([uuid(2)]);
    await pass(w);
    expect(posted()).toEqual([uuid(3)]);
  });

  test('a post whose outcome cannot be known is held in doubt, and the next reply still goes', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    plantReply(w, uuid(2), at(10));
    plantReply(w, uuid(3), at(20));
    let calls = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error(`reset talking to ${url}`), { code: 'ECONNRESET' });
      return fetch(url, init);
    }) as unknown as typeof fetch;
    const run = await pass(w, [], { fetchImpl });
    expect(run.code).toBe(0);
    expect(saved(w).doubts).toEqual([uuid(2)]);
    expect(posted()).toEqual([uuid(3)]);
    expect(run.out).not.toContain('token-in-path');
  });

  test('a refused connection is retried and keeps the order', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    plantReply(w, uuid(2), at(10));
    plantReply(w, uuid(3), at(20));
    const refusedFetch = (async () => {
      throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' });
    }) as unknown as typeof fetch;
    expect((await pass(w, [], { fetchImpl: refusedFetch })).code).toBe(1);
    expect(saved(w).cursor?.id).toBe(uuid(1));
    expect(saved(w).pending).toBeNull();
    expect((await pass(w)).code).toBe(0);
    expect(posted()).toEqual([uuid(2), uuid(3)]);
  });

  test('a 500 stops the pass with the reply still next; a redirect is not followed', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    plantReply(w, uuid(2), at(10));
    answer = 500;
    const failed = await pass(w);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('state=http-500');
    expect(saved(w).cursor?.id).toBe(uuid(1));
    answer = 302;
    expect((await pass(w)).code).toBe(1);
    answer = 202;
    expect((await pass(w)).code).toBe(0);
    expect(posted()).toEqual([uuid(2)]);
  });

  test('a reply that lands just behind a newer one is still posted', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    plantReply(w, uuid(3), at(60));
    await pass(w);
    plantReply(w, uuid(2), at(30));
    expect((await pass(w)).code).toBe(0);
    expect(posted()).toEqual([uuid(3), uuid(2)]);
    expect(saved(w).cursor?.id).toBe(uuid(3));
  });

  test('the read floor sits an overlap behind the newest handled reply', () => {
    const marks = [{ id: 'a', at: at(0) }, { id: 'b', at: at(100) }, { id: 'c', at: at(200) }, { id: 'd', at: at(300) }];
    expect(readFloor(marks)).toBe('b');
    expect(readFloor([{ id: 'x', at: '' }])).toBe('x');
    expect(readFloor([])).toBeNull();
  });

  test('a damaged state is refused and left in place', async () => {
    const w = await world();
    await pass(w);
    writeFileSync(join(w.stateDir, 'state.json'), '{not json', { mode: 0o600 });
    const run = await pass(w);
    expect(run.code).toBe(1);
    expect(run.err).toContain('damaged');
    expect(readFileSync(join(w.stateDir, 'state.json'), 'utf8')).toBe('{not json');
  });

  test('a second bridge on one state folder is refused; a stale lock is taken over', async () => {
    const w = await world();
    await pass(w);
    writeFileSync(join(w.stateDir, 'lock'), String(process.pid), { mode: 0o600 });
    const held = await pass(w);
    expect(held.code).toBe(1);
    expect(held.err).toContain('already runs');
    writeFileSync(join(w.stateDir, 'lock'), '999999', { mode: 0o600 });
    expect((await pass(w)).code).toBe(0);
    expect(existsSync(join(w.stateDir, 'lock'))).toBe(false);
  });
});

describe('the running job', () => {
  test('without --once it follows the inbox: a reply that lands while it waits goes out, once', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    let waits = 0;
    const deps: BridgeCommandDeps = {
      sleep: async () => {
        waits += 1;
        if (waits === 1) {
          // The folder's time can only show a change in a later millisecond.
          await Bun.sleep(5);
          plantReply(w, uuid(2), at(10));
        }
      },
      stopped: () => waits >= 3,
    };
    const io = testIo(w.root, { kind: 'owner' });
    const argv = ['bridge', '--client', w.grantPath, '--key', w.keyPath, '--sink', w.sinkPath, '--state', w.stateDir];
    expect(await runClientBridge(clientArgs(argv), io, w.home, deps)).toBe(0);
    expect(posted()).toEqual([uuid(2)]);
    expect(existsSync(join(w.stateDir, 'lock'))).toBe(false);
  });

  test('a read that starts failing is logged once, and the job goes on until it is stopped', async () => {
    const w = await world();
    await pass(w);
    const grantText = readFileSync(w.grantPath, 'utf8');
    let waits = 0;
    const deps: BridgeCommandDeps = {
      sleep: async () => {
        waits += 1;
        if (waits === 1) writeFileSync(w.grantPath, '{not json', { mode: 0o600 });
      },
      stopped: () => waits >= 4,
      now: (() => {
        let tick = Date.now();
        return () => new Date((tick += 61_000));
      })(),
    };
    const io = testIo(w.root, { kind: 'owner' });
    const argv = ['bridge', '--client', w.grantPath, '--key', w.keyPath, '--sink', w.sinkPath, '--state', w.stateDir];
    const code = await runClientBridge(clientArgs(argv), io, w.home, deps);
    writeFileSync(w.grantPath, grantText, { mode: 0o600 });
    expect(code).toBe(1);
    expect(io.out.split('\n').filter((line) => line.includes('read-refused'))).toHaveLength(1);
  });
});

describe('the connector outbox sink', () => {
  const fast = { drainWaitMs: 0, drainPollMs: 1 };

  test('a reply becomes one signed record in the outbox, and no receipt is written', async () => {
    const w = await world({ sink: 'outbox' });
    plantReply(w, uuid(1), at(0));
    await pass(w, [], fast);
    plantReply(w, uuid(2), at(10), `${BODY_MARK} two`);
    const run = await pass(w, [], fast);
    expect(run.code).toBe(0);
    expect(run.out).toContain('state=connector-queued');
    const nonce = bridgeNonce(CLIENT, 'reply', uuid(2));
    expect(readdirSync(w.outbox)).toEqual([`${nonce}.json`]);
    const text = readFileSync(join(w.outbox, `${nonce}.json`), 'utf8');
    const record = JSON.parse(text.slice(INBOX_HEADER.length + 1)) as InboxRecord;
    expect(record.seat_alias).toBe('teamcli');
    expect(record.body).toContain(`${BODY_MARK} two`);
    expect(readdirSync(clientInboxFolder(w.root, SESSION, CLIENT)).some((name) => name.endsWith('.read.json'))).toBe(false);
  });

  test('a crash during the post writes the same record again', async () => {
    const w = await world({ sink: 'outbox' });
    plantReply(w, uuid(1), at(0));
    await pass(w, [], fast);
    plantReply(w, uuid(2), at(10));
    await pass(w, [], fast);
    const nonce = bridgeNonce(CLIENT, 'reply', uuid(2));
    const state = saved(w);
    writeFileSync(join(w.stateDir, 'state.json'), JSON.stringify({ ...state, pending: { id: uuid(2), at: at(10) }, window: state.window.filter((mark) => mark.id !== uuid(2)) }), { mode: 0o600 });
    const run = await pass(w, [], fast);
    expect(run.code).toBe(0);
    expect(run.out).toContain('reposting-same-nonce');
    expect(readdirSync(w.outbox)).toEqual([`${nonce}.json`]);
    expect(saved(w).doubts).toEqual([]);
  });

  test('a record the connector took reads as sent, and one it refused stops the pass', async () => {
    const w = await world({ sink: 'outbox' });
    plantReply(w, uuid(1), at(0));
    await pass(w, [], fast);
    plantReply(w, uuid(2), at(10));
    const nonce = bridgeNonce(CLIENT, 'reply', uuid(2));
    const target = join(w.outbox, `${nonce}.json`);
    const taking = { drainWaitMs: 1000, drainPollMs: 1, sleep: async () => { if (existsSync(target)) rmSync(target); } };
    const run = await pass(w, [], taking);
    expect(run.out).toContain('state=connector-sent');

    plantReply(w, uuid(3), at(20));
    const refusedNonce = bridgeNonce(CLIENT, 'reply', uuid(3));
    const refusedTarget = join(w.outbox, `${refusedNonce}.json`);
    const refusing = { drainWaitMs: 1000, drainPollMs: 1, sleep: async () => { if (existsSync(refusedTarget)) renameSync(refusedTarget, `${refusedTarget}.invalid`); } };
    const bad = await pass(w, [], refusing);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('state=connector-refused');
    expect(saved(w).cursor?.id).toBe(uuid(2));
  });
});

describe('how an http sink authenticates', () => {
  const item = () => {
    const pair = newClientKeyPair();
    const nonce = bridgeNonce(CLIENT, 'reply', uuid(1));
    return { id: uuid(1), ...signInboxRecord({ keyId: pair.keyId, alias: 'teamcli', createdAt: at(0), body: 'fixture', nonce }, pair.privatePem) };
  };
  const sinkWith = async (secret: string, nowMs?: () => number) => {
    const w = await world();
    const config = join(w.base, 'config');
    writeFileSync(join(config, 'auth-secret'), `${secret}\n`, { mode: 0o600 });
    const path = join(config, 'auth-sink.json');
    writeFileSync(path, JSON.stringify({ format: 1, kind: 'http', url: 'https://hook.example.test/in', header: 'x-custom', secret_file: join(config, 'auth-secret') }), { mode: 0o600 });
    const calls: RequestInit[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls.push(init);
      return new Response('', { status: 202 });
    }) as unknown as typeof fetch;
    return { read: readBridgeSink(path, { fetchImpl, ...(nowMs === undefined ? {} : { nowMs }) }), calls };
  };

  // The worked example in Svix's manual-verification guide: a value this code did not produce.
  test('the signature matches the published worked example', () => {
    const key = standardWebhookKey('whsec_plJ3nmyCDGBKInavdOK15jsl') as Buffer;
    expect(standardWebhookSignature(key, 'msg_loFOjxBNrRLzqYUf', 1731705121, '{"event_type":"ping","data":{"success":true}}'))
      .toBe('v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=');
  });

  test('a whsec_ secret signs each post with one id and a fresh timestamp, and is never sent', async () => {
    const secret = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
    let clock = 1_790_000_000_000;
    const { read, calls } = await sinkWith(secret, () => (clock += 2000));
    if (!read.ok) throw new Error(read.why);
    const sent = item();
    expect((await read.sink.post(sent)).detail).toBe('http-202');
    await read.sink.post(sent);
    const [one, two] = calls.map((call) => call.headers as Record<string, string>);
    expect(one?.['webhook-id']).toBe(`msg_${sent.record.nonce}`);
    expect(two?.['webhook-id']).toBe(one?.['webhook-id']);
    expect(two?.['webhook-timestamp']).not.toBe(one?.['webhook-timestamp']);
    expect(one?.['webhook-signature']).toBe(standardWebhookSignature(Buffer.alloc(32, 7), one?.['webhook-id'] as string, Number(one?.['webhook-timestamp']), String(calls[0]?.body)));
    expect(JSON.stringify(calls[0]?.headers)).not.toContain(secret.slice('whsec_'.length));
    expect(one?.['x-custom']).toBeUndefined();
  });

  test('a crsr_ key is a Bearer token, and another value stays in the configured header', async () => {
    const bearer = await sinkWith('crsr_fixture');
    if (!bearer.read.ok) throw new Error(bearer.read.why);
    await bearer.read.sink.post(item());
    expect((bearer.calls[0]?.headers as Record<string, string>).Authorization).toBe('Bearer crsr_fixture');
    const raw = await sinkWith('plain-value');
    if (!raw.read.ok) throw new Error(raw.read.why);
    await raw.read.sink.post(item());
    expect((raw.calls[0]?.headers as Record<string, string>)['x-custom']).toBe('plain-value');
  });

  test('a whsec_ secret that does not decode is refused, without its value', async () => {
    const { read } = await sinkWith('whsec_not base64!');
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.why).not.toContain('not base64');
  });

  // Node's decoder takes each of these silently, so only a re-encode shows they are not canonical.
  test.each([
    ['padding on a whole group', 'QUJD='],
    ['padding that does not complete a group', 'QUJDRA='],
    ['non-zero trailing bits', 'QUJ='],
    ['two alphabets in one value', 'ab+_'],
  ])('a whsec_ secret with %s reports not ready, sends nothing and is not printed', async (_name, encoded) => {
    expect(standardWebhookKey(`whsec_${encoded}`)).toBeNull();
    const { read, calls } = await sinkWith(`whsec_${encoded}`);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.why).not.toContain(encoded);
    expect(calls).toHaveLength(0);
  });

  test('canonical secrets keep their key, padded, unpadded and url-safe', () => {
    const bytes = Buffer.from([0xfb, 0xff, 0x01, 0x02]);
    expect(standardWebhookKey(`whsec_${bytes.toString('base64')}`)).toEqual(bytes);
    expect(standardWebhookKey(`whsec_${bytes.toString('base64').replace(/=+$/, '')}`)).toEqual(bytes);
    expect(standardWebhookKey(`whsec_${bytes.toString('base64url')}`)).toEqual(bytes);
  });
});

describe('the self-ping', () => {
  test('goes out when due, once, and the state says when it worked', async () => {
    const w = await world({ pingHours: 24 });
    plantReply(w, uuid(1), at(0));
    await pass(w);
    expect(posted()).toEqual([]);
    const later = new Date(Date.now() + 25 * 3_600_000);
    const run = await pass(w, [], { now: () => later });
    expect(run.code).toBe(0);
    expect(run.out).toContain('self-ping');
    expect(received).toHaveLength(1);
    expect(String(received[0]?.doc.body)).toContain('needs no answer');
    expect(saved(w).ping?.detail).toBe('http-202');
    await pass(w, [], { now: () => new Date(later.getTime() + 60_000) });
    expect(received).toHaveLength(1);
  });

  test('a --ping the sink refuses fails the run, and two pings never share a nonce', async () => {
    const w = await world({ pingHours: 0 });
    await pass(w);
    answer = 503;
    const failed = await pass(w, ['--ping']);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('self-ping-failed');
    expect(saved(w).ping).toBeNull();
    answer = 202;
    expect((await pass(w, ['--ping'], { now: () => new Date(Date.now() + 1000) })).code).toBe(0);
    expect((await pass(w, ['--ping'], { now: () => new Date(Date.now() + 2000) })).code).toBe(0);
    expect(new Set(received.map((item) => item.doc.nonce)).size).toBe(2);
  });

  test('--ping sends one now, and off means none without it', async () => {
    const w = await world({ pingHours: 0 });
    await pass(w);
    await pass(w, [], { now: () => new Date(Date.now() + 90 * 3_600_000) });
    expect(received).toHaveLength(0);
    expect((await pass(w, ['--ping'])).code).toBe(0);
    expect(received).toHaveLength(1);
  });
});

describe('what it will not do', () => {
  test('its logs carry ids and states, never a body, a URL or a secret', async () => {
    const w = await world({ pingHours: 24 });
    plantReply(w, uuid(1), at(0));
    const first = await pass(w);
    plantReply(w, uuid(2), at(10));
    const second = await pass(w, ['--ping']);
    const all = first.out + first.err + second.out + second.err;
    expect(all).toContain(uuid(2));
    for (const secret of [BODY_MARK, SECRET, 'token-in-path', '127.0.0.1']) expect(all).not.toContain(secret);
    const state = readFileSync(join(w.stateDir, 'state.json'), 'utf8');
    for (const secret of [BODY_MARK, SECRET, 'token-in-path']) expect(state).not.toContain(secret);
  });

  test('a caller inside a team pane is refused before the key is opened', async () => {
    const w = await world();
    const io = testIo(w.root, { kind: 'seat', name: 'orchestrator', pane: 'w1:p1', session: SESSION });
    const argv = ['bridge', '--client', w.grantPath, '--key', w.keyPath, '--sink', w.sinkPath, '--state', w.stateDir, '--once'];
    expect(await runClientBridge(clientArgs(argv), io, w.home)).toBe(1);
    expect(io.err).toContain('not used from inside a team pane');
    expect(existsSync(w.stateDir)).toBe(false);
  });

  test('a general grant does not stand in for the client grant', async () => {
    const w = await world();
    const io = { ...testIo(w.root, { kind: 'owner' }), general: { grant: 'g', key: 'k', grantId: 'gg', clientId: CLIENT } };
    const argv = ['bridge', '--client', w.grantPath, '--key', w.keyPath, '--sink', w.sinkPath, '--state', w.stateDir, '--once'];
    expect(await runClientBridge(clientArgs(argv), io, w.home)).toBe(1);
    expect(existsSync(w.stateDir)).toBe(false);
  });

  test('a sink file a group can read, a plain-http remote URL, or a linked outbox is refused', async () => {
    const w = await world();
    const loose = join(w.base, 'config', 'loose.json');
    writeFileSync(loose, JSON.stringify({ format: 1, kind: 'http', url: 'https://example.invalid/x' }), { mode: 0o640 });
    expect(readBridgeSink(loose).ok).toBe(false);
    const plain = join(w.base, 'config', 'plain.json');
    writeFileSync(plain, JSON.stringify({ format: 1, kind: 'http', url: 'http://example.invalid/x' }), { mode: 0o600 });
    const read = readBridgeSink(plain);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.why).not.toContain('example.invalid');
    const open = join(w.base, 'open');
    mkdirSync(open, { mode: 0o755 });
    const box = join(w.base, 'config', 'box.json');
    writeFileSync(box, JSON.stringify({ format: 1, kind: 'signed-outbox', dir: open }), { mode: 0o600 });
    expect(readBridgeSink(box).ok).toBe(false);
  });

  test('--status reads ids and states, says what accepted means, and needs no key', async () => {
    const w = await world();
    plantReply(w, uuid(1), at(0));
    await pass(w);
    const io = testIo(w.root, { kind: 'owner' });
    expect(await runClientBridge(clientArgs(['bridge', '--status', '--state', w.stateDir]), io, w.home)).toBe(0);
    expect(io.out).toContain(uuid(1));
    expect(io.out).toContain('not that the client has read it');
    expect(io.out).not.toContain(BODY_MARK);
  });
});

describe('a thread a bundle grant opened', () => {
  test('its reply reaches the sink through a plain inbox grant for the same client', async () => {
    const w = await world();
    const keyText = JSON.parse(readFileSync(w.keyPath, 'utf8')) as { private: string };
    const publicKey = JSON.parse(readFileSync(w.pubPath, 'utf8')) as { public_key: string; key_id: string };
    const teamId = teamIdOf(w.root);
    const bundle = writeClientBundleGrant(
      w.home,
      {
        clientId: CLIENT,
        entity: 'acme',
        publicKey: publicKey.public_key,
        keyId: publicKey.key_id,
        keyDir: clientKeyDir(w.home, CLIENT),
        bundle: 'manager',
        ops: ['send', 'reply'],
        seats: ['orchestrator'],
        up: { project: 'acme', teamId, root: w.root, fingerprints: { sections: {}, seats: {} } },
      },
      { now: new Date(), key: keyOf(w.home) },
    );
    if (!bundle.ok) throw new Error(bundle.why);
    expect(keyText.private.length).toBeGreaterThan(0);

    // The real shape: the bundle grant opens the thread, and the bridge reads with the plain one.
    const opened = '99999999-9999-4999-8999-999999999999';
    const sendIo = testIo(w.root, { kind: 'owner' });
    const host = { home: w.home, now: () => new Date(), sendId: () => opened } as unknown as SendHost;
    const sentCode = await runSend(['--client', bundle.path, '--key', w.keyPath, `orchestrator@${SESSION}`, 'status?'], sendIo, host);
    expect(sendIo.err.split('\n').filter((line) => line.includes('refused')).join('\n')).toBe('');
    expect(sentCode).toBe(0);

    expect((await pass(w)).code).toBe(0);
    const seat = testIo(w.root, { kind: 'seat', name: 'orchestrator', pane: 'w1:p1', session: SESSION });
    const replyId = uuid(7);
    expect(await runReply([opened, 'an answer', '--json'], seat, { home: w.home, now: () => new Date(), newId: () => replyId })).toBe(0);
    const doc = JSON.parse(seat.out) as { status: string; delivery: string; action_summary: string };
    expect(doc.status).toBe('replied');
    expect(doc.delivery).toBe('queued');
    expect(doc.action_summary).toContain('not confirmed delivered');

    expect((await pass(w)).code).toBe(0);
    expect(posted()).toEqual([replyId]);
  });

  test('the bundle grant itself is refused, and the refusal names why', async () => {
    const w = await world();
    const publicKey = JSON.parse(readFileSync(w.pubPath, 'utf8')) as { public_key: string; key_id: string };
    const bundle = writeClientBundleGrant(
      w.home,
      {
        clientId: CLIENT,
        entity: 'acme',
        publicKey: publicKey.public_key,
        keyId: publicKey.key_id,
        keyDir: clientKeyDir(w.home, CLIENT),
        bundle: 'manager',
        ops: ['send', 'reply'],
        seats: ['orchestrator'],
        up: { project: 'acme', teamId: teamIdOf(w.root), root: w.root, fingerprints: { sections: {}, seats: {} } },
      },
      { now: new Date(), key: keyOf(w.home) },
    );
    if (!bundle.ok) throw new Error(bundle.why);
    const io = testIo(w.root, { kind: 'owner' });
    const argv = ['bridge', '--client', bundle.path, '--key', w.keyPath, '--sink', w.sinkPath, '--state', w.stateDir, '--once'];
    expect(await runClientBridge(clientArgs(argv), io, w.home)).toBe(1);
    expect(io.err).toContain('bundle grant');
    expect(existsSync(join(w.stateDir, 'state.json'))).toBe(false);
  });
});

describe('a client cannot be addressed by team send', () => {
  test('a send to client:<id> is refused and writes no inbox record', async () => {
    const w = await world();
    const seat = testIo(w.root, { kind: 'seat', name: 'orchestrator', pane: 'w1:p1', session: SESSION });
    const host = { home: w.home, now: () => new Date(), sendId: () => uuid(5) } as unknown as SendHost;
    const code = await runSend([`client:${CLIENT}`, 'hello'], seat, host);
    expect(code).not.toBe(0);
    expect(existsSync(join(clientInboxFolder(w.root, SESSION, CLIENT), uuid(5)))).toBe(false);
  });
});
