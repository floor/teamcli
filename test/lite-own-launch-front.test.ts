// Tests for lite restart when a seat's own recorded launch pid is in front of an unlisted pane
// (e.g. a failed vibe launch where herdr lists the pane as no agent).
import { describe, expect, test } from 'bun:test';
import { inspectSeat, type RestartSources } from '../src/commands/restart.ts';
import type { Seat } from '../src/file/types.ts';
import type { SeatState } from '../src/state.ts';

function fakeSeat(overrides: Partial<Seat> = {}): Seat {
  return {
    name: 's-vibe',
    role: 'builder',
    cli: 'vibe',
    vendor: 'synthetic',
    model: 'Mistral',
    version: '1',
    launch: 'vibe',
    cwd: '/tmp/repo',
    label: '',
    parked: false,
    ...overrides,
  } as unknown as Seat;
}

function fakeSources(overrides: {
  proc?: { shell: number; foreground: number[] } | null;
  screenKind?: 'idle' | 'working' | 'unsent' | 'unknown';
  screenText?: string;
} = {}): RestartSources {
  const proc = overrides.proc === undefined ? { shell: 1000, foreground: [2000] } : overrides.proc;
  return {
    home: '/tmp/home',
    agents: () => [],
    screenText: () => overrides.screenText ?? 'Mistral Large 4 · ask\n> \n',
    screen: () => ({ kind: overrides.screenKind ?? 'unknown' }),
    status: () => 'unknown',
    foreground: () => [],
    foregroundCwd: () => '/tmp/repo',
    processes: () => proc,
    sessionState: () => 'running',
    workspaces: () => [],
    upLaunch: {
      agentPanes: () => ['pane-1'],
      processInfo: () => proc,
      processStartOf: () => 500,
      readProcess: () => null,
    },
  } as unknown as RestartSources;
}

describe('lite restart when own recorded launch pid is in front of an unlisted pane', () => {
  const recorded: SeatState = {
    id: 'rec-vibe-1',
    stage: 'launched',
    pane: 'pane-1',
    workspace: 'ws-1',
    pane_shell: 1000,
    pane_shell_start: 500,
    launched: { shell: 1000, cli: [2000] },
  };

  test('under lite, admits SIGTERM recovery when front process carries seat own recorded launch pid', () => {
    const res = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', fakeSeat(), recorded, [], false, false, fakeSources(),
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(res.kind).toBe('ok');
    if (res.kind === 'ok') {
      expect(res.agent?.pane).toBe('pane-1');
      expect(res.liteUnknownIdle).toBe(true);
      expect(res.proven).toEqual({ shell: 1000, foreground: [2000] });
    }
  });

  test('refuses non-lite, human seats, working seats, unsent text, and foreign pids', () => {
    // Non-lite still refuses
    const strict = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', fakeSeat(), recorded, [], false, false, fakeSources(),
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, false,
    );
    expect(strict.kind).toBe('busy');

    // Human seat still refuses under lite
    const human = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', fakeSeat({ human: true }), recorded, [], false, false, fakeSources(),
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(human.kind).toBe('busy');

    // Working seat still refuses under lite
    const working = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', fakeSeat(), recorded, [], false, false, fakeSources({ screenKind: 'working' }),
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(working.kind).toBe('busy');
    if (working.kind === 'busy') expect(working.message).toContain('working');

    // Unsent text still refuses under lite
    const unsent = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', fakeSeat(), recorded, [], false, false, fakeSources({ screenKind: 'unsent' }),
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(unsent.kind).toBe('busy');
    if (unsent.kind === 'busy') expect(unsent.message).toContain('unsent');

    // Different foreground pid (not the seat's recorded launch pid) still refuses (replaced)
    const foreign = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', fakeSeat(), recorded, [], false, false, fakeSources({ proc: { shell: 1000, foreground: [9999] } }),
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(foreign.kind).toBe('replaced');
  });
});
