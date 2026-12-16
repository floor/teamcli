import { recordedUnnamedStop } from '../launch/recorded-stop.ts';
// A scoped stop reuses the process/endpoint/workspace executor, but never edits the roster or
// stops shared session services. The same signed self queue runs it after its caller returns.
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { writeStateFile } from '../file-write.ts';
import { captureDraft } from '../send/deliver.ts';
import type { Args } from '../args.ts';
import type { Io } from '../io.ts';
import { callerVerdict, describeCaller, fileOwnerRefusal, judgeCallerIn, standingOf, walkCaller, isOwner, sessionOwnerRefusal } from '../caller.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import { entityCoordinatorForTeam, projectGrandOrchestratorForTeam } from '../entity-coordinator.ts';
import { entityLifecyclePolicyOf } from '../policy/lifecycle.ts';
import { gateVerdict } from '../permissions/who.ts';
import { approvalStanding } from '../store/store.ts';
import { notInForce } from '../approve/approval.ts';
import { readState, updateState, emptySession } from '../state.ts';
import { acquireRunLock, runLockText } from '../launch/run-lock.ts';
import { writeSelfRestartRequest } from '../launch/self-restart.ts';
import { registerEnd } from '../registry/sync.ts';
import { resetCliHookState } from '../launch/cli-hook.ts';
import { forgetLaunchedPane } from '../file/launched-file.ts';
import { refuse, writeJson } from '../output/index.ts';
import { profileFor } from '../profiles/index.ts';
import { boxHoldsOwnExit, isBlockingDialogKind, restingStatus } from '../launch/stop-guard.ts';
import { stopRunning } from './remove.ts';
import { readStateOfPane, WAIT_SECONDS, type DownSources } from './down.ts';
import type { SelfRequest } from './restart.ts';

export async function runDownSeat(name: string, args: Args, io: Io, sources: DownSources, internal: { selfRequest?: SelfRequest }): Promise<number> {
  const json = args.flags.has('json'); const dry = args.flags.has('dry-run');
  const fail = (id: string, message: string, code = 1, repair: string | null = null): number => { refuse(io, json, 'down', { id, message, repair }); return code; };
  const fileProblem = fileOwnerRefusal(io, args.values.file);
  if (fileProblem !== undefined) return fail('down.file-owner', fileProblem);
  if (args.values.session !== undefined && !isOwner(walkCaller(io))) return fail('down.session-owner', sessionOwnerRefusal(walkCaller(io)));
  const home = sources.home ?? homedir();
  const loaded = sources.boundConfig ?? readTeamConfig(io.cwd, { home, ...(args.values.file === undefined ? {} : { file: args.values.file }) });
  if (!loaded.ok) return fail('down.file', loaded.errors.map((error) => error.message).join('; '), 2);
  const { team, root } = loaded; const dir = dirname(loaded.path);
  const seat = team.seats.find((row) => row.name === name);
  if (seat === undefined) return fail('down.seat', `${name}: no declared seat; nothing was stopped`);
  if (seat.human) return fail('down.human', `${name}: a person's pane is theirs to close`);
  const policy = entityLifecyclePolicyOf(home, root, sources.now(), team);
  const coordinator = policy.coordinatorLeadManagement === 'on' && (entityCoordinatorForTeam(io, { home, root, entity: team.entity }) !== null || projectGrandOrchestratorForTeam(io, { home, root, entity: team.entity }) !== null);
  const judged = judgeCallerIn(io, dir, team, (caller, at) => gateVerdict(caller, team, root, home, 'down', at, sources.now));
  const caller = judged.caller; const session = args.values.session ?? (coordinator ? team.session : judged.session);
  const original = readState(dir).sessions[session]?.seats[name];
  const ownPane = caller.kind === 'seat' && original?.pane === caller.pane && (caller.session === undefined || caller.session === session);
  const queued = internal.selfRequest;
  if (queued !== undefined && policy.seatSelfRestart !== 'on') return fail('down.self-policy', 'seat-self-restart policy is off; the queued stop is refused');
  if (args.flags.has('self')) {
    if (args.flags.has('abandon') || args.flags.has('wait') || args.flags.has('dry-run') || args.values.file !== undefined || args.values.session !== undefined || args.values.team !== undefined) return fail('down.invocation', '--self takes only the own seat name and optional --json', 2);
    if (policy.seatSelfRestart !== 'on') return fail('down.self-policy', 'seat-self-restart policy is off; no self-stop was queued');
    if (!ownPane || callerVerdict(caller, name, standingOf(dir, session, caller)).kind !== 'ok') return fail('down.self-caller', '--self stops only this seat from its recorded pane');
    if (original?.pane === undefined || original.launched === undefined) return fail('down.self-unrecorded', `${name}: no recorded launch to stop`);
    writeSelfRestartRequest({ home, dir, session, seat: name, pane: original.pane, launched: original.launched, conversation: original.agent_session ?? '', now: sources.now(), action: 'stop' });
    const summary = `${name}: stop queued; the daemon stops it once its turn ends and its input line is empty`;
    if (json) writeJson(io, 'team.down', { format: 1, dry_run: false, status: 'queued', action_summary: summary, project: team.project, session, seats: [name], notes: [] });
    else io.stdout(`${summary}\n`);
    return 0;
  }
  if (ownPane && queued === undefined) return fail('down.self', `${name}: use team down ${name} --self from the seat's own pane`);
  const owner = caller.kind === 'owner';
  const admitted = gateVerdict(caller, team, root, home, 'down', standingOf(dir, session, caller), sources.now).kind === 'ok';
  if (queued === undefined && !owner && !coordinator && !admitted) return fail('down.caller', 'only the owner, the team lead or its coordinator stops a seat');
  if (queued === undefined && isLeadSeat(team, name) && !owner && !(coordinator && policy.leadOrchestratorEdit === 'owner-or-coordinator')) return fail('down.lead', 'only the owner or its admitted coordinator stops the lead; a lead uses --self');
  const abandon = args.flags.has('abandon');
  if (abandon && (!owner || queued !== undefined)) return fail('down.abandon', 'only the owner abandons a seat');
  const standing = sources.standing?.(root) ?? approvalStanding(root, home);
  if (standing.kind !== 'verified' && standing.kind !== 'none') return fail('down.refused', notInForce(standing));
  const summary = `${name}: ${dry ? 'would stop' : 'stopped'}; the team session stays running`;
  const output = (status: 'dry-run' | 'stopped') => {
    if (json) writeJson(io, 'team.down', { format: 1, dry_run: dry, status, action_summary: summary, project: team.project, session, seats: [name], notes: [] });
    else io.stdout(`${summary}\n`);
  };
  // One read-only eligibility decision for the preview and the locked live run. None of the
  // draft saves, stopping marks, signals or registry writes belongs in this check.
  const inspect = async (held: typeof original) => {
    const no = (message: string, id = queued === undefined ? 'down.held' : 'down.deferred', repair: string | null = null) => ({ ok: false as const, id, message, repair });
    if (queued !== undefined && (queued.seat !== name || held?.pane !== queued.pane || JSON.stringify(held?.launched ?? null) !== queued.launched || (held?.agent_session ?? '') !== queued.conversation)) return no(`${name}: its self-stop request names an earlier launch`, 'down.deferred');
    if (held?.pane !== original?.pane || JSON.stringify(held?.launched ?? null) !== JSON.stringify(original?.launched ?? null)) return no(`${name}: its launch changed while planning; nothing was stopped`, 'down.deferred');
    if (held?.pane === undefined || held.workspace === undefined) {
      return held === undefined ? { ok: true as const, seen: undefined, unnamed: null }
        : no(`${name}: its pane or workspace cannot be verified; nothing was stopped`, 'down.held');
    }
    const pane = held.pane;
    const read = () => {
      const agents = sources.agents(session);
      const listed = agents?.filter(agent => agent.pane === pane);
      if (listed?.length !== 1) return { state: 'unknown' as const, agent: undefined, blockingDialog: false, kind: undefined };
      const agent = listed[0]!; const profile = profileFor(seat.cli);
      const cwd = sources.foregroundCwd?.(session, pane) ?? null;
      const screen = sources.screen(session, pane, seat.cli, cwd);
      const blockingDialog = isBlockingDialogKind(screen.kind) && !(screen.kind === 'login' && screen.composer === 'unsent');
      const activity = readStateOfPane(agent.status, screen, { cli: seat.cli, foreground: sources.foreground(session, pane), shellBack: sources.shellBack?.(session, pane) ?? null, processNames: profile?.processNames ?? [] });
      let state = activity.decision;
      if (state === 'unsent' && restingStatus(agent.status, seat.cli) && boxHoldsOwnExit(seat.cli, sources.screenText(session, pane, seat.cli), { home, cwd: cwd ?? undefined })) state = 'free';
      return { state, agent, blockingDialog, kind: screen.kind, reason: activity.reason };
    };
    let seen = read();
    if (args.flags.has('wait') && seen.state === 'working') {
      const deadline = sources.now().getTime() + WAIT_SECONDS * 1000;
      const sleep = sources.sleep ?? sources.launch?.sleep;
      while (sleep && seen.state === 'working' && sources.now().getTime() < deadline) {
        const before = sources.now().getTime(); await sleep(1000);
        if (sources.now().getTime() <= before) break;
        seen = read();
      }
    }
    if (!abandon && seen.state !== 'free' && seen.state !== 'exited' && !(seen.state === 'blocked' && seen.blockingDialog)) {
      if (seen.state === 'blocked') {
        return no(`${name}: blocked${seen.kind === undefined ? '' : ` (${seen.kind})`}; left as it is; the owner must inspect the pane and resolve its dialog, then retry team down ${name}; only the owner may choose team down ${name} --abandon to discard the pane`, undefined, owner ? `team down ${name} --abandon` : null);
      }
      return no(`${name}: ${seen.state === 'unknown' ? ('reason' in seen ? seen.reason : seen.state) : seen.state}; left as it is`);
    }
    const unnamed = seen.agent?.name === null ? recordedUnnamedStop(dir, session, name, seat.cli, sources, held) : null;
    if (!abandon && seen.agent?.name === null && unnamed === null) return no(`${name}: its unnamed CLI is not the recorded launch; left as it is`, 'down.held');
    return { ok: true as const, seen, unnamed };
  };
  if (dry) {
    const checked = await inspect(readState(dir).sessions[session]?.seats[name]);
    if (!checked.ok) return fail(checked.id, checked.message, 1, checked.repair);
    output('dry-run'); return 0;
  }
  const lock = acquireRunLock(dir, session);
  if ('held' in lock) return fail('down.run-lock', runLockText(lock.held, session, dir, lock.startedAt));
  try {
    const held = readState(dir).sessions[session]?.seats[name];
    const checked = await inspect(held);
    if (!checked.ok) return fail(checked.id, checked.message, 1, checked.repair);
    if (held?.pane !== undefined && held.workspace !== undefined) {
      const pane = held.pane;
      const seen = checked.seen!;
      if (abandon && seen.state === 'unsent') {
        const draft = captureDraft(seat.cli, sources.screenText(session, pane, seat.cli) ?? '');
        if ('text' in draft && draft.text !== '') {
          const folder = join(dir, 'abandoned-input');
          mkdirSync(folder, { recursive: true });
          writeStateFile(join(folder, `${name}-${sources.now().toISOString().replace(/[:.]/g, '-')}.txt`), draft.text);
        }
      }
      if (queued?.stopping !== undefined && !queued.stopping()) return fail('down.deferred', `${name}: its stopping mark could not be written`);
      const notes: string[] = [];
      const stopIo = json ? { ...io, stdout: (text: string) => notes.push(text), stderr: (text: string) => notes.push(text) } : io;
      const unnamed = checked.unnamed;
      const stopped = await stopRunning({ io: stopIo, dir, session, caller: describeCaller(caller), logCommand: 'down', sources,
        seat: unnamed ?? { name, cli: seat.cli, pane, workspace: held.workspace, state: seen.state, ...(seen.blockingDialog ? { blockingDialog: true as const } : {}) }, keep: true, abandon, allowBlockingDialog: true,
        ...(unnamed === null ? {} : { unnamed: () => recordedUnnamedStop(dir, session, name, seat.cli, sources, held) !== null }),
      });
      if (!stopped) return fail('down.held', `${name}: its recorded process or endpoint could not be stopped; its record was kept`);
      if (original?.agent_session) updateState(dir, (state) => { const current = state.sessions[session]; const retained = current?.retained_seats?.[name]; if (retained) retained.agent_session = original.agent_session; });
      forgetLaunchedPane(home, pane, session);
      resetCliHookState(dir, session, [name]);
    } else if (held !== undefined) return fail('down.held', `${name}: its pane or workspace cannot be verified; nothing was stopped`);
    updateState(dir, (state) => { const current = state.sessions[session] ??= emptySession(); (current.stopped_seats ??= {})[name] = { at: sources.now().toISOString(), by: describeCaller(caller) }; });
    registerEnd({ home, root, team, session, by: describeCaller(caller) }, name, 'stopped', 'owner-stop');
    output('stopped'); return 0;
  } finally { lock.release(); }
}
