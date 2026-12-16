// Launch metadata only, never a credential or a reading of a CLI's home.
import { shellWords } from '../launch/shell-words.ts';

export type AuthKind = 'api-key' | 'subscription' | 'unknown';
export type ConversationLaunch = { id: string; provider: string; auth_kind: AuthKind };

export function authKind(value: unknown): value is AuthKind {
  return value === 'api-key' || value === 'subscription' || value === 'unknown';
}

/** Only explicit leading credential-variable names on a directly readable
 * Claude Code command prove a kind. Bare commands, wrappers and inherited
 * environments are unknown, never guessed to be subscription authentication. */
export function launchAuthKind(cli: string, line: string): AuthKind {
  if (cli !== 'claude-code') return 'unknown';
  const words = shellWords(line);
  if (words === null) return 'unknown';
  let at = 0, api = false, subscription = false;
  for (; at < words.length; at++) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(words[at]!.text);
    if (!match) break;
    if (match[2] === '' || words[at]!.expands) continue;
    if (match[1] === 'ANTHROPIC_API_KEY' || match[1] === 'ANTHROPIC_AUTH_TOKEN') api = true;
    if (match[1] === 'CLAUDE_CODE_OAUTH_TOKEN') subscription = true;
  }
  if (words[at]?.text.split('/').at(-1) !== 'claude' || api === subscription) return 'unknown';
  return api ? 'api-key' : 'subscription';
}

export function resumeLaunchProblem(record: ConversationLaunch, current: {
  cli: string; vendor?: string; launch?: string; launcher?: string; auth_kind?: AuthKind;
}): string | null {
  if (record.provider.trim() !== '' && current.vendor !== undefined
    && record.provider.trim().toLowerCase() !== current.vendor.trim().toLowerCase()) {
    return 'the recorded provider differs from the current launch provider';
  }
  // A launcher's resolved argv supersedes launch text. Only the planner can
  // state its kind after resolution and its own token-selection decision.
  const kind = current.auth_kind ?? (current.launch === undefined || current.launcher !== undefined
    ? 'unknown' : launchAuthKind(current.cli, current.launch));
  if (record.auth_kind !== 'unknown' && kind !== 'unknown' && record.auth_kind !== kind) {
    return 'the recorded auth kind differs from the current launch auth kind';
  }
  return null;
}
