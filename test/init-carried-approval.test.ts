// `team init` on a machine whose owner seat is pinned from another machine: the creation is recorded
// as an owner-action request, carried to the signer machine and back like any other, and
// `team init --execute <id>` creates the team once. Every refusal is a scene and writes nothing.
// The signer is a fake credential store; homes and repositories are synthetic.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PINNED_TERMINAL_REASON, type Caller } from '../src/caller.ts';
import { approveOwnerAction, ownerActionHash, readOwnerActionRecord, type OwnerActionRecord } from '../src/client/owner-action.ts';
import type { OwnerAnswerFile, OwnerRequestFile } from '../src/client/owner-carry.ts';
import { judgeSpend, OWNER_SPEND_FORMAT } from '../src/client/owner-spend.ts';
import { actionArgsHash } from '../src/client/owner-request-record.ts';
import { exportOwnerSeat, pinOwnerSeat, readOwnerPin, type SignedOwnerSeatExport } from '../src/client/owner-pin.ts';
import { ownerSeatPinFile } from '../src/client/owner-pin-path.ts';
import { addOwnerSigner, registerOwnerSeat, signOwnerAnswer, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { actionApprovalsFolder, actionRequestsFolder, admitTeamCreate, approveTeamCreate, createTeamCreateRequest } from '../src/client/team-create.ts';
import { runApprovals } from '../src/commands/approvals.ts';
import { runInit } from '../src/commands/init.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { keyOf } from '../src/store/keys.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-11-14T10:00:00Z');
const LATER = (ms: number) => new Date(NOW.getTime() + ms);
const MINUTE = 60_000;
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const raw = (key: KeyObject) => {
  const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
  return `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
};

function fakeStore(): OwnerSeatKeyStore & { reasons: string[] } {
  const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
  const pins = new Map<string, string>();
  const reasons: string[] = [];
  return {
    name: 'fake-credential-store',
    reasons,
    available: () => true,
    create: (label) => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      keys.set(label, pair);
      return { ok: true, publicKey: raw(pair.publicKey) };
    },
    publicKey: (label) => (keys.has(label) ? { ok: true, publicKey: raw(keys.get(label)!.publicKey) } : { ok: false, why: 'no key' }),
    sign: (label, message, reason) => {
      reasons.push(reason);
      return keys.has(label) ? { ok: true, signature: cryptoSign('sha256', message, { key: keys.get(label)!.privateKey, dsaEncoding: 'der' }).toString('hex') } : { ok: false, why: 'no key' };
    },
    pinSet: (label, value) => (pins.has(label) ? { ok: false, why: 'exists' } : (pins.set(label, value), { ok: true })),
    pinGet: (label) => (pins.has(label) ? { ok: true, value: pins.get(label)! } : { ok: false, why: 'no pin' }),
  };
}

function tempBase(label: string): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `owner-carry-${label}-`)));
  made.push(base);
  return base;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Carry', GIT_AUTHOR_EMAIL: 'carry@example.invalid', GIT_COMMITTER_NAME: 'Carry', GIT_COMMITTER_EMAIL: 'carry@example.invalid' },
  });
}

/** The signer machine: one owner seat, one Secure Enclave signer `mac`, accepted by policy. */
function signerMachine(signers: string[] = ['mac']) {
  const home = join(tempBase('mac'), 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  keyOf(home);
  const store = fakeStore();
  const seat = registerOwnerSeat(home, { team: 'studio', signer: 'mac' }, store, NOW);
  if (!seat.ok) throw new Error(seat.why);
  for (const name of signers.slice(1)) {
    const added = addOwnerSigner(home, { signer: name, type: 'mac-keystore' }, store, NOW);
    if (!added.ok) throw new Error(added.why);
  }
  const wrote = writePolicySet(home, { level: 'entity', target: 'studio', name: 'owner-signers', value: ['mac'] }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
  return { home, store };
}

const TERMINAL: Caller = { kind: 'unplaced', reason: PINNED_TERMINAL_REASON, pinned: true };

/** A repository with one commit, or none, and no team. */
function repository(home: string, options: { commit?: boolean } = {}): string {
  const root = join(home, 'acme');
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  if (options.commit !== false) commit(root, 'first');
  return root;
}

function commit(root: string, text: string): void {
  writeFileSync(join(root, 'README.md'), `${text}\n`);
  git(root, 'add', 'README.md');
  git(root, 'commit', '-q', '-m', text);
}

function pinnedMachine(signed: SignedOwnerSeatExport, name: string, options: { commit?: boolean } = {}) {
  const home = tempBase(name);
  const root = repository(home, options);
  const pinned = pinOwnerSeat(home, signed, NOW, { name });
  if (!pinned.ok) throw new Error(pinned.why);
  return { home, root, machine: pinned.machine };
}

async function runs(home: string, root: string, argv: string[], at: Date, store?: OwnerSeatKeyStore) {
  const io = testIo(root, TERMINAL);
  const code = await runInit(argv, io, home, undefined, { loggedIn: () => null, now: () => at, ...(store ? { ownerSeatStore: store } : {}) });
  return { code, io, text: io.out + io.err };
}

/** The signer machine, and a pinned machine whose `team init --request` was recorded. */
async function scene(options: { commit?: boolean; words?: string[] } = {}) {
  const mac = signerMachine();
  const exported = exportOwnerSeat(mac.home, mac.store, NOW);
  if (!exported.ok) throw new Error(exported.why);
  const server = pinnedMachine(exported.signed, 'server', options);
  const asked = await runs(server.home, server.root, ['--request', ...(options.words ?? []), '--json'], NOW);
  expect(asked.code, asked.text).toBe(0);
  const doc = JSON.parse(asked.io.out) as { request_id: string; next?: string };
  expect(doc.request_id).toMatch(/^oa_[0-9a-f]{24}$/);
  return { mac, server, id: doc.request_id, next: doc.next, exported: exported.signed, files: tempBase('files') };
}
type Scene = Awaited<ReturnType<typeof scene>>;

async function carry(s: Scene, word: string): Promise<string> {
  const request = join(s.files, 'request.json');
  const out = testIo(s.server.root, TERMINAL);
  expect(await runApprovals(['export', s.id, '--out', request], out, { home: s.server.home, now: () => NOW }), out.err).toBe(0);
  const path = join(s.files, 'answer.json');
  const io = testIo(s.mac.home);
  expect(await runApprovals(['sign', '--from', request, '--out', path, '--answer', word], io, { home: s.mac.home, now: () => NOW, ownerSeatStore: s.mac.store }), io.err).toBe(0);
  return path;
}

async function answer(home: string, root: string, path: string, at: Date = NOW) {
  const io = testIo(root, TERMINAL);
  const code = await runApprovals(['answer', '--from', path], io, { home, now: () => at });
  return { code, text: io.out + io.err };
}

const execute = (s: Scene, at: Date = LATER(MINUTE), extra: string[] = []) => runs(s.server.home, s.server.root, ['--execute', s.id, ...extra], at);

/** Nothing of a team was written, and nothing was spent. */
function nothingWritten(s: { home: string; root: string }): void {
  expect(existsSync(join(s.root, '.agents'))).toBe(false);
  const ledger = join(s.home, '.config', 'team', 'owner-ledger');
  expect(existsSync(ledger) ? readdirSync(ledger) : []).toEqual([]);
}

describe('team init on a pinned machine, answered on the signer machine', () => {
  test('request, export, sign, answer, then --execute creates the team once', async () => {
    const s = await scene();
    expect(s.next).toContain(`team approvals export ${s.id}`);
    const record = readOwnerActionRecord(s.server.home, s.id) as OwnerActionRecord;
    const head = execFileSync('git', ['-C', s.server.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    expect(record.params).toMatchObject({ actions: ['team-create'], root: s.server.root, team: 'acme', head, machine: { id: s.server.machine.id, name: 'server' } });
    expect(Date.parse(record.params.window!.expires_at!) - Date.parse(record.params.window!.created)).toBe(15 * MINUTE);
    // Before the owner answers, nothing runs.
    const early = await execute(s);
    expect(early.code).toBe(1);
    expect(early.text).toContain('no owner-seat answer yet');
    nothingWritten(s.server);

    const path = await carry(s, 'oui');
    expect(s.mac.store.reasons.at(-1)).toMatch(/^Create a team — .* wants to create a team\. OK\? — Team acme on server · creates the team file$/);
    const answered = await answer(s.server.home, s.server.root, path);
    expect(answered.code, answered.text).toBe(0);
    expect(answered.text).toContain(`team init --execute ${s.id}`);
    expect(answered.text).not.toContain('--approval');

    const run = await execute(s);
    expect(run.code, run.text).toBe(0);
    expect(readFileSync(join(s.server.root, '.agents', 'team.yaml'), 'utf8')).toContain('project: acme');
    expect(readdirSync(join(s.server.home, '.config', 'team', 'owner-ledger'))).toEqual([`${s.id}.team-create`]);

    // Once: with the file gone, the same answer creates nothing again.
    rmSync(join(s.server.root, '.agents'), { recursive: true });
    const again = await execute(s, LATER(2 * MINUTE));
    expect(again.code).toBe(1);
    expect(again.text).toContain('single-use');
    expect(existsSync(join(s.server.root, '.agents'))).toBe(false);
    expect((await answer(s.server.home, s.server.root, path, LATER(2 * MINUTE))).code).toBe(1);
  });

  test('--then-up is carried the same way, and the answer names both commands', async () => {
    const s = await scene({ words: ['--then-up'] });
    const answered = await answer(s.server.home, s.server.root, await carry(s, 'oui'));
    expect(answered.code, answered.text).toBe(0);
    expect(answered.text).toContain(`team init --execute ${s.id}`);
    expect(answered.text).toContain(`team up --approval ${s.id}`);
    const run = await execute(s);
    expect(run.code, run.text).toBe(0);
  });

  test('`always` admits the one request and leaves no standing rule on either machine', async () => {
    const s = await scene();
    expect((await answer(s.server.home, s.server.root, await carry(s, 'always'))).code).toBe(0);
    for (const home of [s.mac.home, s.server.home]) expect(existsSync(actionApprovalsFolder(home)) ? readdirSync(actionApprovalsFolder(home)) : []).toEqual([]);
    expect((await execute(s)).code).toBe(0);
    rmSync(join(s.server.root, '.agents'), { recursive: true });
    expect((await execute(s, LATER(2 * MINUTE))).code).toBe(1);
    const next = await runs(s.server.home, s.server.root, ['--request', '--json'], LATER(3 * MINUTE));
    const id = (JSON.parse(next.io.out) as { request_id: string }).request_id;
    expect((await runs(s.server.home, s.server.root, ['--execute', id], LATER(3 * MINUTE))).code).toBe(1);
  });
});

describe('refusals write nothing', () => {
  test('a denied answer', async () => {
    const s = await scene();
    const answered = await answer(s.server.home, s.server.root, await carry(s, 'non'));
    expect(answered.text).toContain('denied');
    const run = await execute(s);
    expect(run.code).toBe(1);
    expect(run.text).toContain('denied');
    nothingWritten(s.server);
  });

  test('a changed HEAD', async () => {
    const s = await scene();
    expect((await answer(s.server.home, s.server.root, await carry(s, 'oui'))).code).toBe(0);
    commit(s.server.root, 'second');
    const run = await execute(s);
    expect(run.code).toBe(1);
    expect(run.text).toContain('HEAD');
    nothingWritten(s.server);
  });

  test('a first commit made after the request: a repository with no HEAD is bound to having none', async () => {
    const s = await scene({ commit: false });
    expect((readOwnerActionRecord(s.server.home, s.id) as OwnerActionRecord).params.head).toBeNull();
    const path = await carry(s, 'oui');
    expect((await answer(s.server.home, s.server.root, path)).code).toBe(0);
    commit(s.server.root, 'first');
    const run = await execute(s);
    expect(run.code).toBe(1);
    expect(run.text).toContain('HEAD');
    nothingWritten(s.server);
    // The owner helper of a shared machine judges the same.
    const record = readOwnerActionRecord(s.server.home, s.id) as OwnerActionRecord;
    const pin = readOwnerPin(s.server.home);
    if (pin.kind !== 'pinned') throw new Error('not pinned');
    const signed = (JSON.parse(readFileSync(path, 'utf8')) as OwnerAnswerFile).answer;
    const judged = (head: string | null) => judgeSpend({ format: OWNER_SPEND_FORMAT, record: { ...record, params: shared, params_sha256: ownerActionHash(shared) }, answer: resigned, ask: { action: 'team-create', root: shared.root, team: shared.team, head, args_sha256: actionArgsHash('team-create', []) } }, pin, 'agent', LATER(MINUTE));
    const shared = { ...record.params, account: 'agent' };
    const again = signOwnerAnswer(s.mac.home, { ...signed.owner_seat_answer, params_sha256: ownerActionHash(shared) }, 'mac', s.mac.store, 'test');
    if (!again.ok) throw new Error(again.why);
    const resigned = again.signed;
    expect(judged(null).ok).toBe(true);
    expect(judged('a'.repeat(40))).toMatchObject({ ok: false, why: expect.stringContaining('HEAD') });
  });

  test('another folder of the same machine', async () => {
    const s = await scene();
    expect((await answer(s.server.home, s.server.root, await carry(s, 'oui'))).code).toBe(0);
    const elsewhere = join(s.server.home, 'other', 'acme');
    mkdirSync(elsewhere, { recursive: true });
    execFileSync('git', ['clone', '-q', s.server.root, elsewhere], { stdio: 'ignore' });
    const run = await runs(s.server.home, elsewhere, ['--execute', s.id], LATER(MINUTE));
    expect(run.code).toBe(1);
    expect(run.text).toContain('not this repository');
    nothingWritten({ home: s.server.home, root: elsewhere });
  });

  test("another machine's answer, and its request copied here with it", async () => {
    const s = await scene();
    const path = await carry(s, 'oui');
    const other = pinnedMachine(s.exported, 'other');
    expect((await answer(other.home, other.root, path)).code).toBe(1);
    mkdirSync(actionRequestsFolder(other.home), { recursive: true });
    copyFileSync(join(actionRequestsFolder(s.server.home), `${s.id}.json`), join(actionRequestsFolder(other.home), `${s.id}.json`));
    expect((await answer(other.home, other.root, path)).code).toBe(1);
    writeFileSync(join(actionRequestsFolder(other.home), `${s.id}.seat-answer.json`), JSON.stringify((JSON.parse(readFileSync(path, 'utf8')) as OwnerAnswerFile).answer));
    const run = await runs(other.home, other.root, ['--execute', s.id], LATER(MINUTE));
    expect(run.code).toBe(1);
    expect(run.text).toContain('not this one');
    nothingWritten(other);
  });

  test('an expired window, when the answer is recorded and when it runs', async () => {
    const s = await scene();
    const path = await carry(s, 'oui');
    const late = await answer(s.server.home, s.server.root, path, LATER(16 * MINUTE));
    expect(late.code).toBe(1);
    expect(late.text).toContain('expired');
    expect((await answer(s.server.home, s.server.root, path)).code).toBe(0);
    const run = await execute(s, LATER(16 * MINUTE));
    expect(run.code).toBe(1);
    expect(run.text).toContain('expired');
    nothingWritten(s.server);
  });

  test('a signer that is not pinned: another owner seat, with the same names', async () => {
    const s = await scene();
    const stranger = signerMachine();
    const request = join(s.files, 'request.json');
    expect(await runApprovals(['export', s.id, '--out', request], testIo(s.server.root, TERMINAL), { home: s.server.home, now: () => NOW })).toBe(0);
    const path = join(s.files, 'stranger.json');
    expect(await runApprovals(['sign', '--from', request, '--out', path, '--answer', 'oui'], testIo(stranger.home), { home: stranger.home, now: () => NOW, ownerSeatStore: stranger.store })).toBe(0);
    expect((await answer(s.server.home, s.server.root, path)).code).toBe(1);
    // Dropped beside the request without the command, it still admits nothing.
    writeFileSync(join(actionRequestsFolder(s.server.home), `${s.id}.seat-answer.json`), JSON.stringify((JSON.parse(readFileSync(path, 'utf8')) as OwnerAnswerFile).answer));
    expect((await execute(s)).code).toBe(1);
    nothingWritten(s.server);
  });

  test('a pinned signer the owner-signers policy did not accept', async () => {
    const mac = signerMachine(['mac', 'spare']);
    const exported = exportOwnerSeat(mac.home, mac.store, NOW);
    if (!exported.ok) throw new Error(exported.why);
    expect(exported.signed.owner_seat_export.signers.map((one) => one.name)).toContain('spare');
    expect(exported.signed.owner_seat_export.accepted).toEqual(['mac']);
    const server = pinnedMachine(exported.signed, 'server');
    const asked = await runs(server.home, server.root, ['--request', '--json'], NOW);
    const id = (JSON.parse(asked.io.out) as { request_id: string }).request_id;
    const record = readOwnerActionRecord(server.home, id) as OwnerActionRecord;
    // The signer machine's policy widened after the pin; the pin still names `mac` alone.
    expect(writePolicySet(mac.home, { level: 'entity', target: 'studio', name: 'owner-signers', value: ['mac', 'spare'] }, { now: NOW }).ok).toBe(true);
    const signed = signOwnerAnswer(mac.home, { kind: 'owner-action', request_id: id, params_sha256: record.params_sha256, choice: 'once', team: 'studio', seat: 'owner', at: NOW.toISOString() }, 'spare', mac.store, 'test');
    if (!signed.ok) throw new Error(signed.why);
    writeFileSync(join(actionRequestsFolder(server.home), `${id}.seat-answer.json`), JSON.stringify(signed.signed));
    const run = await runs(server.home, server.root, ['--execute', id], LATER(MINUTE));
    expect(run.code).toBe(1);
    expect(run.text).toContain('spare');
    nothingWritten(server);
  });

  test('a rewritten request: the owner signs what it shows, and the machine that holds the real one refuses it', async () => {
    const s = await scene();
    const request = join(s.files, 'request.json');
    expect(await runApprovals(['export', s.id, '--out', request], testIo(s.server.root, TERMINAL), { home: s.server.home, now: () => NOW })).toBe(0);
    const file = JSON.parse(readFileSync(request, 'utf8')) as OwnerRequestFile;
    file.request.params.team = 'other';
    file.request.params_sha256 = ownerActionHash(file.request.params);
    const changed = join(s.files, 'changed.json');
    writeFileSync(changed, JSON.stringify(file));
    const path = join(s.files, 'changed-answer.json');
    expect(await runApprovals(['sign', '--from', changed, '--out', path, '--answer', 'oui'], testIo(s.mac.home), { home: s.mac.home, now: () => NOW, ownerSeatStore: s.mac.store })).toBe(0);
    expect((await answer(s.server.home, s.server.root, path)).code).toBe(1);
    expect((await execute(s)).code).toBe(1);
    nothingWritten(s.server);
  });

  test('--execute with another source for the team file: the owner signed the skeleton', async () => {
    const s = await scene();
    expect((await answer(s.server.home, s.server.root, await carry(s, 'oui'))).code).toBe(0);
    for (const extra of [['--restore'], ['--from-archive', s.files]]) {
      const run = await execute(s, LATER(MINUTE), extra);
      expect(run.code).toBe(1);
      expect(run.text).toContain('--restore');
      nothingWritten(s.server);
    }
    // The refusal spent nothing.
    expect((await execute(s)).code).toBe(0);
  });

  test('a local team request (tc_) is admitted by nothing on a pinned machine, even with an owner seat planted there', async () => {
    const s = await scene();
    const planted = signerMachine();
    const root = s.server.root;
    const local = createTeamCreateRequest(planted.home, root, null, NOW);
    if (!local.ok) throw new Error(local.why);
    const id = local.record.request_id;
    expect(approveTeamCreate(planted.home, id, 'oui', planted.store, NOW).ok).toBe(true);
    // The machine is pinned as well as holding a seat of its own.
    copyFileSync(ownerSeatPinFile(s.server.home), ownerSeatPinFile(planted.home));
    const admitted = admitTeamCreate(planted.home, id, root, planted.store, NOW);
    expect(admitted).toMatchObject({ ok: false, why: expect.stringContaining('pinned from another machine') });
    nothingWritten(s.server);
  });

  test('a pin that cannot be read records no request', async () => {
    const s = await scene();
    const before = readdirSync(actionRequestsFolder(s.server.home)).length;
    writeFileSync(ownerSeatPinFile(s.server.home), 'damaged');
    const run = await runs(s.server.home, s.server.root, ['--request'], NOW);
    expect(run.code).toBe(1);
    expect(run.text).not.toContain('no owner seat is registered');
    expect(readdirSync(actionRequestsFolder(s.server.home)).length).toBe(before);
  });
});

describe('machines that are not pinned are unchanged', () => {
  test('its own owner seat: a tc_ request, answered here, executed here', async () => {
    const mac = signerMachine();
    const root = repository(mac.home);
    const asked = await runs(mac.home, root, ['--request', '--json'], NOW, mac.store);
    expect(asked.code, asked.text).toBe(0);
    const doc = JSON.parse(asked.io.out) as { request_id: string; next?: string };
    expect(doc.request_id).toMatch(/^tc_/);
    expect(doc.next).toBeUndefined();
    expect((await runs(mac.home, root, ['--approve-as-owner-seat', doc.request_id, 'oui'], NOW, mac.store)).code).toBe(0);
    const run = await runs(mac.home, root, ['--execute', doc.request_id], LATER(MINUTE), mac.store);
    expect(run.code, run.text).toBe(0);
    expect(existsSync(join(root, '.agents', 'team.yaml'))).toBe(true);
  });

  test('its own owner seat: a bundled request for a repository with no HEAD still runs after the first commit', async () => {
    const mac = signerMachine();
    const root = repository(mac.home, { commit: false });
    const asked = await runs(mac.home, root, ['--request', '--then-up', '--json'], NOW, mac.store);
    const id = (JSON.parse(asked.io.out) as { request_id: string }).request_id;
    expect(approveOwnerAction(mac.home, id, 'oui', mac.store, NOW).ok).toBe(true);
    commit(root, 'first');
    const run = await runs(mac.home, root, ['--execute', id], LATER(MINUTE), mac.store);
    expect(run.code, run.text).toBe(0);
  });

  test('neither: today\'s refusal, and nothing recorded', async () => {
    const home = tempBase('bare');
    const root = repository(home);
    const run = await runs(home, root, ['--request'], NOW);
    expect(run.code).toBe(1);
    expect(run.text).toContain('no owner seat is registered, so no owner-seat approval is possible');
    expect(existsSync(actionRequestsFolder(home))).toBe(false);
  });
});
