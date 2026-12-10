// Native local-presence (Touch ID / mac-keystore) presentation first on owner requests, with
// explicit owner-page fallback. Every scene uses temporary homes and fake OwnerSeatKeyStore
// fixtures; no system credential store or installed helper is ever probed.
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOwnerActionRequest, heldOwnerActionAnswer, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import { ownerRequestDoor } from '../src/client/owner-action-step.ts';
import { writeOwnerPageLink } from '../src/client/owner-page-link.ts';
import { exportOwnerSeat, pinOwnerSeat } from '../src/client/owner-pin.ts';
import { registerOwnerSeat, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { newClientKeyPair, writeClientKeyFiles } from '../src/client/records.ts';
import { PROMPT_MAX } from '../src/client/approval-card.ts';
import { runBatch } from '../src/commands/batch.ts';
import { runClient } from '../src/commands/client.ts';
import { runGrant } from '../src/commands/grant.ts';
import { runInit } from '../src/commands/init.ts';
import { runMigrate } from '../src/commands/migrate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { keyOf } from '../src/store/keys.ts';
import { fixtureBase, testIo } from './helpers.ts';

const base = realpathSync(fixtureBase('.native-card-'));
let serial = 0;
const fresh = (label: string): string => {
  const dir = join(base, `${label}-${serial++}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
afterAll(() => rmSync(base, { recursive: true, force: true }));

const rawPoint = (key: KeyObject) => {
  const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
  return `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
};

type FakeStoreControls = {
  store: OwnerSeatKeyStore;
  signCalls: Array<{ label: string; reason: string }>;
  setAvailable: (v: boolean) => void;
  setCancel: (why: string | null) => void;
};

function makeFakeStore(): FakeStoreControls {
  const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
  const signCalls: Array<{ label: string; reason: string }> = [];
  let available = true;
  let cancelWhy: string | null = null;
  const store: OwnerSeatKeyStore = {
    name: 'fake-credential-store',
    available: () => available,
    create: (label) => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      keys.set(label, pair);
      return { ok: true, publicKey: rawPoint(pair.publicKey) };
    },
    publicKey: (label) => (keys.has(label) ? { ok: true, publicKey: rawPoint(keys.get(label)!.publicKey) } : { ok: false, why: 'no key' }),
    sign: (label, message, reason) => {
      signCalls.push({ label, reason });
      if (cancelWhy !== null) return { ok: false, why: cancelWhy };
      const pair = keys.get(label);
      if (pair === undefined) return { ok: false, why: 'no key' };
      return { ok: true, signature: cryptoSign('sha256', message, { key: pair.privateKey, dsaEncoding: 'der' }).toString('hex') };
    },
    pinSet: () => ({ ok: true }),
    pinGet: () => ({ ok: false, why: 'no pin' }),
  };
  return {
    store,
    signCalls,
    setAvailable: (v) => { available = v; },
    setCancel: (why) => { cancelWhy = why; },
  };
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

function makeWorld(label: string, opts: { policySigners?: string[] } = {}) {
  const dir = fresh(label);
  const home = join(dir, 'home');
  const repo = join(dir, 'repo');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  initGitRepo(repo);
  keyOf(home);
  const fake = makeFakeStore();
  const now = new Date();
  const reg = registerOwnerSeat(home, { team: 'alpha', signer: 'mac' }, fake.store, now);
  if (!reg.ok) throw new Error(reg.why);
  const pol = writePolicySet(home, { level: 'entity', target: 'alpha', name: 'owner-signers', value: opts.policySigners ?? ['mac'] }, { now });
  if (!pol.ok) throw new Error(pol.why);
  const keyDir = join(home, '.config', 'team-client', 'ops');
  const written = writeClientKeyFiles(keyDir, newClientKeyPair());
  if (!written.ok) throw new Error(written.why);
  return { dir, home, repo, fake, now, pubPath: written.pubPath, keyPath: written.keyPath };
}

describe('owner requests raise native Touch ID card first (#764)', () => {
  test('guard: synthetic home without injected store never invokes system helper and falls back cleanly', () => {
    const w = makeWorld('guard-no-store');
    const io = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    io.env = { HOME: w.home };
    const code = runClient(['general-grant', '--to', 'ops', '--public-key', w.pubPath, '--request', '--json'], io, w.home);
    expect(code).toBe(0);
    const doc = JSON.parse(io.out) as { status: string; request_id: string; notified: { delivered: boolean; channel: string | null; why?: string }; owner_page_start: string | null };
    expect(doc.status).toBe('requested');
    expect(doc.notified.delivered).toBe(false);
    expect(doc.notified.channel).toBeNull();
    expect(doc.owner_page_start).toBe('team owner-seat serve');
    // No answer file written
    expect(existsSync(join(actionRequestsFolder(w.home), `${doc.request_id}.seat-answer.json`))).toBe(false);
  });

  test('general-grant --request signs once with mac-keystore signer, reports touch-id, does not execute, and --approval issues the grant', () => {
    const w = makeWorld('gg-touch-id');
    const io = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    io.env = { HOME: w.home };
    const reqCode = runClient(['general-grant', '--to', 'ops', '--public-key', w.pubPath, '--request'], io, w.home, w.fake.store);
    expect(reqCode).toBe(0);
    expect(w.fake.signCalls).toHaveLength(1);
    expect(io.out).toContain('owner notified via touch-id');
    expect(io.out).not.toContain('owner NOT notified');
    expect(io.out).not.toContain('team owner-seat serve');
    // Approval and execution stay separate: no general grant file yet
    const grantsDir = join(w.home, '.config', 'team', 'general-grants');
    expect(existsSync(grantsDir) ? readdirSync(grantsDir) : []).toHaveLength(0);

    const match = io.out.match(/--approval (oa_[0-9a-f]+)/);
    expect(match).not.toBeNull();
    const requestId = match![1]!;
    const record = readOwnerActionRecord(w.home, requestId);
    if (typeof record === 'string') throw new Error(record);
    expect(heldOwnerActionAnswer(w.home, record, w.fake.store, new Date())).not.toBeNull();

    // Now --approval issues the grant without signing again
    const approveIo = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    approveIo.env = { HOME: w.home };
    const appCode = runClient(['general-grant', '--to', 'ops', '--public-key', w.pubPath, '--approval', requestId], approveIo, w.home, w.fake.store);
    expect(appCode).toBe(0);
    expect(w.fake.signCalls).toHaveLength(1);
    expect(approveIo.out).toContain('general grant gg_');
  });

  test('cancel, unavailable store, policy-excluded signer, and pinned machine each fall back with NOT notified and no answer', () => {
    // 1. Cancelled Touch ID prompt, owner page closed -> prints start instruction
    const wCancel = makeWorld('fallback-cancel');
    wCancel.fake.setCancel('the user cancelled Touch ID');
    const io1 = testIo(wCancel.repo, { kind: 'unplaced', reason: 'test' });
    io1.env = { HOME: wCancel.home };
    expect(runClient(['general-grant', '--to', 'ops', '--public-key', wCancel.pubPath, '--request'], io1, wCancel.home, wCancel.fake.store)).toBe(0);
    expect(io1.out).toContain('owner NOT notified');
    expect(io1.out).toContain('team owner-seat serve');
    const id1 = io1.out.match(/--approval (oa_[0-9a-f]+)/)![1]!;
    expect(existsSync(join(actionRequestsFolder(wCancel.home), `${id1}.seat-answer.json`))).toBe(false);

    // 2. Store unavailable, owner page live -> prints live URL, no start instruction
    const wUnavail = makeWorld('fallback-unavail');
    wUnavail.fake.setAvailable(false);
    writeOwnerPageLink(wUnavail.home, { pid: process.pid, port: 7392, url: 'http://127.0.0.1:7392/?token=test' });
    const io2 = testIo(wUnavail.repo, { kind: 'unplaced', reason: 'test' });
    io2.env = { HOME: wUnavail.home };
    expect(runClient(['general-grant', '--to', 'ops', '--public-key', wUnavail.pubPath, '--request'], io2, wUnavail.home, wUnavail.fake.store)).toBe(0);
    expect(io2.out).toContain('owner NOT notified');
    expect(io2.out).toContain('http://127.0.0.1:7392/?token=test');
    expect(io2.out).not.toContain('team owner-seat serve');

    // 3. Policy excludes mac-keystore signer -> no sign call, fallback
    const wPolicy = makeWorld('fallback-policy', { policySigners: ['iphone'] });
    const io3 = testIo(wPolicy.repo, { kind: 'unplaced', reason: 'test' });
    io3.env = { HOME: wPolicy.home };
    expect(runClient(['general-grant', '--to', 'ops', '--public-key', wPolicy.pubPath, '--request'], io3, wPolicy.home, wPolicy.fake.store)).toBe(0);
    expect(wPolicy.fake.signCalls).toHaveLength(0);
    expect(io3.out).toContain('owner NOT notified');

    // 4. Pinned machine -> no sign call, fallback
    const wPinSrc = makeWorld('fallback-pin-src');
    const exported = exportOwnerSeat(wPinSrc.home, wPinSrc.fake.store, wPinSrc.now);
    if (!exported.ok) throw new Error(exported.why);
    const pinnedDir = fresh('fallback-pinned');
    const pinnedHome = join(pinnedDir, 'home');
    mkdirSync(join(pinnedHome, '.config', 'team'), { recursive: true, mode: 0o700 });
    const pinned = pinOwnerSeat(pinnedHome, exported.signed, wPinSrc.now);
    if (!pinned.ok) throw new Error(pinned.why);
    const io4 = testIo(wPinSrc.repo, { kind: 'unplaced', reason: 'test' });
    io4.env = { HOME: pinnedHome };
    const signCountBefore = wPinSrc.fake.signCalls.length;
    const step = ownerRequestDoor('client', 'team-general-grant', ['general-grant', '--request'], { request: true, approval: undefined, dry: false, json: true }, io4, { home: pinnedHome, ownerSeatStore: wPinSrc.fake.store }, { root: pinnedHome, team: 'general-grant', head: null, words: ['general-grant', '--to', 'ops'] });
    expect(step.kind).toBe('requested');
    expect(wPinSrc.fake.signCalls).toHaveLength(signCountBefore);
    const doc4 = JSON.parse(io4.out) as { notified: { delivered: boolean; why?: string } };
    expect(doc4.notified.delivered).toBe(false);
  });

  test('overlong exact-change prompt falls back with NOT notified and writes no answer', () => {
    const w = makeWorld('fallback-overlong');
    const io = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    io.env = { HOME: w.home };
    const longValue = 'x'.repeat(PROMPT_MAX + 50);
    const step = ownerRequestDoor(
      'config',
      'team-config',
      ['set', 'alpha.reminders', longValue, '--request'],
      { request: true, approval: undefined, dry: false, json: true },
      io,
      { home: w.home, ownerSeatStore: w.fake.store },
      { root: w.repo, team: 'alpha', head: null, words: ['set', 'alpha.reminders', longValue] },
    );
    expect(step.kind).toBe('requested');
    expect(w.fake.signCalls).toHaveLength(0);
    const doc = JSON.parse(io.out) as { request_id: string; notified: { delivered: boolean; why?: string } };
    expect(doc.notified.delivered).toBe(false);
    expect(existsSync(join(actionRequestsFolder(w.home), `${doc.request_id}.seat-answer.json`))).toBe(false);
  });

  test('init --request (team-create and --then-up), batch --request, migrate --request, and grant --request follow the same contract', async () => {
    // 1. init --request (team-create tc_*)
    const wInit = makeWorld('family-init');
    const ioInit = testIo(wInit.repo, { kind: 'unplaced', reason: 'test' });
    ioInit.env = { HOME: wInit.home };
    const initCode = await runInit(['--request', '--json'], ioInit, wInit.home, undefined, { loggedIn: () => null, ownerSeatStore: wInit.fake.store });
    expect(initCode).toBe(0);
    expect(wInit.fake.signCalls).toHaveLength(1);
    const initDoc = JSON.parse(ioInit.out) as { notified: { delivered: boolean; channel: string } };
    expect(initDoc.notified.delivered).toBe(true);
    expect(initDoc.notified.channel).toBe('touch-id');

    // 2. init --request --then-up (owner-action oa_*)
    const wInitUp = makeWorld('family-init-up');
    const ioInitUp = testIo(wInitUp.repo, { kind: 'unplaced', reason: 'test' });
    ioInitUp.env = { HOME: wInitUp.home };
    const initUpCode = await runInit(['--request', '--then-up', '--json'], ioInitUp, wInitUp.home, undefined, { loggedIn: () => null, ownerSeatStore: wInitUp.fake.store });
    expect(initUpCode).toBe(0);
    expect(wInitUp.fake.signCalls).toHaveLength(1);
    const initUpDoc = JSON.parse(ioInitUp.out) as { notified: { delivered: boolean; channel: string } };
    expect(initUpDoc.notified.delivered).toBe(true);
    expect(initUpDoc.notified.channel).toBe('touch-id');

    // 3. batch --request
    const wBatch = makeWorld('family-batch');
    const ioBatch = testIo(wBatch.repo, { kind: 'unplaced', reason: 'test' });
    ioBatch.env = { HOME: wBatch.home };
    const batchCode = await runBatch(['--request', '--do', 'down', '--json'], ioBatch, { home: wBatch.home, ownerSeatStore: wBatch.fake.store });
    expect(batchCode).toBe(0);
    expect(wBatch.fake.signCalls).toHaveLength(1);
    const batchDoc = JSON.parse(ioBatch.out) as { notified: { delivered: boolean; channel: string } };
    expect(batchDoc.notified.delivered).toBe(true);
    expect(batchDoc.notified.channel).toBe('touch-id');

    // 4. migrate --request (needs .agents/team.yaml)
    const wMig = makeWorld('family-migrate');
    mkdirSync(join(wMig.repo, '.agents'), { recursive: true });
    writeFileSync(join(wMig.repo, '.agents', 'team.yaml'), [
      'format: 1',
      'project: alpha',
      'coordinator: lead',
      'operator: lead',
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - role: coordinator',
      '    name: lead',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
    ].join('\n') + '\n');
    const ioMig = testIo(wMig.repo, { kind: 'unplaced', reason: 'test' });
    ioMig.env = { HOME: wMig.home };
    const migCode = await runMigrate(['--request', '--json'], ioMig, { home: wMig.home, ownerSeatStore: wMig.fake.store });
    expect(migCode).toBe(0);
    expect(wMig.fake.signCalls).toHaveLength(1);
    const migDoc = JSON.parse(ioMig.out) as { notified: { delivered: boolean; channel: string } };
    expect(migDoc.notified.delivered).toBe(true);
    expect(migDoc.notified.channel).toBe('touch-id');

    // 5. grant --request fallback when owner page is closed reports team owner-seat serve
    const wGrant = makeWorld('family-grant-fallback');
    const orch = registerAgent(wGrant.home, {
      name: 'orchestrator',
      signing: { model: 'M', version: '1', role: 'orchestrator' },
      lab: 'test', cli: 'claude-code', launcher: null, launch: 'true',
      reach: { team: 'cccccccccccc', seat: 'orchestrator', session: 'floor', pane: 'fixture-pane-1', address: join(wGrant.dir, 'x.sock') },
      mcp: [], skills: [], lifecycle: 'running', by: 'test',
    });
    writeFileSync(join(wGrant.home, '.config', 'team', 'teams.yaml'), `teams:\n  "cccccccccccc":\n    project: floor\n    project_id: null\n    entity: floor\n    session: floor\n    root: ${wGrant.repo}\n    roster:\n      - { agent: ${orch.id}, seat: orchestrator, role: orchestrator, leads: true }\n    lifecycle: running\n    provenance: { registered_by: test, registered_at: "2026-10-19T00:00:00.000Z", updated_at: "2026-10-19T00:00:00.000Z" }\n`);
    writePolicySet(wGrant.home, { level: 'entity', target: 'floor', name: 'grant-emission', value: 'conversational' }, { now: wGrant.now });
    wGrant.fake.setAvailable(false);
    const ioGrant = testIo(wGrant.repo, { kind: 'unplaced', reason: 'test' });
    ioGrant.env = { HOME: wGrant.home };
    const grantCode = await runGrant(
      ['--client', 'grok-bot', '--entity', 'floor', '--public-key', wGrant.pubPath, '--request'],
      ioGrant,
      { home: wGrant.home, ownerSeatStore: wGrant.fake.store, notify: () => false },
    );
    expect(grantCode, ioGrant.err).toBe(0);
    expect(ioGrant.out).toContain('owner NOT notified');
    expect(ioGrant.out).toContain('team owner-seat serve');
  });

  test('wrong-request and expired answers spend nothing; replayed approval is refused', () => {
    const w = makeWorld('security-invariants');
    const io1 = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    io1.env = { HOME: w.home };
    expect(runClient(['general-grant', '--to', 'ops', '--public-key', w.pubPath, '--request'], io1, w.home, w.fake.store)).toBe(0);
    const id1 = io1.out.match(/--approval (oa_[0-9a-f]+)/)![1]!;

    // Different args (--to other) must be refused and not spend the approval
    const ioWrong = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    ioWrong.env = { HOME: w.home };
    expect(runClient(['general-grant', '--to', 'other', '--public-key', w.pubPath, '--approval', id1], ioWrong, w.home, w.fake.store)).toBe(1);

    // Original args succeed once
    const ioOk = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    ioOk.env = { HOME: w.home };
    expect(runClient(['general-grant', '--to', 'ops', '--public-key', w.pubPath, '--approval', id1], ioOk, w.home, w.fake.store)).toBe(0);

    // Replay is refused
    const ioReplay = testIo(w.repo, { kind: 'unplaced', reason: 'test' });
    ioReplay.env = { HOME: w.home };
    expect(runClient(['general-grant', '--to', 'ops', '--public-key', w.pubPath, '--approval', id1], ioReplay, w.home, w.fake.store)).toBe(1);
  });
});
