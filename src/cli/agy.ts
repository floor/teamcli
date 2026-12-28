// Gemini, through `agy`. The prompt is one JSON line on standard input.
//
// Measured on 1.6.0, 2026-12-17: a streamed turn gives its conversation id first and its result
// last, and never names the model that ran, so only the made-up-model test can prove a recipe. Its
// first line said permission mode "request-review" though `accept-edits` was asked for, so what
// confines it has still to be measured (design, question 6), and `--sandbox` stays off until then:
// nobody knows yet whether a seat inside it can reach TeamCLI. It has no option for a system
// prompt, so the brief opens the first message of a conversation.
import type { Role } from '../config.ts';
import { UserError } from '../errors.ts';
import { sanitizeAttentionDetail } from '../state-hooks.ts';
import type { CliAdapter, RunEvent } from './adapter.ts';
import { explicitContext, failure, json, object, string, sum } from './json.ts';

/** `agy usage --json`'s windows, by the names Claude Code gives its own. */
const WINDOWS: Record<string, string> = { '5h': 'five_hour', weekly: 'seven_day' };

/**
 * The buckets of `agy usage --json` (its form: vault, design/questions.md, question 4). The output
 * does not say which bucket a model draws on, so each window reads as its fullest bucket.
 */
function usageOf(text: string): Extract<RunEvent, { type: 'usage' }>[] {
  const data = object(object(object(json(text.trim())).command).data);
  const fullest = new Map<string, { used: number; resetsAt: number | null }>();
  for (const group of Array.isArray(data.groups) ? data.groups : []) {
    const buckets = object(group).buckets;
    for (const bucket of Array.isArray(buckets) ? buckets.map(object) : []) {
      const window = WINDOWS[string(bucket.window)] ?? string(bucket.window);
      const remaining = typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : null;
      if (window === '' || remaining === null) continue;
      const reset = Date.parse(string(bucket.reset_time));
      const used = Math.min(1, Math.max(0, 1 - remaining));
      const before = fullest.get(window);
      if (before === undefined || used > before.used) fullest.set(window, { used, resetsAt: Number.isNaN(reset) ? null : reset });
    }
  }
  return [...fullest].map(([window, { used, resetsAt }]) => ({ type: 'usage' as const, window, used, resetsAt, overage: false }));
}

// Inside a turn, the daemon puts its own team launcher first on PATH. Only opt in to
// literal subcommands, never to the entire executable or to generic shell access.
const LEAD_RULES = new Set(['send', 'reply', 'status', 'inbox'].map((verb) => `command(team ${verb})`));

// agy matches command prefixes. End Git options before any suffix and disable external diff helpers.
const REVIEW_RULES = new Set([
  'command(git rev-parse --verify HEAD --)',
  'command(git --no-pager diff --no-ext-diff --no-textconv --no-color HEAD~1 HEAD --)',
]);

export function agyPermissions(role: Role): string[] {
  const rules = role.extra.agy ?? [];
  if (!rules.length) return [];
  if (role.name === 'reviewer') {
    if (role.write.length || !role.run.includes('git') || rules.some((rule) => !REVIEW_RULES.has(rule))) {
      throw new UserError('extra.agy only supports the fixed Git revision and diff commands for a read-only reviewer');
    }
    for (const pattern of role.deny) {
      const prefix = pattern.trim().split('*')[0]!;
      if (rules.some((rule) => {
        const command = rule.slice(8, -1);
        return command.startsWith(prefix) || prefix.startsWith(command);
      })) throw new UserError('extra.agy cannot override a deny rule for Git');
    }
    return rules;
  }
  if (role.name !== 'lead' || !role.run.includes('team') || rules.some((rule) => !LEAD_RULES.has(rule))) {
    throw new UserError('extra.agy accepts only command(team send), command(team reply), command(team status) and command(team inbox) for a lead allowed to run team');
  }
  // An allow prefix covers all arguments. Refuse it if a role deny could restrict any of them.
  if (role.deny.some((pattern) => 'team'.startsWith(pattern.trim().split(/[ *]/)[0]!))) {
    throw new UserError('extra.agy cannot override a deny rule for team');
  }
  return rules;
}

export const agy: CliAdapter = {
  command: 'agy',
  signIn: 'agy login',
  interrupts: true,
  usage: { argv: ['usage', '--json'], parse: usageOf },

  argv({ recipe, role, effort, bypass, read, write, cwd, conversation }) {
    const allow = agyPermissions(role);
    const folders = [...new Set([...read, ...write])].filter((folder) => folder !== cwd);
    return [
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', recipe.model,
      ...(effort ? ['--effort', effort] : []),
      ...(bypass ? ['--dangerously-skip-permissions'] : ['--mode', 'accept-edits']),
      ...(allow.length ? ['--settings', JSON.stringify({ permissions: { allow } })] : []),
      ...folders.flatMap((folder) => ['--add-dir', folder]),
      ...(conversation.resume ? ['--resume', conversation.id] : []),
      '-p=',
    ];
  },

  env: () => ({}),

  input: (text, { role, conversation }) => {
    const content = conversation.resume || role.brief === '' ? text : `${role.brief}\n\n---\n\n${text}`;
    return `${JSON.stringify({ event: 'user', message: { role: 'user', content } })}\n`;
  },

  parse(text): RunEvent[] {
    const line = json(text);
    if (line === null) return [];
    if (line.event === 'init') return [{ type: 'started', conversation: string(line.conversation_id), model: null }];
    if (line.event === 'permission_request' || line.event === 'input_required') {
      return [{ type: 'attention', detail: sanitizeAttentionDetail(string(line.event)) }];
    }
    if (line.event === 'step_update') {
      const step = object(line.step_update);
      const stepState = string(step.state).toUpperCase();
      if (
        stepState === 'WAITING_FOR_USER'
        || stepState === 'WAITING_FOR_APPROVAL'
        || stepState === 'AWAITING_APPROVAL'
        || stepState === 'PERMISSION_REQUIRED'
        || stepState === 'NEEDS_ATTENTION'
        || stepState === 'BLOCKED'
      ) {
        return [{ type: 'attention', detail: sanitizeAttentionDetail(stepState) }];
      }
      if (object(object(step.tool_info).error).type === 'TOOL_ERROR') return [{ type: 'activity', toolError: true }];
    }
    if (line.event === 'result') {
      const result = object(line.result);
      const answer = string(result.response).trim();
      const error = string(result.error) || string(object(result.error).message) || answer || string(result.status);
      const tokens = sum(object(result.usage), ['total_tokens']);
      // A soft denial can exit successfully with no response. Do not copy command arguments into an alarm.
      if (result.status === 'SUCCESS' && !answer && Array.isArray(result.denied_actions) && result.denied_actions.length) {
        return [{ type: 'ended', outcome: 'error', retryable: false, text: 'TOOL_ERROR: a tool was denied and the turn returned no answer', tokens }];
      }
      const context = explicitContext(result) ?? explicitContext(line);
      return [result.status === 'SUCCESS'
        ? { type: 'ended', outcome: 'done', text: answer, tokens, ...(context ? { context } : {}) }
        : { type: 'ended', outcome: failure(error), text: error, tokens, ...(context ? { context } : {}) }];
    }
    return [{ type: 'activity' }];
  },

  show(text) {
    const step = object(json(text)?.step_update);
    if (step.step_type === 'agent_response') return string(step.text_delta).trim() || null;
    return step.state === 'ACTIVE' && step.step_type !== 'user_input' ? `> ${string(step.step_type)}` : null;
  },

  lostConversation: (text) => /conversation.{0,60}not found|no conversation/i.test(text),
};
