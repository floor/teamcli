import { homedir } from 'node:os';
import { teamContextOf } from '../config/read.ts';
import { projectIdOfTeam } from '../dev_mode.ts';
import type { TeamFile } from '../file/types.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { effortRank, seatEffortCap } from '../profiles/efforts.ts';
import { seatEffortLine, shellQuote } from '../profiles/profile.ts';
import { plainBodyOf } from './cli-scope.ts';
import { shellWords } from './shell-words.ts';

type EffortSeat = {
  name: string;
  cli: string;
  role?: string;
  model?: string;
  version?: string;
  vendor?: string;
  effort?: string;
};

/** Only literal environment assignments before the program count, never prompt text or an
 * opaque script's contents. Wrapper launches may carry Grok effort through this environment. */
function grokEnvironmentEffort(line: string): string | null {
  const body = plainBodyOf(line);
  const words = body === null ? null : shellWords(body.text);
  if (words === null) return null;
  let at = 0;
  let effort: string | null = null;
  const assignments = (): void => {
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at]!.text)) {
      const word = words[at++]!;
      if (word.text.startsWith('GROK_EFFORT=')) {
        effort = word.expands ? null : /^GROK_EFFORT=([a-z]+)$/.exec(word.text)?.[1] ?? null;
      }
    }
  };
  assignments();
  if (!words[at]?.expands && words[at]?.text.split('/').pop() === 'env') {
    at += 1;
    if (words[at]?.text === '--') at += 1;
    // Unknown env options may unset or replace the assignment: leave them unreadable.
    if (words[at]?.text.startsWith('-')) return null;
    assignments();
  }
  return effort;
}

/** Launch admission, after launcher resolution and option placement, shared by preview and
 * execution. Old declarations and launcher-owned argv must obey the same owner cap as edits.
 * Unknown effort stays unknown; this gate neither guesses a default nor clamps the command. */
export function launchEffortPolicyProblem(input: {
  home?: string;
  root: string;
  team?: TeamFile;
  seat: EffortSeat;
  command: string;
  resolvedLine: string;
}): string | null {
  const { seat, team } = input;
  const declared = team?.seats.find((one) => one.name === seat.name);
  const commandEffort = (line: string): string | null =>
    seatEffortLine(seat.cli, line, 'medium', seat.model ?? declared?.model,
      seat.version ?? declared?.version, seat.vendor ?? declared?.vendor)?.from
    ?? (seat.cli === 'grok' ? grokEnvironmentEffort(line) : null);
  const efforts = [seat.effort, commandEffort(input.resolvedLine), commandEffort(input.command)]
    .filter((word): word is string => word != null && effortRank(word) >= 0)
    .sort((a, b) => effortRank(b) - effortRank(a));
  const effort = efforts[0];
  if (effort === undefined) return null;

  const home = input.home ?? homedir();
  const context = teamContextOf(home, input.root);
  const entity = team?.entity ?? context.entity;
  const projectId = team === undefined ? context.projectId : projectIdOfTeam(home, team, input.root);
  const chain = loadAndResolvePolicyChain({ home, team, teamRoot: input.root, entity, projectId }, { upToLevel: 'team' });
  if (!chain.ok) return `the owner's effort limit could not be verified (${chain.refusals[0]?.message ?? 'unreadable policy'})`;
  const role = seat.role ?? declared?.role ?? 'default';
  const cap = seatEffortCap(chain.policies['seat-effort-max']?.value, role);
  if (effortRank(effort) <= effortRank(cap)) return null;
  const ownerLine = `team policy set ${entity ? 'entity' : 'team'} seat-effort-max ${shellQuote(`${role}=${effort}`)}${entity ? ` --entity ${shellQuote(entity)}` : ''}`;
  return `${effort} exceeds the owner's seat-effort-max of ${cap} for ${role}; owner widens: ${ownerLine}`;
}
