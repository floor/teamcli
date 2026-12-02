# Claude Code 2.1.333 mail prompt captures

Captured on Linux on 2026-12-02 with `tmux capture-pane -p` in a scratch HOME. A loopback model
stub returned a synthetic response after eight seconds. The captures keep the relevant tail of
the terminal and omit the startup banner and its scratch path.

- `mail-staged.txt` shows the exact TeamCLI unread pointer in the composer before Enter.
- `mail-queued.txt` shows a pointer submitted during a turn. Claude displays its own queue label
  and puts the edit hint in the composer.
- `mail-settled.txt` shows the empty composer after the queued turn finishes.
