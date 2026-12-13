import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDrops } from '../src/commands/drops.ts';
import { recordDir, runMessages } from '../src/commands/messages.ts';
import { runReply } from '../src/commands/reply.ts';
import { inspectSeat } from '../src/commands/restart.ts';
import { withSignedIdentity } from '../src/comms/identity.ts';
import type { Seat } from '../src/file/types.ts';
import { resetLiteLogForTests } from '../src/lite.ts';
import { signRecord, stampedPayload, writeRecord } from '../src/send/record.ts';
import type { SeatState } from '../src/state.ts';
import { keyOf } from '../src/store/keys.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T10:56:00Z');
const dirs: string[] = [];

afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('lite terminal reply drop folder and inspectSeat diagnostic reasons', () => {
  test('reply to a terminal sender under lite writes to terminal drop folder readable by drops --seat terminal and messages', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lite-terminal-reply-')));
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
    ].join('\n') + '\n';
    writeFileSync(join(root, '.agents', 'team.yaml'), teamText);
    writeFileSync(
      join(root, '.agents', 'team.state.json'),
      `${JSON.stringify({
        format: 1,
        sessions: { demo: { seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' } } } },
      })}\n`,
    );

    const leadDropDir = recordDir(root, 'demo', 'lead');
    mkdirSync(leadDropDir, { recursive: true, mode: 0o700 });
    const pingId = '11111111-1111-4111-8111-111111111111';
    const pingPayload = withSignedIdentity(stampedPayload({
      kind: 'message',
      id: pingId,
      to: 'lead',
      to_id: null,
      root,
      session: 'demo',
      at: NOW.toISOString(),
      body: 'from the terminal — admitted by: the terminal under lite\n\nPING',
      from: 'unplaced',
      from_id: null,
      rule: 'the terminal under lite',
      thread: pingId,
      lvl: 3,
    }, home), home);
    const written = writeRecord(leadDropDir, signRecord(pingPayload, home));
    expect(written.ok).toBe(true);

    const leadCaller = { kind: 'seat' as const, session: 'demo', pane: 'pane-1', name: 'lead' };
    const unplaced = { kind: 'unplaced' as const, reason: 'no pane' };

    // Lite OFF: reply refuses because 'unplaced' is not a declared seat
    const offIo = testIo(root, leadCaller);
    const offCode = await runReply([pingId, 'PONG'], offIo, { home, now: () => NOW });
    expect(offCode).toBe(1);
    expect(offIo.err).toContain('is not a declared seat');

    // Lite ON: reply writes to terminal drop folder
    const replyIo = testIo(root, leadCaller);
    replyIo.env = { ...replyIo.env, TEAMCLI_LITE: '1' };
    const replyCode = await runReply([pingId, 'PONG'], replyIo, { home, now: () => NOW });
    expect(replyCode, replyIo.out + replyIo.err).toBe(0);

    // team drops --seat terminal (plain listing) shows the drop
    const listIo = testIo(root, unplaced);
    listIo.env = { ...listIo.env, TEAMCLI_LITE: '1' };
    const listCode = await runDrops(['--seat', 'terminal'], listIo, { home });
    expect(listCode, listIo.out + listIo.err).toBe(0);
    expect(listIo.out).toContain('1 drop');

    // team drops --read --seat terminal prints PONG
    const readIo = testIo(root, unplaced);
    readIo.env = { ...readIo.env, TEAMCLI_LITE: '1' };
    const readCode = await runDrops(['--read', '--seat', 'terminal'], readIo, { home });
    expect(readCode, readIo.out + readIo.err).toBe(0);
    expect(readIo.out).toContain('PONG');

    // team messages shows the reply addressed to terminal
    const msgIo = testIo(root, unplaced);
    msgIo.env = { ...msgIo.env, TEAMCLI_LITE: '1' };
    const msgCode = await runMessages([], msgIo, { home, now: () => NOW });
    expect(msgCode, msgIo.out + msgIo.err).toBe(0);
    expect(msgIo.out).toContain('terminal');
  });

  test('inspectSeat under lite names the exact failing check when a launched pane cannot be proven safe', () => {
    const seat = {
      name: 's-deepseek',
      label: 's-deepseek',
      role: 'builder',
      cli: 'claude-code',
      vendor: 'deepseek',
      model: 'DeepSeek',
      version: '4',
      display: 'DeepSeek 4',
      launch: 'claude',
      cwd: '/tmp/seat-ds',
      mode: 'worktree',
    } as unknown as Seat;

    const recorded: SeatState = {
      stage: 'launched',
      pane: 'pane-2',
      pane_shell: 4242,
      pane_shell_start: 1700000000000,
    };

    const makeSources = (proc: { shell: number; foreground: number[] } | null) => ({
      home: '/tmp',
      screen: () => ({ kind: 'unknown' as const }),
      screenText: () => 'unclassified frame',
      foregroundCwd: () => '/tmp/seat-ds',
      processes: () => proc,
      upLaunch: {
        processInfo: () => proc,
        processStartOf: () => 1700000000000,
      },
    }) as unknown as Parameters<typeof inspectSeat>[8];

    // Missing / unreadable pane
    const missing = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources(null), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(missing.kind).toBe('busy');
    if (missing.kind === 'busy') expect(missing.message).toContain('recorded pane pane-2 is missing or its process info is unreadable');

    // Shell pid differs from recorded: under lite, adopts pane's current shell for SIGTERM recovery
    const newShell = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources({ shell: 9999, foreground: [9999] }), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(newShell.kind).toBe('ok');
    if (newShell.kind === 'ok') {
      expect(newShell.liteUnknownIdle).toBe(true);
      expect(newShell.proven?.shell).toBe(9999);
    }

    // Another agent named on the pane
    const otherAgent = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [{ pane: 'pane-2', workspace: 'w2', name: 'other-seat', agent: 'claude-code', status: 'idle', cwd: '/tmp/other' }], false, false, makeSources({ shell: 4242, foreground: [4300] }), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(otherAgent.kind).toBe('busy');
    if (otherAgent.kind === 'busy') expect(otherAgent.message).toContain('another agent "other-seat" is named on pane pane-2');

    // Another seat also records the pane
    const otherSeat = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources({ shell: 4242, foreground: [4300] }), false, true, undefined, { 's-deepseek': recorded, peer: { stage: 'ready', pane: 'pane-2' } }, undefined, undefined, false, true);
    expect(otherSeat.kind).toBe('busy');
    if (otherSeat.kind === 'busy') expect(otherSeat.message).toContain('other seat "peer" also records pane pane-2');
  });
});
