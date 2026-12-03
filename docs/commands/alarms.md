# team alarms

Carries alarms between machines. A climb (a lead with old unread mail, a stuck prompt, a whole team
idle with open work) goes to the entity's orchestrator, which is looked up in this machine's
registry. When the entity's main team runs on another machine, the climb has nobody to tell here,
so it is kept in this machine's alarm outbox, `~/.config/team/alarm-outbox/<id>.json`, signed with
this machine's key and named by the climb's id, so an episode is kept once. The machine that hosts
the entity's orchestrator pulls the outbox and delivers each alarm to its orchestrator's inbox.

`export` prints the alarms that wait, each signed. `ack` marks the named alarms as taken by another
machine; they are then no longer exported. A seat is refused for both: they are the machine's own
records.

`pull` runs on the receiving machine. For each machine named by the entity policy
`alarm-sources` (`name=ssh-target` pairs), or for the one machine `--node` and `--from` name, it
runs `team alarms export` there over `ssh` in batch mode, verifies each record against that
machine's pinned key, delivers the new ones as notices to the entity orchestrator's inbox (an
alarm already delivered is not delivered again), and acknowledges them. The first pull from a
machine pins its public key in `~/.config/team/alarm-pins/<name>.json`; that pin is not yet signed
by the owner, and `team doctor` says so. The daemon runs the same pull every 20 seconds while
`alarm-sources` names a machine, and backs off when one cannot be read.

`team doctor` shows the outbox on the sending machine (how many alarms wait, and when they were
last fetched) and the pull on the receiving one.

    team alarms export [--json]
    team alarms ack <id...> [--json]
    team alarms pull [--node <name>] [--from <ssh-target>] [--json]

Exits 0 when done; 1 when refused or a machine could not be read; 2 when the invocation can't be
read.
