import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordDir } from '../src/commands/messages.ts';
import { runReply } from '../src/commands/reply.ts';
import { realHost, runSend, type SendHost } from '../src/commands/send.ts';
import { withSignedIdentity } from '../src/comms/identity.ts';
import { readTeamConfigForMail } from '../src/file/team-config.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { daemonSocketPath, realDaemonHost, requestDaemon, startSendDaemon, type DaemonHost } from '../src/send/daemon.ts';
import { signRecord, stampedPayload, writeRecord } from '../src/send/record.ts';
import { keyOf } from '../src/store/keys.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T20:05:00Z');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(opts: { registerTempAgent: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'temp-seat-send-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  keyOf(home);

  const teamText = [
    'format: 1',
    'project: demo',
    'entity: acme',
    'session: demo',
    'coordinator: lead',
    'operator: lead',
    `lobby: ${lobby}`,
    'trust:',
    `  - ${root}`,
    `  - ${lobby}`,
    'workspace:',
    '  mode: shared',
    'seats:',
    '  - name: lead',
    '    role: orchestrator',
    '    cli: claude-code',
    '    vendor: anthropic',
    '    model: Claude Opus',
    '    version: "5.5"',
    '    launch: claude',
    '    cwd: .',
    '  - name: tester-1',
    '    role: tester',
    '    cli: codex',
    '    vendor: openai',
    '    model: GPT Sol',
    '    version: "6.1"',
    '    launch: codex',
    '    cwd: .',
  ].join('\n') + '\n';
  writeFileSync(join(root, '.agents', 'team.yaml'), teamText);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        demo: {
          seats: {
            lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' },
            'tester-1': { stage: 'ready', pane: 'pane-2', workspace: 'w2' },
            'tester-1-tmp-01': {
              stage: 'ready',
              pane: 'pane-3',
              workspace: 'w3',
              temporary: { like: 'tester-1', until: 'result:out.md' },
            },
          },
        },
      },
    })}\n`,
  );

  const teamId = teamIdOf(root);
  const leadAgent = registerAgent(home, {
    name: 'lead',
    signing: { model: 'Claude Opus', version: '5.5', role: 'orchestrator' },
    lab: 'anthropic',
    cli: 'claude-code',
    launcher: null,
    launch: 'claude',
    reach: { team: teamId, seat: 'lead', session: 'demo', pane: 'pane-1', address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'owner',
  });

  const roster: Array<{ seat: string; agent: string; role: string; leads?: boolean }> = [
    { seat: 'lead', agent: leadAgent.id, role: 'orchestrator', leads: true },
  ];

  let tempAgentId: string | null = null;
  if (opts.registerTempAgent) {
    const tempAgent = registerAgent(home, {
      name: 'tester-1-tmp-01',
      signing: { model: 'GPT Sol', version: '6.1', role: 'tester' },
      lab: 'openai',
      cli: 'codex',
      launcher: null,
      launch: 'codex',
      reach: { team: teamId, seat: 'tester-1-tmp-01', session: 'demo', pane: 'pane-3', address: null },
      mcp: [],
      skills: [],
      lifecycle: 'running',
      by: 'owner',
    });
    tempAgentId = tempAgent.id;
    roster.push({ seat: 'tester-1-tmp-01', agent: tempAgent.id, role: 'tester' });
  }

  upsertTeam(home, teamId, {
    project: 'demo',
    entity: 'acme',
    root,
    session: 'demo',
    roster,
  });

  const sendHost: SendHost = {
    ...realHost,
    home,
    now: () => NOW,
    agents: () => [
      { name: 'lead', pane: 'pane-1' },
      { name: 'tester-1', pane: 'pane-2' },
      { name: 'tester-1-tmp-01', pane: 'pane-3' },
    ],
    processInfo: () => ({ shell: 100, foreground: [200] }),
    socketsDir: join(base, 'sockets'),
    deliver: async () => ({ ok: false, reason: 'no socket' }),
    native: {
      typeText: () => true,
      pressEnter: () => true,
      status: () => 'idle',
      paneText: () => '› \n',
      wait: async () => {},
    },
  };

  return { home, root, teamId, leadAgent, tempAgentId, sendHost };
}

describe('temporary seat send and reply', () => {
  test('team send to an unregistered temporary seat recorded in state is admitted (dry-run and real)', async () => {
    const { root, sendHost } = makeScene({ registerTempAgent: false });
    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };

    const dryIo = testIo(root, leadCaller);
    const dryCode = await runSend(['--dry-run', 'tester-1-tmp-01', 'hello temp'], dryIo, sendHost);
    expect(dryCode, dryIo.out + dryIo.err).toBe(0);
    expect(dryIo.err).not.toContain('not a declared seat');

    const io = testIo(root, leadCaller);
    await runSend(['tester-1-tmp-01', 'hello temp'], io, sendHost);
    expect(io.err).not.toContain('not a declared seat');
  });

  test('team reply to a message from a temporary seat succeeds (with and without from_id)', async () => {
    const { home, root, tempAgentId, sendHost } = makeScene({ registerTempAgent: true });
    const leadDropDir = recordDir(root, 'demo', 'lead');
    mkdirSync(leadDropDir, { recursive: true, mode: 0o700 });
    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };

    for (const [msgId, fromId] of [
      ['22222222-2222-4222-8222-222222222222', tempAgentId],
      ['33333333-3333-4333-8333-333333333333', null],
    ] as const) {
      const payload = withSignedIdentity(stampedPayload({
        kind: 'message',
        id: msgId,
        to: 'lead',
        to_id: null,
        root,
        session: 'demo',
        at: NOW.toISOString(),
        body: 'from tester-1-tmp-01 — admitted by: same team\n\nreport ready',
        from: 'tester-1-tmp-01',
        from_id: fromId,
        rule: 'same team',
        thread: msgId,
        lvl: 3,
      }, home), home);
      const written = writeRecord(leadDropDir, signRecord(payload, home));
      expect(written.ok).toBe(true);

      const replyIo = testIo(root, leadCaller);
      const replyCode = await runReply([msgId, 'thanks temp'], replyIo, { home, now: () => NOW, send: sendHost });
      expect(replyCode, replyIo.out + replyIo.err).toBe(0);
    }
  });

  test('send daemon accepts a recorded temporary seat instead of refusing as undeclared', async () => {
    const { home, root } = makeScene({ registerTempAgent: true });
    const loaded = readTeamConfigForMail(root, { home });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const daemonHost: DaemonHost = {
      ...realDaemonHost,
      home,
      now: () => NOW,
      agents: () => [
        { name: 'lead', pane: 'pane-1' },
        { name: 'tester-1', pane: 'pane-2' },
        { name: 'tester-1-tmp-01', pane: 'pane-3' },
      ],
      processInfo: () => ({ shell: 100, foreground: [200] }),
      socketsDir: join(home, 'sockets'),
      deliver: async () => ({ ok: false, reason: 'no socket' }),
      native: {
        typeText: () => true,
        pressEnter: () => true,
        status: () => 'idle',
        paneText: () => '› \n',
        wait: async () => {},
      },
      deliverWaitMs: 50,
      pollReadyMs: 10,
    };

    const started = await startSendDaemon({
      dir: join(root, '.agents'),
      root,
      team: loaded.team,
      host: daemonHost,
    });
    expect(started.kind).toBe('serving');
    if (started.kind !== 'serving') return;
    try {
      const sock = daemonSocketPath(loaded.team.project, root, home);
      const res = await requestDaemon(sock, {
        v: 1,
        op: 'send',
        id: '44444444-4444-4444-8444-444444444444',
        from: 'lead',
        to: 'tester-1-tmp-01',
        body: 'ping temp via daemon',
      });
      expect(res).not.toBeNull();
      if (res && 'outcome' in res) {
        if ('detail' in res) expect(res.detail).not.toContain('not a declared seat');
        expect(res.outcome).not.toBe('refused');
      }
    } finally {
      await started.handle.close();
    }
  });

  test('unknown seat that is neither declared nor temporary is still refused', async () => {
    const { root, sendHost } = makeScene({ registerTempAgent: false });
    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };
    const io = testIo(root, leadCaller);
    const code = await runSend(['--dry-run', 'ghost-seat', 'hello'], io, sendHost);
    expect(code).toBe(1);
    expect(io.err).toContain('ghost-seat: it is not a declared seat');
  });
});
