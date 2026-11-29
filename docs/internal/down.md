# `team down`: rationale and known limits

What moved off [the `team down` page](../commands/down.md): what the run reads and writes,
who is asked to leave and who is left, the behaviour behind the lines it prints, the
refusals in their own words, the delegated run, and the known limits. The synopsis, the
flags, the caller table and the exit codes stay on the page.

## What the run does: who is asked, who is left running

Stops the team: asks every running seat the approved copy names to exit, closes its workspace, and
stops the herdr session. A pane herdr names with something that copy does not carry is closed when
the state records that pane and that workspace for one seat, and left running when no seat record
accounts for it. A pane with no name is closed on that same record. The watch is stopped by its
pid only when the state records that pid and no pane, and the live process proves it is that
watch: its command line runs one of this install's own CLI entries — at the executable position,
or exactly at position 1 under a node/bun runtime — as this session's `team watch`; a line that
names a team file with `--file` names this team's file, resolved as that process read it (a
relative path from the folder it started in), and a line that names none — which read the team
from its working folder — belongs to a process started in a folder this team's file is read
from; and its start instant is the one the watch recorded as `started_at`. A pid alone is never
signalled — after a watch exits the OS can hand its pid to an unrelated process, and another
team's watch in the same session is that collision with a matching command line — so a reused
pid, a command line that cannot be read or does not prove this install's entry running this
session's watch (another install's `cli.js`, or a watch word inside some other program's
arguments included), a watch naming another team's file or launched from another team's folder,
and a legacy record with no start instant are left alone, named, and their record kept. A watch
recorded in a pane is not signalled here — its pane is how it is verified, and
`up` stops one it can prove — and a record fenced by the session's epoch names the session
host's own process, which is never signalled. The event bus
`team up` started goes with the team: the workspace its record names is closed after the seats
and the watch and before the session, and the bus record is cleared once that close succeeds
(`bus: stopped`); a close that does not succeed prints `bus: its workspace did not close` and
keeps the record. A bus the owner runs in a terminal of their own is not in the state and is left
running. The plan carries that close, so a dry run shows it; a dry run and a refused run return
before the executor and close nothing. A seat is only
asked when it is
free — idle, with an empty input box — so a working, blocked or half-typed seat is left running
and named. A pane whose CLI has exited — its own shell back in front of it, and no CLI process in
its foreground list — is not asked: it is closed, and its line says the CLI had exited. A seat
already showing its own framed exit question is blocked the same way: this run
sends nothing to it. A box that holds exactly this CLI's exit text is TeamCLI's own leftover, not
half-typed text: the seat is stopped as a free one. The stop types nothing. It signals the CLI
process the launch recorded (`src/launch/stop-signal.ts`): `SIGTERM`, the profile's exit time, then
at most one `SIGKILL` to that same process. The pane is read again right before the signal, and a
seat that is no longer free then is left running. The one guard (`src/launch/stop-guard.ts`) answers
every signal and every close from readings taken right there, and refuses on any that is missing: a
signal needs the seat's one listed pane, its recorded conversation, an idle or done host word and the
CLI's own empty box; a `SIGKILL` needs all of it again; a close needs the one pane, its own shell of
the same birth, alone, at a proven empty prompt. The prompts it proves are a folder line above a bare
glyph, and the stock zsh and bash prompts of this machine. A pane the state records but the host has
not named, or titled otherwise, is stopped and closed the same way. Two exact frames stand in for a
box, and waive nothing else: Codex's whole "open in another app" screen for a relaunch's `SIGTERM`,
and Codex's whole daemon dialog, over the process its launch recorded, for the close. `--abandon` is
the explicit way past all of it. `--dry-run` prints the plan and runs nothing.

An edit of the live file that has not been approved does not change who is stopped: the copy in
force still names the seats it named when it was approved, with those seats' CLIs.

## What it reads and writes

Reads the team file, this machine's approval store (the copy in force is the stop list), the
session's state (`.agents/team.state.json`: the seats it drops after they stop, the watch's pid
and start instant, each seat's managed endpoint, and the bus's pane and workspace), and herdr:
whether the session is running, its agents, each pane's screen and status, and each pane's
foreground processes. Writes `.agents/team.state.json` (the seats it stopped are dropped, and a
bus workspace it closed has its record cleared). A stopped seat's handle, its last activity and
the conversation it ran are kept under the session's `retained_seats`, so the next `up` can resume
that conversation; a temporary seat retains nothing. It also writes
`.agents/team.log`, the stop signal to each seat's CLI, and, through herdr: the workspaces it closes, the
session it stops and the stopped session it clears — its own, just stopped. A seat whose state
records a managed endpoint for the presence binding it holds now is stopped through it before its
record goes — the same ownership proof `team remove` uses, with the record still there at the stop
— and a seat that records none, every seat whose launch managed no endpoint, is not named. An
endpoint whose process cannot be proven — or whose stop names no reason — is left alone, the
refusal is said on stderr, and the seat is not dropped: its whole record, endpoint claim and
presence binding included, stays for a later cleanup, and the run holds. A name the copy does
not carry, whose pane and workspace match no seat record, is left running, rules file included;
the owner removes it with `team remove <name> --abandon`. A pane those ids do match is closed and
the seat is dropped, whatever name herdr gave it. A team file that no longer validates is replaced
by the last copy that did, with a notice printed first, and an idle session still says there is
nothing to stop.

## Who may run it

The owner, the orchestrator's seat — and any seat the record marks a lead: the map's `leads` —
and the
approved delegate (below). The
seat is that name's, in a session
this project's state records — the file's session, or one the state records the caller's pane in —
on the pane the state records for that name in that session: a seat of another session, or a pane
merely renamed to the orchestrator's name, is refused — and so is a seat the state
records no pane for, or records on another pane than this call is on; those two refusals name the
seat and the repair. What that proves is placement, and no more: the state file is in the project,
and a process of the same user that writes its own pane there under the orchestrator's name, and
renames its pane, passes. The check guards a mistaken agent, not a hostile process running as the
same user. `--file` and `--session` are the owner's alone, from a terminal outside herdr: a
non-owner aiming either is refused before the flagged file or session is read at all.
A seat's
own call is refused by the `--abandon` flag, which only the owner may use. A seat that may stop the
team never stops the orchestrator's or the operator's seat — only the owner does.

## The approved delegate

A pane the team file's `delegates` section lists for `down` — a pane outside the team's session —
may stop the team too. The section judges no other caller, and it never judges first: the ordinary
rule above is applied exactly as it is without a `delegates` section, and only where it has refused
does the delegate gate read the live team file directly — never the remembered copy and never the
last copy that validated, so a file that does not load carries no delegate and the rules above
stand. A caller that rule accepts keeps its own authority whatever the section says: the owner's
call never reaches the gate, and neither does the orchestrator's. A gate refusal
takes the place of the rule above, in the gate's own words, wherever that rule would have refused:
a real run exits 1, and a dry run prints `! down would refuse: <the gate's text>` and then the
plan. A dry run that reaches a refusal the real run would give before doing anything returns that refusal's status and exit id; a dry run that reaches its plan exits 0 and promises nothing about what happens after (the run lock, a launch, the watch). It returns before these real-run failures, and never takes their status:

- `down.no-launch`, this call has no way to reach herdr (`src/commands/down.ts:673`)
- `down.run-lock`, another run holds the session (`src/commands/down.ts:684`)
- `down.held`, a step of the stop was held (`src/commands/down.ts:776`)

A delegated run stops the whole team — the orchestrator's and the operator's seats included — and
never abandons. `--abandon`, `--session` and `--file` are the owner's: a delegate that passes one
is refused with the gate's text, and the flagged path or session is never read. The run judges the
file's own session, never one the caller's placement records, and it remembers nothing of the file
it read.

A run that passes its gate and proceeds to its effects appends one line to `.agents/team.log`
naming the delegate's pane. A dry run leaves no such line, and neither does a session that was
already idle: both return before any effect. An already-idle `down` says `session <session> is
not running: nothing to stop` and exits 0 before the caller-role and gate refusals a running
session would stop it on, for every caller — a placed delegate that passed `--file` or
`--session` included: the gate is asked, its refusal is held, and the idle return comes first,
so its words are not printed at all and idle `down` is unchanged by any of this. One refusal
does come first: a caller that is not the owner and passes `--file` or `--session` is refused
unplaced — `--file is the owner's, from a terminal outside herdr`, or the same for `--session`,
exit 1 — with the session never read. That refusal is the command's own, not the gate's: a file
with no delegate section has it with the gate never asked, and a file with one has it with the
gate asked and answered, the refusal standing unless the gate placed the caller.

## What it prints

    watch: the stop signal was sent
    claude-keeper: stopped
    session beacon: stopped and cleared

A seat it stops prints `<seat>: stopped`. A seat whose CLI has already exited prints `<seat>: its
CLI had exited; its workspace was closed` — closed with nothing typed, and the session stop
follows as for any stopped seat; a dry run shows the close under the note `its CLI had exited;
closed without typing`. A pane with no name that one seat records is closed the same way, and the
line says it was created for that seat and never named. A pane herdr named with something other
than the seat's name is closed the same way when one seat records that pane and that workspace,
and the line names the title. Neither close happens for the orchestrator's or the operator's
seat when a seat calls: that seat is left running, whatever herdr calls its pane, and the skip
line is the one in the table below. A name no seat record accounts for is left running. A watch
whose pid the state records and no pane does, and which is alive, is stopped only when the live
process proves it is this session's watch — its own CLI entry, its command line, the team file it
names or the folder it started in, and its start instant against `started_at` — and prints
`watch: the stop signal was sent`; one that does not stop prints
`watch: pid <pid> did not stop` and holds the run. A pid that cannot be proved is left alone and
prints `watch: <why>; it was not signalled and the record is kept`, and the run goes on. A watch
recorded in a pane is not signalled here, and a record fenced by the session's epoch is the
session host's own process and is never signalled. The session prints
`session <session>: stopped and cleared` — herdr keeps a stopped session listed until it is
deleted, so `down` clears the one it has itself just stopped, retrying while herdr still reports
it running, and the next `up` starts from the beginning. A clear that does not happen prints
`session <session>: stopped; it did not clear`, and `down` still exits 0: the stop itself
succeeded. A later `up` clears a stopped session this team's state records and goes on. A seat
whose CLI could not be proven or signalled, that was no longer free at the signal, or that
did not leave within the wait, prints that, and that `team down --abandon` closes it; with
`--abandon` the same run closes its workspace and the line says so. A seat already sitting at
its own exit question is not that case: it is left, and the line says so and that `--abandon`
closes it; with the owner's `--abandon` it is closed as every seat that cannot be asked is
closed, and nothing is typed. A seat it does not stop prints one
`  skip` line and is named in the last line instead of the session being stopped. A dry run
prints the signal as `kill -TERM '<seat CLI pid>'`: the process is read and proven by the live
step.

    claude-beacon: is working (`--wait` waits for it); left running
    session beacon: not stopped, 1 agent left in it

| Skip line | Meaning |
| --- | --- |
| `<seat>: is working (\`--wait\` waits for it); left running` | a turn is running |
| `<seat>: is blocked at a prompt, which \`team never answers\`; left running` | a permission dialog, a trust question or a question: only its owner answers it |
| `<seat>: sits at its own exit question; left running (team down --abandon closes it)` | the pane already shows this CLI's framed exit question, left by an earlier stop: this run sends no key |
| `<seat>: holds unsent text in its input box; left running` | half-typed text would be lost |
| `<seat>: it is no longer free (<reading>); nothing was signalled; left as it is (team down --abandon closes it)` | a turn, a dialog or a draft appeared after the plan was made |
| `<seat>: shows a screen the profile does not recognise; left running` | nothing is typed into a screen it can't read; this line stands while the CLI is still the pane's foreground — a pane whose CLI has exited is closed instead (above) |
| `<seat>: the state doesn't say which CLI it runs, so it can't be asked to exit; left running (`team down --abandon` closes it without typing)` | the state predates the CLI record and the file no longer names the seat: nothing links its pane to a profile, so its owner closes it |
| `<seat>: left running; only the owner stops the orchestrator's or the operator's seat` | a seat's own call, and this is the orchestrator or the operator, whatever herdr calls its pane |
| `session default: herdr's default session is never stopped` | the default session is herdr's own |
| `<name>: its record is not an approved seat; left running (the owner cleans it: team remove <name> --abandon)` | herdr lists a name the approved copy does not carry, and that pane and workspace match no seat record |
| `<name>: herdr lists more than one agent of this name; left as it is` | more than one live agent of an approved name |
| `pane <pane>: not recorded for a seat of this team; left as it is` | an unnamed pane whose pane and workspace match no seat record |
| `<seat>: pane <pane> is not the process this team launched; left as it is` | the state records that pane and workspace, and a launched process that is no longer in the pane |

It prints `session <session> is not running: nothing to stop` and exits 0 when there is nothing to
stop at all.

Under `--json` the run writes one `team.down` v1 document on stdout, its `schema` tag first:
`format`, `dry_run`, `status` (`dry-run`, `idle` for a session with nothing to stop, `stopped`
otherwise), `action_summary`, `project`, `session`, `seats` and `notes`. A dry run's document has
`dry run: nothing was run` as its `action_summary` and the plan in `plan` — one
`{ step, seat?, detail, prefix? }` per plan line, a run step prefixed `+`, a skip `skip`, a wait
with none, and a warning leading as `{ step: "warning", prefix: "!" }` when there is one; a
session that is not running prints the idle line as its first note. A real run's `action_summary`
is its closing line — `session <session>: stopped and cleared`, or `stopped; it did not clear`
when the clear did not happen — or `session <session>: stopped` when nothing was said, and the
lines before it travel in `notes`. A refusal under `--json` writes
a `team.error` v1 document on stdout instead — the refusal's own `id`, its `message` and `repair`
— and stderr stays empty. The exit code is the same as without `--json`.

## Refusals

| Message | Exit |
| --- | --- |
| `team down: unknown option --x` / `team down: unexpected "x"` (each with the usage) | 2 |
| `team down: line <n>: <message>` | 2 |
| `team down: herdr doesn't answer; is it installed and running?` | 2 |
| `team down: the agents of session <session> can't be read` | 2 |
| ``team down: only the owner or `leads` stops the team; this call is <caller>`` | 1 |
| `team down: only the owner abandons a team, from a terminal outside herdr` | 1 |
| `team down: --file is the owner's, from a terminal outside herdr; this call is <caller>` | 1 |
| `team down: --session is the owner's, from a terminal outside herdr; this call is <caller>` | 1 |
| ``team down: no pane is recorded for seat <name> in this session: a lead stops that seat and runs `team up` `` | 1 |
| ``team down: the state records pane <pane> for seat <name> in this session, not the pane this call is on: a lead stops the team and starts it again (`team down`, then `team up`; `team down --abandon` first where that stop leaves the seat) `` | 1 |
| `team down: <the delegate gate's text>` — the file has a `delegates` section and a delegate's call was refused: one of `down.delegate`, `down.delegate-approval`, `down.delegate-approved-copy`, `down.delegate-drift`, `down.delegate-evidence`, `down.delegate-placement`, `down.delegate-command`, `down.delegate-flag` | 1 |
| ``team down: another session-mutating run is holding session <session> (pid <pid>); try again when it is done`` — another run holds the session's mutator lock, the one lock `up`, `add`, `down` and `remove` share; the line names no command, because the lock is shared. The lock is taken before this run's first effect and released at its end; `--dry-run` and a session with nothing left to stop take no lock and never show it | 1 |
| ``team down: another session-mutating run may be holding session <session>, and its lock cannot be read; if no run is using it, delete <state dir>/seat-locks/<session>/.run`` — the lock file does not read as a token, so its holder is unknown and only the owner clears it; the line names the file | 1 |
| ``team down: the file was never approved on this machine `` | 1 |
| `team down: <the legacy record's one-line repair>` | 1 |
| `team down: <why the record was refused>` | 1 |
| `team down: the approved copy of the team file cannot be read` | 1 |

## Examples, moved here whole

The examples below are the page's own, moved here whole, in the order they stood in. The
first is also on [the `team down` page](../commands/down.md); the rest stand only in this note and
are not executed by any test — `test/docs.test.ts` reads `docs/commands/` alone.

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
```

```fixture
agents: all
watch: alive
state:
  seats:
    claude-beacon: {stage: ready, cli: claude-code}
```

Two seats idle, a watch recorded in a pane: this is the whole plan. The watch is left running — a
pane is how it is verified, and this run does not signal it.

```console
$ team down --dry-run ; echo "exit $?"
+ herdr --session beacon pane run w1:p1 /exit
  wait until claude-keeper's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w1
+ herdr --session beacon pane run w2:p1 /exit
  wait until claude-beacon's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w2
+ herdr session stop beacon
    (stopped, then cleared: the session this run stopped, so a later `up` starts from the beginning)
dry run: nothing was run
exit 0
```

An implementer's seat is not the orchestrator's: it cannot stop the team.

```console caller=claude-beacon
$ team down ; echo "exit $?"
team down: only the owner or `leads` stops the team; this call is claude-beacon
exit 1
```

The orchestrator's own call stops the team but never its own seat, so the session stays up:

```console caller=claude-keeper
$ team down --dry-run ; echo "exit $?"
  skip claude-keeper: left running; only the owner stops the orchestrator's or the operator's seat
+ herdr --session beacon pane run w2:p1 /exit
  wait until claude-beacon's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w2
  skip session beacon: not stopped, 1 agent left in it
dry run: nothing was run
exit 0
```

The live file renamed claude-beacon after the copy was stored. The stop list is the live file:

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
    name: claude-relay
    label: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
```

```console
$ team down --dry-run ; echo "exit $?"
+ herdr --session beacon pane run w1:p1 /exit
  wait until claude-keeper's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w1
+ herdr --session beacon pane run w2:p1 /exit
  wait until claude-beacon's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w2
+ herdr session stop beacon
    (stopped, then cleared: the session this run stopped, so a later `up` starts from the beginning)
dry run: nothing was run
exit 0
```

For the owner, running that plan stops everything, and clears the session it stopped — the next
`team up` starts a fresh one, with no step in between:

```console
$ team down ; echo "exit $?"
claude-keeper: stopped
claude-beacon: stopped
session beacon: stopped and cleared
exit 0
```

Once the session is down there is nothing to stop, and saying so is not an error:

```console
$ team down ; echo "exit $?"
session beacon is not running: nothing to stop
exit 0
```

Even with the team file broken, `down` still reads the last copy that validated and stops the team:

```yaml file=.agents/team.yaml
format: 1
project: beacon
seats: [
```

```console
$ team down ; echo "exit $?"
team config is invalid (line 3: "[" is not closed on its line); using the copy of 2026-10-04T09:00:00.000Z
session beacon is not running: nothing to stop
exit 0
```
