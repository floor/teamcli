# team client

The app-key side of a client grant. `keygen` writes one Ed25519 pair for a client app:
`client.key` holds the private half, mode 0600, and `client.pub` holds the public half and its
key id. A directory it creates is mode 0700. The pair is never replaced — a second run against a
directory that already holds one is refused.

The directory is the placement rule, not a suggestion: it must sit under
`~/.config/team-client`, and a path overlapping a registered team root or lobby, or the OS temp
folder, is refused, as is a symbolic link anywhere on it. This is where a same-user process could
still read the key, and the command says so rather than implying otherwise:
`key isolation: enforced against team panes (key file still readable by same-user processes)`.

What the check reads, and where it stops. It reads every registered team's root, recorded seat
folders, worktrees and lobbies as they are on disk, each team's root resolved once. A seat folder
that is no path, a state or root it cannot read (a link to nothing, an unreadable folder on the
way) refuses, naming the record and its repair; `team doctor` names the same records first. A
registered root that is genuinely not there is passed over — no folder below it exists to hold the
key — and `team doctor` warns about the stale entry. The check runs when the key is read, so
it does not cover a folder created at a missing root between the check and the send, nor any
other change a process of the same account makes in between.

A key pair alone admits nothing. The owner issues a grant for it with
[`team grant`](grant.md) `--client`, bound to the client id, the entity and the key's directory,
expiring in at most seven days unless the owner's `client-grant-max-duration` policy says otherwise
(up to no end date, see [How long a client grant lasts](../concepts/client-grant-duration.md)); the owner withdraws it by grant id with
[`team revoke`](revoke.md). The client then sends with `team send --client`, signing each request
with `client.key`. `team client` itself never signs a grant, a request or a drop.

To register an allowed client without an owner-terminal command, run
`team grant --client <id> --entity <entity> --public-key <file> --request`. Add `--inbox` if
the client reads its own replies. The owner answers the card once, then you repeat the same
arguments with `--approval <request-id>`. Keep the same public key for both steps. The grant
uses the owner’s duration policy and reaches the entity’s orchestrator. See
[plain client grant approval](grant.md#a-plain-client-grant-the-owner-approves-on-the-owner-seat).

A grant that carries `--inbox` also admits the read side: the client runs
`team messages --client <grant-file> --key <key-file>` to see the replies a seat wrote on the
threads it opened, and `--ack <id>` to write the read receipt. The read is a signed request too,
and it is refused for a grant without `--inbox`; the owner issues a new grant to widen the
vocabulary, since a grant is never rewritten. See [`team messages`](messages.md) for the flags,
the reading and the exit codes.

## Synopsis

    team client keygen --out <dir> [--json]
    team client bridge --client <grant-file> --key <client.key> --sink <sink.json> --state <dir> [--from <latest|reply-id>] [--once] [--ping]
    team client bridge --status --state <dir> [--json]

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `--out` | `<dir>` | the directory to write `client.key` and `client.pub` into; created 0700 when absent; required |
| `--json` | — | emit the structured `team.client.keygen` JSON document on stdout (`schema/client.schema.json`) |

## Who may run it

| Caller | May |
| --- | --- |
| anyone | write a fresh key pair in an allowed directory |

No team file, seat, registry record or terminal is read: the key belongs to the caller, and only
the owner's signed grant makes it mean anything.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| the pair is written | `client key: <path>`, `client public key: <path>`, `client public key id: <id>`, and the isolation line | 0 |
| the directory is refused or the pair cannot be written | `team client keygen: <why>` | 1 |
| no subcommand, an unknown subcommand, or invalid arguments | `team client: <why>` and the usage | 2 |

## team client bridge

The way back to a client, with no seat in the path. A seat's `team reply` writes into the client's
inbox folder, and a folder wakes nobody. The bridge is one job per client: it reads that inbox with
the client's own `--inbox` grant and key and hands each new reply to one sink.

It runs from a job outside the team panes, and is refused inside one. A bundle grant does not admit
the inbox read; the owner issues a plain `--inbox` grant for the same key, and that grant reads
replies on the threads a bundle opened too.

The sink file is private (mode 600) and names one of two sinks:

    {"format": 1, "kind": "signed-outbox", "dir": "<connector outbox>", "from": "teamcli", "self_ping_hours": 24}
    {"format": 1, "kind": "http", "url": "https://…", "header": "Authorization", "secret_file": "<path>", "self_ping_hours": 24}

- `signed-outbox` drops a signed-inbox record into a connector's outbox, the same record a remote
  front's inbox stores and pushes to its webhook. Its nonce comes from the reply id, so a record
  written twice is one message there.
- `http` posts the same signed record, with the reply id as `id` and the nonce as `Idempotency-Key`.
  Redirects are not followed. The secret's prefix picks the authentication: `whsec_` signs each post
  as Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`), `crsr_` is sent as
  `Authorization: Bearer`, and any other value goes as it is in `header`.

| Word | Means |
| --- | --- |
| `accepted` | the sink took it: a 2xx, or the record is durable in the connector's outbox. **Not** that the client read it |
| `connector-queued` / `connector-sent` | the record waits in the outbox / the connector sent it on its link. The front's own answer is not visible from here |
| `not-accepted` | the sink refused or could not be reached; the reply stays next and is retried, in order |
| `in-doubt` | the post may have arrived and no answer says so. On a sink that cannot dedupe it is never posted again; it stays readable in the inbox, and `--status` lists it |

**First run.** With no state the bridge records the newest reply as its starting point and posts
nothing older. `--from <reply-id>` starts just after that reply instead. It applies only to a first
run: once a state exists the state wins, so a service definition can keep the option. A damaged state file is refused and left in place, never restarted from scratch.

**Restart.** The state folder (mode 700) holds the last accepted id and the reply being posted. No
read receipt is written: a sink accepting a message is not the client reading it.

**Self-ping.** Every `self_ping_hours` (24 by default, 0 for off) a pass that just read the inbox
sends one line that says it needs no answer, and `--status` shows when it last worked. `--ping`
sends one now. On a webhook sink this wakes the client once a day. It proves the read, the key and
the sink's acceptance, and no further.

Logs carry ids and states only: no body, no URL, no secret.

| Outcome | Exit |
| --- | --- |
| the pass worked, or the run was stopped | 0 |
| refused, or `--once` found the read or the sink failing | 1 |
| invalid arguments | 2 |
