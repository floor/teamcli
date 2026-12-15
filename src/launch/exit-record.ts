// Exit evidence is fenced to one launch. It is an observation, never restart permission.
import { createHash, randomBytes } from 'node:crypto';
import { readStateShared, updateState, type SeatState } from '../state.ts';
import { stagePresenceRecord } from '../daemon/presence/spool.ts';
import { paneHoldsOnlyShell } from './identity.ts';
import type { PaneProcesses } from '../herdr.ts';
import { launchCliInstall, packageVersion, type CliInstall } from './cli-version.ts';

export type SeatExit = {
  episode: string; at: string; observed_at: string; source: 'launch' | 'process' | 'presence';
  pane: string; binding?: string; launch?: string; code: number | null; signal: string | null;
  last_screen: string[]; intentional: boolean; notified?: ('lead' | 'main')[];
  cli_at_launch: CliInstall | null; cli_at_exit: CliInstall | null;
  cli_at_observation?: CliInstall | null;
  same_minute?: { team: string; seat: string; at: string }[];
  same_minute_count?: number;
};
export function exitLaunchKey(record: SeatState): string {
  return createHash('sha256').update(JSON.stringify([record.pane, record.presence_binding, record.launched, record.agent_session])).digest('hex');
}
export function processProvesExit(record: SeatState, processes: PaneProcesses | null | undefined, born: (pid: number) => number | null): boolean {
  if (!processes || !record.pane || !paneHoldsOnlyShell(processes)) return false;
  if (!record.launched?.cli.length && record.stage !== 'ready') return false;
  // A launch has prepared its return hook but has not proved a new CLI yet. Its shell is
  // expected here; the old launch identity must not turn this startup gap into an exit.
  if (record.exit_watch?.before_cli === JSON.stringify(record.launched ?? null)) return false;
  if (record.pane_shell !== undefined && record.pane_shell_start !== undefined) {
    return processes.shell === record.pane_shell && born(processes.shell) === record.pane_shell_start;
  }
  return record.launched !== undefined && processes.shell === record.launched.shell;
}
export function seatExitOf(record: SeatState | undefined): SeatExit | null {
  const exit = record?.exit;
  if (!record || !exit || !/^exit_[a-f0-9]{24}$/.test(exit.episode) || !Number.isFinite(Date.parse(exit.at))
    || !Number.isFinite(Date.parse(exit.observed_at)) || !['launch', 'process', 'presence'].includes(exit.source)
    || !(exit.code === null || Number.isInteger(exit.code) && exit.code >= 0 && exit.code <= 255)
    || !(exit.signal === null || typeof exit.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(exit.signal))
    || typeof exit.intentional !== 'boolean'
    || exit.notified !== undefined && (!Array.isArray(exit.notified) || exit.notified.some(to => to !== 'lead' && to !== 'main'))
    || exit.pane !== record.pane || record.exit_watch === undefined && exit.binding !== record.presence_binding || !Array.isArray(exit.last_screen)
    || exit.last_screen.length > 20 || exit.last_screen.some(line => typeof line !== 'string' || line.length > 512)) return null;
  if (record.exit_watch !== undefined && exit.episode !== record.exit_watch.episode) return null;
  if (exit.launch !== undefined && exit.launch !== exitLaunchKey(record)) return null;
  return exit;
}
export function exitScreen(text: string | null | undefined): string[] {
  return (text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).slice(-20)
    .map(line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 512));
}
export function prepareExitWatch(dir: string, session: string, seat: string, pane: string, cli: string, command: string): { episode: string; binding?: string } {
  const episode = `exit_${randomBytes(12).toString('hex')}`;
  let binding: string | undefined;
  updateState(dir, state => {
    const record = state.sessions[session]?.seats[seat];
    if (!record || record.pane !== undefined && record.pane !== pane) throw new Error('the exit watcher cannot bind this launch');
    record.pane = pane;
    binding = record.presence_binding;
    record.exit_watch = { episode, before_cli: JSON.stringify(record.launched ?? null), cli_install: launchCliInstall(cli, command) };
    delete record.exit;
    delete record.exit_intent;
  });
  return { episode, ...(binding === undefined ? {} : { binding }) };
}
export function expectSeatExit(dir: string, session: string, seat: string): () => void {
  let token: string | undefined, previous: string | undefined;
  updateState(dir, state => {
    const record = state.sessions[session]?.seats[seat];
    if (record) { previous = record.exit_intent; token = record.exit_watch?.episode ?? exitLaunchKey(record); record.exit_intent = token; }
  });
  return () => { updateState(dir, state => {
    const record = state.sessions[session]?.seats[seat];
    if (record && record.exit_intent === token) {
      if (previous === undefined) delete record.exit_intent; else record.exit_intent = previous;
    }
  }); };
}
export function recordSeatExit(input: { dir: string; session: string; seat: string; record: SeatState; source: SeatExit['source']; at?: string; code?: number | null; signal?: string | null; screen?: string | null }): SeatExit | null {
  const now = new Date().toISOString(), key = exitLaunchKey(input.record);
  let result: SeatExit | null = null;
  let observed = false;
  updateState(input.dir, state => {
    const current = state.sessions[input.session]?.seats[input.seat];
    if (!current || exitLaunchKey(current) !== key || current.exit_watch?.episode !== input.record.exit_watch?.episode) return;
    const old = seatExitOf(current);
    observed = old === null;
    const installed = current.exit_watch?.cli_install;
    const atExit = installed ? packageVersion(current.cli ?? '', installed.binary)
      : current.cli && current.launch_line ? launchCliInstall(current.cli, current.launch_line) : null;
    const episode = current.exit_watch?.episode ?? `exit_${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
    result = old ?? { episode, at: input.at ?? now, observed_at: now, source: input.source, pane: current.pane!,
      ...(current.presence_binding ? { binding: current.presence_binding } : {}),
      // The launch token survives the subsequent ready/agent-session writes. Legacy seats
      // without that token are fenced by their recorded process identity instead.
      ...(current.exit_watch === undefined && current.launched ? { launch: key } : {}), code: input.code ?? null, signal: input.signal ?? null,
      last_screen: exitScreen(input.screen), intentional: current.exit_intent === episode || current.exit_intent === key,
      cli_at_launch: installed ?? null, cli_at_exit: input.source === 'launch' ? atExit : null, cli_at_observation: atExit };
    if (old && input.code !== undefined) result = { ...old, code: input.code, source: input.source,
      ...(input.source === 'launch' ? { cli_at_exit: atExit, cli_at_observation: atExit } : {}) };
    if (old && input.signal !== undefined) result = { ...result, signal: input.signal };
    if (old && input.screen && !old.last_screen.length) result = { ...result, last_screen: exitScreen(input.screen) };
    current.exit = result;
  }, { waitMs: input.source === 'launch' ? 5_000 : 0 });
  if (observed && input.source === 'process' && input.record.presence_binding) {
    stagePresenceRecord(input.dir, { session: input.session, seat: input.seat, binding: input.record.presence_binding,
      source: 'daemon-launch', event: 'session-end', ts: input.at ?? now, raw: 'recorded-shell-return' });
  }
  return result;
}
export function readSeatExit(dir: string, session: string, seat: string): SeatExit | null {
  try { return seatExitOf(readStateShared(dir).sessions[session]?.seats[seat]); } catch { return null; }
}
