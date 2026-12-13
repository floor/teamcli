// Peer `team-up` and `team-down` bind the loaded configuration's entity (NFC) to the admitted
// claim before any runner executes, execute the checked configuration, gate `--for` on the
// loaded configuration's project, and keep `unfilled: 'keep'` so teams with unfillable `{root}`
// placeholders can still be stopped.
// Synthetic fixtures only: fake owner-seat store, fake SSH ancestry, injected runners.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runDown, type DownSources } from '../src/commands/down.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { realSources as realUpSources, runUp, type UpSources } from '../src/commands/up.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T13:00:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function teamYaml(
  name: string,
  entity: string,
  lobby: string,
  root: string,
  extra: { inProject?: string; extraSeatLine?: string } = {},
): string {
  return [
    'format: 1',
    `project: ${name}`,
    `entity: ${entity}`,
    ...(extra.inProject ? [`in_project: ${extra.inProject}`] : []),
    'coordinator: orchestrator',
    'operator: orchestrator',
    `session: ${name}`,
    'workspace:',
    '  mode: shared',
    'trust:',
    `  - ${lobby}`,
    `  - ${root}`,
    'seats:',
    '  - role: coordinator',
    '    name: orchestrator',
    '    cli: claude-code',
    '    vendor: test',
    '    model: Test',
    '    version: "1"',
    '    launch: claude',
    '  - role: implementer',
    '    name: worker',
    '    cli: claude-code',
    '    vendor: test',
    '    model: Test',
    '    version: "1"',
    '    launch: claude',
    ...(extra.extraSeatLine ? [`    ${extra.extraSeatLine}`] : []),
    '',
  ].join('\n');
}

function makeTeam(
  dir: string,
  home: string,
  name: string,
  opts: {
    entity?: string;
    yamlEntity?: string;
    yamlProject?: string;
    yamlInProject?: string;
    projectId?: string | null;
    extraSeatLine?: string;
  } = {},
): string {
  const entity = opts.entity ?? 'acme';
  const yamlEntity = opts.yamlEntity ?? entity;
  const yamlProject = opts.yamlProject ?? name;
  const root = join(dir, name);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity: yamlEntity });
  mkdirSync(lobby, { recursive: true });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    teamYaml(yamlProject, yamlEntity, lobby, root, {
      ...(opts.yamlInProject === undefined ? {} : { inProject: opts.yamlInProject }),
      ...(opts.extraSeatLine === undefined ? {} : { extraSeatLine: opts.extraSeatLine }),
    }),
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[name] ??= emptySession());
    sess.seats.orchestrator = { stage: 'ready', pane: 'pane-orch' };
    sess.seats.worker = { stage: 'ready', pane: 'pane-worker' };
  });
  upsertTeam(home, teamIdOf(root), {
    project: name,
    entity,
    projectId: opts.projectId ?? null,
    session: name,
    root,
    roster: [
      { agent: `agt_${createHash('sha256').update(`${name}/orchestrator`).digest('hex').slice(0, 12)}`, seat: 'orchestrator', role: 'coordinator', leads: true },
      { agent: `agt_${createHash('sha256').update(`${name}/worker`).digest('hex').slice(0, 12)}`, seat: 'worker', role: 'implementer' },
    ],
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return root;
}

function sshIo(cwd: string): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => SSH_CHAIN,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function setupServer(entity = 'acme', seatAddr = 'chief@acme') {
  const dir = tempDir('rudb-srv-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', entity, '--seat', seatAddr, '--from-machine', MAC];
  const asked = testIo(home, { kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }),
    asked.err,
  ).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = testIo(home, { kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...words, '--approval', id], apply, { home, now: () => NOW, ownerSeatStore: store }),
    apply.err,
  ).toBe(0);
  return { dir, home, store };
}

describe('remote team-up and team-down entity and project binding', () => {
  test('peer team-down forwards a scoped seat after binding the admitted team', async () => {
    const srv = await setupServer('acme');
    const root = makeTeam(srv.dir, srv.home, 'scoped-stop');
    const calls: string[][] = [];
    const io = sshIo(srv.home);
    const code = await runRemoteMain([
      'team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC,
      '--team', 'scoped-stop', '--seat', 'worker', '--wait', '--dry-run', '--json',
    ], io, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store,
      downRunner: async (argv, runIo) => { expect(runIo.cwd).toBe(root); calls.push(argv); return 0; } });
    expect(code, io.err).toBe(0);
    expect(calls).toEqual([['--seat', 'worker', '--wait', '--dry-run', '--json']]);
  });

  test('peer refuses team-up and team-down when loaded config entity disagrees with admitted entity, never calling runners', async () => {
    const srv = await setupServer('acme');
    makeTeam(srv.dir, srv.home, 'widgets-opt', { entity: 'acme', yamlEntity: 'beta', projectId: 'widgets' });

    let upCalls = 0;
    let downCalls = 0;
    const upRunner = async () => { upCalls++; return 0; };
    const downRunner = async () => { downCalls++; return 0; };

    const upIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt'],
        upIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
      ),
    ).toBe(1);
    expect(upIo.err).toContain('beta');
    expect(upCalls).toBe(0);

    const downIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'widgets-opt'],
        downIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, downRunner },
      ),
    ).toBe(1);
    expect(downIo.err).toContain('beta');
    expect(downCalls).toBe(0);
  });

  test('case mismatch and missing entity in loaded config are refused', async () => {
    const srv = await setupServer('acme');
    makeTeam(srv.dir, srv.home, 'case-team', { entity: 'acme', yamlEntity: 'Acme' });
    const noEntityRoot = makeTeam(srv.dir, srv.home, 'no-entity-team', { entity: 'acme', yamlEntity: 'acme' });
    const noEntityLobby = resolveLobby(srv.home, { entity: 'acme' });
    writeFileSync(
      join(noEntityRoot, '.agents', 'team.yaml'),
      teamYaml('no-entity-team', 'acme', noEntityLobby, noEntityRoot).replace('entity: acme\n', ''),
    );

    let upCalls = 0;
    const upRunner = async () => { upCalls++; return 0; };

    const caseIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'case-team'],
        caseIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
      ),
    ).toBe(1);
    expect(caseIo.err).toContain('Acme');
    expect(upCalls).toBe(0);

    const noneIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'no-entity-team'],
        noneIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
      ),
    ).toBe(1);
    expect(noneIo.err).toContain('could not be read');
    expect(upCalls).toBe(0);
  });

  test('--for project gate uses the loaded config project and in_project rather than a stale registry row', async () => {
    const srv = await setupServer('acme');
    // Registry says projectId: 'widgets', but loaded team.yaml declares in_project: otherproj.
    makeTeam(srv.dir, srv.home, 'drifted-team', {
      entity: 'acme',
      yamlEntity: 'acme',
      yamlInProject: 'otherproj',
      projectId: 'widgets',
    });

    let upCalls = 0;
    let downCalls = 0;
    const upRunner = async () => { upCalls++; return 0; };
    const downRunner = async () => { downCalls++; return 0; };

    const upIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'drifted-team'],
        upIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
      ),
    ).toBe(1);
    expect(upIo.err).toContain('not in project widgets');
    expect(upCalls).toBe(0);

    const downIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'drifted-team'],
        downIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, downRunner },
      ),
    ).toBe(1);
    expect(downIo.err).toContain('not in project widgets');
    expect(downCalls).toBe(0);
  });

  test('bound team-down keeps unfilled:keep so a team with an unfillable {root} placeholder can still be stopped', async () => {
    const srv = await setupServer('acme');
    makeTeam(srv.dir, srv.home, 'unfilled-team', {
      entity: 'acme',
      yamlEntity: 'acme',
      extraSeatLine: 'cwd: "{root}/sub"',
    });

    let downCalls = 0;
    const downRunner = async () => { downCalls++; return 0; };
    const downIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'unfilled-team'],
        downIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, downRunner },
      ),
      downIo.err,
    ).toBe(0);
    expect(downCalls).toBe(1);
  });

  test('runDown and runUp execute the boundConfig snapshot even if team.yaml on disk changes after the check', async () => {
    const srv = await setupServer('acme');
    const root = makeTeam(srv.dir, srv.home, 'swap-team', { entity: 'acme', yamlEntity: 'acme' });
    const bound = readTeamConfig(root, { home: srv.home, unfilled: 'keep' });
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error('expected valid config');

    // Rewrite team.yaml on disk to a different project/entity after binding.
    const betaLobby = resolveLobby(srv.home, { entity: 'beta' });
    mkdirSync(betaLobby, { recursive: true });
    writeFileSync(join(root, '.agents', 'team.yaml'), teamYaml('rewritten-beta', 'beta', betaLobby, root));

    const downIo = testIo(root, { kind: 'owner' });
    const downSources: DownSources = {
      sessionRunning: () => false,
      agents: () => [],
      alive: () => false,
      screen: () => ({ kind: 'idle' }),
      screenText: () => '',
      status: () => 'idle',
      foreground: () => [],
      now: () => NOW,
      home: srv.home,
      boundConfig: bound,
    };
    const downCode = await runDown(['--dry-run'], downIo, downSources);
    expect(downCode, downIo.err).toBe(0);
    expect(downIo.out + downIo.err).toContain('swap-team');
    expect(downIo.out + downIo.err).not.toContain('rewritten-beta');

    const upIo = testIo(root, { kind: 'owner' });
    const upSources: UpSources = {
      ...realUpSources,
      sessionRunning: () => false,
      agents: () => [],
      workspaces: () => [],
      now: () => NOW,
      home: srv.home,
      boundConfig: bound,
    };
    const upCode = await runUp(['--dry-run'], upIo, upSources);
    expect(upCode === 0 || upCode === 1).toBe(true);
    expect(upIo.out + upIo.err).not.toContain('rewritten-beta');
  });

  test('--for uses loaded project when in_project is absent: refuses stale registry projectId and admits matching loaded project', async () => {
    const srv = await setupServer('acme');
    // Direction 1: loaded project is `work` (no in_project), registry projectId is `widgets` -> --for grand@widgets must be REFUSED.
    makeTeam(srv.dir, srv.home, 'work-team', {
      entity: 'acme',
      yamlEntity: 'acme',
      yamlProject: 'work',
      projectId: 'widgets',
    });
    // Direction 2 (inverse): loaded project is `widgets` (no in_project), registry projectId is `otherproj` -> --for grand@widgets must be ADMITTED.
    makeTeam(srv.dir, srv.home, 'widgets-team', {
      entity: 'acme',
      yamlEntity: 'acme',
      yamlProject: 'widgets',
      projectId: 'otherproj',
    });

    let upCalls = 0;
    let downCalls = 0;
    const upRunner = async () => { upCalls++; return 0; };
    const downRunner = async () => { downCalls++; return 0; };

    for (const [verb, runner] of [['team-up', upRunner], ['team-down', downRunner]] as const) {
      const refIo = sshIo(srv.home);
      expect(
        await runRemoteMain(
          [verb, '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'work-team'],
          refIo,
          { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner: runner, downRunner: runner },
        ),
      ).toBe(1);
      expect(refIo.err).toContain('not in project widgets');
    }
    expect(upCalls).toBe(0);
    expect(downCalls).toBe(0);

    for (const [verb, runner] of [['team-up', upRunner], ['team-down', downRunner]] as const) {
      const okIo = sshIo(srv.home);
      expect(
        await runRemoteMain(
          [verb, '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'widgets-team'],
          okIo,
          { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner: runner, downRunner: runner },
        ),
        okIo.err,
      ).toBe(0);
    }
    expect(upCalls).toBe(1);
    expect(downCalls).toBe(1);
  });

  test('registry root symlinked to a different same-entity team is refused on both team-up and team-down', async () => {
    const srv = await setupServer('acme');
    const siblingRoot = makeTeam(srv.dir, srv.home, 'sibling-team', { entity: 'acme', yamlEntity: 'acme' });
    const linkRoot = join(srv.dir, 'linked-team');
    symlinkSync(siblingRoot, linkRoot);
    upsertTeam(srv.home, teamIdOf(linkRoot), {
      project: 'linked-team',
      entity: 'acme',
      projectId: null,
      session: 'linked-team',
      root: linkRoot,
      roster: [
        { agent: 'agt_111111111111', seat: 'orchestrator', role: 'coordinator', leads: true },
      ],
      lifecycle: 'running',
      at: NOW.toISOString(),
    });

    let upCalls = 0;
    let downCalls = 0;
    const upRunner = async () => { upCalls++; return 0; };
    const downRunner = async () => { downCalls++; return 0; };

    const upIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'linked-team'],
        upIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, upRunner },
      ),
    ).toBe(1);
    expect(upCalls).toBe(0);

    const downIo = sshIo(srv.home);
    expect(
      await runRemoteMain(
        ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'linked-team'],
        downIo,
        { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, downRunner },
      ),
    ).toBe(1);
    expect(downCalls).toBe(0);
  });
});
