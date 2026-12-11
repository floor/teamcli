// A team whose session is not running (or has no live panes) raises no seat.idle or team-idle
// alarm; stale mail for such a team is reported once to the entity main as "stale mail for a
// team that is not running" and is not repeated until the team is up again. A running team is
// unchanged. Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TeamFile } from '../src/file/types.ts';
import { createSeatStatusEngine, type StatusClimb } from '../src/watch/status-events.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';

const CLAUDE_IDLE = '────────────────────\n❯ \n────────────────────\n? for shortcuts';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stopped-session-idle-')));
  dirs.push(base);
  const home = join(base, 'home');
  const mainRoot = join(base, 'entity-main');
  const teamRoot = join(base, 'sub-team');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
  mkdirSync(join(teamRoot, '.agents'), { recursive: true });

  writeFileSync(join(mainRoot, '.agents', 'team.yaml'), [
    'format: 1',
    'project: acme',
    'entity: acme',
    'session: acme',
    'coordinator: chief',
    'operator: chief',
    'workspace:',
    '  mode: shared',
    'trust:',
    `  - ${mainRoot}`,
    'seats:',
    '  - name: chief',
    '    role: coordinator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    launch: claude',
    '',
  ].join('\n'));
  writeFileSync(join(teamRoot, '.agents', 'team.yaml'), [
    'format: 1',
    'project: alpha',
    'entity: acme',
    'session: acme-alpha',
    'coordinator: orchestrator',
    'operator: orchestrator',
    'seats:',
    '  - name: orchestrator',
    '    role: orchestrator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    launch: claude',
    '  - name: worker',
    '    role: builder',
    '    cli: codex',
    '    vendor: synthetic',
    '    model: Codex',
    '    version: "1"',
    '    launch: codex',
    '',
  ].join('\n'));

  upsertTeam(home, teamIdOf(mainRoot), {
    project: 'acme',
    root: mainRoot,
    entity: 'acme',
    session: 'acme',
    roster: [{ agent: 'agt_acme_chief', seat: 'chief', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  upsertTeam(home, teamIdOf(teamRoot), {
    project: 'alpha',
    root: teamRoot,
    entity: 'acme',
    session: 'acme-alpha',
    roster: [
      { agent: 'agt_alpha_lead', seat: 'orchestrator', role: 'coordinator', leads: true },
      { agent: 'agt_alpha_worker', seat: 'worker', role: 'implementer' },
    ],
    lifecycle: 'running',
  });

  const team = {
    project: 'alpha',
    entity: 'acme',
    session: 'acme-alpha',
    orchestrator: 'orchestrator',
    operator: 'orchestrator',
    workspace: { mode: 'shared', base: 'main' },
    seats: [
      { name: 'orchestrator', role: 'orchestrator', leads: true, cli: 'codex', cwd: '.', launch: 'codex' },
      { name: 'worker', role: 'builder', cli: 'codex', cwd: '.', launch: 'codex' },
    ],
    watch: { interval: 10, idleFirst: 300, idleRepeat: 1200, teamIdle: 600 },
  } as unknown as TeamFile;

  return { home, mainRoot, teamRoot, team };
}

describe('stopped-session idle suppression and once-only stale mail notice', () => {
  test('stopped session raises no seat.idle or team-idle alarm and reports stale mail once until team is up again', () => {
    const w = makeWorld();
    let live = true;
    const climbs: StatusClimb[] = [];
    const t0 = Date.parse('2026-12-11T21:00:00.000Z');
    const engine = createSeatStatusEngine({
      team: w.team,
      session: 'acme-alpha',
      root: w.teamRoot,
      home: w.home,
      idleThresholdSeconds: 60,
      hasAssignedWork: (seat) => seat === 'orchestrator' || seat === 'worker',
      sessionLive: () => live,
      deliverClimb: (climb) => { climbs.push(climb); return true; },
    });

    // Team was observed idle while running
    engine.observeSync('orchestrator', 'working', t0 - 10_000);
    engine.observeSync('worker', 'working', t0 - 10_000);
    engine.observeSync('orchestrator', 'idle', t0);
    engine.observeSync('worker', 'idle', t0);

    // Session stops (no lifecycle: stopped, no pause record — e.g. stopped herdr session / 0 live panes)
    live = false;

    // Tick past both idleFirst (60s) and teamIdle (600s) -> zero seat.idle, zero team-idle, 1 stale-mail notice
    const ev1 = engine.tickSync(t0 + 700_000);
    expect(ev1.filter((e) => e.input.kind === 'seat.idle')).toHaveLength(0);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);
    const stale1 = climbs.filter((c) => c.id.startsWith('evt-stale-mail'));
    expect(stale1).toHaveLength(1);
    expect(stale1[0]!.text).toContain('stale mail for a team that is not running');
    expect(stale1[0]!.text).toContain('orchestrator');
    expect(stale1[0]!.target.seat).toBe('chief');

    // Subsequent ticks while still stopped -> NO repeat stale-mail notice, NO idle alarms
    const ev2 = engine.tickSync(t0 + 1_400_000);
    expect(ev2.filter((e) => e.input.kind === 'seat.idle')).toHaveLength(0);
    expect(climbs.filter((c) => c.id.startsWith('evt-stale-mail'))).toHaveLength(1);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);

    // Team comes back up -> clears stale-mail latch
    live = true;
    engine.observeSync('orchestrator', 'working', t0 + 1_500_000, 'pane-lead');
    engine.observeSync('worker', 'working', t0 + 1_500_000, 'pane-worker');
    engine.tickSync(t0 + 1_510_000);

    // Team stops again -> reports stale mail once for the new stopped episode
    live = false;
    engine.tickSync(t0 + 1_600_000);
    expect(climbs.filter((c) => c.id.startsWith('evt-stale-mail'))).toHaveLength(2);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(0);
  });

  test('running team is unchanged: emits seat.idle and team-idle on schedule', () => {
    const w = makeWorld();
    const climbs: StatusClimb[] = [];
    const t0 = Date.parse('2026-12-11T21:00:00.000Z');
    const engine = createSeatStatusEngine({
      team: w.team,
      session: 'acme-alpha',
      root: w.teamRoot,
      home: w.home,
      idleThresholdSeconds: 60,
      hasAssignedWork: (seat) => seat === 'orchestrator' || seat === 'worker',
      sessionLive: () => true,
      deliverClimb: (climb) => { climbs.push(climb); return true; },
    });

    engine.observeSync('orchestrator', 'working', t0 - 10_000);
    engine.observeSync('worker', 'working', t0 - 10_000);
    engine.observeSync('orchestrator', 'idle', t0);
    engine.observeSync('worker', 'idle', t0);
    const ev = engine.tickSync(t0 + 700_000);
    expect(ev.some((e) => e.input.kind === 'seat.idle')).toBe(true);
    expect(climbs.filter((c) => c.id.startsWith('evt-team-idle'))).toHaveLength(1);
    expect(climbs.filter((c) => c.id.startsWith('evt-stale-mail'))).toHaveLength(0);
  });
});
