import { describe, expect, test } from 'bun:test';
import { processNameMatches } from '../src/clis.ts';
import { foregroundArgv0, paneProcessesOf } from '../src/herdr.ts';
import { reportedLiveAgent } from '../src/launch/agent.ts';

describe('process name matching and herdr comm-only foreground names', () => {
  test('processNameMatches requires plain comm (never matches path-shaped /tmp/claude)', () => {
    expect(processNameMatches('/tmp/claude', ['claude'])).toBe(false);
    expect(processNameMatches('/home/demo/.local/share/uv/tools/mistral-vibe/lib/python3.13/site-packages/vibe/_bin/vibe-rs', ['vibe-rs', 'vibe'])).toBe(false);
    expect(processNameMatches('/usr/local/bin/muse-bin-1.4.9-abc', ['muse', 'muse-bin-*'])).toBe(false);
    expect(processNameMatches('vibe-rs', ['vibe-rs', 'vibe'])).toBe(true);
    expect(processNameMatches('muse-bin-1.4.9-abc', ['muse', 'muse-bin-*'])).toBe(true);
    expect(processNameMatches('claude', ['claude'])).toBe(true);
  });

  test('paneProcessesOf reads comm (name) only and treats missing name as unknown even when argv0 is present', () => {
    const withComm = paneProcessesOf({
      process_info: {
        shell_pid: 100,
        foreground_processes: [{ pid: 100, name: 'zsh', argv0: '/bin/zsh' }],
      },
    });
    expect(withComm).toEqual({ shell: 100, foreground: [100], foregroundNames: ['zsh'] });

    const argv0Only = paneProcessesOf({
      process_info: {
        shell_pid: 100,
        foreground_processes: [{ pid: 100, argv0: '/bin/zsh' }],
      },
    });
    expect(argv0Only).toEqual({ shell: 100, foreground: [100] });
    expect(argv0Only?.foregroundNames).toBeUndefined();
  });

  test('foregroundArgv0 normalizes path-shaped argv0 and argv[0] to basename', () => {
    const info = {
      process_info: {
        foreground_processes: [
          { argv0: '/home/demo/.local/bin/vibe-rs' },
          { argv: ['/opt/tools/vibe', '--approval-policy', 'ask'] },
          { argv0: 'zsh' },
        ],
      },
    };
    const fg = foregroundArgv0(info);
    expect(fg).toEqual(['vibe-rs', 'vibe', 'zsh']);
    expect(reportedLiveAgent(fg, ['vibe-rs', 'vibe'])).toBe(true);
  });
});
