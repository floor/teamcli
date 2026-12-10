// floor/teamcli#768: on an active Claude adapter root, a live MCP channel listener started under
// a previous build at a compatible delivery level (level >= ACTOR_LEVEL) must still be walked as
// a live `channel` route across local installs and daemon restarts (unless flag-dropped or
// withdrawn). An incompatible (< ACTOR_LEVEL) stale listener stays refused.
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { realHost, runSend, type SendHost } from '../src/commands/send.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { ACTOR_LEVEL, activate, type FloorActor } from '../src/queue/floor.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { STATE_FILE, writeAtomic } from '../src/state.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { fixtureBase, testIo } from './helpers.ts';

const base = realpathSync(fixtureBase('.stale-channel-liveness-'));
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

function makeAdapterScene(label: string, opts: { listenerLevel?: number; channelLaunch?: boolean }) {
  const dir = fresh(label);
  const home = join(dir, 'home');
  const repo = join(dir, 'proj');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  initGit(repo);
  const now = new Date();
  keyOf(home);
  const teamId = teamIdOf(repo);

  const lead = registerAgent(home, {
    name: 'lead',
    signing: { model: 'M', version: '1', role: 'coordinator' },
    lab: 'test',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude --dangerously-load-development-channels server:team-inbox',
    reach: { team: teamId, seat: 'lead', session: 'proj', pane: 'fixture-pane-1', address: join(dir, 'lead.sock') },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'test',
  });

  const yaml = [
    'format: 1',
    'project: proj',
    'entity: floor',
    'coordinator: lead',
    'operator: lead',
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - role: coordinator',
    '    name: lead',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude --dangerously-load-development-channels server:team-inbox',
  ].join('\n') + '\n';
  mkdirSync(join(repo, '.agents'), { recursive: true });
  writeFileSync(join(repo, '.agents', 'team.yaml'), yaml);
  const checked = validateTeamFile(yaml);
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  writeApproval(storePath('proj', repo, home), { approval: approvalOf(checked.team, repo, now), file: yaml }, [], home);

  writeFileSync(join(home, '.config', 'team', 'teams.yaml'), `teams:\n  "${teamId}":\n    project: proj\n    project_id: null\n    entity: floor\n    session: proj\n    root: ${repo}\n    roster:\n      - { agent: ${lead.id}, seat: lead, role: coordinator, leads: true }\n    lifecycle: running\n    provenance: { registered_by: test, registered_at: "${now.toISOString()}", updated_at: "${now.toISOString()}" }\n`);

  writeAtomic(join(repo, '.agents', STATE_FILE), JSON.stringify({
    format: 1,
    sessions: {
      proj: {
        session: 'proj',
        seats: {
          lead: {
            pane: 'fixture-pane-1',
            workspace: 'ws1',
            start_cwd: repo,
            status: 'idle',
            agent: 'claude',
            cli: 'claude-code',
            launch: 'claude --dangerously-load-development-channels server:team-inbox',
            ...(opts.channelLaunch === false ? { channel_launch: false } : {}),
          },
        },
      },
    },
  }, null, 2));

  // Activate level-3 delivery floor so claudeAdapterRoot(...) is true
  const daemon: FloorActor = { kind: 'daemon', name: 'daemon', pid: 1, build: 'b', level: ACTOR_LEVEL };
  const activated = activate(repo, { home, build: 'b', actors: () => [daemon], now: () => now });
  if (activated.kind !== 'activated') throw new Error(activated.kind === 'failed' ? activated.why : activated.kind);

  const dropDir = join(repo, '.agents', 'send-drops', 'proj', 'lead');
  mkdirSync(dropDir, { recursive: true });
  writeListener(dropDir, {
    v: 1,
    seat: 'lead',
    session: 'proj',
    root: realpathSync(repo),
    cli: 'claude-code',
    pid: process.pid,
    ts: now.toISOString(),
    version: '0.5.25',
    build: '1'.repeat(16),
    head: '1'.repeat(40),
    channel: true,
    ...(opts.listenerLevel !== undefined ? { level: opts.listenerLevel } : {}),
  });

  const sendHost: SendHost = {
    ...realHost,
    home,
    now: () => now,
    agents: () => [{ name: 'lead', pane: 'fixture-pane-1', cli: 'claude-code', session: 'proj' }],
    build: () => ({ version: '0.5.26', build: '2'.repeat(16), head: '2'.repeat(40), builtAt: now.getTime() }),
  };

  return { dir, home, repo, sendHost };
}

describe('stale-build live Claude channel listener on active adapter root (#768)', () => {
  test('compatible ACTOR_LEVEL listener from previous build is walked as channel route', async () => {
    const s = makeAdapterScene('compat', { listenerLevel: ACTOR_LEVEL });
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    const code = await runSend(['lead', 'hello', '--dry-run', '--json'], io, s.sendHost);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc.delivery)).toBe(true);
  });

  test('incompatible (< ACTOR_LEVEL) stale listener is still excluded from channel walk', async () => {
    const s = makeAdapterScene('incompat', {});
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    const code = await runSend(['lead', 'hello', '--dry-run', '--json'], io, s.sendHost);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc.delivery)).toBe(false);
  });

  test('flag-dropped seat (channel_launch: false) is still excluded even with compatible listener', async () => {
    const s = makeAdapterScene('flag-dropped', { listenerLevel: ACTOR_LEVEL, channelLaunch: false });
    const io = testIo(s.repo, { kind: 'owner' });
    io.env = { HOME: s.home };
    const code = await runSend(['lead', 'hello', '--dry-run', '--json'], io, s.sendHost);
    expect(code, `${io.out}\n${io.err}`).toBe(0);
    const doc = JSON.parse(io.out) as { delivery: Array<{ leg: string; eligible?: boolean }> };
    expect(doc.delivery.some((d) => d.leg === 'channel' && d.eligible === true), JSON.stringify(doc.delivery)).toBe(false);
  });
});
