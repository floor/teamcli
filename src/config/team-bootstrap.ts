// The temporary authority recorded by a local-fast init, tied to the initiating agent.
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { machineLocalFast, placedDevLead, resolveDevMode } from '../dev_mode.ts';
import { canonicalRecord } from '../file/canonical-record.ts';
import { canonicalLanding } from '../file/landing.ts';
import { absoluteTrustProblem } from '../file/paths.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { isSameOrInside, teamDevPathAllowed } from '../grant.ts';
import type { Io } from '../io.ts';
import { resolveLobby } from '../lobby/gate.ts';
import { launchAccountFor } from '../launchers/accounts.ts';
import { isShippedLauncher, supportsShippedPermission } from '../launchers/shipped.ts';
import { labOfModel } from '../policy/model-rule.ts';
import { profileFor } from '../profiles/index.ts';
import { getTeam, readTeams, teamIdOf, type TeamBootstrap } from '../registry/teams.ts';
import { readState } from '../state.ts';
import { parseYaml, toValue, type YamlValue } from '../yaml.ts';
import { git } from '../worktree/git.ts';
import { declarationModelId, seatDeclarationPolicyProblem } from './seat-limits.ts';
import { editedRecordText } from './team-record.ts';

function isMap(value: YamlValue | undefined): value is Record<string, YamlValue> {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function bootstrapProtectedHash(root: string, text: string): string | null {
  try {
    const raw = toValue(parseYaml(text));
    return isMap(raw) ? protectedHash(root, raw) : null;
  } catch {
    return null;
  }
}

function protectedHash(root: string, raw: Record<string, YamlValue>): string {
  const { seats: _seats, rules: _rules, ...protectedRecord } = raw;
  return createHash('sha256').update(canonicalRecord({ root, protectedRecord })).digest('hex');
}

type BootstrapInput = { home: string; root: string; team: TeamFile };

type BootstrapAdmission = {
  enrollment: TeamBootstrap;
  lead: NonNullable<ReturnType<typeof placedDevLead>>;
  fresh?: true;
};

function bootstrapAdmission(
  { home, root, team }: BootstrapInput,
  io: Io,
  operation: 'edit' | 'start',
): BootstrapAdmission | null {
  try {
    const held = getTeam(home, teamIdOf(root));
    if (!held?.bootstrap || held.bootstrap.complete || held.root !== root || held.entity !== team.entity
      || held.session !== team.session || held.project !== team.project || held.lifecycle === 'archived'
      || machineLocalFast(home)?.on !== true) return null;
    const standing = readState(join(root, '.agents')).sessions[team.session]?.seats[team.orchestrator];
    if (standing?.stage === 'ready' && standing.pane !== undefined) return null;
    const lead = placedDevLead(io, home, (prior, entity) => entity === team.entity
      && teamDevPathAllowed(home, entity, root, io.cwd, prior));
    if (lead === null) return null;
    // Editing the enrollment still belongs to the initiating lead. A different placed lead
    // may start only a defined team of its own entity, with the original protected record.
    if (lead.agent !== held.bootstrap.agent && (
      operation !== 'start' || team.entity === null || held.lifecycle !== 'defined'
    )) return null;
    return { enrollment: held.bootstrap, lead };
  } catch {
    return null;
  }
}

export function teamBootstrapOf(input: BootstrapInput, io: Io): TeamBootstrap | null {
  return bootstrapAdmission(input, io, 'edit')?.enrollment ?? null;
}

export function teamBootstrapLaunchOf(input: BootstrapInput, io: Io): BootstrapAdmission | null {
  return bootstrapAdmission(input, io, 'start');
}

const FRESH_KEYS = new Set([
  'format', 'project', 'entity', 'session', 'lobby', 'coordinator', 'orchestrator',
  'operator', 'workspace', 'seats', 'rules', 'trust', 'identity', 'visibility', 'limits',
]);

/** The first launch of a staged team file. The source lead is proven in its own session;
 *  the proposed record has no authority to name new grants, hooks, setup or trust. */
export function freshTeamBootstrapLaunchOf(
  { home, root, team, text, now }: BootstrapInput & { text: string; now: Date },
  io: Io,
): BootstrapAdmission | { why: string } | null {
  try {
    if (team.entity === null) return null;
    const records = Object.values(readTeams(home));
    if (records.some((record) => record.root === root || record.session === team.session || team.session in record.lobbies)) return null;
    if (Object.keys(readState(join(root, '.agents')).sessions).length > 0) return null;
    const dev = resolveDevMode('up', io, { home, root, team, now });
    const mode = dev.pinnedMachine ? machineLocalFast(home) : dev;
    if (mode?.on !== true) return null;
    const lead = placedDevLead(io, home, (prior, entity) => entity === team.entity
      && teamDevPathAllowed(home, entity, root, io.cwd, prior));
    if (lead === null) return null;
    const raw = toValue(parseYaml(text));
    if (!isMap(raw) || Object.keys(raw).some((key) => !FRESH_KEYS.has(key))) {
      return { why: 'a first launch by a peer lead requires a team file without additional owner settings' };
    }
    const lobby = resolveLobby(home, team);
    if (team.session !== team.project || (
      lobby !== resolveLobby(home) && lobby !== resolveLobby(home, { entity: team.entity })
    )) return { why: 'a first launch must use the team name as its session and an existing lobby policy' };
    if (team.workspace.mode !== 'shared' || (
      raw.workspace !== undefined && (!isMap(raw.workspace) || Object.keys(raw.workspace).some((key) => key !== 'mode'))
    )) return { why: 'a first launch by a peer lead requires shared workspace mode with no setup' };
    const declaredTrust = (folder: string): string => folder.startsWith('~/') ? resolve(home, folder.slice(2)) : resolve(root, folder);
    if (team.trust.length > 2 || team.trust.some((folder) => ![root, lobby].includes(declaredTrust(folder)))) {
      return { why: 'a first launch trusts only the team checkout and its lobby' };
    }
    const originalTrust = Array.isArray(raw.trust) ? raw.trust : [];
    const enrollment = { agent: lead.agent, protectedHash: protectedHash(root, { ...raw, trust: originalTrust }) };
    return { enrollment, lead, fresh: true };
  } catch {
    return null;
  }
}

// Validate the raw keys as well as the effective model, account and effort.
const SEAT_KEYS = new Set([
  'name', 'role', 'count', 'label', 'nickname', 'cli', 'vendor', 'model', 'version',
  'launcher', 'launch', 'account', 'effort', 'permission_mode', 'cwd', 'leads', 'parked', 'stopped',
  'display', 'model_from', 'delivery_order', 'mode', 'inbound',
]);
const PROVIDER_LABS: Readonly<Record<string, string>> = { moonshot: 'kimi', kimi: 'kimi', zai: 'glm', glm: 'glm', deepseek: 'deepseek' };

type RecordInput = BootstrapInput & { text: string; enrollment: TeamBootstrap; now: Date };
type RecordCheck = { ok: true; text: string } | { ok: false; why: string };

function liveLaunches(home: string, root: string, entity: string | null): Seat[] {
  if (entity === null) return [];
  return Object.values(readTeams(home)).flatMap((record) => {
    if (record.root === root || record.entity !== entity || record.lifecycle !== 'running'
      || record.id !== teamIdOf(record.root)) return [];
    const loaded = readTeamConfig(record.root, { home, source: 'registry', checkOnly: true });
    return loaded.ok && loaded.root === record.root && loaded.team.entity === entity
      && loaded.team.project === record.project && loaded.team.session === record.session ? loaded.team.seats : [];
  });
}

function sameLaunch(seat: Seat, other: Seat): boolean {
  return other.launcher === undefined && seat.launch === other.launch && seat.cli === other.cli
    && seat.vendor === other.vendor && seat.model === other.model && seat.version === other.version
    && seat.account === other.account;
}

function entityLaunch(seat: Seat, entity: string | null): boolean {
  if (entity === null || !/^[A-Za-z0-9._-]+$/.test(entity) || entity === '.' || entity === '..') return false;
  if (!/^[A-Za-z0-9._~/:= -]+$/.test(seat.launch)) return false;
  const prefix = `zsh ~/.config/team/${entity}/tools/`;
  const wrapper = `${prefix}as-account.sh `;
  if (!seat.launch.startsWith(wrapper)) return false;
  const command = seat.launch.slice(wrapper.length);
  const binary = profileFor(seat.cli)?.binary;
  if (binary !== undefined && (command === binary || command.startsWith(`${binary} `))) return true;
  const provider = PROVIDER_LABS[seat.vendor];
  if (seat.cli !== 'claude-code' || provider === undefined) return false;
  const script = `${prefix}claude-${provider}.sh`;
  return command === script || command.startsWith(`${script} `)
    || command === `zsh ${script}` || command.startsWith(`zsh ${script} `);
}

function worktreePaths(root: string, candidates: Set<string>): Set<string> {
  // A caller's Git environment must not make another repository supply this checkout's list.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const listed = git(root, ['worktree', 'list', '--porcelain', '-z'], env);
  if (listed.code !== 0) return new Set();
  const commonOf = (folder: string) => git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env);
  const main = commonOf(root);
  if (main.code !== 0 || !main.stdout.endsWith('\n')) return new Set();
  const proved = new Set<string>();
  for (const block of listed.stdout.split('\0\0')) {
    const [first, ...fields] = block.split('\0');
    if (!first?.startsWith('worktree ') || fields.some((word) => /^(?:bare|prunable)(?: |$)/.test(word))) continue;
    const path = first.slice('worktree '.length);
    if (!candidates.has(path)) continue;
    const top = git(path, ['rev-parse', '--show-toplevel'], env);
    if (top.code !== 0 || top.stdout !== `${path}\n`) continue;
    const common = commonOf(path);
    if (common.code === 0 && common.stdout === main.stdout) proved.add(path);
  }
  return proved;
}

export function checkBootstrapRecord(
  input: RecordInput,
  { checkSeats, previousTeam }: { checkSeats: boolean; previousTeam?: TeamFile },
): RecordCheck {
  const { home, root, team, text, enrollment, now } = input;
  const no = (why: string): RecordCheck => ({ ok: false, why });
  const raw = toValue(parseYaml(text));
  // Init writes exactly the lobby and checkout, in that order. Keep the existing hash over
  // those entries and everything else protected, including for already-enrolled skeletons.
  const originalTrust = isMap(raw)
    ? Array.isArray(raw.trust) ? raw.trust.slice(0, 2) : raw.trust === undefined ? [] : null
    : null;
  if (!isMap(raw) || originalTrust === null || protectedHash(root, { ...raw, trust: originalTrust }) !== enrollment.protectedHash) {
    return no('the change reaches outside the bootstrap seats and rules or the owner changed this record');
  }
  if (previousTeam !== undefined && team.trust.length > originalTrust.length) {
    // A seat edit may replace the paths from the previous seat list. A separate edit to trust
    // is still protected. A removed worktree can be dropped, so compare its recorded path here
    // and prove current Git membership for the new list below.
    const previousPaths = new Set(previousTeam.seats.flatMap((seat) => {
      if (seat.cwdDefaulted) return [];
      const cwd = canonicalLanding(resolve(root, seat.cwd));
      return cwd !== null && !isSameOrInside(root, cwd) ? [cwd] : [];
    }));
    if (canonicalRecord(raw.trust) !== canonicalRecord([...originalTrust, ...[...previousPaths].sort()])) {
      return no('the owner changed the trust list since this team was initialized');
    }
  }
  if (!checkSeats && team.trust.length === originalTrust.length) return { ok: true, text };
  const rows = raw.seats;
  if (!Array.isArray(rows) || rows.some((row) => !isMap(row) || Object.keys(row).some((key) => !SEAT_KEYS.has(key)))) {
    return no('bootstrap seats cannot add launch scripts or seat capabilities');
  }
  const projectId = getTeam(home, teamIdOf(root))?.projectId ?? null;
  let live: Seat[] | undefined;
  const outside = new Map<string, string>();
  for (const seat of team.seats) {
    const cwd = canonicalLanding(resolve(root, seat.cwd));
    if (cwd === null) return no(`${seat.name}: its start folder is unreadable or passes through a link`);
    if (!seat.cwdDefaulted && !isSameOrInside(root, cwd)) outside.set(seat.name, cwd);
    if (seat.mode !== undefined && seat.mode !== 'shared') return no(`${seat.name}: bootstrap requires the shared seat mode`);
    if (seat.launcher === undefined) {
      live ??= liveLaunches(home, root, team.entity);
      const matches = entityLaunch(seat, team.entity) ? live.filter((other) => sameLaunch(seat, other)) : [];
      if (matches.length === 0) {
        return no(`${seat.name}: its launch must match a live team record of this entity on this machine`);
      }
      if (!matches.some((other) => other.effort === seat.effort)) {
        const requested = matches[0]?.effort;
        return no(`${seat.name}: its effort must match the live launch${requested === undefined ? ' (which declares no effort)' : ` (${requested})`}`);
      }
      if (seat.inbound !== undefined && (seat.name !== team.orchestrator || seat.inbound !== 'accept')) {
        return no(`${seat.name}: bootstrap cannot add seat capabilities`);
      }
      const limit = seatDeclarationPolicyProblem({ home, root, team, seat, projectId, now });
      if (limit !== null) return no(`${seat.name}: ${limit}`);
      continue;
    }
    if (seat.inbound !== undefined || seat.modelFrom !== undefined) return no(`${seat.name}: bootstrap cannot add seat capabilities`);
    const launcherMatches = seat.launcher === seat.cli || (seat.launcher === 'grok-build' && seat.cli === 'grok');
    if (!launcherMatches || !isShippedLauncher(seat.launcher)) return no(`${seat.name}: choose its shipped launcher`);
    const profile = profileFor(seat.cli);
    if (seat.launch !== profile?.binary) return no(`${seat.name}: the launch field must name the launcher binary alone`);
    if (supportsShippedPermission(seat.launcher) && seat.permissionMode !== 'default') {
      return no(`${seat.name}: bootstrap requires permission_mode default`);
    }
    const providerRoute = seat.launcher === 'claude-code' && seat.vendor !== 'anthropic';
    const account = providerRoute ? launchAccountFor(home, team.entity, seat.account, seat.vendor) : null;
    const nativeVendor = labOfModel(seat.model) === seat.vendor;
    if (providerRoute ? account === null || PROVIDER_LABS[account.provider] !== PROVIDER_LABS[seat.vendor]
        || PROVIDER_LABS[seat.vendor] === undefined
      : !nativeVendor || seat.account !== undefined) {
      return no(`${seat.name}: use its native vendor account or an account declared for the entity's Claude Code provider route`);
    }
    if (declarationModelId(seat, team, home) === undefined) return no(`${seat.name}: its launcher does not resolve a model`);
    const effective = seat.effort === undefined && account?.effortDefault !== undefined
      ? { ...seat, effort: account.effortDefault } : seat;
    const accountModels = [account?.opusModel, account?.sonnetModel, account?.haikuModel, account?.fableModel, account?.subagentModel]
      .filter((model): model is string => model !== undefined);
    const limit = seatDeclarationPolicyProblem({ home, root, team, seat: effective, projectId, now, accountModels });
    if (limit !== null) return no(`${seat.name}: ${limit}`);
  }
  const candidates = new Set(outside.values());
  const proved = candidates.size === 0 ? new Set<string>() : worktreePaths(root, candidates);
  for (const [seat, cwd] of outside) {
    if (!proved.has(cwd) || absoluteTrustProblem(cwd, home, undefined, root) !== null) {
      return no(`${seat}: its start folder must be in ${root}, a Git worktree of that checkout, or the default seat folder`);
    }
  }
  const trust = [...originalTrust, ...[...candidates].sort()];
  if (canonicalRecord(raw.trust ?? []) === canonicalRecord(trust)) return { ok: true, text };
  if (previousTeam === undefined) return no('bootstrap trust must match the verified seat worktrees');
  return { ok: true, text: editedRecordText(text, ['trust'], trust, { ...raw, trust }).text };
}

export function bootstrapRecordProblem(input: RecordInput, options: { checkSeats: boolean }): string | null {
  const checked = checkBootstrapRecord(input, options);
  return checked.ok ? null : checked.why;
}
