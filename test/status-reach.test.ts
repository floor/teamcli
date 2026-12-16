// REACH predicts the first eligible leg of the resolved sender walk; the existing socket
// evidence still decides whether that leg can be selected. WAKE remains a separate reading.
// Status never dials or types to make this prediction.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { verifiedOf } from '../src/approve/approval.ts';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import type { TeamFile } from '../src/file/types.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { activate } from '../src/queue/floor.ts';
import { seatMailDirIn } from '../src/queue/mail-tree.ts';
import { upsertProject } from '../src/registry/projects.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { declaredInboundOf, heldSocketPath, recordHeldSocket } from '../src/send/inbound.ts';
import type { Standing } from '../src/store/store.ts';
import { emptySession, updateState } from '../src/state.ts';
import { compare, type Live } from '../src/status/compare.ts';
import { testIo } from './helpers.ts';

const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
const NOW = new Date('2026-10-03T14:10:00Z');

// Pids no real session can hold: the default sockets folder is the machine's own.
const SHELL_PID = 990001;
const SESSION_PID = 990002;
const CODEX_PID = 990003;

function agent(name: string | null, workspace: string, status = 'idle', kind = 'claude'): HerdrAgent {
  return { name, agent: kind, pane: `${workspace}:p1`, workspace, status, cwd: null };
}

const processes = (pid: number): PaneProcesses => ({ shell: SHELL_PID, foreground: [pid] });

let dir: string;
let file: string;
let socks: string;
let altSocks: string;
let home: string;
let team: TeamFile;
let standing: Standing;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'team-reach-'));
  socks = mkdtempSync(join(tmpdir(), 'team-reach-socks-'));
  altSocks = mkdtempSync(join(tmpdir(), 'team-reach-socks-alt-'));
  // The store the route names: empty, so an unregistered seat reads no record here.
  home = mkdtempSync(join(tmpdir(), 'team-reach-home-'));
  mkdirSync(join(dir, '.agents'));
  file = join(dir, '.agents', 'team.yaml');
  writeFileSync(file, example);
  const checked = validateTeamFile(example);
  if (!checked.ok) throw new Error('the example fixture does not validate');
  team = checked.team;
  standing = verifiedOf(checked.team, example, dir, NOW);
  updateState(join(dir, '.agents'), (state) => {
    state.sessions['acme-web'] = { ...emptySession(), watch: { pid: 1, heartbeat: '2026-10-03T14:09:00Z' } };
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(socks, { recursive: true, force: true });
  rmSync(altSocks, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function live(processes?: Record<string, PaneProcesses | null>): Live {
  return {
    running: true,
    agents: [agent('claude-coordinator-acme', 'w1', 'working'), agent('deepseek-acme', 'w3'), agent('codex-acme', 'w2', 'idle', 'codex')],
    workspaces: [],
    screens: {},
    ...(processes ? { processes } : {}),
  };
}

// The comparison's own route input: the store home, and the state folder and root `team status`
// reads the seat's launch-effective settings and held-frame marks under.
const route = () => ({ dir: join(dir, '.agents'), root: dir, home });

function rows(live: Live, sockets: string | readonly string[] = socks) {
  return compare(team, 'acme-web', emptySession(), live, NOW, team.watch, sockets, false, undefined, undefined, route()).rows;
}

/** The live world with the coordinator's own pane processes, keyed by the pane the fixture's own
 *  agent names: a scene never writes a pane id of its own. */
function coordinatorLive(): Live {
  const world = live();
  const pane = world.agents.find((one) => one.name === 'claude-coordinator-acme')?.pane ?? '';
  return live({ [pane]: processes(SESSION_PID) });
}

/** This build's generated settings file for the seat, declaring `crossSessionInbound` as given.
 *  Backdated so a socket written after it stands as the newer file (`inboundIsLive`). */
function declareSeat(seat: string, policy: string | null = 'accept'): string {
  const path = cliHookSettingsPath(join(dir, '.agents'), 'acme-web', seat);
  if (path === null) throw new Error(`the fixture declares no settings path for ${seat}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ crossSessionInbound: policy }));
  const past = new Date(NOW.getTime() - 60_000);
  utimesSync(path, past, past);
  return path;
}

/** The seat opts in to the socket in its team file: since 2026-11-17 the socket is an opt-in the
 *  team file declares (`inbound: accept`), and a launch's own accept authorizes nothing alone. */
function optInSocket(seat: string): void {
  const text = readFileSync(file, 'utf8').replace(`    name: ${seat}\n`, `    name: ${seat}\n    inbound: accept\n`);
  writeFileSync(file, text);
  const checked = validateTeamFile(text);
  if (!checked.ok) throw new Error('the opted-in fixture does not validate');
  team = checked.team;
  standing = verifiedOf(checked.team, text, dir, NOW);
}

test('a claude-code seat whose launch admits a socket, and whose pane carries one, reads socket', () => {
  optInSocket('claude-coordinator-acme');
  declareSeat('claude-coordinator-acme');
  writeFileSync(join(socks, `${String(SESSION_PID)}.sock`), '');
  const found = rows(live({ 'w1:p1': processes(SESSION_PID) })).find((row) => row.name === 'claude-coordinator-acme');
  expect(found?.reach).toBe('socket');
});

function setFixtureOrder(order: string[]): void {
  const text = readFileSync(file, 'utf8').replace('    name: claude-coordinator-acme\n',
    `    name: claude-coordinator-acme\n    delivery_order: [${order.join(', ')}]\n`);
  writeFileSync(file, text);
  const checked = validateTeamFile(text);
  if (!checked.ok) throw new Error('the ordered fixture does not validate');
  team = checked.team;
  standing = verifiedOf(team, text, dir, NOW);
}

function eligibleSocket(): void {
  optInSocket('claude-coordinator-acme');
  declareSeat('claude-coordinator-acme');
  writeFileSync(join(socks, `${String(SESSION_PID)}.sock`), '');
}

test('a live eligible socket excluded by the resolved order reads drop', () => {
  eligibleSocket(); setFixtureOrder(['drop']);
  expect(rows(coordinatorLive()).find(row => row.name === 'claude-coordinator-acme')?.reach).toBe('drop');
});

test('an inherited project drop-only order also excludes an otherwise live socket', () => {
  eligibleSocket();
  upsertProject(home, 'fixture', { name: 'Fixture', teams: [teamIdOf(dir)], deliveryOrder: ['drop'], at: NOW.toISOString() });
  upsertTeam(home, teamIdOf(dir), { project: team.project, session: 'acme-web', root: dir, projectId: 'fixture' });
  expect(rows(coordinatorLive()).find(row => row.name === 'claude-coordinator-acme')?.reach).toBe('drop');
});

test('an unreadable delivery chain reads unknown with a reason, never an eligible socket', async () => {
  eligibleSocket();
  upsertProject(home, 'fixture', { name: 'Fixture', teams: [teamIdOf(dir)] });
  writeFileSync(join(home, '.config', 'team', 'projects.yaml'), 'projects: [invalid\n');
  const found = rows(coordinatorLive()).find(row => row.name === 'claude-coordinator-acme');
  const reason = found?.reachReason;
  if (typeof reason !== 'string') throw new Error('the unknown route needs a string reason');
  expect(found?.reach).toBe('unknown');
  expect(reason).toContain('project');
  const table = await status(coordinatorLive());
  expect(cellOf(table.out, 'claude-coordinator-acme', 'REACH')).toBe('unknown');
  expect(table.out).toContain('reach unknown');
  const json = JSON.parse((await status(coordinatorLive(), '--json')).out);
  expect(json.rows.find((row: { name: string }) => row.name === 'claude-coordinator-acme'))
    .toMatchObject({ reach: 'unknown', reach_reason: reason });
});

test('the active adapter uses channel or drop instead of an eligible socket', () => {
  eligibleSocket(); setFixtureOrder(['socket', 'drop']);
  expect(activate(dir, { home, build: 'fixture', actors: () => [{ kind: 'daemon', name: 'fixture-daemon', pid: process.pid, build: 'fixture', level: 3 }] }).kind).toBe('activated');
  const read = () => rows(coordinatorLive()).find(row => row.name === 'claude-coordinator-acme')?.reach;
  expect(read()).toBe('drop');
  const dropDir = seatMailDirIn(join(dir, '.agents'), 'acme-web', 'claude-coordinator-acme');
  mkdirSync(dropDir, { recursive: true });
  expect(writeListener(dropDir, { v: 1, seat: 'claude-coordinator-acme', session: 'acme-web', root: dir,
    cli: 'claude-code', pid: process.pid, ts: new Date().toISOString(), channel: true, level: 3 })).toBe(true);
  expect(read()).toBe('channel');
});

// The two folders discovery walks: the temp folder's own and `/tmp/cc-socks`, where this Mac's
// sessions were seen to write while `tmpdir()` answered the per-user folder.
test('a socket that sits only in the fallback folder also reads socket', () => {
  optInSocket('claude-coordinator-acme');
  declareSeat('claude-coordinator-acme');
  writeFileSync(join(altSocks, `${String(SESSION_PID)}.sock`), '');
  const found = rows(live({ 'w1:p1': processes(SESSION_PID) }), [socks, altSocks]).find((row) => row.name === 'claude-coordinator-acme');
  expect(found?.reach).toBe('socket');
});

test('a claude-code seat with no socket file in its pane reads drop', () => {
  const found = rows(live({ 'w1:p1': processes(SESSION_PID) })).find((row) => row.name === 'claude-coordinator-acme');
  expect(found?.reach).toBe('drop');
});

test('a socket with no accepting declaration behind it reads drop: the word is the send\'s own gate', () => {
  // The pane carries a live socket, but the seat's effective settings declare nothing, so the send
  // would never dial it. Status must not promise the route the walk refuses.
  writeFileSync(join(socks, `${String(SESSION_PID)}.sock`), '');
  const found = rows(coordinatorLive()).find((row) => row.name === 'claude-coordinator-acme');
  expect(found?.reach).toBe('drop');
});

test('a seat whose settings declare hold reads drop though its pane carries a socket', () => {
  declareSeat('claude-coordinator-acme', 'hold');
  writeFileSync(join(socks, `${String(SESSION_PID)}.sock`), '');
  const found = rows(coordinatorLive()).find((row) => row.name === 'claude-coordinator-acme');
  expect(found?.reach).toBe('drop');
});

test('a seat whose box held a frame reads drop until its declaration is re-confirmed', () => {
  // The send would not dial again on the same word, so the row says `drop`; rewriting the
  // declaration (or restarting the host) is what puts the socket back in reach.
  const settings = declareSeat('claude-coordinator-acme');
  const seatRoute = route();
  const seat = 'claude-coordinator-acme';
  const launch = team.seats.find((one) => one.name === seat)?.launch ?? '';
  const declaration = declaredInboundOf({ ...seatRoute, session: 'acme-web', seat, launch });
  expect(declaration.source).toBe(settings);
  recordHeldSocket(heldSocketPath(seatRoute.dir, 'acme-web', seat), declaration, NOW);
  writeFileSync(join(socks, `${String(SESSION_PID)}.sock`), '');
  const found = rows(coordinatorLive()).find((row) => row.name === seat);
  expect(found?.reach).toBe('drop');
});

test('a pane the terminal host could not read, and a pane it never listed, read drop', () => {
  const found = rows(live({ 'w1:p1': null })).filter((row) => row.name === 'claude-coordinator-acme' || row.name === 'deepseek-acme');
  expect(found.map((row) => row.reach)).toEqual(['drop', 'drop']);
});

test('a Codex seat predicts its native route rather than another CLI socket', () => {
  writeFileSync(join(socks, `${String(CODEX_PID)}.sock`), '');
  const found = rows(live({ 'w2:p1': processes(CODEX_PID) })).find((row) => row.name === 'codex-acme');
  expect(found?.reach).toBe('native');
});

test('a stopped seat with no pane is typed', () => {
  const found = rows(live()).find((row) => row.name === 'grok-acme');
  expect(found?.state).toBe('stopped');
  expect(found?.reach).toBe('typed');
});

const sources = (current: Live): StatusSources => ({ home, live: () => current, branch: () => 'main', standing: () => standing, now: () => NOW });

async function status(current: Live, ...argv: string[]) {
  const io = testIo(dir, { kind: 'owner' });
  const code = await runStatus(['--file', file, ...argv], io, sources(current));
  return { code, out: io.out, err: io.err };
}

/** One cell of the plain table, found by its header name rather than by position: the WAKE cell
 *  follows REACH, so the last column is not the reach word. */
function cellOf(out: string, seat: string, column: string): string {
  const lines = out.split('\n');
  const heads = (lines.find((line) => line.trimStart().startsWith('SEAT ')) ?? '').trim().split(/\s{2,}/);
  const row = lines.find((line) => line.trimStart().startsWith(`${seat} `)) ?? '';
  return row.trim().split(/\s{2,}/)[heads.indexOf(column)] ?? '';
}

test('the plain table prints each active seat\'s reach under its own header, and its wake after', async () => {
  // The scene carries differences (agents the state never launched), so the table is what is
  // pinned here, not the exit code. Stopped seats are hidden from the default table.
  const { out } = await status(live({ 'w1:p1': processes(SESSION_PID) }));
  expect(cellOf(out, 'claude-coordinator-acme', 'REACH')).toBe('drop');
  expect(cellOf(out, 'codex-acme', 'REACH')).toBe('native');
  expect(out.split('\n').find((candidate) => candidate.trimStart().startsWith('grok-acme '))).toBeUndefined();
});

test('--json carries the same predicted reach as the table', async () => {
  const { out } = await status(live({ 'w1:p1': processes(SESSION_PID) }), '--json');
  const doc = JSON.parse(out) as { rows: Record<string, unknown>[] };
  // REACH is the shared sender plan's prediction in both renderings.
  for (const row of doc.rows) {
    expect(typeof row.reach).toBe('string');
    expect(Object.keys(row).filter((key) => key !== 'seen').sort()).toEqual(['model', 'name', 'pane', 'reach', 'seat_condition', 'seat_state', 'seat_state_source', 'seat_wake', 'state', 'state_text']);
    if ('seen' in row) expect(typeof row.seen).toBe('boolean');
  }
});
