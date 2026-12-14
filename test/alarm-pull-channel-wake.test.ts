// Only synthetic homes, signed peer exports and an in-process MCP client. No network or panes.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { alarmPublicKeyPem } from '../src/alarms/outbox.ts';
import { runAlarms } from '../src/commands/alarms.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import { admitChannelDelivery } from '../src/mcp/channel-admit.ts';
import { CHANNEL_PUSH_GRACE_MS } from '../src/mcp/channel.ts';
import { listenerPath } from '../src/mcp/inbox.ts';
import { runMcpServe } from '../src/mcp/serve.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { seatDropDir } from '../src/queue/mail-tree.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { signMainMessage, type SignedMainMessage } from '../src/remote-main/outbox.ts';
import { pulledMessageId } from '../src/remote-main/pull.ts';
import { readRecord } from '../src/send/record.ts';
import { testIo } from './helpers.ts';
import { world } from './send-native-fixtures.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const ID = 'd83c4b65-0000-4000-8000-000000000001';
const FLAG = '--dangerously-load-development-channels server:team-inbox';

function fixture() {
  const local = world(); const peer = world();
  cleanups.push(local.cleanup, peer.cleanup);
  function team(project: string): string {
    const root = project === 'acme' ? local.root : join(local.root, '..', project);
    mkdirSync(join(root, '.agents'), { recursive: true });
    if (root !== local.root) execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: ${project}
entity: acme
coordinator: lead
operator: lead
session: ${project}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude ${FLAG}
`);
    const agent = registerAgent(local.home, {
      name: 'lead', signing: { model: 'Test', version: '1', role: 'coordinator' },
      lab: 'test', cli: 'claude-code', launcher: null, launch: `claude ${FLAG}`,
      reach: { team: teamIdOf(root), seat: 'lead', session: project, pane: `pane-${project}`, address: null },
      mcp: [], skills: [], lifecycle: 'running', by: 'owner',
    });
    upsertTeam(local.home, teamIdOf(root), {
      project, entity: 'acme', root, session: project, lobby: '', lobbies: { [project]: '' },
      roster: [{ seat: 'lead', agent: agent.id, role: 'coordinator', leads: true }],
    });
    writeFileSync(join(root, '.agents', 'team.state.json'), JSON.stringify({
      format: 1, sessions: { [project]: { seats: { lead: { stage: 'ready', pane: `pane-${project}` } }, worktrees: {} } },
    }));
    return root;
  }
  team('acme'); const root = team('widgets');
  const phase = (value: 'build' | 'milestone') => {
    const written = writePolicySet(local.home, { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'cycle', value }, { now: new Date() });
    if (!written.ok) throw new Error(written.why);
  };
  phase('build');
  const message = signMainMessage(peer.home, {
    v: 1, kind: 'main-message', id: ID, entity: 'acme', seat: 'lead', project: 'widgets-worker',
    to_seat: 'lead', to_team: 'widgets', at: new Date().toISOString(), machine: 'peer',
    body: 'Work-Kind: merge\nSynthetic ready message',
  });
  const pull = async (messages: SignedMainMessage[] = [message]) => {
    const io = testIo(root, { kind: 'owner' });
    const key = alarmPublicKeyPem(peer.home);
    const code = await runAlarms(['pull', '--node', 'peer', '--from', 'test@peer', '--json'], io, {
      home: local.home, now: () => new Date(),
      remote: () => ({ ok: true, stdout: JSON.stringify({ public_key: key, alarms: [] }) }),
      remoteMain: (_target, args) => ({ ok: true, code: 0, stderr: '', stdout: JSON.stringify(
        args[0] === 'export' ? { allowed: true, public_key: key, teams: ['widgets-worker'], messages } : { acked: messages.length },
      ) }),
    });
    expect(code, io.err).toBe(0);
    return JSON.parse(io.out);
  };
  const dropDir = seatDropDir(root, 'widgets', 'lead');
  const id = pulledMessageId('peer', ID);
  const payload = () => {
    const read = readRecord(join(dropDir, id), id);
    if (!read.ok || read.record === null) throw new Error('no synthetic imported record');
    return read.record.payload;
  };
  const admits = (overrides = {}) => {
    const loaded = readTeamConfigForMail(root, { home: local.home });
    if (!loaded.ok) throw new Error('synthetic team cannot be read');
    return admitChannelDelivery({ home: local.home, root, session: 'widgets', seat: 'lead', team: loaded.team, payload: { ...payload(), ...overrides } });
  };
  return { local, peer, root, pull, message, dropDir, id, payload, admits, phase };
}

function feed() {
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => { finish = resolve; });
  const output: Record<string, any>[] = [];
  return {
    lines: (async function* () {
      yield JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
      yield JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await ended;
    })(),
    write: (line: string) => { output.push(JSON.parse(line)); },
    end: () => finish(),
    notifications: () => output.filter((line) => line.method === 'notifications/claude/channel'),
  };
}

async function until(predicate: () => boolean, ms = CHANNEL_PUSH_GRACE_MS) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(predicate()).toBe(true);
}

test('an admitted alarm-pull import pushes the project lead channel within the local wake bound, once', async () => {
  const at = fixture(); const client = feed();
  const io = testIo(at.root, { kind: 'seat', name: 'lead', pane: 'pane-widgets', session: 'widgets' });
  const serving = runMcpServe({ seat: 'lead', session: 'widgets' }, io, client, { home: at.local.home });
  try {
    await until(() => existsSync(listenerPath(at.dropDir)));
    const start = Date.now();
    const result = await at.pull();
    expect(result.machines[0].main[0].imported).toBe(1);
    await until(() => client.notifications().length === 1, Math.max(1, CHANNEL_PUSH_GRACE_MS - (Date.now() - start)));
    expect(client.notifications()[0]?.params.content).toContain('Synthetic ready message');
    expect(at.admits()).toEqual({ ok: true, rule: "a seat of the entity's team on another machine, pulled by the alarm pull" });
    expect((await at.pull()).machines[0].main[0].already).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(client.notifications()).toHaveLength(1);
  } finally { client.end(); expect(await serving, io.err).toBe(0); }
});

test('refused remote signatures, entities and destinations produce no record or channel wake', async () => {
  const at = fixture();
  const foreign = signMainMessage(at.peer.home, { ...at.message.payload, entity: 'elsewhere' });
  const wrongTarget = signMainMessage(at.peer.home, { ...at.message.payload, to_seat: 'worker' });
  const result = await at.pull([{ ...at.message, signature: '00' }, foreign, wrongTarget]);
  expect(result.machines[0].main[0].refused).toHaveLength(3);
  expect(existsSync(join(at.dropDir, at.id))).toBe(false);
});

test('pulled channel admission binds the source proof, pin, body, destination and current team', async () => {
  const at = fixture(); await at.pull();
  expect(at.admits().ok).toBe(true);
  for (const patch of [{ body: 'forged' }, { from: 'lead@forged (peer)' }, { to: 'worker' }, { to_id: null }, { session: 'elsewhere' }, { root: at.peer.root }, { subject: 'forged' }]) {
    expect(at.admits(patch).ok, JSON.stringify(patch)).toBe(false);
  }
  const proof = at.payload().remote_import!;
  expect(at.admits({ remote_import: undefined }).ok).toBe(false);
  expect(at.admits({ remote_import: { ...proof, message: { ...at.message, signature: '00' } } }).ok).toBe(false);
  expect(at.admits({ remote_import: { ...proof, body_sha256: '0'.repeat(64) } }).ok).toBe(false);
  const teamPath = join(at.root, '.agents', 'team.yaml');
  const team = readFileSync(teamPath, 'utf8');
  writeFileSync(teamPath, team.replace('entity: acme', 'entity: elsewhere'));
  expect(at.admits().ok).toBe(false);
  writeFileSync(teamPath, team);
  const pin = join(machineConfigDir(at.local.home), 'alarm-pins', 'peer.json');
  const originalPin = readFileSync(pin, 'utf8');
  unlinkSync(pin);
  expect(at.admits().ok).toBe(false);
  writeFileSync(pin, originalPin);
  writeFileSync(pin, JSON.stringify({ public_key: alarmPublicKeyPem(at.local.home), pinned_at: new Date().toISOString() }));
  expect(at.admits().ok).toBe(false);
});

test('review work during build is refused before import and cannot wake the channel', async () => {
  const at = fixture();
  const review = signMainMessage(at.peer.home, { ...at.message.payload, body: 'Work-Kind: review\nSynthetic review' });
  const result = await at.pull([review]);
  expect(result.machines[0].main[0].imported).toBe(0);
  expect(result.machines[0].main[0].refused[0]).toContain('review');
  expect(existsSync(join(at.dropDir, at.id))).toBe(false);
  at.phase('milestone');
  expect((await at.pull([review])).machines[0].main[0].imported).toBe(1);
  expect(at.admits().ok).toBe(true);
  at.phase('build');
  expect(at.admits().ok).toBe(false);
});
