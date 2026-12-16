import { enableSignedHistory } from './signed-history-fixture.ts';
// Seat status events where the watch itself raises them: one pass maps herdr's statuses through
// the injected status source to signed records in the event log, once per transition, and a
// status waiter is started for exactly the seats that may have one (never a human seat, never a
// profile whose herdr status is unreliable).
import { afterEach, describe, expect, test } from 'bun:test';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { waitingAlarms } from '../src/alarms/outbox.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signRecord } from '../src/send/record.ts';
import { readEvents, verifySignedEvent } from '../src/bus/log.ts';
import { runWatch, type WatchSources } from '../src/commands/watch.ts';
import { withHostedLoop } from './helpers/hosted-watch.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { TeamFile } from '../src/file/types.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import type { Live } from '../src/status/compare.ts';
import { createSeatStatusEngine, type StatusSource, type StatusTarget } from '../src/watch/status-events.ts';
import { testIo } from './helpers.ts';
import { codexChoiceFrame } from './helpers/codex-limit-choice.ts';

const TEAM = `format: 1
entity: floor
project: acme
session: acme-dev
coordinator: crew-lead
operator: crew-lead
workspace:
  mode: shared
seats:
  - name: crew-lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: worker-1
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: worker-2
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: jules-1
    role: builder
    cli: jules
    vendor: google
    model: Gemini Pro
    version: "4.0"
    launch: jules
  - name: owner-pane
    role: human-observer
    human: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;

const PANES: Record<string, string> = {
  'crew-lead': 'w1',
  'worker-1': 'w2',
  'jules-1': 'w3',
  'owner-pane': 'w4',
  'worker-2': 'w5',
};

const fine = { loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 };

type Fixture = { base: string; root: string; home: string; file: string; team: TeamFile; text: string };

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(text = TEAM): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-status-events-watch-')));
  made.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true });
  execSync('git init -q -b main', { cwd: root, stdio: 'ignore' });
  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(file, text);
  const parsed = validateTeamFile(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  enableSignedHistory(root, home);
  return { base, root, home, file, team: parsed.team, text };
}

/** One live scene: the named seats at the given herdr statuses, in their fixed panes. */
function scene(statuses: Record<string, string>): Live {
  const agents: HerdrAgent[] = [];
  const screens: Record<string, string> = {};
  for (const [name, status] of Object.entries(statuses)) {
    const workspace = PANES[name] ?? name;
    agents.push({
      name,
      agent: name.startsWith('jules') ? 'jules' : 'claude',
      pane: `${workspace}:p1`,
      workspace,
      status,
      cwd: null,
    });
    screens[`${workspace}:p1`] = '';
  }
  return { running: true, agents, workspaces: agents.map((one) => ({ id: one.workspace, label: one.name ?? '' })), screens };
}

function watchSources(fixture: Fixture, scenes: Live[], statusSource: StatusSource, typed: string[], notified: string[]): WatchSources {
  let index = 0;
  let clock = Date.parse('2026-10-19T05:00:00Z');
  // Daemon-only watch: the hosted loop is the pass that still raises the seat events.
  return withHostedLoop({
    live: () => scenes[Math.min(index, scenes.length - 1)]!,
    machine: () => fine,
    standing: (root) => verifiedOf(fixture.team, fixture.text, root),
    readChecks: () => [],
    screen: () => '',
    status: () => 'idle',
    foreground: () => ['claude'],
    typeText: (pane, text) => {
      typed.push(`${pane} ${text}`);
      return true;
    },
    pressEnter: (pane) => {
      typed.push(`${pane} enter`);
      return true;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    notify: (text) => notified.push(text),
    now: () => new Date(clock),
    wait: async (seconds) => {
      clock += seconds * 1000;
      index += 1;
      return index < scenes.length;
    },
    alive: () => false,
    pid: 4242,
    home: fixture.home,
    statusSource,
  });
}

function readLog(fixture: Fixture) {
  const read = readEvents(fixture.team.project, fixture.root, fixture.home);
  if (!read.ok) throw new Error(read.reason);
  return read;
}

describe('the watch pass raises seat status events', () => {
  test('the hosted watch types nothing at a proven Codex seat\'s rate-limit model chooser', async () => {
    // The seat's pane is proven its own, as the removed auto-answer required: the watch still
    // presses no key. The chooser is the lead's to answer (test/blocked-prompt-notice.test.ts).
    const from = TEAM.indexOf('  - name: worker-1');
    const to = TEAM.indexOf('  - name: worker-2');
    const fixture = makeFixture(TEAM.slice(0, from) + `  - name: worker-1
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.2"
    launch: codex
` + TEAM.slice(to));
    const session = fixture.team.session;
    const pane = 'w2:p1';
    const live = scene({ 'crew-lead': 'idle', 'worker-1': 'blocked' });
    live.agents[1]!.agent = 'codex';
    live.screens[pane] = codexChoiceFrame(1);
    updateState(join(fixture.root, '.agents'), (state) => {
      const current = (state.sessions[session] ??= emptySession());
      current.seats['worker-1'] = {
        pane, stage: 'ready', pane_shell: 100, pane_shell_start: 10,
        launched: { shell: 100, cli: [101], cli_start: [11] },
      };
    });
    const typed: string[] = [];
    const sources = watchSources(fixture, [live], {
      waitStatus: async () => ({ outcome: 'timeout', at: 0 }),
    }, typed, []);
    sources.screen = () => live.screens[pane]!;
    sources.keyOwner = {
      agents: () => [{ name: 'worker-1', pane }],
      processes: () => ({ shell: 100, foreground: [101] }),
      processStart: (pid) => pid === 100 ? 10 : pid === 101 ? 11 : null,
    };
    sources.sendKey = (target, key) => { typed.push(`${target} ${key}`); return true; };
    sources.typedWake = async (target) => { typed.push(`${target} wake`); return { delivered: false } as never; };
    sources.clearWakeLine = async (target) => { typed.push(`${target} clear`); return null; };
    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runWatch(['--file', fixture.file], io, sources), io.err).toBe(0);
    expect(typed.filter((line) => line.startsWith(`${pane} `))).toEqual([]);
    expect(io.out + io.err).not.toContain('kept its current Codex model');
  });

  test('a fresh quota frame prevents a due idle alarm before a token mark exists', async () => {
    const fixture = makeFixture();
    const session = fixture.team.session;
    upsertTeam(fixture.home, teamIdOf(fixture.root), {
      project: fixture.team.project, entity: 'floor', root: fixture.root, session, lifecycle: 'running',
      roster: [{ seat: 'crew-lead', agent: 'agt_crewlead0000', role: 'coordinator', leads: true }],
    });
    let clock = Date.parse('2026-10-19T05:00:00Z');
    const mailbox = join(fixture.root, '.agents', 'send-drops', session, 'worker-1');
    const id = '0bdee753-30e2-4c7f-bdc8-3d3cd54a233f';
    mkdirSync(mailbox, { recursive: true });
    writeFileSync(join(mailbox, id), JSON.stringify(signRecord({
      kind: 'message', id, root: fixture.root, session, to: 'worker-1', to_id: null,
      from: 'crew-lead', from_id: null, at: new Date(clock).toISOString(),
      body: 'A task waits.', rule: 'test', thread: id,
    }, fixture.home, { stamp: false })));
    const idle = scene({ 'crew-lead': 'idle', 'worker-1': 'idle' });
    const quota = scene({ 'crew-lead': 'idle', 'worker-1': 'idle' });
    quota.screens['w2:p1'] = 'Usage limit reached';
    const sources = watchSources(fixture, [idle, quota], {
      waitStatus: async () => ({ outcome: 'timeout', at: 0 }),
    }, [], []);
    const wait = sources.wait!;
    sources.now = () => new Date(clock);
    sources.wait = async (seconds, signal) => {
      clock += (fixture.team.watch.teamIdle + 1) * 1000;
      return wait(seconds, signal);
    };

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runWatch(['--file', fixture.file], io, sources), io.err).toBe(0);
    const alarms = waitingAlarms(fixture.home).filter((alarm) => alarm.payload.id.startsWith('evt-team-idle-'));
    expect(alarms.some((alarm) => alarm.payload.text.includes('worker-1 (unread mail)'))).toBe(false);
  });

  test('blocked then working raise seat.at-prompt and seat.unblocked, signed, and only for that seat', async () => {
    const fixture = makeFixture();
    const typed: string[] = [];
    const notified: string[] = [];
    const statusSource: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: 0 };
      },
      promptKind: () => 'permission',
    };
    const sources = watchSources(
      fixture,
      [
        scene({ 'crew-lead': 'idle', 'worker-1': 'blocked', 'jules-1': 'working', 'owner-pane': 'working' }),
        scene({ 'crew-lead': 'idle', 'worker-1': 'working', 'jules-1': 'working', 'owner-pane': 'working' }),
      ],
      statusSource,
      typed,
      notified,
    );

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runWatch(['--file', fixture.file], io, sources), io.err).toBe(0);

    const log = readLog(fixture);
    expect(log.unverified).toBe(0);
    for (const record of log.events) expect(verifySignedEvent(record, fixture.home)).toBe(true);

    const worker = log.events.filter((record) => record.payload.seat === 'worker-1');
    expect(worker.map((record) => record.payload.kind)).toEqual(['seat.at-prompt', 'seat.unblocked']);
    expect(worker[0]?.payload.prompt).toBe('permission');
    // The human seat and the profile with an unreliable herdr status raise nothing.
    expect(log.events.some((record) => record.payload.seat === 'owner-pane')).toBe(false);
    expect(log.events.some((record) => record.payload.seat === 'jules-1')).toBe(false);
    // The pass is read-only: nothing was typed or pressed into a pane.
    expect(typed).toEqual([]);
  });

  test('unknown raises nothing, and repeated identical statuses raise one event each', async () => {
    const fixture = makeFixture();
    const typed: string[] = [];
    const statusSource: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: 0 };
      },
      promptKind: () => 'question',
    };
    const sources = watchSources(
      fixture,
      [
        scene({ 'crew-lead': 'idle', 'worker-1': 'unknown', 'jules-1': 'working', 'owner-pane': 'idle' }),
        scene({ 'crew-lead': 'idle', 'worker-1': 'done', 'jules-1': 'working', 'owner-pane': 'idle' }),
        scene({ 'crew-lead': 'idle', 'worker-1': 'done', 'jules-1': 'working', 'owner-pane': 'idle' }),
      ],
      statusSource,
      typed,
      [],
    );

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runWatch(['--file', fixture.file], io, sources), io.err).toBe(0);

    const log = readLog(fixture);
    const worker = log.events.filter((record) => record.payload.seat === 'worker-1');
    expect(worker.map((record) => record.payload.kind)).toEqual(['seat.done']);
    expect(typed).toEqual([]);
  });

  test('a human seat is never asked for a prompt kind and never waited on', async () => {
    const fixture = makeFixture();
    let promptReads = 0;
    const statusSource: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: 0 };
      },
      promptKind: () => {
        promptReads += 1;
        return 'trust';
      },
    };
    const sources = watchSources(
      fixture,
      [scene({ 'crew-lead': 'idle', 'worker-1': 'working', 'jules-1': 'working', 'owner-pane': 'blocked' })],
      statusSource,
      [],
      [],
    );

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runWatch(['--file', fixture.file], io, sources), io.err).toBe(0);
    expect(promptReads).toBe(0);
    expect(readLog(fixture).events.some((record) => record.payload.seat === 'owner-pane')).toBe(false);
  });
});

describe('the pass follows the live pane set', () => {
  test('a seat that appears between passes delivers its status event without starting per-seat waiters', async () => {
    const fixture = makeFixture();
    const waits: string[] = [];
    const statusSource: StatusSource = {
      waitStatus(seat, _target, _timeoutMs, signal) {
        waits.push(seat.name);
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve({ outcome: 'timeout' as const, at: 0 }), { once: true });
        });
      },
      promptKind: () => 'unknown',
    };
    const sources = watchSources(
      fixture,
      [
        scene({ 'crew-lead': 'idle', 'worker-1': 'idle' }),
        scene({ 'crew-lead': 'idle', 'worker-1': 'idle', 'worker-2': 'done' }),
      ],
      statusSource,
      [],
      [],
    );

    const io = testIo(fixture.root, { kind: 'owner' });
    expect(await runWatch(['--file', fixture.file], io, sources), io.err).toBe(0);

    // 6922c7ea43 / src/commands/watch.ts:1601: watch starts no per-seat waiter loop;
    // status for a seat appearing between passes still lands through the pass observation.
    expect(waits).toEqual([]);
    const worker2 = readLog(fixture).events.filter((record) => record.payload.seat === 'worker-2');
    expect(worker2.map((record) => record.payload.kind)).toEqual(['seat.done']);
  });
});

describe('the assigned-work gate on seat.idle', () => {
  test('a message drop is assigned work; sidecars and the startup brief are not, and a lead never raises seat.idle', () => {
    const fixture = makeFixture();
    const agents = join(fixture.root, '.agents');
    const dropDir = join(agents, 'send-drops', 'acme-dev', 'worker-1');
    mkdirSync(dropDir, { recursive: true });
    const leadDropDir = join(agents, 'send-drops', 'acme-dev', 'crew-lead');
    mkdirSync(leadDropDir, { recursive: true });
    const briefId = '0f0f0f0f-0000-4000-8000-000000000001';
    updateState(agents, (state) => {
      const current = (state.sessions['acme-dev'] ??= emptySession());
      current.briefs = { 'worker-1': { id: briefId, at: new Date(0).toISOString() } };
    });
    writeFileSync(join(leadDropDir, 'drop-2'), 'x');

    let clock = Date.parse('2026-10-19T06:00:00Z');
    const engine = createSeatStatusEngine({
      team: fixture.team,
      session: 'acme-dev',
      root: fixture.root,
      home: fixture.home,
      now: () => clock,
      idleThresholdSeconds: 60,
    });
    engine.observeSync('worker-1', 'idle', clock, 'w2:p1');
    engine.observeSync('crew-lead', 'idle', clock, 'w1:p1');
    clock += 120_000;
    // A work nudge, a delivery sidecar and the startup brief are not assigned work.
    writeFileSync(join(dropDir, 'work-nudge'), 'x');
    writeFileSync(join(dropDir, 'old.pending'), 'x');
    writeFileSync(join(dropDir, briefId), 'x');
    expect(engine.tickSync(clock).filter((ev) => ev.input.kind === 'seat.idle')).toEqual([]);
    expect(engine.drainNudges()).toEqual([]);

    // An unacked message drop is assigned work for the worker; the lead's own drop still raises nothing.
    writeFileSync(join(dropDir, 'drop-1'), 'x');
    const idle = engine.tickSync(clock).filter((ev) => ev.input.kind === 'seat.idle');
    expect(idle.map((ev) => ev.input.seat)).toEqual(['worker-1']);
    expect(idle[0]!.recipients).toEqual(new Set(['crew-lead']));
    expect(engine.drainNudges()).toEqual(['worker-1']);
  });
});

describe('a status waiter is started for eligible seats', () => {
  test('one waiter per eligible seat: no human seat, no herdr-unreliable profile', async () => {
    const fixture = makeFixture();
    const waits: { seat: string; target: string }[] = [];
    const engine = createSeatStatusEngine({
      team: fixture.team,
      root: fixture.root,
      home: fixture.home,
      source: {
        async waitStatus(seat, target: StatusTarget) {
          waits.push({ seat: seat.name, target: 'is' in target ? `is:${target.is}` : `not:${target.not}` });
          return { outcome: 'timeout', at: 0 };
        },
      },
    });

    const pool = engine.startWaiters(
      { 'crew-lead': 'w1:p1', 'worker-1': 'w2:p1', 'jules-1': 'w3:p1', 'owner-pane': 'w4:p1' },
      { maxIterations: 1, timeoutMs: 10 },
    );
    await pool.done;

    expect(waits.map((one) => one.seat).sort()).toEqual(['crew-lead', 'worker-1']);
    expect(waits.every((one) => one.target === 'not:unknown')).toBe(true);
    expect(readLog(fixture).events).toEqual([]);
  });
});
