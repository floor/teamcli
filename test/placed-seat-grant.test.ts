import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readArgs } from '../src/args.ts';
import { runPlacedSeatGrant } from '../src/commands/grant-placed-seat.ts';
import { testIo } from './helpers.ts';
import {
  grantTermsLive, matchesPlacedSeat, parsePlacedGrantWords, parseSeatGrantOps, placedGrantWords, requestedSeatGrantOps,
  type PlacedSeatIdentity,
} from '../src/permissions/placed-seat-grant.ts';

const now = new Date('2026-12-04T20:30:00Z');
const lead: PlacedSeatIdentity = {
  entity: 'floor', team: '2a5dd97c3b0a', agent: 'agt_0123456789ab',
  session: 'material-conformance', pane: 'w1:p1', seat: 'lead', process: { pid: 17, started: 100 },
};

test('a placed grant refuses a changed pane, process, or agent', () => {
  expect(matchesPlacedSeat(lead, lead)).toBe(true);
  expect(matchesPlacedSeat(lead, { ...lead, pane: 'w9:p1' })).toBe(false);
  expect(matchesPlacedSeat(lead, { ...lead, process: { pid: 17, started: 108 } })).toBe(false);
  expect(matchesPlacedSeat(lead, { ...lead, agent: 'agt_0123456789ac' })).toBe(false);
});

test('the signed words contain only specific ordinary lifecycle operations and an optional expiry', () => {
  const grant = { subject: lead, roots: ['/home/floor/repos'], ops: ['init', 'up'] as const, expires: null };
  const words = placedGrantWords(grant);
  expect(parsePlacedGrantWords(words)).toEqual(grant);
  expect(parsePlacedGrantWords([...words.slice(0, -1), '2026-02-31T12:00:00Z'])).toBeNull();
  expect(parseSeatGrantOps('init,up,grant')).toBeNull();
  expect(parseSeatGrantOps('grant,delegate,revoke')).toBeNull();
  expect(parseSeatGrantOps('up,up')).toBeNull();
  expect(parseSeatGrantOps('all')).toBeNull();
  expect(requestedSeatGrantOps('queues')).toEqual(['queues-prove', 'queues-activate']);
  expect(requestedSeatGrantOps('queues,queues-activate')).toBeNull();
  expect(parsePlacedGrantWords(words.map((word, i) => i === 9 ? 'all' : word))).toBeNull();
  expect(parseSeatGrantOps('restart,queues-prove,queues-activate')).toEqual(['restart', 'queues-prove', 'queues-activate']);
  for (const forbidden of ['grant', 'delegate', 'revoke', 'client', 'trust', 'policy', 'approvals', 'owner-seat']) {
    expect(parseSeatGrantOps(`restart,${forbidden}`)).toBeNull();
  }
  expect(grantTermsLive({ ...grant, expires: now.toISOString() }, now)).toBe(false);
  expect(grantTermsLive(grant, now)).toBe(true);
});

test('grant preview prints the live identity without writing any files', () => {
  const home = mkdtempSync(join(tmpdir(), 'team-placed-seat-grant-'));
  try {
    const io = testIo(home, { kind: 'owner' });
    const argv = ['--placed-seat', 'lead@material-conformance', '--entity', 'floor', '--ops', 'all', '--dry-run'];
    const args = readArgs(argv, ['placed-seat', 'entity', 'ops'], ['dry-run']);
    expect(runPlacedSeatGrant(argv, args, io, { home, canSpend: () => null, subject: () => lead, roots: () => ['/home/floor/repos'], now: () => now })).toBe(0);
    expect(io.out).toContain(lead.agent);
    expect(io.out).toContain('init, up, add, remove, restart, queues-prove, queues-activate');
    expect(io.out).toContain('no expiry');
    expect(existsSync(join(home, '.config'))).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
