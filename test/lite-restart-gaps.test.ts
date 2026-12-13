// Tests for lite restart gaps:
// (a) Stale TUI residue left on a bare sole shell after SIGTERM does not reuse the dirty pane.
// (b) A recorded pane no longer listed by the host under lite clears the stale record and launches
//     fresh without --abandon; an unlisted live pane under allowLiteUnknownIdle admits SIGTERM
//     while still refusing working/unsent and non-lite mode.
import { describe, expect, test } from 'bun:test';
import { inspectSeat, type RestartSources } from '../src/commands/restart.ts';
import type { Seat } from '../src/file/types.ts';
import { bareShellEmptyPrompt, screenShowsAgentMarker } from '../src/launch/bare-shell.ts';
import { signalProblem } from '../src/launch/stop-guard.ts';
import type { SeatState } from '../src/state.ts';

function fakeSeat(name: string, cli: Seat['cli']): Seat {
  return {
    name,
    role: 'builder',
    cli,
    vendor: 'synthetic',
    model: cli === 'vibe' ? 'Mistral' : 'DeepSeek',
    version: '1',
    launch: cli,
    cwd: '/tmp/repo',
    label: '',
    parked: false,
  } as unknown as Seat;
}

function fakeSources(overrides: {
  agentPanes?: string[] | null;
  processInfo?: RestartSources['upLaunch']['processInfo'];
  screenText?: string;
} = {}): RestartSources {
  return {
    home: '/tmp/home',
    agents: () => [],
    screenText: () => overrides.screenText,
    screen: () => ({ kind: 'unknown' }),
    status: () => 'unknown',
    foregroundCwd: () => '/tmp/repo',
    processes: () => null,
    sessionState: () => 'running',
    workspaces: () => [],
    upLaunch: {
      agentPanes: () => overrides.agentPanes ?? [],
      processInfo: overrides.processInfo ?? (() => null),
      processStartOf: () => 1000,
    },
  } as unknown as RestartSources;
}

describe('lite restart gaps (stale TUI residue after SIGTERM and unlisted recorded pane)', () => {
  test('(a) stale TUI residue on a bare shell after SIGTERM fails bareShellEmptyPrompt and matches agent marker', () => {
    const staleScreen = [
      '────────────────────────────────────────────',
      'DeepSeek Chat · bypass permissions',
      '> ',
      '────────────────────────────────────────────',
    ].join('\n');
    expect(bareShellEmptyPrompt(staleScreen, 'srv', '/tmp/repo')).toBe(false);
    expect(screenShowsAgentMarker(staleScreen)).toBe(true);
  });

  test('(b1) inspectSeat under lite treats a recorded pane no longer listed by the host as gone (clearGoneRecord)', () => {
    const seat = fakeSeat('s-vibe', 'vibe');
    const recorded: SeatState = {
      id: 'rec-vibe-1',
      stage: 'launched',
      pane: 'pane-8',
      workspace: 'w8',
      pane_shell: 2910887,
      pane_shell_start: 1000,
    };
    const sources = fakeSources({ agentPanes: ['pane-1', 'pane-2'] });

    // Under lite: host no longer lists pane-8 -> clearGoneRecord without --abandon
    const liteRes = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', seat, recorded, [], false, false, sources,
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(liteRes.kind).toBe('ok');
    if (liteRes.kind === 'ok') {
      expect(liteRes.agent).toBeUndefined();
      expect(liteRes.clearGoneRecord).toBe('pane-8');
    }

    // Without lite: still refuses
    const strictRes = inspectSeat(
      '/tmp/repo', 'demo', 's-vibe', seat, recorded, [], false, false, sources,
      false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, false,
    );
    expect(strictRes.kind).toBe('busy');
  });

  test('(b2) signalProblem admits SIGTERM for a proven unlisted lite seat while keeping non-lite and working refusals', () => {
    const seat = { seat: 's-vibe', cli: 'vibe', pane: 'pane-8', workspace: 'w8', proven: true as const };

    // Non-lite: refuses because host does not list pane
    expect(signalProblem('SIGTERM', seat, {
      agents: () => [],
      screen: () => 'Mistral Medium 3.5 · ask\n> \n',
      status: () => 'unknown',
      home: '/tmp/home',
    })).toBe('the host does not list its pane any more');

    // Lite (allowLiteUnknownIdle): admits SIGTERM on resting unlisted pane
    expect(signalProblem('SIGTERM', seat, {
      agents: () => [],
      screen: () => 'Mistral Medium 3.5 · ask\n> \n',
      status: () => 'unknown',
      home: '/tmp/home',
      allowLiteUnknownIdle: true,
    })).toBeNull();

    // Lite: still refuses if screen shows working
    expect(signalProblem('SIGTERM', seat, {
      agents: () => [],
      screen: () => 'Thinking… (esc to interrupt)\n',
      status: () => 'working',
      home: '/tmp/home',
      allowLiteUnknownIdle: true,
    })).toContain('no longer free');
  });
});
