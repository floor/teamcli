# Claude Code 2.1.346 permission footers

Captured on 2026-12-13 in a newly created terminal-host scratch session. The CLI ran in a
scratch directory with a separate HOME and CLAUDE_CONFIG_DIR, a dummy API key, and its API
base set to an unused loopback port. No request or prompt was submitted. The initial launch
used `claude --dangerously-skip-permissions`; Shift+Tab then cycled through auto and manual.
The scratch session was stopped after capture.

The text fixtures retain the composer and its footer exactly as the visible terminal read
returned them. The startup banner, scratch directory and empty rows above the composer were
cropped.
These are footer readings, independent of the model status line and of transcript text.

## Permission dialogs and measured keys

`permission-edit.txt` and `permission-bash.txt` were captured on 2026-12-13 from Claude Code
2.1.346 in independent 140-column, 48-row scratch PTYs. Each run had a new home and config
directory, a dummy API key and a loopback-only Messages API stub. No team pane, real credential
or remote model API was used. The CLI ran in default/manual permission mode, with settings
asking for `Edit` and `Bash(*)`, no browser integration and an empty strict MCP configuration.

The local API returned a Read call followed by an Edit replacing `before` with `after` in
`note.txt`, or one Bash call running `touch permission-probe.txt`. Captures are the rendered
terminal frames, cropped to the permission panel; only trailing terminal padding was removed.
The raw PTY streams, API requests and before/after results were retained in scratch evidence.
Every child session and its loopback server was stopped after measurement.

Each option was tested in a fresh session. The digit alone completed the choice; no Enter or
other key followed it. `permission-keys.json` records these results:

| Dialog | Option | Measured key | Observed result |
| --- | --- | --- | --- |
| Edit | 1. Yes | `1` | `note.txt` changed to `after` |
| Edit | 2. Yes, and switch to accept edits | `2` | file changed; accept-edits footer appeared |
| Edit | 3. No | `3` | file remained `before`; dialog disappeared |
| Bash | 1. Yes | `1` | `permission-probe.txt` was created |
| Bash | 2. No | `2` | file stayed absent; dialog disappeared |

The Bash ask rule yields two options, not three. The new footer is `tab to amend · esc to
cancel`. The product permits only one-time choices: the measured broader Edit option remains
refused. These captures prove the UI and keys, not arbitrary command scope: an action whose
target cannot be verified inside the entity remains unanswerable.

`stop-hook.txt` was captured on 2026-12-13 in a separate scratch session with a synthetic
HOME, dummy auth token, loopback mock SSE endpoint, and a `Stop` hook sleeping while the turn
completed, showing the `✳ Hullaballooing… (running Stop hook · 2s · ↓ 12 tokens)` row.
