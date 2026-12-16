// A follower that skips its backlog comes up on a bus whose log holds more of its events than one
// answer carries: the bus answers `gap` at cursor 0, and the follower dials once more from the
// bus's newest record instead of staying down (a seat's channel server then waited for its folder
// watch on every push).
import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { followBus, type BusFollow } from '../src/bus/follow.ts';
import { eventLogPath } from '../src/bus/log.ts';
import { busSocket, nudgeBus, startBus, subscribeBusOnce, type BusHandle } from '../src/bus/server.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { signRecord, type RecordPayload } from '../src/send/record.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { shortSocketBase } from './helpers.ts';

type CapturedReq = { cursor: number; skipBacklog?: boolean; follow?: boolean; seat: string; op: string; kinds?: string[] };

const buses: BusHandle[] = [];
const follows: BusFollow[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const follow of follows.splice(0)) follow.close();
  for (const bus of buses.splice(0)) await bus.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeBus(
  root: string,
  answer: (cursor: number, request: CapturedReq) => object,
): { cursors: number[]; requests: CapturedReq[]; close: () => Promise<void> } {
  const cursors: number[] = [];
  const requests: CapturedReq[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) return;
      const request = JSON.parse(buffer.slice(0, at)) as CapturedReq;
      cursors.push(request.cursor);
      requests.push(request);
      const reply = answer(request.cursor, request) as { ok?: boolean; kind?: string };
      if (reply.kind === 'gap' || reply.ok === false) socket.end(`${JSON.stringify(reply)}\n`);
      else socket.write(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(busSocket(root));
  return {
    cursors,
    requests,
    close: () => new Promise((done) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    }),
  };
}

function rootDir(): { root: string; drop: () => void } {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'follow-'));
  mkdirSync(join(base, '.agents'), { recursive: true });
  return { root: base, drop: () => rmSync(base, { recursive: true, force: true }) };
}

function realWorld(workerCount = 1) {
  const base = realpathSync(mkdtempSync(join(shortSocketBase(), 'bsb-')));
  dirs.push(base);
  const root = join(base, 'r');
  const home = join(base, 'h');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const workers = Array.from({ length: workerCount }, (_, i) => {
    const name = workerCount === 1 ? 'worker' : `worker-${String(i + 1)}`;
    return `  - role: implementer
    name: ${name}
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude`;
  }).join('\n');
  const text = `format: 1
project: synthetic
entity: synthetic
coordinator: lead
operator: lead
session: synthetic
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
    leads: true
${workers}
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), text);
  const parsed = validateTeamFile(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  messageKeyOf(home);
  return { base, root, home, team: parsed.team };
}

function seedPlainEvents(root: string, home: string, count: number, workerCount = 1, pad?: string): void {
  const logPath = eventLogPath('synthetic', root, home);
  mkdirSync(join(logPath, '..'), { recursive: true });
  const lines: string[] = [];
  for (let seq = 1; seq <= count; seq++) {
    const to = workerCount === 1 ? 'worker' : `worker-${String(((seq - 1) % workerCount) + 1)}`;
    lines.push(JSON.stringify({
      payload: {
        v: 1,
        seq,
        ts: '2026-12-16T00:00:00.000Z',
        kind: 'message.arrived',
        session: 'synthetic',
        record_id: `seed-${String(seq)}`,
        from: 'lead',
        to,
        ...(pad === undefined ? {} : { subject: pad }),
      },
      signature: '',
    }));
  }
  appendFileSync(logPath, `${lines.join('\n')}\n`, { mode: 0o600 });
}

function writeDrop(world: ReturnType<typeof realWorld>, seat: string, id: string, at: string) {
  const payload: RecordPayload = {
    kind: 'message',
    id,
    to: seat,
    to_id: null,
    root: world.root,
    session: 'synthetic',
    at,
    body: 'synthetic message',
    from: 'lead',
    from_id: null,
    thread: id,
    rule: 'the owner',
  };
  const dir = join(world.root, '.agents', 'send-drops', 'synthetic', seat);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id), JSON.stringify(signRecord(payload, world.home)), { mode: 0o600 });
  return { session: 'synthetic', seat, record_id: id };
}

function rawSubscribe(root: string, request: object): Promise<{ first: Record<string, unknown>; nextLine: () => Promise<Record<string, unknown>>; close: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(busSocket(root));
    socket.setEncoding('utf8');
    let buffer = '';
    const lines: Record<string, unknown>[] = [];
    const waiters: Array<(line: Record<string, unknown>) => void> = [];
    let resolvedFirst = false;
    const pushLine = (parsed: Record<string, unknown>) => {
      if (!resolvedFirst) {
        resolvedFirst = true;
        resolve({
          first: parsed,
          nextLine: () => lines.length > 0
            ? Promise.resolve(lines.shift()!)
            : new Promise((res) => waiters.push(res)),
          close: () => socket.destroy(),
        });
        return;
      }
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else lines.push(parsed);
    };
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) return;
        const raw = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        pushLine(JSON.parse(raw) as Record<string, unknown>);
      }
    });
    socket.on('error', reject);
  });
}

test('a skipped backlog too long for one answer dials again from the newest record and comes up', async () => {
  const { root, drop } = rootDir();
  const bus = fakeBus(root, (cursor) => cursor === 0
    ? { ok: true, kind: 'gap', oldest_seq: 65911, newest_seq: 86153 }
    : { ok: true, kind: 'events', events: [], cursor });
  await new Promise((r) => setTimeout(r, 20));
  const seen: string[] = [];
  const up = await new Promise<boolean>((done) => {
    const follow = followBus(root, { seat: 'worker', kinds: ['message.arrived'], skipBacklog: true }, {
      onUp: () => { follow.close(); done(true); },
      onEvent: () => {},
      onDown: (why) => { seen.push(why); done(false); },
    });
  });
  expect(up).toBe(true);
  expect(seen).toEqual([]);
  expect(bus.cursors).toEqual([0, 86153]);
  await bus.close();
  drop();
});

test('a follower that reads its backlog still treats a gap as down, and a second gap is never chased', async () => {
  const { root, drop } = rootDir();
  const bus = fakeBus(root, () => ({ ok: true, kind: 'gap', oldest_seq: 10, newest_seq: 20 }));
  await new Promise((r) => setTimeout(r, 20));
  const reading = await new Promise<string>((done) => {
    followBus(root, { seat: 'worker', cursor: 3 }, { onEvent: () => {}, onDown: done });
  });
  expect(reading).toBe('the bus no longer holds this cursor');
  const skipping = await new Promise<string>((done) => {
    followBus(root, { seat: 'worker', skipBacklog: true }, { onEvent: () => {}, onDown: done });
  });
  expect(skipping).toBe('the bus no longer holds this cursor');
  expect(bus.cursors).toEqual([3, 0, 20]);
  await bus.close();
  drop();
});

test('followBus sends skipBacklog on the wire, omits it for history, and falls back once against an older bus', async () => {
  const { root, drop } = rootDir();
  const bus = fakeBus(root, (cursor, req) => {
    if (req.skipBacklog === true) return { ok: true, kind: 'events', events: [], cursor: 500 };
    return { ok: true, kind: 'events', events: [], cursor };
  });
  await new Promise((r) => setTimeout(r, 20));
  await new Promise<void>((done, fail) => {
    const f = followBus(root, { seat: 'worker', kinds: ['message.arrived'], skipBacklog: true }, {
      onUp: () => { f.close(); done(); },
      onEvent: () => {},
      onDown: (why) => fail(new Error(why)),
    });
  });
  await new Promise<void>((done, fail) => {
    const f = followBus(root, { seat: 'worker', cursor: 0 }, {
      onUp: () => { f.close(); done(); },
      onEvent: () => {},
      onDown: (why) => fail(new Error(why)),
    });
  });
  expect(bus.requests).toHaveLength(2);
  expect(bus.requests[0]!.skipBacklog).toBe(true);
  expect('skipBacklog' in bus.requests[1]!).toBe(false);
  await bus.close();
  drop();

  // Rolling upgrade: an older bus that rejects the unknown skipBacklog field still lets the follower connect once.
  const older = rootDir();
  const olderBus = fakeBus(older.root, (cursor, req) => {
    if ('skipBacklog' in req) return { ok: false, at: 'caller', message: 'the request is not one this bus knows' };
    return cursor === 0
      ? { ok: true, kind: 'gap', oldest_seq: 1, newest_seq: 42 }
      : { ok: true, kind: 'events', events: [], cursor };
  });
  await new Promise((r) => setTimeout(r, 20));
  await new Promise<void>((done, fail) => {
    const f = followBus(older.root, { seat: 'worker', skipBacklog: true }, {
      onUp: () => { f.close(); done(); },
      onEvent: () => {},
      onDown: (why) => fail(new Error(why)),
    });
  });
  expect(olderBus.requests.map((r) => ({ cursor: r.cursor, skip: r.skipBacklog ?? false }))).toEqual([
    { cursor: 0, skip: true },
    { cursor: 0, skip: false },
    { cursor: 42, skip: false },
  ]);
  await olderBus.close();
  older.drop();
});

test('startBus attaches a skipBacklog follower at newestSeq with no cursor-0 scan or gap redial while preserving cursor-0 history', async () => {
  const world = realWorld(1);
  seedPlainEvents(world.root, world.home, 25, 1);

  const started = await startBus({ ...world, stderr: () => {}, reconcileIntervalMs: 0, bufferLimit: 4 });
  if (started.kind !== 'serving') throw new Error(`bus ${started.kind}`);
  buses.push(started.handle);

  // Raw wire check: skipBacklog attaches immediately at newestSeq = 25 (no gap even though 25 > bufferLimit 4).
  const raw = await rawSubscribe(world.root, {
    op: 'subscribe',
    seat: 'worker',
    cursor: 0,
    kinds: ['message.arrived'],
    follow: true,
    skipBacklog: true,
  });
  try {
    expect(raw.first).toEqual({ ok: true, kind: 'events', events: [], cursor: 25 });

    const id26 = 'a0000000-0000-4000-8000-000000000026';
    const nudged26 = await nudgeBus(world.root, writeDrop(world, 'worker', id26, '2026-12-16T00:01:00.000Z'), { home: world.home });
    expect(nudged26.kind).toBe('nudged');

    const pushed = await raw.nextLine();
    expect(pushed.ok).toBe(true);
    expect(pushed.kind).toBe('event');
    expect((pushed.event as { payload: { seq: number; record_id: string } }).payload.seq).toBe(26);
    expect((pushed.event as { payload: { record_id: string } }).payload.record_id).toBe(id26);
  } finally {
    raw.close();
  }

  // followBus with skipBacklog receives only post-connect events and zero history.
  const received: string[] = [];
  const up = new Promise<void>((done, fail) => {
    follows.push(followBus(world.root, { seat: 'worker', kinds: ['message.arrived'], skipBacklog: true }, {
      onUp: done,
      onEvent: (event) => received.push(event.payload.record_id),
      onDown: (why) => fail(new Error(why)),
    }, { home: world.home }));
  });
  await up;
  const id27 = 'a0000000-0000-4000-8000-000000000027';
  const nudged27 = await nudgeBus(world.root, writeDrop(world, 'worker', id27, '2026-12-16T00:02:00.000Z'), { home: world.home });
  expect(nudged27.kind).toBe('nudged');
  await new Promise((r) => setTimeout(r, 50));
  expect(received).toEqual([id27]);

  // Existing cursor-0 caller without skipBacklog still hits gap when history exceeds bufferLimit.
  const gapRes = await subscribeBusOnce(world.root, { seat: 'worker', cursor: 0, kinds: ['message.arrived'] }, { home: world.home });
  expect(gapRes).toEqual({ kind: 'gap', oldest_seq: 1, newest_seq: 27 });

  // Existing cursor-0 history path with sufficient bufferLimit still returns all 27 historical events.
  await started.handle.close();
  buses.pop();
  const wide = await startBus({ ...world, stderr: () => {}, reconcileIntervalMs: 0, bufferLimit: 64 });
  if (wide.kind !== 'serving') throw new Error(`bus ${wide.kind}`);
  buses.push(wide.handle);
  const full = await subscribeBusOnce(world.root, { seat: 'worker', cursor: 0, kinds: ['message.arrived'] }, { home: world.home });
  expect(full.kind).toBe('events');
  if (full.kind === 'events') {
    expect(full.events).toHaveLength(27);
    expect(full.cursor).toBe(27);
  }
});

test('skipBacklog attaches at newestSeq across an empty rotated live file and refuses a symlinked log', async () => {
  const world = realWorld(1);
  seedPlainEvents(world.root, world.home, 15, 1);
  const logPath = eventLogPath('synthetic', world.root, world.home);
  renameSync(logPath, `${logPath}.1`);
  writeFileSync(logPath, '', { mode: 0o600 });

  const started = await startBus({ ...world, stderr: () => {}, reconcileIntervalMs: 0 });
  if (started.kind !== 'serving') throw new Error(`bus ${started.kind}`);
  buses.push(started.handle);

  const raw = await rawSubscribe(world.root, {
    op: 'subscribe',
    seat: 'worker',
    cursor: 0,
    kinds: ['message.arrived'],
    follow: true,
    skipBacklog: true,
  });
  raw.close();
  expect(raw.first).toEqual({ ok: true, kind: 'events', events: [], cursor: 15 });

  // Fail-closed: symlink at events.jsonl is refused even with skipBacklog.
  const target = join(world.base, 'outside.txt');
  writeFileSync(target, 'untouched');
  unlinkSync(logPath);
  symlinkSync(target, logPath);
  const refused = await rawSubscribe(world.root, {
    op: 'subscribe',
    seat: 'worker',
    cursor: 0,
    kinds: ['message.arrived'],
    follow: true,
    skipBacklog: true,
  });
  refused.close();
  expect(refused.first).toMatchObject({ ok: false, at: 'write' });
  expect(String(refused.first.message)).toContain('symbolic link');
});

test('8 followers reconnecting concurrently with skipBacklog while appends arrive all come up', async () => {
  const world = realWorld(8);
  const seeded = 12_000;
  seedPlainEvents(world.root, world.home, seeded, 8, 'x'.repeat(500));
  const logPath = eventLogPath('synthetic', world.root, world.home);

  const started = await startBus({ ...world, stderr: () => {}, reconcileIntervalMs: 0, bufferLimit: 256 });
  if (started.kind !== 'serving') throw new Error(`bus ${started.kind}`);
  buses.push(started.handle);

  // Continuously append external records (as another CLI process does) while all 8 followers reconnect.
  let appending = true;
  let nextSeq = seeded;
  const appendTimer = setInterval(() => {
    if (!appending) return;
    nextSeq++;
    const line = JSON.stringify({
      payload: {
        v: 1,
        seq: nextSeq,
        ts: '2026-12-16T00:05:00.000Z',
        kind: 'message.arrived',
        session: 'synthetic',
        record_id: `bg-${String(nextSeq)}`,
        from: 'lead',
        to: `worker-${String(((nextSeq - 1) % 8) + 1)}`,
      },
      signature: '',
    });
    appendFileSync(logPath, `${line}\n`, { mode: 0o600 });
  }, 2);

  const downs: string[] = [];
  const received = new Map<string, string[]>();
  try {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const seat = `worker-${String(i + 1)}`;
        received.set(seat, []);
        return new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error(`${seat} did not come up`)), 5000);
          follows.push(followBus(world.root, { seat, kinds: ['message.arrived'], skipBacklog: true }, {
            onUp: () => { clearTimeout(timer); done(); },
            onEvent: (event) => received.get(seat)!.push(event.payload.record_id),
            onDown: (why) => {
              downs.push(`${seat}: ${why}`);
              clearTimeout(timer);
              fail(new Error(`${seat} dropped: ${why}`));
            },
          }, { home: world.home }));
        });
      }),
    );
  } finally {
    appending = false;
    clearInterval(appendTimer);
  }

  expect(downs).toEqual([]);

  // Every connected follower receives live events nudged after attach.
  const ids: string[] = [];
  for (let i = 1; i <= 8; i++) {
    const seat = `worker-${String(i)}`;
    const id = `b0000000-0000-4000-8000-00000000000${String(i)}`;
    ids.push(id);
    const nudged = await nudgeBus(world.root, writeDrop(world, seat, id, '2026-12-16T00:06:00.000Z'), { home: world.home });
    expect(nudged.kind).toBe('nudged');
  }
  await new Promise((r) => setTimeout(r, 100));
  for (let i = 1; i <= 8; i++) {
    const seat = `worker-${String(i)}`;
    expect(received.get(seat)).toContain(ids[i - 1]!);
  }
});
