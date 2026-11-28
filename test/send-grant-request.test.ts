// `team grant --send … --request` and `--approval <id>`: the owner-seat form of the send grant.
// A seat files the card; the owner answers it with the owner seat's signature (Touch ID on the
// Mac, a passkey on the page); the run with --approval writes exactly the record the owner's own
// run writes, once. The owner seat is the hermetic fake (test/helpers/owner-seat.ts): no real
// credential store, no machine home.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerActionCard } from '../src/client/approval-card.ts';
import { actionArgsHash, approveOwnerAction, ownerActionHash, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { ownerSeatMessages } from '../src/client/owner-seat.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import { runGrant } from '../src/commands/grant.ts';
import { readSendGrants } from '../src/send/grants.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { testIo, type TestIo } from './helpers.ts';

const NOW = new Date('2026-11-28T10:00:00.000Z');
const FUTURE = '2027-06-01T00:00:00.000Z';
const PAIR = ['--send', '--from', 'builder@floor', '--to', 'orchestrator@floor', '--expires', FUTURE];
const NAME = 'builder-at-floor-to-orchestrator-at-floor';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

type Scene = { home: string; cwd: string; store: FakeStore };

function scene(): Scene {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'send-grant-request-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const cwd = join(base, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { home, cwd, store: seatOwner(home) };
}

function seat(s: Scene): TestIo {
  return testIo(s.cwd, { kind: 'seat', name: 'builder', pane: 'pane2', session: 'studio' });
}

function grantsFolder(home: string): string {
  return join(home, '.config', 'team', 'grants');
}

function sendRecords(home: string): string[] {
  return existsSync(grantsFolder(home)) ? readdirSync(grantsFolder(home)).filter((name) => !name.startsWith('.')) : [];
}

async function run(s: Scene, argv: string[], io: TestIo = seat(s)): Promise<{ code: number; io: TestIo }> {
  const code = await runGrant(argv, io, { home: s.home, now: NOW, ownerSeatStore: s.store });
  return { code, io };
}

async function fileRequest(s: Scene, extra: string[] = []): Promise<string> {
  const { code, io } = await run(s, [...PAIR, ...extra, '--request', '--reason', 'the builder reports to the lead']);
  expect(code, io.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(io.out)?.[1] ?? '';
  expect(id).not.toBe('');
  return id;
}

describe('team grant --send --request', () => {
  test('a seat files the card: it names the exact pair and expiry, and no grant is written', async () => {
    const s = scene();
    const id = await fileRequest(s);
    expect(sendRecords(s.home)).toEqual([]);
    const record = readOwnerActionRecord(s.home, id);
    if (typeof record === 'string') throw new Error(record);
    expect(record.params.actions).toEqual(['team-send-grant']);
    expect(record.params.words?.['team-send-grant']).toEqual([`name=${NAME}`, 'from=builder@floor', 'to=orchestrator@floor', `expires=${FUTURE}`]);
    const card = ownerActionCard(record.params);
    expect(card.title).toBe('Issue a send grant');
    expect(card.scope).toBe('This machine · lets one sender reach one receiver');
    expect(card.change).toBe(`let "builder@floor" send to "orchestrator@floor" until "${FUTURE}", as send grant "${NAME}"`);
    expect(card.question).toContain('the builder reports to the lead');
    // The owner seat's inbox holds the card, with the same words.
    const inbox = ownerSeatMessages(s.home).map((message) => message.text).join('\n');
    expect(inbox).toContain(id);
    expect(inbox).toContain('to=orchestrator@floor');
    expect(inbox).toContain(`expires=${FUTURE}`);
  });

  test('the --json form names the request and the run line', async () => {
    const s = scene();
    const { code, io } = await run(s, [...PAIR, '--request', '--json']);
    expect(code, io.err).toBe(0);
    const body = JSON.parse(io.out) as { status: string; request_id: string; run: string };
    expect(body.status).toBe('requested');
    expect(body.run).toBe(`team grant ${PAIR.join(' ')} --approval ${body.request_id}`);
    expect(sendRecords(s.home)).toEqual([]);
  });

  test('an invalid pair or expiry is refused before any card is filed', async () => {
    const s = scene();
    const { code, io } = await run(s, ['--send', '--from', 'builder@floor', '--to', 'orchestrator@floor', '--expires', '2099-01-01T00:00:00.000Z', '--request']);
    expect(code).toBe(2);
    expect(io.err).toContain('more than a year ahead');
    expect(existsSync(actionRequestsFolder(s.home)) ? readdirSync(actionRequestsFolder(s.home)).filter((name) => name.startsWith('oa_')) : []).toEqual([]);
  });

  test('--request with --approval, or with --dry-run, is an invocation error', async () => {
    const s = scene();
    expect((await run(s, [...PAIR, '--request', '--approval', `oa_${'ab'.repeat(12)}`])).code).toBe(2);
    expect((await run(s, [...PAIR, '--request', '--dry-run'])).code).toBe(2);
    expect((await run(s, [...PAIR, '--reason', 'why'])).code).toBe(2);
    expect(sendRecords(s.home)).toEqual([]);
  });
});

describe('team grant --send --approval <id>', () => {
  test('before the owner answers, the run refuses and writes nothing', async () => {
    const s = scene();
    const id = await fileRequest(s);
    const { code, io } = await run(s, [...PAIR, '--approval', id]);
    expect(code).toBe(1);
    expect(io.err).toContain('has no owner-seat answer yet');
    expect(sendRecords(s.home)).toEqual([]);
  });

  test('a denied request writes nothing, and an always answer is refused before it is signed', async () => {
    const s = scene();
    const id = await fileRequest(s);
    expect(approveOwnerAction(s.home, id, 'always', s.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('answered once or denied') });
    expect(approveOwnerAction(s.home, id, 'non', s.store, NOW)).toMatchObject({ ok: true, choice: 'deny' });
    const { code, io } = await run(s, [...PAIR, '--approval', id]);
    expect(code).toBe(1);
    expect(io.err).toContain('denied');
    expect(sendRecords(s.home)).toEqual([]);
  });

  test('after the owner answers, the run writes the same grant the owner writes, and only once', async () => {
    const s = scene();
    const id = await fileRequest(s);
    expect(approveOwnerAction(s.home, id, 'oui', s.store, NOW)).toMatchObject({ ok: true, choice: 'once' });
    // The Touch ID prompt is the card: it carries the pair and the expiry.
    expect(s.store.prompts.at(-1)).toContain('"orchestrator@floor"');
    expect(s.store.prompts.at(-1)).toContain(FUTURE);
    const dry = await run(s, [...PAIR, '--approval', id, '--dry-run']);
    expect(dry.code, dry.io.err).toBe(0);
    expect(dry.io.out).toContain('would write the send grant');
    expect(sendRecords(s.home)).toEqual([]);

    const first = await run(s, [...PAIR, '--approval', id]);
    expect(first.code, first.io.err).toBe(0);
    expect(first.io.out).toContain('grant: updated');
    expect(readSendGrants(s.home)).toEqual([{ name: NAME, from: 'builder@floor', to: 'orchestrator@floor', expires: FUTURE }]);
    const file = join(grantsFolder(s.home), `${NAME}.json`);
    const approved = readFileSync(file, 'utf8');

    // Single use: the same approval writes nothing a second time.
    rmSync(file);
    const again = await run(s, [...PAIR, '--approval', id]);
    expect(again.code).toBe(1);
    expect(again.io.err).toContain('single-use');
    expect(existsSync(file)).toBe(false);

    // The owner's own run writes the same bytes: the same record, the same signature.
    const owner = testIo(s.cwd, { kind: 'owner' });
    expect(await runGrant(PAIR, owner, { home: s.home }), owner.err).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(approved);
  });

  test('an approval is bound to the exact pair, expiry and name: any difference refuses', async () => {
    const s = scene();
    const id = await fileRequest(s);
    expect(approveOwnerAction(s.home, id, 'oui', s.store, NOW)).toMatchObject({ ok: true });
    const others = [
      ['--send', '--from', 'builder@floor', '--to', 'orchestrator@floor', '--expires', '2027-06-02T00:00:00.000Z'],
      ['--send', '--from', 'builder@floor', '--to', 'lead@teamcli', '--expires', FUTURE],
      ['--send', '--from', 'architect@floor', '--to', 'orchestrator@floor', '--expires', FUTURE],
      [...PAIR, '--name', 'another-name'],
    ];
    for (const argv of others) {
      const { code, io } = await run(s, [...argv, '--approval', id]);
      expect(code, argv.join(' ')).toBe(1);
      expect(io.err).toContain('approved for other team-send-grant arguments');
    }
    expect(sendRecords(s.home)).toEqual([]);
    // The approval was not spent by the refusals: the exact line still runs.
    expect((await run(s, [...PAIR, '--approval', id])).code).toBe(0);
  });

  test('a request edited on disk after the answer is refused, even with its hashes recomputed', async () => {
    const s = scene();
    const id = await fileRequest(s);
    expect(approveOwnerAction(s.home, id, 'oui', s.store, NOW)).toMatchObject({ ok: true });
    const path = join(actionRequestsFolder(s.home), `${id}.json`);
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const words = ['name=wide', 'from=builder@floor', 'to=orchestrator@floor', `expires=${FUTURE}`];
    doc.params.words['team-send-grant'] = words;
    doc.params.args['team-send-grant'] = actionArgsHash('team-send-grant', words);
    doc.params_sha256 = ownerActionHash(doc.params);
    writeFileSync(path, JSON.stringify(doc, null, 2));
    const { code, io } = await run(s, [...PAIR, '--name', 'wide', '--approval', id]);
    expect(code).toBe(1);
    expect(io.err).toContain('not bound to request');
    expect(sendRecords(s.home)).toEqual([]);
  });
});

describe('the direct form stays owner-only', () => {
  test('a seat without --request is refused and writes nothing', async () => {
    const s = scene();
    const { code, io } = await run(s, PAIR);
    expect(code).toBe(1);
    expect(io.err).toContain('only the owner runs this');
    expect(sendRecords(s.home)).toEqual([]);
  });

  test('--approval belongs to the --send form only', async () => {
    const s = scene();
    const { code, io } = await run(s, ['--approvals', '--approval', `oa_${'ab'.repeat(12)}`]);
    expect(code).toBe(2);
    expect(io.err).toContain('--approval belongs to the owner-seat form of --send');
  });
});
