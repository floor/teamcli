# team register

Writes the record for one seat that is already running, without touching it. `up` and `add` write a
seat's record in the run that launched it: a seat someone else started — an earlier `team`, or a CLI
run by hand in a session this team owns — is a live pane no command may address. `team add` answers
`is already running`, and `team up` refuses the whole session as one whose agents this file's state
does not record. `register` verifies such a pane and writes the record `up` would have written for
it, so `team send`, `team seats`, `team watch` and `team down` can address the seat from then on.

What it verifies is what herdr and the pane say: that herdr places an agent under that name in the
session's own workspace, that the pane holds a process in front of the pane's own shell and that
the process is the one the seat's CLI profile names — the file's `cli` is the authority, herdr's
`argv0` for the pane (or the agent name herdr reports for it) the reading — and that the screen is
the seat at its prompt — `idle` or `working`. A
dialog, a CLI that has exited, another CLI in front, or a reading this version does not recognise
is not a seat to record. Nothing is typed into the pane, and no workspace is created or closed.
A seat the file marks `human: true` gets no rules file and no typed rules line either, even when a
record written before the mark says a trust dialog waits: no rules line was typed; left as it is.
The seat's two sidebar lines are written the way `up` and `add` write them after a launch: the
workspace's label (`workspaceLabel`) and the pane's display line (`displayAgent`), re-applied from
the file so a label or display that drifted is put back where the seat stands.

`--pane <id>` is for a pane herdr never named — a seat started before this team managed the
session. The pane is held to the same reading, named as the seat herdr would have named it at
launch (the rename a launch runs, through herdr), and the record is written for it. A pane herdr
already names — as this seat, or as another agent — is not one `--pane` adopts: the seat's own
name is recorded the same way without the flag, and a pane herdr names as another agent is
refused. Without the flag, the seat's name finds the pane herdr already answers to.

What it does not write is what only a launch knows: the state's `model`, `version`, `effort` and
`launch_line` are what a launch declared, and a pane started by hand declares nothing this run can
read. The file's seat is the authority for the CLI, and herdr for the pane, the workspace and the
agent session.

After the record is written, the run delivers the general seat brief through the same boundary a
launch calls. A seat this run adopts is attributed at the seat's name, so its claim is minted
fresh — a new incarnation and runtime epoch — while an already-recorded seat keeps the lifetime
its claim holds; the claim, naming the brief's sha256 and the record's expected id, is written
before the signed drop at that id. The run also delivers to every other live or human declared
seat, without touching their panes; a `--dry-run` writes neither
a claim nor a drop. A name held at the expected id by another file, a link or a folder is refused,
never replaced or followed — [`team brief rollout --apply`](brief.md) recovers that delivery at
the claim's next attempt.

## Synopsis

    team register <seat> [--session <name>] [--pane <id>] [--dry-run] [--json]
    team register <seat> --pane <id> --request [--reason <text>] [--json]
    team register <seat> --pane <id> --approval <oa_id> [--dry-run] [--json]

## Re-attaching a seat whose record lost its pane

After a host restore a seat's record can name no live pane — none, or one the host lists nowhere —
while the seat keeps running. `--pane <id>` re-attaches it when the pane is the seat itself by the
test `team check` reads it by: under the seat's title, in the seat's own folder, running the seat's
CLI, not a bare shell, and claimed by no record. The record takes the pane back — its pane, its
workspace, the process identity in front of it and the conversation herdr reports there — and
herdr names the pane as the seat; nothing is launched, typed or closed:
`<seat>: re-attached — pane <pane>; its record named no pane; the pane was named <seat>, nothing was launched or closed`.

Recording that process identity is a pane root, the owner's alone (see "Who may run it"). The
owner never needs a terminal for it: any caller asks with the owner-seat form, and the owner
answers on the owner page or with the native Touch ID prompt.

- `--request` runs every check the re-attach runs and, when they pass, files an owner card bound to
  the exact words: the team's id and name, the session, the seat, the pane, the pane's workspace
  and folder, and the process identity that would be recorded. Nothing else is written. The card
  reads `Re-attach a seat's pane — Team <team> · records one seat's pane`, and its change, which
  the Touch ID prompt carries whole, `record pane <pane> (its CLI in <folder>) as seat <seat> of
  team <team>` (a folder under the home is shown from `~`). The run prints the request id and the
  `--approval` line to run once the owner has answered.
- The owner answers once or denies — on the owner page, or with `team grant --approve-as-owner-seat
  <oa_id> oui --signer <name>`. An `always` answer is refused for this kind: no standing rule
  re-attaches a pane.
- `--approval <oa_id>` re-reads everything at run time. A pane, a process, a folder or any bound word
  that changed since the request refuses it and writes nothing; so do an unanswered, denied,
  expired or already-used request. Otherwise the run performs exactly the re-attach the owner's
  own run would, once, and the log line names the approval. With `--dry-run` it verifies the
  answer, claims nothing and prints `would re-attach`.

The direct form is unchanged: without `--request` or `--approval`, a caller other than the owner
is still `register.launch-only`. `--session` is the owner's own run's and is refused with either
form; `--reason` belongs to `--request`; `--request` takes no `--dry-run`.

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `--session` | `<name>` | the herdr session the pane is verified in, instead of `team.session`; the owner's alone |
| `--pane` | `<id>` | a pane herdr never named: it is named as the seat through herdr and recorded; a pane herdr already answers to needs no flag |
| `--request` | — | with `--pane`: ask the owner seat to re-attach a seat whose record lost its pane; files the card and writes nothing else |
| `--reason` | `<text>` | with `--request`: why, shown on the card |
| `--approval` | `<oa_id>` | with `--pane`: run the re-attach the owner seat answered, once, after every word is read again |
| `--dry-run` | — | verify the seat and print the line the real run would print, writing nothing |
| `--json` | — | one `team.register` document instead of the closing line; a refusal is the `team.error` document on stdout, with stderr empty |
| `--help`, `-h` | — | the usage, and exit 0 |

## What it reads and writes

Reads the team file, the session's record in `.agents/team.state.json`, herdr (the session's state
and its agents), the pane's processes, the pane's text through the seat's own CLI profile, and the
team registry's record of this team, for its roster.

Writes `.agents/team.state.json` — the seat's record: its id, `stage: ready`, the CLI, the pane, the
workspace, the process identity read from the pane, the agent session herdr reports, and the
session's launched-file pointer — `.agents/team.log`, the launched-pane pointer under the home
directory, and the registry's agent and roster for the seat, the address a cross-session send
reaches it at included: the pane's live session socket, read and recorded the way a launch records
it. A record that names another pane, or
no pane at all, is never overwritten from here: stopping the team and starting it again is the
owner's own act. On a seat the pane already holds ready, the run is the repair: the pane's live
CLI is verified again — a pane whose CLI exited or was replaced is refused, never re-recorded as
running — and the registry record — the signing, the roster, the address and the team's project
pointers — is written again from the file, and the session's own record is left exactly as it is,
save for a launch's id and process identity it is missing: a record a launch that predates them
left short is completed where the seat stands — the id `team seats` shows, and the identity
`team doctor`'s "launched before team recorded its process" note names — and nothing is launched.
That completion is the owner's run's: a seat's run may repeat an identity the record already
holds and the live pane still matches, never fill one in (see "Who may run it").

The record a refresh writes carries the seat's stable handle, the id the native route binds the
agent by, so the refresh rebinds one only on proof: the pane's live processes must be the ones the
record's `launched` identity names — the same shell with one of its recorded CLI pids in front.
Ready on the same pane is not proof. A pane holding any other process is refused, and a record
that predates the identity keeps its handle as it is; the completion above only fills a handle it
never had. The handle must also be the seat's own: a live agent record of this team that already
carries that id under another seat's name refuses the refresh, and the run says whose handle it
is. A seat whose record has left its handle in doubt is rebound by a launch — `team restart`, or
`team down` then `team up` — which writes the record itself.

When the write leaves the seat where its native route cannot address it — no agent record, or,
for a CLI whose runtime is addressed by the conversation it holds, no recorded conversation yet
— the run does not report the refresh as done: the closing line ends `pull-only: <reason>`, and
`--json` carries the same text as `pull_only`. The seat stands, but native delivery cannot
resolve it, and only pull reaches it.

A team the registry holds no record of — a team started before this version kept registry
records — is written by the repair too: the team record, the seat's agent record and its roster
line, exactly as a launch writes them, and the run says so. Where the registry holds a record of
the team and its roster does not list the seat, the roster line is written, exactly as a launch
writes it, and the run says so. The roster is the seat's identity for the permission bridge
(`src/permissions/who.ts`): a seat the roster does not list has no record there whatever the file
declares, and every gate wired to the bridge refuses it what the file says it holds.

## Who may run it

| Caller | May |
| --- | --- |
| the owner | run it, from a terminal outside herdr; `--session` is the owner's own |
| a run with no terminal | nothing: `team register: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane` — a caller outside herdr has no registry record, so no record admits it |
| a seat of this team | run it: the record it writes belongs to the seat's own team, its own seat's included; it refreshes a record whose launch identity the live pane still holds, and records no pane root of its own |
| a caller the file's `delegates` section names for `up` | run it: a delegate gate that passes admits the record write, exactly as it admits the launch that would have written it; a delegate records no pane root either |
| the seat the file's `grant` names for `up`, where the row above does not admit it | run it: the grant gate that admits the owner's `team up` admits the record write, and the write is audited as the grant's; a verified grant that names another seat or pane, or leaves `up` out of its scope, refuses it. The grant is the fallback for a caller the row refused: a run the row admitted is neither refused nor audited by it, and a file with no `grant` section grants nothing. `--session` is refused in the grant's words — the owner's flag; a granted run records no pane root |
| anyone else | nothing: `team register: only the owner or a seat of this team registers a running seat; this call is <caller>` |
| any caller, with `--request` / `--approval` | file the owner card for one re-attach, and run it once the owner seat answered: the owner's signed answer to the exact words is the authority (see "Re-attaching a seat whose record lost its pane") |

A pane root — the process identity a launch records — is the launch's own write. The owner's run
may record one: it adopts a pane, and it completes a launch's record that predates the identity. A
seat's run, a delegate's and a granted seat's may repeat the identity the record already holds and
the live pane still matches — a run in the seat's own unchanged pane, the pane a `team restart`
wrote — and they may do everything else this command does; they may not make a root. A first
record, a record short of its identity, and a replaced process are each `register.launch-only`, in
every mode and under `--dry-run` too: dev mode folds the caller gate, never this one.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| the seat's record was written | `<seat>: registered — pane <pane>; nothing was launched` | 0 |
| the seat was already recorded on that pane | `<seat>: already registered — pane <pane>; the record was refreshed from the file, nothing relaunched` | 0 |
| the seat was already recorded, and the team registry's roster does not list it | `<seat>: already registered — pane <pane>; the team registry's roster did not list it, and was written` | 0 |
| the seat was already recorded and the roster does not list it, under `--dry-run` | `<seat>: already registered — pane <pane>; the team registry's roster would be written` | 0 |
| the refresh left the seat where its native route cannot address it — no record, or no recorded conversation for a CLI whose runtime needs one | any `already registered — pane <pane>` line above, ending `; pull-only: <reason>`; the seat stands, and only pull reaches it | 0 |
| `--pane` named the pane as the seat and wrote the record | `<seat>: registered — pane <pane>; the pane was named <seat>, nothing was launched` — `herdr did not take the name, nothing was launched` when the rename did not land; the record is written either way | 0 |
| `--dry-run` succeeded | `<seat>: would register — pane <pane>; nothing would be launched`; with `--pane`, `the pane would be named <seat> and recorded` stands before `, nothing would be launched` | 0 |
| the run was refused | `team register: <reason>` | 1 |
| the invocation or the team file can't be read | `team register: <problem>`, with the usage for the invocation | 2 |

`--json` prints one `team.register` document instead: `project`, `session`, the seat name as
`seat`, the pane as `pane`, the working lines the run printed as `notes`, and the closing line as
`action_summary`; `dry_run` is `false` and `status` says what the run did — `ready` (the record
was written) or `already` (the pane already held it ready) — and `pull_only` carries the reason
when the refresh left no agent record binding the seat. On `--dry-run` the document carries
`dry_run: true`, `status: "dry-run"`, `action_summary: "dry run: nothing was run"`, and a `plan`
with one step — `{ "step": "register", "seat": <seat>, "detail": <the line the real run would
print>, "prefix": "+" }`. A refusal under `--json` prints the `team.error` document on stdout —
its `id` is the contract row for that refusal (`register.caller`, `register.no-seat`,
`register.cli`, …) — and nothing on stderr.

## Refusals

| Message | Exit |
| --- | --- |
| `team register: unknown option <option>` / `team register: a seat name is required` / `team register: unexpected "<word>"` (with the usage) | 2 |
| `team register: line <n>: <message>` / `team register: <message>` — the team file can't be read or parsed, or the folder is not inside a git repository | 2 |
| `team register: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane` | 1 |
| `team register: --session is the owner's, from a terminal outside herdr; this call is <caller>` | 1 |
| `team register: --session is the owner's; the granted seat cannot use it` | 1 |
| `team register: only the owner or a seat of this team registers a running seat; this call is <caller>` | 1 |
| ``team register: only the owner or the approved delegate runs `up`; this call is <caller>`` — the file's `delegates` section decided, and refused | 1 |
| `team register: only the seat the grant names runs this: this call is <caller>` / ``team register: the grant does not list `up` `` / `team register: a grant needs a verified approval: <why>` — the file's `grant` decided, and refused | 1 |
| `team register: the file has no seat "<name>"` | 1 |
| `team register: <name> is stopped in this file; a lead clears \`stopped\` and starts the team` | 1 |
| `team register: session can't be "default", herdr's own session` | 1 |
| `team register: herdr doesn't answer` | 1 |
| `team register: session "<session>" is not running; run team up first` | 1 |
| `team register: session "<session>" was launched from <file>; a seat is registered into its own team's session` | 1 |
| `team register: no agent named <name> is running in session "<session>"; nothing was registered` | 1 |
| `team register: session "<session>" has <n> agents named <name>; registering one would guess` | 1 |
| ``team register: <name> is already recorded on pane <pane>, not on <pane>; a lead stops the team and starts it again (`team down`, then `team up`); the seat's own team registers it`` | 1 |
| `team register: <name>: pane <pane> holds no process in front of its shell; nothing was registered` | 1 |
| `team register: <name>: pane <pane> holds no \`<cli>\` process; nothing was registered` | 1 |
| `team register: <name>: pane <pane> holds a process other than the one its record's launch started; the record was not refreshed` — the refresh has no proven continuity to rebind the record's handle on | 1 |
| `team register: <name>: pane <pane> is not a process identity this record's launch wrote; only the owner records a pane root, from a terminal outside herdr` — a caller other than the owner would record a pane root: a first record, a record short of its identity, or a replaced process (the owner's run says `register.replaced` on the already path instead) | 1 |
| `team register: <name>: the id its record holds (<id>) is <seat>'s handle; the record was not refreshed` — another seat's live agent record already carries it | 1 |
| `team register: <name>: its pane is not the seat at its prompt (<reading>); nothing was registered` | 1 |
| `team register: pane <pane> is named <other agent> in session "<session>"; --pane names a pane herdr never named, nothing was registered` — `--pane` named a pane herdr already names as another agent | 1 |
| `team register: pane <pane> is <other seat>'s in session "<session>"; nothing was registered` — the pane this run would record is one another seat's record already holds | 1 |
| `team register: no pane <pane> in session "<session>"; nothing was registered` — `--pane` named a pane this run can read no process for | 1 |
| `team register: --request and --approval ask the owner to re-attach a seat whose record lost its pane; <why>; nothing was asked` — the owner-seat form named a seat with no record, or a pane its record already holds | 1 |
| `team register: <why>` — `--approval` was refused: no owner-seat answer yet, denied, expired, already used (`single-use`), or approved for other `team-register-reattach` arguments (the pane, its process or a bound word changed) | 1 |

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
```

```fixture
agents: [claude-beacon]
```

The implementer's seat is up — herdr lists it, its pane holds a CLI at its prompt — and this
project's state records nothing for it, so no `team` command may address it. `register` writes the
record, and the pane is not entered:

```console
$ team register claude-beacon --dry-run ; echo "exit $?"
claude-beacon: would register — pane w1:p1; nothing would be launched
exit 0
$ team register claude-beacon ; echo "exit $?"
claude-beacon: registered — pane w1:p1; nothing was launched
exit 0
```

The record names the pane herdr showed, so a second run has nothing to launch; it writes the
registry record again from the file — the repair a drifted signing calls for:

```console
$ team register claude-beacon ; echo "exit $?"
claude-beacon: already registered — pane w1:p1; the record was refreshed from the file, nothing relaunched
exit 0
```

The seat is now `team send`'s and `team down`'s to address. A seat of this team refreshes its
session's seats — its own included — where the live pane still holds the identity the record's
launch wrote; a seat records no pane root of its own, and a caller outside the team registers
nothing:

```console
$ team register claude-keeper ; echo "exit $?"
team register: no agent named claude-keeper is running in session "beacon"; nothing was registered
exit 1
```

```console caller=agent
$ team register claude-keeper ; echo "exit $?"
team register: only the owner or a seat of this team registers a running seat; this call is unplaced (it is run by an agent (claude) outside herdr)
exit 1
```

A name the file does not declare is refused before herdr is asked anything:

```console
$ team register scratch ; echo "exit $?"
team register: the file has no seat "scratch"
exit 1
```
