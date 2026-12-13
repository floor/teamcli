// P1.6: Placed lead edits non-reserved team config keys inside a Format 3 signed envelope;
// every owner-reserved key and protected seat stays strictly owner-only.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalDifferencesOf, approvalOf, envelopeApprovalOf, envelopeMatchesStanding } from '../src/approve/approval.ts';
import { runConfig } from '../src/commands/config.ts';
import { isOwnerReservedConfigPath } from '../src/config/edit.ts';
import { writeDevelopmentMode } from '../src/development_mode.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { keyOf } from '../src/store/keys.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T19:10:00Z');
const SESSION = 'cfg-team';

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'config-lead-edit-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  keyOf(home);

  const file = join(root, '.agents', 'team.yaml');
  const yaml = `format: 1
project: ${SESSION}
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 6
  temporary: 2
workspace:
  mode: shared
rules:
  - keep commits small
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions
  - name: owner-pane
    role: owner
    human: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude
  - name: builder-1
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    effort: low
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
`;
  writeFileSync(file, yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

  writeApproval(storePath(SESSION, root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: yaml }, [], home, NOW);

  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        [SESSION]: {
          worktrees: {},
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
          },
        },
      },
    }, null, 2)}\n`,
  );

  return { home, root, file };
}

const leadCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: SESSION };

describe('Lead team config on non-reserved keys (P1.6)', () => {
  test('placed lead can edit non-reserved seat fields while keeping Format 3 envelope valid', async () => {
    const { home, root, file } = fixtureWorld();
    const agents = () => [
      { name: 'lead', agent: 'claude', cwd: root, pane: 'pane-1', workspace: 'w1', status: 'idle' },
      { name: 'builder-1', agent: 'claude', cwd: root, pane: 'pane-2', workspace: 'w2', status: 'idle' },
    ];

    const effortIo = testIo(root, leadCaller);
    expect(await runConfig(['set', 'seats.builder-1.effort', 'medium'], effortIo, { home, now: () => NOW, agents }), effortIo.out + effortIo.err).toBe(0);

    const stopIo = testIo(root, leadCaller);
    expect(await runConfig(['set', 'seats.builder-1.stopped', 'true'], stopIo, { home, now: () => NOW, agents }), stopIo.out + stopIo.err).toBe(0);

    const parsed = validateTeamFile(readFileSync(file, 'utf8'), { home, root });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    expect(envelopeMatchesStanding(standing, parsed.team, home)).toBe(true);
  });

  test('placed lead is refused editing every owner-reserved key and protected seat', async () => {
    const { home, root, file } = fixtureWorld();
    const before = readFileSync(file, 'utf8');

    const forbidden: [string, string][] = [
      ['rules.0', 'loosen the rules'],
      ['limits.seats', '20'],
      ['budgets.check_every', '120'],
      ['trust', '/tmp'],
      ['orchestrator', 'builder-1'],
      ['watch.checks', '[]'],
      ['seats.lead.effort', 'high'],
      ['seats.owner-pane.label', 'hijacked'],
      ['seats.builder-1.reach', 'all'],
    ];

    for (const [key, val] of forbidden) {
      const io = testIo(root, leadCaller);
      const code = await runConfig(['set', key, val], io, { home, now: () => NOW });
      expect(code, `expected refusal for ${key}, got ${code}: ${io.out} ${io.err}`).toBe(1);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  test('placed lead is refused editing a seat beyond owner seat-effort-max policy', async () => {
    const { home, root } = fixtureWorld();
    expect(
      writePolicySet(home, {
        level: 'team',
        target: teamIdOf(root),
        teamRoot: root,
        name: 'seat-effort-max',
        value: 'builder=low',
      }, { now: NOW }).ok,
    ).toBe(true);

    const io = testIo(root, leadCaller);
    const code = await runConfig(['set', 'seats.builder-1.effort', 'high'], io, { home, now: () => NOW });
    expect(code).toBe(1);
    expect(io.err).toContain('seat-effort-max');
  });

  test('table-driven pin of every owner-reserved top-level key and seat field', async () => {
    const { home, root, file } = fixtureWorld();
    const parsed = validateTeamFile(readFileSync(file, 'utf8'), { home, root });
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

    const allReservedTopKeys = [
      'rules', 'trust', 'orchestrator', 'coordinator', 'limits', 'budgets', 'delegates',
      'entity', 'project', 'session', 'lobby', 'workspace', 'machine', 'grant', 'clients',
      'identity', 'policies', 'visibility', 'in_project', 'format',
    ];
    for (const key of allReservedTopKeys) {
      expect(isOwnerReservedConfigPath([key], parsed.team), `top key ${key} must be reserved`).toBe(true);
      expect(isOwnerReservedConfigPath([key, 'sub'], parsed.team), `nested ${key}.sub must be reserved`).toBe(true);
    }
    expect(isOwnerReservedConfigPath(['watch', 'checks'], parsed.team)).toBe(true);

    const allReservedSeatFields = ['human', 'reach', 'cwdOutside', 'cwd_outside', 'delegates'];
    for (const field of allReservedSeatFields) {
      expect(isOwnerReservedConfigPath(['seats', 'builder-1', field], parsed.team), `seat field ${field} must be reserved`).toBe(true);
    }
    expect(isOwnerReservedConfigPath(['seats', 'lead', 'effort'], parsed.team)).toBe(true);
    expect(isOwnerReservedConfigPath(['seats', 'owner-pane', 'label'], parsed.team)).toBe(true);
    // Non-reserved ordinary seat field stays allowed
    expect(isOwnerReservedConfigPath(['seats', 'builder-1', 'effort'], parsed.team)).toBe(false);
  });

  test('team config set enforces strict limits.vendors (unlisted vendor caps at 0) and fails closed when running list is unreadable', async () => {
    const { home, root, file } = fixtureWorld();
    const updatedYaml = readFileSync(file, 'utf8').replace(
      'limits:\n  seats: 6\n  temporary: 2',
      'limits:\n  seats: 6\n  temporary: 2\n  vendors:\n    anthropic: 4',
    );
    writeFileSync(file, updatedYaml);
    const parsed = validateTeamFile(updatedYaml, { home, root });
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
    writeApproval(storePath(SESSION, root, home), { approval: envelopeApprovalOf(parsed.team, root, NOW), file: updatedYaml }, [], home, NOW);
    // Explicitly widen allowed-models so this test exercises the limits.vendors gate directly.
    expect(writePolicySet(home, { level: 'entity', target: 'demo', name: 'allowed-models', value: '*' }, { now: NOW }).ok).toBe(true);

    const agents = () => [
      { name: 'lead', agent: 'claude', cwd: root, pane: 'pane-1', workspace: 'w1', status: 'idle' },
      { name: 'builder-1', agent: 'claude', cwd: root, pane: 'pane-2', workspace: 'w2', status: 'idle' },
    ];
    const io = testIo(root, leadCaller);
    const code = await runConfig(['set', 'seats.builder-1.vendor', 'mistral'], io, { home, now: () => NOW, agents });
    expect(code, `${io.out}\n${io.err}`).toBe(2);
    expect(io.err).toContain('allows 0 mistral seats');

    const unreadableIo = testIo(root, leadCaller);
    const unreadableCode = await runConfig(['set', 'seats.builder-1.stopped', 'true'], unreadableIo, {
      home,
      now: () => NOW,
      agents: () => null,
    });
    expect(unreadableCode).toBe(2);
    expect(unreadableIo.err).toContain('running seat list');
  });

  test('placed lead can set operator to an active non-human worker without drifting Format 3 envelope; human, protected, foreign seat, or operator-self-reassign are refused', async () => {
    const { home, root, file } = fixtureWorld();
    const agents = () => [
      { name: 'lead', agent: 'claude', cwd: root, pane: 'pane-1', workspace: 'w1', status: 'idle' },
      { name: 'builder-1', agent: 'claude', cwd: root, pane: 'pane-2', workspace: 'w2', status: 'idle' },
    ];

    // 1. Placed lead sets operator -> builder-1: succeeds, zero Format 3 drift.
    const okIo = testIo(root, leadCaller);
    const okCode = await runConfig(['set', 'operator', 'builder-1'], okIo, { home, now: () => NOW, agents });
    expect(okCode, `${okIo.out}\n${okIo.err}`).toBe(0);
    const after = validateTeamFile(readFileSync(file, 'utf8'), { home, root });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.team.operator).toBe('builder-1');
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind === 'verified') {
      expect(envelopeMatchesStanding(standing, after.team, home)).toBe(true);
      expect(approvalDifferencesOf(standing, after.team, home)).toEqual([]);
    }

    // 2. Human seat (owner-pane) is refused.
    const humanIo = testIo(root, leadCaller);
    expect(await runConfig(['set', 'operator', 'owner-pane'], humanIo, { home, now: () => NOW, agents })).toBe(2);
    expect(humanIo.err).toContain('non-human, non-protected agent seat');

    // 3. Protected seat (orchestrator = lead) is refused.
    const protIo = testIo(root, leadCaller);
    expect(await runConfig(['set', 'operator', 'lead'], protIo, { home, now: () => NOW, agents })).toBe(2);
    expect(protIo.err).toContain('non-human, non-protected agent seat');

    // 4. Seat of another team (undeclared here) is refused.
    const foreignIo = testIo(root, leadCaller);
    expect(await runConfig(['set', 'operator', 'other-team-worker'], foreignIo, { home, now: () => NOW, agents })).toBe(1);
    expect(foreignIo.err).toContain('operator');

    // 5. Operator seat itself (builder-1) cannot reassign operator.
    const opCaller = { kind: 'seat' as const, name: 'builder-1', pane: 'pane-2', session: SESSION };
    const opIo = testIo(root, opCaller);
    expect(await runConfig(['set', 'operator', 'builder-1'], opIo, { home, now: () => NOW, agents })).toBe(1);
    expect(opIo.err).toContain('only the owner');
  });

  test('dev-mode lift refuses reserved-key edit that would drift a signed Format 3 envelope, while Format 2 still lifts', async () => {
    // 1. Signed Format 3 team: dev-mode lead edit of limits.seats refuses and points to owner card.
    const f3 = fixtureWorld();
    expect(writeDevelopmentMode({ home: f3.home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);
    const f3Io = testIo(f3.root, leadCaller);
    const f3Code = await runConfig(['set', 'limits.seats', '10'], f3Io, { home: f3.home, now: () => NOW });
    expect(f3Code, `${f3Io.out}\n${f3Io.err}`).toBe(2);
    expect(f3Io.err).toContain('owner card');
    // File was not mutated.
    expect(readFileSync(f3.file, 'utf8')).toContain('seats: 6');

    // 2. Signed Format 2 team: same dev-mode lead edit still lifts.
    const f2 = fixtureWorld();
    const f2Yaml = readFileSync(f2.file, 'utf8');
    const f2Parsed = validateTeamFile(f2Yaml, { home: f2.home, root: f2.root });
    if (!f2Parsed.ok) throw new Error(f2Parsed.errors.map((e) => e.message).join('; '));
    writeApproval(storePath(SESSION, f2.root, f2.home), { approval: approvalOf(f2Parsed.team, f2.root, NOW), file: f2Yaml }, [], f2.home, NOW);
    expect(writeDevelopmentMode({ home: f2.home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);
    const f2Io = testIo(f2.root, leadCaller);
    const f2Code = await runConfig(['set', 'limits.seats', '10'], f2Io, { home: f2.home, now: () => NOW });
    expect(f2Code, `${f2Io.out}\n${f2Io.err}`).toBe(0);
    expect(readFileSync(f2.file, 'utf8')).toContain('seats: 10');
  });
});
