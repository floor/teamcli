import { evictHerdrPaneProcessInfo, paneCwd, paneProcesses, paneRead, paneRun, type PaneProcesses } from '../herdr.ts';
import { processStartOf } from '../watch/process-adapter.ts';
import { bareShellEmptyPrompt, matchedAgentMarker } from './bare-shell.ts';
import { paneHoldsOnlyShell } from './identity.ts';

export type LaunchShell = { shell: number; born: number | null };

export type SeatLaunchLine = (
  session: string,
  pane: string,
  command: string,
  expected: LaunchShell | undefined,
  beforeSend: (shell: number, born: number) => string | null | void,
) => { sent: true } | { sent: false; why: string; retry: boolean };

/** Prove the empty prompt between two fresh readings of the same sole shell. Sending is one
 *  attempt: a retry has to run this proof again. */
export function sendSeatLaunchLine(input: {
  expected: LaunchShell | undefined;
  processes(): PaneProcesses | null;
  born(pid: number): number | null;
  frame(): string | null;
  cwd(): string | null;
  beforeSend(shell: number, born: number): string | null | void;
  send(): boolean;
}): ReturnType<SeatLaunchLine> {
  const no = (why: string, retry = true) => ({ sent: false as const, why, retry });
  const before = input.processes();
  if (before === null) return no('could not be read');
  if (!paneHoldsOnlyShell(before)) return no('has a process in front of it');
  const born = input.born(before.shell);
  if (born === null) return no("its birth could not be read");
  const expected = input.expected;
  if (expected !== undefined && (expected.shell !== before.shell || (expected.born !== null && expected.born !== born))) {
    return no('is not the shell the launch selected', false);
  }
  const frame = input.frame();
  if (frame === null) return no('its screen could not be read');
  const cwd = input.cwd();
  if (!bareShellEmptyPrompt(frame, undefined, cwd, undefined, before)) {
    const marker = matchedAgentMarker(frame, undefined, cwd);
    return no(marker !== null ? `shows an agent screen (matched ${marker}), not a shell prompt` : 'is not at a proven empty prompt');
  }
  const refused = input.beforeSend(before.shell, born);
  if (typeof refused === 'string') return no(refused, false);
  const after = input.processes();
  if (after === null || after.shell !== before.shell || !paneHoldsOnlyShell(after) || input.born(after.shell) !== born) {
    return no('changed while the prompt was read');
  }
  return input.send() ? { sent: true } : no('did not take the line', false);
}


/** A mutation or Linux birth proof must bypass any earlier command snapshot. */
export function liveLaunchProcesses(session: string, pane: string, fresh = false): PaneProcesses | null {
  const here = session === 'default' ? undefined : session;
  if (fresh) evictHerdrPaneProcessInfo(pane, here);
  return paneProcesses(pane, here);
}

/** Shared by every live command that can send a seat launch. */
export const liveSeatLaunchLine: SeatLaunchLine = (session, pane, command, expected, beforeSend) => {
  const here = session === 'default' ? undefined : session;
  return sendSeatLaunchLine({
    expected, beforeSend,
    processes: () => liveLaunchProcesses(session, pane, true),
    born: processStartOf,
    frame: () => paneRead(pane, 200, here),
    cwd: () => paneCwd(pane, here),
    send: () => paneRun(pane, command, here, true),
  });
};
