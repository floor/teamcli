// Real bus in a synthetic root, saved frames and a virtual agent-prompt host only.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { busSocket, startBus, type BusHandle } from '../src/bus/server.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { runSend } from '../src/commands/send.ts';
import { arrivalWakes } from '../src/watch/arrival-wake.ts';
import { wakeTryPath, wakeUnreadDrops } from '../src/watch/unread.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import { writeRuntimeNotice } from '../src/send/endpoint-notice.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { markWake, wakeMarkAt, wakePath } from '../src/send/wake-marker.ts';
import { fake, owner, world } from './send-native-fixtures.ts';

const IDLE = readFileSync(new URL('./fixtures/antigravity/1.4.12/idle.txt', import.meta.url), 'utf8');
const WORKING = readFileSync(new URL('./fixtures/antigravity/1.4.12/working-synthetic.txt', import.meta.url), 'utf8');
const DRAFT = readFileSync(new URL('./fixtures/antigravity/1.4.12/exit-completion-unsent.txt', import.meta.url), 'utf8');
const AT = Date.parse('2026-12-14T08:00:00Z');
const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const PANE = 'fixture-lead';
const cleanups: (() => void)[] = [];
const buses: BusHandle[] = [];
afterEach(async () => {
  for (const bus of buses.splice(0)) await bus.close();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function scene(busRunning: boolean, frame = IDLE, runtimeReport = false) {
  // Same short-parent pattern as bus-autostart and channel-bus: a caller's nested seat TMPDIR
  // must not decide whether this synthetic bus can bind its socket.
  const w = world(null, [], {}, realpathSync('/tmp'));
  cleanups.push(w.cleanup);
  const file = join(w.dir, 'team.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('cli: claude-code', 'cli: antigravity').replace('launch: claude', 'launch: agy'));
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const team = loaded.team;
  const lead = team.orchestrator;
  const dropDir = join(w.dir, 'send-drops', team.session, lead);
  if (runtimeReport) {
    const written = writeRuntimeNotice({ home: w.home, root: w.root, session: team.session,
      lead, id: ID, at: new Date(AT).toISOString(), body: '1 message has been unread past the report window: synthetic work' });
    if (!written.ok) throw new Error(written.reason);
  } else {
    const record = signRecord({ kind: 'message', id: ID, to: lead, to_id: null,
      root: w.root, session: team.session, at: new Date(AT).toISOString(), body: 'Synthetic work',
      from: 'owner', from_id: null, rule: 'the owner', thread: ID }, w.home);
    dropMessage(dropDir, ID, JSON.stringify(record));
  }
  utimesSync(join(dropDir, ID), new Date(AT), new Date(AT));
  if (busRunning) {
    const started = await startBus({ root: w.root, home: w.home, team, stderr: () => {}, reconcileIntervalMs: 0 });
    const socket = busSocket(w.root);
    const problem = `synthetic bus start: ${started.kind}${started.kind === 'bind-failed' ? ` (${started.code ?? 'no error code'})` : ''}; socket path has ${Buffer.byteLength(socket)} bytes: ${socket}`;
    expect(started.kind, problem).toBe('serving');
    if (started.kind !== 'serving') throw new Error(problem);
    buses.push(started.handle); // No channel server or CLI subscribes to this bus.
  }
  let working = false;
  let accepts = true;
  const prompts: string[] = [];
  const said: string[] = [];
  let clock = AT + team.watch.leadUnreadAfter * 1000;
  const host: TypedWakeHost = {
    read: () => working ? WORKING : frame,
    prompt: (_pane, line) => { prompts.push(line); working = accepts; return accepts; },
    type: () => { throw new Error('Antigravity must use agent-prompt'); },
    enter: () => { throw new Error('Antigravity must not press Enter'); },
    wait: async ms => { clock += ms; },
  };
  const retry: RetryScene = { dir: w.dir, root: w.root, home: w.home, team, session: team.session,
    ownPane: null, now: new Date(clock), say: line => { said.push(line); },
    live: { running: true, agents: [{ name: lead, pane: PANE, workspace: 'fixture-room', agent: 'agy', status: 'idle', cwd: null }],
      workspaces: [], screens: { [PANE]: frame } },
    sources: { screen: () => working ? WORKING : frame, status: () => 'idle',
      typeText: () => { throw new Error('raw writer must stay refused'); },
      pressEnter: () => { throw new Error('raw Enter must stay refused'); }, sleep: async () => {},
      processes: () => ({ shell: 11, foreground: [22] }),
      typedWake: (pane, line, cli, _session, options) => deliverTypedWake(host, pane, line, cli, { ...options, now: () => clock }),
    },
  };
  return { w, team, lead, dropDir, prompts, said, retry, host,
    refuse: () => { accepts = false; },
    accept: () => { accepts = true; },
    advance: (at: number) => { clock = at; },
    wake: async () => { retry.now = new Date(clock); await wakeUnreadDrops(retry, { unreadAfter: 60 }); },
  };
}

test('a bus announcement without any consumer cannot replace the lead agent prompt', async () => {
  const s = await scene(true);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

test('a lead gets the same guarded agent prompt without a bus', async () => {
  const s = await scene(false);
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ evidence: 'typed-wake' });
});

test('an announced message whose agent prompt refuses remains eligible for a later wake', async () => {
  const s = await scene(true);
  s.refuse();
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toBeNull();
  const ledger = JSON.parse(readFileSync(wakeTryPath(s.dropDir, ID), 'utf8')) as { next_at: string };
  await s.wake();
  expect(s.prompts).toHaveLength(1); // before the retry ledger's own deadline
  s.advance(Date.parse(ledger.next_at));
  s.accept();
  await s.wake();
  expect(s.prompts).toHaveLength(2);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ evidence: 'typed-wake' });
});

for (const [label, frame] of [['busy', WORKING], ['draft', DRAFT]] as const) {
  test(`a ${label} lead is not prompted`, async () => {
    const s = await scene(true, frame);
    await s.wake();
    expect(s.prompts).toEqual([]);
    expect(wakeMarkAt(wakePath(s.dropDir, ID))).toBeNull();
  });
}

test('an Antigravity lead is eligible for the stamped arrival nudge', async () => {
  const s = await scene(false);
  expect(arrivalWakes(s.w.root, s.team.session, s.w.home, s.lead, AT)).toBe(true);
});

test('a false socket announcement left by the old lead path gets a real guarded wake', async () => {
  const s = await scene(true);
  markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
  // The old reporter may already have said the message is unread. That report is not a wake.
  writeFileSync(join(s.dropDir, `${ID}.reported`), JSON.stringify({ at: new Date(AT).toISOString(), to: [] }));
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ evidence: 'typed-wake' });
});

test('recovery of an old announcement that fails still retries after its actual attempt deadline', async () => {
  const s = await scene(true);
  markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
  writeFileSync(join(s.dropDir, `${ID}.reported`), JSON.stringify({ at: new Date(AT).toISOString(), to: [] }));
  s.refuse();
  await s.wake();
  expect(s.prompts).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toBeNull();
  const ledger = JSON.parse(readFileSync(wakeTryPath(s.dropDir, ID), 'utf8')) as { next_at: string };
  s.advance(Date.parse(ledger.next_at));
  s.accept();
  await s.wake();
  expect(s.prompts).toHaveLength(2);
});

for (const state of ['reserved', 'read'] as const) {
  test(`an old socket marker with state ${state} is not replaced`, async () => {
    const s = await scene(false);
    markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state, evidence: 'socket' });
    await s.wake();
    expect(s.prompts).toEqual([]);
    expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state, evidence: 'socket' });
  });
}

test('a proven typed wake is not repeated by announcement recovery', async () => {
  const s = await scene(true);
  markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'typed-wake' });
  await s.wake();
  expect(s.prompts).toEqual([]);
});

for (const [label, frame] of [['busy', WORKING], ['draft', DRAFT]] as const) {
  test(`a ${label} lead keeps an old announcement marker untouched`, async () => {
    const s = await scene(true, frame);
    markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
    await s.wake();
    expect(s.prompts).toEqual([]);
    expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'socket' });
  });
}

test('a member socket marker is outside lead announcement recovery', async () => {
  const s = await scene(false);
  s.team.orchestrator = 'helper';
  s.team.operator = 'helper';
  const file = join(s.w.dir, 'team.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('coordinator: lead', 'coordinator: helper').replace('operator: lead', 'operator: helper'));
  markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
  await s.wake();
  expect(s.prompts).toEqual([]);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'socket' });
});

test('an explicit typed retry opt-out is preserved', async () => {
  const s = await scene(false);
  s.team.seats.find(one => one.name === s.lead)!.watchWake = false;
  markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
  await s.wake();
  expect(s.prompts).toEqual([]);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'socket' });
});

test('a recovered lead announcement keeps the empty-box-only seam', async () => {
  const s = await scene(true);
  markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
  const wake = s.retry.sources.typedWake!;
  s.retry.sources.typedWake = (pane, line, cli, session, options) => {
    expect(options?.emptyBoxOnly).toBe(true);
    // Eligibility must survive an attempt gate or cap that returns before this seam next time.
    // Zero means no actual wake attempt, not an invented key or a consumed retry.
    expect(JSON.parse(readFileSync(wakeTryPath(s.dropDir, ID), 'utf8'))).toMatchObject({ tries: 0, typed: false });
    return wake(pane, line, cli, session, options);
  };
  await s.wake();
  expect(s.prompts).toHaveLength(1);
});

test('send preview and live send both select the Antigravity lead typed route', async () => {
  const s = await scene(false);
  const host = fake(s.w, { agents: () => [{ name: s.lead, pane: PANE, cli: 'agy' }],
    processInfo: () => ({ shell: 11, foreground: [22] }), typedWake: () => s.host });
  const preview = owner(s.w.root);
  expect(await runSend([s.lead, 'Synthetic new work', '--dry-run'], preview, host), preview.err + preview.out).toBe(0);
  expect(preview.out).toContain('one trigger line');
  expect(s.prompts).toEqual([]);
  const live = owner(s.w.root);
  expect(await runSend([s.lead, 'Synthetic new work'], live, host), live.err + live.out).toBe(0);
  expect(s.prompts).toHaveLength(1);
});

for (const oldAnnouncement of [false, true]) {
  test(`a runtime report ${oldAnnouncement ? 'with an old socket marker' : 'without a prior wake'} reaches an Antigravity lead`, async () => {
    const s = await scene(true, IDLE, true);
    if (oldAnnouncement) markWake(wakePath(s.dropDir, ID), { at: new Date(AT).toISOString(), state: 'sent', evidence: 'socket' });
    await s.wake();
    expect(s.prompts).toHaveLength(1);
    expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
  });
}
