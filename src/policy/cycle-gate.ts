// Shared refusal builder, warning text, and team.log writer for `cycle=build` entry-point gates.
// Keeps every gated command aligned on exit code (1), JSON error id, plain refusal line, and audit log.
import type { Io } from '../io.ts';
import { logLine } from '../log.ts';
import { writeJsonError } from '../output/index.ts';

export const CYCLE_GATED_ROLES: ReadonlySet<string> = new Set(['reviewer', 'tester']);

export function isCycleGatedRole(role: string | null | undefined): boolean {
  return typeof role === 'string' && CYCLE_GATED_ROLES.has(role);
}

export type CycleBlockedId =
  | 'send.cycle-blocked'
  | 'wait.cycle-blocked'
  | 'next.cycle-blocked'
  | 'add.cycle-blocked'
  | 'gh.cycle-blocked';

export const CYCLE_OPEN_MILESTONE_CMD = 'team policy set team cycle milestone';

export function cycleBuildRefusalMessage(project: string): string {
  return `refused: team ${project} is in cycle=build (review and test runs are closed); only the owner or entity main orchestrator opens a milestone: ${CYCLE_OPEN_MILESTONE_CMD}`;
}

export function cycleBuildWarningMessage(project: string): string {
  return `warning: team ${project} is in cycle=build (review and test runs are closed); only the owner or entity main orchestrator opens a milestone: ${CYCLE_OPEN_MILESTONE_CMD}`;
}

export function cycleRefusalLogLine(command: string, target: string, caller: string): string {
  return `cycle: refused ${command} (${target}) for ${caller}: cycle=build`;
}

export function logCycleRefusal(
  dir: string | undefined,
  command: string,
  target: string,
  caller: string,
  now: Date = new Date(),
): void {
  if (dir === undefined) return;
  try {
    logLine(dir, command, caller, cycleRefusalLogLine(command, target, caller), now);
  } catch {
    // Logging is best-effort and must never mask or convert a cycle refusal.
  }
}

export function refuseCycleBuild(input: {
  io: Pick<Io, 'stdout' | 'stderr'>;
  json: boolean;
  command: string;
  id: CycleBlockedId;
  project: string;
  target: string;
  caller: string;
  dir?: string;
  now?: Date;
}): 1 {
  const message = cycleBuildRefusalMessage(input.project);
  logCycleRefusal(input.dir, input.command, input.target, input.caller, input.now);
  if (input.json) {
    writeJsonError(input.io, input.id, message, CYCLE_OPEN_MILESTONE_CMD);
  } else {
    input.io.stderr(`team ${input.command}: ${message}\n`);
  }
  return 1;
}
