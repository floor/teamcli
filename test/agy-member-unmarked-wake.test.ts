// Fresh stamped replies and old unservable drops; all panes, homes and clocks are synthetic.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTeamFile } from '../src/file/load.ts';
import { resendStampedRecord, permittedEventLegs } from '../src/commands/send.ts';
import { signRecord, withDeliveryStamp, writeRecord } from '../src/send/record.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { wakeMarkAt, wakePath } from '../src/send/wake-marker.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { MailPass, MailStartupOrder } from '../src/watch/mail-pass.ts';
import type { Candidate } from '../src/commands/messages.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import type { WatchSources } from '../src/commands/watch.ts';
import { createHostedWatch } from '../src/daemon/watch.ts';
import { hostedWatchRun } from '../src/daemon/watch-run.ts';
import { routeOf } from '../src/daemon/routes.ts';
import { typedPaneProof } from '../src/launch/identity.ts';
import { readState } from '../src/state.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { fake, world } from './send-native-fixtures.ts';

const MEMBER = 'member';
const PANE = 'fixture-member-pane';
const ID = 'bbbbbbbb-0000-4000-8000-000000000001';
const PARENT = 'bbbbbbbb-0000-4000-8000-000000000002';
const IDLE = readFileSync(new URL('./fixtures/antigravity/1.5.30/idle-high.txt', import.meta.url), 'utf8');
const WORKING = readFileSync(new URL('./fixtures/antigravity/1.5.30/working-spinner.txt', import.meta.url), 'utf8');
const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

function scene(oldCount = 39, oldStamped = false, shape: { foreground?: number[]; frame?: string; recordedStarts?: false } = {}) {
  const w = world(['typed', 'drop'], [{ name: MEMBER, role: 'operator', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded));
  const team = loaded.team;
  // An operator-role member, distinct from the team's named lead/operator positions.
  expect(team.orchestrator).not.toBe(MEMBER);
  expect(team.operator).not.toBe(MEMBER);
  const at = Date.now();
  let now = at;
  let working = false;
  const initial = shape.frame ?? IDLE;
  const foreground = shape.foreground ?? [222];
  const parents = new Map([
    [222, { pid: 222, ppid: 111, birth: 1_700_000_000_500 }],
    [333, { pid: 333, ppid: 222, birth: 1_700_000_000_600 }],
    [444, { pid: 444, ppid: 333, birth: 1_700_000_000_700 }],
    [555, { pid: 555, ppid: 111, birth: 1_700_000_000_800 }],
  ]);
  const lines: string[] = [];
  const said: string[] = [];
  const dropDir = seatMailDirIn(w.dir, team.session, MEMBER);
  const stampedDir = seatMailDirIn(w.dir, team.session, MEMBER, 'stamped');
  mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  const record = signRecord(withDeliveryStamp({ kind: 'message', id: ID, to: MEMBER, to_id: null,
    root: w.root, session: team.session, at: new Date(at).toISOString(), body: 'Synthetic reply',
    from: 'lead', from_id: null, rule: 'synthetic admitted reply', thread: PARENT, in_reply_to: PARENT,
  }), w.home);
  const written = writeRecord(dropDir, record);
  if (!written.ok) throw new Error(written.reason);
  utimesSync(join(stampedDir, ID), new Date(at), new Date(at));
  for (let i = 0; i < oldCount; i++) {
    const old = join(oldStamped ? stampedDir : dropDir, `aaaaaaaa-0000-4000-8000-${i.toString(16).padStart(12, '0')}`);
    writeFileSync(old, 'Unsigned old drop: not served.');
    utimesSync(old, new Date(at - 24 * 60 * 60_000), new Date(at - 24 * 60 * 60_000));
  }
  writeFileSync(join(w.dir, 'team.state.json'), JSON.stringify({ format: 1, sessions: { [team.session]: { seats: {
    [MEMBER]: { stage: 'ready', pane: PANE, agent_session: 'fixture-conversation', pane_shell: 111,
      pane_shell_start: 1_700_000_000_000, launched: { shell: 111, cli: [222],
        ...(shape.recordedStarts === false ? {} : { cli_start: [1_700_000_000_500] }) } },
  }, worktrees: {} } } }));
  const typedHost: TypedWakeHost = { read: () => working ? WORKING : initial,
    prompt: (_pane, line) => { lines.push(line); working = true; return true; },
    type: () => { throw new Error('no raw typing'); }, enter: () => { throw new Error('no raw Enter'); },
    wait: async ms => { now += ms; },
  };
  const host = fake(w, { now: () => new Date(now), agents: () => [{ name: MEMBER, pane: PANE, cli: 'agy' }],
    typedWake: () => { throw new Error('the resend adapter must request the guarded wake'); } });
  const { typedWake: _unbound, ...rest } = host;
  const retry: RetryScene = { dir: w.dir, root: w.root, home: w.home, session: team.session, team,
    ownPane: null, now: new Date(now), say: text => { said.push(text); },
    live: { running: true, agents: [{ name: MEMBER, pane: PANE, agent: 'agy', workspace: 'fixture-workspace', status: 'idle', cwd: null }],
      workspaces: [], screens: { [PANE]: initial } },
    sources: { screen: () => working ? WORKING : initial, status: () => 'idle', processes: () => ({ shell: 111, foreground }),
      keyOwner: { agents: () => [{ name: MEMBER, pane: PANE }], processes: () => ({ shell: 111, foreground }),
        processStart: pid => pid === 111 ? 1_700_000_000_000 : parents.get(pid)?.birth ?? null,
        processParent: pid => parents.get(pid) ?? null },
      typeText: () => { throw new Error('no raw writer'); }, pressEnter: () => { throw new Error('no raw Enter'); }, sleep: async () => {},
      typedWake: (pane, line, cli, _session, options) => deliverTypedWake(typedHost, pane, line, cli, { ...options, now: () => now }),
    },
    eventLegs: seat => permittedEventLegs({ dir: w.dir, root: w.root, home: w.home, session: team.session, seat, team, now: () => new Date(now) }),
    resendStamped: (seat, folder, id, typedRequest, startAfter) => resendStampedRecord({ host: rest,
      dir: w.dir, root: w.root, project: team.project, session: team.session, seat: seat.name, cli: seat.cli,
      dropDir: folder, id, team, typedRequest, ...(startAfter === undefined ? {} : { startAfter }),
    }),
  };
  return { w, team, dropDir, stampedDir, at, lines, said, retry, parents,
    setTime: (value: number) => { now = value; retry.now = new Date(now); },
  };
}

test('a fresh unmarked stamped reply reaches the guarded member wake with 39 unsigned old drops', async () => {
  const s = scene();
  expect(readdirSync(s.stampedDir).filter(name => name.startsWith(ID))).toEqual([ID]);
  expect(existsSync(wakePath(s.dropDir, ID))).toBe(false);
  const mail = new MailPass({ dir: s.w.dir, root: s.w.root, home: s.w.home, session: s.team.session, lead: s.team.orchestrator });
  expect(mail.unread(MEMBER).map(one => one.id)).toEqual([ID]);
  s.retry.mail = mail;
  s.setTime(s.at + 60_000); // The typed member's default unread window, src/watch/rhythm.ts.
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

test('an idle task footer with recorded CLI children and grandchildren takes the guarded wake', async () => {
  const cron = readFileSync(new URL('./fixtures/antigravity/1.5.30/idle-cron.txt', import.meta.url), 'utf8');
  const s = scene(39, false, { foreground: [222, 333, 444], frame: cron });
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

for (const foreground of [[222], [111, 222]]) test(`a legacy launch without CLI births wakes with recorded-only foreground ${foreground.join(',')}`, async () => {
  const s = scene(0, false, { foreground, recordedStarts: false });
  const owner = s.retry.sources.keyOwner!;
  owner.processParent = () => { throw new Error('recorded-only foreground needs no descendant proof'); };
  owner.processStart = pid => {
    if (pid !== 111) throw new Error('legacy CLI births must not be read or recorded after launch');
    return 1_700_000_000_000;
  };
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
  expect(readState(s.w.dir).sessions[s.team.session]?.seats[MEMBER]?.launched?.cli_start).toBeUndefined();
});

for (const extra of [[333], [333, 444]]) test(`a legacy launch without CLI births refuses ${extra.length} extra descendant(s)`, async () => {
  const s = scene(0, false, { foreground: [222, ...extra], recordedStarts: false });
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines).toHaveLength(0);
  expect(existsSync(wakePath(s.dropDir, ID))).toBe(false);
  expect(readState(s.w.dir).sessions[s.team.session]?.seats[MEMBER]?.launched?.cli_start).toBeUndefined();
});

test('a fresh launch records CLI births and later accepts its respawned child and grandchild', async () => {
  const front = [222, 223];
  const s = scene(0, false, { foreground: front, recordedStarts: false });
  // The fake CLI and a helper are started by this run, not adopted from the legacy record.
  // A later pair of children is deliberately absent from the foreground at launch time.
  s.parents.set(223, { pid: 223, ppid: 222, birth: 1_700_000_000_550 });
  let launched = false;
  let named: string | null = null;
  let clock = s.at;
  const patches: Record<string, unknown> = {};
  const host: Host = {
    startServer: () => true, sessionUp: () => true,
    createWorkspace: () => ({ pane: PANE, workspace: 'fixture-workspace' }),
    paneRun: () => { launched = true; return true; },
    typeLine: () => { throw new Error('this synthetic launch carries no message rules'); },
    renameAgent: (_session, _pane, name) => { named = name; return true; },
    closeWorkspace: () => true, stopSession: () => true, kill: () => true,
    agentPanes: () => launched ? [PANE] : [],
    agentList: () => launched ? [{ name: named, pane: PANE, workspace: 'fixture-workspace', agent: 'agy', status: 'idle', cwd: s.w.root }] : [],
    processInfo: () => ({ shell: 111, foreground: launched ? [...front] : [111] }),
    processStartOf: pid => pid === 111 ? 1_700_000_000_000 : s.parents.get(pid)?.birth ?? null,
    readProcess: pid => {
      const row = s.parents.get(pid);
      return row === undefined ? null : { ppid: row.ppid, name: pid === 222 ? 'agy' : 'bun' };
    },
    foreground: () => launched ? ['agy', 'bun'] : ['sh'], paneText: () => IDLE,
    classify: () => launched ? 'idle' : 'unknown', agentStatus: () => 'idle',
    sleep: async ms => { clock += ms; }, now: () => clock, allow: () => null,
    record: (_seat, patch) => { Object.assign(patches, patch); },
    running: () => {}, drop: () => {}, say: text => s.said.push(text), detail: text => s.said.push(text), log: () => {},
  };
  const repairLine = 'synthetic fresh launch';
  await executePlan([
    { kind: 'run', argv: [], do: { do: 'create', seat: MEMBER, label: MEMBER, cwd: s.w.root, repairLine } },
    { kind: 'run', argv: [], do: { do: 'launch', seat: MEMBER, label: MEMBER, command: 'agy', cli: 'antigravity' } },
    { kind: 'wait', text: 'idle', do: { do: 'idle', seat: MEMBER, label: MEMBER, cli: 'antigravity', seconds: 1, command: 'agy', repairLine } },
    { kind: 'run', argv: [], do: { do: 'rename', seat: MEMBER, label: MEMBER, cli: 'antigravity', seconds: 1, rules: 'option' } },
  ], s.team.session, host, { concurrency: 1 });
  writeFileSync(join(s.w.dir, 'team.state.json'), JSON.stringify({ format: 1, sessions: { [s.team.session]: {
    seats: { [MEMBER]: patches }, worktrees: {},
  } } }));
  const held = readState(s.w.dir).sessions[s.team.session]?.seats[MEMBER];
  expect(launched).toBe(true);
  expect(held, s.said.join('\n')).toMatchObject({ stage: 'ready', pane: PANE, pane_shell: 111,
    pane_shell_start: 1_700_000_000_000,
    launched: { shell: 111, cli: [222, 223], cli_start: [1_700_000_000_500, 1_700_000_000_550], cli_anchor: 222 },
  });
  front.push(333, 444);
  expect(typedPaneProof(held, MEMBER, PANE, s.team.session, s.retry.sources.keyOwner!, 'anchored')).toEqual({ ok: true });
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

for (const shape of [
  { name: 'busy footer with CLI task children', foreground: [222, 333, 444], frame: WORKING },
  { name: 'draft with CLI task children', foreground: [222, 333, 444], frame: IDLE.replace('\n>\n', '\n> Unsaved draft\n') },
  { name: 'foreign foreground sibling beside the CLI', foreground: [222, 555], frame: IDLE },
  { name: 'foreign foreground command replacing the CLI', foreground: [555], frame: IDLE },
]) test(`${shape.name} still refuses the wake`, async () => {
  const s = scene(39, false, shape);
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(0);
  expect(existsSync(wakePath(s.dropDir, ID))).toBe(false);
});

test('anchored descendant proof requires recorded births and leaves ordinary typing strict', () => {
  const s = scene(0, false, { foreground: [222, 333, 444] });
  const held = { pane: PANE, pane_shell: 111, pane_shell_start: 1_700_000_000_000,
    launched: { shell: 111, cli: [222], cli_start: [1_700_000_000_500] } };
  const owner = s.retry.sources.keyOwner!;
  expect(typedPaneProof(held, MEMBER, PANE, s.team.session, owner, 'anchored')).toEqual({ ok: true });
  expect(typedPaneProof(held, MEMBER, PANE, s.team.session, owner).ok).toBe(false);
  expect(typedPaneProof({ ...held, launched: { shell: 111, cli: [222] } }, MEMBER, PANE, s.team.session, owner, 'anchored').ok).toBe(false);
  expect(typedPaneProof(held, MEMBER, PANE, s.team.session, { ...owner, processParent: undefined }, 'anchored').ok).toBe(false);
  expect(typedPaneProof(held, MEMBER, PANE, s.team.session, { ...owner, processStart: () => null }, 'anchored').ok).toBe(false);
});

test('the same fresh stamped reply wakes without old unsigned mail too', async () => {
  const s = scene(0);
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(1);
});

test('unsigned files in the stamped folder do not spend the three-offer scan limit', async () => {
  const s = scene(39, true);
  s.setTime(s.at + 60_000);
  await wakeUnreadDrops(s.retry, { unreadAfter: 60 });
  expect(s.lines, s.said.join('\n')).toHaveLength(1);
  expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
});

test('a fresh unmarked reply is selected ahead of a large startup receipt backlog', () => {
  const s = scene();
  // Metadata count reported in the incident; no large on-disk mailbox is needed to exercise
  // the startup ordering decision. Signed/servable checks still run in the hosted scene.
  const backlog: Candidate[] = Array.from({ length: 25_313 }, (_, i) => ({
    store: 'record', seat: MEMBER, id: `backlog-${i}`, path: join(s.dropDir, `backlog-${i}`),
    receiptHint: true, mtimeMs: s.at - 24 * 60 * 60_000,
  }));
  const fresh: Candidate = { store: 'record', seat: MEMBER, id: ID, path: join(s.stampedDir, ID),
    tree: 'stamped', receiptHint: false, mtimeMs: s.at };
  const plan = new MailStartupOrder().plan([...backlog, fresh], s.at);
  expect(plan.selected).toEqual([fresh]);
  expect(plan.deferred.get(MEMBER)?.has(ID)).not.toBe(true);
});

test('a healthy hosted watch wakes the unmarked stamped member reply on its due pass', async () => {
  const s = scene();
  // Start without the reply; it lands after this host has completed a healthy pass.
  const parked = join(s.w.home, 'synthetic-reply-awaiting-arrival');
  renameSync(join(s.stampedDir, ID), parked);
  const base: WatchSources = { ...s.retry.sources, live: () => s.retry.live,
    machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
    standing: () => ({ kind: 'none' }), readChecks: () => [], foreground: () => ['agy'], notify: () => {},
    now: () => s.retry.now, wait: async () => false, alive: () => true, pid: 4242, home: s.w.home,
  };
  const route = routeOf(s.w.root, s.team.project, s.team.session, s.team.seats.map(seat => seat.name));
  let nudge: (() => void) | undefined;
  const run = hostedWatchRun({ route, log: text => s.said.push(text), base, pid: 4242 });
  const host = createHostedWatch({ route, now: base.now,
    run: loop => { nudge = loop.nudge; return run(loop); },
  });
  try {
    const pass = async (count: number) => {
      const deadline = Date.now() + 4_000;
      while (host.state().cycles < count) {
        if (Date.now() >= deadline) throw new Error(s.said.join('\n') || 'hosted pass did not finish');
        await Bun.sleep(5);
      }
    };
    await pass(1);
    expect(s.lines).toHaveLength(0);
    renameSync(parked, join(s.stampedDir, ID));
    s.setTime(s.at + 60_000);
    // Exercise a due pass through the host's actual between-pass nudge seam. No real wait,
    // timer deadline guarantee or live arrival is inferred from this eligibility scene.
    nudge?.();
    await pass(2);
    expect(host.state()).toMatchObject({ phase: 'running', failures: 0 });
    expect(host.state().cycles).toBeGreaterThanOrEqual(2);
    expect(s.lines, s.said.join('\n')).toHaveLength(1);
    expect(wakeMarkAt(wakePath(s.dropDir, ID))).toMatchObject({ state: 'sent', evidence: 'typed-wake' });
  } finally { await host.stop('synthetic scene finished'); }
});
