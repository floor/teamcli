// Saved Antigravity frames and synthetic roots only. No terminal host or real CLI runs.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { loadTeamFile } from '../src/file/load.ts';
import { sendHostedBlockedEpisodes } from '../src/commands/watch.ts';
import { emptySession } from '../src/state.ts';
import { confirmSeatWake, newMemory, pass, type MailboxWaiting } from '../src/watch/pass.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { unreadMachine } from '../src/watch/machine.ts';
import { world } from './send-native-fixtures.ts';

const IDLE = readFileSync(new URL('./fixtures/antigravity/1.4.12/idle.txt', import.meta.url), 'utf8');
const WORKING = readFileSync(new URL('./fixtures/antigravity/1.4.12/working-synthetic.txt', import.meta.url), 'utf8');
const AT = Date.parse('2026-12-14T06:00:00Z');
const PANE = 'fixture-worker';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function scene() {
  const w = world(null, [{ name: 'worker', role: 'implementer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const memory = newMemory();
  const mailbox: MailboxWaiting[] = [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', to: 'worker',
    at: AT, pane: PANE, status: 'idle', cli: 'antigravity', screen: IDLE,
    served: true, wake: 'submitted', route: 'typed wake' }];
  const observe = (screen: string, at = AT) => pass({
    team: loaded.team, watch: loaded.team.watch, state: emptySession(),
    live: { running: true, agents: [{ name: 'worker', pane: PANE, workspace: 'fixture-room',
      agent: 'agy', status: screen === WORKING ? 'working' : 'idle', cwd: null }],
      workspaces: [{ id: 'fixture-room', label: 'worker' }], screens: { [PANE]: screen } },
    machine: unreadMachine(), now: at, memory, mailbox,
    processes: { [PANE]: { shell: 11, foreground: [22] } },
  });
  return { w, team: loaded.team, memory, observe };
}

type Reports = ReturnType<typeof pass>['reports'];
async function deliver(s: ReturnType<typeof scene>, reports: Reports, fail = false) {
  const sent: { seat: string; body: string }[] = [];
  await sendHostedBlockedEpisodes(s.w.home, s.w.root, s.team, s.team.session,
    reports, new Date(AT).toISOString(), new Set(), s.memory, s.w.dir,
    () => new Date(AT), () => null, () => true, {
      main: () => null,
      send: async (target, body) => {
        sent.push({ seat: target.seat, body });
        return { ok: !fail, text: fail ? 'notice delivery deadline passed' : 'delivered' };
      },
    });
  return sent;
}

test('a late working observation cancels the queued wake-not-taken alarm', async () => {
  const s = scene();
  const queued = s.observe(IDLE).reports.filter(one => one.key === 'cant-work:worker');
  expect(queued).toHaveLength(1);
  expect(queued[0]!.text).toContain('wake not taken');
  s.observe(WORKING, AT + 1);
  expect(await deliver(s, queued)).toEqual([]);
});

test('an unchanged idle episode still tells its lead', async () => {
  const s = scene();
  const queued = s.observe(IDLE).reports.filter(one => one.key === 'cant-work:worker');
  expect(await deliver(s, queued)).toEqual([{ seat: s.team.orchestrator,
    body: 'worker: can\'t work: wake not taken' }]);
});

test('a failed queued notice is not retried after the wake is later taken', async () => {
  const s = scene();
  const queued = s.observe(IDLE).reports.filter(one => one.key === 'cant-work:worker');
  expect(await deliver(s, queued, true)).toHaveLength(1);
  s.observe(WORKING, AT + 1);
  expect(await deliver(s, queued)).toEqual([]);
});

test('recovery and a new untaken wake produce a new live episode', async () => {
  const s = scene();
  const first = s.observe(IDLE).reports.filter(one => one.key === 'cant-work:worker');
  s.observe(WORKING, AT + 1);
  expect(await deliver(s, first)).toEqual([]);
  const later = s.observe(IDLE, AT + 2).reports.filter(one => one.key === 'cant-work:worker');
  expect(later).toHaveLength(1);
  expect(await deliver(s, later)).toHaveLength(1);
});

test('a late successful guarded wake retires the idle snapshot before the notice worker runs', async () => {
  const s = scene();
  const queued = s.observe(IDLE).reports.filter(one => one.key === 'cant-work:worker');
  const id = 'aaaaaaaa-0000-4000-8000-000000000001';
  const dropDir = join(s.w.dir, 'send-drops', s.team.session, 'worker');
  const record = signRecord({ kind: 'message', id, to: 'worker', to_id: null, root: s.w.root,
    session: s.team.session, at: new Date(AT).toISOString(), body: 'Synthetic work',
    from: 'owner', from_id: null, rule: 'the owner', thread: id }, s.w.home);
  dropMessage(dropDir, id, `${JSON.stringify(record)}\n`);
  utimesSync(join(dropDir, id), new Date(AT), new Date(AT));
  // The shipped typed-seat unread window is 60 s. Virtual host calls reproduce the legal
  // 3 s + 3 s reads and 9.2 s prompt from the earlier child-budget regression.
  let clock = AT + 60_000;
  let submitted = false;
  let prompts = 0;
  const host: TypedWakeHost = {
    read: () => { if (!submitted) clock += 3_000; return submitted ? WORKING : IDLE; },
    prompt: () => { prompts++; clock += 9_200; submitted = true; return true; },
    type: () => { throw new Error('an agent prompt must not paste'); },
    enter: () => { throw new Error('an agent prompt must not press Enter'); },
    wait: async ms => { clock += ms; },
  };
  const processes = { shell: 11, foreground: [22] };
  const wakeStarted = clock;
  await wakeUnreadDrops({ dir: s.w.dir, session: s.team.session, root: s.w.root, home: s.w.home,
    team: s.team, live: { running: true, agents: [{ name: 'worker', pane: PANE,
      workspace: 'fixture-room', agent: 'agy', status: 'idle', cwd: null }],
      workspaces: [], screens: { [PANE]: IDLE } }, ownPane: null, now: new Date(clock), say: () => {},
    onWakeTaken: seat => confirmSeatWake(s.memory, seat),
    sources: { screen: () => IDLE, status: () => 'idle', typeText: () => false,
      pressEnter: () => false, sleep: async () => {}, processes: () => processes,
      typedWake: (pane, line, cli, _session, options) => deliverTypedWake(host, pane, line, cli, { ...options, now: () => clock }) },
  }, { unreadAfter: 60 });
  expect(prompts).toBe(1);
  expect(clock - wakeStarted).toBeGreaterThan(15_000); // the old child cutoff
  expect(await deliver(s, queued)).toEqual([]);
});

test('wake confirmation preserves an unrelated blocked cause', async () => {
  const s = scene();
  s.memory.slots['seat-cant-work'] = { worker: { since: AT, open: true, reason: 'model failing' } };
  confirmSeatWake(s.memory, 'worker');
  expect(s.memory.slots['seat-cant-work']).toMatchObject({ worker: { reason: 'model failing', open: true } });
  expect(await deliver(s, [{ key: 'cant-work:worker', text: 'worker: can\'t work: model failing', to: 'orchestrator' }])).toHaveLength(1);
});
