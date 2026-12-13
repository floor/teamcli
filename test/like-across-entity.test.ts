// Cross-team `--like <seat>@<team>` copies a seat's launch recipe across teams of the same
// entity without copying source name, worktree, owner-only fields, or secrets; refuses foreign
// entities and private-to-public copies; reports accurate missing-seat / missing-team errors.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { Caller, CallerSources } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { realSources as realAddSources, runAdd, type AddSources } from '../src/commands/add.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { runSwap } from '../src/commands/swap.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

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

  test('local and remote add --like keep copied cwd and recorded worktree relative, drop donor checkout paths, and allow subsequent grok-build swap', async () => {
    const dir = tempDir('like-relative-cwd-');
    const home = join(dir, 'home');
    const repos = join(dir, 'repos');
    const worktrees = join(dir, 'worktrees');
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    mkdirSync(repos, { recursive: true });
    mkdirSync(worktrees, { recursive: true });

    writeFileSync(
      join(home, '.config', 'team', 'entities.yaml'),
      `entities:\n  acme:\n    root: ${repos}\n    worktrees: ${worktrees}\n`,
    );

    const initGit = (root: string): void => {
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
      writeFileSync(join(root, 'README.md'), 'synthetic\n');
      execFileSync('git', ['add', 'README.md'], { cwd: root, stdio: 'ignore' });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });
    };

    const donorWt = join(worktrees, 'donor', 'builder-3');
    mkdirSync(donorWt, { recursive: true });
    const { root: donorRoot } = makeTeam(repos, home, 'donor', {
      extraTrust: [worktrees],
      extraSeatsYaml: `  - name: builder-3
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    cwd: "{worktrees}/donor/builder-3"
    launch: codex --model gpt-6.1-sol
`,
    });
    initGit(donorRoot);

    const { root: targetRoot } = makeTeam(repos, home, 'target', { extraTrust: [worktrees] });
    initGit(targetRoot);

    // 1. Local real add --like on a shared team (same shape as material-addons, mocked launcher).
    const mockSources = (project: string): AddSources => ({
      ...dryAddSources(home),
      sessionState: () => 'running',
      agents: () => [{ name: 'lead', agent: 'claude', cwd: '.', pane: 'pane-lead', workspace: 'w-lead', status: 'idle' }],
      workspaces: () => [{ id: 'w-lead', label: 'lead' }],
      doctor: {
        ...dryAddSources(home).doctor,
        herdr: () => true,
        herdrVersion: () => '0.8.0',
        sessionRunning: () => true,
        version: () => '2.0.0',
        agents: () => [],
        running: () => [],
        loggedIn: () => true,
      } as never,
      launch: {
        startServer: () => true,
        sessionUp: () => true,
        createWorkspace: () => ({ pane: `pane-${project}-builder`, workspace: `ws-${project}-builder` }),
        paneRun: () => true,
        typeLine: () => true,
        renameAgent: () => true,
        closeWorkspace: () => true,
        stopSession: () => true,
        kill: () => true,
        agentPanes: () => [],
        agentList: () => [],
        workspaces: () => [],
        workspacePanes: () => [],
        seatStates: () => ({}),
        processInfo: () => null,
        classify: () => 'idle',
        paneText: () => readFileSync(new URL('./fixtures/codex/0.167.0/idle.txt', import.meta.url), 'utf8'),
        foreground: () => ['codex'],
        pressEnter: () => true,
        sleep: async () => {},
        now: () => NOW.getTime(),
      } as never,
    });
    const addIo = testIo(targetRoot, { kind: 'owner' });
    const addCode = await runAdd(['builder', '--like', 'builder-3@donor'], addIo, mockSources('target'));
    expect(addCode, `${addIo.out}\n${addIo.err}`).toBe(0);

    const targetYaml = readFileSync(join(targetRoot, '.agents', 'team.yaml'), 'utf8');
    expect(targetYaml).not.toContain('donor');
    expect(targetYaml).not.toMatch(/^\s+cwd:\s*['"]?(?:\/|~)/m);

    const loaded = readTeamConfig(targetRoot, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const addedSeat = loaded.team.seats.find((seat) => seat.name === 'builder');
    expect(addedSeat).toBeDefined();
    expect(isAbsolute(addedSeat!.cwd)).toBe(false);
    expect(addedSeat!.cwd).toBe(relative(targetRoot, join(worktrees, 'target', 'builder')));

    // Recorded worktree in team.state.json must also be relative (never absolute).
    const state = readState(join(targetRoot, '.agents')).sessions.target;
    const wt = state?.worktrees['seat-builder'];
    expect(wt).toBeDefined();
    expect(isAbsolute(wt!.path)).toBe(false);
    expect(wt!.path).toBe(relative(targetRoot, join(worktrees, 'target', 'builder')));

    // Subsequent swap to grok-build must succeed (no "workspace.base/path required ... cwd must be relative").
    const swapIo = testIo(targetRoot, { kind: 'owner' });
    const swapCode = await runSwap(['builder', 'grok-build', '--dry-run'], swapIo, {
      home,
      now: NOW,
      sources: {
        sessionRunning: () => false,
        agents: () => [],
        screen: () => ({ kind: 'idle' }),
        paneText: () => '',
        foregroundCwd: () => targetRoot,
        version: () => '1.0.0',
        onPath: () => true,
        close: () => true,
        launch: async () => ({ ok: true, pane: 'pane-1', workspace: 'w-1' }),
      } as never,
    });
    expect(swapCode, `${swapIo.out}\n${swapIo.err}`).toBe(0);
    expect(swapIo.err).toBe('');
    expect(swapIo.out).toContain('swap builder to grok-build (dry run)');
    expect(swapIo.out).not.toContain(worktrees);

    // 2. Remote add --like via remote-main team-add (same path as --machine <node>).
    const { root: remoteTargetRoot } = makeTeam(repos, home, 'remote-target', { extraTrust: [worktrees] });
    initGit(remoteTargetRoot);
    const store = seatOwner(home);
    const allowWords = ['allow', '--entity', 'acme', '--seat', 'lead@acme', '--from-machine', 'mac'];
    const asked = testIo(home, { kind: 'owner-no-tty' });
    expect(await runRemoteMain([...allowWords, '--request'], asked, { home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }), asked.err).toBe(0);
    const approvalId = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
    expect(approveOwnerAction(home, approvalId, 'oui', store, NOW)).toMatchObject({ ok: true });
    const apply = testIo(home, { kind: 'owner-no-tty' });
    expect(await runRemoteMain([...allowWords, '--approval', approvalId], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);

    const remoteIo = testIo(home, { kind: 'unplaced', reason: "this machine's owner signs on another machine", pinned: true } as Caller);
    remoteIo.callerSources = (): CallerSources => ({
      ancestors: () => [
        { pid: 40, name: 'zsh' },
        { pid: 39, name: 'sshd' },
        { pid: 38, name: 'sshd' },
        { pid: 1, name: 'systemd' },
      ],
      agents: () => null,
      paneRootPid: () => null,
      env: {},
      stdinIsTTY: false,
    });
    const remoteCode = await runRemoteMain(
      ['team-add', '--entity', 'acme', '--as', 'lead@acme', '--from-machine', 'mac', '--team', 'remote-target', '--seat', 'builder', '--like', 'builder-3@donor'],
      remoteIo,
      {
        home,
        now: () => NOW,
        ownerSeatStore: store,
        addRunner: (argv, io) => runAdd(argv, io, mockSources('remote-target')),
      },
    );
    expect(remoteCode, `${remoteIo.out}\n${remoteIo.err}`).toBe(0);
    const remoteState = readState(join(remoteTargetRoot, '.agents')).sessions['remote-target'];
    const remoteWt = remoteState?.worktrees['seat-builder'];
    expect(remoteWt).toBeDefined();
    expect(isAbsolute(remoteWt!.path)).toBe(false);
    expect(remoteWt!.path).toBe(relative(remoteTargetRoot, join(worktrees, 'remote-target', 'builder')));

    const remoteSwapIo = testIo(remoteTargetRoot, { kind: 'owner' });
    const remoteSwapCode = await runSwap(['builder', 'grok-build', '--dry-run'], remoteSwapIo, {
      home,
      now: NOW,
      sources: {
        sessionRunning: () => false,
        agents: () => [],
        screen: () => ({ kind: 'idle' }),
        paneText: () => '',
        foregroundCwd: () => remoteTargetRoot,
        version: () => '1.0.0',
        onPath: () => true,
        close: () => true,
        launch: async () => ({ ok: true, pane: 'pane-1', workspace: 'w-1' }),
      } as never,
    });
    expect(remoteSwapCode, `${remoteSwapIo.out}\n${remoteSwapIo.err}`).toBe(0);
    expect(remoteSwapIo.out).toContain('swap builder to grok-build (dry run)');
  });

  test('grok-build swap heals a pre-existing absolute worktree path in team.state.json on a shared team', async () => {
    const dir = tempDir('like-heal-abs-');
    const home = join(dir, 'home');
    const repos = join(dir, 'repos');
    const worktrees = join(dir, 'worktrees');
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    mkdirSync(repos, { recursive: true });
    mkdirSync(worktrees, { recursive: true });

    const targetWt = join(worktrees, 'target', 'builder');
    const { root: targetRoot } = makeTeam(repos, home, 'target', {
      extraTrust: [worktrees],
      extraSeatsYaml: `  - name: builder
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "5.6"
    cwd: ../../worktrees/target/builder
    launch: codex --model gpt-5.6-sol
`,
    });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: targetRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetRoot, stdio: 'ignore' });
    writeFileSync(join(targetRoot, 'README.md'), 'synthetic\n');
    execFileSync('git', ['add', 'README.md'], { cwd: targetRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: targetRoot, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'seat/target/builder', targetWt, 'HEAD'], { cwd: targetRoot, stdio: 'ignore' });
    updateState(join(targetRoot, '.agents'), (state) => {
      const sess = (state.sessions.target ??= emptySession());
      // Simulate the pre-fix state: absolute path recorded in team.state.json on a shared team.
      sess.worktrees['seat-builder'] = { path: targetWt, branch: 'seat/target/builder', seat: 'builder', own_commits: false, setup: 'ok' };
    });

    const swapIo = testIo(targetRoot, { kind: 'owner' });
    const swapCode = await runSwap(['builder', 'grok-build', '--dry-run'], swapIo, {
      home,
      now: NOW,
      sources: {
        sessionRunning: () => false,
        agents: () => [],
        screen: () => ({ kind: 'idle' }),
        paneText: () => '',
        foregroundCwd: () => targetRoot,
        version: () => '1.0.0',
        onPath: () => true,
        close: () => true,
        launch: async () => ({ ok: true, pane: 'pane-1', workspace: 'w-1' }),
      } as never,
    });
    expect(swapCode, `${swapIo.out}\n${swapIo.err}`).toBe(0);
    expect(swapIo.out).toContain('swap builder to grok-build (dry run)');
    expect(swapIo.out).toContain(relative(targetRoot, targetWt));
    expect(swapIo.out).not.toContain(targetWt);
  });

  test('cross-team add --like drops donor checkout subdir and rebases target-inside absolute cwd to relative', async () => {
    const dir = tempDir('like-rebase-subdir-');
    const home = join(dir, 'home');
    const repos = join(dir, 'repos');
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    mkdirSync(repos, { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `entities:\n  acme:\n    root: ${repos}\n`);

    const targetSub = join(repos, 'target', 'packages', 'ui');
    mkdirSync(targetSub, { recursive: true });
    const donorSub = join(repos, 'donor', 'packages', 'core');
    mkdirSync(donorSub, { recursive: true });

    makeTeam(repos, home, 'donor', {
      extraTrust: [targetSub],
      extraSeatsYaml: `  - name: donor-sub
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "5.6"
    cwd: packages/core
    launch: codex --model gpt-5.6-sol
  - name: target-sub
    role: builder
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "5.6"
    cwd: "{root}/target/packages/ui"
    launch: codex --model gpt-5.6-sol
`,
    });
    const { root: targetRoot } = makeTeam(repos, home, 'target');
    const targetFile = join(targetRoot, '.agents', 'team.yaml');
    writeFileSync(
      targetFile,
      readFileSync(targetFile, 'utf8').replace('workspace:\n  mode: shared\n', 'workspace:\n  mode: shared\n  protected: []\n'),
    );

    // Donor checkout subdir (`packages/core` inside donor) is dropped (never leaks into target).
    const dropIo = testIo(targetRoot, { kind: 'owner' });
    const dropCode = await runAdd(['from-donor-sub', '--like', 'donor-sub@donor', '--dry-run'], dropIo, dryAddSources(home));
    expect(dropCode, `${dropIo.out}\n${dropIo.err}`).toBe(0);
    expect(dropIo.out).not.toContain('packages/core');
    expect(dropIo.out).not.toContain(join(repos, 'donor'));

    // Absolute `{root}/target/packages/ui` pointing inside target checkout is re-based to relative `packages/ui`.
    const rebaseIo = testIo(targetRoot, { kind: 'owner' });
    const rebaseCode = await runAdd(['from-target-sub', '--like', 'target-sub@donor', '--dry-run'], rebaseIo, dryAddSources(home));
    expect(rebaseCode, `${rebaseIo.out}\n${rebaseIo.err}`).toBe(0);
    expect(rebaseIo.out).toContain('packages/ui');
    expect(rebaseIo.out).not.toContain(join(repos, 'donor'));
  });
});
