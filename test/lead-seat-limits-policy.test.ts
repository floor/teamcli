import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { checkStaffingLimits } from '../src/config/staffing-limits.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'w1:p1', session: 'acme' };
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
            lead: { stage: 'ready', pane: 'w1:p1', workspace: 'w1' },
            worker: { stage: 'ready', pane: 'w2:p1', workspace: 'w2' },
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
    expect(bad!).toContain('owner widens: team policy set --entity acme-ent allowed-roles');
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
    expect(denied.err).toContain('owner widens: team policy set --entity acme-ent allowed-roles');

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

  test('limits.churn_per_hour caps rolling 1h lead add/swap actions and ignores older entries', () => {
    const { root, home, team } = makeScene('  churn_per_hour: 2\n');
    const worker = team.seats.find((s) => s.name === 'worker')!;
    const logPath = join(root, '.agents', 'team.log');
    // 1 old entry (2h ago) + 1 recent entry (10m ago) => 1 < 2 => allowed
    writeFileSync(logPath, [
      '2026-12-12T21:00:00.000Z lead-add [leads-own-team:lead] acme/w1:p1 add worker-2',
      '2026-12-12T22:50:00.000Z lead-add [leads-own-team:lead] acme/w1:p1 add worker-3',
    ].join('\n') + '\n');
    expect(checkStaffingLimits({
      home, root, team, seat: worker, now: NOW, isAdd: true, churnDir: join(root, '.agents'),
    })).toBeNull();

    // Add a 2nd recent entry => 2 >= 2 => refused with widening command
    writeFileSync(logPath, [
      '2026-12-12T21:00:00.000Z lead-add [leads-own-team:lead] acme/w1:p1 add worker-2',
      '2026-12-12T22:50:00.000Z lead-add [leads-own-team:lead] acme/w1:p1 add worker-3',
      '2026-12-12T22:55:00.000Z swap [leads-own-team:lead] acme/w1:p1 swap worker',
    ].join('\n') + '\n');
    const refused = checkStaffingLimits({
      home, root, team, seat: worker, now: NOW, isAdd: true, churnDir: join(root, '.agents'),
    });
    expect(refused).not.toBeNull();
    expect(refused!).toContain('limits.churn_per_hour');
    expect(refused!).toContain('owner widens: team config set limits.churn_per_hour=3');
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
    expect(effortRefusal).toContain('owner widens: team policy set --entity acme-ent seat-effort-max "builder=high"');

    // allowed-models
    expect(writePolicySet(home, {
      level: 'entity', target: 'acme-ent', name: 'allowed-models', value: ['claude-sonnet-5-5'],
    }, { now: NOW }).ok).toBe(true);
    const modelRefusal = checkStaffingLimits({
      home, root, team, seat: worker, now: NOW,
    });
    expect(modelRefusal).toContain('allowed-models');
    expect(modelRefusal).toContain('owner widens: team policy set --entity acme-ent allowed-models');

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
});
