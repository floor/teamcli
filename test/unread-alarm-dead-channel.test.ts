// The unread alarm for a lead whose channel is dead: a lead's message that no wake makes it read
// climbs to the entity's orchestrator five minutes after the first wake, and a channel re-offer is a
// wake. A dead channel takes the re-offer's push and shows nothing, so the alarm must not wait on a
// typed wake that a re-offering pass never reaches. Fixtures only: no live pane, server or host.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { permittedEventLegs } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { writeListener, type InboxListener } from '../src/mcp/inbox.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { signRecord, writeRecord, type RecordPayload } from '../src/send/record.ts';
import type { TypedWakeResult } from '../src/send/typed-wake.ts';
import type { Live } from '../src/status/compare.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import type { StatusClimb } from '../src/watch/status-events.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { retryHeldDrops } from '../src/watch/retry.ts';
import { activate, type FloorActor } from '../src/queue/floor.ts';
import { stampedPayload } from '../src/send/record.ts';
import { world, type World } from './send-native-fixtures.ts';

const IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'claude-code', '2.1.326', 'idle.txt'), 'utf8');
const SESSION = 'acme';
const ID = '6d1e0f2a-0000-4000-8000-0000000a1a01';
const T0 = new Date('2026-11-24T10:00:00.000Z');
const at = (ms: number): Date => new Date(T0.getTime() + ms);
const MIN = 60_000;
const daemon: FloorActor = { kind: 'daemon', name: 'daemon', pid: 1, build: 'b', level: 3 };

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

/** A dark root whose lead is a Claude seat with a live inbox listener that declares the channel:
 *  every push is accepted and nothing it pushes is ever read. */
function place(active = false): World & { dropDir: string } {
  const made = world(null);
  cleanups.push(made.cleanup);
  const root = realpathSync(made.root);
  if (active) expect(activate(root, { home: made.home, build: 'b', actors: () => [daemon] }).kind).toBe('activated');
  writeFileSync(join(made.dir, 'team.state.json'), `${JSON.stringify({ format: 1, sessions: { [SESSION]: { seats: {
    lead: { stage: 'ready', pane: 'pane-lead', launched: { shell: 11, cli: [12] }, launch_line: 'claude --dangerously-load-development-channels server:team-inbox' },
  }, worktrees: {} } } })}\n`);
  const dropDir = seatMailDirIn(made.dir, SESSION, 'lead');
  mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  const listener: InboxListener = { v: 1, seat: 'lead', session: SESSION, root, cli: 'claude-code', pid: process.pid, ts: new Date().toISOString(), channel: true, level: 3 };
  expect(writeListener(dropDir, listener)).toBe(true);
  const payload: RecordPayload = { kind: 'message', id: ID, to: 'lead', to_id: null, root, session: SESSION, at: T0.toISOString(), body: 'the report', from: 'helper', from_id: null, rule: 'the owner', thread: ID };
  expect(writeRecord(dropDir, signRecord(active ? stampedPayload(payload, made.home) : payload, made.home)).ok).toBe(true);
  return { ...made, root, dropDir };
}

function scene(w: World, now: Date, said: string[], climbs: StatusClimb[], lines: string[], status = 'idle'): RetryScene {
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('fixture team failed to load');
  const live: Live = { running: true, agents: [{ name: 'lead', agent: 'claude', pane: 'pane-lead', workspace: 'w', status, cwd: null }], workspaces: [], screens: {} };
  return {
    dir: w.dir, session: SESSION, root: w.root, home: w.home, team: loaded.team, live, ownPane: null, now,
    say: (text: string) => { said.push(text); },
    deliverClimb: (climb: StatusClimb) => { climbs.push(climb); return true; },
    sources: {
      screen: () => IDLE,
      status: () => status,
      typeText: () => true,
      pressEnter: () => true,
      sleep: async () => {},
      typedWake: async (_pane, line) => { lines.push(line); return { delivered: true, typed: true, tries: 1, reason: 'the working screen showed', lineWritten: true } as TypedWakeResult; },
    },
    eventLegs: (one: string) => permittedEventLegs({ dir: w.dir, root: w.root, home: w.home, session: SESSION, seat: one, team: loaded.team, now: () => now }),
  } as RetryScene;
}

const episode = (dropDir: string): { at?: number; climbed?: boolean } | null => {
  const path = join(dropDir, `${ID}.lead-episode`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as { at?: number; climbed?: boolean } : null;
};

const OFFSETS = [1, 2, 4, 6, 8, 10, 12].map((m) => m * MIN);

describe('a lead whose channel takes every push and shows nothing', () => {
  test('hosted watch, dark root: the alarm climbs within twelve minutes', async () => {
    const w = place();
    const said: string[] = [];
    const climbs: StatusClimb[] = [];
    const lines: string[] = [];
    for (const offset of [1, 2, 4, 6, 8, 10, 12].map((m) => m * MIN)) {
      await wakeUnreadDrops(scene(w, at(offset), said, climbs, lines), { unreadAfter: 30, heldDropRetry: false });
    }
    expect(said.some((one) => one.includes('offered again on its channel'))).toBe(true);
    expect(episode(w.dropDir)?.climbed).toBe(true);
  });
  test('foreground watch, dark root (held-drop retry runs): the alarm climbs within twelve minutes', async () => {
    const w = place();
    const said: string[] = [];
    const climbs: StatusClimb[] = [];
    const lines: string[] = [];
    for (const offset of OFFSETS) {
      const one = scene(w, at(offset), said, climbs, lines);
      await retryHeldDrops(one);
      await wakeUnreadDrops(one, { unreadAfter: 30 });
    }
    expect(episode(w.dropDir)?.climbed).toBe(true);
  });

  test('hosted watch, active root, a lead whose order names no typed word (so no pointer): the alarm climbs within twelve minutes', async () => {
    const w = place(true);
    const said: string[] = [];
    const climbs: StatusClimb[] = [];
    const lines: string[] = [];
    for (const offset of OFFSETS) await wakeUnreadDrops(scene(w, at(offset), said, climbs, lines), { unreadAfter: 30, heldDropRetry: false });
    expect(episode(w.dropDir)?.climbed).toBe(true);
  });
});

describe('no false alarm', () => {
  test('a lead seen working at every pass is not climbed over', async () => {
    const w = place(true);
    for (const offset of OFFSETS) await wakeUnreadDrops(scene(w, at(offset), [], [], [], 'working'), { unreadAfter: 30, heldDropRetry: false });
    expect(episode(w.dropDir)?.climbed ?? false).toBe(false);
  });

  test('mail inside the lead\'s window (180 s by default) starts no clock; past it, the clock starts', async () => {
    const w = place(true);
    for (const offset of [30_000, 60_000, 120_000, 170_000]) await wakeUnreadDrops(scene(w, at(offset), [], [], []), { unreadAfter: 30, heldDropRetry: false });
    expect(episode(w.dropDir)).toBeNull();
    await wakeUnreadDrops(scene(w, at(185_000), [], [], []), { unreadAfter: 30, heldDropRetry: false });
    expect(episode(w.dropDir)).toEqual({ at: at(185_000).getTime(), climbed: false });
  });
});
