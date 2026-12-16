import { isMailTool, MAIL_TOOL_SCHEMAS, runInboxMail, type MailContext } from './mail-tools.ts';
import { REMOTE_CHECK_TOOL, REMOTE_CHECK_TOOL_SCHEMA, runInboxRemoteCheck, type RemoteCheckContext } from './remote-check.ts';
import { permittedEventLegs, realHost as realSendHost, type SendHost } from '../commands/send.ts';
import { carriedPointer, carrierDeliveryOf, recordDeliveredBody } from '../send/readable-wake.ts';
// `team mcp serve`: one seat's inbox, spoken to its CLI as MCP over stdio.
//
// The server is started by the seat's own launch line, so the seat, session, team file and root
// are the launch's and never a tool argument's. It writes `.inbox-listener` into the seat's drop
// folder while it runs, serves inbox read and inline mail tools, and removes the marker
// when its stdin closes. A read verifies the record's signature with the message key before it
// shows the body, and writes `<id>.read.json` before the body is returned; that receipt is the
// only proof of delivery this leg has, and it means the message was read, not acted on.
//
// The one push is the development channel: when the launch carries the flag naming this server,
// the server declares `claude/channel`, pushes each new record as one notification, and writes
// its reservation first (`<id>.channel-push.json`, a stamped copy's history entry). Handoff is not
// a consumer read: the `ack` tool writes the signed read receipt with `read_by: channel` only when
// the client acknowledges the message. `inbox_read` and reply also settle it through their ordinary read paths. Without
// the flag, MCP is client-pull and the seat notices a message when it calls `inbox_check`, with
// the drop-folder watch as the bounded fall-back.
import { listenerKeyOf, newOfferToken, proveOffer } from '../comms/offer.ts';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { followBus, followBusRetrying, type BusFollow } from '../bus/follow.ts';
import { raiseRefusalEvent } from '../bus/refusals.ts';
import { callerAncestors, callerOf, callerVerdict, describeCaller, managedEndpointIdentity, processCallerSources, type CallerSources, type SeatAtPane } from '../caller.ts';
import { placementObservation, PLACEMENT_READ_TIMEOUT_MS } from './placement-observation.ts';
import { inboxStartup } from './startup.ts';
import { holdGitRoots } from '../file/load.ts';
import { enterRunMemo, leaveRunMemo } from '../run-memo.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import type { LoadResult, TeamFile } from '../file/types.ts';
import { isLeadSeat } from '../file/sections/lead.ts';
import type { Io } from '../io.ts';
import { isBriefEpoch } from '../launch/brief-id.ts';
import { currentBriefClaim, isGeneralBriefRecord } from '../launch/general-brief.ts';
import { briefTransportOf } from '../policy/brief-transport.ts';
import { readPending } from '../send/pending.ts';
import { queueChannelSelfRestart } from '../launch/self-restart.ts';
import { logLine } from '../log.ts';
import { registeredRootOf, teamIdOf, teamsFile } from '../registry/teams.ts';
import { recordedSeatSession } from '../registry/resume.ts';
import { kernelProcessArguments } from '../process-kernel.ts';
import { processStartOf } from '../watch/process-adapter.ts';
import { projectsFile } from '../registry/projects.ts';
import { teamConfigRecordPath } from '../registry/team-config-store.ts';
import { entitiesPath } from '../entities.ts';
import { lobbyOf } from '../lobby/recorded.ts';
import { machineSettingsPath } from '../settings/declared.ts';
import { publishRecordRead } from '../send/read-receipt.ts';
import { isLite } from '../lite.ts';
import {
  createTalkyCarrier,
  defaultTalkySocket,
  talkySeatAddress,
  tryTalkyCarrierAck,
  tryTalkyCarrierDrops,
} from '../send/talky-carrier.ts';
import {
  bearerTokenForSeat,
  isTalkyCarrierEnabled,
  resolveLiveSeatEpoch,
} from '../send/talky-route.ts';

import { alreadyReadSentence, DELIVERY_LEVEL, readSealedRecord, recordAuthOfSealed, recordStampAt, settledReadOf, stampedSettled } from '../send/record.ts';
import { attributedBody, copySenderOf, renderedIdentity } from '../send/sender-claim.ts';
import { registryIdentityView } from '../comms/identity.ts';
import { bodyWithReaderLine, existingRecordIdsIn, replyLine, takesReaderLine } from '../send/frame.ts';
import { messageKeyState } from '../store/keys.ts';
import { readState, updateState, type SeatState, type State } from '../state.ts';
import { claimLimitWake, heldWakeRefusal, limitContextOf, refusalProbeOf } from '../quota/limit-reset.ts';
import { accountQuotaHold, accountQuotaProbeDue, claimAccountQuotaProbe, quotaRefusalOf, quotaSeat } from '../quota/account-hold.ts';
import { acquireSeatLock } from '../launch/seat-lock.ts';
import { wakePauseOf } from '../watch/wake-pause.ts';
import { buildIdentity, installIdentity, version } from '../version.ts';
import { herdrRecoveryReadBudget, withHerdrReadBudget, agentList, paneProcesses, paneRootPid, isTerminalHostProcessName } from '../herdr.ts';
import { profileFor } from '../profiles/profile.ts';
import type { BuildIdentity, InstallIdentity } from '../version.ts';
import { admitChannelDelivery } from './channel-admit.ts';
import {
  CHANNEL_CAPABILITY,
  CHANNEL_INSTRUCTIONS,
  CHANNEL_METHOD,
  CHANNEL_READ_BY,
  CHANNEL_IDLE_MS,
  CHANNEL_REDELIVER_MS,
  retireChannelAttempt,
  CHANNEL_SAFETY_MS,
  CHANNEL_TICK_MS,
  channelAborted,
  channelArgumentsEnabled, channelLaunchEnabled,
  channelNotified,
  channelPushHeld,
  markChannelNotified,
  recordChannelPush,
  withChannelCommit,
} from './channel.ts';
import {
  MESSAGE_ID,
  ensureInboxFolder,
  inboxFolderHeld,
  legacyDropAt,
  claimBindingIn,
  listUnread,
  inQueueOrder,
  messageNameOk,
  receiptHeld,
  readMessage,
  peekMessage,
  removeListener,
  writeListener,
  type BriefRead,
  type InboxListener,
  type InboxMessage,
} from './inbox.ts';
import { ACTOR_LEVEL } from '../queue/floor.ts';
import { exposeBody, exposurePointer } from '../queue/exposure.ts';
import { channelAckLine, liveChannelCopy, takeCopyNumber, wrapCopy, type CopySender } from '../queue/handover.ts';
import { channelLaunchFallback, claudeChannelSeat } from './launch-config.ts';
import { readClientThreadGrant } from '../client/records.ts';
import { bundleAckGate, type BundleAckGate } from '../client/bundle-ack.ts';
import { channelFlagDropped, channelOfferOverdue, channelOfferStartedGivenUp, channelOwnsSeat, claudeAdapterRoot, resendCandidates, resendPass } from '../queue/resend.ts';
import { appendHistory } from '../send/history.ts';
import type { KeyObject } from 'node:crypto';
import { queuePlaceOf } from '../queue/append.ts';
import { SERVE_REPLACEMENT_ENV } from './supervisor.ts';
export { SERVE_REPLACEMENT_ENV } from './supervisor.ts';
import { heldAt } from '../held.ts';
import { seatListingDirs } from '../queue/mail-tree.ts';
import { seatFolderOf } from '../send/drop-folder.ts';

/** The protocol version this server speaks when the client names one it does not know. */
export const PROTOCOL_VERSION = '2025-06-18';

/** The versions the server can answer in; the client's own is echoed when it is one of these. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2024-11-05', '2025-03-26', PROTOCOL_VERSION];

export const SERVER_NAME = 'team-inbox';

/** One JSON-RPC message per line in each direction. Tests pass their own. */
export type ServeStreams = {
  lines: AsyncIterable<string>;
  write(line: string): void;
  close?(): void;
};

export type ServeOptions = {
  seat: string | undefined;
  session: string | undefined;
  file?: string;
  epoch?: string;
  /** The no-bus inbox pass interval. The command leaves it unset. A scene sets it longer than
   *  its own stretch, so only the folder watch can deliver inside that stretch. */
  fallbackMs?: number;
  /** The names-only pass interval. The command leaves it unset (250 ms); a scene sets it longer
   *  than its stretch, as it does `fallbackMs`. */
  namesMs?: number;
  /** The re-send scheduler's pass interval (E7b). The command leaves it unset (30 s). */
  redeliverMs?: number;
};

/** Where the server reads the message key, and the build it stamps on its listener marker. The
 *  launch uses the process's home; a test pins its own, so no read can reach the home of the
 *  machine running the suite, and may pin the build identity it asserts. `installed` is the
 *  identity on disk now: a server started before an install compares it with its own and starts a
 *  fresh process from the installed entry. When `build` is pinned without `installed`, the pinned
 *  identity is also the installed one — a scene that states its build never reloads on its own.
 *  `restart` stands in for the fresh process in a test; the launch starts the real one. */
export type ServeHost = {
  home: string;
  /** Synthetic delivery host for inline-mail command tests; production uses team send's host. */
  send?: SendHost;
  /** Synthetic daemon transport only; production uses the ordinary daemon socket client. */
  remoteCheck?: Pick<RemoteCheckContext, 'askDaemon'>;
  build?: BuildIdentity;
  installed?: () => InstallIdentity;
  restart?: (installed: InstallIdentity, epoch: string | undefined) => void | Promise<void>;
  /** The live IPC parent of a supervised worker, checked against the process walk. */
  supervisorPid?: number;
  cliArguments?(pid: number): readonly string[] | null;
  /** Test seam. When set, replaces the completion-flag write. False means the handoff marker
   *  stays and no read receipt is written. */
  channelMark?: (dropDir: string, id: string) => boolean;
};

export const realServeHost: ServeHost = { home: homedir() };

/** Whether the install on disk is still the one this process started from. The packed commit is
 *  compared as well as the version: a package rebuilt from another commit under the same version
 *  is another install, and its parsers are not this process's. */
function installChanged(running: BuildIdentity, onDisk: InstallIdentity): boolean {
  return running.version !== onDisk.version || (running.head ?? null) !== onDisk.head;
}

const PLACEMENT_REFRESHING = 'the terminal host placement is being refreshed; try again';

type Serving = {
  /** Keep the eventual catalog stable during startup. This only exposes schemas; alive() still
   * refuses every call until placement and the launch have been proved. */
  unboundDiscovery?: true;
  mail?: MailContext;
  remoteCheck?: RemoteCheckContext;
  remoteCheckCalls?: Map<RequestId, AbortController>;
  project: string;
  seat: string;
  session: string;
  root: string;
  stateDir: string;
  dropDir: string;
  home: string;
  team: TeamFile;
  /** The team file as it stands now; admission must not use the startup snapshot. */
  loadTeam: () => TeamFile | null;
  /** Another team folder's validated team file, kept across pushes (`keptTeamFiles`); null when
   *  it fails. Absent, the identity view reads each file afresh. */
  teamFileOf?: (root: string) => TeamFile | null;
  /** True when this seat's launch carries the development channel naming this server. */
  channel: boolean;
  brief?: BriefRead;
  /** Why this server no longer serves this seat, or null while it does. Every tool call and every
   *  channel push asks before it exposes a record or writes a receipt: a stopped, replaced or
   *  relaunched seat's left-over process is inert, not a second reader. */
  /** Refreshes the terminal observation asynchronously when it has expired. */
  placement?: Pick<ReturnType<typeof placementObservation>, 'available' | 'prepare'>;
  alive?: () => string | null;
  channelMark?: (dropDir: string, id: string) => boolean;
  /** This server's listener incarnation (`<pid>@<marker ts>`), when it serves the channel: the
   *  key its offers are pushed under and its token-ack log is filed by (src/comms/offer.ts). */
  listenerKey?: string;
  /** Caller environment for feature-gated carrier routing (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
};

/** Whether two roots are the same folder once links are resolved, as the inbox checks do. */
function sameFolder(left: string, right: string): boolean {
  const real = (at: string): string => {
    try {
      return realpathSync(at);
    } catch {
      return at;
    }
  };
  return real(left) === real(right);
}
type RequestId = string | number | null;

/** The process's stdin and stdout, framed the way MCP's stdio transport reads them. */
export function processStreams(): ServeStreams {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  return {
    lines,
    write: (line) => {
      process.stdout.write(`${line}\n`);
    },
    close: () => {
      lines.close();
    },
  };
}

function toolList(serving: Serving): unknown[] {
  const tools: unknown[] = [
    {
      name: 'inbox_check',
      description: "List the messages waiting in this seat's inbox. An unserved-file notice means the inbox is not clear; ask the team lead to repair its scope. Not needed for a message shown in full in your turn, or one a line names by id (call inbox_read). Call it to start any other turn, and to end a turn that did other work.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'inbox_read',
      description: "Read one message from this seat's inbox. The call marks it read, and its reply ends by saying what else waits, so no inbox_check is needed after it.",
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'the id inbox_check returned' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
  ];
  tools.push(...MAIL_TOOL_SCHEMAS);
  if (serving.remoteCheck !== undefined || serving.unboundDiscovery === true) tools.push(REMOTE_CHECK_TOOL_SCHEMA);
  if (serving.channel) {
    tools.push({
      name: 'ack',
      description: 'Acknowledge a channel message by the id and offer from its meta. Writes the same signed read receipt as `team ack`, with read_by channel. Call it in the same turn the notification arrives.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'the id from the channel notification meta' },
          offer: { type: 'string', description: 'the offer from the channel notification meta, when it carries one' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    });
  }
  // Every current tool can write state on an admitted route. Even inbox_check refreshes
  // carrier epoch metadata. These hints describe effects; they confer no call authority.
  return tools.map(tool => ({ ...(tool as object), annotations: { readOnlyHint: false } }));
}

function toolError(text: string): unknown {
  return { content: [{ type: 'text', text }], isError: true };
}

function toolText(text: string): unknown {
  return { content: [{ type: 'text', text }] };
}

function answer(id: RequestId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function failure(id: RequestId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

/** The client's requested protocol version when this server knows it, else this server's own. */
function negotiate(params: unknown): string {
  if (typeof params === 'object' && params !== null) {
    const asked = (params as Record<string, unknown>).protocolVersion;
    if (typeof asked === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(asked)) return asked;
  }
  return PROTOCOL_VERSION;
}

/** One channel notification: the message-display header, the signed body whole, then the reader
 *  line. The record's complete raw payload must carry this key's signature before any field is
 *  read: a tampered or unsupported record is shown nowhere, not even as a header. */
function channelPushOf(serving: Serving, id: string): { content: string; meta: Record<string, string>; sender: CopySender; brief?: true } | null {
  const dropDir = seatFolderOf(serving.dropDir, id);
  const looked = readSealedRecord(join(dropDir, id));
  if (!looked.ok || looked.sealed === null) return null;
  const key = messageKeyState(serving.home);
  if (key.kind !== 'key') return null;
  const auth = recordAuthOfSealed(looked.sealed, key.key);
  if (auth.kind !== 'ok' || auth.value.payload.id !== id) return null;
  const payload = auth.value.payload;
  if (payload.to !== serving.seat || payload.session !== serving.session || !sameFolder(payload.root, serving.root)) return null;
  const brief = isGeneralBriefRecord(payload);
  const team = serving.loadTeam();
  if (team === null) return null;
  // A client's record was judged under its grant when it was signed; the push asks only that the
  // grant still verifies for that client, as the ack does (the client walk's first leg).
  const origin = payload.from_client === undefined ? null : readClientThreadGrant(serving.home, payload.from_client.grant_id);
  const admitted = origin === null ? admitChannelDelivery({
    payload,
    home: serving.home,
    root: serving.root,
    session: serving.session,
    seat: serving.seat,
    team,
  }) : { ok: origin.ok && origin.grant.clientId === payload.from_client?.client_id, rule: payload.rule };
  if (!admitted.ok) return null;
  if (brief) {
    // Only the launch's requested message walk can carry its current brief. Its consumer ack
    // retains the claim/epoch-specific reader, rather than writing an ordinary mail receipt.
    const claim = serving.brief?.claim();
    if (claim === null || claim === undefined || serving.brief?.epoch !== claim.epoch
      || !readPending(dropDir).some(one => one.id === id && one.leg === 'channel')
      || briefTransportOf({ home: serving.home, root: serving.root, entity: team.entity }).transport !== 'message'
      || !permittedEventLegs({ dir: serving.stateDir, root: serving.root, home: serving.home,
        session: serving.session, seat: serving.seat, team, now: () => new Date() }).channel
      || !peekMessage({ dropDir, root: serving.root, session: serving.session, seat: serving.seat }, id,
        serving.home, team.seats.map(one => one.name), serving.brief).ok) return null;
  }
  // Render authority independently of content. Only one known stored envelope may be folded:
  // nested headers are literal message text, including a worker quoting the owner's header.
  // The sender's one identity (src/comms/identity.ts): the record's signed one, else the
  // registry's by id. No other name is handed to the renderer.
  // One registry view for the whole render, seeded with the team just read: each render built its
  // own (a team file load and the seat overrides apiece), three per push, ~30 ms on a live registry.
  const view = registryIdentityView(serving.home, { root: serving.root, team }, serving.teamFileOf);
  const identity = renderedIdentity(payload.from, { record: payload, home: serving.home, view });
  const leadingClaim = /^from ([^\n]*?) — admitted by: ([^\n]*)\n\n?/;
  const envelope = leadingClaim.exec(payload.body);
  const knownEnvelope = envelope !== null
    && (envelope[1] === payload.from || envelope[1] === identity.name || envelope[1] === identity.address || (payload.from === 'owner' && envelope[1] === 'the owner'))
    && envelope[2] === payload.rule;
  const body = knownEnvelope ? payload.body.slice(envelope[0].length) : payload.body;
  // The renderer receives an empty body so it cannot parse a content line as sender/rule.
  const content = attributedBody('', payload.from, {
    record: { ...payload, rule: admitted.rule },
    home: serving.home,
    root: serving.root,
    rule: admitted.rule,
    view,
  }) + body;
  if (content.trim() === '') return null;
  // The reader line every socket frame ends with: the record's id, as `team reply` and `team ack`
  // take it. The meta carries the id too, but a client may show only the content, and a seat
  // that cannot see the id cannot answer on the thread.
  return {
    ...(brief ? { brief: true as const } : {}),
    // A stamped copy this listener offers with a token ends with the ack tool's line
    // (`channelAckLine`), so its reader line names only the reply: one ack instruction, the one
    // that can prove the channel.
    content: brief ? content
      : !takesReaderLine(payload, false) ? content
      : payload.lvl === DELIVERY_LEVEL && serving.listenerKey !== undefined ? `${content}\n\n${replyLine(id, existingRecordIdsIn(dropDir))}`
        : bodyWithReaderLine(content, id, existingRecordIdsIn(dropDir)),
    meta: { id, from: payload.from, seat: serving.seat, team: serving.project, ...(brief ? { kind: 'general-brief' } : {}) },
    sender: copySenderOf(identity),
  };
}

/** The team's lead, for a clearance's authority (E7b); none when the team cannot be read. */
function leadOf(serving: { loadTeam?: () => { orchestrator?: string | null } | null }): { lead?: string } {
  try {
    const lead = serving.loadTeam?.()?.orchestrator;
    return typeof lead === 'string' && lead !== '' ? { lead } : {};
  } catch {
    return {};
  }
}

/**
 * Watches the inbox for signed records that arrive after this server starts, and writes one
 * channel notification per new record. Mail already waiting at startup is left to `inbox_check`,
 * so a fresh session starts quiet. Each push writes its marker (`<id>.channel-push.json`, a stamped
 * copy's numbered history entry) before the notification, as the id's exclusive reservation. A
 * notification handed to stdio proves no consumer read, so only an explicit `ack`, `inbox_read`
 * or reply writes a signed read receipt. An ignored notification stays unread and eligible for
 * the watch's bounded recovery. The signed record itself is never touched.
 *
 * `notice`, when given, is read at the top of every tick: true means this process has been found
 * to run an install that is no longer on disk, so it stops pushing and never writes another
 * notification.
 */
function watchChannel(
  serving: Serving,
  write: (line: string) => void,
  notice?: () => boolean,
  options: { follow?: typeof followBus; fallbackMs?: number; namesMs?: number; safetyMs?: number; retryMinMs?: number; retryMaxMs?: number; redeliverMs?: number } = {},
): () => void {
  const seen = new Set<string>();
  let primed = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let namesTimer: ReturnType<typeof setInterval> | null = null;
  let pulse: ReturnType<typeof setTimeout> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let redeliverTimer: ReturnType<typeof setInterval> | null = null;
  /** One watch per folder of the seat (src/queue/mail-tree.ts): the stamped one once it stands. */
  const folders = new Map<string, FSWatcher>();
  /** A watch on the nearest existing folder above a seat folder that does not exist yet (the
   *  stamped tree of a fresh root), keyed by the missing folder: its creation arms the folder at
   *  once, so the first pushes do not wait for the names pass and the next tick to arm it. */
  const awaiting = new Map<string, FSWatcher>();
  let subscription: BusFollow | null = null;
  /** Busy commits retried off the main wait. Five tries, then one logged give-up. The id stays
   *  unseen, so a later names pass tries it again once the lock is gone. */
  const retryCount = new Map<string, number>();
  const retryTimer = new Map<string, ReturnType<typeof setTimeout>>();
  const gaveUp = new Set<string>();
  const stop = (): void => {
    stopped = true;
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (namesTimer !== null) clearInterval(namesTimer);
    namesTimer = null;
    if (pulse !== null) clearTimeout(pulse);
    pulse = null;
    if (drainTimer !== null) clearTimeout(drainTimer);
    drainTimer = null;
    if (redeliverTimer !== null) clearInterval(redeliverTimer);
    redeliverTimer = null;
    for (const pending of retryTimer.values()) clearTimeout(pending);
    retryTimer.clear();
    for (const watcher of folders.values()) watcher.close();
    folders.clear();
    for (const watcher of awaiting.values()) watcher.close();
    awaiting.clear();
    subscription?.close();
    subscription = null;
  };
  const halted = (): boolean => {
    if (stopped) return true;
    if (notice !== undefined && notice()) {
      stop();
      return true;
    }
    return false;
  };
  const timePhase = <T>(phase: string, work: () => T, id?: string): T => {
    const at = new Date();
    const started = performance.now();
    try {
      return work();
    } finally {
      const elapsed = Math.round(performance.now() - started);
      if (elapsed >= 250) {
        logLine(serving.stateDir, 'mcp channel', serving.seat,
          `slow ${phase} elapsed_ms=${elapsed}${id === undefined ? '' : ` id=${id}`}`, at);
      }
    }
  };
  /** A busy lock is tried again on a timer, five times, then logged once. The id is not marked
   *  seen. The timer is the retry: the main thread does not wait. */
  const scheduleRetry = (id: string): void => {
    if (gaveUp.has(id) || retryTimer.has(id)) return;
    const n = (retryCount.get(id) ?? 0) + 1;
    retryCount.set(id, n);
    if (n > 5) {
      retryCount.delete(id);
      gaveUp.add(id);
      console.error(`team mcp serve: channel commit for ${id} stayed busy`);
      return;
    }
    const pending = setTimeout(() => {
      retryTimer.delete(id);
      if (stopped) return;
      pushOne(id);
    }, 20 * 2 ** (n - 1));
    retryTimer.set(id, pending);
  };
  /** One id, verified on its own: the signed record is read and checked, and pushed once. An id
   *  the server may no longer serve is remembered: the commit returns skip and this returns done,
   *  so it is not retried. `retry` means the commit lock was
   *  busy: the name stays unseen and the caller must not remember this mtime. `rejected` means
   *  the body is not a channel record: remember the name and mtime, and do not read it again. */
  const scope = quotaSeat(serving.root, serving.session, serving.team.seats.find((seat) => seat.name === serving.seat));
  const wakeHeld = () => quotaRefusalOf(serving.home, scope, heldWakeRefusal(serving.stateDir, serving.session, serving.seat));
  const accountHeld = () => accountQuotaHold(serving.home, scope, Date.now());
  const placementWait = new Set<string>();
  const waitForPlacement = (id: string, probe: (() => boolean) | undefined): 'retry' => {
    seen.delete(id);
    if (probe === undefined && serving.placement !== undefined && !placementWait.has(id)) {
      placementWait.add(id);
      void serving.placement.prepare().then(() => {
        placementWait.delete(id);
        if (!halted() && serving.placement?.available()) noteFile(id);
      }).catch(() => undefined);
    }
    return 'retry';
  };
  const pushOne = (id: string, probe?: () => boolean): 'done' | 'retry' | 'rejected' | 'held' => {
    if (probe === undefined && (accountHeld() !== undefined || wakeHeld() !== undefined)) return 'held';
    if (seen.has(id)) return 'done';
    seen.add(id);
    // One push reads the team, the registry and the key once (the run memo every CLI run has),
    // not once per check: on a large registry each re-read was a file read and a parse.
    enterRunMemo();
    let memoOpen = true;
    const closeMemo = (): void => {
      if (!memoOpen) return;
      memoOpen = false;
      leaveRunMemo();
    };
    try {
      // E7b revision 3: everything about this record sits in the seat folder of its own tree.
      const dropDir = seatFolderOf(serving.dropDir, id);
      if (legacyDropAt(join(dropDir, id))) return 'done';
      // An earlier server may have pushed this id before this one started, and a sender whose own
      // walk takes the message leaves a held marker at the same name: either marker says this id
      // is not to be pushed, and a second notification is a duplicate wake.
      if (channelPushHeld(dropDir, id) || channelNotified(dropDir, id) || channelAborted(dropDir, id)) return 'done';
      // A record the seat already read, or already replied to, is not a channel message again. A
      // stamped record is settled only by its recipient's confirmation (E7b, the strict rule).
      if (recordStampAt(dropDir, id) !== false) {
        const keyNow = messageKeyState(serving.home);
        if (keyNow.kind === 'key' && stampedSettled(dropDir, id, { to: serving.seat, root: serving.root, session: serving.session, ...leadOf(serving) }, keyNow.key)) return 'done';
      } else if (receiptHeld(
        dropDir,
        id,
        { to: serving.seat, root: serving.root, session: serving.session },
        serving.home,
        claimBindingIn(serving.root, serving.session, serving.seat, id),
      )) return 'done';
      if (serving.placement !== undefined && !serving.placement.available()) return waitForPlacement(id, probe);
      const push = timePhase('record admission', () => channelPushOf(serving, id), id);
      if (push === null) {
        // Not this seat's signed record. Remember the name and mtime once; a later write changes
        // the mtime and is read again. A busy lock is the case that must not be remembered.
        seen.delete(id);
        return 'rejected';
      }
      // The abort check, the reservation, the handoff marker, the notification write, and the
      // completion flag share one lock with the sender's fallback. The handoff marker is written
      // before the line. If the completion flag cannot be published, the sender sees that marker
      // and does not start another leg. The record stays unread until ack, inbox read, or reply.
      // A stream write still does not prove the client processed the line.
      // The commit below re-proves the seat on fresh reads: the memo ends before it.
      closeMemo();
      let heldExposure: ReturnType<typeof exposeBody> | null = null;
      const committed = withChannelCommit(dropDir, id, () => {
        if (channelAborted(dropDir, id) || channelNotified(dropDir, id) || channelPushHeld(dropDir, id)) {
          return 'skip' as const;
        }
        // The seat can stop while the record is open. One re-check here, before the marker and
        // the notification. The record was already read above; this does not open it again.
        const staleNow = timePhase('placement proof', () => serving.alive?.(), id);
        if (staleNow === PLACEMENT_REFRESHING) return 'placement' as const;
        if (staleNow !== undefined && staleNow !== null) return 'skip' as const;
        // The launch flag is read now, not at startup: a seat whose record says its process runs
        // without the channel flag cannot take this line, so no notified marker is written for it.
        if (channelFlagDropped(serving.root, serving.session, serving.seat)) return 'skip' as const;
        if ((accountHeld() !== undefined || wakeHeld() !== undefined) && (probe === undefined || !probe())) return 'held' as const;
        if (push.brief && channelPushOf(serving, id)?.brief !== true) return 'skip' as const;
        // The exposure claim (rfc-event-comms §3, E6), immediately before the frame can carry the
        // body: on an active root only its creator pushes the body; any other push carries a pointer.
        // A brief's own channel marker fences its full body. Only its explicit consumer read
        // seals the launch-bound receipt; the ordinary carrier must never seal it here.
        const exposure = push.brief ? { kind: 'legacy' as const }
          : exposeBody({ dropDir: dropDir, root: serving.root, session: serving.session, seat: serving.seat, msgId: id }, 'channel', serving.home);
        heldExposure = exposure;
        if (exposure.kind === 'pointer') push.content = exposurePointer(id, queuePlaceOf(dropDir, id)?.seq ?? null);
        // A legacy body another carrier already handed over (a socket frame that won the race with
        // this arrival) is not pushed again: the notification is the ID-only wake asking the seat to
        // read the drop before acknowledging it. Stamped copies and owned exposures keep their paths.
        const carriedBefore = !push.brief && exposure.kind === 'legacy'
          && carrierDeliveryOf(dropDir, id, { to: serving.seat, root: serving.root, session: serving.session }, serving.home) !== null;
        if (carriedBefore) push.content = carriedPointer(id, serving.seat);
        // E7b: a stamped record's copy is numbered immediately before the line leaves; a history
        // that cannot be written sends nothing now, and the redelivery pass offers it again. The
        // copy's entry is its push and emitted marker in one: no marker file is written beside it.
        // An unstamped record's push marker, written after the abort check, is its emitted marker.
        // The Claude adapter §2.2: the copy carries a fresh offer token in its meta, kept beside the
        // copy's number with this listener's key. The token is the only thing an ack can prove by.
        let offer: string | null = null;
        if (channelAborted(dropDir, id)) return 'skip' as const;
        if (!push.brief && recordStampAt(dropDir, id) === true) {
          offer = serving.listenerKey === undefined ? null : newOfferToken();
          const n = takeCopyNumber(dropDir, id, 'channel', Date.now(), offer === null || serving.listenerKey === undefined ? undefined : { token: offer, listener: serving.listenerKey });
          if (n === null) return 'skip' as const;
          push.content = wrapCopy(push.content, id, n, push.sender, offer === null ? undefined : channelAckLine(id));
        } else if (!recordChannelPush(dropDir, { v: 1, kind: 'channel-push', id, at: new Date().toISOString() })) return 'skip' as const;
        // No marker keeps the token: only the copy's private history entry does.
        write(JSON.stringify({ jsonrpc: '2.0', method: CHANNEL_METHOD, params: { content: push.content, meta: offer === null ? push.meta : { ...push.meta, offer } } }));
        const marked = serving.channelMark
          ? serving.channelMark(dropDir, id)
          : markChannelNotified(dropDir, id);
        if (!marked) return 'uncertain' as const;
        // E3: the frame was written; the read is sealed through this hand-over's own claim only.
        const delivered = { dropDir: dropDir, id, root: serving.root, session: serving.session, seat: serving.seat, home: serving.home, via: 'channel' };
        if (!push.brief && exposure.kind === 'expose') exposure.settle('yes', (owner) => recordDeliveredBody({ ...delivered, owner }));
        else if (!push.brief && exposure.kind === 'legacy' && !carriedBefore) recordDeliveredBody(delivered);
        return 'pushed' as const;
      });
      // A commit that returned before the frame was written exposed nothing: give the claim back.
      if (committed === 'skip' && heldExposure !== null && (heldExposure as { kind: string }).kind === 'expose') {
        (heldExposure as Extract<ReturnType<typeof exposeBody>, { kind: 'expose' }>).settle('no', () => false);
      }
      if (committed === 'placement') return waitForPlacement(id, probe);
      if (committed === 'busy') {
        seen.delete(id);
        scheduleRetry(id);
        return 'retry';
      }
      if (committed === 'held') {
        seen.delete(id);
        return 'held';
      }
      gaveUp.delete(id);
      const pending = retryTimer.get(id);
      if (pending !== undefined) {
        clearTimeout(pending);
        retryTimer.delete(id);
      }
      retryCount.delete(id);
      return 'done';
    } finally {
      closeMemo();
    }
  };
  /** Names already listed, with the mtime they had when they were first seen. A later pass
   *  lists the folder and stats each name; it parses only a name that is new or whose mtime
   *  changed. A seen file is never read again. A busy commit is not entered here. */
  const known = new Map<string, number>();
  /** An id-named file whose body is not a channel record, remembered with the mtime that was
   *  rejected. That pair is not read or verified again until the mtime changes. */
  const rejected = new Map<string, number>();
  /** Names waiting for one read. The value is the mtime, or -1 when this pass has not stated it.
   *  One name is read per turn so a flood of bad files cannot hold the loop. */
  const waiting = new Map<string, number>();
  /** Watch names that arrived while the prime listing was still running. They are parsed once
   *  the prime has finished, not folded into the names the prime already found. */
  const queued: string[] = [];
  const remember = (name: string, mtime: number, outcome: 'done' | 'retry' | 'rejected' | 'held'): void => {
    if (outcome === 'rejected') rejected.set(name, mtime);
    if (outcome === 'done' || outcome === 'rejected') known.set(name, mtime);
  };
  const scheduleDrain = (): void => {
    if (drainTimer !== null || stopped || waiting.size === 0) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      if (stopped || halted()) return;
      const next = waiting.entries().next();
      if (next.done) return;
      const [name, listed] = next.value;
      waiting.delete(name);
      let mtime = listed;
      if (mtime < 0) {
        try {
          const stat = lstatSync(join(seatFolderOf(serving.dropDir, name), name));
          if (!stat.isFile()) {
            if (waiting.size > 0) scheduleDrain();
            return;
          }
          mtime = stat.mtimeMs;
        } catch {
          if (waiting.size > 0) scheduleDrain();
          return;
        }
      }
      if (known.get(name) !== mtime && rejected.get(name) !== mtime) {
        try {
          remember(name, mtime, pushOne(name));
        } catch {
          // A bad body that throws is still one rejection. It is not read again at this mtime.
          remember(name, mtime, 'rejected');
        }
      }
      if (waiting.size > 0) scheduleDrain();
    }, 0);
  };
  /** The whole inbox, by name: the startup prime remembers what is already there and pushes
   *  nothing, and every later pass parses only names that were not in that memory. */
  const tick = (): void => timePhase('inbox inventory', () => {
    if (halted()) return;
    void serving.placement?.prepare();
    // E7b revision 3: the seat's two folders are one inbox (a record lives in one of them).
    const entries: { folder: string; name: string }[] = [];
    for (const folder of seatListingDirs(serving.dropDir)) {
      try {
        for (const name of readdirSync(folder)) entries.push({ folder, name });
      } catch {
        // A folder that cannot be listed holds nothing this tick.
      }
    }
    const present = new Set<string>();
    const changed: { name: string; mtime: number }[] = [];
    for (const { folder: dropDir, name } of entries) {
      present.add(name);
      let mtime = 0;
      try {
        const stat = lstatSync(join(dropDir, name));
        if (!stat.isFile()) continue;
        mtime = stat.mtimeMs;
      } catch {
        continue;
      }
      const prior = known.get(name);
      if (prior === mtime) continue;
      // The prime remembers every name and pushes nothing. After that, a message is remembered
      // only once its push has settled, so a busy lock is tried again. Anything else is remembered
      // now and not parsed.
      if (!primed || !messageNameOk(name)) {
        known.set(name, mtime);
        continue;
      }
      changed.push({ name, mtime });
    }
    for (const name of known.keys()) {
      if (!present.has(name)) {
        known.delete(name);
        rejected.delete(name);
        waiting.delete(name);
      }
    }
    if (!primed) {
      primed = true;
      armFolder();
      return;
    }
    armFolder();
    for (const item of changed) {
      if (rejected.get(item.name) === item.mtime) {
        known.set(item.name, item.mtime);
        continue;
      }
      waiting.set(item.name, item.mtime);
    }
    scheduleDrain();
  });
  /** One named file from the folder watch. It is parsed only when it is new or its mtime
   *  changed. A rejected name and mtime is not read again. The rest of the inbox is not listed. */
  const noteFile = (name: string): void => {
    if (name.endsWith('.pending')) {
      const id = name.slice(0, -'.pending'.length);
      if (!halted() && primed && messageNameOk(id) && serving.brief?.claim()?.id === id) pushOne(id);
      return;
    }
    if (halted() || !messageNameOk(name)) return;
    let mtime = 0;
    try {
      const stat = lstatSync(join(seatFolderOf(serving.dropDir, name), name));
      if (!stat.isFile()) return;
      mtime = stat.mtimeMs;
    } catch {
      return;
    }
    if (known.get(name) === mtime || rejected.get(name) === mtime || waiting.get(name) === mtime) return;
    if (!primed) {
      if (!queued.includes(name)) queued.push(name);
      return;
    }
    // A named event is queued for one read. It does not wait for the idle pass, and it does
    // not read the body on this turn.
    waiting.set(name, mtime);
    scheduleDrain();
  };
  /** Names only: a readdir, and a queue of each message name not already known or rejected.
   *  Seen names are not stated and not parsed. The reads happen one per turn. */
  /** The folders' stamp at the last names pass that left no name waiting; see `namesPass`. */
  let namesStamp: string | null = null;
  const namesPass = (): void => {
    if (halted() || !primed) return;
    const folders = seatListingDirs(serving.dropDir);
    // A folder whose inode and mtime stand as they were at a pass that left no name waiting
    // holds no new name, and is not listed again. A stamp under a second old is never trusted:
    // a coarse clock could hide an entry that landed after it.
    let stamp: string | null = '';
    for (const folder of folders) {
      let stat;
      try {
        stat = statSync(folder);
      } catch {
        stamp += '-;';
        continue;
      }
      if (Date.now() - stat.mtimeMs < 1_000) {
        stamp = null;
        break;
      }
      stamp += `${stat.ino}:${stat.mtimeMs};`;
    }
    if (stamp !== null && stamp === namesStamp) return;
    const names: string[] = [];
    for (const folder of folders) {
      try {
        names.push(...readdirSync(folder));
      } catch {
        // A folder that cannot be listed adds no name this pass.
      }
    }
    let queuedAny = false;
    for (const name of names) {
      if (name.endsWith('.pending')) noteFile(name);
      if (known.has(name)) continue;
      queuedAny = true;
      if (waiting.has(name)) continue;
      if (!messageNameOk(name)) {
        known.set(name, 0);
        continue;
      }
      waiting.set(name, -1);
    }
    namesStamp = queuedAny ? null : stamp;
    scheduleDrain();
  };
  /** One burst may list the folder once. The watcher stays open, so an event that names a file
   *  still parses that file and does not wait for the listing. */
  const listBurst = (): void => {
    if (stopped || pulse !== null) return;
    pulse = setTimeout(() => {
      pulse = null;
      if (stopped) return;
      namesPass();
    }, 50);
  };
  /** One watch on the drop folder. An event that names a file parses that file at once. An event
   *  with no name lists the folder once, and the watch stays open. A watch that cannot start, or
   *  that later errors, does that same one listing and then arms again. */
  const armFolder = (): void => {
    if (stopped) return;
    for (const at of seatListingDirs(serving.dropDir)) {
      if (folders.has(at)) continue;
      if (at !== serving.dropDir && heldAt(at).kind !== 'folder') {
        awaitFolder(at);
        continue;
      }
      armOne(at);
      const waiter = awaiting.get(at);
      if (waiter !== undefined) {
        awaiting.delete(at);
        waiter.close();
      }
    }
  };
  /** Watches the nearest existing folder above `at` (at most the tree's own folder, three levels
   *  up). Any change there arms again and lists the names once, so a record that landed before the
   *  new folder's watch opened is still read now. */
  const awaitFolder = (at: string): void => {
    if (stopped || awaiting.has(at)) return;
    let parent = dirname(at);
    for (let up = 0; up < 2 && heldAt(parent).kind !== 'folder'; up += 1) parent = dirname(parent);
    if (heldAt(parent).kind !== 'folder') return;
    try {
      const watcher = watch(parent, () => {
        if (stopped || awaiting.get(at) !== watcher) return;
        awaiting.delete(at);
        watcher.close();
        armFolder();
        namesPass();
      });
      watcher.on('error', () => {
        if (awaiting.get(at) === watcher) awaiting.delete(at);
        try {
          watcher.close();
        } catch {
          // The watch is already closed.
        }
      });
      awaiting.set(at, watcher);
    } catch {
      // No watch: the names pass and the next tick still arm the folder.
    }
  };
  const armOne = (at: string): void => {
    try {
      const watcher = watch(at, (_event, filename) => {
        if (stopped) return;
        const name = typeof filename === 'string' ? filename : '';
        if (name === '') {
          listBurst();
          return;
        }
        if (pulse !== null) {
          clearTimeout(pulse);
          pulse = null;
        }
        noteFile(name);
      });
      folders.set(at, watcher);
      watcher.on('error', () => {
        if (folders.get(at) === watcher) folders.delete(at);
        try {
          watcher.close();
        } catch {
          // The watch is already closed.
        }
        listBurst();
      });
    } catch {
      folders.delete(at);
    }
  };
  const every = (ms: number): void => {
    if (stopped) return;
    if (timer !== null) clearInterval(timer);
    timer = setInterval(tick, ms);
  };
  const namesEvery = (): void => {
    if (stopped) return;
    if (namesTimer !== null) clearInterval(namesTimer);
    namesTimer = setInterval(namesPass, options.namesMs ?? CHANNEL_TICK_MS);
  };
  // The watch is open before the prime, so a file that lands during the listing is queued and
  // parsed once the prime finishes. The prime itself pushes nothing that was already there.
  armFolder();
  tick();
  // The launch wrote its record before this server started. Its later channel request is the
  // one exception to priming old mail: only the current claim's requested brief is offered.
  const startupBrief = serving.brief?.claim();
  if (startupBrief !== null && startupBrief !== undefined) noteFile(`${startupBrief.id}.pending`);
  const arrived = queued.splice(0);
  for (const name of arrived) noteFile(name);
  console.error('team mcp serve: channel primed');
  // Without a bus the folder watch pushes the file the event names as it lands. A names-only
  // listing on the short cadence parses only a name not seen before, so a drop the watcher did
  // not name is still delivered then. The whole folder, including mtime changes, is the slower pass.
  // With a bus, each `message.arrived` routed to this seat pushes its one record at once, and
  // the inbox is read whole only on the slow safety pass, for a sender that could not reach the bus.
  namesEvery();
  every(options.fallbackMs ?? CHANNEL_IDLE_MS);
  // rfc-event-comms E7b (R3.4): the one re-send scheduler (src/queue/resend.ts), run here for this
  // server's one seat, because only this process can write to the seat's session. It offers only
  // while the shared ownership rule gives the seat to this server (`channelOwnsSeat`: the seat's
  // resolved walk takes the channel, and this listener is the live level-3 channel server); the
  // watch offers otherwise. Each attempt is reserved durably and exclusively before it is
  // dispatched, so the watch and this server never dispatch one attempt twice. An offer retires
  // the record's channel attempt (any markers move into its history) and pushes the next numbered
  // copy.
  let resending = false;
  const ownsSeat = async () => {
    const team = serving.loadTeam();
    if (team === null) return null;
    const { permittedEventLegs } = await import('../commands/send.ts');
    const legs = permittedEventLegs({ dir: join(serving.root, '.agents'), root: serving.root, home: serving.home, session: serving.session, seat: serving.seat, team, now: () => new Date() });
    const declared = team.seats.find((one) => one.name === serving.seat);
    // The Claude adapter (§2.3): on an active root this server's push of each new arrival is the
    // channel offer; an offer that stays unsettled for 90 s makes the seat unproven, and the
    // watch's pointer follows on the first empty idle prompt. This server re-offers on the
    // channel, numbered, on the ordinary capped backoff, what no pointer can be counted on for:
    // an offer that never reached this listener (a send's channel leg that gave up before any
    // push, or a push an earlier listener made), and its own push once it is overdue, because a
    // pane that never shows an empty prompt takes no pointer at all (`reofferHere`).
    const adapter = claudeAdapterRoot(declared?.cli ?? 'claude-code', serving.root, serving.home, declared?.webhook !== undefined);
    const owns = channelOwnsSeat({ dropDir: serving.dropDir, root: serving.root, session: serving.session, seat: serving.seat, walkTakesChannel: legs.channel });
    return { owned: adapter ? 'given-up' as const : owns, channelOnly: legs.channel && legs.pointer === false,
      vendor: declared?.vendor, lead: serving.seat === team.orchestrator || serving.seat === team.operator };
  };
  const reofferHere = (folder: string, id: string, nowMs: number, arrived: number): boolean => channelOfferStartedGivenUp(folder, id)
    || liveChannelCopy(folder, id)?.listener !== serving.listenerKey
    // A process running without the channel flag cannot take the line: only the pointer can help.
    || (channelOfferOverdue(folder, id, nowMs, arrived) && !channelFlagDropped(serving.root, serving.session, serving.seat));
  /** The re-offer's line in the delivery history, so `team trace` shows the retry. It says what is
   *  known: the line was offered again and no receipt stands. Best effort: a record that does not
   *  read, or a store that takes no line, never stops the offer. */
  const noteReoffer = (folder: string, id: string, key: KeyObject): void => {
    try {
      const looked = readSealedRecord(join(folder, id));
      if (!looked.ok || looked.sealed === null) return;
      const auth = recordAuthOfSealed(looked.sealed, key);
      if (auth.kind !== 'ok') return;
      const payload = auth.value.payload;
      appendHistory(serving.project, serving.root, serving.home, {
        ts: new Date().toISOString(),
        from: payload.from,
        to: serving.seat,
        body: payload.body,
        id,
        thread: payload.thread,
        outcome: 'awaiting receipt',
        note: 'not acknowledged; re-sent on the channel',
        via: 'channel',
      });
    } catch {
      // The offer stands without its line.
    }
  };
  const redeliverPass = (): void => {
    if (halted() || resending) return;
    const held = accountHeld();
    if (held !== undefined && !accountQuotaProbeDue(held, Date.now())) return;
    const keyNow = messageKeyState(serving.home);
    if (keyNow.kind !== 'key') return;
    resending = true;
    const base = { dropDir: serving.dropDir, context: { to: serving.seat, root: serving.root, session: serving.session, ...leadOf(serving) }, key: keyNow.key, agentsDir: join(serving.root, '.agents') };
    void (async () => {
      await serving.placement?.prepare();
      if (halted()) return;
      const route = await ownsSeat();
      if (route === null || route.owned === false) return;
      const refusal = wakeHeld();
      const account = accountHeld();
      if ((account !== undefined || refusal !== undefined) && !route.channelOnly) return;
      if (account !== undefined && !accountQuotaProbeDue(account, Date.now())) return;
      const probe = refusal === undefined ? null
        : refusalProbeOf(refusal, limitContextOf(serving.stateDir, serving.session, serving.seat, Date.now(), route.vendor));
      if (account === undefined && refusal !== undefined && probe === null) return;
      const probing = account !== undefined || probe !== null;
      const seat = route.owned === 'given-up' && !probing ? { ...base, admit: reofferHere } : base;
      if (timePhase('retry inventory', () => resendCandidates(seat, Date.now())).length === 0) return;
      await resendPass(seat, Date.now(), async (name) => {
        const folder = seatFolderOf(serving.dropDir, name);
        if (probing) {
          const lock = acquireSeatLock(serving.stateDir, serving.session, serving.seat);
          if (!('release' in lock)) return null;
          try {
            if (wakePauseOf(readState(serving.stateDir), serving.seat, route.lead) !== null) return null;
            let claim: () => boolean;
            if (account !== undefined && scope !== undefined) {
              claim = () => claimAccountQuotaProbe(serving.home, scope, account.since, Date.now());
            } else {
              const still = wakeHeld();
              if (refusal === undefined || still?.launch !== refusal.launch || still.since !== refusal.since || still.key !== refusal.key) return null;
              const fresh = refusalProbeOf(still, limitContextOf(serving.stateDir, serving.session, serving.seat, Date.now(), route.vendor));
              if (fresh === null || accountHeld() !== undefined) return null;
              claim = () => accountHeld() === undefined && claimLimitWake(serving.dropDir, fresh.wall, Date.now(), fresh.renewAfter);
            }
            if (!retireChannelAttempt(folder, name, Date.now())) return null;
            seen.delete(name);
            pushOne(name, claim);
          } finally {
            lock.release();
          }
        } else {
          if (!retireChannelAttempt(folder, name, Date.now())) return null;
          seen.delete(name);
          pushOne(name);
        }
        if (!channelNotified(folder, name)) return null;
        noteReoffer(folder, name, keyNow.key);
        return 'channel';
      }, 'channel', probing ? 1 : undefined);
    })().catch(() => undefined).finally(() => {
      resending = false;
    });
  };
  redeliverTimer = setInterval(redeliverPass, options.redeliverMs ?? CHANNEL_REDELIVER_MS);
  // A dropped or absent bus is dialled again with a doubling wait, so a seat that fell back to
  // its poll returns to events when the bus comes back, without a server restart.
  subscription = followBusRetrying(serving.root, { seat: serving.seat, kinds: ['message.arrived'], skipBacklog: true }, {
    onUp: () => {
      logLine(serving.stateDir, 'mcp channel', serving.seat, 'bus subscription up');
      every(options.safetyMs ?? CHANNEL_SAFETY_MS);
      // Whatever arrived while the bus was away is read once now, not on the next safety pass.
      tick();
    },
    onEvent: (event) => {
      const received = new Date();
      if (timePhase('install check', halted)) return;
      const payload = event.payload;
      if (payload.kind !== 'message.arrived' || payload.to !== serving.seat || payload.session !== serving.session) return;
      if (!MESSAGE_ID.test(payload.record_id)) return;
      const started = performance.now();
      let outcome: ReturnType<typeof pushOne> | 'error' = 'error';
      try {
        outcome = pushOne(payload.record_id);
      } finally {
        const elapsed = Math.round(performance.now() - started);
        const folder = seatFolderOf(serving.dropDir, payload.record_id);
        const marker = channelNotified(folder, payload.record_id) ? 'notified'
          : channelAborted(folder, payload.record_id) || channelPushHeld(folder, payload.record_id) ? 'held' : 'absent';
        // The bus event keeps the signed record's timestamp. The log prefix is this listener's
        // receipt time, separated from the attempt's elapsed time and its final marker.
        logLine(serving.stateDir, 'mcp channel', serving.seat,
          `bus received ${payload.record_id} seq=${payload.seq} record_at=${payload.ts} attempt_ms=${elapsed} result=${outcome} marker=${marker}`, received);
      }
    },
    onDown: () => {
      logLine(serving.stateDir, 'mcp channel', serving.seat, 'bus subscription down');
      every(options.fallbackMs ?? CHANNEL_IDLE_MS);
    },
  }, {
    home: serving.home,
    ...(options.follow === undefined ? {} : { follow: options.follow }),
    ...(options.retryMinMs === undefined ? {} : { minMs: options.retryMinMs }),
    ...(options.retryMaxMs === undefined ? {} : { maxMs: options.retryMaxMs }),
  });
  return stop;
}

/** The `ack` tool: the signed read receipt `team ack` writes, marked `read_by: channel`. */
function ackTool(args: unknown, serving: Serving): unknown {
  if (!serving.channel) return toolError('ack is served only by a channel inbox');
  const id = typeof args === 'object' && args !== null ? (args as Record<string, unknown>).id : undefined;
  if (typeof id !== 'string' || !MESSAGE_ID.test(id)) return toolError('ack needs the message id from the notification meta');
  if (!inboxFolderHeld(serving.root, serving.session, serving.seat)) {
    return toolError('the inbox folder is not a real folder: a link or a file stands in its path');
  }
  const dropDir = seatFolderOf(serving.dropDir, id);
  const looked = readSealedRecord(join(dropDir, id));
  if (!looked.ok || looked.sealed === null) return toolError(`no message ${id} is waiting in this inbox`);
  // The complete raw payload is authenticated before any field is read or any receipt written.
  const key = messageKeyState(serving.home);
  if (key.kind !== 'key') return toolError('no message key; nothing was acknowledged');
  const auth = recordAuthOfSealed(looked.sealed, key.key);
  if (auth.kind === 'shape') return toolError(`message ${id} is not a signed record`);
  if (auth.kind === 'tampered') return toolError(`message ${id} does not verify with this home's key`);
  if (auth.kind === 'unsupported') return toolError(`message ${id} is signed, and this version cannot read it: ${auth.reason}`);
  const payload = auth.value.payload;
  if (payload.id !== id) return toolError(`no message ${id} is waiting in this inbox`);
  if (payload.to !== serving.seat || payload.session !== serving.session || !sameFolder(payload.root, serving.root)) {
    return toolError(`message ${id} is not addressed to this inbox`);
  }
  // A client's record on a plain grant is acknowledged by the seat it is addressed to (checked
  // above), as any message is: the receipt is that seat's own read and grants the client nothing.
  // A bundle grant's record is admitted by the gate `team ack` runs, and written under its lock.
  let bundle: Extract<BundleAckGate, { ok: true }> | null = null;
  if (payload.from_client !== undefined) {
    const origin = readClientThreadGrant(serving.home, payload.from_client.grant_id);
    if (!origin.ok) return toolError(`message ${id}: its client grant does not verify: ${origin.why}`);
    if (origin.kind === 'bundle') {
      const gate = bundleAckGate(serving.home, { grant: origin.grant, signature: origin.signature }, payload, serving.root, serving.session, serving.seat, () => new Date());
      if (!gate.ok) return toolError(`message ${id}: ${gate.why}`);
      bundle = gate;
    }
  }
  if (isGeneralBriefRecord(payload)) {
    if (!channelNotified(dropDir, id)) return toolError(`message ${id} is the general seat brief; use inbox_read unless its channel notification was delivered`);
    const stale = serving.alive?.();
    if (stale !== undefined && stale !== null) return toolError(stale);
    const claim = serving.brief?.claim();
    if (claim === null || claim === undefined || serving.brief?.epoch !== claim.epoch
      || claim.id !== id || claim.incarnation !== payload.incarnation || claim.sha256 !== payload.brief_sha256) {
      return toolError('the general seat brief has been superseded by a later delivery');
    }
    // The consumer explicitly acknowledged the body this channel carried. Read under exactly
    // this launch's claim and epoch, including the reader's final recheck before its receipt.
    const read = readMessage({ dropDir, root: serving.root, session: serving.session, seat: serving.seat },
      id, serving.home, serving.brief);
    if (!read.ok && read.served !== 'already-served') return toolError(read.reason);
    return toolText(JSON.stringify({ acknowledged: id, written: true }));
  }
  // The record is verified now; the declaration is looked at again immediately before the receipt
  // is written, so a seat stopped while its record was being read acknowledges nothing.
  const staleNow = serving.alive?.();
  if (staleNow !== undefined && staleNow !== null) return toolError(staleNow);
  const publish = () => publishRecordRead({
    dropDir: dropDir,
    id,
    to: serving.seat,
    root: serving.root,
    session: serving.session,
    home: serving.home,
    key: key.key,
    at: new Date().toISOString(),
    readBy: CHANNEL_READ_BY,
    lead: serving.team.orchestrator,
    ...(serving.brief?.epoch === undefined ? {} : { epoch: serving.brief.epoch }),
  });
  let outcome: ReturnType<typeof publishRecordRead>;
  if (bundle === null) {
    outcome = publish();
  } else {
    const settled = bundle.under(publish);
    if (!settled.ok) return toolError(`${id}: not acknowledged: ${settled.why}`);
    outcome = settled.value;
  }
  if (outcome.kind === 'held') {
    return toolError(`${id}: not acknowledged: the ${outcome.status} receipt name is held by a file that does not verify for this message`);
  }
  if (outcome.kind === 'unwritten') {
    return toolError(`${id}: not acknowledged: the read receipt could not be written; call ack again`);
  }
  // The Claude adapter §2.2: an ack carrying the offer of a channel copy this listener pushed
  // proves the channel reaches the session; any other ack settles and proves nothing.
  const offer = typeof args === 'object' && args !== null ? (args as Record<string, unknown>).offer : undefined;
  if (serving.listenerKey !== undefined && offer !== undefined) proveOffer(dropDir, id, offer, serving.listenerKey, { root: serving.root, session: serving.session, seat: serving.seat, key: key.key });
  return toolText(JSON.stringify({ acknowledged: id, written: outcome.kind === 'published' }));
}

async function callToolTalky(name: string, args: unknown, serving: Serving): Promise<unknown> {
  const env = serving.env ?? process.env;
  const lite = isLite({ home: serving.home, root: serving.root, env, team: serving.team });
  const sockPath = defaultTalkySocket(serving.home, env);
  const addr = talkySeatAddress(serving.seat, serving.project);
  const epoch = await resolveLiveSeatEpoch({
    sockPath,
    root: serving.root,
    session: serving.session,
    team: serving.project,
    seat: serving.seat,
    lite,
  });
  const bearerToken = bearerTokenForSeat(serving.root, serving.session, serving.seat, env);

  if (name === 'inbox_check') {
    const res = await tryTalkyCarrierDrops({
      sockPath,
      carrierRequired: true,
      seat: addr,
      epoch,
      lite,
      ...(bearerToken === undefined ? {} : { bearerToken }),
    });
    if (res.kind !== 'unread') {
      return toolError(res.kind === 'refused' ? res.why : res.reason);
    }
    const unread = res.messages.map((m) => ({
      id: m.messageId,
      from: m.from,
      ts: m.sentAt,
      bytes: Buffer.byteLength(m.text, 'utf8'),
      sender_attribution: 'unverified_claim',
      ...(m.proven === undefined ? {} : { proven: m.proven }),
      seq: m.seq,
    }));
    return toolText(JSON.stringify({ unread }));
  }

  if (name === 'inbox_read') {
    const id = typeof args === 'object' && args !== null ? (args as Record<string, unknown>).id : undefined;
    if (typeof id !== 'string') return toolError('inbox_read needs a string id');
    const res = await tryTalkyCarrierDrops({
      sockPath,
      carrierRequired: true,
      seat: addr,
      epoch,
      lite,
      ...(bearerToken === undefined ? {} : { bearerToken }),
    });
    if (res.kind !== 'unread') {
      return toolError(res.kind === 'refused' ? res.why : res.reason);
    }
    const match = res.messages.find((m) => m.messageId === id || m.messageId.startsWith(id));
    if (match === undefined) {
      const carrier = createTalkyCarrier(sockPath, { lite });
      const hist = await carrier.history(addr, epoch, bearerToken);
      if (hist.ok && hist.messages.some((m) => m.messageId === id || m.messageId.startsWith(id))) {
        return toolText(`${id}: already read`);
      }
      return toolError(`${id}: message not found on talky hub`);
    }
    const acked = await tryTalkyCarrierAck({
      sockPath,
      carrierRequired: true,
      seat: addr,
      epoch,
      messageIds: [match.messageId],
      lite,
      ...(bearerToken === undefined ? {} : { bearerToken }),
    });
    if (acked.kind !== 'acked') {
      return toolError(acked.kind === 'refused' ? acked.why : acked.reason);
    }
    const others = res.messages.filter((m) => m.messageId !== match.messageId);
    const tail = others.length === 0
      ? '[inbox: nothing else waits]'
      : `[inbox: ${String(others.length)} more waiting: ${others.map((m) => m.messageId).join(', ')}]`;
    return toolText(`from ${match.from}\n\n${match.text}\n\n${tail}`);
  }

  if (name === 'ack') {
    const id = typeof args === 'object' && args !== null ? (args as Record<string, unknown>).id : undefined;
    if (typeof id !== 'string') return toolError('ack needs a string id');
    const res = await tryTalkyCarrierAck({
      sockPath,
      carrierRequired: true,
      seat: addr,
      epoch,
      messageIds: [id],
      lite,
      ...(bearerToken === undefined ? {} : { bearerToken }),
    });
    if (res.kind !== 'acked') {
      return toolError(res.kind === 'refused' ? res.why : res.reason);
    }
    return toolText(JSON.stringify({ acknowledged: id, written: true }));
  }

  return toolError(`unknown tool ${JSON.stringify(String(name))}`);
}

/** One `tools/call` body. Tool faults are results with `isError`, not JSON-RPC errors. */
function callTool(params: unknown, serving: Serving, signal?: AbortSignal): unknown {
  // A server that lost its seat, or whose launch was superseded, serves nothing: every tool —
  // list, read and receipt alike — refuses before it touches the inbox.
  const stale = serving.alive?.();
  if (stale !== undefined && stale !== null) return toolError(stale);
  if (typeof params !== 'object' || params === null) return toolError('tools/call needs an object with a name');
  const named = params as Record<string, unknown>;
  const name = named.name;
  const args = named.arguments;
  if (name === REMOTE_CHECK_TOOL) return serving.remoteCheck === undefined
    ? toolError('the inbox server cannot prove its bound seat; nothing was run')
    : runInboxRemoteCheck(args, serving.remoteCheck, signal);
  if (isMailTool(name)) return serving.mail === undefined ? toolError('the inbox server cannot prove its bound seat; nothing was written') : runInboxMail(name, args, serving.mail);
  if (isTalkyCarrierEnabled({ home: serving.home, root: serving.root, team: serving.team, env: serving.env ?? process.env }) && typeof name === 'string') {
    return callToolTalky(name, args, serving);
  }
  if (name === 'inbox_check') {
    if (!inboxFolderHeld(serving.root, serving.session, serving.seat)) {
      return toolError('the inbox folder is not a real folder: a link or a file stands in its path');
    }
    const listing = inboxListing(serving);
    const text = JSON.stringify(listing);
    return listing.unread.length === 0 && listing.unserved !== undefined ? toolError(text) : toolText(text);
  }
  if (name === 'inbox_read') {
    const id = typeof args === 'object' && args !== null ? (args as Record<string, unknown>).id : undefined;
    if (typeof id !== 'string') return toolError('inbox_read needs a string id');
    if (!inboxFolderHeld(serving.root, serving.session, serving.seat)) {
      return toolError('the inbox folder is not a real folder: a link or a file stands in its path');
    }
    const read = readMessage(
      { dropDir: serving.dropDir, root: serving.root, seat: serving.seat, session: serving.session, lead: serving.team.orchestrator },
      id,
      serving.home,
      serving.brief,
      // Read again by the reader itself, after the record is verified and before its receipt is
      // written, and once more before the body is handed back: the declaration that was true
      // when the call started can change while a signed record is read.
      () => serving.alive?.() ?? null,
    );
    if (!read.ok) {
      if (read.served === 'already-served') {
        const key = messageKeyState(serving.home);
        if (key.kind === 'key') {
          const settled = settledReadOf(
            serving.dropDir,
            id,
            { to: serving.seat, root: serving.root, session: serving.session, lead: serving.team.orchestrator },
            key.key,
          );
          if (settled !== null) return toolText(alreadyReadSentence(id, settled.at, settled.readBy, serving.team.seats.map((one) => one.name)));
        }
      }
      // A drop an earlier build wrote is refused like any file that is not a record, but it is not
      // a record that could have been admitted: it is not raised to the owner. A record-shaped file
      // that fails — tampered, truncated or foreign — keeps its refusal and its event.
      const legacy = read.refusal?.rule === 'shape' && legacyDropAt(read.refusal.path);
      if (read.refusal !== undefined && !legacy) {
        // The owner hears the rule and the object, never the record's content.
        raiseRefusalEvent({
          project: serving.project,
          root: serving.root,
          home: serving.home,
          session: serving.session,
          kind: 'record.invalid',
          rule: read.refusal.rule,
          object: { id: read.refusal.id, seat: read.refusal.seat, path: read.refusal.path },
        });
      }
      return toolError(read.reason);
    }
    return toolText(`${read.body}\n\n${inboxTail(serving, id)}`);
  }
  if (name === 'ack') return ackTool(args, serving);
  return toolError(`unknown tool ${JSON.stringify(String(name))}`);
}

type InboxListing = {
  unread: InboxMessage[];
  unserved?: { reason: string; count: number }[];
  registration?: 'unrecorded' | 'unreadable';
  retired_launch_briefs?: number;
  scope?: { seat: string; session: string; root: string; epoch: string | null };
  notice?: string;
};

/** This is an observation of the native registration, never proof that the vendor has no
 * entry. A running, admitted server still serves its own mail when that observation is absent. */
function nativeInboxObservation(serving: Serving): 'unrecorded' | 'unreadable' | undefined {
  const seat = serving.team.seats.find(one => one.name === serving.seat);
  const inbox = seat === undefined ? undefined : profileFor(seat.cli)?.mcpInbox;
  if (!inbox?.add || inbox.target !== null || inbox.file !== null) return undefined;
  try {
    const registered = readState(serving.stateDir).sessions[serving.session]?.registered_inboxes?.[serving.seat];
    if (!registered || typeof registered.command !== 'string' || registered.command === ''
      || !Array.isArray(registered.args) || registered.args.length === 0) return 'unrecorded';
  } catch { return 'unreadable'; }
  return undefined;
}

/** Only metadata about omitted files is reported. Their bodies, ids and foreign scope values
 * remain withheld, and neither a receipt nor a wake is produced by this diagnostic. */
function inboxListing(serving: Serving, exclude?: string): InboxListing {
  const counts = new Map<string, number>();
  let retired = 0;
  const note = (reason: string): void => { counts.set(reason, (counts.get(reason) ?? 0) + 1); };
  const unread = inQueueOrder(listUnread(
    serving.dropDir,
    { to: serving.seat, root: serving.root, session: serving.session, lead: serving.team.orchestrator },
    serving.home,
    undefined,
    undefined,
    {
      includes: id => id !== exclude,
      unserved: finding => {
        if (finding.kind === 'retired-brief') { retired++; return; }
        note(finding.kind === 'scope-mismatch'
          ? `scope mismatch (${finding.fields.join(', ')})`
          : finding.kind === 'legacy' ? 'legacy unsigned text' : 'inbox could not be fully read');
      },
    },
  ).filter(message => {
    if (!legacyDropAt(join(seatFolderOf(serving.dropDir, message.id), message.id))) return true;
    note('legacy unsigned text');
    return false;
  }));
  const registration = nativeInboxObservation(serving);
  if (counts.size === 0 && registration === undefined && retired === 0) return { unread };
  const notices: string[] = [];
  if (counts.size > 0) notices.push('Inbox is not clear: files remain unserved. Ask the team lead to check the channel launch scope and repair it; no withheld message was read or acknowledged.');
  if (registration !== undefined) notices.push(registration === 'unrecorded'
    ? 'The native inbox registration is not recorded for this seat. This running server checked the bound scope shown here; ask the team lead to run team reload for the seat to refresh its registration.'
    : 'The native inbox registration record could not be read; ask the team lead to check the team state.');
  if (retired > 0) notices.push('Old launch briefs are retired, retained records, not unread work. They must not be read or woken; no receipt or wake marker was changed.');
  return {
    unread,
    ...(counts.size === 0 ? {} : { unserved: [...counts].map(([reason, count]) => ({ reason, count })) }),
    ...(registration === undefined ? {} : { registration }),
    ...(retired === 0 ? {} : { retired_launch_briefs: retired }),
    scope: { seat: serving.seat, session: serving.session, root: serving.root, epoch: serving.brief?.epoch ?? null },
    notice: notices.join(' '),
  };
}

/** The last line of an `inbox_read` reply: what else waits, so the read needs no `inbox_check`
 *  after it. A listing that fails says nothing about the inbox, and asks for the check. */
function inboxTail(serving: Serving, readId: string): string {
  try {
    const { unread: others, unserved, registration, retired_launch_briefs: retired } = inboxListing(serving, readId);
    if (unserved !== undefined) {
      return `[inbox: not clear; ${String(others.length)} readable; unserved: ${unserved.map(one => `${String(one.count)} ${one.reason}`).join('; ')}; call inbox_check and ask the team lead to repair]`;
    }
    if (registration !== undefined) return `[inbox: ${String(others.length)} waiting; native inbox registration ${registration}; call inbox_check and ask the team lead to refresh the registration]`;
    if (retired !== undefined) {
      const waiting = others.length === 0 ? 'no active unread messages'
        : `${String(others.length)} more waiting: ${others.map(message => message.id).join(', ')}`;
      return `[inbox: ${waiting}; ${String(retired)} retired launch brief${retired === 1 ? '' : 's'} retained]`;
    }
    if (others.length === 0) return '[inbox: nothing else waits]';
    return `[inbox: ${String(others.length)} more waiting: ${others.map((message) => message.id).join(', ')}]`;
  } catch {
    return '[inbox: could not be listed; call inbox_check]';
  }
}

/** One line in, at most one line out. Notifications and blank lines write nothing. */
export function handleLine(line: string, serving: Serving): string | null;
export function handleLine(line: string, serving: Serving, prepare: (() => Promise<void>) | undefined): string | null | Promise<string | null>;
export function handleLine(line: string, serving: Serving, prepare?: () => Promise<void>): string | null | Promise<string | null> {
  const text = line.trim();
  if (text === '') return null;
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return failure(null, -32700, 'Parse error');
  }
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return failure(null, -32600, 'Invalid Request');
  }
  const record = message as Record<string, unknown>;
  const hasId = 'id' in record;
  const rawId = record.id;
  const id: RequestId = typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null;
  if (hasId && (typeof rawId !== 'string' && typeof rawId !== 'number' && rawId !== null)) {
    return failure(null, -32600, 'Invalid Request');
  }
  const method = record.method;
  if (typeof method !== 'string') return hasId ? failure(id, -32600, 'Invalid Request') : null;
  // A notification (no id): nothing the client asked to be answered. `notifications/initialized`
  // is the one every client sends after the handshake.
  if (!hasId) {
    if (method === 'notifications/cancelled' && typeof record.params === 'object' && record.params !== null) {
      const cancelled = (record.params as Record<string, unknown>).requestId;
      if (typeof cancelled === 'string' || typeof cancelled === 'number') serving.remoteCheckCalls?.get(cancelled)?.abort();
    }
    return null;
  }
  switch (method) {
    case 'initialize': {
      // The channel capability is declared only when the seat's launch enabled it. No
      // `claude/channel/permission` is ever declared: this server asks the person for nothing.
      const capabilities: Record<string, unknown> = serving.channel
        ? { tools: {}, experimental: { [CHANNEL_CAPABILITY]: {} } }
        : { tools: {} };
      return answer(id, {
        protocolVersion: negotiate(record.params),
        capabilities,
        serverInfo: { name: SERVER_NAME, version: version() },
        ...(serving.channel ? { instructions: CHANNEL_INSTRUCTIONS } : {}),
      });
    }
    case 'ping':
      return answer(id, {});
    case 'tools/list':
      return answer(id, { tools: toolList(serving) });
    case 'tools/call': {
      const remote = typeof record.params === 'object' && record.params !== null
        && (record.params as Record<string, unknown>).name === REMOTE_CHECK_TOOL;
      if (remote && serving.remoteCheckCalls?.has(id)) return failure(id, -32600, 'A remote check with this request id is already pending');
      const controller = remote ? new AbortController() : undefined;
      if (controller !== undefined) serving.remoteCheckCalls?.set(id, controller);
      const invoke = (): string | null | Promise<string | null> => {
        const result = callTool(record.params, serving, controller?.signal);
        if (controller !== undefined) return Promise.resolve(result).then(resolved => controller.signal.aborted ? null : answer(id, resolved)).finally(() => serving.remoteCheckCalls?.delete(id));
        return result instanceof Promise ? result.then((resolved) => answer(id, resolved)) : answer(id, result);
      };
      return prepare === undefined ? invoke() : prepare().then(invoke);
    }
    case 'server/discover':
      // Not an MCP method. The spec answer for an unknown method is -32601 with
      // the sentence "Method not found".
      return failure(id, -32601, 'Method not found');
    default:
      return failure(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * The root of the registered team that holds `seat`: the server's placement when no `--file` was
 * given. The folder the server started in says nothing about the team — a seat starts in a lobby,
 * which is not a work tree of any checkout — so the registry's roster is what names the team.
 * `--session` narrows between teams that hold the same seat name, and a lone holder is returned
 * even when its session differs, so the caller's own session check can name the difference.
 */
function registeredRoot(
  home: string,
  seat: string,
  session: string | undefined,
): { ok: true; root: string } | { ok: false; message: string } {
  const found = registeredRootOf(home, seat, session);
  if (found.ok) return found;
  switch (found.kind) {
    case 'unreadable':
      return { ok: false, message: `the team registry cannot be read: ${found.message}` };
    case 'none':
      return { ok: false, message: `no registered team holds seat ${JSON.stringify(seat)}; pass --file` };
    case 'ambiguous':
      return { ok: false, message: `seat ${JSON.stringify(seat)} is on ${String(found.ids.length)} registered teams (${found.ids.join(', ')}); pass --file to say which` };
  }
}

/** The one seat a session's records hold at `pane`, with the shell its launch anchored there.
 *  Null when none records the pane, or more than one does: an ambiguous pane proves nothing.
 *  The shell prefers the create-time `pane_shell`; a record written before it existed falls back
 *  to the launch identity's shell, which carries no start instant and stands at the named-pane
 *  strength (`placedAtRecordedPane` in caller.ts). Built from the same state read placement uses,
 *  so the proof and the refusal read one snapshot. */
function seatAtPaneOf(seats: Record<string, SeatState>, pane: string): SeatAtPane | null {
  const found: { name: string; seat: SeatState }[] = [];
  for (const [name, seat] of Object.entries(seats)) {
    if (seat.pane === pane) found.push({ name, seat });
  }
  if (found.length !== 1) return null;
  const { name, seat } = found[0]!;
  if (seat.pane_shell !== undefined) {
    return {
      name,
      shell: seat.pane_shell,
      from: 'create',
      ...(seat.pane_shell_start !== undefined ? { start: seat.pane_shell_start } : {}),
    };
  }
  const shell = seat.launched?.shell;
  return shell === undefined ? null : { name, shell, from: 'launched' };
}

/**
 * The state's own proof that the caller is the seat this server serves: the caller must place as
 * that seat, on the pane the state records for it in the team's session. The server is started by
 * the seat's launch line, so a process that passes another seat's arguments is refused before any
 * inbox is opened, and a seat stopped while its process survives is refused on its next call. The
 * team's session is the one read, never another session's: a seat the state records elsewhere is
 * not this server's seat, and the state's record for the served session is the only standing.
 * A pane herdr lists with no agent name yet — the window this server starts in — is placed by the
 * shell the seat's own record anchors there, through the sources read below.
 */
/** Why a placement failed: a state that cannot be read, a caller not placed yet (or a seat whose
 *  pane is not recorded yet), or a caller that is another seat or another launch's pane. */
export type PlacementMiss = 'unreadable' | 'unplaced' | 'no-pane' | 'another-pane' | 'other-seat';

export function placementOf(io: Io, stateDir: string, session: string, name: string): { ok: true } | { ok: false; why: string; kind: PlacementMiss } {
  let sessions: State['sessions'];
  try {
    sessions = readState(stateDir).sessions;
  } catch (error) {
    return { ok: false, kind: 'unreadable', why: `the team state cannot be read, so this server cannot prove its caller: ${(error as Error).message}` };
  }
  if (sessions[session] === undefined) {
    return { ok: false, kind: 'no-pane', why: `the team state records no session ${JSON.stringify(session)}, so this server cannot prove which seat started it` };
  }
  const seats = sessions[session]?.seats ?? {};
  const caller = callerOf(io, session, { seatAtPane: (pane) => seatAtPaneOf(seats, pane) });
  const verdict = callerVerdict(caller, name, { session, recordedPane: sessions[session]?.seats?.[name]?.pane });
  if (verdict.kind === 'ok') return { ok: true };
  // The caller is placed in the served session under this seat's name: the pane is what does not
  // match. A record with no pane proves no placement at all, and another pane is the seat
  // restarted elsewhere while this process lives.
  if (verdict.kind === 'no-pane') {
    return { ok: false, kind: 'no-pane', why: `the state records no pane for seat ${JSON.stringify(name)} in session ${JSON.stringify(session)}, so this server cannot prove the pane it was started on; a lead stops that seat and runs \`team up\`` };
  }
  if (verdict.kind === 'another-pane') {
    return { ok: false, kind: 'another-pane', why: `the state records pane ${verdict.recordedPane} for seat ${JSON.stringify(name)} in session ${JSON.stringify(session)}, not the pane this server runs in; a lead stops the team and starts it again` };
  }
  if (caller.kind === 'seat') {
    // A seat caller is refused for another name, or the same name placed in another session; the
    // sentence names the session when it is the difference, so the refusal is not read as a pane
    // fault.
    const placedIn = caller.session !== undefined && caller.session !== session ? ` in session ${JSON.stringify(caller.session)}` : '';
    return { ok: false, kind: 'other-seat', why: `this server serves seat ${JSON.stringify(name)} in session ${JSON.stringify(session)}, and this call is placed as seat ${JSON.stringify(caller.name)}${placedIn}` };
  }
  return { ok: false, kind: 'unplaced', why: `this server serves seat ${JSON.stringify(name)} and starts inside that seat's own process; this call is ${describeCaller(caller)}` };
}

/** How long `mcp serve` re-proves its caller's placement at start, and the pause between reads.
 *  A seat's CLI starts its MCP servers during boot, before herdr has detected an agent in the
 *  pane and before the launch's own naming step reaches it. The start reads again on this pace
 *  for this long, and past it only while the client stays connected (`proveWhileServing`);
 *  `alive()` re-proves with a single reading on every use and never waits. */
export const SERVE_PLACEMENT_WAIT_MS = 5000;
const SERVE_PLACEMENT_POLL_MS = 250;
/** How many times the start reads a team file it could not read before it answers the handshake
 *  (2 x 250 ms: a file caught mid-write, not a wait the handshake can feel). */
const TEAM_READ_RETRIES = 2;
/** Past the start bound, while the seat's own recorded pane still has no herdr name and the
 *  client is still connected, the placement is read again at this slower pace. */
export const SERVE_PLACEMENT_SLOW_POLL_MS = 2000;

/** The pane the state records for a seat, or undefined when the state cannot be read or records
 *  none; the start's wait is only for a pane this says the server runs in. */
function recordedPaneOf(stateDir: string, session: string, name: string): string | undefined {
  try {
    return readState(stateDir).sessions[session]?.seats?.[name]?.pane;
  } catch {
    return undefined;
  }
}

/** A scene's clock and sleep for the start placement wait. `now` is the clock. Production
 *  passes neither, and the wait uses `Date.now` and a real timeout. */
export type PlacementClock = {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * Whether the seat's current launch is this server's own: the CLI pids the state records for the
 * seat's launch include one of this process's live ancestors. A launch records the CLI it
 * started, and a relaunch records a new one, so an earlier launch's server — or a replacement it
 * spawned that has left that CLI's tree — never matches a later launch. Null when the state
 * records no launched CLI for the seat (an older record, or one not written yet), or cannot be
 * read: nothing is proven either way.
 */
export function ownsCurrentLaunch(io: Pick<Io, 'callerSources'>, stateDir: string, session: string, name: string): boolean | null {
  let pids: readonly number[] | undefined;
  try {
    pids = readState(stateDir).sessions[session]?.seats?.[name]?.launched?.cli;
  } catch {
    return null;
  }
  if (pids === undefined || pids.length === 0) return null;
  const ancestors = callerAncestors(io);
  if (ancestors === null || ancestors.length === 0) return false;
  const live = new Set(ancestors.map((one) => one.pid));
  return pids.some((pid) => live.has(pid));
}

/**
 * The start placement, with its one bounded wait: the first refusal is answered at once unless
 * the environment names the pane the seat's record holds — the one case where the launch's own
 * name is still arriving. Then placement is re-proved every 250 ms for up to 5 s, and the last
 * refusal is the one returned. A wait whose record stops naming that pane ends at once: a seat
 * relaunched elsewhere is not this server's to wait for. `deps` lets a scene hand in its clock
 * and sleep, so the bound is measured without a real wait.
 */
export async function placementAtStart(
  io: Io,
  stateDir: string,
  session: string,
  name: string,
  deps: PlacementClock = {},
): Promise<{ ok: true } | { ok: false; why: string }> {
  const first = placementOf(io, stateDir, session, name);
  if (first.ok) return first;
  const recorded = recordedPaneOf(stateDir, session, name);
  if (recorded === undefined || io.env.HERDR_PANE_ID !== recorded) return first;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + SERVE_PLACEMENT_WAIT_MS;
  let last: { ok: true } | { ok: false; why: string } = first;
  while (now() < deadline) {
    await sleep(SERVE_PLACEMENT_POLL_MS);
    if (io.env.HERDR_PANE_ID !== recordedPaneOf(stateDir, session, name)) return last;
    last = placementOf(io, stateDir, session, name);
    if (last.ok) return last;
  }
  return last;
}

/** What `proveWhileServing` hands back: the placement proven, with the client's next line still
 *  owed to the serving loop, or the refusal the start answers with. */
/** One reading of what the start may do: serve (with what it proved), wait and read again, or
 *  refuse for good. */
export type StartReading<T = true> = { ok: true; value: T } | {
  ok: false;
  wait: boolean;
  why: string;
  /** A wait that ends with this refusal once the start has waited this long (from the first
   *  reading). Absent: the wait lasts while the client stays connected. Once a reading carries
   *  a bound, the start keeps that deadline through every later waiting refusal. */
  waitBoundMs?: number;
  /** The restored-pane window's lineage proof: once a reading carries it, the start re-reads it
   *  before it binds, and a miss (null is proven) refuses instead of binding. */
  lineage?: () => string | null;
};

/** How long a server under herdr waits for a placement it cannot place yet when its process
 *  carries no pane variable. After a machine restart
 *  herdr restores a lead's Claude pane and resumes the conversation itself: the CLI starts its
 *  MCP servers before herdr has detected an agent in the pane, the restored process can carry no
 *  pane variable, and the record may still name the pane from before the restart until the
 *  restore re-ties it. Claude Code never starts a stdio server again once it has closed, so a
 *  refusal there left the seat's team-inbox failed until a manual /mcp reconnect (jedi, vlist and
 *  material, 2026-11-16, both restarts; the agent was named about two minutes later). The wait
 *  serves nothing meanwhile — every tool call refuses with the reason — and the proof is the same
 *  placement as before: only the time it is waited for changes. */
export const SERVE_RESTORED_PLACEMENT_WAIT_MS = 10 * 60_000;
/** Past the first minute of a bounded wait, the placement is read at this pace. */
export const SERVE_PLACEMENT_BACKOFF_POLL_MS = 5000;

/**
 * Why this server is not the restored seat CLI's own child in the pane the seat's record names,
 * or null when it is. The pids decide, never a variable: herdr is among the ancestors; the
 * server's direct parent (or its supervisor's direct parent) is a live process named as the seat
 * CLI's profile names it. That CLI is one of the recorded pane's foreground processes and
 * herdr's root for the pane is above it. Finally,
 * when herdr reports the pane's conversation and the record holds one, the two are the same. A
 * sibling or background job under the pane's shell, a process in another pane and a caller
 * outside herdr all fail it. Read when the restored-pane wait opens and again before it binds.
 * The parent is read live (`readAncestors` re-checks the parent pid), so a reused pid of an
 * exited CLI is not this server's parent.
 */
export function restoredLineageMiss(
  io: Io,
  stateDir: string,
  session: string,
  name: string,
  recorded: string,
  cliNames: readonly string[],
  supervisorPid?: number,
): string | null {
  const sources = io.callerSources?.(session);
  const ancestors = sources ? sources.ancestors() : callerAncestors(io);
  if (ancestors === null || ancestors.length === 0) return 'its parent processes cannot be read';
  if (!ancestors.some((one) => one.name === 'herdr')) return 'it does not run under herdr';
  if (supervisorPid !== undefined && ancestors[0]?.pid !== supervisorPid) return 'its inbox supervisor is no longer its parent';
  const cliAt = supervisorPid === undefined ? 0 : 1;
  const parent = ancestors[cliAt];
  if (parent === undefined || !cliNames.includes(parent.name)) {
    return `its parent process is not the seat's CLI (${cliNames.join(', ') || 'the CLI names no process'})`;
  }
  const root = sources ? sources.paneRootPid(recorded) : paneRootPid(recorded, session);
  if (root === null || !ancestors.slice(cliAt + 1).some((one) => one.pid === root)) return `its CLI does not run in pane ${recorded}`;
  const processes = sources ? (sources.paneProcesses?.(recorded) ?? null) : paneProcesses(recorded, session);
  if (processes === null || !processes.foreground.includes(parent.pid)) {
    return `its CLI is not the foreground process of pane ${recorded}`;
  }
  let recordedConversation: string | undefined;
  try {
    recordedConversation = readState(stateDir).sessions[session]?.seats?.[name]?.agent_session;
  } catch {
    return 'the team state cannot be read';
  }
  if (recordedConversation !== undefined && recordedConversation !== '') {
    const agents = sources ? sources.agents() : agentList(session);
    const live = agents ? agents.find((one) => one.pane === recorded)?.session : undefined;
    if (live !== undefined && live !== recordedConversation) return `pane ${recorded} runs another conversation than the seat's record`;
  }
  return null;
}

/** Wait-only ownership of a native CLI start. The actual IPC parent, profile name, recorded
 * pane shell and live births must agree. A boot with no recorded CLI yet may wait by its
 * create-time shell birth. Neither proof substitutes for live placement before serving mail. */
function recordedNativeStart(
  sources: CallerSources, stateDir: string, session: string, name: string, recorded: string,
  cliNames: readonly string[], supervisorPid?: number,
): boolean {
  const chain = sources.ancestors();
  if (!chain?.length || sources.processStartOf === undefined) return false;
  if (supervisorPid !== undefined && chain[0]?.pid !== supervisorPid) return false;
  const cliAt = supervisorPid === undefined ? 0 : 1;
  const cli = chain[cliAt];
  if (cli === undefined || !cliNames.includes(cli.name)) return false;
  let row: SeatState | undefined;
  try { row = readState(stateDir).sessions[session]?.seats[name]; } catch { return false; }
  if (row === undefined || row.pane !== recorded) return false;
  const shell = row.pane_shell ?? row.launched?.shell;
  if (shell === undefined || !chain.slice(cliAt + 1).some(parent => parent.pid === shell)
    || (row.launched !== undefined && row.launched.shell !== shell)) return false;
  if (row.pane_shell_start !== undefined && sources.processStartOf(shell) !== row.pane_shell_start) return false;
  const launched = row.launched;
  if (launched !== undefined && launched.cli.length > 0) {
    const index = launched.cli.indexOf(cli.pid);
    if (index < 0) return false;
    const birth = launched.cli_start?.[index];
    if (birth !== undefined) return sources.processStartOf(cli.pid) === birth;
  }
  return row.pane_shell !== undefined && row.pane_shell_start !== undefined
    && sources.processStartOf(row.pane_shell) === row.pane_shell_start;
}

/**
 * The placement alone, as a start reading. A state that cannot be read yet is waited for. A
 * caller herdr has not named yet, or a seat whose pane the state does not record yet (a restart
 * rewriting it), is waited for only from inside a herdr pane that is the seat's recorded one or
 * while none is recorded. A caller placed as another seat, in another launch's pane, or outside
 * herdr is foreign and refused.
 */
export function placementReading(
  io: Io,
  stateDir: string,
  session: string,
  name: string,
  /** The seat CLI's process names; without them the restored-pane window never opens. */
  cliNames: readonly string[] = [],
  supervisorPid?: number,
): StartReading {
  // Reuse the post-bind observation's 1.5 s host-read ceiling for the whole startup reading.
  // Repeated socket/CLI fallbacks must not exhaust the client's startup deadline before the
  // pending loop can answer initialize or tools/list (Codex 0.177.3 defaults to 30 s).
  const budget = herdrRecoveryReadBudget(PLACEMENT_READ_TIMEOUT_MS, PLACEMENT_READ_TIMEOUT_MS);
  return withHerdrReadBudget(budget.take,
    () => placementReadingWithin(io, stateDir, session, name, cliNames, supervisorPid), budget.charge);
}

function placementReadingWithin(io: Io, stateDir: string, session: string, name: string,
  cliNames: readonly string[], supervisorPid?: number): StartReading {
  const inherited = io.caller === undefined ? io.callerSources?.(session) ?? processCallerSources(io, session) : undefined;
  let readAgents = false;
  let agents: ReturnType<NonNullable<typeof inherited>['agents']> = null;
  const sources = inherited === undefined ? undefined : { ...inherited, agents: () => {
    if (!readAgents) { agents = inherited.agents(); readAgents = true; }
    return agents;
  } };
  const proofIo = sources === undefined ? io : { ...io, callerSources: () => sources };
  const verdict = placementOf(proofIo, stateDir, session, name);
  if (verdict.ok) return { ok: true, value: true };
  if (verdict.kind === 'unreadable') return { ok: false, wait: true, why: verdict.why };
  const recorded = recordedPaneOf(stateDir, session, name);
  const owned = sources === undefined ? null : managedEndpointIdentity(sources.ancestors() ?? [], sources);
  if (owned !== null) {
    if (owned.session === session && owned.seat === name && owned.pane === recorded && sources?.agents() === null) {
      return { ok: false, wait: true, why: `the terminal host is unavailable for this owned managed endpoint: ${verdict.why}` };
    }
    // Current ownership that contradicts the request or the live pane is never a pane-hint wait.
    return { ok: false, wait: false, why: verdict.why };
  }
  if (verdict.kind === 'other-seat' || verdict.kind === 'another-pane') return { ok: false, wait: false, why: verdict.why };
  const pane = io.env.HERDR_PANE_ID;
  const wait = pane !== undefined && pane !== '' && (recorded === undefined || recorded === pane);
  if (wait) return { ok: false, wait, why: verdict.why };
  if (sources !== undefined && recorded !== undefined && (pane === undefined || pane === '')) {
    if (sources.agents() === null && recordedNativeStart(sources, stateDir, session, name, recorded, cliNames, supervisorPid)) {
      return { ok: false, wait: true, why: `the terminal host is unavailable for this recorded CLI start: ${verdict.why}` };
    }
  }
  // A caller herdr has not named, with no pane variable, whose process runs in the pane the seat's
  // record names (herdr's root for that pane is its ancestor): the restored-pane window (the state
  // named the same pane both times, so only a missing variable explains the refusal there). It is
  // waited for, bounded, and proven by the same placement. A variable that names another pane than
  // the record's, a process in another pane, and a caller outside herdr are refused at once.
  if ((pane === undefined || pane === '') && recorded !== undefined
    && restoredLineageMiss(proofIo, stateDir, session, name, recorded, cliNames, supervisorPid) === null) {
    return {
      ok: false, wait: true, why: verdict.why, waitBoundMs: SERVE_RESTORED_PLACEMENT_WAIT_MS,
      lineage: () => restoredLineageMiss(io, stateDir, session, name, recorded, cliNames, supervisorPid),
    };
  }
  return { ok: false, wait: false, why: verdict.why };
}

type ServingProof<T = true> =
  | {
    ok: true;
    /** What the admission proved. */
    value: T;
    /** The first line the serving loop reads: one that already arrived, the read still
     *  outstanding, or a new read. Nothing is asked of the input until it is called. */
    first: () => Promise<IteratorResult<string>>;
    /** How long the placement took to prove, from the first reading. */
    waitedMs: number;
  }
  | { ok: false; why: string };

/**
 * The start placement, read while the client is served. A seat's CLI starts its MCP servers
 * during boot, and after a machine restart herdr can restore the pane before it names the agent
 * in it: the placement then cannot be proven for longer than the client waits for its handshake,
 * and a server that refused there was never started again for the whole session.
 *
 * The first reading is taken before any line is served, and its refusal rules are
 * `placementAtStart`'s: a refusal is answered at once, with nothing served, unless the
 * environment names the pane the seat's record holds. In that one case the lines that arrive are
 * answered by `pending` — a serving whose every tool call refuses with the reason, and which
 * opens no inbox, writes no receipt and pushes nothing — while the placement is read again
 * (every 250 ms for the first 5 s, then every 2 s) for as long as the client stays connected, so
 * the inbox opens as soon as herdr names the pane. A wait whose record stops naming that pane
 * ends at once, and so does one whose client has gone; the last refusal is returned.
 */
export async function proveWhileServing<T = true>(input: {
  /** One reading of the start's admission: proven, worth waiting for, or refused. Absent: the
   *  placement of `name` alone, read from `io` and `stateDir`. */
  check?: () => StartReading<T>;
  io: Io;
  stateDir: string;
  session: string;
  name: string;
  lines: AsyncIterator<string>;
  write: (line: string) => void;
  /** Answers the lines that arrive before the placement is proven. */
  pending: (line: string) => string | null;
  /** Told the latest refusal, so the pending serving can say why it serves nothing yet. */
  onRefusal?: (why: string) => void;
  deps?: PlacementClock;
}): Promise<ServingProof<T>> {
  const deps = input.deps ?? {};
  // The poll timer is cleared when the wait ends, so a process whose client has gone ends at once
  // instead of waiting it out.
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { pollTimer = setTimeout(resolve, ms); }));
  const clearPoll = (): void => {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
  };
  const now = deps.now ?? Date.now;
  // No line is asked for until the first refusal is one this wait may serve through: a refused
  // start leaves the input exactly as it found it. One read is outstanding at a time, and it is
  // observed by exactly one handler, which wakes the current wait: a quiet client and a long wait
  // attach nothing more per reading.
  let next: Promise<IteratorResult<string>> | null = null;
  let arrived: { result: IteratorResult<string> } | { error: unknown } | null = null;
  let wake: (() => void) | null = null;
  const ask = (): void => {
    const read = input.lines.next();
    next = read;
    read.then(
      (result) => {
        arrived = { result };
        wake?.();
      },
      (error: unknown) => {
        arrived = { error };
        wake?.();
      },
    );
  };
  let ended = false;
  /** Answers the lines that arrive until `tick` settles, or until the input ends. */
  const serveUntil = async (tick: Promise<void>): Promise<void> => {
    let ticked = false;
    let active = true;
    // A tick from a wait that has already returned wakes nothing.
    void tick.then(() => {
      ticked = true;
      if (active) wake?.();
    });
    if (next === null) ask();
    try {
      await answerUntilTick(() => ticked);
    } finally {
      active = false;
    }
  };
  /** The loop of one wait: answer each line that arrives, until the tick or the input's end. */
  const answerUntilTick = async (tickedNow: () => boolean): Promise<void> => {
    for (;;) {
      if (ended) return;
      if (arrived === null && !tickedNow()) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
      const got = arrived as { result: IteratorResult<string> } | { error: unknown } | null;
      if (got === null) {
        if (tickedNow()) return;
        continue;
      }
      arrived = null;
      if ('error' in got) throw got.error;
      if (got.result.done === true) {
        ended = true;
        continue;
      }
      const reply = input.pending(got.result.value);
      if (reply !== null) input.write(reply);
      ask();
    }
  };
  const check = input.check ?? ((): StartReading<T> => placementReading(input.io, input.stateDir, input.session, input.name) as StartReading<T>);
  try {
    return await readUntilProven(check);
  } finally {
    clearPoll();
  }
  async function readUntilProven(check: () => StartReading<T>): Promise<ServingProof<T>> {
  const start = now();
  // The restored-pane window, once entered, holds for the rest of the start: its deadline ends
  // every later wait whatever the refusal becomes, and its lineage is proven again at the bind.
  let deadline: number | null = null;
  let lineage: (() => string | null) | null = null;
  for (;;) {
    const verdict = check();
    if (verdict.ok && lineage !== null) {
      const miss = lineage();
      if (miss !== null) {
        const why = `this server waited as the restored seat's own CLI child and is no longer proven as one: ${miss}`;
        input.onRefusal?.(why);
        return { ok: false, why };
      }
    }
    if (verdict.ok) {
      // A line that already arrived is handed on as it came; otherwise the outstanding read, which
      // its one handler already observes; otherwise a read started only when the loop asks.
      const held = arrived as { result: IteratorResult<string> } | { error: unknown } | null;
      const outstanding = next as Promise<IteratorResult<string>> | null;
      const first = held !== null
        ? () => ('error' in held ? Promise.reject(held.error) : Promise.resolve(held.result))
        : outstanding !== null
          ? () => outstanding
          : () => input.lines.next();
      return { ok: true, first, waitedMs: now() - start, value: verdict.value };
    }
    input.onRefusal?.(verdict.why);
    if (!verdict.wait) return { ok: false, why: verdict.why };
    // A client that has gone is waited for by no one: the last refusal is returned at once.
    if (ended) return { ok: false, why: verdict.why };
    const elapsed = now() - start;
    if (verdict.waitBoundMs !== undefined && deadline === null) deadline = start + verdict.waitBoundMs;
    if (verdict.lineage !== undefined && lineage === null) lineage = verdict.lineage;
    if (deadline !== null && now() >= deadline) return { ok: false, why: verdict.why };
    const pace = elapsed < SERVE_PLACEMENT_WAIT_MS
      ? SERVE_PLACEMENT_POLL_MS
      : deadline !== null && elapsed >= 60_000 ? SERVE_PLACEMENT_BACKOFF_POLL_MS : SERVE_PLACEMENT_SLOW_POLL_MS;
    await serveUntil(sleep(pace));
  }
  }
}

/** The launch the seat's state names now: the current brief claim's epoch, a claim that holds no
 *  launch epoch, no claim, or a state this server cannot read. */
type Generation =
  | { kind: 'claim'; epoch: string; at: string }
  | { kind: 'unbound' }
  | { kind: 'none' }
  | { kind: 'unreadable'; message: string };

function generationOf(stateDir: string, session: string, name: string): Generation {
  try {
    const raw = readState(stateDir).sessions[session]?.briefs?.[name];
    const claim = currentBriefClaim(raw);
    if (claim !== null) return { kind: 'claim', epoch: claim.epoch, at: claim.at };
    // An older build, or a CLI change, can leave a claim with an id and a time and no launch
    // epoch. It is not a current claim, and it is not the absence of one.
    return raw === undefined ? { kind: 'none' } : { kind: 'unbound' };
  } catch (error) {
    return { kind: 'unreadable', message: (error as Error).message };
  }
}

/**
 * Whether this seat's launch carries the channel: its declared line names the flag, or the launch
 * places it there — every Claude Code seat that does not opt out (`channel: off`, a person's pane,
 * stopped) and has no channel fallback (src/launch/plan.ts places the flag on the declared line,
 * and on a launcher's resolved line, under exactly this rule). Reading the declared line alone
 * left the server of every seat whose flag the launch placed (a launcher seat, a plain line
 * without the words) with no channel: Claude Code loaded the channel, and no listener served it.
 */
function seatTakesChannel(team: TeamFile, seat: TeamFile['seats'][number], root: string, home: string, stateDir: string): boolean {
  // The launch's own word first: the command this seat's latest launch ran, recorded just before
  // it ran. A launch that fell back to no channel advertises none, whatever the roster allows.
  let launched: boolean | undefined;
  try {
    launched = readState(stateDir).sessions[team.session]?.seats[seat.name]?.channel_launch;
  } catch {
    return false;
  }
  if (launched !== undefined) return launched;
  if (channelLaunchEnabled(seat.launch)) return true;
  return claudeChannelSeat(seat) && channelLaunchFallback(team, seat, root, home) === undefined;
}

function liveCliArguments(pid: number): readonly string[] | null {
  if (process.platform !== 'linux') return kernelProcessArguments(pid);
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return raw.endsWith('\0') ? raw.slice(0, -1).split('\0') : null;
  } catch {
    return null;
  }
}

type ChannelRecovery = {
  seatId: string; pane: string; shell: number; shellBorn: number;
  cli: number; cliBorn: number; conversation: string; epoch: string;
};

/** Reprove an epochless child's own running conversation. The pane name or a recorded PID
 *  alone is insufficient. None of the proof comes from the child's environment or tool args. */
function liveChannelProof(io: Io, host: ServeHost, team: TeamFile, seat: TeamFile['seats'][number], root: string, dir: string): (ChannelRecovery & { enabled: boolean }) | null {
  if (!claudeChannelSeat(seat) || (!channelLaunchEnabled(seat.launch) && channelLaunchFallback(team, seat, root, host.home) !== undefined)) return null;
  try {
    const session = readState(dir).sessions[team.session];
    const row = session?.seats[seat.name];
    const claim = currentBriefClaim(session?.briefs?.[seat.name]);
    if (row?.stage !== 'ready' || row.id === undefined || row.pane === undefined || row.pane_shell === undefined
      || row.pane_shell_start === undefined || claim?.stage !== 'ready') return null;
    if ((claim.seat_handle !== undefined && claim.seat_handle !== row.id)
      || (claim.pane !== undefined && claim.pane !== row.pane)
      || (claim.pane_root_pid !== undefined && claim.pane_root_pid !== row.pane_shell)) return null;
    const recorded = recordedSeatSession({ home: host.home, root, herdrSession: team.session, seat, state: row });
    if (recorded.kind !== 'bound' || recorded.recorded.seatHandle !== row.id || recorded.recorded.pane !== row.pane) return null;
    const cliNames = profileFor(seat.cli)?.processNames ?? [];
    if (restoredLineageMiss(io, dir, team.session, seat.name, row.pane, cliNames, host.supervisorPid) !== null) return null;
    const sources = io.callerSources?.(team.session);
    const ancestry = sources ? sources.ancestors() : callerAncestors(io);
    const parent = ancestry?.[host.supervisorPid === undefined ? 0 : 1];
    if (parent === undefined || !cliNames.includes(parent.name)) return null;
    const agents = sources ? sources.agents() : agentList(team.session);
    const names = agents?.filter((agent) => agent.name === seat.name || agent.pane === row.pane);
    if (names?.length !== 1 || names[0]?.name !== seat.name || names[0].pane !== row.pane
      || names[0].session !== recorded.recorded.sessionId) return null;
    const startOf = sources ? sources.processStartOf : processStartOf;
    const cliBorn = startOf?.(parent.pid) ?? null;
    const shell = sources ? sources.paneProcesses?.(row.pane) : paneProcesses(row.pane, team.session);
    if (shell?.shell !== row.pane_shell || !shell.foreground.includes(parent.pid)
      || startOf?.(row.pane_shell) !== row.pane_shell_start || cliBorn === null || cliBorn < row.pane_shell_start) return null;
    const recordedPid = row.launched?.cli.indexOf(parent.pid) ?? -1;
    const recordedBirth = recordedPid < 0 ? undefined : row.launched?.cli_start?.[recordedPid];
    if (recordedBirth !== undefined && recordedBirth !== cliBorn) return null;
    if (recordedPid < 0 && (row.launched?.cli_start ?? []).some((previous) => previous >= cliBorn)) return null;
    const argv = (host.cliArguments ?? liveCliArguments)(parent.pid);
    if (argv === null || startOf?.(parent.pid) !== cliBorn) return null;
    return { seatId: row.id, pane: row.pane, shell: row.pane_shell, shellBorn: row.pane_shell_start,
      cli: parent.pid, cliBorn, conversation: recorded.recorded.sessionId, epoch: claim.epoch,
      enabled: channelArgumentsEnabled(argv.slice(1)) };
  } catch {
    return null;
  }
}

/** Why a server bound to `epoch` no longer belongs to the seat's launch, or null while it does.
 *  A claim with no launch epoch is served: the seat still gets its inbox. A server that bound
 *  no epoch serves only while the seat has no current claim: the claim a relaunch writes makes
 *  every earlier server stop serving that seat's inbox. */
function recoverableChannel(io: Io, host: ServeHost, team: TeamFile, seat: TeamFile['seats'][number], root: string, dir: string): ChannelRecovery | null {
  const proof = liveChannelProof(io, host, team, seat, root, dir);
  return proof?.enabled === true ? proof : null;
}

function staleLaunch(generation: Generation, epoch: string | undefined, name: string): string | null {
  if (generation.kind === 'unreadable') {
    return `the team state cannot be read, so this server cannot prove the launch it belongs to: ${generation.message}`;
  }
  if (generation.kind === 'unbound') return null;
  if (generation.kind === 'none') {
    return epoch === undefined
      ? null
      : `--epoch ${JSON.stringify(epoch)} names a launch the seat's state no longer holds; start the server from the seat's launch line`;
  }
  if (epoch === undefined) {
    return `seat ${JSON.stringify(name)} has a current brief claim and this server was started without its epoch; start the server from the seat's launch line`;
  }
  return epoch === generation.epoch
    ? null
    : `--epoch ${JSON.stringify(epoch)} is not the seat's current launch epoch; start the server from the seat's launch line`;
}


/**
 * Why the team file no longer declares the seat this server serves, or null while it does. The
 * file is read again at every use, never trusted as the snapshot the process started with: a seat
 * marked `stopped: true` while the process lives is one a lead took out of the team, and a file
 * that drops the seat, or now names another session, no longer declares it either.
 */
function declarationRefusal(team: TeamFile, session: string, name: string): string | null {
  if (team.session !== session) {
    return `the team file names session ${JSON.stringify(team.session)} now, not ${JSON.stringify(session)}; this server serves seat ${JSON.stringify(name)} in session ${JSON.stringify(session)}`;
  }
  const seat = team.seats.find((one) => one.name === name);
  if (seat === undefined) {
    return `the team file no longer declares seat ${JSON.stringify(name)}; a lead starts it again with \`team up\``;
  }
  if (seat.stopped) {
    return `the team file marks seat ${JSON.stringify(name)} stopped; a lead starts it again with \`team up\``;
  }
  return null;
}

/**
 * Runs the stdio server for one seat and returns the process exit code. The seat must be one the
 * team file declares, and `--session`, when given, must be the team's own session: the server
 * serves exactly one inbox. `--file` is the team file the seat's launch read: a seat that starts
 * in a lobby has no team file in its folder, so the registration names the launch's file and the
 * server reads that instead of its own folder. Without `--file` the team comes from the registry
 * record that holds the seat (narrowed by `--session`), never from the folder the server starts in.
 */
export async function runMcpServe(
  options: ServeOptions,
  io: Io,
  streams: ServeStreams = processStreams(),
  host: ServeHost = realServeHost,
  deps: PlacementClock = {},
): Promise<number> {
  let startup: ReturnType<typeof inboxStartup> | undefined;
  try {
    const code = await runMcpServeAttempt(options, io, streams, host, deps,
      (dir, session, seat) => {
        startup = inboxStartup(dir, session, seat, host.build ?? buildIdentity(), options.epoch, host.supervisorPid, () => {
          if (io.caller !== undefined) return null;
          const sources = io.callerSources?.(session) ?? processCallerSources(io, session);
          const chain = sources.ancestors();
          if (chain === null) return null;
          const parents: NonNullable<import('./startup.ts').InboxStartup['parents']> = [];
          for (const [at, parent] of chain.slice(0, 8).entries()) {
            const name = parent.name.split(/[\\/]/).at(-1)!.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 128);
            parents.push({ pid: parent.pid, ppid: chain[at + 1]?.pid ?? null, name,
              birth: sources.processStartOf?.(parent.pid) ?? null });
            if (isTerminalHostProcessName(name)) break;
          }
          return parents;
        });
      },
      (phase, reason, code) => startup?.note(phase, reason, code));
    if (code === 0) startup?.note('ended', undefined, 0);
    return code;
  } catch (error) {
    startup?.note('failed', error instanceof Error ? error.message : 'the inbox worker failed', 1);
    throw error;
  }
}

async function runMcpServeAttempt(options: ServeOptions, io: Io, streams: ServeStreams,
  host: ServeHost, deps: PlacementClock,
  begin: (dir: string, session: string, seat: string) => void,
  note: ReturnType<typeof inboxStartup>['note'],
): Promise<number> {
  const refuse = (message: string): number => {
    note('refused', message, 2);
    io.stderr(`team mcp serve: ${message}\n`);
    // The input is closed with every refusal: a reader left open on stdin keeps the process
    // alive, and the client then waits out its whole handshake timeout instead of seeing it end.
    streams.close?.();
    // exit: mcp.serve-refused
    return 2;
  };
  if (options.seat === undefined || options.seat === '') return refuse('--seat <seat> is required');
  if (options.epoch !== undefined && !isBriefEpoch(options.epoch)) {
    return refuse(`--epoch ${JSON.stringify(options.epoch)} is not a runtime epoch`);
  }
  const seatName = options.seat;
  const replacement = io.env[SERVE_REPLACEMENT_ENV] === '1';
  // The input's reader is taken before the first wait: a reader whose input ended while nothing
  // was iterating it would never report that end.
  const lines = streams.lines[Symbol.asyncIterator]();
  // A named file is the launch's own team file, read as given. Without one the team is the
  // registry's record for this seat: the folder the server starts in is a lobby for most seats,
  // and reading a team file from it would be reading the checkout's folder, not the seat's team.
  let registeredAt: string | null = null;
  let requestedChannelRestore = false;
  const readTeamFresh = (): LoadResult => readTeamConfigForMail(registeredAt ?? io.cwd, {
    ...(options.file === undefined ? {} : { file: options.file }),
    home: host.home,
  });
  // Every push reads the team (its proof, its admission, its lead): ~10 ms a read on a live
  // registry. A passing read is kept while every file it depends on stands as it was by stat.
  const readTeam = keptTeamRead(readTeamFresh, host.home);
  // The persona guard reads every other registered team's file on each push: each is kept the
  // same way, one kept read per team folder, for the life of the process.
  const teamFileOf = keptTeamFiles(host.home);
  type Admitted = {
    loaded: Extract<LoadResult, { ok: true }>;
    team: TeamFile;
    seat: TeamFile['seats'][number];
    stateDir: string;
    boundEpoch: string | undefined;
    recoveredChannel?: ChannelRecovery;
  };
  /**
   * One reading of everything the start must prove, before the inbox is opened. Claude Code
   * does not start a stdio server again once it has left or timed out, so only a refusal that
   * no later reading can change ends the process: a seat this team does not declare, a session
   * that is not the team's, a stopped declaration, or a caller another launch's pane or no
   * herdr pane at all places. Everything else — an unreadable team file, registry or state, an
   * unnamed pane, a claim not written yet, an `--epoch` the launch line carried from an earlier
   * launch — is waited for while the client is answered.
   *
   * The launch this server serves is the seat's current claim when the launch line names it, or
   * when that claim was written before this process started (or within the start bound after
   * it): a process started after a claim is that launch's own, whatever epoch a registration
   * file left behind. A claim written later than that is a later launch's, and is never adopted.
   */
  const admit = (): StartReading<Admitted> => {
    if (options.file === undefined) {
      const registered = registeredRoot(host.home, seatName, options.session);
      if (!registered.ok) return { ok: false, wait: true, why: registered.message };
      registeredAt = registered.root;
    }
    const loaded = readTeam();
    if (!loaded.ok) return { ok: false, wait: true, why: loaded.errors[0]?.message ?? 'the team file could not be read' };
    const team = loaded.team;
    const session = options.session ?? team.session;
    if (session !== team.session) {
      return { ok: false, wait: false, why: `the team's session is ${JSON.stringify(team.session)}, not ${JSON.stringify(session)}` };
    }
    const seat = team.seats.find((one) => one.name === seatName);
    if (seat === undefined) return { ok: false, wait: false, why: `the team file declares no seat ${JSON.stringify(seatName)}` };
    // A seat the file marks stopped is not one this server may serve, whatever its launch does:
    // `team remove <seat> --keep` leaves the entry and its pane, and only the file's word says the
    // seat is out of the team.
    const stoppedNow = declarationRefusal(team, team.session, seat.name);
    if (stoppedNow !== null) return { ok: false, wait: false, why: stoppedNow };
    const stateDir = dirname(loaded.path);
    const placed = placementReading(io, stateDir, team.session, seat.name, profileFor(seat.cli)?.processNames ?? [], host.supervisorPid);
    if (!placed.ok) return placed;
    if (!requestedChannelRestore && !replacement && isLeadSeat(team, seat.name)
      && claudeChannelSeat(seat) && channelLaunchFallback(team, seat, loaded.root, host.home) === undefined) {
      requestedChannelRestore = queueChannelSelfRestart({
        home: host.home, dir: stateDir, session: team.session, seat: seat.name, now: new Date(deps.now?.() ?? Date.now()),
        prove: () => {
          const proof = liveChannelProof(io, host, team, seat, loaded.root, stateDir);
          return proof?.enabled === false && (options.epoch === undefined || options.epoch === proof.epoch) ? proof : null;
        },
      });
    }
    const generation = generationOf(stateDir, team.session, seat.name);
    if (generation.kind === 'unreadable') {
      return { ok: false, wait: true, why: `the team state cannot be read, so this server cannot prove the launch it belongs to: ${generation.message}` };
    }
    if (generation.kind === 'unbound') {
      if (replacement && options.epoch !== undefined) {
        return { ok: false, wait: true, why: 'the replacement still needs its original launch epoch' };
      }
      return { ok: true, value: { loaded, team, seat, stateDir, boundEpoch: undefined } };
    }
    if (generation.kind === 'none') {
      if (options.epoch === undefined) return { ok: true, value: { loaded, team, seat, stateDir, boundEpoch: undefined } };
      return { ok: false, wait: true, why: `--epoch ${JSON.stringify(options.epoch)} names a launch the seat's state no longer holds` };
    }
    if (options.epoch === generation.epoch) return { ok: true, value: { loaded, team, seat, stateDir, boundEpoch: generation.epoch } };
    if (options.epoch === undefined && !replacement) {
      const recoveredChannel = recoverableChannel(io, host, team, seat, loaded.root, stateDir);
      if (recoveredChannel?.epoch === generation.epoch) {
        return { ok: true, value: { loaded, team, seat, stateDir, boundEpoch: generation.epoch, recoveredChannel } };
      }
    }
    // An epoch from an earlier launch, or none, binds the current claim only when that launch is
    // proven to be this server's own. A state that records no launched CLI proves nothing: a
    // server with no epoch keeps the binding it always had, and a stale epoch waits.
    // A replacement this server's own install restart started serves only the launch its parent
    // was bound to: its ancestry still holds the earlier launch's CLI, which proves nothing about
    // a later claim.
    const owns = replacement ? false : ownsCurrentLaunch(io, stateDir, team.session, seat.name);
    if (owns === true || (owns === null && options.epoch === undefined)) {
      return { ok: true, value: { loaded, team, seat, stateDir, boundEpoch: generation.epoch } };
    }
    return {
      ok: false,
      wait: true,
      why: options.epoch === undefined
        ? `seat ${JSON.stringify(seat.name)} has a current brief claim of a launch this server is not part of; it serves only its own launch`
        : `--epoch ${JSON.stringify(options.epoch)} is not the seat's current launch epoch, and this server is not part of the current launch`,
    };
  };
  // Before the start is proven, the handshake and the tool list are answered and every tool
  // call refuses with the reason: nothing reads the inbox, writes a receipt or pushes. The
  // channel capability is the declaration's word when the team file can be read at once.
  const readOnce = (): LoadResult => {
    if (options.file === undefined) {
      const registered = registeredRoot(host.home, seatName, options.session);
      if (registered.ok) registeredAt = registered.root;
    }
    return readTeam();
  };
  // The handshake declares the channel capability, and nothing renegotiates it later, so the
  // declaration's word is read before the first line is answered. A team file caught mid-write
  // is read again for a short bound; past it the handshake declares no channel.
  let firstRead = readOnce();
  const firstSleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let tries = 0; !firstRead.ok && tries < TEAM_READ_RETRIES; tries += 1) {
    await firstSleep(SERVE_PLACEMENT_POLL_MS);
    firstRead = readOnce();
  }
  const declaredFirst = firstRead.ok ? firstRead.team.seats.find((one) => one.name === seatName) : undefined;
  if (firstRead.ok && declaredFirst !== undefined) begin(dirname(firstRead.path), firstRead.team.session, declaredFirst.name);
  const pendingChannel = declaredFirst === undefined || !firstRead.ok ? false
    : seatTakesChannel(firstRead.team, declaredFirst, firstRead.root, host.home, dirname(firstRead.path))
      || (options.epoch === undefined && !replacement
        && recoverableChannel(io, host, firstRead.team, declaredFirst, firstRead.root, dirname(firstRead.path)) !== null);
  let unplacedWhy = 'the start has not been read yet';
  const pendingTeam: TeamFile | null = firstRead.ok ? firstRead.team : null;
  const pending: Serving = {
    unboundDiscovery: true,
    project: pendingTeam?.project ?? '',
    seat: seatName,
    session: pendingTeam?.session ?? options.session ?? '',
    root: firstRead.ok ? firstRead.root : io.cwd,
    stateDir: firstRead.ok ? dirname(firstRead.path) : '',
    dropDir: '',
    home: host.home,
    team: (pendingTeam ?? { seats: [] }) as TeamFile,
    loadTeam: () => null,
    channel: pendingChannel,
    alive: () => `not bound yet: ${unplacedWhy}; this server serves no inbox until its seat and launch are proven`,
  };
  const placed = await proveWhileServing<Admitted>({
    check: admit,
    io,
    stateDir: '',
    session: '',
    name: seatName,
    lines,
    write: streams.write,
    pending: (line) => handleLine(line, pending),
    onRefusal: (why) => {
      unplacedWhy = why;
      note('waiting', why);
    },
    deps,
  });
  if (!placed.ok) return refuse(placed.why);
  const { loaded, team, seat, stateDir, recoveredChannel } = placed.value;
  // Mutable for one case only: a server bound to no claim takes the first claim of a launch
  // proven to be its own (see `alive` below).
  let boundEpoch = placed.value.boundEpoch;
  // The channel is the seat's own launch word: a line with the development-channels flag naming
  // this server. Nothing on the command line turns it on separately, and a marker without it is
  // an ordinary inbox the send walks past.
  // A channel the handshake did not declare is never started: the client was told of none.
  const currentRecovery = (current: TeamFile, placementIo = io) => {
    const declared = current.seats.find((row) => row.name === seat.name);
    return recoveredChannel !== undefined && declared !== undefined && current.session === team.session
      && JSON.stringify(recoverableChannel(placementIo, host, current, declared, loaded.root, stateDir)) === JSON.stringify(recoveredChannel);
  };
  let channel = pendingChannel && seatTakesChannel(team, seat, loaded.root, host.home, stateDir);
  if (recoveredChannel !== undefined) {
    try {
      channel = pendingChannel && updateState(stateDir, (state) => {
        const fresh = readTeamFresh();
        if (!fresh.ok || fresh.root !== loaded.root || dirname(fresh.path) !== stateDir || !currentRecovery(fresh.team)) return false;
        const row = state.sessions[team.session]?.seats[seat.name];
        if (row === undefined) return false;
        // The restore sweep must see the verified CLI too, or it would withdraw the new
        // channel on its next pass because the old launch PIDs are gone.
        row.launched = {
          shell: recoveredChannel.shell, cli: [recoveredChannel.cli], cli_start: [recoveredChannel.cliBorn], cli_anchor: recoveredChannel.cli,
        };
        row.channel_launch = true;
        return true;
      }, { writeWhen: (rebound) => rebound });
    } catch {
      return refuse('the recovered channel could not be recorded');
    }
    if (!channel) return refuse('the live channel proof changed before it could be bound');
  }
  const dropDir = ensureInboxFolder(loaded.root, team.session, seat.name);
  if (dropDir === null) {
    return refuse('the inbox folder is not a real folder: a link, a file or a failed write stands in its path');
  }
  const build = host.build ?? buildIdentity();
  const listener: InboxListener = {
    v: 1,
    seat: seat.name,
    session: team.session,
    root: loaded.root,
    cli: seat.cli,
    pid: process.pid,
    ts: new Date().toISOString(),
    version: build.version,
    build: build.build,
    ...(build.head === null ? {} : { head: build.head }),
    ...(channel ? { channel: true as const } : {}),
    ...(boundEpoch === undefined ? {} : { epoch: boundEpoch }),
    level: ACTOR_LEVEL,
  };
  // A server keeps the code it started with, and an install neither reloads it nor ends it. The
  // installed identity is read from disk while this one serves: when it differs from the identity
  // in this process, the channel stops pushing and the process is replaced by one started from
  // the installed entry. A pinned build with no installed source is its own install, so a scene
  // that states a build never reloads unless it says how.
  const installedNow = host.installed ?? (host.build === undefined ? installIdentity : () => installIdentityOf(host.build as BuildIdentity));
  let installed: InstallIdentity | null = null;
  const notice = (): boolean => {
    if (installed !== null) return true;
    let onDisk: InstallIdentity;
    try {
      onDisk = installedNow();
    } catch {
      // An unreadable manifest proves nothing about the install; keep serving this one.
      return false;
    }
    if (!installChanged(build, onDisk)) return false;
    installed = onDisk;
    // End the read loop; the restart happens after the listener is removed. Closing here is what
    // lets the channel's own tick notice the install without waiting for a tool call.
    streams.close?.();
    return true;
  };
  // The launch's own brief is served under the claim its state holds. The epoch is the one this
  // process bound at start: the registration's, or the current claim's when the launch line named
  // none. A server that bound none serves nothing of a claim a later relaunch writes, until the
  // seat is launched again.
  const claimOf = () => {
    try {
      return currentBriefClaim(readState(stateDir).sessions[team.session]?.briefs?.[seat.name]);
    } catch {
      return null;
    }
  };
  const brief: BriefRead = { claim: claimOf, ...(boundEpoch === undefined ? {} : { epoch: boundEpoch }) };
  const placement = io.caller === undefined && io.callerSources === undefined
    ? placementObservation(io, team.session, () => recordedPaneOf(stateDir, team.session, seat.name), (elapsed, ready, at) => {
        if (elapsed >= 250) logLine(stateDir, 'mcp channel', seat.name,
          `slow placement refresh elapsed_ms=${elapsed} result=${ready ? 'ready' : 'unavailable'}`, at);
      })
    : undefined;
  const proveAlive = (): string | null => {
    const sources = placement?.get();
    if (sources === null) return PLACEMENT_REFRESHING;
    const placementIo = sources === undefined ? io : { ...io, callerSources: () => sources };
    const now = placementOf(placementIo, stateDir, team.session, seat.name);
    if (!now.ok) {
      if (recoveredChannel !== undefined) removeListener(dropDir, process.pid);
      return now.why;
    }
    const generationNow = generationOf(stateDir, team.session, seat.name);
    // A server that bound no claim (it started before its launch wrote one) takes its own
    // launch's first claim, once that launch is proven to be its own; any other claim stays a
    // refusal, and a binding once taken is kept for the life of the process.
    if (boundEpoch === undefined && generationNow.kind === 'claim' && !replacement
      && ownsCurrentLaunch(placementIo, stateDir, team.session, seat.name) === true) {
      boundEpoch = generationNow.epoch;
      brief.epoch = generationNow.epoch;
      writeListener(dropDir, { ...listener, epoch: generationNow.epoch });
    }
    const staleLaunchNow = staleLaunch(generationNow, boundEpoch, seat.name);
    if (staleLaunchNow !== null) {
      if (recoveredChannel !== undefined) removeListener(dropDir, process.pid);
      return staleLaunchNow;
    }
    // The declaration is read fresh for the authorization, never the kept read: a witness taken
    // after a read, or a stamp of a link rather than the file it names, could hold an old roster.
    const file = readTeamFresh();
    if (!file.ok) {
      return `the team file cannot be read now, so this server cannot prove its seat is still declared: ${file.errors[0]?.message ?? 'the team file could not be read'}`;
    }
    if (recoveredChannel !== undefined && (file.root !== loaded.root || dirname(file.path) !== stateDir || !currentRecovery(file.team, placementIo))) {
      removeListener(dropDir, process.pid);
      return 'the recovered channel no longer proves its live conversation';
    }
    return declarationRefusal(file.team, team.session, seat.name);
  };
  const mail: MailContext = {
    root: loaded.root, home: host.home, session: team.session, seat: seat.name, dropDir,
    alive: proveAlive,
    loadTeam: () => { const file = readTeamFresh(); return file.ok && sameFolder(file.root, loaded.root) && dirname(file.path) === stateDir ? file.team : null; },
    send: { ...(host.send ?? realSendHost), home: host.home },
    commandIo: () => {
      const sources = placement?.get();
      if (sources === null) return null;
      const placedIo = sources === undefined ? io : { ...io, callerSources: () => sources };
      try {
        const seats = readState(stateDir).sessions[team.session]?.seats ?? {};
        const caller = callerOf(placedIo, team.session, { seatAtPane: pane => seatAtPaneOf(seats, pane) });
        if (callerVerdict(caller, seat.name, { session: team.session, recordedPane: seats[seat.name]?.pane }).kind !== 'ok') return null;
        return { ...placedIo, caller, cwd: loaded.root };
      } catch { return null; }
    },
  };
  const serving: Serving = {
    mail,
    remoteCheck: { ...mail, active: new Set(), ...host.remoteCheck },
    remoteCheckCalls: new Map(),
    project: team.project,
    seat: seat.name,
    session: team.session,
    root: loaded.root,
    stateDir,
    dropDir,
    home: host.home,
    team,
    // Fresh, as the seat proof reads it: channel admission authorizes the sender against the
    // roster as it is now, never a kept read that could hold an old one.
    loadTeam: () => {
      const file = readTeamFresh();
      return file.ok ? file.team : null;
    },
    teamFileOf,
    channel,
    brief,
    ...(host.channelMark === undefined ? {} : { channelMark: host.channelMark }),
    ...(channel ? { listenerKey: listenerKeyOf(listener) } : {}),
    // Re-proved on every use, not only at start: the seat may be stopped, replaced or relaunched
    // while this process lives, and a launcher-written config that names it again must not make
    // the old process a reader of the new seat. The live placement is read again each time (no
    // file this process can witness shows a pane's terminal placement), and so is the declaration:
    // the team as it is read now, the registry record of a registry-backed team included, so a
    // seat it has stopped, dropped or moved to another session is no longer one this server serves.
    ...(placement === undefined ? {} : { placement }),
    alive: proveAlive,
    env: io.env,
  };
  // Every push re-reads the team and re-proves the seat, and each read asks git for the root. The
  // daemon and the send host hold git's answer (bound to the folder's `.git` witness); a serving
  // seat holds it too, or each push starts git several times (~1 s per push under load).
  const releaseGitRoots = holdGitRoots();
  const stopChannel = channel
    ? watchChannel(serving, streams.write, notice, {
      ...(options.fallbackMs === undefined ? {} : { fallbackMs: options.fallbackMs }),
      ...(options.namesMs === undefined ? {} : { namesMs: options.namesMs }),
      ...(options.redeliverMs === undefined ? {} : { redeliverMs: options.redeliverMs }),
    })
    : null;
  // The listener is published after the folder watch is armed, so a drop written when the
  // listener appears is a named event and is pushed at once. It does not land during the prime
  // and wait out the idle pass.
  if (!writeListener(dropDir, listener)) {
    stopChannel?.();
    placement?.stop();
    releaseGitRoots();
    return refuse('the inbox listener marker could not be written');
  }
  const remoteReplies = new Set<Promise<void>>();
  let inputClosed = false;
  note('bound');
  try {
    // The line the placement wait left owed is the first one served here.
    let next = placed.first();
    for (;;) {
      const result = await next;
      if (result.done === true) break;
      // Long checks must not hold inbox reads or cancellation behind their daemon wait.
      // Other tools retain their existing sequential ordering.
      let remote = false;
      try {
        const message = JSON.parse(result.value);
        remote = message?.method === 'tools/call' && message?.params?.name === REMOTE_CHECK_TOOL;
      } catch { /* The ordinary parser returns the protocol error below. */ }
      if (remote) {
        const pending = Promise.resolve(handleLine(result.value, serving, placement?.prepare)).then(reply => {
          if (!inputClosed && reply !== null) streams.write(reply);
        });
        remoteReplies.add(pending);
        void pending.then(() => remoteReplies.delete(pending), () => remoteReplies.delete(pending));
      } else {
        const reply = await handleLine(result.value, serving, placement?.prepare);
        if (reply !== null) streams.write(reply);
      }
      // The call just answered ran this build's code; the next one runs the installed build's.
      if (notice()) break;
      next = lines.next();
    }
  } finally {
    inputClosed = true;
    for (const controller of serving.remoteCheckCalls?.values() ?? []) controller.abort();
    await Promise.allSettled(remoteReplies);
    stopChannel?.();
    placement?.stop();
    releaseGitRoots();
    try {
      lines.return?.()?.catch(() => {
        // The input is closed below either way.
      });
    } catch {
      // The input is closed below either way.
    }
    streams.close?.();
    removeListener(dropDir, process.pid);
  }
  if (installed !== null) {
    if (host.restart === undefined) {
      io.stderr('team mcp serve: the install changed without an inbox supervisor; reconnect the inbox\n');
      // exit: mcp.serve-reconnect
      return 1;
    }
    await host.restart(installed, boundEpoch);
  }
  // exit: mcp.serve-ended
  return 0;
}

/** The installed identity a pinned build stands for: its version and packed commit. */
function installIdentityOf(build: BuildIdentity): InstallIdentity {
  return { version: build.version, head: build.head };
}

/**
 * A team read kept while every file it depends on stands as it was by stat (`teamReadWitness`):
 * the fresh read runs again only once one of them moves. A failed read is never kept, and a read
 * is kept only when the files the earlier read named stood still across it. Each answer is a
 * copy: no caller can change what the next one is given.
 */
export function keptTeamRead(readFresh: () => LoadResult, home: string): () => LoadResult {
  let kept: { witness: string; loaded: Extract<LoadResult, { ok: true }> } | null = null;
  return () => {
    const before = kept === null ? null : teamReadWitness(kept.loaded, home);
    if (kept !== null && before === kept.witness) return structuredClone(kept.loaded);
    const loaded = readFresh();
    const after = loaded.ok ? teamReadWitness(loaded, home) : null;
    kept = loaded.ok && after !== null && (before === null || before === after) ? { witness: after, loaded: structuredClone(loaded) } : null;
    return loaded;
  };
}

/**
 * Each team folder's validated team file under `home`, one kept read (`keptTeamRead`) per folder:
 * the identity view's reader for other teams. A file that fails validation answers null, as a
 * fresh read does, and is read again on the next ask.
 */
export function keptTeamFiles(home: string): (root: string) => TeamFile | null {
  const readers = new Map<string, () => LoadResult>();
  return (root) => {
    let read = readers.get(root);
    if (read === undefined) {
      read = keptTeamRead(() => readTeamConfigForMail(root, { home }), home);
      readers.set(root, read);
    }
    const loaded = read();
    return loaded.ok ? loaded.team : null;
  };
}

/**
 * What one read of a team depends on, by stat: the registry's record of the team, the team file
 * beside it (the leftover the read compares, or the file it read), the registry files and the
 * machine setting the read consults (teams, projects, entities: the session, lobby, project and
 * policy chain), the root's own landing, and every landing the placement checks walk (the lobby,
 * each trust entry, each seat's cwd, the workspace path) with each of their parent folders. Null
 * when the record's name cannot be formed: such a read is never kept.
 */
export function teamReadWitness(loaded: Extract<LoadResult, { ok: true }>, home: string): string | null {
  const paths = new Set<string>();
  const root = loaded.root;
  try {
    paths.add(teamConfigRecordPath(home, teamIdOf(root)));
  } catch {
    return null;
  }
  for (const one of [loaded.path, join(root, '.agents', 'team.yaml'), teamsFile(home), projectsFile(home), entitiesPath(home), machineSettingsPath(home)]) {
    if (one !== undefined) paths.add(one);
  }
  const team = loaded.team;
  const landings: string[] = [root];
  try {
    landings.push(lobbyOf(home, root, team));
  } catch {
    return null;
  }
  for (const entry of team.trust ?? []) {
    if (typeof entry === 'string') landings.push(resolve(entry.replace(/^~(?=$|\/)/, home)));
  }
  for (const seat of team.seats) landings.push(resolve(root, seat.cwd));
  if (team.workspace.path) landings.push(resolve(root, team.workspace.path.replaceAll('{repo}', team.project).replace('{task}', 'task')));
  // A landing is judged by what it is (a folder, a link) and which one, never by its contents:
  // its inode and mode only, so a folder whose entries change keeps the read.
  const folders = new Set<string>();
  for (let at of landings) {
    while (!folders.has(at)) {
      folders.add(at);
      const up = dirname(at);
      if (up === at) break;
      at = up;
    }
  }
  let words = '';
  const say = (one: string, whole: boolean): void => {
    try {
      const stat = lstatSync(one);
      words += whole
        ? `${one}:${String(stat.ino)}:${String(stat.mode)}:${String(stat.size)}:${String(stat.mtimeMs)}:${String(stat.ctimeMs)}\n`
        : `${one}:${String(stat.ino)}:${String(stat.mode)}\n`;
    } catch (error) {
      words += `${one}:${(error as NodeJS.ErrnoException).code ?? 'error'}\n`;
    }
  };
  for (const one of [...paths].sort()) say(one, true);
  for (const one of [...folders].sort()) say(one, false);
  return words;
}
