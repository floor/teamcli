// The PreToolUse hook a claude-code seat's settings file runs (`command-guard.ts` writes the
// command line): read the tool call on stdin, deny the command classes the guard knows, and
// raise `security.refused` for the refusal. Never asks, and never blocks a command it cannot
// read: an unreadable payload is left to the CLI, exactly as if this hook were not installed.
//
// The event names the rule and the seat, never the command line. It is best effort: the deny
// reaches the model whether or not the event log can be written.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { raiseRefusalEvent } from '../bus/refusals.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { loadAndResolvePolicyChain } from '../policy/sources.ts';
import {
  ACTIONS_COMMANDS_DEFAULT,
  LEAD_GITHUB_WRITES_DEFAULT,
  type ActionsCommand,
  type LeadGithubWrite,
} from '../policy/types.ts';
import { lineRunsGh, refusedByGrokPushGuard, refusedByGuard, type LeadGithubWriteContext } from './command-guard.ts';
import { plainLine } from './plain.ts';

/** The one decision this hook can make about a tool call. */
export type GuardDecision =
  | { decision: 'deny'; rule: string; reason: string }
  | { decision: 'allow' };

/**
 * The decision for one parsed hook payload. Only a Bash call with a string command is read;
 * any other shape is allowed, so a CLI that changes its payload never freezes a seat.
 */
export function guardDecision(
  input: unknown,
  actions?: readonly ActionsCommand[],
  leadWrites?: LeadGithubWriteContext | null,
): GuardDecision {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { decision: 'allow' };
  const record = input as { tool_name?: unknown; tool_input?: unknown };
  if (record.tool_name !== 'Bash') return { decision: 'allow' };
  const tool = record.tool_input;
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return { decision: 'allow' };
  const command = (tool as { command?: unknown }).command;
  if (typeof command !== 'string' || command === '') return { decision: 'allow' };
  const match = actions === undefined
    ? refusedByGuard(command, ACTIONS_COMMANDS_DEFAULT, leadWrites)
    : refusedByGuard(command, actions, leadWrites);
  return match === null ? { decision: 'allow' } : { decision: 'deny', rule: match.rule, reason: match.guidance };
}

type GuardPolicies =
  | { ok: true; actions: readonly ActionsCommand[]; leadWrites: readonly LeadGithubWrite[] }
  | { ok: false; why: string };

/** Keep a failed policy read distinct from a resolved policy with an empty allowlist. */
function resolveGuardPolicies(context: RefusalContext | null): GuardPolicies {
  if (context === null) return { ok: false, why: 'the hook context is missing or invalid' };
  try {
    const chain = loadAndResolvePolicyChain({ home: context.home, teamRoot: context.root });
    if (!chain.ok) return { ok: false, why: chain.refusals[0]?.message ?? 'the policy chain failed validation' };
    const actionsValue = chain.policies['actions-commands']?.value;
    const leadValue = chain.policies['lead-github-writes']?.value;
    return {
      ok: true,
      actions: Array.isArray(actionsValue) ? actionsValue as readonly ActionsCommand[] : ACTIONS_COMMANDS_DEFAULT,
      leadWrites: Array.isArray(leadValue) ? leadValue as readonly LeadGithubWrite[] : LEAD_GITHUB_WRITES_DEFAULT,
    };
  } catch {
    return { ok: false, why: 'the policy reader failed' };
  }
}

const GITHUB_ORIGIN_REPO = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;

/** Strictly parses a `github.com` remote URL into lowercase `owner/repo`, or null. */
function parseGithubOrigin(text: string): string | null {
  const value = text.trim().replace(/\/+$/, '');
  const found = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+)\/([^/\s]+)$/i.exec(value);
  if (!found) return null;
  const repo = found[2]!.replace(/\.git$/i, '');
  const normalized = `${found[1]}/${repo}`.toLowerCase();
  return GITHUB_ORIGIN_REPO.test(normalized) ? normalized : null;
}

function githubOriginRepoOf(folder: string): string | null {
  const run = spawnSync('git', ['-C', folder, 'remote', 'get-url', 'origin'], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (run.status !== 0 || typeof run.stdout !== 'string') return null;
  return parseGithubOrigin(run.stdout);
}

function hookCwd(input: unknown): string | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const cwd = (input as { cwd?: unknown }).cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : null;
}

function placeholderAllowedFor(cwd: string, root: string, ownRepo: string): boolean {
  try {
    const realCwd = realpathSync(cwd);
    const realRoot = realpathSync(root);
    if (realCwd !== realRoot && !realCwd.startsWith(`${realRoot}${sep}`)) return false;
    return realCwd === realRoot || githubOriginRepoOf(realCwd) === ownRepo;
  } catch {
    return false;
  }
}

/** Resolves lead status from the team file and own repo from the root checkout's `origin` remote.
 *  Fails closed (returns null) if the seat is not the lead or either source is unreadable. */
function resolveLeadGithubWriteContext(
  context: RefusalContext | null,
  writes: readonly LeadGithubWrite[],
  cwd: string | null,
): LeadGithubWriteContext | null {
  if (context === null || writes.length === 0) return null;
  try {
    const loaded = readTeamConfig(context.root, { home: context.home });
    if (!loaded.ok || loaded.team.orchestrator !== context.seat) return null;
    const ownRepo = githubOriginRepoOf(context.root);
    if (ownRepo === null) return null;
    return {
      ownRepo,
      writes,
      placeholderAllowed: placeholderAllowedFor(cwd ?? process.cwd(), context.root, ownRepo),
    };
  } catch {
    return null;
  }
}

function decideActions(input: unknown, policy: GuardPolicies, context: RefusalContext | null): GuardDecision {
  if (policy.ok) {
    const base = guardDecision(input, policy.actions);
    if (base.decision === 'deny' && base.rule === 'github-api-write' && policy.leadWrites.length > 0) {
      const leadCtx = resolveLeadGithubWriteContext(context, policy.leadWrites, hookCwd(input));
      if (leadCtx !== null) return guardDecision(input, policy.actions, leadCtx);
    }
    return base;
  }
  const decision = guardDecision(input, []);
  if (decision.decision === 'deny' && (decision.rule === 'github-actions' || decision.rule === 'github-api-write')) {
    const allowedByDefaultActions = guardDecision(input).decision === 'allow';
    const allowedByDefaultLead = !allowedByDefaultActions
      && guardDecision(
        input,
        ACTIONS_COMMANDS_DEFAULT,
        resolveLeadGithubWriteContext(context, LEAD_GITHUB_WRITES_DEFAULT, hookCwd(input)),
      ).decision === 'allow';
    if (allowedByDefaultActions || allowedByDefaultLead) {
      return { ...decision, reason: `refused in team seats: policy could not be resolved: ${plainLine(policy.why)}` };
    }
  }
  return decision;
}

function bashCommand(input: unknown): string | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as { tool_input?: unknown; toolInput?: unknown };
  const tool = record.tool_input ?? record.toolInput;
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return null;
  const command = (tool as { command?: unknown }).command;
  return typeof command === 'string' ? command : null;
}

/** The JSON the CLI reads for a deny: the documented PreToolUse object, nothing else. */
export function guardDenyOutput(reason: string): string {
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })}\n`;
}

type RefusalContext = { project: string; root: string; home: string; session: string; seat: string };

const CONTEXT_FLAGS = ['--project', '--root', '--home', '--session', '--seat'] as const;

/** The context baked into the hook command line, or null when a flag is missing or empty. */
export function guardContext(argv: readonly string[]): RefusalContext | null {
  const values = new Map<string, string>();
  for (let at = 0; at < argv.length; at += 2) {
    const flag = argv[at];
    const value = argv[at + 1];
    if (flag === undefined || value === undefined || value === '') return null;
    if (!(CONTEXT_FLAGS as readonly string[]).includes(flag)) return null;
    values.set(flag, value);
  }
  const take = (flag: (typeof CONTEXT_FLAGS)[number]): string | null => values.get(flag) ?? null;
  const project = take('--project');
  const root = take('--root');
  const home = take('--home');
  const session = take('--session');
  const seat = take('--seat');
  if (project === null || root === null || home === null || session === null || seat === null) return null;
  return { project, root, home, session, seat };
}

/** Raises the refusal for one deny: the class as the rule, the seat as the object. */
export function raiseGuardRefusal(context: RefusalContext, rule: string): void {
  raiseRefusalEvent({
    project: context.project,
    root: context.root,
    home: context.home,
    session: context.session,
    kind: 'security.refused',
    rule,
    object: { seat: context.seat },
  });
}

function main(argv: readonly string[]): void {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return;
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  const command = bashCommand(input);
  if (argv.includes('--grok-push-guard')) {
    const record = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? input as { tool_name?: unknown; toolName?: unknown }
      : null;
    const toolName = record?.tool_name ?? record?.toolName;
    if ((toolName !== 'Bash' && toolName !== 'run_terminal_command') || command === null || command === '') return;
    const match = refusedByGrokPushGuard(command);
    if (match === null) return;
    process.stdout.write(guardDenyOutput(match.guidance));
    const refusal = guardContext(argv.filter((arg) => arg !== '--grok-push-guard'));
    if (refusal !== null) raiseGuardRefusal(refusal, match.rule);
    return;
  }
  const gh = command !== null && lineRunsGh(command);
  const context = gh ? guardContext(argv) : null;
  const decision = !gh
    ? guardDecision(input)
    : decideActions(input, resolveGuardPolicies(context), context);
  if (decision.decision !== 'deny') return;
  process.stdout.write(guardDenyOutput(decision.reason));
  const refusal = context ?? guardContext(argv);
  if (refusal !== null) raiseGuardRefusal(refusal, decision.rule);
}

const entry = fileURLToPath(import.meta.url);
const runAsScript = (import.meta as { main?: boolean }).main === true
  || (process.argv[1] !== undefined && process.argv[1] === entry);
if (runAsScript) main(process.argv.slice(2));
