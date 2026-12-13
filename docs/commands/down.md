# team down

Stops the team: ends the CLI of every running seat the live file names, closes its workspace, and
stops the herdr session — unless something was left in it: an agent still running at the end keeps
the session up, and the last line says it is not stopped and counts what is left in it. A pane herdr names with something the file does not carry is closed when
the state records that pane and that workspace for one seat, and left running when no seat record
accounts for it: the name is not what decides. A pane with no name is closed on that same record.
When the record also holds the process `up` launched, the pane is closed only while that process
is still in the pane. Any other such pane is left as it is and named. A seat is only stopped when it
is free or sits at a fully read non-working CLI dialog; a working seat, real draft or unreadable
screen is left running and named. Nothing is typed: the
seat's own CLI process, proven against its record, gets `SIGTERM`, then at most one `SIGKILL` once
its profile's exit time has passed. The pane is read again right before the signal, and a seat that
is no longer free then is left running. A box holding exactly the CLI's exit text is TeamCLI's own
leftover and no obstacle. A seat the file marks `human: true` is left running with no exit line
typed into it, even with `--abandon`: nothing is typed into it; left running. A seat whose profile
says herdr cannot report it (`herdr_status: unreliable`) is free when the profile's own screen
reads idle, whatever herdr's status says, and it is stopped by the same signal.
Fully read folder-trust and other supported CLI dialogs are stopped without selecting or
answering anything. Codex's complete Agent Command Center home is also stoppable: it has no
composer, and its session list can show other seats. Its task counts describe that shared list.
No Enter, Escape or other key is sent there; only the recorded CLI process is signalled. A fresh
working screen, draft, foreign conversation or changed process still refuses the stop.
A watch the state records by pid alone — one started outside a pane of the team — is stopped only
when the live process proves it is that watch: its command line runs this install's own `team` CLI
entry as this session's `team watch`, and its start instant is the one the watch recorded. A pid
alone is never signalled; an unprovable one
is left alone, said, and its record is kept. A watch recorded in a pane is not signalled here, its
pane being how it is verified, and a record that belongs to the session's own host process is never
signalled. A seat whose launch
started a managed Codex endpoint is stopped through the endpoint's recorded process, with the same
proof `team remove` uses, before its state record goes; a seat that started none is not mentioned.
A stop that cannot prove its process — or one that names no reason at all — signals nothing: the
seat keeps its whole record, endpoint claim and presence binding included, and the run holds so a
later cleanup can still account for the process.
A seat whose CLI's inbox entry lives in that CLI's user-level store — one entry named for the
seat, as `up` registered it — has exactly that entry removed as the seat's record goes, and
nothing else in the store is touched; a removal that cannot be made is said and the teardown
still proceeds.
The event bus `team up` started is closed with the team: the workspace its record names is shut
after the seats and before the session, and its state record is cleared when that close succeeds. A bus the
owner runs in a terminal of their own is not in the state and is left running.
`--dry-run` prints the plan and runs nothing.

## Synopsis

    team down [--dry-run] [--wait] [--abandon] [--session <name>] [--file <path>] [--json]
    team down --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--wait] [--json]
    team down --request [--dry-run] [--wait] [--json]
    team down --approval <request-id> [--dry-run] [--wait] [--abandon] [--json]

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `--dry-run` | — | print the plan, and the refusals the real run would stop on; a run that reaches its plan runs nothing |
| `--wait` | — | give a working seat up to 120 seconds to come free; one that never does is left running, as without it |
| `--abandon` | — | the owner's: close the workspace of a seat that can't be asked, typing nothing into it; a seat this run asks and cannot stop is closed in the same run |
| `--session` | `<name>` | the herdr session to stop, instead of `team.session`; the owner's alone — a delegate is refused it by the gate |
| `--file` | `<path>` | deprecated: a legacy team file to read instead of the team's registry record; the owner's alone — a delegate is refused it by the gate |
| `--client` | `<grant-file>` | the client form: an owner-signed down grant for one team, see [A client's down grant](#a-clients-down-grant) |
| `--key` | `<client-key>` | the client's private key file, which proves the client holds the key the grant names; required with `--client`, refused without it |
| `--team` | `<team>` | with `--client`, the team the grant is for, so the run can be made from outside its folder |
| `--json` | — | one `team.down` document instead of the working lines; a refusal is the `team.error` document on stdout, with stderr empty |
| `--help`, `-h` | — | the usage, and exit 0 |

## Who may run it

| Caller | May |
| --- | --- |
| the owner | run it, from a terminal outside herdr; `--abandon`, `--session` and `--file` are the owner's own |
| a run with no terminal | nothing, including `--dry-run`, unless it carries `--request`, a signed `--approval`, or an always rule for `team-down`: ``team down: only the owner or a `leads` seat runs this, from a terminal outside herdr or its own pane`` |
| the owner seat | `--request` records the stop and the owner answers on the owner page; `--approval` runs that answer once. The owner types nothing in a terminal |
| the orchestrator's seat — and any seat the record marks a lead: the map's `leads` | stop the other seats; never the orchestrator's or the operator's own seat |
| the approved delegate, when the file's `delegates` section names it | stop the whole team, the orchestrator's and the operator's seats included; never `--abandon`, `--session` or `--file` |
| a client with no terminal that holds an owner-signed down grant for this team | stop the whole team the grant names, with `--client`; never `--abandon`, `--session` or `--file` |

## A client's down grant

A client with no terminal that the owner signed a down grant for (`team grant --client <id> --team
<team> --down`, or `--up --down` for one record that carries both; see
[team grant](grant.md#an-up-or-down-grant)) stops that one team with:

    team down --client ~/.config/team/grants/cg_<24 hex>.json --key ~/.config/team-client/<id>/client.key

Run it in the team's folder, or from anywhere with `--team <team>`. `--file`, `--session` and
`--abandon` are the owner's and are refused with `--client`; the run is bound to the folder the
owner signed. A folder of another team is refused; so is a team of the same name at another folder.
Before any step the run verifies, and refuses with the reason and the owner's next step when any
check fails:

1. the grant file is the owner-signed record in the grants folder, byte for byte, and its ops
   include `down` (a send grant is refused here, and so is an up-only grant, with the request that
   would add `down`);
2. it is not expired and not revoked;
3. the key file proves identity: the key is the one the grant names;
4. the team, its registry id and its real folder are the ones the grant binds, and the team's entity
   is still compatible with the grant's.

**A changed team file does not block `down`.** The up grant binds the fingerprints of the team file
the owner approved, so a new seat needs a new signature before the client can launch it. A stop is
different: the team has to be stoppable after its file changed, so `down` never compares
fingerprints. It also stays allowed when the folder's team file no longer loads, as long as the run
is made in the signed folder or names the team; the run's own file read then says what is wrong.
The identity checks above are never relaxed.

Then it runs as the owner's own stop of the whole team, with no terminal: it never prompts, and
closes the same seats the owner's `team down` would, the orchestrator's and the operator's seats
included. It reaches no other session, file, team or command, and it cannot abandon a seat.
`--dry-run` verifies the grant and prints the plan, and writes nothing. A team that is already
stopped answers `nothing to stop`, as for the owner.

A real run writes one line to the team's own log (`.agents/team.log`) once the grant verified:

    client-down-authorized: grant <cg_id> client <client-id> team <project> root <root> request <rid>

A refusal after the client's key proved identity writes `client-down-refused: grant <cg_id>:
<reason>`. A refusal before it (a wrong key, an unreadable grant) writes nothing, so a stranger
cannot fill the log. A run re-reads the grant under its lock before the first step, so a revocation
in the middle of a run ends it before anything is closed.

The `down.detached` refusal of a run with no terminal is unchanged for every caller that does not
present a grant; `--client` is the only way a caller with no terminal passes it. The grant is for
one team: a client that launched several teams needs a grant for each of them today.


A bundle grant that carries `down` (`--bundle operator`, see
[Client grant bundles](../concepts/client-grant-bundles.md)) runs the same `team down --client`:
the folder, registry id and project name are checked, the team file is not, and the audit line is
`client-down-authorized`. An `observer` bundle does not carry `down` and is refused.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| the seats it could stop were stopped | `<seat>: stopped` per seat; `session <session>: stopped and cleared` | 0 |
| a seat was left running — working, holding a draft, at an unsupported dialog, on an unreadable screen | its `  skip` line, then `team <project>: not stopped, it stays running. Still up: <seats>.` and how to stop them. The team stays `running` | 0 |
| there was nothing to stop | `session <session> is not running: nothing to stop` | 0 |
| `--dry-run` | the plan; `dry run: nothing was run` | the refusal's own exit, else 0 |
| the down grant, or the client run it admits, does not verify (`down.client-refused`) | `team down: <reason and the owner's next step>`; nothing ran | 1 |
| the run was refused, or a step was held | `team down: <reason>` for a refusal; a held step ends on its own line instead, `<seat>: left out: <reason>` | 1 |
| the invocation, the team file or herdr can't be read | `team down: <problem>` and the usage | 2 |

`--json` prints one `team.down` document instead: `project`, `session`, the seat names the file
declares as `seats`, the working lines as collapsed `notes`, and the closing line as
`action_summary`; `dry_run` is `false` and `status` is `stopped`, or `partial` with the seats still up as `still_running` when the run left any. A session that is not running is
`status` `idle`, and every line it printed is a note. With `--dry-run` it prints the plan as
`plan` — the warning first when there is one, then one step per plan line, `prefix` `+`, `!` or
`skip` — with `dry_run` `true` and `status` `dry-run`. A refusal under `--json` prints the
`team.error` document on stdout — its `id` is the contract row for that refusal (`down.caller`,
`down.grant-scope`, …) — and nothing on stderr; a step that was held is the error document too,
`down.held`.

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
+ kill -TERM '<claude-keeper CLI pid>'
    (nothing is typed: its verified CLI process gets SIGTERM, then at most one SIGKILL after 30 s)
  wait until claude-keeper's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w1
+ kill -TERM '<claude-beacon CLI pid>'
    (nothing is typed: its verified CLI process gets SIGTERM, then at most one SIGKILL after 30 s)
  wait until claude-beacon's pane is back at its shell (30 s at most); on a time-out it is left as it is
+ herdr --session beacon workspace close w2
+ herdr session stop beacon
    (stopped, then cleared: the session this run stopped, so a later `up` starts from the beginning)
dry run: nothing was run
exit 0
```

Rationale, behaviour, refusals and known limits: [docs/internal/down.md](../internal/down.md).
