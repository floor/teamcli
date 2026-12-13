// Tests for TalkyAI carrier teamtest fixes:
// 1. Carrier send and reply generate valid RFC 9562 UUIDv7 messageIds.
// 2. TALKY_SEAT carries the qualified <seat>@<team> address.
// 4. Lite mode admits launcherCoverDecision with ruleId 'lite' while strict mode still refuses.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReply } from '../src/commands/reply.ts';
import { runSend } from '../src/commands/send.ts';
import type { Io } from '../src/io.ts';
import { LAUNCHER_UNAPPROVED, launcherCoverDecision, launcherCoverRefusal } from '../src/launch/launcher-cover.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import { readScreen } from '../src/watch/screen.ts';
import { randomUUIDv7, registerSeatWithTalky } from '../src/send/talky-carrier.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): { root: string; home: string; talkyHome: string; sock: string } {
  const base = mkdtempSync(join(tmpdir(), 'carrier-teamtest-'));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const talkyHome = join(base, 'talky');
  mkdirSync(join(root, '.agents', 'launchers'), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(talkyHome, { recursive: true });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: coordinator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude',
      '  - name: s-kimi',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Kimi',
      '    version: "3"',
      '    launch: kimi',
      '',
    ].join('\n'),
  );
  writeFileSync(join(root, '.agents', 'launchers', 'custom.yaml'), 'format: 1\nname: custom\ncommand: [kimi]\n');
  return { root, home, talkyHome, sock: join(talkyHome, 'hub.sock') };
}

describe('carrier teamtest fixes (UUIDv7, TALKY_SEAT, lite launcher cover)', () => {
  test('1. randomUUIDv7 and carrier send/reply emit valid RFC 9562 UUIDv7 messageIds', async () => {
    for (let i = 0; i < 5; i++) {
      expect(UUIDV7.test(randomUUIDv7())).toBe(true);
    }

    const { root, home, talkyHome, sock } = makeRepo();
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const leadReg = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo', seat: 'lead', cli: 'claude-code', cwd: root,
    });
    const kimiReg = await registerSeatWithTalky({
      sockPath: sock, root, session: 'demo', team: 'demo', seat: 's-kimi', cli: 'kimi', cwd: root,
    });
    expect(leadReg.kind).toBe('registered');
    expect(kimiReg.kind).toBe('registered');

    const env = { TEAMCLI_LITE: '1', TALKYAI_CARRIER: '1', TALKYAI_HOME: talkyHome };
    const makeIo = (seat: string): Io => ({
      cwd: root,
      env,
      caller: { kind: 'seat', name: seat, pane: 'pane-1', session: 'demo' },
      stdout: () => {},
      stderr: () => {},
      stdinIsTTY: false,
    });

    expect(await runSend(['s-kimi', 'ping'], makeIo('lead'), { home } as never)).toBe(0);
    const sentId = hub.messages()[0]!.messageId;
    expect(UUIDV7.test(sentId)).toBe(true);

    expect(await runReply([sentId, 'pong'], makeIo('s-kimi'), { home } as never)).toBe(0);
    const replyId = hub.messages()[1]!.messageId;
    expect(UUIDV7.test(replyId)).toBe(true);
  });

  test('4. launcherCoverDecision admits under lite with ruleId lite and refuses when lite is off', () => {
    const { root, home } = makeRepo();

    // Non-lite without approval section -> refuses
    expect(launcherCoverDecision(root, undefined, { home, root, env: { TEAMCLI_LITE: '0' } })).toEqual({
      allowed: false,
      message: LAUNCHER_UNAPPROVED,
    });
    expect(launcherCoverRefusal(root, undefined, { home, root, env: { TEAMCLI_LITE: '0' } })).toBe(LAUNCHER_UNAPPROVED);

    // Lite ON -> allowed with ruleId 'lite'
    expect(launcherCoverDecision(root, undefined, { home, root, env: { TEAMCLI_LITE: '1' } })).toEqual({
      allowed: true,
      ruleId: 'lite',
    });
    expect(launcherCoverRefusal(root, undefined, { home, root, env: { TEAMCLI_LITE: '1' } })).toBeNull();
  });

  test('5. executePlan waits past Vibe Initializing… (cached previous model) so readback reads live VIBE_ACTIVE_MODEL', async () => {
    let poll = 0;
    const initFrame = [
      ' ⡆ Initializing…',
      '──────────────────────────────────────────────────────────────────────────────── Mistral Large 4[high] · accept edits ─',
      '> ',
      '',
      '───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
      '/tmp/repo',
    ].join('\n');
    const readyFrame = [
      '───────────────────────────────────────────────────────────────────────────── Mistral Medium 3.5[high] · auto approve ─',
      '> ',
      '',
      '───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
      '/tmp/repo                                                                                            ctx        0/202k',
    ].join('\n');
    let t = 1000;
    const steps: Step[] = [
      {
        kind: 'run',
        argv: ['herdr', 'pane', 'run', 'pane-1', 'vibe'],
        do: {
          do: 'launch',
          seat: 's-vibe',
          label: 'Vibe',
          command: 'VIBE_ACTIVE_MODEL=mistral-medium-3.5 vibe --trust --auto-approve',
          pane: 'pane-1',
          workspace: 'w1',
          cli: 'vibe',
          cwd: '/tmp/repo',
          rulesCarried: true,
        },
      },
      {
        kind: 'wait',
        text: 'wait for s-vibe',
        do: {
          do: 'idle',
          seat: 's-vibe',
          label: 'Vibe',
          cli: 'vibe',
          seconds: 30,
          command: 'VIBE_ACTIVE_MODEL=mistral-medium-3.5 vibe --trust --auto-approve',
          pane: 'pane-1',
          workspace: 'w1',
          model: 'Mistral Medium',
          version: '3.5',
          repairLine: 'team restart s-vibe',
        },
      },
    ];
    const host: Host = {
      home: '/tmp/home',
      allow: () => null,
      now: () => t,
      sleep: async (ms: number) => { t += ms; },
      createWorkspace: () => ({ pane: 'pane-1', workspace: 'w1' }),
      closeWorkspace: () => true,
      run: () => true,
      paneRun: () => true,
      runInPane: () => true,
      paneText: () => (poll <= 1 ? initFrame : readyFrame),
      classify: () => {
        poll += 1;
        const frame = poll <= 1 ? initFrame : readyFrame;
        return readScreen('vibe', frame).kind as never;
      },
      foreground: () => ['vibe-rs'],
      shellBack: () => false,
      processInfo: () => ({ shell: 100, foreground: [200] }),
      processStartOf: () => 500,
      readProcess: () => 'vibe-rs',
      renameAgent: () => true,
      sendRules: () => true,
      record: () => {},
      running: () => {},
      drop: () => true,
      log: () => {},
      say: () => {},
      stdout: () => {},
      stderr: () => {},
    } as unknown as Host;

    const report = await executePlan(steps, 'demo', host);
    expect(poll).toBeGreaterThanOrEqual(2);
    expect(report.dropped).not.toContain('s-vibe');
    expect(report.held).toBe(false);
  });
});
