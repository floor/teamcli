# Alarm and main-outbox push stream

The entity-main daemon holds one long-lived connection for each configured `alarm-sources` node. It runs `team alarms follow` over the existing one-way SSH route. Alarms, external alarms and main-outbox messages share this connection and its stdin acknowledgements. Healthy sources have no 20-second pull timer; only an older source that exits 2 before hello uses the existing per-node pull backstop. The separate lead-envelope link is unchanged.

## Frames and checks

All frames are NDJSON, capped at 64 KiB per line, including an unterminated partial line. The source sends a v1 hello containing its machine label, existing public message key and existing pin-standing text. The receiver checks the same machine pin before importing anything and rechecks it while receiving. No port, credential or key is added; `ALARM_PIN_STANDING` is unchanged.

The source attaches its outbox watches before the catch-up scan. It sends `alarm` frames, optional `main-state` routing metadata and `main-message` frames, then a `caught-up` boundary and live frames. One captured delta completes catch-up even while producers continue sending. New file events use targeted exports through the original export rules. The bounded recent-id cache can evict an id; that causes at most a replay, and the durable receiver identity still deduplicates it.

`alarms/deliver.ts` is shared by pull and follow: identical Ed25519 verification, entity/project recipient routing, exact external target and non-human/non-owner checks, `alarmNoticeId`, durable runtime notice, and pulled-alarm index. Refused records are left unacknowledged and logged once per source/id. A successful existing mailbox record is acknowledged without another mailbox or index write.

Main-outbox traffic additionally carries encoded selectors for the receiver's existing entity-main identity. `remote-main/follow.ts` reuses `verifyRemoteMain` and `admitRemoteMain`: the same owner-signed record, SSH ancestry, exact seat/team/machine and fresh verification on reads and acknowledgements. It does not expose addressed lead envelopes. `receiveMainExport` is shared with `pullMainOutbox` and retains its pin, signature, entity, recipient, cycle and durable imported-message checks. Roster metadata is pushed on registry/owner-record changes. The hop starts no pane probes; cached status rows retain their original timestamps and read-only status commands refresh them.

Alarm acknowledgements are `{type: ack, ids: [...]}`; main acknowledgements add `stream: main` and `entity`. Unknown fields, malformed ids and batches over 256 ids refuse. A maximum-length batch fits the 64 KiB line allowance. Both sides await writable backpressure rather than accumulating ack promises. Source acknowledgement uses the original exclusive `.acked` sidecars. A disconnect before the ack replays the original signed record; the receiver finds the same durable mailbox id and re-acks.

Oversized signed records are never truncated or altered. They stay unacknowledged with a diagnostic and remain available through one-shot pull.

## Connection lifecycle

The supervisor waits for a child's close and its last receiver operation before replacing it. Policy or local-main identity changes retire that node's child before launching a successor. `entities.yaml` and the team registry are watched; configuration-feed failures retry with reconnect backoff. Each frame rechecks the configured source and pin, so a failed watch does not admit a removed route.

The design sets reconnect delays from 1 to 60 seconds, with up to 25% positive jitter capped at 60 seconds. Catch-up resets the delay. The hello deadline is the old alarm export's 30-second allowance. Until caught-up, every frame renews that same progress allowance; a source that stops after hello is disconnected and retried. The older-build fallback keeps the old 20-second cadence, 120-second child deadline and five-minute failure ceiling. An invalid stream after hello is a reconnect failure, never an old-build fallback.

Local `ssh_config(5)` read on 2026-12-15 describes BatchMode as disabling user interaction and StrictHostKeyChecking as refusing unknown or changed host keys. The design selects `ServerAliveInterval=15` and `ServerAliveCountMax=2`; these detect an unresponsive transport through encrypted-channel keepalive, not application progress. Local `ssh(1)` says: “ssh exits with the exit status of the remote command” and “255 if an error occurred”. Thus only remote status 2 before hello selects compatibility pull. No claim is made from a real-server SSH run, and none was performed.

## Synthetic measurement

Two fresh scratch homes held a synthetic source and receiver. The source used the real follow/watch path, existing signed alarm/main records, and the real remote-main owner-record verifier with an in-memory synthetic key store and synthetic SSH ancestry. The receiver used the real pin, signature, recipient and durable mailbox helpers. In-process byte streams stood for the connection; no network, server, live pane or real credential store was used, and no test runner was started or test file created or changed.

Measured queue-to-durable-receiver latency:

| Record | Latency |
| --- | ---: |
| Block alarm | 59.17 ms |
| Exact external alarm | 399.66 ms |
| Main-outbox message | 406.83 ms |

The receiver wrote three notices; both source outboxes had zero unacknowledged records after stdin acks. Follow stopped with exit 0. This measures the local event/verification/durable-write path, not SSH network latency or CLI wake/read latency.

## Receiver visibility

`team daemon status` prints one row per source; `team daemon status --json` carries the same rows at `daemon.alarmStreams.sources`. Each row has `node`, `state` (`connecting`, `connected`, `fallback-pull`, `backoff` or `refused`), `connectedSince`, `lastFrameAt`, `alarmsDelivered`, `mainMessagesDelivered` and `lastError`. Counts are new durable imports over the stream since this daemon started; replays and compatibility pulls do not increment them. Reconnects retain counts. The heartbeat persists the same reading; an unanswered probe is still reported as unanswered.

The receiver logs verified hello plus caught-up as connected, a disconnect or refusal, and the change to compatibility pull. Repeated identical connection errors are suppressed until a successful connection. Ordinary transport errors include the exit status and bounded error output; a spawn failure is no longer silent. A main-outbox admission refusal remains visible even if the alarm stream reaches caught-up.

Source selection is unchanged: registered teams supply their entity names; only a signed, unexpired entity `alarm-sources` declaration supplies nodes. No declaration, an empty declaration, or no registered entity starts no slot. Policy and registry read failures now appear as `configurationError`, as do conflicting targets for a node (the existing first-target selection is retained). Main-outbox selectors use those same nodes and the existing locally registered entity-main identity; no separate main-outbox node policy is consulted. Without that identity the slot carries alarms only. A configuration change-feed failure is reported and retried, but no longer prevents readable source policies from starting their connections. A configuration read that throws is reported and retried with the existing reconnect backoff.

New local alarm-index and main-message origin records carry `via: stream` or `via: pull`. `team alarms list` and `team messages` show it in text and JSON. These are local diagnostics outside signed records: `REMOTE_PULL_RULE`, signatures, pins, recipient checks and acknowledgement rules are unchanged. Replays preserve the first import's route. Older records have no route attribution; their signed rule text alone does not distinguish pull from stream.
