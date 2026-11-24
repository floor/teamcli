# team events

The one change feed. It prints one JSON object per line for each change to a seat, a message or an
approval, across the teams the caller may read. A line names what changed, with at most a small
patch: enough to update one row, or to refetch one record. State stays the truth, so a lost line
corrupts nothing.

## Synopsis

    team events --json [--follow] [--since <seq>] [--kind <kinds>] [--team <teams>] [--entity <entity>] [--heartbeat <seconds>]
    team events --client <grant-file> --key <client-key-file> --json [--follow] [--since <seq>] [--kind <kinds>] [--team <teams>] [--heartbeat <seconds>]

## The envelope

    {"seq":1795460916525,"at":"2026-11-23T19:02:11.000Z","entity":"acme","team":"docs","seat":"lead","kind":"seat","ref":"seat:lead","patch":{"state":"idle"}}

| Field | Meaning |
| --- | --- |
| `seq` | The cursor. It increases across every team of the entity |
| `at` | When the change happened, as its source recorded it |
| `entity`, `team`, `seat` | What it concerns. `team` and `seat` are null when it concerns neither |
| `kind` | `seat`, `message`, `approval`, or a stream line: `heartbeat`, `resync` |
| `ref` | The record to refetch: a message id, `seat:<name>`, `prompt:<seat>`, a request id, or `usage` |
| `patch` | Optional and small. Only named keys, each a word, a name or a number |

A consumer ignores a kind or a patch key it does not know, so new ones can join without changing the
envelope.

| `kind` | `ref` | `patch` |
| --- | --- | --- |
| `seat` | `seat:<name>` | `state` (`working`, `idle`, `done`, `blocked`, `at-prompt`, `unreachable`), with `event` and `source` on a runtime transition; `done` is a finished turn no person has looked at yet, and `state: idle` with `event: seen` is a person's look at it; or `field`: `launch` (`stage`, `pane`), `model` (`model`), `roster` (`event`), `status` |
| `seat` | `usage` | `field: usage`. An account's figures moved. The figures are not in the line: read them with `team usage` |
| `message` | the message id | `state` (`new`, `read`, `acked`, `replied`, `held`), with `from`, `to` and `thread` when the source names them |
| `approval` | `prompt:<seat>` | `state` (`waiting`, `escalated`, `cleared`), with `prompt`, the kind of prompt |
| `approval` | a request id | `state` (`requested`, `answered`, `closed`) |
| `heartbeat` | null | none. `seq` is the current position |
| `resync` | null | `reason` (`cursor-too-old`, `source-gap`), with `oldest` and `newest` when known |

No line carries a message body, a prompt's text, a reason written by someone, a usage figure or key
material. The envelope has no field for them, and each patch key admits only a shape no sentence
fits.

## One cursor

TeamCLI keeps a sequenced, signed event log per team, and each seat's presence log has its own
sequence that is published into that team log. Neither orders two teams against each other, so
`team events` adds one retained index per entity, in `~/.config/team/events/`:

- The first follower to see a change gives it the next `seq` and appends one line. Under a lock, so
  several followers agree: one change has one `seq`, and each follower prints the same lines.
- The team logs stay the record. The index holds only these envelopes, is rebuilt from nothing if it
  is removed, and nothing else reads it.
- It keeps the newest 20,000 changes per entity.
- A new index starts its `seq` at the current time in milliseconds, so a cursor from an earlier index
  can never be taken for a position in the new one.

## Resuming

Keep the `seq` of the last line handled, heartbeats included, and pass it to `--since`. A change made
while no follower was running is picked up from the team logs on the next run.

When a cursor cannot be served, because it is older than the retained lines or belongs to an index
that is gone, the stream prints one `resync` line and carries on from the current position. Read a
fresh snapshot (`team status`, `team messages`) and keep following. A `resync` line that names a team
means that team's own log dropped records before the feed read them.

## Heartbeat

A `heartbeat` line is printed when the stream opens and then every `--heartbeat` seconds, 15 by
default. Its `seq` is the current position, so a consumer can tell "nothing changed" from "the feed is
dead": no line for longer than the interval means the feed is gone.

## What is event-driven

The follower sleeps until the operating system reports a changed file, and reads only what changed.
Nothing polls on the consumer's side. The heartbeat also re-reads the sources once per interval, so a
notification the system dropped delays a change by at most one heartbeat.

| Change | Source | When it reaches the feed |
| --- | --- | --- |
| Message stored | The mailbox and the team log | At once |
| Message read, acknowledged, answered | Its signed receipt in the mailbox | At once while a follower runs. A read made with no follower running comes from the bus's reconcile pass (every 120 s by default) |
| Seat working, done, blocked, at a prompt | The team watch, which waits on the terminal host's status changes | As soon as the watch records it |
| Seat seen (`done` turning `idle` when a person focuses the pane) | The team watch | As soon as the watch records it. A record for people: it is never a notice to a lead, whatever a routing setting adds |
| Seat idle | The team watch | After the team's idle window |
| Runtime presence | The daemon's presence publisher, where the seat's CLI reports it | Within its 500 ms pass |
| Launch, pane, seat gone | The team's state record | At once |
| Declared model | The team's stored definition | At once. A model switched inside a CLI is not seen here |
| Usage | Readings the watch takes from the seats' screens | When the watch's pass next reads them |
| Owner requests | The request folders | At once |

**Pane labels and titles are not in this feed.** They live in the terminal host, and a consumer that
shows them reads them there. The host has a change subscription of its own, which a consumer can use
directly; this version does not relay it.

The feed adds nothing to `team send`: it reads what a send already wrote, from another process, and
runs only while a follower does.

## Who may read what

The rule is the one the reads keep, applied to every line.

- **A seat** reads its own team.
- **The owner** reads the entity of the team folder it stands in, or the one `--entity` names.
- **A client** reads each team for which it holds a live grant carrying `events`
  (see [team grant](grant.md#the-events-right)), under the same key and in the same entity as the
  grant it presents. The list is read again as lines flow, at most once a second, and at each
  heartbeat, so a revoked or expired grant stops that team's lines. The stream ends with exit 1 when
  no team is left, or when a team it named with `--team` is gone.

Another entity's changes are in another index and never reach the stream. `--team` naming a team
outside the caller's reach is refused rather than answered with silence. An owner request that names
no team is shown to the owner only.

The right is read-only: it sends nothing and changes nothing. A client run writes one audit line to
the team's log when it opens, and the follower maintains the index.

## Flags

| Flag | Meaning |
| --- | --- |
| `--json` | Required: the feed is NDJSON |
| `--follow` | Keep streaming. Without it, print what is retained after `--since` and one heartbeat, then exit |
| `--since <seq>` | Resume after this seq. Without it, start at the current position with no history |
| `--kind <kinds>` | Only these kinds, comma separated: `seat`, `message`, `approval`. Stream lines always pass |
| `--team <teams>` | Only these teams, comma separated |
| `--entity <entity>` | The entity to read, for the owner outside a team folder |
| `--heartbeat <seconds>` | Seconds between heartbeats, 1 to 300 |
| `--client <grant-file>`, `--key <client-key-file>` | Read as a client |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The feed ended: a read without `--follow` finished, or the follower was stopped |
| 1 | Access was refused, or withdrawn while following |
| 2 | The invocation can't be read |

With `--json`, a refusal is one `team.error` document on stdout, with the id `events.usage` or
`events.refused`.
