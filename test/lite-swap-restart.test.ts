import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { presetFolder } from '../src/swap/folder.ts';
import { inspectSeat } from '../src/commands/restart.ts';
import type { Seat, TeamFile } from '../src/file/types.ts';
import type { SeatState } from '../src/state.ts';

function withLiteEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.TEAMCLI_LITE;
  if (value === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TEAMCLI_LITE;
    else process.env.TEAMCLI_LITE = prev;
  }
}

describe('lite swap cwd preservation and launched-pane restart without herdr agent row', () => {
  test('Grok swap keeps declared same-repo worktree cwd under lite instead of rewriting into worktrees/', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'lite-swap-cwd-'));
    try {
      const repoRoot = join(fakeHome, 'project');
      const seatWorktree = join(fakeHome, 'seats', 's-grok');
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(join(repoRoot, '.agents'), { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot, stdio: 'pipe' });
      writeFileSync(join(repoRoot, 'README.md'), 'hello\n');
      execFileSync('git', ['add', 'README.md'], { cwd: repoRoot, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'pipe' });
      execFileSync('git', ['worktree', 'add', '-b', 'seat/s-grok', seatWorktree], { cwd: repoRoot, stdio: 'pipe' });

      const seat = {
        name: 's-grok',
        label: 's-grok',
        role: 'builder',
        cli: 'grok',
        vendor: 'xai',
        model: 'Grok',
        version: '4.7',
        display: 'Grok 4.7',
        launch: 'grok -m grok-4.7',
        cwd: '../seats/s-grok',
        mode: 'worktree',
      } as unknown as Seat;

      const team = {
        project: 'demo',
        session: 'demo',
        orchestrator: 'lead',
        trust: [],
        workspace: { protected: ['main'], path: '', branch: '' },
        seats: [seat],
      } as unknown as TeamFile;

      const kept = withLiteEnv('1', () =>
        presetFolder({ team, seat, cli: 'grok', root: repoRoot, dir: join(repoRoot, '.agents'), home: fakeHome }),
      );
      expect(kept).toEqual({ cwd: '../seats/s-grok', mode: 'worktree' });

      const off = withLiteEnv(undefined, () =>
        presetFolder({ team, seat, cli: 'grok', root: repoRoot, dir: join(repoRoot, '.agents'), home: fakeHome }),
      );
      expect('why' in off || off.cwd !== '../seats/s-grok').toBe(true);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test('inspectSeat under lite admits stage=launched vibe/deepseek pane absent from herdr agent list when shell matches', () => {
    const seat = {
      name: 's-vibe',
      label: 's-vibe',
      role: 'builder',
      cli: 'vibe',
      vendor: 'mistral',
      model: 'Mistral Medium',
      version: '3.5',
      display: 'Mistral Medium 3.5',
      launch: 'vibe',
      cwd: '/tmp/seat-vibe',
      mode: 'worktree',
    } as unknown as Seat;

    const recorded: SeatState = {
      stage: 'launched',
      pane: 'pane-2',
      pane_shell: 4242,
      pane_shell_start: 1700000000000,
    };

    const proc = {
      shell: 4242,
      foreground: [4300],
    };

    const sources = {
      home: '/tmp',
      screen: () => ({ kind: 'unknown' as const }),
      screenText: () => 'unclassified frame',
      foregroundCwd: () => '/tmp/seat-vibe',
      processes: () => proc,
      upLaunch: {
        processInfo: () => proc,
        processStartOf: () => 1700000000000,
      },
    } as unknown as Parameters<typeof inspectSeat>[8];

    // Lite OFF: refuses because recorded launch shell is not free
    const off = inspectSeat('/tmp', 'demo', 's-vibe', seat, recorded, [], false, false, sources, false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, false);
    expect(off.kind).toBe('busy');
    if (off.kind === 'busy') expect(off.message).toContain('could not be proven safe');

    // Lite ON with empty herdr agents list (vibe / undetected deepseek): admits SIGTERM restart
    const on = inspectSeat('/tmp', 'demo', 's-vibe', seat, recorded, [], false, false, sources, false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true);
    expect(on.kind).toBe('ok');
    if (on.kind === 'ok') {
      expect(on.liteUnknownIdle).toBe(true);
      expect(on.agent?.pane).toBe('pane-2');
    }

    // Lite ON but another seat is named on that pane: still refuses
    const competing = inspectSeat(
      '/tmp', 'demo', 's-vibe', seat, recorded,
      [{ pane: 'pane-2', workspace: 'w2', name: 'other-seat', agent: 'claude-code', status: 'idle', cwd: '/tmp/other' }],
      false, false, sources, false, true, undefined, { 's-vibe': recorded }, undefined, undefined, false, true,
    );
    expect(competing.kind).toBe('busy');
    if (competing.kind === 'busy') expect(competing.message).toContain('could not be proven safe');
  });
});
