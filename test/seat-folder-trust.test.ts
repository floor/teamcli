import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { runTeamCheck } from '../src/check/team.ts';
import { ownedCodexFolder, proveCodexFolder } from '../src/launch/codex-folder.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import { freshFolderTrustChoice } from '../src/launch/fresh-folder-trust.ts';
import { updateState } from '../src/state.ts';
import { approvalStanding } from '../src/store/store.ts';
import { testIo } from './helpers.ts';
import { readScreen } from '../src/watch/screen.ts';

// Read-only launch captures of the Mac and Linux seats. Only the path was replaced.
const path = '/home/fixture/worktrees/project/worker';
const choices = `› 1. Trust and continue
  2. Back to Agent Command Center

  enter continue · esc back
`;
const mac = `  Folder access
  ${path}

  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue
  only if you trust these files. Your trust decision will be saved.

${choices}`;
const linux = `  Folder access
  ${path}

  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue only if you
  trust these files. Your trust decision will be saved.

${choices}`;

test.each([mac, linux])('Codex folder trust accepts the selected option in a measured frame', (frame) => {
  expect(freshFolderTrustChoice(frame, path, undefined, 'codex')).toBe('trust');
});

test.each([
  linux.replace(path, `${path}-other`),
  linux.replace('› 1.', '  1.').replace('  2.', '› 2.'),
  linux.replace('Folder settings can run code automatically', 'A different question'),
  linux.replace('Folder access', 'Something else'),
  linux + '\n› draft',
])('Codex folder trust refuses a different path, selection, question or active footer', (frame) => {
  expect(freshFolderTrustChoice(frame, path, undefined, 'codex')).toBeNull();
});

test('a tall Grok sign-in chooser leaves only its footer in the recent window', () => {
  const rows = new Array<string>(70).fill('');
  rows[13] = '                                                                                         Grok Build';
  rows[16] = '                                                                                   Choose a sign-in method';
  rows[18] = '                                                                      Sign in with Cursor';
  rows[21] = '                                                                    ▶ Sign in with Grok last used';
  rows[24] = '                                                                      Use a Cursor or xAI API key';
  rows[67] = '    Select ↑/↓ | Continue Enter | Quit Ctrl+q';
  expect(readScreen('grok', rows.join('\n')).kind).toBe('login');
  rows[65] = '  ╭────────────────────────╮';
  rows[66] = '  │ ❯ draft                │';
  expect(readScreen('grok', rows.join('\n')).kind).not.toBe('login');
});

test.each(['proven', 'reused', 'no folder proof', 'wrong process', 'second pane', 'folder changed', 'prompt persists'] as const)(
  'Codex launch sends Enter at most once and only with all proofs (%s)', async (mode) => {
    let sent = false;
    let keys = 0;
    let clock = 0;
    const pane = 'pane-worker';
    const workspace = 'space-worker';
    const command = 'codex --model fixture';
    const label = 'Worker';
    const seat = 'worker';
    const reused = mode === 'reused';
    const reuse = reused ? { pane, workspace, reuse: { shell: 50_001, cli: [49_999] } } : {};
    const steps: Step[] = [];
    if (!reused) steps.push({ kind: 'run', argv: [], do: { do: 'create', seat, label, cwd: path, repairLine: 'repair', codexFolder: true } });
    steps.push(
      { kind: 'run', argv: [], do: { do: 'launch', seat, label, command, cli: 'codex', cwd: path, ...reuse } },
      { kind: 'run', argv: [], do: { do: 'idle', seat, label, command, cli: 'codex', seconds: 10, repairLine: 'repair',
        ...(reused ? { pane, workspace } : {}) } },
    );
    const answered = () => keys > 0 && mode !== 'prompt persists';
    const host: Host = {
      startServer: () => true, sessionUp: () => true, createWorkspace: () => ({ pane, workspace }),
      paneRun: () => false,
      seatLaunch: (_session, _pane, _command, _expected, beforeSend) => {
        beforeSend(50_001, 50_001);
        sent = true;
        return { sent: true };
      },
      codexTrustFolder: () => mode === 'no folder proof' ? null : { path, intact: () => mode !== 'folder changed' },
      typeLine: () => false, renameAgent: () => true, closeWorkspace: () => true, stopSession: () => true,
      kill: () => true, agentPanes: () => [], agentList: () => [],
      workspacePanes: () => mode === 'second pane' ? [pane, 'other'] : [pane],
      paneCwd: () => path,
      foreground: () => sent ? [mode === 'wrong process' ? 'other-cli' : 'codex'] : ['zsh'],
      processInfo: () => ({ shell: 50_001, foreground: sent ? [50_002] : [50_001] }),
      processStartOf: (pid) => pid,
      classify: () => answered() ? 'idle' : 'trust',
      paneText: () => !sent ? 'fixture % ' : answered() ? 'idle' : mac,
      pressEnter: () => { keys += 1; return true; },
      sleep: async (ms) => { clock += ms; }, now: () => clock,
      allow: () => null, record: () => {}, running: () => {}, drop: () => {}, say: () => {}, log: () => {},
    };
    const result = await executePlan(steps, 'fixture', host);
    expect(keys).toBe(mode === 'proven' || reused || mode === 'prompt persists' ? 1 : 0);
    expect(result.dropped.includes(seat)).toBe(mode !== 'proven' && !reused);
  },
);

const worlds: string[] = [];
afterEach(() => { for (const world of worlds.splice(0)) rmSync(world, { recursive: true, force: true }); });

function folderWorld() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'codex-folder-proof-')));
  worlds.push(home);
  const root = join(home, 'project');
  const dir = join(root, '.agents');
  const cwd = join(root, 'seats', 'worker');
  const lobby = join(home, 'lobby');
  mkdirSync(dir, { recursive: true });
  mkdirSync(lobby, { mode: 0o700 });
  writeFileSync(join(dir, 'team.yaml'), `format: 1
project: fixture
session: fixture
coordinator: lead
operator: lead
lobby: ${lobby}
trust: [${root}, ${lobby}]
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: codex
    vendor: openai
    model: GPT
    version: "6.2"
    launch: codex
  - name: worker
    role: worker
    cli: codex
    vendor: openai
    model: GPT
    version: "6.2"
    cwd: seats/worker
    launch: codex
`);
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return { home, root, dir, cwd, lobby, team: loaded.team, session: 'fixture', name: 'worker' };
}

test('only an established seat or exclusive creation can prove a plain folder', () => {
  const w = folderWorld();
  mkdirSync(w.cwd, { recursive: true, mode: 0o700 });
  expect(proveCodexFolder(w)).toBeNull();
  expect(proveCodexFolder({ ...w, cwd: w.lobby, created: ownedCodexFolder(w.lobby)! })).toBeNull();
  const proof = proveCodexFolder({ ...w, created: ownedCodexFolder(w.cwd)! });
  expect(proof?.intact()).toBe(true);
  updateState(w.dir, (state) => {
    state.sessions.fixture = { seats: { worker: { stage: 'launched', start_cwd: w.cwd } }, worktrees: {} };
  });
  expect(proveCodexFolder(w)?.intact()).toBe(true);
  renameSync(w.cwd, `${w.cwd}-old`);
  mkdirSync(w.cwd, { mode: 0o700 });
  expect(proof?.intact()).toBe(false);
});

test('a recorded worktree must belong to this seat and link to this Git checkout', () => {
  const w = folderWorld();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: w.root, stdio: 'ignore' });
  git('init', '-q', '--initial-branch=main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture', '--allow-empty');
  mkdirSync(join(w.root, 'seats'));
  git('worktree', 'add', '-q', '-b', 'worker', w.cwd);
  const record = (owner: string) => updateState(w.dir, (state) => {
    state.sessions.fixture = { seats: {}, worktrees: { worker: { seat: owner, path: w.cwd, branch: 'worker', setup: 'ok' } } };
  });
  expect(proveCodexFolder(w)).toBeNull();
  record('lead');
  expect(proveCodexFolder(w)).toBeNull();
  record('worker');
  expect(proveCodexFolder(w)?.intact()).toBe(true);
  writeFileSync(join(w.cwd, '.git'), 'gitdir: /tmp/unrelated\n');
  expect(proveCodexFolder(w)).toBeNull();
});

test('check gives the lead restart only for the recorded Codex folder prompt', () => {
  const w = folderWorld();
  mkdirSync(w.cwd, { recursive: true, mode: 0o700 });
  const pane = 'w1:p1';
  const workspace = 'w1';
  const launched = { shell: 50001, cli: [50002], cli_start: [50002] };
  updateState(w.dir, (state) => {
    state.sessions.fixture = { worktrees: {}, seats: { worker: {
      stage: 'launched', pane, workspace, start_cwd: w.cwd, launched,
    } } };
  });
  const check = (frame: string) => {
    const io = testIo(w.root, { kind: 'owner' });
    runTeamCheck({ file: '.agents/team.yaml' }, io, {
      live: () => ({
        running: true,
        agents: [{ name: 'worker', agent: 'codex', pane, workspace, status: 'idle', cwd: w.cwd }],
        workspaces: [{ id: workspace, label: 'Worker' }], screens: { [pane]: frame },
        processes: { [pane]: { shell: 50001, foreground: [50002] } },
      }),
      paneCwd: () => w.cwd,
      branch: () => 'main', standing: (root) => approvalStanding(root, w.home),
      now: () => new Date('2026-12-03T00:00:00Z'), home: w.home,
    });
    return io.out + io.err;
  };
  const own = check(mac.replace(path, w.cwd));
  expect(own).toContain('waiting at Codex folder trust for its verified seat folder');
  expect(own).toContain('repair: team restart worker');
  expect(check(mac)).toContain('repair: the owner answers it in the pane');
});
