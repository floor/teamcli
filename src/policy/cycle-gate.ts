// Shared refusal builder, warning text, and team.log writer for `cycle=build` entry-point gates.
// Keeps every gated command aligned on exit code (1), JSON error id, plain refusal line, and audit log.
import type { Io } from '../io.ts';
import { logLine } from '../log.ts';
import { plainLine } from '../launch/plain.ts';
import { writeJsonError } from '../output/index.ts';

export const CYCLE_GATED_ROLES: ReadonlySet<string> = new Set(['reviewer', 'tester']);

export function isCycleGatedRole(role: string | null | undefined): boolean {
  return typeof role === 'string' && CYCLE_GATED_ROLES.has(role);
}

export const SEND_WORK_KINDS = ['build', 'merge', 'review', 'test'] as const;
export type SendWorkKind = (typeof SEND_WORK_KINDS)[number];
export type SendWorkKindReading = { kind: SendWorkKind | null; seen: string; declared: boolean };

/** An explicit first body header, carried unchanged by file, brief and remote transports.
 * Message kinds (task/question/result) and the subject do not declare a work kind. */
export function readSendWorkKind(body: string): SendWorkKindReading {
  const lines = body.replace(/^\uFEFF/, '').split(/\r?\n/);
  const first = lines.findIndex(line => line.trim() !== '');
  const header = lines[first]?.trim() ?? '';
  if (!/^work-kind(?:\s*:|\s*$)/i.test(header)) return { kind: null, seen: 'unknown', declared: false };
  const text = /^work-kind:\s*(.*?)\s*$/i.exec(header)?.[1];
  const seen = plainLine(text ?? 'unreadable').slice(0, 64) || 'unreadable';
  // Duplicate declarations in the leading header block are ambiguous, even if they agree.
  for (const line of lines.slice(first + 1)) {
    if (line.trim() === '') break;
    if (/^\s*work-kind\s*:/i.test(line)) return { kind: null, seen: 'ambiguous', declared: true };
  }
  const kind = SEND_WORK_KINDS.find(kind => kind === text) ?? null;
  return { kind, seen, declared: true };
}

/** Unknown work to a reviewer/tester stays closed. An invalid explicit declaration is also
 * refused for other roles, so malformed metadata cannot hide a restricted work kind. */
export function cycleSendBlockedKind(role: string | null | undefined, body: string): string | null {
  const reading = readSendWorkKind(body);
  if (reading.kind === 'review' || reading.kind === 'test') return reading.kind;
  if (reading.kind === null && (reading.declared || isCycleGatedRole(role))) return reading.seen;
  return null;
}

export type CycleBlockedId =
  | 'send.cycle-blocked'
  | 'wait.cycle-blocked'
  | 'next.cycle-blocked'
  | 'add.cycle-blocked'
  | 'gh.cycle-blocked';

export const CYCLE_OPEN_MILESTONE_CMD = 'team policy set team cycle milestone';

export function cycleBuildRefusalMessage(project: string, workKind?: string): string {
  const kind = workKind === undefined ? '' : `work kind=${plainLine(workKind).slice(0, 64)}; `;
  return `refused: ${kind}team ${project} is in cycle=build (review and test runs are closed); only the owner or entity main orchestrator opens a milestone: ${CYCLE_OPEN_MILESTONE_CMD}`;
}

export function cycleBuildWarningMessage(project: string): string {
  return `warning: team ${project} is in cycle=build (review and test runs are closed); only the owner or entity main orchestrator opens a milestone: ${CYCLE_OPEN_MILESTONE_CMD}`;
}

export function cycleRefusalLogLine(command: string, target: string, caller: string, workKind?: string): string {
  return `cycle: refused ${command} (${target}) for ${caller}: cycle=build${workKind === undefined ? '' : `; work kind=${plainLine(workKind).slice(0, 64)}`}`;
}

export function logCycleRefusal(
  dir: string | undefined,
  command: string,
  target: string,
  caller: string,
  now: Date = new Date(),
  workKind?: string,
): void {
  if (dir === undefined) return;
  try {
    logLine(dir, command, caller, cycleRefusalLogLine(command, target, caller, workKind), now);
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
  workKind?: string;
}): 1 {
  const message = cycleBuildRefusalMessage(input.project, input.workKind);
  logCycleRefusal(input.dir, input.command, input.target, input.caller, input.now, input.workKind);
  if (input.json) {
    writeJsonError(input.io, input.id, message, CYCLE_OPEN_MILESTONE_CMD);
  } else {
    input.io.stderr(`team ${input.command}: ${message}\n`);
  }
  return 1;
}
