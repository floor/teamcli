import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readTeamConfig } from '../../src/file/team-config.ts';
import { placedDevLead } from '../../src/dev_mode.ts';
import { runForget } from '../../src/commands/forget.ts';
import { registerAgent } from '../../src/registry/agents.ts';
import { seatDropDir } from '../../src/queue/mail-tree.ts';
import { appendHistory } from '../../src/send/history.ts';
import { RECORD_KIND, signRecord, writeRecord } from '../../src/send/record.ts';
import { getTeam, teamIdOf, upsertTeam } from '../../src/registry/teams.ts';
import { gitEnv, testIo } from '../helpers.ts';

const NOW = new Date('2026-12-03T23:52:26Z');
// gitEnv() drops the host's identity variables, so the fixture names its own committer.
const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
const PLACED = { kind: 'seat', name: 'lead', session: 'acme', pane: 'w1:p1' } as const;
const fixtures: string[] = [];
afterEach(() => {
  for (const base of fixtures.splice(0)) rmSync(base, { force: true, recursive: true });
});

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'forget-stale-')));
  fixtures.push(base);
  const home = join(base, 'home');
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(home, '.config', 'team', 'settings.yaml'), 'team-config.source: file\n');
  function recorded(project: string, at: string, entity: string | null = 'acme', unborn = false, parent = base) {
    const root = join(parent, project);
    const dir = join(root, '.agents');
    mkdirSync(dir, { recursive: true });
    const text = `format: 1
project: ${project}
${entity === null ? '' : `entity: ${entity}\n`}coordinator: lead
operator: lead
trust:
  - ${entity === null ? '~/.config/team/lobby' : `~/.config/team/lobbies/${entity}`}
  - ${root}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`;
    writeFileSync(join(dir, 'team.yaml'), text);
    const git = (...args: string[]) => execFileSync('git', [...IDENTITY, ...args], { cwd: root, env: gitEnv(), stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('add', '.agents/team.yaml');
    if (!unborn) {
      git('commit', '-qm', 'team fixture');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    } else {
      git('rm', '--cached', '.agents/team.yaml');
      writeFileSync(join(root, '.git', 'info', 'exclude'), '.agents/team.yaml\n');
      writeFileSync(join(dir, 'bus.pid'), '123\n');
    }
    const id = teamIdOf(root);
    upsertTeam(home, id, { root, project, entity, session: project, lifecycle: 'stopped', at });
    return { root, dir, id, project, git };
  }
  const main = recorded('acme', NOW.toISOString());
  const lead = registerAgent(home, {
    name: 'lead', signing: { model: 'Claude Opus', version: '5.5', role: 'coordinator' },
    lab: 'anthropic', cli: 'claude-code', launcher: null, launch: 'claude', mcp: [], skills: [],
    reach: { team: main.id, seat: 'lead', session: 'acme', pane: 'w1:p1', address: null },
    lifecycle: 'running', by: 'team up',
  });
  upsertTeam(home, main.id, {
    lifecycle: 'running', roster: [{ seat: 'lead', agent: lead.id, role: 'coordinator', leads: true }],
  });
  writeFileSync(join(main.dir, 'team.state.json'), JSON.stringify({
    format: 1, sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'w1:p1' } }, worktrees: {} } },
  }));
  const soak = recorded('delivery-soak', '2026-11-05T00:00:00Z', 'acme', true);
  const old = recorded('test-056', '2026-10-30T00:00:00Z');
  const sources = { home, now: () => NOW, sessionState: (session: string) => session === 'acme' ? 'running' as const : 'stopped' as const };
  function io(caller: Parameters<typeof testIo>[1] = PLACED) {
    const line = testIo(main.root, caller);
    line.env = { TEAMCLI_DEV_MODE: '1' };
    return line;
  }
  const loaded = readTeamConfig(main.root, { home });
  expect(loaded.ok, loaded.ok ? '' : JSON.stringify(loaded.errors)).toBe(true);
  expect(placedDevLead(io(), home, (root) => root === main.root)).not.toBeNull();
  return { home, main, soak, old, recorded, sources, io };
}

test('the main orchestrator previews and forgets two inactive same-entity teams', async () => {
  const { home, soak, old, sources, io } = world();
  const keys = [soak.project, old.project];
  const preview = io();
  expect(await runForget([...keys, '--dry-run'], preview, sources), preview.err).toBe(0);
  for (const team of [soak, old]) {
    expect(preview.out).toContain(team.project);
    expect(getTeam(home, team.id)).not.toBeNull();
    expect(existsSync(join(team.dir, 'team.log'))).toBe(false);
  }
  expect(preview.out).toContain('no unread mail');
  expect(preview.out).toContain('no outstanding claims');
  expect(preview.out).toContain('no unpublished work');
  const real = io();
  expect(await runForget(keys, real, sources), real.err).toBe(0);
  expect(real.err).toContain('dev mode');
  for (const team of [soak, old]) {
    expect(getTeam(home, team.id)).toBeNull();
    expect(existsSync(join(team.dir, 'team.yaml'))).toBe(true);
    expect(readFileSync(join(team.dir, 'team.log'), 'utf8')).toContain('no unread mail');
  }
});

test('one target with a live session keeps both records', async () => {
  const { home, soak, old, sources, io } = world();
  const attempt = io();
  expect(await runForget([soak.project, old.project], attempt, {
    ...sources, sessionState: (name) => name === old.project ? 'running' : sources.sessionState(name),
  })).toBe(1);
  expect(attempt.err).toContain('session test-056 is running');
  expect(getTeam(home, soak.id)).not.toBeNull();
  expect(getTeam(home, old.id)).not.toBeNull();
});

test('an unpublished worktree change does not get the stale-team dev-mode lift', async () => {
  const { home, soak, sources, io } = world();
  mkdirSync(join(soak.root, 'scratch'));
  writeFileSync(join(soak.root, 'scratch', 'unpublished'), 'keep my work');
  const attempt = io();
  expect(await runForget([soak.project, '--dry-run'], attempt, sources)).toBe(1);
  expect(attempt.err).toContain('uncommitted files');
  expect(getTeam(home, soak.id)).not.toBeNull();
});

test('test-056 keeps waiting mail even when its running registry entry is stale', async () => {
  const { home, old, sources, io } = world();
  const id = '29087534-28df-4c46-88ee-d5a549d5a077';
  registerAgent(home, {
    name: 'lead', signing: { model: 'Claude Opus', version: '5.5', role: 'coordinator' },
    lab: 'anthropic', cli: 'claude-code', launcher: null, launch: 'claude', mcp: [], skills: [],
    reach: { team: old.id, seat: 'lead', session: old.project, pane: 'w1:p1', address: null },
    lifecycle: 'running', by: 'team up',
  });
  const dir = join(seatDropDir(old.root, old.project, 'lead'), 'archive', '2026-10', 'unread');
  mkdirSync(dir, { recursive: true });
  const mail = signRecord({
    kind: RECORD_KIND, id, to: 'lead', to_id: null, root: old.root, session: old.project,
    at: '2026-10-30T00:00:00Z', body: 'fixture message', from: 'owner', from_id: null,
    rule: 'the owner', thread: id,
  }, home);
  expect(writeRecord(dir, mail).ok).toBe(true);
  const attempt = io();
  expect(await runForget([old.project, '--dry-run'], attempt, sources)).toBe(1);
  expect(attempt.err).toContain('unread mail for lead');
  expect(getTeam(home, old.id)).not.toBeNull();
});

test('same entity, main placement and dev mode must all be proven', async () => {
  const { home, soak, recorded, sources, io } = world();
  const foreign = recorded('foreign', '2026-10-30T00:00:00Z', 'elsewhere');
  for (const [name, attempt] of [
    [foreign.project, io()],
    [soak.project, io({ ...PLACED, pane: 'w2:p1' })],
    [soak.project, io({ kind: 'unplaced', reason: 'outside a seat' })],
  ] as const) {
    expect(await runForget([name, '--dry-run'], attempt, sources)).toBe(1);
    expect(attempt.out).toBe('');
  }
  const off = io();
  off.env = {};
  expect(await runForget([soak.project], off, sources)).toBe(1);
  expect(getTeam(home, soak.id)).not.toBeNull();
});

test('a fresh event or an old open claim keeps the target', async () => {
  const { home, old, sources, io } = world();
  const events = join(old.dir, 'events.jsonl');
  for (const [event, why] of [
    [{ kind: 'work.claimed', ts: '2026-10-30T00:00:00Z', seat: 'lead' }, 'outstanding work claim'],
    [{ kind: 'seat.working', ts: NOW.toISOString(), seat: 'lead' }, 'less than 14 days ago'],
  ] as const) {
    writeFileSync(events, JSON.stringify(event) + '\n');
    const attempt = io();
    expect(await runForget([old.project, '--dry-run'], attempt, sources)).toBe(1);
    expect(attempt.err).toContain(why);
    expect(getTeam(home, old.id)).not.toBeNull();
  }
});

test('a changed terminal state after preview leaves the whole batch registered', async () => {
  const { home, soak, old, sources, io } = world();
  let oldReads = 0;
  const attempt = io();
  expect(await runForget([soak.project, old.project], attempt, {
    ...sources, sessionState: (name) => name === old.project && ++oldReads > 1 ? 'running' : sources.sessionState(name),
  })).toBe(1);
  expect(attempt.err).toContain('session test-056 is running');
  expect(getTeam(home, soak.id)).not.toBeNull();
  expect(getTeam(home, old.id)).not.toBeNull();
});

test('an unpublished commit in a linked worktree blocks the proof', async () => {
  const { home, old, sources, io } = world();
  const linked = join(dirname(old.root), 'seat-worktree');
  old.git('worktree', 'add', '--detach', linked, 'HEAD');
  writeFileSync(join(linked, 'private.txt'), 'unpublished fixture');
  execFileSync('git', ['add', 'private.txt'], { cwd: linked, env: gitEnv(), stdio: 'ignore' });
  execFileSync('git', [...IDENTITY, 'commit', '-qm', 'unpublished fixture'], { cwd: linked, env: gitEnv(), stdio: 'ignore' });
  const attempt = io();
  expect(await runForget([old.project, '--dry-run'], attempt, sources)).toBe(1);
  expect(attempt.err).toContain('has unpushed commits');
  expect(getTeam(home, old.id)).not.toBeNull();
});

test('legacy teams without an entity inherit the placed main team only within its checkout', async () => {
  const { home, main, recorded, sources, io } = world();
  const inside = recorded('legacy-soak', '2026-11-05T00:00:00Z', null, true, main.root);
  const outside = recorded('elsewhere-soak', '2026-11-05T00:00:00Z', null, true, `${main.root}-sibling`);
  const preview = io();
  expect(await runForget([inside.project, '--dry-run'], preview, sources), preview.err).toBe(0);
  expect(preview.out).toContain(inside.project);
  expect(getTeam(home, inside.id)?.entity).toBeNull();

  const denied = io();
  expect(await runForget([inside.project, outside.project], denied, sources)).toBe(1);
  expect(denied.err).toContain('elsewhere-soak: an entity-less team must be inside the main team’s checkout');
  expect(getTeam(home, inside.id)).not.toBeNull();

  const wrongPane = io({ ...PLACED, pane: 'w9:p1' });
  expect(await runForget([inside.project, '--dry-run'], wrongPane, sources)).toBe(1);
  expect(wrongPane.err).toContain('could not prove the main lead on its recorded pane');

  const forget = io();
  expect(await runForget([inside.project], forget, sources), forget.err).toBe(0);
  expect(getTeam(home, inside.id)).toBeNull();
});

test('test-056 reports system notice IDs without turning them into work or new activity', async () => {
  const { home, old, sources, io } = world();
  const dir = seatDropDir(old.root, old.project, 'lead');
  mkdirSync(dir, { recursive: true });
  const notices = [
    { id: 'a0000000-0000-5000-a000-000000000001', from: 'runtime', rule: "the team's unread-message report" },
    { id: 'a0000000-0000-4000-a000-000000000002', from: 'daemon', rule: "the daemon's drops-archive notice" },
    { id: 'a0000000-0000-4000-a000-000000000003', from: 'daemon', rule: "the daemon's seat-status notice" },
  ];
  const deposit = (notice: (typeof notices)[number], fromId: string | null = null) => {
    const signed = signRecord({
      ...notice, kind: RECORD_KIND, to: 'lead', to_id: null, root: old.root, session: old.project,
      at: NOW.toISOString(), body: 'redacted fixture notice', from_id: fromId, thread: notice.id,
    }, home);
    expect(writeRecord(dir, signed).ok).toBe(true);
  };
  for (const notice of notices) deposit(notice);
  writeFileSync(join(old.dir, 'events.jsonl'), JSON.stringify({
    kind: 'message.staged', ts: NOW.toISOString(), record_id: notices[1]!.id,
  }) + '\n');
  expect(appendHistory(old.project, old.root, home, {
    ts: NOW.toISOString(), from: 'daemon', to: 'lead', body: 'redacted fixture notice',
    id: notices[1]!.id, outcome: 'delivered',
  }).ok).toBe(true);

  const preview = io();
  expect(await runForget([old.project, '--dry-run'], preview, sources), preview.err).toBe(0);
  expect(preview.out).toContain('ignored unread system notices');
  for (const { id } of notices) {
    expect(preview.out).toContain(id);
    expect(existsSync(join(dir, id))).toBe(true);
  }
  expect(existsSync(join(old.dir, 'team.log'))).toBe(false);

  const seatId = 'a0000000-0000-4000-a000-000000000004';
  deposit({ ...notices[0]!, id: seatId }, 'agt_123456789abc');
  const denied = io();
  expect(await runForget([old.project], denied, sources)).toBe(1);
  expect(denied.err).toContain('unread mail for lead');
  expect(getTeam(home, old.id)).not.toBeNull();
  rmSync(join(dir, seatId));

  const humanId = 'a0000000-0000-4000-a000-000000000005';
  deposit({ id: humanId, from: 'owner', rule: "the team's unread-message report" });
  const deniedHuman = io();
  expect(await runForget([old.project], deniedHuman, sources)).toBe(1);
  expect(deniedHuman.err).toContain('unread mail for lead');
  rmSync(join(dir, humanId));

  const forget = io();
  expect(await runForget([old.project], forget, sources), forget.err).toBe(0);
  const audit = readFileSync(join(old.dir, 'team.log'), 'utf8');
  for (const { id } of notices) {
    expect(audit).toContain(id);
    expect(existsSync(join(dir, id))).toBe(true);
  }
});
