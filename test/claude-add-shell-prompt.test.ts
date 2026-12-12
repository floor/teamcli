// Regression tests for bare shell prompt classification before typing a launch line:
// 1. Exact two-line screen (lobby path line + bare zsh "❯") classifies as a bare shell
//    even when the lobby path contains model names (reviewer-deepseek, deepseek-v3, gpt-5, claude-opus).
// 2. Shell identification uses herdr's foreground process name (comm only, never args/env),
//    accepting a proven shell (e.g. zsh/-zsh) regardless of prompt glyph while refusing any
//    non-shell process (e.g. claude) and any live agent frame/footer.
import { describe, expect, test } from 'bun:test';
import { paneProcessesOf } from '../src/herdr.ts';
import { bareShellEmptyPrompt, matchedAgentMarker } from '../src/launch/bare-shell.ts';
import { isShellProcessName, paneHoldsOnlyShell } from '../src/launch/identity.ts';
import { sendSeatLaunchLine } from '../src/launch/shell-launch.ts';

describe('claude add shell prompt classification (process-name + path-safe)', () => {
  test('exact two-line lobby path + bare zsh ❯ classifies as a bare shell and sends launch line', () => {
    const paths = [
      '~/.config/team/lobbies/teamcli/reviewer-deepseek',
      '~/.config/team/lobbies/teamcli/reviewer-deepseek-v3',
      '~/.config/team/lobby/s-claude-opus',
      '~/.config/team/lobby/s-gpt-5',
    ];
    for (const dir of paths) {
      const frame = `${dir}\n❯`;
      expect(matchedAgentMarker(frame)).toBeNull();
      const proc = { shell: 100, foreground: [100], foregroundNames: ['zsh'] };
      expect(bareShellEmptyPrompt(frame, 'mac', '/home/user/.config/team/lobbies/teamcli/reviewer-deepseek', { name: 'user', home: '/home/user' }, proc)).toBe(true);

      let sent = false;
      const res = sendSeatLaunchLine({
        expected: undefined,
        processes: () => proc,
        born: () => 500,
        frame: () => frame,
        cwd: () => '/home/user/.config/team/lobbies/teamcli/reviewer-deepseek',
        beforeSend: () => {},
        send: () => { sent = true; return true; },
      });
      expect(res.sent, JSON.stringify(res)).toBe(true);
      expect(sent).toBe(true);
    }
  });

  test('identifies shell by foreground process name (not prompt glyph) and refuses non-shell foreground process', () => {
    expect(isShellProcessName('zsh')).toBe(true);
    expect(isShellProcessName('-zsh')).toBe(true);
    expect(isShellProcessName('/bin/bash')).toBe(true);
    expect(isShellProcessName('claude')).toBe(false);
    expect(isShellProcessName('node')).toBe(false);

    // Custom shell prompt glyph (e.g. ➜) with proven shell foreground process -> admitted
    const customFrame = '~/.config/team/lobbies/teamcli/reviewer-deepseek\n➜';
    const zshProc = { shell: 100, foreground: [100], foregroundNames: ['-zsh'] };
    const ok = sendSeatLaunchLine({
      expected: undefined,
      processes: () => zshProc,
      born: () => 500,
      frame: () => customFrame,
      cwd: () => '/home/user/.config/team/lobbies/teamcli/reviewer-deepseek',
      beforeSend: () => {},
      send: () => true,
    });
    expect(ok.sent).toBe(true);

    // Non-shell foreground process name (claude) -> refused
    const claudeProc = { shell: 100, foreground: [100], foregroundNames: ['claude'] };
    expect(paneHoldsOnlyShell(claudeProc)).toBe(false);
    const refused = sendSeatLaunchLine({
      expected: undefined,
      processes: () => claudeProc,
      born: () => 500,
      frame: () => customFrame,
      cwd: () => '/home/user/.config/team/lobbies/teamcli/reviewer-deepseek',
      beforeSend: () => {},
      send: () => true,
    });
    expect(refused.sent).toBe(false);
    if (!refused.sent) expect(refused.why).toContain('has a process in front of it');
  });

  test('real Claude agent screen with frame/footer still refuses even if process info is shell-only', () => {
    const claudeFrame = [
      'Claude Opus 5.5',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    expect(matchedAgentMarker(claudeFrame)).not.toBeNull();
    const res = sendSeatLaunchLine({
      expected: undefined,
      processes: () => ({ shell: 100, foreground: [100], foregroundNames: ['zsh'] }),
      born: () => 500,
      frame: () => claudeFrame,
      cwd: () => '/home/user/.config/team/lobbies/teamcli/reviewer-deepseek',
      beforeSend: () => {},
      send: () => true,
    });
    expect(res.sent).toBe(false);
    if (!res.sent) expect(res.why).toContain('shows an agent screen');
  });

  test('paneProcessesOf reads only process name (comm), never args or env', () => {
    const parsed = paneProcessesOf({
      process_info: {
        shell_pid: 4200,
        foreground_processes: [{ pid: 4200, name: '-zsh', argv: ['-zsh', '--secret-arg'] }],
      },
    });
    expect(parsed).toEqual({ shell: 4200, foreground: [4200], foregroundNames: ['-zsh'] });
  });
});
