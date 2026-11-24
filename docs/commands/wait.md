# team wait ci

Tells a seat once when CI ends on one pull request, pass or fail, so the seat can end its turn
instead of spending one waiting. While the wait runs, `team status` shows the seat as `waiting on
CI` rather than idle.

## Synopsis

    team wait ci <pr> [--repo <owner/name>]

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `<pr>` | a number, or `#<number>` | the pull request whose checks to wait on |
| `--repo` | `owner/name` | the repository, when the folder's own remote is not it |
| `--help`, `-h` | — | the usage, and exit 0 |

## What it does

1. **Checks the login first.** Where the entity's GitHub identity applies to the folder, GitHub is
   read through [`team gh`](gh.md), the token read for each command. Otherwise the seat's own `gh`
   login is checked with `gh auth status`. With neither, the command refuses at once and starts
   nothing. The pull request is then read once, to name its repository and link.
2. **Reuses a running wait.** A second `team wait ci` by the same seat on the same pull request
   keeps the running wait and starts nothing. A wait whose watcher is gone is replaced, and the old
   one sends nothing.
3. **Starts one detached watcher.** It runs in its own session and process group, with no
   terminal, so it outlives the seat's turn and a restart of the seat's pane. It reads the pull
   request's checks once a minute: about 60 GitHub requests an hour, against GitHub's 5000 an hour
   for one identity. At most 20 waits run on one machine at once.
4. **Ends** when every check has ended (skipped checks count as ended), when no check has shown
   for 10 minutes, after 3 hours, or after 5 failed reads in a row. The result goes into the wait's
   record in `~/.config/team/ci-waits/`.
5. **Tells the seat once.** The machine daemon sends one message through the ordinary send route,
   under its reminder authority: the seat's own delivery order, then the watch's wake rules, wake
   limit and box guard. The message id is fixed per wait, so a retried send cannot arrive twice.
   If the seat is no longer a running, declared seat of the team, the team's lead is told instead.
   A wait whose watcher is gone without a result is told as lost.

## Who may run it

A seat of this team, from its own pane. The owner and any other caller are refused.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| the wait starts | `team wait ci: waiting on CI for #<pr> (<repo>): one notice when it ends, read every 60 s for up to 3 hours` | 0 |
| a running wait is kept | `team wait ci: already waiting on CI for #<pr> (<repo>) since <instant>; that wait is kept` | 0 |
| refused: not a seat, no working GitHub login, the pull request cannot be read, the machine already runs 20 waits, or the watcher cannot start | `team wait ci: <reason>` | 1 |
| the invocation can't be read | `team wait ci: <reason>` and the usage | 2 |

## In team status

| Reading | Note |
| --- | --- |
| the watcher runs | `<seat>: waiting on CI for #<pr> (<repo>) since <instant>`, and an idle seat's state reads `waiting on CI` |
| the watcher is gone without a result | `<seat>: the CI wait for #<pr> (<repo>) was lost: its watcher stopped before CI ended; run team wait ci <pr> again` |
