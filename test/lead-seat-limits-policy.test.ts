import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runConfig } from '../src/commands/config.ts';
import { checkStaffingLimits, LEAD_CHURN_TAG, recentLeadChurn } from '../src/config/staffing-limits.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(extraLimits = '') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-limits-policy-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const yaml = `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
${extraLimits ? `limits:\n${extraLimits}` : ''}seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    cwd: .
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        acme: {
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'pane-2', workspace: 'w2' },
          },
          worktrees: {},
        },
      },
    }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  return { root, home, team: parsed.team };
}

describe('lead seat limits: allowed-roles, churn_per_hour, and owner widening commands', () => {
  test('default allowed-roles refuses unlisted role and names owner widening command', () => {
    const { root, home, team } = makeScene();
    const worker = team.seats.find((s) => s.name === 'worker')!;
    const bad = checkStaffingLimits({
      home, root, team, seat: { ...worker, role: 'rogue' }, now: NOW,
    });
    expect(bad).not.toBeNull();
    expect(bad!).toContain('allowed-roles');
    expect(bad!).toContain('owner widens: team policy set entity allowed-roles ');
    expect(bad!).toContain('--entity acme-ent');
  });

  test('owner-signed allowed-roles restricts and widens lead config set seats.<seat>.role', async () => {
    const { root, home } = makeScene();
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-roles', value: 'builder,tester',
    }, { now: NOW }).ok).toBe(true);

    const opts = { home, now: () => NOW, agents: () => [] };
    const denied = testIo(root, LEAD);
    const deniedCode = await runConfig(['set', 'seats.worker.role', 'architect'], denied, opts);
    expect(deniedCode, denied.out + denied.err).toBe(2);
    expect(denied.err).toContain('allowed-roles');
    expect(denied.err).toContain('owner widens: team policy set entity allowed-roles ');
    expect(denied.err).toContain('--entity acme-ent');

    const deniedByIndex = testIo(root, LEAD);
    const idxCode = await runConfig(['set', 'seats.1.role', 'architect'], deniedByIndex, opts);
    expect(idxCode, deniedByIndex.out + deniedByIndex.err).toBe(2);
    expect(deniedByIndex.err).toContain('allowed-roles');

    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-roles', value: 'builder,tester,architect',
    }, { now: NOW }).ok).toBe(true);

    const allowed = testIo(root, LEAD);
    expect(await runConfig(['set', 'seats.worker.role', 'architect'], allowed, opts), allowed.err).toBe(0);
  });

  test('default limits.churn_per_hour (12/h) counts real lead adds written to team.log and refuses the 13th', async () => {
    const { root, home } = makeScene('  seats: 20\n');
    const sources: AddSources = {
      home,
      now: () => NOW,
      sessionState: () => 'absent',
      agents: () => [],
      workspaces: () => [],
      machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
      doctor: {
        version: () => '2.1.288',
        onPath: () => true,
        loggedIn: () => true,
        herdrVersion: () => '0.7.1',
        sessionRunning: () => false,
        now: () => NOW,
        home,
      },
      launch: {} as AddSources['launch'],
    };

    for (let i = 1; i <= 12; i += 1) {
      const io = testIo(root, LEAD);
      const code = await runAdd([`worker-${i}`, '--preset', 'claude-code', '--model', 'claude-opus-5-5'], io, sources);
      expect(code, `add #${i}: ${io.out}${io.err}`).toBe(0);
    }

    const logText = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    const churnLines = logText.split('\n').filter((line) => line.includes(` ${LEAD_CHURN_TAG} `));
    expect(churnLines.length).toBe(12);
    expect(recentLeadChurn(join(root, '.agents'), NOW)).toBe(12);
    // Two hours later the rolling 1h window is clear.
    expect(recentLeadChurn(join(root, '.agents'), new Date(NOW.getTime() + 7_200_000))).toBe(0);

    const thirteenth = testIo(root, LEAD);
    const blocked = await runAdd(['worker-13', '--preset', 'claude-code', '--model', 'claude-opus-5-5'], thirteenth, sources);
    expect(blocked).toBe(1);
    expect(thirteenth.err).toContain('limits.churn_per_hour');
    expect(thirteenth.err).toContain('owner widens: team config set limits.churn_per_hour=13');
  });

  test('limit refusals for allowed-models, seat-effort-max, limits.seats and limits.temporary include owner widening commands', () => {
    const { root, home, team } = makeScene('  seats: 2\n  temporary: 1\n');
    const worker = team.seats.find((s) => s.name === 'worker')!;

    // seat-effort-max
    expect(writePolicySet(home, {
      level: 'team', target: teamIdOf(root), teamRoot: root, name: 'seat-effort-max', value: 'builder=low',
    }, { now: NOW }).ok).toBe(true);
    const effortRefusal = checkStaffingLimits({
      home, root, team, seat: { ...worker, effort: 'high' }, now: NOW,
    });
    expect(effortRefusal).toContain('seat-effort-max');
    expect(effortRefusal).toContain('owner widens: team policy set team seat-effort-max "builder=high"');

    // allowed-models
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: ['claude-sonnet-5-5'],
    }, { now: NOW }).ok).toBe(true);
    const modelRefusal = checkStaffingLimits({
      home, root, team, seat: worker, now: NOW,
    });
    expect(modelRefusal).toContain('allowed-models');
    expect(modelRefusal).toContain('owner widens: team policy set entity allowed-models ');
    expect(modelRefusal).toContain('--entity acme-ent');

    // Reset allowed-models to * to test seats/temporary caps
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: '*',
    }, { now: NOW }).ok).toBe(true);
    const seatsRefusal = checkStaffingLimits({
      home, root, team, seat: { ...worker, effort: 'low' }, now: NOW, isAdd: true,
      running: [
        { name: 'lead', vendor: 'anthropic', temporary: false },
        { name: 'worker', vendor: 'anthropic', temporary: false },
      ],
    });
    expect(seatsRefusal).toContain('limits.seats');
    expect(seatsRefusal).toContain('owner widens: team config set limits.seats=3');

    const tempRefusal = checkStaffingLimits({
      home, root, team, seat: { ...worker, effort: 'low' }, now: NOW, isAdd: true, temporary: true,
      running: [
        { name: 'worker-tmp-01', vendor: 'anthropic', temporary: true },
      ],
    });
    expect(tempRefusal).toContain('limits.temporary');
    expect(tempRefusal).toContain('owner widens: team config set limits.temporary=2');
  });

  test('allowed-roles skip applies only when !isAdd and role matches baselineSeat exactly, while keeping other checks active', () => {
    const { root, home, team } = makeScene();
    const leadSeat = team.seats.find((s) => s.name === 'lead')!;
    const worker = team.seats.find((s) => s.name === 'worker')!;

    // (a) Unchanged role (coordinator) on swap (!isAdd) skips allowed-roles, but still enforces seat-effort-max & explicit allowed-models
    expect(writePolicySet(home, {
      level: 'team', target: teamIdOf(root), teamRoot: root, name: 'seat-effort-max', value: 'coordinator=low',
    }, { now: NOW }).ok).toBe(true);
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: ['claude-opus-5-5'],
    }, { now: NOW }).ok).toBe(true);
    const effortStillChecked = checkStaffingLimits({
      home, root, team, baselineTeam: team, seat: { ...leadSeat, effort: 'high' }, now: NOW, isAdd: false,
    });
    expect(effortStillChecked).toContain('seat-effort-max');
    const modelStillChecked = checkStaffingLimits({
      home, root, team, baselineTeam: team,
      seat: { ...leadSeat, effort: 'low', model: 'Claude Sonnet', launch: 'claude --model claude-sonnet-5-5' },
      now: NOW, isAdd: false,
    });
    expect(modelStillChecked).toContain('allowed-models');
    const unchangedAllowed = checkStaffingLimits({
      home, root, team, baselineTeam: team, seat: { ...leadSeat, effort: 'low' }, now: NOW, isAdd: false,
    });
    expect(unchangedAllowed).toBeNull();

    // (b) Changing role to a different disallowed role is refused (exact role-string equality required)
    const changedRole = checkStaffingLimits({
      home, root, team, baselineTeam: team, seat: { ...worker, role: 'coordinator' }, now: NOW, isAdd: false,
    });
    expect(changedRole).toContain('allowed-roles');

    // (c) Seat absent from baselineTeam (or isAdd: true) always runs full allowed-roles check
    const absentFromBaseline = checkStaffingLimits({
      home, root, team, baselineTeam: team, seat: { ...leadSeat, name: 'brand-new' }, now: NOW, isAdd: false,
    });
    expect(absentFromBaseline).toContain('allowed-roles');
    const addedSeat = checkStaffingLimits({
      home, root, team, baselineTeam: team, seat: { ...leadSeat, effort: 'low' }, now: NOW, isAdd: true,
    });
    expect(addedSeat).toContain('allowed-roles');
  });
});
