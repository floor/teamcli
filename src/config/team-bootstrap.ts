// The temporary authority recorded by a local-fast init, tied to the initiating agent.
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { machineLocalFast, placedDevLead } from '../dev_mode.ts';
import { canonicalRecord } from '../file/canonical-record.ts';
import { canonicalLanding } from '../file/landing.ts';
import type { TeamFile } from '../file/types.ts';
import { isSameOrInside, teamDevPathAllowed } from '../grant.ts';
import type { Io } from '../io.ts';
import { launchAccountFor } from '../launchers/accounts.ts';
import { isShippedLauncher, supportsShippedPermission } from '../launchers/shipped.ts';
import { labOfModel } from '../policy/model-rule.ts';
import { profileFor } from '../profiles/index.ts';
import { getTeam, teamIdOf, type TeamBootstrap } from '../registry/teams.ts';
import { readState } from '../state.ts';
import { parseYaml, toValue, type YamlValue } from '../yaml.ts';
import { declarationModelId, seatDeclarationPolicyProblem } from './seat-limits.ts';

function isMap(value: YamlValue | undefined): value is Record<string, YamlValue> {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function bootstrapProtectedHash(root: string, text: string): string | null {
  try {
    const raw = toValue(parseYaml(text));
    if (!isMap(raw)) return null;
    const { seats: _seats, rules: _rules, ...protectedRecord } = raw;
    return createHash('sha256').update(canonicalRecord({ root, protectedRecord })).digest('hex');
  } catch {
    return null;
  }
}

type BootstrapInput = { home: string; root: string; team: TeamFile };

export function teamBootstrapOf({ home, root, team }: BootstrapInput, io: Io): TeamBootstrap | null {
  try {
    const held = getTeam(home, teamIdOf(root));
    if (!held?.bootstrap || held.bootstrap.complete || held.root !== root || held.entity !== team.entity
      || held.session !== team.session || held.project !== team.project || held.lifecycle === 'archived'
      || machineLocalFast(home)?.on !== true) return null;
    const standing = readState(join(root, '.agents')).sessions[team.session]?.seats[team.orchestrator];
    if (standing?.stage === 'ready' && standing.pane !== undefined) return null;
    const placed = placedDevLead(io, home, (prior, entity) => entity === team.entity
      && teamDevPathAllowed(home, entity, root, io.cwd, prior));
    return placed?.agent === held.bootstrap.agent ? held.bootstrap : null;
  } catch {
    return null;
  }
}

// An entire seats list can hide a new capability, so validate its raw keys as well as the
// effective model, account and effort. Only package launchers have inspectable launch words here.
const SEAT_KEYS = new Set([
  'name', 'role', 'count', 'label', 'nickname', 'cli', 'vendor', 'model', 'version',
  'launcher', 'launch', 'account', 'effort', 'permission_mode', 'cwd', 'leads', 'parked', 'stopped',
]);
const PROVIDER_LABS: Readonly<Record<string, string>> = { moonshot: 'kimi', kimi: 'kimi', zai: 'glm', glm: 'glm', deepseek: 'deepseek' };

export function bootstrapRecordProblem(
  input: BootstrapInput & { text: string; enrollment: TeamBootstrap; now: Date },
  { checkSeats }: { checkSeats: boolean },
): string | null {
  const { home, root, team, text, enrollment, now } = input;
  if (bootstrapProtectedHash(root, text) !== enrollment.protectedHash) {
    return 'the change reaches outside the bootstrap seats and rules or the owner changed this record';
  }
  if (!checkSeats) return null;
  const raw = toValue(parseYaml(text));
  const rows = isMap(raw) ? raw.seats : undefined;
  if (!Array.isArray(rows) || rows.some((row) => !isMap(row) || Object.keys(row).some((key) => !SEAT_KEYS.has(key)))) {
    return 'bootstrap seats use declared launchers and cannot add launch scripts or seat capabilities';
  }
  const projectId = getTeam(home, teamIdOf(root))?.projectId ?? null;
  for (const seat of team.seats) {
    const launcherMatches = seat.launcher === seat.cli || (seat.launcher === 'grok-build' && seat.cli === 'grok');
    if (!launcherMatches || !isShippedLauncher(seat.launcher)) return `${seat.name}: choose its shipped launcher`;
    const profile = profileFor(seat.cli);
    if (seat.launch !== profile?.binary) return `${seat.name}: the launch field must name the launcher binary alone`;
    if (supportsShippedPermission(seat.launcher) && seat.permissionMode !== 'default') {
      return `${seat.name}: bootstrap requires permission_mode default`;
    }
    const providerRoute = seat.launcher === 'claude-code' && seat.vendor !== 'anthropic';
    const account = providerRoute ? launchAccountFor(home, team.entity, seat.account, seat.vendor) : null;
    const nativeVendor = labOfModel(seat.model) === seat.vendor;
    if (providerRoute ? account === null || PROVIDER_LABS[account.provider] !== PROVIDER_LABS[seat.vendor]
        || PROVIDER_LABS[seat.vendor] === undefined
      : !nativeVendor || seat.account !== undefined) {
      return `${seat.name}: use its native vendor account or an account declared for the entity's Claude Code provider route`;
    }
    const cwd = canonicalLanding(resolve(root, seat.cwd));
    if (cwd === null || (!isSameOrInside(root, cwd) && !seat.cwdDefaulted)) {
      return `${seat.name}: its start folder must be in ${root} or use the default seat folder`;
    }
    if (declarationModelId(seat, team, home) === undefined) return `${seat.name}: its launcher does not resolve a model`;
    const effective = seat.effort === undefined && account?.effortDefault !== undefined
      ? { ...seat, effort: account.effortDefault } : seat;
    const accountModels = [account?.opusModel, account?.sonnetModel, account?.haikuModel, account?.fableModel, account?.subagentModel]
      .filter((model): model is string => model !== undefined);
    const limit = seatDeclarationPolicyProblem({ home, root, team, seat: effective, projectId, now, accountModels });
    if (limit !== null) return `${seat.name}: ${limit}`;
  }
  return null;
}
