import { stripSgr } from '../ansi.ts';
import { basename } from 'node:path';
import { processNameMatches } from '../clis.ts';
import type { Seat } from '../file/types.ts';
import { agentList, evictHerdrAgentList, evictHerdrPaneProcessInfo, paneForeground, paneProcesses } from '../herdr.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';
import { queueNativeEffort } from '../launch/codex-live-effort.ts';
import { boxHoldsText } from '../launch/deliver.ts';
import { typedPaneProof, type TypedPaneSources } from '../launch/identity.ts';
import { acquireSeatLock, type SeatLock } from '../launch/seat-lock.ts';
import { readProcessParent } from '../process-parent-adapter.ts';
import { effortRank } from '../profiles/efforts.ts';
import { profileFor, type LiveEffort } from '../profiles/profile.ts';
import { herdrTypedWakeHost, type TypedWakeHost } from '../send/typed-wake.ts';
import { readState, type SeatState } from '../state.ts';
import { readScreen } from '../watch/screen.ts';

type Target = {
  dir: string; session: string; seat: Seat; effort: string;
  generation: string; home: string; source: 'file' | 'registry'; teamId?: string;
  anchor: string | null;
  current: () => boolean;
};
type TypedCapability = Extract<LiveEffort, { kind: 'typed' }>;
type Panel = { levels: string[]; selected: number };

function selectorLines(screen: string | null, capability: TypedCapability): string[] | null {
  const lines = stripSgr(screen ?? '').trimEnd().split('\n');
  if (lines.at(-1)?.trim() !== capability.panel) return null;
  return lines;
}

/** Use the selection indicator's position, never a previous model or a line from the transcript. */
function readPanel(screen: string | null, capability: TypedCapability): Panel | null {
  const lines = selectorLines(screen, capability);
  if (lines === null) return null;
  // The slider marker sits directly above the row of sorted effort names.
  const slider = lines.findLastIndex((line) => /^\s*─+▲─*/u.test(line));
  if (slider < 0 || !lines[slider - 1]?.includes('Faster') || !lines[slider - 1]?.includes('Smarter')) return null;
  const labels = [...(lines[slider + 1] ?? '').matchAll(/\b(low|medium|high|xhigh|max)\b/g)];
  const levels = labels.map((label) => label[0]);
  if (levels.length < 2 || levels.some((level, index) => index > 0 && effortRank(level) <= effortRank(levels[index - 1]!))) return null;
  const marker = lines[slider]!.indexOf('▲');
  const distances = labels.map((label) => Math.abs(marker - (label.index + (label[0].length - 1) / 2)));
  const closest = Math.min(...distances);
  return distances.filter((distance) => distance === closest).length !== 1 ? null : { levels, selected: distances.indexOf(closest) };
}

type TypedInput = {
  host: TypedWakeHost; pane: string; cli: string; effort: string; capability: TypedCapability; current: () => boolean;
  ownsPane?: () => boolean;
};

/** The shared typed adapter. A selector may be inspected between keys and cannot save a global
 *  default. The profile only names the safe, session-only selection key. */
export async function applyTypedEffort({ host, pane, cli, effort, capability, current, ownsPane = current }: TypedInput): Promise<string | null> {
  const key = host.key;
  if (key === undefined || !capability.panel.split(' · ').includes('Esc to cancel')) {
    return 'safe selector cancellation is unavailable, so the effort command was not entered';
  }
  const read = () => host.read(pane);
  const idle = (screen: string | null) => screen !== null && readScreen(cli, screen).kind === 'idle';
  const failed = async (reason: string): Promise<string> => {
    try {
      const screen = await read();
      if (idle(screen) && ownsPane()) return `${reason}. The composer is back at its empty prompt`;
      const lines = selectorLines(screen, capability);
      if (!lines?.some((line, index) => line.includes('Faster') && line.includes('Smarter')
        && /^\s*[─▲]+(?=\s|$)/u.test(lines[index + 1] ?? '')) || !ownsPane()) {
        return `${reason}. The selector could not be proved for cancellation, so no Escape was sent`;
      }
      if (await key(pane, 'escape')) {
        await host.wait(200);
        if (idle(await read()) && ownsPane()) return `${reason}. The selector was cancelled`;
      }
    } catch { /* An uncertain key or screen does not authorize another key. */ }
    return `${reason}. The selector's cancellation could not be confirmed`;
  };
  const before = await read();
  if (!idle(before)) return 'the pane is busy or its empty composer could not be proved';
  await host.wait(200);
  if (!idle(await read()) || !current()) return 'the idle composer or the running seat changed';
  if (!await host.type(pane, capability.command)) return 'the pane did not take the effort command';
  await host.wait(200);
  const holding = await read();
  if (holding === null || !boxHoldsText(cli, capability.command, holding) || !current()) return 'the effort command could not be read back before Enter';
  try {
    if (!await host.enter(pane)) return failed('the effort selector did not open');
    await host.wait(250);
    let panel = readPanel(await read(), capability);
    const wanted = panel?.levels.indexOf(effort) ?? -1;
    if (panel === null || wanted < 0) return failed('the session-only selector or requested level could not be read');
    while (panel.selected !== wanted) {
      const step: number = panel.selected < wanted ? 1 : -1;
      if (!current() || !await key(pane, step === 1 ? 'right' : 'left')) return failed('the seat or selector changed during the effort adjustment');
      await host.wait(200);
      const next = readPanel(await read(), capability);
      if (next === null || next.selected !== panel.selected + step || next.levels.join(',') !== panel.levels.join(',')) return failed('the selector did not move to the expected level');
      panel = next;
    }
    const confirm = readPanel(await read(), capability);
    if (confirm?.levels[confirm.selected] !== effort || confirm.levels.join(',') !== panel.levels.join(',') || !current()
      || !await key(pane, capability.sessionKey)) return failed('the session-only selection could not be proved');
    const replies = (screen: string | null) => stripSgr(screen ?? '').split('\n').flatMap((line) => {
      const level = capability.readback.exec(line)?.[1];
      return level === undefined ? [] : [level];
    });
    const oldReplies = replies(before);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await host.wait(200);
      const screen = await read();
      const seen = replies(screen);
      if (!current()) return failed('the seat changed before effort read-back');
      if (idle(screen) && seen.join(',') !== oldReplies.join(',') && seen.length > 0) {
        return seen.at(-1) === effort ? null : `the seat showed ${seen.at(-1)} effort`;
      }
    }
  } catch {
    return failed('the effort selector could not be read');
  }
  return failed('the effective effort could not be read back');
}

function stamp(state: SeatState): string {
  return JSON.stringify([state.pane, state.cli, state.cli_version, state.launched, state.agent_session, state.presence_binding]);
}

export function liveEffortAnchor(dir: string, session: string, seat: string): string | null {
  try {
    const state = readState(dir).sessions[session]?.seats[seat];
    return state === undefined ? null : stamp(state);
  } catch { return null; }
}

/** Commit admission is complete; runtime proof only limits the second, live step. */
export async function applyLiveEffort({ dir, session, seat, effort, generation, home, source, teamId, anchor, current }: Target): Promise<string | null> {
  const profile = profileFor(seat.cli);
  if (seat.human) return 'human panes cannot receive live effort commands';
  if (profile === null || profile.liveEffort.kind === 'none') return 'this profile needs a restart';
  let lock: SeatLock | undefined;
  try {
    lock = acquireSeatLock(dir, session, seat.name);
    if ('held' in lock) return 'another operation owns the seat';
    const load = () => readState(dir).sessions[session]?.seats[seat.name];
    const held = load();
    if (held?.pane === undefined || held.cli !== seat.cli || held.launched?.cli_start === undefined) return 'the running launch or its CLI identity is unproved';
    const pane = held.pane;
    if (anchor !== stamp(held)) return 'the running launch changed after the edit began';
    const ownsPane = () => {
      const live = load();
      if (live?.stage !== 'ready' || stamp(live) !== anchor) return false;
      evictHerdrAgentList(session);
      evictHerdrPaneProcessInfo(pane, session);
      const agents = agentList(session);
      const onPane = agents?.find((agent) => agent.pane === pane);
      if (onPane?.agent === null || onPane?.agent === undefined || onPane.name !== seat.name
        || !(onPane.agent === seat.cli || processNameMatches(onPane.agent, profile.processNames))) return false;
      const foreground = paneForeground(pane, session);
      if (!foreground?.some((name) => processNameMatches(basename(name), profile.processNames))) return false;
      const owner: TypedPaneSources = { agents: () => agents?.map((row) => ({ ...row, name: row.name ?? '' })) ?? null,
        processes: paneProcesses, processStart: processStartOf, processParent: readProcessParent };
      return typedPaneProof(live, seat.name, pane, session, owner).ok;
    };
    const prove = () => current() && ownsPane();
    if (!prove()) return 'the live pane and its CLI no longer prove this launch';
    const capability = profile.liveEffort;
    if (capability.kind === 'native') {
      return queueNativeEffort({ dir, session, seat: seat.name }, held, { effort, generation, home, source, ...(teamId === undefined ? {} : { teamId }) });
    }
    if (held.cli_version !== undefined && !capability.versions.includes(held.cli_version)) return 'this CLI version has no measured session-only effort selector';
    return await applyTypedEffort({ host: herdrTypedWakeHost(session), pane, cli: seat.cli, effort, capability, current: prove, ownsPane });
  } catch {
    return 'the running seat could not be proved or read back';
  } finally {
    if (lock !== undefined && 'release' in lock) lock.release();
  }
}
