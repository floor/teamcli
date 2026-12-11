// P1.3 Milestone 2: Format 3 approvalDifferencesOf, relative trust auto-resolve,
// and consistent refusal of invalid signatures in dev mode.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalDifferencesOf, envelopeApprovalOf, envelopeMatchesStanding } from '../src/approve/approval.ts';
import { runAdd } from '../src/commands/add.ts';
import { writeDevelopmentMode } from '../src/development_mode.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { keyOf } from '../src/store/keys.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-10T18:35:00Z');

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'envelope-parity-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  return { base, home, root, lobby };
}

function makeTeamYaml(root: string, lobby: string, extra: { limits?: string; extraSeats?: string; leadModel?: string; trust?: string } = {}): string {
  return `format: 1
project: parity-team
entity: demo
session: parity-team
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
${extra.trust ?? `  - ${root}\n  - ${lobby}`}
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
  - name: builder-1
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
${extra.extraSeats ?? ''}`;
}

describe('Format 3 approvalDifferencesOf', () => {
  test('ordinary non-orchestrator seat add/swap produces zero approval drift; owner-reserved edits still produce drift', () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    const base = validateTeamFile(yaml, { home, root });
    if (!base.ok) throw new Error(base.errors.map((e) => e.message).join('; '));

    const store = storePath(base.team.project, root, home);
    writeApproval(store, { approval: envelopeApprovalOf(base.team, root, NOW), file: yaml }, [], home, NOW);
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;

    const added = validateTeamFile(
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
      { home, root },
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(approvalDifferencesOf(standing, added.team, home)).toEqual([]);

    const tamperedLimits = validateTeamFile(makeTeamYaml(root, lobby, { limits: '99' }), { home, root });
    expect(tamperedLimits.ok).toBe(true);
    if (!tamperedLimits.ok) return;
    expect(approvalDifferencesOf(standing, tamperedLimits.team, home).length).toBeGreaterThan(0);

    const tamperedLead = validateTeamFile(makeTeamYaml(root, lobby, { leadModel: 'Claude Sonnet' }), { home, root });
    expect(tamperedLead.ok).toBe(true);
    if (!tamperedLead.ok) return;
    expect(approvalDifferencesOf(standing, tamperedLead.team, home).length).toBeGreaterThan(0);
  });

  test('removing or un-protecting a protected seat produces drift matching envelopeMatchesStanding', () => {
    const { home, root, lobby } = fixtureWorld();
    const withHuman = makeTeamYaml(root, lobby, {
      extraSeats: `  - name: owner-pane
    role: owner
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    human: true
    launch: claude
`,
    });
    const base = validateTeamFile(withHuman, { home, root });
    if (!base.ok) throw new Error(base.errors.map((e) => e.message).join('; '));

    const store = storePath(base.team.project, root, home);
    writeApproval(store, { approval: envelopeApprovalOf(base.team, root, NOW), file: withHuman }, [], home, NOW);
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;

    // 1. Removing the protected human seat must produce drift.
    const removed = validateTeamFile(makeTeamYaml(root, lobby), { home, root });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(envelopeMatchesStanding(standing, removed.team, home)).toBe(false);
    expect(approvalDifferencesOf(standing, removed.team, home).length).toBeGreaterThan(0);

    // 2. Clearing human: true on the protected seat must also produce drift.
    const demoted = validateTeamFile(
      makeTeamYaml(root, lobby, {
        extraSeats: `  - name: owner-pane
    role: owner
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude
`,
      }),
      { home, root },
    );
    expect(demoted.ok).toBe(true);
    if (!demoted.ok) return;
    expect(envelopeMatchesStanding(standing, demoted.team, home)).toBe(false);
    expect(approvalDifferencesOf(standing, demoted.team, home).length).toBeGreaterThan(0);
  });

  test('changing a signed envelope field such as lobby produces drift iff envelope bytes changed', () => {
    const { base: tmpBase, home, root, lobby } = fixtureWorld();
    const lobby2 = join(home, 'lobby-2');
    mkdirSync(lobby2, { mode: 0o700 });
    const yaml = makeTeamYaml(root, lobby, { trust: `  - ${root}\n  - ${lobby}\n  - ${lobby2}` });
    const base = validateTeamFile(yaml, { home, root });
    if (!base.ok) throw new Error(base.errors.map((e) => e.message).join('; '));

    const store = storePath(base.team.project, root, home);
    writeApproval(store, { approval: envelopeApprovalOf(base.team, root, NOW), file: yaml }, [], home, NOW);
    const standing = approvalStanding(root, home);
    expect(standing.kind).toBe('verified');
    if (standing.kind !== 'verified') return;

    const movedLobby = validateTeamFile(
      makeTeamYaml(root, lobby2, { trust: `  - ${root}\n  - ${lobby}\n  - ${lobby2}` }),
      { home, root },
    );
    expect(movedLobby.ok).toBe(true);
    if (!movedLobby.ok) return;
    expect(tmpBase.length).toBeGreaterThan(0);
    expect(envelopeMatchesStanding(standing, movedLobby.team, home)).toBe(false);
    expect(approvalDifferencesOf(standing, movedLobby.team, home).length).toBeGreaterThan(0);
  });
});

describe('Relative trust auto-resolve inside repo root', () => {
  test('resolves in-repo relative trust entries alongside absolute paths and refuses escaping paths', () => {
    const { home, root, lobby } = fixtureWorld();
    const okYaml = makeTeamYaml(root, lobby, {
      trust: `  - .\n  - src\n  - ${lobby}`,
    });
    const okRes = validateTeamFile(okYaml, { home, root });
    expect(okRes.ok, okRes.ok ? undefined : okRes.errors.map((e) => e.message).join('; ')).toBe(true);
    if (okRes.ok) {
      expect(okRes.team.trust).toEqual([root, join(root, 'src'), lobby]);
    }

    const escapeYaml = makeTeamYaml(root, lobby, {
      trust: `  - ../outside\n  - ${lobby}`,
    });
    const escapeRes = validateTeamFile(escapeYaml, { home, root });
    expect(escapeRes.ok).toBe(false);
  });
});

describe('Invalid envelope signature refuses in team add even in dev mode', () => {
  test('team add refuses a refused standing even when local-fast dev mode is active', async () => {
    const { home, root, lobby } = fixtureWorld();
    const yaml = makeTeamYaml(root, lobby);
    writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
    keyOf(home);
    expect(writeDevelopmentMode({ home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);

    const io = testIo(root, { kind: 'owner' });
    const code = await runAdd(['builder-2', '--like', 'builder-1', '--dry-run'], io, {
      home,
      now: () => NOW,
      standing: () => ({
        kind: 'refused',
        why: 'the record does not carry a valid signature: it was changed after approval, or written without the key',
      }),
    } as never);
    expect(code).toBe(1);
    expect(io.err).toContain('the record does not carry a valid signature');
  });
});
