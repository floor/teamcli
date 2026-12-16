import { verifiedWakeRead } from '../send/wake-read.ts';
import { noteWakeDelivery } from '../send/wake-delivery-notice.ts';
import { routeAdmittedSendViaTalky } from '../send/talky-route.ts';
import { talkySeatAddress } from '../send/talky-carrier.ts';
import { attemptLedger, copyHistory, deliveryHeader, EXPOSURES, MAX_RESEND_ATTEMPTS, takeCopyNumber, wrapCopy } from '../queue/handover.ts';
import { SOCKET_OFF_ON_ACTIVE, socketSuppressed } from '../queue/floor.ts';
import { withSignedIdentity } from '../comms/identity.ts';
import { grokWakePaneProof, typedPaneProof, type TypedPaneSources } from '../launch/identity.ts';
import { linuxGrokProcesses } from '../launch/linux-grok.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';
import { readProcessParent } from '../process-parent-adapter.ts';
import { channelFlagDropped, claudeAdapterRoot, TYPED_REQUESTED } from '../queue/resend.ts';
import { channelReconnectHint } from '../send/channel-health.ts';
import { ACTOR_LEVEL } from '../queue/floor.ts';
import { channelWithdrawal } from '../queue/channel-liveness.ts';
import { listenerKeyOf, offerAcks } from '../comms/offer.ts';
import { ensureFolder } from '../queue/durable.ts';
import { deferHosted, hostedCommit, hostedFallbackPoint } from '../host/request-scope.ts';
import { exposeBody, exposurePointer as pointerFor } from '../queue/exposure.ts';
import { relayIfConfined } from '../send/confined-outbox.ts';
import { appendDelivery } from '../queue/append.ts';
import { queueLog } from '../queue/log.ts';
import { captureModelDriftFence, clearModelDrift, driftRefusal, modelDriftMode, modelDriftText, observedModelRefusal, reportModelDrift, type ModelDrift } from '../send/model-drift.ts';
import { readEntityModelRule } from '../policy/entity-rule.ts';
import { findAgent as findRegisteredAgent } from '../registry/agents.ts';
import { carriedPointer, carrierDeliveryOf, inlineWake, legBody, legText, oversizedWake, recordDeliveredBody, settleLegBody, typedWakeMaxFor, RUNTIME_WAKE_MAX, type LegBody } from '../send/readable-wake.ts';
import { isTypingLeg, NO_PANE_MESSAGING, QUEUED_NO_EVENT_ADAPTER, refuseTyping } from '../send/no-pane-messaging.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { chmodSync, mkdirSync } from '../host/guarded-fs.ts';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { relayDeliver } from '../send/relay-stage.ts';
import { relayStage } from '../send/relay-stage.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { readArgs, type Args } from '../args.ts';
import { raiseRefusalEvent } from '../bus/refusals.ts';
import { nudgeBusNoWait, type BusNudgeSent } from '../bus/server.ts';
import { postArrivalWebhook, type SenderPostOutcome } from '../bus/webhook.ts';
import { runClientSend, type ClientSendDelivery, type ResolvedClientTarget } from '../client/send.ts';
import { KEY_ISOLATION_LINE } from '../client/records.ts';
import { anotherPaneRefusal, callerOf, callerVerdict, describeCaller, detachedRefusal, isOwner, judgeCallerIn, logTag, noPaneRefusal, readAncestors, standingOf, walkCaller, type Caller, type CallerSources, type SeatStanding } from '../caller.ts';
import { placedCallerTeam } from '../registry/binding.ts';
import { charterTargetOf, ownerSeatRuleAdmits, ownerSeatRuleCovers, ownerSeatStep } from '../client/owner-action-step.ts';
import type { OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { resolveSeatOverrides, seatOverridesOf, seatSettingsOf, type SeatOverrides } from '../config/apply.ts';
import { NOT_A_REPO } from '../file/load.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { clearUnrecognisedScreen, leadOfRoot, noteUnrecognisedScreen } from '../send/unrecognised-screen.ts';
import type { Seat, TeamFile } from '../file/types.ts';
import { agentList, agentStatus, beginHerdrSnapshot, endHerdrSnapshot, evictHerdrAgentList, evictHerdrPaneProcessInfo, paneForegroundCwd, paneProcesses, paneRead, type PaneProcesses } from '../herdr.ts';
import { seatProcessVerdict } from '../launch/identity.ts';
import { channelLaunchFallback, claudeChannelSeat } from '../mcp/launch-config.ts';
import type { Command, Io } from '../io.ts';
import { deliveryWords, effectiveDeliveryClass, seatDeliveryClass, WEBHOOK_QUEUED_WORDS, type DeliveryClass, type WakeOutcome } from '../launch/delivery-class.ts';
import { rulesOf, rulesOriginOf } from '../launch/rules.ts';
import { acquireSeatLock, holderText, seatLockHolder, seatLockPath, type LockHolder } from '../launch/seat-lock.ts';
import { RUN_LOCK } from '../launch/run-lock.ts';
import { readState, temporarySeatLike, updateState, type SeatState } from '../state.ts';
import { readWakeResult, wakeMarkAt, wakePath, wakeResultPath, writeWakeResult } from '../send/wake-marker.ts';
import { cliHookStatePath, reportedModel } from '../launch/cli-hook.ts';

/** How long a real send waits for the daemon's typed-wake child to report. Zero: the send returns
 *  once the daemon has accepted the handoff and staged its copy, and says the outcome is pending.
 *  Waiting held every send to a typed seat for up to 20 s, more while the machine was loaded
 *  (2026-11-17: 22 s for a wake whose first read refused at once, measured after a reboot). The
 *  child still records its ending in the history, the trace and the team log, and the watch's
 *  unread pass wakes the seat again when the wake did not land. */
const HANDED_WAIT_MS = 0;
import { logLine } from '../log.ts';
import { heldWakeRefusal, limitContextOf, pastLimitOf } from '../quota/limit-reset.ts';
import { quotaSeat, accountQuotaHold, accountQuotaWords, quotaRefusalOf } from '../quota/account-hold.ts';
import { wakeRefusalOf, wakeRefusalText } from '../quota/wake-refusal.ts';
import { formatSeatBlocked, readSeatBlock, type SeatBlock } from '../watch/seat-block.ts';
import { readScreen, screenData } from '../watch/screen.ts';
import { markAfterReading, tokenMark } from '../quota/out-of-tokens.ts';
import { messageKeyOf } from '../store/keys.ts';
import { seatCanWork, type CantWorkReason } from '../watch/seat-can-work.ts';
import { briefTransportOf, MEMORY_TRANSPORT_UNSUPPORTED } from '../policy/brief-transport.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { cycleSendBlockedKind, refuseCycleBuild } from '../policy/cycle-gate.ts';
import { codexDaemonForSeat } from '../policy/codex-daemon.ts';
import { contextLine, hasJsonFlag, jsonError, pluralCount, renderTable, writeJson, writeJsonError, type PlanStep } from '../output/index.ts';
import { profileFor, type TypedWake } from '../profiles/index.ts';
import { PENDING_ID, clearPending, dropTaken, markPending, nativeNonceOf, readPending, restoreTaken, takePending, writePending, type PendingNative, type PendingNativeFallbackLeg } from '../send/pending.ts';
import { getAgent, readAgents, updateAgent, recordAgentSessionWhen, recordProvenAgentAddress, type Agent } from '../registry/agents.ts';
import * as projectRegistry from '../registry/projects.ts';
import { findTeams, getTeam, readTeams, teamIdOf, type TeamRecord } from '../registry/teams.ts';
import { crossTeamsFor } from '../send/cross-teams.ts';
import { realSources as realProjectSources, type ProjectSources } from './projects.ts';
import { livePlacement } from '../send/placement.ts';
import { seatSocketDirs, socketAddressOf, type SocketAddress } from '../send/address.ts';
import { admitSend, REMOTE_MAIN_FROM, REMOTE_MAIN_RULE, RULE_SUMMARY, sendGrantFor, senderHeader, teamOf, unverifiedGrantFor, type AdmitContext, type AdmitProjects, type AdmitTeam, type AdmitTeams, type DeclaredSender, type RemoteMainSender, type ReplyContext, type SendSide } from '../send/admit.ts';
import type { RemoteMainRun } from '../remote-main/route.ts';
import type { LeadSignerClient } from '../remote-main/lead-signer.ts';
import { crossMachineSend, handBackRemoteSend } from '../remote-main/send-hook.ts';
import { deliverCompose } from '../send/compose.ts';
import { readSendGrantReads, unverifiedSendGrantRefusal } from '../send/grants.ts';
import { appendHistory } from '../send/history.ts';
import { markAnsweredBySend } from '../send/answered-by-send.ts';
import { ensureRecord, sameFolder, isRead, isRecordSidecarName, isStampedPayload, readRecord, recordStampAt, recordTextOf, signReceiptPayload, signRecord, stampedPayload, stampedSettlement, verifyRecord, writeReceipt, type RecordPayload, type SignedRecord } from '../send/record.ts';
import { attributedBody, copySender } from '../send/sender-claim.ts';
import { legStep, stagedStep, webhookStep, type StepFields } from '../send/steps.ts';
import { isPublicOnly, scanPublicBody, type PrivateListPaths } from '../send/public-only.ts';
import { realRepoRead, type RepoRead } from '../send/repo-visibility.ts';
import { createSession, originRepoOf, type SessionCliSpec } from '../send/session-cli.ts';
import { NATIVE_BODY_MARKER, NATIVE_CHANNEL } from '../send/routes.ts';
import { verifiedPayloadOf } from '../send/wake.ts';
import { daemonSocketPath, isBareShellPane, probeDaemonSocket, requestDaemon, type DaemonResponse, type DaemonSendResponse } from '../send/daemon.ts';
import { deliveryChainOf, deliveryInboxLed, DeliveryChainUnreadable, type DeliveryChain } from '../send/delivery.ts';
import { messagingStoreChainOf, StoreChainUnreadable } from '../send/store.ts';
import { cascadeOrder, cascadeWalk, legClassOf, type WalkLeg } from '../send/walk-cascade.ts';
import { webhookRefusal } from '../send/webhook.ts';
import { namingFor, senderDisplayName, type SenderNaming } from '../send/names.ts';
import {
  deliverCodexNativeRoute,
  deliverHeadlessResumeRoute,
  HEADLESS_RESUME_UNAVAILABLE_REASON,
  isHeadlessResumeCli,
  type HeadlessResumeSpawn,
} from '../send/push-adapters.ts';
import { bindPane, deliverTrigger, draftNote, showsTranscriptToken, TRIGGER_TAKEN_NOTE, type DeliverResult } from '../send/deliver.ts';
import { clearEndpointBlocked, endpointBlockedLine, writeEndpointBlockedNotice, writeRuntimeNotice } from '../send/endpoint-notice.ts';
import { dropMessage, readTriggerLine, TRIGGER_MAX, type NativePane } from '../send/native.ts';
import { skipsAllTypedWakes } from '../send/idle-by-design.ts';
import { deliverTypedWake, herdrTypedWakeHost, isWakeStuckInBox, pointerLine, type TypedWakeHost, type TypedWakeOptions } from '../send/typed-wake.ts';
import { isMainOrchestrator, SEAT_BLOCKED_RULE, SEAT_STATUS_RULE, STUCK_CHILD_RULE, typedPaneRefusal } from '../send/main-pane-fallback.ts';
import { claimBindingIn, currentClaimIn, inboxLive, INBOX_POLL_MS, receiptHeld, type InboxLiveness } from '../mcp/inbox.ts';
import { channelLaunchEnabled, channelNotified, recordChannelHeld, reserveChannelFallback, CHANNEL_HELD_RECEIPT, CHANNEL_LOOK_MS, CHANNEL_PUSH_GRACE_MS, CHANNEL_UNCONFIRMED_REASON } from '../mcp/channel.ts';
import { beginFallbackWalk, type FallbackWalk, type WalkAttempt } from '../send/fallback-walk.ts';
import type { AttemptOutcome, RelayReceipt } from '../send/fallback-events.ts';
import { markTaken } from '../send/taken.ts';
import { isRegistrySpec, parseSpec, resolveTarget, type Target } from '../send/resolve.ts';
import { tokenUnavailable } from '../quota/token-fallback.ts';
import { quotaOutOf } from '../send/quota-out.ts';
import { FRAME_LIMIT, SOCKET_SEND, sendFrame, type SendOutcome } from '../send/uds.ts';
import { compactReaderLine, existingRecordIdsIn, frameFor, readerLine } from '../send/frame.ts';
import {
  declaredInboundOf, heldSocketPath, inboundStaleReason, preciseSocketSkipReason, readHeldSocket,
  socketEligible, socketHeldReason, socketIneligibleReason, socketSkipReason,
  type CrossSessionInbound, type InboundDeclaration,
} from '../send/inbound.ts';
import type { DeliveryLeg, MessagingStore, SettingLevel } from '../settings/inherit.ts';
import { deliveryOrder } from '../settings/resolve.ts';
import { MESSAGE_LINE_MAX, messageSummaryOf, renderMessageDisplay } from '../settings/message-display.ts';
import { messageDisplayInForce } from '../settings/message-display-policy.ts';
import { projectIdOfTeam } from '../dev_mode.ts';
import { deliveryTimeoutInForce } from '../policy/delivery.ts';
import { enterRunMemo, leaveRunMemo } from '../run-memo.ts';
import { messageKeyState } from '../store/keys.ts';
import { buildIdentity, type BuildIdentity } from '../version.ts';
import { modelDiffers, positiveModelObservation, signedSeatModel, signedSeatModelObservation, type SeatModelObservation } from '../status/statusline.ts';
import { clearPreflightReports, reportHeldSend } from '../send/held-reports.ts';
import { NO_STAMPED_FOLDER, mailTreeIn, recordFolderFor, seatMailDirIn, sessionMailDir } from '../queue/mail-tree.ts';

export const USAGE = `Usage: team send <seat> <message> [--subject <text>] [--wait] [--timeout <s>] [--json] [--dry-run]
       team send <seat> --file <path> [--subject <text>] [--wait] [--timeout <s>] [--json] [--dry-run]
       team send <seat> --brief <path> [--subject <text>] [--wait] [--timeout <s>] [--json] [--dry-run]
       team send --client <grant-file> --key <key-file> <address> [--request-id <id>] <message>
       team send --client <grant-file> --key <key-file> <address> [--request-id <id>] --file <path>
       team send --confirm <id> [--json] [--dry-run]
       team send --record <seat> --channel <native> --ms <N> [<message>] [--json] [--dry-run]
       team send --record <seat> --channel <native> --ms <N> --file <path> [--json] [--dry-run]
       team send --list [--json]
       team send <seat> <message> --request [--reason <text>] [--json]
       team send <seat> <message> --approval <request-id> [--dry-run] [--json]

Declare work with a first body header: Work-Kind: build, merge, review or test.
This header also belongs at the start of --file/--brief drafts and cross-machine
messages. During cycle=build, review/test work is refused for every recipient;
build/merge work can reach any role. Unmarked work to reviewer/tester seats stays
refused. The subject and message kind do not declare the work kind.

Writes one message to one seat. A plain send writes the body whole to a drop file
(mode 0600, atomic rename) and types one short trigger line, for every seat; a
sender whose own file declares Claude Code, to a Claude Code seat, gets the native
handoff below instead. The body is never split across several writes. A seat whose
CLI builds its own work item from its screens — a profile with a compose module —
still gets the drop file, but the body is typed through those screens and never
becomes a trigger line; delivered there means the CLI printed the line that creates
the item. On the typed leg the run is sent (unconfirmed): the line left the seat's
input box after that trigger line and Enter, and the pane host reported the seat working — or
done or blocked, changed from the status read before Enter — or the transcript shows
the drop being read; no signed receipt has come back, so the message is never called
read. The pane must not be a dialog this command already classifies (question,
permission, trust, vendor notice, provider error, rate limit). A rate-limit screen is not
that wall when a readable prompt sits below the limit line and every window on the status
row shows quota left. A row with no prompt, or any window with none left, keeps the wall. A
screen that is one of those is not reached: the kind and the drop path are named, and
nothing further is pressed. Who may call it is the registry's decision, default deny: the
owner; an orchestrator to an orchestrator of its own team or entity; an orchestrator
or operator to a seat of its own team; a seat whose role is operator to another such
seat of its own team; an assistant seat to its entity's coordinator; the entity's main
orchestrator to any seat of the entity's teams; any seat to its
own team's orchestrator; or an owner-signed grant naming send. The record is signed
with the checkout's message key, and its payload names the sender and the rule that
admitted it. A recipient may be <seat>@<team>@<node> to select an existing
machine route; node uses lower case letters, digits, dots and dashes (at most
63 characters). This machine's node selects the local team. A bare <seat>@<team>
selects a running local team first. When a known peer has the same team name,
a note on stderr gives the explicit @node address for reaching that peer.
Without a local team the existing cross-machine routes apply. The selector
grants no additional authority. --list sends nothing: it prints
the file's seats and the seats of the other teams of the same entity, each
with the project its team sits in — another team's seat reads <seat>@<team> —
and needs no caller check. --request records this send for the owner seat and sends nothing;
--reason <text> is the short reason the card shows; --approval <request-id> runs the send the owner seat signed, with no owner terminal, and a signed
always rule for team-send covering this folder admits the run with no request. The owner answers
on the owner page. --dry-run resolves the seat and the
legs the run would walk, writes no drop file, and types nothing. It
writes no record, dials no socket and appends no line to the team log: a dry run
writes nothing, and the log records writes. Under --json its document's \`delivery\`
names every leg in order with \`eligible\` and the reason it would be skipped, including
the socket leg a Claude receiver's files keep out.

A send walks the owner's cascade: the channel-class legs the receiving seat's delivery
order names, then the typed leg, then the drop file. For Codex with no declared order, the
runtime queue leads when its signed
codex-daemon setting is on, followed by a typed wake before the drop; when off,
the typed wake leads. A receiving CLI whose profile declares its own session call is walked
that call first while no level declares an order. Nothing declared leaves typed, then drop.
A declared order names the legs the seat accepts, and the cascade sets the order they are
tried in — a word placing the drop first still walks it last, because the channel classes
and the typed leg are tried before it. The mcp-inbox name is retired — no longer a leg: the
MCP inbox is the store's reader, and a push from an MCP server is not a wake; a word that
still names it is read as an alias and dropped, never an error, and \`team check\` names the
word for removal. A level of that seat's own
chain, entity, project, team, seat, may drop legs from the order or put the legs it keeps in a
different order, and may add
native, the sender's own frame, headless-resume, a headless runtime's own turn,
session, a CLI's own session-creating call, or place socket anywhere: a word naming a leg
the order does not have, or naming
one twice, is set aside and the order in force stands. Each leg in turn
either takes the send, which ends the walk, or definitely cannot take it, which
hands the send to the next leg and is recorded as a failure. A typed leg that
finds no live agent — no agent carries the seat's name in its session, or the
session cannot be read — types nothing and hands the send to the next leg, its
reason recorded as \`typed: <reason>\`; once it types, its own outcome is the
send's. The drop
leg writes the same 0600 drop file and types nothing at all. A seat the file marks
human: true walks the drop leg alone, whatever its delivery order or the default
says: every other leg is kept out — each one's reason is recorded — and the walk
writes the drop file, with nothing typed and no frame sent. The history line names
the channel the send went by and the legs that failed before it.

The MCP inbox is the store's reader, not a delivery leg (\`src/send/walk-cascade.ts\`):
the signed record every leg writes is what its server reads, the same records \`team drops
--read\` reads, and a push from an MCP server is not a wake. A \`delivery_order\` that still
names \`mcp-inbox\` keeps the word — the catalogue reads it as an alias — and the word is
dropped from the order before the walk; \`team check\` names the word for removal. A receipt
the inbox's \`inbox_read\`
call leaves on a record the drop leg stored is still the read the watch promotes; the drop
leg itself waits for no receipt and ends the walk.

The summary line is the leg's recorded outcome, not the seat's delivery class. A class
that names an event adapter is not a leg, so it is never printed as \`woken\`. A channel
notification marker is not a receipt: that ending says \`notified, not yet read\`. A drop
that no adapter leg took says \`queued, not woken\`. A profile that declares a typed wake
says so in the same sentence when that wake ran, and a wake this run tried says what it
saw: a wake that ran and did not deliver names its reason, and one the run never reached
says it did not run. A delivered line needs no class: the delivery itself is the answer.

The outcome is one of eight, and none of them is silent:
  delivered    the socket path (exit 0): the frame was taken, printed \`delivered (socket)\`
               with no look at the box; \`delivered (read)\` when a transport leg's receipt
               came back inside its grace — the seat read the message, which is not a
               claim that it acted on it. A trigger typed into a composer is never
               delivered: it is \`sent (unconfirmed)\`
  sent         a leg's success with no signed read receipt (exit 0). The drop leg left
               the 0600 record in the seat's drop folder and typed nothing; the typed
               leg wrote the same record and the trigger left the composer, and its
               line says \`trigger taken, no read receipt yet\`
  answered     --wait: a reply record on the thread arrived within the window; the
               reply follows on stdout (exit 0)
  held         exit 1, with the reason and held-send count. A model-drift hold stops before
               the body is read or kept; the sender must retry after repair. Other holds
               name the retained copy. One notice names the seat, reason and count to its
               lead, and the output says whether that notice was delivered or still waits.
               A socket frame that lands at the receiving box's held-message
               dialog is not this run's to see: the send reports \`delivered (socket)\` at
               the frame, and the daemon's presence pass records the hold afterwards, once
               for that id, and keeps the socket out until the declaration is re-confirmed
  not-submitted the line was typed and the seat never took it (exit 1): Enter was
               pressed up to three times, and only to a box still holding exactly the
               trigger; the message names what the box holds, faint suggestions not
               counted, the drop path, and where the unsent text went — pasted back,
               or kept in its copy with the copy's path. A compose seat's brief that
               was typed and never confirmed is also not-submitted: its message names
               the screen that never came and the one line that repairs it
  timeout      --wait: the record was sent, and no reply record on the thread arrived
               within the window (exit 1); the thread stays open
  unreachable  no leg could take the send (exit 1): the typed leg found no live
               agent and no leg stood behind it, the pane is one of those dialogs,
               or the pane would not take the trigger. A compose seat refuses here,
               naming the repair, when the module stopped before typing anything
  refused      nothing was sent (exit 1): not a declared seat, a trigger that would
               exceed the measured line length, or a caller that may not send

--wait writes the signed message record through the receiving seat's delivery walk
and waits up to --timeout seconds (default 120, up to 86400) for the first verified
reply record on the thread (written by \`team reply <id> <text>\`). A seat the file
marks human: true walks the drop leg alone and types nothing. When the window
closes with no reply on the thread, the run exits 1 (timeout) and the thread stays
open; a reply after the window still arrives on the thread.

--json prints one document instead of the lines: the action surface and the
outcome in one — {format, dry_run, status, action_summary, project, session, seat,
channel, ids, thread?, reply?, plan?, delivery?} — and --list prints its own: {format, project,
session, seats, summary}. \`delivery\` is the resolved walk's legs in order: a real send's
entry is attempted (its transport was reached, with the reason when the transport did not
take the send), queued (another command holds the seat's lock, so the leg left the record
and its marker for the delivery that follows), skipped (a rule kept it out, with the
reason), refused (a rule ended the walk, with the reason) or not-reached (the walk ended
before it); a dry run lists candidate or skipped with \`eligible\` and the reason. A run
that exits 1 or 2 writes the structured error document instead — {error: {id, message,
repair}} — and stderr stays empty; a send that resolved its walk carries the same
\`delivery\` list there too. When another command holds the seat's lock, the reachable
legs queue the send instead of refusing: the signed record and its marker are written
without that lock, nothing is typed, and the run answers \`<seat>: queued (receiver
busy) (<leg>, <n> ms; id <id>)\`, exit 0, with the id the delivery keeps, never a claim
of a read. A compose seat has no queued leg — nothing on the watch's side walks its
screens — so its held lock stays a refusal, and its line says the send was not queued
and to run it again when the seat is free.
--file reads the body from a file instead of the one <message> argument; --file -
reads it from standard input, and --brief - does the same. A command-bearing or
multiline body — code, a log, a brief — is safest from a file or a pipe: the
shell can rewrite an inline message, while a single-quoted argument is passed
through unchanged. --brief reads a whole draft brief into the body, exactly as
--file does, and is the form to use when the message is a brief: a body that is
only a path to a brief file (a lone path naming a briefs/….md file) is warned
about on stderr, on either form, because a reader cannot open a file it was not
given. A multiline body that looks like terminal output — two or more lines
starting with a check mark or a bracketed number — is warned about on stderr and
sent unchanged, never cut.

--subject writes one display line beside the body: it fills the {subject} slot
of the message-display template and never stands in for {summary}, which is
always the body's own first content line. The word is sanitised like every
other field; a blank --subject is no subject at all.

A Claude Code seat's native leg is the sender's own cross-session SendMessage, which this
process cannot make for it. A sender whose own file declares Claude Code gets the handoff
instead of a skip: the recipient's live pane is found, its socket resolved, and the pair is
admitted exactly as a plain send's is; one pending record is written to the caller's own
project state (mode 0600, one file per id) and the run prints the exact target, the body and
the one line that records the delivery — then exits 0, status native. Nothing is delivered by
that run. The sender makes the call itself, and \`team send --confirm <id>\` writes the one
history line (outcome delivered, via native, the span from the handoff to the confirm) and
clears the pending record. A confirm is the handoff's own decision: the pair, the body and
the address are the ones the record carries, and the caller must be the sender that printed
it. A delivery that is never confirmed has no history line; --record below writes one by
hand.

--record writes no drop file, sends no frame and touches no pane: the sender
delivered with its own tool (a Claude Code seat's cross-session message), and this
writes down that delivery — one history line, outcome delivered, via native, with
the span the sender measured in --ms (a whole number of milliseconds). --channel
takes native, the one channel this half exists for, and is required beside --record;
--wait and --timeout are refused there, because nothing is delivered here. The
recipient's record and admission are judged exactly as a plain send's — a recorded
delivery is never a way around the rules — and the body is optional: given, it is
recorded verbatim, and without it the line says the text did not pass through this
CLI. \`team route <seat>\` answers the address such a delivery uses.

--client sends as an external client principal named by an owner-signed grant, never
as the owner or a seat: the request is signed with the client's own key and one
signed drop is written to the entity's orchestrator — \`orchestrator@<entity>\` is the only
address this build admits. The same signed record is then carried through that
seat's resolved delivery order — its own inbox channel, the cross-session socket
when the seat's launch declares \`crossSessionInbound: accept\`, and the typed
trigger, or the order the seat's files declare — so a seat in the middle of a turn
can take the message. Only those three legs are walked: the drop the grant wrote is
already the durable copy, and the native and headless-resume legs belong to the
seat's own runtime. The walk never changes the invocation's outcome: a leg that is
skipped, refused or held leaves the signed drop where the seat reads it, and a
human's pane is never dialed or typed into. The frame names its sender
\`Message from Grok Bot (owner)\`, and the record keeps the client's own principal:
from client:grok-bot, no seat id, and the grant binding in from_client. The grant names the destination
entity and the orchestrator role, expires within 7 days (or what the owner's
client-grant-max-duration policy allows, up to no end date) and is refused once revoked.
A request id is used once. The key file is mode 0600 in the client's own
configuration folder. Key isolation is not enforced: every process running as the
same user can read that file, and each client send says so on stderr.

Not in this build: broadcast.
Exits 0 when delivered, answered, listed, recorded, or resolved by --dry-run,
1 when held, not-submitted, timed out, unreachable, stopped, or refused, 2 when
the invocation or team file can't be read.
`;

/** The walk's ending as a direct-only caller reads it: which route took the send or ended it,
 *  the one message id every attempt carried, and the signed record's path when one was staged. */
export type DirectSendResult = {
  outcome: AttemptOutcome;
  route: string;
  id: string;
  record: string | null;
  reason?: string;
};

/**
 * The watch's idle dispatch uses this hook. With it set, the send walks only routes that reach a
 * live receiver: the event legs, and the profile-gated typed wake for a seat whose profile
 * declares one (its guarded seam, rechecked before every key). The native leg and the drop leg
 * (a stored copy rather than a wake) are not attempted. The walk's ending is
 * handed back as a result instead of only an exit code. Admission, the delivery order and every
 * remaining route's rules are the same ones an ordinary send runs.
 */
export type DirectSendHook = {
  /** The pane and CLI the caller's own pass saw for this seat: the send is bound to them, and a
   *  seat the session no longer lists at that pane, or whose file names another CLI, is refused
   *  before any route is attempted. */
  expect?: { pane: string; cli: string };
  /** A caller's own narrowing recheck, run after preparation and immediately before each route
   *  a direct walk could transport on, socket or a functional headless route. On the watch's own
   *  run the principal's actual verifier is composed in front of it whatever this holds — omitted
   *  or permissive, it can only narrow, never replace. A refusal ends the walk without another
   *  transport attempt; a throw is read as a refusal, never as consent. */
  guard?: () => { ok: true } | { ok: false; why: string };
  /** Called once, when a route's ending closes the walk, before the command returns. */
  ended(result: DirectSendResult): void;
};

/**
 * The watch process's own principal for one direct-work send. It is established only by the
 * internal `sendWatchDirect`, after `verifyWatchAuthority` proves this process holds the watch:
 * no command line, no delivery-order request and no io caller can set it. `recheck` is the actual
 * verifier bound to the host's captured epoch, asked again before every direct transport; the
 * watch host's own report or a wrapper's boolean is never read as authority.
 */
export type WatchSendPrincipal = {
  /** The team root this watch host captured. Admission compares it, canonically, with the team
   *  file the run loaded: equal session names in another root are not this watch's team. */
  root: string;
  session: string;
  pane?: string;
  recheck(): { ok: true } | { ok: false; why: string };
};

/** One seat a reminder's due instant addresses: the root its team file is loaded from, the
 *  session that file names, and the declared seat. */
export type DaemonRecipient = {
  root: string;
  session: string;
  seat: string;
};

/**
 * The machine daemon's own principal for one reminder send. It is established only by the
 * internal `sendDaemonDirect`, after the daemon state record and the single-instance lock prove
 * this process is the daemon: no command line, no delivery-order request and no io caller can set
 * it. Admission admits exactly the recipients this principal carries, in their own roots and
 * sessions; `recheck` is the same identity check, asked again before every transport the walk
 * could take. A stale record, a replaced daemon or an exception is a refusal, never consent.
 */
export type DaemonSendPrincipal = {
  /** The reminder's name and the wall-clock due key this principal was established for. */
  reminder: string;
  due: string;
  /** The seats this due instant addresses; a target outside the list is refused. */
  recipients: readonly DaemonRecipient[];
  /** The roots the daemon hosted when the principal was established. */
  roots: readonly string[];
  recheck(): { ok: true } | { ok: false; why: string };
  /** Ordinary notices address the lead; external alarms require their exact intake proof. */
  notice?: 'stuck-child' | 'seat-blocked' | 'drops-archived' | 'seat-status' | 'external-alarm';
  /** Present only on the intake's freshly verified, data-only notice principal. */
  externalAlarm?: { target: string; entity: string };
};

/**
 * The entity's main orchestrator of another machine, for one send that arrived over ssh. It is
 * established only by `team remote-main send` after `admitRemoteMain` verified the owner-signed
 * remote-main record and the sshd ancestry (src/remote-main/admit.ts): no ordinary placement
 * yields it. Admission admits a declared seat of a team of that entity on this machine and
 * nothing else; `recheck` asks the same admission again before every transport.
 */
export type RemoteMainSendPrincipal = {
  entity: string;
  /** The orchestrator's seat and team on the machine it runs on, and that machine's name. */
  seat: string;
  team: string;
  machine: string;
  /** Optional project grand orchestrator origin on the source machine (`--for <seat>@<team>`). */
  origin?: { seat: string; team: string };
  recheck(): { ok: true } | { ok: false; why: string };
};

export type SendHost = {
  /** Trusted inline entry used by the seat-bound MCP server, never parsed as CLI options. */
  inlineMessage?: string;
  /** The live agents of a session; null when herdr can't be reached. `cli` is the agent herdr
   *  reads on the pane (`claude`, `codex`, …), the process name a CLI profile names — null or
   *  absent when herdr reported none. */
  agents(session: string): { name: string; pane: string; cli?: string | null; session?: string }[] | null;
  /** A pane's process pids, or null when the pane can't be read. */
  processInfo(session: string, pane: string): PaneProcesses | null;
  /** The folder the session sockets live in; the real one is the runtime temp folder's. */
  socketsDir: string;
  /** Where else a session's own sockets have been found: this Mac's Claude Code wrote them
   *  at /tmp/cc-socks while `tmpdir()` answered the per-user runtime folder, so discovery
   *  tries this one after socketsDir. The real host only; tests fake one folder. */
  socketsDirAlt?: string;
  deliver(socketPath: string, frame: string): Promise<SendOutcome>;
  /** Types a native seat's trigger and reads herdr's status. Tests pass a fake. */
  native: NativePane;
  /** The pane operations a profile's `typed_wake` needs, bound to one session. Absent, the real
   *  herdr binding is used; tests pass a fake. Every other binding in this host still refuses to
   *  type — this one is the single wake the profile gate allows (src/send/typed-wake.ts). */
  typedWake?: (session: string) => TypedWakeHost;
  /** Fresh terminal-host and process readings for a direct typed wake's launch-identity proof
   *  before each key (src/launch/identity.ts `typedPaneProof`). Absent, a direct typed wake types
   *  nothing. */
  keyOwner?: TypedPaneSources;
  now(): Date;
  /** The id a native handoff prints and records under; the real host mints a UUID, and a test or
   *  the docs runner pins one so the printed confirm line is exact. */
  newId?: () => string;
  /** The id a send record is written under when a test pins it; the real host mints a UUID. */
  sendId?: () => string;
  /** How long a client send waits for the shared grant lock before refusing busy. The real host
   *  leaves it at the client module's own bound; a test sets a short wait. */
  clientLockWaitMs?: number;
  home: string;
  /** The credential store an owner-seat answer is confirmed against. Absent: the system store. */
  ownerSeatStore?: OwnerSeatKeyStore;
  /** The project registry, for the project each seat's team sits in. The real one when absent;
   *  a test stands in for it. */
  projects?: ProjectSources;
  /** Optional override for the per-project send daemon socket path. */
  daemonSocket?: string;
  /** The receiving seat's own chain for the delivery order — entity, project, team, seat. Left
   *  out (the real host does), the chain is read from the files: the receiving team file's own
   *  key and the seat's, and the registry project's (`src/send/delivery.ts`). A test hands in a
   *  chain to decide the order without a file to write. */
  delivery?: Partial<Record<SettingLevel, readonly (DeliveryLeg | PendingNativeFallbackLeg)[] | undefined>>;
  /** The store this send leaves behind for the receiving seat — `first` (the walk's shipped
   *  shape), `parallel` or `none`. Left out (the real host does), the chain is read from the
   *  receiving seat's signed records and its team file's words (`src/send/store.ts`). A test
   *  names the store to exercise one value without a signed record to write. */
  store?: MessagingStore;
  /** How long a receipt-earning transport leg (native queue, headless resume, typed) waits for
   *  its receipt, in milliseconds. The real host leaves it at `INBOX_GRACE_MS`; a test sets 0
   *  (beside a listener it also writes) to see the unconfirmed ending without waiting, or a
   *  small number to watch the receipt land. */
  inboxGraceMs?: number;
  /** Out of tokens. The real host reads the recipient token mark; a test injects the observation and
   *  absent is none. */
  tokens?: (session: string, seat: string, dir: string) => { reason: 'out of tokens' } | undefined;
  /** How long a typed wake waits for a working screen or a read receipt. Absent, the wake's own bound. */
  wakeVerifyMs?: number;
  /** The poll interval inside that bound. Absent, the wake's own interval. */
  wakePollMs?: number;
  /** Whether the drop's read receipt is already verified. Absent, the wake does not ask. */
  wakeReceipt?: (input: { dropDir: string; id: string; seat: string; root: string; session: string; home: string }) => boolean;
  /** How long the channel leg waits for the seat server's push marker, in milliseconds. The real
   *  host leaves it at `CHANNEL_PUSH_GRACE_MS`; a test sets 0 to see the ending without waiting,
   *  with the marker it also writes already in place. */
  channelGraceMs?: number;
  /** A launch brief's bounded wait for its new, epoch-bound channel listener (10 s by default). */
  briefChannelReadyMs?: number;
  /** Deadline for a watch notice. Only its bounded channel route and durable store are used. */
  noticeTimeLeft?: () => number;
  /** How long `--wait` polls for a reply record on the thread, in milliseconds. Left out on the
   *  real host so `--timeout <s>` (default 120s) sets the window; a test sets a small number or 0
   *  to exercise the thread wait without sleeping. */
  waitMs?: number;
  /** How long a typed handoff the daemon's endpoint dropped waits for the endpoint to answer
   *  again before it is asked once more, in milliseconds. The real host leaves it out
   *  (`HANDOFF_RETRY_WAIT_MS`); 0 does not ask again. */
  handoffRetryMs?: number;
  /** How long a send handed to the daemon's typed wake waits for the child's outcome, in
   *  milliseconds. The real host waits `HANDED_WAIT_MS`; a test's host leaves it out (0) and
   *  sees the handoff line. */
  handedWaitMs?: number;
  /** The build this process runs, compared against a live inbox listener's marker. Left out
   *  (a test's host), the retired inbox name's receipt wait keeps the liveness-only check. */
  build?: () => BuildIdentity;
  /** The direct-only ending hook: when set, only wake legs are walked (the typed one only where
   *  the profile declares it) and the ending is reported once. The watch's idle dispatch is its caller. */
  direct?: DirectSendHook;
  /** The watch's own sender principal, set only by the internal `sendWatchDirect`. Absent, the
   *  caller is placed from the ordinary sources (`io.caller`, `io.callerSources`, ancestry). */
  watch?: WatchSendPrincipal;
  /** The machine daemon's own sender principal for a reminder, set only by the internal
   *  `sendDaemonDirect`. Absent, no daemon send is possible: the ordinary placement never yields
   *  this kind. */
  daemon?: DaemonSendPrincipal;
  /** The remote main orchestrator's principal, set only by `team remote-main send`. */
  remoteMain?: RemoteMainSendPrincipal;
  /** Runs one command on another machine of the entity over this user's ssh (the Mac side of
   *  the remote main orchestrator). Absent: the real ssh (src/remote-main/route.ts). */
  remoteRun?: RemoteMainRun;
  /** Requests a durable send from the host-owned lead signer. It never gives a seat a key. */
  leadSigner?: LeadSignerClient | null;
  /** Optional process runner override for the `headless-resume` leg (`gemini` / `cursor-agent`). */
  headlessResumeSpawn?: HeadlessResumeSpawn;
  /** The Codex native route a reply's (and a re-send's) walk takes. Absent (the real host), the
   *  runtime's own route; a test hands in a queue that records what it was given. */
  nativeRoute?: typeof deliverCodexNativeRoute;
  /** The two external private lists a public-only body is scanned against. Absent (the real
   *  host), the machine's default paths are read; a test hands in its own files, so no send
   *  touches the machine's lists. */
  privateLists?: PrivateListPaths;
  /** The repository read a public-only session leg makes on the repository it would target.
   *  Absent (the real host), one credential-free read of the forge's own record; a test hands in
   *  its own answer, so no send touches the network. */
  repoVisibility?: RepoRead;
};

export const realHost: SendHost = {
  agents: (session) => agentList(session)?.map((agent) => ({ name: agent.name ?? '', pane: agent.pane, cli: agent.agent, session: agent.session })) ?? null,
  processInfo: (session, pane) => paneProcesses(pane, session),
  // The probe's path shape: `<tmp>/cc-socks/<pid>.sock`, the runtime temp folder's own
  // (observed on this Mac as /tmp/cc-socks; a version-specific observation, not a public
  // API contract).
  handedWaitMs: HANDED_WAIT_MS,
  // Read when a send looks, not when the module loads: the warm send host serves callers whose
  // runtime temp folder differs from its own (rfc-bus-send-server §2.4).
  get socketsDir() { return join(tmpdir(), 'cc-socks'); },
  // A fixture that assigns a folder replaces the reading with that plain value.
  set socketsDir(value: string) { Object.defineProperty(this, 'socketsDir', { value, writable: true, enumerable: true, configurable: true }); },
  socketsDirAlt: '/tmp/cc-socks',
  deliver: (socketPath, frame) => sendFrame(socketPath, frame),
  native: {
    // No pane messaging: a send never types (src/send/no-pane-messaging.ts).
    typeText: refuseTyping,
    pressEnter: refuseTyping,
    status: (session, pane) => agentStatus(pane, session),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    paneText: (session, pane) => paneRead(pane, 40, session),
    sendKey: refuseTyping,
    foregroundCwd: (session, pane) => paneForegroundCwd(pane, session),
  },
  typedWake: (session) => herdrTypedWakeHost(session),
  // Fresh readings, never the send's snapshot: a direct typed wake's launch-identity proof.
  keyOwner: {
    agents: (session) => {
      evictHerdrAgentList(session);
      return agentList(session)?.map((agent) => ({ name: agent.name ?? '', pane: agent.pane, ...(agent.session === undefined ? {} : { session: agent.session }) })) ?? null;
    },
    processes: (pane, session) => {
      evictHerdrPaneProcessInfo(pane, session);
      return paneProcesses(pane, session);
    },
    processStart: (pid) => processStartOf(pid),
    processParent: readProcessParent,
    ...(linuxGrokProcesses === undefined ? {} : { grok: { processes: linuxGrokProcesses, screen: (pane, session) => paneRead(pane, 40, session) } }),
  },
  now: () => new Date(),
  home: homedir(),
  projects: realProjectSources,
  build: () => buildIdentity(),
  tokens: (_session, _seat, dir) => tokenMark(dir, _seat),
  wakeReceipt: (input) => verifiedWakeRead(input, input.dropDir),
};

const send: Command = (argv, io) => runSend(argv, io, realHost);
export default send;

/** The wait's default window, in seconds. */
export const DEFAULT_WAIT_S = 120;

/** The longest a wait may run, in seconds — a day. */
export const MAX_WAIT_S = 86_400;

/** How one leg of the resolved walk stands. `attempted` means this run reached the leg's own
 *  transport; `skipped` means a rule kept it out before anything was written; `refused` means
 *  the leg ended the walk; `not-reached` means a leg before it ended the walk first. A dry run
 *  walks nothing, so its entries are `candidate` or `skipped`, with `eligible` saying which. */
type LegState = 'attempted' | 'queued' | 'skipped' | 'refused' | 'not-reached' | 'candidate';

/** One ordered entry of a send's delivery report. The leg's own name is here, so the reason
 *  never repeats it: a reader joins the two. */
type LegReport = {
  leg: WalkLeg;
  state: LegState;
  /** On a dry run: whether the walk would take this leg. Absent on a real send. */
  eligible?: boolean;
  /** Why the leg was skipped or refused, or why an attempt did not take the send. */
  reason?: string;
};

/** The entry the walk left for one leg, whatever state it already holds: a leg the walk marked
 *  `attempted` before its transport answered ends as a queue or a refusal, and the report says
 *  which. A run with no resolved walk (a brief's own delivery) has no list to mark. */
function setLegState(report: Report, leg: WalkLeg, state: LegState, reason?: string): void {
  const entry = report.delivery?.find((one) => one.leg === leg && one.state !== 'not-reached');
  if (entry === undefined) return;
  entry.state = state;
  if (reason !== undefined) entry.reason = reason;
}

/** What the run reports besides its streams: the caller chose the document, the seat it
 *  names, the id of the frame it composed (null until one is built), and the team and session
 *  the send addresses, read from the receiving team file once it names one. */
type Report = {
  /** Recipient model drift is advisory unless the observed model violates an existing rule. */
  recipientDrift?: string;
  /** Why the receiving seat's channel was not walked, when its process carries no channel flag. */
  channelNote?: string;
  heldWithoutRoute?: boolean;
  missingListenerSeat?: string;
  json: boolean;
  seat: string | null;
  sent: string | null;
  project: string | null;
  session: string | null;
  /** The receiving team's reporting scope; never used to admit or deliver the original send. */
  holdScope?: { root: string; project: string; session: string; lead: string; leadSpec: string; senderLeadSpec: string; dry: boolean };
  /** The team the sender stands in, by team id: every history line this run writes carries it,
   *  so a reader in another team resolves the sender like the record does. A run that refused
   *  before a team was read names none, and writes no history line anyway. */
  from_team?: string;
  /** The typed wake this send attempted without delivering, and whether any key reached the
   *  pane: carried into every history line the send writes after it, as `wake_keys_sent`. */
  typedWake?: { keysSent: boolean };
  /** The resolved walk's legs, in order: a real send fills each state as the walk runs, and a
   *  dry run lists the candidates it would walk. Absent on a run that never resolved a walk. */
  delivery?: LegReport[];
  /** The receiving seat's delivery class in plain words, when the run resolved one. A line that
   *  ends without a delivery appends it, so `sent (unconfirmed)` never stands as the whole answer
   *  to whether the seat will read the message. Absent on paths that never read the class. */
  deliveryWords?: string;
  /** The class those words came from, set wherever the words are: the drop leg's ending reads it
   *  back to say `queued, not woken` — never `sent (unconfirmed)`, which reads like success — when
   *  the seat it stored the record for is one nothing wakes while it is idle. Absent on the same
   *  paths the words are. */
  deliveryClass?: DeliveryClass;
  /** What the send's own webhook post ended as, when the receiving seat configures an adapter and
   *  the send wrote a fresh record: set right after that record is signed, and read by the
   *  summary line. Absent when nothing was posted — no adapter, a route that names nothing usable,
   *  or an id whose record was already there — and the class words then stand as before. */
  webhookPost?: SenderPostOutcome;
  /** Set when the native route's recorded socket is not listening. The drop ending prints the
   *  blocked line, the same line is written to the lead, and the history outcome stays
   *  `queued, not woken`. The value is the probe's own reason. */
  endpointBlocked?: string;
  /** A candidate for the Claude re-send scheduler; acceptance still checks its stored stamp,
   *  current root and readable delivery history at the ending, never just the intended write. */
  resendQueue?: { root: string; dropDir: string; id: string };
};

/** The address as the caller wrote it, kept on the history line beside the resolved seat: the
 *  spec and the registry id it resolved to (`agt_…`). Absent when the spec was the seat's own
 *  name, which `to` already carries. */
type SentAs = { spec: string; resolved: string };

/** The sender's team as every history line this run writes carries it. */
function historySender(report: Report): { from_team?: string; wake_keys_sent?: boolean } {
  return {
    ...(report.from_team === undefined ? {} : { from_team: report.from_team }),
    ...(report.typedWake === undefined ? {} : { wake_keys_sent: report.typedWake.keysSent }),
  };
}

/** The receiving seat's runtime record, when the team's state can be read: the launch's own
 *  words, which the class reader trusts over the file's. A state that cannot be read is no
 *  record: the class then falls to what the file and the launch line prove, never to a guess. */
function seatStateOf(dir: string, session: string, seat: string): SeatState | undefined {
  try {
    return readState(dir).sessions[session]?.seats[seat];
  } catch {
    return undefined;
  }
}

/** A Codex seat whose launch is running: its record is not yet `ready`, and a live run holds the
 *  session's run lock (a swap, restart or `up`). That launch hands the mail waiting for it to the
 *  new CLI as its first turn once it is ready (`mailFirstTurn`), and records `ready` before it
 *  looks, so a drop written before this reading is in the inbox the launch reads. A record left
 *  `launched` by a run that died holds nothing: no live run holds the lock. */
function launchHoldsMail(dir: string, session: string, seat: string, cli: string): boolean {
  if (cli !== 'codex') return false;
  const stage = seatStateOf(dir, session, seat)?.stage;
  if (stage === undefined || stage === 'ready') return false;
  const holder = seatLockHolder(dir, session, RUN_LOCK);
  return holder !== null && holder.held > 0;
}

/**
 * The pane to read for "is this seat back at its shell" when the terminal host no longer lists the
 * seat. Herdr drops a seat from its agent list as soon as its CLI exits and keeps the pane, so the
 * seat's recorded pane is the only place left to look. Undefined when the session cannot be read,
 * the seat is listed, or no pane is recorded: only the process table of that pane is read from
 * it, never its screen, and nothing is ever typed into it on this reading.
 */
function unlistedSeatPane(host: SendHost, dir: string, session: string, seat: string): string | undefined {
  if (typeof host.agents !== 'function' || typeof host.processInfo !== 'function') return undefined;
  const agents = host.agents(session);
  if (agents === null || agents.some((agent) => agent.name === seat)) return undefined;
  return seatStateOf(dir, session, seat)?.pane;
}

/** One watch cycle's observation, used only to classify whether a seat can take work.
 *  Delivery and key ownership obtain their own current evidence. */
type WorkBlockObservation = {
  at: number;
  agents: NonNullable<ReturnType<SendHost['agents']>>;
  processes: Readonly<Record<string, PaneProcesses | null>>;
  screens: Readonly<Record<string, string>>;
};

/** A seat that cannot take work, read once before any route. Wake-not-taken is not decided
 *  here: that reason exists only after a typed wake. No pane is not "no CLI". `seen` is the
 *  pane text this send already read; when it is passed, this check does not read the pane again. */
function workBlock(
  host: SendHost,
  dir: string,
  session: string,
  seat: string,
  cli: string,
  vendor: string | undefined,
  seen?: { raw: string | null; at?: number },
  scope?: ReturnType<typeof quotaSeat>,
  observation?: WorkBlockObservation,
): { reason: CantWorkReason | 'seat blocked'; line: string; detail?: string } | null {
  // When this check reads the pane itself, the reading's time is taken before the read.
  const readAt = seen?.at ?? observation?.at ?? host.now().getTime();
  const account = accountQuotaHold(host.home, scope, readAt);
  if (account !== undefined) {
    const block = readSeatBlock({
      cli,
      screenText: null,
      limits: { now: readAt, accountHold: account },
    });
    const detail = block.blocked ? formatSeatBlocked(block) : accountQuotaWords(account);
    return { reason: 'out of tokens', line: `${seat}: ${detail}`, detail };
  }
  const held = quotaRefusalOf(host.home, scope, heldWakeRefusal(dir, session, seat));
  if (held !== undefined) {
    const block = readSeatBlock({
      cli,
      screenText: null,
      limits: { now: readAt, refusal: () => held },
    });
    const detail = block.blocked ? formatSeatBlocked(block) : wakeRefusalText(held, held.since);
    return { reason: held.quota ? 'out of tokens' : 'model failing', line: `${seat}: ${detail}`, detail };
  }
  const stored = host.tokens ? host.tokens(session, seat, dir) : tokenMark(dir, seat);
  const reader: SendHost = observation === undefined ? host : {
    ...host,
    agents: () => observation.agents,
    processInfo: (_session, pane) => observation.processes[pane] ?? null,
  };
  const canRead = typeof reader.agents === 'function' && typeof reader.processInfo === 'function';
  if (!canRead && stored === undefined) return null;
  const found = canRead ? findAgent(reader, session, seat) : { ok: false as const };
  const pane = found.ok ? found.pane : undefined;
  const processPane = pane ?? (canRead ? unlistedSeatPane(reader, dir, session, seat) : undefined);
  const processes = processPane === undefined ? null : reader.processInfo(session, processPane);
  const raw = seen !== undefined ? seen.raw
    : pane === undefined ? null
      : observation !== undefined ? observation.screens[pane] ?? null
        : host.native.paneText?.(session, pane) ?? null;
  const limits = limitContextOf(dir, session, seat, host.now().getTime(), vendor);
  const past = pastLimitOf(cli, raw, limits);
  const marked = past ? undefined : markAfterReading(stored, cli, { text: raw, at: readAt });
  const screen = raw ?? { kind: 'idle' as const };
  const recorded = canRead ? seatStateOf(dir, session, seat)?.launched : undefined;
  const verdict = seatCanWork({
    seat,
    cli,
    screen,
    processes,
    ...(recorded === undefined ? {} : { recorded }),
  });
  if (!verdict.ok && verdict.reason === 'no CLI') {
    return { reason: verdict.reason, line: verdict.line };
  }
  if (typeof raw === 'string' && raw !== '') {
    const allowFeedbackSurveySkip = (profileFor(cli)?.typedWake ?? null) !== null
      && screenData(cli)?.feedbackSurvey?.skipKey !== undefined;
    const block = readSeatBlock({ cli, screenText: raw, limits, allowFeedbackSurveySkip });
    if (block.blocked && block.category !== 'unrecognised') {
      const detail = formatSeatBlocked(block);
      const reason: CantWorkReason | 'seat blocked' = block.category === 'quota'
        ? 'out of tokens'
        : block.category === 'login'
          ? 'not signed in'
          : block.category === 'error'
            ? 'model failing'
            : 'seat blocked';
      return { reason, line: `${seat}: ${detail}`, detail };
    }
  }
  if (marked !== undefined) {
    const storedReset = stored !== undefined && 'reset' in stored && typeof stored.reset === 'string' ? stored.reset : undefined;
    const reset = storedReset === undefined ? null : { kind: 'at' as const, value: storedReset };
    const detail = formatSeatBlocked({
      blocked: true,
      category: 'quota',
      reason: 'out of tokens',
      reset,
      screen: { kind: 'rate limit', reset, reason: 'out of tokens' },
      cause: { screen: { kind: 'rate limit', reset, reason: 'out of tokens' }, cause: 'quota', limit: 'holds', contextFull: false, box: 'unread' },
    });
    return { reason: 'out of tokens', line: `${seat}: ${detail}`, detail };
  }
  if (verdict.ok || verdict.reason === 'wake not taken') return null;
  return { reason: verdict.reason, line: verdict.line };
}

/** The class a class read ended in, whether the seat's webhook adapter is the only route the
 *  reading still counts, and what a typed wake would read: the seat's CLI and whether its pane
 *  is a human's. That adapter route is fired by the bus's announcement of the record, never by
 *  the send itself, so a wake through it is the bus's to make, not the send's to claim. */
type ClassRead = { cls: DeliveryClass; webhookOnly: boolean; cli: string; human: boolean; watchWake: boolean };

/** The words for a class read at send time. A webhook-only push is a message queued for the
 *  bus's delivery routine, never a wake this send made: the send writes the record and returns,
 *  and whether the adapter posted it is the bus's own reading to report. Every other reading
 *  keeps its class's own words, with the profile's typed wake and this run's wake outcome told
 *  in the same sentence: a profile that declares a typed wake is not a seat with no way to be
 *  woken, and a wake that ran and did not deliver must not leave the class's "reads it at its
 *  next turn" standing alone. A human's pane is never typed, so its words say only that. Used
 *  both for the class read before the walk and for every class lowered after a leg is disproved,
 *  so a fallback that ends in the bus inbox keeps saying how the seat is left. */
function classWords(read: ClassRead, seat: string, wake?: WakeOutcome): string {
  if (read.cls === 'push' && read.webhookOnly) return WEBHOOK_QUEUED_WORDS;
  return deliveryWords(read.cls, seat, {
    ...(read.human ? { human: true } : {}),
    ...(read.watchWake ? { watchWake: true } : {}),
    ...(!read.human && (profileFor(read.cli)?.typedWake ?? null) === null && (profileFor(read.cli)?.sessionCli ?? null) !== null ? { sessionOnly: true } : {}),
    ...(wake === undefined ? {} : { wake }),
  });
}

/** The receiving seat's delivery class in plain words, ready for an outcome line, with the class
 *  itself beside them: the drop leg's ending reads it back to name its own outcome. The runtime
 *  record wins over the team file's row; a state that cannot be read is no record, so the class
 *  falls to what the file and its launch line prove, never to a guess. A webhook-only route
 *  reads as queued whatever the bus is doing now: the send posts that adapter as its own
 *  webhook leg, and the bus carries the same arrival after the send returns, so no liveness
 *  check made here could truthfully upgrade the words to a wake. */
function deliveryWordsOf(input: {
  dir: string;
  root: string;
  session: string;
  seat: string;
  declared?: Pick<Seat, 'cli' | 'launch' | 'human' | 'watchWake' | 'inbound' | 'webhook'>;
  home?: string;
  /** The name the words print for the seat. Across teams it is the full `seat@team` address the
   *  drop line itself uses, so the class sentence never names a second, bare target. */
  wordsSeat?: string;
}, wake?: WakeOutcome): { words: string; cls: DeliveryClass } {
  const state = seatStateOf(input.dir, input.session, input.seat);
  const read = seatDeliveryClass({
    dir: input.dir,
    root: input.root,
    session: input.session,
    seat: input.seat,
    ...(input.declared === undefined ? {} : { declared: input.declared }),
    ...(state === undefined ? {} : { state }),
    ...(input.home === undefined ? {} : { home: input.home }),
  });
  const cls = read.class;
  return {
    words: classWords(
      {
        cls,
        webhookOnly: read.evidence.webhook && !read.evidence.channel && !read.evidence.socket,
        cli: state?.cli ?? input.declared?.cli ?? '',
        human: read.evidence.human === true,
        watchWake: read.evidence.watchWake,
      },
      input.wordsSeat ?? input.seat,
      wake,
    ),
    cls,
  };
}

/** A console summary with the receiving seat's delivery class appended when the run read one: a
 *  line that ended at the leg's own word would leave "unconfirmed" as the whole answer to
 *  whether the seat ever reads the message. The send's own webhook post is the last clause: a
 *  delivered or fate-unknown one replaces the class's queued-for-the-bus words, which its own
 *  post has just made untrue (a claim left in `sent` makes the bus skip the record, so nothing
 *  will fire later), and a failed one says so beside them — the claim is released, and the record
 *  stays where the bus and the seat's pull read it. */
/** Whether the drop leg's ending woke nobody. The drop stored the record. The class is not
 *  a leg: a launch that names an event adapter, with no adapter leg recorded, is still
 *  `queued, not woken` — never `sent (unconfirmed)`, and never `woken`. The word is written
 *  the same way on the console line, the JSON status and the history line. A class the run
 *  never read is no evidence either way, so that ending keeps `sent (unconfirmed)`. */
function dropNotWoken(report: Report): boolean {
  return report.deliveryClass !== undefined;
}

/** The send's id on the end of its closing line, so the one thing a sender needs to `team trace`
 *  is on the line it quotes back. A run with no record (a refusal before the record was written,
 *  a dry run) has no id to print; a line that already names the id — the queued answer's — is
 *  left as it stands rather than naming it twice. */
function withId(summary: string, report: Report): string {
  if (report.recipientDrift !== undefined) summary = `${summary}; model drift: ${report.recipientDrift}`;
  if (report.channelNote !== undefined && !summary.includes(report.channelNote)) summary = `${summary}; ${report.channelNote}`;
  const id = report.sent;
  if (id === null || id === '' || summary.includes(id)) return summary;
  return `${summary} (id ${id})`;
}

/** A console summary with the receiving seat's delivery class appended when the run read one: a
 *  line that ended at the leg's own word would leave "unconfirmed" as the whole answer to
 *  whether the seat ever reads the message. The send's own webhook post is the last clause: a
 *  delivered or fate-unknown one replaces the class's queued-for-the-bus words, which its own
 *  post has just made untrue (a claim left in `sent` makes the bus skip the record, so nothing
 *  will fire later), and a failed one says so beside them — the claim is released, and the record
 *  stays where the bus and the seat's pull read it. */
function withDelivery(summary: string, report: Report): string {
  const words: string[] = [];
  const post = report.webhookPost;
  const posted = post?.kind === 'posted' ? post : null;
  const settled = posted !== null || post?.kind === 'unknown';
  // The class sentence `woken through its event adapter` is not a leg outcome. A leg that
  // did not record a wake does not get that claim beside its own word.
  if (report.deliveryWords !== undefined && report.deliveryWords !== 'woken through its event adapter' && !(settled && report.deliveryWords === WEBHOOK_QUEUED_WORDS)) {
    words.push(report.deliveryWords);
  }
  if (posted !== null) words.push(`webhook delivered (${String(posted.ms)} ms)`);
  else if (post?.kind === 'failed') words.push(`webhook not delivered: ${post.reason}`);
  else if (post?.kind === 'unknown') words.push(`webhook delivery unknown: ${post.reason}`);
  return words.length === 0 ? summary : `${summary}; ${words.join('; ')}`;
}

/** Where one send goes: the registry's answer for the spec, or the declared seat of the
 *  caller's own file. */
type Aim = {
  seat: string;
  /** The recipient's registry agent id (`agt_…`), or null on the declared-seat path. */
  agentId: string | null;
  session: string;
  cli: string;
  /** The cross-session address the registry recorded for the target; null when none. */
  address: string | null;
  /** The address as written, when it was a form rather than the seat's name; null otherwise. */
  sentAs: SentAs | null;
  /** The team file's folder this send belongs to: the receiving team's, across teams. */
  dir: string;
  project: string;
  root: string;
  /** True when the target's team is not the caller's. */
  cross: boolean;
  /** The registry key the recipient's record is filed under, when the caller resolved it from
   *  a signed binding (a client grant's team): the socket's record check reads it in place of
   *  the root's own id, which a registry may key differently. */
  teamId?: string;
};

type TeamLoad = ReturnType<typeof readTeamConfigForMail>;
type LoadedTeam = Extract<TeamLoad, { ok: true }>;

/** Both halves of `team send` share these before a message exists: the team file, the caller's
 *  placement, the registry's answer and the refusals a spec gets, and — for a full address
 *  written from outside any team's folder — the receiving team's own file, read in the file's
 *  place. */
type Prologue = {
  team: TeamFile;
  root: string;
  dir: string;
  fileTeamId: string;
  loaded: LoadedTeam;
  caller: Caller;
  who: string;
  from: string;
  standing: SeatStanding;
  hit: Target | null;
};

/** A run the prologue ended before a message existed: the question is which refusal, not the
 *  sentence — the call site writes it with the same helper the rest of `send` uses, so the run
 *  reads exactly as it did when the prologue wrote it itself. */
type Ended =
  | { ended: 'configuration'; message: string }
  | { ended: 'refused'; dir: string | null; who: string; reason: string };

/** A folder that is no team at all: not inside a repository, or inside one that holds no team
 *  file. A link has its own refusal, and a file that exists but does not load still reads. */
function noTeamFolder(errors: ReadonlyArray<{ message: string }>): boolean {
  return errors.length > 0
    && errors.every((problem) => problem.message === NOT_A_REPO || problem.message.startsWith('no team file here'));
}

/** The one sentence a bare name from outside a team's folder gets: it has no team to resolve in,
 *  and the forms that need none. Never a `team init` suggestion. */
function needsTeam(spec: string): string {
  return `${spec} needs a team: run it inside a team's folder, or write ${spec}@<team> (team send --list shows the addresses)`;
}

/**
 * The steps both halves of `team send` walk before a message exists. Inside a team's folder the
 * caller's own file is the reading. Outside one, a full address — an agent id, a `@<nickname>`,
 * or a `<seat|nickname>@<team>` — is still the registry's to answer, the records name their
 * teams' roots, and the receiving team's file is loaded and read in its place; a bare name has
 * no team to resolve in and is refused with `needsTeam`'s sentence.
 */
/** `first` is the resolution this run already made of the same spec (`sendCharterTargets`): it is
 *  used as it stands rather than resolved again. */
function prologue(io: Io, host: SendHost, seatName: string, first?: ResolvedTarget): Prologue | Ended {
  // The pane places the sender before the folder does. A seat whose shell sits in another
  // team's bound root is still that seat; an unnamed pane leaves the folder to decide.
  const placed = placedCallerTeam(host.home, io);
  const loaded = readTeamConfigForMail(placed === null ? io.cwd : placed.root, { home: host.home });
  if (!loaded.ok) {
    if (noTeamFolder(loaded.errors)) {
      const parsed = parseSpec(seatName);
      if ('error' in parsed) return { ended: 'configuration', message: parsed.error };
      if (parsed.kind === 'seat') return { ended: 'configuration', message: needsTeam(seatName) };
      return homeless(io, host, seatName, first);
    }
    const message = loaded.errors.map((problem) => (problem.line ? `line ${problem.line}: ${problem.message}` : problem.message)).join('; ');
    return { ended: 'configuration', message: message || 'the team file cannot be read' };
  }
  const { team, root } = loaded;
  const dir = dirname(loaded.path);
  // The id the registry writes for this team: the live file's own identity, the team a sender
  // the store holds no record for is judged in.
  const fileTeamId = teamIdOf(root);
  // The address is resolved first: the registry answers an agent id, a `seat@team` (team spelled
  // by id, name or session), a `@nickname`, or a plain seat it holds an agent for, and the
  // live herdr read is the fallback for a record that carries no pane. A spec that names nobody
  // is refused by its own answer; a plain seat the registry cannot answer keeps the
  // declared-seat path below. The live read the resolution may fall back to is the host's, one
  // reader for the session's agents, so a fake host answers it in tests.
  // A direct-work run's caller is the watch principal its internal entry established and
  // verified: the file's own session is the only one it is judged in, and no ambient placement
  // or io caller is read. A reminder run's caller is the daemon principal its internal entry
  // established the same way. Every other run places its caller as it always has.
  const internal = internalCallerOf(host);
  const judged = internal === null
    ? judgeCallerIn(io, dir, team)
    : { caller: internal, shown: internal, session: internalSessionOf(host, team) };
  const { caller } = judged;
  const who = logTag(caller);
  const from = io.general !== undefined ? `client:${io.general.clientId}` : senderLabelOf(caller);
  const resolved = first ?? resolveTarget(host.home, seatName, io, (session) => host.agents(session));
  // A settings record that exists and does not verify refuses the send: the address it may
  // stand for cannot be decided from a record the store disowns.
  if ('error' in resolved && resolved.kind === 'configuration') return { ended: 'configuration', message: resolved.error };
  // An ambiguous spec is refused wherever it is written, not only when it looks like a registry
  // spec: the declared-seat path below must never pick one of the two seats the registry named.
  if ('error' in resolved && (resolved.kind === 'ambiguous' || isRegistrySpec(seatName))) {
    return { ended: 'refused', dir, who, reason: resolved.error };
  }
  const hit = 'error' in resolved ? null : resolved;
  const standing = standingOf(dir, judged.session, caller);
  return { team, root, dir, fileTeamId, loaded, caller, who, from, standing, hit };
}

/** The refusal for a send whose target is the sending seat itself: the same seat of the same team
 *  in the same session. Null for every other target, and for a caller that is not a seat. A seat
 *  never sends to itself: the frame would wake the sender with its own words and the command would
 *  print "delivered", which reads as the other seat having it. It is asked only once the caller is
 *  admitted, so a caller the placement or admission checks refuse keeps that refusal. The aim is
 *  the resolved one — its seat, its team's root and its session — never the words written, so a
 *  nickname, an id or a `seat@team` that names the sender is refused like its seat's own name. */
export function selfAddressed(caller: Caller, seatName: string, to: { seat: string; root: string; session: string }, root: string): string | null {
  if (caller.kind !== 'seat') return null;
  if (to.seat !== caller.name || to.session !== caller.session || to.root !== root) return null;
  return `${seatName}: that is your own seat (${caller.name} of this team); nothing was sent. To reach another team's seat of that name, write ${caller.name}@<team id> (team send --list shows the addresses)`;
}

/**
 * A full address from a folder that is no team: the registry names the receiving team's root, so
 * its own file is loaded and the caller — the owner, the only caller this path admits, since
 * every other caller is judged by its team's file and there is none here — stands in it for the
 * read. Every refusal this path writes has no team log to write to: it is reported, not logged.
 */
function homeless(io: Io, host: SendHost, seatName: string, first?: ResolvedTarget): Prologue | Ended {
  const caller = callerOf(io);
  const liteHomeless = isLite({ home: host.home, root: io.cwd, env: io.env });
  if (liteHomeless) noteLiteOnce({ home: host.home, root: io.cwd, env: io.env }, io);
  if (caller.kind !== 'owner' && !liteHomeless) {
    // An unplaced caller is most often a seat team could not place by its pane (no folder of its
    // own team to fall back on): the placement's reason is the cause to name, not the folder.
    const reason = caller.kind === 'unplaced'
      ? `this call is ${describeCaller(caller)}, and it runs outside a team's folder; a send from there is the owner's`
      : 'a send from outside a team\'s folder is the owner\'s; run it inside a team\'s folder';
    return { ended: 'refused', dir: null, who: describeCaller(caller), reason };
  }
  const resolved = first ?? resolveTarget(host.home, seatName, io, (session) => host.agents(session));
  if ('error' in resolved) {
    if (resolved.kind === 'configuration') return { ended: 'configuration', message: resolved.error };
    return { ended: 'refused', dir: null, who: 'owner', reason: resolved.error };
  }
  const loaded = readTeamConfigForMail(resolved.team.root, { home: host.home });
  if (!loaded.ok) {
    const message = loaded.errors.map((problem) => (problem.line ? `line ${problem.line}: ${problem.message}` : problem.message)).join('; ');
    const why = `${seatName}: the team "${resolved.team.project}" has a registry record, but its team file cannot be read (${resolved.team.root})`;
    return { ended: 'configuration', message: message === '' ? why : `${why}: ${message}` };
  }
  const { team, root } = loaded;
  const dir = dirname(loaded.path);
  const fileTeamId = teamIdOf(root);
  const judged = judgeCallerIn(io, dir, team);
  return {
    team,
    root,
    dir,
    fileTeamId,
    loaded,
    caller: judged.caller,
    who: logTag(judged.caller),
    from: io.general !== undefined ? `client:${io.general.clientId}` : 'owner',
    standing: standingOf(dir, judged.session, judged.caller),
    hit: resolved,
  };
}

/**
 * The declared seat a bare name names: the seat whose own name it is, or the one whose effective
 * signed nickname it is. A settings record that exists and does not verify refuses the lookup —
 * the name cannot be mapped truthfully while the word it may stand for is unknown. Resolved
 * before admission, so no guard judges a seat the caller did not name.
 */
function declaredSeatNamed(
  home: string,
  root: string,
  team: TeamFile,
  seatName: string,
): { seat?: Seat; error?: string } {
  const named = team.seats.find((seat) => seat.name === seatName);
  if (named !== undefined) return { seat: named };
  for (const seat of team.seats) {
    const read = resolveSeatOverrides({ home, root, seat: seat.name });
    if (!read.ok) return { error: read.why };
    if ((read.overrides.nickname ?? seat.nickname) === seatName) return { seat };
  }
  return {};
}

/**
 * The path a body only points at, or null. Narrow on purpose: one line that is a single path —
 * no spaces, no sentence around it — under a `briefs` folder, ending in `.md`, that resolves to
 * a regular file. Anything else is a body, not a pointer; a prose sentence that mentions a path
 * is left alone, and the guard never refuses a send.
 */
function briefPointerIn(body: string, cwd: string, home: string): string | null {
  const text = body.trim();
  if (text === '' || text.includes('\n') || /\s/.test(text)) return null;
  if (!/^(?:~\/|\/|\.{1,2}\/|briefs\/)/.test(text)) return null;
  const full = text.startsWith('~/') ? join(home, text.slice(2)) : resolve(cwd, text);
  if (extname(full) !== '.md') return null;
  if (!full.split(sep).includes('briefs')) return null;
  try {
    if (!statSync(full).isFile()) return null;
  } catch {
    return null;
  }
  return text;
}

/** The body a `--file`/`--brief` source names: the file under the caller's folder, or standard
 *  input for a lone `-`, the spelling `team pr check` uses for its body. A test hands the bytes
 *  in through `io.stdin`; the process reads its own descriptor 0. */
function bodyFrom(source: string, io: Io): string {
  if (source !== '-') return readFileSync(resolve(io.cwd, source), 'utf8');
  return io.stdin !== undefined ? io.stdin() : readFileSync(0, 'utf8');
}

function sendBodyUsageProblem(seat: string | undefined, words: readonly string[], file?: string, brief?: string): string | null {
  if (!seat) return 'a seat and a message are required';
  if (brief !== undefined && file !== undefined) return 'a brief and --file cannot both be given';
  if (brief !== undefined && words.length > 0) return 'a message and --brief cannot both be given';
  if (file !== undefined && words.length > 0) return 'a message and --file cannot both be given';
  if (file === undefined && brief === undefined && words.length === 0) return 'a message or --file is required';
  return null;
}

/** A line that begins like a terminal's output: a check mark, or a number in brackets. */
const OUTPUT_LINE = /^\s*(?:[✓✔]|\[\d+\])/;

/** The number of lines of a body that begin like output. Two of them in a multiline body are
 *  the shape of output pasted whole — a build log, a test run — and the send warns about that
 *  shape without touching a byte of the body. */
function outputMarkerLines(body: string): number {
  return body.split('\n').filter((line) => OUTPUT_LINE.test(line)).length;
}

/** The receiving seat's walk, resolved once for both callers. `team send` and `team reply` call
 *  this one function, so an implied default added here reaches both and the two order tables
 *  cannot drift apart. Every input is receiver-side: the chain already resolved, the seat's file
 *  row, its CLI, and the host reads the implied defaults ask for (the launch's inbound
 *  declaration, the Codex-daemon policy, the inbox listener). The function only reads. */
type WalkOrderPlan = {
  dropDir: string;
  order: readonly DeliveryLeg[];
  inbound: InboundDeclaration;
  socketWord: CrossSessionInbound | undefined;
  heldStanding: string | null;
  socketNow: boolean;
  declaredOrder: boolean;
  nativeFirst: boolean;
  sessionCli: SessionCliSpec | null;
  channelProbe: InboxLiveness | null;
  channelFirst: boolean;
  staleChannel: InboxLiveness | null;
  /** Why the walk does not take the development channel first, or null when it does. */
  channelSkip: string | null;
  /** The channel failure this walk's history line names, or null. */
  channelFailed: string | null;
  sessionFirst: boolean;
  ordered: readonly DeliveryLeg[];
  human: boolean;
  typedWake: TypedWake | null;
  walkingTyped: boolean;
  webhookWalked: boolean;
  webhookReason: string | null;
  cascade: readonly WalkLeg[];
  eventLegs: WalkLeg[];
  typingSetAside: DeliveryLeg[];
  noEventAdapter: boolean;
  adapterRoot: boolean;
  missingListener: boolean;
  chosen: readonly WalkLeg[];
};

type WalkOrderInput = {
  /** The receiving team's `.agents` folder, its root and its home, and its session. */
  dir: string;
  root: string;
  home: string;
  session: string;
  seat: string;
  cli: string;
  declared: Seat | undefined;
  /** The receiving team file, when it could be read; null when it could not. */
  team: TeamFile | null;
  rawChain: DeliveryChain;
  overrides: SeatOverrides;
  now: () => Date;
  build?: () => BuildIdentity;
};

/** Whether the deciding word of this chain began with the retired inbox name. A chain this
 *  reader built records that on the chain; a host-supplied chain still carries the alias when
 *  the test left it as the first name of the innermost word. */
function chainNamesInboxFirst(chain: DeliveryChain): boolean {
  if (deliveryInboxLed(chain)) return true;
  for (const level of ['seat', 'team', 'project', 'entity'] as const) {
    const words = chain[level];
    if (words === undefined || words.length === 0) continue;
    return words[0] === 'mcp-inbox';
  }
  return false;
}

function resolveWalkOrder(input: WalkOrderInput): WalkOrderPlan {
  const order = deliveryOrder(input.rawChain);
  // The line the receiving seat actually ran, read from its own runtime record first: the
  // declaration and the development channel are what that argv carries, and the file's row is
  // only what a later launch would run. Without a runtime record the row stands, as before.
  const runtimeLaunch = seatStateOf(input.dir, input.session, input.seat)?.launch_line ?? input.declared?.launch ?? '';
  // The cross-session socket is an opt-in: a receiving seat is dialed only when its team file
  // declares `inbound: accept` and its launch declares `crossSessionInbound: "accept"`, and then
  // only after a development channel that is not connected or did not complete (comms roadmap,
  // 2026-11-17: the receiving CLI frames a socket frame as a message from another Claude
  // session, which mislabels the sender). A receiver keeps the order its files declare — hold, refuse and unset in the launch
  // are never dialed, since a held frame would block the seat's box — and another CLI has no
  // cross-session socket at all.
  const inbound = declaredInboundOf({
    dir: input.dir,
    root: input.root,
    session: input.session,
    seat: input.seat,
    ...(runtimeLaunch === '' ? {} : { launch: runtimeLaunch }),
  });
  // The one implied default that names the socket: a receiving Claude session whose team file
  // declares `inbound: accept` and whose launch declares `crossSessionInbound: accept`, with no
  // level of its chain declaring an order, keeps the socket in its walk, behind a connected
  // channel. A launch's own accept authorizes nothing without the team-file word; an explicit
  // `inbound: hold` or `refuse` keeps the socket out. The launch word is always what the receiving CLI needs to take the frame.
  // A word the chain declares — team, seat, project — is walked as written: it may place `socket`
  // anywhere or leave it out, and this build never force-prepends it. A seat whose box held a
  // frame keeps the socket out until its declaration is re-confirmed.
  const socketWord = input.declared?.inbound;
  const heldStanding = socketHeldReason(readHeldSocket(heldSocketPath(input.dir, input.session, input.seat)), inbound);
  const socketNow = SOCKET_SEND && socketEligible(socketWord, inbound) && heldStanding === null && !socketSuppressed(input.root, input.home);
  const declaredOrder = Object.values(input.rawChain).some((word) => word !== undefined && word.length > 0);
  // A human's pane never takes typing, whatever its order says — and the ruling goes further: its
  // walk is the drop leg alone, whatever the order or the default holds. Every other leg the
  // order names is kept out, and each one's human reason is recorded on the history line, so a
  // reader sees what the pane was spared. The drop file waits where a keystroke cannot be taken
  // back.
  const human = human0(input.overrides, input.declared);
  // The second implied default: a receiving Codex seat with no declared order walks its own
  // runtime's queue first while its effective `codex-daemon` policy is `on` (the signed default).
  // The policy is read once, here, and the same read decides the declared-order splice below: a
  // policy that is off or cannot be verified must add no attempt at all, and a declared order
  // that places another runtime's leg first is never preempted.
  const codexDaemonOn =
    input.cli === 'codex' &&
    codexDaemonForSeat({
      home: input.home,
      root: input.root,
      ...(input.team === null ? {} : { team: input.team }),
      seat: input.seat,
      session: input.session,
      now: input.now(),
    }) === 'on';
  const nativeFirst = !declaredOrder && input.cli === 'codex' && codexDaemonOn;
  // Codex must receive a typed wake before its inbox can take a message: an inbox write alone
  // does not wake its idle TUI. Keep the native runtime route first when its signed default is
  // active, then rank typed ahead of the inbox as its fallback. If that route is off, typed leads.
  // A declared order is still walked as written. The socket default keeps its held-box and
  // dual-declaration gate; only a receiver whose box is not holding a frame is walked socket first.
  const codexWakeOrder: readonly DeliveryLeg[] =
    nativeFirst
      ? ['native', 'typed', ...order.filter((leg) => leg !== 'typed')]
      : ['typed', ...order.filter((leg) => leg !== 'typed')];
  // The third implied default: a receiving Claude seat whose launch carries the development
  // channel naming this team server, and whose own inbox server is listening with the channel
  // declared, takes the push first. Both words are the seat's own: the flag authorizes the
  // client to load the channel, the listener marker says the server declared it, and a seat
  // with either word missing walks its order exactly as a send without the channel would. A
  // declared order is walked as written, and the channel is never a declared word.
  const dropDir = seatMailDirIn(input.dir, input.session, input.seat);
  // The listener is probed whenever the seat's launch enables the channel, even for a declared
  // order the channel is never a word of: a serving channel this build cannot vouch for pushes
  // whatever the sender's walk chooses, so the sender leaves its held marker before a wake of its
  // own and the stale push cannot follow that wake as a second one. The launch read is the
  // runtime record's first, the same line the declaration above is read from.
  // On an active Claude adapter root, probe the listener even when the seat's launch is a wrapper
  // script that does not literally spell the development-channel flag; channel is still walked
  // only when the live listener itself declares `channel: true` (the CLI's own handshake). A live
  // listener from an earlier install running at a compatible delivery level (`level >= ACTOR_LEVEL`)
  // also counts as live; incompatible listeners (`level < ACTOR_LEVEL`) stay stale.
  const adapterRootCandidate = claudeAdapterRoot(input.cli, input.root, input.home, input.declared?.webhook !== undefined);
  const rawChannelProbe = input.cli === 'claude-code' && (channelLaunchEnabled(runtimeLaunch) || adapterRootCandidate)
    ? inboxLive(dropDir, input.root, input.session, input.seat, input.build?.())
    : null;
  const channelProbe: InboxLiveness | null =
    adapterRootCandidate
    && rawChannelProbe !== null
    && rawChannelProbe.live === false
    && rawChannelProbe.listener?.channel === true
    && (rawChannelProbe.listener.level ?? 0) >= ACTOR_LEVEL
      ? { live: true, listener: rawChannelProbe.listener }
      : rawChannelProbe;
  const channelFirst = !declaredOrder && channelProbe !== null && channelProbe.live === true && channelProbe.listener.channel === true;
  const staleChannel = channelProbe !== null && channelProbe.live === false && channelProbe.listener?.channel === true
    ? channelProbe
    : null;
  // The word the channel leg is missing, for the report: the launch does not flag it, the seat's
  // inbox server is not serving, or it serves without declaring the channel. A walk that takes
  // the channel has no such word and reports the leg itself.
  const channelSkip0 = channelSkipReason(runtimeLaunch, channelProbe);
  // The fourth implied default: a receiving CLI whose profile declares its own session call
  // (`session_cli`) takes the send there first, while no level of its chain declares an order.
  // The call is the only route such a CLI has that reaches an agent at all — it has no inbox, no
  // runtime queue and no pane to wake — and it is never forced ahead of an order a level wrote.
  const sessionCli = profileFor(input.cli)?.sessionCli ?? null;
  const sessionFirst = !declaredOrder && sessionCli !== null;
  const impliedFirst: readonly DeliveryLeg[] = !declaredOrder && input.cli === 'claude-code' && socketNow
    ? ['socket', ...order]
    : !declaredOrder && input.cli === 'codex'
      ? codexWakeOrder
      : sessionFirst
        ? ['session', ...order]
        : order;
  const declaredWithWake = channelFirst ? ['channel', ...impliedFirst] as DeliveryLeg[] : [...impliedFirst];
  // No pane messaging: a declared order's `typed` word asked for a wake. With typing retired, the
  // seat's own event adapters stand where it stood — the live channel, then the socket its launch
  // accepts — so a declared order is not left with the bus inbox alone when an adapter is there.
  if (declaredOrder && input.cli === 'claude-code' && !human && declaredWithWake.includes('typed')) {
    const at = declaredWithWake.indexOf('typed');
    const wake: DeliveryLeg[] = [];
    const pushLive = channelProbe !== null && channelProbe.live === true && channelProbe.listener.channel === true;
    if (pushLive && !declaredWithWake.includes('channel')) wake.push('channel');
    if (socketNow && !declaredWithWake.includes('socket')) wake.push('socket');
    declaredWithWake.splice(at, 0, ...wake);
  }
  // The same for a Codex seat: its wake is its own runtime's queue while its `codex-daemon`
  // policy is on, read the same fail-closed way the implied default reads it.
  if (declaredOrder && input.cli === 'codex' && !human && declaredWithWake.includes('typed')
    && !declaredWithWake.includes('native')
    && codexDaemonOn) {
    declaredWithWake.splice(declaredWithWake.indexOf('typed'), 0, 'native');
  }
  // The same for a seat whose CLI creates a session from its own argv: the retired wake word
  // stands where the seat's own session call can, and every other route the order names is kept
  // exactly as written.
  if (declaredOrder && sessionCli !== null && !human && declaredWithWake.includes('typed')
    && !declaredWithWake.includes('session')) {
    declaredWithWake.splice(declaredWithWake.indexOf('typed'), 0, 'session');
  }
  // Prefer a connected channel, retaining the authorized socket as fallback if its
  // notification does not complete. The walk stops at the first successful delivery.
  const inboxFirst = input.cli === 'claude-code' && chainNamesInboxFirst(input.rawChain);
  if ((channelProbe !== null || inboxFirst) && !human) {
    const probe = channelProbe ?? inboxLive(dropDir, input.root, input.session, input.seat, input.build?.());
    const connected = probe.live === true && probe.listener.channel === true && !channelFlagDropped(input.root, input.session, input.seat)
      && !channelWithdrawnFor(input, dropDir, probe);
    if (connected && !declaredWithWake.includes('channel')) declaredWithWake.unshift('channel');
    // A chain led by the retired inbox word resolves to the drop leg alone, which nothing reads
    // while the seat is idle. When its channel is not proven (a dark root, a listener that is not
    // serving the channel), the seat walks the socket its own gate allows — the team file's
    // `inbound: accept`, the launch's `crossSessionInbound: accept`, no held box — ahead of the
    // drop, exactly as a Claude seat with no declared order does. Mail is never left silent.
    if (inboxFirst && !connected && socketNow && !declaredWithWake.includes('socket')) {
      const at = declaredWithWake.indexOf('drop');
      declaredWithWake.splice(at < 0 ? declaredWithWake.length : at, 0, 'socket');
    }
  }
  // The development channel leads a Claude seat's walk (comms roadmap, 2026-11-17: the socket
  // frame mislabels every sender as a Claude session). A socket the team
  // declared (`inbound: accept`) is walked only after a channel that is not connected or did not
  // complete; it never goes ahead of the channel.
  if (input.cli === 'claude-code' && !human && declaredWithWake.includes('channel') && declaredWithWake.includes('socket')
    && declaredWithWake.indexOf('socket') < declaredWithWake.indexOf('channel')) {
    declaredWithWake.splice(declaredWithWake.indexOf('socket'), 1);
    declaredWithWake.splice(declaredWithWake.indexOf('channel') + 1, 0, 'socket');
  }
  const ordered: readonly DeliveryLeg[] = declaredWithWake;
  // No pane messaging (src/send/no-pane-messaging.ts): the typed and native legs are never walked,
  // with one profile-gated exception (src/send/typed-wake.ts). A profile that declares
  // `typed_wake: screen` keeps the order's own `typed` word, wherever the order puts it: the
  // event legs still run first as the order resolves them, the typed wake is the fallback, and
  // the drop leg closes the walk as the bus inbox. The `native` leg is set aside as before, and
  // every CLI that declares no typed wake keeps the absolute refusal. A human's walk stays the
  // drop leg alone: the ruling runs further than any profile.
  const typedWake = human ? null : (profileFor(input.cli)?.typedWake ?? null);
  const walkingTyped = typedWake !== null && ordered.includes('typed');
  // The owner's cascade (src/send/walk-cascade.ts): whatever order the chain declared, the
  // walk tries the channel-class legs first, then the sender-posted webhook, then typed, then
  // the mailbox — and it stops at the first leg taken. The webhook leg exists exactly when the
  // receiving team file declares an adapter row for the seat; no order names it. A retired
  // `mcp-inbox` word never arrives here: it is dropped before the chain resolves
  // (src/send/delivery.ts), so send and reply alike walk an order that never names it. The
  // mailbox sits under all the classes because the signed record is stored before the walk
  // begins.
  // The human ruling keeps every pane route out of a person's walk, and the webhook is not a
  // pane route: a person with an adapter row keeps it where the cascade puts it, before the
  // drop file. Without one the walk is the drop leg alone.
  const webhookWalked = input.declared?.webhook !== undefined;
  // The adapter row's usability, read once before the walk runs: it decides whether the dry
  // phrase names the webhook, whether a stale serving channel is held off (the sender's own
  // post is a wake only when the route stands), and the leg itself re-reads it when reached.
  const webhookReason = input.declared === undefined || input.declared.webhook === undefined ? null : webhookRefusal(input.declared.webhook, input.declared.cli);
  const cascade = cascadeWalk(ordered, webhookWalked);
  // No pane messaging, continued: the drop leg always closes the walk, so a seat with no event
  // adapter keeps the message in its bus inbox and the sender is told so.
  const eventLegs: WalkLeg[] = cascade.filter((leg) => !isTypingLeg(leg) || (walkingTyped && leg === 'typed'));
  if (!eventLegs.includes('drop')) eventLegs.push('drop');
  const typingSetAside = ordered.filter((leg) => isTypingLeg(leg) && !(walkingTyped && leg === 'typed'));
  // The Claude adapter (§2.1): on an active root a claude-code receiver's declared order is
  // ignored. Its walk is the channel when its listener serves one (the channel server pushes the
  // copy with its offer), then the drop; the scheduler's pointer covers a seat whose channel is
  // not proven. No socket and no typed leg is walked from here.
  const adapterRoot = !human && claudeAdapterRoot(input.cli, input.root, input.home, input.declared?.webhook !== undefined);
  // A seat whose process carries no channel flag (a terminal-host resume after a restart) is
  // walked as one with no channel: its listener may declare one, but no push reaches the seat.
  // This holds on every root and for a seat with a webhook too: the channel leg leaves the walk.
  const listening = channelProbe !== null && channelProbe.live === true && channelProbe.listener.channel === true;
  const flagDropped = !human && listening && channelFlagDropped(input.root, input.session, input.seat);
  // A channel whose pushes went unanswered on an idle seat (src/queue/channel-liveness.ts) is not
  // walked either. Its server still pushes what lands, so a working channel can earn its proof.
  const withdrawn = !human && listening && !flagDropped && channelWithdrawnFor(input, dropDir, channelProbe);
  const channelOff = flagDropped || withdrawn;
  if (channelOff && eventLegs.includes('channel')) eventLegs.splice(eventLegs.indexOf('channel'), 1);
  if (adapterRoot) {
    eventLegs.splice(0, eventLegs.length, ...(listening && !channelOff ? ['channel', 'drop'] as WalkLeg[] : ['drop'] as WalkLeg[]));
    typingSetAside.splice(0, typingSetAside.length);
  }
  const channelSkip = flagDropped ? CHANNEL_FLAG_DROPPED : withdrawn ? CHANNEL_WITHDRAWN : channelSkip0;
  // The failed channel a history line names, which the main orchestrator's last-resort pointer
  // reads (src/send/main-pane-fallback.ts). A main orchestrator whose process carries no channel
  // flag counts, whatever its listener declares; any other seat with that record has its own pointer.
  const mainFlagDropped = !human && input.team !== null && isMainOrchestrator(input.team, input.seat)
    && channelFlagDropped(input.root, input.session, input.seat);
  const channelFailed = withdrawn ? CHANNEL_WITHDRAWN : mainFlagDropped ? CHANNEL_FLAG_DROPPED : null;
  const noEventAdapter = !human && !eventLegs.some((leg) => leg !== 'drop' && leg !== 'webhook');
  const chosen: readonly WalkLeg[] = human ? (webhookWalked ? ['webhook', 'drop'] : ['drop']) : eventLegs;
  return {
    dropDir,
    order,
    inbound,
    socketWord,
    heldStanding,
    socketNow,
    declaredOrder,
    nativeFirst,
    sessionCli,
    channelProbe,
    channelFirst,
    staleChannel,
    channelSkip,
    channelFailed,
    sessionFirst,
    ordered,
    human,
    typedWake,
    walkingTyped,
    webhookWalked,
    webhookReason,
    cascade,
    eventLegs,
    typingSetAside,
    noEventAdapter,
    adapterRoot,
    missingListener: adapterRoot && !listening,
    chosen,
  };
}

type SnapshotSendHost = SendHost & {
  evictProcessInfo?: (session: string, pane: string) => void;
  evictAgents?: (session: string) => void;
};

function snapshotSendHost(host: SendHost): SnapshotSendHost {
  const agentsCache = new Map<string, ReturnType<SendHost['agents']>>();
  const processInfoCache = new Map<string, ReturnType<SendHost['processInfo']>>();
  return {
    ...host,
    // A snapshot caches capabilities the host has; it must not invent pane readers.
    ...(typeof host.agents !== 'function' ? {} : {
      agents(session: string) {
        if (agentsCache.has(session)) return agentsCache.get(session) ?? null;
        const res = host.agents(session);
        agentsCache.set(session, res);
        return res;
      },
    }),
    ...(typeof host.processInfo !== 'function' ? {} : {
      processInfo(session: string, pane: string) {
        const key = `${session}\0${pane}`;
        if (processInfoCache.has(key)) return processInfoCache.get(key) ?? null;
        const res = host.processInfo(session, pane);
        processInfoCache.set(key, res);
        return res;
      },
    }),
    evictAgents(session: string) {
      agentsCache.delete(session);
      evictHerdrAgentList(session);
      if (session === 'default') evictHerdrAgentList(undefined);
    },
    evictProcessInfo(session: string, pane: string) {
      processInfoCache.delete(`${session}\0${pane}`);
      evictHerdrPaneProcessInfo(pane, session);
    },
  };
}

function snapshotSendIo(io: Io): Io {
  if (io.caller !== undefined || io.callerSources === undefined) return io;
  const original = io.callerSources;
  let hasAncestors = false;
  let cachedAncestors: ReturnType<CallerSources['ancestors']> = null;
  const sessionSources = new Map<string, CallerSources>();
  return {
    ...io,
    callerSources(session: string | undefined): CallerSources {
      const key = session ?? '';
      const existing = sessionSources.get(key);
      if (existing !== undefined) return existing;
      const raw = original(session);
      let hasAgents = false;
      let cachedAgents: ReturnType<CallerSources['agents']> = null;
      const paneRoots = new Map<string, number | null>();
      const wrapped: CallerSources = {
        ...raw,
        ancestors() {
          if (!hasAncestors) {
            cachedAncestors = raw.ancestors();
            hasAncestors = true;
          }
          return cachedAncestors;
        },
        agents() {
          if (!hasAgents) {
            cachedAgents = raw.agents();
            hasAgents = true;
          }
          return cachedAgents;
        },
        paneRootPid(pane: string) {
          if (paneRoots.has(pane)) return paneRoots.get(pane) ?? null;
          const pid = raw.paneRootPid(pane);
          paneRoots.set(pane, pid);
          return pid;
        },
      };
      sessionSources.set(key, wrapped);
      return wrapped;
    },
  };
}

export async function runSend(argv: string[], rawIo: Io, rawHost: SendHost): Promise<number> {
  const snapshotId = beginHerdrSnapshot();
  const io = snapshotSendIo(rawIo);
  const host = snapshotSendHost(rawHost);
  enterRunMemo();
  try {
    // A seat its sandbox confines cannot write the recipient's drop or lock: its outbox carries
    // the send to the team's watch, which runs this same command as that seat. The placement is
    // the snapshot's own, so the send's gate reads the same one.
    const relayed = host.daemon === undefined ? await relayIfConfined('send', argv, io) : null;
    if (relayed !== null) return relayed;
    return await runSendWithSnapshot(argv, io, host);
  } finally {
    leaveRunMemo();
    endHerdrSnapshot(snapshotId);
  }
}

/** How long a dropped typed handoff waits for its endpoint to answer again, and how often it looks. */
export const HANDOFF_RETRY_WAIT_MS = 15_000;
const HANDOFF_RETRY_POLL_MS = 500;

/** Asks the daemon again for a typed handoff its endpoint dropped: once the endpoint answers a
 *  ping within `HANDOFF_RETRY_WAIT_MS`, the same request goes once more. Null when the endpoint
 *  never came back or did not answer the second time either. */
export async function retryDaemonHandoff(
  socketPath: string,
  request: Parameters<typeof requestDaemon>[1],
  host: Pick<SendHost, 'handoffRetryMs'>,
): Promise<DaemonResponse | null> {
  // One deadline on the monotonic clock covers the pings and the one replay: the pings stop
  // early enough to leave the replay its share, and nothing runs past the deadline.
  const window = host.handoffRetryMs ?? HANDOFF_RETRY_WAIT_MS;
  const deadline = performance.now() + window;
  const reserve = Math.min(HANDOFF_REPLAY_MS, Math.max(0, window / 2));
  const left = () => deadline - performance.now();
  for (;;) {
    const pingBudget = left() - reserve;
    if (pingBudget < 50) return null;
    if (await probeDaemonSocket(socketPath, Math.min(400, pingBudget))) {
      const replayBudget = Math.floor(left());
      if (replayBudget < 50) return null;
      return requestDaemon(socketPath, request, Math.min(HANDOFF_REPLAY_MS, replayBudget));
    }
    if (left() - reserve < HANDOFF_RETRY_POLL_MS) return null;
    await new Promise<void>((resolve) => setTimeout(resolve, HANDOFF_RETRY_POLL_MS));
  }
}

/** The longest the one replay of a dropped handoff waits for its answer. */
const HANDOFF_REPLAY_MS = 10_000;

/** The team session the rest of this send will judge the caller in, read once from the folder
 *  the shell is in. `default` is the sessionless key `judgeCallerIn` already uses. A folder
 *  that is not a team leaves the session unset, and the gate keeps the placement it has today. */
function sendTeamSession(io: Io, home: string): string | undefined {
  let loaded: ReturnType<typeof readTeamConfigForMail>;
  try {
    loaded = readTeamConfigForMail(io.cwd, { home });
  } catch {
    return undefined;
  }
  if (!loaded.ok) return undefined;
  const session = loaded.team.session;
  if (session === '' || session === 'default') return undefined;
  return session;
}

type ResolvedTarget = ReturnType<typeof resolveTarget>;

/** The folder the charter judges for this send: the recipient team's root, or this checkout for a
 *  read that names no recipient. A spec that names a team the registry cannot place is no
 *  admission. */
function sendCharterTargets(home: string, seatName: string | undefined, args: { flags: { has(name: string): boolean }; values: { confirm?: string; record?: string } }, io: Io, host: SendHost, keep: (resolved: ResolvedTarget) => void): string[] {
  if (seatName === undefined || args.flags.has('list') || args.values.confirm !== undefined || args.values.record !== undefined) {
    return [charterTargetOf(io.cwd)];
  }
  const resolved = resolveTarget(home, seatName, io, (session) => host.agents(session));
  keep(resolved);
  if (!('error' in resolved)) return [resolved.team.root];
  const parsed = parseSpec(seatName);
  if (!('error' in parsed) && parsed.kind === 'at') {
    const teams = findTeams(home, parsed.scope);
    if (teams.length === 1) return [teams[0]!.root];
  }
  if (!('error' in parsed) && (parsed.kind === 'seat' || parsed.kind === 'nickname')) return [charterTargetOf(io.cwd)];
  return [];
}

async function runSendWithSnapshot(argv: string[], io: Io, host: SendHost, reportHolds = true): Promise<number> {
  // The literal lists the contract reads; src/send/command-grammar.ts carries the same words for
  // the confined-seat relay, and test/confined-outbox.test.ts holds the two equal.
  const args = readArgs(argv, ['file', 'brief', 'timeout', 'record', 'channel', 'ms', 'confirm', 'client', 'key', 'request-id', 'subject', 'approval', 'reason'], ['wait', 'json', 'list', 'dry-run', 'request']);
  const seatName = args.rest[0];
  // Raw argv, before the parser: `--nope --json` and `--json=1` must still answer with the
  // structured error document, and the parser errors before its flag set sees them.
  const json = hasJsonFlag(argv);
  const clientFlag = argv.some((arg) => arg === '--client' || arg.startsWith('--client='));
  const report: Report = { json, seat: seatName ?? null, sent: null, project: null, session: null };
  if (args.error) {
    // The declared limitation is printed on every client invocation, including one the parser
    // refuses: a caller must never read a client path without it.
    if (clientFlag) io.stderr(`${KEY_ISOLATION_LINE}\n`);
    return usage(io, args.error, report, clientFlag);
  }
  // The client path comes before any caller placement: a TTY can never make this run the owner.
  // `runClientSend` writes the signed drop and prints the declared limitation; the walk handed
  // to it then carries that same record through the coordinator seat's channel, socket and
  // typed legs, so a seat that is mid-turn can take the message without waiting for a turn end.
  if (clientFlag) {
    if (args.values.brief !== undefined) return usage(io, '--brief is for a send to a seat, not a client request', report, true);
    const deliver: ClientSendDelivery = (sent) => deliverClientRecord(io, host, sent);
    return runClientSend(args, io, host, json, deliver);
  }
  if (args.values.key !== undefined || args.values['request-id'] !== undefined) {
    return usage(io, '--key and --request-id are only meaningful with --client', report);
  }
  const words = host.inlineMessage === undefined ? args.rest.slice(1) : [host.inlineMessage];
  const file = args.values.file;
  const brief = args.values.brief;
  if (args.flags.has('request')) {
    const problem = sendBodyUsageProblem(seatName, words, file, brief);
    if (problem !== null) return usage(io, problem, report);
    hostedFallbackPoint('the sender is asking the owner');
    const source = brief ?? file;
    let body: string;
    try {
      body = source === undefined ? words.join(' ') : bodyFrom(source, io);
    } catch {
      return configuration(io, `the message file cannot be read: ${source}`, report);
    }
    if (body.trim() === '') return usage(io, 'the message is empty', report);
  }
  if (seatName !== undefined && internalCallerOf(host) === null) {
    handBackRemoteSend(host.home, seatName, () => host.now());
  }
  // The owner-seat door, for a send that is not an internal principal's own. `--request` records
  // the send and returns before anything is written; `--approval` and an always rule admit this
  // run, so a caller with no terminal can send exactly what the owner seat signed. List, confirm
  // and record keep the terminal check they have always had. The watch's and the daemon's own
  // principals are established by their internal entries with their own proof, so neither asks
  // the owner seat and neither can be handed an owner answer.
  const seatSources = { home: host.home, now: () => host.now(), ...(host.ownerSeatStore ? { ownerSeatStore: host.ownerSeatStore } : {}) };
  // The spec is resolved once per run: the charter's answer is the one the prologue uses.
  let firstTarget: ResolvedTarget | undefined;
  const sendTargets = sendCharterTargets(host.home, seatName, args, io, host, (resolved) => { firstTarget = resolved; });
  let seatApproved = false;
  // The default rule lifts the owner gate and leaves the sender as the seat. An owner-seat
  // signature still admits the run as the owner, because the owner seat signed it.
  let leadsLift = false;
  // A registry record that is not running never becomes the sender, including through a later
  // always-rule lift that would otherwise admit the run as the owner.
  let recordNotRunning = false;
  if (internalCallerOf(host) === null) {
    const step = ownerSeatStep('send', 'team-send', argv, { request: args.flags.has('request'), approval: args.values.approval, dry: args.flags.has('dry-run'), json, reason: args.values.reason }, io, seatSources, sendTargets, sendTeamSession(io, host.home));
    if (step.kind === 'requested') {
      // exit: send.approval-requested
      return 0;
    }
    if (step.kind === 'refused') {
      // exit: send.approval-refused
      return 1;
    }
    // The default rule lifts the gate. Attribution stays the seat: a record that is not running
    // is refused, and a running record or a missing one is judged as that seat.
    if (step.kind === 'admitted') {
      seatApproved = true;
      if (step.admission.via === 'leads') {
        leadsLift = true;
        const seated = callerOf(io);
        if (seated.kind === 'seat') {
          // A seat caller may carry no session. The team file's session is the same one the
          // record is filed under. With neither, the not-running check cannot be skipped:
          // skipping it would admit the seat as the owner.
          let session = seated.session !== undefined && seated.session !== '' ? seated.session : null;
          if (session === null) {
            try {
              const loaded = readTeamConfigForMail(io.cwd, { home: host.home });
              if (loaded.ok && loaded.team.session !== '') session = loaded.team.session;
            } catch {
              session = null;
            }
          }
          if (session === null) {
            let lifecycle: string | null = null;
            for (const agent of readAgents(host.home)) {
              if (agent.lifecycle === 'retired' || agent.reach.seat !== seated.name || agent.lifecycle === 'running') continue;
              lifecycle = agent.lifecycle;
              break;
            }
            const why = lifecycle === null
              ? `the registry's record for seat ${seated.name} is not running: only a running seat acts as its own record`
              : `the registry's record for seat ${seated.name} is ${lifecycle}, not running: only a running seat acts as its own record`;
            return refuse(io, null, seated.name, why, host, report);
          }
          const held = recordFor(host.home, session, seated.name);
          if (held !== null && held.lifecycle !== 'running') {
            seatApproved = false;
            leadsLift = false;
            recordNotRunning = true;
          }
        }
      }
    }
  }
  const preCaller = internalCallerOf(host) ?? (seatApproved ? undefined : walkCaller(io));
  if (
    internalCallerOf(host) === null && !seatApproved && !recordNotRunning && preCaller !== undefined && !isOwner(preCaller)
    && !args.flags.has('list') && args.values.confirm === undefined && args.values.record === undefined
  ) {
    seatApproved = ownerSeatRuleCovers(io.cwd, sendTargets) && ownerSeatRuleAdmits('team-send', io.cwd, args.flags.has('dry-run'), io, seatSources);
  }
  // The no-terminal refusal judges the ordinary caller. A direct-work or reminder run's caller is
  // the principal its internal entry established and verified, which may run with no terminal; it
  // is judged at admission by its own branch, never by the process's placement. An owner-seat
  // answer has already admitted this run, so the terminal is not asked again.
  const detached = seatApproved || preCaller === undefined ? undefined : detachedRefusal(preCaller, { who: 'the owner or a seat the send admission admits', where: 'a terminal outside herdr or its own pane' });
  if (detached !== undefined) {
    if (report.json) writeJsonError(io, 'send.detached', detached, 'run team send from a terminal outside herdr');
    else io.stderr(`team send: ${detached}\n`);
    // exit: send.detached
    return 1;
  }
  if (args.flags.has('list')) return listSeats(io, host, report);
  // The confirm half of the native channel: the delivery the sender made itself is written down
  // here, from the pending record the handoff left (`confirmRun`).
  if (args.values.confirm !== undefined) return confirmRun(args, io, host, json);
  // The native half of the channel: nothing is delivered here, so the seat is named by
  // `--record` and the rest of the line is the record's own options, judged on their own.
  if (args.values.record !== undefined) return recordRun(args, io, host, json);
  // Send to outcome is measured from here, past the refusals that read nothing (a refused run
  // reads no clock): this command's own handling, the same span the daemon measures from its
  // handler. The host's clock, not the wall clock: a fixed clock in a test or the docs runner
  // then reads a fixed millisecond count.
  const startedAt = host.now().getTime();

  if (!seatName) return usage(io, 'a seat and a message are required', report);
  const bodyProblem = sendBodyUsageProblem(seatName, words, file, brief);
  if (bodyProblem !== null) return usage(io, bodyProblem, report);
  const wait = args.flags.has('wait');
  let timeoutS = DEFAULT_WAIT_S;
  if (args.values.timeout !== undefined) {
    if (!wait) return usage(io, '--timeout is only meaningful with --wait', report);
    const raw = args.values.timeout;
    const seconds = /^\d+$/.test(raw) ? Number(raw) : 0;
    if (seconds < 1 || seconds > MAX_WAIT_S) {
      return usage(io, `--timeout takes a whole number of seconds, 1 to ${String(MAX_WAIT_S)} (got "${raw}")`, report);
    }
    timeoutS = seconds;
  }

  // A `<seat>@<team>` no team of this machine answers may be a team of another machine of the
  // entity, or the entity's main orchestrator of another machine: asked only for an
  // ordinary caller, and null for every send that is not that route's.
  if (internalCallerOf(host) === null) {
    const unsupported = file !== undefined || brief !== undefined ? 'a send across machines carries the message on its own line only (no --file or --brief)'
      : wait ? 'a send across machines does not wait for the answer (no --wait); the answer comes back through the alarm pull'
        : null;
    const crossed = await crossMachineSend({
      io, home: host.home, now: host.now(), spec: seatName, words, json,
      dryRun: args.flags.has('dry-run'),
      ...(args.values.subject === undefined ? {} : { subject: args.values.subject }),
      unsupported,
      ...(host.ownerSeatStore === undefined ? {} : { ownerSeatStore: host.ownerSeatStore }),
      ...(host.remoteRun === undefined ? {} : { remoteRun: host.remoteRun }),
      ...(host.leadSigner === undefined ? {} : { leadSigner: host.leadSigner }),
    });
    if (crossed !== null) return crossed;
  }
  const pro = prologue(io, host, seatName, firstTarget);
  if ('ended' in pro) {
    if (pro.ended === 'configuration') return configuration(io, pro.message, report);
    return refuse(io, pro.dir, pro.who, pro.reason, host, report);
  }
  const { team, root, dir, fileTeamId, loaded, caller, who, from, standing, hit } = pro;
  // An owner-seat answer admits this one send the way the owner would. The caller's own identity
  // stays on the log line; the admission is the owner's, because the owner seat signed it.
  // The default rule lifts the same gate and leaves the sender as the seat: the header names
  // the seat, and the id rides the seat's own record, or the file's seat when it has none.
  // The owner as acting principal is never decided in the warm send host (rfc-bus-send-server §2.5).
  if (seatApproved && !leadsLift) hostedFallbackPoint('the owner would be the acting principal');
  const acting: Caller = seatApproved && !leadsLift ? { kind: 'owner' } : caller;
  // The line's own team, for every reader outside this one: the history the receiving team keeps
  // must say where its sender stood, not leave a shared seat name to the local roster.
  report.from_team = fileTeamId;
  const declaredCaller = caller.kind === 'seat' ? team.seats.find((seat) => seat.name === caller.name) : undefined;

  // The authority rule, `admitSend` over the registry's records, default deny, judging the
  // resolved target when there is one. A sender the store holds no record for is judged as the
  // seat the live file declares for it: this team's rules alone reach it — a target in another
  // team, and the grant store, both wait for the record `team up` writes. That declared judgement
  // asks placement first, whatever the spec resolved to — the owner, or a seat on the pane the
  // state records for it, in the session judged, the same verdict `answer` asks, with the two
  // repairable refusals it can name — so the seat is judged only where the state records it
  // standing. A sender the store does hold a record for is bound to that record only where the
  // call stands as it — the record's own seat, running, on the pane it records, in its session,
  // and on the pane the state records for that seat (`admissionOf`'s identity check) — never by
  // session and seat name alone. All of it runs before the message is read and before any seat
  // is probed.
  let to: Aim;
  let admission: Admission;
  if (hit === null) {
    const placement = placementProblemOf(acting, standing);
    if (placement) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'placement', seatName, host.now());
      return refuse(io, dir, who, placement, host, report);
    }
    // A bare nickname the registry cannot answer is still a declared seat's nickname: the word
    // its signed record sets, or the file's where it sets none, maps it, and the rules judge the
    // seat it names, never the human name the caller wrote.
    const named = declaredSeatNamed(host.home, root, team, seatName);
    if (named.error !== undefined) return configuration(io, `${seatName}: ${named.error}`, report);
    const configured = named.seat ?? temporarySeatOf(dir, team, seatName);
    const seat = configured === undefined ? seatName : configured.name;
    admission = admissionOf(acting, team, null, seat, host.home, fileTeamId, () => host.now(), standing, undefined, watchContext(host, root), daemonContext(host, root), host, dir);
    if (!admission.ok) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'admission', seat, host.now());
      return refuseAdmission(io, dir, who, admission, host, report);
    }
    if (!configured) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'admission', seat, host.now());
      return refuse(io, dir, who, `${seatName}: it is not a declared seat; the file's seats are ${seatList(team)}`, host, report);
    }
    to = { seat, agentId: null, session: team.session, cli: configured.cli, address: null, sentAs: null, dir, project: team.project, root, cross: false };
  } else {
    admission = admissionOf(acting, team, hit, seatName, host.home, fileTeamId, () => host.now(), standing, undefined, watchContext(host, root), daemonContext(host, root), host, dir);
    if (!admission.ok) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'admission', seatName, host.now());
      return refuseAdmission(io, dir, who, admission, host, report);
    }
    // A resolved spec is addressed by its record: its session and its CLI, under the receiving
    // team's own folder; across teams this run's daemon is skipped, so the send is reached
    // directly. The pane is the live read's, by the seat's name (`findAgent`), never the
    // record's alone.
    const cross = hit.team.root !== root;
    to = {
      seat: hit.agent.reach.seat,
      agentId: hit.agent.id,
      session: hit.agent.reach.session,
      cli: hit.agent.cli,
      address: hit.agent.reach.address,
      // The form the caller wrote, kept beside the seat it resolved to: a `@<nickname>`, a seat
      // or nickname at a team, `lead@<team>`, or an agent id. A plain seat names itself and adds nothing.
      sentAs: seatName === hit.agent.reach.seat ? null : { spec: seatName, resolved: hit.agent.id },
      dir: cross ? join(hit.team.root, '.agents') : dir,
      project: hit.team.project,
      root: hit.team.root,
      cross,
    };
  }
  const ownSeat = selfAddressed(acting, seatName, to, root);
  if (ownSeat !== null) return refuse(io, dir, who, ownSeat, host, report);
  // Whether this sender can make the native leg itself: a seat whose registry record or team file
  // declares Claude Code carries the cross-session SendMessage the leg is made with. The owner's
  // terminal, and every other CLI, do not, and their native leg stays a skip.
  const senderCli = typeof admission.sender === 'object' && 'cli' in admission.sender ? admission.sender.cli : declaredCaller?.cli;
  const callerNative = senderCli === 'claude-code';
  report.seat = to.seat;
  // The team and session the send addresses, for the context line and the document: the
  // receiving team's own, read from the file that names it.
  report.project = to.project;
  report.session = to.session;
  // What every history line this run writes keeps of the address: the form as written and the
  // registry id it resolved to, when the caller wrote a form rather than the seat's own name.
  const sentAs = to.sentAs === null ? {} : to.sentAs;
  // A seat the receiving team file marks `stopped: true` is not addressed at all: no leg is
  // walked, nothing is typed and nothing is written down. The dry run reports the real run's
  // refusal, and the check stands above every other delivery refusal, since none of them can
  // make a stopped seat take a message.
  const receiving = to.cross ? readTeamConfigForMail(to.root, { home: host.home }) : loaded;
  const declared = receiving.ok ? receiving.team.seats.find((seat) => seat.name === to.seat) : undefined;
  const like = declared === undefined && receiving.ok
    ? seatStateOf(to.dir, to.session, to.seat)?.temporary?.like : undefined;
  const quotaVendor = declared?.vendor ?? (receiving.ok && like !== undefined
    ? receiving.team.seats.find((seat) => seat.name === like)?.vendor : undefined);
  if (receiving.ok) report.holdScope = {
    root: to.root, project: to.project, session: to.session,
    lead: receiving.team.orchestrator || receiving.team.operator,
    leadSpec: `${receiving.team.orchestrator || receiving.team.operator}${to.cross ? `@${to.project}` : ''}`,
    senderLeadSpec: team.orchestrator || team.operator,
    dry: args.flags.has('dry-run') || !reportHolds,
  };
  if (declared?.stopped === true) return stoppedSeat(io, dir, who, to.seat, host, report);
  // The receiving CLI's own session call, when its profile declares one (`session_cli`): the leg
  // that hands the whole body to the CLI as one argument, in the seat's own folder. A profile
  // without the block gives its seats no session leg, and a level of the chain that names the
  // leg for such a seat hears it recorded as unavailable rather than attempted.
  const sessionCli: SessionCliSpec | null = profileFor(to.cli)?.sessionCli ?? null;
  // A public-only seat's CLI keeps its sessions on a service this machine does not run: the
  // team's rules are never prepended to its briefs, and the session leg below reads the whole
  // body against the machine's private lists before the CLI is asked to create one. The profile
  // says so for a hosted CLI; a team file may mark one seat the same way.
  const publicOnly = isPublicOnly(profileFor(to.cli), declared);
  // The receiving seat's delivery class, read once for this send. An outcome that cannot claim
  // delivery appends it, so `sent (unconfirmed)` never stands as the whole answer to whether the
  // seat will read the message: the line says whether it is woken, holds the message between
  // turns, or reads it at its next turn. The class comes from the launch's own records, never
  // from the CLI's shipped profile alone.
  //
  // A readable webhook adapter still reads as push here: the words describe how the seat is
  // woken, and under the cascade the send itself walks that adapter as its second leg class.
  // An ending that names the webhook's own answer never appends these words — the walk's report
  // already says what the routine answered, and an unconfirmed post must not claim a wake.
  // The name every console statement uses for the target. Across teams it is the full
  // `seat@team` address the caller resolved: a bare name could read as a second, local seat.
  const label = to.cross ? `${to.seat}@${to.project}` : to.seat;
  const classRead = deliveryWordsOf({
    dir: to.dir,
    root: to.root,
    session: to.session,
    seat: to.seat,
    wordsSeat: label,
    ...(declared === undefined ? {} : { declared }),
    home: host.home,
  });
  report.deliveryClass = classRead.cls;
  report.deliveryWords = classRead.words;
  // Source: lead decision 2026-11-11 02:30Z after the cross-lab design read. Recorded
  // model metadata is not message authority: model-only drift delivers and flags. Judge the
  // observed model against the existing entity rule; never infer another CLI or public-only
  // setting from it. The existing public-body/repository route guards remain in force.
  let recipientDrift: ModelDrift | undefined;
  let repairedRecipient: string | undefined;
  let repairedObservation: SeatModelObservation | undefined;
  const targetTeamId = teamIdOf(to.root);
  let registeredTarget = readAgents(host.home).find((agent) =>
    agent.reach.team === targetTeamId && agent.reach.seat === to.seat &&
    agent.reach.session === to.session && agent.lifecycle !== 'retired'
  );
  // The seat's CLI reports its own model (Claude Code's SessionStart and PostModelSwitch hooks,
  // written beside its state file). A reported model the entity rule allows, under the default
  // `deliver` drift policy, becomes the record's: a /model switch the owner made is followed,
  // not flagged on every send (2026-11-13). `rule` and `hold` keep the record as it is.
  if (registeredTarget !== undefined && receiving.ok) {
    const statePath = cliHookStatePath(to.dir, to.session, to.seat);
    const reported = statePath === null ? null : reportedModel(statePath, registeredTarget.cli);
    if (reported !== null && modelDiffers(reported, registeredTarget.signing)
      && observedModelRefusal({ name: to.seat, role: registeredTarget.signing.role }, reported, readEntityModelRule(host.home, receiving.team)) === null
      && modelDriftMode(host.home, to.root, receiving.team) === 'deliver') {
      const was = `${registeredTarget.signing.model} ${registeredTarget.signing.version}`;
      try {
        registeredTarget = updateAgent(host.home, registeredTarget.id, { signing: { model: reported.model, version: reported.version } });
        logLine(dir, 'send', who, `${to.seat}: its record follows the model its CLI reports: ${reported.model} ${reported.version} (was ${was})`, host.now());
      } catch {
        // An unwritable record keeps the older reading: the drift check below still runs.
      }
    }
  }
  const preflightLive = findAgent(host, to.session, to.seat);
  const driftFence = captureModelDriftFence({ dir: to.dir, root: to.root, home: host.home, session: to.session, seat: to.seat }, registeredTarget);
  const preflightAt = host.now().getTime();
  const preflightScreen = preflightLive.ok ? host.native.paneText?.(to.session, preflightLive.pane) : undefined;
  if (registeredTarget !== undefined && preflightLive.ok) {
    const screen = preflightScreen ?? null;
    // Preserve the existing model value, but distinguish an observed provider from the
    // declaration-only wrapper fallback. Only the former can positively prove repair.
    const observation = signedSeatModelObservation({
      cli: registeredTarget.cli,
      model: registeredTarget.signing.model,
      version: registeredTarget.signing.version,
      launch: registeredTarget.launch,
    }, screen ?? undefined);
    const running = observation.model;
    if (running !== null) {
      if (!receiving.ok) return configuration(io, 'the receiving team cannot be read, so the observed model policy cannot be judged', report);
      const rule = readEntityModelRule(host.home, receiving.team);
      // The signed role is the seat's (review finding 3): the file's role does not widen it.
      const judged = { name: to.seat, role: registeredTarget.signing.role };
      const policyRefusal = observedModelRefusal(judged, running, rule);
      if (policyRefusal !== null) return refuse(io, dir, who,
        `${to.seat}: observed model violates policy: ${policyRefusal}; not kept or delivered`, host, report);
      if (modelDiffers(running, registeredTarget.signing)) {
        const held = driftRefusal(modelDriftMode(host.home, to.root, receiving.team), judged, running, rule);
        if (held !== null) return refuse(io, dir, who,
          `${to.seat}: model drift: record says ${registeredTarget.signing.model} ${registeredTarget.signing.version}, runs ${running.model} ${running.version}; ${held}; not kept or delivered: repair the seat (team restart ${to.seat})`, host, report);
        recipientDrift = { recipient: registeredTarget.id, recorded: registeredTarget.signing, observed: running };
        report.recipientDrift = modelDriftText(recipientDrift);
      } else if (positiveModelObservation(observation)) {
        repairedRecipient = registeredTarget.id;
        repairedObservation = observation;
      }
    }
  }
  if (report.holdScope !== undefined && !report.holdScope.dry) {
    const problem = clearPreflightReports({ ...report.holdScope, home: host.home, seat: to.seat, at: host.now().toISOString() });
    if (problem !== null) io.stderr(`team send: held-send reporting: ${problem}\n`);
  }
  // A seat that cannot take work is not refused here. The body has not been read yet, and
  // the message has to stay in the recipient's inbox: the walk's gate, once the record
  // exists, writes that drop and then reports the detector's reason. The folder that gate
  // reads is the recipient's, so a cross-team send does not use the sender's mark. A human's
  // pane is not judged.
  // A `--brief` send reads the receiving team's `brief-transport` before it reads the draft or
  // writes anything durable. `message` and `file` both deliver the whole body as an ordinary
  // send — the walk is the same one — while `memory` is refused with nothing written on either
  // side: no drop, no frame, no inbox entry, no history line, and no fallback to `file`. The
  // draft is not read when the policy refuses it, and no state or log line records the refusal,
  // so the refusal itself leaves the tree as it found it. An ordinary send names no brief and
  // never reads this policy.
  if (brief !== undefined) {
    const transport = briefTransportOf({
      home: host.home,
      root: to.root,
      ...(receiving.ok && receiving.team.entity !== null ? { entity: receiving.team.entity } : {}),
      now: host.now(),
    });
    if (transport.transport === 'memory') {
      if (report.json) writeJsonError(io, 'send.brief-memory', `refused: ${MEMORY_TRANSPORT_UNSUPPORTED}`);
      else io.stderr(`team send: refused: ${MEMORY_TRANSPORT_UNSUPPORTED}\n`);
      return 1; // exit: send.brief-memory
    }
  }
  let body: string;
  const source = brief ?? file;
  if (source !== undefined) {
    try {
      body = bodyFrom(source, io);
    } catch {
      return configuration(io, `the message file cannot be read: ${source}`, report);
    }
  } else {
    body = words.join(' ');
  }
  if (body.trim() === '') return usage(io, 'the message is empty', report);
  const recipientRole = registeredTarget?.signing.role ?? declared?.role;
  const isOwnerTerminal = caller.kind === 'owner' && host.remoteMain === undefined && host.daemon === undefined && host.watch === undefined;
  const isLifecycleNotice = (host.daemon !== undefined && host.daemon.reminder !== 'ci-lane') || host.watch !== undefined;
  const blockedKind = cycleSendBlockedKind(recipientRole, body);
  if (blockedKind !== null && !isOwnerTerminal && !isLifecycleNotice
    && teamCyclePhase(host.home, to.root, host.now(), receiving.ok ? receiving.team : null) === 'build') {
    return refuseCycleBuild({
      io,
      json: report.json,
      command: 'send',
      workKind: blockedKind,
      id: 'send.cycle-blocked',
      project: to.project,
      target: brief !== undefined ? `brief -> ${to.seat}` : to.seat,
      caller: who,
      dir: to.dir,
      now: host.now(),
    });
  }
  // The sender's own subject, a display field beside the summary: it never stands in for the
  // body's first line, and a blank one is no subject at all.
  const subject = args.values.subject?.trim();
  // A body that is only a path to a brief is the one form the owner's rule forbids: the reader
  // has the message but not the file it points at. The warning is the whole guard — the send
  // still goes, because a path in a body is not proof of anything, and a false refusal would
  // cost a real message.
  const pointer = briefPointerIn(body, io.cwd, host.home);
  if (pointer !== null) {
    io.stderr(`team send: ${to.seat}: the body only points at a brief (${pointer}); send the brief itself, with --brief <file> or its text in the body\n`);
  }
  // A multiline body drawn like terminal output is sent byte for byte: the warning changes
  // nothing in it and never refuses the send. It names the forms that keep such a body exact:
  // a file, or a pipe read as standard input.
  const outputLines = outputMarkerLines(body);
  if (body.includes('\n') && outputLines >= 2) {
    io.stderr(`team send: ${to.seat}: the body looks like pasted output (${pluralCount(outputLines, 'line')} start with a check mark or a bracketed number); use --file <path> or --file - (standard input) when a body must arrive exactly as written\n`);
  }
  // Talky carrier routing runs only after every ordinary send gate above (owner-reserved rules,
  // envelope/approval standing, roster, admission, model policy, brief-transport, and cycle=build
  // / Work-Kind by role) has passed. Dry runs never carry a message over the hub.
  if (!args.flags.has('dry-run')) {
    const talkyResult = await routeAdmittedSendViaTalky({
      team,
      root,
      target: label,
      toAddr: talkySeatAddress(to.seat, to.project),
      text: body,
      io,
      home: host.home,
    });
    if (talkyResult !== null) return talkyResult;
  }
  // The receiver sees the sender before the message: the drop file, the frame and the daemon's
  // own write all carry the same first lines. The headline is the reading team's word on how a
  // sender reads — inside its own team a nickname, across teams `seat@team` under the default —
  // and the id it drops from the line stays on the signed record's payload.
  const naming = namingFor({
    home: host.home,
    root: to.root,
    viewerTeam: teamIdOf(to.root),
    seat: to.seat,
    ...(receiving.ok ? { file: receiving.team } : {}),
    ...(host.projects ? { projectOfTeam: (id: string) => host.projects!.ofTeam(id) } : {}),
  });
  const generalRule = "client: under the owner's general grant";
  body = io.general !== undefined
    ? `from client:${io.general.clientId} — admitted by: ${generalRule}\n\n${body}`
    : `${senderHeader(admission.sender, admission.rule, naming)}\n${body}`;
  // A seat whose profile carries its rules in every brief has no standing session to keep
  // them: `rules: prepend` puts the same text a launch would deliver in front of each brief,
  // on every leg — the drop file, the socket frame and a compose seat's typed box all carry
  // this one body. `rulesOf` is the launch's own builder, so the file's rules, the seat's
  // signature lines and the workspace lines are the ones its launch would have sent. A
  // public-only seat is never given them: its rules are the team's own text, and a service
  // outside this machine reads the whole body it is handed.
  if (declared !== undefined && receiving.ok && !publicOnly && profileFor(declared.cli)?.rulesMode === 'prepend') {
    body = `${rulesOf(receiving.team, declared, to.root, undefined, rulesOriginOf(receiving.source), host.home)}\n\n${body}`;
  }

  const dry = args.flags.has('dry-run');
  // The receiving seat's own chain — entity, project, team, seat — decides the legs the send
  // may walk; nothing declared leaves typed, drop, and the walk itself is the owner's cascade
  // (src/send/walk-cascade.ts): channel-class legs first, the sender-posted webhook second,
  // typed third, and the mailbox last under all of them. Each level's word is the signed
  // `delivery-order` policy its record holds, and the receiving team file's own keys, the
  // seat's and the registry project's legacy words fill in where no signed record is held; the
  // seat's signed settings say `delivery_order` and `human` in the file's place; a host that
  // hands in a chain decides instead, which is how a test picks an order without a file to
  // write. A record that exists and does not verify refuses the send: neither the order nor the
  // human guard can be decided from a record the store disowns, and routing on the declaration
  // would let a tampered `human` preference fall back to a typed pane.
  let overrides: SeatOverrides = {};
  if (!host.delivery) {
    const read = resolveSeatOverrides({ home: host.home, root: to.root, seat: to.seat });
    if (!read.ok) {
      return configuration(io, `the receiving seat's settings record cannot be read: ${read.why}`, report);
    }
    overrides = read.overrides;
  }
  // The project's word can only narrow the order, so a project registry or project policy record
  // that exists and cannot be read refuses the send: walking the fallback behind it could type
  // into a pane the project keeps out. `host.delivery` (tests) names the order itself.
  let rawChain: DeliveryChain;
  try {
    rawChain = host.delivery ?? deliveryChainOf({
      root: to.root,
      seat: to.seat,
      home: host.home,
      // Across teams the file loaded above is the caller's own: the receiving team's is loaded
      // from its root, and one that cannot be read declares nothing.
      ...(to.cross ? {} : { file: team }),
      projectOfTeam: (id) => (host.projects ? host.projects.ofTeam(id) : projectRegistry.ofTeam(host.home, id)),
      overrides,
      now: host.now(),
    });
  } catch (error) {
    if (!(error instanceof DeliveryChainUnreadable)) throw error;
    return configuration(io, error.message, report);
  }
  // The store this send leaves behind is the receiving seat's own chain word
  // (`messaging.store`), read from the same records. A project, team or seat record that
  // exists and cannot be read refuses the send: each can be the level that closed the door
  // behind an entity that loosened, and reading it as no word would keep less than the chain
  // demands. A host that hands in a store decides instead, which is how a test picks one
  // value without a signed record to write.
  let store: MessagingStore = 'first';
  if (host.store !== undefined) {
    store = host.store;
  } else {
    try {
      store = messagingStoreChainOf({
        root: to.root,
        seat: to.seat,
        agentId: to.agentId,
        home: host.home,
        ...(to.cross ? {} : { file: team }),
        projectOfTeam: (id) => (host.projects ? host.projects.ofTeam(id) : projectRegistry.ofTeam(host.home, id)),
        now: host.now(),
      }).value;
    } catch (error) {
      if (!(error instanceof StoreChainUnreadable)) throw error;
      return configuration(io, error.message, report);
    }
  }
  const plan = resolveWalkOrder({
    dir: to.dir,
    root: to.root,
    home: host.home,
    session: to.session,
    seat: to.seat,
    cli: to.cli,
    declared,
    team: receiving.ok ? receiving.team : null,
    rawChain,
    overrides,
    now: host.now,
    ...(host.build === undefined ? {} : { build: host.build }),
  });
  const {
    dropDir, order, inbound, socketWord, heldStanding, socketNow, declaredOrder,
    staleChannel, channelSkip, human, typedWake, walkingTyped, webhookWalked, webhookReason,
    typingSetAside, chosen,
  } = plan;
  if (channelSkip === CHANNEL_FLAG_DROPPED || channelSkip === CHANNEL_WITHDRAWN) report.channelNote = channelSkip;
  report.heldWithoutRoute = plan.adapterRoot && chosen.length === 1 && chosen[0] === 'drop'
    && (plan.channelProbe?.live === false || channelFlagDropped(to.root, to.session, to.seat));
  if (plan.missingListener) report.missingListenerSeat = to.seat;
  // A direct-only walk (the watch's idle dispatch) is a wake or nothing: only a route that
  // reaches a live receiver stays. The native leg types and the drop leg is a stored copy rather
  // than a wake, so neither is attempted. The profile-gated typed wake stays when the plan walks
  // it (`walkingTyped`: the profile declares `typed_wake`, the pane is not a person's, the order
  // keeps `typed`): it is the one guarded seam (src/send/typed-wake.ts) — empty composer only,
  // never over a draft — and it is the seat's only wake while it is idle. Every remaining leg
  // keeps its own rules. A watch principal makes the walk direct by itself, whatever hook its
  // caller built.
  const DIRECT_WAKE_LEGS: readonly WalkLeg[] = ['socket', 'headless-resume'];
  const directWalk = host.direct !== undefined || host.watch !== undefined;
  const boundedNotice = host.noticeTimeLeft !== undefined;
  const declaredWalk = chosen.filter((leg) => {
    if (boundedNotice) {
      if (chosen.includes('channel')) return leg === 'channel' || leg === 'drop';
      return leg === 'socket' || leg === 'drop';
    }
    return !directWalk || DIRECT_WAKE_LEGS.includes(leg) || (leg === 'typed' && walkingTyped);
  });
  // The walk is the cascade exactly as resolved: a live MCP inbox server standing beside the
  // seat no longer splices a leg into it. MCP push is not a wake (ADR D1); the inbox is the
  // store's reader, and the record is already stored there for it to read.
  // `messaging.store: none` keeps no copy, so only a leg that carries the body by itself
  // reaches the seat: the socket frame (which carries the signed bytes in the frame) and the
  // CLI's own session call (which carries the whole body as its one argument). Every other leg
  // reads or wakes a stored copy, or leaves a trigger behind — the runtime queue and the
  // headless resume hand the seat a pointer to the copy (`inbox_read` on an id), the channel
  // push and the webhook wake it to read one, and the typed wake and the drop file leave a
  // trigger — so each is set aside with its reason, before anything is written.
  const BODY_CARRYING_LEGS: readonly WalkLeg[] = ['socket', 'session'];
  // The profile-gated plan already includes permitted typed wakes; a host hook adds no pane leg.
  const walk: readonly WalkLeg[] = store === 'none'
    ? declaredWalk.filter((leg) => BODY_CARRYING_LEGS.includes(leg))
    : [...declaredWalk];
  // The legs that put the message in front of the seat themselves: a typed trigger, a frame, a
  // socket, or the seat's own webhook adapter. When one of them takes the send, a channel push
  // for the same id would wake the seat a second time, so a stale serving channel is held off
  // before the record is written. The webhook counts only when its route stands: a row whose
  // files name no usable adapter is skipped by the walk, so it cannot stand in for the channel.
  const WAKE_LEGS: readonly WalkLeg[] = ['socket', 'native', 'typed'];
  const wakesSeat = (legs: readonly WalkLeg[]): boolean =>
    legs.some((leg) => (leg === 'webhook' ? webhookReason === null : WAKE_LEGS.includes(leg)));
  // The ordered leg report the JSON documents carry. A real send lists the walk itself; the
  // states fill in as it runs and a leg it never reaches stays `not-reached`. A human's only
  // walked leg is the drop file, so the legs the ruling kept out are listed in the order they
  // were set aside, then the drop. A Claude receiver whose chain declares no order but whose
  // files do not let the socket be dialed has the implied socket default listed as skipped with
  // its reason: the omission the report used to leave unexplained. Its development channel is
  // named the same way, ahead of the socket it would have led: the launch word, the live listener
  // marker or the listener's own declaration was missing, and the entry says which. A run that
  // resolved no walk carries no list at all.
  const planLegs: readonly WalkLeg[] = human
    ? [...(webhookWalked ? ['webhook' as const] : []), ...(order.includes('drop') ? order : ([...order, 'drop'] as WalkLeg[]))]
    : walk;
  const impliedChannelReason = !human && to.cli === 'claude-code' && !declaredOrder && !chosen.includes('channel')
    ? channelSkip
    : null;
  const impliedSocketReason = !human && to.cli === 'claude-code' && !declaredOrder && !order.includes('socket')
    ? socketIneligibleReason(to.cli, socketWord, inbound, heldStanding, true)
    : null;
  report.delivery = [
    ...(impliedChannelReason === null ? [] : [{ leg: 'channel' as const, state: 'skipped' as const, reason: impliedChannelReason }]),
    ...(impliedSocketReason === null ? [] : [{ leg: 'socket' as const, state: 'skipped' as const, reason: impliedSocketReason }]),
    ...planLegs.map((leg) => ({ leg, state: 'not-reached' as const })),
  ];

  // One signed record is written into the recipient's folder — the whole body, its thread, the
  // address it resolved to and the rule that admitted it — and the leg that takes the send
  // transports that record. A compose seat (a CLI that builds its work item from its own screens)
  // types the body through those screens instead of a trigger line. When `--wait` is given, the
  // send walks the same delivery order and then waits on the thread for the first verified reply
  // record within the timeout window.
  const msgId = host.sendId?.() ?? randomUUID();
  // E7b: the delivery era is decided once, here, and this exact payload is what is signed, staged,
  // carried by every leg and retried. A send that keeps no record (`messaging.store: none`) has no
  // stored copy to retry or acknowledge, so it stays on legacy delivery (unstamped).
  const fromClient = io.general !== undefined ? { client_id: io.general.clientId, grant_id: io.general.grantId } : undefined;
  const unstamped = recordOf(msgId, to, body, from, admission, host.now().toISOString(), subject === '' ? undefined : subject, fromClient, io.general !== undefined ? generalRule : undefined);
  const record = store === 'none' ? unstamped : withSignedIdentity(stampedPayload(unstamped, host.home), host.home);
  if (!human && isStampedPayload(record) && claudeAdapterRoot(to.cli, to.root, host.home, declared?.webhook !== undefined)) {
    report.resendQueue = { root: to.root, dropDir, id: msgId };
  }
  const callerRoot = { root, session: team.session };
  if (dry) {
    // A dry run reports the same ordered legs a real send would, but it can only say whether each
    // would be tried: the socket default the walk did not take is listed too, with the word that
    // kept it out, so an omitted socket always has its reason. The webhook leg's row is read the
    // same way: a row whose files name no usable route is skipped, with the reason. Nothing is
    // dialed, staged or written.
    report.delivery = dryDeliveryPlan({
      walk,
      order,
      cli: to.cli,
      declaredOrder,
      human,
      channelReason: impliedChannelReason,
      socketReason: socketIneligibleReason(to.cli, socketWord, inbound, heldStanding, true),
      webhookReason,
      handoffEligible: callerNative && !wait,
    });
    // A grant is the one rule the message's own header carries a record of: the dry run names
    // it too, so a preview says which owner-signed record admits a pair no rule reaches.
    const granted = admission.ok && admission.rule.startsWith('an owner-signed grant naming send') ? `; admitted by: ${admission.rule}` : '';
    return dryRun(io, to.seat, `${to.cli} via ${walkPhrase(walk, to.cli, callerNative && !wait, socketNow, webhookReason === null)}${dryWebhookClause(webhookReason)}; nothing was written${granted}`, report);
  }
  // A `none` walk with no body-carrying leg left has no route at all: no leg can carry the body
  // itself, and the store may keep no copy to hand it to. Refused before any attempt or write.
  if (store === 'none' && walk.length === 0) {
    return refuse(
      io,
      dir,
      who,
      `${to.seat}: messaging.store is none and no route the order names carries the body itself; nothing was stored and nothing was sent`,
      host,
      report,
    );
  }
  // The display words every transport opens the message with: the receiving team's
  // `message-display` template, the sender's nickname (its seat name when the file writes none),
  // and the body's first content line as the summary. The signed record is the message; this
  // header is display only. The message id never enters it — the socket frame's `msg_id` carries it.
  const wakeTemplate = messageDisplayInForce({
    home: host.home,
    root: to.root,
    team: receiving.ok ? receiving.team : null,
    now: host.now(),
  });
  const wakeName = senderDisplayName(
    { seat: record.from, ...(record.from_id === null ? {} : { id: record.from_id }) },
    { ...naming, mode: 'nickname' },
  );
  const wakeHeader = renderMessageDisplay(wakeTemplate, {
    name: wakeName,
    seat: record.from,
    team: team.project,
    ...(record.subject === undefined ? {} : { subject: record.subject }),
    summary: messageSummaryOf(record.body),
    age: '0s',
    id: '',
  });
  // A direct-only caller hands in the pane and CLI its own pass saw for this seat: the send is
  // bound to them, never re-aimed at a pane the caller did not read. A seat the session no longer
  // lists at that pane, or whose file now names another CLI, is refused here — before any route
  // is attempted, so the refusal stages nothing.
  const bound = host.direct?.expect;
  if (bound !== undefined) {
    if (to.cli !== bound.cli) {
      return refuse(io, dir, who, `${to.seat}: its CLI is ${to.cli}, not the ${bound.cli} the pass saw; nothing was sent`, host, report);
    }
    const here = findAgent(host, to.session, to.seat);
    if (!here.ok) {
      return refuse(io, dir, who, `${to.seat}: ${here.reason}; nothing was sent`, host, report);
    }
    if (here.pane !== bound.pane) {
      return refuse(io, dir, who, `${to.seat}: its pane is now ${here.pane}, not the ${bound.pane} the pass saw; nothing was sent`, host, report);
    }
  }
  // A watch send is the watch principal's own: it is a direct send or it is nothing, and it is
  // bound to the direct context the caller's pass read. Without that context it is refused here,
  // before anything is staged — a watch principal is never walked through a route that types or
  // stores, and never trusts a target the pass did not bind. With it, the exact target evidence
  // is required unconditionally: the seat's registry record must be running and name this seat,
  // session, pane and CLI, and the state must record the same pane for it. Anything less is
  // refused before a route is attempted, so a stale, renamed or unrecorded target stages nothing.
  if (host.watch !== undefined) {
    if (host.direct === undefined || bound === undefined) {
      return refuse(io, dir, who, `${to.seat}: the watch's send carries no direct context to bind it, so nothing was sent`, host, report);
    }
    const evidence = exactWatchTarget(host, to, bound, dir);
    if (evidence !== null) return refuse(io, dir, who, evidence, host, report);
  }
  // The per-transport recheck every direct route reads: a watch principal's actual verifier
  // always runs, and a guard the caller hands in may only narrow what it allows. A reminder run's
  // daemon principal is composed the same way. It is composed once here, before the walk, so no
  // route can transport without it and no caller has to remember to pass one.
  const directGuard = composedGuard(host);
  if (repairedRecipient !== undefined && repairedObservation !== undefined) {
    const refusal = guardRefusal(directGuard);
    if (refusal !== null) return refuse(io, dir, who, refusal.why, host, report);
    clearModelDrift({ dir: to.dir, root: to.root, home: host.home, session: to.session, seat: to.seat, recipient: repairedRecipient, observation: repairedObservation, fence: driftFence });
  }
  if (recipientDrift !== undefined) {
    const refusal = guardRefusal(directGuard);
    if (refusal !== null) return refuse(io, dir, who, refusal.why, host, report);
    const lead = receiving.ok ? receiving.team.orchestrator || receiving.team.operator : '';
    const leadId = findRegisteredAgent(host.home, { team: teamIdOf(to.root), seat: lead })?.id ?? null;
    const notice = await reportModelDrift({
      dir: to.dir, root: to.root, session: to.session, seat: to.seat,
      drift: recipientDrift, lead, leadId, now: host.now(),
      send: async (notice) => {
        const outcome = writeRuntimeNotice({
          home: host.home, root: to.root, session: to.session, lead, leadId,
          id: notice.id, body: notice.body, at: notice.at,
        });
        return outcome.ok
          ? { ok: true, detail: 'lead notice kept in its inbox' }
          : { ok: false, detail: `lead notice not delivered: ${outcome.reason}`, retry: true };
      },
    });
    report.recipientDrift = `${modelDriftText(recipientDrift)}; ${notice}`;
  }

  // The delivery walk, in the owner's cascade over the legs the receiving seat's chain resolves
  // to: the channel classes, then typed, then the mailbox. A leg that takes
  // the send ends the walk; a leg that definitely cannot take it hands the send to the next
  // one and its reason joins `failures`, which every history line this walk writes carries.
  // The typed leg looks for a live agent before it types; one it cannot find is a leg that
  // definitely cannot take the send, so the walk moves on with the reason recorded. Once the
  // typed leg types, its own outcome is the send's. The drop leg
  // writes the typed leg's own file and stops there, with nothing typed. The native leg reaches
  // a Codex seat through its own runtime queue, with
  // nothing typed into a pane; a sender whose own file declares Claude Code gets the handoff
  // instead (unless `--wait` is set, since a handoff returns immediately to the caller before the
  // frame is sent). A human's walk is the drop leg alone; the legs this rule kept out are
  // recorded first, so the history line the drop leg writes (or the refusal) names what the pane
  // was spared.
  const failures: string[] = [];
  // The probe's own reason when the recorded socket is not listening. The drop ending prints
  // it on the blocked line and writes that line to the lead; a later leg that lands clears it.
  let endpointDown: string | undefined;
  // What this run's typed wake did, once the walk knows: the words a fallback prints must not
  // promise a wake that ran and did not deliver, nor leave out one the run never reached. Absent
  // until the typed leg is reached (or ruled out), which is the truth for a send that ended
  // before it.
  let wakeOutcome: WakeOutcome | undefined;
  // Fill in one planned leg's state. A leg is marked once: the first ending that reaches it is
  // the one the report keeps. A leg that is never marked stays `not-reached`.
  const markLeg = (leg: WalkLeg, state: LegState, reason?: string): void => {
    const entry = report.delivery?.find((one) => one.leg === leg && one.state === 'not-reached');
    if (entry === undefined) return;
    entry.state = state;
    if (reason !== undefined) entry.reason = reason;
  };
  // With `messaging.store: none`, every leg the order names that would leave a stored record or
  // a trigger behind is set aside here, with the reason the history line carries. A pointer leg
  // needs the copy to exist — the runtime queue and the headless resume hand the seat an id to
  // read — so under `none` it would point at a file nothing wrote; a wake leg wakes the seat to
  // read the copy; a trigger leg leaves one behind. None of them can carry the body itself.
  if (store === 'none') {
    for (const leg of declaredWalk) {
      if (BODY_CARRYING_LEGS.includes(leg)) continue;
      const why = noneSetAsideReason(leg);
      failures.push(`${leg}: ${why}`);
      markLeg(leg, 'skipped', why);
    }
  }
  if (!human) {
    for (const leg of typingSetAside) failures.push(`${leg}: ${NO_PANE_MESSAGING}`);
    // Named on the history line: the main orchestrator's last-resort pointer counts it as the push
    // that did not take the message (src/send/main-pane-fallback.ts).
    if (plan.channelFailed !== null) failures.push(`channel: ${plan.channelFailed}`);
    // A profile that declares a typed wake but whose order leaves the typed leg out: the wake
    // cannot run, and the words a fallback prints say that rather than implying one was tried.
    if (typedWake !== null && !walkingTyped) {
      wakeOutcome = { attempted: false, reason: 'the delivery order leaves the typed leg out' };
    }
  }
  if (human) {
    for (const leg of order) {
      const reason = humanSkipReason(leg);
      if (reason === null) continue;
      // The history line's failure list keeps its shipped three; the report names every leg the
      // ruling set aside, including a resume route the order may carry.
      if (leg === 'typed' || leg === 'native' || leg === 'socket') {
        failures.push(`${leg}: ${reason}`);
      }
      markLeg(leg, 'skipped', reason);
    }
  }
  // The signed record is staged once, before the first route this process attempts: every
  // attempt carries this same record and message id, and a route that fails leaves the durable
  // copy behind. The native handoff is not such an attempt — its record is minted under the
  // handoff's own id and staged by the handoff — so a walk that begins with it stages nothing
  // here. A write that refuses is not this run's refusal — each leg reports its own ending — it
  // only leaves the walk without an episode to record.
  let stagedWalk: StagedForWalk | null = null;
  let stagedTraced = false;
  let stagedRun: Promise<void> | null = null;
  let announced = false;
  // A leg records through this; until a record is staged it is a no-op, so a walk that never
  // began an episode records nothing, and a leg that began one records every attempt after it.
  let note: WalkNote = (_attempt) => { /* no episode yet */ };
  // Whether the walk's last route has already recorded its exhaustion, so the ending below
  // records one only when no leg's own ending did.
  let ended = false;
  // The direct-only hook fires once, when a route's ending closes the walk.
  let directEnded = false;
  const installNote = (begun: FallbackWalk | null): void => {
    // The episode (marker and attempt ledger) opens with the walk's first fact that is not a
    // first-leg delivery: a fresh record the channel, the native queue or the socket took at once
    // had no fallback to record. A record already there keeps its episode.
    let episode = false;
    note = (attempt) => {
      if (!attempt.liveRoutesRemain) ended = true;
      episode ||= !(attempt.outcome === 'delivered' && FIRST_LEGS.includes(attempt.route) && stagedWalk?.ok === true && stagedWalk.existing !== true);
      // The record is durable before the first note, so a busy episode's key never holds the
      // sender's line: the fact is written beside the record and the next drain pass records it.
      if (begun !== null && episode) {
        const noted = begun.noteSoon(attempt);
        if (!noted.ok) logLine(dir, 'send', who, `${to.seat}: the fallback attempt was not recorded (${noted.reason})`, host.now());
      }
      // One signed step per attempted leg (the staging's first), filed in the receiving team's
      // store beside the bus's own `message.arrived`, so `team trace <id>` prints the walk in
      // order. A first-leg delivery writes none: its history line is the one log line, and the
      // trace reads it from there. A step that cannot be written is a missing trace line, never
      // a failed send, and it is logged here where the send's own log folder is in hand.
      if (episode) {
        const fields = { store: { project: to.project, root: to.root, home: host.home }, id: msgId, session: to.session, from: who, to: to.seat, thread: record.thread };
        const traceLockWait = boundedNotice ? 0 : undefined;
        if (!stagedTraced && stagedWalk?.ok === true && stagedWalk.path !== null) {
          stagedStep({ ...fields, from: record.from, rule: record.rule, ts: record.at }, traceLockWait);
        }
        stagedTraced = true;
        const step = legStep({ ...fields, ts: attempt.at.toISOString() }, {
          route: attempt.route,
          outcome: attempt.outcome,
          ms: attempt.ms,
          ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
        }, traceLockWait);
        if (!step.ok) logLine(dir, 'send', who, `${to.seat}: the leg step ${attempt.route} was not written (${step.reason})`, host.now());
      }
      // A direct-only caller hears the walk's ending here: the attempt that took the send, or
      // the last route's failure. The record was staged before the first attempt, whatever it was.
      if (host.direct !== undefined && !directEnded && (attempt.outcome === 'delivered' || !attempt.liveRoutesRemain)) {
        directEnded = true;
        host.direct.ended({
          outcome: attempt.outcome,
          route: attempt.route,
          id: msgId,
          record: stagedWalk?.ok === true ? stagedWalk.path : null,
          ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
        });
      }
    };
  };
  const stageOnce = async (): Promise<void> => {
    // `messaging.store: none` keeps no record: the signed bytes are built here, for the leg that
    // carries them (the socket frame, a runtime queue, a headless resume), and never written, so
    // there is no fallback episode to file and no arrival to announce. The walk's own trace
    // steps still name the legs it took.
    if (store === 'none') {
      try {
        const signed = signRecord(record, host.home, { stamp: false });
        stagedWalk = { ok: true, path: null, record: recordTextOf(signed), signed };
      } catch {
        stagedWalk = { ok: false, reason: 'the record could not be signed' };
      }
      installNote(null);
      return;
    }
    // A serving channel from an install this build cannot vouch for keeps its old code in memory
    // and pushes every record it sees, whatever leg the sender chose. When this walk wakes the
    // seat itself, the held marker goes down first: it holds the push marker's name, so the stale
    // server skips the id when the record lands, and the seat is woken once.
    if (staleChannel !== null && wakesSeat(walk)) {
      recordChannelHeld(dropDir, {
        v: 1,
        kind: CHANNEL_HELD_RECEIPT,
        id: msgId,
        at: host.now().toISOString(),
        reason: "the sender's own walk wakes the seat; the serving channel runs another install",
      });
    }
    // A busy receiver queue can recover the canonical drop later. A notice cannot wait for
    // its optional index entry, even when it reached the store with time still on the clock.
    const queueLockWait = boundedNotice ? 0 : undefined;
    stagedWalk = await stageSendRecord(dropDir, record, host.home, host.now, to.project, undefined, queueLockWait);
    if (!stagedWalk.ok) {
      installNote(null);
      return;
    }
    // ADR `message-path`, D3: the seat's own answer is a read. A send from this seat to its
    // recipient settles the newest message that recipient delivered it before this send's own
    // instant — the seat's signed act, never the original sender's — and only the newest, so one
    // answer never swallows the older unread work. A sweep that cannot read or write is a missing
    // annotation, never a failed send.
    if (reportHolds && caller.kind === 'seat') {
      try {
        const answered = markAnsweredBySend({
          seat: caller.name,
          sender: to.seat,
          senderId: to.agentId,
          root,
          session: team.session,
          project: team.project,
          home: host.home,
          at: record.at,
          lead: team.orchestrator,
        });
        if (answered.kind === 'unavailable') {
          logLine(dir, 'send', who, `${caller.name}: the answered message could not be marked read (${answered.reason})`, host.now());
        }
      } catch {
        // The send's record is staged; the read receipt is an annotation beside it.
      }
    }
    const begun = beginFallbackWalk({
      caller,
      team,
      root,
      home: host.home,
      now: host.now,
      recipient: { team: to.project, seat: to.seat, toId: to.agentId, session: to.session, root: to.root },
      messageId: msgId,
      record: stagedWalk.record,
      ...(to.cross && receiving.ok ? { recipientTeam: receiving.team } : {}),
    });
    installNote(begun);
  };
  const ensureStaged = async (): Promise<void> => {
    if (stagedRun === null) stagedRun = stageOnce();
    await stagedRun;
  };
  // `parallel` starts the write here and lets the walk's first wake run beside it: the socket
  // leg dials without joining, and every leg that needs the copy joins through `ensureStaged`.
  // The send still ends only when both settled — the socket leg waits for the write before it
  // reports delivered, and a write that failed leaves the frame's wake `sent (unconfirmed)`.
  const startStaged = (): void => {
    if (stagedRun === null) stagedRun = stageOnce();
  };
  // Tells the bus the record has landed, once. A walk whose first attempted leg is the webhook
  // posts before this call, so the post's claim decides who posts and one arrival wakes the seat;
  // every other leg announces as soon as the record is staged, which is what the write always
  // did. A record that never staged is never announced, neither is one the folder already held,
  // and a `none` walk has no record for the bus to read.
  const announceStaged = async (): Promise<void> => {
    if (store === 'none' || announced || stagedWalk === null || !stagedWalk.ok || stagedWalk.existing === true) return;
    announced = true;
    await announceArrival(record, noticeTimeLeft(host));
  };
  const ensureEpisode = async (): Promise<void> => {
    await ensureStaged();
    await announceStaged();
  };
  // The staged copy is assigned inside `stageOnce`'s closure, so the walk reads it through
  // this call: the declared type, not the narrowing control flow takes at the declaration.
  const stagedRecordOf = (): StagedForWalk | null => stagedWalk;
  const stagedWrittenOf = (): RecordWritten | null => {
    const staged = stagedRecordOf();
    if (staged === null) return null;
    if (!staged.ok) return staged;
    if (staged.path === null) return { ok: false, reason: 'the record was not stored' };
    return staged;
  };
  // A direct-only send stages its record before its first attempt: no route the watch can take
  // asks anything of the receiver's pane, and the ending the caller reads names that record. An
  // order with no direct route left attempts nothing, so it stages nothing and reports no ending.
  if (host.direct !== undefined && walk.length > 0) await ensureEpisode();
  // A `parallel` walk starts its write before its first leg's own checks, so the write and the
  // wake overlap from the walk's first moment.
  if (host.direct === undefined && store === 'parallel' && walk.length > 0) startStaged();
  let socketNote: string | null = null;
  // The routes this walk has disproved, so the words a fallback prints follow the legs actually
  // taken: a socket the walk found unusable, a runtime queue its attempt never reached. Each
  // lowering keeps every route not yet disproved, and the class is re-read with only those.
  const walkLost: { socket?: boolean; endpoint?: boolean } = {};
  // The class in words, as the walk has disproved it so far and with the wake this run made: every
  // ending that appends the class reads the same sentence.
  const wordsNow = (wake: WakeOutcome | undefined): string =>
    classWords(classWithout(to, host.home, walkLost, declared), label, wake);
  const lowerDelivery = (): void => {
    report.deliveryClass = classWithout(to, host.home, walkLost, declared).cls;
    report.deliveryWords = wordsNow(wakeOutcome);
  };
  // The detector's refusal still keeps the message: the same drop the drop leg writes, and
  // no key is typed. The history line is the drop's own word, so a restart and the watch's
  // retry find the record. The console line is the detector's reason.
  const journalKept = (failed?: readonly string[]): void => {
    const ms = host.now().getTime() - startedAt;
    appendHistory(to.project, to.root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: to.seat,
      ...(to.sentAs === null ? {} : to.sentAs),
      ...historySender(report),
      body: record.body,
      id: record.id,
      thread: record.thread,
      outcome: 'queued, not woken',
      ms,
      via: 'drop',
      ...(failed !== undefined && failed.length > 0 ? { failed: [...failed] } : {}),
    });
  };
  const keepBlocked = async (): Promise<void> => {
    // messaging.store none keeps no copy. The refusal says so and writes nothing.
    if (store === 'none') return;
    if (boundedNotice) await ensureStaged();
    const stored = await storeDropRecord(
      to.dir,
      who,
      to.session,
      to.seat,
      dropDir,
      record,
      from,
      host,
      report,
      to.sentAs,
      human,
      startedAt,
      note,
      'the record is stored; the seat cannot take it',
      to.project,
      boundedNotice ? stagedWrittenOf() : undefined,
    );
    if (!stored.ok) return;
    stored.release();
    journalKept();
  };
  if (!human && store !== 'none' && launchHoldsMail(to.dir, to.session, to.seat, to.cli)) {
    // The seat's launch is running: nothing is sent to a CLI that is still starting. The drop is
    // kept, and the launch gives it to the new CLI as its first turn once it reads as ready.
    await keepBlocked();
    return heldForLaunch(io, dir, who, to.seat, host, report);
  }
  if (!human) {
    const blocked = workBlock(
      host, to.dir, to.session, to.seat, to.cli, quotaVendor,
      preflightLive.ok ? { raw: preflightScreen ?? null, at: preflightAt } : undefined,
      quotaSeat(to.root, to.session, declared),
    );
    if (blocked !== null) {
      await keepBlocked();
      return notDelivered(io, dir, who, to.seat, blocked.reason, host, report, store === 'none', blocked.detail);
    }
  }
  for (const [at, leg] of walk.entries()) {
    // A reminder send stands on the daemon principal its internal entry established, and that
    // identity is rechecked before every leg, whatever the leg can do: a daemon that stopped, a
    // state record that now names another process, or a heartbeat that stopped answering ends the
    // walk here with nothing further staged, typed or dialled. An answer that throws is a refusal,
    // never consent. Every other run reads no daemon guard at all.
    // The remote main orchestrator's admission is asked again the same way.
    const daemonIdentity = host.daemon === undefined && host.remoteMain === undefined ? null : guardRefusal(directGuard);
    if (daemonIdentity !== null) {
      failures.push(`${leg}: refused: ${daemonIdentity.why}`);
      markLeg(leg, 'refused', daemonIdentity.why);
      note(walkAttempt(leg, 'refused', false, host.now(), startedAt, { reason: daemonIdentity.why }));
      return refuse(io, dir, who, `${to.seat}: the daemon's identity no longer stands (${daemonIdentity.why}); nothing further was sent`, host, report);
    }
    if (leg !== 'drop' && noticeTimeLeft(host) <= 0) {
      const why = 'the notice delivery deadline passed';
      failures.push(`${leg}: ${why}`);
      markLeg(leg, 'skipped', why);
      note(walkAttempt(leg, 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
      continue;
    }
    if (leg === 'channel') {
      // The seat's own inbox server pushes the record into its CLI. The record is written to
      // the seat's inbox first, so the push and every later reader carry the same signed copy;
      // the marker beside it (`leg: channel`) is what the watch reads when no receipt follows.
      // Once the server's marker says the notification was written, the walk ends here: an
      // unconfirmed push is never an immediate fallback, it waits the watch's confirmation
      // window. A marker that never appears inside our own short grace means nothing was
      // delivered on this leg, so the walk moves on to the next one.
      markLeg('channel', 'attempted');
      await ensureEpisode();
      const staged = await stageChannelRecord(dir, to.session, to.seat, dropDir, record, from, host, report, to.sentAs, to.project, stagedWrittenOf());
      const grace = host.channelGraceMs ?? CHANNEL_PUSH_GRACE_MS;
      let miss = staged ?? (await awaitChannelPush(dropDir, msgId, grace, host) ? null : `no push receipt within ${String(grace)} ms`);
      if (miss !== null && staged === null) {
        // A completed notification is the delivery. The claim shares the commit lock with the
        // server's write. A hold that could not be written is not a hold: no later leg starts.
        const claim = reserveChannelFallback(dropDir, {
          v: 1,
          kind: CHANNEL_HELD_RECEIPT,
          id: msgId,
          at: host.now().toISOString(),
          reason: miss,
        });
        if (claim === 'notified') miss = null;
        else if (claim === 'unguarded' || claim === 'uncertain') {
          clearPending(dropDir, msgId);
          const why = claim === 'uncertain'
            ? `${miss}; the notification was started and its completion was not recorded, so no later leg was started`
            : `${miss}; the push name could not be reserved, so no later leg was started`;
          failures.push(`channel: ${why}`);
          setLegState(report, 'channel', 'skipped', why);
          note(walkAttempt('channel', 'unreachable', false, host.now(), startedAt, { reason: why }));
          // The record is already in the drop and no later leg starts. That is the reply walk's
          // ending for this same claim: the drop holds it, and the history names the drop.
          const ms = host.now().getTime() - startedAt;
          const notWoken = dropNotWoken(report);
          const entry = { ts: host.now().toISOString(), from, to: to.seat, ...(to.sentAs === null ? {} : to.sentAs), body, id: msgId, thread: record.thread };
          appendHistory(to.project, to.root, host.home, {
            ...entry,
            ...historySender(report),
            outcome: notWoken ? 'queued, not woken' : 'sent (unconfirmed)',
            ms,
            via: 'drop',
            failed: [...failures],
          });
          // A stamped record's wait still ends on its settlement (the Claude adapter §3): the
          // durable copy is the recipient's, and no second leg starts.
          if (wait && isStampedPayload(record)) {
            return finishThreadWait(io, dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'drop', timeoutS, host, report, startedAt, failures, to.sentAs, why, callerRoot);
          }
          return sentUnconfirmed(io, label, report, ms, 'drop');
        }
      }
      if (miss !== null) {
        // The record was written but nothing pushed it: the channel took nothing, so its marker
        // is cleared and no later pass may redeliver a send its own run is still walking.
        clearPending(dropDir, msgId);
        failures.push(`channel: ${miss}`);
        setLegState(report, 'channel', 'skipped', miss);
        note(walkAttempt('channel', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: miss }));
        continue;
      }
      note(walkAttempt('channel', 'delivered', false, host.now(), startedAt, { reason: 'pushed on its development channel' }));
      const ms = host.now().getTime() - startedAt;
      const failed = failures.length > 0 ? { failed: [...failures] } : {};
      const entry = { ts: host.now().toISOString(), from, to: to.seat, ...(to.sentAs === null ? {} : to.sentAs), body, id: msgId, thread: record.thread };
      appendHistory(to.project, to.root, host.home, { ...entry, ...historySender(report), outcome: 'sent (channel)', ms, via: 'channel', rule: record.rule, ...failed });
      if (wait) {
        return finishThreadWait(io, dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'channel', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
      }
      return sentChannel(io, to.seat, report, ms);
    }
    if (leg === 'webhook') {
      // The sender-posted webhook is the cascade's second class (ADR D1): every channel-class
      // leg the order names has been walked and none took the send, so this process posts the
      // arrival itself, once, before any typed wake. A 2xx takes the send and ends the walk; a
      // request that provably never left hands the send to the leg behind it; a request whose
      // fate is unknown ends the walk too, because the routine is never asked twice. A record
      // this leg staged itself is posted before the bus is told of it, so the claim decides who
      // posts and one arrival wakes the seat once.
      const hook = declared?.webhook;
      const routeRefusal = hook === undefined ? 'the receiving seat declares no webhook row' : webhookRefusal(hook, declared?.cli);
      if (hook === undefined || routeRefusal !== null) {
        const why = routeRefusal ?? 'the receiving seat declares no webhook row';
        failures.push(`webhook: ${why}`);
        markLeg('webhook', 'skipped', why);
        note(walkAttempt('webhook', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      await ensureStaged();
      const stagedHook = stagedRecordOf();
      if (stagedHook === null || !stagedHook.ok) {
        const why = stagedHook === null ? 'the record could not be written' : stagedHook.reason;
        failures.push(`webhook: ${why}`);
        markLeg('webhook', 'skipped', why);
        note(walkAttempt('webhook', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      if (stagedHook.existing === true) {
        // A duplicate id's arrival was decided when the record first landed; this run posts
        // nothing under a name another send holds.
        const why = 'the record was already there; its arrival was not posted again';
        failures.push(`webhook: ${why}`);
        markLeg('webhook', 'skipped', why);
        note(walkAttempt('webhook', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      markLeg('webhook', 'attempted');
      const posted = await postSeatWebhook(to.seat, hook, record, stagedHook.signed, dropDir, host.home, host.now, receiving.ok ? receiving.team : null, to.project, body);
      if (posted.kind !== 'none') {
        // The walk's own post is one signed event beside the bus's arrival; a `none` is another
        // poster's claim, whose post the bus records as its own step. A step that cannot be
        // written is a missing trace line, never a failed send.
        const step = webhookStep(
          {
            store: { project: to.project, root: to.root, home: host.home },
            id: msgId,
            session: to.session,
            from: who,
            to: to.seat,
            thread: record.thread,
            ts: host.now().toISOString(),
          },
          posted.kind === 'posted' ? { kind: 'posted', ms: posted.ms } : { kind: posted.kind, reason: posted.reason },
        );
        if (!step.ok) logLine(dir, 'send', who, `${to.seat}: the webhook step was not written (${step.reason})`, host.now());
      }
      const hookMs = host.now().getTime() - startedAt;
      const hookEntry = { ts: host.now().toISOString(), from, to: to.seat, ...(to.sentAs === null ? {} : to.sentAs), body, id: msgId, thread: record.thread };
      const hookFailures = (): { failed?: string[] } => (failures.length > 0 ? { failed: [...failures] } : {});
      if (posted.kind === 'posted') {
        // The routine answered 2xx: this leg takes the send. The bus learns of the record only
        // now, so the `posted` mark this run just wrote is the one the bus skips.
        report.sent = msgId;
        await announceStaged();
        note(walkAttempt('webhook', 'delivered', false, host.now(), startedAt, { reason: `posted in ${String(posted.ms)} ms` }));
        appendHistory(to.project, to.root, host.home, { ...hookEntry, ...historySender(report), outcome: 'delivered', ms: hookMs, via: 'webhook', ...hookFailures() });
        if (wait) {
          return finishThreadWait(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'webhook', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
        }
        return deliveredWebhook(io, to.seat, report, posted.ms);
      }
      await announceStaged();
      if (posted.kind === 'unknown') {
        // The body may have reached the routine and the answer was not read: the claim stays in
        // `sent`, so no one posts the record again. The walk ends here — a second body for the
        // same message is worse than a late one — and the line says the fate is unknown.
        report.sent = msgId;
        report.webhookPost = posted;
        // The class's own words are never appended to a post whose fate is unknown: `woken
        // through its event adapter` would be a wake this run cannot prove. The unknown clause
        // beside the ending is the whole truth.
        report.deliveryWords = undefined;
        note(walkAttempt('webhook', 'unreachable', false, host.now(), startedAt, { reason: posted.reason }));
        logLine(dir, 'send', who, `${to.seat}: the webhook post may have been taken; no answer was read (${posted.reason})`, host.now());
        appendHistory(to.project, to.root, host.home, { ...hookEntry, ...historySender(report), outcome: 'sent (unconfirmed)', ms: hookMs, via: 'webhook', ...hookFailures() });
        noteLateWebhook(
          posted,
          {
            store: { project: to.project, root: to.root, home: host.home },
            id: msgId,
            session: to.session,
            from: who,
            to: to.seat,
            thread: record.thread,
            ts: host.now().toISOString(),
          },
          (ms) => {
            appendHistory(to.project, to.root, host.home, {
              ...hookEntry,
              ...historySender(report),
              ts: host.now().toISOString(),
              outcome: 'delivered (late)',
              ms,
              via: 'webhook',
              ...hookFailures(),
            });
          },
        );
        return sentUnconfirmed(io, to.seat, report, hookMs, 'webhook');
      }
      if (posted.kind === 'none') {
        if (posted.why === 'claim-held' || posted.why === 'already-posted') {
          // Another poster holds the record's claim: the bus took the arrival first and is
          // posting it now (or has finished). The webhook leg is taken either way — a typed
          // wake now would be the second one — so the walk ends with what the claim proves.
          report.sent = msgId;
          const postedAlready = posted.why === 'already-posted';
          const why = postedAlready
            ? 'the arrival was already posted; another poster got there first'
            : 'the bus holds the claim and is posting it';
          note(walkAttempt('webhook', postedAlready ? 'delivered' : 'unreachable', false, host.now(), startedAt, { reason: why }));
          logLine(dir, 'send', who, `${to.seat}: webhook ${postedAlready ? 'already posted' : 'being posted by the bus'} (drop ${String(body.length)} characters)`, host.now());
          appendHistory(to.project, to.root, host.home, { ...hookEntry, ...historySender(report), outcome: postedAlready ? 'delivered' : 'sent (unconfirmed)', ms: hookMs, via: 'webhook', ...hookFailures() });
          if (postedAlready) {
            if (wait) {
              return finishThreadWait(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'webhook', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
            }
            return deliveredWebhook(io, to.seat, report, hookMs);
          }
          return sentUnconfirmed(io, to.seat, report, hookMs, 'webhook', 'the bus is posting it');
        }
      }
      // A row that provably could not deliver, or a post that did nothing without a reason to
      // stop: the leg did not take the send, and the walk moves to the leg behind it with the
      // reason recorded. A `failed` post released the claim, so the bus and the seat's pull keep
      // the fallback they always had.
      const why = posted.kind === 'failed'
        ? posted.reason
        : posted.kind === 'none' && posted.why === 'no-route'
          ? 'the adapter row names no usable route'
          : 'the post failed unexpectedly';
      if (posted.kind === 'failed') report.webhookPost = posted;
      failures.push(`webhook: ${why}`);
      markLeg('webhook', 'attempted', why);
      note(walkAttempt('webhook', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
      continue;
    }
    if (leg === 'socket') {
      // The socket leg dials only a receiving Claude session whose launch declares
      // `crossSessionInbound: "accept"`. Another CLI has no cross-session socket, and a receiver
      // whose launch declares hold, refuse or nothing, one whose team file writes no word and
      // whose launch this build did not attest, and a session started before its launcher's
      // declaration took effect, are skipped before a connection is made: a frame their box would
      // hold is worse than a slower leg. A seat whose box held a frame keeps the socket out until
      // its declaration is re-confirmed. The signed record is written first, so the
      // receiver's folder holds the durable copy whatever the frame does; a write on the socket
      // is transport, never a read.
      if (to.cli !== 'claude-code') {
        failures.push(`socket: ${to.cli} sessions have no cross-session socket`);
        markLeg('socket', 'skipped', `${to.cli} sessions have no cross-session socket`);
        note(walkAttempt('socket', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: `${to.cli} sessions have no cross-session socket` }));
        continue;
      }
      // The Claude adapter §1: no new delivery dials a socket on an E7b-active root, read from the
      // receiving root's floor state at this delivery. A dark root keeps the leg as before.
      if (socketSuppressed(to.root, host.home)) {
        failures.push(`socket: ${SOCKET_OFF_ON_ACTIVE}`);
        markLeg('socket', 'skipped', SOCKET_OFF_ON_ACTIVE);
        note(walkAttempt('socket', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: SOCKET_OFF_ON_ACTIVE }));
        continue;
      }
      if (!SOCKET_SEND) {
        failures.push('socket: this build does not carry the cross-session socket');
        markLeg('socket', 'skipped', 'this build does not carry the cross-session socket');
        note(walkAttempt('socket', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: 'this build does not carry the cross-session socket' }));
        continue;
      }
      if (!socketEligible(socketWord, inbound)) {
        const why = preciseSocketSkipReason(socketWord, inbound);
        failures.push(`socket: ${why}`);
        markLeg('socket', 'skipped', why);
        note(walkAttempt('socket', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      // A frame the box held once is not dialed again until the declaration is re-confirmed: the
      // hold was the receiver's answer, and a retry on the same word would hold a second frame.
      if (heldStanding !== null) {
        failures.push(`socket: ${heldStanding}`);
        markLeg('socket', 'skipped', heldStanding);
        note(walkAttempt('socket', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: heldStanding }));
        continue;
      }
      // The dial is the route attempt: the signed record is staged before the frame reaches the
      // transport, so a connection that refuses or half-takes the frame still leaves a copy.
      // Under `parallel` the write is already running beside this dial and the leg joins it only
      // once the frame was taken, so the wake and the write overlap instead of queueing.
      if (store === 'parallel') startStaged();
      else await ensureEpisode();
      const settleStaged = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
        await ensureStaged();
        const staged = stagedRecordOf();
        if (staged === null) return { ok: false, reason: 'the record was not staged' };
        return staged.ok ? { ok: true } : { ok: false, reason: staged.reason };
      };
      // A direct-only caller's authority is rechecked after preparation and immediately before
      // the dial: an epoch replaced while the record was staged ends the walk here, and no other
      // route is attempted in a walk the caller no longer stands behind. The composed guard is
      // the watch principal's own verifier first and any narrowing guard its caller handed in.
      const socketGuard = guardRefusal(directGuard);
      if (socketGuard !== null) {
        failures.push(`socket: refused: ${socketGuard.why}`);
        markLeg('socket', 'refused', socketGuard.why);
        note(walkAttempt('socket', 'refused', false, host.now(), startedAt, { reason: socketGuard.why }));
        break;
      }
      // The accepted frame opens with the sender's identity line, read from the record alone
      // (src/comms/identity.ts). The message-display line is the typed wake's, where the seat
      // reads it in its own composer; an agent handling a socket frame has the whole signed record.
      const socketStore = store === 'parallel'
        ? { mode: 'parallel' as const, settle: settleStaged }
        : store === 'none'
          ? { mode: 'none' as const }
          : { mode: 'first' as const, staged: stagedRecordOf() };
      const attempt = await deliverSocketFrame(dir, who, from, to, record, failures, host, report, startedAt, wait, inbound, human, true, socketStore);
      if (attempt.kind === 'delivered') {
        markLeg('socket', 'attempted');
        note(walkAttempt('socket', 'delivered', false, host.now(), startedAt));
        // A `parallel` frame taken while its write was still running: the arrival is announced
        // here, once the write has settled, so the bus learns of a record that is really there.
        if (store === 'parallel') await ensureEpisode();
        if (wait) {
          return finishThreadWait(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'socket', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
        }
        return delivered(io, to.seat, report, 'socket');
      }
      // The frame was taken but the walk's own write did not land: the seat was woken with no copy
      // in its folder, so the send is unconfirmed — `sent (unconfirmed)`, never `delivered`. The
      // recorded attempt says which half settled rather than repeating the word the ending
      // refused: nothing is retried, since the frame already reached the receiver.
      if (attempt.kind === 'delivered-unrecorded') {
        markLeg('socket', 'attempted', attempt.reason);
        note(walkAttempt('socket', 'unreachable', false, host.now(), startedAt, { reason: `the frame was taken, but the record was not written (${attempt.reason})` }));
        return sentUnconfirmed(io, to.seat, report, host.now().getTime() - startedAt, 'socket', 'the frame was taken, but the record was not written');
      }
      failures.push(`socket: ${attempt.reason}`);
      // The walk proved the receiving session has no dialable socket now — none for its pane, a
      // recorded one gone, or a session started before its declaration. The class cached before
      // the walk follows that evidence, so a fallback that ends in the bus inbox never claims a
      // wake the fallback itself just disproved.
      if (attempt.socketUnusable === true) {
        walkLost.socket = true;
        lowerDelivery();
      }
      markLeg('socket', 'attempted', attempt.reason);
      note(walkAttempt('socket', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: attempt.reason }));
      socketNote = `typed, socket ${attempt.reason}`;
      // The fallback's own line, only where the typed leg is still ahead to take the send.
      if (walk.slice(at + 1).includes('typed')) {
        logLine(dir, 'send', who, `${to.seat}: the socket was not taken (${attempt.reason}); falling back to the typed trigger`, host.now());
      }
      continue;
    }
    if (leg === 'native') {
      // A Codex seat's native route is its own runtime's queue: one pointer line, built from the
      // signed record's sender, handed to the app-server thread the seat's own record binds. The
      // route is the receiving seat's: its `codex-daemon` policy, its bound session and the
      // `native` budget its signed chain sets decide whether the attempt stands. Nothing is typed
      // into a pane, and a queue acceptance is transport only — the signed read receipt the seat's
      // own `inbox_read` writes is still the one proof of a read.
      if (to.cli === 'codex') {
        // A managed app-server outlives its CLI, and its queue still accepts a turn with nobody
        // attached: that is not a seat woken. Only a pane read as back at its shell passes the
        // route over; a pane that cannot be read says nothing, and the route is tried. A seat
        // whose CLI has exited is no longer listed, so its recorded pane is the one read.
        const codexPane = findAgent(host, to.session, to.seat);
        const shellPane = codexPane.ok ? codexPane.pane : unlistedSeatPane(host, to.dir, to.session, to.seat);
        if (shellPane !== undefined && isBareShellPane(to.dir, to.session, to.seat, host.processInfo(to.session, shellPane))) {
          const why = 'the seat is back at its shell, so its runtime queue has no CLI attached';
          await ensureEpisode();
          failures.push(`native: ${why}`);
          markLeg('native', 'skipped', why);
          note(walkAttempt('native', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
          walkLost.endpoint = true;
          lowerDelivery();
          continue;
        }
        // The route's clock starts here, before this process prepares anything for it: the
        // policy read, the staged copy and the bounded readiness probe all spend the signed
        // attempt budget rather than getting a fresh one.
        const routeStartedAt = host.now().getTime();
        // The signed copy is on disk before the attempt, under the same message id every other
        // route carries; a copy that cannot be written leaves the route with nothing to hand to
        // the runtime, so it is passed over.
        await ensureEpisode();
        // The control-flow view of `stagedWalk` is the value before the closure ran, so the
        // staged copy is read through its declared type here.
        const staged = stagedRecordOf();
        if (staged === null || !staged.ok) {
          const why = staged === null ? 'the record could not be written' : staged.reason;
          failures.push(`native: ${why}`);
          markLeg('native', 'skipped', why);
          note(walkAttempt('native', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
          continue;
        }
        // The receiving seat's signed chain sets the attempt budget. A chain that does not read
        // refuses the route rather than falling back to a release default no level chose.
        const policyTeam = receiving.ok ? receiving.team : null;
        const deliveryTimeout = policyTeam === null
          ? { ok: false as const, why: 'the receiving team file could not be read; the native attempt budget is undecided' }
          : deliveryTimeoutInForce({
              home: host.home,
              entity: policyTeam.entity ?? '',
              projectId: projectIdOfTeam(host.home, policyTeam, to.root) ?? '',
              root: to.root,
              team: policyTeam,
              seat: to.seat,
              now: host.now(),
            });
        // rfc-event-comms §3 (E6): one hand-over decision for the exact payload the queue gets.
        const nativeBody = legBody(record, host.home, 'native', dropDir);
        const attempt = await deliverCodexNativeRoute(
          {
            route: 'native',
            runtime: 'codex',
            copy: { dir: dropDir, name: msgId },
            root: to.root,
            home: host.home,
            session: to.session,
            seat: to.seat,
            sender: { seat: from, team: teamIdOf(root) },
          },
          { id: msgId, record: staged.record, sentAt: record.at, pointer: legText(nativeBody, record) },
          {
            now: host.now,
            startedAt,
            routeStartedAt,
            deliveryTimeout,
            liveRoutesRemain: liveRoutesAfter(walk, at, to.cli),
            skipStage: true,
            // Readiness is always read live: a queue that would hold the pointer is a route that
            // did not take the send, never a hopeful enqueue.
            liveProbe: true,
          },
        );
        note(attempt.walkAttempt);
        markLeg('native', 'attempted', attempt.outcome === 'enqueue' ? undefined : attempt.reason);
        // E3: a route that did not report `enqueue` may still have handed the body to the runtime.
        if (attempt.outcome !== 'enqueue') settleLegBody(nativeBody, 'unknown'); // no adapter proves a refusal before hand-over: exposed-unconfirmed
        if (attempt.outcome === 'enqueue') {
          settleLegBody(nativeBody, 'yes', { dropDir, id: msgId, root: to.root, session: to.session, seat: to.seat, home: host.home, wake: nativeBody.text ?? undefined, via: 'native' });
          clearEndpointBlocked(to.root, to.session, to.seat);
          report.sent = msgId;
          // The leg that took the message decides the words. The queue accepted the pointer, so
          // the seat is woken through its runtime queue whatever the class read said before the
          // walk and whatever routes stand beside it — a bound endpoint or a webhook row. The
          // adapter's bus clause belongs only to an ending where the adapter is the route left.
          report.deliveryClass = 'between-turns';
          report.deliveryWords = deliveryWords('between-turns', to.seat);
          const failed = failures.length > 0 ? { failed: [...failures] } : {};
          const entry = { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, body, id: msgId, thread: record.thread };
          if (wait) {
            return finishThreadWait(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'native', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
          }
          // The queue took the pointer: that ends the send, as a channel push does. A read is only
          // the seat's own signed receipt, which a model writes seconds later; the watch settles it.
          const ms = host.now().getTime() - startedAt;
          markPending(dropDir, { ...entry, leg: 'native' });
          appendHistory(to.project, to.root, host.home, { ...entry, ...historySender(report), outcome: 'sent (unconfirmed)', ms, via: 'native', rule: record.rule, ...failed });
          return sentUnconfirmed(io, to.seat, report, ms, 'native');
        }
        // A held thread, an unreachable or refused queue, or an unreadable policy: the route did
        // not take the send, and the walk moves to the leg behind it. The class cached before
        // the walk follows that evidence, so a fallback that ends in the bus inbox never claims
        // the runtime queue this attempt just failed to reach.
        failures.push(`native: ${attempt.reason}`);
        walkLost.endpoint = true;
        if (attempt.reason.includes('not listening')) endpointDown = attempt.reason;
        lowerDelivery();
        continue;
      }
      // Any other CLI has no native route this build can walk: the leg is skipped without a
      // failure, since no send of this seat's could ever leave by it.
      if (to.cli !== 'claude-code') {
        markLeg('native', 'skipped', `${to.cli} sessions have no native route this build can walk`);
        continue;
      }
      // The native leg is the sender's own call, never this build's frame: a sender whose own
      // file declares Claude Code makes the handoff — the pending record, the exact target and
      // body, and the sender's own SendMessage — and the sender records it with `--confirm`. Any
      // other sender gets the skip. A handoff that cannot name a live address hands the send to
      // the leg after this one. A `--wait` run needs the message delivered in this call before
      // it waits on the thread, so it skips the handoff and continues the walk.
      if (callerNative && !wait) {
        const fallback = fallbackAfterNative(walk, at);
        const off = await handOff(team.project, root, from, to, record, admission, fallback, dropDir, host, report);
        if (off.kind === 'refused') {
          await ensureEpisode();
          markLeg('native', 'refused', off.why);
          note(walkAttempt('native', 'refused', false, host.now(), startedAt, { reason: off.why }));
          return refuse(io, dir, who, off.why, host, report);
        }
        // A handoff is the sender's own pending call, not a transport this walk made: nothing is
        // noted, so the episode never counts a delivery the sender has yet to make (or fail).
        if (off.kind === 'handed') {
          markLeg('native', 'attempted');
          return handed(io, to.dir, who, to.seat, off.record, host, report);
        }
        failures.push(`native: ${off.reason}`);
        markLeg('native', 'attempted', off.reason);
        await ensureEpisode();
        note(walkAttempt('native', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: off.reason }));
        continue;
      }
      failures.push(`native: ${NATIVE_LEG_UNAVAILABLE}`);
      markLeg('native', 'skipped', NATIVE_LEG_UNAVAILABLE);
      await ensureEpisode();
      note(walkAttempt('native', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: NATIVE_LEG_UNAVAILABLE }));
      continue;
    }
    if (leg === 'headless-resume') {
      // The seat's own CLI resumed headlessly for one turn: no TUI pane, so no keystroke.
      // Supported for Gemini (`gemini`) and Cursor (`cursor-agent`) seats with a bound
      // `recordedSeatSession`; any other CLI has no headless runtime in this build, so the
      // declared leg is recorded as unavailable and the walk moves on.
      //
      // A direct-only caller's authority is rechecked before this leg's own route as well, even
      // when the receiver's CLI carries no resume runtime: a refusal here ends the walk rather than
      // recording an unavailable leg, and the functional resume sits behind the same recheck, never
      // after it. A refusal never reaches the walk's next route. The composed guard is the watch
      // principal's own verifier first and any narrowing guard its caller handed in.
      const resumeGuard = guardRefusal(directGuard);
      if (resumeGuard !== null) {
        failures.push(`headless-resume: refused: ${resumeGuard.why}`);
        markLeg('headless-resume', 'refused', resumeGuard.why);
        note(walkAttempt('headless-resume', 'refused', false, host.now(), startedAt, { reason: resumeGuard.why }));
        break;
      }
      if (!isHeadlessResumeCli(to.cli)) {
        failures.push(`headless-resume: ${HEADLESS_RESUME_UNAVAILABLE_REASON}`);
        markLeg('headless-resume', 'skipped', HEADLESS_RESUME_UNAVAILABLE_REASON);
        note(walkAttempt('headless-resume', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: HEADLESS_RESUME_UNAVAILABLE_REASON }));
        continue;
      }
      const routeStartedAt = host.now().getTime();
      await ensureEpisode();
      const staged = stagedRecordOf();
      if (staged === null || !staged.ok) {
        const why = staged === null ? 'the record could not be written' : staged.reason;
        failures.push(`headless-resume: ${why}`);
        markLeg('headless-resume', 'skipped', why);
        note(walkAttempt('headless-resume', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      const policyTeam = receiving.ok ? receiving.team : null;
      const deliveryTimeout = policyTeam === null
        ? { ok: false as const, why: 'the receiving team file could not be read; the headless-resume attempt budget is undecided' }
        : deliveryTimeoutInForce({
            home: host.home,
            entity: policyTeam.entity ?? '',
            projectId: projectIdOfTeam(host.home, policyTeam, to.root) ?? '',
            root: to.root,
            team: policyTeam,
            seat: to.seat,
            now: host.now(),
          });
      const seatCwd = declared?.cwd === undefined ? to.root : resolve(to.root, declared.cwd);
      // rfc-event-comms §3 (E6): one hand-over decision for the exact payload the queue gets.
      const nativeBody = legBody(record, host.home, 'native', dropDir);
      const attempt = await deliverHeadlessResumeRoute(
        {
          route: 'headless-resume',
          cli: to.cli,
          copy: { dir: dropDir, name: msgId },
          root: to.root,
          home: host.home,
          session: to.session,
          seat: to.seat,
          sender: { seat: from, team: teamIdOf(root) },
          cwd: seatCwd,
        },
        { id: msgId, record: staged.record, pointer: legText(nativeBody, record) },
        {
          now: host.now,
          startedAt,
          routeStartedAt,
          deliveryTimeout,
          liveRoutesRemain: liveRoutesAfter(walk, at, to.cli),
          skipStage: true,
          ...(host.headlessResumeSpawn === undefined ? {} : { spawn: host.headlessResumeSpawn }),
        },
      );
      markLeg('headless-resume', 'attempted', attempt.outcome === 'enqueue' ? undefined : attempt.reason);
      note(attempt.walkAttempt);
      // E3: a route that did not report `enqueue` may still have handed the body to the runtime.
      if (attempt.outcome !== 'enqueue') settleLegBody(nativeBody, 'unknown'); // no adapter proves a refusal before hand-over: exposed-unconfirmed
      if (attempt.outcome === 'enqueue') {
        settleLegBody(nativeBody, 'yes', { dropDir, id: msgId, root: to.root, session: to.session, seat: to.seat, home: host.home, wake: nativeBody.text ?? undefined, via: 'headless-resume' });
        report.sent = msgId;
        const failed = failures.length > 0 ? { failed: [...failures] } : {};
        const entry = { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, body, id: msgId, thread: record.thread };
        if (wait) {
          return finishThreadWait(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'headless-resume', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
        }
        const ms = host.now().getTime() - startedAt;
        appendHistory(to.project, to.root, host.home, { ...entry, ...historySender(report), outcome: 'sent (unconfirmed)', ms, via: 'headless-resume', ...failed });
        return sentUnconfirmed(io, to.seat, report, ms, 'headless-resume');
      }
      failures.push(`headless-resume: ${attempt.reason}`);
      continue;
    }
    if (leg === 'session') {
      // The receiving CLI's own call creates a remote session from the brief: the whole body —
      // the rules, the sender header and the message — goes as ONE argument, never through a
      // shell string, and the CLI runs in the seat's own folder. Delivered is the session line
      // the CLI prints with an id; every other ending is a route that did not take the send, and
      // the walk moves to the leg behind it with the reason recorded.
      if (sessionCli === null) {
        const why = `${to.cli} has no session-creating command in this build`;
        failures.push(`session: ${why}`);
        markLeg('session', 'skipped', why);
        note(walkAttempt('session', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      const seatCwd = declared?.cwd === undefined ? to.root : resolve(to.root, declared.cwd);
      const repo = originRepoOf(seatCwd);
      // A public-only body leaves this machine for a service it does not run, so it is read
      // against the machine's private lists before any session call. A hit, or a list that is
      // configured and cannot be read, is a route that did not take the send: the reason names
      // the rule by source, class and ordinal and never the text, and the walk falls through to
      // the leg behind it — the message still lands locally.
      if (publicOnly) {
        const scan = scanPublicBody(body, host.privateLists);
        if (!scan.ok) {
          const why = `${scan.why}; no session was created`;
          failures.push(`session: ${why}`);
          markLeg('session', 'skipped', why);
          note(walkAttempt('session', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
          continue;
        }
        // The repository travels with the body: the CLI clones `owner/repo` from the forge, so a
        // private one would hand the service the code the brief is about. Only a repository the
        // forge answers as public takes the call; a folder that names none has no target the
        // walk can prove, and a read that cannot be made proves nothing — all three refuse the
        // leg and fall through, so the message still lands locally.
        const read = host.repoVisibility ?? realRepoRead;
        const visibility = repo === null ? 'unread' : await read(repo);
        if (visibility !== 'public') {
          const why = repo === null
            ? "the seat's folder names no repository, so the session's target cannot be proved public; no session was created"
            : visibility === 'not-public'
              ? `the target repository ${repo} is not public; no session was created`
              : `the target repository ${repo} could not be read for visibility; no session was created`;
          failures.push(`session: ${why}`);
          markLeg('session', 'skipped', why);
          note(walkAttempt('session', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
          continue;
        }
      }
      // The signed record is staged before the call: a session the CLI created and then failed to
      // report still leaves the seat a durable copy of what it was asked to do.
      await ensureEpisode();
      const attempt = await createSession({
        spec: sessionCli,
        cwd: seatCwd,
        repo,
        body,
      });
      markLeg('session', 'attempted', attempt.outcome === 'created' ? undefined : attempt.reason);
      if (attempt.outcome === 'created') {
        report.sent = msgId;
        const ms = host.now().getTime() - startedAt;
        // `parallel` ends the send only when both settled: a session the CLI created while the
        // walk's own write failed is `sent (unconfirmed)`, never `delivered` — the same rule the
        // socket leg keeps when a taken frame's copy cannot be written. The call is not undone:
        // the body reached the remote agent either way, and only the stored copy is missing.
        const staged = stagedRecordOf();
        if (store === 'parallel' && (staged === null || !staged.ok)) {
          const why = staged === null ? 'the record was not staged' : staged.reason;
          note(walkAttempt('session', 'unreachable', false, host.now(), startedAt, { reason: `the session was created, but the record was not written (${why})` }));
          const failed = failures.length > 0 ? { failed: [...failures] } : {};
          const entry = { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, body, id: msgId, thread: record.thread };
          logLine(dir, 'send', who, `${to.seat}: the session was created, but the record was not written (session ${attempt.session}) (drop ${String(body.length)} characters)`, host.now());
          appendHistory(to.project, to.root, host.home, { ...entry, ...historySender(report), outcome: 'sent (unconfirmed)', ms, via: 'session', session: attempt.session, ...failed });
          return sentUnconfirmed(io, to.seat, report, ms, 'session', 'the session was created, but the record was not written');
        }
        note(walkAttempt('session', 'delivered', false, host.now(), startedAt, { reason: `session ${attempt.session} created` }));
        const failed = failures.length > 0 ? { failed: [...failures] } : {};
        const entry = { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, body, id: msgId, thread: record.thread };
        appendHistory(to.project, to.root, host.home, { ...entry, ...historySender(report), outcome: 'delivered', ms, via: 'session', session: attempt.session, ...failed });
        if (wait) {
          return finishThreadWait(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, 'session', timeoutS, host, report, startedAt, failures, to.sentAs, undefined, callerRoot);
        }
        return deliveredSession(io, to.seat, report, attempt.session);
      }
      failures.push(`session: ${attempt.reason}`);
      note(walkAttempt('session', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: attempt.reason }));
      continue;
    }
    // The drop leg: the same 0600 drop file the typed leg writes, and no keystroke at all — no
    // trigger line, no socket frame, no daemon round trip. It is the channel for a seat whose
    // receiver watches its own drop folder, and for a pane that must never be typed into: a
    // file can wait where a keystroke cannot be taken back.
    if (leg === 'drop') {
      markLeg('drop', 'attempted');
      // The bus inbox is not a wake. The runtime queue this seat may record is no way to reach
      // it either: nothing handed that queue a pointer, so the words a queue-only class would
      // print are the one claim this ending disproves.
      walkLost.endpoint = true;
      lowerDelivery();
      await ensureEpisode();
      // The durable inbox is kept, but no event leg delivered: the ending reports no live route.
      if (endpointDown !== undefined) {
        report.endpointBlocked = endpointDown;
        writeEndpointBlockedNotice({
          home: host.home,
          root: to.root,
          session: to.session,
          lead: team.orchestrator,
          seat: to.seat,
          reason: endpointDown,
          at: host.now().toISOString(),
        });
      }
      return deliverDropped(io, to.dir, to.root, who, from, to.project, to.session, to.seat, dropDir, record, host, report, startedAt, failures, to.sentAs, human, wait, timeoutS, callerRoot, note, stagedWrittenOf(), label);
    }
    // The typed leg. The trigger is built here, so an order that reaches this leg is refused a
    // trigger past the measured line before anything is written. The line is the seat's own
    // receipt-writing drop read, so the command that wakes it is the one that proves it read: the
    // signed `<id>.read.json` lands before the body is printed. A compose seat's typed leg is
    // its CLI's own screens instead: there is no drop-file trigger to build, and the walk is
    // run in this process (below), not handed to the daemon. A refusal decided here — a trigger
    // past the line, a name the session does not list — happens before any route attempt, so the
    // walk stages nothing for it: a refusal leaves no record in the receiver's folder.
    const compose = profileFor(to.cli)?.compose ?? null;
    // The receiving team's `message-display` policy decides the words the wake opens with; a team
    // file that did not read leaves the shipped template, never an unnamed wake.
    const grokOwner = to.cli === 'grok' && typedWake !== null && host.keyOwner?.grok !== undefined ? host.keyOwner : undefined;
    const trigger = grokOwner !== undefined
      ? pointerLine(1, to.seat, typedWakeMaxFor(to.cli))
      : inlineWake(record, host.home, typedWakeMaxFor(to.cli), 'typed') ?? readTriggerLine(to.seat, to.session, {
        seat: record.from,
        team: team.project,
        template: wakeTemplate,
        name: wakeName,
        body: record.body,
        ageMs: 0,
        ...(record.subject === undefined ? {} : { subject: record.subject }),
      }, to.cli, 'Body too long; read it with: team drops --read.');
    if (trigger === null && compose === null && typedWake === null) {
      const why = `${to.seat}: the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was sent`;
      markLeg('typed', 'refused', `the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was sent`);
      note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: `the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was sent` }));
      return refuse(io, dir, who, why, host, report);
    }
    // The daemon serves seats of the caller's own team; a seat in another team's record is
    // reached directly, under that team's folder. A compose seat is reached directly too: the
    // screen walk and the seat lock belong to one process. A `--wait` run is reached directly so
    // the signed record is written into the checkout's transport tree and the thread wait watches
    // that tree.
    const daemonSock = host.daemonSocket ?? daemonSocketPath(to.project, to.root, host.home);
    // A daemon dial is a route attempt: the record is staged before it, so a daemon that took the
    // request and died before answering still leaves the walk a durable copy. No socket file at
    // the path means no daemon to dial, so a send every leg will refuse stages nothing. The
    // profile-gated typed wake is the one leg the daemon may run for this process: its wake child
    // owns the screen walk and the seat lock, and this run returns at acceptance. A compose seat,
    // another team's record and a `--wait` run are reached directly as before, and so is a daemon
    // that answers `direct: true` (it runs no wake child, and staged and typed nothing): the walk
    // below is then this process's, exactly once.
    // A direct walk types here, behind its own recheck: its caller reads the wake's real ending.
    // A wrapped Grok wake needs this process's per-key proof. The name-only daemon handoff
    // cannot bind it when herdr does not report the agent.
    const handoff = grokOwner === undefined && !directWalk && !to.cross && compose === null && typedWake !== null && !wait && trigger !== null;
    // E7b revision 3 (carrier 2): a stamped record's body is never handed to the daemon. Its
    // record is already staged in the stamped tree, and this process (the installed build, level 3)
    // walks its legs itself, so no request carrying the body can reach an older daemon.
    const dialled = !isStampedPayload(record) && existsSync(daemonSock)
      && (handoff || (!to.cross && compose === null && typedWake === null && !wait));
    if (dialled) await ensureEpisode();
    const daemonRequest = { v: 1 as const, op: 'send' as const, id: msgId, from, to: to.seat, ...sentAs, body, rule: record.rule, ...(record.from_id === null ? {} : { from_id: record.from_id }), ...(record.subject === undefined ? {} : { subject: record.subject }), template: wakeTemplate, ...(failures.length > 0 ? { failed: [...failures] } : {}), ...(handoff ? { typedWake: { trigger } } : {}), ...(at + 1 < walk.length ? { fallthrough: true as const } : {}) };
    let viaDaemon = dialled ? await requestDaemon(daemonSock, daemonRequest) : null;
    // A typed handoff the endpoint dropped without answering (the daemon restarts an endpoint
    // that missed its probes, and a restart closes the connection) is asked again once the
    // endpoint answers a ping, under the same id: the daemon reserves the wake by id, so a
    // request it had already taken is coalesced, never typed twice (2026-11-15, vlist: two
    // messages to an idle Antigravity seat were kept unwoken this way).
    if (viaDaemon === null && handoff && dialled) {
      viaDaemon = await retryDaemonHandoff(daemonSock, daemonRequest, host);
    }
    if (viaDaemon && !('pong' in viaDaemon) && !('shutdown' in viaDaemon)) {
      // A daemon that found no live agent typed nothing: when a leg still stands behind the
      // typed one, the failure joins the walk and the send goes on to it. The daemon wrote no
      // history line for this ending — the leg that takes the send writes the one line.
      if (viaDaemon.outcome === 'unreachable' && viaDaemon.fall_through === true) {
        failures.push(`typed: ${viaDaemon.detail}`);
        markLeg('typed', 'attempted', viaDaemon.detail);
        note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: viaDaemon.detail }));
        continue;
      }
      // A childless daemon's answer to this run's own typed request is the only thing that
      // sends the walk back into this process; a refusal without that marker ends the send as
      // every other daemon refusal does, and never types here.
      if (!(handoff && viaDaemon.outcome === 'refused' && viaDaemon.direct === true)) {
        noteDaemonOutcome(note, viaDaemon, host.now(), startedAt);
        markLeg('typed', 'attempted');
        if (viaDaemon.outcome === 'handed') {
          logLine(dir, 'send', who, `${to.seat}: handed to the daemon for a typed wake (id ${viaDaemon.id})`, host.now());
        }
        return finishDaemonSend(io, dir, who, to.seat, timeoutS, host, report, viaDaemon, startedAt, socketNote ?? undefined);
      }
    } else if (handoff && dialled) {
      // The socket file existed, but the daemon did not answer the typed request. It may have
      // taken the request and be running a child, so this process never types: the staged record
      // carries the message to the leg behind the typed one.
      const why = 'the daemon did not answer the typed wake request; nothing was typed here';
      failures.push(`typed: ${why}`);
      wakeOutcome = { attempted: true, reason: why };
      markLeg('typed', 'attempted', why);
      note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
      continue;
    }
    // The pane is read live, by the seat's name: a record's recorded pane may have been closed or
    // reused since it was written, and a trigger typed into a pane another seat now holds would
    // reach that seat. A name the session does not list is never typed into; when no leg stands
    // behind the typed leg that is the walk's ending, and when one does the send goes on to it.
    const grokWake = grokOwner === undefined ? null : grokWakeTarget(to.dir, to.session, to.seat, grokOwner);
    const found: Found = grokWake ?? findAgent(host, to.session, to.seat);
    if (!found.ok) {
      // A typed wake is the order's fallback, not its only route: an ambiguous pane is one this
      // wake will not type into, and the send goes on to the leg behind it (the drop inbox).
      if (found.kind === 'refused' && typedWake !== null && at + 1 < walk.length) {
        const why = `${to.seat}: the session lists more than one agent with this name; nothing was typed`;
        wakeOutcome = { attempted: false, reason: 'the session lists more than one agent with this name' };
        failures.push(`typed: ${why}`);
        markLeg('typed', 'skipped', why);
        note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      if (found.kind === 'refused') {
        markLeg('typed', 'refused', found.reason);
        note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: found.reason }));
        return refuse(io, dir, who, found.reason, host, report);
      }
      if (at + 1 < walk.length) {
        failures.push(`typed: ${found.reason}`);
        wakeOutcome = { attempted: false, reason: found.reason };
        markLeg('typed', 'skipped', found.reason);
        note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: found.reason }));
        continue;
      }
      const entry = { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, ...historySender(report), body, id: msgId, thread: record.thread, outcome: 'unreachable', ms: host.now().getTime() - startedAt, ...(failures.length > 0 ? { failed: [...failures] } : {}) };
      appendHistory(to.project, to.root, host.home, entry);
      markLeg('typed', 'skipped', found.reason);
      note(walkAttempt('typed', 'unreachable', false, host.now(), startedAt, { reason: found.reason }));
      return unreachable(io, dir, who, to.seat, found.reason, host, report);
    }
    // The launch this wake is for, bound before any screen of the pane is read: every key is
    // refused once the state names another launch (an in-place relaunch), so no key acts on screen
    // evidence an earlier launch drew.
    const launchOf = (held: SeatState | undefined): string =>
      JSON.stringify([held?.pane, held?.launched, held?.pane_shell, held?.pane_shell_start, held?.agent_session]);
    const boundLaunch = launchOf(seatStateOf(to.dir, to.session, to.seat));
    const paneProcs = host.processInfo(to.session, found.pane);
    // The usage wall already read this pane. A second look would be a second read of the same box.
    const reusesPreflight = preflightLive.ok && preflightLive.pane === found.pane;
    const preAt = reusesPreflight ? preflightAt : host.now().getTime();
    const preScreen = reusesPreflight
      ? (preflightScreen ?? null)
      : host.native.paneText?.(to.session, found.pane);
    const recorded = seatStateOf(to.dir, to.session, to.seat)?.launched;
    const past = pastLimitOf(to.cli, preScreen, limitContextOf(to.dir, to.session, to.seat, host.now().getTime(), quotaVendor));
    const marked = past ? undefined : markAfterReading(
      host.tokens ? host.tokens(to.session, to.seat, to.dir) : tokenMark(to.dir, to.seat),
      to.cli,
      { text: preScreen, at: preAt },
    );
    const blocked = seatCanWork({
      seat: to.seat,
      cli: to.cli,
      screen: preScreen ?? { kind: 'idle' },
      processes: paneProcs,
      ...(recorded === undefined ? {} : { recorded }),
      ...(marked === undefined ? {} : { tokens: marked }),
    });
    if (!blocked.ok && blocked.reason !== 'wake not taken') {
      await keepBlocked();
      return notDelivered(io, dir, who, to.seat, blocked.reason, host, report, store === 'none');
    }
    if (isBareShellPane(to.dir, to.session, to.seat, paneProcs)) {
      const why = 'the seat is back at its shell; nothing was typed';
      if (typedWake !== null && at + 1 < walk.length) {
        failures.push(`typed: ${why}`);
        wakeOutcome = { attempted: false, reason: 'the seat is back at its shell' };
        markLeg('typed', 'skipped', why);
        note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      const entry = { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, ...historySender(report), body, id: msgId, thread: record.thread, outcome: 'unreachable', ms: host.now().getTime() - startedAt, ...(failures.length > 0 ? { failed: [...failures] } : {}) };
      appendHistory(to.project, to.root, host.home, entry);
      markLeg('typed', 'skipped', 'the seat is back at its shell; nothing was typed');
      note(walkAttempt('typed', 'unreachable', false, host.now(), startedAt, { reason: 'the seat is back at its shell; nothing was typed' }));
      return unreachable(io, dir, who, to.seat, 'the seat is back at its shell; nothing was typed', host, report);
    }
    report.sent = msgId;
    if (typedWake !== null) {
      // The profile-gated typed wake: one line into the empty idle box the wake saw twice, and a
      // delivery only when the profile's working screen shows. A wake that does not deliver is
      // not the walk's ending — the message is in the bus inbox, and the drop leg behind this one
      // queues it there and reports that — so its reason joins the walk and the send goes on.
      if (trigger === null) {
        const why = `the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was typed`;
        failures.push(`typed: ${why}`);
        wakeOutcome = { attempted: false, reason: 'the trigger would exceed the measured line' };
        markLeg('typed', 'skipped', why);
        note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: why }));
        continue;
      }
      // A direct-only caller's authority is rechecked before the wake and before each key it
      // types: a refusal ends the walk with nothing more typed.
      // A direct caller's recipient is re-proven the same way, as the watch's pointer is: still
      // listed at the pane the pass bound, still that pass's exact target, still not a protected
      // pane. Any move or replacement ends the walk with nothing more typed.
      const recipientNow = bound === undefined && grokWake === null ? undefined : (): { ok: false; why: string } | null => {
        // A live read each time: the send's snapshot of the session list is not reused here.
        (host as SnapshotSendHost).evictAgents?.(to.session);
        if (grokWake === null && bound !== undefined) {
          const here = findAgent(host, to.session, to.seat);
          if (!here.ok) return { ok: false, why: `${to.seat}: ${here.reason}` };
          if (here.pane !== bound.pane || here.pane !== found.pane) return { ok: false, why: `${to.seat}: its pane is now ${here.pane}, not the ${bound.pane} the pass saw` };
        }
        const exact = host.watch === undefined || bound === undefined ? null : exactWatchTarget(host, to, bound, dir);
        if (exact !== null) return { ok: false, why: exact };
        try {
          const loaded = readTeamConfigForMail(to.root, { home: host.home });
          if (!loaded.ok) return { ok: false, why: `${to.seat}: its declaration cannot be read now` };
          // The declaration as it stands now must still let this seat, on this CLI, take keys.
          const declaredNow = loaded.team.seats.find((one) => one.name === to.seat);
          if (declaredNow === undefined || declaredNow.stopped === true || declaredNow.human === true || skipsAllTypedWakes(declaredNow) || declaredNow.cli !== to.cli) {
            return { ok: false, why: `${to.seat}: its declaration no longer lets it take keys` };
          }
          if (permittedEventLegs({ dir: to.dir, root: to.root, home: host.home, session: to.session, seat: to.seat, team: loaded.team, now: host.now }).pointer !== true) {
            return { ok: false, why: `${to.seat}: its pane is protected now` };
          }
          // The live launch identity, as the watch's unread wake proves it before each key: the
          // recorded shell and CLI still in front of the pane, at their recorded births. A pane
          // that kept the seat's name and id but holds a replacement takes no key.
          if (host.keyOwner === undefined) return { ok: false, why: `${to.seat}: its pane's launch identity cannot be read` };
          // One read of the seat's record per key: the launch comparison and the process proof
          // judge the same snapshot, so a relaunch recorded between two reads cannot pass both.
          const heldNow = readState(to.dir).sessions[to.session]?.seats[to.seat];
          if (grokWake?.ok !== true && launchOf(heldNow) !== boundLaunch) return { ok: false, why: `${to.seat}: its launch changed since the wake read its pane` };
          const proof = grokWake?.ok === true ? grokWake.prove(heldNow) : typedPaneProof(heldNow, to.seat, found.pane, to.session, host.keyOwner);
          if (!proof.ok) return { ok: false, why: `${to.seat}: ${proof.why}` };
        } catch {
          return { ok: false, why: `${to.seat}: its protection cannot be read` };
        }
        return null;
      };
      const typedGuard = guardRefusal(directGuard) ?? recipientNow?.() ?? null;
      if (typedGuard !== null) {
        failures.push(`typed: refused: ${typedGuard.why}`);
        markLeg('typed', 'refused', typedGuard.why);
        note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: typedGuard.why }));
        break;
      }
      await ensureEpisode();
      const wake = await deliverTypedWakeSeat(io, to.dir, to.root, who, from, to.project, to.session, to.seat, to.cli, found.pane, dropDir, record, trigger, host, report, startedAt, failures, to.sentAs, note, true, stagedWrittenOf(),
        {
          ...(directGuard === undefined && recipientNow === undefined ? {} : { beforeEachKey: () => guardRefusal(directGuard) === null && (recipientNow?.() ?? null) === null }),
          ...(grokWake?.ok === true ? { grokPaneKeys: true } : {}),
        });
      if (wake.delivered) {
        markLeg('typed', 'attempted');
        return delivered(io, to.seat, report, 'typed wake', 'typed');
      }
      // Any wake that ran and did not deliver is recorded with whether a key reached the pane.
      report.typedWake = { keysSent: wake.typed };
      if (wake.deferred === true && !wake.typed) {
        // The signed drop already waits in the inbox. Work in progress owes no failed wake;
        // the normal unread pass can offer it when this seat next reaches its prompt.
        wakeOutcome = { attempted: false, reason: wake.reason };
        lowerDelivery();
        journalKept([...failures, `typed: ${wake.reason}`]);
        markLeg('typed', 'skipped', wake.reason);
        note(walkAttempt('typed', 'held', false, host.now(), startedAt, { reason: wake.reason }));
        const detail = 'a background task is running; waits for its next turn';
        logLine(dir, 'send', who, `${to.seat}: queued, not woken (${detail}; id ${msgId})`, host.now());
        return sentUnconfirmed(io, to.seat, report, host.now().getTime() - startedAt, 'drop', detail);
      }
      if (wake.blocked !== undefined) {
        const detail = formatSeatBlocked(wake.blocked);
        const failed = [...failures, `typed: ${detail}`];
        journalKept(failed);
        markLeg('typed', 'refused', detail);
        note(walkAttempt('typed', 'held', false, host.now(), startedAt, { reason: detail }));
        return notDelivered(io, dir, who, to.seat, 'seat blocked', host, report, store === 'none', detail);
      }
      if (wake.typed || wake.reason.startsWith('the screen stayed working')) {
        // The drop is already in the inbox. The history line is the same one the keep
        // path writes, plus the wake's own reason, so a later read is not an empty journal.
        const failed = [...failures, `typed: ${wake.reason}`];
        journalKept(failed);
        return notDelivered(io, dir, who, to.seat, 'wake not taken', host, report);
      }
      wakeOutcome = { attempted: true, reason: wake.reason };
      failures.push(`typed: ${wake.reason}`);
      markLeg('typed', 'attempted', wake.reason);
      note(walkAttempt('typed', 'unreachable', liveRoutesAfter(walk, at, to.cli), host.now(), startedAt, { reason: wake.reason }));
      continue;
    }
    if (compose !== null) {
      // The seat's own folder: the record's `cwd` under the receiving team's root, else the
      // folder this send already writes to.
      const seatCwd = declared === undefined ? to.dir : resolve(to.root, declared.cwd);
      await ensureEpisode();
      markLeg('typed', 'attempted');
      return deliverComposeSeat(io, to.dir, to.root, who, from, to.project, to.session, to.seat, to.cli, found.pane, dropDir, record, seatCwd, host, report, startedAt, failures, to.sentAs, wait, timeoutS, callerRoot, note, stagedWrittenOf());
    }
    if (trigger === null) {
      const why = `${to.seat}: the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was sent`;
      markLeg('typed', 'refused', `the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was sent`);
      note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: `the trigger would exceed ${String(MESSAGE_LINE_MAX)} characters; nothing was sent` }));
      return refuse(io, dir, who, why, host, report);
    }
    // The typed trigger is the attempt: the signed record is on disk before the keys go out, so a
    // trigger whose outcome is ambiguous still leaves the seat a record it can read.
    await ensureEpisode();
    markLeg('typed', 'attempted');
    return deliverNative(io, to.dir, to.root, who, from, to.project, to.session, to.seat, to.cli, found.pane, dropDir, record, trigger, host, report, startedAt, socketNote ?? undefined, failures, to.sentAs, wait, timeoutS, callerRoot, note, stagedWrittenOf());
  }

  // No leg took the send: the walk ran out of legs — the signed record is already staged, and
  // every leg that fell is named. When no leg's own ending recorded the exhaustion (a leg that
  // was passed over without an attempt), the episode hears the order itself as the last route.
  const why = `no leg of its delivery order took the send${failures.length === 0 ? '' : ` (${failures.join('; ')})`}`;
  if (!ended && walk.length > 0) {
    note(walkAttempt(walk[walk.length - 1] as string, 'unreachable', false, host.now(), startedAt, { reason: why }));
  }
  appendHistory(to.project, to.root, host.home, { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, ...historySender(report), body, id: msgId, thread: record.thread, outcome: scheduledDeliveryOf(report, host) === null ? 'unreachable' : 'queued, not woken', ms: host.now().getTime() - startedAt, ...(failures.length > 0 ? { failed: [...failures] } : {}) });
  const deadlinePassed = boundedNotice && noticeTimeLeft(host) <= 0;
  return notDelivered(
    io, dir, who, label, 'no live route', host, report, store === 'none',
    deadlinePassed ? 'the notice delivery deadline passed' : undefined,
  );
}

/** Why the native leg cannot be walked for this receiver and sender, or null when it can. A
 *  Codex receiver has its own runtime queue; every other receiver has only the sending Claude
 *  Code session's own SendMessage, which a run without that sender cannot make. */
function nativeIneligibleReason(cli: string, handoffEligible: boolean): string | null {
  if (cli === 'codex') return null;
  if (cli === 'claude-code') return handoffEligible ? null : NATIVE_LEG_UNAVAILABLE;
  return `${cli} sessions have no native route this build can walk`;
}

/** The channel's reason, and the ending's note, for a Claude seat whose process carries no channel
 *  flag (`channelFlagDropped`): the push is not walked, and the watch's pointer reaches the seat. */
export const CHANNEL_FLAG_DROPPED = 'its channel is not a working push: the process in its pane was not started from its launch line (a terminal-host resume drops the channel flag); the watch types a pointer when the seat is idle and its pane takes one';

/** The channel's reason, and the ending's note, for a seat whose channel was withdrawn. */
export const CHANNEL_WITHDRAWN = 'its channel is not proven: pushed messages went unacknowledged while the seat sat idle; the watch types a pointer when the seat is idle and its pane takes one';

/** Whether the live listener's channel stands withdrawn. The acks are read only when it does. */
function channelWithdrawnFor(input: { root: string; home: string; session: string; seat: string; now: () => Date }, dropDir: string, probe: InboxLiveness | null): boolean {
  if (probe === null || probe.live !== true) return false;
  const listenerKey = listenerKeyOf(probe.listener);
  return channelWithdrawal(dropDir, listenerKey, () => {
    const key = messageKeyState(input.home);
    return key.kind === 'key' ? offerAcks(dropDir, listenerKey, { root: input.root, session: input.session, seat: input.seat, key: key.key }) : [];
  }, input.now().getTime()) !== null;
}

/** Why a receiving Claude seat's development channel is not the first leg its walk takes, or
 *  null when the walk carries it. The three words the walk reads in this order: the launch's own
 *  development-channel flag, a live inbox listener, and that listener's declaration of the
 *  channel. A report names the one that is missing. */
function channelSkipReason(launch: string | undefined, probe: InboxLiveness | null): string | null {
  if (probe !== null && probe.live === true && probe.listener.channel === true) return null;
  if (!channelLaunchEnabled(launch)) return "the receiving seat's launch carries no development channel";
  if (probe === null) return null;
  if (probe.live === false) return probe.reason;
  return "the receiving seat's inbox server does not declare the development channel";
}

/** The human ruling's reason for one leg, or null for the drop file. These are the same words
 *  the history line records, without the leg prefix the report entry already carries. The
 *  retired `mcp-inbox` name never reaches here (ADR D1): it is dropped from every order before
 *  the walk, so no human ruling ever spares it. */
function humanSkipReason(leg: DeliveryLeg): string | null {
  if (leg === 'typed') return "the pane is a human's, and nothing is typed into it";
  if (leg === 'native' || leg === 'socket') return "the pane is a human's, and no frame is sent";
  if (leg === 'channel') return "the pane is a human's, and the drop leg is the only one walked";
  if (leg === 'headless-resume') return "the pane is a human's, and the drop leg is the only one walked";
  if (leg === 'session') return "the pane is a human's, and no session is created for it";
  return null;
}

/** The dry run's ordered leg list: the same walk a real send would make, with each leg's
 *  eligibility and the word that keeps it out. A Claude receiver with no declared order also
 *  lists the implied socket candidate the walk did not take, and the development channel the
 *  walk left out, so an omission always has its reason. Nothing here reads a pane, dials a
 *  socket or writes a file. */
function dryDeliveryPlan(input: {
  walk: readonly WalkLeg[];
  order: readonly DeliveryLeg[];
  cli: string;
  declaredOrder: boolean;
  human: boolean;
  channelReason: string | null;
  socketReason: string | null;
  webhookReason: string | null;
  handoffEligible: boolean;
}): LegReport[] {
  const candidate = (leg: WalkLeg): LegReport => {
    const reason = input.human
      ? (leg === 'webhook' ? null : humanSkipReason(leg))
      : leg === 'socket'
        ? input.socketReason
        : leg === 'webhook'
          ? input.webhookReason
          : leg === 'native'
            ? nativeIneligibleReason(input.cli, input.handoffEligible)
            : leg === 'headless-resume'
              ? 'this build carries no headless resume runtime'
              : leg === 'session' && profileFor(input.cli)?.sessionCli == null
                ? `${input.cli} has no session-creating command in this build`
                : null;
    return reason === null
      ? { leg, state: 'candidate', eligible: true }
      : { leg, state: 'skipped', eligible: false, reason };
  };
  const entries: LegReport[] = [];
  // The implied channel default: a Claude receiver whose chain declares no order takes the
  // channel first when the launch flags it and its server is live with the channel declared.
  // When any of the three is missing the walk leaves the leg out, and the caller hands the word
  // that is missing here.
  if (input.channelReason !== null) {
    entries.push({ leg: 'channel', state: 'skipped', eligible: false, reason: input.channelReason });
  }
  // An unavailable Claude socket stays visible in the dry run, including a declared order
  // whose retired typed wake could not be replaced. This row explains a skip, never adds a leg.
  if (
    !input.human
    && input.cli === 'claude-code'
    && !input.walk.includes('socket')
    && input.socketReason !== null
  ) {
    entries.push(candidate('socket'));
  }
  const legs: readonly WalkLeg[] = input.human
    ? [
        ...(input.walk.includes('webhook') ? ['webhook' as const] : []),
        ...(input.order.includes('drop') ? input.order : ([...input.order, 'drop'] as WalkLeg[])),
      ]
    : input.walk;
  for (const leg of legs) entries.push(candidate(leg));
  return entries;
}

/** Whether the receiver is a human seat, read the way the walk reads it below. */
function human0(overrides: { human?: boolean }, declared: { human?: boolean } | undefined | null): boolean {
  return overrides.human ?? (declared?.human === true);
}

/** The channel a dry run names: the legs of the order this build can actually walk, in words.
 *  A leg this build does not carry — native for a sender that cannot make its own SendMessage
 *  (src/send/uds.ts's SOCKET_SEND is off) or a seat whose CLI has no cross-session socket — is
 *  not a channel a run would take, and neither is named. The handoff counts as the native leg
 *  only for a sender whose own file declares Claude Code, since only that sender makes the call
 *  the leg is. The retired `mcp-inbox` name is no channel, is dropped from every order, and is
 *  never named here.
 *  The where-nothing-is-carried phrase is unreachable by the default order of any seat — its
 *  legs are typed and drop, and each is either named or passed over for a reason — and only an
 *  order that holds none of them prints it. */
function walkPhrase(order: readonly WalkLeg[], cli: string, handoffEligible: boolean, socketDialable: boolean, webhookWalkable: boolean): string {
  // The socket leg is walkable only where this run would dial it: a Claude receiver that itself
  // declares accept. The native leg is a Codex receiver's own runtime queue, and for any other
  // receiver only the sender's own handoff — a sender whose own file declares Claude Code. The
  // webhook leg is walkable when the adapter row's files name a usable route.
  const socketWalkable = SOCKET_SEND && socketDialable;
  const nativeWalkable = cli === 'codex' || (cli === 'claude-code' && handoffEligible);
  const resumeWalkable = isHeadlessResumeCli(cli);
  const typed = profileFor(cli)?.compose != null
    ? 'a typed brief through its own screens'
    : 'a 0600 drop file and one trigger line';
  const words = (leg: WalkLeg): string => {
    if (leg === 'socket') return 'its cross-session socket';
    if (leg === 'native') {
      return cli === 'codex' ? 'its native runtime queue' : 'the native handoff (your own SendMessage, then --confirm)';
    }
    if (leg === 'headless-resume') return 'its headless session resume';
    if (leg === 'channel') return 'its own development channel';
    if (leg === 'webhook') return 'its own webhook adapter';
    if (leg === 'session') return 'the CLI\'s own session call, with the brief as one argument';
    if (leg === 'drop') return 'a 0600 drop file, with nothing typed into the pane';
    return typed;
  };
  const walkable = order.filter(
    (leg) =>
      leg === 'drop'
      || leg === 'channel'
      || leg === 'typed'
      || (leg === 'webhook' && webhookWalkable)
      || (leg === 'socket' && socketWalkable)
      || (leg === 'native' && nativeWalkable)
      || (leg === 'headless-resume' && resumeWalkable)
      || (leg === 'session' && profileFor(cli)?.sessionCli != null),
  );
  // The mailbox closes the walk. Behind the typed leg it is the same 0600 record the typed leg
  // already stores, so naming it again would describe one file twice; the typed leg's own words
  // carry it. Anywhere else the drop leg is named like every other leg.
  const named = walkable.length >= 2 && walkable[walkable.length - 1] === 'drop' && walkable[walkable.length - 2] === 'typed'
    ? walkable.slice(0, -1)
    : walkable;
  const [first] = named;
  if (first === undefined) return 'no leg of its delivery order this build can walk';
  // The drop leg is a file and no keystroke: it always takes the send, so nothing stands behind it.
  if (first === 'drop') return 'a 0600 drop file with nothing typed into the pane';
  // Every leg of the order is named: the typed leg hands the send to a leg behind it when it
  // finds no live agent, so nothing after it is dropped from the walk's description.
  if (named.length === 1) return words(first);
  return `${words(first)}, falling back to ${named.slice(1).map(words).join(', then ')}`;
}

/** What a direct-only run reports: the command's own exit code and the walk's ending. A run
 *  that refused before any direct route was attempted carries no result. */
export type DirectSendRun = { code: number; result: DirectSendResult | null };

/**
 * Sends `body` to `seat` over wake routes only, through the same command an ordinary send runs:
 * the same admission, the same delivery order, the same route rules. Only a route that reaches a
 * live receiver without a keystroke is walked, so nothing is typed and no stored copy counts as a
 * delivery, and the send is bound to the pane and CLI the caller's pass saw. The watch's idle
 * dispatch calls this.
 */
export async function sendDirect(
  io: Io,
  host: SendHost,
  input: {
    seat: string;
    pane: string;
    cli: string;
    body: string;
    guard?: () => { ok: true } | { ok: false; why: string };
    watch?: WatchSendPrincipal;
  },
): Promise<DirectSendRun> {
  const captured: { result: DirectSendResult | null } = { result: null };
  const code = await runSend([input.seat, input.body], io, {
    ...host,
    direct: {
      expect: { pane: input.pane, cli: input.cli },
      ...(input.guard === undefined ? {} : { guard: input.guard }),
      ended: (ending) => { captured.result = ending; },
    },
    ...(input.watch === undefined ? {} : { watch: input.watch }),
  });
  return { code, result: captured.result };
}

/** Records one route attempt for the send's fallback episode; null when no episode could be
 *  staged. The recorder's own refusal is logged by the caller and never changes the walk. */
type WalkNote = (attempt: WalkAttempt) => void;

/** The legs whose delivery as a walk's first fact opens no fallback episode. */
const FIRST_LEGS: readonly string[] = ['channel', 'native', 'socket'];

/** The attempt shape the walk records, measured from the run's own clock. */
function walkAttempt(
  route: string,
  outcome: AttemptOutcome,
  liveRoutesRemain: boolean,
  at: Date,
  startedAt: number,
  extra: { reason?: string; receipt?: RelayReceipt } = {},
): WalkAttempt {
  return {
    route,
    outcome,
    liveRoutesRemain,
    at,
    ms: at.getTime() - startedAt,
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    ...(extra.receipt === undefined ? {} : { receipt: extra.receipt }),
  };
}

/** Whether a leg after this one can still take the send: a walk's remaining routes, less the one
 *  this build carries no runtime for. A route is live when it stands; the drop leg's file always
 *  stands in front of a copy. */
function liveRoutesAfter(walk: readonly WalkLeg[], at: number, cli?: string): boolean {
  return walk
    .slice(at + 1)
    .some((leg) => leg !== 'headless-resume' || (cli !== undefined && isHeadlessResumeCli(cli)));
}

/** Why a leg is set aside when `messaging.store: none` keeps no copy: a pointer leg hands the
 *  seat an id to read from the store, a wake leg wakes it to read the copy, and a trigger leg
 *  leaves a trigger behind — under `none` there is nothing for any of them to read. */
function noneSetAsideReason(leg: WalkLeg): string {
  if (leg === 'native' || leg === 'headless-resume') {
    return 'the store is none, and this leg hands the seat a pointer to the stored copy; only a leg that carries the body itself is walked';
  }
  if (leg === 'channel' || leg === 'webhook') {
    return 'the store is none, and this leg wakes the seat to read the stored copy; only a leg that carries the body itself is walked';
  }
  return 'the store is none, and this leg leaves a stored copy or a trigger behind; only a leg that carries the body itself is walked';
}

/** The dry run's webhook clause: the reason a configured adapter cannot post right now. Empty
 *  when the row is usable — the walk phrase names the webhook among the legs it would try — and
 *  for a seat that configures none. The clause never claims a wake: a preview runs before the
 *  record exists, so the adapter has not posted anything this run. */
function dryWebhookClause(reason: string | null): string {
  return reason === null ? '' : `; its webhook adapter cannot deliver: ${reason}`;
}

/** What a native handoff leaves behind, or why the send goes to the leg behind native. */
type HandOff =
  | { kind: 'handed'; record: PendingNative }
  | { kind: 'fallback'; reason: string }
  | { kind: 'refused'; why: string };

/**
 * The native leg for a sender whose own file declares Claude Code: the recipient's live pane and
 * socket are resolved exactly as a socket send's are, and one pending record is written to the
 * caller's own project state — the receiving team's project, root and rule ride the record, so
 * the confirm writes the history line where the send would have. Nothing is delivered here. A
 * record that cannot be written refuses: an unrecorded native send is never the easy path. An
 * address that cannot be resolved is the ordinary fallback to the leg behind native.
 */
/** Stamps the handoff's short nonce onto the attribution header line (`from … — admitted by: … [<nonce>]`). */
function stampHandoffNonce(body: string, nonce: string): string {
  const newline = body.indexOf('\n');
  if (newline < 0) return `${body} [${nonce}]`;
  return `${body.slice(0, newline)} [${nonce}]${body.slice(newline)}`;
}

/** The legs of the recipient's `delivery_order` that stand after `native`: when a handoff is
 *  not confirmed within the 10m window, `team watch` walks these legs in order. The socket leg is
 *  not one of them: a frame is written by the send that walks it, and a handoff's pending record
 *  names only the legs the watcher itself can take. The retired `mcp-inbox` name never reaches
 *  the walk (src/settings/inherit.ts), so no new record names it; the watcher still reads a
 *  record an older build wrote (`src/send/pending.ts`). */
function fallbackAfterNative(
  walk: readonly WalkLeg[],
  at: number,
): readonly PendingNativeFallbackLeg[] {
  return walk
    .slice(at + 1)
    .filter((leg): leg is 'typed' | 'drop' => leg === 'typed' || leg === 'drop');
}

/** The registry id the sender's record carries, when it has one: the owner, the watch and the
 *  daemon are named by their reserved words alone, and a declared sender the store holds no
 *  record for carries none. */
export function senderIdOf(admission: Admission): string | null {
  if (!admission.ok || admission.sender === 'owner' || admission.sender === 'watch' || admission.sender === 'daemon' || admission.sender === 'terminal' || 'remoteMain' in admission.sender) return null;
  return 'id' in admission.sender ? admission.sender.id : null;
}

/** The record a send transports, built once the message's body is final: the id is the record's
 *  name, the thread is the first message's id (its own, on a first message), and the rule that
 *  admitted the pair is written on it. */
function recordOf(
  msgId: string,
  to: Aim,
  body: string,
  from: string,
  admission: Admission,
  at: string,
  subject?: string,
  fromClient?: { client_id: string; grant_id: string },
  ruleOverride?: string,
): RecordPayload {
  const remoteReplyTo = admission.ok && typeof admission.sender === 'object' && 'remoteMain' in admission.sender && admission.sender.origin !== undefined
    ? `${admission.sender.origin.seat}@${admission.sender.origin.team}`
    : undefined;
  return {
    kind: 'message',
    id: msgId,
    to: to.seat,
    to_id: to.agentId,
    root: to.root,
    session: to.session,
    at,
    body,
    from,
    from_id: fromClient !== undefined ? null : senderIdOf(admission),
    rule: ruleOverride ?? (admission.ok ? admission.rule : 'unrecorded'),
    thread: msgId,
    ...(subject === undefined ? {} : { subject }),
    ...(fromClient === undefined ? {} : { from_client: fromClient }),
    ...(remoteReplyTo === undefined ? {} : { remote_reply_to: remoteReplyTo }),
  };
}

/** The record a leg wrote, with its signed text: the socket leg carries those bytes in its frame
 *  attempt's message, and the webhook leg posts the signed record the adapter's inbox shape
 *  carries. */
type RecordWritten =
  | { ok: true; path: string; existing?: true; record: string; signed: SignedRecord }
  | { ok: false; reason: string };

/** What the walk's staging holds: a written record, or — under `messaging.store: none` — the
 *  signed bytes alone, with no path because nothing was stored. Every leg that carries the
 *  record reads it through `record`; only the endings that name a stored copy read `path`. */
type StagedForWalk =
  | RecordWritten
  | { ok: true; path: null; existing?: boolean; record: string; signed: SignedRecord };

/**
 * Posts one arrival to one seat's adapter row. The caller supplies the row: the walk's webhook
 * leg carries the receiving team file's row itself, and the older write path reads it from the
 * file. The post holds the record's claim, so a bus pass that reaches the record at the same
 * moment posts nothing; a 2xx ends the claim as the `posted` mark the bus skips, and a poster
 * that cannot prove the request never left leaves the claim in `sent` so no one posts the record
 * again. Never throws and never fails the send.
 */
/** A request that outlived the deadline keeps running after the command has said unknown. A late
 *  2xx appends `delivered (late)` for the same message id and files `webhook.posted` under the
 *  `late` record id. A late non-2xx files `failed` under that id and does not append a delivery.
 *  An unanswered continuation files nothing: the claim stays `sent`. History is only appended. */
function noteLateWebhook(posted: SenderPostOutcome, fields: StepFields, onDelivered: (ms: number) => void): void {
  if (posted.kind !== 'unknown' || posted.late === undefined) return;
  // The one callback the send path leaves running after it returns; the warm send host waits for
  // it (bounded) before restoring the request's environment (rfc-bus-send-server §2.4).
  deferHosted(posted.late.then((late) => {
    if (late.kind === 'posted') {
      webhookStep(fields, { kind: 'posted', ms: late.ms }, 'late');
      onDelivered(late.ms);
      return;
    }
    if (late.kind === 'failed') webhookStep(fields, { kind: 'failed', reason: late.reason }, 'late');
  }));
}

async function postSeatWebhook(
  seat: string,
  webhook: NonNullable<Seat['webhook']>,
  payload: RecordPayload,
  message: SignedRecord,
  dropDir: string,
  home: string,
  now: () => Date,
  team: TeamFile | null,
  project?: string,
  body?: string,
  again = false,
  delivery?: () => string | null,
): Promise<SenderPostOutcome> {
  try {
    return await postArrivalWebhook({
      ...(again ? { again: true } : {}),
      ...(delivery === undefined ? {} : { delivery }),
      seat,
      webhook,
      team,
      root: payload.root,
      session: payload.session,
      id: payload.id,
      from: payload.from,
      ...(payload.thread === undefined ? {} : { thread: payload.thread }),
      message,
      dropDir,
      home,
      now,
      ...(project === undefined ? {} : { project }),
      ...(body === undefined ? {} : { body }),
    });
  } catch {
    return { kind: 'none', why: 'unexpected' };
  }
}

/**
 * Posts the arrival to the receiving seat's own webhook adapter, when the receiving team's file
 * declares one for that seat: the write path's own wake, taken right after the record is signed
 * and before the bus is told of it. Any doubt — a team file that does not read, no row, a seat
 * with no adapter — is no post, and the bus and the seat's pull stand exactly as they did. Never
 * throws and never fails the send.
 */
async function postArrivalNow(
  dropDir: string,
  payload: RecordPayload,
  message: SignedRecord,
  home: string,
  now: () => Date,
  project: string,
): Promise<SenderPostOutcome> {
  try {
    const loaded = readTeamConfigForMail(payload.root, { home });
    if (!loaded.ok) return { kind: 'none', why: 'no-route' };
    const seat = loaded.team.seats.find((one) => one.name === payload.to);
    if (seat === undefined || seat.webhook === undefined) return { kind: 'none', why: 'no-route' };
    return await postSeatWebhook(payload.to, seat.webhook, payload, message, dropDir, home, now, loaded.team, project, payload.body);
  } catch {
    return { kind: 'none', why: 'unexpected' };
  }
}

/**
 * Writes the signed record under the leg's own lock, before the leg's transport action. Every
 * ending that says "nothing was sent" happens above this call, and every leg that takes the send
 * has the record on disk first. The write is the relay package's (`stage`), with the record's
 * bytes as this build signs them. A name already held by a regular file is left untouched by the
 * relay and judged here by `ensureRecord`, so a duplicate id is this message's record exactly as
 * before: a walk that falls from the socket to the typed leg writes one record, not two.
 *
 * This is the staging half alone: it posts nothing and tells the bus nothing, so a caller that
 * walks the owner's cascade decides when the webhook is tried (its own leg, after every
 * channel-class leg) and when the arrival is announced.
 *
 * The staging writes no event: a walk that opens an episode files `message.staged` itself, and
 * `team trace` reads any other send's staging from its history line. `project` is the receiving
 * team's project, the key the post's own `webhook.posted` uses.
 */
export async function stageSendRecord(
  dropDir: string,
  payload: RecordPayload,
  home: string,
  now: () => Date,
  project: string,
  alreadySigned?: SignedRecord,
  lockWaitMs?: number,
): Promise<RecordWritten> {
  let signed: SignedRecord;
  if (alreadySigned !== undefined) {
    // The asking principal's own process signed this. The checkout message key is not used.
    signed = alreadySigned;
  } else {
    try {
      signed = signRecord(payload, home);
    } catch {
      return { ok: false, reason: 'the record could not be signed' };
    }
  }
  const record = recordTextOf(signed);
  // E7b revision 3: the record's era names its container (src/queue/mail-tree.ts): a stamped record
  // is staged only into the seat's stamped folder, never where an older reader lists mail.
  const recordDir = recordFolderFor(dropDir, isStampedPayload(signed.payload));
  hostedCommit('relay stage');
  // The receiver's queue (rfc-event-comms §1, E4, shadow): the staging is the record write the
  // append wraps, unchanged; the queue's own outcome never changes this send's.
  const { value: staged } = await appendDelivery(
    { dropDir, record: signed },
    async () => {
      // E7b: a stamped record's era evidence (its delivery-history folder) stands, durably, before
      // the record is published, on the queued path and the queue-skip fallback alike (this is the
      // one writer both run), so no receipt can ever stand on it without the strict rule.
      if (recordDir === null) return { ok: false, value: { outcome: 'refused' as const, reason: NO_STAMPED_FOLDER } };
      if (isStampedPayload(signed.payload) && !ensureFolder(join(recordDir, EXPOSURES, payload.id))) {
        return { ok: false, value: { outcome: 'refused' as const, reason: 'the delivery history folder could not be made durable' } };
      }
      const result = await relayStage({ dir: recordDir, name: payload.id }, { id: payload.id, record }, { now });
      return { ok: result.outcome !== 'refused', value: result };
    },
    { home, log: queueLog(dropDir, now), ...(lockWaitMs === undefined ? {} : { lockWaitMs }) },
  );
  if (staged.outcome === 'refused') return { ok: false, reason: staged.reason };
  if (staged.receipt.existing) {
    // Admission still decides whether the file at the name is this message's record: `ensureRecord`
    // reads it and, while the name is held, writes nothing.
    const held = ensureRecord(dropDir, signed);
    if (!held.ok) return { ok: false, reason: held.reason };
    return { ok: true, path: held.path, existing: true, record, signed };
  }
  return { ok: true, path: staged.receipt.copy ?? join(recordDir ?? dropDir, payload.id), record, signed };
}

/** Stages a record the asking principal already signed, through the same durable copy the
 *  command's send uses. It does not call the checkout message key. */
export async function stageSignedDrop(
  dropDir: string,
  signed: SignedRecord,
  home: string,
  now: () => Date,
  project: string,
): Promise<RecordWritten> {
  return stageSendRecord(dropDir, signed.payload, home, now, project, signed);
}

/**
 * Stages the record and, for the callers that transport it without walking the cascade, posts
 * the arrival to the receiving seat's adapter and announces it, in that order. The order is what
 * makes one wake: the post takes the record's claim and decides who posts, a 2xx ends the claim
 * as the mark the bus skips, and only then is the arrival announced. A failed post releases the
 * claim, so the bus and the seat's pull still carry the fallback; a post whose fate is unknown
 * leaves the claim in `sent`, so the record is reported rather than posted a second time. A
 * record whose name already existed is left exactly as it was.
 *
 * The post is one signed event in the receiving team's log (`webhook.posted`), beside the
 * staging's own; `project` is that team's project, as `stageSendRecord` takes it.
 */
async function writeSendRecord(dropDir: string, payload: RecordPayload, home: string, now: () => Date, report: Report, project: string): Promise<RecordWritten> {
  const written = await stageSendRecord(dropDir, payload, home, now, project);
  if (!written.ok || written.existing === true) return written;
  const posted = await postArrivalNow(dropDir, payload, written.signed, home, now, project);
  if (posted.kind !== 'none') {
    report.webhookPost = posted;
    const fields: StepFields = {
      store: { project, root: payload.root, home },
      id: payload.id,
      session: payload.session,
      from: payload.from,
      to: payload.to,
      thread: payload.thread,
      ts: now().toISOString(),
    };
    webhookStep(
      fields,
      posted.kind === 'posted' ? { kind: 'posted', ms: posted.ms } : { kind: posted.kind, reason: posted.reason },
    );
    noteLateWebhook(posted, fields, (ms) => {
      appendHistory(project, payload.root, home, {
        ts: now().toISOString(),
        from: payload.from,
        to: payload.to,
        body: payload.body,
        id: payload.id,
        thread: payload.thread,
        outcome: 'delivered (late)',
        ms,
        via: 'webhook',
      });
    });
  }
  await announceArrival(payload);
  return written;
}

/** Source: lead corrective instruction, 2026-11-11: reuse ARRIVAL_NUDGE_MS for
 * held notices, retaining this existing best-effort arrival-nudge bound. */
export const ARRIVAL_NUDGE_MS = 250;

/**
 * Tells the project's event bus that a signed record has landed, so a seat subscribed to it (the
 * serving inbox's channel, a watch) reads that one record now instead of on its next poll, and a
 * seat with an event adapter is posted within seconds. The nudge names the record and carries
 * nothing else: the bus re-reads the signed file and verifies it before it raises the arrival,
 * so a missing or unsigned record delivers nothing. Best effort: no bus, a refusal or a slow
 * answer leaves the send exactly as it was, and the reader's own poll still finds the record.
 */
export async function announceArrival(
  payload: RecordPayload, remainingMs = ARRIVAL_NUDGE_MS,
): Promise<BusNudgeSent['kind'] | 'skipped' | 'error'> {
  const deadlineMs = Math.floor(Math.min(ARRIVAL_NUDGE_MS, remainingMs));
  if (deadlineMs <= 0) return 'skipped';
  try {
    // Only the line has to reach the bus; its answer is never read here (`nudgeBusNoWait`).
    const result = await nudgeBusNoWait(
      payload.root,
      { session: payload.session, seat: payload.to, record_id: payload.id },
      { deadlineMs },
    );
    return result.kind;
  } catch {
    // The announcement is an optimisation; the record is already where its reader looks.
    return 'error';
  }
}

async function handOff(
  storeProject: string,
  storeRoot: string,
  from: string,
  to: Aim,
  payload: RecordPayload,
  admission: Admission,
  fallback: readonly PendingNativeFallbackLeg[],
  dropDir: string,
  host: SendHost,
  report: Report,
): Promise<HandOff> {
  if (!admission.ok) return { kind: 'refused', why: 'the send was not admitted' };
  const body = payload.body;
  const found = findAgent(host, to.session, to.seat);
  if (!found.ok) return { kind: 'fallback', reason: found.reason };
  const at = socketPathFor(host, to, found.pane);
  if (at === null) return { kind: 'fallback', reason: noSocketReason(host) };
  if (at.kind === 'stale') return { kind: 'fallback', reason: staleSocketReason(to, at.path, host.home) };
  const id = host.newId?.() ?? randomUUID();
  if (!PENDING_ID.test(id)) {
    return { kind: 'refused', why: 'the handoff id is not a UUID; no pending record was written and nothing was sent' };
  }
  const nonce = nativeNonceOf(id);
  // The native leg's own body carries the handoff's nonce on its header line; the record is
  // that same message, so the receiver reads in `team messages` what the transport carried.
  const stamped = stampHandoffNonce(body, nonce);
  // The handoff mints its own id. A first message is its own thread, so the thread follows the
  // id the record is written under; a reply's thread is the first message's, unrelated to this id.
  const thread = payload.thread === payload.id ? id : payload.thread;
  const pending: PendingNative = {
    v: 1,
    id,
    nonce,
    ts: host.now().toISOString(),
    from,
    from_id: senderIdOf(admission),
    to: to.seat,
    to_id: to.agentId,
    team: teamIdOf(to.root),
    session: to.session,
    cli: to.cli,
    pane: found.pane,
    address: `uds:${at.path}`,
    rule: admission.rule,
    project: to.project,
    root: to.root,
    thread,
    ...(to.sentAs !== null ? { spec: to.sentAs.spec, resolved: to.sentAs.resolved } : {}),
    ...(payload.subject === undefined ? {} : { subject: payload.subject }),
    fallback: [...fallback],
    body: stamped,
  };
  // The signed record the native leg transports, under the handoff's own id: the receiver can
  // read the message before the sender's own SendMessage carries the line, and a handoff that
  // expires leaves the message where `team messages` reads it.
  const signed = await writeSendRecord(
    dropDir,
    { ...payload, id, body: stamped, thread, at: host.now().toISOString() },
    host.home,
    host.now,
    report,
    to.project,
  );
  if (!signed.ok) {
    return { kind: 'refused', why: `the record could not be written (${signed.reason}); nothing was sent` };
  }
  // E7b revision 3 (carrier 1): a stamped send's handoff waits only under the stamped tree.
  const written = writePending(storeProject, storeRoot, host.home, pending, isStampedPayload(payload));
  if (!written.ok) {
    return { kind: 'refused', why: `the native handoff could not be written down (${written.reason}); nothing was sent` };
  }
  return { kind: 'handed', record: pending };
}

/** The handoff's own exit: the next call is the sender's, and the confirm line is the receipt.
 *  Nothing was delivered by this run; exit 0, always. */
function handed(io: Io, dir: string, who: string, seat: string, record: PendingNative, host: SendHost, report: Report): number {
  report.sent = record.id;
  const line = `team send --confirm ${record.id}`;
  const summary = `${seat}: native: nothing was sent; make the call with your own SendMessage, then record it`;
  logLine(dir, 'send', who, `${seat}: native handoff ${record.id} (${record.address})`, host.now());
  if (report.json) {
    writeAction(io, report, {
      status: 'native',
      summary,
      channel: 'native',
      to: record.address,
      confirm: line,
      message: record.body,
    });
  } else {
    const body = record.body.endsWith('\n') ? record.body : `${record.body}\n`;
    openText(io, report);
    io.stdout(
      `${summary}\n` +
        `to: ${record.address}\n` +
        `message:\n${body}` +
        `${line}\n`,
    );
  }
  return 0; // exit: send.native
}

/**
 * `team send --record <seat> --channel native --ms <N>`: the sender delivered with its own tool
 * — a Claude Code seat's cross-session message — and this writes the one history line every
 * other outcome gets, with the span the sender measured. Nothing is delivered here: no drop
 * file, no frame, no pane, and no socket is ever opened. The seat is named by the option, so
 * the positionals are the body, not the seat.
 *
 * Everything the record claims is judged first, and judged exactly as a plain send's target is:
 * the caller and its placement, the recipient's registry record, admission over the same
 * records with the grant store last (the prologue below is `runSend`'s own, step for step). A
 * native delivery must not become a way around the rules — only around the transport.
 */
function recordRun(args: Args, io: Io, host: SendHost, json: boolean): number {
  const seatName = args.values.record as string;
  const report: Report = { json, seat: seatName, sent: null, project: null, session: null };
  const channel = args.values.channel;
  const msRaw = args.values.ms;
  const file = args.values.file;
  if (args.flags.has('wait') || args.values.timeout !== undefined) {
    return usage(io, '--wait and --timeout are not meaningful with --record: nothing is delivered here', report);
  }
  if (channel === undefined) return usage(io, `--record needs --channel ${NATIVE_CHANNEL}`, report);
  if (channel !== NATIVE_CHANNEL) {
    return usage(io, `--channel takes ${NATIVE_CHANNEL} (got "${channel}"): the other channels send themselves`, report);
  }
  if (msRaw === undefined) {
    return usage(io, '--record needs --ms <N>: the span the sender measured, in whole milliseconds', report);
  }
  const ms = /^\d+$/.test(msRaw) ? Number(msRaw) : -1;
  if (ms < 0 || !Number.isSafeInteger(ms)) {
    return usage(io, `--ms takes a whole number of milliseconds (got "${msRaw}")`, report);
  }
  if (file !== undefined && args.rest.length > 0) {
    return usage(io, 'a message and --file cannot both be given', report);
  }
  let body: string;
  if (file !== undefined) {
    try {
      body = readFileSync(resolve(io.cwd, file), 'utf8');
    } catch {
      return configuration(io, `the message file cannot be read: ${file}`, report);
    }
  } else if (args.rest.length > 0) {
    body = args.rest.join(' ');
  } else {
    // The sender's text travelled in its own tool's call; the record says so rather than
    // inventing one.
    body = NATIVE_BODY_MARKER;
  }
  if (body.trim() === '') return usage(io, 'the message is empty', report);

  const pro = prologue(io, host, seatName);
  if ('ended' in pro) {
    if (pro.ended === 'configuration') return configuration(io, pro.message, report);
    return refuse(io, pro.dir, pro.who, pro.reason, host, report);
  }
  const { team, root, dir, fileTeamId, loaded, caller, who, from, standing, hit } = pro;
  // The same identity a delivered send writes: a recorded delivery is history in the receiving
  // team's store too, and a reader there must not take a shared seat name for its own.
  report.from_team = fileTeamId;
  let to: Aim;
  let admission: Admission;
  if (hit === null) {
    const placement = placementProblemOf(caller, standing);
    if (placement) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'placement', seatName, host.now());
      return refuse(io, dir, who, placement, host, report);
    }
    // A bare nickname the registry cannot answer is still a declared seat's nickname: the word
    // its signed record sets, or the file's where it sets none, maps it, and the rules judge the
    // seat it names, never the human name the caller wrote.
    const named = declaredSeatNamed(host.home, root, team, seatName);
    if (named.error !== undefined) return configuration(io, `${seatName}: ${named.error}`, report);
    const configured = named.seat ?? temporarySeatOf(dir, team, seatName);
    const seat = configured === undefined ? seatName : configured.name;
    admission = admissionOf(caller, team, null, seat, host.home, fileTeamId, () => host.now(), standing, undefined, watchContext(host, root), daemonContext(host, root), host, dir);
    if (!admission.ok) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'admission', seat, host.now());
      return refuseAdmission(io, dir, who, admission, host, report);
    }
    if (!configured) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'admission', seat, host.now());
      return refuse(io, dir, who, `${seatName}: it is not a declared seat; the file's seats are ${seatList(team)}`, host, report);
    }
    to = { seat, agentId: null, session: team.session, cli: configured.cli, address: null, sentAs: null, dir, project: team.project, root, cross: false };
  } else {
    admission = admissionOf(caller, team, hit, seatName, host.home, fileTeamId, () => host.now(), standing, undefined, watchContext(host, root), daemonContext(host, root), host, dir);
    if (!admission.ok) {
      raiseSecurityRefusal(team, root, host.home, dir, caller, 'admission', seatName, host.now());
      return refuseAdmission(io, dir, who, admission, host, report);
    }
    // A resolved spec is addressed by its record: its session and its CLI, under the receiving
    // team's own folder. Nothing is delivered here, so no pane is read.
    const cross = hit.team.root !== root;
    to = {
      seat: hit.agent.reach.seat,
      agentId: hit.agent.id,
      session: hit.agent.reach.session,
      cli: hit.agent.cli,
      address: hit.agent.reach.address,
      // The form the caller wrote, kept beside the seat it resolved to: a `@<nickname>`, a seat
      // or nickname at a team, `lead@<team>`, or an agent id. A plain seat names itself and adds nothing.
      sentAs: seatName === hit.agent.reach.seat ? null : { spec: seatName, resolved: hit.agent.id },
      dir: cross ? join(hit.team.root, '.agents') : dir,
      project: hit.team.project,
      root: hit.team.root,
      cross,
    };
  }
  const ownSeat = selfAddressed(caller, seatName, to, root);
  if (ownSeat !== null) return refuse(io, dir, who, ownSeat, host, report);
  report.seat = to.seat;
  report.project = to.project;
  report.session = to.session;
  // What every history line this run writes keeps of the address: the form as written and the
  // registry id it resolved to, when the caller wrote a form rather than the seat's own name.
  const sentAs = to.sentAs === null ? {} : to.sentAs;
  // A stopped seat takes no record either: the same file read and the same refusal as a real
  // send, before a dry run or a history line exists. `--record` reaches here before the
  // delivery path's own check.
  const receiving = to.cross ? readTeamConfigForMail(to.root, { home: host.home }) : loaded;
  const declared = receiving.ok ? receiving.team.seats.find((seat) => seat.name === to.seat) : undefined;
  if (declared?.stopped === true) return stoppedSeat(io, dir, who, to.seat, host, report);
  const msgId = randomUUID();
  if (args.flags.has('dry-run')) return recordDryRun(io, to.seat, ms, report);
  const written = appendHistory(to.project, to.root, host.home, {
    ts: host.now().toISOString(),
    from,
    to: to.seat,
    ...sentAs,
    ...historySender(report),
    body,
    id: msgId,
    outcome: 'delivered',
    ms,
    via: NATIVE_CHANNEL,
  });
  if (!written.ok) return refuse(io, dir, who, `the delivery could not be recorded: ${written.reason}`, host, report);
  logLine(to.dir, 'send', who, `${to.seat}: recorded (native, ${String(ms)} ms)`, host.now());
  return recorded(io, to.seat, ms, msgId, report);
}

/** The native delivery is in the history: one line, `via: native`, the sender's own span. Exit
 *  0, always. */
function recorded(io: Io, seat: string, ms: number, id: string, report: Report): number {
  report.sent = id;
  const summary = withId(`${seat}: recorded (native, ${String(ms)} ms)`, report);
  if (report.json) {
    writeAction(io, report, { status: 'recorded', summary, channel: 'native' });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.recorded
}

/** What --record would write, with nothing written and nothing read: the run's own wording.
 *  Exit 0, always. */
function recordDryRun(io: Io, seat: string, ms: number, report: Report): number {
  const summary = `${seat}: would record (native, ${String(ms)} ms); nothing was written`;
  const plan: PlanStep[] = [{ step: 'record', seat, detail: `native delivery, ${String(ms)} ms; nothing was written`, prefix: '+' }];
  if (report.json) {
    writeAction(io, report, { status: 'dry-run', summary, dryRun: true, channel: null, plan });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.record-dry-run
}

/**
 * `team send --confirm <id>`: the half the handoff printed. The pending record is read from the
 * caller's own project state, and the caller must be the sender it names, standing where the
 * handoff judged it. The pair, the body and the address are the record's own: a confirm cannot
 * substitute a recipient or a message a later rule would not have admitted. The record is taken
 * atomically before the one history line is written — outcome delivered, via native, the span
 * from the handoff to this call — so two confirms of one id never both record it; a history
 * write that fails puts the record back.
 */
async function confirmRun(args: Args, io: Io, host: SendHost, json: boolean): Promise<number> {
  const id = args.values.confirm as string;
  const report: Report = { json, seat: null, sent: null, project: null, session: null };
  if (args.flags.has('wait') || args.values.timeout !== undefined) {
    return usage(io, '--wait and --timeout are not meaningful with --confirm: nothing is delivered here', report);
  }
  if (args.values.record !== undefined || args.values.channel !== undefined || args.values.ms !== undefined || args.values.file !== undefined) {
    return usage(io, '--confirm takes no other option: the pending record carries the seat, the body and the span', report);
  }
  if (args.rest.length > 0) return usage(io, '--confirm takes the id the handoff printed and no message', report);
  if (!PENDING_ID.test(id)) return usage(io, `--confirm takes the id a native handoff printed (got "${id}")`, report);

  const loaded = readTeamConfigForMail(io.cwd, { home: host.home });
  if (!loaded.ok) {
    const message = loaded.errors.map((problem) => (problem.line ? `line ${problem.line}: ${problem.message}` : problem.message)).join('; ');
    return configuration(io, message || 'the team file cannot be read', report);
  }
  const { team, root } = loaded;
  const dir = dirname(loaded.path);
  const judged = judgeCallerIn(io, dir, team);
  const { caller } = judged;
  const who = logTag(caller);
  const from = io.general !== undefined ? `client:${io.general.clientId}` : senderLabelOf(caller);
  const read = readPending(team.project, root, host.home, id, host.now());
  if (!read.ok) return refuse(io, dir, who, `${id}: the pending record cannot be read (${read.reason}); nothing was recorded`, host, report);
  if (read.record === null) return refuse(io, dir, who, `${id}: no pending native record holds that id; nothing was recorded`, host, report);
  const record = read.record;
  report.seat = record.to;
  report.project = record.project;
  report.session = record.session;
  const senderHere = caller.kind === 'owner' ? record.from === 'owner' : caller.kind === 'seat' && caller.name === record.from;
  if (!senderHere) {
    return refuse(io, dir, who, `${id}: it was printed for ${record.from}, and this call is ${from}; nothing was recorded`, host, report);
  }
  // The sender stands where the handoff judged it — the owner always does; a seat is the seat it
  // names, in the session judged, on the pane the state records for it, and when the handoff
  // bound a registry agent record (`from_id`), the caller must still stand as that same agent.
  const standing = standingOf(dir, judged.session, caller);
  if (caller.kind === 'seat') {
    const callerRecord = recordFor(host.home, team.session, caller.name);
    if (record.from_id !== null) {
      if (callerRecord === null || callerRecord.id !== record.from_id) {
        const current = callerRecord === null ? 'no running agent record' : `agent ${callerRecord.id}`;
        return refuse(
          io,
          dir,
          who,
          `${id}: it was printed for agent ${record.from_id} (seat ${record.from}), and this call has ${current}; nothing was recorded`,
          host,
          report,
        );
      }
    }
    if (callerRecord !== null) {
      const identity = recordIdentityProblem(caller, callerRecord, standing, host, dir);
      if (identity !== null) return refuse(io, dir, who, identity, host, report);
    }
  }
  const placement = placementProblemOf(caller, standing);
  if (placement !== null) return refuse(io, dir, who, placement, host, report);
  // The span the handoff measured, from the record's own clock to this run's: the host's clock,
  // so a test or the docs runner reads a fixed count.
  const ms = Math.max(0, host.now().getTime() - Date.parse(record.ts));
  if (args.flags.has('dry-run')) return recordDryRun(io, record.to, ms, report);
  // `delivered` is earned only when the recipient's transcript shows this handoff's nonce,
  // verified through the same stripped-row check the typed leg uses for a drop id. Without it,
  // the confirm records `sent (unconfirmed)`, never `delivered`.
  const found = findAgent(host, record.session, record.to);
  const pane = found.ok ? found.pane : record.pane;
  const screen = host.native.paneText?.(record.session, pane) ?? null;
  const verified =
    screen !== null &&
    showsTranscriptToken(screen, record.nonce, `team send --confirm ${record.id}`);
  const outcome: 'delivered' | 'sent (unconfirmed)' = verified ? 'delivered' : 'sent (unconfirmed)';
  // An unconfirmed confirm appends the receiving seat's class, read from the receiving team's
  // own records: the sender learns whether the seat is woken, holds the message between turns,
  // or reads it at its next turn. A verified delivery needs none. A webhook-only route reads as
  // queued whatever the bus is doing now: the send's own webhook leg posts it, and the bus
  // carries the same arrival after the send returns.
  if (outcome === 'sent (unconfirmed)') {
    const receiving = readTeamConfigForMail(record.root, { home: host.home });
    const receivingSeat = receiving.ok ? receiving.team.seats.find((seat) => seat.name === record.to) : undefined;
    const unconfirmedWords = deliveryWordsOf({
      dir: join(record.root, '.agents'),
      root: record.root,
      session: record.session,
      seat: record.to,
      ...(receivingSeat === undefined ? {} : { declared: receivingSeat }),
      home: host.home,
    });
    report.deliveryClass = unconfirmedWords.cls;
    report.deliveryWords = unconfirmedWords.words;
  }
  // Take before writing: only the confirm that renamed the record writes the line.
  const taken = takePending(team.project, root, host.home, id);
  if (!taken.ok) return refuse(io, dir, who, `${id}: ${taken.reason}`, host, report);
  const sentAs = record.spec !== undefined && record.resolved !== undefined
    ? { spec: record.spec, resolved: record.resolved }
    : {};
  const written = appendHistory(record.project, record.root, host.home, {
    ...(taken.stamped ? { stamped: true as const } : {}),
    ts: host.now().toISOString(),
    from: record.from,
    to: record.to,
    ...sentAs,
    // The confirm runs in the sender's checkout, so `root` is the team the sender stands in —
    // the receiving team's own root is the record's. The line needs the sender's.
    from_team: teamIdOf(root),
    body: record.body,
    id: record.id,
    // A handoff written before the thread spine carries none; its own id opens the thread.
    thread: record.thread ?? record.id,
    outcome,
    ms,
    via: NATIVE_CHANNEL,
  });
  if (!written.ok) {
    restoreTaken(taken.taken, team.project, root, host.home, id);
    return refuse(io, dir, who, `the delivery could not be recorded: ${written.reason}`, host, report);
  }
  dropTaken(taken.taken);
  logLine(join(record.root, '.agents'), 'send', who, `${record.to}: ${outcome} (native, ${String(ms)} ms)`, host.now());
  return confirmed(io, record.to, ms, record.id, outcome, report);
}

/** The confirm wrote the one history line the handoff promised: `delivered` when the recipient's
 *  transcript showed the handoff's nonce, `sent (unconfirmed)` otherwise. Exit 0, always. */
function confirmed(
  io: Io,
  seat: string,
  ms: number,
  id: string,
  outcome: 'delivered' | 'sent (unconfirmed)',
  report: Report,
): number {
  report.sent = id;
  const summary = withId(withDelivery(`${seat}: ${outcome} (native, ${String(ms)} ms)`, report), report);
  if (report.json) {
    writeAction(io, report, { status: outcome, summary, channel: 'native' });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.confirmed
}

/** The typed leg's daemon answer, as the fallback episode records the typed route. A trigger
 *  the daemon saw the seat take is a delivery of the transport — the read receipt is a later,
 *  separate signal. */
function noteDaemonOutcome(note: WalkNote | null, res: DaemonSendResponse, at: Date, startedAt: number): void {
  if (note === null) return;
  if (res.outcome === 'delivered' || res.outcome === 'answered') {
    note(walkAttempt('typed', 'delivered', false, at, startedAt));
    return;
  }
  // The daemon took the send into the seat's FIFO queue and will deliver it when the seat is
  // free: the typed route has carried it, and no leg behind it is tried. The delivery's own
  // receipt is the daemon's history line when it lands.
  if (res.outcome === 'queued') {
    note(walkAttempt('typed', 'delivered', false, at, startedAt));
    return;
  }
  // The typed wake was handed to the daemon's child: the daemon's route carried the send, and
  // the child's walk is its delivery. The episode records the route taken, never a delivery, and
  // the typed step is the child's own — the daemon files it in the receiving store after this run
  // has exited, so this step must not take the typed record id.
  if (res.outcome === 'handed') {
    note(walkAttempt('daemon', 'pending', false, at, startedAt, { reason: 'handed to the daemon for a typed wake; outcome pending' }));
    return;
  }
  const outcome: AttemptOutcome =
    res.outcome === 'held' || res.outcome === 'timeout' || res.outcome === 'unreachable' || res.outcome === 'refused'
      ? res.outcome
      : 'refused';
  note(walkAttempt('typed', outcome, false, at, startedAt, { reason: res.detail }));
}

async function finishDaemonSend(
  io: Io,
  dir: string,
  who: string,
  seatName: string,
  timeoutS: number,
  host: SendHost,
  report: Report,
  res: DaemonSendResponse,
  startedAt: number,
  /** How the send reached the seat, for the outcome line (the fallback's own reason). */
  note?: string,
): Promise<number> {
  report.sent = res.id;
  if (res.outcome === 'delivered') {
    // The daemon's own word for a trigger the seat took. It is a trigger sent, not a message
    // read: no signed receipt has come back, so the sender's line says `sent (unconfirmed)`.
    // The daemon's typed leg moved any unsent text too: its receipt belongs on the same line.
    const notes = [TRIGGER_TAKEN_NOTE, note, res.draft].filter((one): one is string => one !== undefined);
    const ms = host.now().getTime() - startedAt;
    return sentUnconfirmed(io, seatName, report, ms, 'typed', notes.length === 0 ? undefined : notes.join('; '));
  }
  if (res.outcome === 'answered') return answered(io, seatName, { reply: res.reply, msg_id: res.reply_id }, report);
  if (res.outcome === 'handed') return handedTypedWake(io, seatName, res.id, host, report, startedAt, { dropPath: res.drop_path, dir });
  if (res.outcome === 'queued') {
    // The receiver was busy when the send reached the daemon: the signed copy is stored and the
    // message holds one place in that seat's FIFO, so the sender is answered now instead of
    // waiting for the turn. The delivery receipt is the daemon's history line when the seat
    // frees; the send id is the same one on both.
    setLegState(report, 'typed', 'queued');
    return queuedBusy(io, dir, who, seatName, 'typed', res.id, null, host, report, startedAt);
  }
  if (res.outcome === 'timeout') return timedOut(io, seatName, timeoutS, report);
  if (res.outcome === 'held') return held(io, dir, who, seatName, res.detail, host, report);
  if (res.outcome === 'unreachable') return unreachable(io, dir, who, seatName, res.detail, host, report);
  if (res.outcome === 'not-submitted') {
    const result: DeliverResult = { outcome: 'not-submitted', tries: res.tries, ...(res.box === null ? {} : { box: res.box }) };
    // The daemon keeps no pending record in the folder a watch scans, so this line promises no
    // retry: it names the drop and stops there.
    const where = `the drop file is at ${res.drop_path}${res.draft === undefined ? '' : `; ${res.draft}`}`;
    return notSubmitted(io, dir, who, seatName, result, where, host, report);
  }
  return refuse(io, dir, who, res.detail, host, report);
}

/**
 * The daemon queue's own word, answered by a direct leg: the seat's lock is another command's,
 * so this run types nothing and the signed record it stored is delivered when the seat is free —
 * by the watch's typed retry, the seat's own inbox client, or its drop watcher, which is the leg
 * the record's marker names. An acceptance, never a delivery: no receipt is claimed, and the id
 * on the line is the one the delivery keeps. Exit 0, always — the same word and exit the
 * daemon's queue answers with.
 */
function queuedBusy(
  io: Io,
  dir: string,
  who: string,
  seatName: string,
  leg: 'typed' | 'drop',
  msgId: string,
  /** The lock's holder, when this process met one; null for the daemon's own queue, which
   *  keeps the message itself and writes its own log line. */
  held: LockHolder | null,
  host: SendHost,
  report: Report,
  startedAt: number,
): number {
  report.sent = msgId;
  if (held !== null) {
    const why = `another command holds the seat (${holderText(held)})`;
    logLine(dir, 'send', who, `${seatName}: queued (receiver busy) (${leg}; ${why}; id ${msgId})`, host.now());
  }
  const ms = host.now().getTime() - startedAt;
  const summary = withId(withDelivery(`${seatName}: queued (receiver busy) (${leg}, ${String(ms)} ms; id ${msgId})`, report), report);
  if (report.json) {
    writeAction(io, report, { status: 'queued (receiver busy)', summary, channel: leg });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.queued
}

/** The send daemon took the typed wake: the staged message is in its store and its wake child
 *  owns the screen walk. The send waits a short while for the child's outcome — the wake marker
 *  beside the stored copy turns `sent` when the line landed, and is given back when a guard or
 *  the walk refused — and says which, so a wake that cannot land is never left "pending" with
 *  nobody told (2026-11-13: six sends sat pending on seats the daemon never typed into). With no
 *  outcome inside the window it says that, and that the message waits in the inbox. Exit 0 for
 *  delivered or still running, 1 for a wake that did not land (the message is kept). */
async function handedTypedWake(
  io: Io,
  seatName: string,
  msgId: string,
  host: SendHost,
  report: Report,
  startedAt: number,
  where: { dropPath?: string; dir?: string } = {},
): Promise<number> {
  report.sent = msgId;
  const waitMs = host.handedWaitMs ?? 0;
  let outcome: 'delivered' | 'failed' | 'pending' = 'pending';
  let why: string | undefined;
  if (waitMs > 0 && where.dropPath !== undefined) {
    const marker = wakePath(dirname(where.dropPath), basename(where.dropPath));
    const deadline = Date.now() + waitMs;
    for (;;) {
      const mark = wakeMarkAt(marker);
      if (mark !== null && mark.state !== 'reserved') { outcome = 'delivered'; break; }
      if (mark === null && !existsSync(marker)) { outcome = 'failed'; break; }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (outcome === 'failed') {
      why = readWakeResult(wakeResultPath(dirname(where.dropPath), basename(where.dropPath)), msgId)?.reason;
    }
  }
  const ms = host.now().getTime() - startedAt;
  const summary = withId(
    outcome === 'delivered'
      ? `${seatName}: delivered (typed wake, ${String(ms)} ms; id ${msgId})`
      : outcome === 'failed'
        ? `${seatName}: not delivered: the typed wake did not land${why === undefined ? '' : ` (${why})`}; kept in ${seatName}'s inbox (typed, ${String(ms)} ms; id ${msgId})`
        : waitMs > 0
          ? `${seatName}: no typed-wake outcome after ${String(Math.round(waitMs / 1000))} s; kept in ${seatName}'s inbox, the daemon is still trying (typed, ${String(ms)} ms; id ${msgId})`
          : `${seatName}: handed to the daemon for a typed wake; outcome pending (typed, ${String(ms)} ms; id ${msgId})`,
    report,
  );
  if (report.json) {
    writeAction(io, report, {
      status: outcome === 'delivered' ? 'delivered' : outcome === 'failed' ? 'queued, not woken' : 'handed to the daemon for a typed wake',
      summary,
      channel: 'typed',
    });
  } else {
    openText(io, report);
    if (outcome === 'failed') io.stderr(`team send: ${summary}\n`);
    else io.stdout(`${summary}\n`);
  }
  return outcome === 'failed' ? 1 : 0; // exit: send.handed
}

type ThreadReply = { reply: string; msg_id: string };

const THREAD_RECORD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function sameCheckout(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return left === right;
  }
}

function peelSenderHeader(body: string): string {
  const split = body.indexOf('\n\n');
  if (split > 0 && body.startsWith('from ') && body.slice(0, split).includes(' — admitted by: ')) {
    return body.slice(split + 2);
  }
  return body;
}

/**
 * Looks across the session's transport tree (`<root>/.agents/send-drops/<session>/<seat>/<id>`)
 * for the first verified message record on `sentPayload.thread` other than `sentPayload.id`.
 */
function findThreadReply(
  roots: readonly { root: string; session: string }[],
  sentPayload: RecordPayload,
  home: string,
): ThreadReply | null {
  const keyState = messageKeyState(home);
  if (keyState.kind !== 'key') return null;
  const hits: { at: number; id: string; body: string }[] = [];
  // E7b revision 3: both trees of each session (src/queue/mail-tree.ts).
  for (const { root, session, tree } of roots.flatMap((place) => (['legacy', 'stamped'] as const).map((tree) => ({ ...place, tree })))) {
    const sessionDir = sessionMailDir(root, session, tree);
    let seats: string[];
    try {
      seats = readdirSync(sessionDir).sort();
    } catch {
      continue;
    }
    for (const seat of seats) {
      if (!THREAD_RECORD_NAME.test(seat)) continue;
      const seatDir = join(sessionDir, seat);
      let names: string[];
      try {
        names = readdirSync(seatDir).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        if (!THREAD_RECORD_NAME.test(name) || isRecordSidecarName(name) || name.startsWith('work-')) continue;
        const looked = readRecord(join(seatDir, name));
        if (!looked.ok || looked.record === null) continue;
        const payload = looked.record.payload;
        if (payload.thread !== sentPayload.thread || payload.id === sentPayload.id) continue;
        if (payload.session !== session || !sameCheckout(payload.root, root)) continue;
        if (!verifyRecord(looked.record, keyState.key)) continue;
        const at = Date.parse(payload.at);
        hits.push({ at: Number.isFinite(at) ? at : 0, id: payload.id, body: peelSenderHeader(payload.body) });
      }
    }
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => (a.at - b.at) || a.id.localeCompare(b.id));
  const first = hits[0] as { at: number; id: string; body: string };
  return { reply: first.body, msg_id: first.id };
}

/**
 * Waits up to `timeoutMs` for a verified reply record on `sentPayload.thread`, looking once,
 * then every `pollMs`. A timeout of zero is the one look and no wait at all.
 */
/** The receiving team's lead seat, whose clearance settles a stamped record; null when unread. */
function leadAt(root: string, home: string): string | null {
  try {
    const loaded = readTeamConfigForMail(root, { home });
    return loaded.ok && loaded.team.orchestrator !== '' ? loaded.team.orchestrator : null;
  } catch {
    return null;
  }
}

/** A stamped record's settlement other than a reply, as `--wait` reports it (§3). */
type SettledReport = { kind: 'acked' } | { kind: 'cleared'; by: string };

async function awaitThreadReply(
  roots: readonly { root: string; session: string }[],
  sentPayload: RecordPayload,
  home: string,
  timeoutMs: number,
  pollMs = INBOX_POLL_MS,
  /** A stamped record's settlement: the wait ends on it too. */
  settled?: () => SettledReport | null,
): Promise<ThreadReply | SettledReport | null> {
  const immediate = findThreadReply(roots, sentPayload, home);
  if (immediate !== null) return immediate;
  const first = settled?.() ?? null;
  if (first !== null) return first;
  const deadline = Date.now() + timeoutMs;
  for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) {
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(pollMs, left));
    });
    const found = findThreadReply(roots, sentPayload, home);
    if (found !== null) return found;
    const done = settled?.() ?? null;
    if (done !== null) return done;
  }
  return null;
}

/**
 * Completes a `--wait` send after the receiving seat's delivery leg has written the signed record:
 * waits on the thread for the first verified reply record within `timeoutS` (or `host.waitMs`),
 * records `answered` when a reply arrives, or `timeout` when the window closes with no reply
 * while leaving the thread open for a late reply.
 */
async function finishThreadWait(
  io: Io,
  dir: string,
  root: string,
  who: string,
  from: string,
  project: string,
  session: string,
  seatName: string,
  dropDir: string,
  payload: RecordPayload,
  via: 'socket' | 'typed' | 'drop' | 'mcp-inbox' | 'native' | 'headless-resume' | 'channel' | 'session' | 'webhook',
  timeoutS: number,
  host: SendHost,
  report: Report,
  startedAt: number,
  failures: readonly string[] = [],
  sentAs: SentAs | null = null,
  note?: string,
  extraRoot?: { root: string; session: string },
): Promise<number> {
  const failed = failures.length > 0 ? { failed: [...failures] } : {};
  const roots = extraRoot !== undefined && (!sameCheckout(extraRoot.root, root) || extraRoot.session !== session)
    ? [{ root, session }, extraRoot]
    : [{ root, session }];
  const waitMs = host.waitMs ?? timeoutS * 1000;
  // The Claude adapter §3: a stamped record's wait also ends on its settlement — the recipient's
  // ack or a lead's or the owner's clearance — never on a read, which is only a copy.
  const lead = isStampedPayload(payload) ? leadAt(root, host.home) : null;
  const stampedContext = { to: seatName, root, session, ...(lead === null ? {} : { lead }) };
  const settledNow = isStampedPayload(payload)
    ? (): SettledReport | null => {
        const key = messageKeyState(host.home);
        if (key.kind !== 'key') return null;
        const settled = stampedSettlement(dropDir, payload.id, stampedContext, key.key);
        return settled === null || settled.kind === 'answered' ? null : settled;
      }
    : undefined;
  const raced = await awaitThreadReply(roots, payload, host.home, waitMs, INBOX_POLL_MS, settledNow);
  const found = raced !== null && 'reply' in raced ? raced : null;
  const settledBy = raced !== null && 'kind' in raced ? raced : null;
  if ((via === 'mcp-inbox' || via === 'drop' || via === 'channel') && (found !== null || receiptHeld(dropDir, payload.id, { to: seatName, root, session }, host.home, claimBindingIn(root, session, seatName, payload.id)))) {
    clearPending(dropDir, payload.id);
  }
  const entry = {
    ts: host.now().toISOString(),
    from,
    to: seatName,
    ...(sentAs === null ? {} : sentAs),
    ...historySender(report),
    body: payload.body,
    id: payload.id,
    thread: payload.thread,
  };
  if (found !== null) {
    try {
      const receipt = signReceiptPayload(
        { kind: 'receipt', status: 'replied', id: payload.id, to: seatName, root, session, at: host.now().toISOString() },
        host.home,
      );
      writeReceipt(dropDir, receipt, host.home);
    } catch {
      // A reply record on the thread is the answer even if the receipt sidecar cannot be written.
    }
    appendHistory(project, root, host.home, {
      ...entry,
      outcome: 'answered',
      ...(note !== undefined ? { note } : {}),
      ms: host.now().getTime() - startedAt,
      via,
      ...failed,
    });
    return answered(io, seatName, found, report, via, payload.thread);
  }
  if (settledBy !== null) {
    const outcome = settledBy.kind === 'acked' ? 'delivered (acked)' : `cleared by ${settledBy.by}`;
    logLine(dir, 'send', who, `${seatName}: ${outcome}`, host.now());
    appendHistory(project, root, host.home, { ...entry, outcome, ...(note !== undefined ? { note } : {}), ms: host.now().getTime() - startedAt, via, ...failed });
    const summary = withId(`${seatName}: ${outcome}`, report);
    if (report.json) writeAction(io, report, { status: 'delivered', summary, channel: via, thread: payload.thread });
    else {
      openText(io, report);
      io.stdout(`${summary}\n`);
    }
    return 0;
  }
  logLine(dir, 'send', who, `${seatName}: timeout (sent, no reply on the thread within ${String(timeoutS)}s; the thread stays open)`, host.now());
  appendHistory(project, root, host.home, {
    ...entry,
    outcome: 'timeout',
    ...(note !== undefined ? { note } : {}),
    ms: host.now().getTime() - startedAt,
    via,
    ...failed,
  });
  return timedOut(io, seatName, timeoutS, report);
}

type Found = { ok: true; pane: string } | { ok: false; kind: 'unreachable' | 'refused'; reason: string };

function grokWakeTarget(dir: string, session: string, seat: string, owner: TypedPaneSources) {
  const held = seatStateOf(dir, session, seat);
  const pane = held?.pane;
  const launch = held?.launched?.grok;
  if (pane === undefined || launch === undefined) {
    return { ok: false as const, kind: 'unreachable' as const, reason: 'no recorded sandboxed Grok launch' };
  }
  const prove = (current: SeatState | undefined) => grokWakePaneProof(current, launch, seat, pane, session, owner);
  const proof = prove(held);
  return proof.ok ? { ok: true as const, pane, prove } : { ok: false as const, kind: 'unreachable' as const, reason: proof.why };
}

/** The one live agent of this name, or why the send cannot use a pane. */
function findAgent(host: SendHost, session: string, seatName: string): Found {
  // Partial hosts cannot prove a pane usable; leave its delivery legs unavailable.
  if (typeof host.agents !== 'function' || typeof host.processInfo !== 'function') {
    return { ok: false, kind: 'unreachable', reason: 'the send host cannot read a pane' };
  }
  const agents = host.agents(session);
  if (agents === null) return { ok: false, kind: 'unreachable', reason: `the session "${session}" could not be read` };
  const named = agents.filter((agent) => agent.name === seatName);
  if (named.length === 0) return { ok: false, kind: 'unreachable', reason: 'no live agent carries that name in the session' };
  if (named.length > 1) return { ok: false, kind: 'refused', reason: `${seatName}: herdr lists more than one agent of this name; nothing was sent` };
  return { ok: true, pane: (named[0] as { pane: string }).pane };
}

/** What storing a record in the seat's own drop folder took. The caller owns the ending and
 *  releases the lock after it. `busy` is another command holding the seat — its pid and the start
 *  its token records — and nothing was written here, so the leg's own queued answer (which writes
 *  the record without that lock) is the caller's. */
type DropStore =
  | { ok: true; release: () => void }
  | { ok: false; busy: number; startedAt: number | null }
  | { ok: false; reason: string };

/**
 * The drop leg's storage half, under the seat lock: the seal, the signed record written whole,
 * the durable copy confirmed, the pending marker beside it and the log line. `heldReason` is what
 * the walk's episode records for the copy this leg stored.
 */
async function storeDropRecord(
  dir: string,
  who: string,
  session: string,
  seatName: string,
  dropDir: string,
  payload: RecordPayload,
  from: string,
  host: SendHost,
  report: Report,
  /** The address as written, when it was a form: the pending marker carries it beside the seat. */
  sentAs: SentAs | null,
  /** The receiving pane is a human's: a person reads the drop and writes no receipt. */
  human: boolean,
  startedAt: number,
  note: WalkNote,
  heldReason: string,
  /** The receiving team's project: the store key its record's step events are filed under. */
  project: string,
  staged?: RecordWritten | null,
): Promise<DropStore> {
  const lock = acquireSeatLock(dir, session, seatName);
  if (!('release' in lock)) return { ok: false, busy: lock.held, startedAt: lock.startedAt };
  try {
    try {
      sealDropTree(dir, session, seatName);
    } catch {
      note(walkAttempt('drop', 'refused', false, host.now(), startedAt, { reason: 'the record could not be written' }));
      lock.release();
      return { ok: false, reason: 'the record could not be written' };
    }
    const written = staged !== undefined
      ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
      : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
    if (!written.ok) {
      note(walkAttempt('drop', 'refused', false, host.now(), startedAt, { reason: `the record could not be written (${written.reason})` }));
      lock.release();
      return { ok: false, reason: `the record could not be written (${written.reason})` };
    }
    if (staged === undefined) {
      // The drop leg's one route attempt when the caller did not already stage the durable copy.
      const attempt = await relayDeliver(
        { route: 'durable-copy', copy: { dir: dropDir, name: payload.id } },
        { id: payload.id, record: written.record },
        { now: host.now },
      );
      if (attempt.outcome === 'refused') {
        note(walkAttempt('drop', 'refused', false, host.now(), startedAt, { reason: attempt.reason }));
        lock.release();
        return { ok: false, reason: `the record could not be written (${attempt.reason})` };
      }
    }
    // A durable copy with no seat woken is the walk's last route's `held`: the episode counts it
    // so the delayed escalation can name a message nothing live ever took.
    note(walkAttempt('drop', 'held', false, host.now(), startedAt, { reason: heldReason }));
    if (!human) {
      // Written before the send returns: a watcher that reads the drop a moment later still finds
      // the marker the receipt promotes, and a process that dies here leaves the watch its record.
      markPending(dropDir, {
        ts: host.now().toISOString(),
        from,
        to: seatName,
        ...(sentAs === null ? {} : sentAs),
        body: payload.body,
        id: payload.id,
        leg: 'drop',
      });
    }
    logLine(dir, 'send', who, `${seatName}: sent to its drop folder (drop ${String(payload.body.length)} characters); no read receipt yet`, host.now());
    report.sent = payload.id;
    return { ok: true, release: () => { lock.release(); } };
  } catch (error) {
    lock.release();
    throw error;
  }
}

/**
 * The drop leg: the body is written to the seat's 0600 drop file under the seat lock, and the
 * pane is not touched — no trigger line, no socket frame, no daemon round trip, so no agent has
 * to be live and no screen is read. The receiver finds the file by watching its own drop folder
 * and leaves a receipt beside it when it reads it, so the one thing this leg can say at once is
 * that the file is in place: `sent (unconfirmed)`, exit 0, with `via: drop` on the history line.
 * The marker is what the watch watches for the receipt; a human's drop is read by a person, who
 * writes none, so no marker is left there.
 */
async function deliverDropped(
  io: Io,
  dir: string,
  root: string,
  who: string,
  from: string,
  project: string,
  session: string,
  seatName: string,
  dropDir: string,
  payload: RecordPayload,
  host: SendHost,
  report: Report,
  startedAt: number,
  /** The reasons the legs before this one did not take the send: every history line carries them. */
  failures: readonly string[] = [],
  /** The address as written, when it was a form: every history line carries it beside the seat. */
  sentAs: SentAs | null = null,
  /** The receiving pane is a human's: a person reads the drop and writes no receipt, so no
   *  marker is left for a receipt that is never owed. */
  human = false,
  wait = false,
  timeoutS = 60,
  extraRoot?: { root: string; session: string },
  note: WalkNote = (_attempt) => { /* no episode */ },
  staged?: RecordWritten | null,
  /** The name the console ending prints for the seat: across teams its full `seat@team`
   *  address, so a resolved seat is never mistaken for a second target; else the seat name. */
  label: string = seatName,
): Promise<number> {
  const failed = failures.length > 0 ? { failed: [...failures] } : {};
  const msgId = payload.id;
  const body = payload.body;
  const stored = await storeDropRecord(dir, who, session, seatName, dropDir, payload, from, host, report, sentAs, human, startedAt, note, 'the record is stored; no seat was woken', project, staged);
  if (stored.ok) {
    stored.release();
    // A stamped record's wait ends on its settlement (the Claude adapter §3): the stored copy is
    // the message, and the scheduler's offers follow it.
    if ((human || isStampedPayload(payload)) && wait) {
      return finishThreadWait(io, dir, root, who, from, project, session, seatName, dropDir, payload, 'drop', timeoutS, host, report, startedAt, failures, sentAs, undefined, extraRoot);
    }
    const ms = host.now().getTime() - startedAt;
    // Keeping a copy is not delivery. A person's inbox keeps its existing acceptance;
    // scheduler-owned records are queued, and other agents keep the not-delivered contract.
    appendHistory(project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...(sentAs === null ? {} : sentAs),
      ...historySender(report),
      body,
      id: msgId,
      thread: payload.thread,
      outcome: human ? 'sent (unconfirmed)' : scheduledDeliveryOf(report, host) === null ? 'not delivered' : 'queued, not woken',
      ms,
      via: 'drop',
      ...failed,
    });
    return human ? sentUnconfirmed(io, label, report, ms, 'drop') : notDelivered(io, dir, who, label, 'no live route', host, report);
  }
  if (!('busy' in stored)) {
    return refuse(io, dir, who, `${seatName}: ${stored.reason}; nothing was sent`, host, report);
  }
  // Another command holds the seat, and a held seat is a queue, not a refusal. The drop is a
  // file, not a keystroke: the record and the marker are written without that lock — the id
  // names the file, the seal is idempotent and the relay publishes each name once — and the
  // seat's watcher reads it when the seat is free. An acceptance, never a delivery.
  setLegState(report, 'drop', 'queued');
  try {
    sealDropTree(dir, session, seatName);
  } catch {
    setLegState(report, 'drop', 'refused', 'the record could not be written');
    note(walkAttempt('drop', 'refused', false, host.now(), startedAt, { reason: 'the record could not be written' }));
    return refuse(io, dir, who, `${seatName}: the record could not be written; nothing was sent`, host, report);
  }
  const queuedWrite = staged !== undefined
    ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
    : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
  if (!queuedWrite.ok) {
    setLegState(report, 'drop', 'refused', `the record could not be written (${queuedWrite.reason})`);
    note(walkAttempt('drop', 'refused', false, host.now(), startedAt, { reason: `the record could not be written (${queuedWrite.reason})` }));
    return refuse(io, dir, who, `${seatName}: the record could not be written (${queuedWrite.reason}); nothing was sent`, host, report);
  }
  if (staged === undefined) {
    const queuedAttempt = await relayDeliver(
      { route: 'durable-copy', copy: { dir: dropDir, name: msgId } },
      { id: msgId, record: queuedWrite.record },
      { now: host.now },
    );
    if (queuedAttempt.outcome === 'refused') {
      setLegState(report, 'drop', 'refused', queuedAttempt.reason);
      note(walkAttempt('drop', 'refused', false, host.now(), startedAt, { reason: queuedAttempt.reason }));
      return refuse(io, dir, who, `${seatName}: the record could not be written (${queuedAttempt.reason}); nothing was sent`, host, report);
    }
  }
  note(walkAttempt('drop', 'held', false, host.now(), startedAt, { reason: 'the record is stored; no seat was woken' }));
  if (!human) {
    // The marker is the watcher's receipt record, as on every drop send: this send types
    // nothing. The watch may offer it once, through the guarded wake, when the seat returns
    // to idle, and a receipt still promotes the send once the seat reads the file.
    markPending(dropDir, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      ...(sentAs === null ? {} : sentAs),
      body,
      id: msgId,
      leg: 'drop',
    });
  }
  appendHistory(project, root, host.home, {
    ts: host.now().toISOString(),
    from,
    to: seatName,
    ...(sentAs === null ? {} : sentAs),
    ...historySender(report),
    body,
    id: msgId,
    thread: payload.thread,
    outcome: human ? 'queued (receiver busy)' : scheduledDeliveryOf(report, host) === null ? 'not delivered' : 'queued, not woken',
    ms: host.now().getTime() - startedAt,
    ...failed,
  });
  report.sent = msgId;
  // A stamped record queued behind a busy seat is durable: its wait ends on its settlement (the
  // Claude adapter §3), and no second leg starts.
  if (wait && isStampedPayload(payload)) {
    return finishThreadWait(io, dir, root, who, from, project, session, seatName, dropDir, payload, 'drop', timeoutS, host, report, startedAt, failures, sentAs, 'queued behind a busy seat', extraRoot);
  }
  return human ? queuedBusy(io, dir, who, seatName, 'drop', msgId, { held: stored.busy, startedAt: stored.startedAt }, host, report, startedAt)
    : notDelivered(io, dir, who, label, 'no live route', host, report);
}

/**
 * Writes the drop file under the seat lock, types the one trigger, and reports what it knows. The
 * trigger is the seat's own receipt-writing read, so when the signed `<id>.read.json` verifies
 * inside the wait the message is `delivered (read)` — the seat ran it, and the receipt is the
 * read. Short of that, a trigger that left the box is `sent (unconfirmed)`, never `delivered`: no
 * receipt has come back, and only a receipt earns that word. A line that was typed but not taken
 * is `not-submitted`, never a success. A line that left the box with no status, transcript or
 * receipt evidence inside the window is `sent (unconfirmed)` with the trigger note `trigger taken,
 * no read receipt yet`: the seat took it, the watch looks for the later sign, and the line is
 * never typed again. The lock is held across the typing so a second send cannot append into the
 * same composer.
 */
async function deliverNative(
  io: Io,
  dir: string,
  root: string,
  who: string,
  from: string,
  project: string,
  session: string,
  seatName: string,
  cli: string,
  pane: string,
  dropDir: string,
  payload: RecordPayload,
  trigger: string,
  host: SendHost,
  report: Report,
  startedAt: number,
  /** How the send reached the seat, for the outcome line (the fallback's own reason). */
  note?: string,
  /** The reasons the legs before this one did not take the send: every history line carries them. */
  failures: readonly string[] = [],
  /** The address as written, when it was a form: every history line carries it beside the seat. */
  sentAs: SentAs | null = null,
  wait = false,
  timeoutS = 60,
  extraRoot?: { root: string; session: string },
  walkNote: WalkNote = (_attempt) => { /* no episode */ },
  staged?: RecordWritten | null,
): Promise<number> {
  const failed = failures.length > 0 ? { failed: [...failures] } : {};
  const msgId = payload.id;
  const body = payload.body;
  const lock = acquireSeatLock(dir, session, seatName);
  if (!('release' in lock)) {
    // The seat's lock is another command's, so no keystroke is typed here. The signed record is
    // the message, and a marker beside it with no leg is the watch's typed-retry record: written
    // without that lock — the id names the file, and the relay publishes each name once — they
    // make the send durable now, and the watch types the same trigger once the seat is free.
    setLegState(report, 'typed', 'queued');
    try {
      sealDropTree(dir, session, seatName);
    } catch {
      setLegState(report, 'typed', 'refused', 'the record could not be written');
      walkNote?.(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: 'the record could not be written' }));
      return refuse(io, dir, who, `${seatName}: the record could not be written; nothing was typed`, host, report);
    }
    const queuedWrite = staged !== undefined
      ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
      : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
    if (!queuedWrite.ok) {
      setLegState(report, 'typed', 'refused', `the record could not be written (${queuedWrite.reason})`);
      walkNote?.(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: `the record could not be written (${queuedWrite.reason})` }));
      return refuse(io, dir, who, `${seatName}: the record could not be written (${queuedWrite.reason}); nothing was typed`, host, report);
    }
    const queuedEntry = { ts: host.now().toISOString(), from, to: seatName, ...(sentAs === null ? {} : sentAs), body, id: msgId, thread: payload.thread };
    markPending(dropDir, queuedEntry);
    walkNote?.(walkAttempt('typed', 'delivered', false, host.now(), startedAt, { reason: `another command holds the seat (${holderText(lock)}); queued for the watch` }));
    appendHistory(project, root, host.home, {
      ...queuedEntry,
      ...historySender(report),
      outcome: 'queued (receiver busy)',
      ms: host.now().getTime() - startedAt,
      ...failed,
    });
    return queuedBusy(io, dir, who, seatName, 'typed', msgId, lock, host, report, startedAt);
  }
  let taken = false;
  // An unsent draft the delivery moved out of the box and put back: its one-line word rides
  // on the outcome heard here. The copy's path, when the put-back failed, is in that line.
  let draft: string | undefined;
  try {
    let path: string;
    try {
      sealDropTree(dir, session, seatName);
    } catch {
      walkNote?.(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: 'the record could not be written' }));
      return refuse(io, dir, who, `${seatName}: the record could not be written; nothing was typed`, host, report);
    }
    const written = staged !== undefined
      ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
      : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
    if (!written.ok) {
      walkNote?.(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: `the record could not be written (${written.reason})` }));
      return refuse(io, dir, who, `${seatName}: the record could not be written (${written.reason}); nothing was typed`, host, report);
    }
    path = written.path;
    const receipt = (): boolean => receiptHeld(dropDir, msgId, { to: seatName, root, session }, host.home, claimBindingIn(root, session, seatName, msgId));
    const result = await deliverTrigger(bindPane(host.native, session), pane, trigger, cli, { receipt, dropPath: path });
    const where = `the record is at ${path}`;
    draft = result.draft === undefined ? undefined : draftNote(result.draft);
    // A held drop gets a record beside it, for the watch to deliver once the seat is free. The
    // line names that retry, so a sender does not have to guess whether the drop still travels.
    const retry = 'a running watch retries it when the seat is idle';
    const entry = { ts: host.now().toISOString(), from, to: seatName, ...(sentAs === null ? {} : sentAs), body, id: msgId, thread: payload.thread };
    if (result.outcome === 'held') {
      appendHistory(project, root, host.home, { ...entry, ...historySender(report), outcome: 'held', ms: host.now().getTime() - startedAt, via: 'typed', ...failed });
      markPending(dropDir, entry);
      walkNote?.(walkAttempt('typed', 'held', false, host.now(), startedAt, { reason: result.reason ?? 'the composer holds text' }));
      return held(io, dir, who, seatName, `${result.reason ?? 'the composer holds text'}; ${where}; ${retry}`, host, report);
    }
    if (result.outcome === 'unreachable') {
      appendHistory(project, root, host.home, { ...entry, ...historySender(report), outcome: 'unreachable', ms: host.now().getTime() - startedAt, via: 'typed', ...failed });
      // A dialog is not a missing channel: the drop is on disk and the seat will be free once the
      // prompt is answered, so the watch gets the same record a held send leaves.
      if (result.dialog !== undefined) {
        markPending(dropDir, entry);
        walkNote?.(walkAttempt('typed', 'unreachable', false, host.now(), startedAt, { reason: result.reason ?? 'the seat was not reached' }));
        return unreachable(io, dir, who, seatName, `${retry}; ${where}`, host, report, result.dialog);
      }
      walkNote?.(walkAttempt('typed', 'unreachable', false, host.now(), startedAt, { reason: result.reason ?? 'the seat was not reached' }));
      return unreachable(io, dir, who, seatName, `${result.reason ?? 'the seat was not reached'}; ${where}`, host, report);
    }
    if (result.outcome === 'not-submitted') {
      appendHistory(project, root, host.home, { ...entry, ...historySender(report), outcome: 'not-submitted', ms: host.now().getTime() - startedAt, via: 'typed', ...failed });
      markPending(dropDir, entry);
      walkNote?.(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: 'the line was not submitted' }));
      return notSubmitted(io, dir, who, seatName, result, `${where}; ${retry}${draft === undefined ? '' : `; ${draft}`}`, host, report);
    }
    // A signed read receipt that landed inside the window — or between its last poll and this
    // line — is the read itself: the seat ran the trigger's own drop read and the receipt is on
    // disk. That is `delivered (read)`, the one word a typed line earns only this way; the seat
    // read the message, which is not a claim that it acted on it.
    if (result.evidence === 'receipt' || (result.evidence === 'taken' && receiptHeld(dropDir, msgId, { to: seatName, root, session }, host.home, claimBindingIn(root, session, seatName, msgId)))) {
      walkNote?.(walkAttempt('typed', 'delivered', false, host.now(), startedAt));
      appendHistory(project, root, host.home, {
        ...entry,
        ...historySender(report),
        outcome: 'delivered (read)',
        ...(draft === undefined ? {} : { note: draft }),
        ms: host.now().getTime() - startedAt,
        via: 'typed',
        ...failed,
      });
      return delivered(io, seatName, report, 'read', 'typed');
    }
    taken = result.evidence === 'taken';
    // The line left the box: the transport delivered it, and the read receipt (if one comes) is
    // a later, separate signal.
    walkNote?.(walkAttempt('typed', 'delivered', false, host.now(), startedAt, { reason: 'trigger taken, no read receipt yet' }));
    logLine(dir, 'send', who, `${seatName}: sent (unconfirmed) (drop ${String(body.length)} characters, typed, ${evidenceOf(result)}${draft === undefined ? '' : `; ${draft}`})`, host.now());
    if (taken) {
      markTaken(dropDir, {
        id: msgId,
        from,
        to: seatName,
        body,
        ts: entry.ts,
        before: result.prior ?? 'unknown',
      });
    }
  } finally {
    lock.release();
  }
  // Every successful typed delivery is a trigger sent, never a message read: the drop is on disk
  // and the line left the box, and no signed receipt has come back. The note says exactly that.
  // A record beside a taken drop lets a running watch look for the later sign; it is never a retry
  // record — a taken line is never typed again.
  const notes = [TRIGGER_TAKEN_NOTE, note, draft].filter((one): one is string => one !== undefined);
  const noteLine = notes.join('; ');
  if (wait) {
    return finishThreadWait(io, dir, root, who, from, project, session, seatName, dropDir, payload, 'typed', timeoutS, host, report, startedAt, failures, sentAs, noteLine, extraRoot);
  }
  const ms = host.now().getTime() - startedAt;
  appendHistory(project, root, host.home, {
    ts: host.now().toISOString(),
    from,
    to: seatName,
    ...(sentAs === null ? {} : sentAs),
    ...historySender(report),
    body,
    id: msgId,
    thread: payload.thread,
    outcome: 'sent (unconfirmed)',
    note: noteLine,
    ms,
    via: 'typed',
    ...failed,
  });
  return sentUnconfirmed(io, seatName, report, ms, 'typed', noteLine);
}

/**
 * The profile-gated typed wake (`typed_wake: screen`, walked for a seat whose profile declares
 * it; src/send/typed-wake.ts). The signed record is written under the seat lock first — the same
 * drop file every leg leaves — so a wake that cannot deliver leaves the message in the bus
 * inbox, and the walk goes on to the drop leg, which queues it. The lock is held across the
 * typing so a second send cannot type into the same composer. Only the profile's working screen,
 * seen after an Enter this wake pressed, ends the send as `delivered (typed wake)`; a box that
 * held other text, a working screen seen before any Enter, and a pane that could not be read are
 * all reasons to leave the message to the bus, never a delivery.
 */
async function deliverTypedWakeSeat(
  io: Io,
  dir: string,
  root: string,
  who: string,
  from: string,
  project: string,
  session: string,
  seatName: string,
  cli: string,
  pane: string,
  dropDir: string,
  payload: RecordPayload,
  trigger: string,
  host: SendHost,
  report: Report,
  startedAt: number,
  /** The reasons the legs before this one did not take the send: every history line carries them. */
  failures: readonly string[] = [],
  /** The address as written, when it was a form: every history line carries it beside the seat. */
  sentAs: SentAs | null = null,
  walkNote: WalkNote = (_attempt) => { /* no episode */ },
  /** False for a caller that writes the walk's one history line itself (the reply's own
   *  cascade): this leg then records nothing. A send leaves it true. */
  writeHistory = true,
  staged?: RecordWritten | null,
  /** The sender and pane recheck, asked before every key the wake types. */
  wakeOptions: Pick<TypedWakeOptions, 'beforeEachKey' | 'grokPaneKeys'> = {},
): Promise<{ delivered: true } | { delivered: false; reason: string; typed: boolean; deferred?: true; blocked?: Extract<SeatBlock, { blocked: true }> }> {
  // The one check before any typed line: a send never types into the owner's or a person's pane.
  const protectedPane = typedPaneRefusal(root, host.home, seatName);
  if (protectedPane !== null) return { delivered: false, typed: false, reason: protectedPane };
  const lock = acquireSeatLock(dir, session, seatName);
  if (!('release' in lock)) {
    return { delivered: false, typed: false, reason: `another command holds the seat (${holderText(lock)}); nothing was typed` };
  }
  try {
    try {
      sealDropTree(dir, session, seatName);
    } catch {
      return { delivered: false, typed: false, reason: 'the record could not be written; nothing was typed' };
    }
    const written = staged !== undefined
      ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
      : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
    if (!written.ok) {
      return { delivered: false, typed: false, reason: `the record could not be written (${written.reason}); nothing was typed` };
    }
    const wakeHost = host.typedWake?.(session);
    if (wakeHost === undefined) return { delivered: false, typed: false, reason: 'the send host binds no pane writer; nothing was typed' };
    // rfc-event-comms §3 (E6): a trigger that carries the body takes the hand-over decision here,
    // immediately before the keys; another hand-over's body turns it into a pointer.
    const carrying = trigger === inlineWake(payload, host.home, typedWakeMaxFor(cli), 'typed');
    const typedBody: LegBody = carrying
      ? legBody(payload, host.home, 'typed', dropDir, typedWakeMaxFor(cli), 'typed')
      : { text: trigger, carriesBody: false, handle: null };
    // E7b: a body that could not be numbered never goes out raw: the leg carries the pointer.
    const line = carrying ? legText(typedBody, payload) : trigger;
    const wake = await deliverTypedWake(wakeHost, pane, line, cli, {
      ...(host.wakeVerifyMs === undefined ? {} : { verifyMs: host.wakeVerifyMs, workingBoundMs: host.wakeVerifyMs }),
      ...(host.wakePollMs === undefined ? {} : { pollMs: host.wakePollMs }),
      ...(host.wakeReceipt === undefined ? {} : {
        receipt: () => host.wakeReceipt!({ dropDir, id: payload.id, seat: seatName, root, session, home: host.home }),
      }),
      draftFile: join(dropDir, `${payload.id}.draft`),
      reportStuck: true,
      reportBlocked: true,
      ...wakeOptions,
    });
    if (!wake.deferred || wake.typed) await noteWakeDelivery({ home: host.home, root, session, seat: seatName,
      id: payload.id, at: host.now(), delivered: wake.delivered, reason: wake.reason, since: payload.at, attempt: `send:${payload.id}`,
      ...(isWakeStuckInBox(wake) ? { retried: true } : {}) });
    if (!wake.delivered) {
      settleLegBody(typedBody, wake.typed ? 'unknown' : 'no');
      if (wake.deferred === true && !wake.typed) {
        writeWakeResult(wakeResultPath(dropDir, payload.id), {
          id: payload.id,
          at: host.now().toISOString(),
          outcome: 'queued',
          reason: wake.reason,
        });
      }
      if (wake.unrecognised === true) {
        noteUnrecognisedScreen({ dropDir, root, session, home: host.home, seat: seatName, pane, lead: leadOfRoot(root, host.home), at: host.now() });
      }
      return {
        delivered: false,
        typed: wake.typed,
        reason: wake.reason,
        ...(wake.deferred === true ? { deferred: true } : {}),
        ...(wake.blocked === undefined ? {} : { blocked: wake.blocked }),
      };
    }
    clearUnrecognisedScreen(dropDir);
    settleLegBody(typedBody, 'yes', { dropDir, id: payload.id, root, session, seat: seatName, home: host.home, wake: line, via: 'typed' });
    const ms = host.now().getTime() - startedAt;
    logLine(dir, 'send', who, `${seatName}: delivered (typed wake) (drop ${String(payload.body.length)} characters, typed; ${wake.reason})`, host.now());
    if (writeHistory) {
      appendHistory(project, root, host.home, {
        ts: host.now().toISOString(),
        from,
        to: seatName,
        ...(sentAs === null ? {} : sentAs),
        ...historySender(report),
        body: payload.body,
        id: payload.id,
        thread: payload.thread,
        outcome: 'delivered (typed wake)',
        note: wake.reason,
        ms,
        via: 'typed',
        ...(failures.length > 0 ? { failed: [...failures] } : {}),
      });
    }
    walkNote(walkAttempt('typed', 'delivered', false, host.now(), startedAt, { reason: wake.reason }));
    // The exit belongs to the caller: `delivered` is returned there, so its marked literal is
    // the send's own exit site rather than a number carried through this result.
    return { delivered: true };
  } finally {
    lock.release();
  }
}

/**
 * Stages the channel leg before its push wait: the record is written into the seat's inbox —
 * the same signed copy every later reader and the seat's own server see — and its pending
 * marker is in place before the sender waits. A push that lands while this process still waits,
 * and a receipt that never comes, both leave the watch the marker it needs. The message is
 * `sent (channel)` only when the server's marker says the notification was written; the client
 * acknowledges nothing at the transport, so the signed receipt that follows is the read.
 * Returns the reason the stage did not happen, or null when both files are in place.
 */
async function stageChannelRecord(
  dir: string,
  session: string,
  seatName: string,
  dropDir: string,
  payload: RecordPayload,
  from: string,
  host: SendHost,
  report: Report,
  sentAs: SentAs | null,
  project: string,
  staged?: RecordWritten | null,
): Promise<string | null> {
  try {
    sealDropTree(dir, session, seatName);
  } catch {
    return 'the record could not be written';
  }
  const written = staged !== undefined
    ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
    : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
  if (!written.ok) return `the record could not be written (${written.reason})`;
  report.sent = payload.id;
  const entry = { ts: host.now().toISOString(), from, to: seatName, ...(sentAs === null ? {} : sentAs), body: payload.body, id: payload.id, thread: payload.thread };
  markPending(dropDir, { ...entry, leg: 'channel' });
  return null;
}

function noticeTimeLeft(host: SendHost): number {
  return host.noticeTimeLeft?.() ?? Infinity;
}

/** Polls for the server's push marker until the grace deadline. The poll cap also
 *  bounds a caller with a frozen clock. Only the server's own push counts as delivery. */
async function awaitChannelPush(dropDir: string, id: string, graceMs: number, host: SendHost): Promise<boolean> {
  const grace = Math.max(0, graceMs);
  const graceDeadline = host.now().getTime() + grace;
  const monotonicDeadline = performance.now() + Math.min(grace, noticeTimeLeft(host));
  const polls = Math.max(1, Math.ceil(grace / CHANNEL_LOOK_MS));
  for (let at = 0; at < polls; at += 1) {
    if (channelNotified(dropDir, id)) return true;
    const remaining = Math.min(graceDeadline - host.now().getTime(), monotonicDeadline - performance.now(), noticeTimeLeft(host));
    if (remaining < 1 || at + 1 >= polls) break;
    await host.native.wait(Math.min(CHANNEL_LOOK_MS, Math.floor(remaining)));
  }
  return channelNotified(dropDir, id);
}

/** A compose seat's typed leg: the drop file is written, then the profile's module walks the
 * CLI's own screens and types the brief there. Delivered means the CLI printed its proof line
 * (a created session); a module refusal after it typed is `not-submitted` — the box may hold
 * the text — and one before it typed is `unreachable`. The drop file stays the message's copy
 * when the walk fails, and every ending names it.
 */
async function deliverComposeSeat(
  io: Io,
  dir: string,
  root: string,
  who: string,
  from: string,
  project: string,
  session: string,
  seatName: string,
  cli: string,
  pane: string,
  dropDir: string,
  payload: RecordPayload,
  seatCwd: string,
  host: SendHost,
  report: Report,
  startedAt: number,
  failures: readonly string[] = [],
  /** The address as written, when it was a form: every history line carries it beside the seat. */
  sentAs: SentAs | null = null,
  wait = false,
  timeoutS = 60,
  extraRoot?: { root: string; session: string },
  note: WalkNote = (_attempt) => { /* no episode */ },
  staged?: RecordWritten | null,
): Promise<number> {
  const failed = failures.length > 0 ? { failed: [...failures] } : {};
  const msgId = payload.id;
  const body = payload.body;
  const profile = profileFor(cli);
  const compose = profile?.compose ?? null;
  if (profile === null || compose === null) {
    note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: 'its profile carries no compose module' }));
    return refuse(io, dir, who, `${seatName}: its profile carries no compose module; nothing was sent`, host, report);
  }
  const lock = acquireSeatLock(dir, session, seatName);
  if (!('release' in lock)) {
    // A compose seat is typed on its CLI's own screens, and nothing on the watch's side walks
    // those screens: there is no queued leg to leave the record for, so the send is refused and
    // says so — and says that the way forward is another send once the seat is free.
    const why = `another command holds it (${holderText(lock)}); nothing was sent and a compose send is not queued; run it again when the seat is free`;
    note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: why }));
    return refuse(io, dir, who, `${seatName}: ${why}`, host, report);
  }
  const entry = { ts: host.now().toISOString(), from, to: seatName, ...(sentAs === null ? {} : sentAs), body, id: msgId, thread: payload.thread };
  try {
    let path: string;
    try {
      sealDropTree(dir, session, seatName);
    } catch {
      note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: 'the record could not be written' }));
      return refuse(io, dir, who, `${seatName}: the record could not be written; nothing was typed`, host, report);
    }
    const written = staged !== undefined
      ? (staged ?? { ok: false as const, reason: 'the record was not staged' })
      : await writeSendRecord(dropDir, payload, host.home, host.now, report, project);
    if (!written.ok) {
      note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: `the record could not be written (${written.reason})` }));
      return refuse(io, dir, who, `${seatName}: the record could not be written (${written.reason}); nothing was typed`, host, report);
    }
    path = written.path;
    const result = await deliverCompose(host.native, {
      profile: compose,
      binary: profile.binary,
      session,
      pane,
      seatCwd,
      idleTimeout: profile.idleTimeout,
      message: body,
    });
    const where = `the record is at ${path}`;
    if (result.outcome === 'unreachable') {
      appendHistory(project, root, host.home, { ...entry, ...historySender(report), outcome: 'unreachable', ms: host.now().getTime() - startedAt, via: 'typed', ...failed });
      note(walkAttempt('typed', 'unreachable', false, host.now(), startedAt, { reason: result.reason }));
      return unreachable(io, dir, who, seatName, `${result.reason}; ${where}`, host, report);
    }
    if (result.outcome === 'not-submitted') {
      appendHistory(project, root, host.home, { ...entry, ...historySender(report), outcome: 'not-submitted', ms: host.now().getTime() - startedAt, via: 'typed', ...failed });
      note(walkAttempt('typed', 'refused', false, host.now(), startedAt, { reason: result.reason }));
      return typedBriefNotSubmitted(io, dir, who, seatName, `${result.reason}; ${where}`, host, report);
    }
    note(walkAttempt('typed', 'delivered', false, host.now(), startedAt, { reason: `typed brief, ${result.evidence}` }));
    logLine(dir, 'send', who, `${seatName}: delivered (typed brief, ${result.evidence})`, host.now());
  } finally {
    lock.release();
  }
  if (wait) {
    return finishThreadWait(io, dir, root, who, from, project, session, seatName, dropDir, payload, 'typed', timeoutS, host, report, startedAt, failures, sentAs, undefined, extraRoot);
  }
  appendHistory(project, root, host.home, { ...entry, ...historySender(report), outcome: 'delivered', ms: host.now().getTime() - startedAt, via: 'typed', ...failed });
  return delivered(io, seatName, report, 'typed brief');
}

/** What a brief's walk reports to its caller, in words the launch can print or log. */
export type BriefWalkResult = {
  /** The leg that took the send; null when none did, or when no leg was walked. */
  via: DeliveryLeg | null;
  /** Whether the walk ran at all. A settings record the store disowns stops it before any leg. */
  walked: boolean;
  /** The reasons legs did not take the send, and why a walk did not run. */
  failures: readonly string[];
  /** 0 when a leg took the send (or no walk ran), 1 when the walk ran out of legs. */
  exit: number;
};

/**
 * The delivery half of `brief-transport: message`. The launch has already claimed the
 * brief and written its signed record; this walks the receiving seat's own delivery order with
 * the same legs, the same order resolution and the same history a send uses, so the brief earns
 * the receipts a send earns. The record's identity — its id, thread, body and claim binding — is
 * the launch's own and is never re-minted here; every leg writes or finds that same record.
 *
 * The walk does not print the send command's lines: the caller hands an `io` that captures them
 * and reports the outcome in its own words. A seat whose signed settings record cannot be read is
 * walked by no leg at all — routing on a declaration the store disowns could type into a human's
 * pane — and the record the launch already wrote stands as the delivery. This build's native leg
 * is a socket write it does not make and a SendMessage a launch cannot send, so it is recorded
 * and passed; the typed and drop legs are the same functions `team send` walks.
 */
export async function walkBriefDelivery(input: {
  io: Io;
  host: SendHost;
  /** The receiving team's `.agents` folder. */
  dir: string;
  root: string;
  /** The receiving team's project; left out, the loaded team file's own. */
  project?: string;
  session: string;
  seat: string;
  cli: string;
  payload: RecordPayload;
}): Promise<BriefWalkResult> {
  const seatName = input.seat;
  const markedBrief = tokenUnavailable(input.dir, seatName);
  if (markedBrief !== null) {
    return { via: null, walked: false, exit: 1, failures: [`${seatName}: ${markedBrief}`] };
  }
  const from = input.payload.from;
  const startedAt = input.host.now().getTime();
  const dropDir = seatMailDirIn(input.dir, input.session, seatName);
  const read = resolveSeatOverrides({ home: input.host.home, root: input.root, seat: seatName });
  if (!read.ok) {
    return {
      via: null,
      walked: false,
      exit: 0,
      failures: [`the receiving seat's settings record cannot be read: ${read.why}`],
    };
  }
  let file: TeamFile | undefined;
  try {
    const loaded = readTeamConfigForMail(input.root, { home: input.host.home });
    if (loaded.ok) file = loaded.team;
  } catch {
    // A file that cannot even be read declares nothing, as one that does not validate does.
  }
  // A project word the reader cannot see is not "no word": it may keep legs out, and the
  // fallback behind it could travel where the project forbids. No leg is walked on it.
  let order: readonly DeliveryLeg[];
  let briefChain: DeliveryChain;
  try {
    briefChain = deliveryChainOf({
      root: input.root,
      seat: seatName,
      home: input.host.home,
      ...(file === undefined ? {} : { file }),
      projectOfTeam: (id: string) => (input.host.projects ? input.host.projects.ofTeam(id) : projectRegistry.ofTeam(input.host.home, id)),
      overrides: read.overrides,
    });
    order = deliveryOrder(briefChain);
  } catch (error) {
    if (!(error instanceof DeliveryChainUnreadable)) throw error;
    return { via: null, walked: false, exit: 0, failures: [error.message] };
  }
  const declared = file?.seats.find((seat) => seat.name === seatName);
  const project = input.project ?? file?.project ?? '';
  // A human's pane never takes typing, whatever its order says: its walk is the drop leg alone,
  // and the legs this ruling kept out are named first, exactly as a send's walk records them.
  const human = read.overrides.human ?? (declared?.human === true);
  // The bus inbox closes every walk: with no typed leg, the drop is where an unreached seat's
  // message waits (src/send/no-pane-messaging.ts). The walk itself is the owner's cascade
  // (src/send/walk-cascade.ts): channel legs, typed, then the mailbox — never a name this
  // build only reads.
  const walk: readonly DeliveryLeg[] = human ? ['drop'] : [...cascadeOrder(order), ...(order.includes('drop') ? [] : ['drop'] as const)];
  const report: Report = {
    json: false,
    seat: seatName,
    sent: null,
    project,
    session: input.session,
    from_team: teamIdOf(input.root),
  };
  const failures: string[] = [];
  if (human) {
    for (const leg of order) {
      if (leg === 'typed') failures.push("typed: the pane is a human's, and nothing is typed into it");
      else if (leg === 'native') failures.push("native: the pane is a human's, and no frame is sent");
    }
  }
  if (!human) {
    const blocked = workBlock(input.host, input.dir, input.session, seatName, input.cli, declared?.vendor, undefined, quotaSeat(input.root, input.session, declared));
    if (blocked !== null) return { via: null, walked: false, exit: 1, failures: [blocked.line] };
  }
  if (!human && file !== undefined && declared !== undefined && input.cli === 'claude-code') {
    const planned = resolveWalkOrder({ dir: input.dir, root: input.root, home: input.host.home,
      session: input.session, seat: seatName, cli: input.cli, declared, team: file,
      rawChain: briefChain, overrides: read.overrides, now: input.host.now,
      ...(input.host.build === undefined ? {} : { build: input.host.build }) });
    // Reuse the normal channel eligibility. An explicit drop-only order never waits or gains a
    // channel. Fresh restarts may reach the idle prompt before their own listener is initialized.
    const mayStartChannel = planned.channelProbe !== null
      && !channelFlagDropped(input.root, input.session, seatName)
      && (!planned.declaredOrder || order.includes('typed') || chainNamesInboxFirst(briefChain));
    if (mayStartChannel) {
      const readBySeat = (): boolean => {
        const binding = claimBindingIn(input.root, input.session, seatName, input.payload.id);
        return binding !== undefined && receiptHeld(dropDir, input.payload.id,
          { root: input.root, session: input.session, to: seatName }, input.host.home, binding);
      };
      const channelDelivered = (): BriefWalkResult => {
        appendHistory(project, input.root, input.host.home, { ts: input.host.now().toISOString(), from,
          to: seatName, id: input.payload.id, thread: input.payload.thread, body: input.payload.body,
          outcome: 'sent (channel)', via: 'channel', ms: input.host.now().getTime() - startedAt, rule: input.payload.rule });
        return { via: 'channel', walked: true, exit: 0, failures };
      };
      const readyMs = Math.max(0, input.host.briefChannelReadyMs ?? 10_000);
      const deadline = performance.now() + readyMs;
      const polls = Math.max(1, Math.ceil(readyMs / 100) + 1);
      for (let at = 0; at < polls; at++) {
        const current = readTeamConfigForMail(input.root, { home: input.host.home });
        const claim = currentClaimIn(input.root, input.session, seatName);
        if (!current.ok || !sameFolder(current.root, input.root) || current.team.session !== input.session
          || claim === null || claim.id !== input.payload.id || claim.incarnation !== input.payload.incarnation
          || claim.sha256 !== input.payload.brief_sha256) {
          return { via: null, walked: false, exit: 1, failures: ['channel: the launch brief or its declaration changed before delivery'] };
        }
        if (readBySeat()) return { via: 'drop', walked: true, exit: 0, failures };
        const live = inboxLive(dropDir, input.root, input.session, seatName, input.host.build?.());
        const permitted = permittedEventLegs({ dir: input.dir, root: input.root, home: input.host.home,
          session: input.session, seat: seatName, team: current.team, now: input.host.now,
          ...(input.host.build === undefined ? {} : { build: input.host.build }) });
        if (live.live && live.listener.channel === true && live.listener.epoch === claim.epoch && permitted.channel) {
          const staged = await stageChannelRecord(input.dir, input.session, seatName, dropDir, input.payload,
            from, input.host, report, null, project);
          if (staged !== null) return { via: null, walked: true, exit: 1, failures: [`channel: ${staged}`] };
          await announceArrival(input.payload);
          if (await awaitChannelPush(dropDir, input.payload.id, input.host.channelGraceMs ?? CHANNEL_PUSH_GRACE_MS, input.host)) {
            return channelDelivered();
          }
          if (readBySeat()) return { via: 'drop', walked: true, exit: 0, failures };
          const ending = reserveChannelFallback(dropDir, { v: 1, kind: CHANNEL_HELD_RECEIPT,
            id: input.payload.id, at: input.host.now().toISOString(), reason: 'the launch brief channel notification was not confirmed' });
          if (ending === 'notified') return channelDelivered();
          return { via: null, walked: true, exit: 1, failures: ['channel: the launch brief notification was not confirmed; the signed brief remains for its own reader'] };
        }
        if (at + 1 >= polls || performance.now() >= deadline) break;
        await input.host.native.wait(Math.min(100, Math.max(0, deadline - performance.now())));
      }
      failures.push('channel: the fresh launch listener did not become ready for this brief epoch within its startup bound');
    }
  }
  for (const leg of walk) {
    if (leg === 'native') {
      // This build's send reads `native` as the frame on a cross-session socket — a socket write
      // SOCKET_SEND does not make here — or as a handoff to a Claude Code sender's own
      // SendMessage, which a launch cannot make. The leg is recorded and passed.
      failures.push('native: the launch cannot make a cross-session SendMessage');
      continue;
    }
    if (leg === 'typed') {
      const typedWake = human ? null : (profileFor(input.cli)?.typedWake ?? null);
      if (typedWake !== null) {
        const found = findAgent(input.host, input.session, seatName);
        if (!found.ok) {
          failures.push(`typed: ${found.reason}`);
          continue;
        }
        if (isBareShellPane(input.dir, input.session, seatName, input.host.processInfo(input.session, found.pane))) {
          failures.push('typed: the seat is back at its shell; nothing was typed');
          continue;
        }
        const trigger = pointerLine(1, seatName, typedWakeMaxFor(input.cli))
          ?? readTriggerLine(seatName, input.session);
        if (trigger === null) {
          failures.push(`typed: the trigger would exceed ${String(TRIGGER_MAX)} characters`);
          continue;
        }
        const wake = await deliverTypedWakeSeat(
          input.io, input.dir, input.root, from, from, project, input.session, seatName, input.cli,
          found.pane, dropDir, input.payload, trigger, input.host, report, startedAt, failures, null,
          (_attempt) => {}, true,
        );
        if (wake.delivered) return { via: 'typed', walked: true, exit: 0, failures };
        failures.push(`typed: ${wake.reason}`);
        continue;
      }
      // No pane messaging (src/send/no-pane-messaging.ts): the leg is recorded, and the walk goes
      // on to the bus inbox.
      if (NO_PANE_MESSAGING.length > 0) {
        failures.push(`typed: ${NO_PANE_MESSAGING}`);
        continue;
      }
      const compose = profileFor(input.cli)?.compose ?? null;
      const trigger = readTriggerLine(seatName, input.session);
      if (trigger === null && compose === null) {
        failures.push(`typed: the trigger would exceed ${String(TRIGGER_MAX)} characters`);
        continue;
      }
      const found = findAgent(input.host, input.session, seatName);
      if (!found.ok) {
        failures.push(`typed: ${found.reason}`);
        continue;
      }
      if (isBareShellPane(input.dir, input.session, seatName, input.host.processInfo(input.session, found.pane))) {
        failures.push('typed: the seat is back at its shell; nothing was typed');
        continue;
      }
      if (compose === null) {
        if (trigger === null) {
          failures.push(`typed: the trigger would exceed ${String(TRIGGER_MAX)} characters`);
          continue;
        }
        const exit = await deliverNative(input.io, input.dir, input.root, from, from, project, input.session, seatName, input.cli, found.pane, dropDir, input.payload, trigger, input.host, report, startedAt, undefined, failures);
        return { via: 'typed', walked: true, exit, failures };
      }
      // The seat's own folder: the record's `cwd` under the receiving team's root, else the
      // folder this delivery already writes to.
      const seatCwd = declared === undefined ? input.dir : resolve(input.root, declared.cwd);
      const exit = await deliverComposeSeat(input.io, input.dir, input.root, from, from, project, input.session, seatName, input.cli, found.pane, dropDir, input.payload, seatCwd, input.host, report, startedAt, failures);
      return { via: 'typed', walked: true, exit, failures };
    }
    const exit = await deliverDropped(input.io, input.dir, input.root, from, from, project, input.session, seatName, dropDir, input.payload, input.host, report, startedAt, failures, null, human);
    return { via: 'drop', walked: true, exit, failures };
  }
  const why = `no leg of its delivery order took the send${failures.length === 0 ? '' : ` (${failures.join('; ')})`}`;
  appendHistory(project, input.root, input.host.home, {
    ts: input.host.now().toISOString(),
    from,
    to: seatName,
    ...historySender(report),
    body: input.payload.body,
    id: input.payload.id,
    thread: input.payload.thread,
    outcome: 'unreachable',
    ms: input.host.now().getTime() - startedAt,
    ...(failures.length > 0 ? { failed: [...failures] } : {}),
  });
  return { via: null, walked: true, exit: 1, failures };
}

/**
 * The client send's own walk, after the grant wrote its drop: the same signed record, carried
 * through the receiving seat's resolved delivery order by the walk a reply makes
 * (`walkReplyDelivery`), which resolves the order exactly as a seat's send does. The receiving
 * seat's channel push, its cross-session socket, its webhook and a profile's typed wake are all
 * walked in the cascade's order, with the bus inbox under them, and every leg keeps its
 * pane-safety checks: a human's pane is never dialed or typed into, a bare shell is never typed
 * into, and a held frame keeps the socket out until the receiver's declaration is re-confirmed.
 *
 * The drop is already written and signed, so no leg stages a second record: each write accepts
 * the record at the same id. The walk's own outcome lines are swallowed — the client invocation's
 * two streams keep the contract they had before any walk existed — while the receiving team's
 * log and history record what the walk did. The drop is the message, and this function never
 * fails the invocation.
 */
async function deliverClientRecord(
  io: Io,
  host: SendHost,
  sent: { record: RecordPayload; target: ResolvedClientTarget },
): Promise<void> {
  const record = sent.record;
  const target = sent.target;
  const root = target.teamRoot;
  const dir = join(root, '.agents');
  const session = target.session;
  const seatName = target.recipientSeat;
  const from = record.from;
  const startedAt = host.now().getTime();
  // The receiving team's file names the seat, its CLI, its own declarations and its order. A
  // file this run cannot read or that names no such seat leaves the drop as the delivery: no
  // pane is read on a guess.
  let team: TeamFile | null = null;
  try {
    const loaded = readTeamConfigForMail(root, { home: host.home });
    if (loaded.ok) team = loaded.team;
  } catch {
    team = null;
  }
  const seat = team === null ? undefined : team.seats.find((one) => one.name === seatName);
  // An accepted drop that no leg walked is still the client's message: one `queued, not woken`
  // line in the receiving team's history keeps it in the sender's own status list
  // (`team messages --client`), where a later signed receipt moves it on.
  const queuedOnly = (project: string, why: string): void => {
    logLine(dir, 'send', from, `${seatName}: the client drop was written; ${why}, so no delivery leg was walked`, host.now());
    appendHistory(project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      body: record.body,
      id: record.id,
      thread: record.thread,
      via: 'drop',
      outcome: 'queued, not woken',
      ms: host.now().getTime() - startedAt,
      failed: [why],
    });
  };
  if (team === null || seat === undefined) {
    queuedOnly(team?.project ?? getTeam(host.home, target.teamId)?.project ?? target.entity, 'the receiving team file names no such seat');
    return;
  }
  const project = team.project;
  // The agent record the grant bound: its CLI and cross-session address when the registry still
  // holds them, the receiving file's own seat otherwise.
  const agentRecord = getAgent(host.home, target.recipientId);
  const cli = agentRecord?.cli ?? seat.cli;
  // The client's walk is the walk every other carrier of a written record takes: the same order
  // resolution a seat's send makes (`resolveWalkOrder`), the same legs in the same cascade — the
  // development channel's push, the cross-session socket, the webhook, a profile's typed wake,
  // the bus inbox under them — with every pane-safety, held-box and human rule they keep. Before
  // this, the client walked its own two-leg list and filtered a declared order down to `socket`
  // and `typed`, so a Claude seat whose team declares the retired `typed` word was never pushed or
  // dialed: the drop waited, "queued, not woken", while every seat send reached the same seat in a
  // second. The grant's admission is already decided; the frame names the client as the person's.
  const naming = namingFor({ home: host.home, root, viewerTeam: target.teamId, seat: seatName, file: team });
  const walk = await walkReplyDelivery({
    io,
    host,
    dir,
    root,
    project,
    session,
    seat: seatName,
    cli,
    payload: record,
    naming,
    file: team,
    sender: { teamId: target.teamId, project },
    address: agentRecord?.reach.address ?? null,
    who: from,
    // The grant's bound recipient: the socket is dialed only while the registry still records
    // that agent running on this seat, CLI, session and team, as a seat send's dial requires.
    recipient: { agentId: target.recipientId, teamId: target.teamId },
  });
  const failures = [...walk.failures];
  if (!walk.walked) {
    queuedOnly(project, failures.length === 0 ? 'no delivery leg could run' : failures.join('; '));
    return;
  }
  if (walk.via !== 'drop' && walk.endpointBlocked === undefined) {
    // The leg that took it, with the legs that did not before it: the same audit a send's walk
    // leaves, and one history line in the words a reply's walk uses (the shared walk's legs write
    // none of their own).
    const tail = failures.length === 0 ? '' : ` (after: ${failures.join('; ')})`;
    logLine(dir, 'send', from, `${walk.summary ?? `${seatName}: delivered (${walk.via})`} for client drop ${record.id}${tail}`, host.now());
    appendHistory(project, root, host.home, {
      ts: host.now().toISOString(),
      from,
      to: seatName,
      body: record.body,
      id: record.id,
      thread: record.thread,
      outcome: walk.via === 'channel'
        ? 'sent (channel)'
        : walk.via === 'typed'
          ? 'delivered (typed wake)'
          : walk.unconfirmed ? 'sent (unconfirmed)' : 'delivered',
      ms: host.now().getTime() - startedAt,
      via: walk.via,
      ...(failures.length > 0 ? { failed: [...failures] } : {}),
    });
    return;
  }
  if (walk.endpointBlocked !== undefined && walk.summary !== null) logLine(dir, 'send', from, walk.summary, host.now());
  // The client drop is already the seat's bus inbox: no event adapter took it, so it waits there
  // (src/send/no-pane-messaging.ts), recorded as the drop leg, never as unreachable. The class is
  // read at the ending, the read the plain walk makes before it starts: a seat nothing wakes
  // while it is idle is left `queued, not woken`, never `sent (unconfirmed)`.
  const why = `${QUEUED_NO_EVENT_ADAPTER}${failures.length === 0 ? '' : ` (${failures.join('; ')})`}; the client drop waits in its bus inbox`;
  logLine(dir, 'send', from, `${seatName}: ${why}`, host.now());
  const ending = deliveryWordsOf({
    dir,
    root,
    session,
    seat: seatName,
    declared: seat,
    home: host.home,
  });
  const report: Report = { json: false, seat: seatName, sent: null, project, session };
  report.deliveryClass = ending.cls;
  report.deliveryWords = ending.words;
  const notWoken = dropNotWoken(report);
  appendHistory(project, root, host.home, {
    ts: host.now().toISOString(),
    from,
    to: seatName,
    body: record.body,
    id: record.id,
    thread: record.thread,
    via: 'drop',
    outcome: notWoken ? 'queued, not woken' : 'sent (unconfirmed)',
    ms: host.now().getTime() - startedAt,
    ...(failures.length > 0 ? { failed: [...failures] } : {}),
  });
}

/** The leg a reply's walk took, and the words the reply's own report prints for it. */
export type ReplyWalkResult = {
  /** The leg that took the reply; `drop` when no wake leg did (or no walk could run). */
  via: WalkLeg;
  /** Whether the cascade ran at all. A settings record the store disowns, a delivery chain that
   *  will not load, or a receiving file that names no such seat stops it before any leg. */
  walked: boolean;
  /** True when the leg that took the reply cannot prove its arrival: an unknown webhook fate, or
   *  a claim another poster holds. The reply's history line says `sent (unconfirmed)`. */
  unconfirmed: boolean;
  /** The reasons legs did not take the reply, and why a walk did not run. */
  failures: readonly string[];
  /** The line the reply prints for the leg that took it; null for the mailbox, whose own
   *  sentence the reply writes. A missing Codex socket sets this to the blocked line. */
  summary: string | null;
  /** Set when the native route's recorded socket is not listening. The reply prints the
   *  blocked line, the same line is written to the lead, and the history outcome stays
   *  `queued, not woken`. The value is the probe's own reason. */
  endpointBlocked?: string;
};

/**
 * The delivery half of `team reply`. The reply has already written the signed record into the
 * receiving seat's folder and written its receipts; this walks that same record through the
 * owner's cascade a send walks — the receiving seat's channel-class legs, the sender-posted
 * webhook, the profile-gated typed wake, and the bus inbox under all three — and reports the leg
 * that took it. Nothing about the reply rules changes here: admission, the thread and the read
 * the answer marks were decided before this call, and no leg writes a second record (every write
 * finds the reply's own copy at the id).
 *
 * This process makes the same walk a send makes, from the same resolution: the channel-class
 * legs (the development channel's push, the frame on the receiving Claude session's
 * cross-session socket, the Codex seat's own runtime queue, a headless resume), the
 * sender-posted webhook, the profile-gated typed wake, and the bus inbox under all of them. The
 * one leg it does not attempt is the CLI session call: that would hand the service a brief
 * rather than a reply, so it is recorded as skipped. The webhook is posted even though the
 * record is already on disk: the reply's own write posts no arrival, so the record's claim
 * decides who posts, exactly as it does for a send's first store.
 */
export async function walkReplyDelivery(input: {
  io: Io;
  host: SendHost;
  /** The receiving team's `.agents` folder and root. */
  dir: string;
  root: string;
  /** The receiving team's project. */
  project: string;
  session: string;
  seat: string;
  /** The receiving seat's CLI, when the caller knows it; the file's own row decides when it can
   *  be read. */
  cli: string;
  /** The reply's signed record, as the reply wrote it. */
  payload: RecordPayload;
  /** The receiving side's word on how its sender reads: the frame's identity line. */
  naming: SenderNaming;
  /** The receiving team file when the caller already read it; null reads it here. */
  file: TeamFile | null;
  /** The replying side's own team and project. Its name on every leg is the record's own
   *  identity (src/comms/identity.ts). */
  sender: { teamId: string; project: string };
  /** The receiving seat's registry address, when the caller resolved one: the socket's first
   *  candidate. */
  address: string | null;
  /** The caller's log tag, as every leg logs it. */
  who: string;
  /** The receiving seat's registry id and the team key its record is filed under, when the caller
   *  resolved them from a signed binding: the socket leg then makes the same record check a
   *  send's own walk makes before it dials (running, same CLI, team, session and seat). */
  recipient?: { agentId: string; teamId: string };
  /** The re-send scheduler's walk (E7b): the webhook posts again, and only a post this walk made
   *  counts as the leg that took it. */
  resend?: true;
  /** The re-send scheduler's typed leg (E7b): at the typed position the walk types nothing and
   *  asks the watch's own guarded typed wake instead; true ends the walk there. */
  typedRequest?: () => boolean;
  /** The re-send scheduler's continuation (E7b): the legs up to and including this one are not
   *  walked again; the walk goes on from the leg after it (a typed request refused before any key). */
  startAfter?: WalkLeg;
  workObservation?: WorkBlockObservation;
}): Promise<ReplyWalkResult> {
  const seatName = input.seat;
  const from = input.payload.from;
  const msgId = input.payload.id;
  const startedAt = input.host.now().getTime();
  const dropDir = seatMailDirIn(input.dir, input.session, seatName);
  const quiet: Io = {
    ...input.io,
    stdout: () => { /* the reply prints its own one line */ },
    stderr: () => { /* a leg's reason is on the history line, never a second stream */ },
  };
  const report: Report = {
    json: false,
    seat: seatName,
    sent: null,
    project: input.project,
    session: input.session,
    from_team: input.sender.teamId,
  };
  const failures: string[] = [];
  // The probe's own reason when the recorded socket is not listening. The drop ending prints
  // the blocked line and writes that line to the lead; a later leg that lands never reaches it.
  let endpointDown: string | undefined;
  const ended = (result: Omit<ReplyWalkResult, 'failures'>): ReplyWalkResult => ({ ...result, failures });
  // A settings record the store disowns is no declaration to route on: walking the fallback
  // behind it could type into a pane the seat keeps out. The reply's own record stands.
  let overrides: SeatOverrides = {};
  if (!input.host.delivery) {
    const read = resolveSeatOverrides({ home: input.host.home, root: input.root, seat: seatName });
    if (!read.ok) {
      failures.push(`the receiving seat's settings record cannot be read: ${read.why}`);
      return ended({ via: 'drop', walked: false, unconfirmed: false, summary: null });
    }
    overrides = read.overrides;
  }
  let file: TeamFile | null = input.file;
  if (file === null) {
    try {
      const loaded = readTeamConfigForMail(input.root, { home: input.host.home });
      if (loaded.ok) file = loaded.team;
    } catch {
      file = null;
    }
  }
  const declared = file === null ? undefined : file.seats.find((seat) => seat.name === seatName);
  if (declared === undefined) {
    failures.push('the receiving team file names no such seat, so no delivery leg was walked');
    return ended({ via: 'drop', walked: false, unconfirmed: false, summary: null });
  }
  const cli = declared.cli === '' ? input.cli : declared.cli;
  // A project word the reader cannot see is not "no word": it may keep legs out, and the
  // fallback behind it could travel where the project forbids. No leg is walked on it.
  let rawChain: DeliveryChain;
  try {
    rawChain = input.host.delivery ?? deliveryChainOf({
      root: input.root,
      seat: seatName,
      home: input.host.home,
      ...(file === null ? {} : { file }),
      projectOfTeam: (id) => (input.host.projects ? input.host.projects.ofTeam(id) : projectRegistry.ofTeam(input.host.home, id)),
      overrides,
      now: input.host.now(),
    });
  } catch (error) {
    if (!(error instanceof DeliveryChainUnreadable)) throw error;
    failures.push(error.message);
    return ended({ via: 'drop', walked: false, unconfirmed: false, summary: null });
  }
  const closeOnDrop = (): ReplyWalkResult => {
    if (endpointDown === undefined) return ended({ via: 'drop', walked: true, unconfirmed: false, summary: null });
    writeEndpointBlockedNotice({
      home: input.host.home,
      root: input.root,
      session: input.session,
      lead: file?.orchestrator ?? '',
      seat: seatName,
      reason: endpointDown,
      at: input.host.now().toISOString(),
    });
    return ended({
      via: 'drop',
      walked: true,
      unconfirmed: false,
      summary: endpointBlockedLine(seatName, endpointDown),
      endpointBlocked: endpointDown,
    });
  };
  const plan = resolveWalkOrder({
    dir: input.dir,
    root: input.root,
    home: input.host.home,
    session: input.session,
    seat: seatName,
    cli,
    declared,
    team: file,
    rawChain,
    overrides,
    now: input.host.now,
    ...(input.host.build === undefined ? {} : { build: input.host.build }),
  });
  const { human, ordered, typingSetAside, typedWake, walkingTyped, socketWord, inbound, heldStanding, chosen } = plan;
  if (!human) {
    for (const leg of typingSetAside) failures.push(`${leg}: ${NO_PANE_MESSAGING}`);
    // Named on the history line: the main orchestrator's last-resort pointer counts it as the push
    // that did not take the message (src/send/main-pane-fallback.ts).
    if (plan.channelFailed !== null) failures.push(`channel: ${plan.channelFailed}`);
    // A retired `mcp-inbox` word never reaches this walk either: the chain that feeds
    // `resolveWalkOrder` drops it (src/send/delivery.ts), so there is no leg to name.
  } else {
    // The history line's failure list keeps the shipped three a send's walk records; the legs
    // the ruling spared beyond them are not this line's to name.
    for (const leg of ordered) {
      const reason = humanSkipReason(leg);
      if (reason === null) continue;
      if (leg === 'typed' || leg === 'native' || leg === 'socket') {
        failures.push(`${leg}: ${reason}`);
      }
    }
  }
  // The record is on disk before this walk began: every leg's own write finds the reply's copy
  // at the id, and `stageSendRecord` is what the webhook leg reads its signed bytes from.
  let stagedTried = false;
  let stagedWalk: RecordWritten | null = null;
  const ensureStaged = async (): Promise<void> => {
    if (stagedTried) return;
    stagedTried = true;
    stagedWalk = await stageSendRecord(dropDir, input.payload, input.host.home, input.host.now, input.project);
  };
  const stagedRecordOf = (): RecordWritten | null => stagedWalk;
  const aim: Aim = {
    seat: seatName,
    agentId: input.recipient?.agentId ?? null,
    session: input.session,
    cli,
    address: input.address,
    sentAs: null,
    dir: input.dir,
    project: input.project,
    root: input.root,
    cross: false,
    ...(input.recipient === undefined ? {} : { teamId: input.recipient.teamId }),
  };
  if (!human) {
    const blocked = workBlock(input.host, input.dir, input.session, seatName, cli, declared.vendor, undefined, quotaSeat(input.root, input.session, declared), input.workObservation);
    if (blocked !== null) {
      failures.push(blocked.line);
      return ended({ via: 'drop', walked: false, unconfirmed: false, summary: blocked.line });
    }
  }
  // A continuation whose walk no longer holds its continuation point walks nothing: the legs it
  // would start from were already offered in this attempt.
  if (input.startAfter !== undefined && !chosen.includes(input.startAfter)) {
    failures.push(`${input.startAfter}: the walk no longer holds the continuation point; nothing was walked`);
    return ended({ via: 'drop', walked: false, unconfirmed: false, summary: null });
  }
  let skipping = input.startAfter !== undefined;
  for (const [at, leg] of chosen.entries()) {
    if (skipping) {
      if (leg === input.startAfter) skipping = false;
      continue;
    }
    if (leg === 'channel') {
      // The seat's own inbox server pushes the record into its CLI. The marker beside the record
      // is what the watch reads when no receipt follows; a marker that never appears inside the
      // short grace means nothing was delivered on this leg, so the walk moves on.
      await ensureStaged();
      const staged = await stageChannelRecord(input.dir, input.session, seatName, dropDir, input.payload, from, input.host, report, null, input.project, stagedRecordOf());
      // Wake the inbox listener once the signed reply and pending marker are visible.
      if (staged === null && input.resend !== true) {
        const began = input.host.now();
        const result = await announceArrival(input.payload);
        logLine(input.dir, 'reply channel', seatName,
          `nudge ${msgId} started_at=${began.toISOString()} result=${result}`, input.host.now());
      }
      const grace = input.host.channelGraceMs ?? CHANNEL_PUSH_GRACE_MS;
      let miss = staged ?? ((await awaitChannelPush(dropDir, msgId, grace, input.host)) ? null : `no push receipt within ${String(grace)} ms`);
      if (miss !== null && staged === null) {
        const claim = reserveChannelFallback(dropDir, {
          v: 1,
          kind: CHANNEL_HELD_RECEIPT,
          id: msgId,
          at: input.host.now().toISOString(),
          reason: miss,
        });
        if (claim === 'notified') miss = null;
        else if (claim === 'unguarded' || claim === 'uncertain') {
          clearPending(dropDir, msgId);
          const why = claim === 'uncertain'
            ? `${miss}; the notification was started and its completion was not recorded, so no later leg was started`
            : `${miss}; the push name could not be reserved, so no later leg was started`;
          failures.push(`channel: ${why}`);
          return ended({ via: 'drop', walked: true, unconfirmed: false, summary: null });
        }
      }
      if (miss !== null) {
        clearPending(dropDir, msgId);
        failures.push(`channel: ${miss}`);
        continue;
      }
      const ms = input.host.now().getTime() - startedAt;
      return ended({ via: 'channel', walked: true, unconfirmed: false, summary: `${seatName}: notified, not yet read (channel, ${String(ms)} ms)` });
    }
    if (leg === 'webhook') {
      const hook = declared.webhook;
      const routeRefusal = hook === undefined ? 'the receiving seat declares no webhook row' : webhookRefusal(hook, declared?.cli);
      if (hook === undefined || routeRefusal !== null) {
        failures.push(`webhook: ${routeRefusal ?? 'the receiving seat declares no webhook row'}`);
        continue;
      }
      await ensureStaged();
      const staged = stagedRecordOf();
      if (staged === null || !staged.ok) {
        failures.push(`webhook: ${staged === null ? 'the record could not be written' : staged.reason}`);
        continue;
      }
      // The reply's own write never posts an arrival, so a record already at the id is the
      // normal state here and no reason to skip the post: the claim decides who posts.
      // A re-send (E7b) posts again whatever an earlier post left: its claim, never the posted
      // mark, decides who posts, and a mark from an earlier post is no delivery of this attempt.
      // A stamped record's inbox-shaped body carries its numbered copy's header (E7b).
      const delivery = isStampedPayload(input.payload)
        ? () => { const n = takeCopyNumber(dropDir, msgId, 'webhook'); return n === null ? null : deliveryHeader(msgId, n); }
        : undefined;
      const posted = await postSeatWebhook(seatName, hook, input.payload, staged.signed, dropDir, input.host.home, input.host.now, file, input.project, input.payload.body, input.resend === true, delivery);
      const ms = input.host.now().getTime() - startedAt;
      if (posted.kind === 'posted') {
        return ended({ via: 'webhook', walked: true, unconfirmed: false, summary: `${seatName}: delivered (webhook, ${String(posted.ms)} ms)` });
      }
      if (posted.kind === 'unknown') {
        return ended({ via: 'webhook', walked: true, unconfirmed: true, summary: `${seatName}: sent (unconfirmed) (webhook, ${String(ms)} ms)` });
      }
      if (posted.kind === 'none' && input.resend !== true && (posted.why === 'claim-held' || posted.why === 'already-posted')) {
        const postedAlready = posted.why === 'already-posted';
        return ended({
          via: 'webhook',
          walked: true,
          unconfirmed: !postedAlready,
          summary: postedAlready
            ? `${seatName}: delivered (webhook, ${String(ms)} ms)`
            : `${seatName}: sent (unconfirmed) (webhook, ${String(ms)} ms; the bus is posting it)`,
        });
      }
      const why = posted.kind === 'failed'
        ? posted.reason
        : posted.kind === 'none' && posted.why === 'no-route'
          ? 'the adapter row names no usable route'
          : 'the post failed unexpectedly';
      failures.push(`webhook: ${why}`);
      continue;
    }
    if (leg === 'socket') {
      if (cli !== 'claude-code') {
        failures.push(`socket: ${cli} sessions have no cross-session socket`);
        continue;
      }
      if (socketSuppressed(input.root, input.host.home)) {
        failures.push(`socket: ${SOCKET_OFF_ON_ACTIVE}`);
        continue;
      }
      if (!SOCKET_SEND) {
        failures.push('socket: this build does not carry the cross-session socket');
        continue;
      }
      if (!socketEligible(socketWord, inbound)) {
        failures.push(`socket: ${preciseSocketSkipReason(socketWord, inbound)}`);
        continue;
      }
      if (heldStanding !== null) {
        failures.push(`socket: ${heldStanding}`);
        continue;
      }
      await ensureStaged();
      const attempt = await deliverSocketFrame(
        input.dir, input.who, from, aim, input.payload, failures, input.host, report, startedAt,
        false, inbound, false, false, { mode: 'first', staged: stagedRecordOf() },
      );
      if (attempt.kind === 'delivered') {
        return ended({ via: 'socket', walked: true, unconfirmed: false, summary: `${seatName}: delivered (socket)` });
      }
      failures.push(`socket: ${attempt.reason}`);
      continue;
    }
    if (leg === 'typed') {
      // The profile-gated typed wake is the one wake a reply's process may type: a profile that
      // declares none keeps the no-pane rule, and the walk goes on to the mailbox behind it.
      if (!walkingTyped || typedWake === null) {
        failures.push(`typed: ${NO_PANE_MESSAGING}`);
        continue;
      }
      if (input.typedRequest !== undefined) {
        if (input.typedRequest()) return ended({ via: 'typed', walked: true, unconfirmed: true, summary: `${seatName}: a typed wake was asked of the watch` });
        failures.push('typed: the watch takes no typed wake for this seat now');
        continue;
      }
      const found = findAgent(input.host, input.session, seatName);
      if (!found.ok) {
        failures.push(`typed: ${found.reason}`);
        continue;
      }
      if (isBareShellPane(input.dir, input.session, seatName, input.host.processInfo(input.session, found.pane))) {
        failures.push('typed: the seat is back at its shell; nothing was typed');
        continue;
      }
      const wakeTemplate = messageDisplayInForce({ home: input.host.home, root: input.root, team: file, now: input.host.now() });
      const wakeName = senderDisplayName(
        { seat: from, ...(input.payload.from_id === null ? {} : { id: input.payload.from_id }) },
        { ...input.naming, mode: 'nickname' },
      );
      const trigger = inlineWake(input.payload, input.host.home, typedWakeMaxFor(cli), 'typed') ?? readTriggerLine(seatName, input.session, {
        seat: from,
        team: input.sender.project,
        template: wakeTemplate,
        name: wakeName,
        body: input.payload.body,
        ageMs: 0,
      }, cli, 'Body too long; read it with: team drops --read.');
      if (trigger === null) {
        failures.push(`typed: the trigger would exceed ${String(TRIGGER_MAX)} characters`);
        continue;
      }
      await ensureStaged();
      const wake = await deliverTypedWakeSeat(
        quiet, input.dir, input.root, input.who, from, input.project, input.session, seatName, cli,
        found.pane, dropDir, input.payload, trigger, input.host, report, startedAt, failures, null, () => {}, false, stagedRecordOf(),
      );
      if (wake.delivered) {
        return ended({ via: 'typed', walked: true, unconfirmed: false, summary: `${seatName}: delivered (typed wake)` });
      }
      report.typedWake = { keysSent: wake.typed };
      failures.push(`typed: ${wake.reason}`);
      continue;
    }
    if (leg === 'native') {
      // A Codex seat's native route is its own runtime's queue, and the reply's process walks it
      // exactly as a send does: the same staged copy, the same fail-closed policy read, the same
      // bounded live readiness probe, and one pointer line handed to the seat's bound thread. A
      // queue acceptance is transport only — the signed read receipt the seat's own `inbox_read`
      // writes is still the one proof of a read.
      if (cli === 'codex') {
        // The route's clock starts here, before this process prepares anything for it: the
        // policy read, the staged copy and the bounded readiness probe all spend the signed
        // attempt budget rather than getting a fresh one.
        const routeStartedAt = input.host.now().getTime();
        await ensureStaged();
        // The control-flow view of the staged copy is the value before the closure ran, so the
        // copy is read through its declared type here.
        const staged = stagedRecordOf();
        if (staged === null || !staged.ok) {
          const why = staged === null ? 'the record could not be written' : staged.reason;
          failures.push(`native: ${why}`);
          continue;
        }
        // The receiving seat's signed chain sets the attempt budget. A chain that does not read
        // refuses the route rather than falling back to a release default no level chose.
        const deliveryTimeout = file === null
          ? { ok: false as const, why: 'the receiving team file could not be read; the native attempt budget is undecided' }
          : deliveryTimeoutInForce({
              home: input.host.home,
              entity: file.entity ?? '',
              projectId: projectIdOfTeam(input.host.home, file, input.root) ?? '',
              root: input.root,
              team: file,
              seat: seatName,
              now: input.host.now(),
            });
        // rfc-event-comms §3 (E6): one hand-over decision for the exact payload the queue gets.
        const nativeBody = legBody(input.payload, input.host.home, 'native', dropDir);
        const attempt = await (input.host.nativeRoute ?? deliverCodexNativeRoute)(
          {
            route: 'native',
            runtime: 'codex',
            copy: { dir: dropDir, name: msgId },
            root: input.root,
            home: input.host.home,
            session: input.session,
            seat: seatName,
            sender: { seat: from, team: teamIdOf(input.root) },
          },
          { id: msgId, record: staged.record, sentAt: input.payload.at, pointer: legText(nativeBody, input.payload) },
          {
            now: input.host.now,
            startedAt,
            routeStartedAt,
            deliveryTimeout,
            liveRoutesRemain: liveRoutesAfter(chosen, at, cli),
            skipStage: true,
            // Readiness is always read live: a queue that would hold the pointer is a route that
            // did not take the reply, never a hopeful enqueue.
            liveProbe: true,
          },
        );
        // E3: a route that did not report `enqueue` may still have handed the body to the runtime.
        if (attempt.outcome !== 'enqueue') settleLegBody(nativeBody, 'unknown'); // no adapter proves a refusal before hand-over: exposed-unconfirmed
        if (attempt.outcome === 'enqueue') {
          settleLegBody(nativeBody, 'yes', { dropDir, id: msgId, root: input.root, session: input.session, seat: seatName, home: input.host.home, wake: nativeBody.text ?? undefined, via: 'native' });
          clearEndpointBlocked(input.root, input.session, seatName);
          markPending(dropDir, {
            id: msgId,
            from: input.payload.from,
            to: seatName,
            body: input.payload.body,
            ts: input.host.now().toISOString(),
            thread: input.payload.thread,
            leg: 'native',
          });
          return ended({
            via: 'native',
            walked: true,
            unconfirmed: true,
            summary: `${seatName}: queued to its native runtime (drop ${String(input.payload.body.length)} characters)`,
          });
        }
        failures.push(`native: ${attempt.reason}`);
        if (attempt.reason.includes('not listening')) endpointDown = attempt.reason;
        continue;
      }
      // Any other CLI has no native route this walk can take. A Claude Code seat's native leg is
      // the sending session's own SendMessage, which this process is not, so the skip keeps its
      // true reason. Every other CLI is skipped without a failure: no reply of this seat's could
      // ever leave by it.
      if (cli !== 'claude-code') continue;
      failures.push(`native: ${NATIVE_LEG_UNAVAILABLE}`);
      continue;
    }
    if (leg === 'headless-resume') {
      // The seat's own CLI resumed headlessly for one turn: no TUI pane, so no keystroke. The
      // reply walks it for the profiles a send walks it for — Gemini and Cursor — with the same
      // staged copy, fail-closed budget and runtime; a CLI this build carries no resume runtime
      // for keeps the recorded skip, and the walk moves on.
      if (!isHeadlessResumeCli(cli)) {
        failures.push(`headless-resume: ${HEADLESS_RESUME_UNAVAILABLE_REASON}`);
        continue;
      }
      const routeStartedAt = input.host.now().getTime();
      await ensureStaged();
      const staged = stagedRecordOf();
      if (staged === null || !staged.ok) {
        const why = staged === null ? 'the record could not be written' : staged.reason;
        failures.push(`headless-resume: ${why}`);
        continue;
      }
      const deliveryTimeout = file === null
        ? { ok: false as const, why: 'the receiving team file could not be read; the headless-resume attempt budget is undecided' }
        : deliveryTimeoutInForce({
            home: input.host.home,
            entity: file.entity ?? '',
            projectId: projectIdOfTeam(input.host.home, file, input.root) ?? '',
            root: input.root,
            team: file,
            seat: seatName,
            now: input.host.now(),
          });
      const seatCwd = declared.cwd === undefined ? input.root : resolve(input.root, declared.cwd);
      // rfc-event-comms §3 (E6): one hand-over decision for the exact payload the queue gets.
      const nativeBody = legBody(input.payload, input.host.home, 'native', dropDir);
      const attempt = await deliverHeadlessResumeRoute(
        {
          route: 'headless-resume',
          cli,
          copy: { dir: dropDir, name: msgId },
          root: input.root,
          home: input.host.home,
          session: input.session,
          seat: seatName,
          sender: { seat: from, team: teamIdOf(input.root) },
          cwd: seatCwd,
        },
        { id: msgId, record: staged.record, pointer: legText(nativeBody, input.payload) },
        {
          now: input.host.now,
          startedAt,
          routeStartedAt,
          deliveryTimeout,
          liveRoutesRemain: liveRoutesAfter(chosen, at, cli),
          skipStage: true,
          ...(input.host.headlessResumeSpawn === undefined ? {} : { spawn: input.host.headlessResumeSpawn }),
        },
      );
      // E3: a route that did not report `enqueue` may still have handed the body to the runtime.
      if (attempt.outcome !== 'enqueue') settleLegBody(nativeBody, 'unknown'); // no adapter proves a refusal before hand-over: exposed-unconfirmed
      if (attempt.outcome === 'enqueue') {
        settleLegBody(nativeBody, 'yes', { dropDir, id: msgId, root: input.root, session: input.session, seat: seatName, home: input.host.home, wake: nativeBody.text ?? undefined, via: 'headless-resume' });
        return ended({
          via: 'headless-resume',
          walked: true,
          unconfirmed: true,
          summary: `${seatName}: resumed headlessly (drop ${String(input.payload.body.length)} characters)`,
        });
      }
      failures.push(`headless-resume: ${attempt.reason}`);
      continue;
    }
    if (leg === 'session') {
      failures.push('session: a reply does not create a session; the record waits in the bus inbox');
      continue;
    }
    // The drop leg closes the walk: the reply's record is already the mailbox's copy. A recorded
    // socket that is not listening reports the same blocked line a send does.
    return closeOnDrop();
  }
  return closeOnDrop();
}

/** The brief was typed into a compose seat's own box and the CLI never confirmed it. The
 *  message is on disk, and the one team.log line is the orchestrator's notice. Exit 1. */
function typedBriefNotSubmitted(io: Io, dir: string, who: string, seat: string, reason: string, host: SendHost, report: Report): number {
  return notSubmittedAt(io, dir, who, seat, reason, host, report);
}
/** A send that typed its line and was never taken: the trigger line of a drop-file send, or a
 *  compose seat's brief. One site, one exit id: both are the same outcome to a caller. */
function notSubmittedAt(io: Io, dir: string, who: string, seat: string, reason: string, host: SendHost, report: Report): number {
  const message = withId(`${seat}: not-submitted: ${reason}`, report);
  logLine(dir, 'send', who, message, host.now());
  if (report.json) writeSendError(io, 'send.not-submitted', message, report);
  else io.stderr(`team send: ${message}\n`);
  return 1; // exit: send.not-submitted
}

/** `send-drops`, the session directory, and the seat directory are each mode 0700.
 *  The leaf alone would leave the parents at the umask, so other users could list
 *  session ids and seat names. `.agents` itself is not changed. */
export function sealDropTree(dir: string, session: string, seat: string): void {
  // Creates the drop folders and narrows their modes: an effect.
  hostedCommit('drop tree');
  const root = mailTreeIn(dir);
  const sessionDir = join(root, session);
  const leaf = join(sessionDir, seat);
  mkdirSync(leaf, { recursive: true });
  chmodSync(root, 0o700);
  chmodSync(sessionDir, 0o700);
  chmodSync(leaf, 0o700);
}

/** The seat and channel. No drop file, nothing typed and no team.log line: a dry run writes
 *  nothing, and the log records writes. Exit 0, always. */
function dryRun(io: Io, seat: string, what: string, report: Report): number {
  report.sent = null;
  const summary = withId(`${seat}: dry-run: ${what}`, report);
  const plan: PlanStep[] = [{ step: 'send', seat, detail: what, prefix: '+' }];
  if (report.json) {
    writeAction(io, report, { status: 'dry-run', summary, dryRun: true, channel: null, plan });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.dry-run
}

/** One `--list` row: the name to type, the seat's human name as an address (`@<nickname>` in its
 *  own team, `<nickname>@<team>` in another), its CLI, its role, the project its team sits in,
 *  and whether its seat is stopped. A seat of another team reads `<seat>@<team>` in the name; a
 *  nickname reads `@<nickname>` in its own team and `<nickname>@<team>` in another, so every human
 *  name the listing prints is an address too. */
type SeatRow = { name: string; nickname: string | null; cli: string; role: string; stopped: boolean; project: string; reach: 'socket' | 'typed' };

/** `--list`: the file's seats and its entity's other teams' seats, nothing sent and no caller
 *  check. Exit 0, always. */
function listSeats(io: Io, host: SendHost, report: Report): number {
  const loaded = readTeamConfigForMail(io.cwd, { home: host.home });
  if (!loaded.ok) {
    const message = loaded.errors.map((problem) => (problem.line ? `line ${problem.line}: ${problem.message}` : problem.message)).join('; ');
    return configuration(io, message || 'the team file cannot be read', report);
  }
  report.project = loaded.team.project;
  report.session = loaded.team.session;
  // Phase 0b: every row carries the project its team sits in — the registry project whose teams
  // name this team, else the team's own project name (a team the registry places in none is its
  // own project). An injected registry answers for itself; with none, the registry the host's home
  // holds is the reading, bound to that home rather than to wherever the process runs.
  const teamId = teamIdOf(loaded.root);
  const found = host.projects ? host.projects.ofTeam(teamId) : projectRegistry.ofTeam(host.home, teamId);
  const project = found?.name ?? loaded.team.project;
  // The reach a send would take, judged from the declared CLI alone: a Claude Code seat carries
  // the cross-session channel, every other CLI the typed trigger. `--list` reads no pane and
  // dials nothing, so it claims no live address; a stopped seat renders `stopped` in its place.
  const seats: SeatRow[] = loaded.team.seats.map((seat) => {
    // The signed seat setting stands where the file word did, so the row prints the address the
    // resolver takes: every row the listing prints is a spec the resolver answers.
    const nickname = addressedNickname(host.home, loaded.root, seat);
    return {
      name: seat.name,
      // The `@<nickname>` form: every row the listing prints is a spec the resolver takes as it
      // stands, and a bare nickname would not be one outside the caller's team.
      nickname: nickname === undefined ? null : `@${nickname}`,
      cli: seat.cli,
      role: seat.role,
      project,
      reach: seat.cli === 'claude-code' ? 'socket' : 'typed',
      stopped: seat.stopped === true,
    };
  });
  // The caller's entity reaches past its own file: the machine's team registry holds every other
  // team of the same entity, and each of their seats is addressable as `<seat>@<team>` — the
  // team's own project name is the scope. A registry the home cannot read is reported as the
  // team file's own read is; a team whose record names another entity, or none, adds no row.
  let teams: Record<string, TeamRecord>;
  try {
    teams = readTeams(host.home);
  } catch (error) {
    return configuration(io, (error as Error).message, report);
  }
  const entity = teams[teamId]?.entity ?? loaded.team.entity ?? null;
  if (entity !== null) seats.push(...crossTeamRows(host, teams, teamId, entity));
  const summary = pluralCount(seats.length, 'seat');
  if (report.json) {
    writeJson(io, 'team.send.list', {
      format: 1 as const,
      project: loaded.team.project,
      session: loaded.team.session,
      seats,
      summary,
    });
  } else {
    io.stdout(`${contextLine(loaded.team.project, loaded.team.session)}\n`);
    const rows = seats.map((seat) => [seat.name, seat.nickname ?? '-', seat.role, seat.project, seat.stopped ? 'stopped' : seat.reach]);
    for (const line of renderTable({ headers: ['SEAT', 'NICKNAME', 'ROLE', 'PROJECT', 'REACH'], rows })) io.stdout(`${line}\n`);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.listed
}

/**
 * The seats of the other teams of one entity, as `--list` rows: each roster line's seat and role,
 * the CLI and lifecycle the agent record carries, and the project its team sits in. A roster line
 * whose agent record is gone or retired is skipped — no address reaches it. A team record that is
 * stopped or archived marks every seat it carries as stopped, as a stopped seat's own file does.
 * Teams are ordered by their own name, so the rows a person reads do not follow the registry's
 * key order.
 */
function crossTeamRows(host: SendHost, teams: Record<string, TeamRecord>, ownId: string, entity: string): SeatRow[] {
  const agents = new Map(readAgents(host.home).map((agent) => [agent.id, agent]));
  const rows: SeatRow[] = [];
  const others = Object.entries(teams)
    .filter(([id, record]) => id !== ownId && record.entity === entity)
    .sort(([, left], [, right]) => left.project.localeCompare(right.project));
  for (const [id, record] of others) {
    const found = host.projects ? host.projects.ofTeam(id) : projectRegistry.ofTeam(host.home, id);
    const project = found?.name ?? record.project;
    for (const entry of record.roster) {
      const agent = agents.get(entry.agent);
      if (!agent || agent.lifecycle === 'retired') continue;
      const nickname = seatSettingsOf({
        home: host.home,
        root: record.root,
        agentId: entry.agent,
        seat: entry.seat,
        teamId: id,
        entity: record.entity,
      }).nickname ?? entry.nickname;
      rows.push({
        name: `${entry.seat}@${record.project}`,
        nickname: nickname === undefined ? null : `${nickname}@${record.project}`,
        cli: agent.cli,
        role: entry.role,
        stopped: agent.lifecycle === 'stopped' || record.lifecycle === 'stopped' || record.lifecycle === 'archived',
        project,
        reach: agent.cli === 'claude-code' ? 'socket' : 'typed',
      });
    }
  }
  return rows;
}

function socketDirs(host: SendHost): string {
  return host.socketsDirAlt === undefined ? host.socketsDir : `${host.socketsDir}, ${host.socketsDirAlt}`;
}

/** A socket attempt's ending. `socketUnusable` marks a fallback that proved the receiving
 *  session has no dialable socket now — none for its pane, a recorded one gone, or a session
 *  started before its declaration — the walk's own evidence, which the reported class follows. */
type SocketAttempt =
  | { kind: 'delivered' }
  | { kind: 'delivered-unrecorded'; reason: string }
  | { kind: 'fallback'; reason: string; socketUnusable?: true };

/** What the walk records for the native leg when the sender cannot make the leg itself: the
 *  frame is the sending session's own cross-session SendMessage, which this process cannot make,
 *  so the leg cannot take this send, and the walk skips and records it. A sender whose own file
 *  declares Claude Code gets the handoff instead. */
const NATIVE_LEG_UNAVAILABLE = "unavailable; the native leg is the sending session's own SendMessage";

/**
 * The default path's first leg: one frame on the target's cross-session socket, nothing typed.
 * The address is resolved first — the registry's recorded one while it is still live, else the pane's
 * own processes — and a write the socket takes is the send: this channel has no
 * acknowledgement, so a taken frame is all this run can know. Every other ending comes back as
 * a reason for the caller to fall back to the typed trigger: no pane, no socket, a socket gone
 * or refusing, a frame past the measured limit. A recorded address whose write refuses gets one
 * live re-resolution first: a pid the registry has not caught up with must not cost the fast
 * path, while the record itself remains the registry's to refresh.
 *
 * A taken frame ends the sender's work at once — the frame was taken, so the send reports
 * `delivered (socket)` and returns. The pane is never read here: whether the receiving session
 * held the frame at its held-message dialog is the daemon's held step to see on its own 500 ms
 * beat (`src/daemon/presence/held.ts`), which raises `held` and marks the socket until the
 * seat's declaration is re-confirmed. A person's command must not wait a second on another
 * seat's screen.
 */
async function deliverSocketFrame(
  dir: string,
  who: string,
  from: string,
  to: Aim,
  payload: RecordPayload,
  /** The reasons the legs before this one did not take the send: the history line carries them. */
  failures: readonly string[],
  host: SendHost,
  report: Report,
  startedAt: number,
  wait = false,
  inbound: InboundDeclaration = { policy: null, declaredAt: null, source: null },
  /** True for a person-pane seat: no reader line, a person answers in its client. */
  personPane = false,
  /** False for a caller that writes the walk's one history line itself (the reply's own
   *  cascade): this leg then records nothing, and the caller's line carries the leg and the
   *  failures. A send leaves it true. */
  writeHistory = true,
  /** The store this walk keeps (`messaging.store`). `none`: the frame carries the signed record's
   *  bytes and nothing is written. `parallel`: the walk's own write runs beside this dial, and
   *  `settle` answers whether it landed before the leg reports delivered. `first`: the walk
   *  already staged the record and hands it in here. Left out, the leg writes its own copy before
   *  the dial, as it always has. */
  store?: {
    mode: 'parallel' | 'none' | 'first';
    /** `parallel` only: joins the walk's staging and answers whether the copy was written. */
    settle?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
    /** `first` only: the record `stageOnce` already wrote. */
    staged?: StagedForWalk | null;
  },
): Promise<SocketAttempt> {
  // The Claude adapter §1, at the frame itself: an active root is never dialed.
  if (socketSuppressed(to.root, host.home)) return { kind: 'fallback', reason: SOCKET_OFF_ON_ACTIVE };
  const msgId = payload.id;
  const body = payload.body;
  report.sent = msgId;
  // The address as written, when it was a form: every history line carries it beside the seat.
  const sentAs = to.sentAs === null ? {} : to.sentAs;
  const failed = failures.length > 0 ? { failed: [...failures] } : {};
  // The reader line names the record's own id, the same id the frame carries in `msg_id`: an
  // answering seat runs `team reply <id>` and a seat that needs no answer runs `team ack <id>`,
  // and both write its own signed read receipt (ADR D3). It addresses the record, never the
  // sender, so an owner-origin frame needs no reply target and no sending team. A person-pane
  // seat has no reader line at all: a person answers in their own client.
  const dropDir = seatMailDirIn(to.dir, to.session, to.seat);
  const existingIds = existingRecordIdsIn(dropDir);
  const compact = declaredCompactDeliveryAt(to, host.home);
  const reply = personPane
    ? null
    : compact
      ? compactReaderLine(msgId, existingIds)
      : readerLine(msgId, existingIds);
  let content = attributedBody(body, from, {
    record: payload,
    home: host.home,
    root: to.root,
    rule: payload.rule,
    compact: false,
  });
  // The record's exact text is signed here for the two stores that do not write the copy first:
  // `signRecord` has no clock and no nonce, so these are the same bytes the walk's own staging
  // writes. Under `none` they ride inside the frame — the frame is the only copy — and under
  // `parallel` they are what the relay is handed while the write runs beside this dial. A key
  // that cannot sign is the leg's own fallback, exactly as a copy that cannot be written is on
  // the `first` path, never an exception out of the walk.
  let carried: string | null = null;
  if (store !== undefined && (store.mode === 'parallel' || store.mode === 'none')) {
    try {
      carried = recordTextOf(signRecord(payload, host.home, store.mode === 'none' ? { stamp: false } : {}));
    } catch {
      return { kind: 'fallback', reason: 'the record could not be signed' };
    }
  }
  let bodyIncluded = true;
  if (Buffer.byteLength(content, 'utf8') > RUNTIME_WAKE_MAX) {
    content = `${content.split('\n')[0]}\n\nMessage too long for this wake. Read it with: team drops --read --id ${msgId} --seat ${to.seat}`;
    bodyIncluded = false;
  }
  // A body a carrier already handed over (its signed delivered receipt, bound to this record's
  // seat, checkout and session) is not carried again by an automatic redelivery — the watch's
  // ladder or the channel's socket retry: the frame is the ID-only wake, and the seat's own read
  // still serves the body. A message with no such receipt keeps the body.
  if (bodyIncluded && carrierDeliveryOf(dropDir, msgId, { to: to.seat, root: to.root, session: to.session }, host.home) !== null) {
    content = `${content.split('\n')[0]}\n\n${carriedPointer(msgId, to.seat)}`;
    bodyIncluded = false;
  }
  // rfc-event-comms §3 (E6): the frame's hand-over decision, taken once for the exact frame sent.
  const socketExposure = bodyIncluded ? exposeBody({ dropDir, root: to.root, session: to.session, seat: to.seat, msgId }, 'socket', host.home) : null;
  if (socketExposure?.kind === 'pointer') {
    content = `${content.split('\n')[0]}\n\n${pointerFor(msgId, null)}`;
    bodyIncluded = false;
  }
  // E7b: a stamped record's copy carries its delivery number, taken durably before the frame.
  if (bodyIncluded && isStampedPayload(payload)) {
    const n = takeCopyNumber(dropDir, msgId, 'socket');
    if (n === null) return { kind: 'fallback', reason: 'the delivery history could not be written' };
    content = wrapCopy(content, msgId, n, copySender(from, { record: payload, home: host.home, root: to.root }));
  }
  // The reader line rides with the body too: a seat handed the whole body still needs the id to
  // answer it on its thread.
  const frame = frameFor(content, msgId, reply, store?.mode === 'none' && carried !== null ? carried : undefined);
  if (frame.length > FRAME_LIMIT) {
    return { kind: 'fallback', reason: `the frame is ${String(frame.length)} characters, past the socket's measured limit of ${String(FRAME_LIMIT)}` };
  }
  // The pane is read live, by the seat's name: a recorded pane may have been reused by another
  // seat since the record was written, and its socket is not this seat's.
  const found: Found = findAgent(host, to.session, to.seat);
  if (!found.ok) return { kind: 'fallback', reason: found.reason };
  // The seat lock stays the gate: a command that holds it — a send typing a trigger, an `up`,
  // an outstanding --wait — keeps this fast path out, and the typed path below answers the
  // refusal exactly as it always has. The lock is read here, never taken: the fallback's own
  // delivery takes it for real. Held is not the same as present: a file a dead process, or a
  // process whose pid the OS has reused, left behind holds nothing, and the socket is walked.
  if (seatLockHolder(to.dir, to.session, to.seat) !== null) {
    return { kind: 'fallback', reason: 'another command holds the seat' };
  }
  (host as SnapshotSendHost).evictAgents?.(to.session);
  (host as SnapshotSendHost).evictProcessInfo?.(to.session, found.pane);
  const first = socketPathFor(host, to, found.pane);
  if (first === null) return { kind: 'fallback', reason: noSocketReason(host), socketUnusable: true };
  if (first.kind === 'stale') return { kind: 'fallback', reason: staleSocketReason(to, first.path, host.home), socketUnusable: true };
  // A session started before the file that declares `accept` changed was launched without the
  // setting in force: the frame would be held at its box, so the walk passes this leg over until
  // the seat's CLI host is restarted. The socket's own age is the evidence (`inboundIsLive`).
  const staleInbound = inboundStaleReason(inbound, first.path);
  if (staleInbound !== null) {
    return { kind: 'fallback', reason: staleInbound, socketUnusable: true };
  }
  // The record is on disk before the frame leaves: a frame the seat never reads still leaves a
  // signed record in its folder, which is the copy `team messages` and the watch read. Under
  // `parallel` the walk's own write is already running beside this dial, and under `none` there
  // is no copy at all: the frame carries the signed bytes instead.
  // E7b revision 3: the durable copy sits in the folder of the record's own era.
  const copyDir = recordFolderFor(seatMailDirIn(to.dir, to.session, to.seat), isStampedPayload(payload));
  if (copyDir === null) return { kind: 'fallback', reason: NO_STAMPED_FOLDER };
  const copy = { dir: copyDir, name: msgId };
  let recordText: string;
  if (carried !== null) {
    recordText = carried;
  } else if (store?.mode === 'first' && store.staged !== undefined) {
    if (store.staged === null) return { kind: 'fallback', reason: 'the record could not be written (the record was not staged)' };
    if (!store.staged.ok) return { kind: 'fallback', reason: `the record could not be written (${store.staged.reason})` };
    recordText = store.staged.record;
  } else {
    const written = await writeSendRecord(copy.dir, payload, host.home, host.now, report, to.project);
    if (!written.ok) return { kind: 'fallback', reason: `the record could not be written (${written.reason})` };
    recordText = written.record;
  }
  // One frame on the socket, through the relay's socket route. The caller's own dial is handed in,
  // so an injected host's transport is the transport this attempt uses. A recorded address whose
  // write refuses gets the same one live re-resolution it always did, as a second attempt.
  const message = { id: msgId, record: recordText, frame };
  const expectedAddressRecord = to.agentId === null ? null : getAgent(host.home, to.agentId);
  if (to.agentId !== null && (expectedAddressRecord === null || expectedAddressRecord.lifecycle !== 'running'
    || expectedAddressRecord.cli !== to.cli || expectedAddressRecord.reach.team !== (to.teamId ?? teamIdOf(to.root))
    || expectedAddressRecord.reach.session !== to.session || expectedAddressRecord.reach.seat !== to.seat)) {
    return { kind: 'fallback', reason: 'the addressed seat record changed', socketUnusable: true };
  }
  (host as SnapshotSendHost).evictAgents?.(to.session);
  (host as SnapshotSendHost).evictProcessInfo?.(to.session, found.pane);
  const dialProof = socketPathFor(host, to, found.pane);
  if (dialProof?.kind !== 'path' || dialProof.path !== first.path || inboundStaleReason(inbound, first.path) !== null) {
    return { kind: 'fallback', reason: 'the socket placement changed before delivery', socketUnusable: true };
  }
  // The Claude adapter §1, at the dial itself: the staging and placement reads above were awaited.
  if (socketSuppressed(to.root, host.home)) return { kind: 'fallback', reason: SOCKET_OFF_ON_ACTIVE };
  let usedAddress = first.path;
  let taken = await relayDeliver(
    { route: 'socket', socket: first.path, runtime: to.cli, copy },
    message,
    { now: host.now, dial: host.deliver },
  );
  if (taken.outcome !== 'delivered' && first.recorded
    && (expectedAddressRecord === null || getAgent(host.home, expectedAddressRecord.id)?.provenance.seq === expectedAddressRecord.provenance.seq)) {
    (host as SnapshotSendHost).evictProcessInfo?.(to.session, found.pane);
    (host as SnapshotSendHost).evictAgents?.(to.session);
    const retried = socketPathFor(host, { ...to, address: null }, found.pane);
    const live = retried?.kind === 'path' ? retried.path : null;
    if (live !== null && live !== first.path && inboundStaleReason(inbound, live) === null && !socketSuppressed(to.root, host.home)) {
      usedAddress = live;
      taken = await relayDeliver({ route: 'socket', socket: live, runtime: to.cli, copy }, message, { now: host.now, dial: host.deliver });
    }
  }
  if (taken.outcome !== 'delivered') return { kind: 'fallback', reason: taken.reason };
  // Only a taken socket with fresh placement proof is written back, under an identity
  // compare-and-write. A failed dial or a record replaced during the dial writes nothing.
  if (expectedAddressRecord !== null && expectedAddressRecord.cli === to.cli
    && expectedAddressRecord.reach.team === teamIdOf(to.root)
    && expectedAddressRecord.reach.session === to.session && expectedAddressRecord.reach.seat === to.seat) {
    (host as SnapshotSendHost).evictAgents?.(to.session);
    (host as SnapshotSendHost).evictProcessInfo?.(to.session, found.pane);
    const confirmed = socketPathFor(host, { ...to, address: usedAddress }, found.pane);
    if (confirmed?.kind === 'path' && confirmed.path === usedAddress && inboundStaleReason(inbound, usedAddress) === null) {
      try {
        if (!recordProvenAgentAddress(host.home, expectedAddressRecord, usedAddress)) {
          logLine(to.dir, 'send', who, `${to.seat}: its address record changed; the socket address was not written`, host.now());
        }
      } catch {
        logLine(to.dir, 'send', who, `${to.seat}: the proven socket address could not be recorded`, host.now());
      }
    }
  }
  // `parallel` ends the send only when both settled: the frame was taken, and the walk's own
  // write is joined here before this leg calls itself delivered. A write that failed leaves the
  // seat woken with nothing in its folder, which is `sent (unconfirmed)` — never the socket's
  // delivered — and the caller prints that ending.
  if (store?.mode === 'parallel') {
    const settled = store.settle === undefined ? { ok: true as const } : await store.settle();
    if (!settled.ok) {
      logLine(to.dir, 'send', who, `${to.seat}: the frame was taken, but the record was not written (${settled.reason})`, host.now());
      // The history line is written here even under `--wait`: no receipt can follow a record that
      // is not on disk, so this is the send's last word.
      appendHistory(to.project, to.root, host.home, { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, ...historySender(report), body, id: msgId, thread: payload.thread, outcome: 'sent (unconfirmed)', ms: host.now().getTime() - startedAt, via: 'socket', ...failed });
      return { kind: 'delivered-unrecorded', reason: settled.reason };
    }
  }
  if (bodyIncluded) {
    const delivered = { dropDir, id: msgId, root: to.root, session: to.session, seat: to.seat, home: host.home, via: 'socket' };
    if (socketExposure?.kind === 'expose') socketExposure.settle('yes', (owner) => recordDeliveredBody({ ...delivered, owner }));
    else recordDeliveredBody(delivered);
  }
  // Under the readable-wake policy, accepted full bodies settle their durable copies.
  // An oversized-body pointer stays unread until the receiver follows its explicit read hint.
  if (!wait && writeHistory) {
    appendHistory(to.project, to.root, host.home, { ts: host.now().toISOString(), from, to: to.seat, ...sentAs, ...historySender(report), body, id: msgId, thread: payload.thread, outcome: 'delivered', ms: host.now().getTime() - startedAt, via: 'socket', rule: payload.rule, ...failed });
  }
  return { kind: 'delivered' };
}

/** The event legs a seat's own resolved order lets a watch re-offer a stored message on. */
export type PermittedEventLegs = {
  /** Read-only inspection of the same walk a sender uses, when requested. */
  walk?: readonly WalkLeg[];
  /** The sender's existing dry-plan eligibility, only for the final chosen walk. */
  candidates?: readonly LegReport[];
  adapterRoot?: boolean;
  missingListener?: boolean;
  channel: boolean;
  socket: boolean;
  /** The Claude adapter's typed pointer (§2.4): permitted unless the pane is a person's or the
   *  seat's declared order leaves the `typed` word out (the protected pane's binding, signed in
   *  its team file or settings). Absent reads as not permitted. */
  pointer?: boolean;
  why?: string;
  /** The resolved walk has no wake route, including the watch's permitted pointer. */
  noLiveRoute?: string;
};

/**
 * The event legs a send to this seat would walk right now, read by the send's own order
 * resolution (`resolveWalkOrder`): the seat's signed settings, its team file, its project's word
 * and the whole delivery chain, with every exclusion they declare, a human's drop-only walk, the
 * held-box gate and the live channel probe. A watch that re-offers an unread message asks this,
 * so it never takes a route a send would not. A chain or settings record that cannot be read
 * permits nothing.
 */
export function permittedEventLegs(input: {
  dir: string;
  root: string;
  home: string;
  session: string;
  seat: string;
  team: TeamFile;
  now: () => Date;
  build?: () => BuildIdentity;
  inspectWalk?: boolean;
  /** A recorded temporary recipient has no declared team row. */
  cli?: string;
}): PermittedEventLegs {
  const declared = input.team.seats.find((one) => one.name === input.seat);
  const cli = input.cli ?? declared?.cli;
  if (cli === undefined) return { channel: false, socket: false, why: 'the team file names no such seat' };
  const read = resolveSeatOverrides({ home: input.home, root: input.root, seat: input.seat });
  if (!read.ok) return { channel: false, socket: false, why: `its settings record cannot be read (${read.why})` };
  let rawChain: DeliveryChain;
  try {
    rawChain = deliveryChainOf({
      root: input.root,
      seat: input.seat,
      home: input.home,
      file: input.team,
      projectOfTeam: (id) => projectRegistry.ofTeam(input.home, id),
      overrides: read.overrides,
      now: input.now(),
    });
  } catch (error) {
    if (!(error instanceof DeliveryChainUnreadable)) throw error;
    return { channel: false, socket: false, why: error.message };
  }
  const plan = resolveWalkOrder({
    dir: input.dir,
    root: input.root,
    home: input.home,
    session: input.session,
    seat: input.seat,
    cli,
    declared,
    team: input.team,
    rawChain,
    overrides: read.overrides,
    now: input.now,
    ...(input.build === undefined ? {} : { build: input.build }),
  });
  const inspection = input.inspectWalk ? {
    walk: plan.chosen, adapterRoot: plan.adapterRoot, missingListener: plan.missingListener,
    candidates: dryDeliveryPlan({ walk: plan.chosen, order: plan.order, cli, declaredOrder: plan.declaredOrder,
      human: plan.human, channelReason: null,
      socketReason: socketIneligibleReason(cli, plan.socketWord, plan.inbound, plan.heldStanding, true),
      webhookReason: plan.webhookReason, handoffEligible: false }),
  } : {};
  if (plan.human) return { ...inspection, channel: false, socket: false, pointer: false, why: 'its pane is a human\'s' };
  // The protected panes take no key, and wait for their hook or a pull:
  // - the entity's main orchestrator, which runs in the owner's pane by design: the orchestrator
  //   of the team whose project is the entity itself. It is found by its role in the signed team
  //   file, never guessed from a pane, and no order opts it in. Its one typed line is the watch's
  //   last resort (src/send/main-pane-fallback.ts), which this ordinary pointer never stands for;
  // - a person's pane (above);
  // - any seat whose declared order leaves the `typed` word out.
  // Every other seat, other teams' leads included, takes the pointer through the guarded seam.
  const mainOrchestrator = isMainOrchestrator(input.team, input.seat);
  const pointer = !mainOrchestrator && (!plan.declaredOrder || plan.ordered.includes('typed'));
  const channel = plan.chosen.includes('channel');
  const socket = plan.chosen.includes('socket');
  const watchPointer = pointer && (plan.adapterRoot
    || (plan.typedWake !== null && (declared?.watchWake ?? profileFor(cli)?.watchWake) === true));
  const directWake = plan.chosen.some((leg) => {
    if (leg === 'socket') return plan.socketNow;
    if (leg === 'webhook') return plan.webhookReason === null;
    return leg !== 'drop';
  });
  if (watchPointer || directWake) return { ...inspection, channel, socket, pointer };
  const reason = cli === 'claude-code'
    ? plan.channelFailed ?? plan.channelSkip ?? 'its resolved delivery order has no wake route'
    : 'its resolved delivery order has no wake route';
  return { ...inspection, channel, socket, pointer, noLiveRoute: reason };
}

/** The same read-only drop-only finding for check and status, including a restored Claude pane. */
export function dropOnlySeatNotes(input: {
  dir: string; root: string; home: string; session: string; team: TeamFile;
  seats: Readonly<Record<string, SeatState>>; now: () => Date;
  processes?: Readonly<Record<string, PaneProcesses | null>>;
}): string[] {
  return input.team.seats.flatMap((seat) => {
    const row = input.seats[seat.name];
    if (!claudeChannelSeat(seat) || seat.parked || row?.stage !== 'ready') return [];
    const recordedChannel = row.channel_launch === true || channelLaunchEnabled(row.launch_line ?? seat.launch);
    const replaced = row.pane !== undefined && seatProcessVerdict(row.launched, input.processes?.[row.pane]) === 'replaced';
    const restoredWithoutChannel = (row.channel_launch === false || (recordedChannel && replaced))
      && channelLaunchFallback(input.team, seat, input.root, input.home) === undefined;
    if (row.channel_launch === undefined && !recordedChannel) return [];
    const route = permittedEventLegs({ ...input, seat: seat.name });
    if (restoredWithoutChannel) {
      const label = route.noLiveRoute === undefined ? 'drop-only for channel push' : 'drop-only';
      const reason = route.noLiveRoute ?? 'the terminal host is running the pane without its recorded launch';
      return [`${seat.name}: ${label} (${reason}. To recover push, restore through its recorded launch)`];
    }
    return route.noLiveRoute === undefined ? [] : [`${seat.name}: drop-only (${route.noLiveRoute})`];
  });
}

/** The result of the watch's one socket redelivery for a channel push no receipt confirmed. */
export type ChannelRedelivery = { ok: true } | { ok: false; reason: string };

/**
 * The watch's one redelivery for a channel send: the same frame the socket leg would have
 * written, dialed now with the stored signed record, and marked on its history line and in the
 * walk's words as `redelivered: channel unconfirmed`. The receiving declaration is read exactly
 * as a send's socket leg reads it — a receiver that would hold the frame is never dialed — and a
 * taken frame is the delivery: no receipt is written, so the record stays unread for the seat's
 * own read and the unread pass re-wakes it like any other message. Every refusal comes back as a
 * reason the watch turns into its typed fallback; the wrapper itself never types and never clears
 * the marker.
 */
export async function redeliverChannelOnSocket(input: {
  host: SendHost;
  /** The receiving team's folder and root. */
  dir: string;
  root: string;
  project: string;
  session: string;
  seat: string;
  cli: string;
  dropDir: string;
  drop: { id: string; from: string };
  /** The receiving team's file, for the display naming and the seat's launch line. */
  team: TeamFile;
  launch?: string;
}): Promise<ChannelRedelivery> {
  const { host, dir, root, project, session, seat, cli, dropDir, drop } = input;
  if (cli !== 'claude-code') return { ok: false, reason: `${cli} sessions have no cross-session socket` };
  if (socketSuppressed(root, host.home)) return { ok: false, reason: SOCKET_OFF_ON_ACTIVE };
  if (!SOCKET_SEND) return { ok: false, reason: 'this build does not carry the cross-session socket' };
  const payload = verifiedPayloadOf(dropDir, drop.id, host.home);
  if (payload === null) return { ok: false, reason: "its signed record does not verify with this home's key" };
  const inbound = declaredInboundOf({ dir, root, session, seat, ...(input.launch === undefined ? {} : { launch: input.launch }) });
  // The same two words the walk's socket leg reads: the seat's own team-file declaration first,
  // then the launch's settings — a redelivery is that leg again, never a looser one.
  const socketWord = input.team.seats.find((one) => one.name === seat)?.inbound;
  const heldStanding = socketHeldReason(readHeldSocket(heldSocketPath(dir, session, seat)), inbound);
  if (heldStanding !== null) return { ok: false, reason: heldStanding };
  if (!socketEligible(socketWord, inbound)) return { ok: false, reason: socketSkipReason(socketWord, inbound) };
  // The reply line names the team the sender stood in; the registry's record for the sender is
  // the only word a watch has for a sender in another team. A local sender names this team.
  const fromTeam = payload.from_id === null
    ? teamIdOf(root)
    : getAgent(host.home, payload.from_id)?.reach.team ?? teamIdOf(root);
  const report: Report = { json: false, seat, sent: payload.id, project, session, from_team: fromTeam };
  const to: Aim = {
    seat,
    agentId: payload.to_id,
    session,
    cli,
    address: null,
    sentAs: null,
    dir,
    project,
    root,
    cross: false,
  };
  const attempt = await deliverSocketFrame(
    dir,
    payload.from,
    payload.from,
    to,
    payload,
    [CHANNEL_UNCONFIRMED_REASON],
    host,
    report,
    host.now().getTime(),
    false,
    inbound,
    false,
  );
  if (attempt.kind === 'delivered') return { ok: true };
  return { ok: false, reason: attempt.reason };
}

/**
 * The re-send scheduler's adapter (rfc-event-comms E7b, R3.4; src/queue/resend.ts): one stamped,
 * unsettled record offered once more through the receiving seat's current resolved delivery walk
 * — the walk a reply and a client send take (`walkReplyDelivery`), with every leg's own rules: a
 * Codex seat's native queue, the cross-session socket, the webhook (posted again), a headless
 * resume, and the bus inbox under them. The watch binds the walk no pane writer: a re-send's typed
 * wake is the watch's own guarded one (src/watch/unread.ts). Each leg that carries the body takes the next
 * numbered copy itself (`legBody`, the socket frame); the drop leg carries nothing new, so a
 * drop-only seat's next copy is its own next inbox read. The walk writes no second record (every
 * leg finds the stored one at its id), waits for no receipt, and prints nothing; one history
 * line names the leg that took the offer. Returns that leg, or null when none did.
 */
export async function resendStampedRecord(input: {
  host: SendHost;
  /** The receiving team's folder and root. */
  dir: string;
  root: string;
  project: string;
  session: string;
  seat: string;
  cli: string;
  dropDir: string;
  id: string;
  /** The receiving team's file, for the walk's order and the display naming. */
  team: TeamFile;
  /** The typed leg's request to the watch's own guarded typed wake; absent, the typed leg is
   *  passed over (this adapter never types). */
  typedRequest?: () => boolean;
  /** The walk goes on from the leg after this one (a typed request refused before any key). */
  startAfter?: 'typed';
  workObservation?: WorkBlockObservation;
}): Promise<string | null> {
  const { dir, root, project, session, seat, cli, dropDir, id, team } = input;
  const payload = verifiedPayloadOf(dropDir, id, input.host.home);
  // The record must be bound to this checkout, seat and session: the message key is the home's,
  // so a genuine record of another checkout could otherwise verify here under the same names.
  if (payload === null || !isStampedPayload(payload) || payload.to !== seat || payload.session !== session || !sameFolder(payload.root, root)) return null;
  // The offer waits for nothing: no receipt grace after a queue takes it, no channel push wait.
  const host: SendHost = { ...input.host, inboxGraceMs: 0, channelGraceMs: 0 };
  const quiet: Io = { stdout: () => {}, stderr: () => {}, cwd: root, env: {}, stdinIsTTY: false };
  // The sender's team only when its signed agent id resolves; an unresolved sender is named by its
  // signed spelling, never by a local seat or persona that shares the name.
  const boundTeam = payload.from_id === null ? null : getAgent(host.home, payload.from_id)?.reach.team ?? null;
  const fromTeam = boundTeam ?? teamIdOf(root);
  const naming = namingFor({ home: host.home, root, viewerTeam: teamIdOf(root), seat, file: team });
  const walk = await walkReplyDelivery({
    io: quiet,
    host,
    dir,
    root,
    project,
    session,
    seat,
    cli,
    payload,
    naming,
    file: team,
    sender: { teamId: fromTeam, project: team.project },
    address: null,
    who: 'watch',
    resend: true,
    ...(input.workObservation === undefined ? {} : { workObservation: input.workObservation }),
    typedRequest: input.typedRequest ?? (() => false),
    ...(input.startAfter === undefined ? {} : { startAfter: input.startAfter }),
  });
  const via = walk.walked && walk.via !== 'drop' && walk.endpointBlocked === undefined ? walk.via : null;
  // A typed request is no re-send yet: the watch's typed wake records it once the pointer was
  // typed, with its token; until then nothing is recorded and the record stays due.
  if (via === 'typed') return TYPED_REQUESTED;
  // A continuation after a refused typed request that no later leg took is withdrawn, not a re-send.
  if (via === null && input.startAfter !== undefined) return null;
  appendHistory(project, root, host.home, {
    ts: host.now().toISOString(),
    from: payload.from,
    to: seat,
    body: payload.body,
    id: payload.id,
    thread: payload.thread,
    outcome: 'awaiting receipt',
    note: via === null ? 'not acknowledged; re-send offered, no leg took it' : `not acknowledged; re-sent on the ${via}`,
    ...(via === null ? {} : { via }),
    ...(walk.failures.length > 0 ? { failed: [...walk.failures] } : {}),
  });
  return via;
}

/** The address this walk tries, read by the shared choice (`socketAddressOf`): the registry's
 *  recorded one while it is still live, else the pane's own processes. The host's folders are
 *  handed in the order discovery walks them — the primary one, then the alt folder when the
 *  holder has one — so the recorded address is read against the primary folder exactly as this
 *  walk always read it. */
function socketPathFor(host: SendHost, to: Aim, pane: string): SocketAddress | null {
  if (to.cli !== 'claude-code') return null;
  const sockets = host.socketsDirAlt === undefined ? host.socketsDir : [host.socketsDir, host.socketsDirAlt];
  const placed = livePlacement(host, { id: to.agentId ?? to.seat, cli: to.cli, reach: { session: to.session, seat: to.seat } });
  if ('error' in placed || placed.pane !== pane) return null;
  const processes = host.processInfo(to.session, pane);
  if (processes === null) return null;
  return socketAddressOf(to.address, processes, seatSocketDirs(host.home, to.root, to.session, to.seat, sockets));
}

/** The receiving seat's webhook row, read from its team file: an `Aim` carries the address, not
 *  the row, and this path is the one class read that has no team file in hand. A file that cannot
 *  be read proves no adapter — the conservative reading, never a guess. */
function declaredWebhookAt(to: Aim, home: string | undefined): Seat['webhook'] | undefined {
  try {
    const loaded = readTeamConfigForMail(to.root, home === undefined ? {} : { home });
    if (!loaded.ok) return undefined;
    return loaded.team.seats.find((seat) => seat.name === to.seat)?.webhook;
  } catch {
    return undefined;
  }
}

/** Whether the receiving seat's team file declares `compact_delivery: true`. */
function declaredCompactDeliveryAt(to: Aim, home: string | undefined): boolean {
  try {
    const loaded = readTeamConfigForMail(to.root, home === undefined ? {} : { home });
    if (!loaded.ok) return false;
    return loaded.team.seats.find((seat) => seat.name === to.seat)?.compactDelivery === true;
  } catch {
    return false;
  }
}

/** The class the receiving seat reads under once the walk proved one route unusable: that route
 *  is no evidence of a way to wake the seat any more, so the words say what will actually reach
 *  it — its other route, its webhook adapter, its next turn, or nothing. The evidence this walk
 *  did not disprove is kept: a failed socket leaves the runtime queue and the webhook adapter
 *  standing, and a failed queue leaves the socket and the adapter. A record that cannot be read
 *  keeps the class the launch line the registry carries implies. */
function classWithout(
  to: Aim,
  home: string | undefined,
  lost: { socket?: boolean; endpoint?: boolean },
  /** The receiving team file's row for the seat, when the caller has it: the launch line, human
   *  word, inbound word and webhook row the class was first read with. Without it the walk's own
   *  reading of the seat stands in, exactly as the first read did. */
  declaredRow?: Pick<Seat, 'cli' | 'launch' | 'human' | 'watchWake' | 'inbound' | 'webhook'>,
): ClassRead {
  let record: Pick<SeatState, 'id' | 'cli' | 'launch_line' | 'watcher' | 'agent_session' | 'codex_endpoint' | 'presence_binding'> | undefined;
  try {
    record = readState(to.dir).sessions[to.session]?.seats[to.seat];
  } catch {
    record = undefined;
  }
  // The handed-in row already carries the webhook; a read without a row (a frame redelivery has
  // no team file in hand) asks the file itself.
  const webhook = declaredRow === undefined ? declaredWebhookAt(to, home) : declaredRow.webhook;
  const read = seatDeliveryClass({
    dir: to.dir,
    root: to.root,
    session: to.session,
    seat: to.seat,
    declared: declaredRow ?? { cli: to.cli, launch: record?.launch_line ?? '', ...(webhook === undefined ? {} : { webhook }) },
    ...(record === undefined ? {} : { state: record }),
    ...(home === undefined ? {} : { home }),
  });
  const channel = read.evidence.channel;
  const socket = lost.socket === true ? false : read.evidence.socket;
  const webhookStanding = read.evidence.webhook;
  return {
    cls: effectiveDeliveryClass({
      declared: read.evidence.declared,
      watcher: read.evidence.watcher,
      channel,
      socket,
      endpoint: lost.endpoint === true ? false : read.evidence.endpoint,
      ...(read.evidence.human ? { human: true } : {}),
      ...(webhookStanding ? { webhook: true } : {}),
      ...(read.evidence.typedWake ? { typedWake: true } : {}),
    }),
    // The adapter is the only reason left for `push` when no direct route stands: a failed
    // socket or queue leaves it, and its wake belongs to the bus that announces the record.
    webhookOnly: webhookStanding && !channel && !socket,
    // The row the lowered class speaks for: a typed wake is the profile's, so the words need the
    // CLI and the pane's kind even after the walk disproved a leg.
    cli: record?.cli ?? declaredRow?.cli ?? to.cli,
    human: read.evidence.human === true,
    watchWake: read.evidence.watchWake,
  };
}

/** The class once the walk proved its socket unusable. */
function classWithoutSocket(to: Aim, home: string | undefined): ClassRead {
  return classWithout(to, home, { socket: true });
}

/** The two endings an address that cannot take a frame has, in the words a person reads: nothing
 *  was found for the pane, or the record names a socket that is gone — the second reported under
 *  the seat's real class, never dialed. */
function noSocketReason(host: SendHost): string {
  return `no socket was found for its pane's processes (looked in ${socketDirs(host)})`;
}

function staleSocketReason(to: Aim, path: string, home: string | undefined): string {
  // The words follow the class the walk can still prove; a webhook that is the only route left
  // reads as queued, since the send's webhook leg posts it next and the bus carries it after
  // this send returns. The typed-wake exception
  // applies here too: this sentence is read while the typed leg is still ahead of the walk, so a
  // profile that declares a typed wake says the seat reads the message at its next turn rather
  // than claiming it has no way to be woken. The event-adapter sentence is the class, not a leg
  // that ran, so a stale socket does not wear it.
  const words = classWords(classWithoutSocket(to, home), to.seat);
  const proved = words === 'woken through its event adapter' ? '' : `; ${words}`;
  return `the socket recorded for ${to.seat} (${path}) is gone${proved}`;
}

/** Raises the owner's `security.refused` for a denied identity or admission: the rule, the
 *  caller's seat, the seat it addressed and the folder the call stood in — never the message. */
function raiseSecurityRefusal(
  team: TeamFile,
  root: string,
  home: string,
  dir: string,
  caller: Caller,
  rule: 'placement' | 'admission',
  target: string | null,
  now: Date,
): void {
  raiseRefusalEvent({
    project: team.project,
    root,
    home,
    session: team.session,
    kind: 'security.refused',
    rule,
    object: {
      ...(target === null ? {} : { id: target }),
      ...(caller.kind === 'seat' ? { seat: caller.name } : caller.kind === 'owner' ? { seat: 'owner' } : {}),
      path: dir,
    },
    now,
  });
}

/** The caller a direct-work run names: the watch itself, built from the principal
 *  `sendWatchDirect` established after the actual verifier passed. It is never derived from io
 *  and never from the request. */
function watchCaller(principal: WatchSendPrincipal): Caller {
  return { kind: 'watch', session: principal.session, ...(principal.pane === undefined ? {} : { pane: principal.pane }) };
}

/** The watch context admission reads, or undefined for an ordinary run: the verified principal
 *  and the root this run actually loaded. The two are compared canonically at admission, so the
 *  context selects the loaded file, never an ambient working directory. */
function watchContext(host: SendHost, root: string): { principal: WatchSendPrincipal; root: string } | undefined {
  return host.watch === undefined ? undefined : { principal: host.watch, root };
}

/** The caller a reminder run names: the daemon itself, built from the principal
 *  `sendDaemonDirect` established after the state record and the single-instance lock proved this
 *  process is the daemon. Like the watch's, it is never derived from io and never from a request. */
function daemonCaller(): Caller {
  return { kind: 'daemon' };
}

/**
 * The caller an internal entry established for this run, or null for every ordinary run. The two
 * internal entries are the watch's direct-work send and the daemon's reminder send; each verified
 * its own authority before the run began and carries the principal that proved it. Nothing else in
 * the program reaches this: `placeCaller` never yields either kind, and no command line or io seam
 * can set one.
 */
function internalCallerOf(host: SendHost): Caller | null {
  if (host.watch !== undefined) return watchCaller(host.watch);
  if (host.daemon !== undefined) return daemonCaller();
  if (host.remoteMain !== undefined) {
    const { entity, seat, team, machine, origin } = host.remoteMain;
    return { kind: 'remote-main', entity, seat, team, machine, ...(origin === undefined ? {} : { origin }) };
  }
  return null;
}

/** The session an internal principal is judged in: the watch's captured session, or the team
 *  file's own for the daemon, which stands in no terminal and has no session of its own. */
function internalSessionOf(host: SendHost, team: TeamFile): string {
  return host.watch?.session ?? team.session;
}

/** The daemon context admission reads, or undefined for an ordinary run: the verified principal
 *  and the root this run actually loaded, compared canonically like the watch's. */
function daemonContext(host: SendHost, root: string): { principal: DaemonSendPrincipal; root: string } | undefined {
  return host.daemon === undefined ? undefined : { principal: host.daemon, root };
}

/** The sender label a record and a history line carry: a seat's name, the reserved word `watch`
 *  for the watch's own direct-work principal, `daemon` for the daemon's reminder principal, or
 *  `owner` for every other non-seat. */
function senderLabelOf(caller: Caller): string {
  return caller.kind === 'seat' ? caller.name : caller.kind === 'watch' ? 'watch' : caller.kind === 'daemon' ? 'daemon' : caller.kind === 'remote-main' ? REMOTE_MAIN_FROM : 'owner';
}

/** One direct route's recheck, read as a refusal on any refusal or throw: a guard that cannot
 *  answer never lets a transport stand. The reason travels to the walk's attempt ledger unchanged. */
function guardRefusal(guard: (() => { ok: true } | { ok: false; why: string }) | undefined): { ok: false; why: string } | null {
  if (guard === undefined) return null;
  try {
    const verdict = guard();
    return verdict.ok ? null : { ok: false, why: verdict.why };
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The recheck a direct route actually reads. When the run is the watch's own send, the watch
 * principal's actual verifier always runs first: it is composed here, from the principal the run
 * carries, so a caller that omits its own guard — or hands in one that always allows — cannot
 * replace it. A caller's guard, when present, may only narrow the principal's verdict, and a
 * refusal from either stands. The daemon's reminder principal is composed the same way. Every
 * other direct walk keeps exactly the guard it was given.
 */
function composedGuard(host: SendHost): (() => { ok: true } | { ok: false; why: string }) | undefined {
  const principal = host.watch;
  if (principal === undefined) {
    const daemon = host.remoteMain ?? host.daemon;
    if (daemon === undefined) return host.direct?.guard;
    const narrowing = host.direct?.guard;
    return () => {
      const mine = guardRefusal(() => daemon.recheck());
      if (mine !== null) return mine;
      return guardRefusal(narrowing) ?? { ok: true };
    };
  }
  const narrowing = host.direct?.guard;
  return () => {
    const mine = guardRefusal(() => principal.recheck());
    if (mine !== null) return mine;
    return guardRefusal(narrowing) ?? { ok: true };
  };
}

/**
 * Why the caller is not placed to send, or null — placement alone, never authority. The owner
 * always is; an unplaced caller is refused with its own reason; a seat must be the seat it names
 * in the session judged, on the pane the state records for it, exactly as `answer` judges, and
 * the two refusals it can name carry the repair.
 */
function placementProblemOf(caller: Caller, at: SeatStanding): string | null {
  if (caller.kind === 'unplaced') return caller.reason;
  if (caller.kind !== 'seat') return null;
  const verdict = callerVerdict(caller, caller.name, at);
  if (verdict.kind === 'no-pane') return noPaneRefusal(verdict.name);
  if (verdict.kind === 'another-pane') return anotherPaneRefusal(verdict.name, verdict.recordedPane);
  return null;
}

/**
 * Why a caller judged as the file's declared seat does not pass the placement check: the two pane
 * reasons above, and the session — a call placed in another session than the one the seat is
 * judged in, or carrying none, is not that seat. The placement check is a precondition of the
 * declared judgement, so it is asked wherever that judgement is reached, and this is the one
 * place the refusal for a session the caller is not placed in is written.
 */
function declaredPlacementProblem(caller: Caller, name: string, at: SeatStanding): string | null {
  const verdict = callerVerdict(caller, name, at);
  if (verdict.kind === 'no-pane') return noPaneRefusal(verdict.name);
  if (verdict.kind === 'another-pane') return anotherPaneRefusal(verdict.name, verdict.recordedPane);
  if (verdict.kind === 'refused') {
    return `seat ${name} stands in session ${at.session}, and this call is not placed in it: a caller of another session is not that seat`;
  }
  return null;
}

/** Why the send is admitted, and the rule that admitted it — or why it is not. A refusal carries
 *  `grantInvalid` when it is the send-grant refusal proper: a record names the pair but is not
 *  signed by the owner, so the words name the record and the line that re-issues it signed. */
export type Admission = { ok: true; rule: string; sender: Agent | DeclaredSender | RemoteMainSender | 'owner' | 'watch' | 'daemon' | 'terminal' } | { ok: false; why: string; grantInvalid?: boolean };

/**
 * The authority rule for this send: `admitSend`, over the registry's own records, default deny.
 * The sender's record is its identity — the agent id the drop file's header names — and the
 * target is the agent the spec resolved to, or, on the declared-seat path, the seat this run
 * judged against the caller's own team. The team's record comes from the live file this run
 * judged, which is the seed the registry projects; a registered team's own record joins it when
 * addressing crosses teams.
 *
 * A caller the store holds no record for is judged as the seat the live file declares, when the
 * file declares it and the caller stands where the state records that seat — its pane, in the
 * session judged: the bootstrap case, where a team that has never been registered talks to itself
 * before any record exists. A caller the file declares but the state does not record standing is
 * refused by the placement check, with the two repairs the state can name. That judgement reaches
 * only its own team — the declared seat has no id to carry across teams — and it is never
 * granted: a grant names a record's identity. A caller the file does not declare, and any send
 * that would leave the file's team, stays refused with the commands that write the record.
 *
 * A record names a sender only where the call stands as it — the record's own seat, running, on
 * the pane the record holds, in its session, and on the pane the state records for that seat
 * (`recordIdentityProblem`; the same verdict `who.ts` asks of a seat). A call whose name matches a
 * record but does not stand as it is refused, never bound: a pane renamed to a registered seat's
 * name, and a caller of that name in another session, are not that seat, and must not send with
 * its id. A registry-resolved target does not skip this: the sender's identity is judged the same
 * way on every path, before any rule is asked.
 *
 * The last rule is read only once the registry's own rules have refused: the owner's send-grants
 * folder, and, only when it holds a record, the clock that decides expiry — the same order `up`
 * and `init` ask the grants in. A record the folder returns still has to name this caller's own
 * record and this receiver (`sendGrantFor`); a grant for another pair is not a grant here, so
 * nothing looser than the pair reaches `admitSend`.
 *
 * `reply` is handed in by `team reply` alone, and only after it verified the records it stands
 * on. `open-thread` says the answered record verified and the thread is open; the reply rule —
 * the last one `admitSend` asks — can then admit a pair no rule above admits.
 * `main-orchestrator-thread` is the narrower answer to the entity's main orchestrator: the
 * answered record verified, its sender is the entity's main orchestrator, and the thread's
 * opening record is that same sender's and this seat's. `admitSend` asks the chain place and the
 * reach's setting again, and that marker never falls through to the generic rule.
 */
export function admissionOf(
  caller: Caller,
  team: TeamFile,
  target: Pick<Target, 'team' | 'agent'> | null,
  seatName: string,
  home: string,
  fileTeamId: string,
  now: () => Date,
  at: SeatStanding,
  reply?: ReplyContext,
  watch?: { principal: WatchSendPrincipal; root: string },
  daemon?: { principal: DaemonSendPrincipal; root: string },
  live?: Pick<SendHost, 'agents'>,
  stateDir?: string,
): Admission {
  if (caller.kind === 'owner') return { ok: true, rule: 'the owner', sender: 'owner' };
  if (caller.kind === 'unplaced' && isLite({ home, team }) && (target === null || target.agent.reach.team === fileTeamId)) {
    return { ok: true, rule: 'the terminal under lite', sender: 'terminal' };
  }
  if (caller.kind === 'watch') return watchAdmissionOf(caller, team, target, seatName, watch, stateDir);
  if (caller.kind === 'daemon') return daemonAdmissionOf(team, target, seatName, daemon);
  if (caller.kind === 'remote-main') return remoteMainAdmissionOf(caller, team, target, seatName, stateDir);
  const record = recordFor(home, team.session, caller.kind === 'seat' ? caller.name : '');
  // A record is bound to a call only where the call stands as it: the record's own seat, running,
  // on the pane the record holds, in its session, and on the pane the state records for that seat
  // (`callerVerdict`). Session and seat name bind no one — a pane renamed to a registered seat's
  // name is not that seat, and a caller of the same name in another session is not either — so a
  // record the call does not stand as refuses instead of acting for it. Nobody is judged by it.
  if (record !== null) {
    const identity = recordIdentityProblem(caller, record, at, live, stateDir);
    if (identity !== null) return { ok: false, why: identity };
  }
  const declared = record === null ? declaredSenderOf(caller, team, fileTeamId, stateDir) : null;
  const sender = record ?? declared;
  if (sender === null) return { ok: false, why: noAgentRecord(caller, declared) };
  // The declared seat is a reading of the caller, not a record: it is judged as that seat only
  // where the state records the seat standing. The declared-target path asks this up front; asked
  // here too, a resolved spec asks it whatever the target's record state.
  if (declared !== null) {
    const placement = declaredPlacementProblem(caller, declared.seat, at);
    if (placement !== null) return { ok: false, why: placement };
  }
  // The team the sender's own rules are read in: the record's own team, or, for a declared
  // sender, the live file's.
  const ownTeam = record === null ? fileTeamId : record.reach.team;
  // The target the rules judge: the resolved agent's own record when the registry answered the
  // spec — it names the team a cross-team send lands in — else the seat the caller's team was
  // asked for, as the declared-seat path always had it.
  const judged: SendSide = target === null ? { seat: seatName, team: ownTeam } : target.agent;
  // A declared sender's judgement stops at its own team: with no record there is no identity for
  // a rule that crosses teams to read, so a send that would leave stays refused. Under lite,
  // same-entity cross-team sends are admitted by `admitSend` below.
  const liteSend = isLite({ home, team });
  if (record === null && teamOf(judged) !== fileTeamId && !liteSend) return { ok: false, why: noAgentRecord(caller, declared) };
  const records = admitRecordsOf(home, team, ownTeam, target);
  // Admission reads the registered memberships and the asker's verified home chain, once per
  // reach with its existing default. Served projects supply membership, never policy.
  // Membership is the registry's derived view: the raw records keep only the legacy stored
  // `teams` list, which no writer maintains any more, so a project would reach admission naming
  // no team and its rules would never fire. `list` derives each project's teams from the team
  // records, the one place membership is stored.
  const projects: AdmitProjects = {};
  const registeredTeams = readTeams(home);
  for (const project of projectRegistry.list(home)) {
    if (project.id !== undefined) projects[project.id] = {
      ...project,
      teams: project.teams.filter(id => project.entity !== null && registeredTeams[id]?.entity === project.entity),
    };
  }
  const crossing = teamOf(judged) !== ownTeam;
  const chain = record !== null && crossing
    ? crossTeamsFor(home, team, fileTeamId, record, now())
    : { ok: true as const, declared: {} };
  if (!chain.ok && !liteSend) return { ok: false, why: `the asker's crossing policy could not be verified: ${chain.why}` };
  const context: AdmitContext = { projects, crossTeams: chain.ok ? chain.declared : {}, ...(reply !== undefined ? { reply } : {}) };
  const verdict = admitSend(sender, judged, records, undefined, context);
  if (verdict.ok) return { ok: true, rule: verdict.rule, sender };
  // The grant folder is asked for a recorded sender alone: a grant names an identity, and the
  // declared one has none yet. So the header it would write never claims a grant.
  if (record !== null) {
    const reads = readSendGrantReads(home);
    const grants = reads.filter((read) => read.state === 'verified');
    if (grants.length > 0) {
      const grant = sendGrantFor(record, judged, grants, records, now());
      if (grant !== undefined) {
        const granted = admitSend(record, judged, records, grant, context);
        if (granted.ok) return { ok: true, rule: granted.rule, sender: record };
      }
    }
    // A record that names the pair and is not signed by the owner is told apart from no record at
    // all: the refusal names it and prints the exact line that recreates it signed, so an upgrade
    // that invalidates an older record leaves a repair the owner can paste, not a silent route.
    const unverified = unverifiedGrantFor(record, judged, reads, records, now());
    if (unverified !== undefined) return { ok: false, why: unverifiedSendGrantRefusal(unverified, home), grantInvalid: true };
  }
  return { ok: false, why: verdict.why };
}

/**
 * The watch's own admission. A watch is not a seat: no seat or registry-record identity rule can
 * bind it, and its authority is the direct-work record `sendWatchDirect` verified with the actual
 * verifier before this run began. It admits exactly what the watch is for — one declared seat of
 * the team file it was verified against, in that file's session, under that file's canonical
 * root — and nothing else. A resolved address is read only where it resolves to this same root,
 * session and declared seat; every other address, grant, file or reply refuses. The target may
 * never be a person's pane or the owner.
 */
function watchAdmissionOf(
  caller: Extract<Caller, { kind: 'watch' }>,
  team: TeamFile,
  target: Pick<Target, 'team' | 'agent'> | null,
  seatName: string,
  watch: { principal: WatchSendPrincipal; root: string } | undefined,
  stateDir?: string,
): Admission {
  if (watch === undefined) {
    return { ok: false, why: 'the watch sends only through its own verified direct-work entry; no principal stands behind this run' };
  }
  // The captured root, canonically, is the only root this watch may act in. A team file with the
  // same session name in another root is another team, and the refusal comes before any staging.
  if (!samePath(watch.principal.root, watch.root)) {
    return { ok: false, why: `the watch was verified for its captured root, and this run loaded another root: same session names do not make another root's team` };
  }
  if (caller.session !== team.session || watch.principal.session !== team.session) {
    return { ok: false, why: `the watch stands in session ${caller.session}, not this team file's ${team.session}; nothing was sent` };
  }
  // A resolved address is allowed only when it is the plain declared seat this same file names;
  // an agent id, nickname or another team's seat is a spec the watch never carries.
  if (target !== null) {
    if (!samePath(target.team.root, watch.root)) {
      return { ok: false, why: `${target.agent.reach.seat}: it resolves to another team's record, and the watch wakes a seat of its own team file only` };
    }
    if (seatName !== target.agent.reach.seat || target.agent.reach.session !== team.session) {
      return { ok: false, why: `${seatName}: the watch addresses a declared seat by its own name and session, never a resolved spec` };
    }
  }
  const seat = target === null ? seatName : target.agent.reach.seat;
  const declared = team.seats.find((entry) => entry.name === seat)
    ?? (stateDir !== undefined ? temporarySeatOf(stateDir, team, seat) : undefined);
  if (declared === undefined) {
    return { ok: false, why: `${seat}: it is not a declared seat; the watch wakes a seat of its own team file only` };
  }
  if (declared.human === true) {
    return { ok: false, why: `${seat}: the pane is a person's, and the watch wakes seats only` };
  }
  return { ok: true, rule: "the watch's direct-work authority", sender: 'watch' };
}

/**
 * The daemon's own admission. The daemon is no seat either: its authority is the principal
 * `sendDaemonDirect` established after the state record and the single-instance lock proved this
 * process is the daemon. It admits exactly what a reminder's due instant addresses — one declared,
 * non-human seat of a team file in a checkout the daemon hosted, in that file's session, matched
 * canonically against the verified principal's recipient list — and nothing else. A resolved
 * address is read only where it resolves to the same root, session and seat; every other address,
 * grant, file or reply refuses. The target may never be the owner or a person's pane.
 */
function daemonAdmissionOf(
  team: TeamFile,
  target: Pick<Target, 'team' | 'agent'> | null,
  seatName: string,
  daemon: { principal: DaemonSendPrincipal; root: string } | undefined,
): Admission {
  if (daemon === undefined) {
    return { ok: false, why: 'the daemon sends only through its own internal entry; no principal stands behind this run' };
  }
  // The checkouts the daemon hosted when the principal was established, canonically: a team file
  // with the same session name in a checkout it did not host is another team.
  if (!daemon.principal.roots.some((hosted) => samePath(hosted, daemon.root))) {
    return { ok: false, why: 'the daemon was verified for the checkouts it hosted, and this run loaded a checkout it did not: same session names do not make another team' };
  }
  // A resolved address is allowed only when it is the plain declared seat this same file names;
  // an agent id, nickname or another team's seat is a spec a reminder never carries.
  if (target !== null) {
    if (!samePath(target.team.root, daemon.root)) {
      return { ok: false, why: `${target.agent.reach.seat}: it resolves to another team's record, and the daemon addresses a seat of a checkout it hosts only` };
    }
    if (seatName !== target.agent.reach.seat || target.agent.reach.session !== team.session) {
      return { ok: false, why: `${seatName}: the daemon addresses a declared seat by its own name and session, never a resolved spec` };
    }
  }
  const seat = target === null ? seatName : target.agent.reach.seat;
  if (seat === 'owner') {
    return { ok: false, why: 'owner: the daemon addresses a declared seat of a team it hosts, never the owner' };
  }
  if (daemon.principal.notice === 'external-alarm') {
    const proof = daemon.principal.externalAlarm;
    const declared = team.seats.filter(entry => entry.name === seat);
    const addressed = daemon.principal.recipients.some(entry => samePath(entry.root, daemon.root) && entry.session === team.session && entry.seat === seat);
    if (!proof || proof.entity !== team.entity || proof.target !== `${seat}@${team.project}` || !addressed
      || declared.length !== 1 || declared[0]!.human || declared[0]!.role === 'owner') {
      return { ok: false, why: 'external alarm: only its exact granted non-human recipient in this entity is admitted' };
    }
    const fresh = daemon.principal.recheck();
    return fresh.ok ? { ok: true, rule: "the daemon's external-alarm notice", sender: 'daemon' } : fresh;
  }
  // A stuck-child notice is one message to the loaded team's lead. The recipient list still has
  // to name that lead, so the principal cannot be reused for any other seat. The lead is who the
  // notice is for, including when that seat is a person's: the seat's own delivery order decides
  // the transport, and no other seat is admitted by this notice.
  if (daemon.principal.notice === 'stuck-child' || daemon.principal.notice === 'seat-blocked' || daemon.principal.notice === 'drops-archived' || daemon.principal.notice === 'seat-status') {
    const notice = daemon.principal.notice === 'stuck-child'
      ? 'a stuck-child notice'
      : daemon.principal.notice === 'seat-blocked' ? 'a blocked-episode notice'
        : daemon.principal.notice === 'seat-status' ? 'a seat-status notice' : 'a drops-archive notice';
    if (team.orchestrator === '' || seat !== team.orchestrator) {
      return { ok: false, why: `${seat}: ${notice} goes to this team's lead and to nobody else` };
    }
    const addressed = daemon.principal.recipients.some((entry) => samePath(entry.root, daemon.root) && entry.session === team.session && entry.seat === seat);
    if (!addressed) {
      return { ok: false, why: `${seat}: ${notice} names the lead in the checkout the daemon hosted` };
    }
    const declared = team.seats.find((entry) => entry.name === seat);
    if (declared === undefined) {
      return { ok: false, why: `${seat}: it is not a declared seat; the daemon addresses a seat of a team it hosts only` };
    }
    return {
      ok: true,
      rule: daemon.principal.notice === 'stuck-child'
        ? STUCK_CHILD_RULE
        : daemon.principal.notice === 'seat-blocked' ? SEAT_BLOCKED_RULE
          : daemon.principal.notice === 'seat-status' ? SEAT_STATUS_RULE : "the daemon's drops-archive notice",
      sender: 'daemon',
    };
  }
  // The recipient list the due instant carries is the whole of what this principal may address:
  // a declared seat that is not on it was not due, and is refused before anything is staged.
  const addressed = daemon.principal.recipients.some((entry) => samePath(entry.root, daemon.root) && entry.session === team.session && entry.seat === seat);
  if (!addressed) {
    return { ok: false, why: `${seat}: the reminder's due instant does not address this seat in this team; nothing was sent` };
  }
  const declared = team.seats.find((entry) => entry.name === seat);
  if (declared === undefined) {
    return { ok: false, why: `${seat}: it is not a declared seat; the daemon addresses a seat of a team it hosts only` };
  }
  if (declared.human === true) {
    return { ok: false, why: `${seat}: the pane is a person's, and the daemon addresses seats only` };
  }
  return { ok: true, rule: "the daemon's reminder authority", sender: 'daemon' };
}

/**
 * The remote main orchestrator's own admission. Its authority is the owner-signed
 * remote-main record and the sshd ancestry `team remote-main send` verified before this run began
 * (src/remote-main/admit.ts), asked again before every transport. It admits what the entity's main
 * orchestrator rule admits on its own machine — any declared seat of a team of its entity — and
 * nothing else: another entity's team, the owner, or a resolved address outside the loaded team.
 */
function remoteMainAdmissionOf(
  caller: Extract<Caller, { kind: 'remote-main' }>,
  team: TeamFile,
  target: Pick<Target, 'team' | 'agent'> | null,
  seatName: string,
  stateDir?: string,
): Admission {
  if (team.entity === undefined || team.entity === null || team.entity !== caller.entity) {
    return { ok: false, why: `team ${team.project} is not a team of entity ${caller.entity}; the main orchestrator of another machine reaches its own entity's teams only` };
  }
  if (target !== null) {
    if (target.team.project !== team.project || target.agent.reach.session !== team.session || seatName !== target.agent.reach.seat) {
      return { ok: false, why: `${seatName}: the main orchestrator of another machine addresses a declared seat of the loaded team by its own name` };
    }
  }
  const seat = target === null ? seatName : target.agent.reach.seat;
  if (seat === 'owner') return { ok: false, why: 'owner: the main orchestrator of another machine addresses a seat, never the owner' };
  if (!team.seats.some((entry) => entry.name === seat) && (stateDir === undefined || temporarySeatOf(stateDir, team, seat) === undefined)) {
    return { ok: false, why: `${seat}: it is not a declared seat of team ${team.project}; the file's seats are ${seatList(team)}` };
  }
  return {
    ok: true,
    rule: REMOTE_MAIN_RULE,
    sender: { remoteMain: true, entity: caller.entity, seat: caller.seat, team: caller.team, machine: caller.machine, ...(caller.origin === undefined ? {} : { origin: caller.origin }) },
  };
}

/** Whether two paths name the same place canonically; an unreadable side is not the same place. */
function samePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}
/**
 * Why the watch's target is not the exact seat its own pass read, or null when it is. The watch
 * wakes a seat the registry holds a running record for, and the record, the state and the pass
 * must all name the same seat, session, pane and CLI: a record that stopped, a pane reused, or a
 * file that now names another CLI refuses before any route is attempted. The live pane read
 * (`direct.expect`) already answered the session's own view; this is the durable evidence behind it.
 */
function exactWatchTarget(host: SendHost, to: Aim, bound: { pane: string; cli: string }, dir: string): string | null {
  const record = recordFor(host.home, to.session, to.seat);
  if (record === null) {
    return `${to.seat}: the registry holds no record for it in session ${to.session}, and the watch wakes a recorded seat only; nothing was sent`;
  }
  if (record.lifecycle !== 'running') {
    return `the registry's record for seat ${to.seat} is ${record.lifecycle}, not running; nothing was sent`;
  }
  if (record.reach.seat !== to.seat || record.reach.session !== to.session) {
    return `the registry's record names ${record.reach.seat} in session ${record.reach.session}, not ${to.seat} in ${to.session}; nothing was sent`;
  }
  if (record.reach.pane !== bound.pane) {
    const on = record.reach.pane === null ? 'no pane' : `pane ${record.reach.pane}`;
    return `the registry records ${on} for seat ${to.seat}, and the pass read pane ${bound.pane}; nothing was sent`;
  }
  if (record.cli !== bound.cli) {
    return `the registry records ${record.cli} for seat ${to.seat}, and the pass read ${bound.cli}; nothing was sent`;
  }
  const recorded = standingOf(dir, to.session, { kind: 'seat', name: to.seat, pane: bound.pane, session: to.session }).recordedPane;
  if (recorded !== bound.pane) {
    const on = recorded === undefined ? 'no pane' : `pane ${recorded}`;
    return `the state records ${on} for seat ${to.seat}, and the pass read pane ${bound.pane}; nothing was sent`;
  }
  return null;
}

/** Why a caller with no registry record is refused, with the commands that write the record: a
 *  seat the live file declares is recorded where it already runs by `register`, and `up` registers
 *  every seat its run leaves standing, so the seat is judged by its own row afterwards either way.
 *  A caller the file does not declare is named `up` alone: `register` reads the same file, and it
 *  would refuse a name that file does not hold. */
function noAgentRecord(caller: Caller, declared: DeclaredSender | null): string {
  const register = declared === null ? '' : `\`team register ${declared.seat}\` records the seat where it already runs, or `;
  return `sender ${describeCaller(caller)} has no agent record on this machine, so no rule admits the send (${RULE_SUMMARY}); ${register}\`team up\` registers a seat it leaves standing`;
}

/** A reported conversation mismatch is never this record's sender. An integration with no
 *  report, or a record-only path with no live reader, keeps its existing placement checks. */
export function reportedConversationProblem(
  record: Agent,
  pane: string,
  live?: Pick<SendHost, 'agents'> & { home?: string },
  ancestors: () => readonly { pid: number }[] | null = readAncestors,
  stateDir?: string,
): string | null {
  if (record.reach.agent_session == null) return null;
  const panes = live?.agents(record.reach.session)?.filter((agent) => agent.pane === pane) ?? [];
  const reported = panes.filter((agent) => agent.session !== undefined && agent.session !== record.reach.agent_session);
  if (reported.length > 0) {
    // The same CLI process with a new conversation: a compaction or a cleared conversation keeps
    // the process and changes the id herdr reports (the orchestrator, 2026-11-12). The proof is
    // the record's own socket address, `<folder>/<pid>.sock`, naming a process that is one of
    // this call's own ancestors: the call runs inside the very CLI the record reaches, so the
    // record follows the one conversation the pane reports, and the call stands.
    const pid = /\/(\d+)\.sock$/.exec(record.reach.address ?? '')?.[1];
    const fresh = reported.length === 1 && panes.length === 1 ? reported[0]!.session : undefined;
    if (pid !== undefined && fresh !== undefined && live?.home !== undefined
      && (ancestors() ?? []).some((process) => process.pid === Number(pid))) {
      try {
        const wrote = recordAgentSessionWhen(live.home, record.id, fresh, (current) =>
          current.reach.agent_session === record.reach.agent_session && current.reach.address === record.reach.address
            ? true : 'the record changed while this call read it');
        if (wrote.kind === 'written') {
          // The seat's state follows too, or the next `team up` copies the old conversation back
          // over the record (seen 2026-11-12). Only a state that still names the old one moves.
          if (stateDir !== undefined) {
            try {
              updateState(stateDir, (state) => {
                const held = state.sessions[record.reach.session]?.seats[record.reach.seat];
                if (held === undefined || held.agent_session !== record.reach.agent_session) return false;
                held.agent_session = fresh;
                return true;
              }, { writeWhen: (moved) => moved });
            } catch { /* the record moved; the state keeps its own until the next launch */ }
          }
          return null;
        }
      } catch { /* the refusal below stands */ }
    }
    return `the live conversation on pane ${pane} does not match the registry's conversation for seat ${record.reach.seat}; this call is not proven as that seat; run team up or team restart ${record.reach.seat}`;
  }
  return null;
}

/** Why a call may not act as the agent record its name found: null when it may — the call is a
 *  seat standing as the record holds it, on the pane the record names, in the record's session,
 *  with the record running, and the state recording that seat on that same pane (`callerVerdict`,
 *  the pane proof every admitted seat meets). Session and seat name alone bind nobody: a pane
 *  renamed to a registered seat's name is not that seat, and a caller of that name in another
 *  session is not it either. */
function recordIdentityProblem(caller: Caller, record: Agent, at: SeatStanding, live?: Pick<SendHost, 'agents'>, stateDir?: string): string | null {
  const name = record.reach.seat;
  if (caller.kind !== 'seat') {
    return `the registry holds agent ${record.id} for seat ${name}, and this call is ${describeCaller(caller)}: a record is its own seat's, never a placement beside it`;
  }
  if (record.lifecycle !== 'running') {
    return `the registry's record for seat ${name} is ${record.lifecycle}, not running: only a running seat acts as its own record`;
  }
  if (record.reach.session !== caller.session) {
    return `seat ${name} stands in session ${record.reach.session}, and this call is not placed in it: a caller of another session is not that seat`;
  }
  if (record.reach.pane !== caller.pane) {
    const on = record.reach.pane === null ? 'no pane' : `pane ${record.reach.pane}`;
    return `the registry records ${on} for seat ${name} in session ${record.reach.session}, and this call is on pane ${caller.pane}: a pane renamed to a seat's name is not that seat`;
  }
  const conversation = reportedConversationProblem(record, caller.pane, live, readAncestors, stateDir);
  if (conversation !== null) return conversation;
  const verdict = callerVerdict(caller, name, at);
  if (verdict.kind === 'no-pane') return noPaneRefusal(verdict.name);
  if (verdict.kind === 'another-pane') return anotherPaneRefusal(verdict.name, verdict.recordedPane);
  if (verdict.kind === 'refused') {
    return `seat ${name} stands in session ${at.session}, and this call is not placed in it: a caller of another session is not that seat`;
  }
  return null;
}

/** The seat the live file declares for a caller the store holds no record for: its own name, the
 *  file's team id, and the role the file gives it. Null for a caller that is not a seat, or a
 *  name the file does not declare; whether the caller stands where the state records that seat is
 *  asked beside this judgement, never read from the name alone. */
function temporarySeatOf(dir: string, team: TeamFile, seatName: string, session = team.session): Seat | undefined {
  const like = temporarySeatLike(dir, session, seatName);
  if (like === null) return undefined;
  const template = team.seats.find((one) => one.name === like);
  if (template === undefined) return undefined;
  return { ...template, name: seatName, stopped: false };
}

function declaredSenderOf(caller: Caller, team: TeamFile, fileTeamId: string, stateDir?: string): DeclaredSender | null {
  if (caller.kind !== 'seat') return null;
  const seat = team.seats.find((one) => one.name === caller.name)
    ?? (stateDir !== undefined ? temporarySeatOf(stateDir, team, caller.name) : undefined);
  if (!seat) return null;
  return { seat: seat.name, team: fileTeamId, role: seat.role, declared: true };
}

/** The registry's record whose name this session holds for a seat: the most recently updated one,
 *  retired records left out. Null when the store holds none. A candidate only — the call is bound
 *  to it by `recordIdentityProblem`, which asks that the call stands as the record holds it. */
function recordFor(home: string, session: string, seat: string): Agent | null {
  if (seat === '') return null;
  let found: Agent | null = null;
  for (const agent of readAgents(home)) {
    if (agent.lifecycle === 'retired') continue;
    if (agent.reach.session !== session || agent.reach.seat !== seat) continue;
    if (!found || agent.provenance.updated_at >= found.provenance.updated_at) found = agent;
  }
  return found;
}

/** The admission records a send is judged against: every registered team — so a target in another
 *  team is judged by that team's own record — and, over it, the live file of each team of the pair,
 *  which is the seed the registry projects. The file's project, entity, lead and operator, with the
 *  roster the store holds for that team and the file's own seats behind it; a file seat the file
 *  names as its lead carries the `leads` capability there, so the rules read the file's own lead off
 *  the line the file declares it on, whichever spelling — the `leads` mark, or the legacy
 *  `coordinator:` key a 0.3.5/0.4 file still uses — named it. The receiving team's file is read for
 *  the same reason: its registry roster may have been written before the `leads` capability existed,
 *  so the record alone cannot say who leads it, and a send keyed on the record would refuse a lead
 *  whose file names one. A roster line's role word is read only by the operator pair, on both
 *  sides and from the file's line where it writes one; every other rule reads a place, a
 *  capability or a grant.
 */
function admitRecordsOf(
  home: string,
  team: TeamFile,
  teamId: string,
  target: Pick<Target, 'team' | 'agent'> | null,
): AdmitTeams {
  const records = readTeams(home);
  overlayTeam(home, records, team, teamId);
  if (target !== null) {
    // The key is the spelling the target's own record uses, exactly as `teamOf` reads it — that is
    // the record `admitSend` asks for. The caller's team is overlaid above already.
    const receivingId = target.agent.reach.team;
    if (receivingId !== teamId) {
      const receiving = readTeamConfigForMail(target.team.root, { home });
      if (receiving.ok) overlayTeam(home, records, receiving.team, receivingId);
    }
  }
  return records;
}

/** One team's live file, laid over the registry's record: the file's project, entity, lead and
 *  operator, and the roster — the store's agent lines for the team, with the file's own seats
 *  behind them. A file seat carries `leads` where the file resolved it as the lead (from the
 *  `leads` mark or the legacy `coordinator:` key alike), so the project rules and the lead rule
 *  read the file's own place in the chain, never a role's word; the one rule that does read a role
 *  word, the operator pair, gets the word the file writes today on a store line. An `entity:` the
 *  file names wins;
 *  a file that names none keeps the entity the registry recorded, the precedence the listing and
 *  the nickname scope read — a key left out of the seed never erases a recorded entity. */
function overlayTeam(home: string, records: AdmitTeams, team: TeamFile, teamId: string): void {
  // The file's own assistant, by the place the file gives it: the capability rides the seat's
  // line, whether the line comes from the registry or from the file's seats below it.
  const assistantSeat = team.seats.find((seat) => seat.assistant === true)?.name;
  const registeredSeats = new Set((records[teamId]?.roster ?? []).map((entry) => entry.seat));
  const roster: AdmitTeam['roster'] = [];
  for (const agent of readAgents(home)) {
    if (agent.lifecycle === 'retired' || agent.reach.team !== teamId) continue;
    // The file's line is the seat's present word: a role it writes now decides as it writes it,
    // and the signing role the record was registered under stands only where the file no longer
    // declares the seat. An agent record with no declaration in the live file or registered team
    // roster is marked `declared: false` so the same-entity rule never treats registration alone
    // as a declaration.
    const line = team.seats.find((seat) => seat.name === agent.reach.seat);
    const isDeclared = line !== undefined || registeredSeats.has(agent.reach.seat);
    roster.push({
      agent: agent.id, seat: agent.reach.seat, role: line?.role ?? agent.signing.role,
      ...(agent.reach.seat === assistantSeat ? { assistant: true } : {}),
      ...(isDeclared ? {} : { declared: false }),
    });
  }
  for (const seat of team.seats) {
    if (!roster.some((entry) => entry.seat === seat.name)) {
      roster.push({
        agent: '', seat: seat.name, role: seat.role, leads: seat.name === team.orchestrator,
        ...(seat.assistant === true ? { assistant: true } : {}),
      });
    }
  }
  records[teamId] = {
    project: team.project,
    entity: team.entity ?? records[teamId]?.entity ?? null,
    orchestrator: team.orchestrator,
    operator: team.operator,
    roster,
  };
}

/** The nickname a declared seat answers to: the one its signed record sets, standing where the
 *  file's word did, and the file's own when no record signs one. A record that does not verify
 *  signs nothing, so a broken record never takes the file's word away. */
function addressedNickname(home: string | null, root: string, seat: Seat): string | undefined {
  return seatOverridesOf({ home, root, seat: seat.name }).nickname ?? seat.nickname;
}

function seatList(team: TeamFile): string {
  const names = team.seats.map((seat) => seat.name);
  return names.length === 0 ? '(none)' : names.join(', ');
}

/** The socket frame was taken, or a transport leg's own drop read wrote a signed receipt
 *  (the native queue's, a headless resume's, or a typed trigger's). Exit 0, always. The note
 *  names the path — `socket` — and `read` for a signed receipt, whose own words are
 *  `delivered (read)`: the seat read the message, which is not a claim that it acted on it.
 *  `via` names the channel the read came through. */
function delivered(io: Io, seat: string, report: Report, note?: string, via?: 'typed' | 'native' | 'headless-resume'): number {
  const summary = withId(`${seat}: delivered${note === undefined ? '' : ` (${note})`}`, report);
  const read = note === 'read';
  if (report.json) {
    writeAction(io, report, {
      status: read ? 'delivered (read)' : 'delivered',
      summary,
      channel: read ? (via ?? 'typed') : note === 'socket' ? 'socket' : 'typed',
    });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.delivered
}

/** The session leg's ending: the receiving CLI printed its own session line with an id, and that
 *  session is the delivery. There is no read receipt to wait for — the agent runs in the CLI's
 *  own remote session, which writes no team record — so the printed line is the whole proof, and
 *  the id is what the sender and the history line keep. Exit 0. */
function deliveredSession(io: Io, seat: string, report: Report, session: string): number {
  const summary = withId(withDelivery(`${seat}: delivered (session ${session})`, report), report);
  if (report.json) {
    writeAction(io, report, { status: 'delivered', summary, channel: 'session' });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.session-created
}

/** A leg's success with no read receipt: on the drop leg the message is the 0600
 *  drop file in the seat's folder and nothing was typed; on the typed leg the trigger left the
 *  composer and the drop is still the message; a native or headless route's record waits for a
 *  receipt that has not come back. The `note` says which — a typed send's names the
 *  trigger and the receipt. The drop leg's ending to a seat nothing wakes
 *  while it is idle says `queued, not woken` instead — the same word the history line carries —
 *  because `sent (unconfirmed)` reads like success while the drop waits for a turn nothing gives.
 *  Exit 0, always. */
function sentUnconfirmed(io: Io, seat: string, report: Report, ms: number, leg: 'drop' | 'typed' | 'native' | 'headless-resume' | 'webhook' | 'socket' | 'session', note?: string): number {
  const notWoken = leg === 'drop' && dropNotWoken(report);
  const status: 'sent (unconfirmed)' | 'queued, not woken' = notWoken ? 'queued, not woken' : 'sent (unconfirmed)';
  const blocked = leg === 'drop' && report.endpointBlocked !== undefined ? endpointBlockedLine(seat, report.endpointBlocked) : undefined;
  const summary = withId(blocked ?? withDelivery(`${seat}: ${status} (${leg}, ${String(ms)} ms${note === undefined ? '' : `; ${note}`})`, report), report);
  if (report.json) {
    writeAction(io, report, { status, summary, channel: leg });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.sent-unconfirmed
}

/** The seat's own server wrote the notification. That marker is not a receipt and not a
 *  turn, so the summary says `notified, not yet read` and never `woken`. The signed receipt
 *  that follows is what promotes the record. Exit 0, always. */
function sentChannel(io: Io, seat: string, report: Report, ms: number): number {
  const summary = withId(withDelivery(`${seat}: notified, not yet read (channel, ${String(ms)} ms)`, report), report);
  if (report.json) {
    writeAction(io, report, { status: 'sent (channel)', summary, channel: 'channel' });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.sent-channel
}

/** The seat's own webhook adapter answered the sender's post with 2xx: the routine took the
 *  arrival, which is the leg's whole proof — the routine's own run is not a read receipt, so the
 *  ending is never `delivered (read)`. The ending names its own leg, so it carries its own exit
 *  id: `send.delivered` is the channel's site above, this one is the adapter's. Exit 0, always. */
function deliveredWebhook(io: Io, seat: string, report: Report, ms: number): number {
  const summary = withId(`${seat}: delivered (webhook, ${String(ms)} ms)`, report);
  if (report.json) {
    writeAction(io, report, { status: 'delivered', summary, channel: 'webhook' });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n`);
  }
  return 0; // exit: send.delivered-webhook
}

/** A reply record on the thread arrived within the window: printed, and the send is over. Exit 0, always. */
function answered(
  io: Io,
  seat: string,
  read: { reply: string; msg_id: string | null },
  report: Report,
  channel: 'socket' | 'typed' | 'drop' | 'mcp-inbox' | 'native' | 'headless-resume' | 'channel' | 'session' | 'webhook' = 'socket',
  thread: string | null = report.sent,
): number {
  const summary = withId(`${seat}: answered`, report);
  if (report.json) {
    writeAction(io, report, { status: 'answered', summary, channel, reply: read.reply, replyId: read.msg_id, thread });
  } else {
    openText(io, report);
    io.stdout(`${summary}\n${read.reply}\n`);
  }
  return 0; // exit: send.answered
}

/** The record was sent, and the wait window closed with no reply on the thread (the thread stays open). Exit 1, always. */
function timedOut(io: Io, seat: string, seconds: number, report: Report): number {
  const why = `sent, no reply on the thread within ${String(seconds)}s; the thread stays open`;
  const message = withId(`${seat}: timeout: ${why}`, report);
  if (report.json) writeSendError(io, 'send.timeout', message, report);
  else io.stderr(`team send: ${message}\n`);
  return 1; // exit: send.timeout
}

/** The message is on disk — or, on the socket's path, in the frame the session's own
 *  held-message dialog keeps — and the pane was left untouched. Exit 1, always. The note names
 *  the path, in the delivery lines' own shape (`socket`). */
async function held(io: Io, dir: string, who: string, seat: string, reason: string, host: SendHost, report: Report, note?: string): Promise<number> {
  const label = note === undefined ? 'held' : `held (${note})`;
  let reporting = '';
  const scope = report.holdScope;
  if (scope !== undefined && !scope.dry) {
    const stored = report.sent !== null;
    const result = reportHeldSend({
      ...scope, home: host.home, seat, reason, at: host.now().toISOString(),
      id: report.sent ?? host.sendId?.() ?? randomUUID(), stored, prepareOnly: true,
    });
    if (result.ok) {
      if (result.existing) {
        reporting = `; ${String(result.count)} held send${result.count === 1 ? '' : 's'}; lead notice already recorded`;
      } else {
        // A notice uses the sender's ordinary admission and delivery walk. Reporting recursion is
        // disabled only for that notice; the drift and admission guards still run unchanged.
        let output = '';
        const noticeIo = { ...io, stdout: (text: string) => { output += text; }, stderr: (_text: string) => {} };
        let code = 1;
        let status = 'unconfirmed';
        let failure = 'the notice send did not confirm delivery';
        let admittedTransportFailure = false;
        try {
          code = await runSendWithSnapshot([scope.leadSpec, result.notice.body, '--json'], noticeIo,
            { ...host, sendId: () => result.notice.id }, false);
          const noticeResult = JSON.parse(output) as { status?: string; error?: { id?: string; message?: string }; delivery?: LegReport[] };
          status = noticeResult.status ?? 'unconfirmed';
          failure = noticeResult.error?.message ?? failure;
          // These delivery errors are emitted only after ordinary send admission. Require an
          // actual attempted leg too; refused legs, holds, malformed output and unknown errors
          // prove no admitted transport failure and cannot authorize a runtime inbox write.
          admittedTransportFailure = (noticeResult.error?.id === 'send.unreachable' || noticeResult.error?.id === 'send.not-delivered')
            && Array.isArray(noticeResult.delivery)
            && noticeResult.delivery.some((leg) => leg.state === 'attempted')
            && !noticeResult.delivery.some((leg) => leg.state === 'refused');
        } catch {
          failure = 'the ordinary notice send could not complete';
        }
        if (code !== 0 && admittedTransportFailure) {
          const queued = writeRuntimeNotice({
            ...scope, home: host.home, id: result.notice.id, body: result.notice.body, at: result.notice.at,
          });
          if (queued.ok) await announceArrival(queued.payload);
          status = queued.ok ? `not delivered (${failure}); queued for the lead reader` : `not delivered (${failure}); ${queued.reason}`;
        } else if (code !== 0) {
          status = `refused or admission unknown (${failure}); no runtime fallback written`;
          // Report back inside the sender's team through the same admission path. A refusal
          // here also writes no runtime copy: metadata does not confer send authority.
          if (scope.senderLeadSpec !== '' && scope.senderLeadSpec !== scope.leadSpec) {
            let ownOutput = '';
            const ownIo = { ...io, stdout: (text: string) => { ownOutput += text; }, stderr: (_text: string) => {} };
            try {
              const ownCode = await runSendWithSnapshot([scope.senderLeadSpec,
                `Held-send notice to ${scope.leadSpec} was refused or admission was unknown: ${failure}\n${result.notice.body}`, '--json'],
                ownIo, { ...host, sendId: () => result.notice.id }, false);
              const ownResult = JSON.parse(ownOutput) as { status?: string; error?: { message?: string } };
              status += `; sender lead ${ownCode === 0 ? ownResult.status ?? 'notified' : `not notified (${ownResult.error?.message ?? 'send failed'})`}`;
            } catch { status += '; sender lead notification could not complete'; }
          }
        }
        reporting = `; ${String(result.count)} held send${result.count === 1 ? '' : 's'}; lead notice ${status}`;
      }
    } else reporting = `; held-send reporting failed: ${result.reason}`;
    if (!stored) reporting += '; body not read or kept; retry after repair';
  }
  const message = withId(`${seat}: ${label}: ${reason}${reporting}`, report);
  logLine(dir, 'send', who, message, host.now());
  if (report.json) writeSendError(io, 'send.held', message, report);
  else io.stderr(`team send: ${message}\n`);
  return 1; // exit: send.held
}

/** What showed the seat took the line, as the log words it. A box that cleared with no status or
 *  transcript evidence reads `trigger taken, no read receipt yet`: the line left the composer,
 *  and the only proof of a read is a receipt that has not come. */
function evidenceOf(result: DeliverResult): string {
  if (result.evidence === 'taken') return TRIGGER_TAKEN_NOTE;
  return result.evidence === 'transcript' ? 'the transcript shows the drop read' : `herdr status ${result.status ?? 'working'}`;
}

/** The trigger was typed and never taken: the seat did not begin processing it. The message is on
 *  disk, and the one team.log line is the orchestrator's notice. Exit 1, always. */
function notSubmitted(io: Io, dir: string, who: string, seat: string, result: DeliverResult, where: string, host: SendHost, report: Report): number {
  const box = result.box === undefined ? 'the box could not be read' : result.box === '' ? 'the box is empty' : `the box holds ${JSON.stringify(result.box)}`;
  const reason = `the seat did not take the trigger after ${String(result.tries)} Enter${result.tries === 1 ? '' : 's'}; ${box}; ${where}`;
  return notSubmittedAt(io, dir, who, seat, reason, host, report);
}

/** A refusal: the message was not written, and the reason says why. Exit 1, always. Outside a
 *  team's folder there is no team log to append to (`dir` is null), so the refusal is reported
 *  and not written down. */
function refuse(io: Io, dir: string | null, who: string, reason: string, host: SendHost, report: Report): number {
  if (dir !== null) logLine(dir, 'send', who, `refused: ${reason}`, host.now());
  if (report.json) writeSendError(io, 'send.refused', `refused: ${reason}`, report);
  else io.stderr(`team send: refused: ${reason}\n`);
  return 1; // exit: send.refused
}

/** A refusal the admission decided: the send-grant refusal has words of its own — the record and
 *  the line that re-issues it signed — and reports its own exit id, so a reader can tell a route
 *  that never had a grant from one whose grant needs signing again. */
function refuseAdmission(io: Io, dir: string | null, who: string, admission: Extract<Admission, { ok: false }>, host: SendHost, report: Report): number {
  if (admission.grantInvalid === true) {
    if (dir !== null) logLine(dir, 'send', who, `refused: ${admission.why}`, host.now());
    if (report.json) writeSendError(io, 'send.grant-invalid', `refused: ${admission.why}`, report);
    else io.stderr(`team send: refused: ${admission.why}\n`);
    return 1; // exit: send.grant-invalid
  }
  return refuse(io, dir, who, admission.why, host, report);
}

/** The next copy of a durably stamped record owned by the active Claude re-send scheduler.
 *  An intended write or unreadable history cannot promise a scheduled delivery. */
function scheduledDeliveryOf(report: Report, host: SendHost): number | null {
  const queue = report.resendQueue;
  if (queue === undefined || (report.sent !== null && report.sent !== queue.id)) return null;
  if (!claudeAdapterRoot('claude-code', queue.root, host.home) || recordStampAt(queue.dropDir, queue.id) !== true) return null;
  if (attemptLedger(queue.dropDir, queue.id).attempts >= MAX_RESEND_ATTEMPTS) return null;
  const history = copyHistory(queue.dropDir, queue.id);
  if (history === 'unknown') return null;
  // Merely reporting the next number never takes it: the scheduler reserves its own copy.
  report.sent = queue.id;
  return history.copies + 1;
}

/** The detector refused the send, or a typed wake was not taken. The drop is already in the
 *  recipient's inbox when this line is reached: the sentence says so, and nothing is typed.
 *  A missing route is queued instead when the re-send scheduler owns the durable record
 *  (`scheduledDeliveryOf`): `sent`, `delivered` and `read` keep their meaning. Exit 1 when not
 *  delivered, exit 0 when queued. */
async function notDelivered(
  io: Io,
  dir: string,
  who: string,
  seat: string,
  reason: CantWorkReason | 'no live route' | 'seat blocked',
  host: SendHost,
  report: Report,
  /** The recipient's store is `none`: nothing was written, and the line says so. */
  unstored = false,
  detail?: string,
): Promise<number> {
  const scope = report.holdScope;
  if (!unstored && report.sent && report.seat && scope && !scope.dry) {
    await noteWakeDelivery({ home: host.home, root: scope.root, session: scope.session, seat: report.seat,
      id: report.sent, at: host.now(), delivered: false, attempt: `send:${report.sent}`,
      reason: detail ?? report.endpointBlocked ?? `${reason}${report.deliveryWords ? `; ${report.deliveryWords}` : ''}` });
  }
  const next = reason === 'no live route' && !unstored ? scheduledDeliveryOf(report, host) : null;
  const held = reason === 'no live route' && !unstored && report.heldWithoutRoute === true;
  const reconnect = reason === 'no live route' && report.missingListenerSeat ? `; ${channelReconnectHint(report.missingListenerSeat)}` : '';
  if (next !== null) {
    const message = withId(held
      ? `${seat}: held, not woken: no live route${reconnect}; queued for delivery ${String(next)} when a route returns; do not resend`
      : `${seat}: queued: delivery ${String(next)} will follow (up to two automatic reoffers); do not resend`, report);
    logLine(dir, 'send', who, message, host.now());
    if (report.json) writeAction(io, report, { status: 'queued', summary: message, nextDelivery: next });
    else { openText(io, report); io.stdout(`${message}\n`); }
    return 0; // exit: send.queued
  }
  const kept = unstored
    ? '; not kept (store none)'
    : report.sent !== null && report.sent !== '' ? `; kept in ${seat}'s inbox` : '';
  const message = withId(held
    ? `${seat}: held, not woken: no live route${reconnect}${kept}`
    : `${seat}: not delivered: ${detail ?? reason}${reconnect}${kept}`, report);
  logLine(dir, 'send', who, message, host.now());
  if (report.json) writeSendError(io, 'send.not-delivered', message, report);
  else io.stderr(`team send: ${message}\n`);
  return 1; // exit: send.not-delivered
}

/** The seat's launch is running (`launchHoldsMail`): the drop is kept for the launch, which hands
 *  it to the new CLI once it is ready. Exit 0, as a queued delivery. */
function heldForLaunch(io: Io, dir: string, who: string, seat: string, host: SendHost, report: Report): number {
  const message = withId(`${seat}: queued: its CLI is starting; its launch hands this message to it once it is ready; do not resend`, report);
  logLine(dir, 'send', who, message, host.now());
  if (report.json) writeAction(io, report, { status: 'queued', summary: message });
  else { openText(io, report); io.stdout(`${message}\n`); }
  return 0; // exit: send.queued
}

/** The seat's channel was not open, and nothing was sent. A dialog is the one unreachable the
 *  watch can still deliver: the drop's record says so, and the line says when. Exit 1, always. */
function unreachable(
  io: Io,
  dir: string,
  who: string,
  seat: string,
  reason: string,
  host: SendHost,
  report: Report,
  /** The dialog in the way, when the send was stopped by one rather than by a missing channel. */
  dialog?: string,
): number {
  const words = dialog === undefined ? `unreachable: ${reason}` : `unreachable now (the screen reads ${dialog}); ${reason}`;
  const message = withId(`${seat}: ${words}`, report);
  logLine(dir, 'send', who, message, host.now());
  if (report.json) writeSendError(io, 'send.unreachable', message, report);
  else io.stderr(`team send: ${message}\n`);
  return 1; // exit: send.unreachable
}

/** The receiving team file marks the seat `stopped: true`: the seat is not addressed, so the
 *  send is refused before a drop file, a leg or a history line exists. The line wears the
 *  unreachable outcome's words, and its own exit id tells a stopped seat apart from a channel
 *  that merely failed. Exit 1, always. */
function stoppedSeat(io: Io, dir: string, who: string, seat: string, host: SendHost, report: Report): number {
  const reason = `${seat} is stopped`;
  const message = `${seat}: unreachable: ${reason}`;
  logLine(dir, 'send', who, message, host.now());
  if (report.json) writeJsonError(io, 'send.stopped', message);
  else io.stderr(`team send: ${message}\n`);
  return 1; // exit: send.stopped
}

function usage(io: Io, message: string, report: Report, keyIsolation = false): number {
  if (report.json) {
    // A client invocation's usage refusal carries the same declared limitation as its other
    // outcomes, so no JSON reader sees a client document without it (the error schema admits it).
    if (keyIsolation) io.stdout(`${JSON.stringify({ ...jsonError('send.usage', message), key_isolation: KEY_ISOLATION_LINE }, null, 2)}\n`);
    else writeJsonError(io, 'send.usage', message);
  } else io.stderr(`team send: ${message}\n${USAGE}`);
  return 2; // exit: send.usage
}

function configuration(io: Io, message: string, report: Report): number {
  if (report.json) writeJsonError(io, 'send.configuration', message);
  else io.stderr(`team send: ${message}\n`);
  return 2; // exit: send.configuration
}

/** The one action document's own fields: the frame is `writeAction`'s. `summary` is the closing
 *  line the plain run prints last, so the two faces say the same thing once. */
type ActionFields = {
  status:
    | 'delivered'
    | 'delivered (read)'
    | 'sent (unconfirmed)'
    | 'queued, not woken'
    | 'sent (channel)'
    | 'queued (receiver busy)'
    | 'queued'
    | 'handed to the daemon for a typed wake'
    | 'answered'
    | 'recorded'
    | 'native'
    | 'dry-run';
  summary: string;
  /** A queued send: the delivery number the scheduler's next copy will carry. */
  nextDelivery?: number;
  dryRun?: boolean;
  /** The leg that carried the send: `socket`, `typed`, `drop`, `mcp-inbox`, `headless-resume`,
   *  `channel` for the seat's own development channel, `session` for the CLI's own
   *  session-creating call, or `native` for a record or handoff. */
  channel?: 'socket' | 'typed' | 'drop' | 'mcp-inbox' | 'native' | 'headless-resume' | 'channel' | 'session' | 'webhook' | null;
  /** The reply's text, on an answered wait. */
  reply?: string;
  /** The reply record's own id, on an answered wait. */
  replyId?: string | null;
  /** The thread id, on an answered wait. */
  thread?: string | null;
  /** The native handoff: the exact SendMessage target, the body it carries, and the line that
   *  records the delivery — present on the handoff alone. */
  to?: string;
  confirm?: string;
  message?: string;
  plan?: readonly PlanStep[];
};

/** Writes a send's `team.error` document. A run that resolved a walk carries its ordered legs
 *  too, so a caller reading a failure sees the same report a delivered send has: which leg was
 *  tried, which a rule kept out, and which the walk never reached. A run refused before a walk
 *  resolved writes the plain error. */
function writeSendError(io: Io, id: string, message: string, report: Report): void {
  if (report.delivery === undefined) {
    writeJsonError(io, id, message);
    return;
  }
  io.stdout(`${JSON.stringify({ ...jsonError(id, message), delivery: report.delivery }, null, 2)}\n`);
}

/** Writes the `team.send` action document (the envelope's tag first, then the action surface,
 *  then the command's own fields) — the frame every exit-0 outcome shares. */
function writeAction(io: Io, report: Report, fields: ActionFields): void {
  writeJson(io, 'team.send', {
    format: 1 as const,
    dry_run: fields.dryRun === true,
    status: fields.status,
    action_summary: fields.summary,
    project: report.project,
    session: report.session,
    seat: report.seat,
    ...(fields.nextDelivery === undefined ? {} : { next_delivery: fields.nextDelivery }),
    ...(fields.channel !== undefined ? { channel: fields.channel } : {}),
    ...(fields.to !== undefined ? { to: fields.to } : {}),
    ...(fields.confirm !== undefined ? { confirm: fields.confirm } : {}),
    ...(fields.message !== undefined ? { message: fields.message } : {}),
    ...(fields.thread !== undefined ? { thread: fields.thread } : {}),
    ids: { sent: report.sent, reply: fields.replyId ?? null },
    ...(fields.reply !== undefined ? { reply: fields.reply } : {}),
    ...(fields.plan !== undefined ? { plan: [...fields.plan] } : {}),
    ...(report.delivery !== undefined ? { delivery: report.delivery } : {}),
  });
}

/** The context line every exit-0 run opens on, when the receiving team file names the team:
 *  `team <project>, session "<session>"`. A run refused before the file was read has none. */
function openText(io: Io, report: Report): void {
  if (report.project !== null && report.session !== null) {
    io.stdout(`${contextLine(report.project, report.session)}\n`);
  }
}
