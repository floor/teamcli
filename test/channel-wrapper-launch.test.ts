// floor/teamcli#769: a claude-code seat launched via a wrapper script (no literal
// --dangerously-load-development-channels in launch) walks `channel` on an active adapter root
// when and only when its live listener itself reports `channel: true`, while channel:false,
// omitted channel, channel_launch:false (flag-dropped), and withdrawn channels stay drop-only.
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { realHost, runSend, type SendHost } from '../src/commands/send.ts';
import { listenerKeyOf, offerAckFolder } from '../src/comms/offer.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writeListener, type InboxListener } from '../src/mcp/inbox.ts';
import { ACTOR_LEVEL, activate, type FloorActor } from '../src/queue/floor.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { STATE_FILE, writeAtomic } from '../src/state.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { fixtureBase, testIo } from './helpers.ts';

const base = realpathSync(fixtureBase('.wrapper-channel-'));
let serial = 0;
const fresh = (label: string): string => {
  const dir = join(base, `${label}-${serial++}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
afterAll(() => rmSync(base, { recursive: true, force: true }));

function initGit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

const WRAPPER_LAUNCH = 'zsh ~/.config/team/floor/tools/as-account.sh zsh ~/.config/team/floor/tools/claude-kimi.sh';

function makeScene(label: string, opts: { channel?: boolean; channelLaunch?: boolean; withdrawn?: boolean }) {
  const dir = fresh(label);
  const home = join(dir, 'home');
  const repo = join(dir, 'proj');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  initGit(repo);
  const now = new Date();
  keyOf(home);
  const teamId = teamIdOf(repo);

  const worker = registerAgent(home, {
    name: 'worker',
    signing: { model: 'Kimi', version: 'K3', role: 'builder' },
    lab: 'test',
    cli: 'claude-code',
    launcher: null,
    launch: WRAPPER_LAUNCH,
    reach: { team: teamId, seat: 'worker', session: 'proj', pane: 'fixture-pane-1', address: join(dir, 'worker.sock') },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'test',
  });

  const yaml = [
    'format: 1',
    'project: proj',
    'entity: floor',
    'coordinator: worker',
    'operator: worker',
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - role: coordinator',
    '    name: worker',
    '    cli: claude-code',
    '    vendor: moonshot',
    '    model: Kimi',
    '    version: "K3"',
    `    launch: ${WRAPPER_LAUNCH}`,
  ].join('\n') + '\n';
  mkdirSync(join(repo, '.agents'), { recursive: true });
  writeFileSync(join(repo, '.agents', 'team.yaml'), yaml);
  const checked = validateTeamFile(yaml);
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  writeApproval(storePath('proj', repo, home), { approval: approvalOf(checked.team, repo, now), file: yaml }, [], home);

  writeFileSync(join(home, '.config', 'team', 'teams.yaml'), `teams:\n  "${teamId}":\n    project: proj\n    project_id: null\n    entity: floor\n    session: proj\n    root: ${repo}\n    roster:\n      - { agent: ${worker.id}, seat: worker, role: coordinator, leads: true }\n    lifecycle: running\n    provenance: { registered_by: test, registered_at: "${now.toISOString()}", updated_at: "${now.toISOString()}" }\n`);

  writeAtomic(join(repo, '.agents', STATE_FILE), JSON.stringify({
    format: 1,
    sessions: {
      proj: {
        session: 'proj',
        seats: {
          worker: {
            pane: 'fixture-pane-1',
            workspace: 'ws1',
            start_cwd: repo,
            status: 'idle',
            agent: 'claude',
            cli: 'claude-code',
            launch: WRAPPER_LAUNCH,
            ...(opts.channelLaunch === false ? { channel_launch: false } : {}),
          },
        },
      },
    },
  }, null, 2));

  const daemon: FloorActor = { kind: 'daemon', name: 'daemon', pid: 1, build: 'b', level: ACTOR_LEVEL };
  const activated = activate(repo, { home, build: 'b', actors: () => [daemon], now: () => now });
  if (activated.kind !== 'activated') throw new Error(activated.kind === 'failed' ? activated.why : activated.kind);

  const dropDir = join(repo, '.agents', 'send-drops', 'proj', 'worker');
  mkdirSync(dropDir, { recursive: true });
  const listener: InboxListener = {
    v: 1,
    seat: 'worker',
    session: 'proj',
    root: realpathSync(repo),
    cli: 'claude-code',
    pid: process.pid,
    ts: now.toISOString(),
    version: '0.5.26',
    build: '2'.repeat(16),
    head: '2'.repeat(40),
    level: ACTOR_LEVEL,
    ...(opts.channel !== undefined ? { channel: opts.channel as true } : {}),
  };
  writeListener(dropDir, listener);

  if (opts.withdrawn) {
    const key = listenerKeyOf(listener);
    const acks = offerAckFolder(dropDir, key)!;
    const livenessDir = join(dirname(dirname(acks)), '.channel-liveness');
    mkdirSync(livenessDir, { recursive: true });
    writeFileSync(join(livenessDir, `${basename(acks)}.json`), JSON.stringify({
      v: 1,
      withdrawn: { at: now.getTime() - 1_000, id: '11111111-1111-4111-8111-111111111111' },
    }));
  }

  const sendHost: SendHost = {
    ...realHost,
    home,
    now: () => now,
    agents: () => [{ name: 'worker', pane: 'fixture-pane-1', cli: 'claude-code', session: 'proj' }],
    build: () => ({ version: '0.5.26', build: '2'.repeat(16), head: '2'.repeat(40), builtAt: now.getTime() }),
  };

  return { dir, home, repo, sendHost };
}

describe('wrapper-script launch channel detection (#769)', () => {
  test('wrapper launch + channel:true listener walks channel', async () => {
    const s = makeScene('wrapper-channel-true', { channel: true });
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    const code = await runSend(['worker', 'hello', '--dry-run', '--json'], io, s.sendHost);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc.delivery)).toBe(true);
  });

  test('wrapper launch + channel:false listener stays drop only', async () => {
    const s = makeScene('wrapper-channel-false', { channel: false });
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    const code = await runSend(['worker', 'hello', '--dry-run', '--json'], io, s.sendHost);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc.delivery)).toBe(false);
  });

  test('wrapper launch + listener without channel field stays drop only', async () => {
    const s = makeScene('wrapper-channel-absent', {});
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    const code = await runSend(['worker', 'hello', '--dry-run', '--json'], io, s.sendHost);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc.delivery)).toBe(false);
  });

  test('wrapper launch + channel:true still refuses when flag-dropped or withdrawn', async () => {
    const dropped = makeScene('wrapper-dropped', { channel: true, channelLaunch: false });
    const io1 = testIo(dropped.repo, { kind: 'owner' });
    io1.env = { HOME: dropped.home };
    expect(await runSend(['worker', 'hello', '--dry-run', '--json'], io1, dropped.sendHost)).toBe(0);
    const doc1 = JSON.parse(io1.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc1.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc1.delivery)).toBe(false);

    const withdrawn = makeScene('wrapper-withdrawn', { channel: true, withdrawn: true });
    const io2 = testIo(withdrawn.repo, { kind: 'owner' });
    io2.env = { HOME: withdrawn.home };
    expect(await runSend(['worker', 'hello', '--dry-run', '--json'], io2, withdrawn.sendHost)).toBe(0);
    const doc2 = JSON.parse(io2.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc2.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc2.delivery)).toBe(false);
  });

  test('declared wrapper launch + runtime launch_line with dev-channel flag + no live listener reports no live inbox listener', async () => {
    const s = makeScene('wrapper-no-listener', {});
    // Remove the listener and write a runtime launch_line that carries the dev-channel flag
    rmSync(join(s.repo, '.agents', 'send-drops', 'proj', 'worker', '.inbox-listener'), { force: true });
    writeAtomic(join(s.repo, '.agents', STATE_FILE), JSON.stringify({
      format: 1,
      sessions: {
        proj: {
          session: 'proj',
          seats: {
            worker: {
              pane: 'fixture-pane-1',
              workspace: 'ws1',
              start_cwd: s.repo,
              status: 'idle',
              agent: 'claude',
              cli: 'claude-code',
              launch_line: `${WRAPPER_LAUNCH} --dangerously-load-development-channels server:team-inbox`,
              channel_launch: true,
            },
          },
        },
      },
    }, null, 2));
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    expect(await runSend(['worker', 'hello', '--dry-run', '--json'], io, s.sendHost)).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean; reason?: string }> };
    const ch = doc.delivery.find((d) => d.leg === 'channel');
    expect(ch?.eligible).toBe(false);
    expect(ch?.reason).toContain('no live inbox listener');
  });
});
