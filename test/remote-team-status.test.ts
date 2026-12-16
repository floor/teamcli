// Red-first tests for read-only `team status --machine <node> --team <team>` routed through
// `remote-main team-status`, direct SSH read refusal guidance, and reworded remote-main
// owner-reserved seat-config refusals. Synthetic fixtures only; no SSH or live panes.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runRemoteMain, type RemoteMainSources } from '../src/commands/remote-main.ts';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { COMMAND_GATES } from '../src/permissions/map.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { approvalStanding } from '../src/store/store.ts';
import { testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-13T21:15:00Z');
const SSH: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 39, name: 'sshd' }, { pid: 1, name: 'systemd' }];
const LOCAL: Process[] = [{ pid: 40, name: 'zsh' }, { pid: 1, name: 'launchd' }];
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeWorld(options: { main?: boolean; entity?: string; project?: string } = {}) {
  const main = options.main ?? false;
  const entity = options.entity ?? 'acme';
  const project = options.project ?? (main ? entity : 'web');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'remote-team-status-')));
  roots.push(base);
  const home = join(base, 'home');
  const root = join(base, project);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  const file = join(root, '.agents', 'team.yaml');
  const yaml = `format: 1
project: ${project}
entity: ${entity}
session: ${project}
coordinator: chief
operator: chief
workspace:
  mode: shared
trust:
  - ${root}
  - ${lobby}
seats:
  - name: chief
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: helper
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
  writeFileSync(file, yaml);
  updateState(join(root, '.agents'), (state) => {
    state.sessions[project] = emptySession();
    for (const seat of ['chief', 'helper']) {
      state.sessions[project]!.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
    }
  });
  upsertTeam(home, teamIdOf(root), {
    project,
    root,
    entity,
    session: project,
    lobby,
    lifecycle: 'running',
    roster: ['chief', 'helper'].map((seat, i) => ({
      seat,
      agent: `agt_${project}_${i}`,
      role: i === 0 ? 'coordinator' : 'implementer',
      ...(i === 0 ? { leads: true } : {}),
    })),
  });
  if (main) {
    expect(
      writePolicySet(home, { level: 'entity', target: entity, name: 'alarm-sources', value: 'server=account@server' }, { now: NOW }).ok,
    ).toBe(true);
  }
  const io = (caller: Caller = { kind: 'seat', name: 'chief', pane: 'pane-chief', session: project }) => testIo(root, caller);
  const statusSources = (extra: Partial<StatusSources> = {}): StatusSources => ({
    home,
    now: () => NOW,
    live: () => ({ running: false, agents: [], workspaces: [], screens: {}, processes: {}, foreground: {} }),
    branch: () => 'main',
    standing: (r) => approvalStanding(r, home),
    ...extra,
  });
  return { base, home, root, file, project, entity, io, statusSources };
}

function sshIo(w: ReturnType<typeof makeWorld>, overSsh = true) {
  const io = w.io({ kind: 'unplaced', reason: 'remote caller' });
  io.callerSources = () => ({
    ancestors: () => (overSsh ? SSH : LOCAL),
    agents: () => null,
    paneRootPid: () => null,
    env: overSsh ? { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' } : {},
    stdinIsTTY: false,
  });
  if (overSsh) io.env = { ...io.env, SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' };
  return io;
}

async function makeServerWorld(teamEntity = 'acme') {
  const w = makeWorld({ entity: teamEntity, project: 'web' });
  const store = seatOwner(w.home);
  const args = ['allow', '--entity', 'acme', '--seat', 'chief@acme', '--from-machine', defaultMachineName()];
  const ask = w.io({ kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...args, '--request'], ask, { home: w.home, now: () => NOW, ownerSeatStore: { ...store, available: () => false } }),
    ask.err,
  ).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(ask.out)?.[1] ?? '';
  expect(approveOwnerAction(w.home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = w.io({ kind: 'owner-no-tty' });
  expect(
    await runRemoteMain([...args, '--approval', id], apply, { home: w.home, now: () => NOW, ownerSeatStore: store }),
    apply.err,
  ).toBe(0);

  const sources: RemoteMainSources = {
    home: w.home,
    ownerSeatStore: store,
    now: () => NOW,
    statusRunner: (argv, io, overrides) => runStatus(argv, io, w.statusSources(overrides)),
  };
  const statusWords = (team = 'web', extra: string[] = []) => [
    'team-status', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(), '--team', team, ...extra,
  ];
  return { ...w, store, sources, statusWords };
}

describe('remote read-only team status via remote-main', () => {
  test('placed entity main routes team status --machine <node> --team <team> [--json] to remote-main team-status', async () => {
    expect(COMMAND_GATES['remote-main:team-status']).toMatchObject({ kind: 'any-caller' });
    const w = makeWorld({ main: true });
    let capturedTarget = '';
    let capturedArgs: readonly string[] = [];
    const io = w.io();
    const code = await runStatus(
      ['--machine', 'server', '--team', 'web', '--json'],
      io,
      w.statusSources({
        remoteRun: (target, args) => {
          capturedTarget = target;
          capturedArgs = args;
          return { ok: true, code: 0, stdout: '{"project":"web"}\n', stderr: '' };
        },
      }),
    );
    expect(code, io.err).toBe(0);
    expect(capturedTarget).toBe('account@server');
    expect(capturedArgs).toEqual([
      'team-status', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(), '--team', 'web', '--json',
    ]);
    expect(io.out).toContain('"project":"web"');
  });

  test('entity main reads synthetic remote team status (plain and --json) without writing anything', async () => {
    const s = await makeServerWorld('acme');
    const before = readFileSync(s.file, 'utf8');
    const lastValid = join(s.root, '.agents', 'team.last-valid.yaml');

    const plainIo = sshIo(s, true);
    const plainCode = await runRemoteMain(s.statusWords('web'), plainIo, s.sources);
    expect([0, 1]).toContain(plainCode);
    expect(plainIo.out).toContain('team web');
    expect(plainIo.err).toBe('');

    const jsonIo = sshIo(s, true);
    const jsonCode = await runRemoteMain(s.statusWords('web', ['--json']), jsonIo, s.sources);
    expect([0, 1]).toContain(jsonCode);
    const doc = JSON.parse(jsonIo.out) as { project?: string; rows?: Array<{ name: string }> };
    expect(doc.project).toBe('web');
    expect(doc.rows?.map((r) => r.name)).toEqual(['chief', 'helper']);

    expect(readFileSync(s.file, 'utf8')).toBe(before);
    expect(existsSync(lastValid)).toBe(false);
  });

  test('non-main callers are refused locally before SSH and remotely on non-SSH ancestry', async () => {
    const w = makeWorld({ main: true });
    for (const caller of [
      { kind: 'owner' },
      { kind: 'unplaced', reason: 'no pane' },
      { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' },
      { kind: 'seat', name: 'chief', pane: 'foreign-pane', session: 'acme' },
    ] as Caller[]) {
      const io = w.io(caller);
      let called = false;
      const code = await runStatus(
        ['--machine', 'server', '--team', 'web'],
        io,
        w.statusSources({
          remoteRun: () => {
            called = true;
            throw new Error('non-main caller must be refused before SSH');
          },
        }),
      );
      expect(code).not.toBe(0);
      expect(called).toBe(false);
    }

    const ordinary = makeWorld({ main: false });
    const ordIo = ordinary.io();
    expect(
      await runStatus(['--machine', 'server', '--team', 'web'], ordIo, ordinary.statusSources({
        remoteRun: () => { throw new Error('ordinary team lead must not route'); },
      })),
    ).not.toBe(0);

    const s = await makeServerWorld('acme');
    const localIo = sshIo(s, false);
    const localCode = await runRemoteMain(s.statusWords('web'), localIo, s.sources);
    expect(localCode).toBe(1);
    expect(localIo.err).toContain('ssh');
  });

  test('a team belonging to a different entity is refused by remote-main team-status', async () => {
    const s = await makeServerWorld('other-entity');
    const io = sshIo(s, true);
    const code = await runRemoteMain(s.statusWords('web'), io, s.sources);
    expect(code).toBe(1);
    expect(io.err).toContain('acme');
    expect(io.out).toBe('');
  });

  test.each([false, true])('direct remote status refusal names the missing proof and supported readers (json=%s)', async (json) => {
    const w = makeWorld({ entity: 'acme', project: 'web' });
    const io = sshIo(w, true);
    const code = await runStatus(json ? ['--json'] : [], io, w.statusSources());
    expect(code).toBe(2);
    const message = json ? JSON.parse(io.out).error.message : io.err;
    expect(message).toContain('not yours to read');
    expect(message).toContain('verified owner identity bound to this request');
    expect(message).toContain('a terminal alone is insufficient');
    expect(message).toContain('ask the entity main orchestrator to run `team status --machine <node> --team <team>`');
    expect(message).toContain('authorized one-team observer client grant');
    if (json) expect(JSON.parse(io.out).error.code).toBe('status.not-yours');
  });

  test('reworded remote-main refusal for owner-reserved seat names the seat, field, owner, and --request', async () => {
    const s = await makeServerWorld('acme');
    const io = sshIo(s, true);
    const code = await runRemoteMain(
      [
        'seat-config-set', '--entity', 'acme', '--as', 'chief@acme', '--from-machine', defaultMachineName(),
        '--team', 'web', '--seat', 'chief', '--value', JSON.stringify({ label: 'Changed' }),
      ],
      io,
      s.sources,
    );
    expect(code).toBe(1);
    expect(io.err).not.toContain('local config editor');
    expect(io.err).toContain('chief');
    expect(io.err).toContain('seats.chief.label');
    expect(io.err).toContain('owner');
    expect(io.err).toContain('--request');
  });
});
