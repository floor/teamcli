// Security-surface tests: Talky carrier routing in `runSend` must run ONLY AFTER
// the ordinary send gates (Work-Kind + cycle=build by role, owner-reserved rules,
// envelope/approval standing, roster and admission) have passed.
// Uses a synthetic HOME, synthetic fake Talky Unix socket, and fake SendHost only.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envelopeApprovalOf } from '../src/approve/approval.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import {
  createTalkyCarrier,
  registerSeatWithTalky,
  talkySeatAddress,
} from '../src/send/talky-carrier.ts';
import { emptySession, updateState } from '../src/state.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { CLAUDE_IDLE, gitEnv, testIo } from './helpers.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const NOW = new Date('2026-12-13T19:30:00Z');
const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'ignore',
    env: gitEnv(),
  });
}

async function makeTalkyWorld(options: { carrier?: 'talkyai' | 'legacy'; cycle?: 'build' | 'milestone' } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'talky-gates-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  const talkyHome = join(base, 'talky');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(talkyHome, { recursive: true, mode: 0o700 });

  const projectName = 'gated-demo';
  const root = join(base, projectName);
  mkdirSync(join(root, '.agents'), { recursive: true });
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), `${projectName}\n`);
  git(root, 'add', 'README.md');
  git(root, 'commit', '-q', '-m', 'init');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', '-u', 'origin', 'main');

  const carrier = options.carrier ?? 'talkyai';
  const yaml = `format: 1
entity: acme-entity
project: ${projectName}
session: ${projectName}
coordinator: lead
operator: lead
carrier: ${carrier}
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 6
  temporary: 2
workspace:
  mode: shared
  base: main
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: builder-1
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: reviewer-1
    role: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
  const teamPath = join(root, '.agents', 'team.yaml');
  writeFileSync(teamPath, yaml);

  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: envelopeApprovalOf(loaded.team, loaded.root, NOW), file: yaml },
    loaded.team.seats,
    home,
    NOW,
  );
  upsertTeam(home, teamIdOf(root), {
    root,
    project: projectName,
    session: projectName,
    lobby,
    lifecycle: 'running',
    roster: [
      { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_000000000002', seat: 'builder-1', role: 'implementer' },
      { agent: 'agt_000000000003', seat: 'reviewer-1', role: 'reviewer' },
    ],
  });
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[projectName] ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead' };
    sess.seats['builder-1'] = { stage: 'ready', pane: 'pane-builder' };
    sess.seats['reviewer-1'] = { stage: 'ready', pane: 'pane-reviewer' };
  });

  if (options.cycle !== undefined) {
    const saved = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'cycle', value: options.cycle },
      { now: NOW },
    );
    expect(saved.ok, saved.ok ? undefined : saved.why).toBe(true);
  }

  const sock = join(talkyHome, 'hub.sock');
  const hub = await startFakeTalkyHub(sock);
  hubs.push(hub);

  const registered: Record<string, { epoch: number; token: string }> = {};
  for (const seat of ['lead', 'builder-1', 'reviewer-1'] as const) {
    const reg = await registerSeatWithTalky({
      sockPath: sock,
      root,
      session: projectName,
      team: projectName,
      seat,
      cli: 'claude-code',
      cwd: root,
    });
    expect(reg.kind).toBe('registered');
    if (reg.kind !== 'registered') throw new Error(`failed to register ${seat}`);
    registered[seat] = { epoch: reg.epoch, token: reg.token };
  }

  const carrierClient = createTalkyCarrier(sock);
  const historyOf = async (seat: 'lead' | 'builder-1' | 'reviewer-1') => {
    const info = registered[seat]!;
    const hist = await carrierClient.history(talkySeatAddress(seat, projectName), info.epoch, info.token);
    expect(hist.ok).toBe(true);
    return hist.ok ? hist.messages : [];
  };

  const host: SendHost = {
    home,
    now: () => NOW,
    sleep: async () => {},
    agents: () => [
      { name: 'lead', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', agent: 'claude-code', cwd: root },
      { name: 'builder-1', pane: 'pane-builder', workspace: 'ws-builder', status: 'idle', agent: 'claude-code', cwd: root },
      { name: 'reviewer-1', pane: 'pane-reviewer', workspace: 'ws-reviewer', status: 'idle', agent: 'claude-code', cwd: root },
    ],
    native: {
      send: async () => ({ delivered: true, mode: 'drop' as const }),
      paneText: () => CLAUDE_IDLE,
    },
    typeLine: () => true,
  } as unknown as SendHost;

  const seatIo = (seat: 'lead' | 'builder-1' | 'reviewer-1', extraEnv: Record<string, string | undefined> = {}) => {
    const pane = seat === 'lead' ? 'pane-lead' : seat === 'builder-1' ? 'pane-builder' : 'pane-reviewer';
    const io = testIo(root, { kind: 'seat', name: seat, session: projectName, pane });
    io.env = {
      ...io.env,
      HOME: home,
      TALKYAI_HOME: talkyHome,
      ...extraEnv,
    };
    return io;
  };

  return { base, home, root, dir: join(root, '.agents'), teamPath, projectName, talkyHome, sock, host, seatIo, historyOf };
}

describe('Talky carrier routes only after ordinary send gates pass', () => {
  test('(1) a reviewer-role target without Work-Kind under cycle=build is refused identically to the ordinary path', async () => {
    const withTalky = await makeTalkyWorld({ carrier: 'talkyai', cycle: 'build' });
    const ioTalky = withTalky.seatIo('lead');
    const codeTalky = await runSend(['reviewer-1', 'Please review this branch'], ioTalky, withTalky.host);

    const withoutTalky = await makeTalkyWorld({ carrier: 'legacy', cycle: 'build' });
    const ioLegacy = withoutTalky.seatIo('lead');
    const codeLegacy = await runSend(['reviewer-1', 'Please review this branch'], ioLegacy, withoutTalky.host);

    expect(codeTalky).toBe(codeLegacy);
    expect(codeTalky).toBe(1);
    expect(ioTalky.err).toBe(ioLegacy.err);
    expect(ioTalky.err).toContain('cycle=build');
    expect(await withTalky.historyOf('reviewer-1')).toEqual([]);
  });

  test('(2) an owner-reserved send is refused and never reaches Talky', async () => {
    const w = await makeTalkyWorld({ carrier: 'talkyai', cycle: 'milestone' });

    // (a) Detached caller (no terminal, no seat placement, no owner-seat approval) is refused.
    const detachedIo = testIo(w.root, { kind: 'owner-no-tty' });
    detachedIo.env = { ...detachedIo.env, HOME: w.home, TALKYAI_HOME: w.talkyHome };
    const detachedCode = await runSend(['builder-1', 'Detached owner-reserved send'], detachedIo, w.host);
    expect(detachedCode).toBe(1);
    expect(await w.historyOf('builder-1')).toEqual([]);

    // (b) Invalid owner-seat `--approval` token is refused by ownerSeatStep and never reaches Talky.
    const badApprovalIo = testIo(w.root, { kind: 'owner-no-tty' });
    badApprovalIo.env = { ...badApprovalIo.env, HOME: w.home, TALKYAI_HOME: w.talkyHome };
    const approvalCode = await runSend(['builder-1', '--approval', 'invalid-approval-id', 'Forged owner send'], badApprovalIo, w.host);
    expect(approvalCode).toBe(1);
    expect(await w.historyOf('builder-1')).toEqual([]);
  });

  test('(3) a target outside the roster is refused and never reaches Talky', async () => {
    const w = await makeTalkyWorld({ carrier: 'talkyai', cycle: 'milestone' });
    const leadIo = w.seatIo('lead');
    const code = await runSend(['ghost-seat', 'Hello stranger'], leadIo, w.host);
    expect(code).toBe(1);
    expect(leadIo.err).toContain('not a declared seat');
  });

  test('(4) an admitted send still travels via Talky', async () => {
    const w = await makeTalkyWorld({ carrier: 'talkyai', cycle: 'build' });
    const leadIo = w.seatIo('lead');
    const code = await runSend(['builder-1', 'Build the feature'], leadIo, w.host);
    expect(code, leadIo.err).toBe(0);
    expect(leadIo.out).toContain('delivered (talky,');
    const msgs = await w.historyOf('builder-1');
    expect(msgs.length).toBe(1);
    expect(msgs[0]?.text).toBe('Build the feature');

    // Reviewer target WITH explicit Work-Kind: build under cycle=build is also admitted and travels via Talky.
    const leadIo2 = w.seatIo('lead');
    const code2 = await runSend(['reviewer-1', 'Work-Kind: build\nImplement the helper'], leadIo2, w.host);
    expect(code2, leadIo2.err).toBe(0);
    expect(leadIo2.out).toContain('delivered (talky,');
    const revMsgs = await w.historyOf('reviewer-1');
    expect(revMsgs.length).toBe(1);
    expect(revMsgs[0]?.text).toContain('Work-Kind: build');
  });

  test('(5) with the carrier off, behaviour is unchanged and Talky receives nothing', async () => {
    const w = await makeTalkyWorld({ carrier: 'legacy', cycle: 'build' });
    const leadIo = w.seatIo('lead');
    const code = await runSend(['builder-1', 'Ordinary delivery'], leadIo, w.host);
    // Without a live socket/pane on the fake host, the ordinary path keeps the drop in the inbox.
    expect(code).toBe(1);
    expect(leadIo.err).toContain("kept in builder-1's inbox");
    expect(leadIo.out).not.toContain('talky');
    expect(await w.historyOf('builder-1')).toEqual([]);
    const dropsDir = join(w.dir, 'send-drops', w.projectName, 'builder-1');
    expect(existsSync(dropsDir)).toBe(true);
    expect(readdirSync(dropsDir).filter((name) => !name.includes('.')).length).toBe(1);
  });
});
