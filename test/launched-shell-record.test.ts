import { describe, expect, test } from 'bun:test';
import { inspectSeat } from '../src/commands/restart.ts';
import type { Seat } from '../src/file/types.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import type { SeatState } from '../src/state.ts';

describe('launched shell pid recording and lite restart recovery with refreshed shell', () => {
  test('executePlan records the pane current shell pid when a launch times out and leaves a seat at launched', async () => {
    const writes: Array<{ seat: string; fields: Record<string, unknown> }> = [];
    let ticks = 0;
    let nowMs = 1_700_000_000_000;
    let createCalls = 0;

    const host = {
      sessionRunning: () => true,
      startServer: () => true,
      createWorkspace: () => {
        createCalls++;
        return { workspace: 'w9', pane: 'pane-9' };
      },
      paneRun: () => true,
      sendText: () => true,
      sendKey: () => true,
      closeWorkspace: () => true,
      renameAgent: () => true,
      stopSession: () => true,
      kill: () => true,
      agentPanes: () => [],
      agentList: () => [],
      classify: () => 'unknown',
      paneText: () => 'loading…',
      foreground: () => ['claude'],
      shellBack: () => false,
      // Simulate shell not yet visible at createWorkspace (call 1), then live pid 3266274 at launch/timeout
      processInfo: () => (createCalls === 1 && writes.length === 0 ? null : { shell: 3266274, foreground: [3266300] }),
      processStartOf: () => 1_699_999_990_000,
      sleep: async (ms: number) => {
        ticks++;
        nowMs += ms;
      },
      now: () => nowMs,
      allow: () => null,
      record: (seat: string, fields: unknown) => {
        writes.push({ seat, fields: fields as Record<string, unknown> });
      },
      running: () => {},
      say: () => {},
      log: () => {},
    } as unknown as Host;

    const steps = [
      { kind: 'run', argv: ['create'], do: { do: 'create', seat: 's-deepseek', label: 's-deepseek', cwd: '/tmp/seat-ds' } },
      { kind: 'run', argv: ['launch'], do: { do: 'launch', seat: 's-deepseek', label: 's-deepseek', cli: 'claude-code', command: 'claude' } },
      { kind: 'wait', text: 'idle', do: { do: 'idle', seat: 's-deepseek', label: 's-deepseek', cli: 'claude-code', command: 'claude', seconds: 2, repairLine: 'team restart s-deepseek' } },
    ] as unknown as Step[];

    await executePlan(steps, 'demo', host);
    expect(ticks).toBeGreaterThan(0);

    const launchedWrites = writes.filter((w) => w.seat === 's-deepseek' && w.fields.stage === 'launched');
    const last = launchedWrites[launchedWrites.length - 1];
    expect(last?.fields.pane).toBe('pane-9');
    expect(last?.fields.pane_shell).toBe(3266274);
    expect(last?.fields.pane_shell_start).toBe(1_699_999_990_000);
  });

  test('under lite, inspectSeat adopts the pane current shell when no other seat or agent owns the pane, while refusing human, working, unsent, and competing panes', () => {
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
      pane: 'pane-9',
      pane_shell: 2932186,
      pane_shell_start: 1700000000000,
    };

    const currentProc = { shell: 3266274, foreground: [3266300] };
    const makeSources = (screenKind: 'unknown' | 'working' | 'unsent' = 'unknown') => ({
      home: '/tmp',
      screen: () => ({ kind: screenKind }),
      screenText: () => (screenKind === 'unsent' ? '❯ draft text' : 'unclassified frame'),
      foregroundCwd: () => '/tmp/seat-ds',
      processes: () => currentProc,
      upLaunch: {
        processInfo: () => currentProc,
        processStartOf: () => 1700000000000,
      },
    }) as unknown as Parameters<typeof inspectSeat>[8];

    // Lite ON with stale recorded shell 2932186 vs current shell 3266274: adopts 3266274 and allows SIGTERM recovery
    const ok = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources('unknown'), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') {
      expect(ok.liteUnknownIdle).toBe(true);
      expect(ok.proven?.shell).toBe(3266274);
    }

    // Lite OFF: still refuses
    const off = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources('unknown'), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, false);
    expect(off.kind).toBe('busy');

    // Human seat: still refuses
    const humanSeat = { ...seat, human: true } as unknown as Seat;
    const human = inspectSeat('/tmp', 'demo', 's-deepseek', humanSeat, recorded, [], false, false, makeSources('unknown'), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(human.kind).toBe('busy');

    // Working seat: still refuses
    const working = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources('working'), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(working.kind).toBe('busy');

    // Unsent text: still refuses
    const unsent = inspectSeat('/tmp', 'demo', 's-deepseek', seat, recorded, [], false, false, makeSources('unsent'), false, true, undefined, { 's-deepseek': recorded }, undefined, undefined, false, true);
    expect(unsent.kind).toBe('busy');
  });
});
