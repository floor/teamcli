# `team done`

Records an explicit task-completion record keyed by `<taskId>` under `.agents/completions/<taskId>.json` so the team watch emits a single `seat.state.changed` event with state `done` for that task.

```text
Usage: team done <taskId> [--seat <name>] [--summary <text>] [--file <path>] [--json]
```

## Who may run it

- A placed seat records completion for itself.
- A team lead or the owner may pass `--seat <name>` for any declared seat.
- At the owner's terminal, `--seat <name>` is required.

## Options

- `--seat <name>` — declared seat whose task completed (required at the owner's terminal).
- `--summary <text>` — optional short summary stored on the completion record.
- `--file <path>` — path to the team file (owner only).
- `--json` — print the result as a JSON envelope.

## Exit codes

- `0` — the completion record was created or already existed for `<taskId>`.
- `1` — the caller was refused or the record could not be written.
- `2` — the invocation, `<taskId>`, seat name, or team file is invalid.
