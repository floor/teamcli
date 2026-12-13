# team config

Three things: the team's own record, read and edited with `get`, `set`, `unset` and `edit` — what
`.agents/team.yaml` used to hold, before [`team migrate`](migrate.md) moved it into the registry —
keys of the owner's entity record, `<entity>.names.unique`, `<entity>.reminders` and
`<entity>.root`; and the settings registry, printed with `keys`.

## Set seat effort

A team's placed lead can set its declared seats' effort without a card. The Floor main
orchestrator can do the same for Floor teams. The owner can set higher levels the CLI and the
signed `seat-effort-max` policy both allow. The default ceiling is `high`. The owner can set
one ceiling for the whole team or name role ceilings with a value such as
`default=high,builder=medium`. `xhigh` and higher require the owner.

```sh
team config set seats.builder.effort medium --dry-run
team config set seats.builder.effort=medium seats.reviewer.effort=low
team config set --from seat-efforts.yaml --when-idle
team config set seats.builder.effort medium --live
```

The YAML file is a map from `seats.<seat>.effort` to a level. TeamCLI validates the whole batch
before writing and records each change with the caller and the old and new levels. The saved
level applies on the next launch or restore. If the CLI arguments name a single effort,
TeamCLI changes that word in the same write, including when a wrapper precedes the CLI. Adding
an effort word to a wrapper requires proof that the wrapper forwards it. TeamCLI refuses
endpoints that take no effort and leaves CLI-wide defaults alone.

A placed lead can include `effort` in a new `seats.<seat>` object. TeamCLI validates the
ceiling and the CLI’s launch arguments before saving the object and adjusted launch together.
For Antigravity, it can add a suffix to a recognized model ID already passed through an account
wrapper.

A dry run lists a verdict for each requested seat. It exits 1 if any seat is refused. A write
applies the whole batch only after every seat passes validation.

`--when-idle` restarts a seat with its recorded conversation only when its input box is empty
and its pane is idle. TeamCLI lists seats left for a later start. `team status --all` shows the
declared level and the running level when the pane reports one. JSON rows carry both as
`effort_declared` and `effort_running` when either is known.

`--live` saves the same change before asking the running seat to apply it. The profile declares
the available method. A typed selector requires the original launch and CLI on an idle pane
with an empty composer. Only a matching read-back reports `applied live`. A busy or human pane,
an unsupported CLI, or an unreadable outcome reports `saved, not applied`. Use either
`--when-idle` or `--live` on one invocation.

Claude Code applies the effort through its session-only selector. If the attempt fails, the
adapter cancels the selector only while it can prove the pane and the selector. The report
says whether cancellation was confirmed. On a managed Linux Codex
attachment, the next turn carries the saved effort to the app server. The first call can show
`saved, not applied` while that turn is pending. A later call can report the verified read-back.
Codex panes whose launch recorded no attachment to the per-turn relay need one restart. Antigravity,
Grok, Cursor and Muse use restart for effort changes.

## The team's record: get, set, unset, edit

    team config get <path> [--json]
    team config set <path> <value>
    team config unset <path>
    team config edit

A version correction may need its display corrected in the same write. Set both fields for
one named seat together; validation sees the final pair, while its model and launch line stay
as written:

```sh
team config set seats.reviewer.version=6 'seats.reviewer.display=GPT Astra 6' --dry-run
team config set seats.reviewer.version=6 'seats.reviewer.display=GPT Astra 6'
team config get seats.reviewer
```

The same pair can be read with `team config set --from changes.yaml`, optionally with
`--dry-run`. Use dotted paths or a nested map of seat names:

```text
seats.reviewer.version: "6"
seats.reviewer.display: GPT Astra 6
```

```text
seats:
  reviewer:
    version: "6"
    display: GPT Astra 6
```

An invalid pair writes nothing. Versions are identifiers: numeric-looking input keeps every
digit, including `4.10`, and is stored as quoted text. Duplicate fields, different seats and
unrelated fields in the same pair are refused. This is a direct set through the existing
owner, grant or own-team lead admission; it takes no `--request`, `--approval`, `--when-idle`
or `--live`. Use the separate model/version form for a checked launch-model change.

`<path>` is dotted keys into the record. Under a list, a segment names the item by its `name`, or
by its index: `project`, `watch.unread_after`, `seats.lead.model`, `seats.0.cli`. A `set` at the
index one past the last item appends (`rules.<length>`); an index further on is refused. A
`--request` is checked whole first: a path the record cannot take, or a change that would not
validate, is refused before any card is recorded. `<value>` is
read as YAML — a number, `true`, a one-line `[list]` or `{map}` — and otherwise as text.
`edit` opens the record as YAML in `$VISUAL` (else `$EDITOR`, else `vi`), and writes it back when
the editor exits 0 and the edited text validates.

Every write is validated by the team-file validator (the schema at `schema/team.schema.json` and
the rules behind it) before it is stored, and refused whole when it does not validate: nothing is
written. An `edit` that does not validate is kept in its temporary file, and the refusal names it.
`set` and `unset` rewrite only the lines of the key they change, so the record's comments — above
the key, beside it and below it — are kept byte for byte; a comment beside or inside a value the
change removes stays as a comment line where it was. A key a line-by-line change cannot reach
makes the command rewrite the record whole, which does not keep its comments; the command says so
on stderr (`comments_kept: false` in `--json`). `edit` edits the text and keeps the comments it
leaves.
A record the registry holds is written there (`edited_by: config <verb>`);
on the legacy `file` source the team file is written instead.

Successful team-record edits append `record-write` lines through the existing team log writer,
in `.agents/team.log`. Each changed key names the time, caller and caller's team when the roster
resolves it, admitting rule, command and target team. Known seat flags, CLI words and watch or
machine measurements include `old` and `new`; `{ "absent": true }` marks a missing value.
Free text (including models, launch recipes and rules) and every unknown key may contain a secret:
their lines contain the key and `changed: true`, with neither value. Seat paths use names rather
than positions; list order and formatting changes have their own redacted markers. Refused edits
and edits that change nothing append no record-write line. The same reporting covers the team
definition edits made by `add`, `remove`, and a restart lifting or restoring a stopped mark.

Writes are the owner's, from a terminal outside a pane, as editing the file was; `get` is any
caller's. One unset is the exception: a team's `leads` seat clears its own team's stopped mark —
`team config unset seats.<seat>.stopped` — with no card, dev mode on or off, the same seat that
may revive it with `team restart <seat>`. Every other key keeps the owner's door. The change is
validated by the team-file validator before it is stored; the record it stores is the record the
team runs.

Team `rules` and `rules.<index>` require the owner terminal or an owner-signed
`--request` / `--approval` change, whether the team is unsigned, legacy or signed.
Ordinary lead admission does not cover rules. Ordinary seat fields, including `model`, keep
their existing lead admission. Explicit owner-enabled dev/lite lifts and local skeleton
bootstrap remain exceptions; their behavior is unchanged.

| Outcome | Exit |
| --- | --- |
| a value printed, a change written, or nothing to change | 0 |
| the path holds nothing (`get`), cannot be set, the caller is not the owner, or the change does not validate | 1 |
| a bad invocation, no team found, a record that cannot be read, or the editor failed | 2 |

## The entity's and project's records: names, reminders, rules, and root

    team config get <entity>.names.unique [--json]
    team config set <entity>.names.unique <word>
    team config set <entity>.names.unique <word> --general <grant.json> --key <client.key> [--json]
    team config get <entity>.names.auto [--json]
    team config set <entity>.names.auto on|off
    team config get <entity>.names.pool [--json]
    team config set <entity>.names.pool <pool>|<yaml list>
    team config get <entity>.reminders [--json]
    team config set <entity>.reminders <yaml list>
    team config set <entity>.reminders <yaml list> --general <grant.json> --key <client.key> [--json]
    team config get <entity>.rules [--json]
    team config set <entity>.rules <yaml list> [--dry-run] [--json]
    team config get project.<id>.rules [--json]
    team config set project.<id>.rules <yaml list> [--dry-run] [--json]
    team config get @composed.rules [--json]
    team config get <entity>.root [--json]
    team config set <entity>.root <folder> [--dry-run] [--json]
    team config unset <entity>.root [--dry-run] [--json]
    team config get <entity>.worktrees [--json]
    team config set <entity>.worktrees <folder> [--dry-run] [--json]
    team config unset <entity>.worktrees [--dry-run] [--json]

A path whose last segment is `names.unique`, `names.auto`, `names.pool` or `reminders` names one key of an entity's own
entry, not the team's record. Both live with the rest of the entry in the owner's entities file
(`~/.config/team/entities.yaml`), and the form reads no team, so it runs outside a checkout and
the entity name may itself carry dots (the last segment is the key). Likewise, `<entity>.rules`
reads or writes the entity-wide standing rules in `~/.config/team/entities.yaml`, and
`project.<id>.rules` (or `projects.<id>.rules`) reads or writes the project-wide standing rules in
`~/.config/team/projects.yaml`. Passing `--dry-run` to `set` prints the planned change without
writing to disk. `team config get @composed.rules` prints the composed rules (entity, home project,
and team) with their origin headings; the `@` path is reserved for that view (no entity name can
start with `@`) and takes no `set` or `unset`, so an entity or project named `composed` keeps
`composed.rules` for its own stored rules.

`<entity>.root` is the folder the entity's repositories sit directly under on this machine — an
absolute path or `~/…`, of letters, digits and `/ . _ - @ +` only (after a leading `~/`), never the filesystem's root,
the home or a folder above it — which a team file names as `{root}`
([the team file's reference](../team-file.md#the-entitys-projects-root-root)). It is the machine's
own word, never derived from the home: a set writes it as given (a trailing slash dropped) and
says the folder it reads as, and on a fresh machine it creates the entity's entry, and the entities
file, which no other key of this form does; a
relative path, the filesystem's root, or a path that writes `{root}` itself is refused and nothing
is written. `unset` removes it, after which a team of the entity that writes `{root}` is refused
until one is set again. `get --json` adds the folder it reads as (`resolved`). A path whose first
segment is a section of the team's own record (`seats.root` is a seat named `root`) stays the
team's. A set says on stderr the folder the entity's teams now read `{root}` as.

`<entity>.worktrees` is the folder the entity's worktrees sit in on this machine, which a team file
names as `{worktrees}`; unset, it is `<root>/worktrees`. It takes the same values, the same
refusals and the same door as `<entity>.root`, and `unset` puts it back to `<root>/worktrees`.

`<entity>.names.unique` says how far apart seat nicknames stay — `entity` (the default, across
every team of the entity), `project` (within one project), `team` (within one team) or `off`.
[`team init`](init.md) and the nicknames `team config set` places on a seat's label read it.

`<entity>.names.auto` (`on`, the default, or `off`) says whether a seat with no nickname is handed
one at `team add` and `team up`, and `<entity>.names.pool` where it comes from: `greek-myth` (the
built-in pool, the default) or a one-line YAML list of names, read in order — `[Ada, Grace]`. A
pool word that names no built-in pool, a list item a nickname cannot be, or an auto word other than
`on` and `off` is refused, and nothing is written. Neither has an unset: set the default instead.
See [Names handed out](../team-file.md#names-handed-out) and [`team names fill`](names.md).

`<entity>.reminders` is the list [`team daemon`](daemon.md) fires: one YAML list of reminders,
each a `name`, at least one `at` time and the seats it addresses `to`, with an optional `zone`,
`catchUp` and `text`. The value is one-line YAML and must be a list; `[]` clears the entity's
reminders, and there is no unset. The list is held to the daemon's own parser on the exact text
that would be written: a bad field, a missing text, an address that is not `<seat>@<team>`, or a
name another entity already holds refuses the write with the parser's own sentence, and nothing
is written. A problem the file already carried on another entity never blocks the write; one on
the entity being written does, whatever the file carried before, because the stored text must be
one the daemon reads whole.

The form edits that one key of an entry the file already declares: it creates no entry, keeps
every other line (comments included) and writes nothing else; a word outside the four is refused
with the four named before any file is opened. `get` is any caller's and prints what the entry
spells — a word the check does not spell is printed as the file has it, with a note on stderr that
the default is in force.

A set is the owner's, at a terminal, or a seat's under the owner's general grant: 0.5.10 admits a
wildcard grant only, so one that lists entities is not supported in this release, and the grant's
operations must admit `config`. The charter is the owner's word for one folder and does not reach
it. The owner's signed answer is the third way, for every entity key and for a project's rules:
`--request [--reason <text>]` records the exact `set` or `unset` for the owner seat, and
`--approval <request-id>` applies it once the owner has answered. The answer binds the entities
file's folder, the entity and every word of the change; it is checked first, the write is then
tried with nothing written, and only a write that would go through (or that finds the value
already in place) spends it, so a write refused for a missing entry keeps the answer for a
corrected run. The write is planned, the answer spent and the planned text written under the
file's one lock, so a file that changes in between cannot spend an answer for a write that is
then refused. The owner's card names the exact change: set or unset, the key, the value in full
and the file. An entity's record is answered once or denied: `always` is refused, and no
standing rule ever admits one. A project's rules through an answer name the project by its id
(`project.<id>.rules`), never its display name, and the write under the lock requires that id. `--request` and `--approval` take no `get`, never go together, and never go
with `--general`. On a machine whose owner seat is pinned from another machine this is the only
way, and the request is carried with `team approvals export`.

| Outcome | Exit |
| --- | --- |
| the key printed, set, or already written | 0 |
| the caller is neither the owner nor admitted by the grant or an answer, an answer is refused, the word is not one of the four, a reminder list the parser refuses, or the file declares no such entry or key | 1 |
| the invocation is not one of the forms, or the entities file cannot be read | 2 |

## The settings registry: keys

The settings registry: which settings TeamCLI knows, the levels each may be set at, what each
accepts, its release default, the policy that governs it, and when a change takes effect. The
command reads the registry and the filesystem does not answer it; it is the reference a `team
settings` value is read against, and it writes nothing.

Settings are values; policies are limits. A setting never loosens a policy: the `model` a seat may
be set to is bounded by the `allowed-models` policy, and a `delivery_order` may only tighten the
order in force. The registry names the policy on each row so the two can be told apart.

## Synopsis

    team config keys [<level>] [--json]

## The keys

| Key | Level | Accepts | Default | Governed by | Applies |
| --- | --- | --- | --- | --- | --- |
| `model` | seat | a model the seat's profile and the `allowed-models` policy accept | unset | `allowed-models` | the CLI's next start: a restart that resumes |
| `effort` | seat | one of the CLI profile's effort levels | unset | `seat-effort-max` | the CLI's next start: a restart that resumes |
| `nickname` | seat | unique in the team, never `lead` | unset | — | at once |
| `delivery_order` | seat | delivery legs, tighten only | the team's order, else `typed, drop` | `delivery-order` | at once |
| `human` | seat | true or false | false | — | at once |
| `desktop_control` | team, seat | true or false | true | — | the CLI's next start: a restart that resumes |

`restart that resumes` is what `team restart` does for a CLI that keeps its session: the value is
handed to the CLI at its next start. `at once` is a value TeamCLI reads on its next command with no
restart.

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `<level>` | `entity`, `project`, `team` or `seat` | list only the keys a setting may be made at that level; a level with no registered keys prints that in one line |
| `--json` | — | print a JSON document (`format: 1`, `level`, `keys`), one entry per key with `levels`, `type`, `allowed`, `default`, `governed_by` and `applies` |
| `--help`, `-h` | — | the usage, and exit 0 |

## Exit codes

| Exit | When |
| --- | --- |
| 0 | the registry was listed |
| 2 | the invocation is not one of the command's forms |

## Example

```console
$ team config keys ; echo "exit $?"
  KEY              LEVELS      ALLOWED                                                          DEFAULT      GOVERNED BY      APPLIES
  model            seat        a model the seat's profile and the allowed-models policy accept  -            allowed-models   restart that resumes
  effort           seat        one of the CLI profile's effort levels                           -            seat-effort-max  restart that resumes
  nickname         seat        unique in the team, never lead                                   -            -                at once
  delivery_order   seat        delivery legs, tighten only                                      typed, drop  delivery-order   at once
  human            seat        true or false                                                    false        -                at once
  desktop_control  team, seat  true or false                                                    true         -                restart that resumes
exit 0
```

`desktop_control` is the one key a team may also set (see
[`desktop_control`](../team-file.md#desktop_control)); every other key is a seat key, so `team`
lists only it:

```console
$ team config keys team ; echo "exit $?"
  KEY              LEVELS      ALLOWED        DEFAULT  GOVERNED BY  APPLIES
  desktop_control  team, seat  true or false  true     -            restart that resumes
exit 0
```

`--json` carries the same fields:

```console
$ team config keys seat --json ; echo "exit $?"
{
  "schema": {
    "name": "team.config-keys",
    "version": 1
  },
  "format": 1,
  "level": "seat",
  "keys": [
    {
      "key": "model",
      "levels": [
        "seat"
      ],
      "type": "model",
      "allowed": "a model the seat's profile and the allowed-models policy accept",
      "default": null,
      "governed_by": "allowed-models",
      "applies": "restart-resume"
    },
    {
      "key": "effort",
      "levels": [
        "seat"
      ],
      "type": "effort",
      "allowed": "one of the CLI profile's effort levels",
      "default": null,
      "governed_by": "seat-effort-max",
      "applies": "restart-resume"
    },
    {
      "key": "nickname",
      "levels": [
        "seat"
      ],
      "type": "nickname",
      "allowed": "unique in the team, never lead",
      "default": null,
      "governed_by": null,
      "applies": "at-once"
    },
    {
      "key": "delivery_order",
      "levels": [
        "seat"
      ],
      "type": "order",
      "allowed": "delivery legs, tighten only",
      "default": [
        "typed",
        "drop"
      ],
      "governed_by": "delivery-order",
      "applies": "at-once"
    },
    {
      "key": "human",
      "levels": [
        "seat"
      ],
      "type": "boolean",
      "allowed": "true or false",
      "default": false,
      "governed_by": null,
      "applies": "at-once"
    },
    {
      "key": "desktop_control",
      "levels": [
        "team",
        "seat"
      ],
      "type": "boolean",
      "allowed": "true or false",
      "default": true,
      "governed_by": null,
      "applies": "restart-resume"
    }
  ]
}
exit 0
```
