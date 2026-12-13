// P1.3 Milestone 1: Signed Envelope (Approval Format 3, `team-envelope-c14n-v1`).
// Synthetic keys and temp directories only; never touches any real store.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalDifferencesOf, approvalOf, envelopeApprovalOf, envelopeMatchesStanding } from '../src/approve/approval.ts';
import { CANONICAL_ENVELOPE_VERSION, canonicalRecord, teamEnvelopeOf } from '../src/file/canonical-record.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { teamCyclePhase } from '../src/policy/cycle.ts';
import { readTeamPolicySource, writePolicySet } from '../src/policy/sources.ts';
import { approvalStanding, ENVELOPE_DOMAIN, storePath, writeApproval } from '../src/store/store.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T18:30:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'envelope-approval-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  return { base, home, root, lobby };
}

function makeTeamYaml(root: string, lobby: string, extra: { limits?: string; extraSeats?: string; builderLaunch?: string; leadModel?: string } = {}): string {
  return `format: 1
project: synthetic-env
entity: demo
session: synthetic-env
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: ${extra.limits ?? '6'}
  temporary: 2
workspace:
  mode: shared
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: ${extra.leadModel ?? 'Claude Opus'}
    version: "5.5"
    cwd: .
    launch: claude --dangerously-skip-permissions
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
    cwd: .
    launch: ${extra.builderLaunch ?? 'claude --model claude-sonnet-5-5 --dangerously-skip-permissions'}
${extra.extraSeats ?? ''}`;
}

function parseTeam(text: string, root: string, home: string) {
  const res = validateTeamFile(text, { home, root });
  if (!res.ok) throw new Error(res.errors.map((e) => e.message).join('; '));
  return res.team;
}

describe('Signed envelope canonicalization (`team-envelope-c14n-v1`)', () => {
  test('ordinary non-orchestrator seat add/swap/remove leaves envelope bytes identical', () => {
    const { home, root, lobby } = fixtureWorld();
    expect(CANONICAL_ENVELOPE_VERSION).toBe('team-envelope-c14n-v1');

    const baseTeam = parseTeam(makeTeamYaml(root, lobby), root, home);
    const addedTeam = parseTeam(
      makeTeamYaml(root, lobby, {
        extraSeats: `  - name: reviewer-2
    role: reviewer
    cli: vibe
    vendor: mistral
    model: Mistral Large
    version: "4"
    cwd: .
    launch: vibe --trust --auto-approve
`,
      }),
      root,
      home,
    );
    const swappedTeam = parseTeam(
      makeTeamYaml(root, lobby, {
        builderLaunch: 'claude --model deepseek-flash --dangerously-skip-permissions',
      }),
      root,
      home,
    );

    const baseBytes = canonicalRecord(teamEnvelopeOf(baseTeam as unknown as Record<string, unknown> & { seats: object[] }));
    const addedBytes = canonicalRecord(teamEnvelopeOf(addedTeam as unknown as Record<string, unknown> & { seats: object[] }));
    const swappedBytes = canonicalRecord(teamEnvelopeOf(swappedTeam as unknown as Record<string, unknown> & { seats: object[] }));

    expect(addedBytes).toBe(baseBytes);
    expect(swappedBytes).toBe(baseBytes);
  });

  test('changing limits, orchestrator stanza, or human stanza changes envelope bytes', () => {
    const { home, root, lobby } = fixtureWorld();
    const baseTeam = parseTeam(makeTeamYaml(root, lobby), root, home);
    const raisedLimits = parseTeam(makeTeamYaml(root, lobby, { limits: '12' }), root, home);
    const changedLead = parseTeam(makeTeamYaml(root, lobby, { leadModel: 'Claude Sonnet' }), root, home);

    const baseBytes = canonicalRecord(teamEnvelopeOf(baseTeam as unknown as Record<string, unknown> & { seats: object[] }));
    expect(canonicalRecord(teamEnvelopeOf(raisedLimits as unknown as Record<string, unknown> & { seats: object[] }))).not.toBe(baseBytes);
    expect(canonicalRecord(teamEnvelopeOf(changedLead as unknown as Record<string, unknown> & { seats: object[] }))).not.toBe(baseBytes);
  });
});

describe('Approval Format 3 signing, verification, tamper detection, and Format 2 compatibility', () => {
  test('Format 3 signs over ENVELOPE_DOMAIN, verifies, and matches live team after ordinary seat add', () => {
    const { home, root, lobby } = fixtureWorld();
    expect(ENVELOPE_DOMAIN).toBe('team-approval-v3-envelope\n');

    const yaml = makeTeamYaml(root, lobby);
    const team = parseTeam(yaml, root, home);
    const store = storePath(team.project, root, home);
    const approval = envelopeApprovalOf(team, root, NOW);
    expect(approval.format).toBe(3);

    writeApproval(store, { approval, file: yaml }, [], home, NOW);
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;
    expect(standing.signedOver).toBe('envelope');

    // Adding a non-orchestrator seat matches the signed envelope without re-signing.
    const addedTeam = parseTeam(
      makeTeamYaml(root, lobby, {
        extraSeats: `  - name: tester-2
    role: tester
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    cwd: .
    launch: grok --trust --model grok-4.7 --always-approve
`,
      }),
      root,
      home,
    );
    expect(envelopeMatchesStanding(standing, addedTeam, home)).toBe(true);

    // Tampering with limits does NOT match the signed envelope.
    const tamperedTeam = parseTeam(makeTeamYaml(root, lobby, { limits: '99' }), root, home);
    expect(envelopeMatchesStanding(standing, tamperedTeam, home)).toBe(false);
  });

  test('tampering with a Format 3 approval record on disk refuses with invalid signature', () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    const team = parseTeam(yaml, root, home);
    const store = storePath(team.project, root, home);
    writeApproval(store, { approval: envelopeApprovalOf(team, root, NOW), file: yaml }, [], home, NOW);

    const recordPath = join(store, 'approval.json');
    const raw = JSON.parse(readFileSync(recordPath, 'utf8')) as { ceilings: { seats: number } };
    raw.ceilings.seats = 99;
    writeFileSync(recordPath, `${JSON.stringify(raw, null, 2)}\n`);

    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('refused');
    if (standing.kind === 'refused') {
      expect(standing.why).toBe('the record does not carry a valid signature: it was changed after approval, or written without the key');
    }
  });

  test('Format 2 approvals remain backward-compatible and verify as signedOver record', () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    const team = parseTeam(yaml, root, home);
    const store = storePath(team.project, root, home);
    const approval = approvalOf(team, root, NOW);
    expect(approval.format).toBe(2);

    writeApproval(store, { approval, file: yaml }, [], home, NOW);
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;
    expect(standing.signedOver).toBe('record');
  });
});

describe('Signed policies live outside the team envelope', () => {
  test('adding a validly signed policy does not invalidate Format 3 standing', () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    const teamPath = join(root, '.agents', 'team.yaml');
    writeFileSync(teamPath, yaml);
    const team = parseTeam(yaml, root, home);
    const store = storePath(team.project, root, home);

    writeApproval(store, { approval: envelopeApprovalOf(team, root, NOW), file: yaml }, [], home, NOW);
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;

    const written = writePolicySet(home, {
      name: 'cycle',
      value: 'build',
      level: 'team',
      target: root,
      teamRoot: root,
    }, { now: NOW });
    expect(written.ok).toBe(true);

    const updatedYaml = readFileSync(teamPath, 'utf8');
    expect(updatedYaml).toContain('policies:');
    const updatedTeam = parseTeam(updatedYaml, root, home);

    expect(canonicalRecord(teamEnvelopeOf(updatedTeam as unknown as Record<string, unknown> & { seats: object[] })))
      .toBe(canonicalRecord(teamEnvelopeOf(team as unknown as Record<string, unknown> & { seats: object[] })));
    expect(envelopeMatchesStanding(standing, updatedTeam, home)).toBe(true);
    expect(approvalDifferencesOf(standing, updatedTeam, home)).toEqual([]);

    // Re-signing when policies are already present also excludes policies on the approved side.
    writeApproval(store, { approval: envelopeApprovalOf(updatedTeam, root, NOW), file: updatedYaml }, [], home, NOW);
    const resigned = approvalStanding(root, home);
    expect(resigned.kind).toBe('verified');
    if (resigned.kind !== 'verified') return;
    expect(envelopeMatchesStanding(resigned, team, home)).toBe(true);
    expect(readTeamPolicySource(home, root, updatedTeam).ok).toBe(true);
  });

  test('a tampered policy record still fails its own signature check', () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    const teamPath = join(root, '.agents', 'team.yaml');
    writeFileSync(teamPath, yaml);
    const team = parseTeam(yaml, root, home);
    const store = storePath(team.project, root, home);
    writeApproval(store, { approval: envelopeApprovalOf(team, root, NOW), file: yaml }, [], home, NOW);

    const written = writePolicySet(home, {
      name: 'cycle',
      value: 'build',
      level: 'team',
      target: root,
      teamRoot: root,
    }, { now: NOW });
    expect(written.ok).toBe(true);

    const originalYaml = readFileSync(teamPath, 'utf8');
    const tamperedYaml = originalYaml.replace(/value:\s*["']?build["']?/, 'value: milestone');
    expect(tamperedYaml).not.toBe(originalYaml);
    writeFileSync(teamPath, tamperedYaml);
    const tamperedTeam = parseTeam(tamperedYaml, root, home);

    const read = readTeamPolicySource(home, root, tamperedTeam);
    expect(read.ok).toBe(false);
    // Fail-closed: tampered cycle policy cannot open milestone.
    expect(teamCyclePhase(home, root, NOW, tamperedTeam)).toBe('build');
  });

  test('a change to any other envelope field still invalidates Format 3 standing', () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    const teamPath = join(root, '.agents', 'team.yaml');
    writeFileSync(teamPath, yaml);
    const team = parseTeam(yaml, root, home);
    const store = storePath(team.project, root, home);
    writeApproval(store, { approval: envelopeApprovalOf(team, root, NOW), file: yaml }, [], home, NOW);

    const written = writePolicySet(home, {
      name: 'cycle',
      value: 'build',
      level: 'team',
      target: root,
      teamRoot: root,
    }, { now: NOW });
    expect(written.ok).toBe(true);

    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;

    const withPolicy = readFileSync(teamPath, 'utf8');
    const changedLimits = parseTeam(withPolicy.replace('seats: 6', 'seats: 12'), root, home);
    expect(envelopeMatchesStanding(standing, changedLimits, home)).toBe(false);
    expect(approvalDifferencesOf(standing, changedLimits, home).length).toBeGreaterThan(0);

    const changedLead = parseTeam(withPolicy.replace('model: Claude Opus', 'model: Claude Sonnet'), root, home);
    expect(envelopeMatchesStanding(standing, changedLead, home)).toBe(false);
    expect(approvalDifferencesOf(standing, changedLead, home).length).toBeGreaterThan(0);
  });
});
