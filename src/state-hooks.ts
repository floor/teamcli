// Launch-scoped CLI state hooks: per-CLI lifecycle authority mapping, Claude Code terminal
// settings generation (appending owned, silent, bounded hooks while preserving TalkyAI hooks and
// owner safeguards), strict allow-listed payload validation (no prompt payloads), and opt-in
// terminal probe fallback controls.
import { join } from 'node:path';

/** Maximum accepted HTTP body size on `POST /hook` (strictly small metadata only; never prompts). */
export const MAX_HOOK_BODY_BYTES = 4_096;
/** Maximum stdin bytes read by the hook script before discarding the rest (prevents large tool payload buffering). */
export const MAX_HOOK_STDIN_BYTES = 262_144;
/** Claude Code hook timeout in seconds (bounded so a slow or stopped daemon never stalls the CLI). */
export const CLAUDE_HOOK_TIMEOUT_SECONDS = 5;
/** HTTP POST timeout in ms used by the hook script against TEAM_SOCKET. */
export const HOOK_POST_TIMEOUT_MS = 500;
/** Explicit opt-in environment variable restoring targeted 60s/5s terminal probes even when hooks are proven. */
export const TERMINAL_PROBE_FALLBACK_ENV = 'TEAM_TERMINAL_PROBE';
/** Mirror of daemon/poll fallback env names so the hook entrypoint imports zero daemon or client modules. */
const DAEMON_TICK_ENV = 'TEAM_DAEMON_TICK';
const POLL_FALLBACK_ENV_NAME = 'TEAM_POLL_FALLBACK';

export const useTerminalProbeFallback = (env: Record<string, string | undefined> = process.env): boolean =>
  env[TERMINAL_PROBE_FALLBACK_ENV] === '1' || env[DAEMON_TICK_ENV] === '1' || env[POLL_FALLBACK_ENV_NAME] === '1';

export type SupportedCli = 'claude' | 'codex' | 'agy' | 'grok' | 'vibe';
export type TerminalHookSource = 'claude';
export type HookState = 'working' | 'idle' | 'needs_attention' | 'done' | 'exited';
export type RunnerLifecycleEvent =
  | 'process.start'
  | 'jsonl.init'
  | 'jsonl.activity'
  | 'jsonl.attention'
  | 'jsonl.result'
  | 'process.exit';
export type RunnerLifecycleState = 'working' | 'needs_attention' | 'done' | 'exited';

export interface TurnsLifecycleSignals {
  readonly start: 'jsonl:system.init' | 'jsonl:thread.started' | 'jsonl:init' | 'process-spawn';
  readonly activity: 'jsonl:stream-json' | 'jsonl:exec-json' | 'jsonl:step_update' | 'whole-output-at-exit';
  readonly attention: 'jsonl:attention' | 'unsupported';
  readonly finish: 'jsonl:result' | 'jsonl:turn.completed' | 'json-at-exit';
  readonly exit: 'kernel-exit';
}

export interface CliStateAuthority {
  readonly cli: SupportedCli;
  /** Non-interactive turns already emit process start/exit notifications and JSONL; never enable user hooks. */
  readonly turnsAuthority: 'turn-process';
  readonly turnsEnableUserHooks: false;
  /** Event-driven lifecycle signals observed by the runner without timers or user hooks. */
  readonly turnsSignals: TurnsLifecycleSignals;
  /** Model-lab families served by recipes using this adapter (e.g., Kimi/DeepSeek/GLM via `claude`). */
  readonly modelFamilyAliases: readonly string[];
  /** Whether interactive terminal seats are supported on this CLI and which status authority they use. */
  readonly terminalSupported: boolean;
  readonly terminalAuthority: 'launch-hooks' | 'unsupported';
  readonly terminalNote: string;
}

export interface UnsupportedCliAuthority {
  readonly cli: string;
  readonly supported: false;
  readonly turnsAuthority: 'unsupported';
  readonly terminalAuthority: 'unsupported';
  readonly aliasCli?: SupportedCli;
  readonly reason: string;
}

/**
 * Per-CLI lifecycle authority map for every supported TeamCLI 1.0 adapter.
 * - `turns` seats on all adapters use runner process start/exit + JSONL lifecycle hooks and NEVER enable user hooks.
 * - Kimi (`moonshot`), DeepSeek (`deepseek`), and GLM (`zhipu`) recipes run through the `claude` adapter via
 *   Anthropic-compatible `endpoint` + secret-store `key`, inheriting full `claude` lifecycle coverage.
 * - `terminal` seats are currently supported on Claude Code only, using launch-scoped generated hooks.
 * - No new terminal labs are enabled here, and owners' CLI settings are never touched.
 */
export const CLI_STATE_AUTHORITY: Readonly<Record<SupportedCli, CliStateAuthority>> = {
  claude: {
    cli: 'claude',
    turnsAuthority: 'turn-process',
    turnsEnableUserHooks: false,
    turnsSignals: {
      start: 'jsonl:system.init',
      activity: 'jsonl:stream-json',
      attention: 'jsonl:attention',
      finish: 'jsonl:result',
      exit: 'kernel-exit',
    },
    modelFamilyAliases: ['anthropic', 'zhipu', 'moonshot', 'deepseek'],
    terminalSupported: true,
    terminalAuthority: 'launch-hooks',
    terminalNote: 'Launch-scoped generated --settings hooks + private tmux kernel exit watch.',
  },
  codex: {
    cli: 'codex',
    turnsAuthority: 'turn-process',
    turnsEnableUserHooks: false,
    turnsSignals: {
      start: 'jsonl:thread.started',
      activity: 'jsonl:exec-json',
      attention: 'jsonl:attention',
      finish: 'jsonl:turn.completed',
      exit: 'kernel-exit',
    },
    modelFamilyAliases: ['openai'],
    terminalSupported: false,
    terminalAuthority: 'unsupported',
    terminalNote: 'No Codex terminal runner; Codex hooks are home-only ($CODEX_HOME/hooks.json) and session-start only in prior art.',
  },
  agy: {
    cli: 'agy',
    turnsAuthority: 'turn-process',
    turnsEnableUserHooks: false,
    turnsSignals: {
      start: 'jsonl:init',
      activity: 'jsonl:step_update',
      attention: 'jsonl:attention',
      finish: 'jsonl:result',
      exit: 'kernel-exit',
    },
    modelFamilyAliases: ['google'],
    terminalSupported: false,
    terminalAuthority: 'unsupported',
    terminalNote: 'No agy terminal runner; prior-art agy hooks are session-only and user settings stay untouched.',
  },
  grok: {
    cli: 'grok',
    turnsAuthority: 'turn-process',
    turnsEnableUserHooks: false,
    turnsSignals: {
      start: 'jsonl:system.init',
      activity: 'jsonl:stream-json',
      attention: 'jsonl:attention',
      finish: 'jsonl:result',
      exit: 'kernel-exit',
    },
    modelFamilyAliases: ['xai'],
    terminalSupported: false,
    terminalAuthority: 'unsupported',
    terminalNote: 'No Grok terminal runner; Grok lacks a disable-hooks switch, so TeamCLI sets TALKY_OFF=1 and never edits user hooks.',
  },
  vibe: {
    cli: 'vibe',
    turnsAuthority: 'turn-process',
    turnsEnableUserHooks: false,
    turnsSignals: {
      start: 'process-spawn',
      activity: 'whole-output-at-exit',
      attention: 'unsupported',
      finish: 'json-at-exit',
      exit: 'kernel-exit',
    },
    modelFamilyAliases: ['mistral'],
    terminalSupported: false,
    terminalAuthority: 'unsupported',
    terminalNote: 'No Vibe terminal runner; non-interactive Vibe outputs one JSON document at exit only (3x turn.silent fallback).',
  },
};

/** Explicitly documented unsupported standalone CLIs (never fabricated). */
export const UNSUPPORTED_CLI_STATE_AUTHORITY: Readonly<Record<'cursor' | 'kimi' | 'deepseek', UnsupportedCliAuthority>> = {
  cursor: {
    cli: 'cursor',
    supported: false,
    turnsAuthority: 'unsupported',
    terminalAuthority: 'unsupported',
    reason: 'Cursor (cursor-agent) has no TeamCLI 1.0 adapter; prior-art cursor hooks are session-start only.',
  },
  kimi: {
    cli: 'kimi',
    supported: false,
    turnsAuthority: 'unsupported',
    terminalAuthority: 'unsupported',
    aliasCli: 'claude',
    reason: 'No standalone kimi-cli adapter; existing Kimi recipes run through the claude adapter via Anthropic-compatible endpoint.',
  },
  deepseek: {
    cli: 'deepseek',
    supported: false,
    turnsAuthority: 'unsupported',
    terminalAuthority: 'unsupported',
    aliasCli: 'claude',
    reason: 'No standalone deepseek CLI adapter; existing DeepSeek recipes run through the claude adapter via Anthropic-compatible endpoint.',
  },
};

export function isSupportedCli(cli: string): cli is SupportedCli {
  return Object.hasOwn(CLI_STATE_AUTHORITY, cli);
}

export function describeCliStateAuthority(cli: string): (CliStateAuthority & { supported: true }) | UnsupportedCliAuthority {
  if (isSupportedCli(cli)) return { ...CLI_STATE_AUTHORITY[cli], supported: true };
  const normalized = cli.trim().toLowerCase();
  if (normalized === 'cursor' || normalized === 'cursor-agent') return UNSUPPORTED_CLI_STATE_AUTHORITY.cursor;
  if (normalized === 'kimi' || normalized === 'kimi-cli') return UNSUPPORTED_CLI_STATE_AUTHORITY.kimi;
  if (normalized === 'deepseek') return UNSUPPORTED_CLI_STATE_AUTHORITY.deepseek;
  return {
    cli,
    supported: false,
    turnsAuthority: 'unsupported',
    terminalAuthority: 'unsupported',
    reason: `no TeamCLI 1.0 adapter exists for "${cli}"`,
  };
}

export function isTerminalHookCli(cli: string): cli is TerminalHookSource {
  const entry = Object.hasOwn(CLI_STATE_AUTHORITY, cli) ? CLI_STATE_AUTHORITY[cli as SupportedCli] : undefined;
  return entry?.terminalSupported === true && entry.terminalAuthority === 'launch-hooks';
}

export const CLAUDE_TERMINAL_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SessionEnd',
] as const;

export type ClaudeTerminalHookEvent = (typeof CLAUDE_TERMINAL_HOOK_EVENTS)[number];

/** Tool hooks require an empty matcher in Claude Code settings JSON. */
const TOOL_MATCHER_EVENTS: ReadonlySet<ClaudeTerminalHookEvent> = new Set([
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
]);

/** Valid `(event, state)` pairs accepted by the daemon. */
const ALLOWED_EVENT_STATES: Readonly<Record<ClaudeTerminalHookEvent, readonly HookState[]>> = {
  SessionStart: ['idle'],
  UserPromptSubmit: ['working'],
  PreToolUse: ['working'],
  PostToolUse: ['working'],
  PostToolUseFailure: ['working'],
  PermissionRequest: ['needs_attention'],
  Notification: ['needs_attention', 'idle'],
  Stop: ['done'],
  SessionEnd: ['exited'],
};

/** Closed allow-list of safe, fixed detail labels; arbitrary user/prompt strings are never accepted. */
export const ALLOWED_HOOK_DETAILS = new Set([
  'permission prompt',
  'elicitation dialog',
  'auth required',
  'dialog open',
  'idle prompt',
  'startup',
  'resume',
  'clear',
  'compact',
  'fork',
  'exit',
  'logout',
  'prompt_input_exit',
  'other',
] as const);

export type HookDetail = typeof ALLOWED_HOOK_DETAILS extends ReadonlySet<infer T> ? T : never;

export interface StateHookReport {
  version: 1;
  source: TerminalHookSource;
  mark: string;
  pid: number;
  seq: number;
  event: ClaudeTerminalHookEvent;
  state: HookState;
  detail?: HookDetail;
  subagent?: false;
}

/**
 * Payload-free lifecycle state hook emitted internally by the non-interactive turn runner
 * from actual process spawn, JSONL stream events, and kernel exit notifications.
 * Never carries prompt text, tool inputs, or model responses.
 */
export interface RunnerStateHook {
  readonly version: 1;
  readonly source: SupportedCli;
  readonly team: string;
  readonly seat: string;
  readonly turn: number;
  readonly seq: number;
  readonly event: RunnerLifecycleEvent;
  readonly state: RunnerLifecycleState;
  readonly detail?: HookDetail;
}

/** Maps raw CLI attention/dialog event names into the closed allow-list of safe categories. */
export function sanitizeAttentionDetail(raw: string | undefined): HookDetail {
  const kind = (raw ?? '').trim().toLowerCase();
  if (
    kind === 'permission_prompt'
    || kind === 'permission_request'
    || kind === 'permission_required'
    || kind === 'exec_approval_request'
    || kind === 'apply_patch_approval_request'
    || kind === 'approval_request'
    || kind === 'waiting_for_approval'
    || kind === 'awaiting_approval'
  ) {
    return 'permission prompt';
  }
  if (
    kind === 'elicitation_dialog'
    || kind === 'elicitation_request'
    || kind === 'elicitation'
    || kind === 'request_user_input'
    || kind === 'input_required'
    || kind === 'waiting_for_user'
  ) {
    return 'elicitation dialog';
  }
  if (kind === 'auth_required' || kind === 'login_required' || kind === 'login') {
    return 'auth required';
  }
  return 'dialog open';
}

export function createRunnerStateHook(input: {
  source: SupportedCli;
  team: string;
  seat: string;
  turn: number;
  seq: number;
  event: RunnerLifecycleEvent;
  state: RunnerLifecycleState;
  detail?: HookDetail;
}): RunnerStateHook {
  const detail = input.detail !== undefined && ALLOWED_HOOK_DETAILS.has(input.detail) ? input.detail : undefined;
  return {
    version: 1,
    source: input.source,
    team: input.team,
    seat: input.seat,
    turn: input.turn,
    seq: input.seq,
    event: input.event,
    state: input.state,
    ...(detail === undefined ? {} : { detail }),
  };
}

const ALLOWED_REPORT_KEYS = new Set([
  'version',
  'source',
  'mark',
  'pid',
  'seq',
  'event',
  'state',
  'detail',
  'subagent',
]);

const SUBAGENT_EVENTS = new Set(['SubagentStart', 'SubagentStop']);

/** Single-quotes an argument safely for POSIX `/bin/sh` execution by Claude Code hooks. */
export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Default absolute path to TeamCLI's standalone silent hook entrypoint. */
export function defaultStateHookScriptPath(): string {
  return join(import.meta.dir, 'state-hook.ts');
}

/** Builds the shell command line Claude Code runs for one launch-scoped hook event. */
export function claudeStateHookCommand(
  event: ClaudeTerminalHookEvent,
  options: { execPath?: string; scriptPath?: string } = {},
): string {
  const execPath = options.execPath ?? process.execPath;
  const scriptPath = options.scriptPath ?? defaultStateHookScriptPath();
  return `${shellSingleQuote(execPath)} ${shellSingleQuote(scriptPath)} ${event}`;
}

/**
 * Merges TeamCLI's launch-scoped Claude Code status hooks onto the existing TalkyAI hook map
 * without modifying or removing any existing TalkyAI hook entries, matchers, or timeouts.
 * Returns a fresh JSON-serializable hooks object suitable for a seat's private `--settings` file.
 */
export function mergeClaudeTerminalHooks(
  baseHooks: Record<string, unknown>,
  options: { execPath?: string; scriptPath?: string } = {},
): Record<string, unknown> {
  const merged = structuredClone(baseHooks);
  for (const event of CLAUDE_TERMINAL_HOOK_EVENTS) {
    const existing = merged[event];
    const list = Array.isArray(existing) ? existing : [];
    const command = claudeStateHookCommand(event, options);
    const alreadyPresent = list.some((entry) => {
      if (typeof entry !== 'object' || entry === null) return false;
      const hooks = (entry as { hooks?: unknown }).hooks;
      return Array.isArray(hooks) && hooks.some((h) => typeof h === 'object' && h !== null && (h as { command?: unknown }).command === command);
    });
    if (!alreadyPresent) {
      const entry: Record<string, unknown> = {
        ...(TOOL_MATCHER_EVENTS.has(event) ? { matcher: '' } : {}),
        hooks: [{
          type: 'command',
          command,
          timeout: CLAUDE_HOOK_TIMEOUT_SECONDS,
        }],
      };
      list.push(entry);
    }
    merged[event] = list;
  }
  return merged;
}

/**
 * Generates the launch-scoped settings document written to `<TEAM_HOME>/terminals/<session>.json`
 * and passed to Claude Code via `--settings`. Preserves TalkyAI hooks and `permissions.deny`,
 * never disables owner safeguards, and never touches user or shared CLI settings.
 */
export function buildClaudeTerminalSettings(
  talkyHooksObject: Record<string, unknown>,
  denyPatterns: readonly string[],
  options: { execPath?: string; scriptPath?: string } = {},
): { hooks: Record<string, unknown>; permissions: { deny: string[] } } {
  return {
    hooks: mergeClaudeTerminalHooks(talkyHooksObject, options),
    permissions: { deny: denyPatterns.map((pattern) => `Bash(${pattern})`) },
  };
}

/**
 * Maps a Claude Code hook event plus optional bounded stdin JSON into a safe, allow-listed
 * `{ event, state, detail }` report, or `null` when the invocation must be ignored silently
 * (subagent hook, Cursor environment, `auth_success` notification, or unknown event).
 * Never extracts or forwards prompts, tool inputs, messages, or transcript content.
 */
export function mapClaudeHookInput(
  cliEvent: string,
  stdinText: string,
  env: Record<string, string | undefined> = {},
): { event: ClaudeTerminalHookEvent; state: HookState; detail?: HookDetail } | null {
  if (env.CURSOR_VERSION !== undefined) return null;
  if (SUBAGENT_EVENTS.has(cliEvent)) return null;

  let payload: Record<string, unknown> | null = null;
  const trimmed = stdinText.trim();
  if (trimmed !== '') {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // Truncated or malformed JSON (for example a >256 KiB tool payload): still check for subagent or Cursor markers safely.
      if (/"cursor_version"\s*:/.test(trimmed)) return null;
      if (/"(agent_id|parent_tool_use_id|subagent_id)"\s*:\s*"[^"]+"/.test(trimmed)) return null;
      if (/"hook_event_name"\s*:\s*"Subagent(Start|Stop)"/.test(trimmed)) return null;
    }
  }

  if (payload !== null) {
    if ('cursor_version' in payload) return null;
    if (isNonEmptyString(payload.agent_id) || isNonEmptyString(payload.parent_tool_use_id) || isNonEmptyString(payload.subagent_id)) {
      return null;
    }
    if (typeof payload.hook_event_name === 'string' && SUBAGENT_EVENTS.has(payload.hook_event_name)) {
      return null;
    }
  }

  const effectiveEvent = typeof payload?.hook_event_name === 'string' && payload.hook_event_name !== ''
    ? payload.hook_event_name
    : cliEvent;
  if (!Object.hasOwn(ALLOWED_EVENT_STATES, effectiveEvent)) return null;
  const event = effectiveEvent as ClaudeTerminalHookEvent;

  switch (event) {
    case 'SessionStart': {
      const source = typeof payload?.source === 'string' ? payload.source : undefined;
      const detail = source !== undefined && (source === 'startup' || source === 'resume' || source === 'clear' || source === 'compact' || source === 'fork')
        ? source
        : undefined;
      return detail === undefined ? { event, state: 'idle' } : { event, state: 'idle', detail };
    }
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return { event, state: 'working' };
    case 'PermissionRequest':
      return { event, state: 'needs_attention', detail: 'permission prompt' };
    case 'Notification': {
      const kind = typeof payload?.notification_type === 'string' ? payload.notification_type : '';
      if (kind === 'auth_success') return null;
      if (kind === 'idle_prompt') return { event, state: 'idle', detail: 'idle prompt' };
      if (kind === 'permission_prompt') return { event, state: 'needs_attention', detail: 'permission prompt' };
      if (kind === 'elicitation_dialog') return { event, state: 'needs_attention', detail: 'elicitation dialog' };
      if (kind === 'auth_required' || kind === 'login_required' || kind === 'login') {
        return { event, state: 'needs_attention', detail: 'auth required' };
      }
      return { event, state: 'needs_attention', detail: 'dialog open' };
    }
    case 'Stop':
      return { event, state: 'done' };
    case 'SessionEnd': {
      const reason = typeof payload?.reason === 'string' ? payload.reason : undefined;
      const detail = reason !== undefined && (reason === 'clear' || reason === 'logout' || reason === 'exit' || reason === 'prompt_input_exit' || reason === 'other')
        ? reason
        : undefined;
      return detail === undefined ? { event, state: 'exited' } : { event, state: 'exited', detail };
    }
  }
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Strictly validates an inbound `POST /hook` JSON body on the daemon.
 * Rejects unknown fields (including any prompt/message/tool payloads), remote/client fields,
 * subagent flags/events, unsupported sources, and mismatched `(event, state)` pairs.
 */
export function validateStateHookReport(raw: unknown): { ok: true; report: StateHookReport } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'hook report must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  if ('from' in obj) return { ok: false, error: 'refused: remote hook reports are not accepted' };
  if ('client' in obj) return { ok: false, error: 'refused: outside client hook reports are not accepted' };
  if ('agent_id' in obj || 'parent_tool_use_id' in obj || 'subagent_id' in obj) {
    return { ok: false, error: 'refused: subagent hook reports are ignored' };
  }
  if (obj.subagent === true) return { ok: false, error: 'refused: subagent hook reports are ignored' };
  if (obj.subagent !== undefined && obj.subagent !== false) {
    return { ok: false, error: 'subagent must be a boolean' };
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_REPORT_KEYS.has(key)) {
      return { ok: false, error: `refused: unexpected field "${key}" in hook report` };
    }
  }
  if (obj.version !== 1) return { ok: false, error: 'unsupported hook report version' };
  if (typeof obj.source !== 'string' || !isTerminalHookCli(obj.source)) {
    return { ok: false, error: `unsupported hook source "${String(obj.source)}"` };
  }
  if (typeof obj.mark !== 'string' || obj.mark.trim() === '' || obj.mark.length > 256) {
    return { ok: false, error: 'hook report requires a valid TEAM_TURN mark' };
  }
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 1) {
    return { ok: false, error: 'hook report requires a valid caller pid' };
  }
  if (typeof obj.seq !== 'number' || !Number.isSafeInteger(obj.seq) || obj.seq <= 0) {
    return { ok: false, error: 'hook report requires a positive integer seq' };
  }
  if (typeof obj.event !== 'string' || SUBAGENT_EVENTS.has(obj.event)) {
    return { ok: false, error: 'refused: subagent or invalid hook event' };
  }
  if (!Object.hasOwn(ALLOWED_EVENT_STATES, obj.event)) {
    return { ok: false, error: `unsupported hook event "${obj.event}"` };
  }
  const event = obj.event as ClaudeTerminalHookEvent;
  if (typeof obj.state !== 'string' || !ALLOWED_EVENT_STATES[event].includes(obj.state as HookState)) {
    return { ok: false, error: `hook state "${String(obj.state)}" is invalid for event "${event}"` };
  }
  let detail: HookDetail | undefined;
  if (obj.detail !== undefined) {
    if (typeof obj.detail !== 'string' || !ALLOWED_HOOK_DETAILS.has(obj.detail as HookDetail)) {
      return { ok: false, error: 'refused: hook detail must be an allow-listed category' };
    }
    detail = obj.detail as HookDetail;
  }
  return {
    ok: true,
    report: {
      version: 1,
      source: obj.source,
      mark: obj.mark,
      pid: obj.pid,
      seq: obj.seq,
      event,
      state: obj.state as HookState,
      ...(detail === undefined ? {} : { detail }),
      ...(obj.subagent === false ? { subagent: false } : {}),
    },
  };
}

/** Monotonic-resolution Unix-epoch microsecond sequence number for cross-process hook ordering. */
export function hookSequenceNow(): number {
  return Math.max(1, Math.trunc((performance.timeOrigin + performance.now()) * 1000));
}
