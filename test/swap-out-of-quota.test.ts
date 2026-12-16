// Vendor- and CLI-keyed undeclared quota holds: swapping an out-of-quota seat onto another vendor
// succeeds (dry-run and live) and is admitted by send, status, and watch; swapping back onto the
// exhausted vendor or restarting stays held; shared declared-account holds stay untouched; and
// legacy seat-only holds on disk apply only to the vendor they recorded (or the seat's currently
// declared vendor when vendorless).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { performRestart, runRestart, type PerformInput, type RestartSources } from '../src/commands/restart.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { runSwap, type SwapCommandOptions } from '../src/commands/swap.ts';
import type { Launch } from '../src/commands/up.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import {
  accountQuotaHold,
  quotaSeat,
  recordAccountQuotaHold,
} from '../src/quota/account-hold.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox, gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-16T18:50:00Z');
const SESSION = 'synthetic-quota-swap';
const WORKER_PANE = 'synthetic-worker-pane';
const WORKER_SPACE = 'synthetic-worker-space';
const LEAD_PANE = 'synthetic-lead-pane';
const LEAD_SPACE = 'synthetic-lead-space';
const CODEX_IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle-hint.txt', import.meta.url), 'utf8');

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function legacyHoldPath(home: string, root: string, session: string, name: string): string {
  const key = createHash('sha256').update(JSON.stringify(['seat', root, session, name])).digest('hex');
  return join(home, '.config', 'team', 'quota-holds', key, 'hold.json');
}

function writeLegacyHold(
  home: string,
  root: string,
  session: string,
  name: string,
  extra: Record<string, unknown> = {},
): string {
  const path = legacyHoldPath(home, root, session, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify({
      v: 2,
      hold: {
        account: name,
        shared: false,
        since: NOW.getTime() - 60_000,
        reset: null,
        until: null,
        ...extra,
      },
      walls: {},
      working: {},
    })}\n`,
  );
  return path;
}

function makeDoctor(home: string): DoctorSources {
  return {
    home,
    onPath: () => true,
    version: (bin) => (bin === 'codex' ? '0.161.0' : bin === 'grok' ? '0.9.0' : '2.1.302'),
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    loggedIn: () => true,
    now: () => NOW,
  };
}

function makeUpLaunch(): Launch {
  return {
    startServer: () => true,
    sessionState: () => 'running',
    sessionUp: () => true,
    createWorkspace: () => ({ pane: WORKER_PANE, workspace: WORKER_SPACE }),
    closeWorkspace: () => true,
    paneRun: () => true,
    typeText: () => true,
    sendKey: () => true,
    pressEnter: () => true,
    renameAgent: () => true,
    paneText: () => CODEX_IDLE,
    agentPanes: () => [WORKER_PANE],
    workspacePanes: () => [WORKER_PANE],
    foreground: () => ['codex'],
    agents: () => [],
    now: () => NOW,
    sleep: async () => {},
  };
}

function swapWorld(opts: { workerAccount?: string; peerAccount?: string } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'swap-quota-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(home, '.config', 'team', 'settings.yaml'), 'team-config.source: file\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'init'], { cwd: root, env: gitEnv() });

  const workerAccountLine = opts.workerAccount ? `\n    account: ${opts.workerAccount}` : '';
  const peerAccountLine = opts.peerAccount ? `\n    account: ${opts.peerAccount}` : '';
  const budgetsBlock = opts.workerAccount || opts.peerAccount
    ? `budgets:\n  accounts:\n${[...new Set([opts.workerAccount, opts.peerAccount].filter(Boolean))].map((a) => `    ${a}:\n      kind: subscription\n      reserve: 20%`).join('\n')}\n`
    : '';
  const file = join(dir, 'team.yaml');
  writeFileSync(file, `format: 1
project: synthetic-quota
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
trust:
  - ${root}
  - ~/.config/team/lobbies/demo
workspace:
  mode: shared
${budgetsBlock}seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: worker
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol${workerAccountLine}
  - role: implementer
    name: peer
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol${peerAccountLine}
  - role: reviewer
    name: codex-donor
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.2"
    launch: codex -m gpt-6.2-sol
`);

  const launchers = join(dir, 'launchers');
  mkdirSync(launchers, { recursive: true });
  writeFileSync(join(launchers, 'claude-preset.yaml'), `format: 1
name: claude-preset
kind: preset
harness: claude-code
args: [--model, claude-opus-5-5]
writable_folders: [{path: '{root}'}]
seat: {vendor: anthropic, model: Claude Opus, version: "5.5", display: Claude Opus 5.5}
`);
  writeFileSync(join(launchers, 'codex-preset.yaml'), `format: 1
name: codex-preset
kind: preset
harness: codex
args: [-m, gpt-6.1-sol]
writable_folders: [{path: '{root}'}]
seat: {vendor: openai, model: GPT Sol, version: "6.1", display: GPT Sol 6.1}
`);
  writeFileSync(join(launchers, 'codex-alt.yaml'), `format: 1
name: codex-alt
kind: preset
harness: codex
args: [-m, gpt-6.2-sol]
writable_folders: [{path: '{root}'}]
seat: {vendor: openai, model: GPT Sol, version: "6.2", display: GPT Sol 6.2}
`);

  upsertTeam(home, teamIdOf(root), { project: 'synthetic-quota', entity: 'demo', root, session: SESSION, lifecycle: 'running' });
  updateState(dir, (state) => {
    const sess = (state.sessions[SESSION] = emptySession());
    sess.seats.lead = { stage: 'ready', pane: LEAD_PANE, workspace: LEAD_SPACE };
    sess.seats.worker = { stage: 'ready', pane: WORKER_PANE, workspace: WORKER_SPACE, launched: { shell: 100, cli: [101] } };
    sess.seats.peer = { stage: 'ready', pane: 'synthetic-peer-pane', workspace: 'synthetic-peer-space', launched: { shell: 200, cli: [201] } };
  });

  let activeCli: 'codex' | 'claude-code' = 'codex';
  const currentFrame = () => (activeCli === 'codex' ? CODEX_IDLE : claudeBox(''));
  const sources: RestartSources = {
    home,
    now: () => NOW,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => [
      { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: root },
      { name: 'worker', agent: activeCli === 'codex' ? 'codex' : 'claude', pane: WORKER_PANE, workspace: WORKER_SPACE, status: 'idle', cwd: root },
    ],
    workspaces: () => [{ id: LEAD_SPACE, label: 'lead' }, { id: WORKER_SPACE, label: 'worker' }],
    screen: (_s, _p, cli) => readScreen(cli, currentFrame()),
    screenText: () => currentFrame(),
    status: () => 'idle',
    foreground: () => [activeCli === 'codex' ? 'codex' : 'claude'],
    processes: () => ({ shell: 100, foreground: [101] }),
    foregroundCwd: () => root,
    shellBack: () => false,
    alive: () => true,
    doctor: makeDoctor(home),
    upLaunch: makeUpLaunch(),
    standing: () => ({ kind: 'none' }),
    machine: () => ({ loadPerCore: 0.2, cpuIdle: 80, memoryFree: 60, diskFree: 50 * 1024 ** 3, pressure: 'normal' as const, swapUsed: 0, swapTotal: 16 * 1024 ** 3, swapFree: 16 * 1024 ** 3 }),
  };

  // Run performRestart's real preflight (including its quota hold check!), then declare and return ready.
  const presetRestart = async (input: PerformInput) => {
    const preflight = await performRestart({ ...input, dry: true });
    if (preflight.kind !== 'dry') return preflight;
    const declared = input.declare?.();
    if (declared !== undefined && !declared.ok) return { kind: 'not-ready' as const, message: declared.why };
    if (input.next?.cli === 'claude-code' || input.next?.cli === 'codex') activeCli = input.next.cli;
    return { kind: 'ready' as const, oldPane: WORKER_PANE, pane: WORKER_PANE, readBack: { kind: 'unread' as const } };
  };

  const options: SwapCommandOptions = { home, now: NOW, sources, presetRestart };

  const swap = async (preset: string, dry = false) => {
    const io = testIo(root, { kind: 'owner' });
    const code = await runSwap(['worker', preset, ...(dry ? ['--dry-run'] : []), '--json'], io, options);
    return { code, out: io.out, err: io.err, json: io.out ? JSON.parse(io.out) : null };
  };

  const restart = async () => {
    const io = testIo(root, { kind: 'owner' });
    const code = await runRestart(['worker', '--json'], io, sources);
    return { code, out: io.out, err: io.err, json: io.out ? JSON.parse(io.out) : null };
  };

  const currentSeat = (name: string) => {
    const read = readTeamConfig(root, { home });
    if (!read.ok) throw new Error(JSON.stringify(read.errors));
    return read.team.seats.find((s) => s.name === name)!;
  };

  return { base, root, home, dir, file, sources, swap, restart, currentSeat };
}

describe('undeclared quota holds follow vendor and CLI across swaps', () => {
  test('out-of-quota seat swaps to another vendor (dry-run and live), while swap back and restart stay held', async () => {
    const w = swapWorld();
    const before = w.currentSeat('worker');
    recordAccountQuotaHold(w.home, quotaSeat(w.root, SESSION, before), null, NOW.getTime() - 60_000);

    // 1. Restart on the exhausted vendor is still held.
    const rest = await w.restart();
    expect(rest.code).toBe(1);
    expect(JSON.stringify(rest.json)).toContain('out of quota since');

    // 1b. Send on the exhausted vendor is refused by the quota gate.
    const socketsDir = join(w.base, 'socks');
    mkdirSync(socketsDir, { recursive: true });
    const sendHostFor = (cli: 'codex' | 'claude'): SendHost => ({
      home: w.home,
      now: () => NOW,
      agents: () => [
        { name: 'lead', pane: LEAD_PANE, cli: 'claude' },
        { name: 'worker', pane: WORKER_PANE, cli },
      ],
      processInfo: () => ({ shell: 100, foreground: [101] }),
      socketsDir,
      deliver: async () => ({ ok: true }),
      native: {
        status: () => 'idle',
        paneText: () => (cli === 'codex' ? CODEX_IDLE : claudeBox('')),
        typeText: () => true,
        pressEnter: () => true,
        wait: async () => {},
      },
    });
    const beforeSendIo = testIo(w.root, { kind: 'owner' });
    const beforeSendCode = await runSend(['worker', 'while exhausted'], beforeSendIo, sendHostFor('codex'));
    expect(beforeSendCode).toBe(1);
    expect(beforeSendIo.err).toContain('not delivered: seat blocked (out of quota');

    // 2. Swap onto the same exhausted vendor is still held (dry-run and live).
    const sameDry = await w.swap('codex-alt', true);
    expect(sameDry.code).toBe(1);
    expect(sameDry.json.error.id).toBe('swap.run-failed');
    expect(sameDry.json.error.message).toContain('out of quota since');

    // 3. Swap to another vendor (anthropic / claude-code) succeeds on --dry-run and live.
    const dry = await w.swap('claude-preset', true);
    expect(dry.code, dry.out + dry.err).toBe(0);
    expect(dry.json.status).toBe('planned');

    const live = await w.swap('claude-preset', false);
    expect(live.code, live.out + live.err).toBe(0);
    expect(live.json.status).toBe('swapped');

    // 4. After swap: watch (accountQuotaHold), status, and send all admit the swapped seat.
    const after = w.currentSeat('worker');
    expect(after.vendor).toBe('anthropic');
    expect(after.cli).toBe('claude-code');
    expect(accountQuotaHold(w.home, quotaSeat(w.root, SESSION, after), NOW.getTime())).toBeUndefined();

    const statusIo = testIo(w.root, { kind: 'owner' });
    const statusSources: StatusSources = {
      home: w.home,
      now: () => NOW,
      branch: () => 'main',
      standing: () => ({ kind: 'none' }),
      live: () => ({
        running: true,
        agents: [
          { name: 'lead', agent: 'claude', pane: LEAD_PANE, workspace: LEAD_SPACE, status: 'idle', cwd: w.root },
          { name: 'worker', agent: 'claude', pane: WORKER_PANE, workspace: WORKER_SPACE, status: 'idle', cwd: w.root },
        ],
        workspaces: [{ id: LEAD_SPACE, label: 'lead' }, { id: WORKER_SPACE, label: 'worker' }],
        screens: { [LEAD_PANE]: claudeBox(''), [WORKER_PANE]: claudeBox('') },
      }),
    };
    await runStatus(['--json'], statusIo, statusSources);
    const workerRow = JSON.parse(statusIo.out).rows.find((s: { name: string }) => s.name === 'worker');
    expect(workerRow, statusIo.out).toBeDefined();
    expect(workerRow.state).toBe('idle');
    expect(workerRow.seat_condition).toMatchObject({ state: 'ready', reason: null });
    expect(JSON.stringify(workerRow)).not.toContain('out of quota');

    const sendIo = testIo(w.root, { kind: 'owner' });
    await runSend(['worker', 'hello after swap'], sendIo, sendHostFor('claude'));
    expect(sendIo.err).not.toContain('out of quota');
    expect(sendIo.err).toContain('no live route');

    // 5. Swapping back onto the exhausted vendor (openai / codex) is STILL held.
    const backDry = await w.swap('codex-preset', true);
    expect(backDry.code).toBe(1);
    expect(backDry.json.error.id).toBe('swap.run-failed');
    expect(backDry.json.error.message).toContain('out of quota since');

    const backLive = await w.swap('codex-preset', false);
    expect(backLive.code).toBe(1);
    expect(backLive.json.error.id).toBe('swap.run-failed');
    expect(backLive.json.error.message).toContain('out of quota since');
  });

  test('shared declared-account hold stays untouched and still protects peers', async () => {
    const w = swapWorld({ workerAccount: 'shared-openai', peerAccount: 'shared-openai' });
    const worker = w.currentSeat('worker');
    const peer = w.currentSeat('peer');
    recordAccountQuotaHold(w.home, quotaSeat(w.root, SESSION, worker), null, NOW.getTime() - 60_000);

    // Peer on the same declared account sees the shared hold.
    expect(accountQuotaHold(w.home, quotaSeat(w.root, SESSION, peer), NOW.getTime())).toMatchObject({
      account: 'shared-openai',
      shared: true,
    });

    // Swapping worker away from the shared account onto an undeclared anthropic preset succeeds,
    // and leaves the shared account hold intact for peer.
    const live = await w.swap('claude-preset', false);
    expect(live.code, live.out + live.err).toBe(0);
    expect(accountQuotaHold(w.home, quotaSeat(w.root, SESSION, peer), NOW.getTime())).toMatchObject({
      account: 'shared-openai',
      shared: true,
    });
  });

  test('legacy seat-only hold on disk without vendor applies only to the recorded vendor and stays held on swap back', async () => {
    const w = swapWorld();
    const path = writeLegacyHold(w.home, w.root, SESSION, 'worker');
    const rawBefore = readFileSync(path, 'utf8');

    // Restart and same-vendor swap are held by the legacy seat-only hold.
    expect((await w.restart()).code).toBe(1);
    const sameDry = await w.swap('codex-alt', true);
    expect(sameDry.code).toBe(1);
    expect(sameDry.json.error.message).toContain('out of quota since');

    // Dry-run swap to another vendor succeeds without mutating the legacy hold file.
    const dry = await w.swap('claude-preset', true);
    expect(dry.code, dry.out + dry.err).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(rawBefore);

    // Live swap to another vendor succeeds.
    const live = await w.swap('claude-preset', false);
    expect(live.code, live.out + live.err).toBe(0);

    // After swap commits, watch/status/send admit the swapped seat on anthropic...
    const swapped = w.currentSeat('worker');
    expect(accountQuotaHold(w.home, quotaSeat(w.root, SESSION, swapped), NOW.getTime())).toBeUndefined();

    // ...and swapping back onto the exhausted openai vendor is STILL held.
    const backDry = await w.swap('codex-preset', true);
    expect(backDry.code).toBe(1);
    expect(backDry.json.error.message).toContain('out of quota since');
  });

  test('legacy seat-only hold carrying vendor applies only to that vendor', () => {
    const w = swapWorld();
    writeLegacyHold(w.home, w.root, SESSION, 'worker', { vendor: 'openai' });

    const onOpenAi = quotaSeat(w.root, SESSION, { name: 'worker', vendor: 'openai', cli: 'codex' });
    const onAnthropic = quotaSeat(w.root, SESSION, { name: 'worker', vendor: 'anthropic', cli: 'claude-code' });
    expect(accountQuotaHold(w.home, onOpenAi, NOW.getTime())).toBeDefined();
    expect(accountQuotaHold(w.home, onAnthropic, NOW.getTime())).toBeUndefined();
  });
});
