# team swap

The entity's model rule says which labs may run on which seats (Policies rule 10). A seat whose
team file declares a vendor the rule forbids is out of rule, and a swap is its way back: the seat
takes the model fields of a donor seat of the entity that already runs an allowed model, and keeps
its own name, role, nickname, place and account. The recipe is copied from a seat, never invented;
a public team draws no recipe from a private one, and a donor from the same team — and, within
that, the same CLI — comes first.

The queue is the project's, beside the hold and the pause. A queued swap never interrupts a
working seat: it runs at the seat's boundary — quiet, no turn, no dialog, no lease and no work drop
— or, once the wait has passed, at the next pause between two turns. A broken seat, and a swap the
owner forced, runs at once. `team swap` shows the queue; `--rule` lists every breach of the rule
in the entity's teams with the donor each recipe came from; `queue` puts a swap in the queue;
`now` is the owner's force, which runs the sweep at once; `--run` carries out every queued swap
that is due now; `cancel` takes a swap out of the queue. `team status` prints each queued swap as
a `note:` line, and `team next` refuses a claim for the seat a swap waits on.

A swap whose launch does not complete (a trust or sign-in dialog, a launch line that did not run, a
run that fails after the new declaration was written) leaves the seat as it was: its declaration
and its generated settings file go back, the pane the launch left is closed with no key sent where the stop guard lets it (at its trust dialog, or
back at an empty shell; else it is left open and said, and a workspace reused for the launch is
never closed), and
the old CLI is started again. The refusal names the dialog, the folder and the step that gets past
it, and says whether the old CLI runs again. TeamCLI never answers the dialog. A queued swap stays
in the queue marked `halted`, so no pass repeats it, until `team swap now <seat>` runs it again or
`team swap cancel <seat>` drops it.

## Synopsis

    team swap <seat> <preset> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--file <path>] [--json]
    team swap <seat>@<team> <preset> --machine <machine> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--json]
    team swap [--file <path>] [--json]
    team swap --rule [--file <path>] [--json]
    team swap queue <seat> [--to <target>] [--file <path>] [--json]
    team swap now <seat> [--file <path>] [--json]
    team swap --run [--file <path>] [--json]
    team swap cancel <seat> [--file <path>] [--json]

`team swap <seat> <preset>` installs a recipe at once and starts the seat fresh. The `<preset>` is
a launcher TeamCLI ships, a preset launcher file in the team's `.agents/launchers/`, or another
seat of the team whose fields are copied. A shipped launcher gives its own CLI, vendor and default
model: `grok-build` Grok 4.7, `codex` GPT Sol 6.1, `muse` Muse Wonder 1.0,
`antigravity` Gemini Neon 4 at high effort, and `claude-code` the seat's own Claude model on its vendor (another vendor names `--model` and
`--version`). `--model`, `--version`, `--vendor` and `--effort` override that default and apply to
a shipped launcher only. The seat keeps its name, role, label and access; a Grok seat with no
folder of its own gets the team's seat folder (`worktrees/{project}/{team}/{seat}`), and the
restart the swap runs launches the seat through the launcher. Example:
`team swap builder-2 grok-build`, or `team swap reviewer-1 claude-code --vendor deepseek --model "DeepSeek Flash" --version 4.0`.

On the same CLI, a direct preset swap keeps the seat's launch wrapper and updates its model
and effort flags in place. A CLI change copies a recipe from an existing seat in the same entity
on the receiving machine, matching CLI, vendor, model and version. The current team is preferred;
public and private teams keep their existing recipe boundary. Both the dry run and the result
name the copied seat (`<seat>@<team>`); JSON includes `donor`. Relative wrapper paths retain their
source location when copied across folders. A custom launcher's effective
wrapper is materialized for this seat, leaving its shared definition unchanged; one from another
folder is resolved there, rather than borrowing its name in the target team.
A recipe requiring an adapter that cannot be carried is refused.

Without a matching recipe, the swap refuses before stopping or writing anything. For a shipped
launcher, `--plain-launch` explicitly selects its plain recipe and permits replacing an existing
wrapper; a same-CLI Codex seat retains its approval and sandbox flags. The same choice works
locally and with `--machine`; no remote config edit is needed.

A `<target>` is `<cli>:<model>`, and the recipe is copied from a seat of the entity that already
runs it. A name in the seat's own CLI profile's vendor table — `<vendor>:<model>` — moves the seat
between vendors of that same CLI with no donor and no launcher script: the generated line keeps the
seat's own wrapper prefix and the assignments that are not a vendor's, and takes the vendor's env
words, the CLI's binary and its model flag. The key is named, never written: the line carries
`ANTHROPIC_AUTH_TOKEN={secret:<item>}`, and each launch fills that word with the system's secret
store's own lookup of the item, which the pane's shell runs when the seat starts. A line an earlier
swap wrote with its own lookup launches as it is. The move is refused when this machine's
credential store does not hold the vendor's item — naming the item and the one-time command that
adds it, never a secret — or when the store cannot be read. Where the profile's own presence
check does not run (its program is not on the machine), the system's secret store for the team's
entity answers instead: the entry is read once in memory and dropped, never shown, and a missing
one is refused naming the store rather than a command.

## What it reads and writes

Reads the team file in the current folder, the entity policy source under
`<home>/.config/team/entities.yaml`, the team records of the entity in the registry, and the state
beside the team file. Writes one `swaps` record at the top level of the state:

    {
      "format": 1,
      "swaps": {
        "claude-keeper": {
          "from": {
            "cli": "claude-code",
            "vendor": "anthropic",
            "model": "Claude Opus",
            "version": "5.5",
            "display": "Claude Opus 5.5"
          },
          "to": {
            "cli": "claude-code",
            "vendor": "deepseek",
            "model": "DeepSeek Flash",
            "version": "4.0",
            "display": "DeepSeek Flash 4.0",
            "launch": "claude --model deepseek-flash"
          },
          "reason": "model-rule",
          "queuedAt": "2026-10-04T09:00:00.000Z",
          "deadline": "2026-10-04T09:30:00.000Z",
          "waitFor": "the seat's boundary (quiet, no turn, no dialog, no lease, no work drop)",
          "rule": "*=!anthropic"
        }
      },
      "sessions": {}
    }

`from` and `to` are the file's words at queue time; `to` also carries the launch line and the
optional model fields a recipe brought. The wait is the resolved `swap-wait-seconds` policy, in
seconds — 1800 when no level sets one — and `deadline` is `queuedAt` plus that wait. A forced swap
carries `forced: { "by": ..., "at": ... }`; a swap the owner started from nothing carries
`"reason": "owner"`. A hand-edited record that is not the record this command writes is dropped
when the state is read, so it is never printed by any reader.

A run — `--run`, or the sweep `now` starts — writes the recipe into the seat's own declaration,
ends the recorded session with reason `swap`, stops the old pane and launches the seat in a fresh
workspace from the new declaration. The conversation resumes when the CLI stays the same and keeps
sessions and a session id is recorded; otherwise the new conversation reads the handover already
written at the path the record names — nothing is typed into the old conversation to ask for one.
Once the pane is ready the run reads the model back: the profile's own reading first, then the
launch wrapper's `· API Usage Billing` id, read only on the model line under the CLI's welcome
header — a pane with no header, or with more than one, names no current model. A screen that
shows neither is reported as `read-back: unread`, and unread never claims a match. The record is
removed once the pane is ready, the file's declaration was written and the read-back agrees or is
unread; a declaration write that failed or a different model is reported as a failed swap, and the
record stands for the next pass. `now` writes `forced` before it runs the record: when the run
cannot start — herdr cannot be read, a busy turn, a refused stop — the exit code reports the run's
own failure and the forced record stays in the queue for the watch or a later `--run`; the refusal
is not a rollback.

## Who may run it

| Caller | May |
| --- | --- |
| the owner, from a terminal outside herdr (or a general-grant holder) | everything, including `now`, `--run`, preset swaps on any seat, and `--file` |
| the entity coordinator (placed entity main orchestrator), on any team of the entity | preset swaps, `now`, `queue`, `--run`, `cancel`, and the views (including sub-team orchestrators and operators when entity lifecycle policy allows) |
| the team's orchestrator or operator seat, on the pane the state records for it | preset swaps (including its own operator seat), `now` (except its own orchestrator), `queue`, `--run`, `cancel`, and the views |
| any other seat of the team, on the pane the state records for it | the view and `--rule` |
| any other caller, or a seat whose pane the state does not record | nothing: the view says `team swap: this team is not yours to read`; queue, `--run` and cancel name the placement |
| a run with no terminal | `now` alone refuses it: `team swap: only the owner, the entity coordinator, or the team's lead runs this, from a terminal outside herdr or its own seat` |

## Flags

| Flag | Meaning |
| --- | --- |
| `--model <model>`, `--version <version>`, `--vendor <vendor>`, `--effort <effort>` | with `<seat> <preset>` naming a shipped launcher: the model the seat runs, over the launcher's default |
| `--dry-run` | with `<seat> <preset>`: plan the swap and write nothing |
| `--rule` | list every breach of the entity's model rule, with the donor each recipe came from |
| `--to <target>` | with `queue`: take the recipe from a seat running `<cli>:<model>`, instead of the rule's own proposal; `<vendor>:<model>` instead moves the seat between vendors of its own CLI through the profile's vendor table, with no donor and no launcher script |
| `<seat>` | the seat to queue, force or cancel; required by `queue`, `now` and `cancel` |
| `--run` | carry out every queued swap that is due now; `--json` prints one result per seat |
| `--file <path>` | the team file to read; the owner's alone |
| `--json` | emit a `team.swap` v1 JSON document (`schema/swap.schema.json`) on `stdout` |
| `--help`, `-h` | the usage, and exit 0 |

## Refusals

| Message | Exit |
| --- | --- |
| `team swap: <how the invocation is malformed>` (with the usage) | 2 |
| `team swap: <why the team file did not load>` | 2 |
| `team swap: team config is invalid, so a swap cannot write the new declaration or launch from it` | 2 |
| `team swap: this team is not yours to read` | 1 |
| `team swap: the owner, the entity coordinator, or the team's lead forces a swap; this call is <caller>` | 1 |
| `team swap: only the owner, the entity coordinator, or the team's lead runs this, from a terminal outside herdr or its own seat` | 1 |
| `team swap: the owner, the entity coordinator, the orchestrator or the operator queues, runs or cancels a swap; this call is <caller>` | 1 |
| `team swap: no pane is recorded for seat <name> in this session: a lead stops that seat and runs \`team up\`` | 1 |
| `team swap: the state records pane <recorded> for seat <name> in this session, not the pane this call is on: a lead stops the team and starts it again (\`team down\`, then \`team up\`; \`team down --abandon\` first where that stop leaves the seat)` | 1 |
| `team swap: no seat "<name>" is declared in <project>` | 1 |
| `team swap: <seat> waits on no swap` | 1 |
| `team swap: <why the entity's model rule cannot be read, or that none is declared>` | 1 |
| `team swap: <seat> declares a model the rule allows; there is nothing to swap to` | 1 |
| `team swap: no seat of the entity this team may copy from runs <cli>:<model>` | 1 |
| `team swap: <vendor> offers no model "<model>"; it offers <ids>` | 1 |
| `team swap: this machine holds no "<item>" item for the vendor "<vendor>"; add it once with the command below, which asks the store for the secret itself, so nothing is typed here and nothing is read from stdin: <command>` | 1 |
| `team swap: this machine's secret store holds no "<item>" entry for the vendor "<vendor>"; add it to the system's secret store once, then queue the swap again; nothing is typed here and no secret is read from stdin` | 1 |
| `team swap: this machine's credential store could not be read while looking for "<item>"; whether it holds the item is not knowable, so the swap is refused rather than guessing` | 1 |
| `team swap: its launch line is not one this version rewrites for another vendor; refused rather than guessing` | 1 |
| `team swap: the model "<model>" runs under the lab "<vendor>", which the entity model rule in force does not allow on this seat` | 1 |
| `team swap: <why no recipe is available for this seat>` | 1 |
| `team swap: herdr cannot be read, so the forced swap cannot run now` | 1 |
| `team swap: herdr cannot be read, so no swap can be run now` | 1 |
| `team swap: <seat>: <why the run was refused>` | 1 |
| `team swap: <seat>: read-back: mismatch — the file declares <expected>, the screen shows <shown>; the swap failed` | 1 |
| `team swap: the state cannot be written: <why>` | 1 |

## Exit codes

- `0` — the queue or the rule listing was shown; a swap was queued, forced or cancelled; or a run
  carried out what was due, whether or not one was due.
- `1` — it was refused: the caller may not do this, the rule or the wait cannot be read, no recipe
  is available, no such seat, no swap waits, herdr cannot be read so a run cannot start, a due
  swap failed or read back a different model, or the state can't be read or written.
- `2` — the invocation can't be read, or the team file can't.

## Example

```fixture
approved: false
herdr: running
agents: all
watch: none
```

```yaml file=.agents/team.yaml
format: 1
project: beacon
entity: lab
operator: claude-keeper

trust:
  - ~/.config/team/lobbies/lab
  - ~/Code/beacon

workspace:
  mode: shared
seats:
  - role: project coordinator
    name: claude-keeper
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: implementer
    name: worker
    cli: claude-code
    vendor: deepseek
    model: DeepSeek Flash
    version: "4.0"
    launch: claude --model deepseek-flash
```

The owner sets the entity rule that refuses this lab, and the listing names the breach and the
donor its recipe comes from:

```console
$ team policy set entity model-rule '*=!anthropic' ; echo "exit $?"
policy: set model-rule=*=!anthropic at entity (lab)
exit 0
$ team swap --rule ; echo "exit $?"
rule: *=!anthropic (entity lab)
beacon/claude-keeper: role project coordinator, vendor anthropic -> claude-code DeepSeek Flash 4.0 from beacon/worker
exit 0
```

A queue request waits for the boundary, the default thirty minutes at most:

```console
$ team swap ; echo "exit $?"
swap: beacon (entity lab)
nothing queued
exit 0
$ team swap queue claude-keeper ; echo "exit $?"
swap queued: claude-keeper: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0 (the entity model rule), queued 2026-10-04T09:00:00.000Z, waits for the seat's boundary (quiet, no turn, no dialog, no lease, no work drop), runs by 2026-10-04T09:30:00.000Z
exit 0
$ team swap ; echo "exit $?"
swap: beacon (entity lab)
claude-keeper: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0 (the entity model rule), queued 2026-10-04T09:00:00.000Z, waits for the seat's boundary (quiet, no turn, no dialog, no lease, no work drop), runs by 2026-10-04T09:30:00.000Z
exit 0
```

The orchestrator's seat queues on the pane the state records for it. A seat whose model the rule
already allows is not swapped:

```console caller=claude-keeper
$ team swap queue claude-keeper ; echo "exit $?"
swap queued: claude-keeper: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0 (the entity model rule), queued 2026-10-04T09:00:00.000Z, waits for the seat's boundary (quiet, no turn, no dialog, no lease, no work drop), runs by 2026-10-04T09:30:00.000Z
exit 0
$ team swap now worker ; echo "exit $?"
team swap: worker declares a model the rule allows; there is nothing to swap to
exit 1
```

The owner forces the swap while the seat is mid-turn: the force stands and the swap stays queued,
because a working seat is never interrupted. A cancel takes it out of the queue:

```console screens="claude-keeper=working"
$ team swap now claude-keeper ; echo "exit $?"
swap forced: claude-keeper: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0 (the entity model rule), queued 2026-10-04T09:00:00.000Z, forced by owner at 2026-10-04T09:00:00.000Z
claude-keeper: stays queued (claude-keeper is working; left as it is; the queue stands)
exit 0
$ team swap cancel claude-keeper ; echo "exit $?"
swap cancelled: claude-keeper
exit 0
```

At its boundary the seat is swapped: the old pane is stopped, the file takes the recipe, the seat
launches from it, and the new screen is read back:

```console
$ team swap queue claude-keeper ; echo "exit $?"
swap queued: claude-keeper: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.0 (the entity model rule), queued 2026-10-04T09:00:00.000Z, waits for the seat's boundary (quiet, no turn, no dialog, no lease, no work drop), runs by 2026-10-04T09:30:00.000Z
exit 0
$ team swap --run ; echo "exit $?"
claude-keeper: input box: empty
claude-keeper: turn: not working (free)
claude-keeper: context: relaunch runs "claude --model deepseek-flash" in its own pane once the CLI exits (a new workspace if the pane does not return to its shell) without passing the old transcript
claude-keeper: stopped
claude-keeper: ready
claude-keeper: its screen doesn't show a model this version knows; not checked
swapped: claude-keeper in w3:p1 (read-back unread)
exit 0
$ team swap ; echo "exit $?"
swap: beacon (entity lab)
nothing queued
exit 0
```

A seat the rule allows has nothing to swap to, nothing waits once the queue is empty, and a run
with nothing due is no work:

```console
$ team swap queue worker ; echo "exit $?"
team swap: worker declares a model the rule allows; there is nothing to swap to
exit 1
$ team swap cancel worker ; echo "exit $?"
team swap: worker waits on no swap
exit 1
$ team swap --run ; echo "exit $?"
exit 0
```
