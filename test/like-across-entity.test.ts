// Cross-team `--like <seat>@<team>` copies a seat's launch recipe across teams of the same
// entity without copying source name, worktree, owner-only fields, or secrets; refuses foreign
// entities and private-to-public copies; reports accurate missing-seat / missing-team errors.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realSources as realAddSources, runAdd, type AddSources } from '../src/commands/add.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-11T19:45:00.000Z');

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function makeTeam(
  dir: string,
  home: string,
  project: string,
  opts: {
    entity?: string;
    visibility?: 'public' | 'private';
    extraSeatsYaml?: string;
    extraTrust?: string[];
  } = {},
): { root: string; lobby: string } {
  const entity = opts.entity ?? 'acme';
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const trust = [lobby, root, ...(opts.extraTrust ?? [])].map((p) => `  - ${p}`).join('\n');
  const vis = opts.visibility ? `visibility: ${opts.visibility}\n` : '';
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${project}\nentity: ${entity}\n${vis}coordinator: lead\noperator: lead\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n${trust}\nseats:\n  - name: lead\n    role: orchestrator\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    cwd: .\n    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions\n${opts.extraSeatsYaml ?? ''}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[project] ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead', workspace: 'w-lead' };
  });
  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: null,
    session: project,
    root,
    lobby,
    lobbies: { [project]: lobby },
    roster: [
      {
        agent: `agt_${createHash('sha256').update(`${project}/lead`).digest('hex').slice(0, 12)}`,
        seat: 'lead',
        role: 'orchestrator',
        leads: true,
      },
    ],
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return { root, lobby };
}

function dryAddSources(home: string): AddSources {
  return {
    ...realAddSources,
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => [{ name: 'lead', agent: 'claude', cwd: '.', pane: 'pane-lead', workspace: 'w-lead', status: 'idle' }],
    workspaces: () => [{ id: 'w-lead', label: 'lead' }],
    doctor: {
      ...realAddSources.doctor,
      home,
      onPath: () => true,
    },
    machine: () => ({ load: 0.1, cores: 4, loadPerCore: 0.025, memoryFree: 8_000_000_000, diskFree: 50_000_000_000, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
  };
}

describe('cross-team --like <seat>@<team>', () => {
  test('copies launch recipe across teams of the same entity without copying source name, worktree, owner fields, or secrets', async () => {
    const dir = tempDir('like-entity-ok-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const donorWt = join(dir, 'donor-wt');
    mkdirSync(donorWt, { recursive: true });
    const wrapper = join(dir, 'claude-ds.sh');
    writeFileSync(wrapper, '#!/bin/sh\nexec claude "$@"\n', { mode: 0o755 });

    // Donor team has a seat with custom wrapper launch, effort, and donor-specific cwd/nickname/label.
    makeTeam(dir, home, 'donor', {
      extraTrust: [donorWt],
      extraSeatsYaml: `  - name: impl-ds
    role: implementer
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.1"
    effort: high
    label: Donor Label
    nickname: DonorNick
    cwd: ../donor-wt
    launch: ${wrapper} --dangerously-load-development-channels server:team-inbox --dangerously-skip-permissions
`,
    });
    const { root: targetRoot } = makeTeam(dir, home, 'target');

    const io = testIo(targetRoot, { kind: 'owner' });
    const code = await runAdd(['wake-ds', '--like', 'impl-ds@donor', '--dry-run'], io, dryAddSources(home));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    // Recipe copied: wrapper launch, new seat name, stripped channel flag, no donor worktree/name/nickname/label
    expect(io.out).toContain('wake-ds');
    expect(io.out).toContain(wrapper);
    expect(io.out).not.toContain('donor-wt');
    expect(io.out).not.toContain('DonorNick');
    expect(io.out).not.toContain('Donor Label');
    expect(io.out).not.toContain('impl-ds');
  });

  test('refuses --like to another entity team and private-to-public cross-team copy', async () => {
    const dir = tempDir('like-entity-refuse-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });

    makeTeam(dir, home, 'foreign-team', {
      entity: 'other',
      extraSeatsYaml: `  - name: impl-ds
    role: implementer
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.1"
    cwd: .
    launch: /usr/local/bin/claude-ds.sh --dangerously-skip-permissions
`,
    });
    makeTeam(dir, home, 'private-donor', {
      entity: 'acme',
      visibility: 'private',
      extraSeatsYaml: `  - name: impl-ds
    role: implementer
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.1"
    cwd: .
    launch: /usr/local/bin/claude-ds.sh --dangerously-skip-permissions
`,
    });
    const { root: targetRoot } = makeTeam(dir, home, 'public-target', { entity: 'acme', visibility: 'public' });

    const foreignIo = testIo(targetRoot, { kind: 'owner' });
    const foreignCode = await runAdd(['wake-ds', '--like', 'impl-ds@foreign-team', '--dry-run'], foreignIo, dryAddSources(home));
    expect(foreignCode, `${foreignIo.out}\n${foreignIo.err}`).toBe(1);
    expect(foreignIo.err).toMatch(/entity/i);

    const privIo = testIo(targetRoot, { kind: 'owner' });
    const privCode = await runAdd(['wake-ds', '--like', 'impl-ds@private-donor', '--dry-run'], privIo, dryAddSources(home));
    expect(privCode, `${privIo.out}\n${privIo.err}`).toBe(1);
    expect(privIo.err).toMatch(/private/i);
  });

  test('reports accurate missing-seat and missing-team errors instead of looking up literal @ in local team', async () => {
    const dir = tempDir('like-entity-missing-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });

    makeTeam(dir, home, 'donor');
    const { root: targetRoot } = makeTeam(dir, home, 'target');

    const noSeatIo = testIo(targetRoot, { kind: 'owner' });
    const noSeatCode = await runAdd(['wake-ds', '--like', 'ghost@donor', '--dry-run'], noSeatIo, dryAddSources(home));
    expect(noSeatCode).toBe(1);
    expect(noSeatIo.err).toContain('team "donor" has no seat "ghost"');

    const noTeamIo = testIo(targetRoot, { kind: 'owner' });
    const noTeamCode = await runAdd(['wake-ds', '--like', 'ghost@no-such-team', '--dry-run'], noTeamIo, dryAddSources(home));
    expect(noTeamCode).toBe(1);
    expect(noTeamIo.err).toContain('no team "no-such-team"');
  });
});
