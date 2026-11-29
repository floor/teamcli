# team status

Held sends lead the status notes: `<seat>: <n> held sends — <reasons>`. The same count appears
in the structured output's `notes`. A model-drift hold also says that its body was not kept and
the sender must retry; passing that preflight ends its reporting episode. A stored hold leaves
the count when a verified read or clearance settles it. An unreadable report says `count unknown`.

Recipient model drift appears in notes as `record says X, runs Y, awaiting the lead's confirm`.
The note compares the running recipient's registry metadata with its live model reading; it
changes no record. An observed model refused by the entity rule is named as refused too.

Shows the team as it stands: one line per seat with what the session's herdr shows of it, and one
`difference` for each way the file, the state and the live session disagree, each naming the command
that repairs it. It changes nothing but the owner's `last_valid` copy of the file it read; a run that
is not the owner's writes nothing at all.

A row's STATE is one word from a closed set, and each word has one source:

- `working` and `ready`: the CLI is busy, or idle at its prompt — herdr's word, and
  `ready: screen not recognised` when the screen under it is one the profile cannot read. herdr's `done`
  (a finished turn nobody has looked at) is `ready`: delivery, wakes, lead notices, restores and
  swaps treat it exactly as idle, and so does the row.
- `blocked: <reason>`: a usage wall (`quota, resets at <time>`, `out of tokens`, or a full
  context the CLI names), `model error`, `API Error <code> on repeated turns`, a `dialog
  (<kind>)`, or a recorded wait for the owner. The screen is read over its whole last turn, not a
  fixed count of rows.
  Once the wall's own reset time is past the row reads `ready: limit reset, unproven` (with
  `; context full` when the conversation is full as well): sends are allowed and one typed wake
  may run, and if the same refusal still stands after it the row is blocked again, `refused again
  after its reset`. A printed time is read late: with no time zone it passes only once it has
  passed everywhere, and a clock with no date, or a span, is counted from when the watch first
  read it.
- `draft <age>`: the box holds a person's text, with the age the watch recorded (`draft ?` before
  a pass has seen it). A draft is a difference only once it is older than the team's
  `unsent_after` while a message waits for the seat. TeamCLI's own leftover text is never a
  draft: the row reads `ready`, a note names the leftover, and the watch clears it.
- `exited`: the pane is back at its shell.
- `not running`: no pane holds the seat.
- `unknown`: no source answered, or the pane runs another CLI than the seat's — the one state
  that says to look at the pane.

A row adds `, parked`, `, temporary` or `, paused` after its word; a paused seat takes no typed
wake, so its mail waits.

### `seat_condition`, for a machine

Every `--json` row carries `seat_condition`, the same state with stable words, beside `state_text`
(the table's STATE). `team seats --json` and `team seat --json` carry it on the seat (with
`status_text`), `team list --seats --json` on each roster seat (from the agent list's word alone: no
screen is read there), and presence (`seat_presence`, `presence`, and the feed's
`presence.changed` events) inside its own object.

| Field | Value |
| --- | --- |
| `state` | `working`, `ready`, `blocked`, `draft`, `exited`, `not_running` or `unknown` |
| `reason` | while `blocked`: `dialog`, `usage`, `context_full`, `model_error` or `other`; while `unknown`: `unread` where the seat looks idle and nothing proved its input box empty, so a draft or a dialog may be there; else `null`. `ready` is said only of a box read empty. A reader treats a code it does not know as `other` |
| `reason_text` | the words for a person, or `null`; they may be reworded |
| `since` | when the state began, ISO 8601, where something recorded it (the draft's first sighting, the wall's first report, the seat's own live presence); else `null` |

Deprecated, kept for one build so that a reader and a writer of different builds agree: a status
row's `state` and `seen`, and `status` in `team seats` and `team seat`, hold the words of before the
closed set (`idle`, `done`, `missing`, `wrong name`, `waiting-owner`, `idle (unsent text)`, …). The tables print the new words only.

For a seat whose profile says herdr cannot report it (`herdr_status: unreliable`), the word is
the screen's instead of herdr's: the idle table reads `ready`, a running turn `working`, any other
screen the profile reads `blocked`, and a screen the profile cannot read `unknown`. `team check`
and the watch take their state and attention from the same reading.

A seat's model is the one its screen names, checked against the file's. A screen that names none
is a note, never a difference: the column shows the seat's declared display marked
`(declared, unread)` — the registry record's declaration when one exists, otherwise the file's or
the state's retained one — so the value is never presented as a reading the screen confirmed.

Each pass binds a seat to its pane by the conversation its records bind — its registry record
where one exists, the copy stored with its launch where none does — against the `agent_session`
herdr reports for each pane. The two records must agree: a record for another team, seat, CLI or
herdr session, or a state naming another session than the record, binds nothing, and a state's
copy never overrules a record it disagrees with. Where no pane holds that conversation, herdr's
name for the seat binds it, then its own launch, proven by its births in front of the recorded pane whose
name the host dropped (a `/clear` drops it), then the pane running the seat's CLI in the seat's own start folder
(a folder no other seat starts in), then a pane in the workspace the state recorded that carries
no other conversation. A pane id binds a seat only inside the session that recorded it, never
alone. A pane bound so that lost its herdr name is read as the seat, and the difference is
`<seat>: the agent in <pane> is unnamed`, repaired with the rename, or by looking at both panes
when another pane wears the seat's name.

A pane herdr resumed after a restart — a new shell pid, a process `team` did not launch — is the
seat while it holds the seat's conversation, or, where no conversation is known on one side, while
it is the pane the state recorded and runs the seat's own CLI: how the process started is launch
history, never a row state. The seat's own launch, proven by its births in front of the recorded pane, is the seat, its state
its screen's: another conversation there is a difference, repaired with `team up --rebind <seat>`.
Unproven, it reads `unknown` and no rebind is offered.
A seat whose launched process lives is never `not running`: one the host lists as no agent reads
`unknown`, and the difference names the pane. A restored pane that runs another conversation or another CLI, whose records
disagree, or whose seat starts through a launcher and names no conversation, reads `unknown` with
a difference: `team restart <seat> --abandon` for a seat that is not a lead while herdr still
names that seat on the pane the state recorded, `look at the pane` where it does not, and, for a
lead's own seat, a note naming what the pane runs and no difference at all. The flag is named in
the repair, never assumed: a plain restart only leaves that pane as it is, and `--abandon` is
what takes the process in front. A launcher seat whose conversation came back without its launcher
keeps its own difference, `<seat>: its launch line starts a launcher, and the process in its pane
is not the one team launched`, repaired with `team restart <seat>` (a note for a lead's own seat).
Nothing either report says starts a seat.

A seat no source has heard from past the blind threshold — five minutes shipped, tightened by the
machine, an entity, a project, the team or the seat, and opened again only by a project — counts
as not working, in the check and
in the status alike: the run adds the owner's difference `<seat>: unknown for over <threshold> —
blind, and it counts as not working`, repaired with the owner's look at the pane, and
[`team seats`](seats.md) prints the reading itself as `unknown (blind)` beside the source it was
read from. The `--json` documents carry the same reading on each row: `state` and `state_source`
in [`team seats --json`](seats.md), and `seat_state` and `seat_state_source` in this command's —
`state` here keeps the meaning it published, the comparison's phrase about the record — with
`blind: true` on a row only where it applies.

A process a seat recorded with `team proc add` shows too: one `note:` line per live record —
`proc <name>: <by> since <at>`, with `, pid <n>` when one is recorded — printed after the other
notes. A record whose process has ended is not printed, and a team that recorded none shows no
such line. `--json` carries the same reading as a `procs` array, absent when there is none.

A swap the project waits on ([team swap](swap.md)) is one `note:` line of its own, in seat order:
`swap <seat>: <from> -> <to> (<reason>), queued <instant>, waits for <what>, runs by <instant>` —
the same line `team swap` prints for the record, so the reading says what each seat waits on
before the swap runs. `--json` carries the records as a `swaps` array of `{ "seat": …, "swap": … }`,
absent when nothing waits.

The watch the state records is one `note:` of its own, before the proc notes: `watch: pane <pane>,
pid <n>, last heartbeat <age>` — where it runs, whose process it is once a pass has recorded one
(`pid not recorded yet` in the moment between `up` and that first pass, `pane not recorded` for a
watch that has not seen itself in a pane), and how old its last heartbeat is. When every seat is
running and that heartbeat is older than two in-force intervals, the reading also carries the
difference `the watch's last pass was <n> minutes ago`, repaired with `team watch --session
<session>`, which starts the watch in its workspace again.

A watch the machine daemon hosts is a different watch from that one, and the reading says it after
the daemon's own line: `watch: running in the daemon since <time>, version <v>` once it is cycling
in this daemon — the time is the record's own start instant and the version is the build the
daemon reports, so an install that changed the package's version or packaged commit is the
identity the line names. The phases say themselves: `watch: starting in the daemon, not yet
cycled`, `watch: stopping in the daemon`, `watch: stopped in the daemon (<reason>)` and `watch:
failed in the daemon (<reason>)`, with `no reason recorded` where the record gives none. A watch
standing down for a live pane watch reads `watch: standing by; a live pane watch owns this session
(<reason>)`: it leaves that session to the pane watch and touches nothing there. A watch whose
outbound effects are closed adds `watch: outbound effects blocked; it is not enforcing anything`
— it can cycle while those effects are closed, and the reading never prints it as enforcing. A
hosted root needs no prior `up`: when the session records no watchdog file binding, the daemon
records the route's own team file before the watch's first pass, and it never overwrites a record
that names another file. The phase line names the identity that is cycling, not
whether its last pass failed; the check names a failed pass. A stopped or failed watch is terminal
in the record: nothing here restarts it, and the daemon does not bring it back by itself, so it
runs again only when it is started again. A route the daemon records no watch for prints no such
line: a watch exists only
where one was started on purpose. With more than one watched route, each line ends with its route,
`… (<root>)`, so a failed route still reads beside a good one. These lines are notes: never a
difference, never in a total, never an exit.

The seat's last webhook delivery is one more note when its recorded outcome is not delivered, in
the check's words (`<seat>: its last webhook delivery did not arrive: …; the delivery left the
drop record for the seat's own pull`); a delivered record draws none. A webhook post a send left
in flight with no bus serving the root to finish it is a note in the same words as the check's:
`<n> webhook posts await a bus that isn't serving (<root>)` (`1 webhook post awaits` for one);
it never reports a post as delivered, and it changes no count.

## A leftover team file

When the team is in the registry and a `.agents/team.yaml` is still in the project, the run
prints one note — `.agents/team.yaml is still in this project, and is no longer read (the team is
in the registry): run team migrate to move it to the Trash` — and neither refuses nor counts it.
A leftover that says something else than the registry is a difference, with `team import` as the
repair.

## Synopsis

    team status [--session <name>] [--file <path>] [--project <name> [--watch]] [--all] [--json]
    team status --client <grant-file> --key <client-key> [--team <team>] [--json]

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `--session` | `<name>` | the herdr session to read, instead of `team.session`; the owner's |
| `--file` | `<path>` | deprecated: a legacy team file to read instead of the team's registry record; the owner's |
| `--project` | `<name>` | cover the project the name holds — its teams, read from the registry — instead of one team's reading, with each team's seats read live and a total of active agents; anyone may aim it, from any folder |
| `--watch` | — | with `--project`, redraw the reading every two seconds until the wait stops (plain passes when stdout is not a terminal); refused without `--project`, and refused with `--json` |
| `--all` | — | render the expanded seat registry columns (`SEAT`, `NICKNAME`, `ID`, `ROLE`, `CLI`, `MODEL`, `EFFORT`, `STATUS`, `STATE`, `SOURCE`, `LAST ACTIVE`, `PANE`); those expanded columns print in the table under `--all` alone, while every `--json` row carries the seat's own reading as `seat_state` and `seat_state_source` either way |
| `--client` | `<grant-file>` | the client form: an owner-signed bundle grant that carries `status`, see [A client's status](#a-clients-status) |
| `--key` | `<client-key>` | the client's private key file; required with `--client`, refused without it |
| `--team` | `<team>` | with `--client`, the team the grant is for, so the run can be made from outside its folder |
| `--json` | — | the same reading as one JSON document instead of the table, the notes and the repairs |
| `--help`, `-h` | — | the usage, and exit 0 |

## A client's status

A client with no terminal that the owner signed a bundle grant for (`team grant --client <id>
--team <team> --bundle observer` or `operator`, see
[Client grant bundles](../concepts/client-grant-bundles.md)) reads one team's status with

    team status --client ~/.config/team/grants/cg_<24 hex>.json --key ~/.config/team-client/<id>/client.key

The grant must carry `status` in its signed `allowed_ops`; one that does not is refused, and so is
any other team or folder than the one signed. The run is never the owner's whatever terminal it
stands in: `--file`, `--session`, `--project` and `--all` are refused with `--client`, and the one
write of an owner's run (the `last_valid` copy) is not made. The team file is not compared with
the one the owner signed: a file edit does not end a grant's status. Each run writes
`client-status-authorized: grant <cg_id> client <client-id> team <project> root <root> request
<rid>` to `<root>/.agents/team.log`, or `client-status-refused: …` after the key proved who the
client is. A refusal is `status.client-refused` (exit 1). The exit is otherwise the status's own:
0 when the session agrees with the file, 1 when it differs.

## A project's status

`team status --project <name>` reads the project level with the project's teams. Each team is
marked `home` when the team record's `project_id` names this project, and `serves` when its home
is another project — one team may serve several projects — and each running session's seats are
read through the live reader [`team list --seats`](list.md) uses:

- one line per team: its session, lifecycle and seat count, `home` or `serves`, and `running` or
  `stopped` — a session herdr does not list as running, or lists no session for because herdr is
  down, reads `stopped`, never an error; a team no record holds reads `not registered`;
- one `TEAM SEAT STATE MODEL` table row per seat, in team order: the seat's team, its name, the
  live reader's state (`ready`, `working`, `waiting`, `idle`, `done`, `stopped`) and its model
  (`-` when no source names one, which is the case for a stopped session's seats, since the
  registry records no model);
- the project's total: `n active agents` counting every seat that is ready, working or waiting,
  or `? active agents` when a running session's roster could not be read, and when herdr could not
  be asked at all — the total never claims a count it does not have. A stopped session contributes
  none. When herdr did not answer, one line above the total says
  `herdr is not running: the live seat reading is unavailable`; a session herdr lists as down is a
  complete reading and still contributes none.

`--json` carries the same reading: the project record, each team's `membership`, `session`,
`lifecycle`, `seats`, `running`, `active` (`ready`, `working`, `waiting`, `stopped`; null for a
team no record holds) and `roster` (`team`, `name`, `state`, `model`), and the document's
`active_agents` (a number or null).

`--watch` redraws it every two seconds until the wait stops: on a terminal it clears the screen
and leads with `Every 2s: team status --project <name>  <instant>`; when stdout is not a
terminal it prints each pass plainly. `--watch` needs `--project`, and cannot be used with
`--json` — both are invocation refusals, exit 2.

## Who may run it

| Caller | May |
| --- | --- |
| the owner, from a terminal outside herdr | read the team, and aim the read with `--file` and `--session` |
| a seat of the team, placed in the file's session, on the pane the state records for it | read the team; a seat the state records no pane for, or records on another pane, fails closed |
| a pane outside the team that the live file names in its `delegates` entries | read the team; a pane newly named by the live file also passes |
| anyone else, an owner's run without a terminal included | nothing: the fixed sentence `team status: this team is not yours to read` on stderr, stdout empty, exit 2 |

`--file` and `--session` aimed by anyone else are refused before any file or session is read —
`--file is the owner's, from a terminal outside herdr; this call is …`, or `only the owner runs
this, from a terminal outside herdr` for a run with no terminal — and exit 1. And herdr has to
answer once the caller has passed the gate: without it, `status` can't say anything and exits 2.

`--project` is the exception to that gate: it reads the project level out of the registry — no
team file, no caller check — the way [team projects](projects.md) reads it, and each team's seats
through the same live reader [`team list --seats`](list.md) uses, never a second reader. A team
whose session is down — not listed as running, or not listed at all because herdr is down —
reads `stopped`, not an error; when herdr cannot be asked at all, the active count reads `?`
rather than `0`. `--session` and `--file` name one team's readings and do not apply
beside it: aiming them together is the invocation refusal, exit 2.

## Output and exit codes

When `watch.queue_dir` names the team's queue directory, a `queues:` section lists the depth
for each seat. Each queue is `<seat>.md`: top-level numbered entries and unchecked Markdown
tasks count as work; checked tasks, nested details and fenced examples do not. Missing,
unreadable, non-file or larger-than-1-MiB queues read `unknown`, not zero.

The section closes with the directory's backlog file, `linear-backlog.md`, as `backlog: <n>
unclaimed`: its top-level numbered items that are unchecked and carry no `claimed:` or `done:`
marker, in their own text or in the text under them. A missing or unreadable backlog file reads
`backlog: unknown`, never zero. JSON rows carry the depth as `queue_depth` (a number or `null`)
and the document carries the backlog count as `queue_backlog`; both fields are absent when
queues are not configured.

| Outcome | What is printed | Exit |
| --- | --- | --- |
| no difference | the seats table, the `budgets:` table when the file names an account or a reading is stored, one `note:` line per note, then `no differences` | 0 |
| at least one difference | the same, then one `difference:` line with its `  repair:` and `  who:` lines under it per difference, and the count: `1 difference`, or `2 differences, 1 for the owner` when a repair is the owner's | 1 |
| a flag the caller may not aim | the refusal every command gives it | 1 |
| `--project` with a name no project holds | `team status: no project named "<name>"; nothing to show` | 1 |
| `--project` covering a project | the project's name, id, entity and lead, then one line per team: its session, lifecycle, seat count, `home` or `serves`, and `running` or `stopped` (or `not registered` for a team no record holds), then one `TEAM SEAT STATE MODEL` row per seat, then `n active agents` (`? active agents` when a running session's roster could not be read, or when herdr could not be asked, with the line `herdr is not running: the live seat reading is unavailable`) | 0 |
| `--watch` without `--project`, or beside `--json` | the invocation refusal: `team status: --watch needs --project <name>`, or `team status: --watch and --json can't be used together` | 2 |
| the invocation or the team file can't be read, herdr doesn't answer, or the caller may not read this team | `team status: <problem>`, `team status: herdr doesn't answer; is it installed and running?`, or the one fixed sentence | 2 |

`--json` prints the reading as one document and nothing else, with the same exit code; a caller
who may not read the team gets the fixed sentence and no document.

A hold on the team ([team hold](hold.md)) is the first `note:` the reading prints — `hold: <reason>`,
or `hold until <instant>: <reason>` — and `--json` carries the same record as the document's
top-level `hold` while it stands. A hold past its `until` reads as none: neither the note nor the
document carries one that has lapsed.

Every line the table prints is cleaned first: escape sequences, control characters and invisible
format characters carried by the team file, the state, a pane or herdr are removed, and the columns
are padded on the cleaned text, so a value can never move the cursor, paint the terminal or open a
second line. `--json` is the one text not cleaned: the document carries each string as it was read,
escaped where JSON requires it, for a parser rather than a terminal.

Every row of the seats table ends with the word for whether the send's socket leg is eligible for
that seat. The word is read with the send's own readings — its gate and its choice of address — so,
over the same resolved registry home and the same snapshot, the table never promises a route the
send would refuse: `socket` only while the seat is a `claude-code` one,
the receiving session's launch-effective settings declare `crossSessionInbound: accept`, the
team file authorizes the route (its `inbound: accept`, or the generated settings file this build
writes onto a launch it started), its box holds no frame the declaration has not since re-confirmed,
and the address the send would dial — the registry's recorded socket where the store holds the
seat's agent record, the pane's own processes otherwise — is no older than that declaration; and
`typed` otherwise — another CLI, a launch that does not admit the frame, a pane that is gone, one
the terminal host could not read, a recorded socket the walk would find stale. A temporary seat has
no file line: its agent record is its identity and address, and its declaration is the generated
settings file its launch left, read exactly as a send reads them. Past that snapshot the row is a
reading, not a promise: the send's own admission checks, an earlier leg that succeeds, a size
limit, or a socket that vanishes after the read are its findings to make. No path opens a
cross-session socket directly; `--wait` writes the signed record through the receiving seat's
delivery walk and awaits a reply record on the thread. The word is read from the processes the
comparison already holds, so no extra terminal-host call is made; the seat's own files and the
agent record a send would resolve are read from disk. `--json` rows carry no such word: `reach` is
the plain table's alone.

Every row ends with the WAKE cell, the delivery class a send measures — `push`, `between-turns`,
`typed-wake`, `pull-on-turn` or `none` — marked with `!` when the seat cannot be woken while it is
idle. `typed-wake` is a seat no event adapter reaches whose profile declares a typed wake: a send
or the idle dispatch types one trigger line into its empty composer, never over a draft. The
facts that explain the class follow in parentheses: `endpoint, no bound conversation` when a
managed endpoint is recorded and no conversation is bound to it, `inbox` when a live listener
stands in the seat's drop folder, and `unread <age>` for the oldest unread drop. `team send`
refuses to spend a wake and a dispatch pass on a seat whose class is `pull-on-turn` or `none`, so
the table shows that before a message sits unread. `--json` carries the same reading on each row
as `seat_wake`.

A seat the reading marks unwakeable whose oldest unread drop has waited past the window the
watch's unread pass uses is one more `note:` of the plain table:
`<seat>: its oldest unread drop has waited <age>, past the <n>s unread window; <its delivery class
in the send's own words>`. The window is the seat's own — the file's `watch.unread_after` when it
moved the section, else 30 s for a seat a message can wake while it is idle and 60 s for a typed
or pull-only seat (ADR `architect-message-path`, D2) — and the words are the class's, so the table, a
send's console line and the check cannot promise different things. It is a note only: `status`
never fails for it — `check` does. The expanded `--all` table
and the `--json` rows carry the same reading as each row's WAKE cell and `seat_wake`, and draw no
note.

## Example

```yaml file=.agents/team.yaml
format: 1
project: beacon
coordinator: claude-keeper
operator: claude-keeper

trust:
  - ~/.config/team/lobby
  - ~/Code/beacon

workspace:
  mode: shared

seats:
  - role: coordinator
    name: claude-keeper
    label: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5

  - role: implementer
    name: claude-beacon
    label: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5

budgets:
  accounts:
    openai:
      kind: subscription
      reserve: 20%
      sources: [check, status_line]
      check: examples/checks/codex-quota
```

```fixture
checks: [examples/checks/codex-quota]
panes: neutral
agents: [claude-beacon]
screens:
  claude-beacon: working
state:
  budgets:
    openai/session:
      account: openai
      window: session
      left: 40
      used: 60
      changedAt: "2026-10-04T08:58:00Z"
      resetsAt: "2026-10-04T09:44:00Z"
      seat: null
      source: check
      confirmed: true
    openai/daily/claude-beacon:
      account: openai
      window: daily
      left: 70
      used: 30
      changedAt: "2026-10-04T08:20:00Z"
      resetsAt: null
      seat: claude-beacon
      source: status_line
      confirmed: true
    openai/weekly/claude-beacon:
      account: openai
      window: weekly
      left: 5
      used: 95
      changedAt: "2026-10-04T08:58:00Z"
      resetsAt: "2026-10-04T09:44:00Z"
      seat: claude-beacon
      source: status_line
      confirmed: true
```

Only the implementer is up, so the orchestrator's seat is a difference with its repair. The state
also holds the watch's last readings for the `openai` account the file names: a check's `session`
window, a `daily` one from the status line last seen 40 minutes ago, and a `weekly` one the check
never reported — that one too comes from the status line, so its row marks it a fallback. Each
line says where the figure was read in plain words, with its age:

```console
$ team status ; echo "exit $?"
team beacon, session "beacon"
  SEAT           STATE        MODEL            PANE   REACH  WAKE
  claude-keeper  not running  Claude Opus 5.5  -      typed  !pull-on-turn
  claude-beacon  working      Claude Opus 5.5  pane1  typed  !pull-on-turn
budgets:
  openai  session  left 40%  used 60%  resets in 44m  -  read 2m ago  estimated  fresh
  openai  daily  left 70%  used 30%  resets not printed  claude-beacon  last seen 40m ago  read from a seat’s status bar (fallback)  stale
  openai  weekly  left 5%  used 95%  resets in 44m  claude-beacon  changed 2m ago  read from a seat’s status bar (fallback)  fresh, inside reserve 20%
note: watch: pane pane9, pid 4242, last heartbeat 0s ago
difference: claude-keeper is in the file and is not running
  repair: team restart claude-keeper
  who: the team's lead
1 difference
exit 1
```

Each difference names both the repair command (`repair:`) and the role that runs it (`who:`).
The `what 0.5.0 must not pretend:` block and its first line live on
`team --about` and [`team doctor`](doctor.md), not on every status read.

`--project` covers the teams the registry lists under a project, wherever they run: the team
record's `project_id` names its home, so a team whose home is another project is marked `serves`.
A team no record holds reads as `not registered`. Its seats are read through the live reader
`team list --seats` uses; herdr is down in this example, so every seat reads `stopped`. `--json`
prints the project record and each team's reading as one document instead:

```yaml file=../../.config/team/projects.yaml
projects:
  beacon:
    name: Beacon
    entity: acme
    lead: null
    provenance: { registered_by: team, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
  beacon-io:
    name: Beacon IO
    entity: acme
    lead: null
    provenance: { registered_by: team, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
```

```yaml file=../../.config/team/teams.yaml
teams:
  7a8b9c0d1e2f:
    project: beacon
    project_id: beacon
    projects: ["beacon"]
    entity: acme
    session: beacon
    root: /work/beacon
    lobby: /home/lobby
    roster:
      - { agent: agt_0123456789ab, seat: claude-keeper, role: coordinator }
      - { agent: agt_ba9876543210, seat: claude-beacon, role: implementer }
    lifecycle: defined
    provenance: { registered_by: owner, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
  3d4e5f607182:
    project: beacon-io
    project_id: beacon-io
    projects: ["beacon-io", "beacon"]
    entity: acme
    session: beacon-io
    root: /work/beacon-io
    lobby: /home/lobby
    roster:
      - { agent: agt_cd9876543210, seat: web, role: implementer }
    lifecycle: defined
    provenance: { registered_by: owner, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
```

```console
$ team status --project Beacon ; echo "exit $?"
project Beacon  beacon  entity acme  lead -
  7a8b9c0d1e2f  session "beacon"  defined  2 seats  home  stopped
  3d4e5f607182  session "beacon-io"  defined  1 seat  serves  stopped
  TEAM          SEAT           STATE    MODEL
  7a8b9c0d1e2f  claude-keeper  stopped  -
  7a8b9c0d1e2f  claude-beacon  stopped  -
  3d4e5f607182  web            stopped  -
0 active agents
exit 0
$ team status --project nope ; echo "exit $?"
team status: no project named "nope"; nothing to show
exit 1
```

Rationale, behaviour, refusals and known limits: [docs/internal/status.md](../internal/status.md).
