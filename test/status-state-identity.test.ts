// `team status`'s STATE and IDENTITY, read from the screens and the pane list herdr gave on
// 2026-11-28 after the Mac reboot (paths, branches and repository text
// taken out). Each seat's STATE is one word of a closed set (src/status/compare.ts
// `STATE_WORDS`), and a seat is bound to its pane by its conversation id first, its herdr name
// next, and its own start folder as the tie-break. No live pane is read.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { TeamFile } from '../src/file/types.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { emptySession, type SessionState } from '../src/state.ts';
import { bindSeats, compare, stateWordOf, STATE_WORDS, type Live } from '../src/status/compare.ts';
import { claudeBox } from './helpers.ts';

const NOW = new Date('2026-11-28T10:00:00Z');
const SOCKETS = '/nonexistent/team-status-state-identity-sockets';

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
// A Cursor pane idle at its prompt on Grok 4.7 (captured 2026-11-20).
const CURSOR_IDLE = fixture('cursor/2026.11.20/idle-task-edited.txt');
// A Codex pane at its prompt whose status row ends in the agents hint (2026-11-28).
const CODEX_AGENTS_HINT = fixture('exit-typing/codex-idle-agents-hint-ansi.txt');
// A Codex pane holding TeamCLI's own leftover `/exit` (2026-11-28).
const CODEX_OWN_EXIT = fixture('exit-typing/codex-exit-leftover-ansi.txt');
const CODEX_UNSENT = fixture('codex/0.167.0/unsent.txt');
const CODEX_IDLE = fixture('codex/0.167.0/idle.txt');
// A Kimi seat: every turn fails on its model (2026-11-28).
const KIMI_FAULT = fixture('fallback-reads/claude-code/model-fault-kimi-ansi.txt');
// A GLM seat: the prompt echo, then the CLI's own 429 row under it (2026-11-28).
const GLM_WALL = `${[
  '❯ team: 11 unread messages waiting — read them all with: team drops --read --seat worker-glm [w:9cfb]',
  '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh',
].join('\n')}\n\n${claudeBox('')}`;

function teamFile(): TeamFile {
  const result = validateTeamFile(`format: 1
project: acme
session: acme
operator: operator
workspace:
  mode: shared
seats:
  - role: coordinator
    name: orchestrator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: operator
    name: operator
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
  - role: implementer
    name: worker-grok
    cli: cursor
    vendor: xai
    model: Grok
    version: "4.7"
    launch: cursor-agent --model grok-4.7-high
  - role: implementer
    name: worker-glm
    cli: claude-code
    vendor: zhipu
    model: GLM
    version: "5.3"
    launch: claude --model glm-5.3
  - role: builder
    name: worker-codex
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
`);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.team;
}

// The records as the state held them on 2026-11-28: worker-grok was relaunched
// and never reached ready, so its record names no pane and no conversation; the lead and the
// operator start in the team root, so that folder is no seat's alone.
function fleet(): SessionState {
  const state = emptySession();
  state.seats.orchestrator = { stage: 'ready', pane: 'w2P:p1', workspace: 'w2P', launched: { shell: 100, cli: [101] }, agent_session: 'conv-orchestrator', start_cwd: '<root>' };
  state.seats.operator = { stage: 'ready', pane: 'w35:p1', workspace: 'w35', launched: { shell: 200, cli: [201] }, agent_session: 'conv-operator', start_cwd: '<root>' };
  state.seats['worker-grok'] = { stage: 'launched', start_cwd: '<worktrees>/seat-worker-grok' };
  state.seats['worker-glm'] = { stage: 'ready', pane: 'w2M:p1', workspace: 'w2M', launched: { shell: 300, cli: [301] }, agent_session: 'conv-glm', start_cwd: '<worktrees>/seat-worker-glm' };
  state.seats['worker-codex'] = { stage: 'ready', pane: 'w3C:p1', workspace: 'w3C', launched: { shell: 400, cli: [401] }, agent_session: 'conv-builder', start_cwd: '<lobby>/lobby-acme' };
  return state;
}

const agent = (over: Partial<HerdrAgent> & Pick<HerdrAgent, 'pane'>): HerdrAgent => ({
  name: null, agent: null, workspace: over.pane.split(':')[0] ?? '', status: 'idle', cwd: null, ...over,
});

// herdr's pane list as it read after the reboot: every pane resumed by herdr itself (new pids),
// and worker-grok's Cursor pane listed with no name, in the seat's own worktree.
function fleetLive(overrides: { screens?: Record<string, string>; agents?: HerdrAgent[] } = {}): Live {
  const agents = overrides.agents ?? [
    agent({ name: 'orchestrator', agent: 'claude', pane: 'w2P:p1', status: 'working', cwd: '<root>', session: 'conv-orchestrator' }),
    agent({ name: 'operator', agent: 'codex', pane: 'w35:p1', status: 'done', cwd: '<root>', session: 'conv-operator' }),
    agent({ agent: 'cursor', pane: 'w34:p1', status: 'idle', cwd: '<worktrees>/seat-worker-grok', session: 'conv-cursor-new' }),
    agent({ name: 'worker-glm', agent: 'claude', pane: 'w2M:p1', status: 'idle', cwd: '<worktrees>/seat-worker-glm', session: 'conv-glm' }),
    agent({ name: 'worker-codex', agent: 'codex', pane: 'w3C:p1', status: 'done', cwd: '<lobby>/lobby-acme', session: 'conv-builder' }),
  ];
  const resumed = Object.fromEntries(agents.map((one, i) => [one.pane, { shell: 900 + i * 10, foreground: [901 + i * 10] }]));
  // The foreground program names the pane reading carries beside the pids.
  const processName: Record<string, string> = { claude: 'claude', codex: 'codex', cursor: 'cursor-agent' };
  const foreground = Object.fromEntries(agents.map((one) => [one.pane, [processName[one.agent ?? ''] ?? '']]));
  return {
    running: true,
    agents,
    workspaces: agents.map((one) => ({ id: one.workspace, label: one.name ?? '' })),
    screens: {
      'w2P:p1': claudeBox(''),
      'w35:p1': CODEX_IDLE,
      'w34:p1': CURSOR_IDLE,
      'w2M:p1': GLM_WALL,
      'w3C:p1': CODEX_AGENTS_HINT,
      ...overrides.screens,
    },
    processes: resumed,
    foreground,
  };
}

function run(state: SessionState, live: Live, queued?: ReadonlySet<string>) {
  const team = teamFile();
  return compare(team, team.session, state, live, NOW, team.watch, SOCKETS, false, undefined, undefined, undefined, undefined, queued);
}

const rowOf = (result: ReturnType<typeof run>, name: string) => result.rows.find((row) => row.name === name);

describe('IDENTITY: a seat is bound by its conversation, its name, then its own folder', () => {
  test('worker-grok, alive and unnamed in its own worktree, is bound by its folder, never missing', () => {
    const live = fleetLive();
    const result = run(fleet(), live);
    expect(rowOf(result, 'worker-grok')).toMatchObject({
      state: 'working: background', model: 'Grok 4.7',
      pane: live.agents.find((one) => one.agent === 'cursor')?.pane,
      condition: { state: 'working', reason_text: 'background' },
    });
    // Its pane is the seat's, so it is no stray, and the one difference is the lost name.
    const lines = result.differences.map((one) => one.what).join('\n');
    expect(lines).not.toContain('is running and is not in the file');
    expect(lines).not.toContain('worker-grok is in the file and is not running');
    expect(lines).toContain('worker-grok: the agent in w34:p1 is unnamed');
  });

  test('a folder two seats start in binds neither of them', () => {
    const state = fleet();
    const live = fleetLive();
    // The lead's pane lost its name: the team root is shared with the operator, so the folder
    // is no proof, and only the conversation can bind it.
    live.agents = live.agents.map((one) => (one.pane === 'w2P:p1' ? { ...one, name: null } : one));
    expect(bindSeats(teamFile(), state, live).get('orchestrator')).toMatchObject({ by: 'conversation' });
    const noConversation = fleet();
    delete noConversation.seats.orchestrator!.agent_session;
    const bound = bindSeats(teamFile(), noConversation, { ...live, agents: live.agents.map((one) => (one.pane === 'w2P:p1' ? { ...one, workspace: 'other' } : one)) });
    expect(bound.get('orchestrator')).toBeUndefined();
  });

  test('a conversation wins over a name another pane wears', () => {
    const live = fleetLive();
    // herdr resumed the GLM conversation in w9 unnamed; a fresh pane in w2M wears the name.
    live.agents = [
      ...live.agents.filter((one) => one.pane !== 'w2M:p1'),
      agent({ agent: 'claude', pane: 'w9:p1', status: 'idle', session: 'conv-glm' }),
      agent({ name: 'worker-glm', agent: 'claude', pane: 'w2M:p1', status: 'idle', session: 'conv-other' }),
    ];
    live.screens['w9:p1'] = GLM_WALL;
    // A seat with no recorded launch: the conversation alone binds it, wherever it moved.
    const state = fleet();
    delete state.seats['worker-glm']!.launched;
    expect(bindSeats(teamFile(), state, live).get('worker-glm')).toMatchObject({ by: 'conversation', agent: { pane: 'w9:p1' } });
    // So it is with a recorded launch, whose own pane now runs another conversation.
    expect(bindSeats(teamFile(), fleet(), live).get('worker-glm')).toMatchObject({ by: 'conversation', agent: { pane: 'w9:p1' } });
    const lines = run(fleet(), live).differences;
    expect(lines.find((one) => one.what === 'worker-glm: the agent in w9:p1 is unnamed')?.repair).toBe('look at the two panes');
    expect(lines.find((one) => one.what.startsWith('worker-glm (w2M:p1) wears'))?.what).toContain('conversation is in w9:p1');
  });

  test('a pane herdr resumed with new pids and the seat\'s own CLI is the seat, never "restored, not launched by team"', () => {
    const result = run(fleet(), fleetLive());
    for (const row of result.rows) expect(row.state).not.toContain('restored');
    expect(rowOf(result, 'orchestrator')).toMatchObject({ state: 'working', pane: 'w2P:p1' });
    expect(result.differences.map((one) => one.what).join('\n')).not.toContain('not the one team launched');
  });

  test('the recorded process in front of the recorded pane is the seat: another conversation, or a name the host dropped, is a difference with the repair that works', () => {
    // After `/clear` the host lists the pane under no name and a new conversation (2026-11-29).
    for (const [name, cleared, what] of [
      ['worker-codex', false, 'worker-codex: its pane runs conversation conv-elsewhere, and its record names conv-builder'],
      [null, true, 'worker-codex: its pane runs conversation conv-elsewhere, and its record names conv-builder; the agent in w3C:p1 is unnamed'],
    ] as const) {
      const live = fleetLive();
      live.agents = live.agents.map((one) => (one.pane === 'w3C:p1' ? { ...one, name, session: 'conv-elsewhere' } : one));
      live.processes!['w3C:p1'] = { shell: 400, foreground: [401] };
      live.screens['w3C:p1'] = CODEX_IDLE;
      live.ownLaunch = () => true;
      const result = run(fleet(), live);
      expect(rowOf(result, 'worker-codex'), String(cleared)).toMatchObject({ state: 'ready', pane: 'w3C:p1' });
      expect(result.differences.find((one) => one.what === what)?.repair, what).toBe('team up --rebind worker-codex');
    }
    // A lead's own seat is the same: the rebind closes nothing.
    const live = fleetLive();
    live.agents = live.agents.map((one) => (one.pane === 'w2P:p1' ? { ...one, name: null, session: 'conv-elsewhere' } : one));
    live.processes!['w2P:p1'] = { shell: 100, foreground: [101] };
    live.ownLaunch = () => true;
    const result = run(fleet(), live);
    expect(rowOf(result, 'orchestrator')).toMatchObject({ state: 'working', pane: 'w2P:p1' });
    expect(result.differences.find((one) => one.what.startsWith('orchestrator: its pane runs conversation'))?.repair).toBe('team up --rebind orchestrator');
  });

  test('a recorded pid whose launch is not proven in front reads unknown, with the hold and no rebind offer', () => {
    for (const own of [undefined, () => false]) {
      for (const name of [null, 'worker-codex'] as const) {
        const live = fleetLive();
        live.agents = live.agents.map((one) => (one.pane === 'w3C:p1' ? { ...one, name, session: 'conv-elsewhere' } : one));
        live.processes!['w3C:p1'] = { shell: 400, foreground: [401] };
        if (own !== undefined) live.ownLaunch = own;
        const result = run(fleet(), live);
        expect(rowOf(result, 'worker-codex')).toMatchObject({ state: 'unknown', untrusted: true, pane: 'w3C:p1' });
        const said = result.differences.filter((one) => one.what.startsWith('worker-codex: '));
        expect(said.length).toBeGreaterThan(0);
        expect(said.map((one) => one.repair).join(' ')).not.toContain('--rebind');
      }
    }
  });

  test('a seat whose recorded process lives is never not running, whatever the host lists', () => {
    const live = fleetLive();
    live.agents = live.agents.filter((one) => one.pane !== 'w3C:p1');
    live.processes!['w3C:p1'] = { shell: 400, foreground: [401] };
    const result = run(fleet(), live);
    expect(rowOf(result, 'worker-codex')).toMatchObject({ state: 'unknown', pane: 'w3C:p1' });
    expect(result.differences.find((one) => one.what.startsWith('worker-codex: its launched process still runs in w3C:p1'))).toBeDefined();
    // Another process, another seat's name, another CLI, or another seat's record is no such proof.
    for (const change of [
      (l: Live) => { l.processes!['w3C:p1'] = { shell: 400, foreground: [999] }; },
      (l: Live) => { l.agents = l.agents.map((one) => (one.pane === 'w3C:p1' ? { ...one, name: 'worker-glm2' } : one)); },
      (l: Live) => { l.agents = l.agents.map((one) => (one.pane === 'w3C:p1' ? { ...one, agent: 'claude' } : one)); },
    ]) {
      const other = fleetLive();
      other.agents = other.agents.map((one) => (one.pane === 'w3C:p1' ? { ...one, name: null, session: 'conv-elsewhere' } : one));
      other.processes!['w3C:p1'] = { shell: 400, foreground: [401] };
      other.ownLaunch = () => true;
      change(other);
      expect(bindSeats(teamFile(), fleet(), other).get('worker-codex')?.by).not.toBe('process');
    }
  });

  test('a pane that runs another CLI than the seat\'s is unknown, and no state is read from it', () => {
    const live = fleetLive();
    live.agents = live.agents.map((one) => (one.pane === 'w35:p1' ? { ...one, agent: 'claude', session: 'conv-elsewhere' } : one));
    expect(rowOf(run(fleet(), live), 'operator')).toMatchObject({ state: 'unknown', untrusted: true });
  });
});

describe('STATE: one word from the closed set', () => {
  test('herdr\'s done is ready, in the table and the document alike', () => {
    const result = run(fleet(), fleetLive());
    expect(rowOf(result, 'operator')?.state).toBe('ready');
    expect(rowOf(result, 'worker-codex')?.state).toBe('ready');
    for (const row of result.rows) expect(row.state).not.toContain('finished, not yet seen');
  });

  test('a GLM seat at its 429 wall reads blocked with the reset, never idle', () => {
    expect(rowOf(run(fleet(), fleetLive()), 'worker-glm')?.state)
      .toBe('blocked: context full and out of quota: compaction failed on the usage limit, resets at 2026-11-29 16:33:28');
  });

  test('a seat whose every turn fails on its model reads blocked: model error', () => {
    const live = fleetLive({ screens: { 'w2M:p1': KIMI_FAULT } });
    expect(rowOf(run(fleet(), live), 'worker-glm')?.state).toBe('blocked: model error');
  });

  test('TeamCLI\'s own leftover text is never a draft: the row is ready, a note names the leftover', () => {
    const live = fleetLive({ screens: { 'w35:p1': CODEX_OWN_EXIT } });
    const result = run(fleet(), live);
    expect(rowOf(result, 'operator')?.state).toBe('ready');
    expect(result.notes.join('\n')).toContain("operator: its box holds TeamCLI's own exit text");
    expect(result.differences.map((one) => one.what).join('\n')).not.toContain('draft');
  });

  test('a person\'s text is a draft with its age; a difference only past the unsent limit with a message waiting', () => {
    const state = fleet();
    state.seats.operator!.unsent_since = new Date(NOW.getTime() - 25 * 60_000).toISOString();
    const live = fleetLive({ screens: { 'w35:p1': CODEX_UNSENT } });
    const alone = run(state, live);
    expect(rowOf(alone, 'operator')?.state).toBe('draft 25m');
    expect(alone.differences.map((one) => one.what).join('\n')).not.toContain('operator');
    const waiting = run(state, live, new Set(['operator']));
    const line = waiting.differences.find((one) => one.what.startsWith('operator:'));
    expect(line?.what).toBe('operator: a draft has sat in its input box for 25m while a message waits for it');
    expect(line?.what).not.toContain('nothing is typed there');
    // No watch pass recorded when the text appeared: the age is unknown, and says so.
    delete state.seats.operator!.unsent_since;
    expect(rowOf(run(state, live), 'operator')?.state).toBe('draft ?');
  });

  test('a pane back at its shell is exited; a seat with no pane is not running', () => {
    const live = fleetLive();
    live.processes!['w3C:p1'] = { shell: 950, foreground: [950] };
    live.agents = live.agents.filter((one) => one.pane !== 'w34:p1');
    const result = run(fleet(), live);
    expect(rowOf(result, 'worker-codex')?.state).toBe('exited');
    expect(rowOf(result, 'worker-grok')).toMatchObject({ state: 'not running', pane: '-' });
  });

  test('every row of every scene starts with a word of the closed set', () => {
    for (const result of [run(fleet(), fleetLive()), run(fleet(), fleetLive({ screens: { 'w35:p1': CODEX_UNSENT } }))]) {
      for (const row of result.rows) expect(STATE_WORDS as readonly string[]).toContain(stateWordOf(row.state) ?? row.state);
    }
  });
});

describe('a Codex box under the agents hint is read', () => {
  test('a Codex status row that ends in the agents hint names its model', () => {
    expect(rowOf(run(fleet(), fleetLive()), 'worker-codex')).toMatchObject({ state: 'ready', model: 'GPT Sol 6.1' });
  });
});
