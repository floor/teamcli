// The owner's grant for the move from 0.5: a card 1.0 writes, an answer 0.5's owner page signs, and
// the check that admits an agent outside TeamCLI. A synthetic P-256 key and a fake helper only: no
// test reaches a real credential store.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../src/config.ts';
import { answerBytes, GRANTABLE, Grants, newCard, paramsHash, writeCard, type GrantCard } from '../src/grants.ts';
import { paths, type Paths } from '../src/paths.ts';
import { machine, type Machine } from './sandbox.ts';

const before = { ...process.env };
let box: Machine;
let place: Paths;
let config: Config;
let key: KeyObject;
let publicHex: string;
const LABEL = 'owner-acme-key-0a1b2c3d';
const NOW = new Date('2026-12-20T10:00:00.000Z');

function ownerSeat(publicKey: string): void {
  const dir = join(box.env.HOME!, '.config/team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner-seat.json'), JSON.stringify({
    format: 2, team: 'cedar', entity: 'cedar', seat: 'owner', role: 'owner', human: true, lifecycle: 'running',
    signers: [{ name: 'primary', type: 'mac-keystore', public_key: publicKey, label: LABEL, added: '2026-11-01T00:00:00.000Z' }],
  }));
}

/** The helper 0.5 reads keys back with: here it knows one label and prints the synthetic key. */
function helper(printed: string | null): void {
  const dir = join(box.env.HOME!, '.config/team-owner-seat');
  mkdirSync(dir, { recursive: true });
  const found = printed === null ? '' : `[ "$1" = public ] && [ "$2" = ${LABEL} ] && echo ${printed} && exit 0\n`;
  writeFileSync(join(dir, 'owner-seat-keystore'), `#!/bin/sh\n${found}exit 1\n`, { mode: 0o755 });
}

function card(over: Partial<{ commands: string[]; teams: string[]; until: string }> = {}): GrantCard {
  const made = newCard({
    entity: 'cedar', requester: 'worker-a@cedar', commands: over.commands ?? ['up', 'doctor', 'down', 'send'],
    teams: over.teams ?? ['shop'], until: over.until ?? '2026-12-27T23:59:00.000Z', note: 'the first teams move',
  }, NOW);
  writeCard(join(place.home, 'cedar'), made);
  return made;
}

/** What 0.5's owner page writes on approve, signed with the synthetic key. */
function approve(made: GrantCard, over: Partial<{ at: string; choice: string; kind: string; team: string }> = {}): void {
  const answer = {
    kind: over.kind ?? 'v1-grant', request_id: made.request_id, params_sha256: made.params_sha256, choice: over.choice ?? 'once',
    team: over.team ?? 'cedar', seat: 'owner', at: over.at ?? '2026-12-20T10:05:00.000Z',
  };
  const signature = sign('sha256', answerBytes(answer), { key, dsaEncoding: 'der' }).toString('hex');
  writeFileSync(join(place.home, 'cedar/grants', `${made.request_id}.seat-answer.json`), JSON.stringify({ owner_seat_answer: answer, signer: 'primary', signature }), { mode: 0o600 });
}

const grants = (at: Date = NOW) => new Grants(config, box.env, () => at);

beforeEach(() => {
  box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'shop', entity: 'cedar', root: box.root, lab: 'claude' });
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  key = pair.privateKey;
  publicHex = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-65).toString('hex');
  ownerSeat(publicHex);
  helper(publicHex);
});
afterEach(() => {
  Object.assign(process.env, before);
});

describe('an owner grant', () => {
  test('a card names only grantable commands, sorted, with a hash over its fields and a day to answer', () => {
    const made = card();
    expect(made).toMatchObject({ format: 1, kind: 'v1-grant', commands: ['doctor', 'down', 'send', 'up'], teams: ['shop'], created: NOW.toISOString(), expires_at: '2026-12-21T10:00:00.000Z' });
    expect(made.request_id).toMatch(/^g1_[0-9a-f]{24}$/);
    expect(made.params_sha256).toBe(paramsHash(made));
    expect(JSON.parse(readFileSync(join(place.home, 'cedar/grants', `${made.request_id}.json`), 'utf8'))).toEqual(made);
    expect(GRANTABLE).toEqual(['doctor', 'down', 'send', 'up']);
    expect(() => card({ commands: ['up', 'add'] })).toThrow('a grant names only doctor, down, send, up');
    expect(() => card({ until: '2026-12-29T00:00:00.000Z' })).toThrow('at most 8 days later');
  });

  test('the script writes a card for teams the entity has, and refuses others', () => {
    const script = join(import.meta.dir, '../scripts/owner-grant.ts');
    const run = (teams: string) => spawnSync(process.execPath, [script, '--entity', 'cedar', '--requester', 'worker-a@cedar', '--commands', 'up,down', '--teams', teams, '--until', new Date(Date.now() + 86_400_000).toISOString()], { env: box.env, encoding: 'utf8' });
    const wrote = run('shop');
    expect(wrote.status).toBe(0);
    expect(wrote.stdout).toMatch(/g1_[0-9a-f]{24}: worker-a@cedar may run down, up on shop until /);
    expect(readdirSync(join(place.home, 'cedar/grants'))).toHaveLength(1);
    const refused = run('shop,ghost');
    expect({ status: refused.status, err: refused.stderr.trim() }).toEqual({ status: 1, err: 'cedar has no team ghost' });
  });

  test('grants nothing until the owner signs, then the commands and teams it names, until its end', () => {
    const made = card();
    expect(grants().admits('up', 'shop')).toBeNull();
    approve(made);
    expect(grants().admits('up', 'shop')?.request_id).toBe(made.request_id);
    expect(grants().admits('doctor recipes', 'shop')?.request_id).toBe(made.request_id);
    expect(grants().admits('add', 'shop')).toBeNull();
    expect(grants().admits('up', 'other')).toBeNull();
    expect(grants(new Date('2026-12-28T00:00:00.000Z')).admits('up', 'shop')).toBeNull();
  });

  const invalidCards: [string, Record<string, unknown>][] = [
    ['an ungrantable command', { commands: ['up', 'remove'] }],
    ['a non-string command', { commands: ['up', 42] }],
    ['an invalid team name', { teams: ['shop', '@other'] }],
    ['a non-string team', { teams: ['shop', 42] }],
    ['a non-string requester', { requester: 42 }],
    ['a non-string note', { note: 42 }],
    ['a non-string creation time', { created: NOW.getTime() }],
    ['an invalid creation time', { created: 'invalid' }],
    ['an invalid answer deadline', { expires_at: 'invalid' }],
    ['an invalid grant end', { until: 'invalid' }],
    ['an empty answer window', { expires_at: NOW.toISOString() }],
    ['an answer window over 24 hours', { expires_at: '2026-12-21T10:00:00.001Z' }],
    ['a grant ending at creation', { until: NOW.toISOString() }],
    ['a grant over eight days', { until: '2026-12-28T10:00:00.001Z' }],
  ];
  test.each(invalidCards)('a loaded card with %s grants nothing even when signed', (_, fields) => {
    const changed = { ...card(), ...fields };
    const made = { ...changed, params_sha256: paramsHash(changed) };
    writeFileSync(join(place.home, 'cedar/grants', `${made.request_id}.json`), JSON.stringify(made));
    approve(made);
    expect(grants().admits('up', 'shop')).toBeNull();
  });

  test('the answer deadline and the grant end are inclusive', () => {
    const made = card({ until: '2026-12-28T10:00:00.000Z' });
    approve(made, { at: made.expires_at });
    expect(grants(new Date(NOW.getTime() - 1)).admits('up', 'shop')).toBeNull();
    expect(grants(new Date(made.until)).admits('up', 'shop')?.request_id).toBe(made.request_id);
  });

  test('a short grant must be signed by its end', () => {
    const made = card({ until: '2026-12-20T11:00:00.000Z' });
    approve(made, { at: '2026-12-20T11:00:01.000Z' });
    expect(grants().admits('up', 'shop')).toBeNull();
    approve(made, { at: made.until });
    expect(grants(new Date(made.until)).admits('up', 'shop')?.request_id).toBe(made.request_id);
  });

  test('an answer that is not the owner signature over this card grants nothing', () => {
    approve(card(), { choice: 'deny' });
    approve(card(), { at: '2026-12-21T10:00:01.000Z' }); // after the card expired
    approve(card(), { kind: 'grant' });
    approve(card(), { team: 'other-team' });
    expect(grants().admits('up', 'shop')).toBeNull();
    const made = card();
    approve(made);
    const file = join(place.home, 'cedar/grants', `${made.request_id}.json`);
    writeFileSync(file, JSON.stringify({ ...made, teams: ['shop', 'other'] })); // widened after signing
    expect(grants().admits('up', 'other')).toBeNull();
    expect(grants().admits('up', 'shop')).toBeNull();
  });

  test('a passkey answer: its assertion over the answer, for its relying party, with user presence', () => {
    const dir = join(box.env.HOME!, '.config/team');
    writeFileSync(join(dir, 'owner-seat.json'), JSON.stringify({
      format: 2, team: 'cedar', entity: 'cedar', seat: 'owner',
      signers: [{ name: 'phone', type: 'webauthn', public_key: publicHex, label: LABEL, rp_id: 'localhost', added: '2026-11-01T00:00:00.000Z' }],
    }));
    writeFileSync(join(box.env.HOME!, '.config/team-owner-seat/owner-seat-keystore'), `#!/bin/sh\n[ "$1" = pin-get ] && [ "$2" = ${LABEL} ] && echo ${publicHex} && exit 0\nexit 1\n`, { mode: 0o755 });
    const made = card();
    const answer = { kind: 'v1-grant', request_id: made.request_id, params_sha256: made.params_sha256, choice: 'once', team: 'cedar', seat: 'owner', at: '2026-12-20T10:05:00.000Z' };
    const assert = (flags: number) => {
      const authData = Buffer.concat([createHash('sha256').update('localhost').digest(), Buffer.from([flags, 0, 0, 0, 1])]);
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: createHash('sha256').update(answerBytes(answer)).digest('base64url') }));
      const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(client).digest()]), { key, dsaEncoding: 'der' }).toString('hex');
      writeFileSync(join(place.home, 'cedar/grants', `${made.request_id}.seat-answer.json`), JSON.stringify({
        owner_seat_answer: answer, signer: 'phone', signature, webauthn: { authenticator_data: authData.toString('base64url'), client_data_json: client.toString('base64url') },
      }));
    };
    assert(0x00); // no user presence
    expect(grants().admits('up', 'shop')).toBeNull();
    assert(0x01);
    expect(grants().admits('up', 'shop')?.request_id).toBe(made.request_id);
  });

  test('a key the credential store does not confirm, or a coordinator in 1.0, ends it', () => {
    const made = card();
    approve(made);
    const running = grants();
    expect(running.admits('up', 'shop')).not.toBeNull();
    helper(`04${'1'.repeat(128)}`);
    expect(running.admits('up', 'shop')).toBeNull();
    helper(publicHex);
    writeFileSync(join(place.home, 'cedar/entity.yaml'), `${readFileSync(join(place.home, 'cedar/entity.yaml'), 'utf8')}coordinator: lead@shop\n`);
    expect(running.admits('up', 'shop')).toBeNull();
  });

  test('the same daemon can verify an answer after the key helper recovers', () => {
    const made = card();
    approve(made);
    const running = grants();
    helper(null);
    expect(running.admits('up', 'shop')).toBeNull();
    helper(publicHex);
    expect(running.admits('up', 'shop')?.request_id).toBe(made.request_id);
  });
});
