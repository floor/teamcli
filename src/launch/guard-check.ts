// Whether a Claude Code seat's settings file runs the current command guard. The guard is the
// PreToolUse hook `cli-hook.ts` writes into the seat's own `--settings` file at launch; Claude Code
// reads that file when the CLI starts, so a seat keeps the hook it was launched with until it is
// relaunched. Two ways a running seat can be left without the current guard, both seen on
// 2026-11-28:
// - `runtime-copy`: the hook names a file inside a retained daemon runtime copy (a file written
//   before 0de01a7fa mapped such paths back to the installed program). The copy keeps the rules
//   it was built with, and a cleanup that removes the copy leaves the seat unguarded.
// - `no-guard`: the file carries no guard entry at all (a launch whose guard path could not be
//   named, `stableHookPath` null), or the script it names is gone.
// The repair is the same for both: relaunch the seat, and its new file names the installed guard.
// The reading names paths only; the command's other words (project, seat) are not reported.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { daemonRuntimeRoot } from '../daemon/paths.ts';
import { FAILED_SEAT_GUARD, seatProgramPath, SEAT_GUARD } from './seat-program.ts';

export type GuardProblem =
  | { kind: 'no-guard' }
  | { kind: 'unavailable-guard' }
  | { kind: 'missing-interpreter'; script: string }
  | { kind: 'missing-script'; script: string }
  | { kind: 'runtime-copy'; script: string };

/** The words of a shell command as `shellQuote` writes them: bare words and single-quoted ones. */
function words(command: string): string[] {
  const out: string[] = [];
  const pattern = /'((?:[^']|'\\'')*)'|(\S+)/g;
  for (const found of command.matchAll(pattern)) out.push(found[1] !== undefined ? found[1].replaceAll("'\\''", "'") : found[2]!);
  return out;
}

/** The guard script a settings file's PreToolUse hook runs, or null when it carries none. */
function guardProgramOf(settings: string, home?: string): { interpreter: string; script: string } | null {
  for (const command of hookCommands(settings, ['PreToolUse'])) {
    const argv = words(command);
    if (home !== undefined && argv[1] === seatProgramPath(home) && argv[2] === SEAT_GUARD) {
      return { interpreter: argv[0]!, script: argv[1] };
    }
    const script = argv.find((word) => /command-guard-hook\.(?:js|ts)$/.test(word));
    if (script !== undefined) return { interpreter: argv[0]!, script };
  }
  return null;
}

function hookCommands(settings: string, events: readonly string[]): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(settings);
  } catch {
    return [];
  }
  const config = (parsed as { hooks?: Record<string, unknown> } | null)?.hooks;
  const commands: string[] = [];
  for (const event of events) {
    const entries = config?.[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const hooks = (entry as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(hooks)) continue;
      for (const hook of hooks) {
        const command = (hook as { command?: unknown } | null)?.command;
        if (typeof command === 'string') commands.push(command);
      }
    }
  }
  return commands;
}

/** Only TeamCLI's generated presence and drop-read commands use these fixed argv shapes. */
export function missingTurnHookFiles(settingsPath: string, home: string): string[] {
  let settings: string;
  try { settings = readFileSync(settingsPath, 'utf8'); } catch { return []; }
  const found = new Set<string>();
  for (const command of hookCommands(settings, ['UserPromptSubmit', 'Stop', 'SessionStart', 'Notification'])) {
    const [interpreter, script, action, option] = words(command.startsWith('ctx=$(') ? command.slice(6) : command);
    if (script === undefined || (script !== seatProgramPath(home) && !/\/cli\.(?:js|ts)$/.test(script))) continue;
    if (action !== 'presence-hook' && !(action === 'drops' && option === '--read')) continue;
    for (const path of [interpreter, script]) if (path !== undefined && isAbsolute(path) && !existsSync(path)) found.add(path);
  }
  return [...found];
}

export function guardScriptOf(settings: string): string | null {
  return guardProgramOf(settings)?.script ?? null;
}

/** What is wrong with the guard a seat's settings file runs, or null when it runs a script outside
 *  the daemon's runtime copies that is there. An unreadable file reads `no-guard`. */
export function guardHookProblem(settingsPath: string, home: string, exists: (path: string) => boolean = existsSync): GuardProblem | null {
  let text: string;
  try {
    text = readFileSync(settingsPath, 'utf8');
  } catch {
    return { kind: 'no-guard' };
  }
  const program = guardProgramOf(text, home);
  if (program === null) return hookCommands(text, ['PreToolUse']).includes(FAILED_SEAT_GUARD)
    ? { kind: 'unavailable-guard' } : { kind: 'no-guard' };
  const runtime = resolve(daemonRuntimeRoot(home));
  const absolute = resolve(program.script);
  if (absolute === runtime || absolute.startsWith(`${runtime}${sep}`)) return { kind: 'runtime-copy', script: absolute };
  if (!exists(absolute)) return { kind: 'missing-script', script: absolute };
  if (isAbsolute(program.interpreter) && !exists(program.interpreter)) return { kind: 'missing-interpreter', script: program.interpreter };
  return null;
}

/** The sentence a check, the watch's report and a launch say for one seat. */
export function guardProblemWords(seat: string, problem: GuardProblem): string {
  const what = problem.kind === 'runtime-copy'
    ? `its command guard runs a retained daemon runtime copy (${problem.script}), not the installed build`
    : problem.kind === 'missing-script'
      ? `its command guard names a script that is gone (${problem.script})`
      : problem.kind === 'missing-interpreter'
        ? `its command guard names an interpreter that is gone (${problem.script})`
        : problem.kind === 'unavailable-guard'
          ? 'its stable command guard could not be installed'
          : 'its settings file carries no command guard';
  return `${seat}: ${what}; relaunch this seat (team restart ${seat})`;
}

/** The settings file TeamCLI wrote that a running seat was launched with: of `candidates` on disk
 *  (the machine folder's file, then the project's legacy one, for a seat launched before
 *  2026-11-12 moved them), the one its recorded launch line names, else the first there. A file
 *  only the seat's own line names (a wrapper's own settings) is never judged: TeamCLI did not
 *  write it. Null when no candidate is there. */
export function seatSettingsPath(launchLine: string | undefined, candidates: readonly (string | null)[], exists: (path: string) => boolean = existsSync): string | null {
  const there = candidates.filter((path): path is string => path !== null && exists(path));
  if (launchLine !== undefined) {
    const said = new Set(words(launchLine).flatMap((word) => (word.startsWith('--settings=') ? [word.slice('--settings='.length)] : [word])));
    const named = there.find((path) => said.has(path));
    if (named !== undefined) return named;
  }
  return there[0] ?? null;
}

/** Every running Claude Code seat of the team whose settings file does not run the current guard,
 *  with its sentence. `settingsOf` names the files TeamCLI may have written for a seat (the
 *  machine folder's, then the legacy project one). */
export function guardProblemsOf(input: {
  seats: readonly { name: string; cli: string; human?: boolean; stopped?: boolean }[];
  launchLineOf: (seat: string) => string | undefined;
  running: (seat: string) => boolean;
  settingsOf: (seat: string) => readonly (string | null)[];
  home: string;
  /** The recorded start (epoch ms) of the seat's CLI, when the launch record has one. */
  cliStartOf?: (seat: string) => number | undefined;
  /** A file's last change (epoch ms), or null. Absent: read from disk. */
  mtimeOf?: (path: string) => number | null;
}): Record<string, { problem: GuardProblem; words: string }> {
  const out: Record<string, { problem: GuardProblem; words: string }> = {};
  const mtimeOf = input.mtimeOf ?? ((path: string): number | null => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return null;
    }
  });
  for (const seat of input.seats) {
    if (seat.stopped === true || seat.human === true || seat.cli !== 'claude-code' || !input.running(seat.name)) continue;
    const candidates = input.settingsOf(seat.name);
    const line = input.launchLineOf(seat.name);
    const chosen = seatSettingsPath(line, candidates);
    if (chosen === null) continue;
    const there = candidates.filter((path): path is string => path !== null && existsSync(path));
    const named = line !== undefined && there.some((path) => words(line).includes(path) || words(line).includes(`--settings=${path}`));
    // Which file a running CLI read is proven by its line naming it, or by the file being the one
    // this build wrote for that very launch: changed within the launch window before the CLI's
    // recorded start. Otherwise every file TeamCLI wrote for the seat is a file it may run with —
    // the floor orchestrator, 2026-11-28: launched before the files moved on 2026-11-12, its
    // session restored by the host on 2026-11-28, with a current file written on 2026-11-14 that
    // its session never read and the old one still naming a runtime copy.
    const start = input.cliStartOf?.(seat.name);
    const at = mtimeOf(chosen);
    const wroteForThisLaunch = start !== undefined && at !== null && at <= start + LAUNCH_SLACK_MS && at >= start - LAUNCH_WINDOW_MS;
    const judged = named || wroteForThisLaunch || there.length <= 1 ? [chosen] : [chosen, ...there.filter((path) => path !== chosen)];
    for (const path of judged) {
      const problem = guardHookProblem(path, input.home);
      if (problem === null) continue;
      const words = path === chosen
        ? guardProblemWords(seat.name, problem)
        : guardProblemWords(seat.name, problem).replace(`${seat.name}: `, `${seat.name}: its session may run the older settings file ${path}, which TeamCLI wrote before 2026-11-12 and no record proves unused: `);
      out[seat.name] = { problem, words };
      break;
    }
  }
  return out;
}

/** How long before a CLI's recorded start the launch writes its settings file, at most, and how
 *  late the record's one-second start reading may fall after the write. */
const LAUNCH_WINDOW_MS = 10 * 60_000;
const LAUNCH_SLACK_MS = 2_000;
