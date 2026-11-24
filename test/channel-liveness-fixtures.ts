// The shared world of the channel-liveness tests: an active root whose `helper` (a Claude seat) has
// a recorded pane and a live level-3 channel listener, with a scripted typed seam. Fixtures only.
import { expect } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as send from '../src/commands/send.ts';
import { listenerKeyOf } from '../src/comms/offer.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { markChannelNotified } from '../src/mcp/channel.ts';
import { writeListener, type InboxListener } from '../src/mcp/inbox.ts';
import { observeChannel } from '../src/queue/channel-liveness.ts';
import { activate, type FloorActor } from '../src/queue/floor.ts';
import { takeCopyNumber } from '../src/queue/handover.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { channelUnproven } from '../src/queue/resend.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signRecord, stampedPayload, writeRecord, type RecordPayload } from '../src/send/record.ts';
import type { TypedWakeResult } from '../src/send/typed-wake.ts';
import type { Live } from '../src/status/compare.ts';
import { messageKeyState } from '../src/store/keys.ts';
import type { RetryScene, RetrySources } from '../src/watch/retry.ts';
import type { StatusClimb } from '../src/watch/status-events.ts';
import { fake, world, type World } from './send-native-fixtures.ts';

export const SESSION = 'acme';
export const SEAT = 'helper';
const daemon: FloorActor = { kind: 'daemon', name: 'daemon', pid: 1, build: 'b', level: 3 };
export const FIRST = '5c1a0d0e-0000-4000-8000-0000000ad101';
export const SECOND = '5c1a0d0e-0000-4000-8000-0000000ad102';
export const THIRD = '5c1a0d0e-0000-4000-8000-0000000ad103';
const CLAUDE_IDLE = readFileSync(join(import.meta.dir, 'fixtures', 'claude-code', '2.1.326', 'idle.txt'), 'utf8');

export const cleanups: (() => void)[] = [];

export type Place = World & { leadId: string; listener: InboxListener; key: string };

export function keyOf(home: string) {
  const state = messageKeyState(home);
  if (state.kind !== 'key') throw new Error('no message key');
  return state.key;
}

export function place(): Place {
  const at = world(null);
  cleanups.push(at.cleanup);
  expect(activate(at.root, { home: at.home, build: 'b', actors: () => [daemon] }).kind).toBe('activated');
  const root = realpathSync(at.root);
  const teamId = teamIdOf(root);
  const leadId = registerAgent(at.home, {
    name: 'lead', signing: { model: 'Model', version: 'S 6.2', role: 'coordinator' }, lab: 'test', cli: 'claude-code', launcher: null, launch: 'claude',
    reach: { team: teamId, seat: 'lead', session: SESSION, pane: 'pane-lead', address: null }, mcp: [], skills: [], lifecycle: 'running', by: 'owner',
  }).id;
  upsertTeam(at.home, teamId, { project: 'acme', session: SESSION, root, roster: [{ agent: leadId, seat: 'lead', role: 'coordinator', nickname: 'Wren' }] });
  const seatState = (name: string) => ({
    stage: 'ready', pane: `pane-${name}`, agent_session: `session-of-${name}`, launched: { shell: 111, cli: [222], cli_start: [1_700_000_000_500] }, pane_shell: 111, pane_shell_start: 1_700_000_000_000,
  });
  writeFileSync(join(at.dir, 'team.state.json'), `${JSON.stringify({ format: 1, sessions: { [SESSION]: { seats: { [SEAT]: seatState(SEAT), lead: seatState('lead') }, worktrees: {} } } })}\n`);
  const dropDir = seatMailDirIn(at.dir, SESSION, SEAT);
  mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  const listener: InboxListener = { v: 1, seat: SEAT, session: SESSION, root, cli: 'claude-code', pid: process.pid, ts: new Date().toISOString(), channel: true, level: 3 };
  expect(writeListener(dropDir, listener)).toBe(true);
  return { ...at, root, leadId, listener, key: listenerKeyOf(listener) };
}

export const dropOf = (at: Place): string => seatMailDirIn(at.dir, SESSION, SEAT);
export const stampedOf = (at: Place): string => seatMailDirIn(at.dir, SESSION, SEAT, 'stamped');
export const bindingOf = (at: Place) => ({ root: at.root, session: SESSION, seat: SEAT, key: keyOf(at.home) });

/** A stamped message whose push this listener completed, `ago` ms before now. */
export function pushedMessage(at: Place, id: string, token: string, ago = 5_000): void {
  const payload: RecordPayload = { kind: 'message', id, to: SEAT, to_id: null, root: at.root, session: SESSION, at: new Date().toISOString(), body: `the body of ${id}`, from: 'lead', from_id: at.leadId, rule: 'the owner', thread: id };
  expect(writeRecord(dropOf(at), signRecord(stampedPayload(payload, at.home), at.home)).ok).toBe(true);
  expect(takeCopyNumber(stampedOf(at), id, 'channel', Date.now() - ago, { token, listener: at.key })).not.toBeNull();
  expect(markChannelNotified(stampedOf(at), id)).toBe(true);
}

export const unproven = (at: Place, nowMs = Date.now()): string | null => channelUnproven({
  dropDir: dropOf(at), root: at.root, session: SESSION, seat: SEAT,
  context: { to: SEAT, root: at.root, session: SESSION, lead: 'lead' }, key: keyOf(at.home), nowMs,
});

export const observe = (at: Place, nowMs: number, statusIdle = true, screen = true) => observeChannel({
  dropDir: dropOf(at), listenerKey: at.key, binding: bindingOf(at), nowMs, statusIdle, screenIdle: async () => screen,
});

function seam(lines: string[]): NonNullable<RetrySources['typedWake']> {
  return async (_pane, line, _cli, _session, options) => {
    if ((options?.beforeEachKey !== undefined && !options.beforeEachKey()) || (options?.beforeFirstKey !== undefined && !options.beforeFirstKey())) {
      return { delivered: false, typed: false, tries: 0, reason: 'refused before the first key' } as TypedWakeResult;
    }
    lines.push(line);
    return { delivered: true, typed: true, tries: 1, reason: 'the working screen showed', lineWritten: true } as TypedWakeResult;
  };
}

export function pass(at: Place, now: Date, lines: string[], options: { status?: string; seat?: string; climbs?: StatusClimb[] } = {}): RetryScene {
  const loaded = loadTeamFile(at.root, { home: at.home });
  if (!loaded.ok) throw new Error('fixture team failed to load');
  const team = loaded.team;
  const seat = options.seat ?? SEAT;
  const status = options.status ?? 'idle';
  const live: Live = { running: true, agents: [{ name: seat, agent: 'claude', pane: `pane-${seat}`, workspace: 'w', status, cwd: null }], workspaces: [], screens: {} };
  const host = fake(at, { agents: () => [{ name: seat, pane: `pane-${seat}`, cli: 'claude' }] });
  const { typedWake: _unbound, ...rest } = host;
  return {
    dir: at.dir, session: SESSION, root: at.root, home: at.home, team, live, ownPane: null, now,
    say: () => {},
    sources: {
      screen: () => CLAUDE_IDLE,
      status: () => status,
      typeText: () => { throw new Error('the pass must not type through the raw writer'); },
      pressEnter: () => { throw new Error('the pass must not submit through the raw writer'); },
      sleep: async () => {},
      typedWake: seam(lines),
    },
    ...(options.climbs === undefined ? {} : { deliverClimb: (climb: StatusClimb) => { options.climbs!.push(climb); return true; } }),
    eventLegs: (one: string) => send.permittedEventLegs({ dir: at.dir, root: at.root, home: at.home, session: SESSION, seat: one, team, now: () => now }),
    resendStamped: (one, dropDir, id, typedRequest, startAfter) => send.resendStampedRecord({ host: { ...rest, now: () => now }, dir: at.dir, root: at.root, project: team.project, session: SESSION, seat: one.name, cli: one.cli, dropDir, id, team, typedRequest, ...(startAfter === undefined ? {} : { startAfter }) }),
  };
}

/** Every record under the lead's mail folders that carries the channel-loss notice. */
export function lossNotices(at: Place): string[] {
  const folder = join(at.dir, 'send-drops');
  const found: string[] = [];
  for (const name of readdirSync(folder, { recursive: true }) as string[]) {
    if (!/\blead\//.test(name) || name.includes('.exposures') || name.endsWith('.json') || name.includes('/.')) continue;
    try {
      if (readFileSync(join(folder, name), 'utf8').includes('its channel is not proven')) found.push(name);
    } catch { /* a folder */ }
  }
  return found;
}
