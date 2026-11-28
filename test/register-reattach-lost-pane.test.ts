// `team register <seat> --pane <id>` re-attaches a seat whose record lost its pane (seen
// 2026-11-28 after a host restore): the record names no live pane — none, or one the host lists
// nowhere — and the named pane is the seat itself by the test `team check` reads it by
// (src/launch/orphan-panes.ts): under the seat's title, in the seat's own folder, running the
// seat's CLI, not a bare shell, claimed by no record. The record takes the pane back and herdr
// names it as the seat; nothing else is written and the pane is not touched. Every other record
// that names another pane is still refused, as before.
// Fake terminal host, a temporary home and an owner caller: no live session is read.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRegister, type RegisterSources } from '../src/commands/register.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { lobbyDir } from '../src/lobby/gate.ts';
import { emptySession, readState, updateState, type SeatState } from '../src/state.ts';
import { CLAUDE_IDLE, testIo } from './helpers.ts';

const NOW = new Date('2026-11-28T12:00:00Z');
const SEAT = 'worker';
const PANE = 'w34:p1';
const SPACE = 'w34';
const OLD_LAUNCH = { shell: 110, cli: [210] };
const LIVE: PaneProcesses = { shell: 500, foreground: [501] };

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type World = { home: string; root: string; dir: string; folder: string };

function world(record: Partial<SeatState> = {}): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'reg-reattach-')));
  made.push(base);
  const home = join(base, 'h');
  mkdirSync(lobbyDir(home), { recursive: true });
  const root = join(base, 'acme');
  const folder = join(base, 'seat-worker');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(folder, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
coordinator: lead
operator: lead
session: acme
trust:
  - ${lobbyDir(home)}
  - ${root}
  - ${folder}
workspace:
  mode: shared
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
    name: ${SEAT}
    label: ${SEAT}
    cwd: ../seat-worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`);
  const dir = join(root, '.agents');
  updateState(dir, (state) => {
    const session = (state.sessions.acme ??= emptySession());
    session.seats.lead = { stage: 'ready', pane: 'w1:p1', workspace: 'w1' };
    session.seats[SEAT] = { stage: 'ready', id: 'seat_0123456789ab', launched: OLD_LAUNCH, model: 'Claude Opus', version: '5.5', ...record };
  });
  return { home, root, dir, folder };
}

type Host = {
  workspaces: { id: string; label: string }[];
  panes: Record<string, { workspace: string; name: string | null; cwd: string; process: PaneProcesses; program: string; agent?: false }>;
};

/** The host after the restore: the lead's pane, and the seat itself unnamed in its own workspace. */
function host(w: World): Host {
  return {
    workspaces: [{ id: 'w1', label: 'lead' }, { id: SPACE, label: SEAT }],
    panes: {
      'w1:p1': { workspace: 'w1', name: 'lead', cwd: w.root, process: { shell: 100, foreground: [200] }, program: 'claude' },
      [PANE]: { workspace: SPACE, name: null, cwd: w.folder, process: LIVE, program: 'claude' },
    },
  };
}

function sources(w: World, h: Host, renames: string[]): RegisterSources {
  const agents = (): HerdrAgent[] => Object.entries(h.panes).filter(([, p]) => p.agent !== false).map(([pane, p]) => ({
    name: p.name, agent: p.program, pane, workspace: p.workspace, status: 'idle', cwd: p.cwd, session: `conv-${pane}`,
  }));
  return {
    home: w.home,
    sessionState: () => 'running',
    agents,
    processInfo: (_session, pane) => h.panes[pane]?.process ?? null,
    foreground: (_session, pane) => {
      const p = h.panes[pane];
      return p === undefined ? null : p.process.foreground.map((pid) => (pid === p.process.shell ? 'zsh' : p.program));
    },
    paneText: () => CLAUDE_IDLE,
    renameAgent: (_session, pane, name) => {
      renames.push(`${pane} ${name}`);
      return true;
    },
    workspaces: () => h.workspaces,
    workspacePanes: (_session, workspace) => Object.entries(h.panes).filter(([, p]) => p.workspace === workspace).map(([pane]) => pane),
    paneCwd: (_session, pane) => h.panes[pane]?.cwd ?? null,
    now: () => NOW,
  };
}

async function register(w: World, h: Host, argv: string[] = [SEAT, '--pane', PANE]): Promise<{ code: number; out: string; err: string; renames: string[] }> {
  const renames: string[] = [];
  const io = testIo(w.root, { kind: 'owner' });
  const code = await runRegister(argv, io, sources(w, h, renames));
  return { code, out: io.out, err: io.err, renames };
}

const held = (w: World): SeatState | undefined => readState(w.dir).sessions.acme?.seats[SEAT];

describe('re-attaching a seat whose record lost its pane', () => {
  test('a record naming no pane takes the seat pane back, and herdr names it; nothing else changes', async () => {
    const w = world();
    const before = held(w)!;
    const r = await register(w, host(w));
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain(`${SEAT}: re-attached — pane ${PANE}; its record named no pane; the pane was named ${SEAT}, nothing was launched or closed`);
    expect(r.renames).toEqual([`${PANE} ${SEAT}`]);
    expect(held(w)).toEqual({ ...before, pane: PANE, workspace: SPACE, launched: { shell: 500, cli: [501] }, agent_session: `conv-${PANE}` });
    expect(readState(w.dir).sessions.acme?.seats.lead).toEqual({ stage: 'ready', pane: 'w1:p1', workspace: 'w1' });
  });

  test('a record naming a pane the host lists nowhere is re-attached too', async () => {
    const w = world({ pane: 'w9:p1', workspace: 'w9' });
    const r = await register(w, host(w));
    expect(r.code, `${r.out}${r.err}`).toBe(0);
    expect(r.out).toContain('its record named pane w9:p1, which the host lists nowhere');
    expect(held(w)?.pane).toBe(PANE);
  });

  test('a dry run says it would re-attach and writes nothing', async () => {
    const w = world();
    const before = held(w);
    const r = await register(w, host(w), [SEAT, '--pane', PANE, '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${SEAT}: would re-attach — pane ${PANE}`);
    expect(r.renames).toEqual([]);
    expect(held(w)).toEqual(before);
  });

  describe('everything else stays refused', () => {
    const refusedOn = (r: { code: number; err: string; out: string }, on: string) => {
      expect(r.code).toBe(1);
      expect(`${r.out}${r.err}`).toContain(`${SEAT} is already recorded on ${on}, not on ${PANE}`);
    };

    test('the record names a pane the host still holds', async () => {
      const w = world({ pane: 'w9:p1', workspace: 'w9' });
      const h = host(w);
      h.workspaces.push({ id: 'w9', label: SEAT });
      h.panes['w9:p1'] = { workspace: 'w9', name: SEAT, cwd: w.folder, process: { shell: 600, foreground: [601] }, program: 'claude' };
      const r = await register(w, h);
      refusedOn(r, 'pane w9:p1');
      expect(r.renames).toEqual([]);
    });

    test('the pane is a bare shell', async () => {
      const w = world();
      const h = host(w);
      h.panes[PANE] = { ...h.panes[PANE]!, process: { shell: 500, foreground: [500] }, agent: false };
      refusedOn(await register(w, h), 'no pane');
    });

    test('the pane stands in a shared place of the team, not the seat folder', async () => {
      const w = world();
      const h = host(w);
      h.panes[PANE] = { ...h.panes[PANE]!, cwd: w.root };
      refusedOn(await register(w, h), 'no pane');
    });

    test("the pane's workspace carries no title of the seat's", async () => {
      const w = world();
      const h = host(w);
      h.workspaces[1] = { id: SPACE, label: 'zsh' };
      refusedOn(await register(w, h), 'no pane');
    });

    test("the pane runs another program than the seat's CLI", async () => {
      const w = world();
      const h = host(w);
      h.panes[PANE] = { ...h.panes[PANE]!, program: 'python3' };
      const r = await register(w, h);
      expect(r.code).toBe(1);
      expect(held(w)?.pane).toBeUndefined();
    });

    test('without --pane, the record is not re-attached', async () => {
      const w = world();
      const h = host(w);
      h.panes[PANE] = { ...h.panes[PANE]!, name: SEAT };
      refusedOn(await register(w, h, [SEAT]), 'no pane');
    });
  });
});
