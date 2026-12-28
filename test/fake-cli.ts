// Stands in for codex, agy, grok and vibe: the first word names which. Each takes its CLI's options
// and prints what a recorded turn of that CLI printed (Codex: its documentation). It calls no
// model. As in fake-claude.ts, the last line of the prompt says how the turn goes; `limit <cli>`
// and `odd <cli>` act only on the CLI they name.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeProof } from './fake-worktree.ts';

const [cli = '', ...argv] = process.argv.slice(2);
const option = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const print = (line: unknown): void => { process.stdout.write(`${JSON.stringify(line)}\n`); };

if (argv[0] === '--version') {
  console.log(`${cli} 1.0.0`);
  process.exit(0);
}

// `agy usage --json`, in the form recorded on 2026-12-17. The share left of its five hours is in
// ~/fake-agy-usage, 0.9 without it; the week's bucket has no reset time, as one there had not.
if (cli === 'agy' && argv[0] === 'usage') {
  const file = join(process.env.HOME!, 'fake-agy-usage');
  const left = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0.9;
  const bucket = (id: string, window: string, remaining: number, reset?: string) => ({
    id, name: id, description: '', window, remaining_fraction: remaining, ...(reset ? { reset_time: reset } : {}),
  });
  print({
    conversation_id: 'usage', status: 'SUCCESS', response: '', duration_seconds: 0.4, num_turns: 0, usage: { total_tokens: 0 },
    command: { name: 'usage', data: { description: 'Usage', groups: [
      { name: 'Pro', description: '', buckets: [bucket('pro-5h', '5h', left, new Date(Date.now() + 3_600_000).toISOString()), bucket('pro-week', 'weekly', 0.95)] },
      { name: 'Flash', description: '', buckets: [bucket('flash-5h', '5h', 1, new Date(Date.now() + 3_600_000).toISOString())] },
    ] } },
  });
  process.exit(0);
}

const resumed = cli === 'codex' ? (argv[1] === 'resume' ? argv[2] : undefined) : cli === 'grok' ? option('-r') : option('--resume');
const id = resumed ?? option('-s') ?? crypto.randomUUID();
const folder = join(process.env.HOME!, 'fake-conversations');
const file = join(folder, id);
if (resumed !== undefined && !existsSync(file)) {
  console.error(`conversation ${id} not found`);
  process.exit(1);
}

const raw = cli === 'grok' || cli === 'vibe' ? readFileSync(option('--prompt-file')!, 'utf8') : await Bun.stdin.text();
const prompt = cli === 'agy' ? (JSON.parse(raw) as { message: { content: string } }).message.content : raw;
const order = prompt.trim().split('\n').at(-1)!;
const [, word = '', rest = ''] = /(\w+) ?(.*)$/.exec(order.replace(/^.*?: /, '')) ?? [];
mkdirSync(folder, { recursive: true });
appendFileSync(file, `${JSON.stringify(prompt)}\n`);

/** Recorded on 2026-12-16 and 17. Nobody has seen the limit of agy or vibe: theirs are guesses. */
const LIMITS: Record<string, string> = {
  codex: 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.',
  grok: "Increase limits for faster responses: You're out of usage. Switch to Auto, or ask your admin to increase your limit to continue.",
  agy: 'RESOURCE_EXHAUSTED',
  vibe: 'Rate limit exceeded',
};
const madeUp = argv.find((one) => one.includes('team-proof'));
const failure = madeUp !== undefined ? `model not found: ${madeUp}` : rest === cli ? { limit: LIMITS[cli], odd: 'the moon is full' }[word] : undefined;
if (word === 'sleep') await Bun.sleep(Number(rest));
const answer = word === 'gitproof' ? worktreeProof(file) : word === 'recall' ? String(readFileSync(file, 'utf8').trim().split('\n').length) : word === 'where' ? process.cwd() : `ok: ${order}`;

if (cli === 'codex') {
  print({ type: 'thread.started', thread_id: id });
  print({ type: 'turn.started' });
  if (failure !== undefined) {
    print({ type: 'turn.failed', error: { message: failure } });
    process.exit(1);
  }
  print({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: answer } });
  print({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
} else if (cli === 'agy') {
  print({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review' } });
  if (word === 'toolerror') {
    print({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'run_command',
      tool_info: { error: { type: 'TOOL_ERROR', message: 'denied: private command' } } } });
    print({ event: 'result', result: { status: 'SUCCESS', response: '  ', usage: { total_tokens: 15 }, denied_actions: [{}] } });
    process.exit(0);
  }
  print({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: answer } });
  print({
    event: 'result',
    result: failure === undefined
      ? { conversation_id: id, status: 'SUCCESS', response: `${answer}\n`, usage: { total_tokens: 15 } }
      : { conversation_id: id, status: 'ERROR', error: failure },
  });
} else if (cli === 'grok') {
  print({ type: 'system', subtype: 'init', session_id: id, model: option('--model'), permissionMode: 'default' });
  if (failure !== undefined) {
    print({ type: 'error', message: failure });
    process.exit(1);
  }
  print({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
  print({ type: 'result', subtype: 'success', is_error: false, result: answer, session_id: id, usage: { inputTokens: 10, outputTokens: 5 } });
} else if (cli === 'vibe') {
  if (failure !== undefined) {
    console.log(`Error: ${failure}`);
    process.exit(1);
  }
  console.log(JSON.stringify([{ role: 'user', content: prompt }, { role: 'assistant', content: answer, sessionId: id }], null, 2));
}
