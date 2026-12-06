# team forget

Removes one or more teams from this machine's registry, in one command. The record is the
machine's note that the team exists. Forgetting it does not stop panes, close workspaces, or
delete the team file. A daemon hosting the team through the registry stops the forgotten
root’s watch, send and bus routes. Each team's place in any project record is dropped with it. A word that
names more than one team is refused, and so is a repeated team, so a shared project name never
deletes two teams. A bad word removes nothing. Every id in one command is one request, one card,
and one Touch ID.

## Synopsis

    team forget <id...> [--dry-run] [--json]
    team forget <team-id> --unused-skeleton [--json]
    team forget <id...> --request [--reason <text>] [--json]
    team forget <id...> --approval <request-id> [--json]

Each word is a team id, a project name, or a session name.

## Who may run it

The owner, from a terminal outside herdr. A charter never refuses that run. It admits anyone else
only when it covers every team being forgotten, not the caller's folder. `--request` records every id as one request (`--reason
<text>` is the short reason the card shows) and removes nothing, including when that charter
covers the teams; the owner answers on the owner page. `--approval` runs that answer once. A
signed always rule for `team-forget` admits the run only when it covers every team being forgotten.
With dev mode on, a team's placed lead may forget its own team, and the main orchestrator a team
under it, with the `dev mode continues` warning and an audit line; every team in the list must
admit the caller ([development mode](development-mode.md)). Such a caller's `--request` records no
card: it is told to run the line without `--request`.
A run with no terminal and no such answer is refused:
`team forget: only the owner runs this, from a terminal outside herdr`.

Owners who relied on a wildcard general grant for `forget` now need a grant naming `forget` explicitly or a per-use `--request`/`--approval`.

### Preview an inactive team

In development mode, the placed main orchestrator can forget an inactive team of the same
entity, including a team in a separate checkout. A legacy registration without an entity
also qualifies when its canonical checkout is strictly inside the entity main team’s checkout.
The command checks all recorded terminal
sessions, the seat registry, unread mail, outstanding work claims, Git worktrees and the latest
activity. Each target must be clear of work and inactive for at least 14 days.

`team forget old-test another-test --dry-run` prints the proof for each target, or reports why
a target cannot be forgotten. It changes no records or approvals. Verified system notices
are excluded from unread work and activity. The preview and audit list the IDs of unread
system notices, and the notices stay in the mailbox. The live command checks the
proof again and logs it with a development-mode warning. A team remembered in an owner-approved
record can still be forgotten through the existing owner path.

### Retire an unused skeleton

From the skeleton's checkout, a placed lead in the same entity and root scope may run
`team forget <team-id> --unused-skeleton` while the machine is in `local-fast`. The
command requires an untouched registry-backed `team init` definition, an empty roster,
no evidence of an earlier launch, an absent terminal session, and no grants for the team
or checkout. It archives the definition under `~/.config/team/team-config/retired/` and
removes the active definition and registry row. The checkout and its queue floor stay in
place. Run `team init` again from the placed lead's pane to record the bootstrap initiator.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| the records are removed | one line per team: `team forget: forgot <id> (<project>); panes were not stopped and the team file was not deleted` | 0 |
| an unused skeleton is retired | `team forget: retired unused skeleton <id> (<project>); run team init from the placed lead's pane` | 0 |
| an inactive team is previewed | each team and its inactivity proof | 0 |
| a request is recorded | the owner-seat request line | 0 |
| no record matches | `team forget: no team record for "<id>"` | 1 |
| the forget is refused | `team forget: <reason>` — the caller is not the owner, or the word names more than one team | 1 |
| the invocation can't be read | `team forget: <problem>` and the usage | 2 |

## Examples

```console
$ team forget ; echo "exit $?"
team forget: a team id is required
Usage: team forget <id...> [--dry-run | --unused-skeleton] [--json]
       team forget <id...> --request [--reason <text>] [--json]
       team forget <id...> --approval <request-id> [--json]

Removes every named team from this machine's registry, in one command. Each word is a team id,
a project name, or a session name; a word that names more than one team is refused, and so is a
repeated team. Each team's place in any project record is dropped with it. Panes are not stopped
and the team file is not deleted. A bad word removes nothing.

--unused-skeleton takes one team id from that checkout. A placed lead in local-fast
may retire its untouched init definition and empty registry row, within the same
root scope as init, if there has been no launch and there are no grants.

The owner runs it from a terminal outside herdr, and a charter never refuses that run. A charter
admits anyone else only when it covers every team being forgotten, not the caller's folder. --request records every id as one request
(--reason <text> is the short reason the card shows) and removes nothing, including when that
charter covers the teams; --approval <request-id> runs it once the owner has answered on the owner page.
One card and one Touch ID cover the whole list. A signed always rule for team-forget admits the
run only when it covers every team being forgotten. With dev mode on, a team's placed lead forgets
its own team and the main orchestrator a team under it, with a warning; their --request records no
card and says to run the line without it. The placed entity main orchestrator may also forget an
inactive team of the same entity after checking that its sessions are stopped, it has no live seat,
unread mail, outstanding work or unpublished changes, and its last activity was at least 14 days ago.
--dry-run prints this proof or what prevents it, without removing records or recording an approval.

Exits 0 when the records are removed or a request is recorded, 1 when it is refused or a record
is not there, 2 when the invocation can't be read.
exit 2
$ team forget missing ; echo "exit $?"
team forget: no team record for "missing"
exit 1
$ team forget missing --json ; echo "exit $?"
{"format":1,"status":"missing","message":"no team record for \"missing\""}
exit 1
```
