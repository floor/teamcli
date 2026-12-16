// `team add <name> --like <seat>` without `--temporary` writes one declared entry that copies the
// source and starts it. These scenes pin what the entry is and what it is not: the copy carries
// the source's fields and no comments, the file's other entries, notes and blank lines stay where
// they were, the approval record keeps its bytes, and the written file is doctor-clean. A name the
// file already declares — including one a counted entry expands to — is refused before any write,
// and so are the flag combinations the copy does not accept. A delegate's copy is admitted only
// when the record holds the source hash for hash, and the edit it writes is the copy the live text
// makes. A launch that fails after the write leaves the entry declared, and the declared seat can
// be started again by name.
import { ownerSeatPinFile } from '../src/client/owner-pin-path.ts';
import { writeDevelopmentMode } from '../src/development_mode.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf, recordNamedSeatDigestsOf } from '../src/approve/approval.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { registerOwnerSeat, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import { runAdd, USAGE, type AddSources } from '../src/commands/add.ts';
import { runDoctor, type DoctorSources } from '../src/commands/doctor.ts';
import type { Launch } from '../src/commands/up.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { copySeat, seatIsStopped, takeOut } from '../src/file/lines.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { readTeamText, writeTeamText } from '../src/file/team-text.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { verifyLaunchLobby } from '../src/lobby/launch-gate.ts';
import { shippedStartupReads } from '../src/profiles/index.ts';
import { getTeam, teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { hasRunningLocalTeam } from '../src/remote-main/route.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { approvalStanding, storePath, writeApproval } from '../src/store/store.ts';
import { CLAUDE_IDLE, gitEnv, testIo, recordRenames } from './helpers.ts';

const NOW = new Date('2026-10-19T06:10:00Z');
const owner = { kind: 'owner' } as const;
const IDLE = CLAUDE_IDLE;
const DELEGATE_REFUSAL = 'team add: the approved delegate adds only a same-copy seat: the live file\'s own stanza, hash for hash; a missing, stopped or changed seat is the owner\'s\n';

let base: string;
let project: string;
let home: string;

function teamText(): string {
  const trustPath = project.startsWith(home) ? project.replace(home, '~') : project;
  return `format: 1
# the team file this suite edits
project: acme
coordinator: lead
operator: lead
session: acme
trust:
  - ~/.config/team/lobby
  - ${trustPath}
  - ${join(home, 'worktrees')}
workspace:
  mode: shared
  base: main
seats:
  - role: coordinator
    name: lead
    label: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
    # builder's own note: a copy leaves it with the source
    stopped: true

  # spare keeps its label and the note after its entry
  - role: implementer
    name: spare
    label: spare
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: runner
    label: runner
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
  - role: implementer
    name: scribe
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6"
    launch: codex -m gpt-6-sol
    human: true
  - role: implementer
    name: skipper
    label: skipper
    nickname: skip
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: row
    label: row
    count: 3
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
`;
}

const DELEGATES = `delegates:
  - pane: main/w2:p1
    commands: [add, remove]
`;
const pilot = { kind: 'seat' as const, name: 'pilot', pane: 'w2:p1', session: 'main' };
const passed = { kind: 'passed' as const, pane: 'main/w2:p1' };

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd, stdio: 'ignore', env: gitEnv(),
  });
}

function teamPath(): string {
  return join(project, '.agents', 'team.yaml');
}

function approve(text: string = teamText()): void {
  writeFileSync(teamPath(), text);
  const loaded = loadTeamFile(project, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((problem) => problem.message).join('; '));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: text },
    loaded.team.seats,
    home,
    NOW,
  );
}

function doctor(): DoctorSources {
  return {
    version: () => '2.1.288',
    onPath: () => true,
    loggedIn: () => true,
    herdrVersion: () => '0.7.1',
    sessionRunning: () => false,
    now: () => NOW,
    home,
  };
}

type Made = {
  launch: Launch;
  creates: string[];
  renames: string[];
  commands: string[];
  session: 'absent' | 'running';
};

/** A world whose launches reach an idle prompt unless `fail` is set: then no workspace is ever
 *  created and the seat is left out of the run. */
function world(opts: { fail?: boolean; screen?: string } = {}): Made {
  const panes = new Map<string, { text: string; agent: boolean }>();
  let n = 0;
  let clock = NOW.getTime();
  const made: Made = { launch: {} as Launch, creates: [], renames: [], commands: [], session: 'absent' };
  made.launch = {
    sessionState: () => made.session,
    startServer() {
      made.session = 'running';
      return true;
    },
    sessionUp: () => made.session === 'running',
    createWorkspace(_session, _cwd, label) {
      if (opts.fail) return null;
      n += 1;
      panes.set(`w${n}:p1`, { text: opts.screen ?? IDLE, agent: false });
      made.creates.push(label);
      return { pane: `w${n}:p1`, workspace: `w${n}` };
    },
    paneRun(_session, pane, command) {
      made.commands.push(command);
      const known = panes.get(pane);
      if (known) known.agent = true;
      return true;
    },
    renameAgent(_session, _pane, name) {
      made.renames.push(name);
      return true;
    },
    closeWorkspace: () => true,
    agentPanes: () => [...panes].filter(([, pane]) => pane.agent).map(([id]) => id),
    agents: () => [],
    workspacePanes: (_session, workspace) => {
      const found = [...panes.keys()].filter((pane) => pane.startsWith(`${workspace}:`));
      return found.length > 0 ? found : [`${workspace}:p1`];
    },
    paneText: (_session, pane) => panes.get(pane)?.text ?? '',
    foreground: () => ['claude', 'codex'],
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };

  recordRenames(made.launch);
  return made;
}

function sources(made: Made, extra: Partial<AddSources> = {}): AddSources {
  return {
    home,
    sessionState: () => made.session,
    agents: () => [],
    workspaces: () => [],
    doctor: doctor(),
    now: () => NOW,
    launch: made.launch,
    ...extra,
  };
}

function recordBytes(): string {
  return readFileSync(join(storePath('acme', project, home), 'approval.json'), 'utf8');
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-add-like-')));
  home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  // Channel preparation checks the registered lobby even when the new pane starts in a
  // worktree. Give this synthetic account the trusted private lobby its file declares.
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.config', 'team', 'lobby'), { mode: 0o700 });
  project = join(home, 'acme');
  mkdirSync(join(project, '.agents'), { recursive: true });
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(project, 'init', '-q', '-b', 'main');
  writeFileSync(join(project, 'README.md'), 'acme\n');
  git(project, 'add', 'README.md');
  git(project, 'commit', '-q', '-m', 'first');
  git(project, 'remote', 'add', 'origin', remote);
  git(project, 'push', '-q', '-u', 'origin', 'main');
  approve();
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('channel add lifecycle follows a confirmed start', () => {
  function refuseChannel(made: Made, concurrentStart?: () => void): void {
    const start = made.launch.startServer!;
    made.launch.startServer = (session) => {
      // The command has registered its root, but no workspace or CLI exists yet. A foreign
      // config arriving here must refuse channel preparation rather than launch a dialog.
      concurrentStart?.();
      const folder = join(home, '.config', 'team', 'lobby', 'apprentice');
      mkdirSync(folder, { mode: 0o700 });
      writeFileSync(join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { foreign: { command: 'false' } } }));
      return start(session);
    };
  }

  test('a refused new channel team stays defined and does not reserve the local peer route', async () => {
    const made = world(); refuseChannel(made);
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'builder'], io, sources(made))).toBe(1);
    expect(made.creates).toEqual([]);
    expect(made.commands).toEqual([]);
    expect(io.out + io.err).toContain('channel');
    expect({ lifecycle: getTeam(home, teamIdOf(project))?.lifecycle,
      local: hasRunningLocalTeam(home, 'acme', NOW) }).toEqual({ lifecycle: 'defined', local: false });
  });

  test.each(['defined', 'stopped', 'running'] as const)('a refused channel add preserves %s', async (lifecycle) => {
    upsertTeam(home, teamIdOf(project), { root: project, project: 'acme', session: 'acme', lifecycle });
    const made = world(); refuseChannel(made);
    expect(await runAdd(['apprentice', '--like', 'builder'], testIo(project, owner), sources(made))).toBe(1);
    expect(made.commands).toEqual([]);
    expect(getTeam(home, teamIdOf(project))?.lifecycle).toBe(lifecycle);
  });

  test('a concurrent confirmed start and its metadata survive a refused add', async () => {
    const id = teamIdOf(project);
    upsertTeam(home, id, { root: project, project: 'acme', session: 'acme', lifecycle: 'defined' });
    const made = world();
    const roster = [{ agent: 'agt_000000000001', seat: 'lead', role: 'coordinator' }];
    refuseChannel(made, () => { upsertTeam(home, id, { lifecycle: 'running', roster }); });
    expect(await runAdd(['apprentice', '--like', 'builder'], testIo(project, owner), sources(made))).toBe(1);
    expect(made.commands).toEqual([]);
    expect(getTeam(home, id)?.lifecycle).toBe('running');
    expect(getTeam(home, id)?.roster).toEqual(roster);
  });

  test('a provisional pane whose launch line refuses does not promote the team', async () => {
    const made = world();
    made.launch.paneRun = () => false;
    expect(await runAdd(['apprentice', '--like', 'builder'], testIo(project, owner), sources(made))).toBe(1);
    expect(made.creates.length).toBeGreaterThan(0);
    expect(getTeam(home, teamIdOf(project))?.lifecycle).toBe('defined');
  });

  test.each([
    ['ready', IDLE],
    ['dialog blocked', readFileSync(new URL('./fixtures/claude-code/2.1.346/permission-bash.txt', import.meta.url), 'utf8')],
    ['partial', 'The CLI is still starting.'],
  ])('a confirmed %s launch stays running', async (label, screen) => {
    const made = world({ screen });
    const code = await runAdd(['apprentice', '--like', 'builder'], testIo(project, owner), sources(made));
    expect(code).toBe(label === 'ready' ? 0 : 1);
    expect(made.commands.length).toBeGreaterThan(0);
    expect(getTeam(home, teamIdOf(project))?.lifecycle).toBe('running');
  });
});

describe('a declared copy writes one entry and leaves the rest', () => {
  function worktreeBuilder(setup = '', workspace = ''): { text: string; source: string; target: string } {
    const source = join(home, 'worktrees', 'acme', 'builder');
    const target = join(home, 'worktrees', 'acme', 'builder-3');
    mkdirSync(join(home, 'worktrees', 'acme'), { recursive: true });
    git(project, 'worktree', 'add', '-q', '-b', 'source-builder', source, 'main');
    const text = teamText()
      .replace('  mode: shared\n', `  mode: worktree\n  path: ../worktrees/{repo}/{task}\n  branch: seat/{task}\n${setup}${workspace}`)
      .replace('  - role: implementer\n    name: builder\n', '  - role: builder\n    name: builder\n    label: Source · builder\n    cwd: ../worktrees/acme/builder\n');
    approve(text);
    updateState(join(project, '.agents'), (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: 'pane-lead' };
    });
    return { text, source, target };
  }

  const addBuilder = ['builder-3', '--like', 'builder'];
  const worktreeLead = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' } as const;

  test('a lead copies a worktree builder into its own branch and saves the planned cwd', async () => {
    const { text, source, target } = worktreeBuilder();
    git(source, 'commit', '-q', '--allow-empty', '-m', 'source work');
    const made = world();
    const create = made.launch.createWorkspace;
    made.launch.createWorkspace = (session, cwd, label) => {
      expect(cwd).toBe(target);
      expect(label).toBe('builder-3');
      expect(existsSync(join(target, '.git'))).toBe(true);
      return create(session, cwd, label);
    };
    const preview = testIo(project, worktreeLead);
    expect(await runAdd([...addBuilder, '--dry-run'], preview, sources(made)), preview.err).toBe(0);
    expect(preview.out).toContain(`worktree add -q -b seat/builder-3 ${target}`);
    expect(preview.out).toContain(`workspace create --cwd ${target} --label builder-3`);
    expect(existsSync(target)).toBe(false);
    expect(made.creates).toEqual([]);
    expect(readFileSync(teamPath(), 'utf8')).toBe(text);
    const io = testIo(project, worktreeLead);
    expect(await runAdd(addBuilder, io, sources(made)), io.out + io.err).toBe(0);
    const loaded = loadTeamFile(project, { home });
    expect(loaded.ok && loaded.team.seats.find((seat) => seat.name === 'builder-3')).toMatchObject({
      role: 'builder', label: 'builder-3', cwd: '../worktrees/acme/builder-3',
    });
    expect(takeOut(readFileSync(teamPath(), 'utf8'), 'builder-3')).toBe(text);
    expect(readState(join(project, '.agents')).sessions.acme?.worktrees['builder-3']).toMatchObject({
      path: '../worktrees/acme/builder-3', branch: 'seat/builder-3', seat: 'builder-3', setup: 'ok',
    });
    const head = (cwd: string, ref: string) => execFileSync('git', ['rev-parse', ref], { cwd, env: gitEnv(), encoding: 'utf8' }).trim();
    expect(head(target, 'HEAD')).toBe(head(project, 'main'));
    expect(head(target, 'HEAD')).not.toBe(head(source, 'HEAD'));
  });

  test('failed setup leaves a retryable worktree and launches only after setup succeeds', async () => {
    const { text, target } = worktreeBuilder('  setup: ["test ! -e one && touch one", "test -e ../allow-setup"]\n', '  limit: 1\n');
    const made = world();
    const first = testIo(project, worktreeLead);
    expect(await runAdd(addBuilder, first, sources(made)), first.out + first.err).toBe(1);
    expect(first.err).toContain('setup failed on command 2');
    expect(existsSync(join(target, 'one'))).toBe(true);
    expect(made.creates).toEqual([]);
    expect(readFileSync(teamPath(), 'utf8')).toBe(text);
    expect(readState(join(project, '.agents')).sessions.acme?.worktrees['builder-3']).toMatchObject({
      branch: 'seat/builder-3', seat: 'builder-3', setup: 'failed',
    });
    writeFileSync(join(target, '..', 'allow-setup'), 'allow\n');
    const retry = testIo(project, worktreeLead);
    expect(await runAdd(addBuilder, retry, sources(made)), retry.out + retry.err).toBe(0);
    expect(made.creates).toEqual(['builder-3']);
    expect(readState(join(project, '.agents')).sessions.acme?.worktrees['builder-3']?.setup).toBe('ok');
  });

  test.each(['unrecorded', 'recorded'] as const)('an unrelated checkout in the destination is refused (%s)', async (kind) => {
    const { text, target } = worktreeBuilder();
    git(project, 'worktree', 'add', '-q', '-b', 'seat/builder-3', target, 'main');
    if (kind === 'recorded') {
      updateState(join(project, '.agents'), (state) => {
        state.sessions.acme!.worktrees['builder-3'] = { path: target, branch: 'seat/builder-3', seat: 'builder-3', setup: 'ok' };
      });
    }
    const made = world();
    const io = testIo(project, worktreeLead);
    expect(await runAdd(addBuilder, io, sources(made)), io.out + io.err).toBe(1);
    expect(io.err).toContain(kind === 'unrecorded' ? 'already exists' : 'already recorded');
    expect(made.creates).toEqual([]);
    expect(readFileSync(teamPath(), 'utf8')).toBe(text);
  });

  test('the planned Grok workspace reads as a worktree before its folder exists', async () => {
    const { target, text } = worktreeBuilder();
    const grok = text.replace(/(name: builder\n[\s\S]*?cwd: [^\n]+\n)    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5\.5"\n    launch: claude --model claude-opus-5-5/,
      '$1    cli: grok\n    vendor: xai\n    model: Grok\n    version: "4.7"\n    launch: grok');
    approve(grok);
    const io = testIo(project, worktreeLead);
    expect(await runAdd([...addBuilder, '--dry-run', '--json'], io, sources(world())), io.err + io.out).toBe(0);
    const { plan } = JSON.parse(io.out);
    expect(plan).toContainEqual(expect.objectContaining({ step: 'workspace', detail: expect.stringContaining(target) }));
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(teamPath(), 'utf8')).toBe(grok);
  });

  test('a copy of the lead gets a new builder role, label and start folder', async () => {
    const checkout = join(project, 'lead-tree');
    mkdirSync(checkout);
    const original = teamText()
      .replace('coordinator: lead\n', '')
      .replace('  - role: coordinator\n    name: lead\n', '  - role: operator\n    name: lead\n')
      .replace('    label: lead\n', '    label: Foreman\n    leads: true\n    cwd: lead-tree\n')
      .replace('  - role: implementer\n    name: builder\n', '  - role: builder\n    name: builder\n    cwd: builder-tree\n');
    approve(original);
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['builder-3', '--like', 'lead'], io, sources(made)), io.out + io.err).toBe(0);
    const text = readFileSync(teamPath(), 'utf8');
    expect(takeOut(text, 'builder-3')).toBe(original);
    const after = loadTeamFile(project, { home });
    expect(after.ok && after.team.seats.find((seat) => seat.name === 'builder-3')).toMatchObject({
      role: 'builder', label: 'builder-3', cwd: '.',
    });
    expect(made.creates).toEqual(['builder-3']);
  });

  test('a stopped, commented source copies into a new titled entry that starts', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const record = recordBytes();
    const made = world();
    const io = testIo(project, owner);

    expect(await runAdd(['apprentice', '--like', 'builder'], io, sources(made)), io.out + io.err).toBe(0);

    // The new entry is the source's fields under its own name, with a label the source had
    // none of, no `stopped`, and none of the source's comments.
    const text = readFileSync(teamPath(), 'utf8');
    expect(text).toContain('    name: apprentice\n    label: apprentice\n    cli: claude-code\n'
      + '    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n'
      + '    launch: claude --model claude-opus-5-5\n');
    // The source keeps its mark and its note; the note and blank line after its entry stay
    // where they were, and taking the copy back out gives the file the run started from.
    expect(seatIsStopped(text, 'builder')).toBe(true);
    expect(seatIsStopped(text, 'apprentice')).toBe(false);
    expect(text).toContain("# builder's own note: a copy leaves it with the source");
    expect(text).toContain('# spare keeps its label and the note after its entry');
    expect(takeOut(text, 'apprentice')).toBe(before);
    // The new entry validates and the roster edit is not the record's: the approval keeps its
    // bytes.
    expect(loadTeamFile(project, { home }).ok).toBe(true);
    expect(recordBytes()).toBe(record);
    // The seat is launched and titled under its own name.
    expect(made.creates).toEqual(['apprentice']);
    expect(made.renames).toEqual(['apprentice']);
    expect(readState(join(project, '.agents')).sessions.acme?.seats.apprentice?.stage).toBe('ready');
  });

  test('the file a copy writes is doctor-clean', async () => {
    expect(await runAdd(['apprentice', '--like', 'builder'], testIo(project, owner), sources(world()))).toBe(0);
    const after = testIo(project, owner);
    expect(await runDoctor(['--file', teamPath()], after, doctor()), after.out + after.err).toBe(0);
  });

  test('a model override is saved with the new entry', async () => {
    const made = world();
    const io = testIo(project, owner);

    expect(await runAdd(['apprentice', '--like', 'runner', '--model', 'claude-opus-5-5'], io, sources(made)), io.out + io.err).toBe(0);

    expect(made.commands).toHaveLength(1);
    expect(made.commands[0]).toContain('--model claude-opus-5-5');
    const text = readFileSync(teamPath(), 'utf8');
    const saved = loadTeamFile(project, { home });
    expect(saved.ok && saved.team.seats.find((seat) => seat.name === 'apprentice')).toMatchObject({
      model: 'Claude Opus', version: '5.5', launch: 'claude --model claude-opus-5-5',
    });
    expect(text).toContain('    launch: claude --model claude-sonnet-5-5\n');
  });

  test('a copy of a nicknamed seat drops the source nickname so the new seat takes no persona', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'skipper'], io, sources(made)), io.out + io.err).toBe(0);
    const text = readFileSync(teamPath(), 'utf8');
    expect(text).toContain('    name: apprentice\n    label: apprentice\n    cli: claude-code\n');
    expect(text.match(/nickname: skip/g)).toHaveLength(1);
    expect(takeOut(text, 'apprentice')).toBe(before);
    const loaded = loadTeamFile(project, { home });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.team.seats.find((seat) => seat.name === 'skipper')?.nickname).toBe('skip');
      expect(loaded.team.seats.find((seat) => seat.name === 'apprentice')?.nickname).toBeUndefined();
    }
    expect(made.creates).toEqual(['apprentice']);
  });

  test('a registry-backed team with no team file on disk copies a bare-dash seat into the registry record', async () => {
    const previousSource = process.env.TEAM_CONFIG_SOURCE;
    process.env.TEAM_CONFIG_SOURCE = 'registry';
    try {
      const registryText = teamText().replace(
        '  - role: implementer\n    name: skipper\n    label: skipper\n    nickname: skip\n',
        '  -\n    role: implementer\n    name: skipper\n    label: "skip · implementer"\n    nickname: skip\n',
      );
      const wrote = writeTeamText(teamPath(), registryText, { home, command: 'init', create: true, now: () => NOW });
      expect(wrote.ok).toBe(true);
      rmSync(teamPath());
      expect(existsSync(teamPath())).toBe(false);

      const made = world();
      const io = testIo(project, owner);
      expect(await runAdd(['apprentice', '--like', 'skipper'], io, sources(made)), io.out + io.err).toBe(0);

      expect(existsSync(teamPath())).toBe(false);
      const stored = readTeamText(teamPath(), { home });
      expect(stored).toContain('  -\n    role: builder\n    name: apprentice\n    label: "apprentice"\n    cli: claude-code\n');
      expect(stored.match(/nickname: skip/g)).toHaveLength(1);
      expect(takeOut(stored, 'apprentice')).toBe(registryText);
      const loaded = readTeamConfig(project, { home });
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.source).toBe('registry');
        expect(loaded.team.seats.find((seat) => seat.name === 'apprentice')?.nickname).toBeUndefined();
      }
      expect(made.creates).toEqual(['apprentice']);
    } finally {
      if (previousSource === undefined) delete process.env.TEAM_CONFIG_SOURCE;
      else process.env.TEAM_CONFIG_SOURCE = previousSource;
    }
  });
});

describe('the lead adds a declared seat within owner policy', () => {
  const lead = { kind: 'seat', name: 'lead', pane: 'pane-lead', session: 'acme' } as const;
  const args = ['apprentice', '--like', 'spare', '--model', 'Claude Sonnet 5.5', '--effort', 'medium'];

  function placeLead(): void {
    updateState(join(project, '.agents'), (state) => {
      (state.sessions.acme ??= emptySession()).seats.lead = { stage: 'ready', pane: lead.pane };
    });
  }

  function cap(value: string): void {
    const saved = writePolicySet(home, { level: 'team', target: teamIdOf(project), teamRoot: project,
      name: 'seat-effort-max', value }, { now: NOW });
    expect(saved.ok, saved.ok ? undefined : saved.why).toBe(true);
  }

  test('the designated operator can be copied as an ordinary template when another seat leads', async () => {
    const text = teamText()
      .replace('operator: lead\n', 'operator: spare\n')
      .replace('  - role: implementer\n    name: spare\n', '  - role: operator\n    name: spare\n');
    approve(text);
    placeLead();
    const io = testIo(project, lead);
    const made = world();
    expect(await runAdd(['operator-copy', '--like', 'spare'], io, sources(made)), io.out + io.err).toBe(0);
    const saved = loadTeamFile(project, { home });
    expect(saved.ok && saved.team.operator).toBe('spare');
    expect(saved.ok && saved.team.orchestrator).toBe('lead');
    expect(saved.ok && saved.team.seats.find((seat) => seat.name === 'operator-copy')?.role).toBe('builder');
    expect(made.creates).toEqual(['operator-copy']);
  });

  test('a leadership copy uses the builder declaration for permission, account and Git identity', async () => {
    const text = teamText()
      .replace('  mode: shared\n', '  mode: shared\n  protected: []\n')
      .replace('seats:\n', 'budgets:\n  accounts:\n    lead-paid: { kind: subscription, reserve: 10% }\n    builder-paid: { kind: subscription, reserve: 10% }\nseats:\n')
      .replace('    label: lead\n', '    label: lead\n    launcher: claude-code\n    permission_mode: bypass\n    account: lead-paid\n    git_identity: entity\n')
      .replace('  - role: implementer\n    name: builder\n', '  - role: builder\n    name: builder\n    launcher: claude-code\n    permission_mode: default\n    account: builder-paid\n');
    approve(text);
    placeLead();
    const io = testIo(project, lead);
    const made = world();
    // This scene checks permissions/account inheritance, not start-folder creation. Its fake
    // workspace host must supply the real folder that channel preparation reads before launch.
    const preview = testIo(project, lead);
    expect(await runAdd(['builder-3', '--like', 'lead', '--dry-run'], preview, sources(made))).toBe(0);
    const start = /workspace create --cwd (.+) --label builder-3/.exec(preview.out)?.[1];
    expect(start).toBeDefined();
    mkdirSync(start!, { recursive: true, mode: 0o700 });
    expect(await runAdd(['builder-3', '--like', 'lead'], io, sources(made)), io.out + io.err).toBe(0);
    const saved = loadTeamFile(project, { home });
    const added = saved.ok ? saved.team.seats.find((seat) => seat.name === 'builder-3') : undefined;
    expect(added).toMatchObject({ role: 'builder', permissionMode: 'default', account: 'builder-paid' });
    expect(added?.gitIdentity).toBeUndefined();
    expect(made.commands[0]).not.toContain('--dangerously-skip-permissions');
    expect(takeOut(readFileSync(teamPath(), 'utf8'), 'builder-3')).toBe(text);
  });

  test('a leadership copy without a matching builder declaration names an explicit template', async () => {
    const text = teamText().replace('  - role: implementer\n    name: runner\n', '  - role: builder\n    name: runner\n');
    approve(text);
    placeLead();
    const io = testIo(project, lead);
    const made = world();
    expect(await runAdd(['builder-3', '--like', 'lead'], io, sources(made))).toBe(1);
    expect(io.err).toContain('--like runner');
    expect(made.creates).toEqual([]);
    expect(readFileSync(teamPath(), 'utf8')).toBe(text);
  });

  test('a leadership copy with conflicting builder launches asks for an explicit choice', async () => {
    const text = teamText()
      .replace('  - role: implementer\n    name: builder\n', '  - role: builder\n    name: builder\n')
      .replace(/  - role: implementer\n    name: spare\n(?:[^\n]*\n)*?    launch: claude --model claude-opus-5-5/,
        (block) => block.replace('role: implementer', 'role: builder') + ' --verbose');
    approve(text);
    placeLead();
    const io = testIo(project, lead);
    const made = world();
    expect(await runAdd(['--temporary', '--like', 'lead', '--until', 'result:notes/done.md'], io, sources(made))).toBe(1);
    expect(io.err).toContain('matches different builder launches. use --like builder');
    expect(made.creates).toEqual([]);
    expect(readFileSync(teamPath(), 'utf8')).toBe(text);
  });

  test('the lead adds and persists a permitted model and effort without an owner request', async () => {
    placeLead();
    cap('implementer=medium');
    expect(writePolicySet(home, { level: 'team', target: teamIdOf(project), teamRoot: project,
      name: 'allowed-models', value: ['claude-sonnet-5-5'] }, { now: NOW }).ok).toBe(true);
    const io = testIo(project, lead);
    const made = world({ screen: IDLE.replaceAll('Opus', 'Sonnet') });
    expect(await runAdd(args, io, sources(made)), io.out + io.err).toBe(0);
    expect(made.commands[0]).toContain('--model claude-sonnet-5-5');
    expect(made.commands[0]).toContain('--effort medium');
    const after = loadTeamFile(project, { home });
    expect(after.ok && after.team.seats.find((seat) => seat.name === 'apprentice')).toMatchObject({
      model: 'Claude Sonnet', effort: 'medium',
    });
  });

  test('a higher effort names the new role and cap before writing or launching', async () => {
    placeLead();
    cap('builder=low');
    const before = readFileSync(teamPath(), 'utf8');
    const io = testIo(project, lead);
    const made = world();
    expect(await runAdd(args, io, sources(made))).toBe(1);
    expect(io.err).toContain('seat-effort-max of low for builder');
    expect(io.err).toContain('--request');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(made.creates).toEqual([]);
  });

  test('an alternate file inside the checkout cannot drop the active policy limits', async () => {
    placeLead();
    cap('implementer=low');
    const alternate = join(project, '.agents', 'alternate.yaml');
    const text = teamText();
    writeFileSync(alternate, text);
    const io = testIo(project, lead);
    const made = world({ screen: IDLE.replaceAll('Opus', 'Sonnet') });
    expect(await runAdd([...args, '--file', alternate], io, sources(made))).toBe(1);
    expect(io.err).toContain('limits must be read from this team’s active record');
    expect(readFileSync(alternate, 'utf8')).toBe(text);
    expect(made.creates).toEqual([]);
  });

  test('a lead can save vetted choices to the registry without a team file', async () => {
    const savedSource = process.env.TEAM_CONFIG_SOURCE;
    process.env.TEAM_CONFIG_SOURCE = 'registry';
    try {
      expect(writeTeamText(teamPath(), teamText(), { home, command: 'init', create: true, now: () => NOW }).ok).toBe(true);
      rmSync(teamPath());
      placeLead();
      cap('implementer=medium');
      const io = testIo(project, lead);
      const made = world({ screen: IDLE.replaceAll('Opus', 'Sonnet') });
      expect(await runAdd(args, io, sources(made)), io.out + io.err).toBe(0);
      expect(existsSync(teamPath())).toBe(false);
      const loaded = readTeamConfig(project, { home });
      expect(loaded.ok && loaded.team.seats.find((seat) => seat.name === 'apprentice')).toMatchObject({
        model: 'Claude Sonnet', effort: 'medium',
      });
    } finally {
      if (savedSource === undefined) delete process.env.TEAM_CONFIG_SOURCE;
      else process.env.TEAM_CONFIG_SOURCE = savedSource;
    }
  });

  test('a pinned lead can copy a provider seat within the model and effort limits', async () => {
    const anthropic = '    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude --model claude-opus-5-5\n';
    const deepseek = '    vendor: deepseek\n    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n'
      + '    model_from: launcher\n    launch: claude --model deepseek-flash\n';
    const source = teamText()
      .replace(anthropic, deepseek)
      .replace(anthropic, deepseek)
      .replace('  - role: implementer\n    name: builder\n', '  - role: builder\n    name: builder\n');
    approve(source);
    cap('builder=medium,coordinator=low');
    placeLead();
    expect(writeDevelopmentMode({ home, mode: 'local-fast', now: NOW, caller: 'test' }).ok).toBe(true);
    writeFileSync(ownerSeatPinFile(home), 'pinned');
    const allowed = writePolicySet(home, { level: 'team', target: teamIdOf(project), teamRoot: project,
      name: 'allowed-models', value: ['deepseek-flash'] }, { now: NOW });
    expect(allowed.ok).toBe(true);
    const io = testIo(project, lead);
    const made = world({
      screen: IDLE.replace('Opus 5.5 · Acme billing', 'deepseek-v4.1-flash').replace('Opus 5.5', 'deepseek-v4.1-flash'),
    });
    expect(await runAdd(['builder-3', '--like', 'lead', '--model', 'DeepSeek V4.1 Flash', '--effort', 'medium'], io, sources(made)),
      io.out + io.err).toBe(0);
    const saved = loadTeamFile(project, { home });
    expect(saved.ok && saved.team.seats.find((seat) => seat.name === 'builder-3')).toMatchObject({
      role: 'builder', effort: 'medium', vendor: 'deepseek', launch: 'claude --model deepseek-flash --effort medium',
    });
  });

  test('a model beyond the signed limit is refused before writing or launching', async () => {
    const saved = writePolicySet(home, { level: 'team', target: teamIdOf(project), teamRoot: project,
      name: 'allowed-models', value: ['claude-opus-5-5'] }, { now: NOW });
    expect(saved.ok, saved.ok ? undefined : saved.why).toBe(true);
    placeLead();
    const before = readFileSync(teamPath(), 'utf8');
    const io = testIo(project, lead);
    const made = world();
    expect(await runAdd(args, io, sources(made))).toBe(1);
    expect(io.err).toContain('allowed-models');
    expect(io.err).toContain('claude-opus-5-5');
    expect(io.err).toContain('--request');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(made.creates).toEqual([]);
  });

  test('an out-of-limit copy uses a signed answer for these arguments, not the lead admission', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-65).toString('hex');
    const store: OwnerSeatKeyStore = {
      name: 'fixture-key',
      available: () => true,
      create: () => ({ ok: true, publicKey }),
      publicKey: () => ({ ok: true, publicKey }),
      sign: (_label, payload) => ({ ok: true, signature: sign('sha256', payload, pair.privateKey).toString('hex') }),
      pinSet: () => ({ ok: true }),
      pinGet: () => ({ ok: false, why: 'fixture only' }),
    };
    expect(registerOwnerSeat(home, { team: 'acme', signer: 'test-key' }, store, NOW).ok).toBe(true);
    expect(writePolicySet(home, { level: 'entity', target: 'acme', name: 'owner-signers', value: ['test-key'] }, { now: NOW }).ok).toBe(true);
    placeLead();
    cap('builder=low');
    const made = world({ screen: IDLE.replaceAll('Opus', 'Sonnet') });
    const inputs = sources(made, { ownerSeatStore: store });
    const request = testIo(project, lead);
    // Keep this request pending: an available native owner card can now sign it immediately.
    // The explicit answer below still uses the available signing store.
    expect(await runAdd([...args, '--request', '--json'], request, {
      ...inputs, ownerSeatStore: { ...store, available: () => false },
    }), request.out + request.err).toBe(0);
    const reply = JSON.parse(request.out) as { request_id: string; run: string; notified: { approved: boolean } };
    expect(reply.notified.approved).toBe(false);
    expect(reply.run).toContain("--model 'Claude Sonnet 5.5'");
    const before = readFileSync(teamPath(), 'utf8');
    const approval = ['--approval', reply.request_id];
    const denied = testIo(project, lead);
    expect(await runAdd([...args, ...approval], denied, inputs)).toBe(1);
    expect(denied.err).toContain('has no owner-seat answer yet');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    const answer = approveOwnerAction(home, reply.request_id, 'yes', store, NOW);
    expect(answer.ok, answer.ok ? undefined : answer.why).toBe(true);
    const launched = testIo(project, lead);
    expect(await runAdd([...args, ...approval], launched, inputs), launched.out + launched.err).toBe(0);
    expect(made.creates).toEqual(['apprentice']);
  });
});

describe('a copy onto a name the file already declares is refused before any write', () => {
  test('a declared name', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['builder', '--like', 'spare'], io, sources(made))).toBe(1);
    expect(io.err).toBe('team add: the file already declares "builder"; --like adds a copy under a new name\n');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(made.creates).toEqual([]);
  });

  test('a name one counted entry expands to', async () => {
    // `row` is declared with `count: 3`: `row-2` is a seat of the file, though no entry writes
    // its name on a line of its own.
    const before = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['row-2', '--like', 'spare'], io, sources(made))).toBe(1);
    expect(io.err).toBe('team add: the file already declares "row-2"; --like adds a copy under a new name\n');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(made.creates).toEqual([]);
  });

  test('the reserved lead name, when the file declares no such seat', async () => {
    const variant = teamText()
      .replace('coordinator: lead\noperator: lead\n', 'coordinator: foreman\noperator: foreman\n')
      .replace('    name: lead\n    label: lead\n', '    name: foreman\n    label: foreman\n');
    approve(variant);
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['lead', '--like', 'spare'], io, sources(made))).toBe(2);
    expect(io.err).toBe(`team add: "lead" is reserved: lead@<team> addresses the team's lead, so no new seat takes it as a name\n${USAGE}`);
    expect(readFileSync(teamPath(), 'utf8')).toBe(variant);
    expect(made.creates).toEqual([]);
  });

  test('a copy of a human seat is refused: nothing is launched over a person', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'scribe'], io, sources(made))).toBe(1);
    expect(io.err).toBe("team add: scribe is a human's pane: nothing is typed into it or launched over it; left as it is\n");
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(made.creates).toEqual([]);
  });

  test('a source the file does not declare', async () => {
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'missing'], io, sources(made))).toBe(1);
    expect(io.err).toBe('team add: the file has no seat "missing"\n');
    expect(made.creates).toEqual([]);
  });
});

describe('the flags a declared copy accepts', () => {
  test('--like needs a value', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like'], io, sources(world()))).toBe(2);
    expect(io.err.startsWith('team add: --like needs a value\nUsage: team add')).toBe(true);
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
  });

  test('--until still needs --temporary', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'spare', '--until', 'result:notes/result.md'], io, sources(world()))).toBe(2);
    expect(io.err).toBe('team add: --until and --worktree are for --temporary\n');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
  });

  test('--worktree still needs --temporary', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'spare', '--worktree', 'task-1'], io, sources(world()))).toBe(2);
    expect(io.err).toBe('team add: --until and --worktree are for --temporary\n');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
  });
});

describe('a delegated copy writes the live source and nothing else', () => {
  function delegateFile(): string {
    return teamText() + DELEGATES;
  }

  test('the admitted copy is the live text\'s own copy, and the record keeps its bytes', async () => {
    approve(delegateFile());
    const before = readFileSync(teamPath(), 'utf8');
    const record = recordBytes();
    const made = world();
    const io = testIo(project, pilot);

    const code = await runAdd(['apprentice', '--like', 'spare'], io, sources(made, { delegateGate: () => passed }));
    expect(code, io.out + io.err).toBe(0);

    // The entry written is exactly what copying the live source produces; the source's stanza
    // was the record's, hash for hash.
    const text = readFileSync(teamPath(), 'utf8');
    expect(text).toBe(copySeat(before, 'spare', 'apprentice', 'builder'));
    expect(takeOut(text, 'apprentice')).toBe(before);
    expect(recordBytes()).toBe(record);
    expect(made.creates).toEqual(['apprentice']);
    // The act is logged at the effects boundary, naming the delegate pane and the command.
    const log = readFileSync(join(project, '.agents', 'team.log'), 'utf8');
    expect(log.startsWith(`${NOW.toISOString()} delegate`)).toBe(true);
    expect(log).toContain('main/w2:p1 add\n');
  });

  test('a delegated dry run plans the copy and writes nothing', async () => {
    approve(delegateFile());
    const before = readFileSync(teamPath(), 'utf8');
    const record = recordBytes();
    const made = world();
    const io = testIo(project, pilot);

    const code = await runAdd(['apprentice', '--like', 'spare', '--dry-run'], io, sources(made, { delegateGate: () => passed }));
    expect(code, io.out + io.err).toBe(0);
    expect(io.out).toContain('apprentice');
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(recordBytes()).toBe(record);
    expect(existsSync(join(project, '.agents', 'team.log'))).toBe(false);
    expect(made.creates).toEqual([]);
  });

  test('a copy of a human source is refused before the gate\'s edit check', async () => {
    approve(delegateFile());
    const before = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'scribe'], io, sources(made, { delegateGate: () => passed }))).toBe(1);
    expect(io.err).toBe("team add: scribe is a human's pane: nothing is typed into it or launched over it; left as it is\n");
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(existsSync(join(project, '.agents', 'team.log'))).toBe(false);
    expect(made.creates).toEqual([]);
  });

  test('a source the record no longer holds hash for hash is the owner\'s', async () => {
    approve(delegateFile());
    // The live file's source changed after the record was signed: its label differs.
    const live = readFileSync(teamPath(), 'utf8').replace('label: spare', 'label: spare-2');
    writeFileSync(teamPath(), live);
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'spare'], io, sources(made, { delegateGate: () => passed }))).toBe(1);
    expect(io.err).toBe(DELEGATE_REFUSAL);
    expect(readFileSync(teamPath(), 'utf8')).toBe(live);
    expect(existsSync(join(project, '.agents', 'team.log'))).toBe(false);
    expect(made.creates).toEqual([]);
  });

  test('a source the record never held is the owner\'s', async () => {
    approve(delegateFile());
    // A seat added to the live file after the approval: the record has no stanza to compare.
    const live = readFileSync(teamPath(), 'utf8').replace('delegates:\n', `  - role: implementer
    name: fresh
    label: fresh
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
delegates:
`);
    writeFileSync(teamPath(), live);
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'fresh'], io, sources(made, { delegateGate: () => passed }))).toBe(1);
    expect(io.err).toBe(DELEGATE_REFUSAL);
    expect(readFileSync(teamPath(), 'utf8')).toBe(live);
    expect(existsSync(join(project, '.agents', 'team.log'))).toBe(false);
    expect(made.creates).toEqual([]);
  });
});

describe('a launch that fails after the write', () => {
  test('leaves the entry declared and the run an error', async () => {
    const before = readFileSync(teamPath(), 'utf8');
    const record = recordBytes();
    const made = world({ fail: true });
    const io = testIo(project, owner);

    expect(await runAdd(['apprentice', '--like', 'builder'], io, sources(made)), io.out + io.err).toBe(1);
    expect(io.out + io.err).toContain('its workspace was not created');
    expect(made.creates).toEqual([]);

    // The write came before the launch and is not undone: the entry is declared, validates, and
    // is the only change; the record keeps its bytes.
    const text = readFileSync(teamPath(), 'utf8');
    expect(takeOut(text, 'apprentice')).toBe(before);
    expect(loadTeamFile(project, { home }).ok).toBe(true);
    expect(recordBytes()).toBe(record);
    const state = readState(join(project, '.agents')).sessions.acme?.seats.apprentice;
    expect(state).toMatchObject({ stage: 'launched' });
    expect(state?.pane).toBeUndefined();
  });

  test('the declared seat starts by name on the next run, with no second entry', async () => {
    expect(await runAdd(['apprentice', '--like', 'builder'], testIo(project, owner), sources(world({ fail: true })))).toBe(1);
    const afterFail = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, owner);

    expect(await runAdd(['apprentice'], io, sources(made)), io.out + io.err).toBe(0);
    expect(made.creates).toEqual(['apprentice']);
    // It is a declared seat now, so the restart writes no second entry and no edit at all.
    expect(readFileSync(teamPath(), 'utf8')).toBe(afterFail);
    expect(readState(join(project, '.agents')).sessions.acme?.seats.apprentice?.stage).toBe('ready');
  });
});

describe('team add --request validates the whole add before recording a request or asking Touch ID', () => {
  const PUBLIC_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .publicKey.export({ type: 'spki', format: 'der' })
    .subarray(-65)
    .toString('hex');

  function spyStore(): { store: OwnerSeatKeyStore; calls: number } {
    const tracker = {
      calls: 0,
      store: {
        name: 'spy-keystore',
        available: () => {
          tracker.calls += 1;
          return true;
        },
        create: () => ({ ok: true as const, publicKey: PUBLIC_KEY }),
        publicKey: () => ({ ok: true as const, publicKey: PUBLIC_KEY }),
        sign: () => {
          tracker.calls += 1;
          return { ok: false as const, why: 'prompt cancelled' };
        },
        pinSet: () => ({ ok: true as const }),
        pinGet: () => ({ ok: false as const, why: 'unused' }),
      },
    };
    const registered = registerOwnerSeat(home, { team: 'acme', signer: 'touch' }, tracker.store, NOW);
    if (!registered.ok) throw new Error(registered.why);
    tracker.calls = 0;
    return tracker;
  }

  function requestFiles(): string[] {
    const folder = actionRequestsFolder(home);
    return existsSync(folder) ? readdirSync(folder) : [];
  }

  test('a missing --like source refuses locally with no owner-action request or Touch ID prompt', async () => {
    const spy = spyStore();
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'missing', '--request'], io, sources(made, { present: true, ownerSeatStore: spy.store }))).toBe(1);
    expect(io.err).toBe('team add: the file has no seat "missing"\n');
    expect(io.out).toBe('');
    expect(requestFiles()).toEqual([]);
    expect(spy.calls).toBe(0);
    expect(made.creates).toEqual([]);
  });

  test('an already-declared seat name refuses locally with no owner-action request', async () => {
    const spy = spyStore();
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['builder', '--like', 'spare', '--request'], io, sources(made, { present: true, ownerSeatStore: spy.store }))).toBe(1);
    expect(io.err).toBe('team add: the file already declares "builder"; --like adds a copy under a new name\n');
    expect(io.out).toBe('');
    expect(requestFiles()).toEqual([]);
    expect(spy.calls).toBe(0);
  });

  test('a human source seat refuses locally with no owner-action request', async () => {
    const spy = spyStore();
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'scribe', '--request'], io, sources(made, { present: true, ownerSeatStore: spy.store }))).toBe(1);
    expect(io.err).toBe("team add: scribe is a human's pane: nothing is typed into it or launched over it; left as it is\n");
    expect(io.out).toBe('');
    expect(requestFiles()).toEqual([]);
    expect(spy.calls).toBe(0);
  });

  test('an unknown model override refuses locally with no owner-action request', async () => {
    const spy = spyStore();
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'runner', '--model', 'no-such-model', '--request'], io, sources(made, { present: true, ownerSeatStore: spy.store }))).toBe(2);
    expect(io.err).toBe('team add: apprentice: unknown model "no-such-model" for claude-code\n');
    expect(io.out).toBe('');
    expect(requestFiles()).toEqual([]);
    expect(spy.calls).toBe(0);
  });

  test('a valid add --request records the owner-action request only after validation and writes no seat yet', async () => {
    const spy = spyStore();
    const before = readFileSync(teamPath(), 'utf8');
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'builder', '--request'], io, sources(made, { present: false, ownerSeatStore: spy.store })), io.out + io.err).toBe(0);
    expect(io.out).toContain('team add: owner-seat request oa_');
    expect(requestFiles().filter((name) => name.endsWith('.json'))).toHaveLength(1);
    expect(readFileSync(teamPath(), 'utf8')).toBe(before);
    expect(made.creates).toEqual([]);
  });
});

describe('a seat of an entity team is named at its add', () => {
  /** The team as an entity's: the owner's entities file declares it, with the scene's names words. */
  function asEntityTeam(names: string, extra = ''): void {
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'entities.yaml'), `acme:\n  roots:\n    - ${home}\n${names}`);
    approve(teamText().replace('project: acme\n', 'project: acme\nentity: acme\n').replace('  - ~/.config/team/lobby\n', '  - ~/.config/team/lobbies/acme\n') + extra);
  }

  test('the copy takes the first free pool name, written as nickname and label, and launches under it', async () => {
    asEntityTeam('  names:\n    pool: [skip, Ada, Zed]\n');
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'builder'], io, sources(made)), io.out + io.err).toBe(0);
    // `skip` is another seat's nickname in this team, so the list's next name is taken.
    expect(io.err).toContain('team add: apprentice is named Ada\n');
    const text = readFileSync(teamPath(), 'utf8');
    expect(text).toContain('    name: apprentice\n    label: "Ada · builder"\n');
    expect(text).toContain('    nickname: Ada\n');
    expect(made.creates).toEqual(['Ada · builder']);
  });

  test('a name handed to an approved seat keeps the approval bound to it, so a delegate may still copy it', async () => {
    asEntityTeam('  names:\n    pool: [Ada, Zed]\n', DELEGATES);
    const named = testIo(project, owner);
    expect(await runAdd(['spare'], named, sources(world())), named.out + named.err).toBe(0);
    expect(named.err).toContain('team add: spare is named Ada\n');
    // The approval followed the name: the delegated copy of the approved source is admitted.
    const made = world();
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'spare'], io, sources(made, { delegateGate: () => passed })), io.out + io.err).toBe(0);
    expect(made.creates).toEqual(['apprentice']);
  });

  test('the amendment applies only to the approval it was based on: a newer one is left as it is', () => {
    asEntityTeam('  names:\n    pool: [Ada, Zed]\n');
    const standing = approvalStanding(project, home);
    const loaded = loadTeamFile(project, { home });
    if (!loaded.ok || standing.kind !== 'verified') throw new Error('no approval');
    const named = loadTeamFile(project, { home });
    if (!named.ok) throw new Error('no team');
    const after = { ...named.team, seats: named.team.seats.map((seat) => seat.name === 'spare' ? { ...seat, nickname: 'Ada', label: 'Ada · implementer' } : seat) };
    // The owner approves again between the naming run's read and its amendment.
    approve(readFileSync(teamPath(), 'utf8'));
    const newer = recordBytes();
    expect(recordNamedSeatDigestsOf(standing, loaded.team, after, project, ['spare'], home)).toEqual([]);
    expect(recordBytes()).toBe(newer);
    // Based on the approval in force, the same amendment applies.
    const current = approvalStanding(project, home);
    expect(recordNamedSeatDigestsOf(current, loaded.team, after, project, ['spare'], home)).toEqual(['spare']);
  });

  test('a seat edited beside its name stays drift: the approval does not follow it', async () => {
    asEntityTeam('  names:\n    pool: [Ada, Zed]\n', DELEGATES);
    // The live file gives spare a word the approval does not hold.
    writeFileSync(teamPath(), readFileSync(teamPath(), 'utf8').replace(
      '    name: spare\n    label: spare\n',
      '    name: spare\n    label: spare\n    desktop_control: false\n',
    ));
    const named = testIo(project, owner);
    expect(await runAdd(['spare'], named, sources(world())), named.out + named.err).toBe(0);
    expect(named.err).toContain('team add: spare is named Ada\n');
    const io = testIo(project, pilot);
    expect(await runAdd(['apprentice', '--like', 'spare'], io, sources(world(), { delegateGate: () => passed }))).toBe(1);
    expect(io.err).toBe(DELEGATE_REFUSAL);
  });

  test('names.auto: off hands out no name, and a seat that has one keeps it', async () => {
    asEntityTeam('  names:\n    auto: off\n');
    const made = world();
    const io = testIo(project, owner);
    expect(await runAdd(['apprentice', '--like', 'builder'], io, sources(made)), io.out + io.err).toBe(0);
    expect(io.err).not.toContain('is named');
    expect(readFileSync(teamPath(), 'utf8')).not.toContain('nickname: Ada');
    expect(made.creates).toEqual(['apprentice']);
  });
});

describe('add checks only the new seat startup scope', () => {
  function lobbyPath() {
    const lobby = join(home, '.config/team/lobby');
    mkdirSync(lobby, { recursive: true, mode: 0o700 });
    return lobby;
  }
  test.each([true, false])('an unrelated live seat pair does not block a new seat (dry %s)', async (dry) => {
    approve(teamText().replace('name: skipper\n', 'name: reviewer-deepseek\n'));
    const foreign = join(lobbyPath(), 'reviewer-deepseek');
    mkdirSync(foreign, { mode: 0o700 });
    writeFileSync(join(foreign, '.mcp.json'), '{"mcpServers":{"foreign":{"command":"foreign"}}}');
    const made = world(); made.session = 'running';
    const io = testIo(project, owner);
    expect(await runAdd(['architect', '--like', 'builder', ...(dry ? ['--dry-run'] : [])], io, sources(made)), io.err + io.out).toBe(0);
    expect(io.err + io.out).not.toContain('would refuse');
  });
  test('a Codex add ignores Grok root startup data with a note', async () => {
    approve(teamText().replace('human: true', 'human: false'));
    const grok = join(lobbyPath(), '.grok');
    mkdirSync(grok, { mode: 0o700 });
    writeFileSync(join(grok, 'config.toml'), '# another CLI\n');
    const made = world(); made.session = 'running';
    const io = testIo(project, owner);
    const src = sources(made);
    src.doctor = { ...src.doctor, version: (binary) => binary === 'codex' ? '0.161.0' : '2.1.302' };
    expect(await runAdd(['architect', '--like', 'scribe', '--dry-run'], io, src), io.err + io.out).toBe(0);
    expect(io.err + io.out).toContain('note');
    expect(io.err + io.out).toContain('.grok');
  });
  test('foreign startup instructions in the new seat own folder still refuse', async () => {
    const own = join(lobbyPath(), 'architect');
    mkdirSync(own, { mode: 0o700 });
    writeFileSync(join(own, 'CLAUDE.md'), 'foreign instructions');
    const made = world(); made.session = 'running';
    const io = testIo(project, owner);
    expect(await runAdd(['architect', '--like', 'builder', '--dry-run'], io, sources(made))).not.toBe(0);
    expect(io.err + io.out).toContain('architect/CLAUDE.md');
  });
  test('launch retains the full startup refusal', () => {
    const lobby = lobbyPath();
    mkdirSync(join(lobby, '.grok'), { mode: 0o700 });
    writeFileSync(join(lobby, '.grok/config.toml'), '# startup');
    const result = verifyLaunchLobby(home, { lobby, reads: shippedStartupReads(), seatFolders: ['architect'], projectRoot: project });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.text).toContain('.grok/config.toml');
  });
});
