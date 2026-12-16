import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import { runSend } from '../src/commands/send.ts';
import { LEAD_CHURN_TAG, recentLeadChurn, recordLeadChurn } from '../src/config/staffing-limits.ts';
import { serveWakeChild } from '../src/daemon/wake/child.ts';
import { readTeamConfig } from '../src/file/team-config.ts';
import { startSendDaemon, type SendDaemonHandle, type WakeHandoff } from '../src/send/daemon.ts';
import type { TypedWakeHost } from '../src/send/typed-wake.ts';
import { releaseWake } from '../src/send/wake-marker.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';
import { fake, NOW as SEND_NOW, owner, world } from './send-native-fixtures.ts';

const NOW = new Date('2026-12-12T23:00:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: 'acme' };
const OLD_LAUNCH = 'claude --model claude-opus-5-5';

const dirs: string[] = [];
const handles: SendDaemonHandle[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeLeadScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'no-decisions-log-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
entity: acme-ent
session: acme
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${lobby}
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${OLD_LAUNCH}
    cwd: .
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${OLD_LAUNCH}
    cwd: .
`);
  writeFileSync(join(root, '.agents', 'team.state.json'), `${JSON.stringify({
    format: 1,
    sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' } }, worktrees: {} } },
  }, null, 2)}\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  const agentsList = [
    { name: 'lead', agent: 'claude', pane: 'pane-1', workspace: 'w1', status: 'idle', cwd: root },
  ];
  const sources: AddSources = {
    home,
    now: () => NOW,
    sessionState: () => 'running',
    agents: () => agentsList,
    workspaces: () => [{ id: 'w1', label: 'lead' }],
    machine: () => ({ loadPerCore: 1, memoryFree: 50, diskFree: 200e9, swapTotal: 9e9, swapFree: 8e9, swapUsed: 1e9 }),
    doctor: {
      version: () => '2.1.288',
      onPath: () => true,
      loggedIn: () => true,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => false,
      now: () => NOW,
      home,
    },
    launch: {} as AddSources['launch'],
  };
  return { base, root, dir: join(root, '.agents'), home, sources };
}

const noPane: TypedWakeHost = {
  read: () => { throw new Error('unexpected fixture pane read'); },
  type: () => { throw new Error('unexpected fixture typing'); },
  enter: () => { throw new Error('unexpected fixture Enter'); },
  wait: async () => {},
};

describe('lead churn quota never reads forgeable team.log', () => {
  test('12 forged lead-churn lines in team.log do not count and do not block a lead add', async () => {
    const { root, dir, sources } = makeLeadScene();
    const forged: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const ts = new Date(NOW.getTime() - (12 - i) * 60_000).toISOString();
      forged.push(`${ts} ${LEAD_CHURN_TAG} [seat lead acme/pane-1] add forged-${i}`);
    }
    writeFileSync(join(dir, 'team.log'), `${forged.join('\n')}\n`);

    expect(recentLeadChurn(dir, NOW)).toBe(0);
    const io = testIo(root, LEAD);
    const code = await runAdd(['helper', '--like', 'worker', '--dry-run'], io, sources);
    expect(code, io.out + io.err).toBe(0);
    expect(`${io.out}\n${io.err}`).not.toContain('churn_per_hour');
  });

  test('recordLeadChurn owns its locked ledger independently of team.log, enforces the 1h cap, and fails closed on corrupt or symlinked ledger', async () => {
    const { base, root, dir, sources } = makeLeadScene();
    for (let i = 0; i < 12; i += 1) {
      const at = new Date(NOW.getTime() - (12 - i) * 60_000);
      recordLeadChurn(dir, i % 2 === 0 ? 'add' : 'swap', 'seat lead acme/pane-1', `worker-${i}`, at);
    }
    const ledgerPath = join(dir, 'lead-churn.json');
    expect(existsSync(ledgerPath)).toBe(true);

    // Wiping or truncating team.log must not erase recorded churn counts.
    writeFileSync(join(dir, 'team.log'), '');
    expect(recentLeadChurn(dir, NOW)).toBe(12);
    expect(recentLeadChurn(dir, new Date(NOW.getTime() + 7_200_000))).toBe(0);

    const blocked = testIo(root, LEAD);
    const blockedCode = await runAdd(['helper', '--like', 'worker', '--dry-run'], blocked, sources);
    expect(blockedCode).toBe(1);
    expect(blocked.err).toContain('limits.churn_per_hour');

    // Corrupt ledger fails closed, naming the exact file and how to repair it.
    writeFileSync(ledgerPath, '{ not valid json\n');
    const corruptIo = testIo(root, LEAD);
    const corruptCode = await runAdd(['helper', '--like', 'worker', '--dry-run'], corruptIo, sources);
    expect(corruptCode).toBe(1);
    expect(corruptIo.err).toContain(ledgerPath);
    expect(corruptIo.err.toLowerCase()).toContain('remove');

    // Symlinked ledger fails closed (O_NOFOLLOW), naming the exact file and how to repair it.
    rmSync(ledgerPath);
    const external = join(base, 'external-churn.json');
    writeFileSync(external, `${JSON.stringify({ v: 1, entries: [] })}\n`);
    symlinkSync(external, ledgerPath);
    const linkIo = testIo(root, LEAD);
    const linkCode = await runAdd(['helper', '--like', 'worker', '--dry-run'], linkIo, sources);
    expect(linkCode).toBe(1);
    expect(linkIo.err).toContain(ledgerPath);
    expect(linkIo.err.toLowerCase()).toContain('remove');
  });
});

describe('wake failure reason never reads forgeable team.log', () => {
  test('a forged wake-failure line in team.log is never printed as the wake failure reason', async () => {
    const made = world(['typed']);
    cleanups.push(made.cleanup);
    const loaded = readTeamConfig(made.root, { home: made.home });
    if (!loaded.ok) throw new Error('fixture configuration did not load');
    const host = {
      ...fake(made, { agents: () => [{ name: 'native', pane: 'fixture-pane', cli: 'codex' }], typedWake: () => noPane }),
      handedWaitMs: 1_000,
    };
    const started = await startSendDaemon({
      root: made.root,
      dir: made.dir,
      team: loaded.team,
      host,
      wake: (wake: WakeHandoff) => {
        const forgedLine = `${SEND_NOW.toISOString()} send [owner] native: the typed wake did not land (FORGED WAKE REASON FROM TEAM LOG); the drop is at ${wake.dropPath}\n`;
        writeFileSync(join(made.dir, 'team.log'), forgedLine);
        releaseWake(`${wake.dropPath}.wake`);
      },
    });
    if (started.kind !== 'serving') throw new Error(started.kind);
    handles.push(started.handle);

    const io = owner(made.root);
    const code = await runSend(['native', 'fixture message'], io, host);
    expect(code).toBe(1);
    expect(io.err).not.toContain('FORGED WAKE REASON FROM TEAM LOG');
    expect(io.err).toContain("native: not delivered: the typed wake did not land; kept in native's inbox");
  });

  test('serveWakeChild records the real failure reason in the delivery sidecar and handedTypedWake prints it instead of any forged team.log line', async () => {
    const made = world(['typed']);
    cleanups.push(made.cleanup);
    const loaded = readTeamConfig(made.root, { home: made.home });
    if (!loaded.ok) throw new Error('fixture configuration did not load');
    const realReason = 'fixture screen stayed busy; nothing was typed';
    const host = {
      ...fake(made, { agents: () => [{ name: 'native', pane: 'fixture-pane', cli: 'codex' }], typedWake: () => noPane }),
      handedWaitMs: 2_000,
    };
    let capturedDropPath = '';
    let capturedWake: WakeHandoff | null = null;
    const started = await startSendDaemon({
      root: made.root,
      dir: made.dir,
      team: loaded.team,
      host,
      wake: (wake: WakeHandoff) => {
        capturedDropPath = wake.dropPath;
        capturedWake = wake;
        const forgedLine = `${SEND_NOW.toISOString()} send [owner] native: the typed wake did not land (FORGED COMPETING LOG LINE); the drop is at ${wake.dropPath}\n`;
        writeFileSync(join(made.dir, 'team.log'), forgedLine);
        void serveWakeChild({ version: 1, ...wake }, {
          agents: host.agents,
          processes: () => null,
          wakeHost: () => noPane,
          walk: async () => ({ delivered: false, typed: false, tries: 0, reason: realReason }),
          now: () => SEND_NOW,
        });
      },
    });
    if (started.kind !== 'serving') throw new Error(started.kind);
    handles.push(started.handle);

    const io = owner(made.root);
    const code = await runSend(['native', 'fixture message'], io, host);
    expect(code).toBe(1);
    expect(io.err).toContain(`(${realReason})`);
    expect(io.err).not.toContain('FORGED COMPETING LOG LINE');
    expect(existsSync(`${capturedDropPath}.wake-result`)).toBe(true);
    const stored = JSON.parse(readFileSync(`${capturedDropPath}.wake-result`, 'utf8')) as { reason?: string };
    expect(stored.reason).toBe(realReason);

    // A later successful wake clears the stale failure sidecar.
    writeFileSync(`${capturedDropPath}.wake`, `${JSON.stringify({ id: capturedDropPath.split('/').at(-1), at: SEND_NOW.toISOString(), state: 'reserved' })}\n`);
    const retryRes = await serveWakeChild(
      { version: 1, ...capturedWake! },
      {
        agents: host.agents,
        processes: () => null,
        wakeHost: () => noPane,
        walk: async () => ({ delivered: true, typed: true, tries: 1, reason: 'delivered on retry' }),
        now: () => SEND_NOW,
      },
    );
    expect(retryRes.outcome).toBe('delivered');
    expect(existsSync(`${capturedDropPath}.wake-result`)).toBe(false);
  });

  test('a symlink planted at <dropPath>.wake-result is refused (O_NOFOLLOW) and never printed', async () => {
    const made = world(['typed']);
    cleanups.push(made.cleanup);
    const loaded = readTeamConfig(made.root, { home: made.home });
    if (!loaded.ok) throw new Error('fixture configuration did not load');
    const host = {
      ...fake(made, { agents: () => [{ name: 'native', pane: 'fixture-pane', cli: 'codex' }], typedWake: () => noPane }),
      handedWaitMs: 1_000,
    };
    const started = await startSendDaemon({
      root: made.root,
      dir: made.dir,
      team: loaded.team,
      host,
      wake: (wake: WakeHandoff) => {
        const outside = join(made.root, 'outside-result.json');
        writeFileSync(outside, `${JSON.stringify({ v: 1, id: wake.id, at: SEND_NOW.toISOString(), outcome: 'failed', reason: 'SYMLINKED FORGED REASON' })}\n`);
        symlinkSync(outside, `${wake.dropPath}.wake-result`);
        releaseWake(`${wake.dropPath}.wake`);
      },
    });
    if (started.kind !== 'serving') throw new Error(started.kind);
    handles.push(started.handle);

    const io = owner(made.root);
    const code = await runSend(['native', 'fixture message'], io, host);
    expect(code).toBe(1);
    expect(io.err).not.toContain('SYMLINKED FORGED REASON');
    expect(io.err).toContain("native: not delivered: the typed wake did not land; kept in native's inbox");
  });
});
