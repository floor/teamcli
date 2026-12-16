// `team swap` at its edges: the rule's own proposal, an aimed target, the queue record in the
// state, the owner's force, the cancel, and the wait the resolved policy chain gives it
// (Policies rules 10 and 11).
import { stopIoFor } from './helpers/stop-io.ts';
import type { StopIo } from '../src/launch/stop-signal.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { type Caller } from '../src/caller.ts';
import { runConfig } from '../src/commands/config.ts';
import { rulesFilePath } from '../src/launch/rules-file.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import type { DownLaunch } from '../src/commands/down.ts';
import { queuedRowProblem, runSwap, type SwapCommandOptions } from '../src/commands/swap.ts';
import type { Launch } from '../src/commands/up.ts';
import { performRestart as runPerform, runRestart, type RestartSources } from '../src/commands/restart.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { presetFolder } from '../src/swap/folder.ts';
import { channelStart } from '../src/mcp/launch-config.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { launchedCliBinary } from '../src/launch/line.ts';
import { SWAP_OUTPUT_SCHEMA } from '../src/output/index.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { beginSession } from '../src/sessions/registry.ts';
import { askCheckpoint } from '../src/checkpoint/checkpoint.ts';
import { readState, updateState } from '../src/state.ts';
import { SECRET_ABSENT, systemSecretStore, type SecretRead, type SecretStore } from '../src/secrets/store.ts';
import { managedClaudeSettings, routedSettingsFile } from '../src/settings/claude-auth-policy.ts';
import { CLAUDE_TOKEN_ENTRY, claudeRouteEnv } from '../src/settings/claude-auth.ts';
import type { Screen } from '../src/watch/screen.ts';
import { CLAUDE_IDLE, claudeBox, testIo } from './helpers.ts';
import { assertJsonErrorShape, assertMatchesOutputSchema } from './helpers/output.ts';

// The other CLI's own idle screen, its footer naming the model this scene's recipe declares, so
// a relaunch on it is read as ready the way codex writes it and the read-back reads that model.
const CODEX_IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8')
  .replace('gpt-5.6-terra', 'gpt-5.0-sol')
  .replace('GPT-5.6-Terra', 'GPT-5.0-Sol');
const CODEX_LUNA_IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8')
  .replace('gpt-5.6-terra', 'gpt-6-luna')
  .replace('GPT-5.6-Terra', 'GPT-6-Luna');
const GROK_IDLE = readFileSync(new URL('./fixtures/grok/1.0.52/idle.txt', import.meta.url), 'utf8');
const GROK_FAST_IDLE = GROK_IDLE.replaceAll('Grok 4.7 (high)', 'Grok 4.7 Fast (high)');
const GROK_SESSION = '7c2e9a14-6b0d-4f83-9a21-0d5e8c3b71a6';

const TEAM = `format: 1
project: acme
session: acme
entity: lab
operator: lead
workspace:
  mode: shared
seats:
  - role: project coordinator
    name: lead
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: worker
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    launch: claude --model deepseek-flash
  - role: reviewer
    name: helper
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "5.0"
    launch: codex --model gpt-sol
  - role: reviewer
    name: luna
    cli: codex
    vendor: openai
    model: GPT Luna
    version: "6"
    launch: codex -m gpt-6-luna
  - role: implementer
    name: grok
    cli: grok
    vendor: xai
    model: Grok
    version: "4.7"
    launch: grok
  - role: implementer
    name: grok-fast
    cli: grok
    vendor: xai
    model: Grok Fast
    version: "4.7"
    launch: grok --model grok-4.7-build-fast
`;

const NOW = new Date('2026-10-19T09:00:00Z');
const OWNER: Caller = { kind: 'owner' };

const files: string[] = [];
let root = '';
let home = '';

function place(leadLaunch?: string): void {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'team-swap-')));
  files.push(base);
  root = join(base, 'acme');
  home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home);
  // A migrated trust block: a swap's run is a restart, and a restart preflights the file a seat
  // would start from. The lobby is the entity's, and the project root is trusted for the seats.
  const lead = leadLaunch === undefined
    ? TEAM
    : TEAM.replace('launch: claude --model claude-opus-5-5', `launch: '${leadLaunch.replaceAll("'", "''")}'`);
  const yaml = lead.replace('workspace:\n', `trust:\n  - ~/.config/team/lobbies/lab\n  - ${root}\nworkspace:\n`);
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
}

afterEach(() => {
  for (const dir of files.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setRule(value: string): void {
  const wrote = writePolicySet(home, { level: 'entity', target: 'lab', name: 'model-rule', value }, { now: NOW });
  if (!wrote.ok) throw new Error(wrote.why);
}

const SEAT_ID = 'seat_0123456789ab';
const BINDING = 'prs_0123456789ab';
/** The run reads the store itself, so a scene that exercises the hold writes the daemon's own
 *  projection shape and the seat record that fences it: identity, binding, the canonical fence
 *  at the projection's exact seq and instant, and the persisted activity stamp. */
function writePresence(state: 'working' | 'idle'): void {
  const since = '2026-10-19T08:50:00.000Z';
  const observedAt = '2026-10-19T08:51:00.000Z';
  const seatDir = join(root, '.agents', 'presence', 'acme', 'lead');
  mkdirSync(seatDir, { recursive: true });
  writeFileSync(join(seatDir, 'current.json'), `${JSON.stringify({
    v: 1,
    seq: 7,
    id: `${since}-a1b2c3d4`,
    state,
    source: 'runtime-hook',
    event: state === 'working' ? 'turn-start' : 'turn-end',
    binding: BINDING,
    since,
    observedAt,
  })}\n`);
  const stateDir = join(root, '.agents');
  const stored = readState(stateDir);
  const session = stored.sessions.acme ?? { seats: {}, worktrees: {} };
  session.seats.lead = {
    ...(session.seats.lead ?? {}),
    stage: 'ready',
    id: SEAT_ID,
    presence_binding: BINDING,
    presence_applied: { seat_id: SEAT_ID, binding: BINDING, seq: 7, applied_at: observedAt },
    last_active: since,
  };
  writeFileSync(
    join(stateDir, 'team.state.json'),
    `${JSON.stringify({ ...stored, format: 1, sessions: { ...stored.sessions, acme: session } })}\n`,
  );
}

async function swap(
  argv: string[],
  caller: Caller = OWNER,
  options: Partial<SwapCommandOptions> = {},
): Promise<{ code: number; out: string; err: string }> {
  const io = testIo(root, caller);
  const code = await runSwap(argv, io, { home, now: () => NOW, ...options });
  return { code, out: io.out, err: io.err };
}

const queue = () => readState(join(root, '.agents')).swaps ?? {};

/** A non-git team whose shipped provider seat omitted cwd, as on an entity root. */
function channelSwapWorld() {
  place();
  const path = join(root, '.agents/team.yaml');
  const text = readFileSync(path, 'utf8').replace('launch: claude --model deepseek-flash',
    'launch: claude --model deepseek-flash\n    launcher: claude-code');
  writeFileSync(path, text);
  const lobby = join(home, '.config/team/lobbies/lab');
  mkdirSync(join(lobby, 'worker'), { recursive: true, mode: 0o700 });
  const accounts = join(home, '.config/team/entities/lab');
  mkdirSync(accounts, { recursive: true, mode: 0o700 });
  writeFileSync(join(accounts, 'accounts.yaml'), 'format: 1\naccounts:\n  deepseek:\n    provider: deepseek\n    endpoint: https://api.deepseek.com/anthropic\n    keychain: synthetic-provider-key\n    default_model: deepseek-flash\n', { mode: 0o600 });
  upsertTeam(home, teamIdOf(root), { root, project: 'acme', session: 'acme', entity: 'lab', lobby, lifecycle: 'running' });
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return { team: loaded.team, seat: loaded.team.seats.find(s => s.name === 'worker')!, lobby };
}

test('a synthetic shipped channel swap preserves the private lobby folder on a non-git root', () => {
  const s = channelSwapWorld();
  expect(s.seat.cwdDefaulted).toBe(true);
  expect(existsSync(join(root, '.git'))).toBe(false);
  const folder = presetFolder({ team: s.team, seat: s.seat, cli: 'claude-code', root, dir: join(root, '.agents'), home });
  expect('why' in folder).toBe(false);
  if ('why' in folder) return;
  expect(join(root, folder.cwd)).toBe(join(s.lobby, 'worker'));
  const explicit = { ...s.seat, cwd: folder.cwd };
  delete explicit.cwdDefaulted;
  expect(channelStart(explicit, root, s.lobby)).toEqual({ cwd: join(s.lobby, 'worker'), lobby: true });
});

test('an installed synthetic Pro swap launches its own channel in the per-seat lobby', async () => {
  const s = channelSwapWorld();
  const world = fakeHerdr({ seat: 'worker', oldScreen: CLAUDE_IDLE.replaceAll('Opus 5.5', 'DeepSeek Flash'),
    newScreen: CLAUDE_IDLE.replaceAll('Opus 5.5', 'DeepSeek V4 Pro') });
  const ran = await swap(['worker', 'claude-code', '--vendor', 'deepseek', '--model', 'DeepSeek Pro', '--version', 'V4'], OWNER, { sources: world.sources });
  expect(ran.code, ran.out + ran.err).toBe(0);
  expect(world.did.runs.join('\n')).toContain('ANTHROPIC_MODEL=deepseek-v4-pro');
  const pair = JSON.parse(readFileSync(join(s.lobby, 'worker/.mcp.json'), 'utf8'));
  const args = pair.mcpServers['team-inbox'].args;
  expect(args[args.indexOf('--seat') + 1]).toBe('worker');
});

test.each([true, false])('a synthetic per-seat lobby foreign channel refuses before a swap stops anything (dry=%s)', async dry => {
  const s = channelSwapWorld();
  writeFileSync(join(s.lobby, 'worker/.mcp.json'), JSON.stringify({ mcpServers: {
    'team-inbox': { command: '/bin/sh', args: ['synthetic-runner', 'mcp', 'serve', '--seat', 'lead'] },
  } }), { mode: 0o600 });
  const world = fakeHerdr({ seat: 'worker', oldScreen: CLAUDE_IDLE.replaceAll('Opus 5.5', 'DeepSeek Flash') });
  const before = readFileSync(join(root, '.agents/team.yaml'), 'utf8');
  const ran = await swap(['worker', 'claude-code', '--vendor', 'deepseek', '--model', 'DeepSeek Pro', '--version', 'V4', ...(dry ? ['--dry-run'] : [])], OWNER, { sources: world.sources });
  expect(ran.code, ran.out + ran.err).toBe(1);
  expect(ran.out + ran.err).toContain(`the start folder ${join(s.lobby, 'worker')} has a team-inbox channel for lead`);
  expect(world.did.signals).toEqual([]);
  expect(world.did.runs).toEqual([]);
  expect(readFileSync(join(root, '.agents/team.yaml'), 'utf8')).toBe(before);
});

test.each([true, false])('a synthetic non-git shipped channel restart keeps the same private lobby (dry=%s)', async dry => {
  const s = channelSwapWorld();
  const world = fakeHerdr({ seat: 'worker', oldScreen: CLAUDE_IDLE.replaceAll('Opus 5.5', 'DeepSeek Flash'),
    newScreen: CLAUDE_IDLE.replaceAll('Opus 5.5', 'DeepSeek Flash') });
  const io = testIo(root, OWNER);
  expect(await runRestart(['worker', '--fresh', ...(dry ? ['--dry-run'] : [])], io, world.sources), io.out + io.err).toBe(0);
  if (dry) {
    expect(io.out).toContain(join(s.lobby, 'worker'));
    expect(world.did.signals).toEqual([]);
    expect(world.did.runs).toEqual([]);
  } else {
    expect(world.did.runs.join('\n')).toContain('--dangerously-load-development-channels server:team-inbox');
    expect(existsSync(join(s.lobby, 'worker/.mcp.json'))).toBe(true);
  }
});

type FakeHerdr = {
  sources: RestartSources;
  did: {
    typed: string[];
    closed: string[];
    runs: string[];
    /** The panes an Enter went to, after their launch. */
    enters: string[];
    /** Each signal the stop sent, as `pid:SIGNAL`. */
    signals: string[];
    /** Each inbox registration the launch made, as its own arguments. */
    inboxes: [string, string, string, string, string | undefined][];
  };
};

/**
 * The live world a run reads, for these scenes: one seat answering for `lead` on `pane-old`, a
 * launch that makes `pane-new-1` (its text is the captured idle screen, so the read-back is
 * unread), and a clock that advances when the run sleeps — the handover wait and the ready wait
 * end in fake time, never in the wall clock. `unreadable` is herdr failing to answer at all.
 * `screen` is the old pane's screen kind; a new pane is idle. `slowHandover` makes the old
 * conversation's handover turn still read `working` after its file lands, until the next sleep.
 */
function fakeHerdr(
  opts: {
    status?: string;
    screen?: 'idle' | 'working' | 'unsent' | 'provider error' | 'rate limit';
    unreadable?: boolean;
    newScreen?: string;
    slowHandover?: boolean;
    /** False for a conversation that never writes the handover its request named. */
    handoverWritten?: boolean;
    /** The seat herdr lists. A same-CLI resume scene names the seat the queue is for. */
    seat?: string;
    /** The old pane's foreground binary, before the exit returns it to a shell. */
    argv0?: string;
    /** The old pane's idle capture, when it is not Claude's. */
    oldScreen?: string;
    /** The doctor version this CLI's tested range accepts. */
    doctorVersion?: string;
    /** Each new pane's own screen, in the order they are made; past the list, `newScreen`. */
    newScreens?: string[];
    /** The new panes (1-based, in order) whose launch line does not run. */
    runRefused?: number[];
    /** Answers the reads a proven close makes: a pane's process and its workspace's panes. */
    closeProofs?: boolean;
  } = {},
): FakeHerdr {
  const did = { typed: [] as string[], closed: [] as string[], runs: [] as string[], enters: [] as string[], signals: [] as string[], inboxes: [] as [string, string, string, string, string | undefined][] };
  let clock = NOW.getTime();
  const now = (): Date => new Date(clock);
  // A handover turn that is still finishing when its file lands: the old pane reads `working`
  // until the next sleep, as a conversation finishing its final response does.
  let handoverTurn = false;
  const sleep = async (ms: number): Promise<void> => {
    clock += ms;
    if (handoverTurn) {
      handoverTurn = false;
      const old = led[0];
      if (old) old.status = 'idle';
    }
  };
  const led: { name: string; pane: string; workspace: string; status: string }[] = [
    { name: opts.seat ?? 'lead', pane: 'pane-old', workspace: 'ws-old', status: opts.status ?? 'idle' },
  ];
  // The old pane's composer: the stop types the exit text into it and needs to read it back, then
  // the Enter runs and the CLI is gone (the shell is the foreground process).
  let boxedText = opts.oldScreen ?? CLAUDE_IDLE;
  let shelled = false;
  const newPanes = new Map<string, { text: string; agent: boolean; name: string | null; workspace: string }>();
  // The binary each new pane runs: the launch's own first word, so a relaunch on another CLI is
  // read as that CLI's foreground process and the rules delivery goes on.
  const binaries = new Map<string, string>();
  // The first-message rules line a CLI like codex types into its idle box: the echo replaces the
  // grey placeholder, so the delivery's read-back sees the line in the box. `workingLeft` is the
  // one `working` reading the status gives after Enter, before the seat settles back to idle.
  let workingLeft = 0;
  let created = 0;
  const agents = (): HerdrAgent[] => [
    ...led.map((seat) => ({
      name: seat.name,
      agent: 'claude-code',
      pane: seat.pane,
      workspace: seat.workspace,
      status: seat.status,
      cwd: root,
    })),
    ...[...newPanes.entries()]
      .filter(([, slot]) => slot.agent)
      .map(([pane, slot]) => ({
        // A blank herdr name is null. An empty string is another seat's name.
        name: slot.name,
        agent: 'claude-code',
        pane,
        workspace: slot.workspace,
        status: 'idle',
        cwd: root,
      })),
  ];
  const closeWorkspace = (_session: string, workspace: string): boolean => {
    did.closed.push(workspace);
    for (let index = led.length - 1; index >= 0; index -= 1) {
      if (led[index]!.workspace === workspace) led.splice(index, 1);
    }
    for (const [pane, slot] of [...newPanes.entries()]) {
      if (slot.workspace === workspace) newPanes.delete(pane);
    }
    return true;
  };
  // A pane whose launch line did not run is at its own shell; one whose CLI was signalled too.
  const ended = new Set<string>();
  const refused = (pane: string): boolean => opts.runRefused?.includes(Number(pane.replace('pane-new-', ''))) === true;
  const stops = stopIoFor(join(root, '.agents'), {
    running: (pane) => (pane === 'pane-old' ? !shelled : newPanes.has(pane) && !ended.has(pane) && !refused(pane)),
    end: (pane) => { if (pane === 'pane-old') shelled = true; else ended.add(pane); },
    get name() { return [...binaries.values()].at(-1) ?? opts.argv0 ?? 'claude'; },
    signals: did.signals,
    processes: (pane, session) => (opts.closeProofs === true && pane !== 'pane-old' ? upLaunch.processInfo?.(session, pane) : undefined),
  });
  const downLaunch: DownLaunch = {
    typeText(_session, pane, text) {
      did.typed.push(text);
      if (pane === 'pane-old') {
        boxedText = opts.oldScreen === undefined ? claudeBox(text) : boxedText;
      }
      return true;
    },
    sendKey: () => true,
    pressEnter(_session, pane) {
      if (pane === 'pane-old') shelled = true;
      return true;
    },
    agentPanes: () => agents().map((agent) => agent.pane),
    closeWorkspace,
    stopSession: () => true,
    deleteSession: () => true,
    kill: () => true,
    // The stop types nothing: it signals the old pane's CLI, which leaves it at its shell.
    stopIo: (session, pane, seat) => {
      const io = stops(session, pane, seat);
      return { ...io, shellText: () => (ended.has(pane) || refused(pane) || (pane === 'pane-old' && shelled) ? '~/acme\n❯ ' : pane === 'pane-old' ? boxedText : newPanes.get(pane)?.text ?? null) };
    },
    sleep,
    now,
  };
  const upLaunch: Launch = {
    // The Keychain adapter's lookup reads nothing; its runner refuses to run at all, so a vendor
    // line's key word is filled with the macOS word on every machine the scene runs on.
    secretStore: systemSecretStore({ platform: 'darwin', runner: async () => { throw new Error('no store command runs in a scene'); } }),
    sessionState: () => 'running',
    startServer: () => true,
    sessionUp: () => true,
    // The registration the launch makes before the seat's command runs: the arguments are the
    // binding this launch hands its CLI, so a scene reads the team file the seat will serve.
    registerInbox(cli, seat, cwd, session, teamFile) {
      did.inboxes.push([cli, seat, cwd, session, teamFile]);
      return { ok: true };
    },
    createWorkspace() {
      created += 1;
      const pane = `pane-new-${created}`;
      const workspace = `ws-new-${created}`;
      newPanes.set(pane, { text: opts.newScreens?.[created - 1] ?? opts.newScreen ?? CLAUDE_IDLE, agent: false, name: null, workspace });
      return { pane, workspace };
    },
    ...(opts.closeProofs === true
      ? {
          workspacePanes: (_session: string, workspace: string) => [...newPanes.entries()].filter(([, slot]) => slot.workspace === workspace).map(([pane]) => pane),
          // A pane whose line did not run is at its own shell.
          processInfo: (_session: string, pane: string) => (newPanes.has(pane)
            ? { shell: 100, foreground: [opts.runRefused?.includes(Number(pane.replace('pane-new-', ''))) === true ? 100 : 101] }
            : null),
        }
      : {}),
    paneRun(_session, pane, command) {
      did.runs.push(command);
      if (opts.runRefused?.includes(Number(pane.replace('pane-new-', ''))) === true) return false;
      // The binary the pane runs is the CLI the line ends at: the assignments before it — a
      // vendor's env words among them — are the line's environment, not its program.
      binaries.set(pane, launchedCliBinary(command) ?? 'claude');
      const slot = newPanes.get(pane);
      if (slot) slot.agent = true;
      return true;
    },
    renameAgent(_session, pane, name) {
      const slot = newPanes.get(pane);
      if (slot) slot.name = name;
      return true;
    },
    closeWorkspace,
    agentPanes: () => agents().map((agent) => agent.pane),
    agents: () => agents(),
    paneText: (_session, pane) => newPanes.get(pane)?.text ?? CLAUDE_IDLE,
    // herdr's own status for the new pane: idle once the launch line ran; the seat is `working`
    // for the one reading after the rules line is sent.
    agentStatus: (_session, pane) => {
      if (workingLeft > 0) {
        workingLeft -= 1;
        return 'working';
      }
      return newPanes.has(pane) ? 'idle' : null;
    },
    foreground: (_session, pane) => [binaries.get(pane) ?? 'claude'],
    // The handover request is typed into the old conversation's box: the fake answers it the way
    // an obedient conversation would, writing the file the request names. A line typed into a new
    // pane's box is its echo, which the delivery reads back before it sends it.
    typeText(_session, pane, text) {
      did.typed.push(text);
      const at = / to (\S+):/.exec(text);
      if (at) {
        if (opts.handoverWritten !== false) writeFileSync(at[1]!, '# handover\n\nwhat is left\n');
        if (opts.slowHandover && pane === 'pane-old') {
          handoverTurn = true;
          if (led[0]) led[0].status = 'working';
        }
      }
      const slot = newPanes.get(pane);
      if (slot !== undefined) {
        slot.text = slot.text.includes('› Ask Codex to do anything')
          ? slot.text.replace('› Ask Codex to do anything', `› ${text}`)
          : claudeBox(text);
      }
      return true;
    },
    pressEnter(_session, pane) {
      did.enters.push(pane);
      const slot = newPanes.get(pane);
      if (slot !== undefined) {
        // The line was sent: the box is empty again and the seat starts its turn.
        slot.text = opts.newScreens?.[Number(pane.replace('pane-new-', '')) - 1] ?? opts.newScreen ?? CLAUDE_IDLE;
        workingLeft = 1;
      }
      return true;
    },
    sleep,
    now,
  };
  const doctor: DoctorSources = {
    version: () => opts.doctorVersion ?? '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => true,
    now,
    home,
  };
  const screenKind = opts.screen ?? 'idle';
  const screenOf = (kind: Screen['kind']): Screen => (kind === 'rate limit' ? { kind, reset: null } : { kind });
  const sources: RestartSources = {
    home,
    sessionRunning: () => true,
    sessionState: () => 'running',
    agents: () => (opts.unreadable ? null : agents()),
    workspaces: () => agents().map((agent) => ({ id: agent.workspace })),
    alive: () => true,
    screen: (_session, pane) => (pane === 'pane-old' ? screenOf(screenKind) : { kind: 'idle' }),
    screenText: (_session, pane) => (pane === 'pane-old' ? boxedText : newPanes.get(pane)?.text ?? CLAUDE_IDLE),
    status: (_session, pane) => agents().find((agent) => agent.pane === pane)?.status ?? null,
    foreground: (_session, pane) => (
      pane === 'pane-old' && shelled ? ['zsh'] : [binaries.get(pane) ?? (pane === 'pane-old' ? (opts.argv0 ?? 'claude') : 'claude')]
    ),
    now,
    sleep,
    launch: downLaunch,
    upLaunch,
    doctor,
  };
  return { sources, did };
}

/** A conversation the registry holds for the seat, on the pane the scene calls old. */
function plantSession(seatName = 'lead', cliSession = 'ses_0123456789ab'): void {
  const parsed = validateTeamFile(readFileSync(join(root, '.agents', 'team.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const seat = parsed.team.seats.find((one) => one.name === seatName);
  if (seat === undefined) throw new Error(`no ${seatName}`);
  const made = beginSession({
    home,
    root,
    team: parsed.team,
    session: parsed.team.session,
    seat,
    pane: 'pane-old',
    cli_session: cliSession,
    now: NOW,
  });
  if ('note' in made) throw new Error(made.note);
}

describe('team swap queue', () => {
  test('queues the recipe the rule proposes, for the boundary and the default 30 minutes', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('swap queued: lead');
    const record = queue().lead;
    expect(record).toBeDefined();
    expect(record!.reason).toBe('model-rule');
    expect(record!.from).toMatchObject({ cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus' });
    expect(record!.to).toMatchObject({ cli: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash' });
    expect(Date.parse(record!.deadline) - Date.parse(record!.queuedAt)).toBe(1800 * 1000);
    expect(record!.waitFor).toContain('boundary');
  });

  test('a swap-wait-seconds entity value sets the deadline', async () => {
    place();
    setRule('*=!anthropic');
    writePolicySet(home, { level: 'entity', target: 'lab', name: 'swap-wait-seconds', value: 60 }, { now: NOW });
    const result = await swap(['queue', 'lead']);
    expect(result.code).toBe(0);
    const record = queue().lead!;
    expect(Date.parse(record.deadline) - Date.parse(record.queuedAt)).toBe(60 * 1000);
  });

  test('--to copies a donor on that cli and model', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'codex:gpt sol']);
    expect(result.code).toBe(0);
    const record = queue().lead!;
    expect(record.to).toMatchObject({ cli: 'codex', vendor: 'openai', model: 'GPT Sol', launch: 'codex --model gpt-sol' });
  });

  test('--to with no donor of the entity refuses', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'codex:gemini']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('no seat of the entity this team may copy from');
    expect(queue()).toEqual({});
  });

  test('a seat the rule allows has nothing to swap to', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'worker']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('nothing to swap to');
    expect(queue()).toEqual({});
  });

  test('a seat the team does not declare is refused', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'nobody']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('no seat "nobody"');
  });

  test('no entity rule means nothing to queue', async () => {
    place();
    const result = await swap(['queue', 'lead']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('declares no model rule');
  });

  test('a caller that is not the owner or a lead is refused', async () => {
    place();
    setRule('*=!anthropic');
    const worker: Caller = { kind: 'seat', name: 'worker', pane: 'w1:p2', session: 'acme' };
    const result = await swap(['queue', 'lead'], worker);
    expect(result.code).toBe(1);
    expect(result.err).toContain('the owner, the entity coordinator, the orchestrator or the operator');
  });
});

describe('team swap views', () => {
  test('the view prints each queued swap and says when nothing waits', async () => {
    place();
    setRule('*=!anthropic');
    const quiet = await swap([]);
    expect(quiet.code).toBe(0);
    expect(quiet.out).toContain('nothing queued');
    await swap(['queue', 'lead']);
    const listed = await swap([]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain('lead: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0');
    expect(listed.out).toContain('waits for');
  });

  test('--rule lists the breach and the donor', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['--rule']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('rule: *=!anthropic (entity lab)');
    expect(result.out).toContain('acme/lead: role project coordinator, vendor anthropic -> claude-code DeepSeek Flash 4.0 from acme/worker');
  });

  test('--rule with -json prints the listing', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['--rule', '--json']);
    expect(result.code).toBe(0);
    const doc = assertMatchesOutputSchema<{
      schema: { name: string };
      status: string;
      breaches: Array<{ proposal: { donor: Record<string, string> } }>;
    }>(result.out, SWAP_OUTPUT_SCHEMA);
    expect(doc.schema.name).toBe('team.swap');
    expect(doc.status).toBe('rule');
    expect(doc.breaches).toHaveLength(1);
    expect(doc.breaches[0]!.proposal.donor).toMatchObject({ team: 'acme', seat: 'worker' });
  });

  test('a queued swap under --json matches the published schema', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--json']);
    expect(result.code).toBe(0);
    const doc = assertMatchesOutputSchema<{ status: string; seat: string }>(result.out, SWAP_OUTPUT_SCHEMA);
    expect(doc.status).toBe('queued');
    expect(doc.seat).toBe('lead');
  });

  test('a refusal under --json is the team.error envelope', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'worker', '--json']);
    expect(result.code).toBe(1);
    assertJsonErrorShape(result.out, { id: 'swap.unchanged' });
  });
});

describe('team swap to another vendor of the same CLI', () => {
  // The team file names the key; the launch fills the word with the machine store's lookup.
  const auth = (item: string): string => `ANTHROPIC_AUTH_TOKEN={secret:${item}}`;
  const DEEPSEEK_LINE =
    'ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic ' +
    `${auth('deepseek-api-key')} ` +
    'ANTHROPIC_MODEL=deepseek-flash claude --model deepseek-flash';
  const ZAI_LINE =
    'ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic ' +
    `${auth('glm-api-key')} ` +
    'ANTHROPIC_MODEL=glm-5.3 claude --model glm-5.3';
  const present = (): 'present' => 'present';

  test("the profile's vendor table is the recipe: queued with no donor", async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'deepseek:deepseek-flash'], OWNER, { credentialProbe: present });
    expect(result.code, result.err).toBe(0);
    const record = queue().lead!;
    expect(record.reason).toBe('model-rule');
    expect(record.to).toEqual({
      cli: 'claude-code',
      vendor: 'deepseek',
      model: 'DeepSeek Flash',
      version: '4.0',
      display: 'DeepSeek Flash 4.0',
      launch: DEEPSEEK_LINE,
    });
  });

  test('a queued vendor swap under --json matches the published schema and carries no donor', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'zai:glm-5.3', '--json'], OWNER, { credentialProbe: present });
    expect(result.code, result.err).toBe(0);
    const doc = assertMatchesOutputSchema<{ status: string; seat: string; swap: { to: { launch: string } }; donor?: unknown }>(
      result.out,
      SWAP_OUTPUT_SCHEMA,
    );
    expect(doc.status).toBe('queued');
    expect(doc.seat).toBe('lead');
    expect(doc.swap.to.launch).toBe(ZAI_LINE);
    expect(doc.donor).toBeUndefined();
  });

  test('a wrapper prefix the seat row already has is kept, and the vendor words come before the shell', async () => {
    place('zsh ~/tools/as-floor.sh claude --model claude-opus-5-5');
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, { credentialProbe: present });
    expect(result.code, result.err).toBe(0);
    // The wrapper is `exec "$@"`: every assignment word has to precede the shell that reads it,
    // so the vendor's words go in front of `zsh`, never between the script and the CLI.
    expect(queue().lead!.to.launch).toBe(ZAI_LINE.replace('claude --model', 'zsh ~/tools/as-floor.sh claude --model'));
  });

  test("switching away from a vendor line drops the previous vendor's words", async () => {
    place(DEEPSEEK_LINE);
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'moonshot:kimi-k2.5'], OWNER, { credentialProbe: present });
    expect(result.code, result.err).toBe(0);
    const launch = queue().lead!.to.launch;
    expect(launch).not.toContain('deepseek');
    expect(launch).toContain('ANTHROPIC_AUTH_TOKEN={secret:kimi-api-key}');
  });

  test('the model rule refuses a vendor it does not allow the seat', async () => {
    place();
    setRule('*=!zai');
    const result = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, { credentialProbe: present });
    expect(result.code).toBe(1);
    expect(result.err).toContain('runs under the lab "zai"');
    expect(result.err).toContain('does not allow on this seat');
    expect(queue()).toEqual({});
  });

  test('a missing credential refuses the queue, naming the item and the add command', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, { credentialProbe: () => 'absent' });
    expect(result.code).toBe(1);
    expect(result.err).toContain('"glm-api-key"');
    expect(result.err).toMatch(/add-generic-password -s glm-api-key -a "\$USER" -w\n$/);
    expect(queue()).toEqual({});
    const json = await swap(['queue', 'lead', '--to', 'zai:glm-5.3', '--json'], OWNER, { credentialProbe: () => 'absent' });
    const doc = assertJsonErrorShape(json.out, {
      id: 'swap.target',
      repair: '/usr/bin/security add-generic-password -s glm-api-key -a "$USER" -w',
      messageContains: 'add-generic-password -s glm-api-key',
    });
    // The one-time command ends at the prompt flag: nothing follows it, so no secret is in the
    // words and nothing is read from stdin.
    expect(doc.error.message).toMatch(/add-generic-password -s glm-api-key -a "\$USER" -w$/);
  });

  // Where the profile's own check does not run (no Keychain tool on the machine), the system's
  // secret store for the team's entity answers, for the vendor the swap targets alone.
  test('off the profile\'s own check, the system\'s secret store answers, and an absent item names the store', async () => {
    place();
    setRule('*=!anthropic');
    const asked: unknown[] = [];
    const store = (answer: SecretRead): SecretStore => ({
      read: async (name) => { asked.push(name); return answer; },
      lookupCommand: () => ({ ok: false, reason: 'not asked in a queue' }),
    });
    const present = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, {
      profileCheckRuns: false, secretStore: store({ ok: true, value: 'never-shown' }),
    });
    expect(present.code, present.err).toBe(0);
    expect(queue().lead!.to.launch).toContain('ANTHROPIC_AUTH_TOKEN={secret:glm-api-key}');
    expect(present.out + present.err).not.toContain('never-shown');
    expect(asked).toEqual(['glm-api-key']);
  });

  test('off the profile\'s own check, an absent or unreadable item refuses with no add command', async () => {
    place();
    setRule('*=!anthropic');
    const store = (answer: SecretRead): SecretStore => ({
      read: async () => answer,
      lookupCommand: () => ({ ok: false, reason: 'not asked in a queue' }),
    });
    const absent = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, {
      profileCheckRuns: false, secretStore: store({ ok: false, reason: SECRET_ABSENT }),
    });
    expect(absent.code).toBe(1);
    expect(absent.err).toContain('this machine\'s secret store holds no "glm-api-key" entry for the vendor "zai"');
    expect(absent.err).not.toContain('add-generic-password');
    const unread = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, {
      profileCheckRuns: false, secretStore: store({ ok: false, reason: 'the system\'s secret store could not be opened' }),
    });
    expect(unread.code).toBe(1);
    expect(unread.err).toContain('could not be read');
    const none = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, { profileCheckRuns: false, secretStore: null });
    expect(none.code).toBe(1);
    expect(queue()).toEqual({});
  });

  test('an unreadable credential store refuses, never queues', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'moonshot:kimi-k2.5'], OWNER, {
      credentialProbe: () => 'unavailable',
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain('could not be read');
    expect(result.err).toContain('kimi-api-key');
    expect(queue()).toEqual({});
  });

  test('a name the profile does not know is no vendor target, and the donor route answers', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'openai:gpt-sol'], OWNER, { credentialProbe: present });
    expect(result.code).toBe(1);
    expect(result.err).toContain('no seat of the entity this team may copy from runs openai:gpt-sol');
    // The credential lookup is the adapter's, and it is never asked for a name that is no vendor.
    let asked = 0;
    await swap(['queue', 'lead', '--to', 'openai:gpt-sol'], OWNER, {
      credentialProbe: () => {
        asked += 1;
        return 'present';
      },
    });
    expect(asked).toBe(0);
  });

  test('a model the vendor does not offer refuses and names the ones it does', async () => {
    place();
    setRule('*=!anthropic');
    const result = await swap(['queue', 'lead', '--to', 'zai:glm-4'], OWNER, { credentialProbe: present });
    expect(result.code).toBe(1);
    expect(result.err).toContain('offers no model "glm-4"');
    expect(result.err).toContain('glm-5.3');
    expect(queue()).toEqual({});
  });

  test('the run writes the vendor into the seat row and reads the model back off the banner', async () => {
    place();
    setRule('*=!anthropic');
    const queued = await swap(['queue', 'lead', '--to', 'zai:glm-5.3'], OWNER, { credentialProbe: present });
    expect(queued.code, queued.err).toBe(0);
    // A pane whose welcome box carries the vendor id the launch line names.
    const world = fakeHerdr({ newScreen: CLAUDE_IDLE.replace('Opus 5.5 · Acme billing', 'glm-5.3 · API Usage Billing') });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    expect(ran.out).toContain('swapped: lead');
    expect(ran.out).toContain('read-back glm-5.3');
    const yaml = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    const lead = yaml.slice(yaml.indexOf('name: lead'), yaml.indexOf('name: worker'));
    expect(lead).toContain('cli: claude-code');
    expect(lead).toContain('vendor: zai');
    expect(lead).toContain('model: GLM');
    expect(lead).toContain('version: "5.3"');
    expect(lead).toContain('display: "GLM 5.3"');
    expect(lead).toContain(`launch: ${JSON.stringify(ZAI_LINE)}`);
    // The line the pane ran is the vendor line the seat row now holds, its key word filled with
    // the store's lookup: on the Keychain, the shipped launcher's own word.
    expect(world.did.runs.join('\n')).toContain('ANTHROPIC_AUTH_TOKEN="$(/usr/bin/security find-generic-password -s glm-api-key -w)"');
    expect(world.did.runs.join('\n')).not.toContain('{secret:');
    expect(world.did.runs.join('\n')).not.toContain('claude-opus-5-5');
    expect(queue()).toEqual({});
  });
});

describe('team swap now and --run', () => {
  // A bare Claude Code screen without a native Anthropic family on the banner or status row:
  // represents a non-Anthropic model launch whose model id is not shown on the status line
  // (unread rather than falsely claiming Opus 5.5).
  const CLAUDE_UNREAD_IDLE = CLAUDE_IDLE
    .replace('Opus 5.5 · Acme billing', 'API Usage Billing')
    .replace(' · Opus 5.5 · ', ' · ');

  test('the swapped seat\'s record keeps an absolute start folder', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code, `${forced.err}${forced.out}`).toBe(0);
    const recorded = readState(join(root, '.agents')).sessions.acme?.seats.lead?.start_cwd;
    expect(recorded).toBeDefined();
    expect(recorded!.startsWith('/')).toBe(true);
  });

  test('a recipe copied from a {root} line keeps the word in the file; the pane runs this machine\'s path', async () => {
    place();
    // The entity's projects root on this machine (src/file/root-word.ts), and a donor whose line
    // names it: the run builds the lead's new line from the team as read, the word filled.
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), 'lab:\n  root: /srv/lab/repos\n');
    const path = join(root, '.agents', 'team.yaml');
    writeFileSync(path, readFileSync(path, 'utf8').replace('launch: claude --model deepseek-flash', 'launch: claude --model deepseek-flash --add-dir {root}/docs'));
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code, `${forced.err}${forced.out}`).toBe(0);
    const yaml = readFileSync(path, 'utf8');
    const lead = yaml.slice(yaml.indexOf('name: lead'), yaml.indexOf('name: worker'));
    expect(lead).toContain('launch: "claude --model deepseek-flash --add-dir {root}/docs"');
    expect(yaml).not.toContain('/srv/lab/repos');
    expect(world.did.runs.join('\n')).toContain('--add-dir /srv/lab/repos/docs');
  });

  test('the owner forces a queued swap, and the run carries it out', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code).toBe(0);
    expect(forced.out).toContain('forced by owner');
    expect(forced.out).toContain('swapped: lead in pane-new-1 (read-back unread)');
    // The request is done: the queue holds nothing, and the file declares the recipe.
    expect(queue()).toEqual({});
    const yaml = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    expect(yaml).toContain('model: DeepSeek Flash');
    expect(yaml).toContain('launch: claude --model deepseek-flash');
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('lead: forced now');
    expect(log).toContain('lead: swapped anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0');
  });

  test('a forced swap the seat cannot leave yet stays queued', async () => {
    place();
    setRule('*=!anthropic');
    const world = fakeHerdr({ status: 'working', screen: 'working' });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code).toBe(0);
    expect(forced.out).toContain('stays queued');
    expect(queue().lead!.forced).toMatchObject({ by: 'owner', at: NOW.toISOString() });
  });

  test('a forced run with herdr unreadable exits 1 and leaves the forced record standing', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ unreadable: true });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code).toBe(1);
    expect(forced.err).toContain('herdr cannot be read, so the forced swap cannot run now');
    // The force is written before the run: the record outlives the failed run, still forced,
    // for the watch or a later `--run`. The refusal is a partial effect, not a no-change one.
    expect(queue().lead!.forced).toMatchObject({ by: 'owner', at: NOW.toISOString() });
  });

  test('the owner forces a swap that was not queued by taking the rule recipe', async () => {
    place();
    setRule('*=!anthropic');
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code).toBe(0);
    expect(forced.out).toContain('swapped: lead');
    expect(queue()).toEqual({});
  });

  test('a seat is refused `now`', async () => {
    place();
    setRule('*=!anthropic');
    const lead: Caller = { kind: 'seat', name: 'lead', pane: 'w1:p1', session: 'acme' };
    const result = await swap(['now', 'lead'], lead);
    expect(result.code).toBe(1);
    expect(result.err).toContain("the owner, the entity coordinator, or the team's lead forces a swap");
  });

  test('--run drains the queue at the boundary the seat is at', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('swapped: lead in pane-new-1 (read-back unread)');
    expect(queue()).toEqual({});
  });

  // The file a swap's launch names is the file the command read. A launch that named no file
  // would register the seat's inbox from the registry instead, so a file team's seat would serve
  // whatever team holds its name there — the file's own declarations never reach it.
  test('a swap on a file team registers the seat\'s inbox from the team file', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('swapped: lead');
    expect(world.did.inboxes.map((call) => call[4])).toEqual([join(root, '.agents', 'team.yaml')]);
  });

  // At the boundary, before the deadline could rescue it: herdr reads idle and the screen reads
  // idle, but the projected turn is the authority, so the seat is not free.
  test('--run does not call a seat free while the native proof says a turn runs', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    writePresence('working');
    const world = fakeHerdr();
    const ran = await swap(['--run'], OWNER, {
      sources: world.sources,
      presenceChannelHealthy: () => true,
    });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('lead: stays queued (not due yet)');
    expect(world.did.typed).toEqual([]);
    expect(world.did.closed).toEqual([]);
    expect(queue().lead).toBeDefined();
  });

  // Past its wait, with herdr reading idle and an idle screen: the screen's word is not the
  // authority. The run reads the projected turn itself and leaves the seat alone.
  test('--run past its wait holds a seat the native proof says is working', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    writePresence('working');
    const world = fakeHerdr();
    const later = new Date(NOW.getTime() + 31 * 60_000);
    const ran = await swap(['--run'], OWNER, { sources: world.sources, now: () => later, presenceChannelHealthy: () => true });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('lead: stays queued (past its wait; the native presence proof holds the seat)');
    expect(world.did.typed).toEqual([]);
    expect(world.did.closed).toEqual([]);
    expect(queue().lead).toBeDefined();
  });

  test('--run counts a qualified native idle, with the caller\'s channel proof, as the boundary', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    writePresence('idle');
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const later = new Date(NOW.getTime() + 31 * 60_000);
    const ran = await swap(['--run'], OWNER, {
      sources: world.sources,
      now: () => later,
      presenceChannelHealthy: () => true,
    });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('swapped: lead in pane-new-1 (read-back unread)');
    expect(queue()).toEqual({});
  });

  // The contract makes an unproven channel a hold, never a fallback: no provider means the
  // native idle projection cannot license the stop, even though herdr shows an idle screen.
  test('--run without a channel proof holds even a native idle projection', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    writePresence('idle');
    const world = fakeHerdr();
    const later = new Date(NOW.getTime() + 31 * 60_000);
    const ran = await swap(['--run'], OWNER, { sources: world.sources, now: () => later });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('lead: stays queued (past its wait; the native presence proof holds the seat)');
    expect(queue().lead).toBeDefined();
  });

  test('an automatic broken screen does not bypass the native hold', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    writePresence('working');
    const world = fakeHerdr({ screen: 'provider error' });
    const later = new Date(NOW.getTime() + 31 * 60_000);
    const ran = await swap(['--run'], OWNER, { sources: world.sources, now: () => later, presenceChannelHealthy: () => true });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('lead: stays queued (past its wait; the native presence proof holds the seat)');
    expect(world.did.closed).toEqual([]);
  });

  // The one override is the owner's explicit force for this record: it keeps its own semantics.
  test('an explicit force still runs a seat the native proof holds', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    writePresence('working');
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const forced = await swap(['now', 'lead'], OWNER, { sources: world.sources });
    expect(forced.code).toBe(0);
    expect(forced.out).toContain('swapped: lead in pane-new-1');
    expect(queue()).toEqual({});
  });

  test('--run with nothing queued is no work', async () => {
    place();
    const world = fakeHerdr();
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(0);
    expect(ran.out).toBe('');
  });

  test('--run is the owner\'s or a lead\'s: a plain seat is refused', async () => {
    place();
    setRule('*=!anthropic');
    const worker: Caller = { kind: 'seat', name: 'worker', pane: 'w1:p2', session: 'acme' };
    const world = fakeHerdr();
    const ran = await swap(['--run'], worker, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('the owner, the entity coordinator, the orchestrator or the operator');
  });

  test('--run refuses when herdr cannot be read', async () => {
    place();
    const world = fakeHerdr({ unreadable: true });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('herdr cannot be read');
  });

  test('--run under --json matches the published schema', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const ran = await swap(['--run', '--json'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(0);
    const doc = assertMatchesOutputSchema<{ status: string; results: Array<{ seat: string; result: string }> }>(
      ran.out,
      SWAP_OUTPUT_SCHEMA,
    );
    expect(doc.status).toBe('ran');
    expect(doc.results).toEqual([expect.objectContaining({ seat: 'lead', result: 'swapped' })]);
  });

  test('--run takes no subcommand and no seat', async () => {
    place();
    const result = await swap(['--run', 'lead']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--run takes no subcommand and no seat');
  });

  // The registry's own record of the seat's last conversation, planted the way a launch writes
  // it: a swap that finds an id on an unchanged CLI resumes it rather than handing over.

  test('a recorded session on an unchanged CLI is resumed, not handed over', async () => {
    place();
    setRule('*=!anthropic');
    plantSession();
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(0);
    expect(world.did.runs.join('\n')).toContain('claude --model deepseek-flash --resume ses_0123456789ab');
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('lead: resuming session ses_0123456789ab on the new declaration');
    expect(log).toContain('lead: swapped anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0 (resumed session ses_0123456789ab)');
    // No handover was asked: a resumed conversation already holds its own context.
    expect(world.did.typed.join('\n')).not.toContain('write a handover');
  });

  test('an effort change followed by a swap renders the new model signature in the delivery file', async () => {
    place();
    setRule('*=!anthropic');
    const configIo = testIo(root, OWNER);
    expect(await runConfig(['set', 'seats.helper.effort=medium', 'seats.luna.effort=low'], configIo, { home, now: () => NOW }), configIo.err).toBe(0);
    plantSession('helper', 'ses_codex');
    await swap(['queue', 'helper', '--to', 'codex:gpt luna']);
    const world = fakeHerdr({ seat: 'helper', argv0: 'codex', oldScreen: CODEX_IDLE, newScreen: CODEX_LUNA_IDLE, doctorVersion: '0.161.0' });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    const rules = readFileSync(rulesFilePath('acme', root, home, 'helper')!, 'utf8');
    expect(rules).toContain('Agent: GPT Luna 6 · reviewer');
    expect(rules).toContain('**Agent:** GPT Luna 6 · reviewer');
    expect(rules).toContain('Co-authored-by: Codex <noreply@openai.com>');
    expect(rules).not.toContain('Agent: GPT Sol 5.0 · reviewer');
  });

  test('a recorded Codex session on an unchanged CLI resumes with the resume subcommand', async () => {
    place();
    setRule('*=!anthropic');
    plantSession('helper', 'ses_codex');
    await swap(['queue', 'helper', '--to', 'codex:gpt luna']);
    const world = fakeHerdr({
      seat: 'helper',
      argv0: 'codex',
      oldScreen: CODEX_IDLE,
      newScreen: CODEX_LUNA_IDLE,
      doctorVersion: '0.161.0',
    });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    expect(world.did.runs.join('\n')).toContain('codex -m gpt-6-luna resume ses_codex');
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('helper: resuming session ses_codex on the new declaration');
    expect(log).toContain('resumed session ses_codex');
    expect(world.did.typed.join('\n')).not.toContain('write a handover');
    // The old Codex was stopped by its signal: no exit text was typed under its slash popup.
    expect(world.did.typed).not.toContain('/exit');
    expect(world.did.signals).toEqual(['11:SIGTERM']);
  });

  test('a recorded Grok session on an unchanged CLI resumes with -r <id>', async () => {
    place();
    const own = join(dirname(root), 'own-grok');
    mkdirSync(own, { recursive: true });
    const file = join(root, '.agents', 'team.yaml');
    const lobby = join(home, '.config', 'team', 'lobbies', 'lab');
    writeFileSync(file, readFileSync(file, 'utf8')
      .replace(/trust:\n(?:  - .*\n)+/, `trust:\n  - ${lobby}\n  - ${root}\n  - ${own}\n`)
      .replace('    launch: grok\n', '    launch: grok\n    cwd: ../own-grok\n'));
    setRule('*=!anthropic');
    plantSession('grok', GROK_SESSION);
    await swap(['queue', 'grok', '--to', 'grok:grok fast']);
    const world = fakeHerdr({
      seat: 'grok',
      argv0: 'grok',
      oldScreen: GROK_IDLE,
      newScreen: GROK_FAST_IDLE,
      doctorVersion: '1.0.52',
    });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    expect(world.did.runs.join('\n')).toContain(`grok --model grok-4.7-build-fast -r ${GROK_SESSION}`);
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain(`grok: resuming session ${GROK_SESSION} on the new declaration`);
    expect(log).toContain(`resumed session ${GROK_SESSION}`);
    expect(world.did.typed.join('\n')).not.toContain('write a handover');
    expect(world.did.typed).not.toContain('/exit');
    expect(world.did.signals).toEqual(['11:SIGTERM']);
  });

  test('a swap to another CLI queues the target recipe and names the handover file', async () => {
    place();
    setRule('*=!anthropic');
    const queued = await swap(['queue', 'lead', '--to', 'codex:gpt sol']);
    expect(queued.code).toBe(0);
    // The record is what the queue keeps: the seat's words, the target recipe the launch will
    // read, and the handover file named now, so a run retried later offers the same path.
    const stamp = NOW.toISOString().replace(/[:.]/g, '-');
    expect(queue().lead).toMatchObject({
      from: { cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', display: 'Claude Opus 5.5' },
      to: {
        cli: 'codex',
        vendor: 'openai',
        model: 'GPT Sol',
        version: '5.0',
        display: 'GPT Sol 5.0',
        launch: 'codex --model gpt-sol',
      },
      reason: 'model-rule',
      rule: '*=!anthropic',
      handover: join(root, '.agents', 'handovers', `lead-${stamp}.md`),
    });
  });

  test('the run writes the recipe into the seat and leaves the other seats alone', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(0);
    const yaml = readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
    const lead = yaml.slice(yaml.indexOf('name: lead'), yaml.indexOf('name: worker'));
    expect(lead).toContain('cli: claude-code');
    expect(lead).toContain('vendor: deepseek');
    expect(lead).toContain('model: "DeepSeek Flash"');
    expect(lead).toContain('version: "4.0"');
    expect(lead).toContain('display: "DeepSeek Flash 4.0"');
    expect(lead).toContain('launch: "claude --model deepseek-flash"');
    const helper = yaml.slice(yaml.indexOf('name: helper'));
    expect(helper).toContain('vendor: openai');
    expect(helper).toContain('launch: codex --model gpt-sol');
    expect(helper).not.toContain('deepseek');
  });

  test('a screen that shows another model is a read-back mismatch; nothing says it swapped and the record stands', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    // The wrapper's banner names a model id the file's launch line does not: the swap ran, and
    // the read-back says it did not land on the declared model.
    const world = fakeHerdr({ newScreen: CLAUDE_UNREAD_IDLE.replace('API Usage Billing', 'deepseek-v4 · API Usage Billing') });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('read-back: mismatch');
    expect(ran.err).toContain('the file declares deepseek-flash, the screen shows deepseek-v4; the swap failed');
    // A failed swap is not done: the record stands, and no log line says it swapped.
    expect(queue().lead).toBeDefined();
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('read-back: mismatch');
    expect(log).not.toContain('lead: swapped ');
  });

  test('a seat at a rate limit or provider error swaps at once, closed without typing', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const world = fakeHerdr({ screen: 'provider error', newScreen: CLAUDE_UNREAD_IDLE });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('lead: at a rate limit or provider error; the swap runs at once');
    // The pane cannot answer, so no handover is asked and no exit text is typed into it.
    expect(log).toContain('lead: no handover is asked; the screen is at a rate limit or provider error');
    expect(world.did.typed.join('\n')).not.toContain('write a handover');
    expect(world.did.typed).not.toContain('/exit');
    // The workspace was closed without typing, and the request is done.
    expect(world.did.closed).toContain('ws-old');
    expect(log).toContain('lead: swapped ');
    expect(queue()).toEqual({});
  });

  test('unsent text is never a boundary and never the past-deadline pause', async () => {
    for (const late of [false, true]) {
      place();
      setRule('*=!anthropic');
      await swap(['queue', 'lead']);
      const world = fakeHerdr({ screen: 'unsent' });
      // `late` reads the queue an hour past a deadline that was NOW + 30 minutes.
      const at = late ? new Date(NOW.getTime() + 3_600_000) : NOW;
      const ran = await swap(['--run'], OWNER, { sources: world.sources, now: () => at });
      expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
      // Past the deadline the pause is the draft nobody sent, not a clock that has not run out.
      expect(ran.out).toContain(
        late
          ? 'lead: stays queued (past its wait; the input box holds unsent text)'
          : 'lead: stays queued (not due yet)',
      );
      // No attempt was made: nothing was typed, and no boundary line was logged.
      expect(world.did.typed).toEqual([]);
      const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
      expect(log).not.toContain('at its boundary');
      expect(log).not.toContain('the wait ran out');
      expect(queue().lead).toBeDefined();
    }
  });

  test('no pane messaging, a handover a previous attempt wrote is the one the launch reads', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead', '--to', 'codex:gpt luna']);
    const named = queue().lead!.handover!;
    // The file a previous attempt's conversation wrote: nothing is typed to ask for another.
    mkdirSync(dirname(named), { recursive: true });
    writeFileSync(named, '# handover\n\nwhat is left\n');
    const world = fakeHerdr({ newScreen: CODEX_LUNA_IDLE, doctorVersion: '0.161.0' });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain(`lead: using the handover already at ${named}`);
    expect(log).toContain(`handover passed from ${named}`);
    expect(world.did.typed.join('\n')).not.toContain('write a handover');
    expect(queue()).toEqual({});
  });

  // Context reset R2: a checkpoint ask standing for the seat never overrides the handover the
  // queued swap itself named — the swap's own path is the one used and passed on, and the
  // standing checkpoint is left for a restart to read.
  test('a queued swap\'s own handover keeps precedence over a standing checkpoint', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead', '--to', 'codex:gpt luna']);
    const named = queue().lead!.handover!;
    mkdirSync(dirname(named), { recursive: true });
    writeFileSync(named, '# handover\n\nwhat is left\n');
    // The checkpoint a boundary asked for in this session, its file there to tempt the read.
    const checkpoint = askCheckpoint(join(root, '.agents'), 'lead', 'acme', 'the owner', new Date(NOW.getTime() + 60_000));
    mkdirSync(dirname(checkpoint.path), { recursive: true });
    writeFileSync(checkpoint.path, '# checkpoint handover\n\nwhat the checkpoint holds\n');
    const world = fakeHerdr({ newScreen: CODEX_LUNA_IDLE, doctorVersion: '0.161.0' });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain(`lead: using the handover already at ${named}`);
    expect(log).not.toContain(`lead: using the handover already at ${checkpoint.path}`);
    expect(log).toContain(`handover passed from ${named}`);
    expect(queue()).toEqual({});
  });

  test('no pane messaging, a handover nothing wrote is not asked for; the launch goes on without one', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead', '--to', 'codex:gpt luna']);
    const named = queue().lead!.handover!;
    const world = fakeHerdr({ newScreen: CODEX_LUNA_IDLE, doctorVersion: '0.161.0' });
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    const log = readFileSync(join(root, '.agents', 'team.log'), 'utf8');
    expect(log).toContain('lead: the handover request was not typed; the launch goes on');
    expect(log).not.toContain(`lead: using the handover already at ${named}`);
    expect(log).toContain('fresh conversation; no handover was written');
    expect(world.did.typed.join('\n')).not.toContain('write a handover');
    expect(queue()).toEqual({});
  });

  test('cancel removes the record and refused a second cancel', async () => {
    place();
    setRule('*=!anthropic');
    await swap(['queue', 'lead']);
    const cancelled = await swap(['cancel', 'lead']);
    expect(cancelled.code).toBe(0);
    expect(cancelled.out).toContain('swap cancelled: lead');
    expect(queue()).toEqual({});
    const again = await swap(['cancel', 'lead']);
    expect(again.code).toBe(1);
    expect(again.err).toContain('waits on no swap');
  });
});

test('a queued row the team file would refuse is refused before the record is written', () => {
  const bad = {
    cli: 'claude-code', vendor: 'moonshot', model: 'Kimi K2.5', version: '2.5',
    display: 'Kimi K2.5', launch: 'claude --model kimi-k2.5',
  };
  expect(queuedRowProblem(TEAM, 'lead', bad)).toContain('display must contain the version "2.5" as a token of its own');
  expect(queuedRowProblem(TEAM, 'lead', { ...bad, display: 'Kimi K2.5 2.5' })).toBeNull();
  // The same helper proves the quoting fix end to end: a double-quoted row rewritten with a
  // vendor command carrying `"` and `$` is valid where it used to end its string early.
  const quoted = TEAM.replace('launch: claude --model claude-opus-5-5', 'launch: "claude --model claude-opus-5-5"');
  expect(queuedRowProblem(quoted, 'lead', { ...bad, display: 'Kimi K2.5 2.5', launch: 'claude -a "$USER" --model kimi-k2.5' })).toBeNull();
});

// The sign-in follows the declaration the seat launches on, never the one it is leaving. Every
// store here is a fake that answers by name: no scene reads a value or holds a real token.
describe.skipIf(managedClaudeSettings() !== null)('a swap decides the Claude sign-in on the new declaration', () => {
  const TOKEN_WORD = `${CLAUDE_TOKEN_ENTRY}="$(fake-store-lookup ${CLAUDE_TOKEN_ENTRY})"`;
  const HAIKU_IDLE = CLAUDE_IDLE.replaceAll('Opus 5.5', 'Haiku 4.5');
  const tokenStore: SecretStore = {
    read: async () => { throw new Error('a launch never reads a value'); },
    lookupCommand: (name) => ({ ok: true, command: `fake-store-lookup ${typeof name === 'string' ? name : name.secret}` }),
    holds: (name) => (typeof name === 'string' ? name : name.secret) === CLAUDE_TOKEN_ENTRY,
  };
  const storeAuth = (): void => {
    const wrote = writePolicySet(home, { level: 'entity', target: 'lab', name: 'claude-auth', value: 'store' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);
  };
  const withStore = (world: FakeHerdr): FakeHerdr => {
    world.sources.upLaunch.secretStore = tokenStore;
    return world;
  };
  const settingsOf = (seat: string): string => cliHookSettingsPath(join(root, '.agents'), 'acme', seat)!;
  const codexPane = { argv0: 'codex', oldScreen: CODEX_IDLE };

  test('Codex to Claude on the shipped launcher: the route is in the file and the token on the line', async () => {
    place();
    storeAuth();
    const world = withStore(fakeHerdr({ seat: 'helper', ...codexPane, newScreen: HAIKU_IDLE }));
    const ran = await swap(['helper', 'claude-code', '--model', 'Claude Haiku', '--version', '4.5', '--plain-launch'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    expect(routedSettingsFile(settingsOf('helper'))).toBe(true);
    expect(world.did.runs.join('\n')).toContain(TOKEN_WORD);
  });

  test('Codex to Claude on a plain line from the queue: the plan reads the new vendor', async () => {
    place();
    storeAuth();
    setRule('*=!openai');
    const queued = await swap(['queue', 'helper', '--to', 'claude-code:claude opus']);
    expect(queued.code, queued.err).toBe(0);
    const world = withStore(fakeHerdr({ seat: 'helper', ...codexPane }));
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    expect(routedSettingsFile(settingsOf('helper'))).toBe(true);
    expect(world.did.runs.join('\n')).toContain(TOKEN_WORD);
  });

  test('Claude to Codex: no token on the line, and the old file no longer holds the route', async () => {
    place();
    storeAuth();
    const path = settingsOf('lead');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({ env: claudeRouteEnv(), hooks: {} })}\n`, { mode: 0o600 });
    expect(routedSettingsFile(path)).toBe(true);
    const world = withStore(fakeHerdr({ newScreen: CODEX_IDLE, doctorVersion: '0.161.0' }));
    const ran = await swap(['lead', 'codex', '--model', 'GPT Sol', '--version', '5.0'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    const line = world.did.runs.join('\n');
    expect(line).toContain('codex');
    expect(line).not.toContain(CLAUDE_TOKEN_ENTRY);
    expect(line).not.toContain('ANTHROPIC_BASE_URL');
    expect(existsSync(path)).toBe(true);
    expect(routedSettingsFile(path)).toBe(false);
    expect((JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>).hooks).toEqual({});
  });

  test('Claude on Anthropic to Claude Code on another vendor: neither route nor token', async () => {
    place();
    storeAuth();
    setRule('*=!anthropic');
    const queued = await swap(['queue', 'lead', '--to', 'claude-code:deepseek flash']);
    expect(queued.code, queued.err).toBe(0);
    const deepseekIdle = CLAUDE_IDLE
      .replace('Opus 5.5 · Acme billing', 'deepseek-flash · API Usage Billing')
      .replace(' · Opus 5.5 · ', ' · ');
    const world = withStore(fakeHerdr({ newScreen: deepseekIdle }));
    const ran = await swap(['--run'], OWNER, { sources: world.sources });
    expect(ran.code, `${ran.err}${ran.out}`).toBe(0);
    expect(world.did.runs.join('\n')).toContain('claude --model deepseek-flash');
    expect(world.did.runs.join('\n')).not.toContain(CLAUDE_TOKEN_ENTRY);
    expect(routedSettingsFile(settingsOf('lead'))).toBe(false);
  });

  test('a restart of a seat a record edit put back on Codex takes the route out of its old file', async () => {
    place();
    storeAuth();
    const path = settingsOf('helper');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ env: { ...claudeRouteEnv(), KEPT_WORD: 'stays' }, hooks: {} })}\n`, { mode: 0o600 });
    const world = withStore(fakeHerdr({ seat: 'helper', ...codexPane, newScreen: CODEX_IDLE, doctorVersion: '0.161.0' }));
    const io = testIo(root, OWNER);
    const code = await runRestart(['helper'], io, world.sources);
    expect(code, `${io.err}${io.out}`).toBe(0);
    expect(routedSettingsFile(path)).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ env: { KEPT_WORD: 'stays' }, hooks: {} });
    expect(world.did.runs.join('\n')).not.toContain(CLAUDE_TOKEN_ENTRY);
  });

  test('a plain restart with no swap keeps the route and the token', async () => {
    place();
    storeAuth();
    const world = withStore(fakeHerdr());
    const io = testIo(root, OWNER);
    const code = await runRestart(['lead'], io, world.sources);
    expect(code, `${io.err}${io.out}`).toBe(0);
    expect(routedSettingsFile(settingsOf('lead'))).toBe(true);
    expect(world.did.runs.join('\n')).toContain(TOKEN_WORD);
  });
});

describe.skipIf(managedClaudeSettings() !== null)('a swap whose launch does not complete leaves the seat as it was', () => {
  const TRUST = readFileSync(new URL('./fixtures/claude-code/2.1.302/trust.txt', import.meta.url), 'utf8');
  const SIGN_IN = 'Session expired. Please sign in to authenticate your account.\n';
  const HAIKU_IDLE = CLAUDE_IDLE.replaceAll('Opus 5.5', 'Haiku 4.5');
  const toClaude = ['helper', 'claude-code', '--model', 'Claude Haiku', '--version', '4.5', '--plain-launch'];
  const codexPane = { seat: 'helper', argv0: 'codex', oldScreen: CODEX_IDLE, closeProofs: true };
  const teamText = () => readFileSync(join(root, '.agents', 'team.yaml'), 'utf8');
  const settingsOf = (seat: string): string => cliHookSettingsPath(join(root, '.agents'), 'acme', seat)!;
  const tokenStore: SecretStore = {
    read: async () => { throw new Error('a launch never reads a value'); },
    lookupCommand: (name) => ({ ok: true, command: `fake-store-lookup ${typeof name === 'string' ? name : name.secret}` }),
    holds: (name) => (typeof name === 'string' ? name : name.secret) === CLAUDE_TOKEN_ENTRY,
  };
  const storeAuth = (): void => {
    const wrote = writePolicySet(home, { level: 'entity', target: 'lab', name: 'claude-auth', value: 'store' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);
  };
  const withStore = (world: FakeHerdr): FakeHerdr => {
    world.sources.upLaunch.secretStore = tokenStore;
    world.sources.doctor.version = (binary: string) => (binary === 'codex' ? '0.161.0' : '2.1.288');
    return world;
  };

  /** The new pane's own readings, as the close's guard takes them. */
  const stopped = (world: FakeHerdr, at: Partial<StopIo>): void => {
    const io = world.sources.launch!.stopIo!;
    world.sources.launch!.stopIo = (session, pane, seat) => (pane === 'pane-new-1' ? { ...io(session, pane, seat), ...at } : io(session, pane, seat));
  };

  test('a trust stop: the seat is back on Codex, the dialog is named and no key went to it', async () => {
    place();
    storeAuth();
    const before = teamText();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [TRUST, CODEX_IDLE] }));
    const ran = await swap(toClaude, OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('folder trust for <workspace>');
    const lobby = join(home, '.config', 'team', 'lobbies', 'lab', 'helper');
    expect(ran.err).toContain(`in ${lobby}.`);
    expect(ran.err).toContain("Review the folder under the team's trust rule");
    expect(ran.err).toContain('Nothing was typed into it.');
    expect(ran.err).toContain('Its declaration and launch settings are back as they were.');
    expect(ran.err).toContain('runs again in pane-new-2');
    expect(teamText()).toBe(before);
    expect(existsSync(settingsOf('helper'))).toBe(false);
    // The dialog's pane got no key and no text, and was closed; the old CLI runs in a new one.
    expect(world.did.enters).not.toContain('pane-new-1');
    expect(world.did.closed).toContain('ws-new-1');
    expect(world.did.runs).toHaveLength(2);
    expect(world.did.runs[0]).toContain('claude');
    expect(world.did.runs[1]).toContain('codex');
    expect(world.did.runs[1]).not.toContain(CLAUDE_TOKEN_ENTRY);
    const held = readState(join(root, '.agents')).sessions.acme?.seats.helper;
    expect(held?.pane).toBe('pane-new-2');
    expect(held?.waiting).toBeUndefined();
    expect(held?.cli).toBe('codex');
  });

  test('the old CLI goes back to its recorded conversation', async () => {
    place();
    plantSession('helper', 'ses_codex');
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [TRUST, CODEX_IDLE] }));
    const ran = await swap(toClaude, OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('its recorded conversation asked for');
    expect(world.did.runs[0]).not.toContain('ses_codex');
    expect(world.did.runs[1]).toContain('resume ses_codex');
  });

  test('a sign-in stop names the sign-in screen and its command', async () => {
    place();
    const before = teamText();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: ['Sign in to continue\n', CODEX_IDLE] }));
    let calls = 0;
    // No shipped profile reads a sign-in screen yet, so the stop the launch records is written here.
    const presetRestart: NonNullable<SwapCommandOptions['presetRestart']> = async (input) => {
      calls += 1;
      if (calls > 1) return runPerform(input);
      expect(input.declare?.().ok).toBe(true);
      const made = world.sources.upLaunch.createWorkspace('acme', root, 'helper') as { pane: string; workspace: string };
      world.sources.upLaunch.paneRun('acme', made.pane, 'claude');
      updateState(join(root, '.agents'), (state) => {
        (state.sessions.acme ??= { seats: {}, worktrees: {} }).seats.helper = {
          stage: 'launched', pane: made.pane, workspace: made.workspace, launched: { shell: 100, cli: [101] },
          waiting: { state: 'waiting-owner', classification: 'login' },
        };
      });
      return { kind: 'not-ready', message: 'helper did not reach a ready prompt', folder: root };
    };
    const ran = await swap(toClaude, OWNER, { sources: world.sources, presetRestart });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain(`Claude Code's sign-in screen in ${root}.`);
    expect(ran.err).toContain('`claude auth login`');
    // No reading of this build recognises that frame: its workspace is left open, and said.
    expect(ran.err).toContain('The pane it left is still open and no key was pressed');
    expect(ran.err).toContain('was not relaunched while that pane stands');
    expect(teamText()).toBe(before);
    expect(world.did.enters).not.toContain('pane-new-1');
    expect(world.did.closed).not.toContain('ws-new-1');
  });

  for (const [name, change] of [
    ['a sibling pane', (w: FakeHerdr) => { stopped(w, { panesOf: () => ['pane-new-1', 'pane-mine'] }); }],
    ['a process that is not its launch\'s', (w: FakeHerdr) => { stopped(w, { processes: () => ({ shell: 100, foreground: [777] }) }); }],
    ['a dialog answered since', (w: FakeHerdr) => { stopped(w, { shellText: () => claudeBox('my words') }); }],
    ['a host that calls it working', (w: FakeHerdr) => {
      const listed = w.sources.agents;
      w.sources.agents = (at) => (listed(at) ?? []).map((one) => (one.pane === 'pane-new-1' ? { ...one, status: 'working' } : one));
    }],
  ] as const) {
    test(`a failed new launch with ${name} is left open, said, and nothing else is launched`, async () => {
      place();
      const before = teamText();
      const world = withStore(fakeHerdr({ ...codexPane, newScreens: [TRUST, CODEX_IDLE] }));
      change(world);
      const ran = await swap(toClaude, OWNER, { sources: world.sources });
      expect(ran.code).toBe(1);
      expect(ran.err).toContain('The pane it left is still open and no key was pressed');
      expect(world.did.closed).not.toContain('ws-new-1');
      expect(world.did.runs).toHaveLength(1);
      expect(teamText()).toBe(before);
    });
  }

  for (const [name, text, closes] of [['an empty prompt', '~/acme\n❯ ', true], ['text at its prompt', '~/acme\n❯ git status', false]] as const) {
    test(`a launch line that did not run, its shell at ${name}, is ${closes ? 'closed' : 'left open'}`, async () => {
      place();
      const world = withStore(fakeHerdr({ ...codexPane, newScreens: [HAIKU_IDLE, CODEX_IDLE], runRefused: [1] }));
      stopped(world, { shellText: () => text });
      const ran = await swap(toClaude, OWNER, { sources: world.sources });
      expect(ran.code).toBe(1);
      expect(world.did.closed.includes('ws-new-1')).toBe(closes);
    });
  }

  for (const [name, launched] of [
    ['no recorded process', undefined],
    ['the record of the CLI it replaced', { shell: 100, cli: [101] }],
  ] as const) {
    test(`a failed launch with ${name}: a CLI now in front of its pane gets no signal, and its workspace stays open, named`, async () => {
      place();
      const world = withStore(fakeHerdr({ ...codexPane, newScreens: [HAIKU_IDLE] }));
      const before = launched === undefined ? undefined : { shell: launched.shell, cli: [...launched.cli] };
      if (before !== undefined) {
        updateState(join(root, '.agents'), (state) => {
          (state.sessions.acme ??= { seats: {}, worktrees: {} }).seats.helper = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old', launched: before };
        });
      }
      const presetRestart: NonNullable<SwapCommandOptions['presetRestart']> = async (input) => {
        expect(input.declare?.().ok).toBe(true);
        const made = world.sources.upLaunch.createWorkspace('acme', root, 'helper') as { pane: string; workspace: string };
        // The host took no line; somebody then started the same CLI there, idle at an empty box.
        world.sources.upLaunch.paneRun('acme', made.pane, 'claude');
        updateState(join(root, '.agents'), (state) => {
          (state.sessions.acme ??= { seats: {}, worktrees: {} }).seats.helper = { stage: 'launched', pane: made.pane, workspace: made.workspace, pane_shell: 100, ...(before === undefined ? {} : { launched: before }) };
        });
        return { kind: 'not-ready', message: 'helper did not reach a ready prompt' };
      };
      const ran = await swap(toClaude, OWNER, { sources: world.sources, presetRestart });
      expect(ran.code).toBe(1);
      expect(world.did.signals).toEqual([]);
      expect(world.did.closed).toEqual([]);
      expect(ran.err).toContain('The pane it left is still open and no key was pressed');
      expect(ran.err).toContain('ws-new-1');
    });
  }

  test('a sibling seat in the workspace: the failed launch\'s idle CLI at its empty box gets no signal, and nothing closes', async () => {
    for (const panes of [['pane-new-1', 'pane-sibling'], ['pane-sibling'], [], null]) {
      place();
      const world = withStore(fakeHerdr({ ...codexPane, newScreens: [HAIKU_IDLE] }));
      const presetRestart: NonNullable<SwapCommandOptions['presetRestart']> = async (input) => {
        expect(input.declare?.().ok).toBe(true);
        const made = world.sources.upLaunch.createWorkspace('acme', root, 'helper') as { pane: string; workspace: string };
        world.sources.upLaunch.paneRun('acme', made.pane, 'claude');
        updateState(join(root, '.agents'), (state) => {
          (state.sessions.acme ??= { seats: {}, worktrees: {} }).seats.helper = { stage: 'launched', pane: made.pane, workspace: made.workspace, launched: { shell: 100, cli: [101] } };
        });
        return { kind: 'not-ready', message: 'helper did not reach a ready prompt' };
      };
      // The sibling is there before and after the signal would go; the close alone never saw it.
      let reads = 0;
      stopped(world, { panesOf: () => { reads += 1; return panes; } });
      const ran = await swap(toClaude, OWNER, { sources: world.sources, presetRestart });
      expect(ran.code).toBe(1);
      expect(reads).toBeGreaterThan(0);
      expect(world.did.signals).toEqual([]);
      expect(world.did.closed).toEqual([]);
      expect(ran.err).toContain('The pane it left is still open and no key was pressed');
    }
  });

  test('a reused old workspace is never closed by the rollback', async () => {
    place();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [CODEX_IDLE] }));
    updateState(join(root, '.agents'), (state) => {
      (state.sessions.acme ??= { seats: {}, worktrees: {} }).seats.helper = { stage: 'ready', pane: 'pane-old', workspace: 'ws-old' };
    });
    let calls = 0;
    const presetRestart: NonNullable<SwapCommandOptions['presetRestart']> = async (input) => {
      calls += 1;
      if (calls > 1) return { kind: 'not-ready', message: 'not asked' };
      expect(input.declare?.().ok).toBe(true);
      updateState(join(root, '.agents'), (state) => { state.sessions.acme!.seats.helper = { stage: 'launched', pane: 'pane-old', workspace: 'ws-old' }; });
      // The line was never typed: the pane is the seat's own, back at its empty shell.
      world.sources.launch!.pressEnter('acme', 'pane-old');
      return { kind: 'not-ready', message: 'helper did not reach a ready prompt' };
    };
    const ran = await swap(toClaude, OWNER, { sources: world.sources, presetRestart });
    expect(ran.code).toBe(1);
    expect(world.did.closed).toEqual([]);
    expect(ran.err).toContain('ws-old is left open');
  });

  test('a real signed-out prompt that herdr calls idle: the swap rolls back and nothing is typed', async () => {
    place();
    storeAuth();
    const before = teamText();
    const signedOut = readFileSync(new URL('./fixtures/claude-code/2.1.331/not-logged-in.txt', import.meta.url), 'utf8');
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [signedOut, CODEX_IDLE] }));
    const ran = await swap(toClaude, OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain("it stopped at Claude Code's sign-in screen in ");
    expect(ran.err).toContain('`claude auth login`');
    expect(ran.err).toContain('runs again');
    expect(teamText()).toBe(before);
    expect(world.did.enters).not.toContain('pane-new-1');
    expect(world.did.closed).toContain('ws-new-1');
  });

  test('a launch line that does not run: the declaration comes back and the old CLI starts', async () => {
    place();
    const before = teamText();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [HAIKU_IDLE, CODEX_IDLE], runRefused: [1] }));
    const ran = await swap(toClaude, OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('did not complete');
    expect(ran.err).toContain('Its declaration and launch settings are back as they were.');
    expect(teamText()).toBe(before);
    expect(world.did.runs.at(-1)).toContain('codex');
  });

  test('a run that throws after the record is written still puts the declaration back', async () => {
    place();
    const before = teamText();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [CODEX_IDLE] }));
    let calls = 0;
    const presetRestart: NonNullable<SwapCommandOptions['presetRestart']> = async (input) => {
      calls += 1;
      if (calls > 1) return runPerform(input);
      expect(input.declare?.().ok).toBe(true);
      expect(teamText()).not.toBe(before);
      throw new Error('killed between the record and the launch');
    };
    const ran = await swap(toClaude, OWNER, { sources: world.sources, presetRestart });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('killed between the record and the launch');
    expect(ran.err).toContain('Its declaration and launch settings are back as they were.');
    expect(teamText()).toBe(before);
  });

  test('an old CLI that cannot start again is said, with the declaration still back', async () => {
    place();
    const before = teamText();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [TRUST, CODEX_IDLE], runRefused: [2] }));
    const ran = await swap(toClaude, OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain('could not be relaunched');
    expect(ran.err).toContain('so the seat is stopped');
    expect(ran.err).toContain('`team up` starts it');
    expect(ran.err).not.toContain('runs again');
    expect(teamText()).toBe(before);
  });

  test('a seat that held the route gets its exact settings file back', async () => {
    place();
    storeAuth();
    const path = settingsOf('lead');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const held = `${JSON.stringify({ env: claudeRouteEnv(), hooks: { kept: true } })}\n`;
    writeFileSync(path, held, { mode: 0o600 });
    const before = teamText();
    const world = withStore(fakeHerdr({ closeProofs: true, newScreens: [TRUST, CLAUDE_IDLE], doctorVersion: '0.161.0' }));
    // The swap is refused at the dialog of the CLI it moves to; a Claude seat keeps its route.
    const ran = await swap(['lead', 'claude-code', '--model', 'Claude Haiku', '--version', '4.5', '--plain-launch'], OWNER, { sources: world.sources });
    expect(ran.code).toBe(1);
    expect(teamText()).toBe(before);
    expect(world.did.runs.at(-1)).toContain('claude');
    expect(routedSettingsFile(path)).toBe(true);
  });

  test('the queued form: the record is halted, no pass repeats it, and `now` runs it again', async () => {
    place();
    storeAuth();
    setRule('*=!openai');
    expect((await swap(['queue', 'helper', '--to', 'claude-code:claude opus'])).code).toBe(0);
    // The rule no longer refuses the old model, so the old CLI may start again.
    setRule('*=!xai');
    const before = teamText();
    const world = withStore(fakeHerdr({ ...codexPane, newScreens: [TRUST, CODEX_IDLE, TRUST, CODEX_IDLE] }));
    const first = await swap(['--run'], OWNER, { sources: world.sources });
    expect(first.code).toBe(1);
    expect(first.err).toContain('folder trust for <workspace>');
    expect(first.err).toContain('`team swap now helper`');
    expect(teamText()).toBe(before);
    expect(queue().helper?.halted?.why).toContain('folder trust for <workspace>');
    expect(queue().helper?.forced).toBeUndefined();
    const launches = world.did.runs.length;
    const second = await swap(['--run'], OWNER, { sources: world.sources });
    expect(second.code).toBe(0);
    expect(second.out).toContain('halted');
    expect(world.did.runs).toHaveLength(launches);
    expect(first.err).toContain('runs again in pane-new-2');
    // The owner's force takes the mark off and goes for the seat again; this scene's pane does
    // not act out the typed exit, so the retry stops there and the record stands, unmarked.
    const forced = await swap(['now', 'helper'], OWNER, { sources: world.sources });
    expect(forced.out).toContain('swap forced');
    expect(forced.out).toContain('could not be stopped');
    expect(queue().helper?.halted).toBeUndefined();
  });
});
