# Machine-qualified seat addresses

`team send` and `inbox_send` accept `seat@team@node`. The optional node uses the existing machine pattern: lowercase letters, digits, dots and dashes, at most 63 characters. There can be at most two address separators. Bare seats, nicknames and unqualified team addresses keep their existing grammar.

The node selects a route, not authority. This machine's name selects local resolution. An entity main or project grand orchestrator can select an existing entity `alarm-sources` peer before consulting local team names. A lead's main-outbox route must match the machine in its existing signed record. A host-signed lead message must match the signer's configured outgoing machine, and the client verifies that machine in the returned envelope. Unknown or foreign-entity nodes cannot supply their own transport target or bypass crossing policy. Existing administration arguments and signed caller identities retain the strict unqualified splitter: those interfaces already carry machine identity separately.

When a caller has an existing cross-machine route and both a running local team and a known peer team have the same name, an unqualified address refuses and names the qualified choices. Ordinary local seats keep their local resolution. Explicit peer selection does not depend on a local name being absent. Remote-main sends still carry `seat@team` to the destination; `LeadAddress` remains `{machine, team, seat}`. Signatures, caller placement, entity checks, host-signer proof and receiver admission are unchanged.

## Synthetic demonstration

Run on 2026-12-15 with Node v26.15.0 against the source helpers. Two fresh synthetic homes each registered a team named `alpha`; the source also registered an entity main, its existing entity peer policy and the peer's advertised team. A process-local hostname stand-in supplied `host-a`. A transport callback captured the destination instead of starting SSH; no real server, pane or credential store was accessed. The source crossing gate and normal local target resolver ran unchanged.

```text
seat@alpha@host-b => exit 0; transport target fixture@host-b; wire recipient seat@alpha; dry-run true; transport calls 1
seat@alpha@host-a => local team alpha on host-a; transport calls 0
seat@alpha => exit 1; ambiguous across machines; use seat@alpha@host-a or seat@alpha@host-b; nothing was sent; transport calls 0
seat@alpha@unknown => exit 1; machine unknown is not an alarm source of entity acme; transport calls 0
seat@alpha@HOST-B => exit 1; invalid address grammar; transport calls 0
seat@alpha@host-b@extra => exit 1; invalid address grammar; transport calls 0
host signer seat@alpha@host-b => {"machine":"host-b","team":"alpha","seat":"seat"}
host signer seat@alpha@unknown => the signed lead route names machine host-b, not unknown
```

The signer demonstration used two generated in-memory Ed25519 keys and synthetic route/placement objects. It made no signer-service connection. These observations demonstrate source routing and envelope shape, not remote delivery or network latency.
