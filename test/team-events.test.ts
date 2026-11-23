// `team events`: the one change feed. Synthetic homes and teams only: real log appends, real signed
// receipts, real client grants, the real file notifications, and no pane or daemon.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendEvent, eventLogPath, type EventAppendInput, type EventPayload } from '../src/bus/log.ts';
import { OBSERVER_DEFAULT_OPS, MANAGER_DEFAULT_OPS, DEVELOPER_DEFAULT_OPS, canonicalBundleOps, bundleSpecsFrom, parseBundlePolicy } from '../src/client/bundle-ops.ts';
import { appendClientRevocation, clientKeyDir, newClientKeyPair, planClientBundleGrant, writeClientBundleGrant, writeClientKeyFiles } from '../src/client/records.ts';
import { runEvents, type EventsSources } from '../src/commands/events.ts';
import { cleanPatch, draftsOfBusRecord } from '../src/events/envelope.ts';
import { lineVisible } from '../src/events/access.ts';
import { ChangeFeed } from '../src/events/feed.ts';
import { feedPaths } from '../src/events/journal.ts';
import { mailChangeOf } from '../src/events/sources.ts';
import { machineAccountsPath } from '../src/information/machine-accounts.ts';
import type { Caller } from '../src/caller.ts';
import type { Io } from '../src/io.ts';
import { WINDOWS } from '../src/profiles/quota.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signReceiptPayload } from '../src/send/record.ts';
import { emptySession, updateState } from '../src/state.ts';
import { keyOf, messageKeyOf } from '../src/store/keys.ts';
import { gitEnv } from './helpers.ts';

const made: string[] = [];
const realTmp = process.env.TMPDIR;
afterEach(() => {
  if (realTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmp;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SECRET_BODY = 'SECRET-BODY-never-in-the-feed';

type Team = { name: string; root: string; id: string };

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'ignore', env: gitEnv() });
}

function teamFile(name: string, entity: string | null, root: string, home: string): string {
  return `format: 1
project: ${name}
${entity === null ? '' : `entity: ${entity}\n`}coordinator: lead
operator: lead
session: ${name}
trust:
  - ${join(home, '.config', 'team', 'lobby')}
  - ${root}
seats:
  - role: coordinator
    name: lead
    label: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    mode: shared
    cwd: .
`;
}

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-events-')));
  made.push(base);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'team-events-scratch-')));
  made.push(scratch);
  process.env.TMPDIR = scratch;
  const home = join(base, 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  const addTeam = (name: string, entity: string | null): Team => {
    const root = join(base, name);
    mkdirSync(join(root, '.agents'), { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, 'README.md'), `${name}\n`);
    git(root, 'add', 'README.md');
    git(root, 'commit', '-q', '-m', 'first');
    writeFileSync(join(root, '.agents', 'team.yaml'), teamFile(name, entity, root, home));
    const id = teamIdOf(root);
    upsertTeam(home, id, { project: name, entity, session: name, root, lobby: join(home, '.config', 'team', 'lobby'), lifecycle: 'running', roster: [] });
    updateState(join(root, '.agents'), (state) => {
      state.sessions[name] = { ...emptySession(), seats: { lead: { stage: 'ready', pane: `${name}-pane`, workspace: `${name}-ws` } } };
    });
    return { name, root, id };
  };
  const alpha = addTeam('alpha', 'floor');
  const beta = addTeam('beta', 'floor');
  const gamma = addTeam('gamma', 'other');
  const keyPair = newClientKeyPair();
  const keyDir = clientKeyDir(home, 'grok-bot');
  const written = writeClientKeyFiles(keyDir, keyPair);
  if (!written.ok) throw new Error(written.why);
  // Signing a grant needs the owner key, which this call creates.
  keyOf(home);
  return { base, home, alpha, beta, gamma, keyPair, keyDir, keyPath: written.keyPath };
}
type World = ReturnType<typeof world>;

function grant(w: World, team: Team, ops: string[] = ['events']): { path: string; id: string } {
  const made = writeClientBundleGrant(w.home, {
    clientId: 'grok-bot',
    entity: 'floor',
    publicKey: w.keyPair.publicKey,
    keyId: w.keyPair.keyId,
    keyDir: w.keyDir,
    bundle: 'observer',
    ops,
    up: { project: team.name, teamId: team.id, root: team.root, fingerprints: { sections: {}, seats: {} } },
  }, { key: keyOf(w.home) });
  if (!made.ok) throw new Error(made.why);
  return { path: made.path, id: made.grant.grantId };
}

let counter = 0;

/** One real signed event in a team's log, at the head of the sequence. */
function log(w: World, team: Team, input: Partial<EventAppendInput> & { kind: EventAppendInput['kind'] }): EventPayload {
  counter += 1;
  const appended = appendEvent(team.name, team.root, w.home, {
    ts: new Date().toISOString(),
    session: team.name,
    record_id: `rec-${String(counter)}`,
    ...input,
  });
  if (!appended.ok) throw new Error(appended.reason);
  return appended.record.payload;
}

type Line = { seq: number; at: string; entity: string | null; team: string | null; seat: string | null; kind: string; ref: string | null; patch?: Record<string, unknown> };

function capture(w: World, cwd: string = w.base, caller: Caller = { kind: 'owner' }): { io: Io; lines: () => Line[]; raw: () => string; err: () => string } {
  let out = '';
  let err = '';
  const io: Io = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    cwd,
    env: {},
    stdinIsTTY: false,
    caller,
  };
  return { io, raw: () => out, err: () => err, lines: () => out.split('\n').filter((row) => row.startsWith('{"seq"')).map((row) => JSON.parse(row) as Line) };
}

const changes = (lines: readonly Line[]): Line[] => lines.filter((line) => line.kind !== 'heartbeat');

/** One read of the feed that prints and exits. */
async function once(w: World, args: string[], over: Partial<EventsSources> = {}, cwd?: string) {
  const c = capture(w, cwd);
  const code = await runEvents(['--json', ...args], c.io, { home: w.home, now: () => new Date(), ...over });
  return { code, lines: c.lines(), err: c.err(), raw: c.raw() };
}

/** A follower running in this process until `stop()`. */
function follow(w: World, args: string[], over: Partial<EventsSources> = {}, cwd?: string) {
  const c = capture(w, cwd);
  let end: () => void = () => undefined;
  const stopped = new Promise<void>((done) => { end = done; });
  const running = runEvents(['--json', '--follow', ...args], c.io, { home: w.home, now: () => new Date(), stopped, heartbeatMs: 60_000, ...over });
  return {
    lines: c.lines,
    raw: c.raw,
    err: c.err,
    running,
    stop: async () => { end(); return running; },
    until: async (check: (lines: Line[]) => boolean, ms = 4_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (check(c.lines())) return true;
        await Bun.sleep(5);
      }
      return check(c.lines());
    },
  };
}

/** Lets the first read of a follower take its place before a change is made. */
async function started(f: ReturnType<typeof follow>): Promise<void> {
  expect(await f.until((lines) => lines.some((line) => line.kind === 'heartbeat'))).toBe(true);
}

describe('the envelope', () => {
  test('a patch admits only its own keys, in shapes no sentence fits', () => {
    expect(cleanPatch({ state: 'read', body: 'hello', from: 'lead', reason: 'a reason in words', extra: 'x' })).toEqual({ state: 'read', from: 'lead' });
    expect(cleanPatch({ state: 'has space', model: 'one two' })).toBeUndefined();
    expect(cleanPatch({ oldest: 5, newest: 1.5, state: 7 })).toEqual({ oldest: 5 });
  });

  test('a bus record gives a line with none of its free-text fields', () => {
    const payload = {
      v: 1, seq: 9, ts: '2026-11-23T10:00:00.000Z', kind: 'seat.blocked', session: 's', record_id: 'r1', seat: 'worker',
      subject: 'worker', reason: SECRET_BODY, prompt: 'permission', config_new: SECRET_BODY,
    } as unknown as EventPayload;
    const text = JSON.stringify(draftsOfBusRecord(payload, { id: 'abc', name: 'alpha' }));
    expect(text).toContain('blocked');
    expect(text).not.toContain(SECRET_BODY);
  });

  test('a seat at a prompt is one seat line and one approval line', () => {
    const payload = { v: 1, seq: 3, ts: '2026-11-23T10:00:00.000Z', kind: 'seat.at-prompt', session: 's', record_id: 'r2', seat: 'worker', prompt: 'permission' } as unknown as EventPayload;
    const drafts = draftsOfBusRecord(payload, { id: 'abc', name: 'alpha' });
    expect(drafts.map((one) => one.kind)).toEqual(['seat', 'approval']);
    expect(drafts[1]!.patch).toEqual({ state: 'waiting', prompt: 'permission' });
    expect(drafts[1]!.ref).toBe('prompt:worker');
  });

  test('walk steps and refusals are the bus\'s business and make no line', () => {
    for (const kind of ['leg.tried', 'wake.retried', 'webhook.posted', 'record.invalid', 'team.event-log-dropped']) {
      const payload = { v: 1, seq: 4, ts: '2026-11-23T10:00:00.000Z', kind, session: 's', record_id: 'r3', seat: 'worker' } as unknown as EventPayload;
      expect(draftsOfBusRecord(payload, { id: 'abc', name: 'alpha' })).toEqual([]);
    }
  });

  test('a mail path is read from its name; markers and archives mean nothing', () => {
    const id = '12345678-1111-4111-8111-111111111111';
    expect(mailChangeOf(`s/lead/${id}`)).toEqual({ session: 's', seat: 'lead', id, what: 'new' });
    expect(mailChangeOf(`s/lead/${id}.read.json`)?.what).toBe('read');
    expect(mailChangeOf(`s/lead/${id}.ack.json`)?.what).toBe('ack');
    expect(mailChangeOf(`s/lead/archive/2026-11/${id}.read.json`)).toBeNull();
    expect(mailChangeOf('s/lead/listener')).toBeNull();
    expect(mailChangeOf(`s/lead/work-${id}`)).toBeNull();
    expect(mailChangeOf(`s/lead/${id}.tmp`)).toBeNull();
  });
});

describe('order and the cursor', () => {
  test('changes from two teams arrive in one strictly increasing sequence', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    for (let i = 0; i < 6; i += 1) log(w, i % 2 === 0 ? w.alpha : w.beta, { kind: 'seat.idle', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 6)).toBe(true);
    await f.stop();
    const got = changes(f.lines());
    expect(new Set(got.map((line) => line.team))).toEqual(new Set(['alpha', 'beta']));
    for (let i = 1; i < got.length; i += 1) expect(got[i]!.seq).toBe(got[i - 1]!.seq + 1);
    expect(got[0]).toMatchObject({ entity: 'floor', seat: 'lead', kind: 'seat', ref: 'seat:lead', patch: { state: 'idle' } });
  });

  test('--since resumes after a seq, across a follower that went away', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.beta, { kind: 'seat.done', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 2)).toBe(true);
    await f.stop();
    const last = changes(f.lines())[1]!.seq;
    // Nobody follows while these happen.
    log(w, w.alpha, { kind: 'seat.working', seat: 'lead' });
    log(w, w.beta, { kind: 'seat.blocked', seat: 'lead' });
    const back = await once(w, ['--entity', 'floor', '--since', String(last)]);
    expect(back.code).toBe(0);
    const got = changes(back.lines);
    expect(got.map((line) => line.patch?.state)).toEqual(['working', 'blocked']);
    expect(got[0]!.seq).toBe(last + 1);
    // The same cursor again is the same answer, and the newest cursor has nothing to add.
    expect(changes((await once(w, ['--entity', 'floor', '--since', String(last)])).lines).map((line) => line.seq)).toEqual(got.map((line) => line.seq));
    expect(changes((await once(w, ['--entity', 'floor', '--since', String(got[1]!.seq)])).lines)).toEqual([]);
  });

  test('a follower that starts with no cursor replays no history', async () => {
    const w = world();
    await once(w, ['--entity', 'floor']);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).some((line) => line.patch?.state === 'done'))).toBe(true);
    await f.stop();
    expect(changes(f.lines()).map((line) => line.patch?.state)).toEqual(['done']);
  });

  test('two followers give one change one seq', async () => {
    const w = world();
    // Both in one process here; a short heartbeat is what a missed notification falls back on.
    const a = follow(w, ['--entity', 'floor'], { heartbeatMs: 100 });
    const b = follow(w, ['--entity', 'floor'], { heartbeatMs: 100 });
    await started(a);
    await started(b);
    for (let i = 0; i < 5; i += 1) log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(await a.until((lines) => changes(lines).length >= 5)).toBe(true);
    expect(await b.until((lines) => changes(lines).length >= 5)).toBe(true);
    await a.stop();
    await b.stop();
    expect(changes(a.lines()).map((line) => line.seq)).toEqual(changes(b.lines()).map((line) => line.seq));
    expect(changes(a.lines())).toHaveLength(5);
  });

  test('a follower that stops and comes back sees each change once, with the log rotated between', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 1)).toBe(true);
    await f.stop();
    const last = changes(f.lines())[0]!.seq;
    const path = eventLogPath('alpha', w.alpha.root, w.home);
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    // Rotation: the live segment moves aside and a new one starts.
    renameSync(path, `${path}.1`);
    log(w, w.alpha, { kind: 'seat.working', seat: 'lead' });
    const back = await once(w, ['--entity', 'floor', '--since', String(last)]);
    expect(changes(back.lines).map((line) => line.patch?.state)).toEqual(['done', 'working']);
  });
});

describe('resync', () => {
  test('a cursor older than the retained log gets resync, then the stream goes on', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor'], { kept: 3 });
    await started(f);
    const first = () => changes(f.lines())[0]?.seq ?? 0;
    for (let i = 0; i < 8; i += 1) {
      log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
      expect(await f.until((lines) => changes(lines).length === i + 1)).toBe(true);
    }
    await f.stop();
    const old = first();
    const again = follow(w, ['--entity', 'floor', '--since', String(old)], { kept: 3 });
    expect(await again.until((lines) => lines.some((line) => line.kind === 'resync'))).toBe(true);
    const resync = again.lines().find((line) => line.kind === 'resync')!;
    expect(resync.patch).toMatchObject({ reason: 'cursor-too-old' });
    expect(resync.seq).toBeGreaterThan(old);
    log(w, w.beta, { kind: 'seat.done', seat: 'lead' });
    expect(await again.until((lines) => lines.some((line) => line.patch?.state === 'done'))).toBe(true);
    await again.stop();
    const after = again.lines().find((line) => line.patch?.state === 'done')!;
    expect(after.seq).toBeGreaterThan(resync.seq);
  });

  test('a cursor from a journal that is gone is never read as a position in the new one', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 1)).toBe(true);
    await f.stop();
    const old = changes(f.lines())[0]!.seq;
    rmSync(dirname(feedPaths(w.home, 'floor').journal), { recursive: true, force: true });
    await Bun.sleep(2);
    const back = await once(w, ['--entity', 'floor', '--since', String(old)]);
    expect(back.lines.some((line) => line.kind === 'resync')).toBe(true);
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    const next = await once(w, ['--entity', 'floor', '--since', String(back.lines[0]!.seq)]);
    const fresh = changes(next.lines).filter((line) => line.kind !== 'resync');
    expect(fresh[0]!.seq).toBeGreaterThan(old);
  });

  test('a cursor from the future is refused the same way', async () => {
    const w = world();
    await once(w, ['--entity', 'floor']);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    const read = await once(w, ['--entity', 'floor', '--since', '9007199254740000']);
    expect(read.lines.some((line) => line.kind === 'resync')).toBe(true);
  });
});

describe('heartbeat', () => {
  test('carries the current seq while nothing changes', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor'], { heartbeatMs: 25 });
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 1)).toBe(true);
    const seq = changes(f.lines())[0]!.seq;
    expect(await f.until((lines) => lines.filter((line) => line.kind === 'heartbeat' && line.seq === seq).length >= 3)).toBe(true);
    await f.stop();
  });

  test('its pass picks up a change whose notification never came', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor'], { heartbeatMs: 40 });
    await started(f);
    await f.stop();
    // A feed with no notifications at all: only its heartbeat pass can find the change.
    const got: string[] = [];
    const feed = new ChangeFeed({ home: w.home, entity: 'floor', onLines: (lines) => { for (const line of lines) got.push(String(line.patch?.state)); } });
    feed.open();
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(got).toEqual([]);
    feed.sweep();
    feed.close();
    expect(got).toEqual(['idle']);
  });
});

describe('filters', () => {
  test('--kind and --team keep only what they name, and the seq stays the feed\'s', async () => {
    const w = world();
    await once(w, ['--entity', 'floor']);
    const before = (await once(w, ['--entity', 'floor'])).lines[0]!.seq;
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.beta, { kind: 'seat.done', seat: 'lead' });
    log(w, w.beta, { kind: 'message.arrived', record_id: '12345678-1111-4111-8111-111111111111', to: 'lead', from: 'worker' });
    log(w, w.alpha, { kind: 'seat.at-prompt', seat: 'lead', prompt: 'permission' });
    const all = changes((await once(w, ['--entity', 'floor', '--since', String(before)])).lines);
    expect(all).toHaveLength(5);
    const onlyBeta = changes((await once(w, ['--entity', 'floor', '--since', String(before), '--team', 'beta'])).lines);
    expect(onlyBeta.map((line) => line.kind)).toEqual(['seat', 'message']);
    const messages = changes((await once(w, ['--entity', 'floor', '--since', String(before), '--kind', 'message'])).lines);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ team: 'beta', seat: 'lead', ref: '12345678-1111-4111-8111-111111111111', patch: { state: 'new', from: 'worker', to: 'lead' } });
    const approvals = changes((await once(w, ['--entity', 'floor', '--since', String(before), '--kind', 'approval', '--team', 'alpha'])).lines);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ kind: 'approval', ref: 'prompt:lead', patch: { state: 'waiting', prompt: 'permission' } });
    const both = changes((await once(w, ['--entity', 'floor', '--since', String(before), '--kind', 'seat,approval'])).lines);
    expect(both).toHaveLength(4);
  });

  test('an unknown kind and a bad cursor are usage errors', async () => {
    const w = world();
    expect((await once(w, ['--entity', 'floor', '--kind', 'nope'])).code).toBe(2);
    expect((await once(w, ['--entity', 'floor', '--since', 'abc'])).code).toBe(2);
    expect((await once(w, ['--entity', 'floor', '--heartbeat', '0'])).code).toBe(2);
    const c = capture(w);
    expect(await runEvents(['--entity', 'floor'], c.io, { home: w.home, now: () => new Date() })).toBe(2);
  });
});

describe('message state from the mailbox', () => {
  const id = '12345678-2222-4222-8222-222222222222';

  function drop(w: World, team: Team): string {
    const folder = join(team.root, '.agents', 'send-drops', team.name, 'lead');
    mkdirSync(folder, { recursive: true });
    return folder;
  }

  function receipt(w: World, team: Team, folder: string, name: string, status: 'read' | 'replied', readBy?: string): void {
    const signed = signReceiptPayload({
      kind: 'receipt', status, id, to: 'lead', root: team.root, session: team.name, at: new Date().toISOString(),
      ...(readBy === undefined ? {} : { read_by: readBy }),
    }, w.home);
    const tmp = join(folder, `.${name}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(signed, null, 2)}\n`);
    renameSync(tmp, join(folder, name));
  }

  test('a new record, its read and its ack each make one line, and the body stays out', async () => {
    const w = world();
    messageKeyOf(w.home);
    const folder = drop(w, w.alpha);
    const f = follow(w, ['--entity', 'floor', '--kind', 'message']);
    await started(f);
    writeFileSync(join(folder, id), JSON.stringify({ body: SECRET_BODY }));
    expect(await f.until((lines) => changes(lines).some((line) => line.patch?.state === 'new'))).toBe(true);
    receipt(w, w.alpha, folder, `${id}.read.json`, 'read');
    expect(await f.until((lines) => changes(lines).some((line) => line.patch?.state === 'read'))).toBe(true);
    receipt(w, w.alpha, folder, `${id}.ack.json`, 'read', 'ack');
    expect(await f.until((lines) => changes(lines).some((line) => line.patch?.state === 'acked'))).toBe(true);
    // The bus's later sighting of the same read is the same change.
    log(w, w.alpha, { kind: 'message.read', record_id: `${id}:read`, to: 'lead' });
    await Bun.sleep(60);
    await f.stop();
    const got = changes(f.lines());
    expect(got.map((line) => line.patch?.state)).toEqual(['new', 'read', 'acked']);
    expect(got.every((line) => line.ref === id && line.seat === 'lead')).toBe(true);
    expect(f.raw()).not.toContain(SECRET_BODY);
    expect(readFileSync(feedPaths(w.home, 'floor').journal, 'utf8')).not.toContain(SECRET_BODY);
  });

  test('a record in a tree or seat folder that appears after the watch began still makes a line', async () => {
    const w = world();
    messageKeyOf(w.home);
    const f = follow(w, ['--entity', 'floor', '--kind', 'message']);
    await started(f);
    // No mail tree existed: the folder and the record land together.
    const folder = drop(w, w.alpha);
    writeFileSync(join(folder, id), JSON.stringify({ body: SECRET_BODY }));
    expect(await f.until((lines) => changes(lines).some((line) => line.ref === id))).toBe(true);
    const second = '12345678-3333-4333-8333-333333333333';
    const other = join(w.alpha.root, '.agents', 'send-drops', 'alpha', 'newseat');
    mkdirSync(other);
    writeFileSync(join(other, second), JSON.stringify({ body: SECRET_BODY }));
    expect(await f.until((lines) => changes(lines).some((line) => line.ref === second && line.seat === 'newseat'))).toBe(true);
    await f.stop();
  });

  test('records already in a folder when the watch begins are history, not news', async () => {
    const w = world();
    messageKeyOf(w.home);
    const folder = drop(w, w.alpha);
    writeFileSync(join(folder, id), JSON.stringify({ body: SECRET_BODY }));
    await Bun.sleep(30);
    const f = follow(w, ['--entity', 'floor', '--kind', 'message'], { heartbeatMs: 40 });
    await started(f);
    await Bun.sleep(200);
    await f.stop();
    expect(changes(f.lines()).filter((line) => line.ref === id && line.patch?.state === 'new').length).toBeLessThanOrEqual(1);
  });

  test('a receipt that does not verify makes no line', async () => {
    const w = world();
    messageKeyOf(w.home);
    const folder = drop(w, w.alpha);
    const f = follow(w, ['--entity', 'floor', '--kind', 'message']);
    await started(f);
    writeFileSync(join(folder, `${id}.read.json`), JSON.stringify({ forged: true }));
    await Bun.sleep(80);
    await f.stop();
    expect(changes(f.lines())).toEqual([]);
  });
});

describe('seat facts', () => {
  test('a launch fact and a declared model change are seat lines', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor', '--team', 'alpha']);
    await started(f);
    updateState(join(w.alpha.root, '.agents'), (state) => {
      state.sessions.alpha!.seats.lead!.pane = 'moved-pane';
    });
    expect(await f.until((lines) => changes(lines).some((line) => line.patch?.field === 'launch'))).toBe(true);
    expect(changes(f.lines())[0]).toMatchObject({ team: 'alpha', seat: 'lead', patch: { field: 'launch', stage: 'ready', pane: 'moved-pane' } });
    await f.stop();
  });

  test('a usage reading moves one hint with no figures in it', async () => {
    const w = world();
    writeFileSync(machineAccountsPath(w.home), 'accounts:\n  floor: [floor-claude]\n  other: [other-claude]\n');
    mkdirSync(join(w.home, '.config', 'team', 'usage'), { recursive: true });
    const readings = join(w.home, '.config', 'team', 'usage', 'readings.json');
    const write = (account: string, left: number) => writeFileSync(readings, JSON.stringify([{ account, window: WINDOWS[0], left, used: 100 - left, observedAt: Date.now(), resetsAt: null }]));
    write('floor-claude', 70);
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    write('floor-claude', 61);
    expect(await f.until((lines) => changes(lines).some((line) => line.ref === 'usage'))).toBe(true);
    const line = changes(f.lines()).find((one) => one.ref === 'usage')!;
    expect(line).toMatchObject({ team: null, seat: null, kind: 'seat', patch: { field: 'usage' } });
    expect(JSON.stringify(line.patch)).not.toContain('61');
    // Another entity's account moving says nothing here.
    write('other-claude', 12);
    await Bun.sleep(80);
    await f.stop();
    expect(changes(f.lines()).filter((one) => one.ref === 'usage').length).toBeLessThanOrEqual(2);
  });
});

describe('access, per line', () => {
  test('another entity\'s changes never appear', async () => {
    const w = world();
    const f = follow(w, ['--entity', 'floor']);
    await started(f);
    log(w, w.gamma, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length >= 1)).toBe(true);
    await Bun.sleep(60);
    await f.stop();
    expect(changes(f.lines()).map((line) => line.team)).toEqual(['alpha']);
    expect(f.raw()).not.toContain('gamma');
  });

  test('a seat reads its own team and no other; a caller placed nowhere reads nothing', async () => {
    const w = world();
    await once(w, ['--entity', 'floor']);
    const position = (await once(w, ['--entity', 'floor'])).lines[0]!.seq;
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.beta, { kind: 'seat.done', seat: 'lead' });
    await once(w, ['--entity', 'floor']);
    const asSeat = capture(w, w.alpha.root, { kind: 'seat', name: 'lead', pane: 'alpha-pane', session: 'alpha' });
    expect(await runEvents(['--json', '--since', String(position)], asSeat.io, { home: w.home, now: () => new Date() })).toBe(0);
    expect(changes(asSeat.lines()).map((line) => line.team)).toEqual(['alpha']);
    const widened = capture(w, w.alpha.root, { kind: 'seat', name: 'lead', pane: 'alpha-pane', session: 'alpha' });
    expect(await runEvents(['--json', '--entity', 'floor'], widened.io, { home: w.home, now: () => new Date() })).toBe(1);
    const naming = capture(w, w.alpha.root, { kind: 'seat', name: 'lead', pane: 'alpha-pane', session: 'alpha' });
    expect(await runEvents(['--json', '--team', 'beta'], naming.io, { home: w.home, now: () => new Date() })).toBe(1);
    const nobody = capture(w, w.alpha.root, { kind: 'owner-no-tty' });
    expect(await runEvents(['--json'], nobody.io, { home: w.home, now: () => new Date() })).toBe(1);
    expect(nobody.lines()).toEqual([]);
  });

  test('a client sees the teams its events grants name, and nothing else', async () => {
    const w = world();
    const held = grant(w, w.alpha);
    const f = follow(w, ['--client', held.path, '--key', w.keyPath], {}, w.alpha.root);
    await started(f);
    log(w, w.beta, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.gamma, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length >= 1)).toBe(true);
    await Bun.sleep(60);
    await f.stop();
    expect(changes(f.lines()).map((line) => line.team)).toEqual(['alpha']);
    expect(f.raw()).not.toContain('beta');
    expect(f.raw()).not.toContain('gamma');
  });

  test('one stream covers each team a client holds an events grant for', async () => {
    const w = world();
    const held = grant(w, w.alpha);
    grant(w, w.beta);
    const f = follow(w, ['--client', held.path, '--key', w.keyPath], {}, w.alpha.root);
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    log(w, w.beta, { kind: 'seat.done', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 2)).toBe(true);
    await f.stop();
    expect(new Set(changes(f.lines()).map((line) => line.team))).toEqual(new Set(['alpha', 'beta']));
  });

  test('a grant without events, or naming a team it does not cover, is refused', async () => {
    const w = world();
    const plain = grant(w, w.alpha, ['status']);
    const refused = await once(w, ['--client', plain.path, '--key', w.keyPath], {}, w.alpha.root);
    expect(refused.code).toBe(1);
    expect(refused.raw).toContain('events');
    const held = grant(w, w.alpha);
    const other = await once(w, ['--client', held.path, '--key', w.keyPath, '--team', 'beta'], {}, w.alpha.root);
    expect(other.code).toBe(1);
    expect(other.raw).not.toContain('"kind":"seat"');
  });

  test('a revoked grant ends the stream with exit 1', async () => {
    const w = world();
    const held = grant(w, w.alpha);
    const f = follow(w, ['--client', held.path, '--key', w.keyPath], { heartbeatMs: 30 }, w.alpha.root);
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 1)).toBe(true);
    const revoked = appendClientRevocation(w.home, held.id, { key: keyOf(w.home) });
    expect(revoked.ok).toBe(true);
    await Bun.sleep(1_100);
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    expect(await Promise.race([f.running, Bun.sleep(3_000).then(() => 'still running')])).toBe(1);
    expect(changes(f.lines()).map((line) => line.patch?.state)).toEqual(['idle']);
  });

  test('losing one of two grants stops that team\'s lines and keeps the other\'s', async () => {
    const w = world();
    const first = grant(w, w.alpha);
    grant(w, w.beta);
    const f = follow(w, ['--client', first.path, '--key', w.keyPath], {}, w.alpha.root);
    await started(f);
    log(w, w.alpha, { kind: 'seat.idle', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).length === 1)).toBe(true);
    expect(appendClientRevocation(w.home, first.id, { key: keyOf(w.home) }).ok).toBe(true);
    await Bun.sleep(1_100);
    log(w, w.alpha, { kind: 'seat.done', seat: 'lead' });
    log(w, w.beta, { kind: 'seat.working', seat: 'lead' });
    expect(await f.until((lines) => changes(lines).some((line) => line.team === 'beta'))).toBe(true);
    await f.stop();
    expect(changes(f.lines()).map((line) => `${String(line.team)}:${String(line.patch?.state)}`)).toEqual(['alpha:idle', 'beta:working']);
  });

  test('a stream that named a team ends when its grant for that team goes', async () => {
    const w = world();
    const first = grant(w, w.alpha);
    grant(w, w.beta);
    const f = follow(w, ['--client', first.path, '--key', w.keyPath, '--team', 'alpha'], { heartbeatMs: 30 }, w.alpha.root);
    await started(f);
    expect(appendClientRevocation(w.home, first.id, { key: keyOf(w.home) }).ok).toBe(true);
    expect(await Promise.race([f.running, Bun.sleep(3_000).then(() => 'still running')])).toBe(1);
  });

  test('a request naming no team stays the owner\'s', () => {
    const scope = { entityWide: false, teams: new Set(['t1']) };
    expect(lineVisible({ kind: 'approval', tid: null, team: null }, scope)).toBe(false);
    expect(lineVisible({ kind: 'approval', tid: null, team: null }, { entityWide: true, teams: new Set() })).toBe(true);
    expect(lineVisible({ kind: 'seat', tid: null, team: null }, scope)).toBe(true);
    expect(lineVisible({ kind: 'seat', tid: 't2', team: 'other' }, scope)).toBe(false);
    expect(lineVisible({ kind: 'seat', tid: 't1', team: 'mine' }, scope)).toBe(true);
  });
});

describe('the grant right', () => {
  test('events is in no default list, so an ordinary grant does not change', () => {
    expect(OBSERVER_DEFAULT_OPS).not.toContain('events');
    expect(MANAGER_DEFAULT_OPS).not.toContain('events');
    expect(DEVELOPER_DEFAULT_OPS).not.toContain('events');
    expect(canonicalBundleOps(['events'], 'observer')).toEqual(['events']);
    expect(canonicalBundleOps(['status', 'events'], 'observer')).toEqual(['status', 'events']);
  });

  test('a policy that writes a bundle out decides events too', () => {
    const w = world();
    const request = {
      clientId: 'grok-bot', entity: 'floor', publicKey: w.keyPair.publicKey, keyId: w.keyPair.keyId, keyDir: w.keyDir,
      bundle: 'observer' as const, ops: ['events'],
      up: { project: 'alpha', teamId: w.alpha.id, root: w.alpha.root, fingerprints: { sections: {}, seats: {} } },
    };
    const closed = parseBundlePolicy('observer=status');
    if (!closed.ok) throw new Error(closed.why);
    expect(planClientBundleGrant(w.home, { ...request, specs: bundleSpecsFrom(closed.specs) }).ok).toBe(false);
    expect(planClientBundleGrant(w.home, { ...request, specs: bundleSpecsFrom({}) }).ok).toBe(true);
    const open = parseBundlePolicy('observer=status,events');
    if (!open.ok) throw new Error(open.why);
    expect(planClientBundleGrant(w.home, { ...request, specs: bundleSpecsFrom(open.specs) }).ok).toBe(true);
  });
});

describe('what it must not touch', () => {
  const importsOf = (path: string): string[] => [...readFileSync(path, 'utf8').matchAll(/from '(\.[^']+)'/g)].map((match) => match[1]!);

  test('the send path imports nothing of the feed', () => {
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file) || !existsSync(file)) return;
      seen.add(file);
      for (const name of importsOf(file)) walk(join(dirname(file), name));
    };
    walk(join(import.meta.dir, '..', 'src', 'commands', 'send.ts'));
    expect(seen.size).toBeGreaterThan(10);
    expect([...seen].filter((file) => file.includes('/src/events/'))).toEqual([]);
  });

  test('the owner helper imports neither the feed nor the grant vocabulary', () => {
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file) || !existsSync(file)) return;
      seen.add(file);
      for (const match of readFileSync(file, 'utf8').matchAll(/^import (?!type )[^;]*? from '(\.[^']+)'/gm)) walk(join(dirname(file), match[1]!));
    };
    for (const entry of ['owner-spend-main.ts', 'owner-state-install.ts']) walk(join(import.meta.dir, '..', 'src', 'client', entry));
    expect([...seen].filter((file) => file.includes('/src/events/') || file.endsWith('bundle-ops.ts') || file.endsWith('/records.ts'))).toEqual([]);
  });
});

