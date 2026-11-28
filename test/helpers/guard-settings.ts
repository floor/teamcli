// A generated settings file's body as a current launch writes it: whatever the fixture declares,
// plus the PreToolUse command guard naming this build's hook script (src/launch/command-guard.ts).
// `team check` and the watch name a running Claude Code seat whose file carries no current guard
// (src/launch/guard-check.ts), so a fixture that stands for a launch's file carries one.
import { commandGuardEntry, commandGuardScriptPath } from '../../src/launch/command-guard.ts';

export function withGuard(settings: Record<string, unknown>): Record<string, unknown> {
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  const script = commandGuardScriptPath();
  if (script === null) throw new Error('this build names no command guard script');
  return { ...settings, hooks: { ...hooks, PreToolUse: [commandGuardEntry(`${process.execPath} ${script} --seat fixture`)] } };
}
