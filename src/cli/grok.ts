// Grok. On macOS, Cursor's agent is this same program on the same account, so it is never a
// fallback for Grok there.
//
// Measured on 2.0.21, 2026-12-17: a streamed turn (`stream-json`) is Claude Code's shape with its
// own token names, and names the model in its first line. TALKY_OFF=1 keeps TalkyAI's hook silent;
// Grok still loads the user's other hooks, and its help has no switch for them. An interrupted turn
// prints no result. Its first line said permission mode "default" though `dontAsk` was asked for, so
// what confines it has still to be measured (design, question 6).
import { sanitizeAttentionDetail } from '../state-hooks.ts';
import type { CliAdapter, RunEvent } from './adapter.ts';
import { callLine, explicitContext, failure, json, list, modelContextWindow, object, stepContextUsed, string, sum } from './json.ts';
import { commandRules, deniedPaths, under } from './rules.ts';

export const grok: CliAdapter = {
  command: 'grok',
  signIn: 'grok login',
  interrupts: true,

  argv({ recipe, role, effort, bypass, read, write, conversation, promptFile }) {
    const allow = [
      ...[...new Set([...read, ...write])].map((folder) => under('Read', folder)),
      ...write.map((folder) => under('Edit', folder)),
      ...commandRules(role.run), ...(role.extra.grok ?? []),
    ];
    const deny = [...deniedPaths(), ...role.deny.map((pattern) => `Bash(${pattern})`)];
    return [
      conversation.resume ? '-r' : '-s', conversation.id, '--prompt-file', promptFile, '--output-format', 'stream-json',
      '--model', recipe.model, ...(effort ? ['--effort', effort] : []),
      // As 0.5's launcher: one agent per seat, under the seat's own lists.
      '--no-subagents',
      ...(role.brief ? ['--rules', role.brief] : []),
      ...(bypass
        ? ['--permission-mode', 'bypassPermissions']
        : ['--permission-mode', 'dontAsk', ...allow.flatMap((rule) => ['--allow', rule]), ...deny.flatMap((rule) => ['--deny', rule])]),
    ];
  },

  env: () => ({}),

  parse(text): RunEvent[] {
    const line = json(text);
    if (line === null) return [];
    if (line.type === 'system' && line.subtype === 'init') {
      return [{ type: 'started', conversation: string(line.session_id), model: string(line.model) || null }];
    }
    if (line.type === 'permission_request' || line.type === 'input_required') {
      return [{ type: 'attention', detail: sanitizeAttentionDetail(string(line.type)) }];
    }
    if (line.type === 'notification') {
      const kind = string(line.notification_type) || string(line.subtype);
      if (kind === 'auth_success' || kind === 'idle_prompt') return [];
      return [{ type: 'attention', detail: sanitizeAttentionDetail(kind) }];
    }
    if (line.type === 'error') return [{ type: 'ended', outcome: failure(string(line.message)), text: string(line.message), tokens: 0 }];
    if (line.type === 'result') {
      const answer = string(line.result);
      const tokens = sum(object(line.usage), ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']);
      const context = explicitContext(line);
      const contextLimit = context === null ? modelContextWindow(line) : null;
      return [{
        type: 'ended', outcome: line.is_error === true ? failure(answer) : 'done', text: answer, tokens,
        ...(context ? { context } : {}), ...(contextLimit !== null ? { contextLimit } : {}),
      }];
    }
    if (line.type === 'assistant') {
      const usage = object(object(line.message).usage);
      const contextUsed = stepContextUsed(usage, ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens'])
        ?? stepContextUsed(usage, ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']);
      return [{ type: 'activity', ...(contextUsed === null ? {} : { contextUsed }) }];
    }
    return [{ type: 'activity' }];
  },

  show(text) {
    const line = json(text);
    if (line?.type !== 'assistant') return null;
    const parts = list(object(line.message).content)
      .map((part) => (part.type === 'tool_use' ? callLine(string(part.name), object(part.input)) : string(part.text)));
    return parts.filter((part) => part !== '').join('\n') || null;
  },

  lostConversation: (text) => /(session|conversation).{0,60}not found|no (session|conversation) found/i.test(text),
};
