// A named project-server approval is supplied explicitly to Claude. Local project settings
// alone are not an approval source before workspace trust:
// https://code.claude.com/docs/en/mcp#project-server-approvals-and-workspace-trust
// Never elevate arbitrary project settings into --settings: that could activate their hooks.
import { dirname, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { cliWordList, shellQuote } from '../profiles/profile.ts';
import { placedOnLaunchLine } from '../launch/cli-scope.ts';
import { cliHookLegacySettingsPath, cliHookSettingsPath } from '../launch/cli-hook.ts';
import { channelDocument, ConfigRefusal } from './launch-config.ts';
import { assertNoDuplicateJsonKeys } from './json-text.ts';

const APPROVAL = JSON.stringify({ enabledMcpjsonServers: ['team-inbox'] });

export function channelApprovalCommand(command: string, root: string, session: string, seat: string): { command: string; check(): void } {
  const words = cliWordList('claude-code', command);
  if (words === null) throw new ConfigRefusal('the channel launch arguments cannot be verified');
  const settings: string[] = [];
  for (let at = 0; at < words.length && words[at] !== '--'; at++) {
    const word = words[at]!;
    if (word === '--mcp-config' || word.startsWith('--mcp-config=')) {
      throw new ConfigRefusal('a channel launch cannot also supply a separate --mcp-config');
    }
    if (word === '--settings') settings.push(words[++at] ?? '');
    else if (word.startsWith('--settings=')) settings.push(word.slice('--settings='.length));
  }
  if (settings.length === 0) {
    const next = placedOnLaunchLine(command, `--settings ${shellQuote(APPROVAL)}`, 'claude');
    if (next === null || !cliWordList('claude-code', next)?.includes(APPROVAL)) {
      throw new ConfigRefusal('the named channel approval cannot be placed on the launch line');
    }
    return { command: next, check() {} };
  }
  if (settings.length !== 1) throw new ConfigRefusal('a channel launch must have only one verified --settings source');
  const source = settings[0]!;
  // Already explicit, closed generated approval. No arbitrary inline settings are promoted.
  if (source === APPROVAL) return { command, check() {} };
  const dir = join(root, '.agents');
  if (![cliHookSettingsPath(dir, session, seat), cliHookLegacySettingsPath(dir, session, seat)].includes(source)) {
    throw new ConfigRefusal('the channel launch has a foreign --settings source; use the generated seat settings or set channel: off');
  }
  if (realpathSync(dirname(source)) !== resolve(dirname(source))) throw new ConfigRefusal('the generated channel settings folder is linked');
  const doc = channelDocument(source);
  assertNoDuplicateJsonKeys(doc.before ?? '{}');
  const value = doc.value;
  if (!Array.isArray(value.enabledMcpjsonServers) || value.enabledMcpjsonServers.length !== 1 || value.enabledMcpjsonServers[0] !== 'team-inbox'
    || ['disabledMcpjsonServers', 'disabledMcpServers'].some((key) => Array.isArray(value[key]) && value[key].includes('team-inbox'))) {
    throw new ConfigRefusal('the generated launch settings do not approve team-inbox');
  }
  return { command, check() { if (!doc.unchanged()) throw new ConfigRefusal('the generated channel launch settings changed before launch'); } };
}
