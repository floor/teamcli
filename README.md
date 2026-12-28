# TeamCLI 1.0

TeamCLI runs a team of AI coding agents on your machine: each seat is a CLI (Claude Code, Codex,
Gemini's `agy`, Grok, Mistral's `vibe`) with a role, and TeamCLI starts their turns, passes their
messages, watches their quota and moves them to another lab when one runs out.

The 1.0 beta targets the npm `next` tag. **Installing `team@next` globally replaces
the 0.5 package and its command.** The beta provides `team` and the alias `team1`.
To keep using 0.5 during evaluation, run the beta directly from source without
linking it globally. See [Moving from 0.5](https://teamcli.io/docs/migrating/).

## A first answer in five minutes

Install [Bun](https://bun.sh) 1.4.5 or later on macOS or Linux. For this example,
sign in to Claude Code and check that `claude` works in your terminal.

Once the beta is published, install it with `npm i -g team@next`. To try the
source version first, run these commands in a new shell. The function exists
only in this shell.

```sh
git clone --branch next --single-branch https://github.com/floor/teamcli.git
cd teamcli
bun install --frozen-lockfile
bun run build:console
TEAM_BETA_ROOT="$PWD"
team1() { bun "$TEAM_BETA_ROOT/src/main.ts" "$@"; }
```

In a project directory, run the following commands. Use `team1` in place of
`team` if you chose the source version.

```sh
team init demo
team up @demo
team send lead "Say hello." --wait
```

Without `--wait`, follow the turn with `team log lead -f` and read the reply
with `team inbox`. The [migration guide](https://teamcli.io/docs/migrating/)
covers moving an existing team. The conversion script `scripts/import-0.5.ts`
is in the source checkout.

From an existing 0.5 seat's project you can send to a local 1.0 team with
`team1 send lead@demo "Hello" --wait`. The 0.5 CLI identifies the seat with
`team drops --json`. Its name appears with `(0.5)` in the recipient's inbox.
A 0.5 seat cannot receive answers to 1.0 tasks, so `--task` is refused before
delivery. Run `team doctor` to check the machine, CLIs and recipes.

## Next steps

- `team add builder --role builder --lab claude` adds a seat; `team status` shows them all.
- `team remove <seat>` keeps a worktree with local changes. To remove the lead, use
  `team remove lead@demo --successor builder`. The successor must be another existing seat
  on the same team. Only a lead removal accepts `--successor`.
- `recipes.yaml` in `~/.team/<entity>/` names the labs: a CLI, a model and an account. Before a seat
  uses a new lab, `team doctor --recipes` proves it with two short turns.
- `team config explain` shows every policy, its value and the file it comes from.
- `team daemon install` starts the daemon at login, so teams come back after a reboot. Without it,
  they come back at the first `team` command.
- Outside programs, such as n8n, get the events by webhook and run commands with a token:
  `team client add`.

`team help` lists the commands; `team <command> --help` shows each one's options. A command
from 0.5 prints its new form.

## Hand off the entity coordinator

Before removing a coordinator, choose an existing seat in the same entity and check its
address with `team status @demo`. Change the top-level `coordinator` in
`~/.team/<entity>/entity.yaml` to the new address, for example `coordinator: builder@demo`.
Update each machine that serves the entity. A lead transfer alone leaves this setting unchanged.

With caller checks on, verify that `team client list` succeeds from the new seat and is
refused from the former coordinator. Check that `alarm.to` includes `coordinator` and confirm
the next alarm about a different seat reaches the new address. If either check fails, restore
the old address before removing anyone. Once verified, remove the old seat, naming a
successor if it also leads its team.

## Gemini lead commands

For an agy lead whose role permits `team`, opt in to the commands it needs in
`roles/lead/role.yaml`. Inside a turn, `team` is the daemon's launcher for this installation.

```yaml
extra:
  agy: ["command(team send)", "command(team reply)", "command(team status)", "command(team inbox)"]
```

TeamCLI passes these literal command prefixes through agy's session settings on new and
resumed turns. Omit a prefix to withhold its approval. This grants no general shell approval
and leaves the user's settings file unchanged. Check the role with `team role check lead --cli agy`.

## Moving a turn seat to another worktree

Some clients keep the first command directory of a conversation even after
the CLI starts elsewhere. TeamCLI checks the CLI name, launch folder and
resolved path before resuming a turn. A changed or missing record starts
a new conversation with the current role brief and queued messages. The
first turn after upgrading from a version without these records also starts
fresh. Existing logs and worktrees remain available. Give each seat the
expected revision, its task and any unfinished steps in its next message.
Changing branches inside one folder does not reset a conversation.

For an agy reviewer with `write: []` and Git in its `run` list, opt into
the following two commands in `roles/reviewer/role.yaml`.

```yaml
extra:
  agy:
    - "command(git rev-parse --verify HEAD --)"
    - "command(git --no-pager diff --no-ext-diff --no-textconv --no-color HEAD~1 HEAD --)"
```

Check the role with `team role check reviewer --cli agy` in the project.
Verify HEAD against the requested SHA. Read a file using its absolute
worktree path and pass that path after the diff command's final `--`.
A file outside the active repository makes Git fail. Stop the review if
the revision or directory differs from the assignment.

## Start the local console

Run `team console` and open <http://127.0.0.1:4401>. The installed package
includes the built assets. Use `--port` to choose another port. Remote teams
and vault browsing are off by default. To include other teams, set
`CONSOLE_REMOTE_TEAMS` to a comma-separated list. Set `CONSOLE_REMOTE_STREAMS=1`
to follow remote activity live. Set `CONSOLE_VAULTS_ROOT` only if you intend
to expose a directory of Markdown files to the local viewer.

## Read teams from the CLI

Use `team` (or the `team1` alias) to query local and remote teams. The local
entity file maps each team to its machine. For a remote machine, set `ssh` to
the configured host and `team` to the absolute path of its 1.0 launcher.

```yaml
machines:
  laptop: { hostname: my-laptop }
  server: { ssh: build-server, team: /usr/local/bin/team }
teams:
  demo: laptop
  docs: server
```

- `team status --all --json` returns the local teams. For each remote team,
  use a separate `team status @docs --json` call. TeamCLI handles forwarding.
  Show a failed remote read separately so other teams remain visible.
- Each JSON status row includes the team's configured `project`, or `null`
  when unassigned. Teams can share a project across machines. Project names
  can contain internal dots, as in `web.app`. Group by this field and use
  machine and team together for identity. Seat folders can be worktrees.
- Set the project’s orchestrator team explicitly in the project file on
  each participating machine. For example, put `orchestrator: core` in
  `~/.team/acme/projects/app.yaml`. The JSON field `projectOrchestrator`
  then names that team on every seat in the project. Without the setting
  it is `null`, even if a team shares the project name. Mark the matching
  team only when present. Its address and permissions stay the same.
- Each status row names its `machine`, configured `recipe`, launch `cli` and
  `modelLab`. The legacy `lab` field still names the recipe. A null model lab
  means the model is unknown or ambiguous. Never infer reviewer independence
  from recipe names.
- `team log lead@demo -f --json` streams local work as newline-delimited JSON.
  For remote work use `team log lead@docs --json` for a bounded snapshot.
  `team events -f --json` streams local events, one object per line.
- Local `events -f`, `log -f`, `send --wait`, and `lock --wait` use push
  subscriptions (over the daemon `/stream` endpoint) and an interruptible
  blocking kernel lock by default, and the daemon schedules turn silence,
  quota resets, retention pruning, config directory changes, hub presence,
  terminal checks, and webhook retries via mutation events and per-item
  deadlines with no minute-wide idle scans. When TalkyAI advertises
  `capabilities.connection_bound_presence` on `/v0/health`, TeamCLI holds one
  dedicated Unix `/v0/presence/stream` per working `turns` seat (never binding
  terminal seats joined by their own hooks) with zero periodic renewals while
  bound, falling back automatically to 60 s working-seat renewals when absent.
  Set `TEAM_POLL_FALLBACK=1` to opt into all previous polling loops (local
  follow/wait, 100 ms runner tail, 60 s daemon minute scan, and legacy
  presence). Set `TEAM_RUNNER_POLL=1` to restore only the 100 ms runner polling
  loop, `TEAM_DAEMON_TICK=1` to restore the minute scan and legacy presence, or
  `TEAM_LEGACY_PRESENCE=1` to force legacy working-presence renewals without
  re-enabling the minute scan. Accepted `send` mutations are never retried
  automatically.
- Interactive terminal seats (currently Claude Code only) append owned,
  silent, bounded status hooks (`working`, `idle`, `needs_attention`, `done`)
  to each seat's generated launch settings file alongside TalkyAI's hooks,
  without changing user or shared CLI settings or disabling owner safeguards.
  Hooks authenticate to `TEAM_SOCKET` (`POST /hook`) with the active launch's
  `TEAM_TURN` mark and local pane process lineage, strip all prompt/tool
  payloads, ignore subagent/remote/client/stale reports, and cannot launch a
  daemon or send commands. Non-interactive `turns` seats on all five supported
  adapters (`claude`, `codex`, `agy`, `grok`, `vibe`) emit payload-free
  runner lifecycle state hooks (`turn.state`: `working`, `needs_attention`,
  `done`, `exited`) directly from actual process spawn, JSONL stream events,
  and kernel exit notifications with zero polling timers and without enabling
  user hooks or modifying owners' CLI settings. `done` on JSONL completion
  never transitions a seat to `idle` before kernel exit, and bound TalkyAI
  presence holds without duplicate renewals. Kimi (`moonshot`), DeepSeek
  (`deepseek`), and GLM (`zhipu`) recipes run through the `claude` adapter
  via Anthropic-compatible endpoints and inherit full `claude` lifecycle
  coverage. `vibe` prints a single JSON document at exit (`whole: true`), so
  mid-turn `needs_attention` is unsupported there (falling back to process
  liveness, `3x turn.silent`, and kernel exit). Cursor (`cursor-agent`) has
  no TeamCLI 1.0 adapter and is reported as unsupported.
  Private tmux exit notifications watch the pane root PID via kernel events
  without screen scraping. Once launch hooks, kernel exit watching, and
  TalkyAI join are proven, 60 s and pending 5 s terminal probes stop while
  unverified/degraded launches retain probes automatically. For rollback, set
  `TEAM_TERMINAL_PROBE=1` (or `TEAM_DAEMON_TICK=1` / `TEAM_POLL_FALLBACK=1`)
  or switch back to the prior pinned release (the additive `terminal_hooks`
  table is safe under format 1 rollback).
- `team inbox lead@docs --peek --all --json` reads recent messages without
  marking them done. Use `team@docs` for the owner's messages. Omit `--all`
  for waiting messages only. Without `--peek`, listing the owner's inbox
  marks returned messages as read, even with `--all`.
- `team send lead@docs --file -` reads the message from standard input.
  Run it in the sending team's project or worktree. Linked TalkyAI hubs
  route remote messages. An “on the way” response confirms routing only.
  Check for a reply before retrying an uncertain delivery.
- A local person can use `team send lead@docs --owner-inbox --file -`.
  The seat sees Owner and can answer with final text alone. The message keeps its reserved
  return address and requests an answer. The label grants no permissions.
  Each side must list the other machine and its teams in the entity map.
  A return route for linked hubs needs no SSH entry. Read replies with
  `team inbox team@<sending-team> --peek --all --json`.
