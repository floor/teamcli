# Runtime block observations

TeamCLI installs observational CLI hooks at launch and consumes the existing managed Codex event stream. No terminal-host subscription or per-seat status-wait child is started. The periodic profile screen reader remains the backstop. TeamCLI does not own the CLI's output stream, so an output-change screen callback without the terminal host is not available in this implementation.

Each hook carries the seat, session, state folder and managed launch binding from its private generated settings. It reads bounded JSON from stdin, stages only a canonical presence observation, and writes no permission decision. The daemon ingester rejects predecessor bindings. Only bounded prompt descriptions are retained; transcript paths and session contents are never opened.

The generic delivery event is `SeatBlockEvent`: `type: seat.block.changed`, `seat`, prompt `kind`, `state: blocked|cleared`, launch binding, episode, timestamp, optional pane and excerpt. Delivery is a subscriber, so a later workflow consumer can use the same typed transition. The existing canonical presence log retains the originating observation.

## CLI coverage and evidence

Sources were read on 2026-12-15. A supported hook is a documented prompt-open observation, not a tool-preflight hook that might run without ever asking a person.

| CLI | Prompt-open route | Clear / lifecycle route | Evidence / limits |
| --- | --- | --- | --- |
| Claude Code | `PermissionRequest`; existing filtered `Notification` remains a delayed fallback | Existing prompt-submit and Stop hooks | [Primary hook reference](https://code.claude.com/docs/en/hooks). Settings are passed by the existing launch writer. A launch with its own settings keeps the existing opt-out. No initial folder-trust or question-open event is inferred. |
| Gemini | `Notification`, exact `ToolPermission` subtype | `BeforeAgent`, `AfterAgent`, `SessionStart` | [Primary hook reference](https://geminicli.com/docs/hooks/reference/); installed public `bundle/docs/hooks/reference.md` agrees. Hooks merge into the project settings through the existing guarded inbox writer. Existing user hooks/settings remain; no system or user configuration path is replaced. |
| Codex | Existing managed app-server `thread/status/changed` waiting flags | Existing active/idle and turn events | `src/daemon/presence/codex-app-server.ts` records the generated 0.161.0 protocol measurement. Approval and user-input flags retain distinct kinds. An unmanaged CLI has no newly proven prompt-open hook and stays on screens. |
| Vibe | Project `notification`: `approval_requested`, `question_asked` | `pre_agent`, completion/failure notification; session-start bootstrap | [Primary hook reference](https://docs.mistral.ai/vibe/code/cli/hooks); installed public `vibe/core/hooks/models.py`, `vibe/app_server/_host_hooks.py`, `_unified_harness_backend_adapter.py`. The generated block is merged into `.vibe/hooks.toml`, retaining unrelated hooks byte for byte and reusing the existing project-config Git exclusion guard; tracked config is never edited. A changed/foreign generated block refuses launch; it is never adopted for a different seat. Existing trust policy is unchanged. |
| Antigravity | Profile screen backstop | Profile screen backstop | [Primary hook reference](https://antigravity.google/docs/hooks/) lists session/tool/invocation/Stop events, without a documented prompt-open event. Pre-tool is not blocked evidence. |
| Grok | Profile screen backstop | Profile screen backstop | [Terminal UI hook reference](https://docs.grok.com/build/features/hooks) lists Notification but does not specify a permission-open subtype. It also distinguishes a denied tool from an open prompt. No subtype is guessed. |
| Cursor | Profile screen backstop | Profile screen backstop | [Hook reference](https://cursor.com/docs/agent/hooks) now redirects to the vendor's Agents Window reference, which distinguishes that surface from Terminal UI hooks. No current CLI prompt-open payload is proven by that reference. |
| Jules | Profile screen backstop | Profile screen backstop | [CLI reference](https://jules.google/docs/cli/reference) describes the session dashboard. No native prompt-open integration is verified; `src/profiles/jules.yaml` remains the measured adapter. |
| Muse | Profile screen backstop | Profile screen backstop | `src/profiles/muse.yaml` is the available measured adapter. No native prompt-open payload verified; no CLI was run or credential/session configuration inspected. |

No tool-completion hook is installed as a seat-wide clear: another parallel permission may still be open. Claude and Gemini clear at a whole-turn lifecycle boundary; Vibe clears at a turn-start or completion/failure notification, and managed Codex uses its explicit status stream. Consequently hook-only status may continue to say waiting while an approved tool runs, until the whole turn completes. The exact permission-answer instant is not proven by these hook APIs. The periodic reader remains available for dialogs not represented by these hooks; parallel pending requests are not reconstructed from invented identifiers.

## Delivery and recovery

A recursive file-change feed wakes the existing single-flight presence ingester only for completed spool JSON arrivals; projection, log and ledger writes do not feed it back into itself. An arrival during a pass coalesces into one follow-up pass. The existing 500 ms ingestion beat is retained for lost or unavailable filesystem events, not as the primary notification mechanism.

Applied current-binding observations start one block episode. The per-seat ledger keeps stable message identities across retry/restart. Before every notice, the consumer rereads the current projection and checks the binding/lifecycle. A queued block that has already cleared is not sent. Lead and entity-main delivery run independently; a slow lead transport does not hold the main. One cleared notice is sent only to subscribers that received the blocked notice. Paused, stopped, human or obsolete-binding seats emit nothing. Failed delivery retries on the existing daemon heartbeat.

Local recipients use the existing daemon seat-status admission and send walk; a durable inbox copy counts as kept, not as a read. A main that is already the team lead gets one copy. A main on another machine uses the existing signed alarm outbox: the receiving machine normally pulls every 20 seconds, with failure backoff up to five minutes (`src/daemon/alarm-pull.ts`). This remote hop is not immediate push. Admission, owner prompts and automatic dialog answers are unchanged.

The periodic watch does not issue another prompt notice/read for a native block already kept for both recipient routes. Unsupported CLI/dialog shapes continue through the existing screen and alarm paths. Missing hooks on a CLI that does not support them produce no crash or guessed blocked event. Installing hooks requires a fresh launch; existing processes do not acquire a synthetic binding.

## Scratch measurement

The synthetic run used a new scratch project and HOME, the real hidden hook command, real spool writer/ingester and file-change watcher, and the typed block-event consumer. Recipients were synthetic sinks. No vendor CLI, sign-in flow, live pane or recipient was used. This measures callback-process start to local notice sink, not the vendor's prompt-open latency or a remote delivery.

Quoted output from that run:

```json
{"event":"seat.block.changed","kind":"permission","state":"blocked","target":"lead","ms":156.71}
{"event":"seat.block.changed","kind":"permission","state":"blocked","target":"main","ms":156.12}
```

Claude blocked/cleared: 156.71/172.48 ms to the lead; Gemini: 185.64/177.45 ms; Vibe question: 243.59/147.41 ms. Clears used Stop, AfterAgent and completion notification respectively. Each produced one blocked and one cleared event for each of two sinks (12 total). Hook commands exited 0 with no diagnostic output. The synthetic Vibe project hook writer returned `null` (no refusal). No test files were added and no tests were run in ultra-fast mode.

Before this change, the watch started one terminal-host status waiter per eligible seat. Those long polls shared the chores process-wide allowance of twelve, with only half available to long polls (`src/daemon/chores/child.ts`), and load pacing. A normal periodic interval of 240 seconds could pace to 720 seconds. The new primary route uses CLI hooks/native runtime events instead of that waiter pool.
