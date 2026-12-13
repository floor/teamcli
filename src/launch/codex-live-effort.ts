import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAt } from '../config/team-record.ts';
import { readTeamText } from '../file/team-text.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { readProcessParent } from '../process-parent-adapter.ts';
import { effortRank } from '../profiles/efforts.ts';
import { sha256 } from '../registry/team-config-store.ts';
import { getTeam } from '../registry/teams.ts';
import { readState, readStateShared, updateState, type SeatState } from '../state.ts';
import { parseYaml, toValue } from '../yaml.ts';
import type { LaunchedIdentity } from './identity.ts';

export type CodexTurnRelay = { binding: string; pid: number; birth: number; threadsFile?: string };
export type CodexTurnAttachment = CodexTurnRelay & { pane: string; process: string; url: string };
export type NativeEffortRequest = {
  binding: string; thread: string; effort: string; generation: string; home: string;
  source: 'file' | 'registry'; teamId?: string; verified?: true;
};
export type CodexTurnSeat = { dir: string; session: string; seat: string };

export function relaySocket(url: string): string | null {
  return /^unix:\/\/\/[^:\s]+\.sock$/.test(url) ? url.slice('unix://'.length, -'.sock'.length) + '.rpcx' : null;
}

function launchProcess(identity: LaunchedIdentity | undefined): string | null {
  if (identity?.cli_start === undefined || identity.cli.length === 0 || identity.cli_start.length !== identity.cli.length) return null;
  return sha256(JSON.stringify([identity.shell, identity.cli, identity.cli_start]));
}

/** Written only for the process whose launch line actually used this incarnation's relay. */
export function turnAttachmentOf(seat: SeatState | undefined, pane: string, launched: LaunchedIdentity, url: string): CodexTurnAttachment | null {
  const endpoint = seat?.codex_endpoint;
  const relay = seat?.codex_turn_relay;
  const socket = endpoint ? relaySocket(endpoint.url) : null;
  const process = launchProcess(launched);
  if (socket === null || url !== `unix://${socket}` || !relay || relay.binding !== seat?.presence_binding
    || endpoint?.binding !== relay.binding || process === null) return null;
  return { binding: relay.binding, pid: relay.pid, birth: relay.birth, pane, process, url };
}

export function turnAttachmentMatches(seat: SeatState | undefined): boolean {
  const proof = seat?.codex_turn_attachment;
  const relay = seat?.codex_turn_relay;
  const endpoint = seat?.codex_endpoint;
  const socket = endpoint ? relaySocket(endpoint.url) : null;
  const process = launchProcess(seat?.launched);
  return proof !== undefined && proof !== null && relay !== undefined && relay !== null
    && proof.binding === seat?.presence_binding && proof.binding === relay.binding && proof.binding === endpoint?.binding
    && proof.pid === relay.pid && proof.birth === relay.birth
    && seat?.pane !== undefined && proof.pane === seat.pane
    && process !== null && proof.process === process && socket !== null && proof.url === `unix://${socket}`;
}

function privateSocket(path: string): boolean {
  try { const at = lstatSync(path); return at.isSocket() && at.uid === process.getuid?.() && (at.mode & 0o077) === 0; }
  catch { return false; }
}

function sameNativeRequest(current: NativeEffortRequest | undefined, wanted: NativeEffortRequest): boolean {
  return current?.binding === wanted.binding && current.thread === wanted.thread && current.effort === wanted.effort
    && current.generation === wanted.generation && current.home === wanted.home && current.source === wanted.source && current.teamId === wanted.teamId;
}

export function activeNativeEffort(target: CodexTurnSeat, binding: string): NativeEffortRequest | null {
  try {
    const state = readStateShared(target.dir).sessions[target.session]?.seats[target.seat];
    const wanted = state?.codex_live_effort;
    if (wanted === undefined || state?.stage !== 'ready' || state.cli !== 'codex' || state.presence_binding !== binding || !turnAttachmentMatches(state)
      || state.agent_session !== wanted.thread || wanted.binding !== binding || effortRank(wanted.effort) < 0) return null;
    if (wanted.teamId !== undefined) {
      const team = getTeam(wanted.home, wanted.teamId);
      if (team?.session !== target.session || team.root !== dirname(target.dir)) return null;
    }
    const text = readTeamText(join(target.dir, 'team.yaml'), { home: wanted.home, source: wanted.source });
    if (sha256(text) !== wanted.generation) return null;
    const record = toValue(parseYaml(text));
    const setting = (field: string) => {
      const value = getAt(record, ['seats', target.seat, field]);
      return value.found ? value.value : undefined;
    };
    return setting('cli') === 'codex' && setting('effort') === wanted.effort && setting('human') !== true ? wanted : null;
  } catch { return null; }
}

/** Forward every RPC as received apart from `turn/start` on the one launch's bound thread. */
export function withNativeEffort(frame: string, wanted: NativeEffortRequest | null): { frame: string; id: string | number | null } {
  if (wanted === null) return { frame, id: null };
  try {
    const request = JSON.parse(frame);
    if (request?.method !== 'turn/start' || request.params?.threadId !== wanted.thread
      || (typeof request.id !== 'string' && typeof request.id !== 'number')) return { frame, id: null };
    return { frame: JSON.stringify({ ...request, params: { ...request.params, effort: wanted.effort } }), id: request.id };
  } catch { return { frame, id: null }; }
}

export function confirmNativeEffort(target: CodexTurnSeat, wanted: NativeEffortRequest): void {
  if (!sameNativeRequest(activeNativeEffort(target, wanted.binding) ?? undefined, wanted)) return;
  updateState(target.dir, (state) => {
    const seat = state.sessions[target.session]?.seats[target.seat];
    if (seat?.presence_binding !== wanted.binding || !turnAttachmentMatches(seat) || !sameNativeRequest(seat.codex_live_effort, wanted)) return false;
    seat.codex_live_effort = { ...wanted, verified: true };
    return true;
  }, { writeWhen: (wrote) => wrote });
}

export function queueNativeEffort(target: CodexTurnSeat, seat: SeatState, wanted: Omit<NativeEffortRequest, 'binding' | 'thread'>): string | null {
  const { presence_binding: binding, agent_session: thread, codex_endpoint: endpoint, codex_turn_relay: relay } = seat;
  const socket = endpoint === undefined ? null : relaySocket(endpoint.url);
  if (!binding || !thread || endpoint?.binding !== binding || relay?.binding !== binding || socket === null
    || !turnAttachmentMatches(seat) || !privateSocket(socket) || readProcessParent(relay.pid)?.birth !== relay.birth) {
    return 'this Codex launch has no proven per-turn attachment; restart to enable it';
  }
  const request = { ...wanted, binding, thread };
  if (sameNativeRequest(seat.codex_live_effort, request) && seat.codex_live_effort?.verified === true) return null;
  const put = updateState(target.dir, (state) => {
    const live = state.sessions[target.session]?.seats[target.seat];
    if (!turnAttachmentMatches(live) || live?.pane !== seat.pane || live?.agent_session !== thread || live?.presence_binding !== binding
      || live.codex_turn_relay?.pid !== relay.pid || live.codex_turn_relay.birth !== relay.birth) return false;
    if (sameNativeRequest(live.codex_live_effort, request)) return false;
    live.codex_live_effort = request;
    return true;
  }, { writeWhen: (wrote) => wrote });
  return put || sameNativeRequest(activeNativeEffort(target, binding) ?? undefined, request)
    ? 'the managed app server will apply and read back the effort on the next turn' : 'the launch changed before the request was queued';
}

/** The app-server stays the owned control endpoint. Its TUI attaches through this separate,
 *  equally private socket so it can add a per-turn override and, when `threadsFile` is given,
 *  enforce per-seat thread isolation without replacing the conversation. */
export async function startCodexTurnRelay(
  target: CodexTurnSeat,
  url: string,
  options?: { threadsFile?: string },
): Promise<string | null> {
  const socket = relaySocket(url);
  if ((process.platform !== 'linux' && process.platform !== 'darwin') || process.versions.bun === undefined || socket === null) return null;
  const before = readState(target.dir).sessions[target.session]?.seats[target.seat];
  const binding = before?.presence_binding;
  if (!binding || before.codex_endpoint?.url !== url || before.codex_endpoint.binding !== binding) return null;
  const already = before.codex_turn_relay;
  if (already?.binding === binding && already.threadsFile === options?.threadsFile
    && readProcessParent(already.pid)?.birth === already.birth && privateSocket(socket)) return `unix://${socket}`;
  const module = import.meta.url.endsWith('.ts') ? './codex-turn-relay-main.ts' : './codex-turn-relay-main.js';
  const relayArgs = [fileURLToPath(new URL(module, import.meta.url)), target.dir, target.session, target.seat, binding];
  if (options?.threadsFile !== undefined) relayArgs.push(options.threadsFile);
  hostedCommit('node:child_process.spawn');
  const child = spawn(process.execPath, relayArgs, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise<void>((done) => setTimeout(done, 50));
    const ready = readState(target.dir).sessions[target.session]?.seats[target.seat]?.codex_turn_relay;
    if (ready?.pid === child.pid && ready?.binding === binding && ready.threadsFile === options?.threadsFile && privateSocket(socket)) return `unix://${socket}`;
    if (child.exitCode !== null) return null;
  }
  hostedCommit('process.kill');
  child.kill('SIGTERM');
  return null;
}
