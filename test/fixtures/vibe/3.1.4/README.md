# Mistral Vibe 3.1.4 screens

Real captures of `vibe 3.1.4`, read with `pane read --source visible` from a scratch terminal-host
session (herdr 0.9.5) in an empty git folder. Every prompt was trivial synthetic text. The folder
paths and the shell prompt are replaced with placeholders of the same length; nothing else changed.

- `idle.txt`, `resumed-idle.txt`, `idle-narrow.txt`: the empty box, after a turn, after
  `--resume <id>`, and in a 57-column pane.
- `unsent.txt`, `unsent-narrow.txt`, `unsent-wrapped.txt`: a draft in the box, one row and wrapped.
- `working.txt`, `working-command.txt`: the spinner row while the model generates and while a shell
  command runs.
- `permission.txt`: the approval dialog for `echo hi > a.txt` under `accept-edits` with the shell
  set to `always`. Enter on it allows the call.
- `question.txt`: the question tool's box; Escape cancelled it and the turn went on.
- `trust.txt`: the folder trust dialog for a folder holding `AGENTS.md`. It was left unanswered:
  ctrl+c quit, and the trusted folders file gained no entry.
- `exit.txt`: the shell after `/exit`, with the CLI's resume hint.
