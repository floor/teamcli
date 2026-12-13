---
created: 2026-10-18
updated: 2026-10-19
kind: spec-draft
status: draft
read-at: v0.5.0 (52db9b75)
for: Communication (module 002, v2 draft)
public: not yet; staged in the private docs; ported after review with no private link
---

# Spec: messaging

## 1. Scope

This spec covers how one seat's message reaches another: the records a send writes (the drop file,
the history line, the route record), the signed message record and receipt the receive side reads,
the commands that move them, and the rules that decide an address, an admission and a delivery
order. It does not cover the event bus or message statuses (the events spec), the seat state the
watch keeps (the seat-state spec), or who may instruct whom (the Kernel's instruction boundary).

## 2. Terms

- **seat** — one agent's place in a team, named in the team file.
- **agent id** — the registry's id for a seat's agent: `agt_` and twelve hex characters, assigned
  once, immutable, never reused.
- **nickname** — the name humans use for a seat; unique within its team; two teams may share one.
- **drop file** — the file a send writes into the recipient's drop folder, read by nobody else.
- **wake line** — the one short, fixed line typed into a seat's pane to wake it.
- **history line** — one JSON line appended to the project's message history per settled send.
- **message record** — the signed JSON document the receive side reads, one per message.
- **receipt** — the signed JSON record written once a record's body has been displayed.
- **route record** — the bookkeeping of one address handed out for the native channel.
- **leg** — one way of delivering; the delivery order is the list of legs tried in turn.
- **outcome** — the word a send ends in, matched by the process exit code.

## 3. Formats

### The drop file

Lives at `.agents/send-drops/<session>/<seat>/<id>` inside the checkout; written by the sender's
`team send`; mode 0600, written whole by a temporary file renamed into place; the `send-drops`
folder, the session folder and the seat folder are each mode 0700. A per-seat lock serialises
writes to one seat. The first line names the sender the tool saw and the rule that admitted it:

```
from <agent id> (<name>, <seat>@<team>) — admitted by: <rule>
from the owner — admitted by: <rule>
from the file's seat <seat> (no registry record yet) — admitted by: <rule>
```

The rest of the file is the body, whole, never split, never typed as a trigger line.

### The history line

One JSON line per settled send in `<project state folder>/messages.jsonl`
(`<home>/.config/team/<project>-<hash>/messages.jsonl`), written by `team send`; the file rotates at
1 MB keeping three (`messages.jsonl`, `.1`, `.2`). `refused`, `--list` and `--dry-run` write
nothing. Fields (`src/send/history.ts`):

| Field | Type | Required | Default | Since | Meaning |
|---|---|---|---|---|---|
| `ts` | string (ISO-8601) | yes | — | 0.4.x | when the line was written |
| `from` | string | yes | — | 0.4.x | the sender, as the log names it |
| `to` | string | yes | — | 0.4.x | the recipient seat |
| `body` | string | yes | — | 0.4.x | the message body, whole |
| `id` | string | yes | — | 0.4.x | the drop's id |
| `outcome` | string | yes | — | 0.4.x | one of `delivered`, `delivered (read)`, `delivered (late)`, `delivered (typed wake)`, `sent (unconfirmed)`, `queued, not woken`, `sent (channel)`, `held`, `queued (receiver busy)`, `not-submitted`, `unreachable`, `answered`, `timeout` |
| `spec` | string | no | absent | 0.5.0 | the address the caller wrote, when not the resolved seat's own name |
| `resolved` | string | no | absent | 0.5.0 | the agent id the spec resolved to, written with `spec` |
| `ms` | number | no | absent | 0.5.0 | send to outcome in whole milliseconds, when measured |
| `via` | string | no | absent | 0.5.0 | the path the message travelled: `typed` or `socket` |
| `session` | string | no | absent | 0.5.12 | the id the receiving CLI printed on its own session line, on a line the `session` leg carried |
| `failed` | string[] | no | absent | 0.5.0 | the legs that did not take the send, each `<leg>: <reason>`, in the order tried |
| `note` | string | no | absent | 0.5.0 | a qualifier the outcome cannot carry: `trigger taken, no read receipt yet`, `taken but never acted on`, and `the unsent text was pasted back` beside either |

### The message record

Lives at `.agents/messages/<seat>/<id>.json` inside the checkout, one folder per recipient seat;
the filename is the id. Signed with the checkout's message key under the message domain, bound to
the checkout (`root`) and to the team file's `session`: a copy under another id, in another seat's
directory, or bound elsewhere does not verify. `team init` keeps `.agents/messages/` out of git.
Fields (`src/commands/messages.ts`):

| Field | Type | Required | Default | Since | Meaning |
|---|---|---|---|---|---|
| `kind` | `'message'` | yes | — | ≤0.4 | the record's kind |
| `id` | string | yes | — | ≤0.4 | the message id; the file's name |
| `to` | string | yes | — | ≤0.4 | the recipient seat |
| `root` | string | yes | — | ≤0.4 | the checkout the record is bound to |
| `session` | string | yes | — | ≤0.4 | the team file's session the record is bound to |
| `at` | string | yes | — | ≤0.4 | when the record was written |
| `body` | string | yes | — | ≤0.4 | the message body |
| `from` | string | yes | — | ≤0.4 | the sender named on the record |
| `from_id` | string \| null | no | `null` | 0.5.0 | the sender's registry agent id (`agt_`), or null for the owner, the watch, the daemon and the launch |
| `to_id` | string \| null | no | `null` | 0.5.0 | the recipient's registry agent id (`agt_`), never the state's `seat_` handle; null when the registry holds no record for the seat |
| `rule` | string | yes | — | ≤0.4 | the admission rule the send judged |
| `thread` | string | yes | — | ≤0.4 | the thread's first message id; a first message is its own thread |
| `brief_sha256` | string | no | absent | 0.5.1 | a general-seat-brief delivery's canonical brief hash |
| `incarnation` | string | no | absent | 0.5.1 | the delivery lifetime the brief record belongs to |

Nothing at the tag writes this record.

A general seat brief's delivery is this envelope with its own sender and id. Its `from` is
`the launch`, its `from_id` null, and its `rule` names the launch's admission; `thread` is its own
id, and `brief_sha256` and `incarnation` bind it to the delivered text and to the delivery
lifetime. Its `to_id` is the recipient's `agt_` id when the registry has one — never the state's
`seat_` handle — and null otherwise. Its id is not minted at random: it is the delivery lifetime
and the delivered body read as a lowercase UUID (`sha256(incarnation "\n" attempt "\n" body)`,
with the attempt omitted at zero), so one lifetime delivered again keeps the id and a reworded
brief is a new message under the same lifetime. The record is written by the launch paths and by
`team brief rollout --apply`, beside the claim in the session's state that names its expected id,
the brief's sha256, the incarnation, the runtime epoch, the attempt and the stage.

### The receipt

Lives beside the record at `.agents/messages/<seat>/<id>.read.json`, written by `team messages`
only once the body has been displayed — never for a general seat brief, whose read only
`inbox_read` or `team drops --read` writes under the claim (see below); signed under the receipt
domain with the same message key, never the approval key. A record that does not verify shows
nothing and writes nothing. Fields (`src/commands/messages.ts`):

| Field | Type | Required | Default | Since | Meaning |
|---|---|---|---|---|---|
| `kind` | `'receipt'` | yes | — | ≤0.4 | the record's kind |
| `id` | string | yes | — | ≤0.4 | the message id it receipts |
| `to` | string | yes | — | ≤0.4 | the recipient seat |
| `root` | string | yes | — | ≤0.4 | the checkout binding |
| `session` | string | yes | — | ≤0.4 | the session binding |
| `at` | string | yes | — | ≤0.4 | when the receipt was written |
| `brief_sha256` | string | no | absent | 0.5.1 | a general-seat-brief read's binding: the claim's brief hash |
| `incarnation` | string | no | absent | 0.5.1 | the claim's delivery lifetime |
| `brief_epoch` | string | no | absent | 0.5.1 | the runtime epoch the reading process was started under |
| `brief_seat_handle` | string | no | absent | 0.5.1 | the seat's `seat_` handle as the read copied it from the state |
| `brief_pane_root_pid` | number | no | absent | 0.5.1 | the pane's root process as the read copied it from the state |
| `writer` | object | no | absent | 0.5.4 | the signed writer provenance: `version` (the build that signed), `pid` (the signing process) and `epoch` (its runtime epoch, when it had one) — never the key's generation |

A brief read's binding is all three of `brief_sha256`, `incarnation` and `brief_epoch`, or none:
the receipt an `inbox_read` or a `team drops --read` writes for the general seat brief carries
them, and no ordinary receipt does. The three must still be the claim's when the receipt is read —
the epoch ties the receipt to the runtime process that wrote it, so a receipt an earlier process,
an earlier text or an earlier delivery left does not count for the current claim.

Every signed file — record, receipt, close — is authenticated over its complete payload exactly as
it was parsed, before any field is projected or read. A field inserted, altered or removed after
signing does not verify; a signed field this version does not read authenticates and is then
refused as unsupported, never interpreted and never reported as a signature failure. A reader
ships one release before its writer; unknown kind VALUES are served, unknown FIELDS are refused.
A receipt without `writer` was written by an earlier build and is read exactly as it was.

### The route record

One JSON line per address handed out for the native channel, in
`<project state folder>/routes.jsonl`, written by `team route` and by `team send --record`'s
bookkeeping; same store ladder, mode 0600, 1 MB rotation as the history. A route moves no text, so
it is not written into `messages.jsonl`. The record is written before the address is answered: a
record that cannot be written is a refusal, never a silent route. Fields (`src/send/routes.ts`):
`ts`, `from`, `from_id` (null for a declared seat the registry holds no record for), `to`, `to_id`,
`team`, `session`, `pane`, the address handed out or null, and its state — `live` (the recorded
address's process still runs in the pane), `stale`, `pane` (none recorded, one found on the pane),
`none`, `unread` (the pane could not be read). A recorded native delivery whose text never passed
through the CLI is written to the history with the body marker
`(native delivery; the text did not pass through the team CLI)`, outcome `delivered`, `via`
`native`.

### The envelope (planned; owner decision, 2026-10-19)

One message model for every channel: whatever the channel, a message becomes one envelope. Nothing
at the tag writes or reads one. Fields:

| Field | Type | Required | Default | Since | Meaning |
|---|---|---|---|---|---|
| `id` | string | yes | — | planned | the message's id |
| `thread` | string | yes | — | planned | the thread it belongs to; a thread may cross channels |
| `channel` | string | yes | — | planned | the channel the message came by, or goes back on |
| `from` | string | yes | — | planned | the sender's identity, mapped from the channel's own authentication |
| `at` | object | yes | — | planned | one timestamp per stage |
| `priority` | string | yes | — | planned | the message's priority |

*Source:* owner decision, 2026-10-19. *Proof:* none at the tag.

## 4. Commands and options

Synopses as the commands print them at the tag; exit codes by their ids (the exit-codes registry).

### `team send`

```
team send <seat> <message> [--wait] [--timeout <s>] [--json] [--dry-run]
team send <seat> --file <path> [--wait] [--timeout <s>] [--json] [--dry-run]
team send --record <seat> --channel <native> --ms <N> [<message>] [--json] [--dry-run]
team send --record <seat> --channel <native> --ms <N> --file <path> [--json] [--dry-run]
team send --list [--json]
```

- `--file <path>` reads the body from a file instead of the one `<message>` argument, and
  `--file -` reads it from standard input (`--brief -` does the same); the two cannot both be
  given. A multiline body that looks like terminal output — two or more lines starting with a
  check mark or a bracketed number — is warned about on stderr and sent unchanged.
- `--wait` asks and waits for the reply. **Refused for every seat at the tag** (`send.refused`):
  the frame it rides is a socket write this build does not make; a Claude Code seat's refusal names
  the native leg (`team route` and the caller's own cross-session tool) that will carry a waited
  send once it ships. `--timeout <s>` sets the wait window, a whole number of seconds, and is only
  meaningful with `--wait`.
- `--json` prints one document: `{format, dry_run, status, action_summary, project, session, seat,
  channel, ids, delivery?, reply?, plan?}`; `--list` prints its own: `{format, project, session, seats,
  summary}`. A run that exits 1 or 2 writes the structured error. `delivery` is the resolved walk's
  legs in order, each `attempted`, `queued` (another command holds the seat's lock, so the leg left
  the record and its marker for the delivery that follows), `skipped`, `refused` or `not-reached`,
  with the reason a leg was kept out; a dry run lists `candidate` or `skipped` with `eligible`
  instead.
- `--dry-run` resolves the seat and shows what would be sent, and sends nothing: no record, no
  socket dial, no type, no log line.
- `--list` shows the seats a message could reach; it sends nothing and needs no caller check.
- `--record` writes no drop file, sends no frame and touches no pane: the sender writes down a
  delivery it made itself — one history line, outcome `delivered`, `via` `native`, with `--ms`.
  `--channel` takes `native`, the one channel this half exists for, and is required beside
  `--record`; `--wait` and `--timeout` are refused there.

Broadcast is not in this build.

**Outcomes and exit codes** (contract/exit-codes.json): `delivered` (`send.delivered`, 0),
`answered` (`send.answered`, 0), `listed` (`send.listed`, 0), `recorded` (`send.recorded`, 0),
`held` (`send.held`, 1), `not-submitted` (`send.not-submitted`, 1), `timeout` (`send.timeout`, 1),
`unreachable` (`send.unreachable`, 1), `refused` (`send.refused`, 1); `send.detached` (1) and
`send.stopped` (1) beside them; usage and configuration errors exit 2 (`send.usage`,
`send.configuration`). Dry runs exit 0 as `send.dry-run` / `send.record-dry-run`.

### `team messages`

```
team messages [--json]
```

Shows a message that is already waiting and writes the receipt that says it was shown. Exits 0 when
the inbox is read (`messages.shown`, or `messages.none` when empty), 1 when the caller, team file,
or message record is refused (`messages.file`, `.id`, `.key`, `.root`, `.seat`, `.session`,
`.shape`, `.signature`, `.caller`), 2 when the invocation cannot be read or this folder is not a git
repository (`messages.invocation`, `messages.not-a-repo`). A seat name matches
`^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`.

### `team feed`

```
team feed [--seat <name>] [--limit <n>] [--all] [--audit <path>] [--briefs <dir>] [--follow] [--json]
```

Reads the project's message history, together with any brief files and audit lines when present;
each event is one row: when it was written, its kind (the send outcome), who sent it to whom, and
its body folded to one line. `--seat` filters to messages sent by or to a seat; `--limit` caps the
entries (default 50); `--all` reads across all project state folders on the machine; `--follow`
keeps reading; `--json` prints one machine-readable document. Exits `feed.ok` (0),
`feed.unreadable` (1), `feed.configuration` / `feed.usage` (2).

### `team route`

```
team route <seat> [--json] [--dry-run]
```

Answers one seat's address for the native channel: the recipient's agent id, session, CLI and pane,
and the socket path its session listens on — the recorded address while its process still runs in
the pane, else the socket the pane carries now. The recipient is resolved live; a seat that does
not resolve is refused, and no address is answered. Access is decided exactly as a send's is,
default deny: only an admitted pair is answered, and the rule that admitted it is named. A seat the
registry holds no record for is refused. Exits `route.routed` (0), `route.dry-run` (0),
`route.refused` / `route.unrecorded` / `route.detached` (1), `route.configuration` /
`route.usage` (2).

## 5. Rules

### The address grammar

1. A bare `<seat>` or `<nickname>` names a seat of the caller's team. `<seat>@<team>` names a seat
   of a team by the position's name; `<nickname>@<team>` the same seat by the name humans use.
   `@<nickname>` names the seat with that nickname, looked up in the caller's team first, then
   across the entity: one match is sent; several are refused listing them; none is refused pointing
   at `team send --list`. `lead@<team>` names the team's lead — the seat whose role holds `leads`,
   else the owner. The agent id (`agt_` and twelve hex) is the canonical form records and scripts
   use. (Proof: the resolve tests at the tag.)
2. The forms with a team and the id work from any folder.
3. `lead` is reserved as a seat name and as a nickname, so `@x` always names a nickname. No role
   addresses: nothing resolves by a role's name.
4. Every form resolves to one seat's agent id before any rule runs; a spec that matches both a seat
   and a nickname is refused naming both, and the collision is prevented where names are written.
   The history keeps what was addressed (`spec`) beside who it resolved to (`resolved`).
5. The address is not an authorization: admission judges the resolved pair, and a nickname confers
   nothing.

### Addressing a seat (planned; owner decision, 2026-10-19)

| Rule | At v0.5.0 | Meaning |
|---|---|---|
| A name is unique within its team, not across the entity | yes (rule 1, and the terms) | two teams may share one name; `@<nickname>` still refuses when the entity holds several |
| A seat is addressed `name@team` across the entity | yes: `<seat>@<team>` and `<nickname>@<team>` resolve from any folder (rule 2) | the address names one seat and resolves to its agent id |
| The address is the seat (the normal team address); an agent may also be addressed directly | not built at v0.5.0 | a message to a seat goes to the agent on watch when it is delivered — a reattribution changes the watch, never the address; an agent may also be addressed directly under the same admission and authority rules, for example about its own watch after it was relieved (owner decision, 2026-10-19) |
| The address resolves through the registry at delivery | not built at v0.5.0: it is resolved when the message is sent | delivery resolves the address again, to the seat attributed at that moment |

*Source:* owner decision, 2026-10-19. *Proof:* the resolve tests at the tag cover the forms;
none at the tag covers resolution at delivery.

### The admission rules

Default deny. A send is admitted only by one of these rules, and each names itself in the verdict
so the drop file's first line can carry both the sender's agent id and the rule that let it
through (`src/send/admit.ts`; proof: the admit tests at the tag):

1. the owner;
2. the project lead and the leads of its teams (either direction);
3. team leads within one project to each other;
4. seats crossing teams within one project, where the project allows it — the `seats_cross_teams`
   declaration, entity → project → team → seat, default off, never across projects;
5. an orchestrator to another orchestrator;
6. an orchestrator or operator to a seat of its own team;
7. an assistant seat to its entity's coordinator;
8. the entity's main orchestrator to any seat of the entity's teams — the lead of the team whose
   project is the entity itself, the `seats_cross_teams` declaration with its own default on
   (owner decision, 2026-11-03), never across entities;
9. a seat to its own team's orchestrator;
10. an owner-signed grant naming `send`, which spells a team by its registry team id or a seat by
    its agent id, never a runner or process name; the record is signed with the owner's approval
    key and verified on every read, and its `to` may be the reserved `orchestrator@<entity>`, the
    lead seat of a team of the sender's own entity. A record that names the pair but does not
    verify admits nothing and refuses with `send.grant-invalid`, naming the record and the line
    that re-issues it signed;
11. a seat to a declared seat of its own team — any two roster-declared seats of one team, asked
    after every rule above, the grant, and the open-thread reply rule;
12. a seat to any seat of its own entity — any two authoritatively declared seats of one entity
    (cross-team included), asked after the same-team rule, open by default; the asker's
    `seats_cross_teams` chain may still close this reach at entity, project, team or seat level
    (only the project level may reopen an entity closure). Cross-entity, entity-less, and
    off-roster pairs still need a grant or an earlier rule.

The project rules are asked first and are decided by the project record and the `leads`
capability, never by a role's word; a pair whose teams share no project keeps the team rules.
"Orchestrator" and "operator" are places in the team file's chain, read from the roster's
capabilities and the file's own keys, never role words. A record confers no right: registration, a
lifecycle, a signing role — none admits anything by itself. A sender the registry holds no record
for is judged from the team file's own declaration, so the rules that stay inside that team reach
it, and the header says the record is missing; it is never granted. Every other pair is refused
(`send.refused`, exit 1) and names its reason.

### The delivery order

1. The catalogue's legs are `socket`, `native`, `typed`, `drop`, `headless-resume`,
   `session` (the cross-session socket, a Codex seat's runtime queue or the sender's own handoff,
   the drop file with its wake line, the mailbox, a headless resume, and a
   CLI's own session-creating call), and `channel`, the receiving server's development-channel
   push, which is implied and never a declared word. Each belongs to one class: `socket`,
   `native`, `headless-resume`, `session` and `channel` are the channel class; `typed` is the
   typed class; `drop` is the mailbox. `mcp-inbox` is a retired name, no longer a leg — the
   MCP inbox is the store's reader, not a wake; a word that still names it is read as an alias
   and dropped from the order, never an error. The sender-posted `webhook` is the second
   class, between the channel legs and the typed leg; no order names it, the receiving seat's
   adapter row decides whether it exists (`src/send/walk-cascade.ts`, `src/settings/inherit.ts`
   `DELIVERY_LEGS`).
2. The order is the `delivery-order` policy of the receiving seat's chain — entity, project, team,
   seat — because the order says how that seat's messages may travel, and it names the legs the
   seat accepts. The walk that uses it is the owner's cascade (ADR `architect-message-path`, D1):
   channel-class legs first — the seat's serving `channel` ahead of them, then the ones the chain
   names, in its own order — then the webhook, then typed (where the seat's profile declares a
   typed wake), then the mailbox. The fallback order is `typed`,
   `drop`. A level drops legs, reorders the ones it keeps, and may add `socket`, `native`,
   `headless-resume` or `session`; a word naming any other leg the order in force does not have is
   set aside and the order in force stands. An `mcp-inbox` word is never a set-aside: it declares
   nothing, and the legs it sits beside keep their word.
3. The cascade is tried until one leg confirms; a leg that does not exist for this sender or
   receiver is skipped and recorded `unavailable`; a send falls through to the next leg only on a
   definite failure before the send went through (no session, refused, a timeout before the send,
   a post the adapter did not take), never on a missing acknowledgement after a send that went
   through — or the seat gets the message twice. Every attempt is recorded with the leg and the
   failure (the history's `failed` field), and a typed line that passed a webhook names it there
   as `webhook: <reason>`.
4. The tool never attests a permission mode on a seat's behalf: a CLI process cannot truthfully say
   which mode it runs in, and attesting anyway would be a false statement to another tool's gate.

### The typed wake's handoff

With a send daemon running for the receiving seat's own team and the seat's profile declaring the
typed wake, the send does not type in its own process. It stages the signed record and hands the
daemon one request — the id, the trigger line and the staged copy's fields — and ends at
acceptance with `handed to the daemon for a typed wake` (exit 0, `send.handed`) before any screen
is read. The daemon writes its own durable copy of the record into its store, takes the wake
marker beside it (`reserved`), and starts one wake child under a one-use token that names the
request; a child that outlives its 15-second budget is killed. The child re-reads the seat live —
one pane, not a bare shell — takes the seat lock, runs the screen walk, and writes the history
line (`delivered (typed wake)` with `via: typed`, or `unreachable` with the walk's own reason),
the `leg.tried:typed` trace step and the daily log line before it exits. The marker is the
record of what was seen: `sent` after a delivered walk, given back after a walk that did not
deliver, and still `reserved` after a child killed mid-walk. A second request for the same id
finds the marker already there, in whatever state, and is answered at acceptance with no second
child and nothing typed over it: the marker is the reservation. A child killed after it typed
leaves its line in the composer, and the next wake presses Enter into exactly that line rather
than typing it again. A compose seat, another team's record, a
`--wait` run, a run whose daemon socket is absent, and a daemon that answers `direct: true`
because it runs no wake child are all reached directly: the walk then runs in the send's own
process, exactly once.

The wake's trace step carries the two times the delivery bound is read from, both counted from
the moment the message was staged: `submit_ms` ends at the first read that showed the wake's line
gone from the input box after Enter (the gated point — the line has left the box after Enter),
and `working_ms` ends at the first read that showed the profile's working screen with the line
gone (reported only, never gated). Either is absent when no read showed it: a wake that pressed
no Enter, or one whose working screen still held the line, records neither.

### What `delivered` means

`delivered` means the message reached the seat by a path that reports its own receipt: the
socket frame was written, a `--confirm` run found the handoff's nonce in the recipient's
transcript, or the seat's webhook adapter answered 2xx to the signed record the send posted —
the console ending reads `delivered (webhook, <n> ms)` and the history records `delivered` with
`via: webhook`, a claim that the adapter took the arrival and never that the seat read it. The typed leg claims it only through the seat's own receipt: the line it types is
`Run team drops --read --seat <seat> --session <session> and do that.`, whose first act is the
signed read receipt, and a receipt that verifies inside the delivery's window is
`delivered (read)`. Without one, a trigger line that left the seat's input box after that one
line and Enter — the pane's status reported the seat working (or done or blocked, and not the
status read before Enter), or the transcript shows the drop being read — is a trigger sent,
reported `sent (unconfirmed)` with `trigger taken, no read receipt yet`, not a message read
(`src/send/deliver.ts`). A line that left the box with no status, transcript or receipt evidence
inside the window is reported `sent (unconfirmed)` the same way: taken, never a failed send, and
never a read. The console line for a send that ends without a delivery carries the receiving
seat's delivery class in plain words after the leg's own parenthetical — `woken through its event
adapter`, `woken through its runtime queue`, `queued; its webhook fires when the bus takes it`,
`queued; <seat> reads it at its next turn, and nothing
here gives it one (pull-only)`, `queued; nothing wakes <seat> while it is idle; a person or a
restart must give it a turn` (or, for a profile that declares the typed wake, `… while it is idle
except a send-time typed wake and the watch's typed retry once a message passes its unread
window, into an empty composer; a person or a restart must give it a turn`; a seat whose file
turns `watch_wake` off keeps `except a send-time typed wake into an empty composer`),
or `queued; <seat> has no way to be woken while idle` for a person — because `unconfirmed` is a
fact about the receipt, not an answer to whether the seat will read the message. A send that
reached for the typed wake inserts what the wake saw after `queued; `: `the typed wake failed
(<reason>)` when it was attempted, `the typed wake did not run (<reason>)` when the send stopped
before it. Only a signed
read receipt makes a message `delivered (read)`. A seat
whose CLI builds its own work item from its screens gets the drop file but the body typed
through those screens; `delivered` there means the CLI printed the line that creates the item. A
hold on the receiver's side — a message that reached
a session but sits in a dialog the sender cannot see — is not the sender's to report: the socket
frame ends `delivered (socket)` at the frame, and the daemon's presence pass looks at the
receiving pane after that delivery and, when the frame is at its dialog, writes one `held` line
for the id — its fields are the signed record's — and marks the socket held, so the history
carries both facts, taken at the frame and held at the box, and a sender that never saw the box
never claims one for the other. At most three Enters are pressed, each try waited on 1 s, 3 s, then 9 s, with a
further window for a cleared box to show the seat took the line. The whole verify window is
bounded at 20 seconds (`VERIFY_TOTAL_MS`, `src/send/deliver.ts`): the three waits and the further
window all fall inside it. The tag's measurements — about six seconds from send to a working
seat, one millisecond to write the record — are measured, not promised.

A socket frame carries the record's id in `msg_id` and in the one-line reader footer it ends with —
`↩ team reply <prefix> "…" · team ack <prefix>`
where `<prefix>` is the shortest unique prefix of `<id>` in that mailbox (at least 8 characters).
The id is not a secret, the line is the same for every sender, the owner included, and it
carries no address, so the frame resolves no entity or owner-reply target (the
message-path ADR, D3). The line names both acts that settle the record: `team reply <prefix>`
answers and writes the seat's signed read receipt beside its `replied` receipt, and
`team ack <prefix>` writes the read receipt with no answer. A seat's own later `team send` to a
sender settles the newest delivered-unread message that sender sent it before that send
(`read_by: answered-by-send`); an older message from the same sender, a message from anyone
else, and one delivered after the send stay unread. A socket delivery still without a receipt
at its unread window is re-woken once, with the line `ack <id> or reply`; after that no pass
wakes it again, and only the report at twice the window speaks.

Every send that wrote a record names the message id on its closing line: a trailing ` (id <id>)`
on that line, or the line's own words where it already carries one (the queued answer's
`id <id>`, the handoff's `team send --confirm <id>`). A run that wrote no record — a refusal
before it, a dry run, the roster — names none. The id is the key to that message's trace: the
signed steps the send, the bus, the seat and the watch write for it, in one log, which
`team trace <id>` prints in order.

### Typing into a pane

1. The only text typed into another seat's pane is the wake line, and it is measured: a trigger
   longer than the measured line is refused, never cut.
2. A pane whose composer already holds unsent text is never typed into: the send is `held`, said,
   and the message stays on disk until a person clears the box. A greyed suggestion or placeholder
   is faint and counts as an empty box, never text to wait for or to clear.
3. `team send` is the only path by which one agent types into another seat's pane.
4. The pane policies (`pane-authority` enforced, `pane-conduct` advised) govern any key sent into
   another agent's pane; raw keys are a logged fallback at the end of the delivery order, never a
   path of their own.

## 6. Registries

- **delivery-legs** (registries/delivery-legs.md):
  `native` | the sender's own cross-session channel, recorded through the route record | 0.5.0 | `src/settings/inherit.ts` (`DELIVERY_LEGS`) | the only leg that is the sender's own tool
  `mcp-inbox` | delivery into a seat session's MCP inbox | 0.5.0 (named), retired 0.5.13 | `src/settings/inherit.ts` | never built; read as an alias and dropped since
  `typed` | the drop file and the wake line | 0.5.0 | `src/settings/inherit.ts` | the fallback
- **exit-codes** (registries/exit-codes.json's rows): the `send.*` (15 rows), `messages.*` (10),
  `feed.*` (4) and `route.*` (6) rows listed in §4, read at the tag.
- **policy-names** (registries/policy-names.md): `delivery-order` (enforced, the leg order),
  `pane-authority` (enforced, who may answer a pane's prompt), `pane-conduct` (advised, how a key
  is sent).

## 7. Open points

- Nothing at the tag writes the signed message record: the send side writes the unsigned drop file
  and the history line; the two stores are not yet one.
- Read and answered are not receipts: a delivery outcome says the seat's program took the line,
  never that its agent acted.
- Who may talk to whom is a fixed list in the code, not a per-team setting; nothing yet marks a
  delivered message as material rather than an instruction.
- The history rotates at 1 MB keeping three files; a retention setting is owed and does not exist.
- The per-project send daemon is written but no shipped command starts it; sends take the direct
  path.

## Revision log

- **Draft** (the writer, 2026-10-18): lifted from the Communication v2 draft; read at the tag.
- **Fold before the round** (the writer, 2026-10-19): the envelope's fields added to §3 and the
  address rows to §5 as planned, from owner decision, 2026-10-19; the rest read at the tag.
- **Fold after the pre-round reviews** (the writer, 2026-10-19): §5's address row keeps the
  explicit direct-agent address beside the seat address, both under the same admission and
  authority rules (owner decision, 2026-10-19).
