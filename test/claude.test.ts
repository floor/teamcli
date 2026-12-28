import { describe, expect, test } from 'bun:test';
import type { Launch } from '../src/cli/adapter.ts';
import { claude } from '../src/cli/claude.ts';

const launch = (change: Partial<Launch> = {}): Launch => ({
  recipe: { lab: 'claude', cli: 'claude', model: 'claude-opus-5-5', account: 'main' },
  role: { name: 'builder', dir: '/nowhere', brief: 'You build.', read: [], write: [], run: ['git', 'bun test'], deny: ['git push --force*'], extra: { claude: ['WebFetch'] }, ssh: false },
  effort: 'high', bypass: false, cwd: '/w', read: ['/p'], write: ['/w'], promptFile: '/in', socket: '/t/daemon.sock',
  conversation: { id: 'c1', resume: false }, ...change,
});
const after = (argv: string[], flag: string): string => argv[argv.indexOf(flag) + 1]!;
const parse = (line: unknown) => claude.parse(JSON.stringify(line));

describe('the Claude command line', () => {
  test('a first turn names its conversation, a later one resumes it, never both', () => {
    const first = claude.argv(launch());
    expect(first.slice(0, 3)).toEqual(['-p', '--session-id', 'c1']);
    expect(first).not.toContain('--resume');
    const later = claude.argv(launch({ conversation: { id: 'c1', resume: true } }));
    expect(later.slice(0, 3)).toEqual(['-p', '--resume', 'c1']);
    expect(later).not.toContain('--session-id');
  });

  test('the role becomes path and command rules', () => {
    const argv = claude.argv(launch());
    expect(after(argv, '--allowedTools').split(',')).toEqual([
      'Read(//p/**)', 'Read(//w/**)', 'Edit(//w/**)', 'Bash(git *)', 'Bash(bun test)', 'WebFetch',
    ]);
    const denied = after(argv, '--disallowedTools').split(',');
    expect(denied).toContain('Bash(git push --force*)');
    expect(denied).toContain(`Read(/${process.env.HOME}/.ssh/**)`);
    expect(denied).toContain(`Read(/${process.env.HOME}/.config/gh/**)`);
    expect(denied).toContain(`Edit(/${process.env.HOME}/.netrc)`);
    expect(denied).toContain(`Edit(/${process.env.HOME}/.claude.json)`);
    expect(denied).toContain('Read(//**/.env)');
  });

  test('hooks are off and the sandbox is on; bypass drops the sandbox, never the hooks setting', () => {
    const settings = JSON.parse(after(claude.argv(launch()), '--settings'));
    expect(settings).toMatchObject({
      disableAllHooks: true,
      sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false },
    });
    expect(settings.sandbox.filesystem.allowWrite).toEqual(['/w']);
    expect(settings.sandbox.filesystem.denyRead).toContain(`${process.env.HOME}/.ssh`);
    // A commit in a worktree writes in the repository's .git; gh keeps its settings in the seat's own folder.
    const worktree = JSON.parse(after(claude.argv(launch({ gitDir: '/p/.git', ghDir: '/t/gh/demo/b' })), '--settings'));
    expect(worktree.sandbox.filesystem.allowWrite).toEqual(['/w', '/p/.git', '/t/gh/demo/b']);
    const open = claude.argv(launch({ bypass: true }));
    expect(JSON.parse(after(open, '--settings'))).toEqual({ disableAllHooks: true });
    expect(after(open, '--permission-mode')).toBe('bypassPermissions');
  });

  test('a key goes into the environment, never on the command line', () => {
    const glm = launch({ key: 'made-up', recipe: { lab: 'glm', cli: 'claude', model: 'glm-5.3', account: 'zai', endpoint: 'https://x/api' } });
    expect(claude.env(glm)).toMatchObject({ ANTHROPIC_BASE_URL: 'https://x/api', ANTHROPIC_AUTH_TOKEN: 'made-up', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3' });
    expect(claude.argv(glm).join(' ')).not.toContain('made-up');
    expect(claude.env(launch())).toEqual({});
  });
});

describe('what Claude prints', () => {
  test('a whole turn', () => {
    expect(parse({ type: 'system', subtype: 'init', session_id: 'c1', model: 'claude-opus-5-5' }))
      .toEqual([{ type: 'started', conversation: 'c1', model: 'claude-opus-5-5' }]);
    expect(parse({ type: 'assistant', message: {} })).toEqual([{ type: 'activity' }]);
    // As a real turn printed it, 2026-12-17.
    expect(parse({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed', resetsAt: 1798142400, rateLimitType: 'seven_day', overageStatus: 'allowed', isUsingOverage: false,
        unifiedWindows: { seven_day: { utilization: 0.02, resetsAt: 1798142400, status: 'allowed' } },
      },
    })).toEqual([{ type: 'usage', window: 'seven_day', used: 0.02, resetsAt: 1798142400000, overage: false }]);
    expect(parse({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } }))
      .toEqual([{ type: 'usage', window: 'five_hour', used: 1, resetsAt: null, overage: false }]);
    expect(parse({
      type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 3, output_tokens: 4 },
      permission_denials: [{ tool_name: 'Bash', tool_use_id: 't', tool_input: { command: 'npm publish' } }],
    })).toEqual([{ type: 'denied', tool: 'Bash', input: 'npm publish' }, { type: 'ended', outcome: 'done', text: 'ok', tokens: 7 }]);
  });

  const result = (line: Record<string, unknown>) => parse({ type: 'result', ...line }).at(-1);

  test('the JSON decides how it ended', () => {
    // The GLM limit, as the CLI test recorded it.
    const limit = 'API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour. Your limit will reset at 2026-12-17 07:33:01]';
    expect(result({ subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error_status: 429, result: limit }))
      .toEqual({ type: 'ended', outcome: 'quota', text: limit, tokens: 0 });
    expect(result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', errors: [] })).toMatchObject({ outcome: 'cut' });
    expect(result({ subtype: 'success', is_error: true, api_error_status: 401, result: 'Please run /login' })).toMatchObject({ outcome: 'login' });
    expect(result({ subtype: 'success', is_error: true, api_error_status: 404, result: 'no such model' })).toMatchObject({ outcome: 'model' });
    expect(result({ subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: c1'] }))
      .toMatchObject({ outcome: 'error', text: 'No conversation found with session ID: c1' });
    expect(claude.lostConversation('No conversation found with session ID: c1')).toBe(true);
  });

  test('a line that is not JSON says nothing', () => {
    expect(claude.parse('Warning: something')).toEqual([]);
  });
});
