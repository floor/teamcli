// Entity main orchestrator sets `<entity>.worktrees` and `<entity>.root` locally and over
// `team config set <entity>.worktrees <folder> --machine <node>` ->
// `team remote-main entity-config-set`.
// Other entity keys (names.*, reminders, rules) and `trust` stay owner-only.
// Synthetic fixtures only: injected RemoteMainRun and fake owner-seat store.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { runConfig } from '../src/commands/config.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import { entityFolders } from '../src/entities.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { testIo, type TestIo } from './helpers.ts';
import { seatOwner, type FakeStore } from './helpers/owner-seat.ts';

const NOW = new Date('2026-12-11T18:50:00.000Z');
const MAC = defaultMachineName();
const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];
const LOCAL_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'login' },
  { pid: 1, name: 'launchd' },
];

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function makeTeam(dir: string, home: string, project: string, seats: string[], entity = 'acme'): string {
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  const seatLines = seats
    .map(
      (seat, i) =>
        `  - role: ${i === 0 ? 'coordinator' : 'implementer'}\n    name: ${seat}\n    cli: claude-code\n    vendor: test\n    model: Test\n    version: "1"\n    launch: claude\n`,
    )
    .join('');
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    `format: 1\nproject: ${project}\nentity: ${entity}\ncoordinator: ${seats[0]}\noperator: ${seats[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\nseats:\n${seatLines}`,
  );
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[project] ??= emptySession());
    for (const seat of seats) sess.seats[seat] = { stage: 'ready', pane: `pane-${seat}` };
  });
  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: null,
    session: project,
    root,
    lobby,
    lobbies: { [project]: lobby },
    roster: seats.map((seat, i) => ({
      seat,
      agent: `agt_${project}_${i}`,
      role: i === 0 ? 'coordinator' : 'implementer',
      ...(i === 0 ? { leads: true } : {}),
    })),
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return root;
}

function seatIo(cwd: string, session: string, seat: string): TestIo {
  const caller: Caller = { kind: 'seat', name: seat, session, pane: `pane-${seat}` };
  return testIo(cwd, caller);
}

function sshIo(cwd: string, overSsh = true): TestIo {
  const io = testIo(cwd, {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  } as Caller);
  io.callerSources = (): CallerSources => ({
    ancestors: () => (overSsh ? SSH_CHAIN : LOCAL_CHAIN),
    agents: () => null,
    paneRootPid: () => null,
    env: {},
    stdinIsTTY: false,
  });
  return io;
}

async function allowRemoteMainOnServer(
  home: string,
  cwd: string,
  entity: string,
  seat: string,
  fromMachine: string,
): Promise<{ store: FakeStore }> {
  const store: FakeStore = seatOwner(home);
  const words = ['allow', '--entity', entity, '--seat', seat, '--from-machine', fromMachine];
  const asked = testIo(cwd, { kind: 'owner-no-tty' });
  const pendingStore = { ...store, available: () => false };
  expect(await runRemoteMain([...words, '--request'], asked, { home, now: () => NOW, ownerSeatStore: pendingStore }), asked.err).toBe(0);
  const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(asked.out)?.[1] ?? '';
  expect(approveOwnerAction(home, id, 'oui', store, NOW)).toMatchObject({ ok: true });
  const apply = testIo(cwd, { kind: 'owner-no-tty' });
  expect(await runRemoteMain([...words, '--approval', id], apply, { home, now: () => NOW, ownerSeatStore: store }), apply.err).toBe(0);
  return { store };
}

describe('entity folder keys (local and remote)', () => {
  test('placed entity main sets <entity>.worktrees and <entity>.root locally with no card', async () => {
    const dir = tempDir('entity-folder-local-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const headRoot = makeTeam(dir, home, 'acme', ['lead', 'builder']);
    const wtDir = join(dir, 'acme-worktrees');
    const rootDir = join(dir, 'acme-projects');

    const ioWt = seatIo(headRoot, 'acme', 'lead');
    const codeWt = await runConfig(['set', 'acme.worktrees', wtDir], ioWt, { home, now: () => NOW });
    expect(codeWt, `${ioWt.out}\n${ioWt.err}`).toBe(0);
    expect(ioWt.out).toContain('set acme.worktrees');

    const ioRoot = seatIo(headRoot, 'acme', 'lead');
    const codeRoot = await runConfig(['set', 'acme.root', rootDir], ioRoot, { home, now: () => NOW });
    expect(codeRoot, `${ioRoot.out}\n${ioRoot.err}`).toBe(0);
    expect(ioRoot.out).toContain('set acme.root');

    const folders = entityFolders(home, 'acme');
    expect(folders.ok).toBe(true);
    if (folders.ok) {
      expect(folders.worktrees).toBe(wtDir);
      expect(folders.root).toBe(rootDir);
    }
  });

  test('entity main is refused for names.*, reminders, rules, and trust locally', async () => {
    const dir = tempDir('entity-folder-refuse-keys-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const headRoot = makeTeam(dir, home, 'acme', ['lead', 'builder']);

    for (const argv of [
      ['set', 'acme.names.unique', 'team'],
      ['set', 'acme.names.auto', 'off'],
      ['set', 'acme.names.pool', 'greek-myth'],
      ['set', 'acme.reminders', '[]'],
      ['set', 'acme.rules', '["keep it brief"]'],
      ['set', 'trust', `["${headRoot}"]`],
    ]) {
      const io = seatIo(headRoot, 'acme', 'lead');
      const code = await runConfig(argv, io, { home, now: () => NOW });
      expect(code, `expected refusal for ${argv.join(' ')}`).toBe(1);
    }
  });

  test('non-coordinator seat and child-team lead are refused locally', async () => {
    const dir = tempDir('entity-folder-non-coord-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const headRoot = makeTeam(dir, home, 'acme', ['lead', 'builder']);
    const childRoot = makeTeam(dir, home, 'widget', ['lead', 'builder']);
    const wtDir = join(dir, 'acme-worktrees');

    const builderIo = seatIo(headRoot, 'acme', 'builder');
    expect(await runConfig(['set', 'acme.worktrees', wtDir], builderIo, { home, now: () => NOW })).toBe(1);

    const childLeadIo = seatIo(childRoot, 'widget', 'lead');
    expect(await runConfig(['set', 'acme.worktrees', wtDir], childLeadIo, { home, now: () => NOW })).toBe(1);
  });

  test('entity main refuses relative path and path inside another team checkout', async () => {
    const dir = tempDir('entity-folder-validate-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const headRoot = makeTeam(dir, home, 'acme', ['lead', 'builder']);
    const otherRoot = makeTeam(dir, home, 'widget', ['lead']);

    const relIo = seatIo(headRoot, 'acme', 'lead');
    expect(await runConfig(['set', 'acme.worktrees', 'relative/wt'], relIo, { home, now: () => NOW })).toBe(1);

    const insideIo = seatIo(headRoot, 'acme', 'lead');
    const insideCode = await runConfig(['set', 'acme.worktrees', join(otherRoot, 'sub')], insideIo, { home, now: () => NOW });
    expect(insideCode, `${insideIo.out}\n${insideIo.err}`).toBe(1);
    expect(insideIo.err).toContain('widget');
  });

  test('Mac entity main forwards --machine with exact argv, refuses non-coordinator, other keys, and owner flags', async () => {
    const dir = tempDir('entity-folder-mac-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const headRoot = makeTeam(dir, home, 'acme', ['lead', 'builder']);
    const childRoot = makeTeam(dir, home, 'widget', ['lead']);
    const wrote = writePolicySet(home, { level: 'entity', target: 'acme', name: 'alarm-sources', value: 'worker-1=acme@10.0.0.10' }, { now: NOW });
    if (!wrote.ok) throw new Error(wrote.why);

    const seen: Array<{ target: string; argv: readonly string[] }> = [];
    const remoteRun = (target: string, argv: readonly string[]) => {
      seen.push({ target, argv });
      return { ok: true as const, code: 0, stdout: 'set acme.worktrees: /srv/acme/worktrees\n', stderr: '' };
    };

    const io = seatIo(headRoot, 'acme', 'lead');
    const code = await runConfig(
      ['set', 'acme.worktrees', '/srv/acme/worktrees', '--machine', 'worker-1'],
      io,
      { home, now: () => NOW, remoteRun },
    );
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    expect(seen).toEqual([
      {
        target: 'acme@10.0.0.10',
        argv: [
          'entity-config-set',
          '--entity', 'acme',
          '--as', 'lead@acme',
          '--from-machine', MAC,
          '--key', 'worktrees',
          '--value', '/srv/acme/worktrees',
        ],
      },
    ]);

    // Non-coordinator / child-team lead refused
    const childIo = seatIo(childRoot, 'widget', 'lead');
    expect(
      await runConfig(['set', 'acme.worktrees', '/srv/acme/worktrees', '--machine', 'worker-1'], childIo, { home, now: () => NOW, remoteRun }),
    ).toBe(1);

    // Other entity keys and trust refused
    for (const path of ['acme.names.unique', 'acme.rules', 'trust']) {
      const badKeyIo = seatIo(headRoot, 'acme', 'lead');
      expect(
        await runConfig(['set', path, '/srv/acme/worktrees', '--machine', 'worker-1'], badKeyIo, { home, now: () => NOW, remoteRun }),
      ).toBe(1);
    }

    // Owner flags refused
    for (const extra of [['--request'], ['--approval', 'req_1'], ['--general', 'g.json', '--key', 'k.pem']]) {
      const flagIo = seatIo(headRoot, 'acme', 'lead');
      expect(
        await runConfig(['set', 'acme.worktrees', '/srv/acme/worktrees', '--machine', 'worker-1', ...extra], flagIo, { home, now: () => NOW, remoteRun }),
      ).toBe(2);
    }
  });

  test('server remote-main entity-config-set writes worktrees when admitted, refuses --for, unadmitted, other keys, and inside-checkout', async () => {
    const dir = tempDir('entity-folder-server-');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const teamRoot = makeTeam(dir, home, 'widget', ['lead']);
    const wtDir = join(dir, 'srv-worktrees');
    const { store } = await allowRemoteMainOnServer(home, dir, 'acme', 'lead@acme', MAC);

    const okIo = sshIo(dir, true);
    const okCode = await runRemoteMain(
      [
        'entity-config-set',
        '--entity', 'acme',
        '--as', 'lead@acme',
        '--from-machine', MAC,
        '--key', 'worktrees',
        '--value', wtDir,
      ],
      okIo,
      { home, now: () => NOW, ownerSeatStore: store },
    );
    expect(okCode, `${okIo.out}\n${okIo.err}`).toBe(0);
    const folders = entityFolders(home, 'acme');
    expect(folders.ok).toBe(true);
    if (folders.ok) expect(folders.worktrees).toBe(wtDir);

    // --for refused
    const forIo = sshIo(dir, true);
    expect(
      await runRemoteMain(
        [
          'entity-config-set',
          '--entity', 'acme',
          '--as', 'lead@acme',
          '--for', 'lead@widget',
          '--from-machine', MAC,
          '--key', 'worktrees',
          '--value', wtDir,
        ],
        forIo,
        { home, now: () => NOW, ownerSeatStore: store },
      ),
    ).toBe(2);

    // Unadmitted (local, no sshd) refused
    const localIo = sshIo(dir, false);
    expect(
      await runRemoteMain(
        [
          'entity-config-set',
          '--entity', 'acme',
          '--as', 'lead@acme',
          '--from-machine', MAC,
          '--key', 'worktrees',
          '--value', wtDir,
        ],
        localIo,
        { home, now: () => NOW, ownerSeatStore: store },
      ),
    ).toBe(1);

    // Non-folder keys refused
    for (const badKey of ['names.unique', 'rules', 'reminders', 'trust']) {
      const badIo = sshIo(dir, true);
      expect(
        await runRemoteMain(
          [
            'entity-config-set',
            '--entity', 'acme',
            '--as', 'lead@acme',
            '--from-machine', MAC,
            '--key', badKey,
            '--value', wtDir,
          ],
          badIo,
          { home, now: () => NOW, ownerSeatStore: store },
        ),
      ).toBe(1);
    }

    // Inside another team's checkout refused
    const insideIo = sshIo(dir, true);
    expect(
      await runRemoteMain(
        [
          'entity-config-set',
          '--entity', 'acme',
          '--as', 'lead@acme',
          '--from-machine', MAC,
          '--key', 'worktrees',
          '--value', join(teamRoot, 'wt'),
        ],
        insideIo,
        { home, now: () => NOW, ownerSeatStore: store },
      ),
    ).toBe(1);
  });
});
