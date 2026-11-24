// herdr's `done`: a turn finished and no person has focused the pane since. People see it as
// "finished, not yet seen", and a person's look (`done` turning `idle`) is a feed line for people.
// A lead sees no difference and is never told of a look: nothing a lead does may depend on it.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recipientsForEvent } from '../src/bus/kinds.ts';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { draftsOfBusRecord } from '../src/events/envelope.ts';
import { EVENT_ROUTING_DEFAULTS } from '../src/policy/events.ts';
import { DONE_WORDS } from '../src/status/compare.ts';
import { unreadIdle } from '../src/launch/unread.ts';
import type { EventPayload } from '../src/bus/log.ts';
import { testIo } from './helpers.ts';

const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
const CODEX_IDLE = readFileSync(new URL('./fixtures/codex/0.167.0/idle.txt', import.meta.url), 'utf8');
const NOW = new Date('2026-11-24T12:00:00Z');

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function project(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'team-done-seen-')));
  dirs.push(dir);
  mkdirSync(join(dir, '.agents'));
  writeFileSync(join(dir, '.agents', 'team.yaml'), example);
  return dir;
}

const payload = (kind: string): EventPayload => ({
  v: 1, seq: 7, ts: NOW.toISOString(), kind, session: 'acme-web', record_id: `r-${kind}`, seat: 'codex-acme', subject: 'codex-acme',
} as unknown as EventPayload);

describe('the feed', () => {
  test('working to done and done to idle are two seat lines; the second says it was seen', () => {
    const team = { id: 't1', name: 'acme-web' };
    expect(draftsOfBusRecord(payload('seat.done'), team)[0]?.patch).toEqual({ state: 'done' });
    expect(draftsOfBusRecord(payload('seat.seen'), team)[0]?.patch).toEqual({ state: 'idle', event: 'seen' });
  });
});

describe('a look is never a lead\'s notice', () => {
  const roles = { orchestrator: 'lead', operator: 'op', seats: [{ name: 'lead', leads: true }, { name: 'op' }, { name: 'w' }] } as never;
  test('seat.seen routes to nobody by default, and nobody even when a routing setting adds the lead', () => {
    expect(EVENT_ROUTING_DEFAULTS['seat.seen']).toEqual([]);
    expect(recipientsForEvent({ kind: 'seat.seen', seat: 'w', subject: 'w' }, roles)).toEqual(new Set());
    expect(recipientsForEvent({ kind: 'seat.seen', seat: 'w', subject: 'w' }, roles, { 'seat.seen': ['lead', 'operator'] })).toEqual(new Set());
    // The finished turn itself is still the lead's, as before.
    expect(recipientsForEvent({ kind: 'seat.done', seat: 'w', subject: 'w' }, roles).size).toBeGreaterThan(0);
  });

  test('delivery still treats done as free, exactly as idle', () => {
    expect(unreadIdle('done')).toBe(true);
    expect(unreadIdle('idle')).toBe(true);
  });
});

describe('team status', () => {
  const sources = (status: string): StatusSources => ({
    live: () => ({
      running: true,
      agents: [{ name: 'codex-acme', agent: 'codex', pane: 'w2:p1', workspace: 'w', status, cwd: null }],
      workspaces: [],
      screens: { 'w2:p1': CODEX_IDLE },
    }),
    branch: () => null,
    standing: () => ({ kind: 'none' }),
    now: () => NOW,
  });

  test('a done seat reads as finished, not yet seen in the table; the document keeps done and says seen: false', async () => {
    const dir = project();
    const table = testIo(dir, { kind: 'owner' });
    await runStatus([], table, { ...sources('done'), home: dir });
    // The fixture's seat is parked, so its row adds that after the words.
    expect(table.out).toMatch(/codex-acme\s+finished, not yet seen, parked/);
    const doc = testIo(dir, { kind: 'owner' });
    await runStatus(['--json'], doc, { ...sources('done'), home: dir });
    const row = (JSON.parse(doc.out) as { rows: { name: string; state: string }[] }).rows.find((one) => one.name === 'codex-acme');
    expect(row?.state).toBe('done, parked');
    expect((row as { seen?: boolean } | undefined)?.seen).toBe(false);
    const idleDoc = testIo(dir, { kind: 'owner' });
    await runStatus(['--json'], idleDoc, { ...sources('idle'), home: dir });
    const idleRow = (JSON.parse(idleDoc.out) as { rows: { name: string; state: string; seen?: boolean }[] }).rows.find((one) => one.name === 'codex-acme');
    expect(idleRow).toMatchObject({ state: 'idle, parked', seen: true });
    const idle = testIo(dir, { kind: 'owner' });
    await runStatus([], idle, { ...sources('idle'), home: dir });
    expect(idle.out).toMatch(/codex-acme\s+idle/);
    expect(idle.out).not.toContain(DONE_WORDS);
  });
});
