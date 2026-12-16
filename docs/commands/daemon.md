# team daemon

The one machine-wide TeamCLI daemon. One daemon serves every team and checkout on this machine:
it answers its own protocol on the one machine socket and, in this build, also hosts each
checkout's existing send and bus endpoints in the same process, so no second or third daemon
process runs for a second checkout. `run` is the foreground process the system's service manager
starts; `install` writes and registers the user service unit that starts it at login and restarts
it after a failure; `restart` stops the daemon that unit runs and starts that same unit again,
writing nothing; `uninstall` removes that unit; `status` is the one-line health reading;
`fault-watch` asks a running daemon to end one hosted watch's run as a counted fault, so the
recovery path can be seen on a real daemon. Every start also beats the machine's reminder list,
read from the owner's entity record ([Reminders](#reminders)).

The daemon reads no credential store. The broker feature is not hosted in this build, and a
machine with no broker handler never falls back to a per-clone broker.

## Synopsis

    team daemon status [--heap] [--json]
    team daemon run [--root <folder>] [--started-by <source>] [--presence] [--watch] [--send-server]
    team daemon install [--home <folder>] [--root <folder>] [--presence] [--watch] [--send-server] [--no-presence] [--no-watch] [--no-send-server] [--dry-run] [--request] [--reason <text>] [--approval <request-id>] [--json]
    team daemon restart [--dry-run] [--json]
    team daemon uninstall [--home <folder>] [--request] [--reason <text>] [--approval <request-id>] [--json]
    team daemon fault-watch --root <folder> --route <routeId> [--dry-run] [--json]

A subcommand is required. `--root` is repeatable and names the checkouts this one daemon hosts;
without it, the checkout whose folder the command runs in is hosted. `install` validates every
named checkout when it writes the unit: a root whose team file cannot be read is refused, never
silently dropped, because a unit that hosts nothing must not be written in its place.

A service start discovers every registered team except archived rows. Existing roots are hosted
even when their lifecycle is `defined` or `stopped`; missing checkout folders are left out
before endpoint admission. Discovery changes no registry lifecycle. A team with no recorded
root uses the root in its stored definition, a checkout recorded for the same team, session and
lobby, or its recorded lobby when that folder contains the team's configuration. Sharing a
lobby with another team never makes their configurations interchangeable. The ordinary
configuration checks still apply. A matching lobby-only row and checkout row are hosted once,
including when the second row is discovered later; archived teams are left out.
If a stored root is unavailable, the lobby is tried too. A team whose lobby-only folder cannot
be resolved is named as `skipped team <name> (<session>): <reason>` by `status`,
with the same details in `skippedTeams` in JSON. An unreadable registry is reported explicitly.

Endpoint hosting does not make a stopped or defined team eligible for automatic seat restore.
The startup scheduler and restore child check the registry lifecycle before any launch; the
child checks again under the session run lock, and restore retries recheck it too. A different
declared session does not bypass a stopped team's lifecycle.

## The subcommands

`status` reads the daemon's state record, probes the machine socket and prints one line:

- `team daemon: running (pid <pid>); started <source>; since <time>; heartbeat <time> (every
  <seconds>s); …; socket <path>` — the daemon answered its health probe; the beat it runs is the
  `daemon.heartbeat` word its hosted checkouts resolved (omitted when no word is known); a
  process that exists but does not answer adds
  `probe unanswered (<reason>)` (or `probe refused (<code>)`) and is still reported running,
  never healthy and never not running; stuck requests are counted on the same line. The daemon
  answers as soon as it is bound, and each hosted root's first store scan runs behind that: while
  it runs the line carries `first pass running for <root> (<n> files scanned)`, then
  `first pass done at <time> for <root>` — or `first pass ended with errors at <time>`, with the
  count it reached, never a clean finish it did not make;
- `team daemon: unknown (<why>); socket <path>` — the state record or the socket cannot be read,
  so the reading cannot tell;
- `team daemon: not running; socket <path>` — there is neither a live state record nor a socket.

`status --heap` adds an opt-in census for the daemon and its chores children; ordinary status
does not collect it. Text prints `mallocCurrent` for allocator-reported outstanding bytes and
`mallocTotalAllocated` for cumulative bytes allocated. JSON carries `mallocCurrentBytes` and
`mallocTotalAllocatedBytes` in `heap.daemon` and each `heap.chores[].heap`. These are the sums of
the underlying allocator's normal and huge counters, rounded and updated by the allocator;
neither is resident memory (`rssBytes`) or a total of JavaScript object sizes. Each metric is
omitted when its complete raw counters are unavailable. A newer reader accepts an older daemon's
`mallocBytes` as current only, and never derives a cumulative total from it. Older readers accept
the new optional fields but may omit those metrics from their display.

`run` starts the daemon in the foreground and serves until it receives SIGINT or SIGTERM. It
prints `team daemon: running (pid <pid>); socket <path>; roots <n> (send <n>, bus <n>); broker not
hosted`, and on a signal closes the machine socket, appends `daemon stopped` to the log and prints
`team daemon: stopped`. A second start that finds a live daemon prints
`team daemon: already running (pid <pid>)` and exits 0; a start that finds another start holding
the machine lock says so, starts nothing and exits 1. `--started-by` names the launcher in the
record: `manual` (the default), `service-manager` (the unit), or `team-up`.

A start that names `service-manager` is admitted only from the service manager's own record of the
job it started, never from a process walk: a service-managed child and an orphan reparented to the
top read the same there. The unit file is checked first — it must carry the daemon's own label, be
owned by this user, and be neither group- nor world-writable — then the record must name this
process's pid, then the record's program and the unit's first program argument must resolve to the
running executable while the unit's remaining words are this process's own. A failed check refuses
with its own id (`daemon.service-managed.unit`, `.pid` or `.program`), names the check in one line,
and exits 1; there is no fallback to the walk. The owner's terminal start stays the other
admission and reads no manager record. What this proves is that the service manager started this
process from a unit this user owns; any process of that user can register a job under a label that
is not loaded, so it is an identity check against mistakes, not a boundary against that user's
deliberate attempt. The same limit covers the program the unit runs: the install keeps a copy of
the whole program in the machine folder, checks that copy before it writes the unit, and keeps the
folder holding the copies this user's own, with no group or other write; but a process of the same
user can still replace the copy, or a folder in it, between that check and the service manager's
exec — exactly as it can rewrite the unit file itself. The check catches drift and another user's
write, not a race run by the same user.

`run --presence` also hosts each checkout's presence pipeline: the spool ingester, the activity
reconciler, the publisher and the per-seat health answer. Without the flag the daemon does not
read presence at all, and a start without it behaves exactly as before. The opt-in is the `run`
flag alone; `install --presence` writes that same flag into the unit's run command, so a
service-managed daemon hosts presence only after an owner installs it that way. There is no
second policy key for it. A seat whose native attachment is expected but
cannot be proven is answered as unproven for that seat, never silently as its route's hook seat.
A Codex seat attaches only to the explicit endpoint its own state record carries, and only while
that record's binding is the seat's current presence binding; a missing, malformed or
earlier-incarnation record stays unproven. The hosted send server asks the same per-seat answer
before typing in the last mile, so a seat that is not proven current is held, not typed into.

`run --send-server` also starts the warm send host: a child process, started from the daemon's
own program copy, that keeps the send graph loaded and runs `team send`, `team reply` and
`team ack` lines for local clients over `~/.config/team/send-host.sock` (mode 0600), one at a
time. The client is the ordinary CLI: it asks the host first and runs the line itself when no host
answers or the host hands the line back; a line the host took and whose answer was lost ends with
exit 1 and is never run again. The daemon starts the host again after it exits, waiting longer
after each quick exit, from one second to thirty, and its stop ends the host with SIGTERM. Like
the other opt-ins, `install --send-server` writes the flag into the unit, a plain `install` keeps
it, and `--no-send-server` (install only) drops it. The host is described in
[send host](../concepts/send-host.md).

`run --watch` also hosts one watch per checkout on the daemon's existing heartbeat. Without the
flag no checkout's watch is hosted, and the daemon reads no pane for one. The opt-in is the `run`
flag alone; `install --watch` writes that same flag into the unit's run command, so a
service-managed daemon hosts a watch only after an owner installs it that way. Presence and watch
are independent flags: a daemon may host either, both or neither. An install keeps the opt-ins
the installed unit already runs with and adds the ones it names, so a plain `install` of a new
build never stops presence or the watches; `--no-presence` and `--no-watch` (install only) drop
one, and the install says what it kept and what it dropped. A hosted watch renews and
verifies its own authority on every fixed heartbeat beat and does not blur that beat into the
watch's sweep rhythm; `status` and `check` name a watch that is standing down, stopped, failed or
whose outbound gate is closed, and say nothing while it is simply cycling. The hosted loop is in
the current source; its live activation and installed acceptance are not proven, and the pane watch
remains the path the build ships by default ([watch](watch.md)).

`install` writes the user service unit and registers it with the system's service manager. It
prints `team daemon: installed for <n> checkout(s); the system's service manager starts it at login
and restarts it after a failure`. A refresh — an install on a machine whose previous daemon the
service manager still holds — stops the previous daemon and then starts the new one, offering it
again with a bounded, growing wait while the service manager refuses at first, since a refusal
during that stop is not a verdict on the new unit. When the new daemon still cannot start, the
previous unit is put back — with a copy of the program it was accepted with, when this install
replaced that same entry path in place — and the daemon it names is started again, so a failed
refresh leaves a running daemon and a failure line rather than an empty machine. The refusal
says which happened: the previous daemon was put back and confirmed answering, or no daemon is
running. A load the service manager accepts is registration, not proof that a program runs, so the
rollback is called a restore only after the daemon answers the health reading within a bounded
wait; a successful install is reported only after the daemon it started answers the same reading
within the same wait. A new daemon that never answers is taken back out: the earlier unit is put
back (with the earlier program when this install replaced that entry path in place) or, on a fresh
install, the unit this install wrote is stopped and removed, and the failure is reported as if the
load had been refused — so the success line never stands for an empty machine. Either way the
command exits 1. A failure that leaves no daemon running also names the command that starts one
again — this install with the roots and opt-ins it recorded — and, when the earlier definition
is still on disk, where it is kept; the `--json` refusal carries the same command as its
`repair`. `--dry-run` prints what it would do, including those steps, and writes nothing:
`… would install …; nothing was written`.

Where the service manager stops a user's services when that user's last login session ends, an
install that succeeds also prints `team daemon: the system's service manager stops this daemon
when this user's last login session ends; it keeps running after logout only once the owner lets
this user's services run without a login session (a setting of the system, which this install
does not change)`, and `--json` carries `stops_at_logout: true`; the daemon log names the setting.
The install never changes it, because changing it takes the system's administrator: on a
headless machine reached over a remote shell, the owner turns it on once, so the daemon outlives
a disconnect. A machine whose setting cannot be read gets no such line.

`restart` stops the daemon the service manager holds under the installed unit and loads that same
unit again. It writes nothing: the definition, its checkouts and its opt-ins are the last install's,
so a restart never changes which checkouts are hosted. It prints `team daemon: restarted; the
system's service manager runs the installed unit again`, and only after the restarted daemon
answers the same health reading an install confirms, within the same bounded wait. A restarted
daemon that does not answer is undone: the job this restart started is stopped and the installed
unit is offered again — that same unit, nothing rewritten — and the restart is reported as undone
only after the daemon it started answers. A failed restart reports whether a daemon answers,
whether its process is alive but silent, or whether the state could be confirmed. It names
the install command when the health reading reports absence and the manager reports no live
process. On Linux the restart uses the account’s user bus when it is available and asks the
manager to order the stop and start in one job. `--dry-run` prints the plan and starts or stops
nothing.

On a machine with a remote owner pin, a verified `local-fast` switch admits a lead from the
team's recorded pane. The placed operator can use the same path under `lead-gates: lead+operator`.
This admission restarts the retained unit. Refreshing its runtime or changing the unit requires
the existing install authority.

`uninstall` removes the unit. A machine that never carried one is not an error:
`team daemon: not installed; nothing to remove`, exit 0; a removed unit prints
`team daemon: uninstalled; the system's service manager no longer starts it`.

`--home <folder>` on `install` or `uninstall` serves a home other than the account home: a
throwaway home, for a trial or a test, whose unit, state, socket and log are that folder's own.
Its unit goes to the service manager under a label derived from that folder, so the manager
holds it apart from the machine daemon, which keeps its own label; `uninstall --home` removes
only the throwaway home's unit and leaves the machine daemon's unit and label untouched. The
account home here is the login account's home, read from the account record, never from the
shell's home setting. The flag is refused, exit 2 with the usage, when the folder is empty or
not a folder, names the account home itself, ends in a trailing slash, cannot be resolved, or
is a symbolic link or is reached through one: name the folder itself. When the account home
itself cannot be read, `install` and `uninstall` fail closed, exit 1, with or without
`--home`, rather than guess which label belongs to which home. Every other subcommand refuses
the flag: it belongs to `install` and `uninstall` only.

`fault-watch` asks the one running daemon to end exactly one hosted watch's in-flight run, as a
diagnostic of the recovery path. It names one checkout with `--root` and that checkout's route id
with `--route`; the command derives the expected id from the checkout's own team file and refuses
any other, then reads the running daemon's record and requires a required, live watch with that
exact id. It writes one request file, mode 0600, into the machine folder, and the daemon's next
heartbeat consumes it once: the named route's run leaves by its own seam, the ordinary fault path
records it (`failures` + 1, the diagnostic reason), and one restart follows on the next heartbeat.
Only that route is touched — no process is signalled, no second route is ended, no run is started
and no authority is granted. The daemon refuses and unlinks a request that names another home or
another daemon run, is not a private 0600 file, or matches no required live watch, and it answers
`not reached` for one still pending when it closes. `--dry-run` proves admission, the checkout and
the route and writes nothing. `fault-watch --json` prints the `team.daemon-fault` document.

`run` also beats the machine's reminder list on the same heartbeat: the list is read from the
owner's entity record and sent under the daemon's identity, with no opt-in flag, and the next
section is the whole of it. The read and the sends run in a supervised child of the daemon, not on
the daemon's own loop.

## Reminders

The daemon beats one machine-scoped list of reminders: each is a message it sends under its own
verified identity to seats of this machine's teams, at wall-clock times the owner chose. The list
is read from the owner's entity record in the machine folder, `~/.config/team/entities.yaml`,
under an entity's own key — the same record [`team config`](config.md) edits, at
`<entity>.reminders` for the list and `<entity>.names.unique` for that entity's word. The form
is:

    acme:
      reminders:
        - name: daily
          at: ["07:00", "19:00"]
          zone: Europe/Paris
          text: "Stand-up for {team}."
          to:
            - lead@acme
            - to: helper@acme
              text: "{seat}: your part of the stand-up."

`name`, `at` and `to` are required; `zone`, `catchUp` and `text` are optional:

| Key | Value | Effect |
| --- | --- | --- |
| `name` | lower-case letters, digits and hyphens | the reminder's key in the state record, the log and `status`; unique across the record |
| `at` | one or more `HH:MM` | local times in the entry's zone; a repeated time is read once |
| `zone` | a zone this runtime knows | the zone the times are read in; without it, the machine's own zone |
| `catchUp` | `true` or `false` | whether an instant noticed late may still be caught up; on without it |
| `text` | a sentence | the text a target that has none of its own receives |
| `to` | one or more targets | each `<seat>@<team>`, or a map of `to:` and `text:` |

A target's own `text:` wins over the entry's. `{team}`, `{seat}` and `{name}` are filled in either,
per target, with the team's project name, the seat's name and the reminder's name; any other
brace text stands as written.

An address names a team through the machine's team registry — by id, then project name, then
session name — and then a seat that checkout's team file declares by name or nickname; `lead`
names the team's coordinator seat. The team must be inside the reminder's entity: a team whose
file declares another entity, or whose registry record does when the file declares none, is
refused naming both, and a team that declares no entity anywhere is refused too — a reminder
never reaches outside the entity it belongs to. A scope two registry records answer is refused
naming both, and the owner, a seat the file marks as a person's and a name no seat declares are
refused too.
A refused entry is refused alone: a configuration entry the parser refuses, and an address the
resolver refuses, are each named `<entity>.reminders: <why>` in the daemon's log, once per
change of the file rather than on every beat, and the entries around it still run. `status`'s
`remindersError` carries the parser's refusals; the resolver's are the daemon's, since `status`
reads no checkout's team file.

The beat decides by these rules. Only the most recent due instant is considered. An instant
noticed late may be caught up for half the gap to the next instant, never more than six hours;
with `catchUp: false` only a tick within one beat of the instant sends. A first run — the first
beat on which the state record holds no key for the reminder's name — remembers the latest
instant without sending, so a new reminder never sends an instant that is already old; an
instant past its window is recorded as missed and skipped; a clock that moves back more than five
minutes never repeats a stored instant. The
state record reserves an instant before the send's first byte and settles it after its last, so
a daemon that stops mid-walk loses results, never an instant; a transport that fails is retried
on later beats under the message id it already staged, until the window closes, while a refused
send stands as it is.

A reminder is machine-scoped: one list, run by the one daemon in a supervised child of its own.
The child reads the list and walks each send, so neither the registry reads nor a delivery walk
run on the daemon's own loop; the daemon starts the child, nudges it on every beat and logs every
line it writes. Each send proves the authority of the daemon that started the child — the state
record, the single-instance lock and the heartbeat — and the child's own parentage is what proves
it is that daemon's sender, since only the daemon can start a process under it. The send then
admits its target by the same rules a direct send does. A reminder that names a checkout this
daemon does not host is refused when the list is read — the whole reminder, named with the
checkout, since a partial instruction would carry no sign that it was partial — so nothing of it
fires. The chore runs whenever the daemon runs — there is no opt-in flag, and an entity that
writes no reminder fires nothing.

The chore keeps `reminders.state.json` beside the daemon's own state record: mode 0600 in the
0700 machine folder, written atomically. For every reminder name it holds the wall-clock key
last satisfied, the instant that key stood for, when the send ran and how late, and one result
per recipient; only the daemon writes it, and `status` reads it. A record that cannot be read
stops every reminder firing on that beat — it would otherwise repeat or erase an instant — and
the failure is named in the log and in `status`.

## Seat health

The chores child also runs a seat-health slice for each hosted root with a route: once a beat it
reads every declared non-human seat that is not stopped, and acts only on proof. A dialog is
told to the team's lead at once and never restarted over; a permission, trust or login dialog
the `seat.dialog.answer` policy names exactly (a login dialog never) is answered where it
stands. A seat is restarted only when the whole stall proof holds for the
`seat-health.watchdog.after` window — the seat reconciles as working, its plain screen and its
last presence instant never change, and no process but its own CLI and pane shell is alive — and
then once: `team restart <seat> --json`, read from the record, with no handover and no
checkpoint ask. A live child process is never a stall: the lead is told once instead. The
watchdog starts at most one restart per slice and returns before it finishes; a restart that
does not come back ready, a seat with no resume form, and a second stall after an automatic
restart are each told to the lead once. `seat-health.watchdog.auto-restart` at `0` turns the
restart off and leaves the telling ([`team policy`](policy.md) carries the three words).

## Flags

| Flag | Value | Effect |
| --- | --- | --- |
| `--home` | a folder | serve a throwaway home other than the account home, under a label derived from that folder; belongs to `install` and `uninstall`, and is refused for the account home, a trailing slash, an unresolvable folder, or a symbolic link |
| `--root` | a checkout folder | host that checkout; repeatable, and validated when the unit is written; belongs to `run` and `install` |
| `--started-by` | `service-manager`, `manual` or `team-up` | the launcher recorded in the state; belongs to `run`, and defaults to `manual` |
| `--presence` | — | host each checkout's presence pipeline; belongs to `run` and `install`, is written into the unit by `install`, and is off by default |
| `--watch` | — | host one watch per checkout on the daemon's heartbeat; belongs to `run` and `install`, is written into the unit by `install`, is independent of `--presence`, and is off by default |
| `--send-server` | — | start and supervise the warm send host; belongs to `run` and `install`, is written into the unit by `install`, and is off by default |
| `--no-presence` | — | drop `--presence` from the installed unit; belongs to `install`, and is refused beside `--presence` |
| `--no-watch` | — | drop `--watch` from the installed unit; belongs to `install`, and is refused beside `--watch` |
| `--no-send-server` | — | drop `--send-server` from the installed unit; belongs to `install`, and is refused beside `--send-server` |
| `--route` | a 32-character route id | the one hosted route to fault; belongs to `fault-watch`, where it is required |
| `--dry-run` | — | print the install, restart or fault plan and write, stop or start nothing; belongs to `install`, `restart` and `fault-watch` |
| `--request` | — | record the verb and its options for the owner seat to answer, and change nothing; belongs to `install` and `uninstall` |
| `--reason` | a short text | the reason the owner's card shows; goes with `--request` |
| `--approval` | a request id | run the verb on the owner's signed answer to that request; belongs to `install` and `uninstall`, and never goes with `--request` |
| `--json` | — | one JSON document instead of the line; belongs to `status`, `install`, `restart`, `uninstall` and `fault-watch` |
| `--help`, `-h` | — | the usage, and exit 0 |

## What it reads and writes

Under the machine folder `~/.config/team`: the daemon's state record
`daemon.state.json` (pid, uid, start time, launcher, version and packaged commit, heartbeat,
the whole seconds of the `daemon.heartbeat` word it runs, hosted features and stuck requests),
the local socket `daemon.sock` (mode 0600 in a 0700 folder),
the one log `daemon.log`, and the single-instance lock `daemon.lock`. `install` and `uninstall` write and
remove the user service unit the platform adapter owns; `restart` reads that unit and writes
nothing; no command prints that path as prose except under `--json` and in the refusal of an
install that leaves no daemon running, which names where a kept unit is. Each hosted checkout's team file is read to find its send and bus
endpoints. On every beat the daemon also reads the machine folder's entity record for the
reminder list, holding it on a stamp of the file's modification time and size so an unchanged
file is not re-parsed, and resolves each target's address through the team registry and that
checkout's team file, refusing a reminder whose target checkout it does not host. It writes the
reminder state record `reminders.state.json` (mode 0600,
written atomically) beside its own. Under `run --presence` the daemon additionally reads each hosted checkout's presence
folders `<team-file-folder>/presence/<session>/<seat>/` — the `spool` of staged records, the
append-only `events.jsonl` and the `current.json` projection — writes the ingester's `events.jsonl`,
`current.json` and session `status.json`, and writes the applied fence
(`presence_applied`) into the seat's state record. That record's `codex_endpoint` entry is then
read when a Codex seat's target is resolved; it is never written here. Under `run --watch` the
daemon additionally reads each hosted checkout's team file, state record and panes for its watch;
that watch types nothing itself and can take the send command's own direct-wake legs only while
its captured authority verifies for the route. Nothing in this command reads a credential store.
`fault-watch` additionally writes the one pending request `daemon.fault-request.json` and reads
the last result `daemon.fault-result.json` in the same machine folder; both are 0600 inside its
0700 folder, the request is unlinked by the daemon when it consumes it, and the result names the
request's nonce. A request still pending when the daemon closes is answered `not reached`.

## Who may run it

| Subcommand | Who |
| --- | --- |
| `status` | anyone; it reads the machine's daemon record and no team file |
| `run` | the owner, or the start the system's service manager makes with `--started-by service-manager`, admitted only from the manager's own record of the job; a seat or a pane never starts the machine daemon |
| `install`, `restart` | a verified general grant whose ops name `daemon`, the owner, or the dev-mode admission for a placed lead; neither command needs a terminal — and `restart` alone of the two admits the placed operator too, while dev mode is on and the `lead-gates` policy reads `lead+operator` (the development-mode page) |
| `uninstall` | the owner, or the dev-mode admission for a placed lead |
| `fault-watch` | the same admission as `uninstall`: the owner, or the dev-mode admission for a placed lead; it signals no process and grants nothing |

A general grant admits `install` and `restart` with no owner seat and no terminal. The grant and
its client key are named on the command line with `--general <file>` and `--key <file>`; the
dispatcher's door verifies the grant's chain, its key and the `daemon` op once, and the command
verifies them again, so a grant whose chain, key or ops no longer verify `daemon` is refused
(`daemon.grant-refused`) instead of falling back to the caller. The grant and the key admit the
run and are never written into the unit.

The owner's signed answer admits `install` and `uninstall`, for any caller. `--request`
records the verb's plan, resolved once: the home the unit is for (the `--home` folder, or this
home, as its real path) and, for an install, its hosting opt-ins and the teams registered for
this account as they are now. The installed unit names no checkout: the daemon it starts hosts
the teams registered for this account, read again at each start and heartbeat, so an owner-seat
install takes no `--root`, and the owner's card says "hosts its teams" with
the list as it is when the request is made, a checkout under the home named from it. `--approval <request-id>` resolves the
plan again and runs only when it is the plan the answer binds (a home or a registry that changed
since admits nothing), then executes exactly that plan. A folder that does not resolve refuses
the request. A value of `--home`, `--root`, `--route` or `--reason` that starts with `-` is
refused. A daemon request is answered once or denied: `always` is refused, and no standing rule
admits one. The answer is checked when the command starts, with nothing spent, and spent once
just before the service manager is asked, so a run refused before that (no service manager, a
program that cannot be read) keeps it; a dry run never spends it. A change the service manager
refuses after that has spent the answer: a new answer is needed to retry. On a machine whose
owner seat is pinned from another machine this is the only way, and the request is carried with
`team approvals export`. `restart` and `fault-watch` take no request yet: on such a machine they
stay with the owner, a general grant naming `daemon` (`restart`) or a dev-mode lead. A refused
answer is `daemon.approval-refused`.

A caller who is not the owner, holds no such grant and is not a lead the dev-mode lift admits is
refused with `only the owner, a general grant naming daemon, or a lead in development mode
installs, restarts or removes the machine daemon; this call is <placement>` (`daemon.not-owner`).
The service-manager start is the one
no-terminal start admitted; every other no-terminal caller is refused (`daemon.run-not-owner`), and
a start that names `service-manager` without the manager's record to back it is refused under
`daemon.service-managed.unit`, `.pid` or `.program`.

## Output and exit codes

| Outcome | What is printed | Exit |
| --- | --- | --- |
| `status` reads the daemon, whatever it says | the one status line, or the `team.daemon-status` document | 0 |
| `run` serves and then stops | the running line, then `team daemon: stopped` | 0 |
| `run` finds one already serving | `team daemon: already running (pid <pid>)` | 0 |
| `install --dry-run` | the plan, the steps a refresh takes, and `nothing was written` | 0 |
| `install` writes and registers the unit, and the daemon it started answers the health reading | `team daemon: installed for <n> checkout(s); …` | 0 |
| `install` refused after a refresh: the service manager would not start the new unit, or its daemon never answered the health reading | `team daemon: <reason>`, naming whether the previous daemon was put back and confirmed answering or no daemon is running; a failure leaving none running adds the owner-or-grant-holder rerun command and where a kept unit is | 1 |
| `restart --dry-run` | the plan, the steps a restart takes, and `nothing is written` | 0 |
| `restart` stops the installed unit's daemon and starts that same unit again, and the daemon it started answers the health reading | `team daemon: restarted; the system's service manager runs the installed unit again` | 0 |
| `restart` refused: no installed unit, the manager would not start the installed unit again, the restarted daemon never answered and was stopped again, or the daemon started again did not answer either | `team daemon: <reason>`, naming the install command that starts a daemon when none is running | 1 |
| `uninstall` removes the unit, or finds none | `uninstalled; …` or `not installed; nothing to remove` | 0 |
| `fault-watch` faults the one named route's hosted run | `faulted the hosted watch for <folder> (route <id>); …` | 0 |
| `fault-watch --dry-run` | the plan and `nothing was written` | 0 |
| `fault-watch` refused: not the owner, no running daemon, a route id or watch that does not match, a watch that cannot be faulted, a request already waiting, or the daemon's own `refused` or `not reached` answer | `team daemon: <reason>` | 1 |
| refused: not the owner, a general grant that does not verify for `daemon`, a run the admission refuses, a service-manager start its record does not admit, no service manager adapter, a failed install or uninstall, another start holding the lock, a failed start | `team daemon: <reason>` | 1 |
| the invocation can't be read, or a named root can't be read | `team daemon: <problem>`, with the usage for an invocation error | 2 |

`status --json` prints `{"schema": {"name": "team.daemon-status", "version": 1}, "format": 1,
"daemon": …}` with the health reading's fields: `state`, `running`, `pid`, `uid`, `since`,
`startedBy`, `version`, `gitHead`, `heartbeatAt`, `heartbeatSeconds`, `features`, `stuck`, `probe`,
`why` and `socket`. It also carries `reminders`: one reading per configured reminder, in the
configured order — `name`, `nextAt` (the next instant, ISO 8601, or null), `lastDue` (the most
recent scheduled wall-clock key), `lastResult` (the stored key's outcome: `kind` is `first-run`,
`missed`, `sent` or `pending`, with `due`, `sent`, `refused`, `lateMs` and `at`) and `missed` —
and `remindersError` names a refused configuration entry and an unreadable state record when
there is one.
The one-line status does not carry the reminder reading. `gitHead` is the commit a packaged
install was built from; it is `null` in a source checkout, and an install that changes the
version or the packaged commit is a new daemon identity. `heartbeatSeconds` is the whole seconds
of the `daemon.heartbeat` word the daemon runs; `null` when no word is known, as for a daemon on
an injected test beat or an older record.
An install that the new daemon answers also moves the known kit folders still standing in
the machine lobby into the runtime home under the machine folder (`runtime/kits/`), one
line per folder moved, held (a unit still loaded names it), refused, or left for a later
lane. A moved guard folder prints the exact `guard_dir` line to re-approve and the
migration is reported moved, not complete until `team check` shows the new path. A dry
run prints the same lines as would-move and moves nothing.
`install --json` and `uninstall --json` print `team.daemon-install` with `command`, `dry_run`,
`installed`, `unit_path`, `program`, `roots` and `runtime_migration` (`install`, with
`stops_at_logout: true` when the service manager stops the daemon at logout), or `unit_path` and `removed`
(`uninstall`). A dry run's `install` document also carries `steps`: the neutral sentences the
plain dry run prints, so a script sees the same stop, retry and rollback plan. `restart --json`
prints `team.daemon-restart` with `command`, `dry_run`, `restarted` and `unit_path`; its dry run
also carries `steps`. A refusal under `--json` prints the `team.error` document with its
`daemon.*` id — `daemon.install-failed` for a
failed install with no earlier unit, `daemon.install-rolled-back` when the previous unit was put
back and its daemon answered the health reading, and `daemon.install-rollback-failed` when no
daemon is running; a restart answers `daemon.not-installed`, `daemon.restart-failed`,
`daemon.restart-rolled-back` or `daemon.restart-rollback-failed`, and an unverified grant
`daemon.grant-refused`. A rollback whose daemon the manager accepted but that never answers counts as
no daemon running, not as a restored one. The two install rows that leave no daemon running set
`repair` to the owner-or-grant-holder sentence naming that rerun — `the owner or a general-grant
holder runs` followed by the exact
`team daemon install --root <folder> …` command, carrying the roots and opt-ins the failed
install recorded; `daemon.install-rolled-back` leaves `repair` null because a daemon is running
again. `daemon.not-installed`, `daemon.restart-failed` and `daemon.restart-rollback-failed` set
`repair` to `run team daemon install --root <folder> with each checkout to host` — a restart
reads no roots of its own to repeat — and `daemon.restart-rolled-back` leaves `repair` null
because a daemon is running again.
