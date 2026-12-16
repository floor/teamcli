// Truthful wake-hold reporting and escalation:
// 1. team status reads .wake, .wake-hold.json, .wake-try, and .wake-result sidecars and prints
//    the real recorded reason (or "no wake attempt recorded" when nothing is recorded).
// 2. watch/unread records a per-seat wake hold on status/working skips and deferred background-task
//    holds without spending retries, clearing it on delivery or receipt.
// 3. reportStuckSeats anchors escalation to the uninterrupted hold / oldest unread drop (past
//    2 x windowForSeat and watch.stuck_after), notifying the lead once per episode with the real
//    recorded reason even when working/ready flips reset workingSince, and noteWakeDelivery does
//    not drop actively held seats at the 60-min WAKE_DELIVERY_EPISODE_WINDOW_MS cutoff.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { seatDropDir, seatMailDirIn } from '../src/queue/mail-tree.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { dropMessage } from '../src/send/native.ts';
import { signRecord } from '../src/send/record.ts';
import { noteWakeDelivery } from '../src/send/wake-delivery-notice.ts';
import { markWake, wakePath, wakeResultPath, writeWakeResult } from '../src/send/wake-marker.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { reportStuckSeats, wakeTryPath, wakeUnreadDrops } from '../src/watch/unread.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-16T19:00:00Z');
const SESSION = 'mc-truthful';
const LEAD_PANE = 'synthetic-lead-pane';
const LEAD_SPACE = 'synthetic-lead-space';
const REV_PANE = 'synthetic-rev-pane';
const REV_SPACE = 'synthetic-rev-space';
const AGY_IDLE = readFileSync(new URL('./fixtures/antigravity/1.4.12/idle.txt', import.meta.url), 'utf8');
const AGY_WORKING = [
  '⠋ Generating...',
  '────────────────────',
  '> ',
  '────────────────────',
  'esc to cancel   auto · Gemini 4 Hydrogen · high · 1 task(s) · /tasks',
].join('\n');

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setupWorld(seatRole: 'builder' | 'reviewer' = 'builder') {
  const base = mkdtempSync(join(tmpdir(), 'wake-hold-truthful-'));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  const lobby = join(home, '.config', 'team', 'lobbies', 'acme');
  mkdirSync(dir, { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });

  const text = [
    'format: 1',
    'project: mc-truthful',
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
    '  - name: reviewer',
    `    role: ${seatRole}`,
    '    cli: antigravity',
    '    vendor: google',
    '    model: Gemini Hydrogen',
    '    version: "4"',
    '    launch: agy --model gemini-4-hydrogen',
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
  const revAgent = registerAgent(home, {
    name: 'reviewer',
    signing: { model: 'Gemini Hydrogen', version: '4', role: seatRole },
    lab: 'fixture',
    cli: 'antigravity',
    launcher: null,
    launch: 'agy --model gemini-4-hydrogen',
    seat_handle: 'seat_abcdef012345',
    reach: { team: teamIdOf(root), seat: 'reviewer', session: SESSION, pane: REV_PANE, address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'fixture',
  });
  upsertTeam(home, teamIdOf(root), {
    project: 'mc-truthful',
    entity: 'acme',
    session: SESSION,
    root,
    roster: [
      { agent: leadAgent.id, seat: 'lead', role: 'coordinator', leads: true },
      { agent: revAgent.id, seat: 'reviewer', role: seatRole },
    ],
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  updateState(dir, (state) => {
    const sess = (state.sessions[SESSION] = emptySession());
    sess.seats.lead = { stage: 'ready', pane: LEAD_PANE, workspace: LEAD_SPACE, launched: { shell: 10, cli: [11] } };
    sess.seats.reviewer = {
      id: 'seat_abcdef012345',
      stage: 'ready',
      pane: REV_PANE,
      workspace: REV_SPACE,
      presence_binding: 'prs_999999999999',
      launched: { shell: 20, cli: [21] },
    };
  });

  const dropDir = seatDropDir(root, SESSION, 'reviewer');
  mkdirSync(dropDir, { recursive: true });
  writeListener(dropDir, {
    v: 1,
    seat: 'reviewer',
    session: SESSION,
    root,
    cli: 'antigravity',
    pid: process.pid,
    ts: NOW.toISOString(),
  });

  const addDrop = (id: string, ageMs: number, tree: 'legacy' | 'stamped' = 'legacy') => {
    const sentAt = new Date(NOW.getTime() - ageMs);
    const targetDir = tree === 'stamped' ? seatMailDirIn(dir, SESSION, 'reviewer', 'stamped') : dropDir;
    mkdirSync(targetDir, { recursive: true });
    const rec = signRecord({
      kind: 'message',
      id,
      to: 'reviewer',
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
    dropMessage(targetDir, id, `${JSON.stringify(rec)}\n`);
    return sentAt;
  };

  const statusNote = async (screen = AGY_IDLE, statusWord = 'idle') => {
    const io = testIo(root, { kind: 'owner' });
    const sources: StatusSources = {
      home,
      now: () => NOW,
      branch: () => 'main',
      standing: () => ({ kind: 'none' }),
      live: () => ({
        running: true,
        agents: [
          { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: root },
          { name: 'reviewer', agent: 'agy', pane: REV_PANE, workspace: REV_SPACE, status: statusWord, cwd: root },
        ],
        workspaces: [{ id: LEAD_SPACE, label: 'lead' }, { id: REV_SPACE, label: 'reviewer' }],
        screens: { [LEAD_PANE]: '', [REV_PANE]: screen },
      }),
    };
    await runStatus(['--file', file], io, sources);
    return io.out;
  };

  const leadDrops = () => {
    const dirLead = seatDropDir(root, SESSION, 'lead');
    if (!existsSync(dirLead)) return [];
    return readdirSync(dirLead)
      .filter((name) => /^[0-9a-f-]{36}$/.test(name))
      .map((name) => {
        const parsed = JSON.parse(readFileSync(join(dirLead, name), 'utf8')) as {
          body?: string;
          id?: string;
          payload?: { body: string; id: string };
        };
        return {
          id: parsed.payload?.id ?? parsed.id ?? name,
          body: parsed.payload?.body ?? parsed.body ?? '',
        };
      });
  };

  return { base, home, root, dir, file, dropDir, addDrop, statusNote, leadDrops };
}

describe('truthful wake-hold reporting and escalation', () => {
  test('nothing recorded: team status says "no wake attempt recorded" instead of guessing', async () => {
    const w = setupWorld();
    w.addDrop('019a0000-0000-7000-8000-000000000001', 15 * 60_000);

    const out = await w.statusNote();
    expect(out).toContain('note: reviewer: queued, not woken — 1 unread; its oldest unread drop has waited 15m, past the 60s unread window; no wake attempt recorded');
    expect(out).not.toContain('busy or drafted composer');
  });

  test('delivered-but-unread wake is reported with its delivery timestamp', async () => {
    const w = setupWorld();
    const id = '019a0000-0000-7000-8000-000000000002';
    w.addDrop(id, 15 * 60 * 60_000);
    const deliveredAt = '2026-12-16T18:41:00.000Z';
    markWake(wakePath(w.dropDir, id), { id, at: deliveredAt, state: 'sent', evidence: 'typed-wake' });

    const out = await w.statusNote();
    expect(out).toContain(`a typed wake was delivered at ${deliveredAt}, not yet read`);
    expect(out).not.toContain('no typed wake has delivered it yet');
    expect(out).not.toContain('busy or drafted composer');
  });

  test('deferred background-task hold is recorded without spending a retry and shown in team status', async () => {
    const w = setupWorld();
    const id = '019a0000-0000-7000-8000-000000000003';
    w.addDrop(id, 10 * 60_000);
    const loaded = readTeamConfigForMail(w.root, { home: w.home });
    if (!loaded.ok) throw new Error('team config failed');

    const heldAt = new Date(NOW.getTime() - 5 * 60_000);
    const scene: RetryScene = {
      home: w.home,
      root: w.root,
      dir: w.dir,
      session: SESSION,
      team: loaded.team,
      now: heldAt,
      ownPane: null,
      sources: {
        screen: () => AGY_IDLE,
        status: () => 'idle',
        typeText: () => false,
        pressEnter: () => false,
        sleep: async () => {},
        typedWake: async () => ({
          delivered: false,
          typed: false,
          tries: 0,
          deferred: true,
          reason: 'the screen stayed working until the bound; nothing was typed',
        }),
      },
      live: {
        running: true,
        workspaces: [{ id: REV_SPACE, label: 'reviewer' }],
        agents: [
          { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: w.root },
          { name: 'reviewer', agent: 'agy', pane: REV_PANE, workspace: REV_SPACE, status: 'idle', cwd: w.root },
        ],
        screens: { [REV_PANE]: AGY_IDLE },
      },
      say: () => {},
    };

    await wakeUnreadDrops(scene, { unreadAfter: 60 });

    // Deferred hold consumes NO retry ledger entry.
    expect(existsSync(wakeTryPath(w.dropDir, id))).toBe(false);

    // Status prints the real recorded hold and its first-held timestamp.
    const out = await w.statusNote(AGY_WORKING, 'working');
    expect(out).toContain(`held: background task running (the screen stayed working until the bound; nothing was typed) since ${heldAt.toISOString()}`);
    expect(out).not.toContain('busy or drafted composer');
  });

  test('working/ready flipping seat with old unread mail escalates once per episode naming its real reason', async () => {
    const w = setupWorld();
    const id = '019a0000-0000-7000-8000-000000000004';
    const sentAt = w.addDrop(id, 3 * 60 * 60_000);
    const loaded = readTeamConfigForMail(w.root, { home: w.home });
    if (!loaded.ok) throw new Error('team config failed');

    const t0 = new Date(NOW.getTime() - 20 * 60_000);
    const t1 = new Date(NOW.getTime() - 10 * 60_000);
    const t2 = NOW;

    const makeScene = (at: Date, statusWord: 'working' | 'idle', screenText: string): RetryScene => ({
      home: w.home,
      root: w.root,
      dir: w.dir,
      session: SESSION,
      team: loaded.team,
      now: at,
      ownPane: null,
      sources: {
        screen: () => screenText,
        status: () => statusWord,
        typeText: () => false,
        pressEnter: () => false,
        sleep: async () => {},
        typedWake: async () => ({
          delivered: false,
          typed: false,
          tries: 0,
          deferred: true,
          reason: 'the screen stayed working until the bound; nothing was typed',
        }),
      },
      live: {
        running: true,
        workspaces: [{ id: REV_SPACE, label: 'reviewer' }],
        agents: [
          { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: w.root },
          { name: 'reviewer', agent: 'agy', pane: REV_PANE, workspace: REV_SPACE, status: statusWord, cwd: w.root },
        ],
        screens: { [REV_PANE]: screenText },
      },
      say: () => {},
    });

    // Pass 1 (t0, -20m): seat reads working -> hold starts at t0 (not yet past 600s stuck_after).
    await wakeUnreadDrops(makeScene(t0, 'working', AGY_WORKING), { unreadAfter: 60 });
    // Pass 2 (t1, -10m): seat flips ready then defers on background task -> hold persists from t0.
    await wakeUnreadDrops(makeScene(t1, 'idle', AGY_IDLE), { unreadAfter: 60 });
    // Pass 3 (t2, now): seat flips back to working (workingSince JUST reset 30s ago!).
    const sceneNow = makeScene(t2, 'working', AGY_WORKING);
    await wakeUnreadDrops(sceneNow, { unreadAfter: 60 });

    // reportStuckSeats sees a freshly reset workingSince (30s < 600s stuck_after),
    // yet the uninterrupted hold episode has stood 20m >= 600s stuck_after (and oldest unread is 3h >= 2x60s).
    const freshWorkingSince = new Date(t2.getTime() - 30_000).toISOString();
    reportStuckSeats(sceneNow, { unreadAfter: 60 }, {
      workingSince: new Map([['reviewer', freshWorkingSince]]),
      stuckAfterSeconds: 600,
    });

    const drops1 = w.leadDrops();
    expect(drops1).toHaveLength(1);
    expect(drops1[0]!.body).toContain('reviewer:');
    expect(drops1[0]!.body).toContain(t0.toISOString());
    expect(drops1[0]!.body).toContain('watch.stuck_after');

    // A second pass inside the same episode does NOT notify the lead a second time.
    reportStuckSeats(sceneNow, { unreadAfter: 60 }, {
      workingSince: new Map([['reviewer', freshWorkingSince]]),
      stuckAfterSeconds: 600,
    });
    expect(w.leadDrops()).toHaveLength(1);

    // Also verify noteWakeDelivery does NOT drop an actively held seat past the 60-min episode window.
    const notices: { to: string; text: string }[] = [];
    for (let i = 1; i <= 2; i += 1) {
      await noteWakeDelivery({
        home: w.home,
        root: w.root,
        session: SESSION,
        seat: 'reviewer',
        id,
        at: new Date(t2.getTime() + i * 1000),
        delivered: false,
        reason: 'the screen stayed working until the bound; nothing was typed',
        since: sentAt.toISOString(),
      }, {
        deliver: async (target, text) => { notices.push({ to: target.seat, text }); return true; },
        keepRemote: () => false,
      });
    }
    expect(notices.length).toBeGreaterThan(0);
    expect(notices[0]!.text).toContain('the screen stayed working until the bound');
  });

  test('status and reportStuckSeats surface the real recorded retry/result reason', async () => {
    const w = setupWorld();
    const id = '019a0000-0000-7000-8000-000000000005';
    w.addDrop(id, 10 * 60_000);
    writeFileSync(
      wakeTryPath(w.dropDir, id),
      `${JSON.stringify({ id, tries: 2, typed: false, next_at: new Date(NOW.getTime() + 60_000).toISOString(), reason: 'the box held a draft; it was kept in a file and no Enter was pressed' })}\n`,
    );
    writeWakeResult(wakeResultPath(w.dropDir, id), {
      id,
      at: new Date(NOW.getTime() - 30_000).toISOString(),
      outcome: 'failed',
      reason: 'the box held a draft; it was kept in a file and no Enter was pressed',
    });

    const out = await w.statusNote();
    expect(out).toContain('the box held a draft; it was kept in a file and no Enter was pressed');
    expect(out).not.toContain('busy or drafted composer');

    const loaded = readTeamConfigForMail(w.root, { home: w.home });
    if (!loaded.ok) throw new Error('team config failed');
    const scene: RetryScene = {
      home: w.home,
      root: w.root,
      dir: w.dir,
      session: SESSION,
      team: loaded.team,
      now: NOW,
      ownPane: null,
      sources: {
        screen: () => AGY_IDLE,
        status: () => 'idle',
        typeText: () => false,
        pressEnter: () => false,
        sleep: async () => {},
      },
      live: {
        running: true,
        workspaces: [{ id: REV_SPACE, label: 'reviewer' }],
        agents: [
          { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: w.root },
          { name: 'reviewer', agent: 'agy', pane: REV_PANE, workspace: REV_SPACE, status: 'idle', cwd: w.root },
        ],
        screens: { [REV_PANE]: AGY_IDLE },
      },
      say: () => {},
    };
    reportStuckSeats(scene, { unreadAfter: 60 }, {
      workingSince: new Map(),
      stuckAfterSeconds: 600,
    });
    const drops = w.leadDrops();
    expect(drops).toHaveLength(1);
    expect(drops[0]!.body).toContain('the box held a draft; it was kept in a file and no Enter was pressed');
  });

  test('stamped-tree drop sidecars (.wake and .wake-result in send-stamped) are read by team status', async () => {
    const w = setupWorld('builder');
    const id = '019a0000-0000-7000-8000-000000000006';
    w.addDrop(id, 15 * 60_000, 'stamped');
    const stampedDir = seatMailDirIn(w.dir, SESSION, 'reviewer', 'stamped');
    writeWakeResult(wakeResultPath(stampedDir, id), {
      id,
      at: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
      outcome: 'queued',
      reason: 'the screen stayed working until the bound; nothing was typed',
    });

    const out = await w.statusNote();
    expect(out).toContain('held: the screen stayed working until the bound; nothing was typed');
    expect(out).not.toContain('no wake attempt recorded');
  });

  test('idle-by-design seat (role: reviewer) with no wake sidecars reports that periodic watch wakes are skipped', async () => {
    const w = setupWorld('reviewer');
    w.addDrop('019a0000-0000-7000-8000-000000000007', 15 * 60_000);

    const out = await w.statusNote();
    expect(out).toContain('watch wakes are skipped (idle-by-design role: reviewer); explicit team send wakes on demand');
    expect(out).not.toContain('busy or drafted composer');
  });
});
