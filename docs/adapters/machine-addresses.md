# Machine-qualified seat addresses

`team send` and `inbox_send` accept `seat@team@node`. The optional node uses the existing machine pattern: lowercase letters, digits, dots and dashes, at most 63 characters. There can be at most two address separators. Bare seats, nicknames and unqualified team addresses keep their existing grammar.

The node selects a route, not authority. This machine's name selects local resolution. An entity main or project grand orchestrator can select an existing entity `alarm-sources` peer before consulting local team names. A lead's main-outbox route must match the machine in its existing signed record. A host-signed lead message must match the signer's configured outgoing machine, and the client verifies that machine in the returned envelope. Unknown or foreign-entity nodes cannot supply their own transport target or bypass crossing policy. Existing administration arguments and signed caller identities retain the strict unqualified splitter: those interfaces already carry machine identity separately.

A bare `seat@team` selects the running local team first for every caller, even when a peer advertises the same name. The successful local resolver prints one hint on stderr, for example `note: alpha also runs on host-b; use seat@alpha@host-b to reach it`. Missing policy or cache diagnostics never block the local route. With no running local team, existing cross-machine selection applies, including refusal when several remote machines hold the name. Explicit peer selection does not depend on a local name being absent. Remote-main sends still carry `seat@team` to the destination; `LeadAddress` remains `{machine, team, seat}`. Signatures, caller placement, entity checks, host-signer proof and receiver admission are unchanged.

## Synthetic demonstration

Run on 2026-12-15 with Node v26.15.0 against the source helpers. Two fresh synthetic homes each registered a team named `alpha`; the source also registered an entity main, its existing entity peer policy and the peer's advertised team. A process-local hostname stand-in supplied `host-a`. A transport callback captured the destination instead of starting SSH; no real server, pane or credential store was accessed. The source crossing gate and normal local target resolver ran unchanged.

```text
seat@alpha@host-b => exit 0; transport target fixture@host-b; wire recipient seat@alpha; dry-run true; transport calls 1
seat@alpha@host-a => local team alpha on host-a; transport calls 0
seat@alpha => local team alpha on host-a; stderr "note: alpha also runs on host-b; use seat@alpha@host-b to reach it"; transport calls 0
seat@alpha@unknown => exit 1; machine unknown is not an alarm source of entity acme; transport calls 0
seat@alpha@HOST-B => exit 1; invalid address grammar; transport calls 0
seat@alpha@host-b@extra => exit 1; invalid address grammar; transport calls 0
host signer seat@alpha@host-b => {"machine":"host-b","team":"alpha","seat":"seat"}
host signer seat@alpha@unknown => the signed lead route names machine host-b, not unknown
```

The signer demonstration used two generated in-memory Ed25519 keys and synthetic route/placement objects. It made no signer-service connection. These observations demonstrate source routing and envelope shape, not remote delivery or network latency.

The local-first rule is shared by the send preflight and its normal resolver, so MCP `inbox_send` (which calls `runSend`) and internal daemon/watch sends retain the same local route. Direct runtime notices already bind a local root/session/seat and do not choose a peer by name. A normal local reply binds the original sender's agent/team; the owner's reply endpoint uses the same local resolver. Replies with signed remote origins retain their explicit return route. The peer hint adds no stdout/JSON payload field and changes no admission.
