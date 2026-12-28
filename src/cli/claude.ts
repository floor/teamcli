// Claude Code, and every lab that serves its API: the same program with another endpoint and key.
// The prompt is read from standard input. Measured on 2.1.352, 2026-12-17: the flags (design,
// section 3), and one real turn with its resume through this adapter.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeAttentionDetail } from '../state-hooks.ts';
import type { CliAdapter, Launch, RunEvent } from './adapter.ts';
import { callLine, explicitContext, failure, json, list, modelContextWindow, number, object, stepContextUsed, string, sum, type Json } from './json.ts';
import { closedPaths, commandRules, deniedPaths, under } from './rules.ts';

/** The hosts git, gh and the package managers need. */
const HOSTS = ['github.com', '*.github.com', '*.githubusercontent.com', 'registry.npmjs.org'];
const TOKENS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const STEP_CONTEXT_KEYS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const;

function allowed({ role, read, write }: Launch): string[] {
  return [
    ...[...new Set([...read, ...write])].map((folder) => under('Read', folder)),
    ...write.map((folder) => under('Edit', folder)),
    ...commandRules(role.run),
    ...(role.extra.claude ?? []),
  ];
}

const denied = ({ role }: Launch): string[] => [...deniedPaths(), ...role.deny.map((pattern) => `Bash(${pattern})`)];

function settings({ bypass, confine, write, gitDir, ghDir, socket }: Launch): string {
  return JSON.stringify({
    disableAllHooks: true,
    ...(bypass || confine === 'worktree' ? {} : {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        // The role's command list decides what runs; the sandbox only confines it.
        autoAllowBashIfSandboxed: false,
        // A commit in a worktree writes in the repository's own .git.
        filesystem: { allowWrite: [...write, ...(gitDir ? [gitDir] : []), ...(ghDir ? [ghDir] : [])], denyRead: closedPaths() },
        network: {
          allowedDomains: HOSTS,
          // Linux cannot tell one socket from another inside the sandbox.
          ...(process.platform === 'linux' ? { allowAllUnixSockets: true } : { allowUnixSockets: [socket] }),
        },
      },
    }),
  });
}

const ms = (seconds: number | null): number | null => (seconds === null ? null : seconds * 1000);

/** One event per window of the account: the share used sits in `unifiedWindows` (measured). */
function usage(info: Json): RunEvent[] {
  const overage = info.isUsingOverage === true;
  const windows = Object.entries(object(info.unifiedWindows)).map(([window, value]): RunEvent => {
    const one = object(value);
    return { type: 'usage', window, used: number(one.utilization), resetsAt: ms(number(one.resetsAt)), overage };
  });
  if (windows.length > 0) return windows;
  const used = number(info.utilization) ?? (info.status === 'rejected' ? 1 : null);
  return [{ type: 'usage', window: string(info.rateLimitType) || 'plan', used, resetsAt: ms(number(info.resetsAt)), overage }];
}

function ended(line: Json): RunEvent {
  const errors = Array.isArray(line.errors) ? line.errors.filter((one) => typeof one === 'string').join('\n') : '';
  const text = string(line.result) || errors;
  const tokens = sum(object(line.usage), TOKENS);
  const context = explicitContext(line);
  const contextLimit = context === null ? modelContextWindow(line) : null;
  const extra = { ...(context ? { context } : {}), ...(contextLimit !== null ? { contextLimit } : {}) };
  const end = (outcome: Extract<RunEvent, { type: 'ended' }>['outcome']): RunEvent => ({ type: 'ended', outcome, text, tokens, ...extra });
  if (line.subtype === 'success' && line.is_error !== true) return end('done');
  if (string(line.terminal_reason).startsWith('aborted')) return end('cut');
  return end(line.terminal_reason === 'blocking_limit' ? 'quota' : failure(text, number(line.api_error_status)));
}

export const claude: CliAdapter = {
  command: 'claude',
  signIn: 'claude auth login',
  interrupts: true,

  argv(launch) {
    const { recipe, role, effort, bypass, conversation } = launch;
    return [
      '-p', conversation.resume ? '--resume' : '--session-id', conversation.id,
      '--setting-sources', 'project', '--strict-mcp-config', '--settings', settings(launch),
      ...(existsSync(join(role.dir, 'skills')) ? ['--plugin-dir', role.dir] : []),
      ...(bypass
        ? ['--permission-mode', 'bypassPermissions']
        : ['--permission-mode', 'dontAsk', '--permission-prompts', 'none',
          '--allowedTools', allowed(launch).join(','), '--disallowedTools', denied(launch).join(',')]),
      '--model', recipe.model,
      ...(effort ? ['--effort', effort] : []),
      ...(role.brief ? ['--append-system-prompt', role.brief] : []),
      '--output-format', 'stream-json', '--verbose',
    ];
  },

  env({ recipe, key }): Record<string, string> {
    if (recipe.endpoint === undefined || key === undefined) return {};
    const { model } = recipe;
    return {
      ANTHROPIC_BASE_URL: recipe.endpoint,
      ANTHROPIC_AUTH_TOKEN: key,
      // Every model name Claude Code may pick by itself is the one model of the recipe.
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      // Other labs do not serve these two (in use in 0.5 since 2026-10-02).
      ENABLE_TOOL_SEARCH: 'false',
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    };
  },

  parse(text) {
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
    if (line.type === 'system') {
      const subtype = string(line.subtype);
      if (subtype === 'permission_request' || subtype === 'elicitation' || subtype === 'auth_required' || subtype === 'input_required') {
        return [{ type: 'attention', detail: sanitizeAttentionDetail(subtype) }];
      }
    }
    if (line.type === 'rate_limit_event') return usage(object(line.rate_limit_info));
    if (line.type === 'result') {
      return [
        ...list(line.permission_denials).map((denial): RunEvent => {
          const input = object(denial.tool_input);
          return { type: 'denied', tool: string(denial.tool_name), input: string(input.command) || string(input.file_path) || JSON.stringify(input) };
        }),
        ended(line),
      ];
    }
    if (line.type === 'assistant') {
      const contextUsed = stepContextUsed(object(object(line.message).usage), STEP_CONTEXT_KEYS);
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

  lostConversation: (text) => /no conversation found/i.test(text),
};
