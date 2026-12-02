# Claude Code 2.1.333 mail prompt captures

Captured on Linux on 2026-12-02 with `tmux capture-pane -p` in a scratch HOME. A loopback model
stub returned a synthetic response after eight seconds. The captures keep the relevant tail of
the terminal and omit the startup banner and its scratch path.

## Captures

- `mail-staged.txt` shows the exact TeamCLI unread pointer in the composer before Enter.
- `mail-queued.txt` shows a pointer submitted during a turn. Claude displays its own queue label
  and puts the edit hint in the composer. The full frame reads as working.
- `mail-settled.txt` shows the empty composer after the queued turn finishes.

## Not produced

- `idle`: not produced under the baseline filename. The idle frame is `mail-settled.txt`.
- `working`: not produced under the baseline filename. The working frame is `mail-queued.txt`.
- `unsent`: not produced under the baseline filename. The filled composer is `mail-staged.txt`.
- `trust`: not produced because the scratch project was already trusted.
- `permission`, `question`: not produced because the stub only returned a text response.
- `unknown` (exit): not produced because the capture ended at the settled prompt.
