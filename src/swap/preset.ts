// The direct preset form. It keeps the queued model-rule form's stop/launch engine, but
// installs a whole recipe at once and never borrows the old conversation's session id.
import { swapLaunchRecipe } from './launch-recipe.ts';
import { retiredModelDeclaration } from '../profiles/model-retirements.ts';
import { antigravityModelId, codexModelId, isShippedLauncher, VIBE_EFFORT_LEVELS, vibeModelSpec } from '../launchers/shipped.ts';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { readArgs } from '../args.ts';
import { ceilingsOf } from '../approve/approval.ts';
import { callerLabel, describeCaller, fileOwnerRefusal, isOwner, judgeCallerOf, mayChangeTeamVerdict, standingOf, walkCaller } from '../caller.ts';
import type { SwapCommandOptions } from '../commands/swap.ts';
import { performRestart, realSources } from '../commands/restart.ts';
import { quotaSeat, stampLegacySeatQuotaHold } from '../quota/account-hold.ts';
import { hasSeat, rewriteSeatPreset, type SeatModelFields } from '../file/lines.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { readTeamText, writeTeamText } from '../file/team-text.ts';
import { recordLedger, storePath } from '../store/store.ts';
import { refreshSeatRules } from '../launch/refresh-seat-rules.ts';
import { rulesOriginOf } from '../launch/rules.ts';
import { validateWithWorkspaceMode } from '../file/load.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import type { Io } from '../io.ts';
import { charterGate, passCharterOwner } from '../charter/check.ts';
import { loadTeamLaunchers } from '../launch/resolve-flag.ts';
import { entityCoordinatorForTeam } from '../entity-coordinator.ts';
import { checkStaffingLimits, recordLeadChurn, runningSummaryOf } from '../config/staffing-limits.ts';
import { launchRefusal, readEntityModelRule } from '../launch/model-guard.ts';
import { plainText } from '../launch/plain.ts';
import { resolveLaunch } from '../launchers/resolve.ts';
import { logLine } from '../log.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { hasJsonFlag, writeJson, writeJsonError } from '../output/index.ts';
import { modelRuleAllows } from '../policy/model-rule.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import { entityLifecyclePolicyOf } from '../policy/lifecycle.ts';
import { directConversationLaunch, profileFor, resolveModelOverride, shellQuote, namedResumeTarget, withLaunchOverrides } from '../profiles/profile.ts';
import { shellWords } from '../launch/shell-words.ts';
import { proveGrokProviderWrapper, proveOuterPassthroughWrapper } from '../mcp/launch-config.ts';
import { rosterOf } from '../permissions/who.ts';
import { emptySession, readState } from '../state.ts';
import { approvalStanding } from '../store/store.ts';
import { createPresetFolder, presetFolder, rollbackPresetFolder, type PresetAllocation } from './folder.ts';
import { performSwapLaunch, swapAccountNotice, type SwapLaunch } from './launch.ts';

export type Recipe = SeatModelFields & { launcher?: string };
const NO_DEV = { on: false, by: null, governed: false, ignored: false, expired: null, refusals: [] };

/** What a swap onto a shipped launcher may say about the model; the rest is the launcher's. */
export type ShippedChoice = { model?: string; version?: string; vendor?: string; effort?: string };

const DOTTED = /^\d+(\.\d+)*$/;

/** Splits any trailing dotted version token from a model name so `display` never doubles it. */
function normalizeModelAndVersion(
  cli: string,
  rawModel: string | undefined,
  rawVersion: string | undefined,
  defaultModel: string,
  defaultVersion: string,
  vendor?: string,
): { model: string; version: string; display: string; id?: string } {
  if (rawModel === undefined) {
    const v = rawVersion ?? defaultVersion;
    return { model: defaultModel, version: v, display: `${defaultModel} ${v}` };
  }
  const trimmed = rawModel.trim();
  const profile = profileFor(cli);
  if (profile !== null) {
    const query = rawVersion === undefined ? trimmed : `${trimmed} ${rawVersion}`;
    const resolved = resolveModelOverride(profile, query, rawVersion ?? defaultVersion, vendor)
      ?? (rawVersion !== undefined ? resolveModelOverride(profile, trimmed, rawVersion, vendor) : null);
    if (resolved !== null) {
      const v = rawVersion ?? resolved.version;
      const suffix = new RegExp(`\\s+${v.replaceAll('.', '\\.')}$`);
      const m = resolved.model.replace(suffix, '').trim() || resolved.model;
      const declared = profile.vendors.flatMap(entry => entry.models).find(entry => entry.id === resolved.id
        && entry.model === m && entry.version === v);
      return { model: m, version: v, display: declared?.display ?? `${m} ${v}`, id: resolved.id };
    }
  }
  if (rawVersion === undefined) {
    const trailing = /^(.+?)\s+(\d+(?:\.\d+)*)$/.exec(trimmed);
    if (trailing?.[1] && trailing[2]) {
      const m = trailing[1].trim();
      const v = trailing[2];
      return { model: m, version: v, display: `${m} ${v}` };
    }
    return { model: trimmed, version: defaultVersion, display: `${trimmed} ${defaultVersion}` };
  }
  const suffix = new RegExp(`\\s+${rawVersion.replaceAll('.', '\\.')}$`);
  const m = trimmed.replace(suffix, '').trim() || trimmed;
  return { model: m, version: rawVersion, display: `${m} ${rawVersion}` };
}

/** Keeps a provable outer pass-through wrapper (`zsh <script> grok ...`) or a provable grok
 *  provider wrapper (`[NAME=value ...] zsh|sh|bash <script>`) on a wrapped grok launch line.
 *  Pass-through wrappers rewrite only grok's flags inside; provider wrappers set or replace the
 *  proven env knobs in the NAME=value prefix without adding CLI flags. Every refusal names its rule. */
function wrappedGrokLaunch(
  seat: Seat,
  picked: { model: string; version: string; id?: string },
  effort: string | undefined,
  ctx?: { root: string; home?: string },
): { launch: string } | { why: string } | null {
  if (seat.cli !== 'grok') return null;
  // A seat on a launcher runs the launcher's resolved line on restart, never its legacy `launch`
  // text (matching src/commands/restart.ts:selfLineFromResolver). Take the direct launcher path.
  if (seat.launcher !== undefined && seat.launcher !== '') return null;
  if (directConversationLaunch('grok', seat.launch)) return null;
  const words = shellWords(seat.launch);
  if (words === null) return { why: 'wrapped launch line fails wrapper shape rule (launch: unparseable shell words)' };
  const at = words.findIndex(({ text }) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text));
  const shell = words[at]?.text;
  // A direct `grok ...` launch line (even with env assignments or `$VAR` arguments) is not wrapped.
  if (shell !== undefined && shell.split('/').pop() === 'grok') return null;
  const script = words[at + 1]?.text;
  const after = words[at + 2]?.text;
  if (shell === undefined || !/^(?:zsh|sh|bash)$/.test(shell.split('/').pop() ?? '') || script === undefined) {
    return { why: 'wrapped launch line fails wrapper shape rule (launch: expected [NAME=value ...] zsh|sh|bash <script> [grok ...])' };
  }
  const profile = profileFor('grok');
  if (profile === null) return { why: 'grok profile is unavailable' };
  const modelId = picked.id ?? resolveModelOverride(profile, `${picked.model} ${picked.version}`)?.id;

  // Outer pass-through wrapper: `[NAME=value ...] zsh|sh|bash <script> grok ...`
  if (after !== undefined && after.split('/').pop() === 'grok') {
    if (ctx === undefined) return { why: 'wrapped launch line requires team root to prove its outer pass-through wrapper (context: missing root)' };
    const fail = proveOuterPassthroughWrapper(script, ctx.root, ctx.home);
    if (fail !== null) return { why: `wrapped launch line fails pass-through contract (${basename(script)}: ${fail})` };
    const nextLaunch = withLaunchOverrides(profile, seat.launch, {
      ...(modelId === undefined ? {} : { modelId }),
      ...(effort === undefined ? {} : { effort }),
    });
    return { launch: nextLaunch };
  }

  // Provider wrapper: `[NAME=value ...] zsh|sh|bash <script>` (no grok word or extra args after script)
  if (after !== undefined) {
    return { why: 'wrapped launch line fails wrapper shape rule (launch: unexpected arguments after script without grok)' };
  }
  if (ctx === undefined) return { why: 'wrapped launch line requires team root to prove its grok provider wrapper (context: missing root)' };
  const proof = proveGrokProviderWrapper(script, ctx.root, ctx.home);
  if (!proof.ok) return { why: `wrapped launch line fails grok provider-wrapper contract (${basename(script)}: ${proof.rule})` };
  if (modelId === undefined) return { why: `grok-build cannot map "${picked.model} ${picked.version}" to a model id` };

  const updates = new Map<string, string>([[proof.modelVar, modelId]]);
  if (effort !== undefined) updates.set(proof.effortVar, effort);
  const nextPrefix: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < at; i += 1) {
    const raw = seat.launch.slice(words[i]!.start, words[i]!.end);
    const eq = raw.indexOf('=');
    const key = eq > 0 ? raw.slice(0, eq) : '';
    const replacement = updates.get(key);
    if (replacement !== undefined) {
      nextPrefix.push(`${key}=${replacement}`);
      seen.add(key);
    } else {
      nextPrefix.push(raw);
    }
  }
  for (const [key, val] of updates) {
    if (!seen.has(key)) nextPrefix.push(`${key}=${val}`);
  }
  const rest = seat.launch.slice(words[at]!.start);
  return { launch: `${nextPrefix.join(' ')} ${rest}` };
}

/**
 * The recipe for a swap onto a launcher TeamCLI ships: the launcher's CLI, vendor and a default
 * model, which the swap's own --model, --version, --vendor and --effort override. A Claude Code
 * seat keeps the seat's own model when it already runs Claude Code on that vendor; a provider
 * the seat does not already run names its model and version. The launch line is the CLI's name:
 * the launcher builds the rest at launch.
 */
type CodexSafetyFlags = { approval: string[]; sandbox: string[] };

/** Extracts Codex approval (`-a`, `--ask-for-approval`, `--full-auto`, `--dangerously-bypass-approvals-and-sandbox`)
 *  and sandbox (`-s`, `--sandbox`) flags from a launch line. */
export function extractCodexSandboxAndApprovalFlags(launch: string): CodexSafetyFlags {
  const tokens = shellWords(launch)?.map((w) => w.text) ?? launch.trim().split(/\s+/).filter(Boolean);
  const approval: string[] = [];
  const sandbox: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === '--') break;
    if (t === '-a' || t === '--ask-for-approval') {
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        approval.splice(0, approval.length, t, next);
        i++;
      }
    } else if (t.startsWith('--ask-for-approval=')) {
      approval.splice(0, approval.length, t);
    } else if (t === '-s' || t === '--sandbox') {
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        sandbox.splice(0, sandbox.length, t, next);
        i++;
      }
    } else if (t.startsWith('--sandbox=')) {
      sandbox.splice(0, sandbox.length, t);
    } else if (t === '--full-auto' || t === '--dangerously-bypass-approvals-and-sandbox') {
      approval.splice(0, approval.length, t);
      sandbox.splice(0, sandbox.length, t);
    }
  }
  return { approval, sandbox };
}

/** Preserves a Codex seat's own approval and sandbox flags onto a target Codex launch line
 *  whenever the target launch line does not name its own. */
export function preserveCodexSandboxAndApprovalFlags(declaredLaunch: string, nextLaunch: string): string {
  const fromSeat = extractCodexSandboxAndApprovalFlags(declaredLaunch);
  if (fromSeat.approval.length === 0 && fromSeat.sandbox.length === 0) return nextLaunch;
  const fromNext = extractCodexSandboxAndApprovalFlags(nextLaunch);
  const add: string[] = [];
  if (fromNext.approval.length === 0 && fromSeat.approval.length > 0) {
    add.push(...fromSeat.approval);
  }
  if (fromNext.sandbox.length === 0 && fromSeat.sandbox.length > 0) {
    const combined = fromSeat.sandbox.length === 1 && add.includes(fromSeat.sandbox[0]!);
    if (!combined) add.push(...fromSeat.sandbox);
  }
  if (add.length === 0) return nextLaunch;
  return `${nextLaunch.trim()} ${add.map(shellQuote).join(' ')}`;
}

export function shippedRecipe(name: string, choice: ShippedChoice, seat: Seat, ctx?: { root: string; home?: string }): Recipe | { why: string } {
  if (choice.version !== undefined && !DOTTED.test(choice.version)) {
    // Provider catalogue versions can be literal tokens (V4). Only a matching catalogue
    // identity admits one; arbitrary versions and every native CLI keep the numeric rule.
    const vendor = choice.vendor ?? seat.vendor;
    const profile = name === 'claude-code' ? profileFor(name) : null;
    const catalogued = profile?.vendors.some(entry => entry.name === vendor)
      ? resolveModelOverride(profile, choice.model ?? seat.model, choice.version, vendor) : null;
    if (catalogued?.version !== choice.version) return { why: `--version must be a plain dotted number or a matching provider catalogue version, not "${choice.version}"` };
  }
  if (choice.effort !== undefined && !/^[a-z]+$/.test(choice.effort)) return { why: `--effort must be one word, not "${choice.effort}"` };
  const pick = (cli: string, model: string, version: string, vendor?: string) => {
    const norm = normalizeModelAndVersion(cli, choice.model, choice.version, model, version, vendor);
    return { model: norm.model, version: norm.version, display: norm.display, ...(norm.id === undefined ? {} : { id: norm.id }) };
  };
  const effort = choice.effort ?? seat.effort;
  const withEffort = effort === undefined ? {} : { effort };
  switch (name) {
    case 'grok-build': {
      if (choice.vendor !== undefined && choice.vendor !== 'xai') return { why: 'grok-build runs xAI models only' };
      const picked = pick('grok', 'Grok', '4.7', 'xai');
      const wrapped = wrappedGrokLaunch(seat, picked, effort, ctx);
      if (wrapped !== null) {
        if ('why' in wrapped) return wrapped;
        return { cli: 'grok', vendor: 'xai', model: picked.model, version: picked.version, display: picked.display, launch: wrapped.launch, ...withEffort };
      }
      return { cli: 'grok', vendor: 'xai', model: picked.model, version: picked.version, display: picked.display, launch: 'grok', launcher: name, ...withEffort };
    }
    case 'codex': {
      if (choice.vendor !== undefined && choice.vendor !== 'openai') return { why: 'codex runs OpenAI models only' };
      const picked = pick('codex', 'GPT Sol', '6.1', 'openai');
      if (seat.cli === 'codex') {
        const kept = extractCodexSandboxAndApprovalFlags(seat.launch);
        if (kept.approval.length > 0 || kept.sandbox.length > 0) {
          const modelId = codexModelId(picked.model, picked.version);
          const eff = effort !== undefined && /^[a-z]+$/.test(effort) ? ['-c', `model_reasoning_effort=${effort}`] : [];
          const baseLaunch = ['codex', ...(modelId === null ? [] : ['-m', modelId]), ...eff].map(shellQuote).join(' ');
          return {
            cli: 'codex', vendor: 'openai', model: picked.model, version: picked.version, display: picked.display,
            launch: preserveCodexSandboxAndApprovalFlags(seat.launch, baseLaunch),
            ...withEffort,
          };
        }
      }
      return { cli: 'codex', vendor: 'openai', model: picked.model, version: picked.version, display: picked.display, launch: 'codex', launcher: name, ...withEffort };
    }
    case 'muse': {
      if (choice.vendor !== undefined && choice.vendor !== 'meta') return { why: 'muse runs Meta models only' };
      const picked = pick('muse', 'Muse Wonder', '1.0', 'meta');
      return { cli: 'muse', vendor: 'meta', model: picked.model, version: picked.version, display: picked.display, launch: 'muse', launcher: name, ...withEffort };
    }
    case 'antigravity': {
      const vendor = choice.vendor ?? 'google';
      if (vendor !== 'google') return { why: 'antigravity runs Gemini models only through this launcher' };
      const model = pick('antigravity', 'Gemini Neon', '4', vendor);
      const retired = retiredModelDeclaration('antigravity', model.model, model.version);
      if (retired !== null) return { why: `${retired} is retired; choose a current Antigravity model` };
      const eff = effort ?? 'high';
      if (!/^(none|low|medium|high|xhigh|max)$/.test(eff)) {
        return { why: `antigravity --effort must be one of none, low, medium, high, xhigh, max, not "${eff}"` };
      }
      if (antigravityModelId(model.model, model.version, eff) === null) {
        return { why: `antigravity cannot map "${model.display}" to a launch --model flag` };
      }
      return { cli: 'antigravity', vendor, model: model.model, version: model.version, display: model.display, launch: 'agy', launcher: name, effort: eff };
    }
    case 'vibe': {
      if (choice.vendor !== undefined && choice.vendor !== 'mistral') return { why: 'vibe runs Mistral models only' };
      const picked = pick('vibe', 'Mistral Large', '4', 'mistral');
      const vibeEffort = choice.effort ?? (seat.cli === 'vibe' ? seat.effort : undefined);
      if (vibeEffort !== undefined) {
        if (!VIBE_EFFORT_LEVELS.test(vibeEffort)) {
          return { why: `vibe --effort must be one of off, low, medium, high, xhigh, max, not "${vibeEffort}"` };
        }
        if (vibeModelSpec(picked.model, picked.version) === null) {
          return { why: `vibe sets thinking only in its config; no per-seat config route for ${picked.display}` };
        }
      }
      return {
        cli: 'vibe',
        vendor: 'mistral',
        model: picked.model,
        version: picked.version,
        display: picked.display,
        launch: 'vibe',
        launcher: name,
        ...(vibeEffort === undefined ? {} : { effort: vibeEffort }),
      };
    }
    case 'claude-code': {
      const vendor = choice.vendor ?? (seat.cli === 'claude-code' ? seat.vendor : 'anthropic');
      const keeps = seat.cli === 'claude-code' && seat.vendor === vendor;
      const defaultM = keeps ? seat.model : undefined;
      const defaultV = keeps ? seat.version : undefined;
      if (choice.model !== undefined) {
        const norm = normalizeModelAndVersion('claude-code', choice.model, choice.version, defaultM ?? '', defaultV ?? '', vendor);
        if (norm.model === '' || norm.version === '') {
          return { why: `name the model with --model and --version: the seat does not already run claude-code on ${vendor}` };
        }
        return { cli: 'claude-code', vendor, model: norm.model, version: norm.version, display: norm.display, launch: 'claude', launcher: name, ...withEffort };
      }
      const model = defaultM;
      const version = choice.version ?? defaultV;
      if (model === undefined || version === undefined) {
        return { why: `name the model with --model and --version: the seat does not already run claude-code on ${vendor}` };
      }
      return { cli: 'claude-code', vendor, model, version, display: `${model} ${version}`, launch: 'claude', launcher: name, ...withEffort };
    }
    default:
      return { why: `no shipped launcher named "${name}"` };
  }
}

/** A named launcher is authoritative; a declared seat is an existing complete recipe. */
export function presetRecipe(name: string, team: TeamFile, root: string, cwd: string): Recipe | { why: string } {
  const discovery = loadTeamLaunchers(root);
  const found = discovery.launchers.get(name);
  if (discovery.diagnostics.some(d => d.severity === 'error')) return { why: 'the launcher catalogue cannot be read or validated' };
  if (found === undefined) {
    const donor = team.seats.find(s => s.name === name);
    if (donor === undefined) return { why: `no preset or declared seat named "${name}"` };
    return { cli: donor.cli, vendor: donor.vendor, model: donor.model, version: donor.version,
      display: donor.display, launch: donor.launch, ...(donor.launcher ? { launcher: donor.launcher } : {}),
      ...(donor.modelFrom ? { modelFrom: donor.modelFrom } : {}), ...(donor.effort ? { effort: donor.effort } : {}),
      ...(donor.account ? { account: donor.account } : {}) };
  }
  if (found.def.kind !== 'preset' || found.def.seat === undefined) return { why: 'the preset must declare its seat vendor, model, version and display' };
  const resolved = resolveLaunch({ launcher: name }, discovery, { teamRoot: cwd, teamHome: `${root}/.agents`, cwd });
  if (!resolved.ok) return { why: resolved.diagnostics.find(d => d.severity === 'error')?.message ?? 'the preset does not resolve' };
  if (resolved.resume.kind !== 'none') return { why: 'a swap preset must start fresh and name no resume selection' };
  if (resolved.env.some(e => 'secret' in e) || Object.keys(resolved.settings).length > 0 || found.def.env_policy?.mode === 'scrub') {
    return { why: 'this preset needs an environment or settings adapter not yet supported by direct swap; use a complete declared-seat recipe' };
  }
  if (found.def.cwd !== undefined && resolved.cwd !== cwd) return { why: 'a swap preset cannot override the seat’s accepted start folder' };
  const env = resolved.env.map(e => 'value' in e ? `${e.name}=${shellQuote(e.value)}` : '');
  return { ...found.def.seat, cli: resolved.harness,
    launch: [...env, ...resolved.argv.map(shellQuote)].join(' '), launcher: name };
}

export async function runPresetSwap(argv: string[], io: Io, options: SwapCommandOptions): Promise<number> {
  const args = readArgs(argv, ['file', 'model', 'version', 'vendor', 'effort'], ['dry-run', 'json', 'plain-launch']);
  const json = hasJsonFlag(argv);
  const fail = (id: string, why: string, code: 1 | 2 = 1): number => {
    if (json) writeJsonError(io, id, plainText(why), null, code);
    else io.stderr(`team swap: ${plainText(why)}\n`);
    // exit: swap.preset-refused
    // exit: swap.preset-unreadable
    return code === 2 ? 2 : 1;
  };
  if (args.error || args.rest.length !== 2) return fail('swap.invocation', args.error ?? 'expected <seat> <preset>', 2);
  const [name, preset] = args.rest as [string, string];
  const home = options.home ?? homedir();
  const now = typeof options.now === 'function' ? options.now() : options.now ?? new Date();
  const owner = isOwner(walkCaller(io));
  if (!owner && args.values.file !== undefined) {
    const why = fileOwnerRefusal(io, args.values.file);
    if (why !== undefined) return fail('swap.caller', why);
  }
  // No remembered last-valid copy: even an owner's dry run is strictly read-only.
  const current = readTeamConfig(io.cwd, { home, ...(args.values.file !== undefined ? { file: args.values.file } : {}) });
  if (!current.ok) return fail('swap.file', owner ? current.errors.map(p => p.message).join('; ') : 'this team is not yours to read', 2);
  const { team, root, path } = current;
  const lite = isLite({ home, root, env: io.env, team });
  if (lite) noteLiteOnce({ home, root, env: io.env, team }, io);
  const dir = dirname(path);
  const judged = judgeCallerOf(io, team.session);
  const coordinator = owner ? null : entityCoordinatorForTeam(io, { home, root, entity: team.entity });
  const roster = rosterOf(home, root);
  if (!owner && !lite && coordinator === null && (roster.kind === 'unreadable' || (roster.kind === 'listed' && !roster.roster.some(s => judged.caller.kind === 'seat' && s.seat === judged.caller.name)))) {
    return fail('swap.caller', 'the caller has no readable record in this team');
  }
  if (!lite && coordinator === null && mayChangeTeamVerdict(judged.caller, team, standingOf(dir, team.session, judged.caller)).kind !== 'ok') {
    return fail('swap.caller', 'the owner, the entity coordinator, or a placed lead or operator of this team swaps a preset');
  }
  // The default-rule lane adds this key to the catalogue. An explicit owner-asks word
  // (or an unreadable chain) must retain its refusal when the two branches are integrated.
  const authority = loadAndResolvePolicyChain({ home, teamRoot: root, team }, { now });
  if (!owner && !lite && (!authority.ok || authority.policies['leads.authority']?.value === 'owner-asks')) {
    return fail('swap.caller', 'the authority policy requires the owner for this preset swap');
  }
  const declared = team.seats.find(s => s.name === name);
  if (!declared || declared.human || declared.stopped) return fail('swap.seat', 'the target must be a declared, active agent seat');
  // A sub-team's own lead may swap its operator seat, but not its orchestrator seat; the owner
  // or entity coordinator (when entity lifecycle policy admits it) may swap a non-human sub-team
  // orchestrator or operator seat.
  const lifecyclePolicy = entityLifecyclePolicyOf(home, root, now, team);
  const coordLeadAllowed = coordinator !== null
    && lifecyclePolicy.coordinatorLeadManagement === 'on'
    && (name !== team.orchestrator || lifecyclePolicy.leadOrchestratorEdit === 'owner-or-coordinator');
  if (!owner && !lite && coordinator !== null && !coordLeadAllowed && (name === team.orchestrator || name === team.operator)) {
    return fail('swap.caller', `entity policy forbids coordinator preset-swap of ${name === team.orchestrator ? 'the orchestrator' : 'the operator'} seat`);
  }
  if (!owner && !lite && coordinator === null && name === team.orchestrator) {
    return fail('swap.caller', 'the owner or the entity coordinator swaps the orchestrator seat');
  }
  // A launcher TeamCLI ships is its own recipe; its model options apply to it alone.
  const choice: ShippedChoice = {
    ...(args.values.model === undefined ? {} : { model: args.values.model }),
    ...(args.values.version === undefined ? {} : { version: args.values.version }),
    ...(args.values.vendor === undefined ? {} : { vendor: args.values.vendor }),
    ...(args.values.effort === undefined ? {} : { effort: args.values.effort }),
  };
  if (!isShippedLauncher(preset) && Object.keys(choice).length > 0) {
    return fail('swap.invocation', '--model, --version, --vendor and --effort apply to a shipped launcher (grok-build, claude-code, codex, antigravity, vibe)', 2);
  }
  const plain = args.flags.has('plain-launch');
  if (plain && !isShippedLauncher(preset)) return fail('swap.invocation', '--plain-launch takes a shipped launcher', 2);
  const plainSeat = { ...declared, launch: profileFor(declared.cli)?.binary ?? '' };
  delete plainSeat.launcher;
  // Opting out of a wrapper does not discard the existing Codex approval/sandbox choice.
  if (declared.cli === 'codex') plainSeat.launch = preserveCodexSandboxAndApprovalFlags(declared.launch, plainSeat.launch);
  let recipe = isShippedLauncher(preset)
    ? shippedRecipe(preset, choice, plain ? plainSeat : declared, { root, home })
    : presetRecipe(preset, team, root, declared.cwd);
  if ('why' in recipe) return fail('swap.target', recipe.why);
  const selected = plain ? { recipe } : swapLaunchRecipe({ home, root, team, declared, recipe, ...(choice.effort === undefined ? {} : { effort: choice.effort }) });
  if ('why' in selected) return fail('swap.target', selected.why);
  recipe = selected.recipe;
  if (preset === 'grok-build') {
    const wrapped = wrappedGrokLaunch({ ...declared, ...recipe }, recipe, recipe.effort, { root, home });
    if (wrapped !== null) {
      if ('why' in wrapped) return fail('swap.target', wrapped.why);
      recipe.launch = wrapped.launch;
    }
  }
  const donor = 'donor' in selected ? selected.donor : undefined;
  const copied = donor === undefined ? '' : `; launch recipe from ${donor.seat}@${donor.team}`;
  const credit = donor === undefined ? {} : { donor };
  const charter = charterGate(home, { operation: 'swap', cwd: root, vendor: recipe.vendor }, options.ownerSeatStore);
  if (charter.kind === 'block' && !owner && !lite) return fail('swap.caller', charter.message);
  if (charter.kind === 'block' && owner) passCharterOwner(io, charter.message, { dir, command: 'swap', caller: callerLabel(walkCaller(io)), now });
  if (profileFor(recipe.cli) === null || namedResumeTarget(recipe.cli, recipe.launch) !== null) return fail('swap.target', 'the recipe must name a supported CLI and a fresh launch line');
  const nextBase: Seat = { ...declared, ...recipe };
  for (const k of ['account', 'modelFrom', 'effort', 'launcher'] as const) if (recipe[k] === undefined) delete nextBase[k];
  const rule = readEntityModelRule(home, team);
  if (rule.kind === 'unreadable') return fail('swap.rule', rule.why);
  if (rule.kind === 'rule' && !modelRuleAllows(rule.entries, { name, role: declared.role, vendor: recipe.vendor })) return fail('swap.target', 'the seat policy does not allow this preset’s vendor');
  const sources = options.sources ?? realSources;
  const sessionUp = sources.sessionRunning ? sources.sessionRunning(team.session) : true;
  if (!owner && !lite) {
    const liveAgents = sessionUp ? sources.agents(team.session) : [];
    const liveRunning = liveAgents === null
      ? null
      : runningSummaryOf(liveAgents, team, readState(dir).sessions[team.session] ?? emptySession(), root);
    const limitProblem = checkStaffingLimits({ home, root, team, seat: nextBase, now, running: liveRunning, isAdd: false, churnDir: dir });
    if (limitProblem !== null) return fail('swap.target', limitProblem);
  }
  const policy = launchRefusal(nextBase, rule);
  if (policy !== null) return fail('swap.target', policy);
  const folderInput = { team, seat: declared, cli: recipe.cli, root, dir, home };
  const folder = presetFolder(folderInput);
  if ('why' in folder) return fail('swap.target', folder.why);
  const next = { ...nextBase, cwd: folder.cwd, mode: folder.mode };
  delete next.cwdOutside;
  // The rewrite below writes cwd explicitly. Its in-memory declaration must describe those
  // same bytes, rather than carry the previous declaration's omitted-cwd marker.
  delete next.cwdDefaulted;
  const fields = { ...recipe, cwd: folder.cwd, mode: folder.mode };
  let before: string;
  try { before = readTeamText(path, { home, command: 'swap' }); }
  catch (error) { return fail('swap.io', String(error)); }
  const text = rewriteSeatPreset(before, name, fields);
  // The same validation the loader runs: a team whose workspace mode comes from its policy chain
  // (no `workspace.mode` in the record) is not held to the worktree default's requirements.
  const checked = validateWithWorkspaceMode(text, root, { home });
  if (!checked.ok) return fail('swap.target', checked.errors.map(p => p.message).join('; '));
  const changes = Object.fromEntries(['cli', 'vendor', 'model', 'version', 'display', 'launch', 'cwd', 'mode', 'launcher', 'account', 'effort', 'modelFrom'].map(k => {
    const key = k as keyof Seat;
    return [k, { from: declared[key] ?? null, to: next[key] ?? null }];
  }));
  if (args.flags.has('dry-run')) {
    if (sessionUp) {
      const agents = sources.agents(team.session);
      if (agents === null) return fail('swap.herdr', 'the terminal host cannot be read');
      const old = agents.find(agent => agent.name === name);
      const screen = old === undefined ? undefined : sources.screen(team.session, old.pane, declared.cli,
        sources.foregroundCwd?.(team.session, old.pane) ?? null);
      const broken = screen?.kind === 'rate limit' || screen?.kind === 'provider error';
      const dryNotes: string[] = [];
      const dryOut: Io = { ...io, stdout: () => {}, stderr: () => {} };
      const preflight = await performRestart({
        out: dryOut, json: true, notes: dryNotes, dir, root, home, path, team,
        rulesOrigin: rulesOriginOf(current.source),
        session: team.session, name, declared, next, recorded: readState(dir).sessions[team.session]?.seats[name], agents,
        abandon: false, broken, owner, callerText: describeCaller(judged.caller), standing: approvalStanding(root, home), ceilings: ceilingsOf(team),
        dev: NO_DEV, devFolded: false, command: 'swap', endReason: 'swap', dry: true, pendingWorktree: folder.create !== undefined, now: () => now, sources,
        resumeNote: 'preset swap starts a fresh conversation',
      });
      if (preflight.kind !== 'dry') {
        return fail('swap.run-failed', 'message' in preflight ? preflight.message : `restart ${preflight.kind}`);
      }
    }
    const accountNotice = swapAccountNotice(declared, next);
    if (json) writeJson(io, 'team.swap', { format: 1, dry_run: true, project: team.project, session: team.session, seat: name, preset, ...credit,
      status: 'planned', action_summary: `swap: ${name} to ${preset}${copied}`, changes, worktree: folder.create ?? null, fresh: true,
      ...(accountNotice === null ? {} : { notes: [accountNotice] }) });
    else {
      io.stdout(`swap ${name} to ${preset} (dry run)${copied}\n${JSON.stringify(changes, null, 2)}\n${folder.create ? `create worktree ${folder.cwd}\n` : ''}restart fresh\n`);
      if (accountNotice !== null) io.stderr(`team swap: ${name}: ${accountNotice}\n`);
    }
    return 0; // exit: swap.preset-planned
  }
  if (!sessionUp) {
    let live: string;
    try { live = readTeamText(path, { home, command: 'swap' }); }
    catch (error) { return fail('swap.io', String(error)); }
    if (live !== before || !hasSeat(live, name)) return fail('swap.run-failed', 'the team changed while swap was preparing; run it again');
    const written = writeTeamText(path, text, { home, command: 'swap', keepWords: true });
    if (!written.ok) return fail('swap.run-failed', written.errors.map(p => p.message).join('; '));
    recordLedger(storePath(team.project, root, home), [declared, next]);
    stampLegacySeatQuotaHold(home, quotaSeat(root, team.session, declared), now.getTime());
    const rulesProblem = refreshSeatRules(team, next, root, home, rulesOriginOf(current.source));
    if (rulesProblem !== null) return fail('swap.run-failed', `preset saved; ${rulesProblem}`);
    const notes = ['session is not running; the next team up will launch this preset'];
    logLine(dir, 'swap', describeCaller(judged.caller), `${name}: preset ${preset}; recorded (session not running)${copied}`, now);
    if (!owner) recordLeadChurn(dir, 'swap', describeCaller(judged.caller), name, now);
    if (json) writeJson(io, 'team.swap', { format: 1, dry_run: false, project: team.project, session: team.session, seat: name, preset, ...credit,
      status: 'swapped', action_summary: `swap: ${name} to ${preset} (recorded; session not running)${copied}`, changes, fresh: true, pane: null, notes });
    else io.stdout(`swapped: ${name} to ${preset} in record (session not running; run team up to launch)${copied}\n`);
    return 0; // exit: swap.preset-swapped
  }
  const agents = sources.agents(team.session);
  if (agents === null) return fail('swap.herdr', 'the terminal host cannot be read');
  const old = agents.find(agent => agent.name === name);
  const screen = old === undefined ? undefined : sources.screen(team.session, old.pane, declared.cli,
    sources.foregroundCwd?.(team.session, old.pane) ?? null);
  const broken = screen?.kind === 'rate limit' || screen?.kind === 'provider error';
  let allocation: PresetAllocation | undefined;
  try { allocation = createPresetFolder(folderInput, folder); }
  catch (error) { return fail('swap.io', String(error)); }
  const notes: string[] = [];
  const rollback = (): string => {
    try { rollbackPresetFolder(folderInput, allocation); return ''; }
    catch (error) { return `; allocation retained: ${String(error)}`; }
  };
  let launch: SwapLaunch;
  try {
    launch = await performSwapLaunch({ out: io, json, notes, dir, root, home, path, team,
    rulesOrigin: rulesOriginOf(current.source),
    session: team.session, name, declared, next, recorded: readState(dir).sessions[team.session]?.seats[name], agents,
    abandon: false, broken, owner, callerText: describeCaller(judged.caller), standing: approvalStanding(root, home), ceilings: ceilingsOf(team),
    dev: NO_DEV, devFolded: false, command: 'swap', endReason: 'swap', dry: false, now: () => now, sources,
    resumeNote: 'preset swap starts a fresh conversation',
    declare: () => {
      const live = readTeamText(path, { home, command: 'swap' });
      if (live !== before || !hasSeat(live, name)) return { ok: false, why: 'the team changed while swap was preparing; run it again' };
      // The recipe is built from the team as read, its words filled: they are written back as words.
      const written = writeTeamText(path, text, { home, command: 'swap', keepWords: true });
      return written.ok ? { ok: true } : { ok: false, why: written.errors.map(p => p.message).join('; ') };
    },
    // The worktree this swap allocated goes before the old CLI is relaunched: the launch starts a
    // seat in the worktree its record names.
    afterRestore: rollback,
    }, options.presetRestart ?? performRestart);
  } catch (error) {
    return fail('swap.run-failed', String(error) + rollback());
  }
  const result = launch.performed;
  if (result.kind !== 'ready') return fail('swap.run-failed', launch.declared && 'message' in result ? `${name}: ${result.message}` : ('message' in result ? result.message : `restart ${result.kind}`) + rollback());
  if (result.readBack.kind === 'mismatch') {
    return fail(
      'swap.run-failed',
      `the new screen does not match the preset model (expected ${result.readBack.expected}, screen showed ${result.readBack.shown})`,
    );
  }
  logLine(dir, 'swap', describeCaller(judged.caller), `${name}: preset ${preset}; fresh conversation${copied}`, now);
  if (!owner) recordLeadChurn(dir, 'swap', describeCaller(judged.caller), name, now);
  if (json) writeJson(io, 'team.swap', { format: 1, dry_run: false, project: team.project, session: team.session, seat: name, preset, ...credit,
    status: 'swapped', action_summary: `swap: ${name} to ${preset}${copied}`, changes, fresh: true, pane: result.pane, notes });
  else io.stdout(`swapped: ${name} to ${preset} in ${result.pane} (fresh conversation)${copied}\n`);
  return 0; // exit: swap.preset-swapped
}
