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

`stop-hook.txt` was captured on 2026-12-13 in a separate scratch session with a synthetic
HOME, dummy auth token, loopback mock SSE endpoint, and a `Stop` hook sleeping while the turn
completed, showing the `✳ Hullaballooing… (running Stop hook · 2s · ↓ 12 tokens)` row.
