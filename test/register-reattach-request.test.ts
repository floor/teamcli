// `team register <seat> --pane <id> --request` and `--approval <oa_id>`: the owner-seat form of the
// re-attach of a seat whose record lost its pane. Any caller files the card, bound to the team,
// the seat, the pane, its workspace and folder, and the process identity the re-attach would
// record; the owner answers it with the owner seat's signature (Touch ID on the Mac, a passkey on
// the page); the run with --approval reads every word again and, only when nothing changed,
// re-attaches exactly as the owner's own run does, once. Fake terminal host, a temporary home and
// the hermetic owner seat (test/helpers/owner-seat.ts): no live session, no real credential store.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cardPrompt, ownerActionCard, promptCarriesChange, PROMPT_MAX } from '../src/client/approval-card.ts';
import { approveOwnerAction, readOwnerActionRecord } from '../src/client/owner-action.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import { runGrant } from '../src/commands/grant.ts';
import { runRegister, type RegisterSources } from '../src/commands/register.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { lobbyDir } from '../src/lobby/gate.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { emptySession, readState, updateState, type SeatState } from '../src/state.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';
import { CLAUDE_IDLE, testIo, type TestIo } from './helpers.ts';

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

type World = { home: string; root: string; dir: string; folder: string; store: FakeStore };

function world(): World {
  // The scene lives outside the reader's real home: the card shows a folder under that home from
  // `~`, and a seat's own TMPDIR is under it (~/.config/team/seat-tmp/…), so a scene made in
  // tmpdir() would read differently when a seat runs the suite. The home is the fixture's own.
  const base = realpathSync(mkdtempSync('/tmp/rra-'));
  made.push(base);
  const home = join(base, 'h');
  mkdirSync(lobbyDir(home), { recursive: true, mode: 0o700 });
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
    session.seats[SEAT] = { stage: 'ready', id: 'seat_0123456789ab', launched: OLD_LAUNCH, model: 'Claude Opus', version: '5.5' };
  });
  return { home, root, dir, folder, store: seatOwner(home) };
}

type Host = {
  workspaces: { id: string; label: string }[];
  panes: Record<string, { workspace: string; name: string | null; cwd: string; process: PaneProcesses; program: string }>;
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
  const agents = (): HerdrAgent[] => Object.entries(h.panes).map(([pane, p]) => ({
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
    ownerSeatStore: w.store,
    now: () => NOW,
  };
}

/** The team's lead, in its own pane: the caller the live refusal named. */
function lead(w: World): TestIo {
  return testIo(w.root, { kind: 'seat', name: 'lead', pane: 'w1:p1', session: 'acme' });
}

type Run = { code: number; out: string; err: string; renames: string[] };

async function register(w: World, h: Host, argv: string[], io: TestIo = lead(w)): Promise<Run> {
  const renames: string[] = [];
  const code = await runRegister(argv, io, sources(w, h, renames));
  return { code, out: io.out, err: io.err, renames };
}

async function fileRequest(w: World, h: Host): Promise<string> {
  const r = await register(w, h, [SEAT, '--pane', PANE, '--request', '--reason', 'the host restore lost its pane']);
  expect(r.code, `${r.out}${r.err}`).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(r.out)?.[1] ?? '';
  expect(id).not.toBe('');
  return id;
}

const held = (w: World): SeatState | undefined => readState(w.dir).sessions.acme?.seats[SEAT];

/** The record the owner's own run writes: the pane, its workspace, the live identity, the
 *  conversation herdr reports there; everything else as it was. */
const reattached = (before: SeatState): SeatState => ({ ...before, pane: PANE, workspace: SPACE, launched: { shell: 500, cli: [501] }, agent_session: `conv-${PANE}` });

describe('team register --pane --request', () => {
  test('the lead files the card: it binds the exact re-attach, and nothing is written', async () => {
    const w = world();
    const h = host(w);
    const before = held(w)!;
    const id = await fileRequest(w, h);
    expect(held(w)).toEqual(before);
    const record = readOwnerActionRecord(w.home, id);
    if (typeof record === 'string') throw new Error(record);
    expect(record.params.actions).toEqual(['team-register-reattach']);
    expect(record.params.team).toBe('acme');
    expect(record.params.words?.['team-register-reattach']).toEqual([
      `team=${teamIdOf(w.root)}`, 'project=acme', 'session=acme', `seat=${SEAT}`, `pane=${PANE}`, `workspace=${SPACE}`, `folder=${w.folder}`, 'shell=500', 'cli=501',
    ]);
    const card = ownerActionCard(record.params);
    expect(card.title).toBe("Re-attach a seat's pane");
    expect(card.scope).toBe("Team acme · records one seat's pane");
    expect(card.change).toBe(`record pane ${PANE} (its CLI in ${w.folder}) as seat ${SEAT} of team acme`);
    expect(card.question).toContain('the host restore lost its pane');
    expect(cardPrompt(card).length).toBeLessThanOrEqual(PROMPT_MAX);
  });

  test('a seat folder under the home is shown from ~, and the whole change fits the Touch ID prompt', () => {
    const folder = join(homedir(), 'Code', 'beacon', 'worktrees', 'implementer-seat-of-the-beacon-team');
    const words = [`team=${'a'.repeat(12)}`, 'project=beacon', 'session=beacon', 'seat=implementer', `pane=${PANE}`, `workspace=${SPACE}`, `folder=${folder}`, 'shell=500', 'cli=501'];
    const card = ownerActionCard({ actions: ['team-register-reattach'], team: 'beacon', requested_by: 'seat:lead', words: { 'team-register-reattach': words } });
    expect(card.change).toBe(`record pane ${PANE} (its CLI in ~/Code/beacon/worktrees/implementer-seat-of-the-beacon-team) as seat implementer of team beacon`);
    expect(promptCarriesChange(card)).toBe(true);
    expect(cardPrompt(card).length).toBeLessThanOrEqual(PROMPT_MAX);
  });

  test('the request is refused, and nothing asked, where there is no re-attach to make', async () => {
    const w = world();
    const h = host(w);
    h.panes[PANE] = { ...h.panes[PANE]!, cwd: w.root };
    const r = await register(w, h, [SEAT, '--pane', PANE, '--request']);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${SEAT} is already recorded on no pane, not on ${PANE}`);
    const folder = actionRequestsFolder(w.home);
    expect(existsSync(folder) ? readdirSync(folder).filter((one) => one.startsWith('oa_')) : []).toEqual([]);
  });

  test('the invocation errors: both forms at once, no --pane, --session, --reason alone', async () => {
    const w = world();
    const h = host(w);
    expect((await register(w, h, [SEAT, '--pane', PANE, '--request', '--approval', `oa_${'ab'.repeat(12)}`])).code).toBe(2);
    expect((await register(w, h, [SEAT, '--request'])).code).toBe(2);
    expect((await register(w, h, [SEAT, '--pane', PANE, '--request', '--session', 'acme'])).code).toBe(2);
    expect((await register(w, h, [SEAT, '--pane', PANE, '--reason', 'why'])).code).toBe(2);
    expect((await register(w, h, [SEAT, '--pane', PANE, '--request', '--dry-run'])).code).toBe(2);
  });
});

describe('team register --pane --approval <id>', () => {
  test('after the owner answers, the run re-attaches exactly as the owner run does, once', async () => {
    const w = world();
    const h = host(w);
    const before = held(w)!;
    const id = await fileRequest(w, h);
    expect(approveOwnerAction(w.home, id, 'oui', w.store, NOW)).toMatchObject({ ok: true, choice: 'once' });
    expect(w.store.prompts.at(-1)).toContain(`as seat ${SEAT} of team acme`);

    const dry = await register(w, h, [SEAT, '--pane', PANE, '--approval', id, '--dry-run']);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`${SEAT}: would re-attach — pane ${PANE}`);
    expect(held(w)).toEqual(before);

    const first = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain(`${SEAT}: re-attached — pane ${PANE}; its record named no pane; the pane was named ${SEAT}, nothing was launched or closed`);
    expect(first.renames).toEqual([`${PANE} ${SEAT}`]);
    expect(held(w)).toEqual(reattached(before));

    // The owner's own run on the same scene writes the same record.
    const other = world();
    const owner = await register(other, host(other), [SEAT, '--pane', PANE], testIo(other.root, { kind: 'owner' }));
    expect(owner.code, owner.err).toBe(0);
    expect(held(other)).toEqual(held(w));
    expect(owner.renames).toEqual(first.renames);

    // Single use: with the record lost again, the same approval re-attaches nothing.
    updateState(w.dir, (state) => { state.sessions.acme!.seats[SEAT] = before; });
    const again = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(again.code).toBe(1);
    expect(again.err).toContain('single-use');
    expect(held(w)).toEqual(before);
  });

  test('a process identity that changed between request and approval refuses, and writes nothing', async () => {
    const w = world();
    const h = host(w);
    const before = held(w)!;
    const id = await fileRequest(w, h);
    expect(approveOwnerAction(w.home, id, 'oui', w.store, NOW)).toMatchObject({ ok: true });
    h.panes[PANE] = { ...h.panes[PANE]!, process: { shell: 500, foreground: [777] } };
    const r = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('approved for other team-register-reattach arguments');
    expect(r.renames).toEqual([]);
    expect(held(w)).toEqual(before);
  });

  test('a pane whose folder changed is no re-attach any more: refused before the approval is read', async () => {
    const w = world();
    const h = host(w);
    const before = held(w)!;
    const id = await fileRequest(w, h);
    expect(approveOwnerAction(w.home, id, 'oui', w.store, NOW)).toMatchObject({ ok: true });
    h.panes[PANE] = { ...h.panes[PANE]!, cwd: w.root };
    const r = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(r.code).toBe(1);
    expect(held(w)).toEqual(before);
  });

  test('unsigned and denied requests refuse, and an always answer is refused before it is signed', async () => {
    const w = world();
    const h = host(w);
    const before = held(w)!;
    const id = await fileRequest(w, h);
    const unsigned = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(unsigned.code).toBe(1);
    expect(unsigned.err).toContain('has no owner-seat answer yet');
    expect(approveOwnerAction(w.home, id, 'always', w.store, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('answered once or denied') });
    expect(w.store.prompts).toEqual([]);
    expect(approveOwnerAction(w.home, id, 'non', w.store, NOW)).toMatchObject({ ok: true, choice: 'deny' });
    const denied = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(denied.code).toBe(1);
    expect(denied.err).toContain('denied');
    expect(denied.renames).toEqual([]);
    expect(held(w)).toEqual(before);
  });
});

describe('team grant --approve-as-owner-seat answers the re-attach natively', () => {
  async function native(w: World, id: string, word: string, terminal = false): Promise<{ code: number; io: TestIo }> {
    const io = testIo(w.root, { kind: 'owner' });
    if (terminal) io.stderrIsTTY = true;
    const code = await runGrant(['--approve-as-owner-seat', id, word, '--signer', 'mac'], io, { home: w.home, now: NOW, ownerSeatStore: w.store });
    return { code, io };
  }

  test('oui signs under a prompt that is the card, and the --approval run re-attaches', async () => {
    const w = world();
    const h = host(w);
    const before = held(w)!;
    const id = await fileRequest(w, h);
    const answered = await native(w, id, 'oui');
    expect(answered.code, answered.io.err).toBe(0);
    expect(answered.io.out).toContain('grant: owner seat answered once');
    expect(w.store.prompts).toEqual([
      `Re-attach a seat's pane — Team acme · records one seat's pane — record pane ${PANE} (its CLI in ${w.folder}) as seat ${SEAT} of team acme`,
    ]);
    const run = await register(w, h, [SEAT, '--pane', PANE, '--approval', id]);
    expect(run.code, run.err).toBe(0);
    expect(held(w)).toEqual(reattached(before));
  });

  test('always is refused before any prompt', async () => {
    const w = world();
    const id = await fileRequest(w, host(w));
    // At a terminal, so the longer `always` scope line is shown whole and the kind itself refuses.
    const answered = await native(w, id, 'always', true);
    expect(answered.code).toBe(1);
    expect(answered.io.err).toContain('answered once or denied');
    expect(w.store.prompts).toEqual([]);
  });
});

describe('the direct form is unchanged', () => {
  test('the lead without --request records no pane root, and nothing is written', async () => {
    const w = world();
    const before = held(w)!;
    const r = await register(w, host(w), [SEAT, '--pane', PANE]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('only the owner');
    expect(r.renames).toEqual([]);
    expect(held(w)).toEqual(before);
  });
});
