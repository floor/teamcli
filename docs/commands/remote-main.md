# team remote-main

The entity's main orchestrator of another machine: a machine that runs some of an entity's teams
while the entity's main orchestrator runs on another one. The owner names that orchestrator here
once, and it then reaches the entity's teams on this machine over `ssh`, as they reach it.

`allow` records the owner's signed word that `<seat>@<team>` on machine `<name>` is the entity's
main orchestrator here. `--request` asks the owner, `--approval <id>` writes the record once the
owner answered; no other way writes it. `show` reads the record and says whether it verifies now.
`revoke` moves it aside, and it admits nothing from then on; a seat is refused.

`send`, `reply`, `export` and `ack` are what the orchestrator's own machine runs here over `ssh`.
Each is admitted only when the record verifies against this machine's owner key, the call arrived
over `ssh` with no terminal host or agent between, and it names the record's entity, seat and
machine. `send` sends one message to a declared seat of a team of the entity on this machine,
through the ordinary [`team send`](send.md). `reply` answers a message this machine's seats sent
to the main orchestrator. `export` prints the messages that wait for it, each signed, and the
entity's teams here; `ack` marks those the other machine took.

    team remote-main allow --entity <entity> --seat <address> --from-machine <name> --request [--reason <text>] [--json]
    team remote-main allow --entity <entity> --seat <address> --from-machine <name> --approval <request-id> [--json]
    team remote-main show --entity <entity> [--json]
    team remote-main revoke --entity <entity> [--json]
    team remote-main send <address> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--subject <text>] [--json]
    team remote-main reply <id> [<message>] --entity <entity> --as <address> --from-machine <name> [--stdin] [--json]
    team remote-main export --entity <entity> --as <address> --from-machine <name> [--json]
    team remote-main ack <id...> --entity <entity> --as <address> --from-machine <name> [--json]

An `<address>` is `<seat>@<team>`. A general grant never admits this command.

Exits 0 when done, 1 when refused, 2 when the invocation is wrong; `send` and `reply` exit as the
send they run.
