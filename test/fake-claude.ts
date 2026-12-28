// Stands in for `claude -p`: takes the same options, reads the prompt from standard input and
// prints the same JSON lines. It calls no model. A word in the last line of the prompt says how
// the turn goes; a conversation is a file, so a resume can show what it remembers.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeProof } from './fake-worktree.ts';

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const print = (line: unknown): void => { process.stdout.write(`${JSON.stringify(line)}\n`); };

if (argv[0] === '--version') {
  console.log('2.1.352 (Claude Code)');
  process.exit(0);
}

const resumed = option('--resume');
const id = resumed ?? option('--session-id')!;
const folder = join(process.env.HOME!, 'fake-conversations');
const file = join(folder, id);
const usage = { input_tokens: 10, output_tokens: 5 };

const result = (line: Record<string, unknown>): void =>
  print({ type: 'result', session_id: id, is_error: false, usage, permission_denials: [], ...line });

if (resumed !== undefined && !existsSync(file)) {
  result({ subtype: 'error_during_execution', is_error: true, errors: [`No conversation found with session ID: ${id}`] });
  process.exit(1);
}

const prompt = await Bun.stdin.text();
const order = prompt.trim().split('\n').at(-1)!;
const [, word = '', rest = ''] = /(\w+) ?(.*)$/.exec(order.replace(/^.*?: /, '')) ?? [];

// A model id that does not exist, as `team doctor --recipes` sends: the API answers 404. A model
// named `fallback…` stands for a CLI that quietly runs another model instead.
if (option('--model')?.includes('team-proof') && !option('--model')?.startsWith('fallback')) {
  result({ subtype: 'success', is_error: true, api_error_status: 404, result: `API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: ${option('--model')}"}}` });
  process.exit(1);
}

if (word === 'crash') {
  console.error('fake: it broke');
  process.exit(1);
}

mkdirSync(folder, { recursive: true });
appendFileSync(file, `${JSON.stringify(prompt)}\n`);
print({ type: 'system', subtype: 'init', session_id: id, model: word === 'othermodel' || option('--model')?.startsWith('liar') ? 'another-model' : option('--model') });
// The shape a real turn printed on 2026-12-17. `usage 0.85` sets the share; `overage` bills on.
// `usage 0.9 jitter` moves the reset a second later, as two readings of one window may differ.
const resetsAt = Math.floor(Date.now() / 1000) + 3600 + (rest.endsWith(' jitter') ? 1 : 0);
const used = word === 'usage' ? Number(rest.split(' ')[0]) : word === 'overage' ? 1 : 0.1;
print({
  type: 'rate_limit_event',
  rate_limit_info: {
    status: used >= 1 ? 'allowed_warning' : 'allowed', resetsAt, rateLimitType: 'five_hour', isUsingOverage: word === 'overage',
    unifiedWindows: { five_hour: { utilization: used, resetsAt, status: 'allowed' } },
  },
});
if (word === 'overage') await Bun.sleep(5000);

process.on('SIGINT', () => {
  result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', errors: [] });
  process.exit(0);
});

if (word === 'stubborn') {
  process.removeAllListeners('SIGINT');
  process.on('SIGINT', () => {});
  await Bun.sleep(120_000);
}
if (word === 'sleep') await Bun.sleep(Number(rest));
print({ type: 'assistant', message: { content: [{ type: 'text', text: '…' }] } });

// `limit` and `odd` act only on the CLI they name, if they name one, so a swap ends them.
const mine = rest === '' || rest === 'claude';
if (word === 'odd' && mine) {
  result({ subtype: 'success', is_error: true, result: 'the moon is full' });
  process.exit(1);
}
// As `odd`, until the test writes ~/odd-ends: then the message it left waiting is answered.
if (word === 'oddtill' && !existsSync(join(process.env.HOME!, 'odd-ends'))) {
  result({ subtype: 'success', is_error: true, result: 'the moon is full' });
  process.exit(1);
}
if (word === 'limit' && mine) {
  result({
    subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error_status: 429,
    result: 'API Error: Request rejected (429) · [1308][Usage limit reached for 5 hour.]',
  });
  process.exit(1);
}
if (word === 'login') {
  result({ subtype: 'success', is_error: true, api_error_status: 401, result: 'Please run /login' });
  process.exit(1);
}

if (word === 'deny') {
  result({ subtype: 'success', result: 'ok: deny', permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: rest } }] });
  process.exit(0);
}

const answers: Record<string, () => string> = {
  recall: () => String(readFileSync(file, 'utf8').trim().split('\n').length),
  env: () => Object.keys(process.env).sort().join(' '),
  mark: () => process.env.TEAM_TURN ?? 'none',
  endpoint: () => process.env.ANTHROPIC_BASE_URL ?? 'plain login',
  where: () => process.cwd(),
  gitproof: () => worktreeProof(file),
  team: () => {
    const { stdout, stderr } = Bun.spawnSync(['team', ...rest.split(' ')]);
    return `${order}: ${stdout}${stderr}`;
  },
};
result({ subtype: 'success', result: answers[word]?.() ?? `ok: ${order}` });
