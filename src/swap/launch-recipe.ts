import { isAbsolute, resolve } from 'node:path';
import type { Seat, TeamFile } from '../file/types.ts';
import { loadTeamLaunchers } from '../launch/resolve-flag.ts';
import { shellWords } from '../launch/shell-words.ts';
import { resolveLaunch } from '../launchers/resolve.ts';
import { launchAccountFor } from '../launchers/accounts.ts';
import { isShippedLauncher } from '../launchers/shipped.ts';
import { profileFor, resolveModelOverride, shellQuote, withLaunchOverrides } from '../profiles/profile.ts';
import { listModelRuleBreaches, type RuleDonor } from './rule.ts';
import type { Recipe } from './preset.ts';

/** Registry roots and launchers here are this machine's. Never fetch a remote recipe, or
 * trust a registry entity without checking the loaded declaration and its visibility. */
export function swapLaunchRecipe(input: {
  home: string; root: string; team: TeamFile; declared: Seat; recipe: Recipe; effort?: string;
}): { recipe: Recipe; donor?: RuleDonor } | { why: string } {
  const { home, root, team, declared, recipe } = input;
  // Keeping the seat's existing launch line is valid only on the same CLI and vendor: swapping a
  // Claude Code seat between Anthropic and another provider must never reuse the old vendor's
  // launch line or strip the shipped provider launcher.
  if (declared.cli === recipe.cli && declared.vendor === recipe.vendor) {
    const source = materializeLauncher(declared, root, home);
    if ('why' in source) return source;
    return { recipe: keepLaunch(recipe, source) };
  }
  if (!team.entity) return { why: 'a CLI change needs an existing recipe in this entity; no entity is declared (use --plain-launch to launch plain)' };
  const listed = listModelRuleBreaches({ home, root, team });
  if (!listed.ok) return listed;
  const candidates = listed.listing.teams.flatMap((source) => source.visibility !== team.visibility ? [] : source.file.seats
    .filter((seat) => !seat.human && !seat.stopped && !seat.parked
      && seat.cli === recipe.cli && seat.vendor === recipe.vendor && seat.model === recipe.model && seat.version === recipe.version)
    .map((seat) => ({ source, seat })));
  // Prefer this team, then stable names. Neither registry insertion order nor pane state
  // should silently change which account recipe a repeated dry run selects.
  candidates.sort((a, b) => Number(b.source.root === root) - Number(a.source.root === root)
    || a.source.name.localeCompare(b.source.name) || a.seat.name.localeCompare(b.seat.name));
  const picked = candidates[0];
  if (picked === undefined) {
    // When no existing donor runs the target provider yet, a shipped Claude provider launcher
    // with a configured entity launch account supplies its own provider base URL, model, and key.
    if (recipe.launcher === 'claude-code' && recipe.vendor !== 'anthropic'
      && launchAccountFor(home, team.entity, recipe.account, recipe.vendor) !== null) {
      return { recipe };
    }
    return { why: `no seat of this entity and visibility on this machine runs ${recipe.cli}: ${recipe.display}; use --plain-launch to launch plain` };
  }
  const donor = { team: picked.source.name, root: picked.source.root, seat: picked.seat.name };
  const source = materializeLauncher(picked.seat, picked.source.root, home);
  if ('why' in source) return { why: `cannot copy ${picked.seat.name}@${picked.source.name}: ${source.why}` };
  // The target may start in another folder even within the same team (Grok seat folders).
  const rebased = rebaseRecipePaths(source.launch, resolve(picked.source.root, source.cwd));
  if (rebased === null) return { why: `cannot copy ${source.name}@${picked.source.name}: its launch words cannot be read; use --plain-launch to launch plain` };
  source.launch = rebased;
  const kept = keepLaunch(recipe, source);
  if (input.effort === undefined) {
    if (source.effort === undefined) delete kept.effort;
    else kept.effort = source.effort;
  }
  kept.launch = overrideModel(kept, source.launch);
  return { recipe: kept, donor };
}

/** A custom launcher's fixed argv would otherwise override the new model in `launch`.
 * Freeze its effective wrapper recipe for this seat instead of editing a shared definition. */
function materializeLauncher(seat: Seat, root: string, home: string): Seat | { why: string } {
  const source = { ...seat };
  if (!source.launcher || isShippedLauncher(source.launcher)) return source;
  const discovery = loadTeamLaunchers(root);
  const cwd = resolve(root, source.cwd);
  const resolved = resolveLaunch({ launcher: source.launcher }, discovery, { teamRoot: root, teamHome: home, cwd });
  if (!resolved.ok) return { why: 'the existing launcher does not resolve; use --plain-launch to launch plain' };
  const def = discovery.launchers.get(source.launcher)?.def;
  if (resolved.resume.kind !== 'none' || resolved.env.some((entry) => 'secret' in entry)
    || Object.keys(resolved.settings).length > 0 || def?.env_policy?.mode === 'scrub' || resolved.cwd !== cwd) {
    return { why: 'the existing launcher needs a resume, environment, settings or start-folder adapter; use --plain-launch to launch plain' };
  }
  source.launch = [...resolved.env.map((entry) => 'value' in entry ? `${entry.name}=${shellQuote(entry.value)}` : ''), ...resolved.argv.map(shellQuote)].join(' ');
  delete source.launcher;
  delete source.modelFrom;
  return source;
}

function overrideModel(recipe: Recipe, launch: string): string {
  const profile = profileFor(recipe.cli);
  if (profile === null) return launch;
  // Opaque Grok provider wrappers take measured environment knobs, not CLI arguments.
  // The preset's existing wrapper adapter applies them after recipe selection.
  if (recipe.cli === 'grok' && !shellWords(launch)?.some((word) => word.text.split('/').pop() === 'grok')) return launch;
  const id = resolveModelOverride(profile, recipe.display, recipe.version, recipe.vendor)?.id
    ?? profile.modelFlag(recipe.model, recipe.version).id;
  return withLaunchOverrides(profile, launch, {
    ...(id === null || id === undefined ? {} : { modelId: id }),
    ...(recipe.effort === undefined ? {} : { effort: recipe.effort }),
  });
}

function keepLaunch(recipe: Recipe, source: Pick<Seat, 'launch' | 'launcher' | 'modelFrom' | 'account'>): Recipe {
  const kept = { ...recipe, launch: overrideModel(recipe, source.launch) };
  delete kept.launcher; delete kept.modelFrom; delete kept.account;
  if (source.launcher !== undefined) kept.launcher = source.launcher;
  if (source.modelFrom !== undefined) kept.modelFrom = source.modelFrom;
  if (source.account !== undefined) kept.account = source.account;
  return kept;
}

function rebaseRecipePaths(launch: string, cwd: string): string | null {
  const words = shellWords(launch);
  if (words === null) return null;
  let next = launch;
  for (const word of [...words].reverse()) {
    if (word.expands || isAbsolute(word.text) || !/^\.\.?\//.test(word.text)) continue;
    next = `${next.slice(0, word.start)}${shellQuote(resolve(cwd, word.text))}${next.slice(word.end)}`;
  }
  return next;
}
