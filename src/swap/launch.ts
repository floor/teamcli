// A swap's launch, all or nothing. `performRestart` is the one stop-and-launch sequence; this adds
// what a swap owes when that launch does not complete: the seat's declaration and its generated
// settings go back to what they were, the pane the failed launch left is closed without a key,
// and the old CLI is started again. The sequence's own `restore` hook puts the declaration back,
// so a launch that throws is covered too. The stop is named with its folder and the owner's step;
// nothing here answers a dialog or writes a trust setting.

import { performRestart, dropSeatRecord, type PerformInput, type PerformResult } from '../commands/restart.ts';
import { quotaSeat, stampLegacySeatQuotaHold } from '../quota/account-hold.ts';
import { rewriteSeatPreset, type SeatModelFields } from '../file/lines.ts';
import { readTeamText, writeTeamText } from '../file/team-text.ts';
import { recordLedger, storePath } from '../store/store.ts';
import { refreshSeatRules } from '../launch/refresh-seat-rules.ts';
import type { Seat } from '../file/types.ts';
import { holdSeatSettings } from '../launch/cli-hook.ts';
import { namedLaunchDialog } from '../launch/named-dialog.ts';
import { paneHoldsOnlyShell } from '../launch/identity.ts';
import { closeProblem, endSeatCli } from '../launch/stop-guard.ts';
import { readScreen } from '../watch/screen.ts';
import { freshAgents } from '../commands/down.ts';
import { acquireRunLockWithin } from '../launch/run-lock.ts';
import { logLine } from '../log.ts';
import { directConversationLaunch, explicitSeatModel, profileFor, supportsSessionResume } from '../profiles/profile.ts';
import { recordedSeatContinuity } from '../registry/resume.ts';
import { registerEnd } from '../registry/sync.ts';
import { latestSessionOf } from '../sessions/registry.ts';
import { readState } from '../state.ts';
import { shellWords } from '../launch/shell-words.ts';

type Wrote = { ok: true } | { ok: false; why: string };

export type SwapLaunchInput = Omit<PerformInput, 'next' | 'declare' | 'restore'> & {
  next: Seat;
  declare(): Wrote;
  /** Runs once the old declaration is back, before the old CLI is started; returns words to add
   *  to the refusal, or an empty string. */
  afterRestore?: () => string;
};

/** `declared`: the run wrote the new declaration, so a failure is this module's to undo. */
export type SwapLaunch = { performed: PerformResult; declared: boolean };

function launchWrapperScript(launch: string): string | null {
  const words = shellWords(launch);
  if (words === null) return null;
  const at = words.findIndex(({ text }) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text));
  const shell = words[at]?.text;
  const script = words[at + 1]?.text;
  if (shell !== undefined && /^(?:zsh|sh|bash)$/.test(shell.split('/').pop() ?? '') && script !== undefined) {
    return `${shell} ${script}`;
  }
  return null;
}

/** A whole-recipe swap must make an account or wrapper replacement visible. */
export function swapAccountNotice(before: Seat, after: Pick<Seat, 'cli' | 'launch' | 'account'> & { launcher?: string }): string | null {
  if (before.account !== undefined && before.account !== after.account) return 'This swap replaces or removes the seat’s declared account.';
  if (before.launcher !== undefined && before.launcher !== after.launcher) return 'This swap replaces the existing launcher, including any account wrapper it selects.';
  if (before.launcher !== undefined && before.launcher === after.launcher) return null;
  if (before.launch === after.launch || directConversationLaunch(before.cli, before.launch)) return null;
  const wrapper = explicitSeatModel(before.cli, before.launch)?.wrapper;
  if (wrapper && wrapper === explicitSeatModel(after.cli, after.launch)?.wrapper) return null;
  const script = launchWrapperScript(before.launch);
  if (before.cli === after.cli && script !== null && script === launchWrapperScript(after.launch)) return null;
  return 'This swap replaces a wrapped launch line and may remove its account wrapper.';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The fields a preset write sets, as the old declaration holds them. */
function fieldsOf(seat: Seat): SeatModelFields & { cwd: string; mode: string; launcher?: string } {
  return {
    cli: seat.cli,
    vendor: seat.vendor,
    model: seat.model,
    version: seat.version,
    display: seat.display,
    launch: seat.launch,
    cwd: seat.cwd,
    mode: seat.mode,
    ...(seat.modelFrom === undefined ? {} : { modelFrom: seat.modelFrom }),
    ...(seat.effort === undefined ? {} : { effort: seat.effort }),
    ...(seat.account === undefined ? {} : { account: seat.account }),
    ...(seat.launcher === undefined ? {} : { launcher: seat.launcher }),
  };
}

/** What stopped the launch, for the refusal: the dialog by name, with its folder and the step that
 *  gets past it. Null when the launch stopped at no dialog this run read. */
function stopWords(cli: string, classification: string | undefined, folder: string | undefined, screen: string | null): string | null {
  const named = namedLaunchDialog(cli, screen, 'the swap');
  const where = folder === undefined ? '' : ` in ${folder}`;
  if (named !== null) return `it stopped at ${named.name}${where}. ${named.step}`;
  if (classification === undefined) return null;
  const profile = profileFor(cli);
  const label = cli === 'claude-code' ? 'Claude Code' : cli === 'codex' ? 'Codex' : cli;
  const binary = profile?.binary ?? cli;
  const open = folder === undefined ? `\`${binary}\`` : `\`cd ${folder} && ${binary}\``;
  if (classification === 'trust') {
    const leave = profile?.exit ? `, type \`${profile.exit}\`` : '';
    return `it stopped at ${label}'s folder trust dialog${where}. Only the owner can accept it, and TeamCLI never answers it. `
      + `In a terminal on this machine, as this account, run ${open}, read the dialog, accept it if you trust this folder${leave}, then run the swap again.`;
  }
  if (classification === 'login') {
    const signIn = profile?.loginHint ? `\`${profile.loginHint}\`` : open;
    return `it stopped at ${label}'s sign-in screen${where}. Only the owner can sign in. `
      + `In a terminal on this machine, as this account, run ${signIn} and sign in, then run the swap again.`;
  }
  return `it stopped at a ${classification} dialog from ${label}${where}; nothing was answered. Open ${label} there yourself to see it, then run the swap again.`;
}

/** Closes the pane the failed launch left, where the one close guard lets it (src/launch/stop-guard.ts)
 *  and with no key sent, and takes its record off, under the session's run lock. A refusal leaves the
 *  workspace exactly as it is, and the reason is returned. */
async function closeFailedPane(input: SwapLaunchInput, keep: (said: string) => void): Promise<string | null> {
  const { dir, session, name, sources, home, team, root, callerText } = input;
  const lock = await acquireRunLockWithin(dir, session, { sleep: (ms) => sources.upLaunch.sleep(ms) });
  if ('held' in lock) return "another run holds the session's run lock";
  try {
    const held = readState(dir).sessions[session]?.seats[name];
    if (held === undefined) return null;
    if (held.pane !== undefined) {
      const pane = held.pane;
      const listed = sources.agents(session);
      if (listed === null) return 'the terminal host cannot be read';
      // A CLI that ended leaves its pane at a shell, which herdr lists as no agent: the pane still
      // stands in the workspace the launch recorded, and it is that pane the proof below reads.
      const inWorkspace = held.workspace !== undefined && sources.upLaunch.workspacePanes?.(session, held.workspace)?.includes(pane) === true;
      if (listed.some((agent) => agent.pane === pane) || inWorkspace) {
        const workspace = held.workspace ?? listed.find((agent) => agent.pane === pane)?.workspace;
        if (workspace === undefined) return 'its workspace is not recorded';
        const cli = input.next.cli;
        const stop = sources.launch?.stopIo?.(session, pane, name);
        const agents = () => freshAgents(sources, session);
        const grok = held.launched?.grok;
        const seat = { seat: name, cli, pane, workspace, proven: true, ...(grok?.session === undefined ? {} : { conversation: grok.session }) };
        // A CLI still in front is closed only at the trust dialog its launch stopped at, or ended at
        // its own empty box, and either only over the process this failed launch itself recorded:
        // none, or the record of the CLI it replaced, is no proof, and nothing is signalled. Nor is it where
        // the workspace holds any other pane. Then, and
        // for a line that never ran, the pane must be its own shell at a proven empty prompt.
        const inFront = !paneHoldsOnlyShell(stop?.processes() ?? null);
        if (inFront && (held.launched === undefined || JSON.stringify(held.launched) === JSON.stringify(input.recorded?.launched))) {
          return `the process in front of ${workspace} is not proven this launch's`;
        }
        let why = await closeProblem(seat, stop, agents, held, inFront ? (text) => readScreen(cli, text).kind === 'trust' : false);
        if (why !== null && inFront) {
          const ended = await endSeatCli(stop, seat, {
            agents, screen: () => sources.screenText(session, pane, cli), home,
            panes: () => stop?.panesOf?.(workspace) ?? null,
            ...(grok === undefined ? {} : { grok }),
          }, held, profileFor(cli)?.exitTimeout ?? 10);
          if (ended.ok) why = await closeProblem(seat, stop, agents, held);
        }
        if (why !== null) return `${workspace}: ${why}`;
        // The seat's own earlier workspace, reused for the launch, is never this rollback's to close.
        if (input.recorded?.workspace === workspace || input.agents.some((agent) => agent.name === name && agent.workspace === workspace)) {
          keep(`${workspace} is left open: it is the seat's own earlier workspace`);
        } else if (!sources.upLaunch.closeWorkspace(session, workspace)) return 'its workspace did not close';
      }
    }
    if (held.codex_endpoint !== undefined) sources.upLaunch.codexEndpoint?.stop({ dir, session, seat: name });
    dropSeatRecord(dir, session, name, home);
    const ended = registerEnd({ home, team, root, by: callerText, session }, name, 'stopped', 'swap');
    if (ended) logLine(dir, 'swap', callerText, ended.note, sources.now());
    return null;
  } finally {
    lock.release();
  }
}

/**
 * Runs the swap's launch. A launch that went out and did not complete comes back as `not-ready`,
 * with the whole account in its message: what stopped it, what was put back and whether the old
 * CLI runs again. A refusal before the new declaration was written changes nothing and is
 * returned as it came. A read-back mismatch is a completed launch and stays the caller's.
 */
export async function performSwapLaunch(
  input: SwapLaunchInput,
  run: (input: PerformInput) => Promise<PerformResult> = performRestart,
): Promise<SwapLaunch> {
  const { dir, session, name, declared, next, path, home, sources, callerText } = input;
  const accountNotice = swapAccountNotice(declared, next);
  if (accountNotice !== null) {
    input.notes.push(accountNotice);
    if (!input.json) input.out.stderr(`team swap: ${name}: ${accountNotice}\n`);
  }
  const where = { home, command: 'swap', keepWords: true };
  const wasRunning = input.agents.some((agent) => agent.name === name);
  const conversation = conversationOf(input);
  const settingsBack = holdSeatSettings(dir, session, name);
  let before: string | undefined;
  let after: string | undefined;
  let wroteNew = false;
  let back: Wrote | undefined;

  const putBack = (): Wrote => {
    if (back !== undefined) return back;
    try {
      const live = readTeamText(path, where);
      // Nothing else moved: the file's own bytes. Otherwise only this seat's fields go back, and
      // whatever the file gained while the launch ran stays.
      const text = live === after && before !== undefined ? before : rewriteSeatPreset(live, name, fieldsOf(declared));
      const wrote = writeTeamText(path, text, where);
      if (wrote.ok) {
        const problem = refreshSeatRules(input.team, declared, input.root, home, input.rulesOrigin ?? 'file');
        if (problem !== null) return { ok: false, why: problem };
      }
      back = wrote.ok ? { ok: true } : { ok: false, why: wrote.errors.map((problem) => problem.message).join('; ') };
    } catch (error) {
      back = { ok: false, why: messageOf(error) };
    }
    return back;
  };

  let performed: PerformResult;
  try {
    performed = await run({
      ...input,
      next,
      declare: () => {
        let held: string | undefined;
        try { held = readTeamText(path, where); } catch { /* the caller's own write says why */ }
        const wrote = input.declare();
        if (wrote.ok) {
          wroteNew = true;
          before = held;
          try { after = readTeamText(path, where); } catch { after = undefined; }
          recordLedger(storePath(input.team.project, input.root, home), [declared, next]);
          const problem = refreshSeatRules(input.team, next, input.root, home, input.rulesOrigin ?? 'file');
          if (problem !== null) return { ok: false, why: problem };
        }
        return wrote;
      },
      restore: putBack,
    });
  } catch (error) {
    if (!wroteNew) throw error;
    performed = { kind: 'not-ready', message: `the launch failed (${messageOf(error)})` };
  }
  if (!wroteNew || performed.kind === 'ready') {
    if (wroteNew && performed.kind === 'ready') {
      const at = (typeof sources.now === 'function' ? sources.now() : input.now()).getTime();
      stampLegacySeatQuotaHold(home, quotaSeat(input.root, session, declared), at);
    }
    return { performed, declared: wroteNew };
  }

  // What the failed launch left is read before its pane is closed.
  const recorded = readState(dir).sessions[session]?.seats[name];
  const screen = recorded?.pane === undefined ? null : sources.upLaunch.paneText(session, recorded.pane) ?? null;
  const folder = (performed.kind === 'not-ready' ? performed.folder : undefined) ?? recorded?.start_cwd;
  const stop = stopWords(next.cli, recorded?.waiting?.classification, folder, screen);
  const failure = 'message' in performed ? performed.message : `the launch ended as ${performed.kind}`;
  const said: string[] = [`the swap to ${next.display} did not complete: ${stop ?? failure}`];

  const declaration = putBack();
  const settings = settingsBack();
  const stuck = await closeFailedPane(input, (line) => said.push(`Its workspace ${line}.`));
  if (stuck !== null) said.push(`The pane it left is still open and no key was pressed (${stuck}).`);

  if (!declaration.ok) {
    said.push(`Its old declaration could not be put back (${declaration.why}): the team file still declares ${next.display}, and ${declared.display} was not relaunched.`);
  } else {
    said.push(settings
      ? 'Its declaration and launch settings are back as they were.'
      : 'Its declaration is back as it was; its generated settings file could not be put back.');
    const note = input.afterRestore?.() ?? '';
    if (note !== '') said.push(note.replace(/^; /, ''));
    if (!wasRunning) {
      said.push('It was not running before the swap, so nothing was relaunched.');
    } else if (performed.kind === 'not-ready' && performed.modelMismatch === true) {
      said.push('The seat is left stopped.');
    } else if (stuck !== null) {
      said.push(`${declared.display} was not relaunched while that pane stands.`);
    } else {
      said.push(await relaunchOld(input, conversation, run));
    }
  }
  const message = said.join(' ');
  logLine(dir, 'swap', callerText, `${name}: ${message}`, sources.now());
  return { performed: { kind: 'not-ready', message }, declared: true };
}

/** The conversation the old CLI goes back to, read before anything is stopped: the one the seat's
 *  records bind (a managed Codex seat's thread is only there), else its latest session record. */
function conversationOf(input: SwapLaunchInput): string | undefined {
  const { home, root, session, name, declared, team, recorded } = input;
  if (!supportsSessionResume(declared.cli)) return undefined;
  try {
    const bound = recordedSeatContinuity({ home, root, herdrSession: session, seat: declared, state: recorded });
    if (bound.kind === 'bound') return bound.recorded.sessionId;
    if (bound.kind === 'refused') return undefined;
    return recorded?.agent_session ?? latestSessionOf(home, team, root, session, name)?.cli_session;
  } catch {
    // No readable record of its conversation: the old CLI starts fresh if it has to start.
    return undefined;
  }
}

/** Starts the old declaration again, in the sequence every launch uses, and says how it went. */
async function relaunchOld(
  input: SwapLaunchInput,
  conversation: string | undefined,
  run: (input: PerformInput) => Promise<PerformResult>,
): Promise<string> {
  const { dir, session, name, declared, sources } = input;
  const agents = sources.agents(session);
  if (agents === null) return `${declared.display} was not relaunched: the terminal host cannot be read. \`team up\` starts it.`;
  const { next: _next, declare: _declare, afterRestore: _after, ...base } = input;
  const { handover: _handover, resumeNote: _note, resume: _resume, ...rest } = base;
  let again: PerformResult;
  try {
    again = await run({
      ...rest,
      agents,
      abandon: false,
      broken: false,
      recorded: readState(dir).sessions[session]?.seats[name],
      ...(conversation === undefined ? { resumeNote: 'the failed swap had no conversation to carry back' } : { resume: conversation }),
    });
  } catch (error) {
    return `${declared.display} could not be relaunched (${messageOf(error)}), so the seat is stopped. Once that is cleared, \`team up\` starts it.`;
  }
  if (again.kind !== 'ready') {
    const why = 'message' in again ? again.message : again.kind;
    return `${declared.display} could not be relaunched (${why}), so the seat is stopped. Once that is cleared, \`team up\` starts it.`;
  }
  return `${declared.display} runs again in ${again.pane}${conversation === undefined ? ' with a fresh conversation' : ', its recorded conversation asked for'}.`;
}
