# Team configuration

Since 0.5.5 a team's configuration lives in the registry, one record per team at
`~/.config/team/team-config/<team id>.json`, keyed by the team ID. [`team init`](commands/init.md)
creates it, every command reads it, and [`team config`](commands/config.md) edits it. The
project holds no team file: there is nothing to commit and nothing to keep in sync, and a fresh
clone of the project carries no team. The record is per machine, like the rest of the registry.

`team` reads one team record per team: the one the registry holds for the project the command
runs in, found from the repository's main checkout, so a run inside a linked worktree reads the
same record. The record holds the team's YAML, read by the library's own parser — maps, lists,
one-line `{ }` and `[ ]`, plain and quoted values, comments; anchors, aliases, merge keys, tags,
block scalars, a second document and duplicate keys are refused, with the line number. The JSON
Schema ships at `schema/team.schema.json`, and every write is validated against it and the rules
behind it before it is stored. The format is walked below, by example; after it, this page
documents the sections one by one: `tasks`, `seats`, `delivery_order`, `messaging.store`,
`webhook`, `sender_name`, `desktop_control`, `grant`, `delegates`, tempo, and `budgets` with the
format.

## Editing with team config

`team config get <path>` prints one value, `team config set <path> <value>` writes one,
`team config unset <path>` removes one, and `team config edit` opens the whole record as YAML in
`$VISUAL` (else `$EDITOR`) and stores it when the editor exits 0 and the text validates. A path is
dotted keys; under a list, a segment names the item by its `name` or by its index:

```sh
team config get seats.lead.model
team config set seats.lead.model Opus
team config set watch.unread_after 15m
team config set tasks.policy.dispatch manual
team config unset seats.lead.label
team config edit                  # the whole record, as YAML
```

Writes are the owner's, from a terminal outside herdr; `get` is any caller's. A write that does
not validate is refused whole, and nothing is stored. The other editor commands
(`team add`, `team remove`, `team rename`, `team tempo`, `team grant`, `team delegate`) edit the
same record. `team config get <path> --json` prints the value as JSON. The record itself is a JSON
document in the registry holding the YAML text, its digest and its canonical record; read and write
it through `team config`, never by hand.

## Migrating from team.yaml

Up to 0.5.3 the team lived in `.agents/team.yaml` in each clone. From 0.5.5 that file is legacy:
only [`team migrate`](commands/migrate.md) and [`team import`](commands/import.md) read it. In
each project, from a terminal outside herdr:

```sh
team migrate --dry-run   # what it would import and move; writes nothing
team migrate             # imports the file, verifies it, moves it to the Trash
```

`team migrate` imports the file into the registry, reads it back and compares canonical records,
and only then moves the file to the system Trash, or renames it to `.agents/team.yaml.migrated`
when no Trash can be reached. It never deletes it. `--keep-file` imports and leaves the file in
place, unread. The approval stays in force: it is signed over the canonical record, not the file's
text. A project that skips the step is imported by the owner's first `team up`, which says so.
When a leftover file says something the registry does not, `team check` and `team status` name
`team import` as the repair. The `file` source (`team-config.source: file`) and `--file` are
deprecated and kept for tests and snapshots. See [UPGRADE-0.5.5.md](../UPGRADE-0.5.5.md).

## The record's format

A documented subset of YAML, read by the library's own parser: maps, lists, one-line `{ }` and
`[ ]`, plain and quoted values, comments. Anchors, aliases, tags, block scalars, several documents
in one record and duplicate keys are refused, with the line number. The record starts with `format: 1`.
The package ships the JSON Schema at `schema/team.schema.json`, and every `team config` write is validated against it. `team config edit` shows the record as below.
By example:

```yaml
format: 1                     # the only format this version reads
project: hello
coordinator: coordinator      # the seat that dispatches work
operator: coordinator         # the seat the watch reports to

identity:
  signature:
    commits:
      position: trailer       # last-line | trailer | anywhere
      exempt: [merge]         # merge commits need no signature

rules:                        # lines added to every seat's rules at launch. Rules delivered as a launch
                              # option (claude-code, grok) close with "These are standing rules, not a task.";
                              # rules typed as a first message (codex, cursor, antigravity) close with
                              # "These are standing rules, not a task: reply ready and wait for your brief."
  - Run the tests your change touches, not the whole suite.

workspace:
  mode: shared                # shared | worktree: the default for every seat

seats:
  - role: coordinator
    name: coordinator
    cli: cursor               # the launch profile
    vendor: meridian          # the model's maker
    model: Meridian           # the model's name, without its version
    version: "1"              # the release alone, quoted
    launch: cursor-agent      # the model is chosen inside Cursor; no approval flags: the profile adds them

  - role: implementer
    name: implementer
    cli: codex
    vendor: openai
    account: openai-hello     # the seat's account, when one lab has two; absent, its lab
    model: GPT Sol
    version: "6"
    display: GPT-6 Sol        # the lab's spelling, for the signature
    launch: codex -m gpt-6-sol -c model_reasoning_effort=high
    parked: true              # running, and not reported while idle

  - role: implementer
    name: implementer-deepseek
    cli: claude-code          # DeepSeek's model, run by Claude Code
    vendor: deepseek
    model: DeepSeek Flash
    version: "V4.1"
    display: DeepSeek V4.1 Flash
    launch: team-deepseek     # a launcher on the PATH, holding the account's key and endpoint
    model_from: launcher      # optional: says outright the launcher picks the model; doctor notes
                              # it and says what checks the model — here nothing can, Claude Code's
                              # screen never names DeepSeek's
    count: 2                  # implementer-deepseek and implementer-deepseek-2

  - role: reviewer
    name: reviewer
    cli: antigravity
    vendor: google
    model: Gemini
    version: "3"
    launch: agy
    stopped: true             # kept in the record; `up` doesn't start it

budgets:                      # the owner's: reserve or floor per account, marks, freshness
  accounts:
    openai-hello:             # the account implementer spends
      kind: subscription
      reserve: 10%            # refuse a launch on a figure inside it
      sources: [status_line]  # the figure comes off Codex's status line
```

- `session` names the herdr session and defaults to the team name. `--session` overrides it.
  An admitted cold start moves a historical default once the old session is inactive and the new
  name is unused. A session with unread mail or a grant scoped to its old name keeps that name.
  Explicit custom names are preserved.
- `in_project` names this team's home project, by the project's display name (one path
  segment, 128 characters at most), while `project:` keeps meaning the team's own name;
  `project_lead: true` beside it marks the team that leads its home project — one team per project,
  and `team check` refuses a second. The project's record then carries the lead: the agent of the
  seat this record's `leads: true` marks as the team's lead, re-resolved on every launch, so a
  mark that moves in the record moves the record with it. Joining a project also moves the
  default session, as the `session` bullet above states.
- `also_in: [project-y, project-z]` lists additional projects this team serves, using the same
  short display names as `in_project`. It requires `in_project`, cannot repeat the home or a
  served project, and defaults to an empty list. Only the home supplies settings, policies and
  rules; `project_lead: true` leads the home alone. Both membership fields are non-owner sections
  and change no approval fingerprint.
  Served reach is recorded only by an owner launch or registration in force, for existing
  projects of the same entity. A seat, delegate or dev-mode run preserves the previously
  recorded list; declaring an unknown or foreign served project creates no project or reach.
- `entity` names the entity this team belongs to (one path segment, 128 characters at most): the
  level above its project that a setting, the lobby's `<entity>` folder and a lead pair's reach
  are read from, and the name that makes two teams one entity's when both records carry it.
- `lobby` names the folder every seat except a lead starts in: the record's own `lobby:` wins over
  the lobby the registry recorded for the session and over the defaults, and setting it records
  that lobby for the session. The `workspace.mode` bullet below states the whole resolution order.
- `coordinator` and `operator` name seats: the coordinator dispatches work, the operator receives
  the watch's reports. `leads: true` on a seat is the same lead, spelled on the seat
  the way `coordinator:` names it.
- `lead` names the seat that leads when no seat carries `leads: true`, by a seat name in this
  file — the team level of the default lead's chain. It is a default, never a power:
  the mark still decides the lead whenever the file has one, and the seat `lead` names is the
  same resolved lead everything else already reads. A file that marks no seat takes its lead
  from the narrowest level that declares one: its own `lead:`, then the home project's
  `lead_seat:`, the entity's `lead:` in `entities.yaml`, and the universe's default — which
  this build reads from a top-level `lead:` in `~/.config/team/settings.yaml` until the
  universe's own reader lands. A word that names no declared seat is refused, at the level that
  named it; a file and a chain that both name none keeps the refusal it always had. `assistant: true` marks a seat as its entity's assistant — the
  one seat `team send` admits to its entity's lead coordinator, by its place in the chain and
  never by a role's name. At most one seat of a record carries the mark, and never a seat with
  `count`; the entity's assistant is the first mark found walking its teams in chain order — the
  entity's own team first, then its other teams by team id, rosters in the order the record writes
  them — so an entity whose records mark none has no assistant.
- `identity.signature` is the rule `check` enforces: a template, where it must stand, and which
  commits are exempt. Commit signatures read `Agent: {display} · {effort} · {role}`, pull request bodies
  `**Agent:** {display} · {effort} · {role}`. Effort comes from the seat's record and is omitted,
  along with its separator, when unset. Existing templates gain effort before the role; an
  explicit `{effort}` places it in the template. `team signature <seat>` prints the same lines
  as the rules, plus a documented vendor co-author trailer when one is known (see
  [team signature](commands/signature.md)). Without `display`, the signature reads "model version"; with it,
  the lab's own spelling. `identity.since` skips an older history, `identity.humans` lists commit
  authors who don't sign, and `identity.forbidden` adds to the defaults — `^Claude-Session:` lines
  and session links are always refused.
- `seats[*].cli` picks the launch profile; `claude-code`, `codex`, `cursor`, `antigravity` and `grok` are available, and `team
  doctor` says what the others still need. `vendor`, `model` and `version` spell one seat's model.
  `account` names the budget account the seat spends when one lab has two; without it, the seat
  spends its `vendor`, and changing either is an edit only the owner makes.
- `launch` is the plain command, without approval flags: the profile adds them. It runs in the
  folder the seat starts in — the team's lobby, or the project folder for a lead — and `team` never
  rewrites it: `team doctor` checks its first word there — one fully quoted literal with its quotes
  removed, the way a shell would run it — and any relative argument. `up` and `add` leave a seat
  out, saying the same words, when the first word is missing there, or when the first word is a shell
  (`sh`, `bash`, `zsh`, by name or by path) whose first argument is the script, not an option, and that
  relative script path resolves from the project root and not from that folder (an option-bearing
  line such as `zsh -x ../x` is a note); every other relative argument, and a line that quotes or
  substitutes text, is reported as not checked, never refused.
  `count: 2` makes the
  numbered names; `parked` keeps a seat out of idle reports, `stopped` keeps it out of `up`.
- `workspace.mode` is `shared` (every seat in the project) or `worktree` (each task in its own
  checkout, with `path`, `base` and `setup`). Every seat except a lead starts in the team's lobby —
  the record's `lobby:` if it sets one, else the lobby the registry recorded for the session, else
  `<home>/.config/team/lobbies/<entity>` if it names `entity:`, else the machine-global
  `~/.config/team/lobby`. `trust` lists that lobby's entry — `~/…` under the home, absolute
  otherwise — along with the project root. `up` and `add` refuse a seat
  whose own folder is a protected checkout, and a legacy `trust` (project-relative patterns, or
  none) cannot launch until it is rewritten as those absolute paths.

### Naming seats

The herdr session carries the project, so a seat's name is its role: `coordinator`, `implementer`,
`reviewer`. When a role is used twice, the model is added: `implementer-deepseek`. `up` and `add`
title the workspace with the seat's written `label` when the record has one. A seat with no written
label is titled `<name> · <role>`. Seats expanded from `count` each get a distinct title: a written
label is kept on the first instance and later instances append `-<n>` (the same suffix as the name),
and a seat with no written label already has a distinct name (`implementer-deepseek`,
`implementer-deepseek-2`). The model is not the title. `display` (itself defaulting to the model
and version, `Claude Opus 5.5`), and ` · ` plus `effort` when the seat sets one (`Grok 4.7 · high`),
is the pane's second line, set after launch. Left out, the stored `label` stays the model and
version in lowercase.
`team doctor` warns, and does not refuse the record, when a name or a stored label repeats the
project or the session.

The Claude Code profile is tested with CLI 2.1.288 to 2.1.302 (`claude`).

The Codex profile is tested with CLI 0.157.0 to 0.167.0. Its status line is read for a weekly figure
(`weekly N% left`) when the pane is wide enough to show the number; a cut line is not a figure.
Every launch also pins the profile's feature set, appended last as `-c features.<pair>` words, so
every seat presents the same settings to the one background server they share.
It adds `-a never -s danger-full-access`
for unattended execution, plus `--no-daemon --no-alt-screen` for the captured pane mode,
and `-c notice.hide_rate_limit_model_nudge=true` on the TUI's line alone, never on its managed
app-server's start words: a best effort to keep Codex's "Approaching rate limits" model chooser
away, not measured against a managed app-server. A line that sets the key itself, in any `-c` or
`--config` spelling or inside a `notice={...}` table, keeps its own value. The app-server never
gets the key: a `notice` table loses that field and keeps its others. When the chooser still shows,
the watch does not answer it: the seat's lead is told once, with `2. Keep current model` as the
recommended answer, even when the file turns `provider-error` or `out-of-tokens` off. `team check`
gives the lead the same answer as the repair.
It checks login with `codex login status`. Rules go as a first message
only at an empty idle prompt; delivery is recorded after Codex starts working with the input
empty again. Nothing writes a lab's config or an `AGENTS.md`. `/exit` is sent only to a free
seat. Update and workspace-trust screens are reported and closed without input; the owner
handles them before relaunching. Other unrecognised layouts stay unknown.

The Antigravity profile is tested with CLI 1.2.16 to 1.4.2 (`agy`). It adds `--dangerously-skip-permissions`
for unattended execution, and checks authentication with `agy models`. Rules go as a first message
only at an empty idle prompt; delivery is recorded after the CLI starts working with the composer
empty again. Nothing writes a lab's config or an `AGENTS.md`. `/exit` is sent only to a free
seat. Workspace-trust screens are reported and closed without input; the owner trusts the folder
before relaunching. Other unrecognised layouts stay unknown.

The Jules profile is tested with CLI 0.1.42 to 0.1.42 (`jules`). Its ready screen is the session
table, whose input line reads ` > Search sessions or type / to use`; its task box asks
`What do you want Jules to work on?`. The TUI has no standing session, so rules are prepended to
every brief. A send does not use those screens: the profile declares the CLI's own session call
(`jules new`), and a send to a jules seat runs it with the whole body — rules, sender header and
message — as ONE argument, in the seat's own folder, with no shell string and no pane touched.
When that folder is a checkout whose `origin` names a repository, the call names it too
(`--repo <owner>/<repo>`); otherwise the CLI chooses from its working folder. The CLI's
`Session created:` line with its id is the delivery proof, the id is recorded on the send's
delivery record, and no read receipt follows. A session's result lands locally only when the
operator pulls it: `team worktree pull <task> --remote-session <id>` runs the profile's own
`jules remote pull --session <id> --apply` in the named worktree and publishes nothing — no
commit, no branch, no pull request. One `ctrl+c` at the table quits,
and the profile sends no other exit key; it never sends the table's `ctrl+d` delete, and the rules
every jules seat receives carry `Never delete a Jules session.` herdr reports a jules pane as no
agent, and its status unknown, so the profile says `herdr_status: unreliable`: readiness is read
from the screen, a pane herdr has not listed is named by its own process, and `down`, `restart`
and `remove` treat the idle table as free where they would otherwise wait on a word herdr cannot
give. Status, check and the watch read the seat's state from the same screen: its idle table is
idle, a running turn is working, and only a screen the profile cannot read is unknown.

The Grok profile is tested with CLI 1.0.50 to 1.0.52 (`grok`). It adds `--trust
--permission-mode auto` and three `--allow` rules naming the commands an unattended seat runs,
and checks login with `grok models`. Rules ride the launch line as `--rules`. Each launch also
starts the seat inside a sandbox profile TeamCLI writes first: `--sandbox team-seat-<project>-<seat>`,
kept in the user-level `sandbox.toml` under Grok's own home. The profile grants read-write on the
seat's worktree, its start folder, and only these paths of its own: under the git common dir,
`objects/`, `refs/`, `logs/` and `worktrees/<that worktree>`; under `.agents`,
`send-drops/<session>/<seat>`, `messages/<seat>` and `seat-state/<session>/<seat>/`.
The session's seat-state folder is not granted. The hook writes `state.json` inside the seat's
folder, and its temporary file is renamed there. A seat launched before this layout keeps writing
`seat-state/<session>/<seat>.json` until it restarts. Readers take the newer of that file and
`state.json`; nothing is moved or deleted. The flat path is dropped in the next minor, once every
seat has restarted on the new hook. A file kept from before the session keying is still claimed
into the seat's folder when neither of those two is present. `packed-refs` is never granted.
A fetch or `git pack-refs` that must rewrite packed refs is refused at `packed-refs.lock` (EPERM)
and fails loudly; commits and loose-ref fetches work. The common dir's config and hooks remain
outside the grants. Before the profile is written, the launch creates the seat's drop folder,
`messages/<seat>` and `seat-state/<session>/<seat>/`. It also creates a missing `objects/`, `refs/`
or `logs/` as a directory, because commit and fetch write there. A path is named only when it
exists as a directory. Any surviving grant of another type refuses the launch; the repair is to
fix that path and launch the seat again.
The launcher writes `hooks/<session>/<seat>.json` before the pane starts; that file is not granted,
so the seat cannot rewrite the commands its CLI runs. It grants nothing under `~/.config/team`,
not the `.agents` folder, and not the common dir's `hooks/`, `config` or `info/`. A Grok seat
still starts in its lobby. That lobby is under `~/.config/team` and is shared, so the start folder
is not a sandbox grant when it lies there; the seat is not moved to another folder. A start folder
that is the shared project root is refused: that grant would cover `.agents` and the checkout's
git directory, and the repair is to give the seat its own worktree or clone. The launch also
removes a leftover `[profiles.team-seat-<project>]` table when it writes the per-seat profile.
A profile that cannot be written refuses the seat. If Grok reports that it could not
apply the sandbox, TeamCLI stops that launch before sending any input.

On Linux, the launch also prepares and grants `.agents/seat-locks/<session>/`. A local
`team send` or `team reply` takes the recipient's lock by creating a temporary token
beside the lock and linking it into place. The grant covers that session's lock files,
including its run lock. Other sessions and the parent lock folder stay outside the grant.

The profile extends Grok's `workspace` preset and adds absolute `deny` entries for
existing SSH and GPG paths, other CLI homes, cloud and package-manager credentials,
age and SOPS material, owner-only TeamCLI records, peers' rules and mail, and
peers' state and hook settings under `.agents`. Credential entries include Git's XDG store
and the XDG files used by container tools, Helm, rclone, and uv. TeamCLI
resolves path aliases without opening credential files. It leaves absent paths
alone and keeps owner entries, including globs, when refreshing its own entries.
When a generated deny would also hide a required path, the launch skips the
entry and names the alias and its target.
On Linux Grok needs bubblewrap for read denial. In a scratch-home probe, a path
listed in both `deny` and `read_write` refused reads, writes, and renames. A deny
on a parent would also cover its required children.

The seat keeps its own rules, inbox, receipts, and message folder. TeamCLI's
shared registries, runtime sockets, and `~/.config/team-key/messages.json` remain
available for configuration, routing, and signed receipts. The approval key
`~/.config/team-key/key.json` remains readable because approval verification
currently opens the private key. Public-key verification is a separate migration.
Grok's shared sign-in and session files in its resolved home also remain readable
so that login, token refresh, and resume work. Operations that directly open a
peer's mail or a denied credential file are blocked inside the sandbox.


The Cursor profile is tested with CLI 2026.10.01 to 2026.10.22 (`cursor-agent`). The 2026.10.22
captures are its ready, unsent and working screens; its dialog shapes are those captured at
2026.10.16.

Launching a Cursor seat, like launching cursor-agent by hand, creates Cursor's own project record
under ~/.cursor/projects for that folder; team writes no trust (.workspace-trusted) and no Cursor
config.

A seat's model is read off its screen through the profile's `status_model` rules. Each rule declares
what it can name: `yields`, the closed list of exact model names its templates spell, and
`version_like`, the version shapes it can spell those names with — a regular expression anchored at
both ends, refused as the profile loads otherwise. A declaration is what `team doctor` checks a launch
against, and a test over the captured screens keeps it honest: every declared name and version shape
is read back through the real reader. A profile without the two keys loads as it always has and names
no model, so `team doctor` says the seat's model can't be checked and keeps its warning — the safe
direction. `overrides.yaml` adds dialog and quota patterns only, so it cannot change how a model is
read.

`budgets` is the owner's: marks (percent used), how long a figure stays fresh, and each
account's reserve or floor. An account's `shared` key is informational; `team` does not act
on it. A seat spends its own `account:` when the record names one, its `vendor`
when it doesn't, so one lab's two accounts are two buckets; a pattern names the account it
measures, not the seat's. A `check` command is resolved to a file and hashed in the record
this machine keeps. A change to that file leaves that account's check unapproved: it is
not run, and the account reads unknown. The rest of the record still runs. `watch.quota_marks` is still read, with a warning, until you move it to
`budgets.marks`. A figure first seen on one seat does not count until it changes or a
second seat shows the same number. It goes stale from the moment it last changed, and
the last readings are kept in the team's state file. `team status` prints
them, one row per account and window, when there is an account or a stored reading.

`examples/checks/codex-quota` is a check for an openai account. It ships with the package: with a
global install it is at `$(npm root -g)/team/examples/checks/codex-quota`, and it is
[examples/checks/codex-quota](https://github.com/floor/teamcli/blob/main/examples/checks/codex-quota)
in the repository. It is a Bun script — the check needs Bun on `PATH`, whatever runs `team` — and
it uses only built-in file modules, so there is no package to install beside it. Copy it onto
`PATH` and name that command:

```yaml
openai:
  kind: subscription
  reserve: 10%
  sources: [check, status_line]
  check: codex-quota
```

`team` runs a check with an empty environment plus `PATH` and `HOME`, so a
`CODEX_HOME` set in the owner's shell never reaches the script. It reads
`~/.codex/sessions`. When Codex's home is somewhere else, install a two-line
wrapper and name the wrapper as the check:

```sh
#!/bin/sh
CODEX_HOME=/path/to/codex exec /path/to/codex-quota
```

The wrapper sets `CODEX_HOME` and execs this script. The script takes rollouts
newest first. The first that has a `token_count` primary window is the one used, and
at most ten files are opened. A new session that has not recorded a figure yet
does not hide the last one. The line's `at` is that event's own time, so an
older figure stays dated. It prints the primary window, and a second line when
that event's secondary window is a different length, such as
`session 21% used resets 3h at 1791091200` and
`weekly 39% used resets 114h4m at 1791091200`. The same length is not printed
twice. A secondary figure that cannot be written is left off. When the primary
figure cannot be written, nothing is printed. Five hours (`300` minutes) is
`session`, a day (`1440`) is `daily`, and a week (`10080`) is `weekly`. Any other
length, a figure over 100%, or no such rollout prints nothing, so the account
reads unknown. The record names the command the check runs. Bun has to be on
`PATH` when the check runs.

More fields exist — `tools`, `trust`, `machine`, `limits`, `watch`, `visibility` and
`releases` — and the comments `team init` writes name them; validation refuses what it cannot
check, and this build acts on what [the commands](commands/README.md) read.

## The entity's projects root: `{root}`

Each entity has one projects root per machine: the folder its repositories sit directly under.
On one machine that may be `~/Code/acme`; on a server where the entity has an account of its own,
`/home/acme/repos`. Each machine names it outright; it is never derived from the home. A
repository's folder under the root need not carry its remote's name: `{root}/v4` is whatever folder
is there. A team file names it with one word, `{root}`, in place of the full path, so the same
file reads on every machine:

```yaml
entity: acme
rules:
  - "Never switch, reset or commit in {root}/site itself; work only in your worktree."
  - Docs for this team live in {root}/docs/projects/site/.
seats:
  - role: implementer
    name: builder
    launch: zsh {root}/docs/tools/as-acme.sh codex -m gpt-6.1-sol
    brief: "{root}/docs/briefs/builder.md"
```

The root itself is the machine's, never the team file's: it is the entity's `root:` in the
owner's entities file, set and read with [`team config`](commands/config.md):

```sh
team config set acme.root ~/Code/acme    # on this machine
team config get acme.root
team config unset acme.root
```

- The word is filled when the file is read, in every value it writes — a launch line, a rule, a
  seat's folder, a brief, a trust path — and never in a key. It reads as the absolute folder, so
  `~/Code/acme` fills `{root}/docs` as the home's full path. `${root}`, the shell's own variable,
  is left alone, and a `{secret:<entry>}` word on the same launch line is filled as before.
- A value that starts with the word is quoted (`"{root}/site"`): unquoted, YAML reads the brace as
  a map, and the reader says so.
- A folder of an entity holds only letters, digits and `/ . _ - @ +` after a leading `~/`: a
  launch line carries it as it is, so a space, a quote, `$`, a backtick, a backslash, any other
  `~` (a pattern word to some shells' globbing) or any of `;|&<>()*?[]{}` is refused when the
  folder is set. It is an absolute path or `~/…`, never the filesystem's root, the home
  itself, a folder above the home, or a path with a `..` segment.
- The entities file is not signed, so a folder is bound to the owner's charter where there is one:
  the word is filled with the folder's real path (every link resolved), and that path must exist
  and lie inside one of the charter's roots, or the file is refused. On a machine with no charter
  the folder is filled as the entities file writes it, and `team doctor` warns that it is bound to
  no signature.
- A seat's `cwd` and `workspace.path` take an absolute path when it comes from the word and lies
  inside the entity's folders (`cwd: "{root}/site"`, `path: "{worktrees}/site/{task}"`); an
  absolute path the file writes itself is still refused.
- `team down` and `team status` read a team whose folder this machine no longer names, leaving
  the word as written and leaving out any `trust` entry that writes it, so a running team can
  still be shown and stopped; every command that launches refuses it.
- A file that writes `{root}` on a machine where its entity names no root, or that names no
  `entity:`, is refused when it is read — by `up`, `doctor`, `check` and every other command — on
  the first line that writes it, with the command that sets one. A launch never runs a literal
  `{root}`. A file that does not write the word reads exactly as before.
- The entity's and the home project's rules (`<entity>.rules`, `project.<id>.rules`) read the word
  the same way, and a rule whose word this machine cannot fill refuses the team as the file's own
  word would, even when the team file writes none; a launch refuses the seat on the same rules
  it would compose, the registry's home project included.
- In a launch line or a setup step, a line that holds a command substitution, a here-document or
  `eval` is never rewritten by `team migrate --root` or an editor: its paths are listed and left.
- Setting the root of an entity, or moving it, changes what its `{root}` teams read at their next
  read: a running seat keeps the line it was launched with until it is launched again. An
  approval is bound to the paths as they were filled in when it was signed, so moving a root needs
  fresh approvals for the teams that write the word.
- An editor that writes a value back — `team swap`, `team add`, `team rename`,
  `team launchers migrate` — writes it with the words: a line it adds or changes that holds a full
  path inside the entity's folders is written as `{root}/…` or `{worktrees}/…` again, so a seat
  swapped on one machine keeps a file that reads on every other. A line the editor did not touch,
  and a value the owner sets with `team config`, is kept as written. In a shell line (a launch
  line, a setup step) a path is written as the word only where that keeps what the line runs:
  `~/…` inside quotes and `$HOME/…` inside single quotes are text to the shell, not the home, and
  stay as written.
- [`team doctor`](commands/doctor.md) warns about every value that writes a full path inside the
  entity's folders on this machine, and [`team migrate --root`](commands/migrate.md) rewrites those
  paths as `{root}/…` and `{worktrees}/…`: `--dry-run` first lists each line it would change.

### What the root check protects, and what it does not

The checks bind the words to what the owner signed: a folder is filled only with a real path that
holds no shell character, and, on a machine with a charter, only inside a charter root that still
resolves to what was signed. A link put in place of a signed root, a link inside a root that leads
out of it, and an edit of the entities file to a folder outside the charter are each refused when
the team is read, and the charter is verified on every read. What they do not do is hold a folder
still between that read and the moment a seat's shell runs its line: a process of the same account
can rename a checked folder and put a link in its place in between. An account can always change
its own folders; these checks keep the team's words and the owner's signature in step, and are no
boundary between processes of one account. A machine with no charter binds the folders to nothing,
and `team doctor` says so.

### The worktrees folder: `{worktrees}`

An entity's worktrees sit in one folder per machine too: `<root>/worktrees` unless the entity's
entry names another. On a laptop that is `~/Code/acme/worktrees`, inside the root; on a server it
may sit beside the root, `/home/acme/worktrees` next to `/home/acme/repos`. A team file names it
`{worktrees}`, with the same rules as `{root}`: filled in every value, quoted at the start of a
value, refused on a machine whose entity names neither a worktrees folder nor a root it sits
under.

```sh
team config set acme.worktrees ~/worktrees    # beside the root, on this machine
team config unset acme.worktrees              # back to <root>/worktrees
```

A full path inside the worktrees folder is written as `{worktrees}/…` by the rewrite and the
editors, even where the folder sits inside the root. [`team setup`](commands/setup.md) signs the
charter over each entity's root, and over its worktrees folder when that folder lies outside the
root.

### The vault under the root

The `vault-root` policy, the folder seats keep notes and memory under, takes `{root}/…` and
`{worktrees}/…` as well as an absolute or `~/` path, and reads the entity's folders on the machine
that reads it. Where the entity names no such folder the policy names no vault there, seats get no
vault rule, and `team doctor` says why.

## `tasks`

Names the team's one task source. It is an owner section: only the owner writes it. Omitted, it
reads as `null` and `team issues` refuses rather than inventing a path.

```yaml
tasks:
  source: file
  path: .agents/tasks.yaml
```

or, for a tracker behind the owner's broker:

```yaml
tasks:
  source: linear
  linear:
    project: 01234567-89ab-cdef-0123-456789abcdef
    keychainService: team.linear.acme
  policy:
    omit: [description]
    transform:
      id: bare
```

- `source` is `file` or `linear`. A file source is the list the owner committed; a broker source
  is a tracker the owner's broker reads — the credential stays with the broker (`team broker`),
  and `team next` asks it over `.agents/broker.sock`. `team issues` lists a file source only.
- `path` is required for `source: file` and refused for `source: linear`. It is relative to the
  checkout and must stay inside it. An absolute path, a `~` path, or a `..` that leaves the
  checkout is refused: `tasks.path must stay inside the checkout`. The linear block is refused the
  other way: `tasks.linear is for source: linear`.
- `linear` is required for `source: linear`, with exactly `project` and `keychainService`. A
  missing half is `tasks.linear.project is required` or `tasks.linear.keychainService is
  required`.
- `policy` is for `source: linear` — for `source: file` it is refused with `tasks.policy is for a
  broker source; source: file has no broker`. It says which record fields cross the broker's
  boundary: `allow` names the set, `omit` removes from the default, the two are not used together
  (`tasks.policy: allow and omit are not used together`), and `id` and `title` are the record
  itself — `allow` must name both, `omit` must name neither. A name that is not a task field is
  `tasks.policy.allow lists "foo", not a task field` (likewise `omit`). With no `policy` the nine
  typed fields cross and `description` does not. `transform` has one defined value, `id: bare`:
  an id that arrives as its source URL crosses as its last `/`-separated segment. Anything else is
  `tasks.policy.transform: only id: bare is defined in this build`.
- `pull` is optional: `self` or `any`. Omitted, `team next` treats it as `self` and the parsed
  section does not gain the key. Any other value is `tasks.pull must be self or any`.
- `fallback` is optional: `file` or `id`. It orders records that have no priority. Omitted, those
  records keep file order. It does not reorder a record that has a priority. Any other value is
  `tasks.fallback must be file or id`.
- `cadence` is optional: a duration with its unit written, in `s`, `m` or `h`, such as `120s` or
  `10m`. Omitted, the parsed section does not gain the key, and no default is supplied.
  `cadence` is the pace `team next --wait` re-reads the source at. It governs nothing else: not
  the watch, not the lease. Zero is not a pause: a value that measures to zero, such as `0s` or
  `0.0m`, is `tasks.cadence must be greater than zero`. Any other value, including a quoted one,
  is `tasks.cadence needs a value with its unit (s, m, h), such as 120s or 10m`.
- Any other key, including `backoff` and `quiet_hours`, is an unknown field.

The record at `path` is a YAML list of task records. `team issues` reads it. `team next` claims one
record from it, and claims one from a broker source's read the same way — the lease stays local
either way. Nothing in this build writes the record or the tracker.

## `seats`

Each seat names a model and how it is launched. `model` and `version` are required even when
the launch picks the model itself: for a CLI that chooses its own — or one whose screen names
no model — write the CLI's own name and version as the pair (`model: Jules`,
`version: "0.1.42"`) and mark the seat `model_from: launcher`, which tells `doctor` that the
launcher chooses it and checks the running seat instead of the launch line. The orchestrator
and the operator start in the project folder. Every other seat starts in the team's lobby. A lead already running in
either folder is left there. The fields are in
[the record format](#the-records-format). The sidebar has two lines:

- `label`, when the record writes one, is line 1, the workspace title. A seat expanded from
  `count` keeps that label on the first instance; each later instance appends `-<n>`, the same
  suffix the seat's name gets, so the lines differ (`desk`, `desk-2`).
- A seat with no written label is titled `<name> · <role>`. Count instances already have
  distinct names (`maker`, `maker-2`), so their lines differ too. The model is never line 1.
- Left out, the stored `label` stays the model and version in lowercase, as a file written that
  way has always read. That stored field stays in the seat's digest.
- `display` defaults to `model` and `version` (`Claude Opus 5.5`). It must contain the version
  as a token of its own when the record writes it. After launch, `up` and `add` set the pane's
  display_agent to `<display> <effort>` when the seat sets `effort`, and to `<display> default`
  when it does not. A CLI whose launcher takes no effort setting is the display alone —
  `Jules 0.1.42`, with no effort word and no `default`. The display stays the proper-case name,
  including a multi-word model (`DeepSeek V4.1 Flash`, `Gemini 3.8 Flash`). Herdr draws line 2
  as its status word, then ` · `, then that text (`done · Grok 4.7 high`,
  `idle · Opus 5.5 default`, `idle · Jules 0.1.42`). That is line 2.

While the seat runs, the watch paints both lines. Line 1 is the record's title. Line 2 takes the
running model and version the pane's screen shows when they differ from the record's, and the
effort word the screen shows; a screen this version cannot read, or one that shows no running
model, keeps the record's display — never the CLI's name. An effort word, once seen, stays until a
later screen shows a different one.

`effort` is optional. It is a known field: a file may set it, and a record that leaves it out
loads as before. The words a lab allows are [`src/profiles/efforts.json`](../src/profiles/efforts.json),
format 1, keyed by the seat's `vendor`. Each list is the words that lab's own CLI help printed.
A lab whose help or model list names none is left out of the record, and a vendor with no entry
accepts any effort.

A word outside its lab's list is a warning, and the warning names the words that lab allows.
It does not fail `team check` or `team up`. That is not a regression for a file
that already loaded: an unknown field is refused, so no such file contains `effort`. Left out,
the field is not stored on the seat, and the seat's digest is unchanged. Adding it, in
or out of the list, changes that digest, because the word is part of the seat.

Nothing in the launch line reads `effort`.

`nickname` is optional on a seat: the human name for it, such as `Ada`. It takes the same
characters as the seat's `name` — a letter or digit first, then letters, digits, `.`, `_` and
`-` — it must be unique in the team, and it must not be another seat's name. Either collision
would make one address name two seats, so a record that writes one is refused when it loads, and
`team register` and `team add` refuse it too (they load the record first). A nickname equal to its
own seat's name is not a collision: both spellings reach one seat. A counted entry may not carry
one: a nickname names one seat. It is not a capability — the role keeps the grants, and a nickname
confers nothing. It is part of the seat's digest, so writing or changing one needs a new approval,
and a record that writes none keeps every approval it had. The name is shown in `team seats` and
`team status --all` (the `NICKNAME` column, and the `nickname` field of their JSON) and in
`team send --list`.

### Names handed out

Every seat of an entity's team has a name: a seat whose record writes no `nickname`, and whose
label is not of the form `<Name> · <role>`, is handed one. A label with no middle dot
(`Gemini tester`) is a description, not a name. Three words in the entity's entry
of the owner's `entities.yaml` decide how, each set with
[`team config set <entity>.names.<key>`](commands/config.md):

```yaml
acme:
  names:
    unique: entity     # how far apart nicknames stay: entity (default), project, team or off
    auto: on           # on (default): a seat with no name is named at team add and team up
    pool: greek-myth   # where names come from: a built-in pool, or a list
    # pool: [Ada, Grace, Linus]
```

- `auto: on` (the default) names a seat at its [`team add`](commands/add.md) (and
  `team seat add`), and at [`team up`](commands/up.md) every unnamed seat of the team gets a
  name, whether or not this run starts it (a stopped or already running seat too; with
  `team up <seat...>`, every unnamed seat it names), before anything launches. `off` hands out none at a launch; [`team doctor`](commands/doctor.md) then notes each
  seat with no name, and [`team names fill`](commands/names.md) still names them when asked.
- `pool` is `greek-myth` (the built-in pool, about 150 short names of heroes, seers, nymphs, muses,
  titans and gods; the default) or a YAML list of names, read in its written order. Each name takes
  the nickname's characters; `lead` and `daemon` are never handed out.
- The name is the first in the pool, in order, that no seat of the team carries (as a name, a
  nickname or a label's persona). A name another registered team already carries is passed over
  while the pool has another; past that, `unique` is the rule, as for a name set by hand. The
  seats are named in file order, so the same registry always hands out the same names.
- The name is written as a manual one is — `nickname: <Name>` and `label: "<Name> · <role>"`,
  keeping the part after a written label's middle dot, or a label with no dot whole
  (`Gemini tester` becomes `<Name> · Gemini tester`) — through the same validated writer, and
  checked against `unique` like any new nickname. A seat that has a nickname, or a label
  `<Name> · <role>` whose name part is not its own seat name, is never renamed. A `human` seat and a counted entry are not named. The lead is named
  like any seat: "never lead" is the word `lead`, which no nickname takes.
- `nickname` and `label` are part of the seat's approval digest. A handed-out name moves the
  approval with it only when the seat's stanza is otherwise exactly what was approved (a `stopped`
  mark an add clears aside): the seat's digest is re-recorded, so a delegated `team add` of that
  seat, or a copy from it, still matches. A seat edited beside its name stays drift, as any edit
  does. The amendment re-reads the approval under the approval's own lock — keyed by the checkout root,
  as the generation is — and applies only if
  it is still the one the run judged (the same generation); an approval the owner changed or
  revoked meanwhile is left as it is, and the name reads there as drift. A nickname set by hand
  with `team config set` still needs a new approval.
- The pick and the write are one transaction under the registry's teams lock, the lock every
  naming write (including `team config`'s) takes: two runs in two checkouts cannot both take one
  name. The name is published in that same transaction: a team the registry already holds shows
  it through its record, and a first run, which registers its row only later, through a claim in
  `~/.config/team/name-claims.json` that every pick reads. A name any copy of a registered team shows —
  its stored registry record, its team file (only where the file is the team's active source; a
  registry-backed team's leftover file from its import holds nothing) or its roster — is held, so a copy that lags never
  frees a name another copy carries. A claim counts until one of those copies shows that name for
  that seat, and for a day at most; a claim whose team is archived, or whose seat no copy declares
  any more, is released. Every naming lock retires the claims no longer in force from the file. An add whose name was
  taken while it checked is refused (`add.name-taken`), and the next add picks the next free name.
  A `team config` write whose record changed after it was read — an edit left open while a name
  was handed out, say — is refused (`config.changed`) and writes nothing; an editor's draft is
  kept, and the refusal names where.
- A pool word that names no built-in pool — `constructor` included — hands out nothing and says
  so; it never stops a launch.
- A run that cannot hand out a name says why on stderr and goes on: a launch never waits for a
  name. A delegated add, a client or restore run, `team up --retie` and a run aimed with
  `--file` write no record, so they name nobody.
- A team that names no entity has no entry to read, so no launch names its seats.

A name's trailing digits are its number, read as a number rather than as text: `builder-9` sorts
before `builder-10` and `builder-100`, and the next free one is the next integer. Two seats of one
role whose names carry one number at different widths — `builder-1` and `builder-01` — are one seat
written twice, and the record is refused when it loads; `team add` and `team register` refuse it too,
because they load the record first.

`delivery_order` is optional on a seat: its own word on the order a send to it walks, described
[below](#delivery_order).

`human` is optional on a seat: `human: true` marks its pane as a person's. A send to it walks the
`drop` leg alone, whatever its delivery order or the default says — every other leg is skipped,
each one's reason recorded on the history line the send writes — so the message arrives in the
drop file and the pane is never touched. A human seat needs no `delivery_order`: `drop` is the
order whatever the seat's key says, and `team check` reports no difference for a word it writes.
The watch types no
retry there and no nudge: a held send's marker is given up on with the reason, and its message
waits in the drop file. `team send --wait` to such a seat writes the record on the `drop` leg with
nothing typed and awaits a reply record on the thread. The key is part of the seat's digest, and a record that marks no seat keeps every digest
it had.

`channel` is optional on a seat: omitted, or `on`, every claude-code seat is given the team-inbox
channel by `team up` and `team restart`. `off` leaves that seat's launch and its MCP pair alone.
The pair is written in the seat's lobby folder, or in the seat's own worktree. A seat whose cwd
is the owner's checkout keeps a pair that is already there, and no second pair is written. The
key is part of the seat's digest only when it says `off`, and a record that writes none keeps
every digest it had.

`watch_wake` is optional on a seat: `on` or `off`, the seat's own word on the watch's typed
retry. The retry is on exactly where the seat's CLI profile declares `typed_wake` (Muse, Cursor,
Antigravity, Grok and Codex today) and the key is omitted; `on` on a profile with no typed wake is
refused, because there is no wake to retry, and a word other than the two is refused under the seat.
`off` keeps the drop-file wake for that seat — the send-time typed wake is unaffected. The key is
part of the seat's digest, and a record that writes none keeps every digest it had.

`public_only` is optional on a seat: `public_only: true` says its briefs go to a service outside
this machine. The team's rules are never prepended to its briefs, and a send reads the whole body
against the machine's private lists before the receiving CLI's own session call — a body that
matches a rule is not handed to the service: the send names the rule by source, class and ordinal
(never the text) and the walk falls through to the leg behind it, so the message still lands in
the seat's own drop folder. The repository the session would target is proven public the same
way, by one credential-free read of the forge's own record: a repository that is not public, a
read that cannot be made, and a folder that names no repository all refuse the session call and
fall through there too ([team send](commands/send.md)). A CLI whose whole service is hosted
declares it for every seat of that CLI in its profile (`public_only: true` there); a seat's word
can only add the guard, never remove it, and `public_only: false` reads as absent. The key is
part of the seat's digest, and a record that marks no seat keeps every digest it had.

`compact_delivery` is optional on a seat: `compact_delivery: true` narrows a cross-session socket
frame delivered to that seat to the compact sender header, the body's first non-empty content line,
and the one-line reader footer `↩ team show <prefix> · team reply <prefix> · team ack <prefix>`. The
stored record in `.agents/send-drops/<session>/<seat>/<id>` keeps the full body, and the seat reads
the whole message on demand with [`team show <id>`](commands/show.md). `compact_delivery: false`
reads as absent. The key is part of the seat's digest, and a record that marks no seat keeps every
digest it had.

`inbound` is optional on a seat: its own word on cross-session socket frames. `accept`
authorizes a send's `socket` leg for any launch; `hold` and `refuse` never let it dial — the
explicit opt-out — and an omitted key keeps the socket out. A send also needs the seat's own
launch to declare `crossSessionInbound: accept`; a launch's accept alone authorizes nothing. The
socket is an opt-in because the receiving CLI frames every socket frame as a message from another
Claude session, which mislabels senders on other CLIs. A Claude seat receives through its
development channel; a declared socket is walked only after a channel that is not connected or
did not complete. A frame the socket takes is `delivered (socket)` at the frame; a frame the receiver's
box then holds at its dialog is recorded once as `held` by the daemon's presence pass, which
looks at the receiving pane after a socket delivery — the sender never waits on the box. The
socket is not dialed again until the declaration the hold sat under is re-confirmed, by its
settings file being rewritten. The key is part of the seat's digest, and a record that writes none
keeps every digest it had; a word other than the three is refused under the seat.

`liveness` is optional on a seat: its own word on the three liveness windows —
`idle_lead_seconds`, `idle_owner_seconds` and `blind_after_seconds`, each a positive number of
seconds — and it applies to that seat alone. A seat tightens the windows in force and never
loosens one: a longer word is set aside where the thresholds resolve, the value in force standing.
(The blind window is the one a project may open again; a seat inside may close it, not open it
further.) Writing the map changes the seat's digest, because the word is part of the seat.
The levels above a seat declare their own words — the machine's `~/.config/team/settings.yaml`,
an entity's `entities.yaml` entry, a project's record — all under `liveness`, and the watch
section's `idle_first`, `idle_owner` and `blind_after` are the team's own, described in
[`team watch`](commands/watch.md).

`reach` is optional on a seat: the grant that projects the seat onto the machine's reach roster
(`<lobby>/reach-roster.json`, regenerated by `up`, `add` and `remove`) for the bridge and shuttle
readers. A seat is projected only when its `to` names a front the tool knows. Beside `to`, three
words default from the seat itself: `alias` (the seat's name, lowercased), `route` (the alias),
and `key_id` (`seat-<alias>-1`). `guard_dir` is the folder the seat's public key is read from —
an absolute path, defaulting to `<lobby>/guard-floor-<alias>`; naming it is how a guard folder
that moved (the runtime-home migration prints the line) is followed. The grant is part of the
seat's digest, so writing or editing it needs a new approval.

## `delivery_order`

The order a send to this team's seats walks. It is not an owner section: writing or changing it
is an ordinary change, and a record that writes none reads as the default order `typed, drop`;
none of `socket`, `native`, `headless-resume` or `session` is ever in that default. The order
names the legs the seat accepts, and the walk that tries them is the owner's cascade (ADR
`architect-message-path`, D1): the channel-class legs first — the seat's serving `channel` ahead of
them, then the ones the word names, in its own order — then the sender-posted `webhook` where the
seat declares an adapter row (no order names it), then the typed leg, then the mailbox. A receiving CLI whose profile declares
its own session call walks that call wherever an order's `typed` word stands — the call is the
one route such a CLI has that reaches an agent at all — and walks it first while no level of its
chain declares an order. A Codex receiver with no declared order
has an
implicit runtime queue first while its signed `codex-daemon` setting is on, then the typed wake,
then the drop. If that setting is off or unavailable, the typed wake
leads so an idle Codex inbox is not left unread. A declared `delivery_order` names the legs the
seat accepts and the order of the channel-class ones; the cascade decides where the webhook, typed
and drop classes stand. A declared word may add `socket`, `native`, `headless-resume` or `session`
to the general order. A `typed` word types only where the profile declares a typed wake; elsewhere
the seat's own event adapters take its place. A typed leg that finds no live agent types nothing
and
hands the send to the leg behind it, recording `typed: <reason>`; the cascade always closes on
`drop`: a word that places `drop` before `typed` still stores after every wake the order names,
because the signed record is stored before the walk begins.

```yaml
delivery_order: [typed]
```

- The word is one or more of `socket`, `native`, `typed`, `drop`, `headless-resume`
  and `session`, each at most once, in the order a send tries them. A written key with no
  legs is `delivery_order needs at least one leg:
  socket, native, typed, drop, headless-resume, session` — the default order is the
  absence of
  the key. A word outside
  the six is `delivery_order "<word>" must be one of: socket, native, typed, drop, headless-resume, session`; a
  repeated one is `delivery_order names "<word>" twice`. A file that still names the retired
  `mcp-inbox` word is read, never an error: the word is dropped from the order, and
  `team check` says `delivery_order [...] in team config names mcp-inbox, which is no longer
  a leg; remove it` once per team and per seat. A new write of the word through `team config`
  is refused with that reason.
- The seven legs: `socket` is this build's own frame on the receiving Claude session's
  cross-session socket, a signed copy written first, dialed only for a seat whose launch
  declares `crossSessionInbound: accept` — an `inbound: accept` here authorizes any launch, an
  explicit `hold` or `refuse` opts out, and with no word the socket is never dialed; `native` is the sender's own cross-session SendMessage, recorded by the sender
  with `--confirm`; `mcp-inbox` is no longer one of the legs — the MCP inbox is
  the store's reader, so the name is retired: a word that still names it is read as an alias
  and dropped from the order, and the walk never sees it;
  `typed` is the 0600 drop file and one composer trigger line; `drop` is the same 0600
  drop file and nothing typed into the pane at all — no trigger line and no socket frame, its
  run ending `queued, not woken` until the seat's own read writes the receipt;
  `headless-resume` is the seat's own CLI resumed for one turn without a TUI pane, which no
  default names and this build cannot take yet, so a walk that reaches it records
  `headless-resume: this build carries no headless resume runtime` and moves on; `session` is
  the receiving CLI's own session-creating call, run in the seat's own folder with the whole
  body — the rules, the sender header and the message — as one argument after the profile's own
  words and, when the folder's `origin` names a repository, `--repo <owner>/<repo>`. A send is
  delivered on that leg only when the CLI printed its own session line with an id; the id is
  recorded as `session` on the history line, and every other ending hands the send to the leg
  behind it with `session: <reason>` among the failed legs. A seat whose CLI declares no
  session call records `session: <cli> has no session-creating command in this build` and moves
  on. `delivery_order: [drop]` takes the drop leg alone, for a receiver that watches its own
  drop folder and for a pane that must never receive typing; a seat the file marks `human`
  walks its webhook adapter, when it declares one, and then `drop`, whatever its order holds.
- The receiving seat's chain is read outermost first: the entity, the project's registry record,
  this file's key, then the seat's own key. No entity record carries an order in this build, so
  that level is always silent; the project's word is `delivery_order` beside `teams` in
  `projects.yaml`, written `[typed]` the same way. Each level may drop legs from the order in
  force or put the legs it keeps in a different order, and may add `native`, `headless-resume`
  or `session`, or place `socket` where the order in force lacks it: a word naming any other
  leg the order in force does not have is set aside, and the order in force stands. A word equal
  to the order in force is no word at all.
- A seat's word is written on the seat, and is part of the seat's digest — writing or changing
  it changes the digest, like every other field of the seat:

  ```yaml
  seats:
    - role: implementer
      name: helper
      cli: claude-code
      vendor: anthropic
      model: Claude Sonnet
      version: "5.5"
      launch: claude --model claude-sonnet-5-5
      delivery_order: [typed]
  ```

- What a walk does with each leg — a leg takes the send or is recorded as a failure and the next
  one is tried — is [team send](commands/send.md)'s. A `--wait` send walks the same order and
  then awaits a reply record on the thread.

## `messaging.store`

The store a send leaves for this team's seats. It is not an owner section: writing or changing it
is an ordinary change, and a file that writes none keeps the shipped value. It is written under
the file's `messaging` key, or on a seat's own, and takes one of three values, ordered by how
much a send keeps — the safe side is the default:

- `first` (the shipped value) writes the signed record into the receiving seat's folder before any
  leg wakes it, and leaves it there. The record is what the retry, the unread re-wake, the read
  receipt and the `queued, not woken` flag read, and it is there for a seat no wake reached.
- `parallel` starts that same write beside the first waking leg and ends the send only when both
  settle: a frame the receiver took while the copy could not be written is `sent (unconfirmed)`,
  never `delivered`, and a write that settles leaves the record and the wake in exactly the
  `first` shape.
- `none` keeps no copy at all. The walk is narrowed to the legs that carry the body themselves —
  `socket` and `session` — and every other leg the order names is set aside with its reason (a
  runtime queue or a headless resume only hands the seat a pointer to the stored copy, which
  nothing writes under `none`); an order left with no body-carrying leg refuses the send before
  anything is written. A socket frame under `none` carries the signed record's exact bytes in its
  `record` field: they are signed, never stored, and a receiver verifies them with the same key
  check it applies to the folder copy. What the copy would have carried is given up: the retry,
  the unread re-wake, the read receipt and the `queued, not woken` flag. A person's pane is
  reached by the stored copy alone, so a send to a seat the file marks `human: true` under `none`
  is refused.

```yaml
messaging:
  store: parallel
```

```yaml
seats:
  - role: implementer
    name: helper
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
    messaging:
      store: none
```

A seat's word is a field of the built seat, so it is in the seat's digest — writing or changing
it changes the digest, like its `delivery_order` — and it is omitted when the file writes none,
so every file that wrote no word keeps the digest it had.

The receiving seat's chain is read outermost first: the entity's signed record, the project's, the
file's own word, then the seat's own. A signed record at a level shadows the file's word at that
level — a record that is expired or holds a value the catalogue cannot read leaves the level
silent rather than reviving the word it replaced. Durability is the safe side, so only the entity
or the project may loosen the shipped `first`: a team or seat word that loosens (`first` toward
`parallel` or `none`, `parallel` toward `none`) is set aside and the value in force stands, while
either level may always tighten back toward `first`. A signed record the chain cannot read at the
project, team or seat level refuses the send — it could hide a tightening word — while an entity
source that cannot be read leaves `first` standing, which keeps at least as much as any word it
could have held. `team check` notes every seat whose chain declares `none`, naming what its sends
give up, or that a send to a person's seat is refused.

## `webhook`

A seat's webhook delivery adapter: the routine every accepted signed message for the seat is
POSTed to, with the drop file kept as the backup. The record holds two absolute paths and nothing
that authenticates — both values are read at POST time, so a rotated URL or secret works without
rewriting the team file. The whole map is part of the seat's digest, so writing or changing it is
a change the owner approves; a file that writes none keeps the digest it had.

```yaml
seats:
  - role: remote
    name: iris
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    launch: claude --model claude-sonnet-5-5
    webhook:
      url_file: /home/me/team/iris-url
      secret_file: /home/me/team/iris-secret
      body: inbox
      timeout_ms: 5000
```

- `url_file` and `secret_file` are required and name readable files: the URL's one line and the
  secret's one line. The secret file must be mode `0600`; one readable by group or others is
  refused with its mode, never its value.
- `header` is optional: the HTTP field the secret authenticates. Set, the secret file's line is
  that header's value verbatim; absent, the adapter sends `Authorization: Bearer <secret>`. It
  must be an HTTP field name and cannot be `content-type`, which the adapter writes itself.
- `body` is optional: `event` for the bus envelope, `inbox` for the seat-inbox record shape.
  Absent, the routine reads the envelope.
- `timeout_ms` is optional: how long one POST waits for the routine's answer, a whole number of
  milliseconds from 1 to 60000, 5000 when absent. Anything else is refused —
  `webhook.timeout_ms must be a whole number from 1 to 60000` — never clamped to a bound the
  seat did not ask for.

The send that walks a seat's cascade posts the signed record to its adapter as the cascade's
second class — after every channel-class leg and before the typed line — and the bus carries the
same arrival after the send returns. Whichever poster comes first leaves the `<id>.posted` mark
beside the record on a 2xx, and both skip a record that carries it or a claim another poster
holds, so one arrival is posted once and the routine is never asked twice. Only a 2xx is a
delivery: the send's line says `delivered (webhook, <n> ms)`. The send's own post is one
attempt, its wait for the routine's answer capped by the sender's own one-second deadline, so a
person's command never waits out the row's `timeout_ms`: a non-2xx answer or a refused connection
fails it after that attempt and releases its claim, so the walk moves on and the line says
`webhook not delivered: <reason>` beside the class's words. The bus's pass is the one that
retries: a request that could not be sent at all — a refused connection, a name that does not
resolve — three attempts in all, with a pause before each retry, while a non-2xx answer fails it
after one attempt and releases the claim. A redirect is not followed. A timeout after the body
went out is reported as sent with its answer unknown — `sent (unconfirmed) (webhook, <n> ms);
webhook delivery unknown: <reason>` — and its claim stays, so no later pass posts the record
again. A line that keeps the `queued; its webhook fires when the bus takes it` words is one whose
post took nothing — a failed post says so beside them, and the released record is the bus's and
the seat's pull's to take; a post the adapter took, or one whose answer was not read, replaces
them with the post's own clause.

The drop file stays in place in every case, so the seat's own pull still reads the message. The
last outcome is recorded on the seat's state row — `delivered`, `failed` with its attempts and
reason, `refused`, or `sent-unknown` — and `team check` and `team status` print one note when it
is not delivered: `<seat>: its last webhook delivery did not arrive: …; the delivery left the
drop record for the seat's own pull`. A later delivered record clears the note.

## `sender_name`

How a sender from this team reads in TeamCLI's own headlines: the first line of a drop file
(`from <name> — admitted by: <rule>`), the `FROM` cells of [`team drops`](commands/drops.md) and
[`team messages`](commands/messages.md), the `SEAT` cell of [`team feed`](commands/feed.md), and
the display name a seat's own CLI session is launched with where the CLI takes one
(`claude`'s `--name`). It is not an owner section: writing or changing it is an ordinary change,
and a record that writes none reads as `auto`. It changes presentation only: every signed record
keeps the seat in `from` and the registry id in `from_id`, and the `--json` readings keep the
record's own fields.

The four words:

- `auto` — the sender's nickname inside its own team, and `seat@team` from another, because a
  nickname is unique only inside one team. A seat whose file writes no nickname reads as its seat
  name.
- `nickname` — the nickname wherever the sender is, or the seat name when the record writes none.
- `seat` — the seat name, always.
- `seat@team` — the address, `helper@labs`; the seat alone only when no team record names one.

```yaml
sender_name: nickname
```

- The word is one of `auto`, `nickname`, `seat` and `seat@team`. Any other word is
  `sender_name must be one of: auto, nickname, seat, seat@team`.
- The word in force is read nearest first: the reading seat's own `sender_name` key, then this
  file's key, then the project's record in `projects.yaml`, then `auto`. The reading team's word
  decides — for a send, the receiving team's file and seat — so one team's file decides how senders
  read to it. A seat's word is written on the seat and is part of its digest, like every other
  field of the seat:

  ```yaml
  seats:
    - role: implementer
      name: helper
      cli: claude-code
      vendor: anthropic
      model: Claude Sonnet
      version: "5.5"
      launch: claude --model claude-sonnet-5-5
      sender_name: seat@team
  ```

- A sender's team is resolved by the registry id first: the id names the roster line, and that
  line gives the nickname and the team's own name; a record's own team field answers only when no
  roster holds the id. A team no registry record holds is no answer, so the nickname — or the seat
  name when the record writes none — stands. A [history line](commands/feed.md) records the
  sender's team as the send wrote it, so a cross-team sender whose seat name another team also
  uses reads by its address in the feed when the registry holds that team; a line from a build
  that recorded none reads the plain seat name, never a guessed nickname.

## `desktop_control`

Whether a seat may control the computer: computer use, the user's browser, desktop apps, and the
connectors that act under the user's own accounts (ChatGPT apps, claude.ai connectors). On by
default, as seats have always run. Set it `false` for a seat that must not touch the user's apps,
on that seat, or on the team for every seat that writes none; a seat's own word always wins.

```yaml
seats:
  - role: reviewer
    name: checker
    cli: codex
    launch: codex -m gpt-6.1-sol
    desktop_control: false
```

- The word is `true` or `false`. Any other value is `desktop_control must be true or false`.
- The word in force is read nearest first: a signed seat setting (`team settings set <seat>
  desktop_control false`), the seat's own key, a signed setting at a wider level, this file's
  top-level `desktop_control`, then `true`. `team settings <seat>` shows the value and where it
  comes from.
- It is read at launch: a change takes the seat's next start (`team restart <seat>`).
- On, nothing is placed: the seat runs with the user's own configuration.
- Off, a Codex seat's launch line, its recorded recipe and the start words of the app-server
  TeamCLI runs for it carry `-c features.<name>=false` for `computer_use`, `browser_use`,
  `browser_use_external`, `in_app_browser`, `browser_use_full_cdp_access` and `apps` (the
  ChatGPT apps and connectors, whose tools act under the user's ChatGPT account). They also turn
  off the computer and browser MCP servers a desktop app registers in the user's Codex config
  (`cua_repl`, `node_repl`), the connectors' `codex_apps` server, and the bundled computer-use
  and browser plugins (`-c plugins.<id>.enabled=false`). Each server is pinned as
  `-c mcp_servers.<name>.command=/usr/bin/false -c mcp_servers.<name>.enabled=false`: Codex
  refuses `enabled=false` alone for a server its config does not hold, and the pair is accepted
  whether the server is absent or a local (stdio) server. A server of that name with a `url`
  transport makes Codex refuse the pair, and the seat does not start.
- Off, a Claude Code seat's settings file denies `mcp__computer-use`, `mcp__claude-in-chrome`,
  `mcp__Claude_Browser` and every claude.ai connector tool (`mcp__claude_ai_*`), and sets
  `disableClaudeAiConnectors`. A seat whose launch line names its own `--settings` gets no
  settings file from TeamCLI, and none of this.
- `team check` (and `team doctor`, as a missing item) names a running seat set `false` whose
  recorded launch line lacks those pins, with `team restart <seat>` as the repair, and a seat
  whose managed app-server was started without them. A seat on the default is never named.
- A per-seat difference holds where a seat's turns run under its own configuration: a Codex seat
  on the app-server TeamCLI starts for it (the `codex-daemon` policy, on by default) or launched
  with `--no-daemon`. A Codex seat that attaches to the machine's shared background server runs
  its turns under that server's configuration: its feature set must match every other seat's
  there (Codex shows "Background server has incompatible feature settings" otherwise), and its
  own MCP and plugin pairs do not reach that server. Seats with different `desktop_control`
  words cannot share one background server.

## `grant`

Records the grant the owner gives the orchestrator's seat. It is an owner section: only the owner
writes it. Omitted, it reads as `null`.

```yaml
grant:
  session: acme          # the file's own session
  seat: lead             # the orchestrator's seat
  scope:                 # non-empty, distinct, order kept
    - up
    - down
    - approve
    - init
    - reload
```

- `session` is the team's own session: the `session` key, or the default the `session` bullet at
  the top of this reference derives when that key is omitted. Any other value
  is `grant.session must be the file's session "<session>": "<written>"`.
- `seat` is the orchestrator's name: the one `coordinator:` or `leads: true` resolves, or the
  default the lead chain resolves when the file marks none. The
  operator's name, and any other name, is `grant.seat must name the orchestrator "<seat>":
  "<written>"`.
- `scope` names acts from the closed set `up`, `down`, `approve`, `init`, `reload` and `swap`. The
  list is non-empty, each act appears once, and the order is part of the value the owner writes.
  An empty list is `grant.scope must name at least one of: up, down, approve, init,
  reload, swap`. A repeated act is `grant.scope names "<act>" twice`. Any other word is
  `grant.scope must name up, down, approve, init, reload, swap: "<word>" is not one`.
- `swap` in `scope` admits the orchestrator's seat to `team remove <operator> --keep`: the swap
  of the operator's agent (`docs/commands/remove.md`). Never its own seat — a seat cannot close
  the pane its own call runs in — so the orchestrator's own swap stays the owner's or a
  delegate's whose entry lists `swap`. The grant itself stays an owner section.
- `approve` is accepted in `scope` and acts on nothing: `team approve` was removed, and the word
  stays so a record that already names it loads unchanged. A change to `grant` itself, and a
  change to any other owner section, stays the owner's.
- Any other key, including `path`, is an unknown field.
- `team up` admits the orchestrator's seat when the live file's `grant` lists `up`. The run is this
  folder's own file: `--session` and `--file` are refused, and the run does not relaunch or close
  the orchestrator's seat. `team down` admits that seat when the list includes `down`, and leaves
  the orchestrator's seat and the operator's seat running. `team reload <seat>` admits that
  seat when the list includes `reload`: one named seat, closed only at an idle prompt when its
  declared model or effort differs from the launch, then launched again. It does not name the
  caller's own seat. A record that omits `grant` keeps today's `down`.

## `delegates`

Names panes outside the team's session that may run some operational commands as a delegate of
this team's record. It is an owner section: only the owner writes it. Omitted, it reads as `null`
and nothing is delegated.

```yaml
delegates:
  - pane: main/w1:p1        # <herdr session>/<pane id>, outside the team's session
    commands: [up, down]    # of up, down, add, remove, approve, swap: non-empty, distinct, order kept
  - pane: main/w2:p1
    commands: [add, remove]
```

- One to eight entries, each a map with exactly `pane` and `commands`; two entries naming one
  pane are refused.
- A pane is herdr's pane ID — `<session>/<pane id>`, such as `main/w1:p1` — one slash, no
  whitespace, matched on the whole string and case-sensitively. A pane closed and made again has
  a new ID, so delegation is off until the owner writes that new ID into the record.
- `commands` names at most one each of the six `up`, `down`, `add`, `remove`, `approve` and
  `swap`. `swap` admits `team remove <lead> --keep` and `team add <lead>` on the orchestrator's
  or the operator's seat — the swap of that seat's agent — and nothing else; `remove` never
  reaches a lead.
  Entry order and command order are part of the value the owner writes: a reorder is a change
  like any other.
- `approve` is accepted in `commands` and acts on nothing: `team approve` was removed, the word
  stays so a record that already names it loads unchanged, and `team check` prints a note above its
  findings asking for it to be dropped. Every other act reads the live file. A delegate's commands
  write the record's roster alone: the owner's sections — `delegates`, `budgets`, `limits`, identity,
  `trust`, the workspace, the operator and orchestrator — stay the owner's, and so does any
  section added later. A delegated act records one audit line naming the pane and what it did.
- A pane several teams' live files name is a delegate of each — the files do not see or
  limit one another — and in every one of them the owner-only sections stay the owner's, never
  a delegate's.
- A pane's own shell reaches that pane's grant when the pane's root process is among the
  caller's ancestors. `HERDR_PANE_ID` only names which pane to read; the pid is what places
  the caller. No such variable, a root that is not an ancestor, or a pane-root read that
  fails places nobody, as before. A command the grant does not list is still refused, and a
  pane no grant lists is refused by name: `it runs in pane <session>/<pane id>, which no grant lists`.
- Delegate placement is an accident guard, not a security boundary. The pane ancestry and
  herdr's pid vouch are forgeable by a hostile process of the same user, which this tool does
  not resist: it guards a mistaken agent, not a hostile one. Nothing in the grants or in
  `trust:` is changed by that.

## tempo

How fast the watch's waits run. It is an owner section. Omitted, it reads as `normal`.

```yaml
tempo: urgent
```

- `relaxed`, `normal` or `urgent`.
- `relaxed` doubles `idle_repeat`, `team_idle`, `nudge_wait`, `unsent_after` and a declared
  `unread_after`, and doubles the idle window the liveness chain resolved (`idle_first`).
  `urgent` halves them, to the nearest second, and never below one second. `normal` leaves
  them as written. The per-seat unread defaults — 30 s for a seat a message can wake while it
  is idle, 60 s for a typed or pull-only seat — are release values, and no tempo scales them.
- The idle window is scaled after the chain checks its word: the tempo is the owner's dial on
  the timing, so `relaxed` lengthens the resolved window without reading as a team loosening a
  liveness threshold, and `urgent` shortens it. `idle_owner` and `blind_after` are never scaled.
- An omitted `idle_repeat` stays off. `interval` is the pass rate and is not scaled, and
  neither are the quota marks, the check switches or the liveness windows `idle_owner` and
  `blind_after`.
- `relaxed` and `urgent` take effect on the next pass once a verified record of the record is in
  force; a record with no such record runs the default timings. A record that omits the key, and one
  that sets `normal`, leave every wait as written.

## watch.queue_dir

Optional directory containing one Markdown queue per seat, named `<seat>.md`. Set it to
the team's notes/queue directory. A relative path starts at the project root; absolute
paths and `~/` paths are also accepted. Omitting it disables queue reads.

`team status` shows each queue's depth and the directory's `linear-backlog.md` — its unclaimed
items, one that is unchecked and carries no `claimed:` or `done:` marker; `team watch` reports
idle workers with empty queues, and the unclaimed items left in that backlog, after
`watch.team_idle`. See [queue reports](commands/watch.md#queue-reports) for the task format and
unknown readings.

## Headless Claude sign-in

A Claude Code seat signs in with the CLI's own session login (`claude auth login`), which needs
a browser once per machine. A machine no one logs in at, such as a team server, can keep a
long-lived subscription token in its secret store instead, and every Claude Code seat on Anthropic
signs in with it at launch. This is opt-in, and meant only for a **personal subscription that
receives no organization-managed settings**: settings an organization delivers from its servers
stand above every settings file TeamCLI writes, can route Claude Code to another endpoint, and
leave nothing on the machine to detect.

1. Set `claude-auth` to `store` for the team, project or entity (see below).
2. On any machine where you are signed in, run `claude setup-token` and copy the token it prints.
3. Keep it in the machine's secret store under the entry `CLAUDE_CODE_OAUTH_TOKEN`: on Linux, a
   line `CLAUDE_CODE_OAUTH_TOKEN=<token>` in the entity's encrypted file
   (`~/.config/sops/<entity>.env.sops`, edited with `sops`); on macOS, a Keychain item with that
   service name (`security add-generic-password -s CLAUDE_CODE_OAUTH_TOKEN -a "$USER" -w`, which
   asks for the token).
4. Launch as usual. Each Claude Code seat on Anthropic starts with
   `CLAUDE_CODE_OAUTH_TOKEN="$(<the store's lookup>)"` in front of its line, the same filled
   `{secret:<entry>}` word a provider seat's key takes, so the pane's shell reads the value when
   the seat starts. The token is in that seat's process environment only: TeamCLI never reads it,
   and the seat's record, `team status`, the logs and the plan carry the entry's name and the
   store's lookup command, never the value.

The route to Anthropic is enforced, not assumed. A seat that takes the token:

- has its own generated settings file (the one its launch passes with `--settings`) set
  `env.ANTHROPIC_BASE_URL` to `https://api.anthropic.com` and every provider switch
  (`CLAUDE_CODE_USE_BEDROCK`, `…_VERTEX`, `…_FOUNDRY`, `…_MANTLE`, `…_ANTHROPIC_AWS`,
  `…_ANTHROPIC_GOOGLE_CLOUD`) to empty, which Claude Code reads as unset. That level stands above
  the user's, the project's and the project-local settings files, and a settings `env` value
  replaces one the shell exported, so neither a settings file nor a shell profile can send the CLI
  to a gateway. The token is handed only when that file is in place.
- starts with the same endpoint and switches, and `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY`
  emptied, in front of its line.

Only the machine's managed Claude settings stand above the seat's file, and nothing a seat writes
overrides them. So on a machine that has any, the token is withheld from every seat: the managed
settings file or its `managed-settings.d` folder (`/Library/Application Support/ClaudeCode/` on
macOS, `/etc/claude-code/` on Linux), or on macOS the `com.anthropic.claudecode` managed
preferences a configuration profile installs. Only their existence is checked. On another
platform the token is always withheld. Settings an organization delivers from its servers leave
no file to check, which is why `store` is opt-in and for a personal subscription only.

A seat's record, which a repair or a restore may launch again, keeps its recipe from before the
token and the profile's generated words (its rules and its `--settings` file): no lookup and no
route. Every launch from it passes through the planner, which decides the token afresh.

Which seats take it:

- Only a seat whose `cli` is `claude-code` and whose `vendor` is `anthropic`, on a line proved to
  run Claude Code on Anthropic: the shipped `claude-code` launcher, or a plain line of leading
  variable assignments followed by the `claude` binary itself. The rule fails closed: a line
  through `env`, a shell (`bash -c '…'`), a wrapper or a launcher script gets nothing, whatever it
  sets inside; so does a line with a separator, a pipe, a redirection or a word computed at run
  time, one that names an `ANTHROPIC_…` or `CLAUDE_CODE_USE_…` variable anywhere, and one that
  brings a `--settings` file of its own. A seat on another provider's endpoint never takes it.
- Only when the store holds the entry. Presence is asked by name, without the value: the Keychain
  lookup without `-w`, or the entry names the encrypted file keeps in the clear (nothing is
  decrypted). A store without the entry launches the seat exactly as before.
- The record of a seat on a plain launch line keeps the file's recipe, without the word.

The setting `claude-auth` turns it on. It is an owner-signed advised policy at entity, project or
team level, `login` (the default) or `store`; a lower level chooses freely:

    team policy set team claude-auth store --file .agents/team.yaml
    team policy set entity claude-auth store --entity <entity>
    team policy unset team claude-auth --file .agents/team.yaml

`login`, and a team that declares nothing, keeps every Claude Code seat on the CLI's session login
even where the store holds a token. A chain that cannot be read or verified is read as `login`:
the token is handed to a seat only on a `store` word that reads.

[`team doctor`](commands/doctor.md) makes no token claim under `login`. Under `store`, on a machine
where `claude auth status` finds no session login, it says `ok` when the store holds the entry
(and repeats the personal-subscription condition), naming only the seats the launch would hand it
(a Claude seat that takes none still needs the login, and says so), and otherwise names
both fixes: `claude auth login`, or `claude setup-token` with the token kept as
`CLAUDE_CODE_OAUTH_TOKEN`. The token expires, and the store keeps no date doctor could read
without the value: when seats stop signing in, run `claude setup-token` again and replace the
entry.

## Grok command deny settings

The signed team policy `grok-command-deny` accepts `off`, `git`, and `git-and-tests`; it is off
unless declared at team scope. `team policy set team` writes the signed declaration under
`policies:`. Entity, project, and seat declarations are refused.

For Cursor seats launching Grok, each launch and restart adds `Shell(git)` to
`permissions.deny` in `.cursor/cli.json` in the seat's own guarded start folder. `git-and-tests` also adds
`Shell(bun test)`. Existing allow rules, deny rules, and unrelated settings stay in place;
generation refuses malformed settings, and repeating it adds no duplicate. Turning the policy
off contributes no rule and strips no existing deny settings or launch arguments.

For native Grok, the launch receives repeatable arguments: `--deny 'Bash(git)'` and
`--deny 'Bash(git *)'`, plus `--deny 'Bash(bun test)'` and `--deny 'Bash(bun test *)'` for
`git-and-tests`. Arguments are placed before a prompt delimiter and retained on the recorded
recipe. An unsupported or unreadable native launch is refused rather than guessing where an
option value ends. These adapter inputs are tested with synthetic settings. The vendor formats
are described in [Cursor permissions](https://docs.cursor.com/cli/reference/permissions) and
[Grok permissions](https://docs.x.ai/build/features/permissions).

These first-word rules are a guardrail for routine commands. Wrapper commands, aliases, and
absolute executable paths may match differently; these synthetic tests do not measure the
vendors’ matchers. Keep the narrowed Grok sandbox enabled: command denies do not replace its
filesystem restrictions.

Cursor placement requires the same own-folder proof as the launch. It merges through held
directories, refuses links and malformed or oversized files, publishes the whole file, then
verifies it before starting the command. A failure leaves the seat out. The relative-file
adapter must be available: Bun supplies it; Node needs its FFI capability enabled (for example,
`node --experimental-ffi dist/cli.js up`). The published CLI runs on Node: on a normal install,
turning this policy on prevents affected Cursor seats from launching because guarded placement
is unavailable. The default `off` writes nothing. Native Grok's argv placement needs no file
adapter.

The Cursor file remains writable by the seat. It can remove a deny mid-session and loosen its
settings until its next launch or restart regenerates and verifies the file. Native Grok's
required denies are launch arguments; editing a project config cannot remove those arguments.

`team check` reads Cursor's file only in its recorded, guarded launch folder and checks native
Grok's recorded launch arguments. Like launch, it uses a verified registry binding's model when
one governs the seat, and the declared model otherwise. It names the seat and missing rules, or the absence of a safe
recorded folder; it repairs no config. Missing, malformed, linked, or oversized Cursor files
report a gap. Other models and human or stopped seats are left alone.
