# team

Ship with a team that never sleeps. Specialized agents, from any lab.

> **Deprecated:** TeamCLI 0.5 is deprecated. Try 1.0 with `npm i -g team@next`. Migration guide: [https://teamcli.io/docs/migrating/](https://teamcli.io/docs/migrating/)

`team` is a small command-line tool with no runtime dependencies: you set the roster, the
agents do the work in [herdr](https://herdr.dev) panes, and you stay the one who decides.
It is early and herdr only. Every command `team --help` lists is here. Bun 1.4 or later runs it.

- **Any model, in any seat.** Put the right agent from any lab on each role, and swap it without rewriting the team.
- **Safe by design.** Agents move fast inside the envelope you set, and stop at its edge.
- **The watch tells you.** It reports idle seats and nudges the operator.

## Install

TeamCLI 0.5 is deprecated; for new setups and upgrades, install TeamCLI 1.0:

```sh
npm i -g team@next
```

If you still need the final deprecated 0.5 release:

```sh
npm install -g team
team --version # 0.5.27
```

## Your first team in five minutes

```sh
mkdir hello && cd hello && git init
team init                  # writes the team into this machine's registry
team config edit           # name your seats; any CLI fits any role
team doctor                # what this machine still needs
team up --dry-run          # every command it would run, and every refusal
team up                    # starts the session and its seats
```

The team lives in this machine's registry, not in the project: `team init` writes it there and
`team config get|set|unset|edit` edits it, so nothing is committed and a fresh clone carries no
team. A project that still has `.agents/team.yaml` from 0.5.3 moves it with `team migrate`.

## The few ideas

**Team configuration.** The team's record in the registry holds the roster and the owner's
sections — `budgets`, `trust`, `grant`, `delegates` — and the commands read it as the record.
`team config` reads and edits it. The whole format is in
[team configuration](https://github.com/floor/teamcli/blob/main/docs/team-file.md).

**Seats.** A seat is one role, one model, one launch command, in its own pane. Any CLI fits any
role: `vendor`, `model` and `version` name what it runs, `count` adds instances, and `parked`
or `stopped` keeps it out of reports or out of `up`. Swap a seat with `team config set`.

**Owner, grants, policies.** The owner is a person at a terminal outside herdr. Only the owner
grants rights: `team grant` and `team delegate` record what a seat or pane may do, `budgets`
and `trust` set what it may spend and reach. Agents move inside that envelope and stop at its
edge. Approvals guard against mistakes, not against a hostile process running as the owner.

## The commands you'll use

| Command | What it does |
| --- | --- |
| [`team init`](https://github.com/floor/teamcli/blob/main/docs/commands/init.md) | writes the team into the registry |
| [`team doctor`](https://github.com/floor/teamcli/blob/main/docs/commands/doctor.md) | checks this machine against the team |
| [`team up`](https://github.com/floor/teamcli/blob/main/docs/commands/up.md) / [`team down`](https://github.com/floor/teamcli/blob/main/docs/commands/down.md) | starts or stops the session and its seats |
| [`team status`](https://github.com/floor/teamcli/blob/main/docs/commands/status.md) | the team against the running session, each difference with its repair |
| [`team seats`](https://github.com/floor/teamcli/blob/main/docs/commands/seats.md) | each seat's state, and where it was read |
| [`team send`](https://github.com/floor/teamcli/blob/main/docs/commands/send.md) | one message to one seat, with a delivery report |
| [`team drops`](https://github.com/floor/teamcli/blob/main/docs/commands/drops.md) | the messages waiting for this seat |
| [`team waits`](https://github.com/floor/teamcli/blob/main/docs/commands/waits.md) | who waits on whom, and since when |
| [`team watch`](https://github.com/floor/teamcli/blob/main/docs/commands/watch.md) | reports idle seats and nudges the operator |
| [`team register`](https://github.com/floor/teamcli/blob/main/docs/commands/register.md) | writes the record for a seat that is already running |
| [`team next`](https://github.com/floor/teamcli/blob/main/docs/commands/next.md) | claims the next task; `team plan` shows the queue |
| [`team check`](https://github.com/floor/teamcli/blob/main/docs/commands/check.md) | reports the differences, each with its repair |

Every command, flag, refusal and exit code is in
[the command reference](https://github.com/floor/teamcli/blob/main/docs/commands/README.md).

## What's new in 0.5.27

This is the final 0.5.x release (`0.5.26` was intentionally skipped to avoid a version collision
with a different local build). TeamCLI 0.5 is deprecated — try 1.0 with `npm i -g team@next` and
see the [migration guide](https://teamcli.io/docs/migrating/).

- **Once-per-day deprecation notice.** Interactive CLI runs print one line to `stderr`:
  `TeamCLI 0.5 is deprecated. Try 1.0 with npm i -g team@next. Migration guide: https://teamcli.io/docs/migrating/`
  at most once per local calendar day per user. Deduplication uses an atomic dated marker file
  under `~/.config/team/notices/` (`O_CREAT | O_EXCL | O_NOFOLLOW`) with no network calls. `stdout`,
  `--json` output, non-TTY/piped scripts, `CI` runs, and daemon/watch/broker/bus/mcp/hook commands
  stay untouched, and inaccessible or unsafe state folders are skipped silently.

## What's new in 0.5.21

- **Restore with proof.** The automatic restore sweep leaves live seats alone and relaunches
  or moves a record only when the recorded pane is proven gone. A wrapper launch's conversation
  check stays "not measured" when its store is unknown.
- **Messages stay in the inbox.** A send that cannot be delivered keeps the pending message,
  prints the reason and exits 1. Restored seats need conversation proof to send as themselves.
- **Team commands for leads and operators.** They run their own team's commands within the
  owner's reserved gates; the complete exceptions are in the changelog.
- **Launch and mail tools.** `team launchers migrate` moves mapped scripts to launcher
  declarations, `team swap` starts a seat with another preset, and `team drops archive` moves
  settled mail. Each offers a dry run.
- **Quiet channels and quota reports.** Claude Code seats use the inbox channel by default;
  temporary copies start quietly in the common lobby. The watch reports an exhausted quota
  and warns the lead when the weekly quota falls below 20%.

## What's new in 0.5.10

0.5.10 makes one rule absolute for messages: none is ever typed into a seat. A message reaches
its recipient through the seat's own event adapters — a channel push, a socket frame, its
runtime's queue — through its inbox, or through its drop folder for its next read. No send
presses a key in a pane, and the watch never nudges one by typing; launch lines, dialog answers
and exit keys remain the commands' own typing, not a message. A seat that no route can wake still
gets the message: it waits in the bus inbox, and the command says so in plain words.

Each seat has a delivery class — `push`, `between-turns`, `pull-on-turn` or `none` — measured from
its CLI's profile and refined by what its launch installed. `team send` appends the receiving
seat's class to its outcome line, `team status`'s REACH column says whether a send's socket leg is
eligible, and `team check` names a seat whose live socket a send would skip, with the repair. A
Claude seat behind a provider wrapper is read as the model and version the file declares, unless
the provider's own banner names a different model — then the banner's id is the reading and the
drift shows.
`team restart <seat>` resumes the recorded conversation, and `team up` after `team down` resumes
what `down` retained. `team config set --request` and `team add --request` file an owner request
from a folder that is not a checkout, keyed by the team's registry record. `team config set` and
`team config unset` rewrite only their key's lines, so the record's comments stay, and
`team agents prune` and `team brief prune` retire stale records.

0.5.5 moved the team's definition into the registry: run `team migrate` once in each project,
then `team config` edits the team. See
[UPGRADE-0.5.5.md](https://github.com/floor/teamcli/blob/main/UPGRADE-0.5.5.md).

The full list is in [CHANGELOG.md](https://github.com/floor/teamcli/blob/main/CHANGELOG.md).

## Learn more

- [Migrating to TeamCLI 1.0](https://teamcli.io/docs/migrating/) — move from 0.5 to `team@next`.
- [Team configuration](https://github.com/floor/teamcli/blob/main/docs/team-file.md) — the registry record, `team config`, the format by example, then every section field by field.
- [The command reference](https://github.com/floor/teamcli/blob/main/docs/commands/README.md) — every command, flag, refusal and exit code.
- [Upgrading to 0.5](https://github.com/floor/teamcli/blob/main/UPGRADE-0.5.md) — from 0.3.5 or 0.4.x.
- [Moving to 0.5.5](https://github.com/floor/teamcli/blob/main/UPGRADE-0.5.5.md) — run `team migrate` once in each project.
- [Security](https://github.com/floor/teamcli/blob/main/SECURITY.md) — report a weakness in private.

The project is TeamCLI; the site is [teamcli.io](https://teamcli.io) and the founding text is
[RFC 000](https://github.com/floor/teamcli/discussions/147).

## License

MIT
