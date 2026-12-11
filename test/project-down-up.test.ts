// Project grand orchestrator and entity main down/up a project's teams locally and over
// `--machine`, down teams emit no idle alarms until up again, and remote up uses a bounded
// timeout matching profile idle budgets so it reports how it ended.
// Synthetic fixtures only: injected runners, fake owner-seat store, no network or real panes.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { realSources as realDownSources, runDown, type DownSources } from '../src/commands/down.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { realSources as realUpSources, runUp, type UpSources } from '../src/commands/up.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { projectIdOf } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { REMOTE_DEFAULT_TIMEOUT_MS, REMOTE_DOWN_WAIT_TIMEOUT_MS, REMOTE_UP_TIMEOUT_MS, remoteMainTimeoutMs } from '../src/remote-main/route.ts';
import { emptySession, updateState } from '../src/state.ts';
import { createSeatStatusEngine } from '../src/watch/status-events.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T19:20:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];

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
  seats: string[],
  opts: { entity?: string; projectId?: string | null; lifecycle?: 'running' | 'stopped' } = {},
): string {
  const entity = opts.entity ?? 'acme';
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const seatLines = seats
    .map(
      (seat, i) =>
        `  - role: ${i === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${project}\nentity: ${entity}\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\nseats:\n${seatLines}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[project] ??= emptySession());
    for (const seat of seats) sess.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: opts.projectId ?? null,
    session: project,
    root,
    lobby,
    lobbies: { [project]: lobby },
    roster: seats.map((seat, i) => ({
      agent: `agt_${createHash('sha256').update(`${project}/${seat}`).digest('hex').slice(0, 12)}`,
      seat,
      role: i === 0 ? 'coordinator' : 'implementer',
      ...(i === 0 ? { leads: true } : {}),
    })),
    lifecycle: opts.lifecycle ?? 'running',
    at: NOW.toISOString(),
  });
  return root;
}

function seatIo(cwd: string, session: string, seat: string): TestIo {
  const caller: Caller = { kind: 'seat', name: seat, session, pane: `pane-${seat}` };
  return testIo(cwd, caller);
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

function dryDownSources(home: string): DownSources {
  return {
    ...realDownSources,
    home,
    now: () => NOW,
    sessionRunning: () => true,
    agents: () => [],
    workspacePanes: () => [],
  };
}

function dryUpSources(home: string): UpSources {
  return {
    ...realUpSources,
    home,
    now: () => NOW,
    sessionState: () => 'absent',
    sessionRunning: () => false,
    agents: () => [],
    workspaces: () => [],
    machine: () => ({ load: 0.1, cores: 4, loadPerCore: 0.025, memoryFree: 8_000_000_000, diskFree: 50_000_000_000, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
  };
}

async function allowRemoteMainOnServer(home: string, cwd: string, entity: string, seat: string): Promise<FakeStore> {
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', entity, '--seat', seat, '--from-machine', MAC];
  const asked = testIo(cwd, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = testIo(cwd, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);
  return store;
}

describe('project grand orchestrator down/up, idle suppression, remote up timeout', () => {
  test('local grand orchestrator and entity main down and up a project team by --team with no --session; outside-project, non-lead and owner flags refused', async () => {
    const dir = tempDir('proj-down-up-local-');
    const home = join(dir, 'home');
    const projectsDir = join(home, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    // Declare projectsDir (inside home) as entity root so entityCoordinatorUpAdmits covers teams under it.
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  root: ${projectsDir}\n  roots:\n    - ${projectsDir}\n`);

    const entityRoot = makeTeam(projectsDir, home, 'acme', ['chief', 'helper']);
    const alphaRoot = makeTeam(projectsDir, home, 'alpha', ['grand', 'worker']);
    makeTeam(projectsDir, home, 'alpha-api', ['lead', 'builder'], { projectId: projectIdOf('alpha') });
    makeTeam(projectsDir, home, 'beta-api', ['lead', 'builder'], { projectId: projectIdOf('beta') });

    // Grand orchestrator of alpha downs alpha-api by --team (dry-run, no --session, no card)
    const grandDownIo = seatIo(alphaRoot, 'alpha', 'grand');
    const grandDownCode = await runDown(['--team', 'alpha-api', '--dry-run'], grandDownIo, dryDownSources(home));
    expect(grandDownCode, `${grandDownIo.out}\n${grandDownIo.err}`).toBe(0);

    // Grand orchestrator of alpha ups alpha-api by --team (dry-run)
    const grandUpIo = seatIo(alphaRoot, 'alpha', 'grand');
    const grandUpCode = await runUp(['--team', 'alpha-api', '--dry-run'], grandUpIo, dryUpSources(home));
    expect(grandUpCode, `${grandUpIo.out}\n${grandUpIo.err}`).toBe(0);

    // Entity main downs and ups alpha-api by --team (dry-run)
    const mainDownIo = seatIo(entityRoot, 'acme', 'chief');
    expect(await runDown(['--team', 'alpha-api', '--dry-run'], mainDownIo, dryDownSources(home)), mainDownIo.err).toBe(0);
    const mainUpIo = seatIo(entityRoot, 'acme', 'chief');
    expect(await runUp(['--team', 'alpha-api', '--dry-run'], mainUpIo, dryUpSources(home)), `${mainUpIo.out}\n${mainUpIo.err}`).toBe(0);

    // Grand orchestrator of alpha REFUSED for beta-api (outside project)
    const outDownIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runDown(['--team', 'beta-api', '--dry-run'], outDownIo, dryDownSources(home))).toBe(1);
    const outUpIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runUp(['--team', 'beta-api', '--dry-run'], outUpIo, dryUpSources(home))).toBe(1);

    // Non-lead seat of alpha REFUSED
    const workerDownIo = seatIo(alphaRoot, 'alpha', 'worker');
    expect(await runDown(['--team', 'alpha-api', '--dry-run'], workerDownIo, dryDownSources(home))).toBe(1);
    const workerUpIo = seatIo(alphaRoot, 'alpha', 'worker');
    expect(await runUp(['--team', 'alpha-api', '--dry-run'], workerUpIo, dryUpSources(home))).toBe(1);

    // Owner flags (--abandon, --fresh, --session) REFUSED
    const abandonIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runDown(['--team', 'alpha-api', '--abandon', '--dry-run'], abandonIo, dryDownSources(home))).not.toBe(0);
    const freshIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runUp(['--team', 'alpha-api', '--fresh', '--dry-run'], freshIo, dryUpSources(home))).toBe(2);
    const sessIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runDown(['--team', 'alpha-api', '--session', 'alpha-api', '--dry-run'], sessIo, dryDownSources(home))).not.toBe(0);
  });

  test('remote down and up from grand orchestrator (--for) and entity main; server enforces teamInProject and refuses non-down/up --for and owner flags', async () => {
    const dir = tempDir('proj-down-up-remote-');
    const macHome = join(dir, 'mac-home');
    const srvHome = join(dir, 'srv-home');
    mkdirSync(macHome, { recursive: true });
    mkdirSync(srvHome, { recursive: true });

    const entityRoot = makeTeam(join(dir, 'mac'), macHome, 'acme', ['chief']);
    const alphaRoot = makeTeam(join(dir, 'mac'), macHome, 'alpha', ['grand', 'worker']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'srv-1=acme@10.0.0.2' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const seen: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      seen.push({ target, args });
      return { ok: true as const, code: 0, stdout: 'remote ok\n', stderr: '' };
    };

    // Mac grand orchestrator -> --machine carries --for grand@alpha
    const gDownIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runDown(['--machine', 'srv-1', '--team', 'alpha-api'], gDownIo, { ...dryDownSources(macHome), remoteRun }), gDownIo.err).toBe(0);
    const gUpIo = seatIo(alphaRoot, 'alpha', 'grand');
    expect(await runUp(['--machine', 'srv-1', '--team', 'alpha-api'], gUpIo, { ...dryUpSources(macHome), remoteRun }), gUpIo.err).toBe(0);

    // Mac entity main -> --machine without --for
    const mDownIo = seatIo(entityRoot, 'acme', 'chief');
    expect(await runDown(['--machine', 'srv-1', '--team', 'alpha-api'], mDownIo, { ...dryDownSources(macHome), remoteRun }), mDownIo.err).toBe(0);

    expect(seen).toEqual([
      {
        target: 'acme@10.0.0.2',
        args: ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'alpha-api'],
      },
      {
        target: 'acme@10.0.0.2',
        args: ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'alpha-api'],
      },
      {
        target: 'acme@10.0.0.2',
        args: ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'alpha-api'],
      },
    ]);

    // Non-lead refused on --machine
    const wDownIo = seatIo(alphaRoot, 'alpha', 'worker');
    expect(await runDown(['--machine', 'srv-1', '--team', 'alpha-api'], wDownIo, { ...dryDownSources(macHome), remoteRun })).toBe(1);

    // Owner flags refused on --machine
    expect(await runDown(['--machine', 'srv-1', '--team', 'alpha-api', '--abandon'], seatIo(alphaRoot, 'alpha', 'grand'), { ...dryDownSources(macHome), remoteRun })).toBe(2);
    expect(await runUp(['--machine', 'srv-1', '--team', 'alpha-api', '--fresh'], seatIo(alphaRoot, 'alpha', 'grand'), { ...dryUpSources(macHome), remoteRun })).toBe(2);

    // Server side: register alpha-api (in alpha) and beta-api (in beta)
    const store = await allowRemoteMainOnServer(srvHome, dir, 'acme', 'chief@acme');
    makeTeam(join(dir, 'srv'), srvHome, 'alpha-api', ['lead'], { projectId: projectIdOf('alpha') });
    makeTeam(join(dir, 'srv'), srvHome, 'beta-api', ['lead'], { projectId: projectIdOf('beta') });

    const ranDown: string[] = [];
    const ranUp: string[] = [];
    const srvSources = {
      home: srvHome,
      now: () => NOW,
      ownerSeatStore: store,
      downRunner: async (_argv: string[], io: { cwd: string }) => { ranDown.push(io.cwd); return 0; },
      upRunner: async (_argv: string[], io: { cwd: string }) => { ranUp.push(io.cwd); return 0; },
    };

    // --for grand@alpha ALLOWED for alpha-api
    expect(await runRemoteMain(
      ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'alpha-api'],
      sshIo(dir), srvSources,
    )).toBe(0);
    expect(await runRemoteMain(
      ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'alpha-api'],
      sshIo(dir), srvSources,
    )).toBe(0);
    expect(ranDown.length).toBe(1);
    expect(ranUp.length).toBe(1);

    // --for grand@alpha REFUSED for beta-api (outside project)
    expect(await runRemoteMain(
      ['team-down', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-api'],
      sshIo(dir), srvSources,
    )).toBe(1);
    expect(await runRemoteMain(
      ['team-up', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha', '--team', 'beta-api'],
      sshIo(dir), srvSources,
    )).toBe(1);

    // --for STILL REFUSED for non-down/up admin verbs (e.g. daemon-refresh)
    expect(await runRemoteMain(
      ['daemon-refresh', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@alpha'],
      sshIo(dir), srvSources,
    )).toBe(2);
  });

  test('a down team raises no idle alarms until it is up again', async () => {
    const dir = tempDir('proj-down-idle-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const root = makeTeam(dir, home, 'alpha-api', ['lead', 'builder'], { lifecycle: 'running' });
    const text = `format: 1\nproject: alpha-api\nentity: acme\ncoordinator: lead\noperator: lead\nsession: alpha-api\nworkspace:\n  mode: shared\ntrust:\n  - ${root}\nseats:\n  - role: coordinator\n    name: lead\n    cli: codex\n    vendor: test\n    model: Test\n    version: "1"\n    launch: codex\n  - role: implementer\n    name: builder\n    cli: codex\n    vendor: test\n    model: Test\n    version: "1"\n    launch: codex\n`;
    const parsed = validateTeamFile(text, { home, root });
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

    let t = NOW.getTime();
    const events = createSeatStatusEngine({
      session: 'alpha-api',
      team: parsed.team,
      home,
      root,
      now: () => t,
      idleThresholdSeconds: 60,
      hasAssignedWork: () => true,
    });

    // Observe both seats idle while running
    await events.observe('builder', 'idle', t);
    await events.observe('lead', 'idle', t);

    // Mark team stopped (as `team down` does)
    upsertTeam(home, teamIdOf(root), {
      project: 'alpha-api',
      entity: 'acme',
      projectId: null,
      session: 'alpha-api',
      root,
      lobby: resolveLobby(home, { entity: 'acme' }),
      lobbies: {},
      roster: [],
      lifecycle: 'stopped',
      at: new Date(t).toISOString(),
    });

    // Advance past idle window — no seat.idle events emitted while stopped!
    t += 30 * 60 * 1000;
    const emittedWhileDown = events.tickSync(t);
    expect(emittedWhileDown.filter((e) => e.input.kind === 'seat.idle')).toEqual([]);

    // Bring team back up: after observing idle and advancing past idle window, idle fires again.
    upsertTeam(home, teamIdOf(root), {
      project: 'alpha-api',
      entity: 'acme',
      projectId: null,
      session: 'alpha-api',
      root,
      lobby: resolveLobby(home, { entity: 'acme' }),
      lobbies: {},
      roster: [],
      lifecycle: 'running',
      at: new Date(t).toISOString(),
    });
    await events.observe('builder', 'idle', t);
    t += 30 * 60 * 1000;
    const emittedAfterUp = events.tickSync(t);
    expect(emittedAfterUp.filter((e) => e.input.kind === 'seat.idle').length).toBe(1);
  });

  test('a paused team raises no team-idle or seat.idle alarms on the next idle pass', async () => {
    const dir = tempDir('proj-paused-idle-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    // Register entity head so teamIdleTick has a target to notify if not suppressed.
    makeTeam(dir, home, 'acme', ['chief']);
    const root = makeTeam(dir, home, 'alpha-api', ['lead', 'builder'], { projectId: projectIdOf('alpha'), lifecycle: 'running' });
    const text = `format: 1\nproject: alpha-api\nentity: acme\ncoordinator: lead\noperator: lead\nsession: alpha-api\nworkspace:\n  mode: shared\ntrust:\n  - ${root}\nseats:\n  - role: coordinator\n    name: lead\n    cli: codex\n    vendor: test\n    model: Test\n    version: "1"\n    launch: codex\n  - role: implementer\n    name: builder\n    cli: codex\n    vendor: test\n    model: Test\n    version: "1"\n    launch: codex\n`;
    const parsed = validateTeamFile(text, { home, root });
    if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));

    let t = NOW.getTime();
    const climbs: string[] = [];
    const events = createSeatStatusEngine({
      session: 'alpha-api',
      team: parsed.team,
      home,
      root,
      now: () => t,
      idleThresholdSeconds: 60,
      hasAssignedWork: () => true,
      deliverClimb: (climb) => {
        climbs.push(`${climb.id}:${climb.text}`);
        return true;
      },
    });

    // Observe all automated seats idle while running.
    await events.observe('lead', 'idle', t);
    await events.observe('builder', 'idle', t);

    // Pause the team (as `team pause` writes `state.pause` in team.state.json).
    updateState(join(root, '.agents'), (state) => {
      state.pause = { by: 'grand', at: new Date(t + 1000).toISOString(), stops: [] };
    });

    // Advance past both seat-idle and team-idle thresholds — neither may fire while paused.
    t += 30 * 60 * 1000;
    const emittedWhilePaused = events.tickSync(t);
    expect(emittedWhilePaused.filter((e) => e.input.kind === 'seat.idle')).toEqual([]);
    expect(climbs.filter((c) => c.startsWith('evt-team-idle-'))).toEqual([]);
  });

  test('remote up timeout exceeds 60 s and remote up reports how it ended', async () => {
    expect(REMOTE_UP_TIMEOUT_MS).toBeGreaterThan(60_000);
    expect(remoteMainTimeoutMs(['team-up', '--entity', 'acme'])).toBe(REMOTE_UP_TIMEOUT_MS);
    expect(remoteMainTimeoutMs(['team-down', '--entity', 'acme', '--wait'])).toBe(REMOTE_DOWN_WAIT_TIMEOUT_MS);
    expect(remoteMainTimeoutMs(['send', 'lead@alpha-api'])).toBe(REMOTE_DEFAULT_TIMEOUT_MS);

    const dir = tempDir('proj-remote-up-report-');
    const macHome = join(dir, 'mac-home');
    mkdirSync(macHome, { recursive: true });
    const entityRoot = makeTeam(join(dir, 'mac'), macHome, 'acme', ['chief']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'srv-1=acme@10.0.0.2' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const io = seatIo(entityRoot, 'acme', 'chief');
    const code = await runUp(['--machine', 'srv-1', '--team', 'alpha-api'], io, {
      ...dryUpSources(macHome),
      remoteRun: () => ({ ok: true as const, code: 0, stdout: 'team alpha-api: 2 seats ready\n', stderr: '' }),
    });
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(io.out).toContain('team alpha-api: 2 seats ready');
  });
});
