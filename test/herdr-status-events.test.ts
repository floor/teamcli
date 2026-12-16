import { enableSignedHistory } from './signed-history-fixture.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { isEventKind, EVENT_KINDS, OWNER_PROMPT_KINDS } from '../src/bus/kinds.ts';
import { appendEvent, readEvents, verifySignedEvent, type SignedEventRecord } from '../src/bus/log.ts';
import { realWatchSources, runWatch, type WatchSources } from '../src/commands/watch.ts';
import { withHostedLoop } from './helpers/hosted-watch.ts';
import { EVENT_ROUTING_DEFAULTS } from '../src/policy/events.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { TeamFile } from '../src/file/types.ts';
import {
  parseWaitAgentStatusOutput,
  setHerdrWaitExec,
  waitAgentStatus,
} from '../src/herdr.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signRecord } from '../src/send/record.ts';
import { emptySession, updateState } from '../src/state.ts';
import {
  classifyPromptKind,
  createSeatStatusEngine,
  herdrStatusSource,
  isScreenVerifiedStatusCli,
  isStatusWaiterSeat,
  reconcileStatusWithScreen,
  seatHasAssignedWorkOnDisk,
  shouldReadScreenForStatus,
  type PromptKind,
  type StatusSource,
  type StatusTarget,
} from '../src/watch/status-events.ts';
import { testIo } from './helpers.ts';
import type { WorkPushRequest } from '../src/watch/dispatch.ts';

const dirs: string[] = [];

function makeScratch(): { base: string; root: string; entityRoot: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-herdr-status-events-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const entityRoot = join(base, 'entity-repo');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(entityRoot, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  enableSignedHistory(root, home, TEAM_YAML);
  enableSignedHistory(entityRoot, home);
  return { base, root, entityRoot, home };
}

function readVerifiedLog(project: string, root: string, home: string): SignedEventRecord[] {
  const res = readEvents(project, root, home);
  if (!res.ok) throw new Error(res.reason);
  expect(res.unverified).toBe(0);
  for (const record of res.events) {
    expect(verifySignedEvent(record, home)).toBe(true);
  }
  return res.events;
}

afterEach(() => {
  setHerdrWaitExec(null);
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const TEAM_YAML = `format: 1
entity: floor
project: acme
session: acme-dev
coordinator: crew-lead
operator: op-1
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
  - name: op-1
    role: operator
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

function parseTeam(yaml = TEAM_YAML): TeamFile {
  const res = validateTeamFile(yaml);
  if (!res.ok) throw new Error(JSON.stringify(res.errors));
  return res.team;
}

const RULE = '─'.repeat(40);
const STATUS = '  main · …/acme · Opus 5.5 · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const PERMISSION_SCREEN = `Bash command\n\n  rm -rf build\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently\n\nEsc to cancel · Tab to amend\n`;
const TRUST_SCREEN = `Do you trust this folder?\n❯ 1. Yes, proceed\n  2. No, exit\n\nEnter to confirm · Esc to cancel`;
const QUESTION_SCREEN = `Which branch should this start from?\n\n❯ 1. main\n  2. next\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n`;
const GUARD_SCREEN = `team guard hook blocked command: forbidden flags\nAllow guard prompt to proceed? [y/N]\n`;
const LOGIN_SCREEN = `Session expired. Please sign in to authenticate your account.\n`;
const IDLE_SCREEN = `● Done.\n\n${RULE}\n❯ \n${RULE}\n${STATUS}\n`;

describe('herdr agent wait CLI integration and output parser', () => {
  test('parses matched status change, timeout, and error outputs from herdr wait agent-status', () => {
    const matched = parseWaitAgentStatusOutput(
      0,
      '{"event":"pane.agent_status_changed","data":{"pane_id":"w2:p1","workspace_id":"w2","agent_status":"done","agent":"claude","display_agent":"Claude Opus 5.5"}}\n',
      '',
      'w2:p1',
      'done',
    );
    expect(matched).toEqual({
      outcome: 'changed',
      status: 'done',
      pane: 'w2:p1',
      workspace: 'w2',
      agent: 'claude',
    });

    const timedOut = parseWaitAgentStatusOutput(
      1,
      '',
      'timed out waiting for agent status change\n',
      'w2:p1',
      'done',
    );
    expect(timedOut).toEqual({ outcome: 'timeout' });

    const invalidPane = parseWaitAgentStatusOutput(
      1,
      '{"id":"cli:pane:get","error":{"code":"not_found","message":"pane w99:p1 not found"}}\n',
      '',
      'w99:p1',
      'blocked',
    );
    expect(invalidPane.outcome).toBe('error');
  });

  test('parses the herdr 0.9.5 `agent wait` match and timeout shapes', () => {
    expect(parseWaitAgentStatusOutput(
      0,
      '{"id":"cli:agent:wait","result":{"agent":{"agent":"claude","agent_status":"done","pane_id":"w2:p1","workspace_id":"w2"},"type":"agent_info"}}\n',
      '',
      'w2:p1',
      'working',
    )).toEqual({ outcome: 'changed', status: 'done', pane: 'w2:p1', workspace: 'w2', agent: 'claude' });
    expect(parseWaitAgentStatusOutput(
      1,
      '{"error":{"code":"timeout","message":"timed out waiting for agent status"},"id":"cli:agent:wait"}\n',
      '',
      'w2:p1',
      'done',
    )).toEqual({ outcome: 'timeout' });
  });

  test('waitAgentStatus passes session, pane, states, and timeout to herdr and herdrStatusSource waits with one client', async () => {
    const seenArgs: string[][] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    setHerdrWaitExec(async (args) => {
      seenArgs.push(args);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      const requested = args[args.indexOf('--until') + 1];
      try {
        return {
          code: 0,
          stdout: JSON.stringify({ id: 'cli:agent:wait', result: { agent: {
            pane_id: 'w1:p1', workspace_id: 'w1', agent_status: seenArgs.length === 1 ? requested : 'done', agent: 'claude',
          } } }),
          stderr: '',
        };
      } finally {
        inFlight -= 1;
      }
    });

    const direct = await waitAgentStatus('w1:p1', 'blocked', 5000, 'acme-dev');
    expect(direct).toEqual({
      outcome: 'changed',
      status: 'blocked',
      pane: 'w1:p1',
      workspace: 'w1',
      agent: 'claude',
    });
    expect(seenArgs[0]).toEqual([
      '--session',
      'acme-dev',
      'agent',
      'wait',
      'w1:p1',
      '--until',
      'blocked',
      '--timeout',
      '5000',
    ]);

    const source = herdrStatusSource({ session: 'acme-dev', now: () => 1_700_000_000_000 });
    const waited = await source.waitStatus(
      { name: 'worker-1', pane: 'w1:p1', cli: 'claude-code' },
      { not: 'working' },
      60_000,
    );
    expect(waited).toEqual({
      outcome: 'changed',
      status: 'done',
      at: 1_700_000_000_000,
    });
    // Strictly ONE herdr client process per seat, waiting for every other state for the whole timeout.
    expect(maxInFlight).toBe(1);
    expect(seenArgs.slice(1)).toEqual([[
      '--session', 'acme-dev', 'agent', 'wait', 'w1:p1',
      '--until', 'blocked', '--until', 'done', '--until', 'idle', '--timeout', '60000',
    ]]);
  });
});

describe('status-to-event mapping table and screen-module boundaries', () => {
  test('seat.unblocked is registered in EVENT_KINDS and routed to lead and operator by default', () => {
    expect(EVENT_KINDS).toContain('seat.unblocked');
    expect(isEventKind('seat.unblocked')).toBe(true);
    expect(EVENT_ROUTING_DEFAULTS['seat.unblocked']).toEqual(['lead', 'operator']);
  });

  test('classifyPromptKind distinguishes permission, trust, question, guard, login, and unknown', () => {
    expect(classifyPromptKind('claude-code', PERMISSION_SCREEN)).toBe('permission');
    expect(classifyPromptKind('claude-code', TRUST_SCREEN)).toBe('trust');
    expect(classifyPromptKind('claude-code', QUESTION_SCREEN)).toBe('question');
    expect(classifyPromptKind('claude-code', GUARD_SCREEN)).toBe('guard');
    expect(classifyPromptKind('claude-code', LOGIN_SCREEN)).toBe('login');
    expect(classifyPromptKind('claude-code', IDLE_SCREEN)).toBe('unknown');
    expect(classifyPromptKind('claude-code', undefined)).toBe('unknown');
  });

  test('maps blocked -> seat.at-prompt (with prompt kind), working after blocked -> seat.unblocked, done -> seat.done, idle past N -> seat.idle once per stretch, unknown -> no event', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    let clock = 1_700_000_000_000;
    let promptKindCalls = 0;
    const currentPromptKind: PromptKind = 'permission';

    const source: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: clock };
      },
      promptKind() {
        promptKindCalls += 1;
        return currentPromptKind;
      },
    };

    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      source,
      now: () => clock,
      idleThresholdSeconds: 300,
      promptEscalationSeconds: 300,
      graceMs: 120_000,
      assignedSeats: ['worker-1'],
    });

    // 1. `working` initially -> no event, screen not read.
    const s1 = await engine.observe('worker-1', 'working', clock);
    expect(s1.events).toHaveLength(0);
    expect(promptKindCalls).toBe(0);

    // 2. `blocked` -> `seat.at-prompt` with `prompt: 'permission'`; screen read ONCE via `promptKind`.
    clock += 5_000;
    const s2 = await engine.observe('worker-1', 'blocked', clock);
    expect(promptKindCalls).toBe(1);
    expect(s2.events).toHaveLength(1);
    expect(s2.events[0]!.input.kind).toBe('seat.at-prompt');
    expect(s2.events[0]!.input.seat).toBe('worker-1');
    expect(s2.events[0]!.input.prompt).toBe('permission');
    expect(s2.events[0]!.recipients).toEqual(new Set(['crew-lead', 'op-1']));
    expect(s2.events[0]!.notifiedOwner).toBe(false);

    // 3. `working` after `blocked` -> `seat.unblocked` (closes the open at-prompt notice).
    clock += 10_000;
    const s3 = await engine.observe('worker-1', 'working', clock);
    expect(promptKindCalls).toBe(1); // Not called again on working
    expect(s3.events).toHaveLength(1);
    expect(s3.events[0]!.input.kind).toBe('seat.unblocked');
    expect(s3.events[0]!.input.seat).toBe('worker-1');
    expect(s3.events[0]!.recipients).toEqual(new Set(['crew-lead', 'op-1']));

    // 4. `done` -> `seat.done` ("worker-1 finished its turn").
    clock += 20_000;
    const s4 = await engine.observe('worker-1', 'done', clock);
    expect(promptKindCalls).toBe(1); // Not called on done
    expect(s4.events).toHaveLength(1);
    expect(s4.events[0]!.input.kind).toBe('seat.done');
    expect(s4.events[0]!.input.reason).toBe('worker-1 finished its turn');
    expect(s4.events[0]!.recipients).toEqual(new Set(['crew-lead', 'op-1']));

    // 5. `idle` after `done` -> `seat.seen` (a person looked), told to nobody; no seat.idle yet.
    clock += 60_000;
    const s5 = await engine.observe('worker-1', 'idle', clock);
    expect(s5.events).toHaveLength(1);
    expect(s5.events[0]!.input.kind).toBe('seat.seen');
    expect(s5.events[0]!.recipients).toEqual(new Set());
    expect(s5.nudgeDue).toBe(false);

    // 6. `idle` at N (300s since turn finished) -> `seat.idle` once + one nudge due, routed to lead.
    clock += 240_000;
    const s6 = await engine.observe('worker-1', 'idle', clock);
    expect(s6.events).toHaveLength(1);
    expect(s6.events[0]!.input.kind).toBe('seat.idle');
    expect(s6.events[0]!.input.seat).toBe('worker-1');
    expect(s6.events[0]!.recipients).toEqual(new Set(['crew-lead']));
    expect(s6.nudgeDue).toBe(true);

    // 7. Staying `idle` for another 300s in the SAME stretch -> never repeated!
    clock += 300_000;
    const s7 = await engine.observe('worker-1', 'idle', clock);
    expect(s7.events).toHaveLength(0);
    expect(s7.nudgeDue).toBe(false);
    const tickIdle = await engine.tick(clock + 300_000);
    expect(tickIdle).toHaveLength(0);

    // 8. `unknown` -> no event, logged.
    const logs: string[] = [];
    const engineWithLog = createSeatStatusEngine({
      team,
      source,
      onLog: (seat, msg) => logs.push(`${seat}|${msg}`),
    });
    const sUnknown = await engineWithLog.observe('worker-1', 'unknown', clock);
    expect(sUnknown.events).toHaveLength(0);
    expect(logs).toEqual(['worker-1|worker-1: herdr reports the status "unknown"']);

    // 9. Verify durable signed records in `events.jsonl` — one per transition (5 total).
    expect(promptKindCalls).toBe(1);
    const records = readVerifiedLog('acme', root, home);
    expect(records.map((r) => r.payload.kind)).toEqual([
      'seat.at-prompt',
      'seat.unblocked',
      'seat.done',
      'seat.seen',
      'seat.idle',
    ]);
  });

  test('done then idle is seen: one record for people, told to nobody, and the idle stretch the finished turn began runs on', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    let clock = 1_700_000_000_000;
    const source: StatusSource = { async waitStatus() { return { outcome: 'timeout', at: clock }; } };
    const engine = createSeatStatusEngine({
      team, root, home, source, now: () => clock,
      idleThresholdSeconds: 300, promptEscalationSeconds: 300, graceMs: 120_000, assignedSeats: ['worker-1', 'crew-lead'],
    });
    await engine.observe('worker-1', 'working', clock);
    const finished = clock + 1_000;
    clock = finished;
    expect((await engine.observe('worker-1', 'done', clock)).events.map((e) => e.input.kind)).toEqual(['seat.done']);
    clock += 30_000;
    const seen = await engine.observe('worker-1', 'idle', clock);
    expect(seen.events.map((e) => e.input.kind)).toEqual(['seat.seen']);
    expect(seen.events[0]!.recipients).toEqual(new Set());
    expect(seen.nudgeDue).toBe(false);
    // The idle window still counts from the finished turn, not from the look: one seat.idle at
    // finished + 300 s, never a second episode for the same stretch.
    clock = finished + 299_000;
    expect((await engine.observe('worker-1', 'idle', clock)).events).toEqual([]);
    clock = finished + 300_000;
    expect((await engine.observe('worker-1', 'idle', clock)).events.map((e) => e.input.kind)).toEqual(['seat.idle']);
    clock += 600_000;
    expect((await engine.observe('worker-1', 'idle', clock)).events).toEqual([]);
    // A lead seen the same way is told nothing either.
    await engine.observe('crew-lead', 'done', clock);
    const leadSeen = await engine.observe('crew-lead', 'idle', clock + 1_000);
    expect(leadSeen.events.map((e) => e.input.kind)).toEqual(['seat.seen']);
    expect(leadSeen.events[0]!.recipients).toEqual(new Set());
  });

  test('a native-held seat publishes no legacy seat.idle and no nudge; the stretch starts afresh when the hold lifts', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    let clock = 1_700_000_000_000;
    let held = true;
    const source: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: clock };
      },
      promptKind() {
        return 'unknown' as PromptKind;
      },
    };
    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      source,
      now: () => clock,
      idleThresholdSeconds: 300,
      promptEscalationSeconds: 300,
      graceMs: 120_000,
      assignedSeats: ['worker-1'],
      nativeHeld: () => (held ? new Set(['worker-1']) : new Set()),
    });

    await engine.observe('worker-1', 'working', clock);
    clock += 600_000;
    const stillHeld = await engine.observe('worker-1', 'idle', clock);
    // The screen says idle for ten minutes, but the native store says the seat is not: no
    // screen-derived idle record is written and nothing is nudged.
    expect(stillHeld.events).toEqual([]);
    expect(stillHeld.nudgeDue).toBe(false);
    expect(await engine.tick(clock)).toEqual([]);

    // The hold lifts: the old stretch was dropped, so the window must pass again from here.
    held = false;
    clock += 1_000;
    const freed = await engine.observe('worker-1', 'idle', clock);
    expect(freed.events).toEqual([]);
    expect(freed.nudgeDue).toBe(false);
    clock += 301_000;
    const after = await engine.observe('worker-1', 'idle', clock);
    expect(after.events.map((ev) => ev.input.kind)).toEqual(['seat.idle']);
    expect(after.nudgeDue).toBe(true);
  });
});

describe('lead-first prompt escalation and clearance', () => {
  test('lead blocked escalates immediately to entity orchestrator and owner with mailbox record and desktop notification', async () => {
    const { root, entityRoot, home } = makeScratch();
    const team = parseTeam();

    // Register the entity's own team (`project === entity === 'floor'`) so `readEntityOrchestrator` resolves it.
    upsertTeam(home, teamIdOf(entityRoot), {
      project: 'floor',
      entity: 'floor',
      session: 'floor-hq',
      root: entityRoot,
      roster: [{ agent: 'agt_entitylead00', seat: 'entity-lead', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    upsertTeam(home, teamIdOf(root), {
      project: 'acme',
      entity: 'floor',
      session: 'acme-dev',
      root,
      roster: [{ agent: 'agt_crewlead0000', seat: 'crew-lead', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });

    const notifications: string[] = [];
    const source: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: 1_000 };
      },
      promptKind: () => 'permission',
      notify(title, body) {
        notifications.push(`${title}: ${body}`);
      },
    };

    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      source,
      now: () => 1_000,
    });

    const step = await engine.observe('crew-lead', 'blocked', 1_000);
    expect(step.events).toHaveLength(1);
    const ev = step.events[0]!;
    expect(ev.input.kind).toBe('seat.at-prompt');
    expect(ev.input.to).toBe('owner');
    expect(ev.notifiedOwner).toBe(true);
    expect(ev.recipients.has('owner')).toBe(true);
    expect(ev.recipients.has('entity-lead')).toBe(true);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain('crew-lead waits at a permission prompt');
    expect(ev.escalatedMailboxPaths).toHaveLength(1);
    expect(existsSync(ev.escalatedMailboxPaths[0]!)).toBe(true);
  });

  test('non-lead blocked notifies lead at once, escalates after prompt_escalation_seconds if un-cleared, and cancels escalation if working arrives in time', async () => {
    const { root, entityRoot, home } = makeScratch();
    const team = parseTeam();

    upsertTeam(home, teamIdOf(entityRoot), {
      project: 'floor',
      entity: 'floor',
      session: 'floor-hq',
      root: entityRoot,
      roster: [{ agent: 'agt_entitylead00', seat: 'entity-lead', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });
    upsertTeam(home, teamIdOf(root), {
      project: 'acme',
      entity: 'floor',
      session: 'acme-dev',
      root,
      roster: [{ agent: 'agt_crewlead0000', seat: 'crew-lead', role: 'coordinator', leads: true }],
      lifecycle: 'running',
    });

    let clock = 10_000;
    const notifications: string[] = [];
    const source: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: clock };
      },
      promptKind: () => 'trust',
      notify(title, body) {
        notifications.push(`${title}: ${body}`);
      },
    };

    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      source,
      now: () => clock,
      promptEscalationSeconds: 300,
    });

    // Case A: worker-1 enters `blocked`, then clears to `working` after 120s (before 300s).
    const blocked1 = await engine.observe('worker-1', 'blocked', clock);
    expect(blocked1.events).toHaveLength(1);
    expect(blocked1.events[0]!.input.kind).toBe('seat.at-prompt');
    expect(blocked1.events[0]!.recipients).toEqual(new Set(['crew-lead', 'op-1']));
    expect(blocked1.events[0]!.notifiedOwner).toBe(false);
    expect(notifications).toHaveLength(0);

    clock += 120_000;
    const unblocked1 = await engine.observe('worker-1', 'working', clock);
    expect(unblocked1.events).toHaveLength(1);
    expect(unblocked1.events[0]!.input.kind).toBe('seat.unblocked');

    // Advancing past 300s after clearing produces NO escalation.
    clock += 300_000;
    const afterClear = await engine.tick(clock);
    expect(afterClear).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // Case B: worker-1 enters `blocked` again (past grace) and stays blocked for 300s.
    clock += 200_000;
    const blocked2 = await engine.observe('worker-1', 'blocked', clock);
    expect(blocked2.events).toHaveLength(1);
    expect(blocked2.events[0]!.input.kind).toBe('seat.at-prompt');
    expect(notifications).toHaveLength(0);

    // At 299s: still within the lead's window.
    clock += 299_000;
    expect(await engine.tick(clock)).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // At 300s: escalates to entity orchestrator and owner with desktop notification and mailbox record.
    clock += 1_000;
    const escalated = await engine.tick(clock);
    expect(escalated).toHaveLength(1);
    expect(escalated[0]!.input.kind).toBe('seat.prompt-escalated');
    expect(escalated[0]!.input.seat).toBe('worker-1');
    expect(escalated[0]!.notifiedOwner).toBe(true);
    expect(escalated[0]!.recipients).toEqual(new Set(['entity-lead', 'owner']));
    expect(escalated[0]!.escalatedMailboxPaths).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain('worker-1 is still at a trust prompt after 5 minutes');

    // Subsequent ticks in the same prompt spell do not re-escalate.
    clock += 60_000;
    expect(await engine.tick(clock)).toHaveLength(0);
    expect(notifications).toHaveLength(1);
  });
});

describe('flicker grace, waiter timeout, unreliable herdr (jules), human seats, and error resilience', () => {
  test('flicker (blocked -> working -> blocked within the 1-pass grace) produces one seat.at-prompt event, not two', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    let clock = 1_000_000;
    let promptReads = 0;

    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      graceMs: 120_000,
      source: {
        async waitStatus() {
          return { outcome: 'timeout', at: clock };
        },
        promptKind() {
          promptReads += 1;
          return 'permission';
        },
      },
      now: () => clock,
    });

    const first = await engine.observe('worker-1', 'blocked', clock);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]!.input.kind).toBe('seat.at-prompt');
    expect(promptReads).toBe(1);

    // 2 seconds later: brief flicker to `working` and back to `blocked` within the 120s grace window.
    clock += 2_000;
    const mid = await engine.observe('worker-1', 'working', clock);
    expect(mid.events.map((e) => e.input.kind)).toEqual(['seat.unblocked']);

    clock += 2_000;
    const second = await engine.observe('worker-1', 'blocked', clock);
    expect(second.events).toHaveLength(0);
    expect(promptReads).toBe(1);

    const log = readVerifiedLog('acme', root, home);
    expect(log.filter((r) => r.payload.kind === 'seat.at-prompt')).toHaveLength(1);
  });

  test('waitStatus timeout re-arms the waiter without emitting a transition event', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    let waitCalls = 0;
    const targets: StatusTarget[] = [];

    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      source: {
        async waitStatus(_seat, target) {
          waitCalls += 1;
          targets.push(target);
          if (waitCalls === 1) {
            return { outcome: 'changed', status: 'working', at: 1_000 };
          }
          if (waitCalls === 2) {
            return { outcome: 'timeout', at: 31_000 };
          }
          return { outcome: 'changed', status: 'done', at: 45_000 };
        },
      },
    });

    const step1 = await engine.waitSeatOnce('worker-1', 30_000, 'w2:p1');
    expect(step1.outcome).toBe('changed');
    expect(step1.status).toBe('working');
    expect(step1.rearmed).toBe(true);
    expect(step1.events).toHaveLength(0);

    // Timeout on the second wait: re-arms without emitting any event.
    const step2 = await engine.waitSeatOnce('worker-1', 30_000, 'w2:p1');
    expect(step2.outcome).toBe('timeout');
    expect(step2.status).toBe('working');
    expect(step2.rearmed).toBe(true);
    expect(step2.events).toHaveLength(0);
    expect(targets[1]).toEqual({ not: 'working' });

    // Next wait after re-arming catches the `done` transition and emits `seat.done`.
    const step3 = await engine.waitSeatOnce('worker-1', 30_000, 'w2:p1');
    expect(step3.outcome).toBe('changed');
    expect(step3.status).toBe('done');
    expect(step3.rearmed).toBe(true);
    expect(step3.events.map((e) => e.input.kind)).toEqual(['seat.done']);
    expect(readVerifiedLog('acme', root, home).map((r) => r.payload.kind)).toEqual(['seat.done']);
  });

  test('herdr_status: unreliable CLI (jules) is skipped by herdr waiters and keeps the screen module', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    const julesSeat = team.seats.find((s) => s.name === 'jules-1')!;
    const claudeSeat = team.seats.find((s) => s.name === 'worker-1')!;

    expect(isStatusWaiterSeat(julesSeat)).toBe(false);
    expect(isStatusWaiterSeat(claudeSeat)).toBe(true);
    expect(shouldReadScreenForStatus(julesSeat, 'working', true)).toBe(true);
    expect(shouldReadScreenForStatus(claudeSeat, 'working', true)).toBe(false);
    expect(shouldReadScreenForStatus(claudeSeat, 'blocked', true)).toBe(true);

    let waitCalls = 0;
    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      idleThresholdSeconds: 60,
      source: {
        async waitStatus() {
          waitCalls += 1;
          return { outcome: 'timeout', at: 1_000 };
        },
        readUnreliableScreen() {
          return { kind: 'permission' };
        },
        promptKind() {
          return 'permission';
        },
      },
    });

    // `waitSeatOnce` never calls `waitStatus` for `jules-1`.
    const waited = await engine.waitSeatOnce('jules-1', 30_000, 'w4:p1');
    expect(waited.outcome).toBe('skipped');
    expect(waited.skipped).toBe('unreliable');
    expect(waitCalls).toBe(0);

    // `pollUnreliableSeat` uses the screen module for `jules-1`.
    const polled = await engine.pollUnreliableSeat('jules-1', undefined, 2_000, 'w4:p1');
    expect(polled.status).toBe('blocked');
    expect(polled.events).toHaveLength(1);
    expect(polled.events[0]!.input.kind).toBe('seat.at-prompt');
    expect(polled.events[0]!.input.prompt).toBe('permission');
  });

  test('human: true seat is never waited on, never emits nudges, and is never typed into', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    const humanSeat = team.seats.find((s) => s.name === 'owner-pane')!;
    expect(isStatusWaiterSeat(humanSeat)).toBe(false);

    let waitCalls = 0;
    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      idleThresholdSeconds: 0,
      source: {
        async waitStatus() {
          waitCalls += 1;
          return { outcome: 'changed', status: 'idle', at: 1_000 };
        },
      },
    });

    const waited = await engine.waitSeatOnce('owner-pane', 30_000, 'w5:p1');
    expect(waited.outcome).toBe('skipped');
    expect(waited.skipped).toBe('human');
    expect(waited.nudgeDue).toBe(false);
    expect(waitCalls).toBe(0);

    const observed = await engine.observe('owner-pane', 'idle', 10_000);
    expect(observed.skipped).toBe('human');
    expect(observed.events).toHaveLength(0);
    expect(observed.nudgeDue).toBe(false);

    const pool = engine.startWaiters({ 'owner-pane': 'w5:p1' }, { maxIterations: 3 });
    await pool.done;
    expect(waitCalls).toBe(0);
    expect(readVerifiedLog('acme', root, home)).toHaveLength(0);
  });

  test('unreachable herdr (wait agent-status error) fails cleanly with no crash and no event storm', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();
    const errors: string[] = [];
    let calls = 0;

    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      onLog: (seat, msg) => errors.push(`${seat}:${msg}`),
      source: {
        async waitStatus() {
          calls += 1;
          return { outcome: 'error', error: 'herdr socket connection refused', at: calls * 1_000 };
        },
      },
    });

    for (let i = 0; i < 5; i += 1) {
      const step = await engine.waitSeatOnce('worker-1', 5_000, 'w2:p1');
      expect(step.outcome).toBe('error');
      expect(step.rearmed).toBe(false);
      expect(step.events).toHaveLength(0);
    }
    expect(calls).toBe(5);
    expect(errors).toHaveLength(5);
    expect(readVerifiedLog('acme', root, home)).toHaveLength(0);
  });

  test('zero typing by waiters and one signed event per transition across repeated identical polls', async () => {
    const { root, home } = makeScratch();
    const team = parseTeam();

    // Verify statically and dynamically that status-events never imports or calls typeText, pressEnter, or sendKey.
    const statusEventsSource = readFileSync(
      new URL('../src/watch/status-events.ts', import.meta.url),
      'utf8',
    );
    expect(statusEventsSource).not.toMatch(/\b(typeText|pressEnter|sendKey)\b/);

    let clock = 1_000;
    const engine = createSeatStatusEngine({
      team,
      root,
      home,
      idleThresholdSeconds: 60,
      assignedSeats: ['worker-1'],
      source: {
        async waitStatus() {
          return { outcome: 'timeout', at: clock };
        },
        promptKind: () => 'question',
      },
      now: () => clock,
    });

    // Repeated `working` polls -> 0 events.
    for (let i = 0; i < 4; i += 1) {
      clock += 1_000;
      expect((await engine.observe('worker-1', 'working', clock)).events).toHaveLength(0);
    }

    // Transition to `blocked` followed by 4 repeated `blocked` polls -> 1 `seat.at-prompt` event total.
    for (let i = 0; i < 5; i += 1) {
      clock += 1_000;
      await engine.observe('worker-1', 'blocked', clock);
    }

    // Transition to `working` followed by 3 repeated `working` polls -> 1 `seat.unblocked` event total.
    for (let i = 0; i < 4; i += 1) {
      clock += 1_000;
      await engine.observe('worker-1', 'working', clock);
    }

    // Transition to `done` followed by 3 repeated `done` polls -> 1 `seat.done` event total.
    for (let i = 0; i < 4; i += 1) {
      clock += 1_000;
      await engine.observe('worker-1', 'done', clock);
    }

    // Transition to `idle` and 5 repeated `idle` polls past 60s -> 1 `seat.seen` (the look) and
    // 1 `seat.idle` event total.
    for (let i = 0; i < 5; i += 1) {
      clock += 20_000;
      await engine.observe('worker-1', 'idle', clock);
    }

    const log = readVerifiedLog('acme', root, home);
    expect(log.map((r) => r.payload.kind)).toEqual([
      'seat.at-prompt',
      'seat.unblocked',
      'seat.done',
      'seat.seen',
      'seat.idle',
    ]);

    // No send-drops or messages were typed into any worker pane.
    expect(existsSync(join(root, '.agents', 'send-drops')) ? readdirSync(join(root, '.agents', 'send-drops')) : []).toEqual([]);
  });
});

describe('production watch wiring, assigned-work gate, and screen verification', () => {
  test('realWatchSources wires statusSource and runWatch starts/stops status waiters', async () => {
    expect(realWatchSources.statusSource).toBeDefined();
    expect(typeof realWatchSources.statusSource?.waitStatus).toBe('function');
    expect(typeof realWatchSources.statusSource?.promptKind).toBe('function');

    const { root, home } = makeScratch();
    execSync('git init -q -b main', { cwd: root, stdio: 'ignore' });
    const file = join(root, '.agents', 'team.yaml');
    writeFileSync(file, TEAM_YAML);
    const team = parseTeam();

    let clock = Date.parse('2026-10-19T06:00:00Z');
    const waitSeatCalls: string[] = [];
    const abortedSeats: string[] = [];

    const statusSource: StatusSource = {
      async waitStatus(seat, _target, _timeoutMs, signal) {
        waitSeatCalls.push(seat.name);
        return await new Promise((resolve) => {
          signal?.addEventListener(
            'abort',
            () => {
              abortedSeats.push(seat.name);
              resolve({ outcome: 'timeout', at: clock });
            },
            { once: true },
          );
        });
      },
      promptKind: () => 'permission',
    };

    const sources: WatchSources = {
      live: () => ({
        running: true,
        agents: [
          { name: 'crew-lead', agent: 'claude', pane: 'w1:p1', workspace: 'w1', status: 'idle', cwd: null },
          { name: 'worker-1', agent: 'claude', pane: 'w2:p1', workspace: 'w2', status: 'blocked', cwd: null },
          { name: 'jules-1', agent: 'jules', pane: 'w4:p1', workspace: 'w4', status: 'working', cwd: null },
          { name: 'owner-pane', agent: 'claude', pane: 'w5:p1', workspace: 'w5', status: 'idle', cwd: null },
        ],
        workspaces: [
          { id: 'w1', label: 'crew-lead' },
          { id: 'w2', label: 'worker-1' },
          { id: 'w4', label: 'jules-1' },
          { id: 'w5', label: 'owner-pane' },
        ],
        screens: { 'w1:p1': '', 'w2:p1': '', 'w4:p1': '', 'w5:p1': '' },
      }),
      machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
      standing: (r) => verifiedOf(team, TEAM_YAML, r),
      readChecks: () => [],
      screen: () => '',
      status: () => 'idle',
      foreground: () => ['claude'],
      typeText: () => true,
      pressEnter: () => true,
      sleep: async (ms) => {
        clock += ms;
      },
      notify: () => {},
      now: () => new Date(clock),
      wait: async () => false,
      alive: () => false,
      pid: 4242,
      home,
      statusSource,
    };

    const io = testIo(root, { kind: 'owner' });
    // Daemon-only watch: the hosted loop is the pass that still starts the status waiters.
    expect(await runWatch(['--file', file], io, withHostedLoop(sources)), io.err).toBe(0);

    // Waiters were started for eligible running seats (crew-lead, worker-1) and aborted cleanly on stop;
    // jules-1 (unreliable) and owner-pane (human: true) were never waited on.
    expect(waitSeatCalls.sort()).toEqual(['crew-lead', 'worker-1']);
    expect(abortedSeats.sort()).toEqual(['crew-lead', 'worker-1']);
  });

  test('seat.idle requires assigned work, is worker-only (not leads), routes to lead, and drains one nudge work drop', async () => {
    const { root, home } = makeScratch();
    execSync('git init -q -b main', { cwd: root, stdio: 'ignore' });
    const file = join(root, '.agents', 'team.yaml');
    writeFileSync(file, TEAM_YAML);
    const team = parseTeam();

    let clock = 1_700_000_000_000;
    const engine = createSeatStatusEngine({
      team,
      session: 'acme-dev',
      root,
      home,
      now: () => clock,
      idleThresholdSeconds: 60,
    });

    // 1. Unassigned seats (no lease, no worktree, no message, no work.claimed) + lead seat -> no seat.idle.
    engine.observeSync('crew-lead', 'idle', clock, 'w1:p1');
    engine.observeSync('worker-1', 'idle', clock, 'w2:p1');
    clock += 120_000;
    expect(engine.tickSync(clock)).toEqual([]);
    expect(engine.drainNudges()).toEqual([]);

    // 2. Assign work to worker-1 via a live lease in `.agents/leases/TASK-1.json`.
    const leasesDir = join(root, '.agents', 'leases');
    mkdirSync(leasesDir, { recursive: true });
    writeFileSync(
      join(leasesDir, 'TASK-1.json'),
      JSON.stringify({ id: 'TASK-1', seat: 'worker-1', until: new Date(clock + 3_600_000).toISOString() }),
    );
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'worker-1', clock)).toBe(true);

    // Also assign work to crew-lead to prove leads NEVER emit `seat.idle` even with assigned work.
    writeFileSync(
      join(leasesDir, 'TASK-LEAD.json'),
      JSON.stringify({ id: 'TASK-LEAD', seat: 'crew-lead', until: new Date(clock + 3_600_000).toISOString() }),
    );

    const due = engine.tickSync(clock);
    const idleEvents = due.filter((ev) => ev.input.kind === 'seat.idle');
    expect(idleEvents).toHaveLength(1);
    expect(idleEvents[0]!.input.seat).toBe('worker-1');
    expect(idleEvents[0]!.recipients).toEqual(new Set(['crew-lead']));
    expect(engine.drainNudges()).toEqual(['worker-1']);
    expect(engine.drainNudges()).toEqual([]);

    // 3. Verify assigned-work detection via worktree in state.json and work.claimed in events.jsonl.
    updateState(join(root, '.agents'), (state) => {
      const current = (state.sessions['acme-dev'] ??= emptySession());
      current.worktrees['feat-x'] = {
        branch: 'feat/x',
        path: '/tmp/feat-x',
        seat: 'worker-2',
        setup: 'ok',
      };
    });
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'worker-2', clock)).toBe(true);

    appendEvent('acme', root, home, {
      ts: new Date(clock).toISOString(),
      kind: 'work.claimed',
      session: 'acme-dev',
      record_id: 'claim-jules-1',
      seat: 'jules-1',
      subject: 'jules-1',
    });
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'jules-1', clock, { project: 'acme', home })).toBe(true);
    appendEvent('acme', root, home, {
      ts: new Date(clock + 1_000).toISOString(),
      kind: 'work.done',
      session: 'acme-dev',
      record_id: 'done-jules-1',
      seat: 'jules-1',
      subject: 'jules-1',
    });
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'jules-1', clock + 1_000, { project: 'acme', home })).toBe(false);

    // 4. The general seat brief is not assigned work: neither the current delivery nor an id its
    // claim replaced. Any other drop in the folder still is.
    const dropsDir = join(root, '.agents', 'send-drops', 'acme-dev', 'worker-3');
    mkdirSync(dropsDir, { recursive: true });
    const replaced = '0a5b7c1d-8e2f-4a6b-9c3d-1e2f3a4b5c6d';
    writeFileSync(join(dropsDir, replaced), 'a delivery the claim replaced\n');
    updateState(join(root, '.agents'), (state) => {
      const current = (state.sessions['acme-dev'] ??= emptySession());
      current.briefs = {
        'worker-3': {
          id: '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d',
          at: '2026-10-04T09:00:00.000Z',
          incarnation: 'inc_000000000010',
          epoch: 'run_000000000010',
          sha256: '4b273912a6c995f1b2b8ab1a43a0432cad323c1dbb986c9ae50b4ad2a7f84fec',
          attempt: 0,
          stage: 'ready',
          superseded: [replaced],
        },
      };
    });
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'worker-3', clock, { home })).toBe(false);
    // The delivery and the claim-bound read receipt the seat's reader writes beside it: the
    // receipt is metadata about the read, not a second piece of work.
    writeFileSync(join(dropsDir, '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d'), '{"kind":"message"}\n');
    writeFileSync(join(dropsDir, '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d.read.json'), '{"kind":"receipt"}\n');
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'worker-3', clock, { home })).toBe(false);
    const id = '1b6c8d2e-9f30-4b7c-8d4e-2f3a4b5c6d7e';
    const record = signRecord({
      kind: 'message', id, root, session: 'acme-dev', to: 'worker-3', to_id: null,
      at: new Date(clock).toISOString(), body: 'a message from a seat', from: 'crew-lead', from_id: null,
      rule: 'test', thread: id,
    }, home, { stamp: false });
    writeFileSync(join(dropsDir, id), JSON.stringify(record));
    expect(seatHasAssignedWorkOnDisk(root, 'acme-dev', 'worker-3', clock, { home })).toBe(true);
  });

  test('runWatch routes the idle worker\'s one work request through the dispatcher and drains the status-engine nudge', async () => {
    const { root, home } = makeScratch();
    execSync('git init -q -b main', { cwd: root, stdio: 'ignore' });
    const file = join(root, '.agents', 'team.yaml');
    writeFileSync(file, TEAM_YAML);
    const team = parseTeam();

    // Give worker-1 an active lease so `hasAssignedWorkForSeat` is true, and a persisted stamp
    // past the idle window: the status engine's legacy nudge is due here.
    const leasesDir = join(root, '.agents', 'leases');
    mkdirSync(leasesDir, { recursive: true });
    let clock = Date.parse('2026-10-19T06:00:00Z');
    writeFileSync(
      join(leasesDir, 'TASK-1.json'),
      JSON.stringify({ id: 'TASK-1', seat: 'worker-1', until: new Date(clock + 7_200_000).toISOString() }),
    );
    // The dispatcher owns every automatic work request: its reading needs takeable queue work and
    // the canonical idle clock the watch folds, not the legacy nudge's word.
    writeFileSync(join(root, '.agents', 'queue.yaml'), '- id: t1\n  title: "First"\n');
    writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({
      format: 1,
      sessions: {
        'acme-dev': {
          // The worker's launch enabled the development channel: the idle wake reaches it, and
          // the dispatcher's direct route is the one automatic work request this scene counts.
          seats: {
            'worker-1': {
              stage: 'ready',
              last_active: new Date(clock - 600_000).toISOString(),
              cli: 'claude-code',
              launch_line: 'claude --dangerously-load-development-channels server:team-inbox',
            },
          },
          worktrees: {},
        },
      },
    })}\n`);

    const statusSource: StatusSource = {
      async waitStatus() {
        return { outcome: 'timeout', at: 0 };
      },
      promptKind: () => 'unknown',
    };

    let passIdx = 0;
    const scenes = [
      { 'crew-lead': 'idle', 'worker-1': 'idle' },
      { 'crew-lead': 'idle', 'worker-1': 'idle' },
    ];
    const pushed: WorkPushRequest[] = [];
    const sources: WatchSources = {
      live: () => {
        const current = scenes[Math.min(passIdx, scenes.length - 1)]!;
        return {
          running: true,
          agents: Object.entries(current).map(([name, status], i) => ({
            name,
            agent: 'claude',
            pane: `w${i + 1}:p1`,
            workspace: `w${i + 1}`,
            status,
            cwd: null,
          })),
          workspaces: [
            { id: 'w1', label: 'crew-lead' },
            { id: 'w2', label: 'worker-1' },
          ],
          // The dispatcher's labelled fallback reads the pane screen, not herdr's word alone.
          screens: { 'w1:p1': IDLE_SCREEN, 'w2:p1': IDLE_SCREEN },
        };
      },
      machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
      standing: (r) => verifiedOf(team, TEAM_YAML, r),
      readChecks: () => [],
      screen: () => '',
      status: () => 'idle',
      foreground: () => ['claude'],
      typeText: () => true,
      pressEnter: () => true,
      sleep: async (ms) => {
        clock += ms;
      },
      notify: () => {},
      now: () => new Date(clock),
      wait: async () => {
        clock += 600_000; // Advance 10 minutes (> 300s idle_first)
        passIdx += 1;
        return passIdx < scenes.length;
      },
      alive: () => false,
      pid: 4242,
      home,
      statusSource,
      pushWork: async (request) => {
        pushed.push(request);
        return { ok: true, outcome: 'delivered' };
      },
    };

    const io = testIo(root, { kind: 'owner' });
    // Daemon-only watch: the hosted loop is the pass that still dispatches the idle worker.
    expect(await runWatch(['--file', file], io, withHostedLoop(sources)), io.err).toBe(0);

    // The status engine's nudge is drained, not typed: the dispatcher's direct route is the one
    // automatic work request, made exactly once for the idle worker.
    expect(pushed.map((one) => one.seat)).toEqual(['worker-1']);
    expect(pushed[0]!.pane).toBe('w2:p1');
    const dropDir = join(root, '.agents', 'send-drops', 'acme-dev', 'worker-1');
    const drops = existsSync(dropDir) ? readdirSync(dropDir).filter((n) => n.startsWith('work-')) : [];
    expect(drops).toEqual([]);
  });

  test('shouldReadScreenForStatus and reconcileStatusWithScreen verify Antigravity/Gemini/Cursor/Jules without overriding reliable CLIs, and OWNER_PROMPT_KINDS has no hyphenated rate-limit', async () => {
    expect(OWNER_PROMPT_KINDS).toContain('rate limit');
    expect(OWNER_PROMPT_KINDS as readonly string[]).not.toContain('rate-limit');

    expect(isScreenVerifiedStatusCli('jules')).toBe(true);
    expect(isScreenVerifiedStatusCli('antigravity')).toBe(true);
    expect(isScreenVerifiedStatusCli('gemini')).toBe(true);
    expect(isScreenVerifiedStatusCli('cursor')).toBe(true);
    expect(isScreenVerifiedStatusCli('claude-code')).toBe(false);
    expect(isScreenVerifiedStatusCli('codex')).toBe(false);
    expect(isScreenVerifiedStatusCli('grok')).toBe(false);

    expect(shouldReadScreenForStatus({ cli: 'antigravity' }, 'idle', true)).toBe(true);
    expect(shouldReadScreenForStatus({ cli: 'gemini' }, 'idle', true)).toBe(true);
    expect(shouldReadScreenForStatus({ cli: 'cursor' }, 'done', true)).toBe(true);
    expect(shouldReadScreenForStatus({ cli: 'claude-code' }, 'idle', true)).toBe(false);
    expect(shouldReadScreenForStatus({ cli: 'antigravity', human: true }, 'idle', false)).toBe(false);

    // Antigravity screen showing active work ("Generating...") while herdr reports "idle":
    const agWorkingScreen = [
      '● Running command...',
      '────────────────────────',
      '> ',
      '────────────────────────',
      'esc to cancel  Gemini 4.0 Pro',
    ].join('\n');
    expect(reconcileStatusWithScreen('antigravity', 'idle', agWorkingScreen)).toBe('working');

    // Cursor screen showing active work ("⠋ Generating..." + composer row) while herdr reports "done":
    const cursorWorkingScreen = [
      '  ⠋ Generating...',
      '  → Plan, search, build anything  ctrl+c to stop',
      '  Grok 4.7 High · 12%  Run Everything',
      '  ~/Code/acme',
    ].join('\n');
    expect(reconcileStatusWithScreen('cursor', 'done', cursorWorkingScreen)).toBe('working');

    // Reliable CLI (`claude-code`) with a stale working frame on screen must NOT have `done` or `idle` suppressed.
    const claudeWorkingScreen = readFileSync(
      join(import.meta.dir, 'fixtures', 'claude-code', '2.1.302', 'working.txt'),
      'utf8',
    );
    expect(reconcileStatusWithScreen('claude-code', 'done', claudeWorkingScreen)).toBe('done');
    expect(reconcileStatusWithScreen('claude-code', 'idle', claudeWorkingScreen)).toBe('idle');

    // Verify engine does not emit false `seat.done` for Cursor when screen is working, nor false `seat.idle` for Antigravity when screen is working,
    // while `claude-code` emits `seat.done` even when a stale working frame is passed to `observeSync`.
    const multiCliTeam = validateTeamFile(`format: 1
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
  - name: ag-1
    role: builder
    cli: antigravity
    vendor: google
    model: Gemini Pro
    version: "4.0"
    launch: agy
  - name: cur-1
    role: builder
    cli: cursor
    vendor: cursor
    model: Claude Opus
    version: "5.5"
    launch: agent
`);
    if (!multiCliTeam.ok) throw new Error(JSON.stringify(multiCliTeam.errors));

    let clock = 1_000;
    const engine = createSeatStatusEngine({
      team: multiCliTeam.team,
      now: () => clock,
      idleThresholdSeconds: 60,
      assignedSeats: ['worker-1', 'ag-1', 'cur-1'],
    });

    const agStep1 = await engine.observe('ag-1', 'idle', clock, 'w2:p1', agWorkingScreen);
    expect(agStep1.status).toBe('working');
    clock += 120_000;
    const agStep2 = await engine.observe('ag-1', 'idle', clock, 'w2:p1', agWorkingScreen);
    expect(agStep2.status).toBe('working');
    expect(agStep2.events).toHaveLength(0);

    const curStep = await engine.observe('cur-1', 'done', clock, 'w3:p1', cursorWorkingScreen);
    expect(curStep.status).toBe('working');
    expect(curStep.events).toHaveLength(0);

    const claudeDoneStep = engine.observeSync('worker-1', 'done', clock, 'w4:p1', claudeWorkingScreen);
    expect(claudeDoneStep.status).toBe('done');
    expect(claudeDoneStep.events.map((ev) => ev.input.kind)).toEqual(['seat.done']);
  });

  test('herdrStatusSource and createSeatStatusEngine use async pane reads in observe, waitSeatOnce, and pollUnreliableSeat without calling synchronous readPane', async () => {
    const team = parseTeam();
    let syncReads = 0;
    let asyncReads = 0;
    const permissionScreen = 'Allow Bash(git status)?\n❯ 1. Yes\n  2. No\n';
    const source = herdrStatusSource({
      waitFn: async () => ({
        outcome: 'changed',
        status: 'blocked',
        pane: 'fixture-pane-2',
      }),
      readPane: () => {
        syncReads += 1;
        return permissionScreen;
      },
      readPaneAsync: async () => {
        asyncReads += 1;
        await new Promise((resolve) => setTimeout(resolve, 1));
        return permissionScreen;
      },
      now: () => 5_000,
    });

    const engine = createSeatStatusEngine({
      team,
      source,
      now: () => 5_000,
    });

    const waited = await engine.waitSeatOnce('worker-1', 1_000, 'fixture-pane-2');
    expect(waited.outcome).toBe('changed');
    expect(waited.events).toHaveLength(1);
    expect(waited.events[0]!.input.kind).toBe('seat.at-prompt');
    expect(waited.events[0]!.input.prompt).toBe('permission');

    const polled = await engine.pollUnreliableSeat('jules-1', undefined, 6_000, 'fixture-pane-4');
    expect(polled.status).toBe('unknown');

    expect(syncReads).toBe(0);
    expect(asyncReads).toBeGreaterThanOrEqual(2);
  });
});
