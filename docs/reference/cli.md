# CLI reference

Generated from `contract/cli.json` by `scripts/contract.ts`. This file is checked in; `bun run contract:check` builds both from the command definitions and fails when either copy differs.

## `team`

Hidden: no

Usage:

    team <command> [options]

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--about` | no | no | no |
| `--help` | no | no | no |
| `--json` | no | no | yes |
| `--version` | no | no | no |
| `-V` | no | no | yes |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `command` | no | no |

## `ack`

Hidden: no

Usage:

    team ack <id> [--json]
    team ack --seat <seat> --older-than <dur> [--dry-run] [--json]

### Who may run it

`owner-or-own-team` — marking a message read is the record's addressee on its own pane, or the owner: the signed receipt is the same gate team messages writes, and it never reaches another seat's folder

A run with no terminal is refused: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--older-than` | yes | no | no |
| `--seat` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | yes | no |

## `add`

Hidden: no

Usage:

    team add <name> [--like <seat> | --preset <preset> | --recipe <recipe>] [--model <model>] [--effort <effort>] [--dry-run] [--session <name>] [--file <path>] [--json]
    team add <name> --cli <cli> --model <model> [--vendor <vendor>] [--version <version>] [--role <role>] [--access <access>] [--dry-run] [--json]
    team add --temporary --like <seat> --until <result:path|merged:branch> [--worktree <task>] [--model <model>] [--effort <effort>] [--dry-run] [--session <name>] [--file <path>] [--json]
    team add <name> [--like <seat>] --client <grant-file> --key <client-key> --team <team> [--dry-run] [--json]
    team add --temporary --like <seat> --until <result:path|merged:branch> --client <grant-file> --key <client-key> --team <team> [--dry-run] [--json]
    team add <name> [--like <seat>] --request [--reason <text>] [--json]
    team add <name> [--like <seat>] --approval <request-id> [--dry-run] [--json]
    team add <name> --machine <node> --team <team> [--like <seat>] [--preset <preset>] [--recipe <recipe>] [--vendor <vendor>] [--model <model>] [--version <version>] [--role <role>] [--access <access>] [--effort <effort>] [--worktree <task>] [--temporary] [--until <condition>] [--dry-run] [--json]

### Who may run it

`owner-only` — adding a seat is the owner's in 0.5.0, where no `agree` or `grant` holders stand

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--access` | yes | no | no |
| `--approval` | yes | no | no |
| `--cli` | yes | no | no |
| `--client` | yes | no | no |
| `--dry-run` | no | no | no |
| `--effort` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--like` | yes | no | no |
| `--machine` | yes | no | no |
| `--model` | yes | no | no |
| `--preset` | yes | no | no |
| `--reason` | yes | no | no |
| `--recipe` | yes | no | no |
| `--request` | no | no | no |
| `--role` | yes | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `--temporary` | no | no | no |
| `--until` | yes | no | no |
| `--vendor` | yes | no | no |
| `--version` | yes | no | no |
| `--worktree` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | yes | no |

## `agents`

Hidden: no

Usage:

    team agents prune [--apply] [--json]

### Who may run it

`any-caller` — the listing reads the machine agent registry and the team registry and changes nothing, so any caller reads it; --apply retires a record no roster names, and that write is the owner's, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `prune`

Hidden: no

Usage:

    team agents prune [--apply] [--json]

#### Who may run it

`any-caller` — the only verb: the listing changes nothing and is any caller's, and --apply retires the records it lists and is the owner's, from a terminal outside herdr

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--apply` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `alarms`

Hidden: no

Usage:

    team alarms export [--json]
    team alarms ack <id...> [--json]
    team alarms pull [--node <name>] [--from <ssh-target>] [--json]
    team alarms list [--json]

### Who may run it

`any-caller` — the verbs move alarms between machines for the entity's orchestrator: export and ack refuse a seat, so no seat reads or silences its own team's alarms; pull writes only alarms whose signature verifies against the pinned machine key

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `ack`

Hidden: no

Usage:

    team alarms ack <id...> [--json]

#### Who may run it

`any-caller` — it marks alarms another machine took; the command refuses a seat, so a seat cannot silence its own team's alarms

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id...` | no | no |

### `export`

Hidden: no

Usage:

    team alarms export [--json]

#### Who may run it

`any-caller` — it prints the alarms this machine keeps for an entity orchestrator on another machine and changes nothing but the read time; the command refuses a seat

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `list`

Hidden: no

Usage:

    team alarms list [--json]

#### Who may run it

`any-caller` — read-only listing of pulled alarms recorded on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `pull`

Hidden: no

Usage:

    team alarms pull [--node <name>] [--from <ssh-target>] [--json]

#### Who may run it

`any-caller` — it reads another machine's alarm outbox over this user's own ssh access and writes only alarms whose signature verifies against the pinned machine key, as runtime records in the project grand orchestrator's or entity orchestrator's mailbox

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--from` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--node` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `analyse`

Hidden: no

Usage:

    team analyse [<path>] [--json]

### Who may run it

`any-caller` — the command runs its own analyser gate before any project file or git history is read: only the owner or a seat named in the owner's analyser setting for the target scope is admitted, and a public-only analyser is refused on a non-public project

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `path` | yes | no |

## `answer`

Hidden: no

Usage:

    team answer <seat> trust [--session <name>] [--file <path>] [--json]
    team answer <seat> question [--session <name>] [--file <path>] [--json]
    team answer <seat> <option> --notice <id> [--session <name>] [--file <path>] [--json]

Literal: `question`, `trust`

### Who may run it

`pane-authority` — a key into another agent's pane belongs to the pane's lead, a seat above it, or the owner's word for that case; trust, login and security prompts to the owner's alone — pane authority is its own gate, and this map admits no one to it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--notice` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |
| `option` | yes | no |

## `approvals`

Hidden: no

Usage:

    team approvals list [--json]
    team approvals details <id> [--json]
    team approvals withdraw <id> [--json]
    team approvals revoke <id...> [--json]
    team approvals revoke <id...> --request [--reason <text>] [--json]
    team approvals revoke <id...> --approval <request-id> [--json]
    team approvals export <id> --out <file> [--json]
    team approvals sign --from <file> --out <file> [--answer <oui|always|non>] [--signer <name>] [--assertion <file>] [--json]
    team approvals answer --from <file> [--json]

### Who may run it

`any-caller` — listing approval rules reads the owner's folder and changes nothing; revoking one is the owner's, or an owner-seat answer for that revoke

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `answer`

Hidden: no

Usage:

    team approvals answer --from <file> [--json]

#### Who may run it

`any-caller` — it records an answer carried from another machine, and only one that verifies against this machine's pinned owner seat and is bound to a request of this machine; the command still runs with --approval and is checked again there

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `details`

Hidden: no

Usage:

    team approvals details <id> [--json]

#### Who may run it

`any-caller` — the details read one recorded request and its audit entries and write nothing; they print what the card deliberately leaves out

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |

### `export`

Hidden: no

Usage:

    team approvals export <id> --out <file> [--json]

#### Who may run it

`any-caller` — it writes a waiting request of a machine whose owner seat is pinned to a file; the request grants nothing until the owner signs an answer on the machine that holds the signers

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--out` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |

### `list`

Hidden: no

Usage:

    team approvals list [--json]

#### Who may run it

`any-caller` — the list reads team-create and owner-action always rules and writes nothing

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `revoke`

Hidden: no

Usage:

    team approvals revoke <id...> [--json]
    team approvals revoke <id...> --request [--reason <text>] [--json]
    team approvals revoke <id...> --approval <request-id> [--json]

#### Who may run it

`owner-only` — removing an always rule is the owner's, from a terminal outside herdr or by an owner-seat answer for that revoke

A run with no terminal is refused: only the owner runs this, from a terminal outside herdr

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id...` | no | no |

### `sign`

Hidden: no

Usage:

    team approvals sign --from <file> --out <file> [--answer <oui|always|non>] [--signer <name>] [--assertion <file>] [--json]

#### Who may run it

`any-caller` — an agent may start it, but the answer is written only once the owner signs it (on the owner's device, or with a passkey); the request it answers runs only on the machine it names

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--answer` | yes | no | no |
| `--assertion` | yes | no | no |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--out` | yes | no | no |
| `--signer` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `withdraw`

Hidden: no

Usage:

    team approvals withdraw <id> [--json]

#### Who may run it

`seat-only` — the command proves the caller is the recorded request's own team lead on its recorded pane, and only withdraws that lead's unanswered card

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |

## `archive`

Hidden: no

Usage:

    team archive [--out <folder>] [--keep-running] [--dry-run] [--wait] [--abandon] [--session <name>] [--file <path>]
    team archive --seat <seat> --older-than <dur> [--dry-run] [--file <path>]

### Who may run it

`owner-or-leads` — `stop` first, as `down`, then a move of the team's own state; `--out` stays the owner's

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--abandon` | no | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--keep-running` | no | no | no |
| `--key` | yes | no | no |
| `--older-than` | yes | no | no |
| `--out` | yes | no | no |
| `--seat` | yes | no | no |
| `--session` | yes | no | no |
| `--wait` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `ask-show`

Hidden: no

Usage:

    team ask-show <request_id> --ask <path> --marker <path> --key <path> [--json]

### Who may run it

`any-caller` — it verifies signed ask and marker files under a key the caller already holds: no team file, no seat and no terminal is read

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--ask` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--marker` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `request_id` | no | no |

## `batch`

Hidden: no

Usage:

    team batch --request --do <command> [--json]
    team batch --approval <request-id> [--dry-run] [--json]

### Who may run it

`any-caller` — it records several owner-seat actions as one request, or runs a batch the owner seat already signed; it does not grant, change owner-signers, or change approval-mode

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--do` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `brief`

Hidden: no

Usage:

    team brief rollout [--apply] [--seat <seat>] [--session <session>] [--file <path>] [--json]
    team brief prune [--apply] [--json]

### Who may run it

`team-read` — the rollout plan reads the team's seats and their delivery claims: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; --file and --session are the owner's alone, and --apply delivers the general seat brief to the team's live seats. The prune verb is seat-only, and its own row says so

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `prune`

Hidden: no

Usage:

    team brief prune [--apply] [--json]

#### Who may run it

`seat-only` — a retry marker is one seat's mailbox: the seat the team declares, on the pane the state records for it, and never the owner; the dry run changes nothing, and --apply removes only that seat's launch-brief retry markers

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--apply` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `rollout`

Hidden: no

Usage:

    team brief rollout [--apply] [--seat <seat>] [--session <session>] [--file <path>] [--json]

#### Who may run it

`team-read` — the plan is read by the owner, a seat the read gate places on its recorded pane, or an approved delegate pane, and --apply writes only the seat's claim and its signed drop

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--apply` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--seat` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `broker`

Hidden: no

Usage:

    team broker

### Who may run it

`owner-only` — the broker reads the tracker credential from the owner's keychain, one per clone, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `bus`

Hidden: no

Usage:

    team bus
    team bus --request [--reason <text>]
    team bus --approval <request-id>

### Who may run it

`owner-or-leads` — the bus reconciles the project's event log, one per clone: the owner from a terminal outside herdr, or a seat that holds `leads` from its own pane

A run with no terminal is refused: only the owner or a `leads` seat runs this, from a terminal outside herdr or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--inherited` | yes | no | yes |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `check`

Hidden: no

Usage:

    team check [--session <name>] [--file <path>] [--repair] [--close-orphans] [--json]
    team check <ref> [--pr <file>] [--since <ref>] [--file <path>]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--close-orphans` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--pr` | yes | no | no |
| `--repair` | no | no | no |
| `--session` | yes | no | no |
| `--since` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `ref` | yes | no |

## `checkpoint`

Hidden: no

Usage:

    team checkpoint <seat> [--session <name>] [--file <path>] [--json]

### Who may run it

`owner-or-leads` — recording a standing checkpoint ask for a seat: the owner or `leads`, as `restart`

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `client`

Hidden: no

Usage:

    team client keygen --out <dir> [--json]
    team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --request [--reason <text>] [--json]
    team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --approval <id> [--json]
    team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --via <grant.json> --key <client.key> [--json]
    team client bridge --client <grant-file> --key <client.key> --sink <sink.json> --state <dir> [--from <latest|reply-id>] [--once] [--ping]
    team client bridge --status --state <dir> [--json]

### Who may run it

`any-caller` — its one verb writes a fresh app key pair and reads no team file, seat or terminal: the key is the caller's own, and only the owner's signed grant makes it authoritative

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `bridge`

Hidden: no

Usage:

    team client bridge --client <grant-file> --key <client.key> --sink <sink.json> --state <dir> [--from <latest|reply-id>] [--once] [--ping]
    team client bridge --status --state <dir> [--json]

#### Who may run it

`any-caller` — it reads only the inbox of the client whose owner-signed grant and key it is handed, refuses inside a team pane, and writes to the sink that client configured: the grant, not the caller, is the authority

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--client` | yes | no | no |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--once` | no | no | no |
| `--ping` | no | no | no |
| `--sink` | yes | no | no |
| `--state` | yes | no | no |
| `--status` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `general-grant`

Hidden: no

Usage:

    team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --request [--reason <text>] [--json]
    team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --approval <id> [--json]
    team client general-grant --to <client-id> --public-key <client.pub> [--entities <a,b|*>] [--ops <list|all|*>] [--may-issue] [--days <n>] --via <grant.json> --key <client.key> [--json]

#### Who may run it

`any-caller` — the owner issues only through the owner seat (a verified Touch ID signature), and a holder issues only from a verified general grant, never to itself and never wider: the signatures, not the caller, are the authority

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--days` | yes | no | no |
| `--entities` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--may-issue` | no | no | no |
| `--ops` | yes | no | no |
| `--public-key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--to` | yes | no | no |
| `--via` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `keygen`

Hidden: no

Usage:

    team client keygen --out <dir> [--json]

#### Who may run it

`any-caller` — it writes a fresh app key pair into a directory the caller names, and reads no team file, seat or terminal: the key is the caller's own, and only the owner's signed grant makes it authoritative

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--out` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `commits`

Hidden: no

Usage:

    team commits check <ref> [--since <ref>] [--file <path>] [--json]

### Who may run it

`any-caller` — it reads the commit range and the ledger only, from any folder, and asks for no session and no terminal

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `check`

Hidden: no

Usage:

    team commits check <ref> [--since <ref>] [--file <path>] [--json]

#### Who may run it

`any-caller` — the check reads the commit range and the ledger only, from any folder, and asks for no session and no terminal

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--since` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `ref` | no | no |

## `config`

Hidden: no

Usage:

    team config keys [<level>] [--json]
    team config get <path> [--json]
    team config export [--apply]
    team config set <path> <value>
    team config set <effort-path> <level> [--dry-run] [--when-idle | --live] [--json]
    team config set <assignment> [<more-assignments>] [--dry-run] [--when-idle | --live] [--json]
    team config set --from <yaml> [--dry-run] [--when-idle | --live] [--json]
    team config unset <path>
    team config set <path> <value> --request [--reason <text>] [--json]
    team config set <path> <value> --approval <request-id> [--json]
    team config unset <path> --request [--reason <text>] [--json]
    team config unset <path> --approval <request-id> [--json]
    team config set <path> <value> --general <grant.json> --key <client.key> [--json]
    team config unset <path> --general <grant.json> --key <client.key> [--json]
    team config edit
    team config set seats.<seat>.<key> <value> --machine <node> --team <team> [--dry-run] [--json]
    team config set <entity-folder-key> <absolute-path> --machine <node> [--dry-run] [--json]
    team config set <assignment> [<more-assignments>] --machine <node> --team <team> [--dry-run] [--json]

### Who may run it

`any-caller` — with no subcommand it only prints its usage; each subcommand carries its own gate: keys and get read and change nothing, set, unset and edit are the owner's

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `edit`

Hidden: no

Usage:

    team config edit

#### Who may run it

`owner-only` — the team's record is the owner's: editing it is the owner's act, as editing the team file was, from a terminal outside herdr

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `export`

Hidden: no

Usage:

    team config export [--apply]

#### Who may run it

`owner-or-leads` — the owner or a placed lead copies the authoritative record to its own checkout without editing the registry

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--apply` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `get`

Hidden: no

Usage:

    team config get <path> [--json]

#### Who may run it

`any-caller` — it prints one value of the team's record and changes nothing, as reading the team file did

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `path` | no | no |

### `keys`

Hidden: no

Usage:

    team config keys [<level>] [--json]

#### Who may run it

`any-caller` — the listing reads the settings registry only: no team, seat or terminal is read

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `level` | yes | no |

### `set`

Hidden: no

Usage:

    team config set <path> <value>
    team config set <effort-path> <level> [--dry-run] [--when-idle | --live] [--json]
    team config set <assignment> [<more-assignments>] [--dry-run] [--when-idle | --live] [--json]
    team config set --from <yaml> [--dry-run] [--when-idle | --live] [--json]
    team config set <path> <value> --request [--reason <text>] [--json]
    team config set <path> <value> --approval <request-id> [--json]
    team config set <path> <value> --general <grant.json> --key <client.key> [--json]
    team config set seats.<seat>.<key> <value> --machine <node> --team <team> [--dry-run] [--json]
    team config set <entity-folder-key> <absolute-path> --machine <node> [--dry-run] [--json]
    team config set <assignment> [<more-assignments>] --machine <node> --team <team> [--dry-run] [--json]

#### Who may run it

`owner-only` — the team's record, and an entity's record in the owner's entities file, are the owner's: editing either is the owner's act, as editing the team file was, from a terminal outside herdr, or the owner's signed answer to that exact edit (`--request`, `--approval`)

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--live` | no | no | no |
| `--machine` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--team` | yes | no | no |
| `--when-idle` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `path` | yes | no |
| `value` | yes | no |
| `effort-path` | yes | no |
| `level` | yes | no |
| `assignment` | yes | no |
| `more-assignments` | yes | no |
| `seats.<seat>.<key>` | yes | no |
| `entity-folder-key` | yes | no |
| `absolute-path` | yes | no |

### `unset`

Hidden: no

Usage:

    team config unset <path>
    team config unset <path> --request [--reason <text>] [--json]
    team config unset <path> --approval <request-id> [--json]
    team config unset <path> --general <grant.json> --key <client.key> [--json]

#### Who may run it

`owner-only` — the team's record, and an entity's record in the owner's entities file, are the owner's: editing either is the owner's act, as editing the team file was, from a terminal outside herdr, or the owner's signed answer to that exact edit (`--request`, `--approval`)

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `path` | no | no |

## `conformance-adapter`

Hidden: yes

Usage: none

### Who may run it

`any-caller` — the hidden port answers classify and yaml requests on stdin: it reads no team file and asks for no caller

### Flags

None.

### Positionals

None.

## `daemon`

Hidden: no

Usage:

    team daemon status [--json]
    team daemon run [--root <folder>] [--started-by <source>] [--presence] [--watch] [--send-server]
    team daemon install [--home <folder>] [--root <folder>] [--presence] [--watch] [--send-server] [--no-presence] [--no-watch] [--no-send-server] [--dry-run] [--request] [--reason <text>] [--approval <request-id>] [--json]
    team daemon restart [--dry-run] [--json]
    team daemon refresh --machine <node> [--dry-run] [--json]
    team daemon uninstall [--home <folder>] [--request] [--reason <text>] [--approval <request-id>] [--json]
    team daemon fault-watch --root <folder> --route <routeId> [--dry-run] [--json]
    team daemon restore [--team <name>] [--dry-run] [--json]

### Who may run it

`owner-only` — the one machine daemon is the owner's: install, restart, uninstall and run are gated to the owner, or to a verified general grant for install and restart, or to the owner's signed answer to that exact install or uninstall, and the system service manager's no-terminal start is the owner's own login session

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--inherited` | yes | no | yes |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `chores`

Hidden: yes

Usage: none

#### Who may run it

`owner-only` — the hidden child start is the daemon's own act: the daemon starts its chores children through their own program entry, and this verb is the same start with the whole command table loaded, so it runs only from the daemon's one-use token — never from a seat or a pane, and the owner's terminal is the one interactive caller the row admits while the token still decides inside

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `fault-watch`

Hidden: no

Usage:

    team daemon fault-watch --root <folder> --route <routeId> [--dry-run] [--json]

#### Who may run it

`owner-only` — the diagnostic asks the running daemon to end one hosted run under the install/uninstall admission: the owner, or the owner's dev-mode admission for a placed lead; it starts, stops and kills no process

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--root` | yes | no | no |
| `--route` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `install`

Hidden: no

Usage:

    team daemon install [--home <folder>] [--root <folder>] [--presence] [--watch] [--send-server] [--no-presence] [--no-watch] [--no-send-server] [--dry-run] [--request] [--reason <text>] [--approval <request-id>] [--json]

#### Who may run it

`owner-only` — registering the user service unit is the owner's act; a verified general grant whose ops name `daemon`, the owner's dev-mode admission for a placed lead, or the owner's signed answer to that exact install (`--request`, `--approval`) are the other ways

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--home` | yes | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--no-presence` | no | no | no |
| `--no-send-server` | no | no | no |
| `--no-watch` | no | no | no |
| `--presence` | no | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--root` | yes | no | no |
| `--send-server` | no | no | no |
| `--watch` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `refresh`

Hidden: no

Usage:

    team daemon refresh --machine <node> [--dry-run] [--json]

#### Who may run it

`any-caller` — only the placed entity main orchestrator runs it, forwarding `team remote-main daemon-refresh` over ssh to a machine listed in the entity's alarm-sources policy

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `restart`

Hidden: no

Usage:

    team daemon restart [--dry-run] [--json]

#### Who may run it

`owner-only` — restarting the daemon the installed unit runs is the owner's act; a verified general grant whose ops name `daemon`, or the owner's dev-mode admission for a placed lead, is the other way; the restart writes nothing

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `restore`

Hidden: no

Usage:

    team daemon restore [--team <name>] [--dry-run] [--json]

#### Who may run it

`owner-only` — running a reboot-restore pass is the owner's act under the daemon gate (the owner, or the owner's dev-mode admission for a placed lead); --dry-run inspects the plan and changes nothing for any caller

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `run`

Hidden: no

Usage:

    team daemon run [--root <folder>] [--started-by <source>] [--presence] [--watch] [--send-server]

#### Who may run it

`owner-only` — starting the one machine daemon is the owner's, or the system service manager starting it in the owner's login session; a seat or a pane never starts it

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--presence` | no | no | no |
| `--root` | yes | no | no |
| `--send-server` | no | no | no |
| `--started-by` | yes | no | no |
| `--watch` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `status`

Hidden: no

Usage:

    team daemon status [--json]

#### Who may run it

`any-caller` — the status reading is one health probe over the machine socket and reads no team file and no secret

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `uninstall`

Hidden: no

Usage:

    team daemon uninstall [--home <folder>] [--request] [--reason <text>] [--approval <request-id>] [--json]

#### Who may run it

`owner-only` — removing the user service unit is the owner's act; the owner's dev-mode admission for a placed lead, or the owner's signed answer to that exact removal (`--request`, `--approval`), are the other ways

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--home` | yes | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `delegate`

Hidden: no

Usage:

    team delegate <session/pane> --commands <act,...> [--dry-run] [--json]

### Who may run it

`owner-only` — a standing grant with a command list, written against this map: the owner's

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--commands` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `session/pane` | no | no |

## `development-mode`

Hidden: no

Usage:

    team development-mode [--json]
    team development-mode set <local-fast|pr-per-change|off> [--show] [--dry-run] [--json]
    team development-mode set <local-fast|pr-per-change|off> --request [--reason <text>] [--json]
    team development-mode set <local-fast|pr-per-change|off> --approval <request-id> [--json]

### Who may run it

`any-caller` — it reads the machine development mode and, with `--show` or `--dry-run`, prints the owner-authorization fingerprint for the switch; it changes nothing and asks for no team file, seat or terminal

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `set`

Hidden: no

Usage:

    team development-mode set <local-fast|pr-per-change|off> [--show] [--dry-run] [--json]
    team development-mode set <local-fast|pr-per-change|off> --request [--reason <text>] [--json]
    team development-mode set <local-fast|pr-per-change|off> --approval <request-id> [--json]

#### Who may run it

`owner-only` — the owner alone switches the machine development mode, from a terminal outside herdr, or with the existing out-of-band owner-authorization token for exactly this machine, mode and prior generation; the switch is signed with the owner key and logged

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--show` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `local-fast\|pr-per-change\|off` | no | no |

## `doctor`

Hidden: no

Usage:

    team doctor [--session <name>] [--file <path>] [--login] [--jules] [--json]

### Who may run it

`any-caller` — the report changes nothing; the owner alone gets the budget checks, and every other caller gets the same report without them

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--jules` | no | no | no |
| `--key` | yes | no | no |
| `--login` | no | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `done`

Hidden: no

Usage:

    team done <taskId> [--seat <name>] [--summary <text>] [--file <path>] [--json]

### Who may run it

`owner-or-own-team` — a placed seat of this team records completion for itself, and a lead or the owner may pass --seat for any declared seat of this team

A run with no terminal is refused: only the owner or a placed seat of this team runs this, from a terminal outside the pane host or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--seat` | yes | no | no |
| `--summary` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `taskId` | no | no |

## `down`

Hidden: no

Usage:

    team down [<seat>] [--dry-run] [--wait] [--abandon] [--stop-unlaunched] [--session <name>] [--file <path>] [--json]
    team down --seat <seat> [--dry-run] [--wait] [--abandon] [--file <path>] [--json]
    team down --team <team> [<seat> | --seat <seat>] [--dry-run] [--wait] [--json]
    team down --machine <machine> --team <team> [<seat> | --seat <seat>] [--wait] [--dry-run] [--json]
    team down <seat> --self [--json]
    team down --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--wait] [--abandon] [--json]
    team down --request [--reason <text>] [--dry-run] [--wait] [--json]
    team down --approval <request-id> [--dry-run] [--wait] [--abandon] [--json]

### Who may run it

`owner-or-leads` — `stop`: the owner or `leads` for its own team, and the owner may always stop

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--abandon` | no | no | no |
| `--approval` | yes | no | no |
| `--client` | yes | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--seat` | yes | no | no |
| `--self` | no | no | no |
| `--session` | yes | no | no |
| `--stop-unlaunched` | no | no | no |
| `--team` | yes | no | no |
| `--wait` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |

## `drops`

Hidden: no

Usage:

    team drops [--follow] [--json]
    team drops --read --seat <seat> [--session <session>] [--epoch <run_id>] [--id <id>] [--due]
    team drops archive [--dry-run] [--json]
    team drops archive --unread [--seat <seat>] [--json]

### Who may run it

`seat-only` — a drop folder is one seat's mailbox: the seat the team declares, on the pane the state records for it, and never the owner; --read is the launch line's own invocation and asks for no caller

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--due` | no | no | no |
| `--epoch` | yes | no | no |
| `--follow` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--id` | yes | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--read` | no | no | no |
| `--seat` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `archive`

Hidden: no

Usage:

    team drops archive [--dry-run] [--json]
    team drops archive --unread [--seat <seat>] [--json]

#### Who may run it

`team-change` — the owner, the orchestrator or the operator archives every seat folder; a seat on its own pane archives only its own

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--seat` | yes | no | no |
| `--unread` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `envelope`

Hidden: no

Usage:

    team envelope sign --entity <entity> --dry-run [--json]
    team envelope sign --entity <entity> --request [--reason <text>] [--json]
    team envelope sign --entity <entity> --approval <request-id> [--json]

### Who may run it

`admission` — any caller may inspect entity envelopes with --dry-run or record an owner approval card with --request; --approval requires the signed, single-use owner answer and unchanged targets. The command's owner-action gate decides, and this map admits no one to it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `sign`

Hidden: no

Usage:

    team envelope sign --entity <entity> --dry-run [--json]
    team envelope sign --entity <entity> --request [--reason <text>] [--json]
    team envelope sign --entity <entity> --approval <request-id> [--json]

#### Who may run it

`admission` — any caller may inspect entity envelopes with --dry-run or record an owner approval card with --request; --approval requires the signed, single-use owner answer and unchanged targets. The command's owner-action gate decides, and this map admits no one to it

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `events`

Hidden: no

Usage:

    team events --json [--follow] [--since <seq>] [--kind <kinds>] [--team <teams>] [--entity <entity>] [--heartbeat <seconds>]
    team events --client <grant-file> --key <client-key-file> --json [--follow] [--since <seq>] [--kind <kinds>] [--team <teams>] [--heartbeat <seconds>]

### Who may run it

`team-read` — the change feed is a read of the team: a seat on its recorded pane or an approved delegate reads its own team, the owner reads the entity, and a client reads the teams its signed grants carrying events name

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--client` | yes | no | no |
| `--entity` | yes | no | no |
| `--follow` | no | no | no |
| `--general` | yes | no | no |
| `--heartbeat` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--kind` | yes | no | no |
| `--since` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `fallback`

Hidden: no

Usage:

    team fallback prune [--apply] [--json]

### Who may run it

`any-caller` — the listing reads the project's fallback store and the signed retention word and changes nothing, so any caller reads it; --apply retires finished episodes and reclaims stale lock folders, and that write is the owner's, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `prune`

Hidden: no

Usage:

    team fallback prune [--apply] [--json]

#### Who may run it

`any-caller` — the only verb: the listing changes nothing and is any caller's, and --apply retires the listed episodes and is the owner's, from a terminal outside herdr

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--apply` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `feed`

Hidden: no

Usage:

    team feed [--seat <name>] [--limit <n>] [--all] [--audit <path>] [--briefs <dir>] [--follow] [--json]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--audit` | yes | no | no |
| `--briefs` | yes | no | no |
| `--follow` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--limit` | yes | no | no |
| `--seat` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `forget`

Hidden: no

Usage:

    team forget <id...> [--dry-run | --unused-skeleton] [--json]
    team forget <id...> --request [--reason <text>] [--json]
    team forget <id...> --approval <request-id> [--json]

### Who may run it

`owner-only` — the owner removes team registry records from a terminal outside herdr or by an owner-seat answer; development mode also admits a placed lead for its team and the placed main orchestrator for a team under it or an inactive team of the same entity after a successful inactivity check

A run with no terminal is refused: only the owner runs this, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--unused-skeleton` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id...` | no | no |

## `gh`

Hidden: no

Usage:

    team gh <arguments>

### Who may run it

`owner-or-own-team` — the gh CLI with the entity's GitHub identity, the token held by that one process; merges, releases, repository deletes and renames, API writes, and credential, secret, key, variable and settings commands are refused before anything runs

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `arguments` | no | no |

## `git`

Hidden: no

Usage:

    team git <arguments>

### Who may run it

`owner-or-own-team` — git push, fetch and pull with the entity's GitHub identity: the token is read for that one command and handed to that process only; force pushes, pushes to main or master, deletes and mirrors are refused before anything runs

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `arguments` | no | no |

## `grant`

Hidden: no

Usage:

    team grant <seat> --scope <act,...> [--dry-run] [--json]
    team grant <seat|@team> --capabilities <cap,...> [--scope <path,...>] [--expires <date>] [--name <stem>] [--dry-run] [--json]
    team grant --placed-seat <seat@team> --entity <entity> --ops <list|all> [--expires <ISO>] [--dry-run] [--request] [--approval <id>] [--json]
    team grant --send --from <side> --to <side> --expires <ISO> [--name <stem>] [--dry-run] [--json]
    team grant --send --from <side> --to <side> --expires <ISO> [--name <stem>] --request [--reason <text>] [--json]
    team grant --send --from <side> --to <side> --expires <ISO> [--name <stem>] --approval <request-id> [--dry-run] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> [--team <team>] [--seat <seat>] [--expires <ISO|never>] [--inbox] [--allow-grant] [--grant-entity <entity,...>] [--grant-project <project-id,...>] [--grant-team <team,...>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> [--inbox] --request [--reason <text>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> [--inbox] --approval <request-id> [--dry-run] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --request [--team <team>] [--seat <seat>] [--expires <ISO|never>] [--inbox] [--allow-grant] [--grant-entity <entity,...>] [--grant-project <project-id,...>] [--grant-team <team,...>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> --up [--down] [--expires <ISO|never>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> --up [--down] --request [--expires <ISO|never>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> --down [--expires <ISO|never>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> --down --request [--expires <ISO|never>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> --bundle <default|observer|operator|manager> [--seat <seats>] [--expires <ISO|never>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> [--bundle <default|observer|operator|manager>] --request [--seat <seats>] [--expires <ISO|never>] [--json]
    team grant --client <client-id> --entity <entity> --public-key <file> --team <team> --events [--request] [--expires <ISO|never>] [--json]
    team grant --execute <request-id> --code <code> [--approve <once|always>] [--json]
    team grant --execute <request-id> [--json]
    team grant --answer <request-id> <oui|always|non> [--json]
    team grant --deny <request-id> [--json]
    team grant --add-owner-seat --team <team> --signer <name> [--entity <entity>] [--json]
    team grant --add-owner-signer --signer <name> --type <mac-keystore|webauthn> [--signer-public-key <hex>] [--credential-id <id>] [--rp-id <id>] [--json]
    team grant --approve-as-owner-seat <gr_…|oa_…> <oui|always|non> [--signer <name>] [--assertion <file>] [--at <ISO>] [--json]
    team grant --owner-seat-inbox [--json]
    team grant --approvals [--json]
    team grant --revoke-approval <rule-id> [--json]
    team grant --client-request --via <master-grant-file> --key <client-key> --client <client-id> --entity <entity> --public-key <file> [--team <team>] [--seat <seat>] [--expires <ISO>] [--inbox] [--json]

### Who may run it

`owner-only` — granting is the approval, and the owner grants alone in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--add-owner-seat` | no | no | no |
| `--add-owner-signer` | no | no | no |
| `--allow-grant` | no | no | no |
| `--answer` | yes | no | no |
| `--approval` | yes | no | no |
| `--approvals` | no | no | no |
| `--approve` | yes | no | no |
| `--approve-as-owner-seat` | yes | no | no |
| `--assertion` | yes | no | no |
| `--at` | yes | no | no |
| `--bundle` | yes | no | no |
| `--capabilities` | yes | no | no |
| `--client` | yes | no | no |
| `--client-request` | no | no | no |
| `--code` | yes | no | no |
| `--credential-id` | yes | no | no |
| `--deny` | yes | no | no |
| `--down` | no | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--events` | no | no | no |
| `--execute` | yes | no | no |
| `--expires` | yes | no | no |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--grant-entity` | yes | no | no |
| `--grant-project` | yes | no | no |
| `--grant-team` | yes | no | no |
| `--help` | no | no | no |
| `--inbox` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--name` | yes | no | no |
| `--ops` | yes | no | no |
| `--owner-seat-inbox` | no | no | no |
| `--placed-seat` | yes | no | no |
| `--public-key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--revoke-approval` | yes | no | no |
| `--rp-id` | yes | no | no |
| `--scope` | yes | no | no |
| `--seat` | yes | no | no |
| `--send` | no | no | no |
| `--signer` | yes | no | no |
| `--signer-public-key` | yes | no | no |
| `--team` | yes | no | no |
| `--to` | yes | no | no |
| `--type` | yes | no | no |
| `--up` | no | no | no |
| `--via` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |
| `seat\|@team` | yes | no |
| `oui\|always\|non` | yes | no |

## `help`

Hidden: yes

Usage:

    team <command> [options]

### Who may run it

`any-caller` — the help text reads no team file and asks for no caller

### Flags

None.

### Positionals

None.

## `hold`

Hidden: no

Usage:

    team hold <reason> [--until <time>] [--json]
    team hold --release [--json]
    team hold <reason> --client <grant-file> --key <client-key> [--team <team>] [--until <time>] [--json]
    team hold --release --client <grant-file> --key <client-key> [--team <team>] [--json]

### Who may run it

`team-change` — a hold is the team's: the owner, the orchestrator's seat or the operator's seat, on its recorded pane, places and releases it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--client` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--release` | no | no | no |
| `--team` | yes | no | no |
| `--until` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `reason` | yes | no |

## `import`

Hidden: no

Usage:

    team import [<file>] [--dry-run] [--json]
    team import [<file>] --request [--json]
    team import [<file>] --approval <request-id> [--dry-run] [--json]

### Who may run it

`owner-only` — the team's configuration is the owner's: making a file its registry record is the owner's act, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--request` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `file` | yes | no |

## `init`

Hidden: no

Usage:

    team init [--restore] [--from-archive <folder>] [--json]
    team init --request [--reason <text>] [--then-up] [--json]
    team init --execute <request-id> [--json]
    team init --general <grant.json> --key <client.key> [--json]
    team init --approve-as-owner-seat <request-id> <oui|always|non> [--signer <name>] [--assertion <file>] [--json]
    team init --approvals [--json]
    team init --revoke-approval <rule-id> [--json]
    team init --approval-mode <none|always-rule|per-action> --scope <folder> [--signer <name>] [--assertion <file>] [--json]
    team init --approval-modes [--json]
    team init --machine <node> --root <absolute-path> [--project <project>] [--json]

### Who may run it

`owner-only` — writing a team where none exists is the owner's act in 0.5.0: no create-bounds exist yet, so no agent holds `create`; since 0.5.7 an owner-signed general grant covering `init` (or every op, `*`) admits it (`team init --general <grant> --key <client.key>`), and a grant that lists entities is not supported in this release

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval-mode` | yes | no | no |
| `--approval-modes` | no | no | no |
| `--approvals` | no | no | no |
| `--approve-as-owner-seat` | yes | no | no |
| `--assertion` | yes | no | no |
| `--execute` | yes | no | no |
| `--from-archive` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--project` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--restore` | no | no | no |
| `--revoke-approval` | yes | no | no |
| `--root` | yes | no | no |
| `--scope` | yes | no | no |
| `--signer` | yes | no | no |
| `--then-up` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `oui\|always\|non` | yes | no |

## `issues`

Hidden: no

Usage:

    team issues [--json]

### Who may run it

`any-caller` — it lists the task file the owner committed, from the checkout, and asks for no session and no terminal

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `launchers`

Hidden: no

Usage:

    team launchers migrate [--dry-run] [--json]

### Who may run it

`owner-or-leads` — rewriting a team's launch lines off repo and temp scripts is the owner, or a lead of that team

A run with no terminal is refused: only the owner or a lead of this team runs this, from a terminal outside herdr or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `migrate`

Hidden: no

Usage:

    team launchers migrate [--dry-run] [--json]

#### Who may run it

`owner-or-leads` — rewriting a team's launch lines off repo and temp scripts is the owner, or a lead of that team

A run with no terminal is refused: only the owner or a lead of this team runs this, from a terminal outside herdr or its own pane

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `list`

Hidden: no

Usage:

    team list [--all] [--seats] [--watch] [--json]
    team list --legacy-trust --machine <node> [--json]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--legacy-trust` | no | no | no |
| `--machine` | yes | no | no |
| `--seats` | no | no | no |
| `--watch` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `lock`

Hidden: no

Usage:

    team lock <name> [--for <text>] [--wait <seconds>] [--json]

### Who may run it

`any-caller` — any caller may take a free machine lock from a folder whose team file loads; a lock another caller holds is refused, and unlock releases only the caller's own

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--for` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--wait` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | no | no |

## `mcp`

Hidden: no

Usage:

    team mcp status [--json]
    team mcp doctor [--json]
    team mcp setup <seat> [--off] [--dry-run] [--json]
    team mcp serve --seat <seat> [--session <session>] [--file <path>] [--epoch <run_id>]
    team mcp setup <seat>@<team> --machine <node> [--dry-run] [--json]
    team mcp setup <seat> --machine <node> --team <team> [--dry-run] [--json]

### Who may run it

`any-caller` — status and doctor write nothing and ask for no caller; setup and serve state their own gates in their subcommand rows

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `doctor`

Hidden: no

Usage:

    team mcp doctor [--json]

#### Who may run it

`any-caller` — the report writes nothing and asks for no caller

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `serve`

Hidden: no

Usage:

    team mcp serve --seat <seat> [--session <session>] [--file <path>] [--epoch <run_id>]

#### Who may run it

`seat-only` — the launch line starts it for its own seat: the process it starts must place as the seat --seat names, on the pane the state records for it in the team's own session, and never the owner; the seat's current claim, when there is one, must be the --epoch the server carries

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--epoch` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--seat` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `setup`

Hidden: no

Usage:

    team mcp setup <seat> [--off] [--dry-run] [--json]
    team mcp setup <seat>@<team> --machine <node> [--dry-run] [--json]
    team mcp setup <seat> --machine <node> --team <team> [--dry-run] [--json]

#### Who may run it

`owner-only` — the owner or the named seat itself may request setup; the existing config editor must admit its launch change, and register must admit its calling pane before the scoped project pair is published

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--off` | no | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |
| `<seat>@<team>` | yes | no |

### `status`

Hidden: no

Usage:

    team mcp status [--json]

#### Who may run it

`any-caller` — the report writes nothing and asks for no caller

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `messages`

Hidden: no

Usage:

    team messages [--json]
    team messages --client <grant-file> --key <key-file> [--since <id>] [--ack <id>] [--limit <n>] [--request-id <id>] [--follow] [--json]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--ack` | yes | no | no |
| `--client` | yes | no | no |
| `--follow` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--limit` | yes | no | no |
| `--request-id` | yes | no | no |
| `--since` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `migrate`

Hidden: no

Usage:

    team migrate [--keep-file] [--dry-run] [--json]
    team migrate [--keep-file] --request [--reason <text>] [--json]
    team migrate [--keep-file] --approval <request-id> [--json]
    team migrate --root [--dry-run] [--json]

### Who may run it

`owner-only` — moving the team into the registry is the owner's act, from a terminal outside herdr, or an owner-seat approval of that exact record; --dry-run only reads, and anyone in the project may run it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--keep-file` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--root` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `names`

Hidden: no

Usage:

    team names fill [--dry-run] [--json]
    team names fill --entity <name> [--dry-run] [--json]

### Who may run it

`any-caller` — with no subcommand it only prints its usage; fill carries its own gate

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `fill`

Hidden: no

Usage:

    team names fill [--dry-run] [--json]
    team names fill --entity <name> [--dry-run] [--json]

#### Who may run it

`owner-only` — filling names writes the team's record through `team config edit`, which is the owner's (a charter or dev mode admits it as it admits that edit); a dry run reads and changes nothing

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `next`

Hidden: no

Usage:

    team next [--mine | --release] [--wait] [--json]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--mine` | no | no | no |
| `--release` | no | no | no |
| `--wait` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `order`

Hidden: no

Usage:

    team order [--dry-run] [--session <name>] [--file <path>]

### Who may run it

`owner-or-leads` — the `restart` row per out-of-order seat: reordering the sidebar closes and relaunches seats, one `restart` each

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `owner-seat`

Hidden: no

Usage:

    team owner-seat [--json]
    team owner-seat status [--json]
    team owner-seat setup --team <team> --signer <name> [--entity <entity>] [--owner-signers <a,b>] [--grant-emission <value>] [--policy-entity <entity>]
    team owner-seat profile <strict|relaxed|dev> [--days <1-30>] [--reason <text>] [--signer <name>]
    team owner-seat serve [--port <port>]
    team owner-seat export --out <file> [--signer <name>] [--json]
    team owner-seat pin --from <file> [--name <machine>] [--json]
    team owner-seat install --account <a,b> [--dry-run] [--json]
    team owner-seat install-placed-grants --account <name> --from <export> --fingerprint <sha256> [--dry-run] [--json]
    team owner-seat revoke-grant <grant-id> [--json]

### Who may run it

`any-caller` — it reads the owner seat and the security profile; it changes nothing

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `export`

Hidden: no

Usage:

    team owner-seat export --out <file> [--signer <name>] [--json]

#### Who may run it

`any-caller` — an agent may start it, but the export is written only once the owner signs it on the owner's device; it carries the seat's public keys and no private key

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--out` | yes | no | no |
| `--signer` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `install`

Hidden: no

Usage:

    team owner-seat install --account <a,b> [--dry-run] [--json]

#### Who may run it

`any-caller` — with --dry-run it prints the steps and changes nothing; a real run changes the machine only as the system's administrator, which on a shared Linux machine is the owner's own account alone, and asks for no team file, seat or terminal

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--account` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `install-placed-grants`

Hidden: no

Usage:

    team owner-seat install-placed-grants --account <name> --from <export> --fingerprint <sha256> [--dry-run] [--json]

#### Who may run it

`any-caller` — the dry run prints the system paths; only the administrator can install the verified public pin used by local placed-seat grants

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--account` | yes | no | no |
| `--dry-run` | no | no | no |
| `--fingerprint` | yes | no | no |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `pin`

Hidden: no

Usage:

    team owner-seat pin --from <file> [--name <machine>] [--json]

#### Who may run it

`owner-only` — the first pin is the owner's, from a terminal outside the terminal host on a machine with no pin yet (trust on first use); a changed seat is pinned only from a newer export signed by a signer already pinned there

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--name` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `profile`

Hidden: no

Usage:

    team owner-seat profile <strict|relaxed|dev> [--days <1-30>] [--reason <text>] [--signer <name>]

#### Who may run it

`any-caller` — an agent may propose a security profile; it counts only once signed by an owner-seat signer (Touch ID or passkey), with an expiry, and is audited

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--days` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--reason` | yes | no | no |
| `--signer` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `strict\|relaxed\|dev` | no | no |

### `revoke-grant`

Hidden: no

Usage:

    team owner-seat revoke-grant <grant-id> [--json]

#### Who may run it

`any-caller` — it ends a placed-seat or general grant only as the system's administrator

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `grant-id` | no | no |

### `serve`

Hidden: no

Usage:

    team owner-seat serve [--port <port>]

#### Who may run it

`any-caller` — it serves the owner page on 127.0.0.1 behind a per-run token; every act on it needs an owner-device passkey or Touch ID signature

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--port` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `setup`

Hidden: no

Usage:

    team owner-seat setup --team <team> --signer <name> [--entity <entity>] [--owner-signers <a,b>] [--grant-emission <value>] [--policy-entity <entity>]

#### Who may run it

`any-caller` — an agent may start it, but nothing is registered until the owner confirms with Touch ID on the Secure Enclave key it creates; the owner-device signature is the authority

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--entity` | yes | no | no |
| `--general` | yes | no | no |
| `--grant-emission` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--owner-signers` | yes | no | no |
| `--policy-entity` | yes | no | no |
| `--signer` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `status`

Hidden: no

Usage:

    team owner-seat status [--json]

#### Who may run it

`any-caller` — it reads the owner seat and the security profile; it changes nothing

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `pause`

Hidden: no

Usage:

    team pause [<name>] [--seat <seat>] [--team <team>] [--reason <text>] [--all] [--json]
    team pause --machine <node> --team <team> [--seat <seat>] [--reason <text>] [--json]
    team pause --client <grant-file> --key <client-key> [--team <team>] [--reason <text>] [--json]

### Who may run it

`team-pause` — a pause stops every seat's intake of new work, the orchestrator's own lever on the team: the owner or the orchestrator's seat, on its recorded pane; the operator is not admitted, and its own stop is `team hold`

A run with no terminal is refused: only the owner or the orchestrator runs this, from a terminal outside herdr or its own seat

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--client` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--reason` | yes | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | yes | no |

## `peek`

Hidden: no

Usage:

    team peek <seat> [--lines <n>]

### Who may run it

`team-read` — the last lines of one seat's screen are read by the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; the screen is read and never typed into, the owner's own pane and a name the file does not declare are refused, and every attempt after the file loads is logged

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--lines` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `ping`

Hidden: no

Usage:

    team ping <seat> [--wait <seconds>] [--json]
    team ping --all [--wait <seconds>] [--json]

### Who may run it

`admission` — each message is an ordinary team send from the caller's own folder, decided by the send admission; the acknowledgement is the seat's own read receipt, so this map admits no one to it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--wait` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |

## `plan`

Hidden: no

Usage:

    team plan [--json]

### Who may run it

`seat-only` — a declared seat of this team plans, on the pane the state records for it; the owner and a run with no terminal are not admitted

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `policy`

Hidden: no

Usage:

    team policy [--seat <name>] [--file <path>] [--json]
    team policy keys [--json]
    team policy set <level> <name> <value> [--until <iso>] [--kind <enforced|advised>] [--entity <id>] [--project <id>] [--seat <name>] [--file <path>] [--dry-run] [--json]
    team policy unset <level> <name> [--entity <id>] [--project <id>] [--seat <name>] [--file <path>] [--dry-run] [--json]

### Who may run it

`team-read` — the view is read by the owner, a seat the state places on its recorded pane, or an approved delegate pane; set and unset are the owner's alone, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--owner-device` | no | no | yes |
| `--seat` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `keys`

Hidden: no

Usage:

    team policy keys [--json]

#### Who may run it

`any-caller` — the listing reads the built-in policy names and changes nothing, so any caller reads it without an account or team record

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `set`

Hidden: no

Usage:

    team policy set <level> <name> <value> [--until <iso>] [--kind <enforced|advised>] [--entity <id>] [--project <id>] [--seat <name>] [--file <path>] [--dry-run] [--json]

#### Who may run it

`owner-only` — the owner alone sets the policy, from a terminal outside herdr, signed and logged

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--kind` | yes | no | no |
| `--project` | yes | no | no |
| `--seat` | yes | no | no |
| `--until` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `level` | no | no |
| `name` | no | no |
| `value` | no | no |

### `unset`

Hidden: no

Usage:

    team policy unset <level> <name> [--entity <id>] [--project <id>] [--seat <name>] [--file <path>] [--dry-run] [--json]

#### Who may run it

`owner-only` — the owner alone unsets the policy, from a terminal outside herdr, signed and logged

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--project` | yes | no | no |
| `--seat` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `level` | no | no |
| `name` | no | no |

## `pr`

Hidden: no

Usage:

    team pr check <file> [--file <path>] [--json]

### Who may run it

`any-caller` — it reads a pull request body and the checks only, from any folder, and asks for no session and no terminal

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `check`

Hidden: no

Usage:

    team pr check <file> [--file <path>] [--json]

#### Who may run it

`any-caller` — the check reads the pull request body and the checks only, from any folder, and asks for no session and no terminal

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `file` | no | no |

## `presence-hook`

Hidden: yes

Usage: none

### Who may run it

`any-caller` — the hidden hook stages one presence record under the project folder its own launch wrote into its argv: it reads no team file, no seat and no terminal, and its words are the launch's own

### Flags

None.

### Positionals

None.

## `proc`

Hidden: no

Usage:

    team proc add <name> [--pid <pid>] [--note <text>] [--json]
    team proc list [--json]
    team proc done <name> [--json]

### Who may run it

`owner-or-own-team` — add and done are the owner's or a declared seat's, from a terminal; list reads what status does, so an approved delegate pane may list too

A run with no terminal is refused: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `add`

Hidden: no

Usage:

    team proc add <name> [--pid <pid>] [--note <text>] [--json]

#### Who may run it

`owner-or-own-team` — the owner or a declared seat records its process; a seat of another team and a run with no terminal are refused

A run with no terminal is refused: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--note` | yes | no | no |
| `--pid` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | no | no |

### `done`

Hidden: no

Usage:

    team proc done <name> [--json]

#### Who may run it

`owner-or-own-team` — a seat clears its own, a lead clears another seat's, and the owner clears any; a run with no terminal is refused

A run with no terminal is refused: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | no | no |

### `list`

Hidden: no

Usage:

    team proc list [--json]

#### Who may run it

`team-read` — the owner, a seat the state places on its own pane, or an approved delegate pane reads the list

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `projects`

Hidden: no

Usage:

    team projects [--json]
    team projects join --machine <node> --team <team> --project <project> [--dry-run] [--json]

### Who may run it

`any-caller` — it reads the project registry and changes nothing, from any folder

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `join`

Hidden: no

Usage:

    team projects join --machine <node> --team <team> --project <project> [--dry-run] [--json]

#### Who may run it

`any-caller` — only the placed entity main orchestrator runs it, forwarding `team remote-main project-join` over ssh to a machine listed in the entity's alarm-sources policy

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--project` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `queue`

Hidden: no

Usage:

    team queue add <title> --id <id> [--assignee <name>] [--priority <value>] [--json]
    team queue list [--json]
    team queue ready <task> --commit <sha> [--version <version>] [--json]
    team queue install <task> --commit <sha> [--version <version>] [--json]

### Who may run it

`any-caller` — list reads the local task queue from the checkout and asks no caller; add is the owner's or a seat of this team's, on the pane the state records for it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `add`

Hidden: no

Usage:

    team queue add <title> --id <id> [--assignee <name>] [--priority <value>] [--json]

#### Who may run it

`owner-or-own-team` — adding to the local queue is the owner's or a declared seat's; the module refuses a seat the state cannot place on its recorded pane

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--assignee` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--id` | yes | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--priority` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `title` | no | no |

### `install`

Hidden: no

Usage:

    team queue install <task> --commit <sha> [--version <version>] [--json]

#### Who may run it

`owner-or-own-team` — an install is the owner's, or the one seat the file designates with an approved `installer:` on its recorded pane; the module refuses every other seat

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--commit` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--version` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `task` | no | no |

### `list`

Hidden: no

Usage:

    team queue list [--json]

#### Who may run it

`any-caller` — the listing reads the checkout and the queue only, and asks for no session and no terminal

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `ready`

Hidden: no

Usage:

    team queue ready <task> --commit <sha> [--version <version>] [--json]

#### Who may run it

`seat-only` — a green slice ready is a declared seat's own record of the task its live lease holds, on the pane the state records for it; the owner is not admitted

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--commit` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--version` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `task` | no | no |

## `queues`

Hidden: no

Usage:

    team queues status
    team queues activate
    team queues prove [<seat>]
    team queues deactivate
    team queues reader <on|off>

### Who may run it

`owner-only` — every verb but status changes what every seat of the root does: the owner, or the owner's dev-mode admission for a placed lead, as the daemon's rows; status states its own row

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `activate`

Hidden: no

Usage:

    team queues activate

#### Who may run it

`owner-only` — turning on at-least-once delivery changes every seat of the root: the owner, or the owner's dev-mode admission for a placed lead

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `deactivate`

Hidden: no

Usage:

    team queues deactivate

#### Who may run it

`owner-only` — the rollback to dark changes every seat of the root: the owner, or the owner's dev-mode admission for a placed lead, as activate

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `prove`

Hidden: no

Usage:

    team queues prove [<seat>]

#### Who may run it

`owner-only` — a channel proof probe is placed in another seat's delivery: the owner, or the owner's dev-mode admission for a placed lead, as activate

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |

### `reader`

Hidden: no

Usage:

    team queues reader <on|off>

#### Who may run it

`owner-only` — the reader switch moves every seat's reader at once: the owner, or the owner's dev-mode admission for a placed lead, as activate

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `on\|off` | no | no |

### `status`

Hidden: no

Usage:

    team queues status

#### Who may run it

`any-caller` — the report reads the root's floor state, the reader switch and each seat queue's check; it drains, signs and moves nothing and asks for no caller

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `raise`

Hidden: no

Usage:

    team raise <kind> <text> [--dry-run] [--json]

### Who may run it

`leads-only` — the line is the lead's: the orchestrator's seat or a seat the team marks `leads`, on its recorded pane, and the owner is not admitted

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `kind` | no | no |
| `text` | no | no |

## `register`

Hidden: no

Usage:

    team register <seat> [--session <name>] [--pane <id>] [--dry-run] [--json]
    team register <seat> --pane <id> --request [--reason <text>] [--json]
    team register <seat> --pane <id> --approval <oa_id> [--dry-run] [--json]

### Who may run it

`owner-or-own-team` — a registry record is a report and confers no right: the owner, or the seat's own team

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--pane` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `release`

Hidden: no

Usage:

    team release check <package@version> [--json] [--file <path>]

### Who may run it

`any-caller` — it reads the release facts and asks for no session, terminal or login; the Linear check alone needs the owner's keychain

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `check`

Hidden: no

Usage:

    team release check <package@version> [--json] [--file <path>]

#### Who may run it

`any-caller` — the check reads the release facts and asks for no session, terminal or login; the Linear check alone needs the owner's keychain

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `package@version` | no | no |

## `reload`

Hidden: no

Usage:

    team reload <seat> [--file <path>] [--json]
    team reload <seat> --client <grant-file> --key <client-key> [--team <team>] [--json]

### Who may run it

`owner-or-leads` — the `start` row for a running seat, as `restart`: closing and relaunching one seat is the same act

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--client` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `remote-main`

Hidden: no

Usage:

    team remote-main allow --entity <entity> --seat <address> --from-machine <name> --request [--lead-key <sha256>] [--local-lead-key <sha256>] [--reason <text>] [--json]
    team remote-main allow --entity <entity> --seat <address> --from-machine <name> --approval <request-id> [--lead-key <sha256>] [--local-lead-key <sha256>] [--json]
    team remote-main show --entity <entity> [--json]
    team remote-main revoke --entity <entity> [--json]
    team remote-main send <address> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--subject <text>] [--dry-run] [--json]
    team remote-main reply <id> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--json]
    team remote-main export --entity <entity> --as <address> --from-machine <name> [--json]
    team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> [--json]
    team remote-main daemon-refresh --entity <entity> --as <address> --from-machine <name> [--dry-run] [--json]
    team remote-main policy-set --entity <entity> --as <address> --from-machine <name> --team <team> --name <cycle|codex-thread-isolation> --value <value> [--level <entity|project|team|seat>] [--seat <seat>] [--until <iso>] [--dry-run] [--json]
    team remote-main project-join --entity <entity> --as <address> --from-machine <name> --team <team> --project <project> [--dry-run] [--json]
    team remote-main seat-restart --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]
    team remote-main seat-swap --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> --preset <preset> [--vendor <v>] [--model <m>] [--version <v>] [--effort <e>] [--plain-launch] [--dry-run] [--json]
    team remote-main seat-config-set --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> --value <settings-json> [--dry-run] [--json]
    team remote-main team-status --entity <entity> --as <address> --from-machine <name> --team <team> [--json]
    team remote-main channel-setup --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]
    team remote-main team-init --entity <entity> --as <address> --from-machine <name> --root <path> [--project <project>] [--json]
    team remote-main team-add --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--preset <p>] [--recipe <r>] [--vendor <v>] [--model <m>] [--version <v>] [--role <r>] [--access <a>] [--effort <e>] [--like <l>] [--worktree <w>] [--until <u>] [--temporary] [--dry-run] [--json]
    team remote-main team-up --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--dry-run] [--json]
    team remote-main team-down --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--wait] [--dry-run] [--json]
    team remote-main team-pause --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--reason <text>] [--json]
    team remote-main team-resume --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--json]
    team remote-main seat-remove --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]
    team remote-main entity-config-set --entity <entity> --as <address> --from-machine <name> --key <worktrees|root> --value <folder> [--dry-run] [--json]
    team remote-main legacy-trust --entity <entity> --as <address> --from-machine <name> [--json]
    team remote-main send <address> --entity <entity> --as <address> --from-machine <name> --lead --stdin
    team remote-main export --entity <entity> --as <address> --from-machine <name> --lead
    team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> --lead
    team remote-main signer --source-uid <uid> --private-key <absolute-path>
    team remote-main signer-key --source-uid <uid> --private-key <absolute-path>

### Who may run it

`any-caller` — the entity's main orchestrator of another machine: allow writes its record only on the owner's signed answer, revoke refuses a seat, and send, reply, export and ack admit only a call that arrived over ssh, named in a record that verifies against this machine's owner key

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--for` | yes | no | yes |
| `--help` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `ack`

Hidden: no

Usage:

    team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> [--json]
    team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> --lead

#### Who may run it

`any-caller` — admitted as send is; it marks outbox messages the other machine wrote into the orchestrator's mailbox

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--lead` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id...` | no | no |

### `allow`

Hidden: no

Usage:

    team remote-main allow --entity <entity> --seat <address> --from-machine <name> --request [--lead-key <sha256>] [--local-lead-key <sha256>] [--reason <text>] [--json]
    team remote-main allow --entity <entity> --seat <address> --from-machine <name> --approval <request-id> [--lead-key <sha256>] [--local-lead-key <sha256>] [--json]

#### Who may run it

`any-caller` — an agent may ask, but the record is written only with --approval on the owner's signed answer to exactly that entity, seat and machine; a plain run writes nothing

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--lead-key` | yes | no | no |
| `--local-lead-key` | yes | no | no |
| `--reason` | yes | no | no |
| `--request` | no | no | no |
| `--seat` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `channel-setup`

Hidden: no

Usage:

    team remote-main channel-setup --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); writes the project channel pair (.mcp.json and .claude/settings.local.json) for a Claude channel seat

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `daemon-refresh`

Hidden: no

Usage:

    team remote-main daemon-refresh --entity <entity> --as <address> --from-machine <name> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); refreshes the machine daemon unit keeping its current opt-ins

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `entity-config-set`

Hidden: no

Usage:

    team remote-main entity-config-set --entity <entity> --as <address> --from-machine <name> --key <worktrees|root> --value <folder> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); sets the entity worktrees or root folder on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--value` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `export`

Hidden: no

Usage:

    team remote-main export --entity <entity> --as <address> --from-machine <name> [--json]
    team remote-main export --entity <entity> --as <address> --from-machine <name> --lead

#### Who may run it

`any-caller` — admitted as send is; it prints the main orchestrator outbox of the entity, signed by this machine's key

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--lead` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `legacy-trust`

Hidden: no

Usage:

    team remote-main legacy-trust --entity <entity> --as <address> --from-machine <name> [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); read-only list of the entity's teams whose trust is still legacy

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `policy-set`

Hidden: no

Usage:

    team remote-main policy-set --entity <entity> --as <address> --from-machine <name> --team <team> --name <cycle|codex-thread-isolation> --value <value> [--level <entity|project|team|seat>] [--seat <seat>] [--until <iso>] [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only; sets only cycle for a bound team of that entity (no --for origin or owner flags)

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--level` | yes | no | no |
| `--name` | yes | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `--until` | yes | no | no |
| `--value` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `project-join`

Hidden: no

Usage:

    team remote-main project-join --entity <entity> --as <address> --from-machine <name> --team <team> --project <project> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); puts a team of its entity on this machine into a project of that entity

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--project` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `reply`

Hidden: no

Usage:

    team remote-main reply <id> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--json]

#### Who may run it

`any-caller` — admitted as send is; it answers a seat that wrote to the main orchestrator outbox

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--stdin` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |
| `message` | yes | no |

### `revoke`

Hidden: no

Usage:

    team remote-main revoke --entity <entity> [--json]

#### Who may run it

`any-caller` — it moves the record aside so it admits nothing; the command refuses a seat

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--entity` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `seat-config-set`

Hidden: no

Usage:

    team remote-main seat-config-set --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> --value <settings-json> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only; edits allowlisted seat launch and display settings in a checked target of the admitted entity (no --for origin or owner flags)

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `--value` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `seat-remove`

Hidden: no

Usage:

    team remote-main seat-remove --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no --abandon or --keep, orchestrator and operator seats refused); removes an ordinary seat of a team of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `seat-restart`

Hidden: no

Usage:

    team remote-main seat-restart --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); restarts a seat of a team of its entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `seat-swap`

Hidden: no

Usage:

    team remote-main seat-swap --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> --preset <preset> [--vendor <v>] [--model <m>] [--version <v>] [--effort <e>] [--plain-launch] [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); swaps a seat of a team of its entity onto a shipped launcher or recipe

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--effort` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--model` | yes | no | no |
| `--plain-launch` | no | no | no |
| `--preset` | yes | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `--vendor` | yes | no | no |
| `--version` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `send`

Hidden: no

Usage:

    team remote-main send <address> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--subject <text>] [--dry-run] [--json]
    team remote-main send <address> --entity <entity> --as <address> --from-machine <name> --lead --stdin

#### Who may run it

`any-caller` — admitted only for a call over ssh, with no terminal host or agent of this machine between, that names the verified record's entity, seat and machine; the send is the ordinary one, to a declared seat of that entity's teams

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--lead` | no | no | no |
| `--stdin` | no | no | no |
| `--subject` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `address` | no | no |
| `message` | yes | no |

### `show`

Hidden: no

Usage:

    team remote-main show --entity <entity> [--json]

#### Who may run it

`any-caller` — it reads the record and says whether it verifies; it writes nothing

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--entity` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `signer`

Hidden: no

Usage:

    team remote-main signer --source-uid <uid> --private-key <absolute-path>

#### Who may run it

`any-caller` — only an isolated service account with the protected host route, key and socket directory can run the signer

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `--private-key` | yes | no | no |
| `--source-uid` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `signer-key`

Hidden: no

Usage:

    team remote-main signer-key --source-uid <uid> --private-key <absolute-path>

#### Who may run it

`any-caller` — only the isolated service account can create a key in its private directory, and the command prints only the public key fingerprint

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `--private-key` | yes | no | no |
| `--source-uid` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-add`

Hidden: no

Usage:

    team remote-main team-add --entity <entity> --as <address> --from-machine <name> --team <team> --seat <seat> [--preset <p>] [--recipe <r>] [--vendor <v>] [--model <m>] [--version <v>] [--role <r>] [--access <a>] [--effort <e>] [--like <l>] [--worktree <w>] [--until <u>] [--temporary] [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); adds a seat to a team of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--access` | yes | no | no |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--effort` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--like` | yes | no | no |
| `--model` | yes | no | no |
| `--preset` | yes | no | no |
| `--recipe` | yes | no | no |
| `--role` | yes | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `--temporary` | no | no | no |
| `--until` | yes | no | no |
| `--vendor` | yes | no | no |
| `--version` | yes | no | no |
| `--worktree` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-down`

Hidden: no

Usage:

    team remote-main team-down --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--wait] [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main or project grand orchestrator (--for within project, no owner flags); stops a team of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `--wait` | no | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-init`

Hidden: no

Usage:

    team remote-main team-init --entity <entity> --as <address> --from-machine <name> --root <path> [--project <project>] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); creates a new team of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--project` | yes | no | no |
| `--root` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-pause`

Hidden: no

Usage:

    team remote-main team-pause --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--reason <text>] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); pauses a team or seat of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--reason` | yes | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-resume`

Hidden: no

Usage:

    team remote-main team-resume --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); resumes a team or seat of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-status`

Hidden: no

Usage:

    team remote-main team-status --entity <entity> --as <address> --from-machine <name> --team <team> [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main only; reads status of a bound team of the admitted entity without writing or waking (no --for origin or owner flags)

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `team-up`

Hidden: no

Usage:

    team remote-main team-up --entity <entity> --as <address> --from-machine <name> --team <team> [--seat <seat>] [--dry-run] [--json]

#### Who may run it

`any-caller` — admitted by sshd ancestry and the owner-signed remote-main record for the entity main or project grand orchestrator (--for within project, no owner flags); starts a team of the entity on this machine

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--as` | yes | no | no |
| `--dry-run` | no | no | no |
| `--entity` | yes | no | no |
| `--from-machine` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `remove`

Hidden: no

Usage:

    team remove <name> [--dry-run] [--keep] [--abandon] [--session <name>] [--file <path>] [--json]
    team remove <name> --client <grant-file> --key <client-key> --team <team> [--dry-run] [--json]
    team remove <name>@<team> --machine <node> [--dry-run] [--json]

### Who may run it

`owner-or-leads` — removing a seat: the owner or `leads`; a seat holding `grant`, `agree` or `leads` stands only by the owner

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--abandon` | no | no | no |
| `--client` | yes | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--keep` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | yes | no |
| `<name>@<team>` | yes | no |

## `rename`

Hidden: no

Usage:

    team rename <seat> <new-seat> [--session <name>] [--file <path>] [--json]
    team rename --renumber [--dry-run] [--session <name>] [--file <path>] [--json]
    team rename --team <new-name> [--from <old-name>] [--in-project <project>] [--session <name>] [--rekey] [--dry-run] [--file <path>] [--json]

### Who may run it

`owner-or-leads` — renaming a seat: the owner or `leads` for its own team

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--from` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--in-project` | yes | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--rekey` | no | no | no |
| `--renumber` | no | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |
| `new-seat` | yes | no |

## `reply`

Hidden: no

Usage:

    team reply <id> [<text>] [--close] [--json]
    team reply <id> --close

### Who may run it

`admission` — a reply is judged by the send admission exactly as a send is, with the reply rule; the caller must be the record's addressee

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--close` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |
| `text` | yes | no |

## `restart`

Hidden: no

Usage:

    team restart <seat> [--abandon] [--fresh] [--resume <cli-session-id>] [--resolve-launch] [--dry-run] [--session <name>] [--file <path>] [--json]
    team restart <seat>@<team> --machine <node> [--dry-run] [--json]
    team restart <seat> --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--json]
    team restart <own-seat> --self

### Who may run it

`owner-or-leads` — the `start` row for a seat: as `start`

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--abandon` | no | no | no |
| `--client` | yes | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--fresh` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--resolve-launch` | no | no | no |
| `--resume` | yes | no | no |
| `--self` | no | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |
| `<seat>@<team>` | yes | no |
| `own-seat` | yes | no |

## `resume`

Hidden: no

Usage:

    team resume [<name>] [--seat <seat>] [--team <team>] [--all] [--json]
    team resume --machine <node> --team <team> [--seat <seat>] [--json]
    team resume --quota --seat <seat> [--json]
    team resume --client <grant-file> --key <client-key> [--team <team>] [--json]

### Who may run it

`team-pause` — a resume reopens the intake a pause closed, by the same gate: the owner or the orchestrator's seat, on its recorded pane; the operator is not admitted

A run with no terminal is refused: only the owner or the orchestrator runs this, from a terminal outside herdr or its own seat

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--client` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--quota` | no | no | no |
| `--seat` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | yes | no |

## `revoke`

Hidden: no

Usage:

    team revoke grant [--dry-run] [--json]
    team revoke delegate <session/pane> [--dry-run] [--json]
    team revoke <name> [--dry-run] [--json]
    team revoke <client-grant-id> [--json]
    team revoke --client <client-grant-id> [--json]

### Who may run it

`owner-only` — removing a standing grant is the owner's edit, and the revocation channel of 0.5.0 is the owner at a terminal

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--client` | yes | no | no |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | yes | no |
| `client-grant-id` | yes | no |

### `delegate`

Hidden: no

Usage:

    team revoke delegate <session/pane> [--dry-run] [--json]

#### Who may run it

`owner-only` — removing a standing delegation is the owner's edit, and the revocation channel of 0.5.0 is the owner at a terminal

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `session/pane` | no | no |

### `grant`

Hidden: no

Usage:

    team revoke grant [--dry-run] [--json]

#### Who may run it

`owner-only` — removing a standing grant is the owner's edit, and the revocation channel of 0.5.0 is the owner at a terminal

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

## `route`

Hidden: no

Usage:

    team route <seat> [--json] [--dry-run]

### Who may run it

`admission` — a route is judged by the send admission: the owner and admitted seats are answered, and a run with no terminal is refused

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `seat`

Hidden: no

Usage:

    team seat <seat> [--session <name>] [--file <path>] [--json]
    team seat <seat> --client <grant-file> --key <client-key> [--team <team>] [--json]
    team seat add <seat> [--session <name>] [--file <path>] [--json]
    team seat remove <seat> [--session <name>] [--file <path>] [--json]
    team seat restart <seat> [--session <name>] [--file <path>] [--json]
    team seat rename <seat> <name> [--session <name>] [--file <path>] [--json]

### Who may run it

`team-read` — one seat as an object — its settings, its status row and its newest session: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; `--file` and `--session` are the owner's alone, and the lifecycle verbs gate as the commands they run (their rows below)

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--client` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

### `add`

Hidden: no

Usage:

    team seat add <seat> [--session <name>] [--file <path>] [--json]

#### Who may run it

`owner-only` — the `add` row for a seat: adding a seat is the owner's in 0.5.0, where no `agree` or `grant` holders stand

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

### `remove`

Hidden: no

Usage:

    team seat remove <seat> [--session <name>] [--file <path>] [--json]

#### Who may run it

`owner-or-leads` — the `remove` row for a seat: the owner or `leads`; a seat holding `grant`, `agree` or `leads` stands only by the owner

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

### `rename`

Hidden: no

Usage:

    team seat rename <seat> <name> [--session <name>] [--file <path>] [--json]

#### Who may run it

`owner-or-leads` — the `rename` row for a seat: the owner or `leads` for its own team

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |
| `name` | no | no |

### `restart`

Hidden: no

Usage:

    team seat restart <seat> [--session <name>] [--file <path>] [--json]

#### Who may run it

`owner-or-leads` — the `restart` row for a seat: as `start`, the owner or `leads` for its own team

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `seats`

Hidden: no

Usage:

    team seats [--session <name>] [--file <path>] [--all] [--watch] [--json]
    team seats --client <grant-file> --key <client-key> [--team <team>] [--all] [--json]

### Who may run it

`team-read` — the owner, a seat the state places on its recorded pane, or an approved delegate pane reads the seats; --session and --file are the owner's alone

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--client` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `--watch` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `send`

Hidden: no

Usage:

    team send <seat> <message> [--subject <text>] [--wait] [--timeout <s>] [--json] [--dry-run]
    team send <seat> --file <path> [--subject <text>] [--wait] [--timeout <s>] [--json] [--dry-run]
    team send <seat> --brief <path> [--subject <text>] [--wait] [--timeout <s>] [--json] [--dry-run]
    team send --client <grant-file> --key <key-file> <address> [--request-id <id>] <message>
    team send --client <grant-file> --key <key-file> <address> [--request-id <id>] --file <path>
    team send --confirm <id> [--json] [--dry-run]
    team send --record <seat> --channel <native> --ms <N> [<message>] [--json] [--dry-run]
    team send --record <seat> --channel <native> --ms <N> --file <path> [--json] [--dry-run]
    team send --list [--json]
    team send <seat> <message> --request [--reason <text>] [--json]
    team send <seat> <message> --approval <request-id> [--dry-run] [--json]

### Who may run it

`admission` — admission is chain position and the pair's setting, never a role's name: it is decided by the send admission, and this map admits no one to it

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--approval` | yes | no | no |
| `--brief` | yes | no | no |
| `--channel` | yes | no | no |
| `--client` | yes | no | no |
| `--confirm` | yes | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--list` | no | no | no |
| `--ms` | yes | no | no |
| `--reason` | yes | no | no |
| `--record` | yes | no | no |
| `--request` | no | no | no |
| `--request-id` | yes | no | no |
| `--subject` | yes | no | no |
| `--timeout` | yes | no | no |
| `--wait` | no | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |
| `message` | yes | no |
| `address` | yes | no |

## `sessions`

Hidden: no

Usage:

    team sessions [<seat>] [--by <model|team|entity>] [--json]
    team sessions [<seat>] --client <grant-file> --key <client-key> [--team <team>] [--by <model|team|entity>] [--json]

### Who may run it

`any-caller` — it lists the machine-wide session registry the state records and changes nothing: no team file, no seat and no terminal is read

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--by` | yes | no | no |
| `--client` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |

## `settings`

Hidden: no

Usage:

    team settings <seat> [--file <path>] [--json]
    team settings set <seat> <key> <value> [--file <path>] [--dry-run] [--json]
    team settings set <seat> <key=value> [--dry-run] [--json]
    team settings unset <seat> <key> [--file <path>] [--dry-run] [--json]

### Who may run it

`team-read` — one seat's settings and where each value comes from: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; `--file` is the owner's alone, and set and unset are the owner's outright (their rows below)

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

### `set`

Hidden: no

Usage:

    team settings set <seat> <key> <value> [--file <path>] [--dry-run] [--json]
    team settings set <seat> <key=value> [--dry-run] [--json]

#### Who may run it

`owner-only` — recording a seat's setting is the owner's: a lead's write within its role policy waits for the role policy the approved minimum leaves out, and this build refuses rather than admit a write no policy authorized

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |
| `key` | yes | no |
| `value` | yes | no |
| `key=value` | yes | no |

### `unset`

Hidden: no

Usage:

    team settings unset <seat> <key> [--file <path>] [--dry-run] [--json]

#### Who may run it

`owner-only` — removing a seat's setting is the owner's by the same gate as set: a lead's write within its role policy is not shipped yet, and this build refuses rather than admit one

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |
| `key` | no | no |

## `setup`

Hidden: no

Usage:

    team setup --signer <touch-id|passkey> [--roots <dirs>] [--team <team>] [--edit] [--request-expiry <duration>] [--rule-lifetime <duration>] [--grant-duration <duration>] [--public-key <hex>] [--signature <hex>] [--credential-id <id>] [--json]

### Who may run it

`any-caller` — an agent may start it, but nothing is written until the owner signs the charter; the owner-device signature is the authority

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--credential-id` | yes | no | no |
| `--edit` | no | no | no |
| `--general` | yes | no | no |
| `--grant-duration` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--public-key` | yes | no | no |
| `--request-expiry` | yes | no | no |
| `--roots` | yes | no | no |
| `--rule-lifetime` | yes | no | no |
| `--signature` | yes | no | no |
| `--signer` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `show`

Hidden: no

Usage:

    team show <id> [--json]

### Who may run it

`owner-or-own-team` — showing a message record is the record's addressee on its own pane, or the owner: it reads only the caller's own mailbox and writes the same signed read receipt team messages and team ack write

A run with no terminal is refused: only the owner or a seat of this team runs this, from a terminal outside herdr or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |

## `signature`

Hidden: no

Usage:

    team signature <seat> [--json]

### Who may run it

`team-read` — the owner, a placed seat of this team or an admitted delegate reads the current seat signatures; changes nothing

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `start`

Hidden: no

Usage:

    team start [--json]

### Who may run it

`owner-only` — an empty account is not admitted; once a durable record exists, only the owner runs the pass from a terminal outside a team session; a general grant never admits it, and the lead send stays on the ordinary map

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `status`

Hidden: no

Usage:

    team status [--session <name>] [--file <path>] [--project <name>] [--all] [--json]
    team status --project <name> --watch
    team status --machine <node> --team <team> [--json]
    team status --client <grant-file> --key <client-key> [--team <team>] [--json]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--client` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--project` | yes | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `--watch` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `swap`

Hidden: no

Usage:

    team swap <seat> <preset> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--file <path>] [--json]
    team swap <seat>@<team> <preset> --machine <machine> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--json]
    team swap <seat> <preset> --machine <machine> --team <team> [--model <model>] [--version <version>] [--vendor <vendor>] [--effort <effort>] [--plain-launch] [--dry-run] [--json]
    team swap [--rule | --run] [--file <path>] [--json]
    team swap queue <seat> [--to <target>] [--file <path>] [--json]
    team swap now <seat> [--file <path>] [--json]
    team swap cancel <seat> [--file <path>] [--json]

### Who may run it

`team-read` — the view and `--rule` read is the team's: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; `queue`, `now` and `cancel` have their own rows, and `--run` changes the team through the same verdict they call

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry-run` | no | no | no |
| `--effort` | yes | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--model` | yes | no | no |
| `--plain-launch` | no | no | no |
| `--rule` | no | no | no |
| `--run` | no | no | no |
| `--team` | yes | no | no |
| `--vendor` | yes | no | no |
| `--version` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | yes | no |
| `preset` | yes | no |
| `<seat>@<team>` | yes | no |

### `cancel`

Hidden: no

Usage:

    team swap cancel <seat> [--file <path>] [--json]

#### Who may run it

`team-change` — cancelling a queued swap is the team's: the owner, the orchestrator's seat or the operator's seat, on its recorded pane, through `mayChangeTeamVerdict`

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

### `now`

Hidden: no

Usage:

    team swap now <seat> [--file <path>] [--json]

#### Who may run it

`owner-only` — forcing a swap is the owner's word, from a terminal outside herdr or its own seat

A run with no terminal is refused: only the owner runs this, from a terminal outside herdr or its own seat

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

### `queue`

Hidden: no

Usage:

    team swap queue <seat> [--to <target>] [--file <path>] [--json]

#### Who may run it

`team-change` — queueing a swap is the team's: the owner, the orchestrator's seat or the operator's seat, on its recorded pane, through `mayChangeTeamVerdict`

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--to` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat` | no | no |

## `tempo`

Hidden: no

Usage:

    team tempo <word> [--json]

### Who may run it

`owner-only` — the tempo word is the owner's, from a terminal outside herdr

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `word` | no | no |

## `trace`

Hidden: no

Usage:

    team trace <id> [--json]

### Who may run it

`seat-record` — a trace reads the team's own verified event log and changes nothing: any seat with a registry record reads one message's steps, as it reads the Runtime's read surfaces

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `id` | no | no |

## `unlock`

Hidden: no

Usage:

    team unlock <name> [--json]

### Who may run it

`any-caller` — a lock is anyone's to take, and its release is the holder's alone: the caller the holder file names releases it, and anyone else is shown the holder

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `name` | no | no |

## `up`

Hidden: no

Usage:

    team up [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--session <name>] [--file <path>] [--json]
    team up <seat...> [--dry-run] [--serial] [--session <name>] [--file <path>] [--json]
    team up --team <team> [<seat...>] [--dry-run] [--serial] [--json]
    team up --machine <machine> --team <team> [<seat>] [--dry-run] [--json]
    team up --rebind <seat> [--dry-run] [--session <name>] [--file <path>] [--json]
    team up --retie [--dry-run] [--session <name>] [--file <path>] [--json]
    team up --all [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--json]
    team up --client <grant-file> --key <client-key> [--team <team>] [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--json]
    team up --general <grant.json> --key <client-key> [--all] [--dry-run] [--serial] [--no-launch] [--resolve-launch] [--json]
    team up --request [--reason <text>] [--serial] [--json]
    team up --approval <request-id> [--dry-run] [--serial] [--resolve-launch] [--json]

### Who may run it

`owner-or-leads` — `start`: it runs the hash-pinned start command, and an operation is reached only through `leads` held in a role, never through a grant

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--approval` | yes | no | no |
| `--client` | yes | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--machine` | yes | no | no |
| `--no-launch` | no | no | no |
| `--reason` | yes | no | no |
| `--rebind` | yes | no | no |
| `--request` | no | no | no |
| `--resolve-launch` | no | no | no |
| `--retie` | no | no | no |
| `--serial` | no | no | no |
| `--session` | yes | no | no |
| `--team` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `seat...` | yes | no |
| `seat` | yes | no |

## `usage`

Hidden: no

Usage:

    team usage [--json] [--all] [--tree]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--all` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--tree` | no | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `wait`

Hidden: no

Usage:

    team wait ci <pr> [--repo <owner/name>]
    team wait ci-lane <pr> <full-head-sha>

### Who may run it

`owner-or-own-team` — a seat of this team asks to be told once when CI ends on one pull request: one record in the machine folder and one detached watcher that reads the checks with the seat's own GitHub identity; it writes nothing else and types nothing

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--run` | yes | no | yes |
| `-h` | no | no | yes |

### Positionals

None.

### `ci`

Hidden: no

Usage:

    team wait ci <pr> [--repo <owner/name>]

#### Who may run it

`owner-or-own-team` — a seat of this team records one CI wait and starts its watcher; the owner and any other caller are refused by the command itself

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--repo` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `pr` | no | no |

### `ci-lane`

Hidden: no

Usage:

    team wait ci-lane <pr> <full-head-sha>

#### Who may run it

`team-read` — checks the configured hosted lane for an exact pull request head and reads the nightly stop; it does not merge or write to GitHub

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `pr` | no | no |
| `full-head-sha` | no | no |

## `waits`

Hidden: no

Usage:

    team waits [--json]

### Who may run it

`seat-record` — a read surface of the Runtime and the modules: any seat with a registry record, and the `read` scope is not enforced in 0.5.0

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `watch`

Hidden: no

Usage:

    team watch [--session <name>] [--file <path>] [--no-nudge] [--no-notify]

### Who may run it

`any-caller` — anyone in a terminal or its own pane starts the watch; a run with no terminal is refused before it starts

A run with no terminal is refused: only the owner or a placed seat runs this, from a terminal outside herdr or its own pane

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `--no-notify` | no | no | no |
| `--no-nudge` | no | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

## `workflow`

Hidden: no

Usage:

    team workflow check <path> [--json]
    team workflow run <path> --dry --script <path> [--json]
    team workflow replay <definition> <journal> --evidence <path> [--json]

### Who may run it

`any-caller` — the workflow subcommand group: checking, dry-running, or replaying a workflow definition needs no session and no seat

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `check`

Hidden: no

Usage:

    team workflow check <path> [--json]

#### Who may run it

`any-caller` — checks a workflow definition and its transition graph: read-only, so any seat, CI or the owner may run it

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `path` | no | no |

### `replay`

Hidden: no

Usage:

    team workflow replay <definition> <journal> --evidence <path> [--json]

#### Who may run it

`any-caller` — re-evaluates a dry-run journal against a workflow definition and supplied evidence: read-only, so any seat, CI or the owner may run it

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--evidence` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `definition` | no | no |
| `journal` | no | no |

### `run`

Hidden: no

Usage:

    team workflow run <path> --dry --script <path> [--json]

#### Who may run it

`any-caller` — runs a workflow definition in pure in-memory dry mode against a script: writes no state or ledger, so any seat, CI or the owner may run it

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--dry` | no | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--script` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `path` | no | no |

## `worktree`

Hidden: no

Usage:

    team worktree new <task> [--kind <kind>] [--seat <name>] [--session <name>] [--file <path>] [--json]
    team worktree list [--session <name>] [--file <path>] [--json]
    team worktree pull <task> --remote-session <id> [--seat <name>] [--session <name>] [--file <path>] [--json]
    team worktree remove <task> [--dry-run] [--branch <name>] [--session <name>] [--file <path>] [--json]

### Who may run it

`team-change` — the owner, the orchestrator's seat or the operator's seat manages worktrees; --session and --file are the owner's

### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--key` | yes | no | no |
| `-h` | no | no | yes |

### Positionals

None.

### `list`

Hidden: no

Usage:

    team worktree list [--session <name>] [--file <path>] [--json]

#### Who may run it

`team-change` — the owner, the orchestrator's seat or the operator's seat lists the worktrees; --session and --file are the owner's

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

None.

### `new`

Hidden: no

Usage:

    team worktree new <task> [--kind <kind>] [--seat <name>] [--session <name>] [--file <path>] [--json]

#### Who may run it

`team-change` — the owner, the orchestrator's seat or the operator's seat creates a worktree; --session and --file are the owner's

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--kind` | yes | no | no |
| `--seat` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `task` | no | no |

### `pull`

Hidden: no

Usage:

    team worktree pull <task> --remote-session <id> [--seat <name>] [--session <name>] [--file <path>] [--json]

#### Who may run it

`team-change` — the owner, the orchestrator's seat or the operator's seat pulls a remote session's result into a worktree; --session and --file are the owner's

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--remote-session` | yes | no | no |
| `--seat` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `task` | no | no |

### `remove`

Hidden: no

Usage:

    team worktree remove <task> [--dry-run] [--branch <name>] [--session <name>] [--file <path>] [--json]

#### Who may run it

`team-change` — the owner, the orchestrator's seat or the operator's seat removes a worktree; --session and --file are the owner's

#### Flags

| Flag | Takes a value | Repeatable | Hidden |
| --- | --- | --- | --- |
| `--branch` | yes | no | no |
| `--dry-run` | no | no | no |
| `--file` | yes | no | no |
| `--general` | yes | no | no |
| `--help` | no | no | no |
| `--json` | no | no | no |
| `--key` | yes | no | no |
| `--session` | yes | no | no |
| `-h` | no | no | yes |

#### Positionals

| Name | Optional | Repeatable |
| --- | --- | --- |
| `task` | no | no |
