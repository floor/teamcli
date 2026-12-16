// Send-time wake retry for on-demand idle-by-design seats (reviewer/tester) and .reported drops:
// 1. A reviewer whose send-time typed wake failed (.wake-delivery-notice attempt send:<id>)
//    is retried by wakeUnreadDrops under the normal retry ledger and delivered (including across
//    a failed watch retry that updates attempt before a later retry delivers).
// 2. A reviewer with unread mail that never asked for a wake is not woken by wakeUnreadDrops.
// 3. A .reported sidecar no longer blocks dueForWake when a wake is owed and none was delivered.
// 4. skipsAllTypedWakes seats (assistant, standby, parked, watch_wake: off) stay untouched even
//    if a send-time wake record exists in their folder.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import { noteWakeDelivery } from '../src/send/wake-delivery-notice.ts';
import { wakeMarkAt, wakePath } from '../src/send/wake-marker.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { reportedPath, wakeTryPath, wakeUnreadDrops } from '../src/watch/unread.ts';
import { gitEnv } from './helpers.ts';

const NOW = new Date('2026-12-16T19:00:00Z');
const SESSION = 'send-wake-retry-fixture';
const LEAD_PANE = 'fixture-lead-pane';
const LEAD_SPACE = 'fixture-lead-space';
const TARGET_PANE = 'fixture-target-pane';
const TARGET_SPACE = 'fixture-target-space';
const AGY_IDLE = readFileSync(new URL('./fixtures/antigravity/1.4.12/idle.txt', import.meta.url), 'utf8');

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type SeatSpec = {
  name: string;
  role: string;
  parked?: boolean;
  watchWake?: boolean;
};

function setupWorld(target: SeatSpec) {
  const base = mkdtempSync(join(tmpdir(), 'send-wake-retry-'));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  const lobby = join(home, '.config', 'team', 'lobbies', 'acme');
  mkdirSync(dir, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });

  const seatLines = [
    `  - name: ${target.name}`,
    `    role: ${target.role}`,
    '    cli: antigravity',
    '    vendor: google',
    '    model: Gemini Hydrogen',
    '    version: "4"',
    '    launch: agy --model gemini-4-hydrogen',
    ...(target.parked === true ? ['    parked: true'] : []),
    ...(target.watchWake === false ? ['    watch_wake: off'] : []),
  ];

  const text = [
    'format: 1',
    'project: send-wake-retry',
    'entity: acme',
    `session: ${SESSION}`,
    'coordinator: lead',
    'operator: lead',
    'trust:',
    `  - ${lobby}`,
    `  - ${root}`,
    'workspace:',
    '  mode: shared',
    'watch:',
    '  unread_after: 60s',
    '  stuck_after: 600s',
    'seats:',
    '  - name: lead',
    '    role: coordinator',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    ...seatLines,
    '',
  ].join('\n');
  const file = join(dir, 'team.yaml');
  writeFileSync(file, text);
  const written = writeTeamText(file, text, { home, source: 'registry', create: true });
  expect(written.ok, written.ok ? '' : JSON.stringify(written.errors)).toBe(true);

  const leadAgent = registerAgent(home, {
    name: 'lead',
    signing: { model: 'Claude Opus', version: '5.5', role: 'coordinator' },
    lab: 'fixture',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude',
    reach: { team: teamIdOf(root), seat: 'lead', session: SESSION, pane: LEAD_PANE, address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'fixture',
  });
  const targetAgent = registerAgent(home, {
    name: target.name,
    signing: { model: 'Gemini Hydrogen', version: '4', role: target.role },
    lab: 'fixture',
    cli: 'antigravity',
    launcher: null,
    launch: 'agy --model gemini-4-hydrogen',
    seat_handle: 'seat_feedface0001',
    reach: { team: teamIdOf(root), seat: target.name, session: SESSION, pane: TARGET_PANE, address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'fixture',
  });
  upsertTeam(home, teamIdOf(root), {
    project: 'send-wake-retry',
    entity: 'acme',
    session: SESSION,
    root,
    roster: [
      { agent: leadAgent.id, seat: 'lead', role: 'coordinator', leads: true },
      { agent: targetAgent.id, seat: target.name, role: target.role },
    ],
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  updateState(dir, (state) => {
    const sess = (state.sessions[SESSION] = emptySession());
    sess.seats.lead = { stage: 'ready', pane: LEAD_PANE, workspace: LEAD_SPACE, launched: { shell: 10, cli: [11] } };
    sess.seats[target.name] = {
      id: 'seat_feedface0001',
      stage: 'ready',
      pane: TARGET_PANE,
      workspace: TARGET_SPACE,
      presence_binding: 'prs_888888888888',
      launched: { shell: 20, cli: [21] },
    };
  });

  const dropDir = seatDropDir(root, SESSION, target.name);
  mkdirSync(dropDir, { recursive: true });

  const addDrop = (id: string, ageMs: number) => {
    const sentAt = new Date(NOW.getTime() - ageMs);
    const rec = signRecord({
      kind: 'message',
      id,
      to: target.name,
      to_id: null,
      root,
      session: SESSION,
      at: sentAt.toISOString(),
      body: 'Synthetic review request',
      from: 'lead',
      from_id: null,
      rule: 'same team',
      thread: id,
    }, home);
    dropMessage(dropDir, id, `${JSON.stringify(rec)}\n`);
    return sentAt;
  };

  const makeScene = (
    at: Date,
    typedWake: NonNullable<RetryScene['sources']['typedWake']>,
  ): RetryScene => {
    const loaded = readTeamConfigForMail(root, { home });
    if (!loaded.ok) throw new Error('team config failed');
    return {
      home,
      root,
      dir,
      session: SESSION,
      team: loaded.team,
      now: at,
      ownPane: null,
      sources: {
        screen: () => AGY_IDLE,
        status: () => 'idle',
        typeText: () => false,
        pressEnter: () => false,
        sleep: async () => {},
        typedWake,
      },
      live: {
        running: true,
        workspaces: [{ id: TARGET_SPACE, label: target.name }],
        agents: [
          { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: root },
          { name: target.name, agent: 'agy', pane: TARGET_PANE, workspace: TARGET_SPACE, status: 'idle', cwd: root },
        ],
        screens: { [TARGET_PANE]: AGY_IDLE },
      },
      wakeNotice: {
        deliver: async () => true,
        keepRemote: () => false,
      },
      say: () => {},
    };
  };

  return { base, home, root, dir, dropDir, addDrop, makeScene };
}

describe('send-time wake retry for idle-by-design seats and .reported drops', () => {
  test('a reviewer whose send-time wake failed is retried by the watch and delivered (including across a failed first watch retry)', async () => {
    const w = setupWorld({ name: 'reviewer', role: 'reviewer' });
    const id = '019a0000-0000-7000-8000-000000000101';
    const sentAt = w.addDrop(id, 10 * 60_000);

    // Record the failed send-time typed wake in .wake-delivery-notice.json (same format send.ts writes).
    await noteWakeDelivery({
      home: w.home,
      root: w.root,
      session: SESSION,
      seat: 'reviewer',
      id,
      at: new Date(sentAt.getTime() + 5_000),
      delivered: false,
      reason: 'the screen stayed working until the bound; nothing was typed',
      since: sentAt.toISOString(),
      attempt: `send:${id}`,
    }, { deliver: async () => true, keepRemote: () => false });

    // Pass 1: watch retries the owed drop; suppose the box briefly held a draft so retry #1 fails
    // and writes .wake-try + updates .wake-delivery-notice.json attempt with a watch timestamp.
    let calls = 0;
    await wakeUnreadDrops(w.makeScene(NOW, async () => {
      calls += 1;
      return { delivered: false, typed: false, tries: 0, reason: 'the box held a draft; nothing was typed' };
    }), { unreadAfter: 60 });
    expect(calls).toBe(1);
    expect(existsSync(wakeTryPath(w.dropDir, id))).toBe(true);

    // Pass 2 (past retry backoff): watch still knows the drop is owed and delivers it.
    await wakeUnreadDrops(w.makeScene(new Date(NOW.getTime() + 60_000), async () => {
      calls += 1;
      return { delivered: true, typed: true, tries: 1, reason: 'working after Enter' };
    }), { unreadAfter: 60 });
    expect(calls).toBe(2);
    expect(wakeMarkAt(wakePath(w.dropDir, id))?.state).toBe('sent');

    // Pass 3: once delivered, no further wake is attempted.
    await wakeUnreadDrops(w.makeScene(new Date(NOW.getTime() + 120_000), async () => {
      calls += 1;
      return { delivered: true, typed: true, tries: 1, reason: 'should not run' };
    }), { unreadAfter: 60 });
    expect(calls).toBe(2);
  });

  test('a reviewer with mail that never asked for a wake is not woken', async () => {
    const w = setupWorld({ name: 'reviewer', role: 'reviewer' });
    w.addDrop('019a0000-0000-7000-8000-000000000102', 15 * 60_000);

    let calls = 0;
    await wakeUnreadDrops(w.makeScene(NOW, async () => {
      calls += 1;
      return { delivered: true, typed: true, tries: 1, reason: 'unexpected wake' };
    }), { unreadAfter: 60 });
    expect(calls).toBe(0);
  });

  test('.reported with an owed wake still retries and delivers', async () => {
    const w = setupWorld({ name: 'reviewer', role: 'reviewer' });
    const id = '019a0000-0000-7000-8000-000000000103';
    const sentAt = w.addDrop(id, 30 * 60_000);

    await noteWakeDelivery({
      home: w.home,
      root: w.root,
      session: SESSION,
      seat: 'reviewer',
      id,
      at: new Date(sentAt.getTime() + 5_000),
      delivered: false,
      reason: 'wake not taken',
      since: sentAt.toISOString(),
      attempt: `send:${id}`,
    }, { deliver: async () => true, keepRemote: () => false });

    // reportUnreadDrops already marked this drop .reported before any watch retry ran.
    writeFileSync(
      reportedPath(w.dropDir, id),
      `${JSON.stringify({ id, at: new Date(sentAt.getTime() + 125_000).toISOString(), state: 'reported', to: 'reviewer' })}\n`,
    );

    let calls = 0;
    await wakeUnreadDrops(w.makeScene(NOW, async () => {
      calls += 1;
      return { delivered: true, typed: true, tries: 1, reason: 'working after Enter' };
    }), { unreadAfter: 60 });
    expect(calls).toBe(1);
    expect(wakeMarkAt(wakePath(w.dropDir, id))?.state).toBe('sent');
  });

  test('skipsAllTypedWakes seats (assistant, standby, parked, watch_wake: off) stay untouched even with a failed send notice', async () => {
    const cases: SeatSpec[] = [
      { name: 'helper-asst', role: 'assistant' },
      { name: 'helper-standby', role: 'standby' },
      { name: 'helper-parked', role: 'builder', parked: true },
      { name: 'helper-nowake', role: 'builder', watchWake: false },
    ];
    for (const spec of cases) {
      const w = setupWorld(spec);
      const id = '019a0000-0000-7000-8000-000000000104';
      const sentAt = w.addDrop(id, 15 * 60_000);
      await noteWakeDelivery({
        home: w.home,
        root: w.root,
        session: SESSION,
        seat: spec.name,
        id,
        at: new Date(sentAt.getTime() + 5_000),
        delivered: false,
        reason: 'wake not taken',
        since: sentAt.toISOString(),
        attempt: `send:${id}`,
      }, { deliver: async () => true, keepRemote: () => false });

      let calls = 0;
      await wakeUnreadDrops(w.makeScene(NOW, async () => {
        calls += 1;
        return { delivered: true, typed: true, tries: 1, reason: 'must not wake' };
      }), { unreadAfter: 60 });
      expect(calls, `skipsAllTypedWakes seat ${spec.name} must not be woken`).toBe(0);
    }
  });
});
