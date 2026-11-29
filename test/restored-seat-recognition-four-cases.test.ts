// Independent coverage for builder-1 restored-seat recognition across the four cases the floor
// named: writer-06 (a Codex seat), architect (a Claude Code seat), a Codex CLI seat, and a Cursor
// CLI seat. The recognition reads two team-owned records and nothing else:
//
// - the agent registry's binding (`reach.agent_session`), taken only when it names this team,
//   seat, herdr session and the CLI the file declares; and
// - the seat state's own `agent_session` copy, the fallback only for a seat no record covers.
//
// A pane whose process ids are not the ones the launch recorded is still the seat when the live
// agent's session equals the recognized id. Since the status design of 2026-11-28 it is also the
// seat when herdr names the pane for it and the pane runs the seat's own CLI: a resume that gave
// it new pids, or a conversation the CLI moved to, is launch history, never a doubt in the row.
// `team seat` and `team status` read the same binding, so the four cases are pinned there.
//
// Every pane, home and process reading here is a synthetic fixture; no live herdr session, CLI
// home or transcript is read. This file changes no product code.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSeat, type SeatSources } from '../src/commands/seat.ts';
import { runStatus } from '../src/commands/status.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import type { Live } from '../src/status/compare.ts';
import { emptySession, updateState } from '../src/state.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-10-22T12:00:00Z');
const SESSION = 'acme';

// The captured idle screens, with each banner naming the model its seat's file declares.
const CODEX_IDLE = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8')
  .replace('gpt-5.6-terra', 'gpt-6.1-sol')
  .replace('GPT-5.6-Terra', 'GPT-6.1-Sol');
// The same screen left as captured: its banner names another model than the file, as the live
// Codex reviewer's pane did.
const CODEX_DRIFT = readFileSync(new URL('./fixtures/codex/0.161.0/idle.txt', import.meta.url), 'utf8');
const CLAUDE_IDLE = readFileSync(new URL('./fixtures/claude-code/2.1.289/idle-suggestion-plain.txt', import.meta.url), 'utf8');
const CURSOR_IDLE = readFileSync(new URL('./fixtures/cursor/2026.10.16/idle.txt', import.meta.url), 'utf8');
// A synthetic pane this build's Cursor profile does not read: the honest unknown the live
// reviewer-agent seat showed, with no capture copied here.
const CURSOR_UNREAD = 'Cursor Agent is starting in this pane.\n';

let base: string;
let root: string;
let home: string;
let lobby: string;
let dir: string;

function teamText(): string {
  return `format: 1
project: acme
session: ${SESSION}
operator: architect
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: architect
    label: architect
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: writer-06
    label: writer-06
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
  - role: reviewer
    name: codex-reviewer
    label: codex-reviewer
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex -m gpt-6.1-sol
  - role: reviewer
    name: reviewer-agent
    label: reviewer-agent
    cli: cursor
    vendor: cursor
    model: Grok
    version: "4.7"
    launch: cursor-agent --model grok-4.7-high
`;
}

/** The seat state a launch wrote before a host restore: the pane and the pids then. */
function recordState(extra: { cursorSession?: string } = {}): void {
  updateState(dir, (state) => {
    const session = (state.sessions[SESSION] ??= emptySession());
    session.seats.architect = {
      stage: 'ready', pane: 'w2:p1', workspace: 'w2', id: 'seat_222222222222',
      launched: { shell: 110, cli: [210] }, agent_session: 'ses_architect',
    } as never;
    // The registry-only record: written before the restore, with no session copy at all.
    session.seats['writer-06'] = {
      stage: 'ready', pane: 'w1:p1', workspace: 'w1', id: 'seat_111111111111',
      launched: { shell: 100, cli: [200] },
    } as never;
    session.seats['codex-reviewer'] = {
      stage: 'ready', pane: 'w3:p1', workspace: 'w3', id: 'seat_333333333333',
      launched: { shell: 120, cli: [220] }, agent_session: 'ses_codex_recorded',
    } as never;
    session.seats['reviewer-agent'] = {
      stage: 'ready', pane: 'fixture:reviewer', workspace: 'fixture-reviewer', id: 'seat_444444444444',
      launched: { shell: 130, cli: [230] },
      ...(extra.cursorSession === undefined ? {} : { agent_session: extra.cursorSession }),
    } as never;
  });
}

/** One agent registry record: the launch's binding of a seat to the conversation it ran. */
function registerSeat(name: string, cli: string, handle: string, pane: string, id: string | null): void {
  registerAgent(home, {
    name,
    signing: cli === 'cursor'
      ? { model: 'Grok', version: '4.7', role: 'reviewer' }
      : cli === 'codex'
        ? { model: 'GPT Sol', version: '6.1', role: 'implementer' }
        : { model: 'Claude Opus', version: '5.5', role: 'coordinator' },
    lab: cli === 'cursor' ? 'cursor' : cli === 'codex' ? 'openai' : 'anthropic',
    cli,
    launcher: null,
    launch: cli === 'cursor' ? 'cursor-agent --model grok-4.7-high' : cli === 'codex' ? 'codex -m gpt-6.1-sol' : 'claude --model claude-opus-5-5',
    reach: {
      team: teamIdOf(root),
      seat: name,
      session: SESSION,
      pane,
      address: null,
      ...(id === null ? {} : { agent_session: id }),
    },
    seat_handle: handle,
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'team up',
  });
}

/** The four panes, each restored by the host: the pids in front are not the recorded ones. */
function live(over: { cursorSession?: string; cursorScreen?: string } = {}): Live {
  return {
    running: true,
    agents: [
      { name: 'architect', agent: 'claude', pane: 'w2:p1', workspace: 'w2', status: 'idle', cwd: null, session: 'ses_architect' },
      { name: 'writer-06', agent: 'codex', pane: 'w1:p1', workspace: 'w1', status: 'idle', cwd: null, session: 'ses_writer06' },
      { name: 'codex-reviewer', agent: 'codex', pane: 'w3:p1', workspace: 'w3', status: 'idle', cwd: null, session: 'ses_codex_live' },
      {
        name: 'reviewer-agent', agent: 'cursor', pane: 'fixture:reviewer', workspace: 'fixture-reviewer', status: 'idle', cwd: null,
        ...(over.cursorSession === undefined ? {} : { session: over.cursorSession }),
      },
    ],
    workspaces: [
      { id: 'w1', label: 'writer-06' },
      { id: 'w2', label: 'architect' },
      { id: 'w3', label: 'codex-reviewer' },
      { id: 'fixture-reviewer', label: 'reviewer-agent' },
    ],
    screens: {
      'w1:p1': CODEX_IDLE,
      'w2:p1': CLAUDE_IDLE,
      'w3:p1': CODEX_DRIFT,
      'fixture:reviewer': over.cursorScreen ?? CURSOR_IDLE,
    },
    processes: {
      'w1:p1': { shell: 101, foreground: [201] },
      'w2:p1': { shell: 111, foreground: [211] },
      'w3:p1': { shell: 121, foreground: [221] },
      'fixture:reviewer': { shell: 131, foreground: [231] },
    },
  };
}

function seatSources(world: Live | null): SeatSources {
  return {
    live: () => world,
    branch: () => 'main',
    standing: () => ({ kind: 'none' } as const),
    now: () => NOW,
    home,
  };
}

async function readSeat(name: string, world: Live | null = live()): Promise<{ code: number; doc: Record<string, unknown> }> {
  const io = testIo(root, { kind: 'owner' });
  const code = await runSeat([name, '--json'], io, seatSources(world));
  if (code === 2) throw new Error(`team seat ${name} refused the read: ${io.out}${io.err}`);
  if (io.out === '') throw new Error(`team seat ${name} printed nothing: ${io.err}`);
  return { code, doc: JSON.parse(io.out) as Record<string, unknown> };
}

type StatusDoc = {
  rows: Array<{ name: string; state: string }>;
  differences: Array<{ what: string; repair: string; who: string }>;
};

async function readStatus(world: Live): Promise<{ code: number; doc: StatusDoc }> {
  const io = testIo(root, { kind: 'owner' });
  const code = await runStatus(['--json'], io, {
    live: () => world,
    branch: () => 'main',
    standing: () => ({ kind: 'none' } as const),
    now: () => NOW,
    home,
  });
  return { code, doc: JSON.parse(io.out) as StatusDoc };
}

const rowOf = (doc: StatusDoc, name: string) => doc.rows.find((row) => row.name === name);

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'restored-four-')));
  root = join(base, 'acme');
  dir = join(root, '.agents');
  home = join(base, 'home');
  lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'init', '-q', '-b', 'main'], {
    cwd: root, env: gitEnv(),
  });
  writeFileSync(join(dir, 'team.yaml'), teamText());
  recordState();
  // The two proofs the scenes vary: a registry binding only, and a registry binding whose state
  // copy agrees with it. The architect and the Cursor seat have no registry record at all.
  registerSeat('writer-06', 'codex', 'seat_111111111111', 'w1:p1', 'ses_writer06');
  registerSeat('codex-reviewer', 'codex', 'seat_333333333333', 'w3:p1', 'ses_codex_recorded');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('writer-06: a Codex seat recognized through the registry binding alone', () => {
  test('the pane is the seat: the idle screen is read, not a doubt', async () => {
    const { code, doc } = await readSeat('writer-06');
    expect(code).toBe(0);
    const status = doc.status as Record<string, unknown>;
    expect(status.name).toBe('writer-06');
    expect(status.cli).toBe('codex');
    expect(status.status).toBe('ready');
    expect(status.state).toBe('idle');
    expect(status.pane).toBe('w1:p1');
    expect(status.model).not.toBe('-');
  });
});

describe('architect: a Claude Code seat recognized through the state copy', () => {
  test('no registry record, the state\'s own session ties the pane: the seat is read', async () => {
    const { code, doc } = await readSeat('architect');
    expect(code).toBe(0);
    const status = doc.status as Record<string, unknown>;
    expect(status.cli).toBe('claude-code');
    expect(status.status).toBe('ready');
    expect(status.state).toBe('idle');
    expect(status.pane).toBe('w2:p1');
  });
});

// The design of 2026-11-28 (status reliable): a pane herdr names for the seat and that runs the
// seat's own CLI is the seat, whatever process ids herdr's own resume gave it. How the process
// started is launch history; it is never a row state of its own.
describe('a Codex seat whose live conversation is not the recorded one', () => {
  test('the pane herdr names for it, running Codex, is the seat: read, never a doubt', async () => {
    const { code, doc } = await readSeat('codex-reviewer');
    expect(code).toBe(0);
    const status = doc.status as Record<string, unknown>;
    expect(status.status).toBe('ready');
    expect(status.state).toBe('idle');
    expect(status.model).toContain('GPT Terra 5.6');
    expect(status.pane).toBe('w3:p1');
  });

  test('status reads the model its screen names and names the drift, with the repair that runs', async () => {
    const { code, doc } = await readStatus(live());
    expect(code).toBe(1);
    expect(rowOf(doc, 'codex-reviewer')?.state).toBe('ready');
    const drift = doc.differences.find((difference) => difference.what.startsWith('codex-reviewer: running GPT Terra 5.6'));
    expect(drift).toBeDefined();
    expect(drift?.repair).toContain('team remove codex-reviewer --keep, then team add codex-reviewer');
    expect(doc.differences.map((difference) => difference.what).join('\n')).not.toContain('not the one team launched');
  });
});

describe('reviewer-agent: a Cursor seat the registry does not bind', () => {
  test('the pane herdr names for it, running Cursor, is the seat', async () => {
    const { code, doc } = await readSeat('reviewer-agent');
    expect(code).toBe(0);
    const status = doc.status as Record<string, unknown>;
    expect(status.status).toBe('ready');
    expect(status.model).not.toBe('-');
  });

  test('a screen no profile reads leaves herdr\'s word and marks the model unread', async () => {
    const { doc } = await readStatus(live({ cursorScreen: CURSOR_UNREAD }));
    const row = rowOf(doc, 'reviewer-agent') as { state: string; model?: string } | undefined;
    expect(row?.state).toBe('ready');
    expect(row?.model?.endsWith('?')).toBe(true);
    expect(doc.differences.find((entry) => entry.what.startsWith('reviewer-agent:'))).toBeUndefined();
  });

  test('a registry binding with the live conversation recognized the pane: Cursor is read like any CLI', async () => {
    registerSeat('reviewer-agent', 'cursor', 'seat_444444444444', 'fixture:reviewer', 'ses_cursor');
    const { code, doc } = await readSeat('reviewer-agent', live({ cursorSession: 'ses_cursor' }));
    expect(code).toBe(0);
    const status = doc.status as Record<string, unknown>;
    expect(status.cli).toBe('cursor');
    expect(status.status).toBe('ready');
    expect(status.state).toBe('idle');
    expect(status.pane).toBe('fixture:reviewer');
  });
});
