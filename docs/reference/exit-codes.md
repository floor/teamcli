# Exit codes

Every `team` command ends with one of three codes.

| Code | Meaning |
|---|---|
| 0 | Done: the command did what it says, or a dry run planned it. |
| 1 | Not done: the command ran and refused, or the work did not happen (the message says why and what to do). |
| 2 | Could not run: a bad invocation (unknown flag, missing argument), or a team file or record that cannot be read. |

Each command's help line ends with what its 0, 1 and 2 mean for it (`team <command> --help`).

Under `--json`, a refusal prints a `team.error` object whose `error.id` names the case, in the
form `<command>.<case>` (for example `send.refused`). The ids are stable within a minor version.

For `team send`, an accepted queue is done work, so it exits 0 even though delivery is pending.

| Outcome marker | Code | Meaning |
|---|---|---|
| `signature.shown` | 0 | The current seat signatures were printed. |
| `signature.refused` | 1 | The caller may not read this team. |
| `signature.seat` | 1 | The seat is not declared. |
| `signature.usage` | 2 | The invocation is invalid. |
| `signature.configuration` | 2 | The team record cannot be read. |
| `send.queued` | 0 | The record was accepted for later delivery: a busy receiver, or a durable stamped Claude message owned by the active root’s re-send scheduler. The scheduler case prints the next delivery number and “do not resend”; JSON carries `status: "queued"` and `next_delivery`. |
| `send.not-delivered` | 1 | No live route took the message and no queued acceptance applies. Dark roots and records outside the scheduler retain this outcome. |
