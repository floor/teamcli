// Project alarms pulled from another machine go to the project's grand orchestrator on this
// machine; alarms from teams with no project or old-format alarms without `in_project` go to the
// entity main orchestrator; `team alarms list` lets the entity main inspect all pulled alarms on
// request without being woken for project alarms.
// Synthetic fixtures only: injected RemoteRun, no network or real credentials.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ackAlarms, alarmPublicKeyPem, queueAlarm } from '../src/alarms/outbox.ts';
import { alarmsForExport } from '../src/alarms/export.ts';
import { alarmNoticeId, runAlarms, type AlarmsSources } from '../src/commands/alarms.ts';
import { resolveLobby } from '../src/lobby/gate.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { queueRemoteAlarm } from '../src/watch/status-events.ts';
import { createPublicKey } from 'node:crypto';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-11T18:35:00.000Z');
const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

function makeTeam(dir: string, home: string, project: string, leadSeat: string, opts: { entity?: string; projectId?: string | null } = {}): string {
  const entity = opts.entity ?? 'acme';
  const root = join(dir, project);
  mkdirSync(join(root, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const lobby = resolveLobby(home, { entity });
  mkdirSync(lobby, { recursive: true });
  upsertTeam(home, teamIdOf(root), {
    project,
    entity,
    projectId: opts.projectId ?? null,
    session: project,
    root,
    lobby,
    lobbies: { [project]: lobby },
    roster: [{
      agent: `agt_${createHash('sha256').update(`${project}/${leadSeat}`).digest('hex').slice(0, 12)}`,
      seat: leadSeat,
      role: 'coordinator',
      leads: true,
    }],
    lifecycle: 'running',
    at: NOW.toISOString(),
  });
  return root;
}

function makeRemote(srvHome: string): AlarmsSources['remote'] {
  return (_target, args) => {
    if (args[0] === 'export') {
      const publicKey = alarmPublicKeyPem(srvHome);
      const alarms = alarmsForExport(srvHome, NOW, createPublicKey(publicKey));
      return { ok: true, stdout: JSON.stringify({ format: 1, machine: 'server', public_key: publicKey, alarms }) };
    }
    if (args[0] === 'ack') {
      const ids = args.slice(1).filter((a) => !a.startsWith('-'));
      const acked = ackAlarms(srvHome, ids, NOW);
      return { ok: true, stdout: JSON.stringify({ format: 1, acked }) };
    }
    return { ok: false, why: `unexpected ${args.join(' ')}` };
  };
}

describe('project alarm routing on alarm pull', () => {
  test('project team alarm goes to grand orchestrator; non-project and old-format alarms go to entity main; entity main can list all via team alarms list', async () => {
    const srvDir = tempDir('par-srv-');
    const srvHome = join(srvDir, 'home');
    mkdirSync(srvHome, { recursive: true });
    const srvProjTeamRoot = makeTeam(srvDir, srvHome, 'widgets-opt', 'lead', { entity: 'acme', projectId: 'widgets' });
    const srvSoloTeamRoot = makeTeam(srvDir, srvHome, 'solo-team', 'lead', { entity: 'acme', projectId: null });

    const macDir = tempDir('par-mac-');
    const macHome = join(macDir, 'home');
    mkdirSync(macHome, { recursive: true });
    const macMainRoot = makeTeam(macDir, macHome, 'acme', 'chief', { entity: 'acme', projectId: null });
    const macGrandRoot = makeTeam(macDir, macHome, 'widgets', 'grand', { entity: 'acme', projectId: 'widgets' });

    // 1. Project team alarm (queued through queueRemoteAlarm -> carries signed in_project: 'widgets')
    expect(queueRemoteAlarm({
      home: srvHome,
      root: srvProjTeamRoot,
      project: 'widgets-opt',
      seat: 'worker-1',
      id: 'evt-proj-1',
      text: 'widgets-opt: worker-1 idle with unread mail',
      at: NOW.toISOString(),
    })).toBe(true);

    // 2. Team with no project (projectId: null -> no in_project)
    expect(queueRemoteAlarm({
      home: srvHome,
      root: srvSoloTeamRoot,
      project: 'solo-team',
      seat: 'worker-2',
      id: 'evt-solo-1',
      text: 'solo-team: worker-2 idle with unread mail',
      at: NOW.toISOString(),
    })).toBe(true);

    // 3. Old-format alarm with no in_project field (and a team name not in any project)
    expect(queueAlarm(srvHome, {
      id: 'evt-legacy-1',
      entity: 'acme',
      project: 'legacy-team',
      seat: 'worker-3',
      text: 'legacy-team: old format alarm',
      at: NOW.toISOString(),
    })).toBe('queued');

    // Pull on the Mac
    const pullIo = testIo(macMainRoot, { kind: 'owner' });
    const code = await runAlarms(
      ['pull', '--node', 'server', '--from', 'acme@server', '--json'],
      pullIo,
      { home: macHome, now: () => NOW, remote: makeRemote(srvHome) },
    );
    expect(code, pullIo.err).toBe(0);

    const mainDir = seatDropDir(macMainRoot, 'acme', 'chief');
    const grandDir = seatDropDir(macGrandRoot, 'widgets', 'grand');

    // Project team alarm -> grand orchestrator ONLY (never wakes entity main)
    expect(existsSync(join(grandDir, alarmNoticeId('server', 'evt-proj-1')))).toBe(true);
    expect(existsSync(join(mainDir, alarmNoticeId('server', 'evt-proj-1')))).toBe(false);

    // Non-project team alarm -> entity main ONLY
    expect(existsSync(join(mainDir, alarmNoticeId('server', 'evt-solo-1')))).toBe(true);
    expect(existsSync(join(grandDir, alarmNoticeId('server', 'evt-solo-1')))).toBe(false);

    // Old-format alarm (no in_project) -> entity main ONLY
    expect(existsSync(join(mainDir, alarmNoticeId('server', 'evt-legacy-1')))).toBe(true);
    expect(existsSync(join(grandDir, alarmNoticeId('server', 'evt-legacy-1')))).toBe(false);

    // Entity main can list ALL pulled alarms on request via `team alarms list --json`
    const listIo = testIo(macMainRoot, { kind: 'seat', name: 'chief', pane: 'pane-chief', session: 'acme' });
    const listCode = await runAlarms(
      ['list', '--json'],
      listIo,
      { home: macHome, now: () => NOW, remote: makeRemote(srvHome) },
    );
    expect(listCode, listIo.err).toBe(0);
    const listed = JSON.parse(listIo.out) as { alarms?: Array<{ id: string; recipient: string; in_project?: string | null }> };
    expect(listed.alarms?.map((a) => a.id).sort()).toEqual(['evt-legacy-1', 'evt-proj-1', 'evt-solo-1']);
    expect(listed.alarms?.find((a) => a.id === 'evt-proj-1')).toMatchObject({ recipient: 'grand@widgets', in_project: 'widgets' });
    expect(listed.alarms?.find((a) => a.id === 'evt-solo-1')).toMatchObject({ recipient: 'chief@acme' });
    expect(listed.alarms?.find((a) => a.id === 'evt-legacy-1')).toMatchObject({ recipient: 'chief@acme' });
  });
});
