// P1.5 Commit 1: Unified staffing-limits gate shared by `team add` and `team swap`.
// Synthetic temp homes and policies only; never touches any real store.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStaffingLimits } from '../src/config/staffing-limits.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T19:00:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld(vendorsBlock = '') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'staffing-limits-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  keyOf(home);

  const yaml = `format: 1
project: limits-team
entity: demo
session: limits-team
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 4
  temporary: 1
${vendorsBlock}workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions
  - name: reviewer-1
    role: reviewer
    cli: vibe
    vendor: mistral
    launcher: vibe
    model: Mistral Large
    version: "4"
    cwd: .
    launch: vibe
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  return { home, root, team: parsed.team };
}

describe('checkStaffingLimits (unified add/swap limits gate)', () => {
  test('allows a new lab within limits.seats when limits.vendors is omitted and policies permit', () => {
    const { home, root, team } = fixtureWorld();
    const reviewer = team.seats.find((s) => s.name === 'reviewer-1')!;
    const problem = checkStaffingLimits({
      home,
      root,
      team,
      seat: reviewer,
      now: NOW,
      isAdd: true,
      running: [{ name: 'lead', vendor: 'anthropic', temporary: false }],
    });
    expect(problem).toBeNull();
  });

  test('enforces strict vendor caps when limits.vendors is set (unlisted vendor caps at 0)', () => {
    const { home, root, team } = fixtureWorld('  vendors:\n    anthropic: 2\n');
    const reviewer = team.seats.find((s) => s.name === 'reviewer-1')!;
    const problem = checkStaffingLimits({
      home,
      root,
      team,
      seat: reviewer,
      now: NOW,
      isAdd: true,
      running: [{ name: 'lead', vendor: 'anthropic', temporary: false }],
    });
    expect(problem).toContain('mistral');
    expect(problem).toContain('0');
  });

  test('refuses when seat count exceeds limits.seats', () => {
    const { home, root, team } = fixtureWorld();
    const reviewer = team.seats.find((s) => s.name === 'reviewer-1')!;
    const problem = checkStaffingLimits({
      home,
      root,
      team,
      seat: reviewer,
      now: NOW,
      isAdd: true,
      running: [
        { name: 'lead', vendor: 'anthropic', temporary: false },
        { name: 'b1', vendor: 'anthropic', temporary: false },
        { name: 'b2', vendor: 'openai', temporary: false },
        { name: 'b3', vendor: 'xai', temporary: false },
      ],
    });
    expect(problem).toContain('allows 4 seats');
  });

  test('enforces allowed-models and entity model-rule together', () => {
    const { home, root, team } = fixtureWorld();
    expect(
      writePolicySet(home, {
        level: 'entity',
        target: 'demo',
        name: 'model-rule',
        value: 'reviewer=anthropic+openai',
      }, { now: NOW }).ok,
    ).toBe(true);
    const reviewer = team.seats.find((s) => s.name === 'reviewer-1')!;
    const problem = checkStaffingLimits({
      home,
      root,
      team,
      seat: reviewer,
      now: NOW,
      isAdd: true,
      running: [{ name: 'lead', vendor: 'anthropic', temporary: false }],
    });
    expect(problem).toContain('model rule');
  });

  test('enforces allowed-models policy from team level', () => {
    const { home, root, team } = fixtureWorld();
    expect(
      writePolicySet(home, {
        level: 'team',
        target: teamIdOf(root),
        teamRoot: root,
        name: 'allowed-models',
        value: ['claude-opus-5-5'],
      }, { now: NOW }).ok,
    ).toBe(true);
    const reviewer = team.seats.find((s) => s.name === 'reviewer-1')!;
    const problem = checkStaffingLimits({
      home,
      root,
      team,
      seat: reviewer,
      now: NOW,
      isAdd: true,
      running: [{ name: 'lead', vendor: 'anthropic', temporary: false }],
    });
    expect(problem).not.toBeNull();
  });
});
