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

## Team leads on paired machines

A route can also carry signed messages between placed leads of the same entity. Add
`--lead-key <sha256> --local-lead-key <sha256>` to both halves of `allow`. The two
values are the full SHA-256 digests of the remote and local host signers' Ed25519
SPKI DER public keys. The owner sees both fingerprints in one request. The ordinary
main-orchestrator route continues to use its existing request and commands.

The administrator provisions the public route in
`/etc/teamcli/lead-routes/acct-<seat-account-uid>.json`, owned by root with no group
or world write access. Set `home`, `entity`, `machine`, `peer`, `local_key`, and
`peer_key` to the account home and signed pair. On the Mac also set `ssh` to the
existing server SSH target and `seat` and `team` to the route's main orchestrator.
The Mac daemon opens the direct link. It uses SSH multiplexing for the existing
`remote-main send/export/ack` exchange independently of alarms.

Run `team remote-main signer-key --source-uid <uid> --private-key <absolute-path>` under the
isolated service account before asking for the route. It creates the key atomically if absent
and prints only the public SHA-256 fingerprint on every run.

The administrator runs `team remote-main signer --source-uid <uid> --private-key <absolute-path>`
from a host-owned install under a service account distinct from the seat account.
The service needs a private key file accessible only to that account and a
host-owned socket directory at `/var/run/teamcli-leads/acct-<uid>` accessible to
the seat account's group. The signer verifies the socket peer and its current
placement before it signs. The command process receives only the signed envelope
and writes it to its durable outbox. The receiver checks the peer fingerprint and
current lead address, stores each ID once, and runs its local wake routes.

A lead uses the usual `team send <seat>@<team> <text>` and `team reply <id> <text>`.
`Queued` means the sending machine has a durable signed record. A disconnected
machine sees the same ID when the link returns. The receiver can queue a message
in the lead's inbox even when no live wake route is available.
