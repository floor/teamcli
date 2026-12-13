import { stripSgr } from '../ansi.ts';
import { cliArgumentBodyOf } from '../launch/cli-scope.ts';
import { optionsOf } from '../launch/containment-preview.ts';
import { statusPermissionModeRules, type PermissionMode } from '../profiles/profile.ts';
import { classifyComposer, screenData } from '../watch/screen.ts';

/** A measured footer below the current composer's closing rule. Unread and ambiguous
 *  screens report no mode: text in the transcript or input cannot set a permission mode. */
export function runningPermissionMode(cli: string, screen: string | undefined): PermissionMode | null {
  const rules = statusPermissionModeRules(cli);
  const composer = screenData(cli)?.composer;
  if (!screen || rules.length === 0 || composer?.mode !== 'box-to-rule') return null;
  const box = classifyComposer(cli, screen.split('\n'));
  if (box.kind !== 'idle' && box.kind !== 'unsent') return null;
  const lines = stripSgr(screen).split('\n');
  const close = lines.findLastIndex((line) => composer.rule.test(line));
  if (close < 0) return null;
  const modes = new Set(lines.slice(close + 1).flatMap((line) => rules.filter((rule) => rule.match.test(line)).map((rule) => rule.mode)));
  return modes.size === 1 ? [...modes][0]! : null;
}

/** Only literal, explicit launch selections stand as a recorded mode. A wrapper,
 *  computed argument, unknown mode or contradictory flags cannot prove a mismatch. */
export function launchPermissionMode(cli: string, launch: string | undefined): PermissionMode | null {
  if (cli !== 'claude-code' || launch === undefined) return null;
  const body = cliArgumentBodyOf('claude', launch, () => -1);
  if (body === null || body.words.slice(body.program).some((word) => word.expands)) return null;
  const opts = optionsOf(cli, body.words.slice(body.program + 1).map((word) => word.text));
  const modes = opts.get('--permission-mode') ?? [];
  const bypass = opts.get('--dangerously-skip-permissions');
  if (bypass !== undefined) {
    if (bypass.some((value) => value !== '') || modes.some((mode) => mode !== 'bypassPermissions')) return null;
    return 'bypass';
  }
  if (modes.length === 0 || new Set(modes).size !== 1) return null;
  switch (modes[0]) {
    case 'bypassPermissions': return 'bypass';
    case 'default': return 'manual';
    case 'auto': return 'auto';
    default: return null;
  }
}
