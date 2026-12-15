// A real restart/send/recovery sequence with a synthetic terminal and app-server. No agent
// CLI, terminal host, network, owner home or credential store is read or started here.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRestart, type RestartSources } from '../src/commands/restart.ts';
import type { Launch } from '../src/commands/up.ts';
import { runSend } from '../src/commands/send.ts';
import { codexEndpointSocket } from '../src/launch/codex-endpoint.ts';
import { bindCodexSeatThread } from '../src/launch/codex-thread-binding.ts';
import { writeTeamText } from '../src/file/team-text.ts';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import { deliverTypedWake } from '../src/send/typed-wake.ts';
import { noteWakeDelivery } from '../src/send/wake-delivery-notice.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { findAgent, registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { stopIoFor } from './helpers/stop-io.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-15T22:40:00Z');
const THREAD = '019a1111-2222-7333-8444-555555555555';
const FRAME = readFileSync(new URL('./fixtures/codex/0.160.0/idle.txt', import.meta.url), 'utf8').replace('GPT-5.6-Terra medium', 'GPT-6.1-Sol xhigh');
const WORKING = readFileSync(new URL('./fixtures/codex/0.157.0/working.txt', import.meta.url), 'utf8');
const made: string[] = [];
afterEach(() => { for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true }); });

function world() {
  const base = mkdtempSync(join(tmpdir(), 'codex-wake-notice-')); made.push(base);
  const home = join(base, 'home');
  function team(project: string, names: string[]) {
    const root = join(base, project), dir = join(root, '.agents'); mkdirSync(dir, { recursive: true });
    const lobby = join(home, '.config/team/lobbies/acme'); mkdirSync(lobby, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv() });
    const text = `format: 1\nproject: ${project}\nentity: acme\ncoordinator: ${names[0]}\noperator: ${names[0]}\nsession: ${project}\nworkspace:\n  mode: shared\ntrust:\n  - ${lobby}\n  - ${root}\ndelivery_order: [drop]\nseats:\n` + names.map((name, i) =>
      `  - name: ${name}\n    role: ${i ? 'implementer' : 'coordinator'}\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    effort: ${name === 'worker' ? 'xhigh' : 'high'}\n    launch: codex -m gpt-6.1-sol\n`).join('');
    writeFileSync(join(dir, 'team.yaml'), text);
    expect(writeTeamText(join(dir, 'team.yaml'), text, { home, source: 'registry', create: true }).ok).toBe(true);
    const roster = names.map((name, i) => {
      const agent = registerAgent(home, { name, signing: { model: 'GPT Sol', version: '6.1', role: i ? 'implementer' : 'coordinator' },
        lab: 'fixture', cli: 'codex', launcher: null, launch: 'codex -m gpt-6.1-sol -c model_reasoning_effort=xhigh',
        seat_handle: name === 'worker' ? 'seat_0123456789ab' : undefined,
        reach: { team: teamIdOf(root), seat: name, session: project, pane: name === 'worker' ? 'fixture-pane-old' : `fixture-pane-${name}`, address: null,
          ...(name === 'worker' ? { agent_session: THREAD } : {}) }, mcp: [], skills: [], lifecycle: 'running', by: 'fixture' });
      return { agent: agent.id, seat: name, role: i ? 'implementer' : 'coordinator', leads: i === 0 };
    });
    upsertTeam(home, teamIdOf(root), { project, entity: 'acme', session: project, root, roster, lifecycle: 'running', at: NOW.toISOString() });
    return { root, dir };
  }
  team('acme', ['chief']); const { root, dir } = team('alpha', ['lead', 'worker']);
  expect(writePolicySet(home, { level: 'entity', target: 'acme', name: 'seat-effort-max', value: 'xhigh' }, { now: NOW }).ok).toBe(true);
  updateState(dir, state => { const session = state.sessions.alpha ??= emptySession(); session.seats.worker = {
    id: 'seat_0123456789ab', stage: 'ready', pane: 'fixture-pane-old', workspace: 'fixture-workspace-old', agent_session: THREAD,
    launch_line: 'codex -m gpt-6.1-sol -c model_reasoning_effort=xhigh', launched: { shell: 100, cli: [200] },
  }; });
  return { base, home, root, dir };
}

async function restarted() {
  const w = world(); let old = true, started = false, named = false; const commands: string[] = [];
  const agents = () => old ? [{ name: 'worker', agent: 'codex', pane: 'fixture-pane-old', workspace: 'fixture-workspace-old', cwd: w.root, status: 'idle', session: THREAD }]
    : started ? [{ name: named ? 'worker' : null, agent: 'codex', pane: 'fixture-pane-new', workspace: 'fixture-workspace-new', cwd: w.root, status: 'idle' }] : [];
  const closeWorkspace = () => { old = false; return true; };
  const launch = {
    sessionState: () => 'running', startServer: () => true, sessionUp: () => true,
    createWorkspace: () => ({ pane: 'fixture-pane-new', workspace: 'fixture-workspace-new' }),
    paneRun: (_s: string, _p: string, command: string) => { commands.push(command); started = true; return true; },
    renameAgent: () => { named = true; return true; }, closeWorkspace, agentPanes: () => agents().map(a => a.pane), agents,
    paneText: () => FRAME, typeText: () => true, pressEnter: () => true, agentStatus: () => 'idle', foreground: () => ['codex'],
    processInfo: (_s: string, pane: string) => pane === 'fixture-pane-old' ? { shell: 100, foreground: old ? [200] : [100] } : { shell: 300, foreground: [301] },
    processStartOf: (pid: number) => pid * 1000, sleep: async () => {}, now: () => NOW,
    codexEndpoint: { managed: async () => {
      const binding = 'prs_0123456789ab'; const endpoint = codexEndpointSocket(w.dir, 'alpha', 'worker', binding)!;
      updateState(w.dir, file => { const held = file.sessions.alpha!.seats.worker!; held.presence_binding = binding;
        held.codex_endpoint = { url: endpoint.url, binding, pid: 4242, started_at: NOW.toISOString(), config: ['-c', 'model_reasoning_effort="xhigh"'] }; });
      return { kind: 'up', url: endpoint.url, started: true };
    }, stop: () => ({ stopped: true }) },
  } as unknown as Launch;
  const down = { typeText: () => { throw new Error('restart must not type'); }, sendKey: () => false, pressEnter: () => false,
    agentPanes: () => agents().map(a => a.pane), closeWorkspace, stopSession: () => true, deleteSession: () => true, kill: () => true,
    stopIo: stopIoFor(w.dir, { running: () => old, end: () => { old = false; }, name: 'codex', processes: (pane, session) => launch.processInfo!(session, pane) }),
    sleep: async () => {}, now: () => NOW };
  const sources = { home: w.home, sessionRunning: () => true, sessionState: () => 'running', agents, workspaces: () => agents().map(a => ({ id: a.workspace })),
    alive: () => true, screen: () => ({ kind: 'idle' }), screenText: () => FRAME, status: () => 'idle', foreground: () => ['codex'], now: () => NOW,
    sleep: async () => {}, launch: down, upLaunch: launch, codexThreads: async () => ({ kind: 'read', ids: [] }),
    doctor: { version: () => '0.161.0', onPath: () => true, loggedIn: () => true, herdrVersion: () => '0.9.5', sessionRunning: () => true, now: () => NOW, home: w.home },
  } as unknown as RestartSources;
  const io = testIo(w.root, { kind: 'owner' }); io.env = {};
  expect(await runRestart(['worker'], io, sources), io.err + io.out).toBe(0);
  expect(commands.join('\n')).toContain('xhigh');
  const held = readState(w.dir).sessions.alpha!.seats.worker!;
  expect(held.codex_endpoint).toBeDefined(); expect(held.agent_session).toBe(THREAD);
  return { ...w, held };
}

async function recovery(w: Awaited<ReturnType<typeof restarted>>, failures = false, screen = FRAME, extra: { foreign?: boolean; threads?: readonly string[] } = {}) {
  const now = new Date(NOW.getTime() + 14 * 60000); const id = '11111111-2222-4333-8444-555555555555';
  const io = testIo(w.root, { kind: 'owner' }); io.env = {};
  const host = { home: w.home, now: () => NOW, sendId: () => id, newId: () => id,
    socketsDir: join(w.base, 'sockets'), daemonSocket: join(w.base, 'no-daemon.sock'),
    agents: () => [{ name: 'worker', pane: 'fixture-pane-new', cli: 'codex' }],
    processInfo: () => ({ shell: 300, foreground: [301] }),
    deliver: async () => ({ ok: false as const, reason: 'synthetic socket absent' }),
    native: { typeText: () => false, pressEnter: () => false, status: () => 'idle', wait: async () => {} },
    delivery: { team: ['drop' as const] },
  };
  expect(await runSend(['worker', 'Synthetic brief'], io, host), io.err + io.out).toBe(1);
  expect(io.err + io.out).toContain("kept in worker's inbox");
  const loaded = readTeamConfigForMail(w.root, { home: w.home }); if (!loaded.ok) throw new Error(JSON.stringify(loaded));
  let typed = 0, enters = 0, proofs = 0, failed = failures; let pointer: string | null = null;
  const notices: { to: string; text: string }[] = [];
  const sources = { screen: () => screen, status: () => 'idle', typeText: () => false, pressEnter: () => false, sleep: async () => {},
    codexThreads: async () => ({ kind: 'read' as const, ids: [...(extra.threads ?? [])] }),
    keyOwner: { agents: () => [{ name: 'worker', pane: 'fixture-pane-new' }],
      processes: () => ({ shell: 300, foreground: extra.foreign ? [999] : [301] }),
      processStart: (pid: number) => { proofs++; return pid * 1000; } },
    typedWake: async (pane: string, line: string, cli: string, _session: string, options?: Parameters<typeof deliverTypedWake>[4]) => {
      if (failed) return { delivered: false, typed: false, tries: 0, reason: 'endpoint refused' };
      return deliverTypedWake({
        read: () => enters ? WORKING : pointer === null ? screen : screen.replace('› Ask Codex to do anything', `› ${pointer}`),
        type: (_pane, text) => { typed++; pointer = text; return true; },
        enter: () => { enters++; return true; }, wait: async () => {},
      }, pane, line, cli, { ...options, settleMs: 1, enterSettleMs: 1, pollMs: 1, verifyMs: 10 });
    },
  };
  const scene: RetryScene = { ...w, session: 'alpha', team: loaded.team, now, ownPane: null, sources, nativeHeld: new Set(['worker']), nativeWorking: new Set<string>(),
    live: { running: true, workspaces: [], agents: [{ name: 'worker', agent: 'codex', pane: 'fixture-pane-new', workspace: 'fixture-workspace-new', cwd: w.root, status: 'idle' }], screens: { 'fixture-pane-new': screen } }, say: () => {},
    wakeNotice: { deliver: async (target: { seat: string }, text: string) => { notices.push({ to: target.seat, text }); return true; }, keepRemote: () => false },
  };
  await wakeUnreadDrops(scene, { unreadAfter: 1 });
  return { scene, sources, notices, typed: () => typed, proofs: () => proofs, recover: () => { failed = false; } };
}

test('effort restart then send: an idle empty endpoint takes the guarded wake', async () => {
  const w = await restarted();
  const run = await recovery(w);
  expect(run.typed()).toBe(1);
  expect(run.proofs()).toBeGreaterThanOrEqual(4);
  expect(run.notices).toHaveLength(0);
});

test('initial send refusal plus one failed wake retry informs the lead and main once', async () => {
  const w = await restarted(); const run = await recovery(w, true);
  expect(run.notices.map(n => n.to).sort()).toEqual(['chief', 'lead']);
  run.scene.now = new Date(run.scene.now.getTime() + 6000);
  await wakeUnreadDrops(run.scene, { unreadAfter: 1 });
  expect(run.notices.map(n => n.to).sort()).toEqual(['chief', 'lead']);
  expect(run.notices.every(n => n.text.includes('message not delivered') && n.text.includes('endpoint refused'))).toBe(true);
});

for (const [label, frame, extra] of [
  ['busy turn', WORKING, {}],
  ['owner draft', FRAME.replace('› Ask Codex to do anything', '› keep this draft'), {}],
  ['foreign foreground process', FRAME, { foreign: true }],
  ['another loaded conversation', FRAME, { threads: ['019a9999-2222-7333-8444-555555555555'] }],
] as const) {
  test(`${label} keeps refusing the screen fallback`, async () => {
    const w = await restarted(); const run = await recovery(w, false, frame, extra);
    expect(run.typed()).toBe(0);
  });
}

test('a late loaded thread repairs both bindings without inventing a conversation', async () => {
  const w = await restarted();
  updateState(w.dir, state => { delete state.sessions.alpha!.seats.worker!.agent_session; });
  const bound = await bindCodexSeatThread({ ...w, session: 'alpha', seat: { name: 'worker', cli: 'codex' },
    state: readState(w.dir).sessions.alpha!.seats.worker, read: async () => ({ kind: 'read', ids: [THREAD] }) });
  expect(bound).toEqual({ kind: 'bound', id: THREAD });
  expect(readState(w.dir).sessions.alpha!.seats.worker?.agent_session).toBe(THREAD);
  expect(findAgent(w.home, { team: teamIdOf(w.root), seat: 'worker' })?.reach.agent_session).toBe(THREAD);
});

test('delivery episodes notify both destinations once and clear once, for any refusal reason', async () => {
  const w = await restarted(); const notices: { to: string; text: string }[] = [];
  const deps = { deliver: async (target: { seat: string }, text: string) => { notices.push({ to: target.seat, text }); return true; }, keepRemote: () => false };
  const facts = { ...w, session: 'alpha', seat: 'worker', id: '22222222-3333-4444-8555-666666666666',
    since: NOW.toISOString(), delivered: false, reason: 'screen unknown' };
  await noteWakeDelivery({ ...facts, at: new Date(NOW.getTime() + 1000) }, deps);
  expect(notices).toHaveLength(0);
  await noteWakeDelivery({ ...facts, at: new Date(NOW.getTime() + 2000) }, deps);
  await noteWakeDelivery({ ...facts, at: new Date(NOW.getTime() + 3000) }, deps);
  expect(notices.map(n => n.to).sort()).toEqual(['chief', 'lead']);
  expect(notices.every(n => n.text.includes('message not delivered after 2s (screen unknown)'))).toBe(true);
  updateState(w.dir, state => { state.sessions.alpha!.seats.worker!.presence_binding = 'prs_abcdef012345'; });
  await noteWakeDelivery({ ...facts, delivered: true, reason: 'confirmed working', at: new Date(NOW.getTime() + 4000) }, deps);
  await noteWakeDelivery({ ...facts, delivered: true, reason: 'confirmed working', at: new Date(NOW.getTime() + 5000) }, deps);
  expect(notices).toHaveLength(4);
  expect(notices.slice(2).every(n => n.text.includes('message delivered'))).toBe(true);
});

test('an ordinary sender keeps signed notices for both recipients without daemon authority', async () => {
  const w = await restarted();
  const facts = { ...w, session: 'alpha', seat: 'worker', id: '33333333-4444-4555-8666-777777777777',
    delivered: false, reason: 'no bound conversation', since: NOW.toISOString() };
  await noteWakeDelivery({ ...facts, at: new Date(NOW.getTime() + 1000) });
  await noteWakeDelivery({ ...facts, at: new Date(NOW.getTime() + 2000) });
  for (const [project, seat] of [['alpha', 'lead'], ['acme', 'chief']]) {
    const folder = join(w.base, project!, '.agents', 'send-drops', project!, seat!);
    const names = readdirSync(folder).filter(name => /^evt-wake-delivery-/.test(name) && !name.includes('.'));
    expect(names).toHaveLength(1);
    const record = JSON.parse(readFileSync(join(folder, names[0]!), 'utf8'));
    expect(record.payload.body).toContain('message not delivered');
    expect(record.payload.to).toBe(seat);
  }
});
