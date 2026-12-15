import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isPresenceBinding } from '../daemon/presence/contract.ts';
import { shellQuote } from '../profiles/profile.ts';
import { readShellWords } from './shell-words.ts';
import { seatRunner } from './seat-program.ts';
import { blockHookEvent, type BlockHook } from '../daemon/presence/block-hook-payload.ts';

export type BlockHookIdentity = { dir: string; session: string; seat: string; binding: string };

/** Observational commands emit no stdout, decision object or nonzero permission veto. */
export function blockHookCommand(identity: BlockHookIdentity, runner: string, hook: BlockHook): string {
  const event = blockHookEvent(hook);
  return `${runner} presence-hook --dir ${shellQuote(identity.dir)} --session ${shellQuote(identity.session)} --seat ${shellQuote(identity.seat)} --binding ${shellQuote(identity.binding)} --event ${event} --hook ${hook} >/dev/null 2>&1 || true`;
}

export function blockHookSettings(identity: BlockHookIdentity, runner: string, cli: 'claude-code' | 'gemini'): Record<string, unknown> {
  const entry = (hook: BlockHook) => [{ hooks: [{ type: 'command', ...(cli === 'gemini' ? { name: 'teamcli-seat-block' } : {}), command: blockHookCommand(identity, runner, hook) }] }];
  return cli === 'claude-code'
    ? { PermissionRequest: entry('claude-permission') }
    : { Notification: entry('gemini-permission'),
      SessionStart: entry('gemini-start'), BeforeAgent: entry('gemini-turn-start'), AfterAgent: entry('gemini-turn-end') };
}

/** Preserve every user hook; replace only our exact previously generated entry. */
export function mergeGeminiBlockHooks(existing: unknown, identity: BlockHookIdentity, runner: string): Record<string, unknown> | null {
  if (existing !== undefined && (existing === null || typeof existing !== 'object' || Array.isArray(existing))) return null;
  const result = { ...(existing as Record<string, unknown> | undefined) };
  for (const [event, generated] of Object.entries(blockHookSettings(identity, runner, 'gemini'))) {
    const previous = result[event];
    if (previous !== undefined && !Array.isArray(previous)) return null;
    const keep = (Array.isArray(previous) ? previous : []).filter((group: unknown) => {
      const text = JSON.stringify(group);
      const binding = text.match(/--binding (prs_[a-f0-9]{12}) --event/)?.[1];
      if (!binding) return true;
      const own = blockHookSettings({ ...identity, binding }, runner, 'gemini')[event] as unknown[];
      return text !== JSON.stringify(own[0]);
    });
    result[event] = [...keep, ...(generated as unknown[])];
  }
  return result;
}

/** Narrow lobby exception: exactly the generated observational commands, the current runner,
 * the pair's seat/session, and that team's own state folder. Never arbitrary hooks/settings. */
export function ownBlockHookSettings(value: unknown, seat: string, session: string, team: string, home: string): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const expected: Record<string, BlockHook> = { PermissionRequest: 'claude-permission' };
  const runner = seatRunner(home);
  const prefix = `${shellQuote(runner.command)} ${shellQuote(runner.entry)}`;
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  for (const [event, groups] of entries) {
    const hook = expected[event];
    if (!hook || !Array.isArray(groups) || groups.length !== 1) return false;
    const group = groups[0];
    if (!group || Object.keys(group).join(',') !== 'hooks' || !Array.isArray(group.hooks) || group.hooks.length !== 1) return false;
    const command = group.hooks[0];
    if (!command || Object.keys(command).sort().join(',') !== 'command,type' || command.type !== 'command' || typeof command.command !== 'string') return false;
    const read = readShellWords(command.command);
    if ('unreadable' in read || read.words.some((word) => word.expands)) return false;
    const words = read.words.map((word) => word.text);
    if (words[2] !== 'presence-hook' || words[3] !== '--dir') return false;
    const dir = words[4];
    const binding = words[10];
    if (!dir || !isAbsolute(dir) || resolve(dir) !== dir || !isPresenceBinding(binding) || !dir.endsWith('/.agents')) return false;
    let root: string;
    try { root = realpathSync(dirname(dir)); } catch { return false; }
    if (dir !== join(root, '.agents') || createHash('sha256').update(root).digest('hex').slice(0, 12) !== team) return false;
    if (command.command !== blockHookCommand({ dir, session, seat, binding }, prefix, hook)) return false;
  }
  return true;
}
