// The one proof that an unnamed pane still runs the seat's own launch (src/launch/reboot-rebind.ts
// `ownLaunchInFront`): the recorded shell and the recorded CLI itself, each at its recorded birth,
// read now, and no other CLI in front. Synthetic readings only.
import { describe, expect, test } from 'bun:test';
import type { PaneProcesses } from '../src/herdr.ts';
import { ownLaunchInFront } from '../src/launch/reboot-rebind.ts';

const RECORD = { launched: { shell: 10, cli: [11, 12], cli_start: [5, 6], cli_anchor: 11 }, pane_shell: 10, pane_shell_start: 4 };
const BIRTHS: Record<number, number> = { 10: 4, 11: 5, 12: 6, 13: 9, 20: 8 };
const TREE: Record<number, { ppid: number; name: string }> = {
  10: { ppid: 1, name: 'zsh' }, 11: { ppid: 10, name: 'claude' }, 12: { ppid: 11, name: 'node' }, 13: { ppid: 11, name: 'bash' }, 20: { ppid: 10, name: 'claude' },
};
const ask = (over: {
  record?: object; processes?: PaneProcesses | null; births?: Record<number, number | null>; tree?: Record<number, { ppid: number; name: string } | null>; cli?: string;
} = {}): boolean => ownLaunchInFront({
  cli: over.cli ?? 'claude-code',
  recorded: { ...RECORD, ...over.record } as never,
  processes: over.processes === undefined ? { shell: 10, foreground: [11, 12] } : over.processes,
  startOf: (pid) => ({ ...BIRTHS, ...over.births })[pid] ?? null,
  readProcess: (pid) => ({ ...TREE, ...over.tree })[pid] ?? null,
});

describe('the launch itself in front', () => {
  test('its shell, its CLI and its own children, at their births', () => {
    expect(ask()).toBe(true);
    expect(ask({ processes: { shell: 10, foreground: [10, 11] } })).toBe(true);
    // A child the CLI started since is its own by parentage.
    expect(ask({ processes: { shell: 10, foreground: [11, 13] } })).toBe(true);
    // A launch recorded without its anchor: the one recorded process under the CLI's name.
    expect(ask({ record: { launched: { shell: 10, cli: [11, 12], cli_start: [5, 6] } } })).toBe(true);
  });
  const refused: [string, Parameters<typeof ask>[0]][] = [
    ['no process reading', { processes: null }],
    ['another shell', { processes: { shell: 9, foreground: [11] } }],
    ['the shell of another birth', { births: { 10: 99 } }],
    ['the shell\'s birth unread', { births: { 10: null } }],
    ['the shell\'s birth not recorded', { record: { pane_shell_start: undefined } }],
    ['the CLI of another birth (its pid reused)', { births: { 11: 99 } }],
    ['the CLI\'s birth unread', { births: { 11: null } }],
    ['no recorded CLI births', { record: { launched: { shell: 10, cli: [11, 12], cli_anchor: 11 } } }],
    ['births that do not cover every recorded pid', { record: { launched: { shell: 10, cli: [11, 12], cli_start: [5], cli_anchor: 11 } } }],
    ['only its helper left in front', { processes: { shell: 10, foreground: [12] } }],
    ['its helper beside another CLI', { processes: { shell: 10, foreground: [12, 20] } }],
    ['its CLI beside another CLI', { processes: { shell: 10, foreground: [11, 20] } }],
    ['its CLI beside another CLI\'s name under it', { processes: { shell: 10, foreground: [11, 13] }, tree: { 13: { ppid: 11, name: 'codex' } } }],
    ['a process that is not the CLI\'s child', { processes: { shell: 10, foreground: [11, 13] }, tree: { 13: { ppid: 10, name: 'vim' } } }],
    ['a process that cannot be read', { processes: { shell: 10, foreground: [11, 13] }, tree: { 13: null } }],
    ['a recorded child that is now another CLI', { tree: { 12: { ppid: 11, name: 'codex' } } }],
    ['a recorded child that is now this CLI', { tree: { 12: { ppid: 11, name: 'claude' } } }],
    ['a recorded wrapper above it under a CLI\'s name', { processes: { shell: 10, foreground: [11, 12] }, tree: { 11: { ppid: 12, name: 'claude' }, 12: { ppid: 10, name: 'codex' } } }],
    ['its helper of another birth', { births: { 12: 99 } }],
    ['a pid that is no longer the CLI', { tree: { 11: { ppid: 10, name: 'vim' } } }],
    ['a CLI that is not under its shell', { tree: { 11: { ppid: 1, name: 'claude' } } }],
    ['no anchor and two processes of the CLI\'s name', { record: { launched: { shell: 10, cli: [11, 12], cli_start: [5, 6] } }, tree: { 12: { ppid: 11, name: 'claude' } } }],
    ['only the shell', { processes: { shell: 10, foreground: [10] } }],
    ['a CLI with no profile', { cli: 'nothing' }],
  ];
  for (const [name, over] of refused) test(`${name} is not proven`, () => { expect(ask(over)).toBe(false); });
});
