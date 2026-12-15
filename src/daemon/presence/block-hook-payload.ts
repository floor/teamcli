import { PRESENCE_PROMPT_TEXT_MAX, type PresencePrompt } from './contract.ts';

export const BLOCK_HOOKS = ['claude-permission', 'claude-turn-end', 'gemini-permission', 'gemini-start', 'gemini-turn-start', 'gemini-turn-end', 'vibe-permission', 'vibe-turn-start', 'vibe-turn-end', 'vibe-start'] as const;
export type BlockHook = (typeof BLOCK_HOOKS)[number];
export function blockHookEvent(hook: BlockHook) {
  if (hook.endsWith('-permission')) return 'human-wait' as const;
  if (hook === 'claude-turn-end' || hook === 'gemini-start' || hook === 'gemini-turn-end' || hook === 'vibe-start' || hook === 'vibe-turn-end') return 'turn-end' as const;
  return 'turn-start' as const;
}

/** Observations only: no hook decision, transcript lookup, environment lookup or pane read.
 * Sources: code.claude.com/docs/en/hooks (PermissionRequest/Stop), and
 * geminicli.com/docs/hooks/reference (Notification ToolPermission/AfterAgent), 2026-12-15.
 * A per-tool completion cannot clear a seat: another parallel permission may still be open. */
export function blockHookPayload(hook: BlockHook, text: string): { raw: string; prompt?: PresencePrompt } | null {
  if (text.length > 65_536) return null; // Existing presence-hook stdin bound.
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  const name = payload.hook_event_name;
  if (hook === 'claude-turn-end') return name === 'Stop' ? { raw: name } : null;
  if (hook === 'gemini-start') return name === 'SessionStart'
    && ['startup', 'resume', 'clear'].includes(String(payload.source)) ? { raw: 'session-start' } : null;
  if (hook === 'gemini-turn-start') return name === 'BeforeAgent' ? { raw: name } : null;
  if (hook === 'gemini-turn-end') return name === 'AfterAgent' ? { raw: name } : null;
  // Vibe's project hooks contract: docs.mistral.ai/vibe/code/cli/hooks, and installed
  // vibe/app_server/_host_hooks.py NotificationType (2026-12-15). Never treat pre_tool as blocked.
  if (hook === 'vibe-turn-start') return name === 'pre_agent' ? { raw: name } : null;
  if (hook === 'vibe-turn-end') return name === 'notification'
    && (payload.notification_type === 'turn_completed' || payload.notification_type === 'turn_failed') ? { raw: payload.notification_type } : null;
  if (hook === 'vibe-start') return name === 'session_start'
    && ['startup', 'resume', 'clear', 'fork'].includes(String(payload.source)) ? { raw: 'session-start' } : null;
  const permission = hook === 'claude-permission' ? name === 'PermissionRequest'
    : hook === 'gemini-permission' ? name === 'Notification' && payload.notification_type === 'ToolPermission'
      : name === 'notification' && (payload.notification_type === 'approval_requested' || payload.notification_type === 'question_asked');
  if (!permission) return null;
  const words: string[] = [];
  if (typeof payload.message === 'string') words.push(payload.message);
  if (typeof payload.tool_name === 'string') words.push(`Tool: ${payload.tool_name}`);
  // Only describe the requested operation. Session/transcript identifiers never enter notices.
  const tool = payload.tool_input;
  if (tool !== null && typeof tool === 'object' && !Array.isArray(tool)) {
    const description = (tool as Record<string, unknown>).description;
    if (typeof description === 'string') words.push(description);
  }
  const detail = words.join('\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, PRESENCE_PROMPT_TEXT_MAX);
  return { raw: hook === 'claude-permission' ? 'PermissionRequest'
    : hook === 'gemini-permission' ? 'ToolPermission' : String(payload.notification_type),
    prompt: { kind: payload.notification_type === 'question_asked' ? 'question' : 'permission', ...(detail ? { text: detail } : {}) } };
}
