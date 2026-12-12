// Regression test: a fresh shell prompt whose folder name contains "deepseek" (e.g.
// ~/.config/team/lobby/s-deepseek) must NOT false-positive as an agent screen, while real agent
// screens still fail and quote which marker matched (one short label, no pane dump).
import { describe, expect, test } from 'bun:test';
import { bareShellEmptyPrompt, matchedAgentMarker, screenShowsAgentMarker } from '../src/launch/bare-shell.ts';
import { sendSeatLaunchLine } from '../src/launch/shell-launch.ts';

describe('bareShellEmptyPrompt and matchedAgentMarker for deepseek folder paths', () => {
  test('two-line shell prompt in ~/.config/team/lobby/s-deepseek is a bare shell, not an agent screen', () => {
    const frame = '~/.config/team/lobby/s-deepseek\n❯ ';
    expect(matchedAgentMarker(frame)).toBeNull();
    expect(screenShowsAgentMarker(frame)).toBe(false);
    expect(bareShellEmptyPrompt(frame, 'srv', '/home/user/.config/team/lobby/s-deepseek', { name: 'user', home: '/home/user' })).toBe(true);
  });

  test('stock bash prompt in ~/.config/team/lobby/s-deepseek is a bare shell, not an agent screen', () => {
    const frame = 'user@srv:~/.config/team/lobby/s-deepseek$ ';
    expect(matchedAgentMarker(frame)).toBeNull();
    expect(screenShowsAgentMarker(frame)).toBe(false);
    expect(bareShellEmptyPrompt(frame, 'srv', '/home/user/.config/team/lobby/s-deepseek', { name: 'user', home: '/home/user' })).toBe(true);
  });

  test('real DeepSeek agent screen still fails and sendSeatLaunchLine quotes which marker matched without dumping pane', () => {
    const agentFrame = [
      'DeepSeek Chat · ready',
      '> ',
    ].join('\n');
    expect(matchedAgentMarker(agentFrame)).toBe('model-banner:DeepSeek Chat');
    expect(screenShowsAgentMarker(agentFrame)).toBe(true);
    expect(bareShellEmptyPrompt(agentFrame, 'srv', '/home/user/.config/team/lobby/s-deepseek', { name: 'user', home: '/home/user' })).toBe(false);

    const res = sendSeatLaunchLine({
      expected: undefined,
      processes: () => ({ shell: 100, foreground: [100] }),
      born: () => 500,
      frame: () => agentFrame,
      cwd: () => '/home/user/.config/team/lobby/s-deepseek',
      beforeSend: () => {},
      send: () => true,
    });
    expect(res.sent).toBe(false);
    if (!res.sent) {
      expect(res.why).toBe('shows an agent screen (matched model-banner:DeepSeek Chat), not a shell prompt');
    }
  });
});
