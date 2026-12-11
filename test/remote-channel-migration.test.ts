// Entity main remotely migrates a wrapper-launched claude-code lead onto the shipped
// `claude-code` provider launcher (`remote-main seat-swap`) and creates its project channel pair
// (`remote-main channel-setup`) so `channelLaunchFallback` clears and sends deliver by channel.
// Synthetic fixtures only: injected RemoteMainRun and swapRunner, no network or real credentials.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runMcp } from '../src/commands/mcp.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { runSend } from '../src/commands/send.ts';
import { runSwap } from '../src/commands/swap.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { channelLaunchFallback, channelPairPresent } from '../src/mcp/launch-config.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { buildIdentity } from '../src/version.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T18:20:00.000Z');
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
  seats: string[],
  opts: { entity?: string; launcher?: string; launch?: string; vendor?: string; model?: string; version?: string } = {},
): string {
  const entity = opts.entity ?? 'acme';
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  const seatLines = seats
    .map((seat, i) => {
      const launcherLine = i === 0 && opts.launcher ? `    launcher: ${opts.launcher}\n` : '';
      const launchLine = i === 0 ? `    launch: ${opts.launch ?? 'claude'}\n` : '    launch: claude\n';
      return (
        `  - role: ${i === 0 ? 'coordinator' : 'implementer'}\n`
        + `    name: ${seat}\n`
        + `    cli: claude-code\n`
        + `    vendor: ${i === 0 ? (opts.vendor ?? 'deepseek') : 'test'}\n`
        + `    model: ${i === 0 ? (opts.model ?? 'DeepSeek Flash') : 'Test'}\n`
        + `    version: "${i === 0 ? (opts.version ?? '4.0') : '1'}"\n`
        + `    cwd: .\n`
        + launcherLine
        + launchLine
      );
    })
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
    projectId: null,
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
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return root;
}

function sshIo(cwd: string, chain: Process[] = SSH_CHAIN): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => chain,
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function setupServer() {
  const dir = tempDir('rcm-srv-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', MAC];
  const asked = testIo(home, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = testIo(home, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);
  const teamRoot = makeTeam(dir, home, 'acme-opt', ['orchestrator'], {
    launch: 'zsh /opt/tools/as-account.sh zsh /opt/tools/claude-deepseek.sh',
  });
  const otherRoot = makeTeam(dir, home, 'other-team', ['orchestrator'], { entity: 'other-entity' });
  return { dir, home, store, teamRoot, otherRoot };
}

describe('remote channel migration (seat-swap + channel-setup)', () => {
  test('server remote-main seat-swap and channel-setup admit entity main only, clear channelLaunchFallback, and enable channel delivery', async () => {
    const srv = await setupServer();
    const swapped: Array<{ argv: string[]; cwd: string }> = [];
    const swapRunner = async (argv: string[], io: { cwd: string }) => {
      swapped.push({ argv, cwd: io.cwd });
      // Simulate the swap rewriting the seat onto the shipped `claude-code` provider launcher.
      const teamFile = join(io.cwd, '.agents', 'team.yaml');
      const next = readFileSync(teamFile, 'utf8').replace(
        '    launch: zsh /opt/tools/as-account.sh zsh /opt/tools/claude-deepseek.sh',
        '    launcher: claude-code\n    launch: claude',
      );
      writeFileSync(teamFile, next);
      return 0;
    };

    // Before migration: channelLaunchFallback blocks the seat
    const beforeLoaded = readTeamConfig(srv.teamRoot, { home: srv.home });
    if (!beforeLoaded.ok) throw new Error('expected valid team');
    expect(channelLaunchFallback(beforeLoaded.team, beforeLoaded.team.seats[0]!, srv.teamRoot, srv.home)).toBeDefined();

    // 1. --for and unadmitted callers refuse on seat-swap and channel-setup
    expect(await runRemoteMain(
      ['seat-swap', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'acme-opt', '--seat', 'orchestrator', '--preset', 'claude-code'],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, swapRunner },
    )).toBe(2);
    expect(await runRemoteMain(
      ['channel-setup', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--for', 'grand@widgets', '--team', 'acme-opt', '--seat', 'orchestrator'],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    )).toBe(2);
    expect(await runRemoteMain(
      ['seat-swap', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-opt', '--seat', 'orchestrator', '--preset', 'claude-code'],
      sshIo(srv.home, LOCAL_CHAIN), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, swapRunner },
    )).toBe(1);
    expect(await runRemoteMain(
      ['channel-setup', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-opt', '--seat', 'orchestrator'],
      sshIo(srv.home, LOCAL_CHAIN), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    )).toBe(1);
    expect(await runRemoteMain(
      ['channel-setup', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'other-team', '--seat', 'orchestrator'],
      sshIo(srv.home), { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    )).toBe(1);
    expect(swapped).toHaveLength(0);

    // 2. Admitted entity main runs seat-swap -> moves seat onto shipped claude-code provider launcher
    const swapIo = sshIo(srv.home);
    expect(await runRemoteMain(
      ['seat-swap', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-opt', '--seat', 'orchestrator', '--preset', 'claude-code', '--vendor', 'deepseek', '--model', 'DeepSeek Flash', '--version', '4.0'],
      swapIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store, swapRunner },
    ), swapIo.err).toBe(0);
    expect(swapped).toEqual([{
      argv: ['orchestrator', 'claude-code', '--vendor', 'deepseek', '--model', 'DeepSeek Flash', '--version', '4.0'],
      cwd: srv.teamRoot,
    }]);

    // 3. Admitted entity main runs channel-setup -> writes .mcp.json + .claude/settings.local.json and excludes locally
    const setupIo = sshIo(srv.home);
    expect(await runRemoteMain(
      ['channel-setup', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC, '--team', 'acme-opt', '--seat', 'orchestrator'],
      setupIo, { home: srv.home, now: () => NOW, ownerSeatStore: srv.store },
    ), setupIo.err).toBe(0);
    expect(existsSync(join(srv.teamRoot, '.mcp.json'))).toBe(true);
    expect(existsSync(join(srv.teamRoot, '.claude', 'settings.local.json'))).toBe(true);
    expect(channelPairPresent(srv.teamRoot, 'orchestrator')).toBe(true);
    expect(readFileSync(join(srv.teamRoot, '.git', 'info', 'exclude'), 'utf8')).toContain('.mcp.json');

    // 4. After both: channelLaunchFallback is undefined!
    const afterLoaded = readTeamConfig(srv.teamRoot, { home: srv.home });
    if (!afterLoaded.ok) throw new Error('expected valid team after swap');
    expect(channelLaunchFallback(afterLoaded.team, afterLoaded.team.seats[0]!, srv.teamRoot, srv.home)).toBeUndefined();

    // 5. After restart (which records the dev-channel launch and starts a live channel:true .inbox-listener),
    //    dry-run send selects channel (not held)
    updateState(join(srv.teamRoot, '.agents'), (state) => {
      const sess = (state.sessions['acme-opt'] ??= emptySession());
      sess.seats['orchestrator'] = {
        stage: 'ready',
        pane: 'pane-orchestrator',
        launch_line: 'claude --dangerously-load-development-channels server:team-inbox',
      };
    });
    const dropDir = seatMailDirIn(join(srv.teamRoot, '.agents'), 'acme-opt', 'orchestrator');
    const ident = buildIdentity();
    writeListener(dropDir, {
      v: 1,
      seat: 'orchestrator',
      session: 'acme-opt',
      root: srv.teamRoot,
      cli: 'claude-code',
      pid: process.pid,
      ts: new Date().toISOString(),
      version: ident.version,
      ...(ident.build === null ? {} : { build: ident.build }),
      ...(ident.head === null ? {} : { head: ident.head }),
      channel: true,
      level: 3,
    });
    const sendIo = testIo(srv.teamRoot, { kind: 'owner' });
    const sendCode = await runSend(['orchestrator', 'hello', '--dry-run', '--json'], sendIo, {
      home: srv.home,
      now: () => NOW,
      agents: () => [{ name: 'orchestrator', pane: 'pane-orchestrator', session: 'acme-opt', status: 'idle' }],
      socketsDir: join(srv.home, 'no-sockets'),
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      native: { typeText: () => false, pressEnter: () => false, status: () => 'idle', wait: async () => {}, paneText: () => '', sendKey: () => false, foregroundCwd: () => srv.teamRoot },
    } as never);
    expect(sendCode, sendIo.err).toBe(0);
    const doc = JSON.parse(sendIo.out) as { delivery?: Array<{ leg?: string; state?: string; eligible?: boolean }> };
    expect(doc.delivery?.find((d) => d.leg === 'channel')).toMatchObject({ leg: 'channel', state: 'candidate', eligible: true });
  });

  test('Mac side `team swap --machine` and `team mcp setup --machine` build exact ssh argvs for entity main and refuse grand orchestrator and non-leads', async () => {
    const macDir = tempDir('rcm-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const mainRoot = makeTeam(macDir, macHome, 'acme', ['chief']);
    const grandRoot = makeTeam(macDir, macHome, 'widgets', ['grand', 'helper']);
    const wrote = writePolicySet(macHome, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'server=acme@server' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const calls: Array<{ target: string; args: readonly string[] }> = [];
    const remoteRun = (target: string, args: readonly string[]) => {
      calls.push({ target, args });
      return { ok: true as const, code: 0, stdout: 'ok\n', stderr: '' };
    };

    // Entity main: team swap --machine
    const mainSwapIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(await runSwap(
      ['orchestrator@acme-opt', 'claude-code', '--machine', 'server', '--vendor', 'deepseek', '--model', 'DeepSeek Flash', '--version', '4.0'],
      mainSwapIo, { home: macHome, now: NOW, remoteRun },
    ), mainSwapIo.err).toBe(0);
    expect(calls[0]!.args).toEqual([
      'seat-swap', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC,
      '--team', 'acme-opt', '--seat', 'orchestrator', '--preset', 'claude-code',
      '--vendor', 'deepseek', '--model', 'DeepSeek Flash', '--version', '4.0',
    ]);

    // Entity main: team mcp setup --machine
    const mainSetupIo = testIo(mainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    expect(await runMcp(
      ['setup', 'orchestrator@acme-opt', '--machine', 'server'],
      mainSetupIo, { home: macHome, now: () => NOW, remoteRun },
    ), mainSetupIo.err).toBe(0);
    expect(calls[1]!.args).toEqual([
      'channel-setup', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', MAC,
      '--team', 'acme-opt', '--seat', 'orchestrator',
    ]);

    // Grand orchestrator & non-lead -> refused on both
    const grandIo = testIo(grandRoot, { kind: 'seat', name: 'grand', pane: 'pane-grand', session: 'widgets' });
    expect(await runSwap(['orchestrator@acme-opt', 'claude-code', '--machine', 'server'], grandIo, { home: macHome, now: NOW, remoteRun })).toBe(1);
    expect(await runMcp(['setup', 'orchestrator@acme-opt', '--machine', 'server'], grandIo, { home: macHome, now: () => NOW, remoteRun })).toBe(1);
    const helperIo = testIo(grandRoot, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'widgets' });
    expect(await runSwap(['orchestrator@acme-opt', 'claude-code', '--machine', 'server'], helperIo, { home: macHome, now: NOW, remoteRun })).toBe(1);
    expect(await runMcp(['setup', 'orchestrator@acme-opt', '--machine', 'server'], helperIo, { home: macHome, now: () => NOW, remoteRun })).toBe(1);
    expect(calls).toHaveLength(2);
  });
});
