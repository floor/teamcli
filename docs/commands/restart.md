# team restart

Restarts one declared seat in place without editing the team's configuration: prints the seat's input-box,
turn and context facts, asks a free seat to exit and waits for its pane to return to its shell,
closes its workspace, and launches the seat again in a fresh workspace. To restart a down server lead from another machine, the entity coordinator runs `team restart <seat>@<team> --machine <peer>` from its own machine. A seat that is busy —
working, blocked at a prompt, at its own exit question, or holding unsent text — is left as it is
unless `--abandon` is given. Unsent text is the exception: an idle seat holding it is restarted,
its text copied under the state folder before the stop and pasted back into the new pane's box
as soon as the seat's prompt is ready. An unsent box is copied only when it draws one row: a box
drawn over more than one row cannot be told from a one-line draft the composer word-wrapped, so
it is left as it is rather than pasted back with a break the person never typed. Where the CLI
has no measured input
keys, or the box cannot be copied faithfully (behind a paste chip, over more than one drawn row,
a row the reader cannot read),
the seat is left as it is. A screen the profile does not recognise, cannot capture, or reads as
scrolled back over its box closes nothing: the seat is left as it is until its screen can be read,
or `--abandon` closes it. A CLI proven to have exited is restarted. A seat whose profile says herdr cannot report it
(`herdr_status: unreliable`) is free when its own screen reads idle, and it is stopped on its
profile's exit key there.

A seat whose last turn ended in a model, provider or quota error is not at a prompt: with its input
box empty, or showing only the CLI's own placeholder, it is stopped as an idle seat is and launched
again. The pane, its conversation, its screen and its status are read once
more where the close or the signal happens, for every restart without `--abandon`: a missing or
changed reading refuses, and nothing is closed. The process a signal goes to is proven again after
that reading, and the one SIGKILL that may follow is not sent while the screen holds text or a
dialog, or cannot be captured. It is the reading `team status` shows as `blocked: model error` or
`blocked: quota`. Text in that box, a running turn, a box that cannot be read, and every real
dialog (a permission, login or trust question) are left as they are.

A pane that runs another conversation than the one the seat's records name is left as it is, even
with the launch's own process in front (a `/clear` there starts one, and the host drops the pane's
name). The refusal names the way back: `team up --rebind <seat>` when its proof holds at that moment
(the seat's own launch proven in front, for any CLI and an unnamed pane too), and then the
restart resumes the conversation the pane runs; otherwise resume the recorded conversation in the
seat's own CLI, then restart. `--abandon` closes the pane instead.

An unnamed agent over the seat's own launch is the seat: the restart stops it through the guard. That
launch is proven by one reading, taken again right before each effect: the recorded shell and the
recorded CLI itself in front, each at its recorded birth, and no other CLI beside it. Where it is not
proven the restart refuses, launches nothing beside it and names the manual way (name the pane in the
terminal host, or close it by hand). For the same launch, `--abandon` still asks for `team up --rebind <seat>` where that proof
holds, or the manual way.

After a host restore, `--abandon` can also close an idle pane whose process no longer matches
the launch record and whose agent entry is unnamed or missing. The recorded workspace must
hold only that pane, no other seat may claim it, and the declared CLI must be alone in front
of the restored shell in the seat's recorded start folder, at its own empty composer. Those
readings are checked again at the close. This retires the workspace without typing or sending
a process signal, then starts the seat in a new workspace.

A CLI that exits into a folder other than the seat's start folder has its workspace closed, and so
has one whose shell could not be read for the relaunch. A restart without `--abandon` asks the
same stop guard as `team down` and `team remove` ([down](down.md)), on readings of its own: the pane's
name, workspace, conversation, status and box for a signal; for a close, one pane alone in the
workspace at its own shell's proven empty prompt. Where the close is refused the workspace stays
open and is named, and the seat's record is kept. `--abandon` then starts the seat again, and closes
that workspace while its pane is still listed as the seat. Where the host reports no conversation
for the pane, the signal may pass.

A launch line goes into a pane a CLI ran in only once its shell is proven: the same shell, of the
same birth, alone, at an empty prompt, read right before the line, which is sent once. Otherwise nothing is typed, the
seat stays stopped, and the line names the pane and `team restart <seat>`.

Before anything is typed into the relaunched seat, the run delivers the general seat brief: the
session's `briefs` records a fresh incarnation and runtime epoch, the brief's sha256 and the
record's expected id, and the signed drop is posted at exactly that id. The relaunch's turn-start
reader names the claim's epoch (`team drops --read --epoch <run_id>`), so the process that just
stopped — a reader started under the old epoch — cannot satisfy the new claim. The run also
delivers to every other live or human declared seat, without touching their panes. A name held at
the expected id by another file, a link or a folder is
refused, never replaced or followed — [`team brief rollout --apply`](brief.md) recovers that
delivery at the claim's next attempt. A delivery that cannot be written is said and logged, and
the restart goes on; [`team check`](check.md) names the seat.

A restarted seat's fresh workspace sits at the sidebar's end; the automatic order pass then
runs on its own when the out-of-order tail is idle, or this command's answer carries its one
hint line — [`team order`](order.md) says how the pass decides, and how the sidebar policy's
manage word silences it.

For a managed Codex seat with a saved effort, the app server loads the selected conversation
with that effort before the pane attaches. Once the seat is ready, restart checks the effort
shown on its status row. A different or unreadable value is reported as “saved, not applied”,
with the reason in `notes` for `--json`.

## After a restore

The team a restart reads is proven by one of three authorities, in order: the team this session
was launched from, when the record names one; the team this folder holds; and the team the
registry records for this session. Only when none of them declares the seat is it refused as
undeclared. A fallback says so once, naming the place it read:

    note: <seat> is not in the team this session was launched from; reading the team this folder holds (<path>)
    note: <seat> is not in the team this session was launched from; reading the team registered for session <session> (<root>)

The note is on stderr in a real run, `! ` on stdout in a dry run, and `notes` in `--json`. A
`--file` names one file and never falls back; a team that fails to load keeps the configuration
refusal it always gave. For the registry authority, a `--session` must be carried by exactly one
record: two records carrying it prove nothing and the seat is refused as before, while a lone
record that cannot be read keeps the load refusal. With no session to name, the caller's own
placement narrows the candidates, and the record alone never picks a team.

[`team up`](up.md#a-seat-the-terminal-host-restored) re-ties a seat the terminal host restored.
The daemon's restore sweep can then restart a Claude seat through its launch line to recover
channel push. It resumes the recorded conversation and rechecks the exact launch and empty idle
prompt under the restart lock. The owner's pane, a busy seat, and a pane holding a draft are left
alone. `team status` and [`team check`](check.md#seats-the-terminal-host-restored) name the lost
channel even when a typed fallback can wake the seat.

For the owner's restored pane, the owner page offers **Relaunch when idle**. Confirm that one
relaunch with Touch ID or a passkey. The daemon waits for the same conversation at an empty idle
prompt and uses the signed answer once, within its 15-minute window. A change to the pane,
conversation, or launch invalidates the answer.

## Synopsis

    team restart <seat> [--abandon] [--fresh] [--resume <cli-session-id>] [--dry-run] [--session <name>] [--file <path>] [--json]
    team restart <seat> --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--json]
    team restart <own-seat> --self

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `--abandon` | — | close the workspace of a stuck seat without typing into its pane, and replace a `replaced` pane herdr names as the seat or whose restored placement is proven; a seat caller cannot abandon a `working` seat or a lead seat |
| `--fresh` | — | start a new conversation instead of resuming the recorded one; a launch line that itself names a conversation is refused, and a seat mid-turn is left as it is |
| `--resume` | `<cli-session-id>` | pin which recorded conversation of the seat to resume instead of the latest; refused for a foreign or unbound id, or beside `--fresh` or `--abandon` |
| `--dry-run` | — | check the seat and print the stop and launch plan without touching the session |
| `--session` | `<name>` | the herdr session, instead of `team.session`; the owner's alone |
| `--file` | `<path>` | deprecated: a legacy team file to read instead of the team's registry record; the owner's alone |
| `--client` | `<grant-file>` | the client form: an owner-signed manager bundle grant that carries `restart`, see [A client's restart](#a-clients-restart) |
| `--key` | `<client-key>` | the client's private key file; required with `--client`, refused without it |
| `--team` | `<team>` | with `--client`, the team the grant is for, so the run can be made from outside its folder |
| `--json` | — | one `team.restart` document instead of the working lines; a refusal is the `team.error` document on stdout, with stderr empty |
| `--self` | — | the seat's restart of itself, from its own recorded pane: queued for the daemon, see [A seat's restart of itself](#a-seats-restart-of-itself); takes no other option |
| `--help`, `-h` | — | the usage, and exit 0 |

## A client's restart

A client with no terminal that the owner signed a **manager** bundle grant for (see [Client grant bundles](../concepts/client-grant-bundles.md#the-manager-bundle)) restarts a seat of that
one team with `team restart <seat> --client <grant-file> --key <client-key>`. The grant is verified whole before
any gate, and again under the grant lock before the first effect; it must carry `restart` and name exactly this
team. The run is the second door past the placement and who-may-run-it gates, never the owner's: `--abandon`,
`--fresh`, `--file` and `--session` are refused with `--client` (exit 2), and the run is logged as
`client-restart-authorized: …`. A refusal is `restart.client-refused` (exit 1). Every other refusal of a restart
(a seat that is not declared, signed off, working, a human's pane) stands.

## A seat's restart of itself

A restart run from inside a seat's own pane would close the process running it, so a seat never
restarts its own recorded pane directly (`restart.self`). Instead it queues the restart:

    team restart <own-seat> --self

The call returns at once with one line:

    <seat>: restart queued; the daemon relaunches it with its conversation <conversation> once its turn ends and its input line is empty

It records one request under the team's state folder (`self-restart/<session>/<seat>.json`),
signed with the machine's message key, naming the seat, its session, its pane, its current launch
and the conversation its record holds. A second `--self` replaces the first. Only the seat itself
queues it: the caller must be placed on that seat's recorded pane in that session, the same proof
every seat caller gives. Any other caller is refused (`restart.self-caller`), so `--self` opens no
way for one seat to restart another; restarting another seat keeps the rules below. A seat whose
record holds no launch or conversation, or a human's pane, is refused (`restart.self-unrecorded`).

The entity's main orchestrator runs in the owner's own pane. By the owner's policy it may restart
itself this way: only that seat, proven from its own recorded pane, queues its own restart, and the
daemon runs it for that request alone. This is the only automatic restart of that pane; the restore
pass never restarts it and still asks the owner instead.

The daemon reads the queued requests on its heartbeat and runs each one in a short-lived child
process, so its own heartbeat never waits on the run. A request is run only when:

- its signature verifies and the seat's record still names the request's pane, launch and
  conversation; a request for an earlier launch is dropped unrun;
- the load guard lets a launch through; otherwise it waits for a later beat;
- the terminal host reports the seat idle or done and its screen reads an empty prompt: no turn
  running, no unsent text, no dialog. This is read again right before the restart; a seat that is
  working or holds unsent text waits for a later beat.

The daemon claims the request it verified before it acts on it; a newer request written meanwhile
is kept. The run is the ordinary `team restart <seat> --resume <conversation>` in the request's
session, carrying the request. Under its run lock it checks again that the seat is on the
request's pane with the request's launch and conversation; a different one drops the request. Every
reading of the pane up to the stop, the last one included, must show an empty, recognised idle
prompt. This is stricter than an ordinary restart: unsent text, a dialog or a screen it cannot read
is never copied, closed or taken. Any refusal before the first effect on the pane, a running turn
or a dialog included, stops nothing and ends `restart.deferred`; only then does the request go back
to the queue, unless a newer one replaced it. Right before the first effect on the pane, the run
marks the request as stopping. Any outcome after that, including a refusal once the stop began, is
said once to the team's lead, in the request's session, with the refusal's words, and the request
is dropped: an attempt that may have acted is never run again. A request left claimed by a pass that
ended mid-run is put back on the next pass only when it carries no stopping mark; one with the mark
is said to the lead and dropped.

A self-restart resumes the seat's conversation or does not run. `--self` refuses with
`restart.continuity` and queues nothing when the seat's launch line cannot carry the
conversation. A seat on a launcher never runs its `launch:` text, so that text is not judged at
queue time; the seat gets the conversation on its resolved line instead. Before the stop,
the run checks that the final line, after launcher resolution, resumes exactly the requested
conversation. If it does not, the run ends `restart.continuity` and nothing is stopped. When the
CLI itself then refuses the resume, no fresh conversation is started: the run ends
`restart.continuity`, the seat is left stopped, and the lead is told that continuity failed.

A claim's stopping mark is removed only once the claim itself is confirmed gone. A claim is put
back in the queue only when the queue name then holds it, or holds a newer request; any other
file error keeps the claim for a later pass. A request that has waited 30 minutes without the seat
coming idle is given up and said to the lead the same way; the seat queues it again with
`--self`. The daemon log says what each pass did.

## Who may run it

| Caller | May |
| --- | --- |
| the owner | run it, from a terminal outside herdr; `--session` and `--file` are the owner's own |
| a run with no terminal | nothing: ``team restart: only the owner or a `leads` seat runs this, from a terminal outside herdr or its own pane`` |
| the orchestrator's seat — and any seat the record marks a lead: the map's `leads` | restart another declared seat; never its own recorded pane, never `--abandon` on the orchestrator's seat, and never `--abandon` on a `working` seat |
| the entity's main orchestrator: the lead seat of the team whose project is the entity itself | restart any declared seat of the entity's teams, as that team's own lead does — the proof is its head team's record, live file and recorded pane, never its seat name; it still never restarts a seat on the pane this call stands on |
| any seat, the entity's main orchestrator included, on its own recorded pane | queue its own restart with `--self`, and nothing else |

A caller placed in its own team reads a bare `<seat>` in that team, whatever folder it runs from: the main
orchestrator running `team restart orchestrator` from another team's folder names its own seat and is refused
as a self restart. `<seat>@<team>` names the other team's seat the way `team send` spells it, by the team's
registry id, project or session. The address is a target, not an authority: it is admitted only for that
team's owner or `leads`, or the entity's main orchestrator proven against that team, and dev mode never folds
its refusal. It takes no `--file`, `--session` or `--client`. A scope no record holds, or one two records
answer, is refused. A dry run prints the addressed team and whether the restart would resume the seat's
recorded conversation or start a fresh one. An address naming the caller's own seat is still a self restart.

A seat the record stops (`stopped: true`, as `team remove --keep` leaves one) is signed off: `team up` keeps
leaving it out, and the owner, a `leads` seat of that seat's own team, or the entity's main orchestrator
standing as that team's lead brings it back with `team restart <seat>`, which clears the mark in the same
write that records the launch, then relaunches it. A launch that does not reach ready puts the mark back, so
a failed restart leaves the seat stopped.

The main orchestrator's proof is read whole from its head team's own records: that team's registry record
must name the entity as both its project and its entity, its live file must still name that entity and
resolve its lead — the legacy `coordinator:` key or `leads: true` on the seat, either spelling — and the
caller must be placed on that lead's recorded pane in that team's own session. A head team whose live file
cannot be read, a record naming another entity, or a caller the placement does not put on that recorded pane
proves nothing, and the run is judged by this team's map alone. This proof never falls back to a roster
`leads` mark: send admission accepts one, a restart's reach does not.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| the seat was restarted | the three pre-close facts, `<seat>: stopped`, the launch record, `<seat>: unsent text pasted back` when the box held unsent text, and `team restart: restarted <seat>; pane <old-pane> -> <new-pane>` | 0 |
| the seat was restarted on a managed Codex endpoint that held exactly one thread | the same lines, with no `pull-only`; the log says `<seat>: its Codex endpoint holds thread <id>; bound as the seat's session` | 0 |
| the seat was restarted, and its native route cannot address it | the same lines, with the closing one ending `; pull-only: <reason>` — no agent record binds the seat, or, for a CLI whose runtime is addressed by the conversation it holds, no conversation is proven; the seat stands, and only pull reaches it | 0 |

The conversation a managed Codex seat's runtime queue is addressed by belongs to the endpoint its
launch started, not to the pane: a fresh pane reports no thread, and the launch starts a new
conversation. After the new pane is ready, the restart therefore asks that recorded endpoint which
threads it holds and, when exactly one is loaded, binds it as the seat's conversation in both the
seat state and its agent record. It never waits for the pane to report the thread. The endpoint is
read only when it is provably the seat's own: recorded under the seat's current presence
incarnation at the socket path that incarnation's launch owns, and not recorded by any other live
seat — an endpoint belonging to another seat, or one two seats both name, is not read at all. Both
records are then written only while they still show the incarnation, endpoint, thread and agent
record the read was made against: a seat that relaunched in between keeps its own records, and a
conversation another writer recorded — or cleared — first is never replaced. An endpoint that holds no thread yet,
holds more than one, or does not answer proves nothing: the records are left as they were, the
closing line says `pull-only`, and the log names what the read proved instead
(`<seat>: no thread was bound from its Codex endpoint (<reason>)`).
| `--self` queued the seat's restart | `<seat>: restart queued; …` | 0 |
| `--dry-run` succeeded | the stop line and the launch plan | 0 |
| the run was refused, or the seat was left behind | `team restart: <reason>` | 1 |
| the invocation or the team file can't be read | `team restart: <problem>` and the usage | 2 |

`--json` prints one `team.restart` document instead: `project`, `session`, `seat`, the new `pane`,
the working lines (the pre-close facts and the stop's own lines) as collapsed `notes`, and the
closing line as `action_summary`; `dry_run` is `false` and `status` is `ready`, and `pull_only`
carries the reason when the seat's native route cannot address it — no agent record binding it,
or no recorded conversation for a CLI whose runtime is addressed by one. With `--dry-run` it
prints the plan as `plan` — the stop step first, then one step per launch plan line, `prefix` `+`,
`!` or `skip` — with `dry_run` `true` and `status` `dry-run`. A refusal under `--json` prints the
`team.error` document on stdout — its `id` is the contract row for that refusal (`restart.unknown`,
`restart.caller`, …) — and nothing on stderr.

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

  - role: implementer
    name: claude-reviewer
    label: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
```

```fixture
agents: all
```

A seat mid-turn is not interrupted — its work would be lost — and `restart` says which state it was
in. If the pane host restored the process under a new pid, `restart` treats it as the same seat only
when herdr still names that seat on the recorded pane and the live conversation id matches the
agent registry's recorded `reach.agent_session`. The registry record is the proof on its own: a
state file written before the id was recorded is no bar to recognizing the seat, and no bar to
resuming it either. The seat is then relaunched with that recorded conversation through its
launch line — Claude Code as `--resume <id>`, Codex as its own subcommand, `codex … resume
<id>`, Antigravity as `--conversation=<id>` appended to the seat's launch line, Grok as
`-r <id>` appended to the seat's launch line. A line that runs the CLI inside a quoted script
takes the resume inside that script, where the CLI reads it; a word after the closing quote
never reaches it. A CLI with no measured resume form is left as it is unless the caller starts a new
conversation with `--fresh` or abandons the recorded one with `--abandon`; a state that names
another id is relaunched without one, and a
conversation that differs or cannot be read remains refused (`<seat> has a process in its old
pane that is not the signed seat; left as it is`, exit 1).

The pre-close context line says what happens to that conversation: when the launch carries it, the
line names the line the relaunch runs and says it resumes the recorded conversation `<id>`; when it
carries none, the line says why — no recorded conversation, the refusal's own reason, a resume
dropped before the launch, or the caller's `--fresh` or `--abandon`.

`--fresh` asks for a new conversation: the recorded one is not resumed, the launch runs without a
resume argument, and the id the new pane reports becomes the seat's recorded conversation, so the
next default restart resumes it. A conversation its launch record pins is cleared from that record
once the stop is accepted: a refused restart changes no record. A `leads` seat runs it as it runs any restart, and the caller is
not asked anything first. It decides the conversation only: a working seat, a stuck pane and every
other pane refusal stand exactly as they do for a plain restart, and `--abandon` remains the flag
that replaces a stuck pane.

A launch line that itself names a conversation — another id, `--last`, or a resume with no id —
is never run: the repair is refused before the stop, and neither `--fresh` nor `--abandon` starts
it fresh either, because that line would run the same selection. Clear the selection from the
seat's launch line for a fresh start.

That refusal's `--json` `repair` names `team restart <seat> --abandon` when herdr still names
the seat on the recorded pane. With the flag the run closes that pane's workspace without typing
into it — the conversation there is not this run's to answer — and launches the seat again in a
fresh workspace. A pane herdr does not name as the seat is refused with or without the flag.

```console screens="claude-beacon=working"
$ team restart claude-beacon ; echo "exit $?"
team restart: claude-beacon is working; left as it is
exit 1
```

Design and behaviour: [docs/design/restart.md](../design/restart.md).
