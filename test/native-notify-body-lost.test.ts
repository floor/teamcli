// A late native pointer for mail the seat already read. No live socket, no signal, no real runtime.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDrops } from '../src/commands/drops.ts';
import { runAck } from '../src/commands/ack.ts';
import { legBody, legText } from '../src/send/readable-wake.ts';
import type { Io } from '../src/io.ts';
import { deliverCodexNativeRoute } from '../src/send/push-adapters/codex-relay.ts';
import type { CodexSpawn } from '../src/send/push-adapters/codex.ts';
import {
  recordTextOf, signReceiptPayload, signRecord, writeReceipt, writeRecord, type RecordPayload,
} from '../src/send/record.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { fixtureBase } from './helpers.ts';

const SEAT = 'operator-1';
const SESSION = 'morning';
const PANE = 'pane-operator-1';
const READ_AT = '2026-11-06T17:00:00.000Z';
const ALREADY = 'this body was read before the pointer';
const UNREAD = 'this body is still unread';

const acceptQueue: CodexSpawn = () => ({ status: 0, stdout: '', stderr: '' });

function world(): { root: string; home: string; dropDir: string } {
  const root = fixtureBase('native-notify-body-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const home = join(root, 'home');
  const agents = join(root, '.agents');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(agents, { mode: 0o700 });
  writeFileSync(join(agents, 'team.yaml'), `format: 1
project: fixture
session: ${SESSION}
operator: ${SEAT}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: codex
    vendor: openai
    model: Fixture
    version: "1"
    launch: codex
    leads: true
  - name: ${SEAT}
    role: operator
    cli: codex
    vendor: openai
    model: Fixture
    version: "1"
    launch: codex
`, { mode: 0o600 });
  writeFileSync(join(agents, 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: { [SESSION]: { seats: { [SEAT]: { stage: 'ready', pane: PANE, cli: 'codex' } } } },
  }, null, 2)}\n`, { mode: 0o600 });
  return { root, home, dropDir: join(agents, 'send-drops', SESSION, SEAT) };
}

function writeBody(root: string, home: string, dropDir: string, id: string, body: string, stamped = false): string {
  const payload: RecordPayload = {
    kind: 'message',
    ...(stamped ? {lvl: 3 as const} : {}),
    id,
    to: SEAT,
    to_id: null,
    root,
    session: SESSION,
    at: '2026-11-06T16:00:00.000Z',
    body,
    from: 'lead',
    from_id: null,
    rule: 'a seat sends to a seat of its own team',
    thread: id,
  };
  const signed = signRecord(payload, home);
  const written = writeRecord(dropDir, signed);
  if (!written.ok) throw new Error(written.reason);
  return recordTextOf(signed);
}

function seatIo(root: string, home: string): { io: Io; out: () => string; err: () => string } {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    cwd: root,
    env: { HOME: home },
    stdinIsTTY: false,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
    caller: { kind: 'seat', name: SEAT, pane: PANE, session: SESSION },
  };
  return { io, out: () => stdout, err: () => stderr };
}

test('a late pointer for a read id leaves the unread body as the whole turn', async () => {
  const held = world();
  try {
    const readId = '6b1f3c2d-4e5a-4b6c-8d7e-9f0a1b2c3d4e';
    const unreadId = '7c204d3e-5f6b-4c7d-9e8f-a0b1c2d3e4f5';
    const text = writeBody(held.root, held.home, held.dropDir, readId, ALREADY);
    const marked = writeReceipt(held.dropDir, signReceiptPayload({
      kind: 'receipt', status: 'read', id: readId, to: SEAT, root: held.root, session: SESSION, at: READ_AT,
    }, held.home), held.home);
    if (!marked.ok) throw new Error(marked.reason);
    writeBody(held.root, held.home, held.dropDir, unreadId, UNREAD);
    const pointer = await deliverCodexNativeRoute(
      {
        route: 'native',
        runtime: 'codex',
        copy: { dir: held.dropDir, name: readId },
        root: held.root,
        home: held.home,
        session: SESSION,
        seat: SEAT,
        sender: { seat: 'lead', team: 'fixture' },
      },
      { id: readId, record: text },
      {
        now: () => new Date('2026-11-06T20:00:00.000Z'),
        deliveryTimeout: 5_000,
        liveProbe: false,
        skipStage: true,
        socketPath: join(held.root, 'codex.sock'),
        codexDaemon: 'on',
        sessionBinding: {
          kind: 'bound',
          recorded: {
            agentId: 'agt_0123456789ab',
            seatHandle: null,
            sessionId: 'thread-operator-1',
            team: 'fixture',
            seat: SEAT,
            cli: 'codex',
            herdrSession: SESSION,
            pane: PANE,
            address: null,
          },
        },
        spawn: acceptQueue,
      },
    );
    expect(pointer.outcome).toBe('enqueue');
    const read = seatIo(held.root, held.home);
    const code = await runDrops(['--read', '--seat', SEAT], read.io, { home: held.home });
    const said = read.out() + read.err();
    expect(code).toBe(0);
    // New mail is the whole turn. A settled id is named only when nothing unread is left to serve.
    expect(said).not.toContain(`already read at ${READ_AT}`);
    expect(read.out()).toContain(UNREAD);
    expect(read.out()).not.toContain(ALREADY);
    expect(read.err()).toBe('');
  } finally {
    discardFixtures([held.root], { roots: [dirname(held.root)] });
  }
});


for (const stamped of [false, true]) {
  test(`queued native mail uses its durable read gate after a restart (${stamped ? 'stamped' : 'legacy'})`, async () => {
    const held = world();
    try {
      // A launched seat always has its legacy identity folder, even when
      // its records live in the stamped twin.
      mkdirSync(held.dropDir, {recursive: true, mode: 0o700});
      const id = 'a0f1c2d3-1111-4222-8333-123456789abc';
      const next = 'b0f1c2d3-1111-4222-8333-123456789abc';
      const record = writeBody(held.root, held.home, held.dropDir, id, ALREADY, stamped);
      const payload = JSON.parse(record).payload as RecordPayload;
      // A busy runtime retains this frame while the recipient reads its inbox
      // through another path. The daemon has no way to retract that queued text.
      const queued = legText(legBody(payload, held.home, 'native', held.dropDir), payload);
      expect(queued).not.toContain(ALREADY);
      expect(queued).toContain(`team drops --read --id ${id} --seat ${SEAT}`);
      const first = seatIo(held.root, held.home);
      expect(await runDrops(['--read', '--seat', SEAT], first.io, {home: held.home}), first.err()).toBe(0);
      expect(first.out(), first.err()).toContain(ALREADY);
      const ack = seatIo(held.root, held.home);
      expect(await runAck([id], ack.io, {home: held.home, now: () => new Date()}), ack.err()).toBe(0);
      writeBody(held.root, held.home, held.dropDir, next, UNREAD, stamped);

      // A fresh worker has no read-once cache from the old daemon process.
      // Consuming its late wake can serve fresh mail, but never the handled body.
      const script = join(held.root, 'restarted-reader.ts');
      const drops = pathToFileURL(join(import.meta.dir, '../src/commands/drops.ts')).href;
      writeFileSync(script, `import {runDrops} from ${JSON.stringify(drops)};
const [root,home,asked]=process.argv.slice(2);let out='',err='';
const io={cwd:root,env:{HOME:home},stdinIsTTY:false,caller:{kind:'seat',name:${JSON.stringify(SEAT)},pane:${JSON.stringify(PANE)},session:${JSON.stringify(SESSION)}},stdout:(s)=>out+=s,stderr:(s)=>err+=s};
const args=['--read','--seat',${JSON.stringify(SEAT)}];if(asked)args.push('--id',asked);
const code=await runDrops(args,io,{home});
console.log(JSON.stringify({code,out,err}));
`);
      const readAgain = (asked = '') => JSON.parse(execFileSync(process.execPath, [script, held.root, held.home, asked], {
        cwd: held.root, encoding: 'utf8', env: {HOME: held.home, PATH: process.env.PATH},
      }).trim()) as {code: number; out: string; err: string};
      const late = readAgain(id);
      expect(late.code, late.err).toBe(0);
      expect(late.out).not.toContain(ALREADY);
      expect(late.out).not.toContain(UNREAD);
      const restarted = readAgain();
      expect(restarted.code, restarted.err).toBe(0);
      expect(restarted.out).toContain(UNREAD);
      expect(restarted.out).not.toContain(ALREADY);
      const nextAck = seatIo(held.root, held.home);
      expect(await runAck([next], nextAck.io, {home: held.home, now: () => new Date()}), nextAck.err()).toBe(0);
      const repeated = readAgain();
      expect(repeated.code, repeated.err).toBe(0);
      expect(repeated.out).not.toContain(ALREADY);
      expect(repeated.out).not.toContain(UNREAD);
    } finally { discardFixtures([held.root], {roots: [dirname(held.root)]}); }
  });
}
