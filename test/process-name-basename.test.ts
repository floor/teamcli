import { describe, expect, test } from 'bun:test';
import { processNameMatches } from '../src/clis.ts';
import { foregroundArgv0 } from '../src/herdr.ts';
import { reportedLiveAgent } from '../src/launch/agent.ts';

describe('path-shaped process names match on basename', () => {
  test('processNameMatches strips directory prefixes for exact and wildcard patterns', () => {
    expect(processNameMatches('/home/demo/.local/share/uv/tools/mistral-vibe/lib/python3.13/site-packages/vibe/_bin/vibe-rs', ['vibe-rs', 'vibe'])).toBe(true);
    expect(processNameMatches('/usr/local/bin/muse-bin-1.4.9-abc', ['muse', 'muse-bin-*'])).toBe(true);
    expect(processNameMatches('/usr/bin/python3', ['vibe-rs', 'vibe'])).toBe(false);
    expect(processNameMatches('vibe-rs', ['vibe-rs', 'vibe'])).toBe(true);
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
