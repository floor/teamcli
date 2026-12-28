// Codex, Gemini, Grok and Mistral: their command lines, and lines they really printed. A line
// marked "documented" comes from the CLI's public documentation instead.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliAdapter, Launch, RunEvent } from '../src/cli/adapter.ts';
import { EFFORTS } from '../src/cli/efforts.ts';
import { ADAPTERS } from '../src/cli/index.ts';
import { gitEnv, Turns } from '../src/runner.ts';
import { spawnSync } from 'node:child_process';

const { agy, codex, grok, vibe } = ADAPTERS as Record<'agy' | 'codex' | 'grok' | 'vibe', CliAdapter>;
const launch = (change: Partial<Launch> = {}): Launch => ({
  recipe: { lab: 'x', cli: 'x', model: 'm1', account: 'main' },
  role: { name: 'builder', dir: '/nowhere', brief: 'You "build".', read: [], write: [], run: ['git'], deny: ['git push --force*'], extra: {}, ssh: false },
  effort: 'low', bypass: false, cwd: '/w', read: ['/p'], write: ['/w'], promptFile: '/in', socket: '/s',
  conversation: { id: 'c1', resume: false }, ...change,
});
const resumed = { conversation: { id: 'c1', resume: true } };
const end = (adapter: CliAdapter, line: unknown) => adapter.parse(JSON.stringify(line)).at(-1);

test('every CLI has its effort words', () => expect(Object.keys(EFFORTS).sort()).toEqual(Object.keys(ADAPTERS).sort()));

test.each(Object.entries(ADAPTERS))('%s: no prompt on the command line, and noise says nothing', (_, adapter) => {
  expect(adapter.argv(launch()).join(' ')).not.toContain('the prompt');
  if (!adapter.whole) expect(adapter.parse('Warning: x')).toEqual([]);
});

describe('Codex', () => {
  test('takes the same settings on the first turn and on a later one', () => {
    const [first, later] = [codex.argv(launch({ gitDir: '/p/.git' })), codex.argv(launch({ gitDir: '/p/.git', ...resumed }))];
    expect(first.slice(0, 2)).toEqual(['exec', '--json']);
    expect(later.slice(0, 4)).toEqual(['exec', 'resume', 'c1', '--json']);
    expect(later.slice(3)).toEqual(first.slice(1));
    expect(first).toContain('developer_instructions="You \\"build\\"."');
    const files = first.find((word) => word.startsWith('permissions.team.filesystem='))!;
    for (const rule of ['":root"="read"', '"/w"="write"', `"${process.env.HOME}/.ssh"="deny"`]) expect(files).toContain(rule);
    expect(files).not.toContain('"/p/.git"="write"');
    expect(codex.argv(launch({ bypass: true })).join(' ')).not.toContain('permissions.team');
  });

  test('its documented lines, and its recorded limit', () => {
    expect(end(codex, { type: 'thread.started', thread_id: 't1' })).toEqual({ type: 'started', conversation: 't1', model: null });
    expect(end(codex, { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'ok' } })).toEqual({ type: 'activity', said: 'ok' });
    expect(end(codex, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 } }))
      .toEqual({ type: 'ended', outcome: 'done', text: '', tokens: 12 });
    const limit = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage ...';
    expect(end(codex, { type: 'turn.failed', error: { message: limit } })).toEqual({ type: 'ended', outcome: 'quota', text: limit, tokens: 0 });
  });
});

describe('Grok', () => {
  test('its command line', () => {
    const argv = grok.argv(launch());
    expect(argv.slice(0, 4)).toEqual(['-s', 'c1', '--prompt-file', '/in']);
    expect(argv[argv.indexOf('--allow') + 1]).toBe('Read(//p/**)');
    expect(argv).toContain('Bash(git push --force*)');
    expect(grok.argv(launch(resumed)).slice(0, 2)).toEqual(['-r', 'c1']);
  });

  test('a recorded turn, and a recorded limit', () => {
    expect(end(grok, { type: 'system', subtype: 'init', apiKeySource: 'login', session_id: 'c1', model: 'grok-4.7', permissionMode: 'default' }))
      .toEqual({ type: 'started', conversation: 'c1', model: 'grok-4.7' });
    expect(end(grok, { type: 'thinking', subtype: 'delta', text: 'The' })).toEqual({ type: 'activity' });
    expect(end(grok, {
      type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'c1',
      usage: { inputTokens: 21240, outputTokens: 25, cacheReadTokens: 1152, cacheWriteTokens: 0, reasoningTokens: 24 },
    })).toEqual({ type: 'ended', outcome: 'done', text: 'ok', tokens: 22417 });
    expect(end(grok, { type: 'error', message: "Increase limits for faster responses: You're out of usage. Switch to Auto." })).toMatchObject({ outcome: 'quota' });
  });
});

describe('Gemini', () => {
  test('a read-only agy reviewer opts in only to a fixed revision and a diff with closed options', () => {
    const allow = ['command(git rev-parse --verify HEAD --)',
      'command(git --no-pager diff --no-ext-diff --no-textconv --no-color HEAD~1 HEAD --)'];
    const role = { ...launch().role, name: 'reviewer', read: ['worktree'], extra: { agy: allow } };
    for (const change of [{}, resumed]) {
      const args = agy.argv(launch({ role, write: [], ...change }));
      expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ permissions: { allow } });
      expect(args).not.toContain('--dangerously-skip-permissions');
    }
    for (const rule of ['command(git)', 'command(git show)', 'command(git diff)', 'command(git diff *)',
      'command(team send)', 'command(git --no-pager diff --no-ext-diff --no-textconv --no-color HEAD~1 HEAD)']) {
      expect(() => agy.argv(launch({ role: { ...role, extra: { agy: [rule] } } }))).toThrow('extra.agy');
    }
    for (const change of [{ run: [] }, { write: ['worktree'] }, { name: 'builder' }, { deny: ['git *'] }, { deny: ['*'] }]) {
      expect(() => agy.argv(launch({ role: { ...role, ...change } }))).toThrow('extra.agy');
    }
  });

  test('only an opted-in agy lead gets the four TeamCLI command prefixes on every turn', () => {
    const allow = ['command(team send)', 'command(team reply)', 'command(team status)', 'command(team inbox)'];
    const role = { ...launch().role, name: 'lead', run: ['team', 'git'], extra: { agy: allow } };
    for (const change of [{}, resumed]) {
      const argv = agy.argv(launch({ ...change, role }));
      expect(argv).toContain('--settings');
      expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!)).toEqual({ permissions: { allow } });
      expect(argv).not.toContain('--dangerously-skip-permissions');
    }
    expect(agy.argv(launch({ role: { ...role, extra: {} } }))).not.toContain('--settings');
    for (const bad of ['command(team)', 'command(team remove)', 'command(*)', 'command(git)', 'command(team send *)']) {
      expect(() => agy.argv(launch({ role: { ...role, extra: { agy: [...allow, bad] } } }))).toThrow('extra.agy');
    }
    for (const change of [{ name: 'builder' }, { run: ['git'] }, { deny: ['team send *'] }]) {
      expect(() => agy.argv(launch({ role: { ...role, ...change } }))).toThrow('extra.agy');
    }
  });

  test('its input is one JSON line, with the brief before the first message only', () => {
    const sent = (change: Partial<Launch>) => JSON.parse(agy.input!('hello', launch(change)));
    expect(sent({})).toEqual({ event: 'user', message: { role: 'user', content: 'You "build".\n\n---\n\nhello' } });
    expect(sent(resumed).message.content).toBe('hello');
    expect(agy.argv(launch(resumed)).slice(-3)).toEqual(['--resume', 'c1', '-p=']);
    expect(agy.argv(launch())).not.toContain('--resume');
  });

  test('a recorded turn, and an error in words nobody has seen', () => {
    expect(end(agy, { event: 'init', conversation_id: 'c1', init: { cwd: '/w', tools: [], permission_mode: 'request-review' } }))
      .toEqual({ type: 'started', conversation: 'c1', model: null });
    expect(end(agy, { event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok\n', usage: { total_tokens: 9743 } } }))
      .toEqual({ type: 'ended', outcome: 'done', text: 'ok', tokens: 9743 });
    expect(end(agy, { event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{}] } }))
      .toMatchObject({ outcome: 'error', retryable: false });
    expect(end(agy, { event: 'result', result: { status: 'SUCCESS', response: 'explained', denied_actions: [{}] } }))
      .toMatchObject({ outcome: 'done', text: 'explained' });
    expect(end(agy, { event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED' } })).toMatchObject({ outcome: 'quota' });
    expect(end(agy, { event: 'result', result: { status: 'ERROR', error: 'the moon is full' } })).toMatchObject({ outcome: 'error', text: 'the moon is full' });
  });
});

describe('Mistral', () => {
  test('a conversation keeps its model; only a new one names it', () => {
    expect(vibe.argv(launch())).toContain('--model');
    expect(vibe.argv(launch(resumed))).not.toContain('--model');
    expect(vibe.argv(launch(resumed)).slice(-2)).toEqual(['--resume', 'c1']);
  });

  test('its one array, over several lines', () => {
    const printed = JSON.stringify([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok', sessionId: 'c1' }], null, 2);
    expect(vibe.parse(printed)).toEqual([{ type: 'started', conversation: 'c1', model: null }, { type: 'ended', outcome: 'done', text: 'ok', tokens: 0 }]);
    expect(vibe.parse('Error: rate limit exceeded')).toMatchObject([{ outcome: 'quota' }]);
    expect(vibe.parse('')).toEqual([]);
  });
});

describe('the runner, with a CLI that prints what it is given', () => {
  // `cat` is the CLI: its output is the input of the turn.
  const run = async (adapter: CliAdapter, input: string) => {
    const events: RunEvent[] = [];
    const turns = new Turns(mkdtempSync(join(tmpdir(), 'team-cat-')));
    const cat: CliAdapter = { ...adapter, command: '/bin/cat', argv: () => [], input: (text) => text };
    const { promptFile: _, ...settings } = launch({ cwd: '/' });
    const ended = await turns.begin({ id: 1, team: 't', seat: 's', mark: 'm', input }, cat, settings, (event) => events.push(event)).ended;
    return { ended, events };
  };

  test('a streamed TOOL_ERROR fails only a turn with no final answer', async () => {
    const step = JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR',
      tool_info: { error: { type: 'TOOL_ERROR' } } } });
    const result = (response: string) => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } });
    expect((await run(agy, step + '\n' + result(''))).ended).toMatchObject({ outcome: 'error' });
    expect((await run(agy, step + '\n' + result('recovered'))).ended).toMatchObject({ outcome: 'done', text: 'recovered' });
    expect((await run(agy, result(''))).ended.outcome).toBe('done');
  });

  test('a turn gets the ssh agent only when its role says ssh: true', async () => {
    // The CLI is a shell that says, as Codex would, which SSH_AUTH_SOCK it has.
    const line = String.raw`printf '{"type":"item.completed","item":{"type":"agent_message","text":"agent=%s"}}\n{"type":"turn.completed","usage":{}}\n' ` + '"${SSH_AUTH_SOCK:-none}"';
    const shell: CliAdapter = { ...codex, command: '/bin/sh', argv: () => ['-c', line], input: () => '' };
    const agent = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = '/made/up/agent.sock';
    try {
      const once = async (ssh: boolean) => {
        const turns = new Turns(mkdtempSync(join(tmpdir(), 'team-ssh-')));
        const { promptFile: _, ...settings } = launch({ cwd: '/', role: { ...launch().role, ssh } });
        return (await turns.begin({ id: 1, team: 't', seat: 's', mark: 'm', input: '' }, shell, settings, () => {}).ended).text;
      };
      expect(await once(false)).toBe('agent=none');
      expect(await once(true)).toBe('agent=/made/up/agent.sock');
    } finally {
      if (agent === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = agent;
    }
  });

  test('the last thing said is the answer of a turn that ends without one', async () => {
    const said = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
    const { ended } = await run(codex, `${said('first')}\n${said('last')}\n{"type":"turn.completed","usage":{}}\n`);
    expect(ended).toMatchObject({ outcome: 'done', text: 'last' });
  });

  test('one document over several lines is read whole', async () => {
    const { ended, events } = await run(vibe, JSON.stringify([{ role: 'assistant', content: 'ok', sessionId: 'c1' }], null, 2));
    expect(ended).toMatchObject({ outcome: 'done', text: 'ok' });
    expect(events).toEqual([{ type: 'started', conversation: 'c1', model: null }]);
  });
});

describe('GitHub and the author', () => {
  test('a seat has its own key and author, by the environment of its turn; nothing shared changes', () => {
    const env = gitEnv({ github: 'made-up', author: { name: 'Builder', email: 'builder@example.com' }, ghDir: '/t/gh/demo/b' });
    expect(env).toMatchObject({
      GH_TOKEN: 'made-up', GH_CONFIG_DIR: '/t/gh/demo/b', GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '',
      GIT_AUTHOR_NAME: 'Builder', GIT_AUTHOR_EMAIL: 'builder@example.com', GIT_COMMITTER_EMAIL: 'builder@example.com',
    });
    // The helper reads the key from the environment; the key is never in git's settings.
    expect(env.GIT_CONFIG_VALUE_1).not.toContain('made-up');
    expect(gitEnv({})).toEqual({});
    expect(gitEnv({ ghDir: '/t/isolated' })).toMatchObject({
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '', GIT_TERMINAL_PROMPT: '0',
    });
  });

  test('git takes the key from the helper', () => {
    const helper = gitEnv({ github: 'made-up' }).GIT_CONFIG_VALUE_1!.slice(1);
    // git runs a `!` helper as a shell line, with its action as the last word.
    const out = spawnSync('/bin/sh', ['-c', `${helper} get`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GH_TOKEN: 'made-up' } });
    expect(out.stdout).toBe('username=x-access-token\npassword=made-up\n');
  });
});
