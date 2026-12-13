import type { DownSources } from '../commands/down.ts';
import { stateOfPane } from '../commands/down.ts';
import type { DownSeat } from './plan.ts';
import { isBlockingDialogKind } from './stop-guard.ts';
import { seatProcessVerdict } from './identity.ts';
import { readState, type SeatState } from '../state.ts';
import { profileFor } from '../profiles/index.ts';

/** An unnamed pane is stoppable only on positive proof of this exact launch. The stop's own
 * per-signal guard still checks the process births, workspace, draft and working state. */
export function recordedUnnamedStop(dir: string, session: string, name: string, cli: string, sources: DownSources, expected: SeatState | undefined): DownSeat | null {
  if (expected?.pane === undefined || expected.workspace === undefined || expected.launched === undefined) return null;
  const records = readState(dir).sessions[session]?.seats ?? {};
  const held = records[name];
  if (held?.pane !== expected.pane || held.workspace !== expected.workspace || held.agent_session !== expected.agent_session
    || JSON.stringify(held.launched) !== JSON.stringify(expected.launched)) return null;
  if (Object.entries(records).some(([other, row]) => other !== name && row.pane === held.pane)) return null;
  const agents = sources.agents(session);
  if (agents === null) return null;
  const here = agents.filter((agent) => agent.pane === held.pane);
  if (here.length !== 1 || here[0]!.name !== null || here[0]!.workspace !== held.workspace) return null;
  const process = sources.processes?.(session, held.pane) ?? null;
  if (process === null || seatProcessVerdict(held.launched, process) !== 'same') return null;
  const cwd = sources.foregroundCwd?.(session, held.pane) ?? null;
  const shown = sources.screen(session, held.pane, cli, cwd);
  const blockingDialog = isBlockingDialogKind(shown.kind) && !(shown.kind === 'login' && shown.composer === 'unsent');
  const state = stateOfPane(here[0]!.status, shown, {
    cli, foreground: sources.foreground(session, held.pane), shellBack: sources.shellBack?.(session, held.pane) ?? null,
    processNames: profileFor(cli)?.processNames ?? [],
  });
  if (state !== 'free' && state !== 'exited' && !(state === 'blocked' && blockingDialog)) return null;
  return { name, cli, pane: held.pane, workspace: held.workspace, state, unnamed: true, proven: process, ...(blockingDialog ? { blockingDialog: true as const } : {}) };
}
