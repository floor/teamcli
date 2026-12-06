// The owner page served by `team owner-seat serve`: passkey registration confirmed by the Secure
// Enclave signer, a security-profile signature and a team-create answer, all from a simulated
// passkey over real HTTP on 127.0.0.1. Token and Host checks refuse anything else.

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readOwnerSeat, registerOwnerSeat, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { createTeamCreateRequest, actionRequestsFolder } from '../src/client/team-create.ts';
import { admitOwnerAction, createOwnerActionRequest } from '../src/client/owner-action.ts';
import { presentOwnerRequest } from '../src/client/owner-page-link.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { OWNER_PAGE_HTML, ownerPageRequest, serveOwnerPage, spkiToPoint } from '../src/security/owner-page.ts';
import { OWNER_ACTIONS } from '../src/client/owner-action.ts';
import { proposeSecurityProfile, readSecurityProfile } from '../src/security/profile.ts';
import { keyOf } from '../src/store/keys.ts';
import { writeRuntimeMailboxRecord } from '../src/bus/owner.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const made: string[] = [];
const servers: Array<{ close: () => void }> = [];
afterAll(() => { for (const s of servers) s.close(); for (const b of made) rmSync(b, { recursive: true, force: true }); });

const raw = (key: KeyObject) => {
  const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
  return `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
};

function fakeStore(): OwnerSeatKeyStore & { prompts: string[] } {
  const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
  const pins = new Map<string, string>();
  const prompts: string[] = [];
  return {
    prompts,
    name: 'fake-credential-store',
    available: () => true,
    create: (label) => { const p = generateKeyPairSync('ec', { namedCurve: 'P-256' }); keys.set(label, p); return { ok: true, publicKey: raw(p.publicKey) }; },
    publicKey: (label) => (keys.has(label) ? { ok: true, publicKey: raw(keys.get(label)!.publicKey) } : { ok: false, why: 'no key' }),
    sign: (label, message, reason) => { prompts.push(reason); return keys.has(label) ? { ok: true, signature: cryptoSign('sha256', message, { key: keys.get(label)!.privateKey, dsaEncoding: 'der' }).toString('hex') } : { ok: false, why: 'no key' }; },
    pinSet: (label, value) => (pins.has(label) ? { ok: false, why: 'exists' } : (pins.set(label, value), { ok: true })),
    pinGet: (label) => (pins.has(label) ? { ok: true, value: pins.get(label)! } : { ok: false, why: 'no pin' }),
  };
}

/** A simulated platform passkey for rp `localhost`. */
function phone() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const credentialId = Buffer.from('iphone-credential-0001').toString('base64url');
  const assert = (challenge: string) => {
    const authData = Buffer.concat([createHash('sha256').update('localhost').digest(), Buffer.from([0x05, 0, 0, 0, 7])]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: 'http://localhost' }));
    const signature = cryptoSign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), { key: pair.privateKey, dsaEncoding: 'der' });
    return { credentialId, authenticatorData: authData.toString('base64url'), clientDataJSON: clientData.toString('base64url'), signature: signature.toString('base64url') };
  };
  return { pair, credentialId, assert, spki: (pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url') };
}

async function setup() {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.owner-page-')));
  made.push(base);
  const home = join(base, 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  keyOf(home);
  const store = fakeStore();
  expect(registerOwnerSeat(home, { team: 'floor', signer: 'mac' }, store).ok).toBe(true);
  const page = await serveOwnerPage({ home, store, port: 0 });
  servers.push(page.server);
  const call = async (method: string, path: string, body?: unknown, opts: { token?: string } = {}) => {
    const r = await fetch(`http://localhost:${page.port}${path}?t=${opts.token ?? page.token}`, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> };
  };
  return { base, home, store, page, call };
}

async function registerPhone(s: Awaited<ReturnType<typeof setup>>, p: ReturnType<typeof phone>) {
  const o = await s.call('POST', '/api/register/options');
  expect(o.status).toBe(200);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: o.body.challenge, origin: 'http://localhost' })).toString('base64url');
  return s.call('POST', '/api/register', { signer: 'iphone', credentialId: p.credentialId, publicKey: p.spki, clientDataJSON });
}

describe('owner page', () => {
  test('shows a runtime route-loss notice apart from requests that can be approved', async () => {
    const s = await setup();
    const root = join(s.base, 'team');
    mkdirSync(root);
    upsertTeam(s.home, teamIdOf(root), { project: 'fixture', root, session: 'fixture' });
    const id = 'live-route-loss-aaaaaaaa-0000-4000-8000-000000000101';
    const text = 'fixture: lead has no live message route';
    expect(writeRuntimeMailboxRecord({ root, session: 'fixture', home: s.home, to: 'owner', text, id }).ok).toBe(true);
    const response = await s.call('GET', '/api/state');
    expect(response.body.notices).toEqual([expect.objectContaining({ id, text })]);
    expect(response.body.requests).toEqual([]);
  });
  test('spkiToPoint reads the P-256 point out of SubjectPublicKeyInfo', () => {
    const p = phone();
    expect(spkiToPoint(Buffer.from(p.spki, 'base64url'))).toBe(raw(p.pair.publicKey));
  });

  test('a wrong token or a missing one is refused; the page needs it', async () => {
    const s = await setup();
    expect((await s.call('GET', '/api/state', undefined, { token: 'nope' })).status).toBe(403);
    const html = await fetch(`http://localhost:${s.page.port}/?t=${s.page.token}`);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain('navigator.credentials');
  });

  test('registering a passkey asks the Secure Enclave signer once, then the profile is signed from the phone', async () => {
    const s = await setup();
    const p = phone();
    const reg = await registerPhone(s, p);
    expect(reg.status).toBe(200);
    expect(s.store.prompts.length).toBe(1);
    expect(readOwnerSeat(s.home)!.signers.map((x) => x.name)).toEqual(['mac', 'iphone']);
    const proposal = proposeSecurityProfile(s.home, { profile: 'relaxed', days: 7, reason: 'dev', signer: 'iphone' });
    if (!proposal.ok) throw new Error(proposal.why);
    const state = await s.call('GET', '/api/state');
    expect((state.body.proposal as { challenge: string }).challenge).toBe(proposal.challenge);
    const signed = await s.call('POST', '/api/profile/sign', p.assert(proposal.challenge));
    expect(signed.status).toBe(200);
    expect(readSecurityProfile(s.home, s.store).profile).toBe('relaxed');
    expect(String((await s.call('GET', '/api/state')).body.profile)).toContain('RELAXED');
  });

  test('registering the same passkey again is a friendly no-op refusal, before any Touch ID', async () => {
    const s = await setup();
    const p = phone();
    expect((await registerPhone(s, p)).status).toBe(200);
    const again = await registerPhone(s, p);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('This Mac is already registered; nothing to do.');
    expect(s.store.prompts.length).toBe(1);
  });

  test('the page has an empty state for no pending request', () => {
    expect(OWNER_PAGE_HTML).toContain('No pending requests');
  });

  test('a registration that is not for an issued challenge is refused', async () => {
    const s = await setup();
    const p = phone();
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: 'made-up', origin: 'http://localhost' })).toString('base64url');
    expect((await s.call('POST', '/api/register', { signer: 'iphone', credentialId: p.credentialId, publicKey: p.spki, clientDataJSON })).status).toBe(400);
    expect(s.store.prompts.length).toBe(0);
  });

  test('a team-create request is answered oui from the phone', async () => {
    const s = await setup();
    const p = phone();
    expect((await registerPhone(s, p)).status).toBe(200);
    const wrote = writePolicySet(s.home, { level: 'entity', target: 'floor', name: 'owner-signers', value: ['mac', 'iphone'] }, { now: new Date() });
    if (!wrote.ok) throw new Error(wrote.why);
    const root = join(s.base, 'code', 'docs');
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const made = createTeamCreateRequest(s.home, root, null, new Date());
    if (!made.ok) throw new Error(made.why);
    const id = made.record.request_id;
    const state = await s.call('GET', '/api/state');
    expect((state.body.requests as Array<{ id: string }>).map((r) => r.id)).toEqual([id]);
    const ch = await s.call('POST', '/api/team-create/challenge', { id, word: 'oui', credentialId: p.credentialId, shown: made.record.params_sha256 });
    expect(ch.status).toBe(200);
    const done = await s.call('POST', '/api/team-create/answer', { ...p.assert(String(ch.body.challenge)), id, word: 'oui' });
    expect(done.status).toBe(200);
    expect(existsSync(join(actionRequestsFolder(s.home), `${id}.seat-answer.json`))).toBe(true);
  });

  test('an init-and-up request is answered oui from the phone, shown once, and admits both actions', async () => {
    const s = await setup();
    const p = phone();
    expect((await registerPhone(s, p)).status).toBe(200);
    const wrote = writePolicySet(s.home, { level: 'entity', target: 'floor', name: 'owner-signers', value: ['mac', 'iphone'] }, { now: new Date() });
    if (!wrote.ok) throw new Error(wrote.why);
    const root = join(s.base, 'code', 'demo');
    mkdirSync(root, { recursive: true });
    const made = createOwnerActionRequest(s.home, { actions: ['team-create', 'team-up'], root, team: 'demo', head: null, args: {}, requestedBy: 'seat:iris' }, new Date());
    if (!made.ok) throw new Error(made.why);
    const id = made.record.request_id;
    const state = await s.call('GET', '/api/state');
    const shown = state.body.requests as Array<{ id: string; text: string; title: string; description: string; scope?: string; onceOnly: boolean }>;
    expect(shown.map((r) => r.id)).toEqual([id]);
    expect(shown[0]!.text).toContain('seat:iris asks to create the team, then start the team');
    expect(shown[0]).toMatchObject({ title: 'Create a team, then start the team', onceOnly: false });
    expect(shown[0]!.description).toBe('iris wants to create a team, then start the team. OK?');
    expect(shown[0]!.scope).toBe('Team demo · creates the team file');
    expect(shown[0]!.description).not.toContain('oui');
    const ch = await s.call('POST', '/api/team-create/challenge', { id, word: 'oui', credentialId: p.credentialId, shown: made.record.params_sha256 });
    expect(ch.status).toBe(200);
    const done = await s.call('POST', '/api/team-create/answer', { ...p.assert(String(ch.body.challenge)), id, word: 'oui' });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // Answered: the card is gone, and the signed answer admits init then up, once each.
    expect(((await s.call('GET', '/api/state')).body.requests as unknown[]).length).toBe(0);
    const ask = (action: 'team-create' | 'team-up') => ({ action, root, team: 'demo', head: null, words: [], claim: true });
    expect(admitOwnerAction(s.home, id, ask('team-create'), s.store, new Date())).toMatchObject({ ok: true, signer: 'iphone' });
    expect(admitOwnerAction(s.home, id, ask('team-up'), s.store, new Date())).toMatchObject({ ok: true, signer: 'iphone' });
    expect(admitOwnerAction(s.home, id, ask('team-up'), s.store, new Date()).ok).toBe(false);
  });

  test('a passkey the owner-signers policy does not name is refused before a challenge is issued', async () => {
    const s = await setup();
    const p = phone();
    expect((await registerPhone(s, p)).status).toBe(200);
    const wrote = writePolicySet(s.home, { level: 'entity', target: 'floor', name: 'owner-signers', value: ['mac'] }, { now: new Date() });
    if (!wrote.ok) throw new Error(wrote.why);
    const root = join(s.base, 'code', 'docs');
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const made = createTeamCreateRequest(s.home, root, null, new Date());
    if (!made.ok) throw new Error(made.why);
    const id = made.record.request_id;
    const ch = await s.call('POST', '/api/team-create/challenge', { id, word: 'oui', credentialId: p.credentialId, shown: made.record.params_sha256 });
    expect(ch.status).toBe(400);
    expect(String(ch.body.error)).toContain('not accepted by the owner-signers policy');
    expect(existsSync(join(actionRequestsFolder(s.home), `${id}.seat-answer.json`))).toBe(false);
  });

  test('a passkey the owner does not confirm with Touch ID is not added', async () => {
    const s = await setup();
    const p = phone();
    const sign = s.store.sign;
    s.store.sign = () => ({ ok: false, why: 'the user-presence prompt was cancelled' });
    const reg = await registerPhone(s, p);
    expect(reg.status).toBe(403);
    expect(readOwnerSeat(s.home)!.signers.map((x) => x.name)).toEqual(['mac']);
    s.store.sign = sign;
    expect((await registerPhone(s, p)).status).toBe(200);
    expect(readFileSync(join(s.home, '.config', 'team', 'security-profile.log'), 'utf8')).toContain('"act":"add-passkey-signer"');
  });

  test('an open page is not opened again, and the next read shows the new card', async () => {
    const s = await setup();
    const link = JSON.parse(readFileSync(join(s.home, '.config', 'team', 'owner-page.json'), 'utf8')) as { pid: number; port: number };
    expect(link.pid).toBe(process.pid);
    expect(link.port).toBe(s.page.port);
    expect(presentOwnerRequest(s.home, () => { throw new Error('opened a browser'); })).toBe('live');
    expect(OWNER_PAGE_HTML).toContain('setInterval');
    expect(OWNER_PAGE_HTML).toContain('if (busy) return');
    expect(OWNER_PAGE_HTML).toContain('lang="en"');
    expect(OWNER_PAGE_HTML).toContain('>Owner seat<');
    expect(OWNER_PAGE_HTML).toContain('Approve once');
    expect(OWNER_PAGE_HTML).toContain('Always allow');
    expect(OWNER_PAGE_HTML).toContain('>Deny<');
    expect(OWNER_PAGE_HTML).toContain('A migration needs that');
    expect(OWNER_PAGE_HTML).toContain('No owner seat yet. Ask the orchestrator to run setup.');
    expect(OWNER_PAGE_HTML).toContain('Add a passkey (iPhone or Mac)');
    expect(OWNER_PAGE_HTML).toContain('Approve with my passkey');
    expect(OWNER_PAGE_HTML).toContain('data-w="oui"');
    expect(OWNER_PAGE_HTML).not.toContain('lang="fr"');
    expect(OWNER_PAGE_HTML).not.toContain('Oui');
    // Every card is English, from the message catalog.
    expect(OWNER_PAGE_HTML).toContain('Always allow');
    expect(OWNER_PAGE_HTML).not.toContain('Autoriser');
    const first = await s.call('GET', '/api/state');
    const before = Array.isArray(first.body.requests) ? first.body.requests.length : 0;
    const root = join(s.base, 'repo');
    mkdirSync(root);
    const made = createOwnerActionRequest(s.home, {
      actions: ['team-revoke-approval', 'team-forget'],
      root,
      team: 'floor',
      head: null,
      args: { 'team-revoke-approval': ['revoke', `oa_${'ab'.repeat(12)}`], 'team-forget': ['abc123abc123'] },
      requestedBy: 'seat:iris',
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.page).toBe('live');
    const second = await s.call('GET', '/api/state');
    const requests = second.body.requests as { id: string; text: string }[];
    expect(requests).toHaveLength(before + 1);
    const card = requests.find((item) => item.id === made.record.request_id);
    expect(card?.text).toContain('revoke an approval rule');
    expect(card?.text).toContain('forget a team record');
    const at = servers.findIndex((item) => item === s.page.server);
    if (at >= 0) servers.splice(at, 1);
    await new Promise<void>((resolve, reject) => s.page.server.close((error) => (error ? reject(error) : resolve())));
    expect(existsSync(join(s.home, '.config', 'team', 'owner-page.json'))).toBe(false);
    expect(presentOwnerRequest(s.home, () => { throw new Error('opened a browser'); })).toBe('closed');
  });

  test('a migration card asks for a one-time approval and every action kind has an English title', async () => {
    const titles: Record<string, string> = {
      'team-create': 'Create a team',
      'team-import': 'Import the team file',
      'team-migrate': 'Migrate the team',
      'team-add': 'Add a seat',
      'team-up': 'Start the team',
      'team-send': 'Send a message',
      'team-down': 'Stop the team',
      'team-bus': 'Start the bus',
      'team-revoke-approval': 'Revoke an approval rule',
      'team-forget': 'Forget a team record',
      'team-config': "Change the team's record",
      'team-general-grant': 'Issue a general grant',
      'team-placed-seat-grant': 'Issue a placed-seat grant',
      'development-mode': 'Set the development mode',
      'team-entity-config': "Change an entity's record",
      'team-daemon': 'Change the machine daemon',
      'team-remote-main': "Add the entity's main orchestrator of another machine",
      'team-send-grant': 'Issue a send grant',
      'team-client-grant': 'Issue a client grant',
      'team-register-reattach': "Re-attach a seat's pane",
      'team-owner-relaunch': 'Relaunch the owner pane',
    };
    for (const action of OWNER_ACTIONS) {
      const card = ownerPageRequest({
        request_id: `oa_${'ab'.repeat(12)}`,
        kind: 'owner-action-confirmation',
        text: `Request oa_x: seat:iris asks to ${action}. Authorized? oui, always, or non.`,
        summary: { kind: 'owner-action', actions: [action], root: '/tmp/repo', team: 'demo', head: null, args: {}, requested_by: 'seat:iris' },
      });
      expect(card.title).toBe(titles[action] ?? '');
      expect(card.description).not.toMatch(/oui|non|Always allow/);
      // These approvals have an exact change and offer no standing rule.
      expect(card.onceOnly).toBe(action === 'team-migrate' || action === 'team-entity-config' || action === 'team-daemon' || action === 'team-remote-main' || action === 'team-send-grant' || action === 'team-client-grant' || action === 'team-register-reattach' || action === 'team-owner-relaunch' || action === 'team-placed-seat-grant');
    }
    const migration = ownerPageRequest({
      request_id: `oa_${'cd'.repeat(12)}`,
      kind: 'owner-action-confirmation',
      text: 'Authorized? oui, always, or non.',
      summary: {
        kind: 'owner-action',
        actions: ['team-migrate'],
        root: '/tmp/repo',
        team: 'demo',
        head: 'abc123abc123',
        args: {},
        words: { 'team-migrate': ['team=demo', 'id=demo-id', 'project=Demo', 'seats=2', 'record=deadbeef'] },
        requested_by: 'seat:iris',
      },
    });
    expect(migration.title).toBe('Migrate the team');
    expect(migration.onceOnly).toBe(true);
    expect(migration.description).toBe('iris wants to migrate the team. OK?');
    expect(migration.scope).toBe('Team demo · changes the team file');
    // The record — id, project, seat count, canonical record, HEAD — is in the fold, never the card.
    expect(migration.details).toContain('team-migrate: team=demo id=demo-id project=Demo seats=2 record=deadbeef');
    expect(migration.details).toContain('request oa_cdcdcdcdcdcdcdcdcdcdcdcd');
    expect(migration.details).toContain('head abc123abc123');
    expect(migration.description).not.toContain('deadbeef');
    const created = ownerPageRequest({
      request_id: `tc_${'ab'.repeat(12)}`,
      kind: 'team-create-confirmation',
      text: 'Authorized? reply oui/approved, always, or non/deny',
      summary: { kind: 'team-create', root: '/tmp/docs', team: 'docs', head: null },
    });
    expect(created).toMatchObject({ title: 'Create a team', onceOnly: false });
    expect(created.description).toBe('Create a team. OK?');
    expect(created.scope).toBe('Team docs · creates the team file');
    expect(created.details).toContain('root /tmp/docs');
    expect(created.description).not.toContain('oui');
    const grant = ownerPageRequest({
      request_id: `gr_${'ab'.repeat(12)}`,
      kind: 'grant-confirmation',
      text: 'Grant request gr_x: Grant for iris. Authorized? reply oui/approved, always, or non/deny',
      summary: { text: 'Grant for iris: send to orchestrator@demo (entity demo) for 30 days.', master: false, expires: '2026-11-26T00:00:00.000Z' },
    });
    expect(grant).toMatchObject({ title: 'Issue a grant', onceOnly: false });
    expect(grant.description).toBe('Approve this request. OK?');
    expect(grant.details).toContain('Grant for iris: send to orchestrator@demo (entity demo) for 30 days.');
    const master = ownerPageRequest({
      request_id: `gr_${'cd'.repeat(12)}`,
      kind: 'grant-confirmation',
      text: 'Authorized? oui',
      summary: { text: 'MASTER grant for iris: grant to orchestrator@demo (entity demo) for 30 days.', master: true, expires: '2026-11-26T00:00:00.000Z' },
    });
    expect(master.title).toBe('Issue a master grant');
    expect(master.onceOnly).toBe(true);
    expect(master.scope).toBeUndefined();
    const teamGrant = ownerPageRequest({
      request_id: `gr_${'ef'.repeat(12)}`,
      kind: 'grant-confirmation',
      text: 'Authorized? oui',
      summary: { text: 'Up grant for iris: run team up for team demo.', master: false, up: { project: 'demo' }, expires: '2026-11-26T00:00:00.000Z' },
    });
    expect(teamGrant).toMatchObject({ title: 'Issue a team grant', onceOnly: true });
    const open = ownerPageRequest({
      request_id: `gr_${'aa'.repeat(12)}`,
      kind: 'grant-confirmation',
      text: 'Authorized? oui',
      summary: { text: 'Grant for iris: send to orchestrator@demo.', master: false, expires: null },
    });
    expect(open.onceOnly).toBe(true);
    expect(open.scope).toBeUndefined();

    const s = await setup();
    const root = join(s.base, 'migrate-repo');
    mkdirSync(root);
    const made = createOwnerActionRequest(s.home, {
      actions: ['team-migrate'],
      root,
      team: 'demo',
      head: null,
      args: { 'team-migrate': ['team=demo', 'id=demo-id', 'project=Demo', 'seats=1', 'record=deadbeef'] },
      requestedBy: 'seat:iris',
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const state = await s.call('GET', '/api/state');
    const card = (state.body.requests as Array<{ id: string; title: string; description: string; scope?: string; details?: string; onceOnly: boolean }>).find((item) => item.id === made.record.request_id);
    expect(card).toMatchObject({ title: 'Migrate the team', onceOnly: true });
    expect(card?.description).toBe('iris wants to migrate the team. OK?');
    expect(card?.scope).toBe('Team demo · changes the team file');
    expect(card?.details).toContain('seats=1');
    expect(card?.details).toContain(made.record.request_id);
    expect(card?.description).not.toContain('oui');
    expect(card?.title).not.toContain(made.record.request_id);
    expect(card?.scope).not.toContain(made.record.request_id);
  });

  test('a request from another Host is refused even with the token', async () => {
    const s = await setup();
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      const req = request({ host: '127.0.0.1', port: s.page.port, path: `/api/state?t=${s.page.token}`, headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.end();
    });
    expect(status).toBe(403);
  });
});

