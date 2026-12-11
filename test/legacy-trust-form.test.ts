// Legacy trust handling on restart (runtime-only derivedTrust, no widening, no file edit)
// and read-only legacy-trust listing (local and via --machine / remote-main legacy-trust).
// Synthetic fixtures only: injected runners, fake owner-seat store, no network or real panes.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runList, type ListSources } from '../src/commands/list.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { realSources as realRestartSources, runRestart, type RestartSources } from '../src/commands/restart.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T19:40:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];
const LOCAL_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'login' },
  { pid: 1, name: 'launchd' },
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
  opts: { entity?: string; trustYaml?: string; seats?: Array<{ name: string; role: string; cwd?: string }> } = {},
): { root: string; lobby: string; yamlPath: string } {
  const entity = opts.entity ?? 'acme';
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  const seats = opts.seats ?? [
    { name: 'lead', role: 'coordinator', cwd: '.' },
    { name: 'builder', role: 'implementer', cwd: '.' },
  ];
  const seatLines = seats
    .map(
      (s) =>
        `  - role: ${s.role}\n    name: ${s.name}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    cwd: ${s.cwd ?? '.'}\n    launch: claude\n`,
    )
    .join('');
  const trustBlock = opts.trustYaml === undefined ? '' : opts.trustYaml;
  const yamlPath = join(root, '.agents', 'team.yaml');
  writeFileSync(
    yamlPath,
    `format: 1\nproject: ${project}\nentity: ${entity}\ncoordinator: ${seats[0]!.name}\noperator: ${seats[0]!.name}\nsession: ${project}\nworkspace:\n  mode: shared\n${trustBlock}seats:\n${seatLines}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[project] ??= emptySession());
    for (const s of seats) sess.seats[s.name] = { stage: 'ready', pane: `pane-${s.name}`, workspace: `w-${s.name}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: null,
    session: project,
    root,
    lobby,
    lobbies: { [project]: lobby },
    roster: seats.map((s, i) => ({
      agent: `agt_${createHash('sha256').update(`${project}/${s.name}`).digest('hex').slice(0, 12)}`,
      seat: s.name,
      role: s.role,
      ...(i === 0 ? { leads: true } : {}),
    })),
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return { root, lobby, yamlPath };
}

function dryRestartSources(home: string, session: string, seatName: string, cwd: string): RestartSources {
  return {
    ...realRestartSources,
    home,
    now: () => NOW,
    sessionState: () => 'running',
    sessionRunning: () => true,
    workspaces: () => [{ id: `w-${seatName}`, label: seatName }],
    machine: () => ({ load: 0.1, cores: 4, loadPerCore: 0.025, memoryFree: 8_000_000_000, diskFree: 50_000_000_000, swapTotal: 0, swapFree: 0, swapUsed: 0 }),
    agents: () => [{ name: seatName, agent: 'claude', cwd, pane: `pane-${seatName}`, workspace: `w-${seatName}`, status: 'idle' }],
    screenText: () => '────────────────────\n❯ \n────────────────────\n',
    status: () => 'idle',
    foreground: () => ['zsh'],
    shellBack: () => true,
    processes: () => ({ shell: 100, foreground: [100] }),
    workspacePanes: () => [`pane-${seatName}`],
    upLaunch: {
      ...realRestartSources.upLaunch,
      agentPanes: () => [`pane-${seatName}`],
      paneText: () => '────────────────────\n❯ \n────────────────────\n',
    },
  };
}

function sshIo(cwd: string, overSsh = true): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => (overSsh ? SSH_CHAIN : LOCAL_CHAIN),
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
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

describe('legacy trust restart handling and read-only legacy-trust listing', () => {
  test('restart --dry-run succeeds for missing trust using derivedTrust without modifying team.yaml', async () => {
    const dir = tempDir('legacy-trust-restart-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const { root, yamlPath } = makeTeam(dir, home, 'svc-a');
    const before = readFileSync(yamlPath, 'utf8');

    const io = testIo(root, { kind: 'owner' });
    const code = await runRestart(['lead', '--dry-run'], io, dryRestartSources(home, 'svc-a', 'lead', root));
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(readFileSync(yamlPath, 'utf8')).toBe(before);
    expect(io.out + io.err).not.toContain('the file is legacy: migrate trust to absolute paths');
  });

  test('non-widening: explicit migrated trust missing the lobby still refuses non-lead lobby seat', async () => {
    const dir = tempDir('legacy-trust-no-widen-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const projectRoot = join(dir, 'svc-b');
    const { root } = makeTeam(dir, home, 'svc-b', {
      trustYaml: `trust:\n  - ${projectRoot}\n`,
    });

    const io = testIo(root, { kind: 'owner' });
    const code = await runRestart(['builder', '--dry-run'], io, dryRestartSources(home, 'svc-b', 'builder', root));
    expect(code, `${io.out}\n${io.err}`).not.toBe(0);
    expect(io.out + io.err).toContain('lobby');
  });

  test('non-widening: missing trust derives only [lobby, root] and still refuses a seat cwd outside that set', async () => {
    const dir = tempDir('legacy-trust-outside-');
    const home = join(dir, 'home');
    const outside = join(dir, 'outside');
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const { root } = makeTeam(dir, home, 'svc-out', {
      seats: [
        { name: 'lead', role: 'coordinator', cwd: '.' },
        { name: 'builder', role: 'implementer', cwd: '../outside' },
      ],
    });

    const io = testIo(root, { kind: 'owner' });
    const code = await runRestart(['builder', '--dry-run'], io, dryRestartSources(home, 'svc-out', 'builder', outside));
    expect(code, `${io.out}\n${io.err}`).toBe(1);
    expect(io.out + io.err).toMatch(/outside|trust/i);
  });

  test('read-only team list --legacy-trust locally and via --machine / remote-main legacy-trust', async () => {
    const dir = tempDir('legacy-trust-list-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });

    const acmeLobby = resolveLobby(home, { entity: 'acme' });
    const { root: headRoot } = makeTeam(dir, home, 'acme', {
      trustYaml: `trust:\n  - ${acmeLobby}\n  - ${join(dir, 'acme')}\n`,
    });
    makeTeam(dir, home, 'missing-trust');
    makeTeam(dir, home, 'tilde-trust', {
      trustYaml: `trust:\n  - ~/.config/team/lobbies/acme\n  - ${join(dir, 'tilde-trust')}\n`,
    });
    makeTeam(dir, home, 'other-ent', { entity: 'other' });

    const listSources = (extra: Partial<ListSources> = {}): ListSources => ({
      home,
      now: () => NOW,
      sessions: () => [],
      roster: () => [],
      team: () => null,
      ...extra,
    });

    // Local entity main sees only acme's legacy-trust team (missing-trust), NOT tilde-trust or other-ent
    const mainIo = testIo(headRoot, { kind: 'seat', name: 'lead', session: 'acme', pane: 'pane-lead' });
    const localCode = await runList(['--legacy-trust', '--json'], mainIo, listSources());
    expect(localCode, `${mainIo.out}\n${mainIo.err}`).toBe(0);
    const parsed = JSON.parse(mainIo.out) as { teams: Array<{ team: string; reason: string }> };
    expect(parsed.teams.map((t) => t.team)).toEqual(['missing-trust']);
    expect(parsed.teams[0]!.reason).toBe('missing');

    // Non-entity-main seat refused locally
    const builderIo = testIo(headRoot, { kind: 'seat', name: 'builder', session: 'acme', pane: 'pane-builder' });
    expect(await runList(['--legacy-trust'], builderIo, listSources())).toBe(1);

    // Mac --machine forwarding
    const wrote = writePolicySet(home, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'srv-1=acme@10.0.0.2' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);
    const seen: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      seen.push({ target, args });
      return { ok: true as const, code: 0, stdout: '{"teams":[]}\n', stderr: '' };
    };
    const macIo = testIo(headRoot, { kind: 'seat', name: 'lead', session: 'acme', pane: 'pane-lead' });
    expect(await runList(['--legacy-trust', '--machine', 'srv-1', '--json'], macIo, listSources({ remoteRun })), macIo.err).toBe(0);
    expect(seen).toEqual([
      {
        target: 'acme@10.0.0.2',
        args: ['legacy-trust', '--entity', 'acme', '--as', 'lead@acme', '--from-machine', MAC, '--json'],
      },
    ]);

    // Server remote-main legacy-trust admitted via admitRemoteMain; refuses --for and non-ssh
    const store = await allowRemoteMainOnServer(home, dir, 'acme', 'lead@acme');
    const srvIo = sshIo(dir, true);
    const srvCode = await runRemoteMain(
      ['legacy-trust', '--entity', 'acme', '--as', 'lead@acme', '--from-machine', MAC, '--json'],
      srvIo,
      { home, now: () => NOW, ownerSeatStore: store },
    );
    expect(srvCode, `${srvIo.out}\n${srvIo.err}`).toBe(0);
    const srvParsed = JSON.parse(srvIo.out) as { teams: Array<{ team: string }> };
    expect(srvParsed.teams.map((t) => t.team)).toEqual(['missing-trust']);

    expect(await runRemoteMain(
      ['legacy-trust', '--entity', 'acme', '--as', 'lead@acme', '--for', 'lead@missing-trust', '--from-machine', MAC],
      sshIo(dir, true),
      { home, now: () => NOW, ownerSeatStore: store },
    )).toBe(2);
    expect(await runRemoteMain(
      ['legacy-trust', '--entity', 'acme', '--as', 'lead@acme', '--from-machine', MAC],
      sshIo(dir, false),
      { home, now: () => NOW, ownerSeatStore: store },
    )).toBe(1);
  });
});
