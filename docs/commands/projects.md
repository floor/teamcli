# team projects

Lists the projects this machine's registry holds, from `~/.config/team/projects.yaml` (mode
`0600`, under `~/.config/team/` beside the team records). A project is the layer above a team: its
immutable id, the display name people and team files use for it, the entity it belongs to, its
lead, and the IDs of the teams that sit in it. The lead is an agent ID — never a seat or a role
name. It comes from the lead team: a team says it leads the project it sits in with
`project_lead: true` beside `in_project:`, one team per project, and the record's lead is the agent
of that team's own lead seat — the seat its file marks with `leads: true` — re-resolved on every
launch, so a mark that moves in the file moves the record with it. A file that stops claiming
`project_lead`, or stops naming the project, clears the lead it set — only while the lead on record
is one of that team's agents — so an agent the team no longer leads with is not left admitted as
the project's lead.

The hierarchy is entity, then project, then team, then seat. Settings inherit through the
machine, entity, home project, team and seat: a lower level may tighten, and may loosen only
where the setting's catalogue allows that level to do so.

A team names its home project in its team file, `in_project`, holding the project's display name,
and may list additional served projects with `also_in: [project-y, project-z]`;
today's `project:` field keeps meaning the team, so every file written before this build loads
unchanged, and a team that names no home project inherits no project defaults. The team record's
`project_id` names its home; its `projects` list holds all memberships, home included. A record
written before `projects` existed reads as the home alone, or an empty list when it has no home.
Only the home supplies settings, policies and rules; project views list both home and served
memberships. Serving another project does not make it another inheritance chain, and `project_lead: true`
leads the home only.
A file that sets `project_lead: true` without naming a project is refused as the file loads.
[`team check`](check.md) accepts multiple memberships, refuses `also_in` without a home or with
the home repeated, and still refuses two teams claiming the same home's lead. Both membership
sections are non-owner and leave existing approval fingerprints intact.

Declaring `also_in` alone changes no recorded reach. An owner launch or registration in force
publishes the list on the team record, using only existing projects of the same entity. It
creates no served project. Seat, delegated and dev-mode runs preserve the last owner-recorded
list; an owner run also removes memberships dropped from the file. Admission skips foreign or
unscoped projects even if an old team record names them.

Crossing ordinary seats still requires the owner's signed `seats-cross-teams` policy from the
asker's entity, home project, team and seat chain. A served project's opening supplies no policy
to the asker. Expired declarations set nothing, and unsigned or unverifiable input opens nothing.

## Synopsis

    team projects [--json]

## What it reads and writes

Reads project metadata from `~/.config/team/projects.yaml`, a map of project IDs to records:

    projects:
      teamcli:
        name: TeamCLI
        entity: floor
        lead: agt_2b9f

Team IDs in the output are derived from `~/.config/team/teams.yaml`; legacy `teams` lists in
project records do not determine membership. Project writers omit those lists. Reads change
neither registry. Membership updates take the team lock before the project lock, ensure project
metadata exists, then write the team record; there is no second membership write to interrupt.

The ID is the display name lowercased, every run of characters outside letters, digits, `.`, `_`
and `-` written as one `-` and nothing left at either end: `TeamCLI` is `teamcli`, `Team CLI` is
`team-cli`. It is minted when the project is first written and never moves: a rename writes
`name`. The registry sits beside the agent and team records, all three described in
[the registries](../concepts/registry.md).

A record may also carry `liveness` — the windows by which its teams report an idle seat and count
it blind: `idle_lead_seconds`, `idle_owner_seconds` and `blind_after_seconds`, each a positive
number of seconds. A project tightens them for every team in it; the blind window alone it may
also open again, and a team inside may close it again. Any other longer word is set aside where
the thresholds resolve, and the value in force stands. Omitted, each keeps the shipped default —
five minutes to the lead, fifteen to the owner, five to blind. The levels above a project have
their own surfaces: the machine's `~/.config/team/settings.yaml` and the entity's `entities.yaml`
entry, each under `liveness`.

A record may also carry `sender_name` — how a sender from its teams reads in TeamCLI's own
headlines: `auto` (the default when the record declares none), `nickname`, `seat` or `seat@team`.
The word is presentation only: every signed record keeps the seat in `from` and the registry id in
`from_id`, and the machine readings keep the record's own fields. A team file's own `sender_name`
key and a seat's sit nearer in the chain than this word; a seat's reading resolves its own key
first, then its file's, then the project's. Any word outside the four is refused when the registry
is read, naming the four the record may carry.

A record may also carry `rules` — a list of project-wide standing rules (`projects.<id>.rules`),
inherited by every seat of a team whose **home** project (`in_project` / `project_id`) is this
project. A served project's rules do not apply. Project rules are rendered after the entity's rules
(`<entity>.rules`) and before the team file's `rules` list under their own short heading in the
seat's rules text.

A missing file is no projects — every team is its own project — and prints the table header and
`0 projects`. A
file that does not read as a project registry (not a map with a `projects` key, a project without
a name, a provenance that is not a map of three instants) is refused with the file's path and what
is wrong; nothing is listed. Reads team registry records, no team file, and needs no caller. Writes nothing.

The project level's other view is `team status --project <name>`, which covers every team the
project names; the teams of one project are read there. `team send --list` prints each seat's
project in the roster, the registry's grouping when the machine has one and the team's own
`project:` name otherwise.

## Who may run it

Anyone may run it, from any folder.

## Exit codes

| Outcome | Exit | Printed |
| --- | --- | --- |
| listed | 0 | the `ID  NAME  ENTITY  LEAD  TEAMS` table and `<n> project` / `<n> projects` (or `0 projects` when the file names none); `--json` prints one document instead |
| unreadable | 1 | `team projects: the project registry cannot be read: <what is wrong>` on stderr |
| usage | 2 | `team projects: <message>` and the usage on stderr |

## Examples

On a machine that has never registered a project, there is nothing to list:

```console
$ team projects ; echo "exit $?"
ID  NAME  ENTITY  LEAD  TEAMS
0 projects
exit 0
$ team projects --json ; echo "exit $?"
{
  "schema": {
    "name": "team.projects",
    "version": 1
  },
  "format": 1,
  "projects": []
}
exit 0
```

With team records assigning the displayed teams to these projects, project metadata — the one this project belongs to, and one whose entity and lead are
not recorded — prints one line per project, shorter values padded:

```yaml file=../../.config/team/projects.yaml
projects:
  beacon:
    name: Beacon
    entity: acme
    lead: null
    provenance: { registered_by: team, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
  teamcli:
    name: TeamCLI
    entity: floor
    lead: agt_2b9f
    provenance: { registered_by: team, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
```

```yaml file=../../.config/team/teams.yaml
teams:
  7a8b9c0d1e2f:
    project: beacon
    project_id: beacon
    entity: acme
    session: beacon
    root: /work/beacon
    lobby: /home/lobby
    roster:
      - { agent: agt_0123456789ab, seat: seat-a, role: coordinator }
    lifecycle: defined
    provenance: { registered_by: owner, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
  1a2b3c4d5e6f:
    project: teamcli
    project_id: teamcli
    entity: floor
    session: teamcli
    root: /work/teamcli
    lobby: /home/lobby
    roster:
      - { agent: agt_ba9876543210, seat: seat-b, role: coordinator }
    lifecycle: defined
    provenance: { registered_by: owner, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
  6f5e4d3c2b1a:
    project: teamcli-lab
    project_id: teamcli
    entity: floor
    session: teamcli-lab
    root: /work/teamcli-lab
    lobby: /home/lobby
    roster:
      - { agent: agt_cd9876543210, seat: seat-c, role: implementer }
    lifecycle: defined
    provenance: { registered_by: owner, registered_at: "2026-10-05T04:00:00.000Z", updated_at: "2026-10-05T04:00:00.000Z" }
```

```console
$ team projects ; echo "exit $?"
ID       NAME     ENTITY  LEAD      TEAMS
beacon   Beacon   acme    -         7a8b9c0d1e2f
teamcli  TeamCLI  floor   agt_2b9f  1a2b3c4d5e6f, 6f5e4d3c2b1a
2 projects
exit 0
```

`--json` prints the records themselves — ids and provenance included — as one document:

```console
$ team projects --json ; echo "exit $?"
{
  "schema": {
    "name": "team.projects",
    "version": 1
  },
  "format": 1,
  "projects": [
    {
      "id": "beacon",
      "name": "Beacon",
      "entity": "acme",
      "lead": null,
      "teams": [
        "7a8b9c0d1e2f"
      ],
      "provenance": {
        "registered_by": "team",
        "registered_at": "2026-10-05T04:00:00.000Z",
        "updated_at": "2026-10-05T04:00:00.000Z"
      }
    },
    {
      "id": "teamcli",
      "name": "TeamCLI",
      "entity": "floor",
      "lead": "agt_2b9f",
      "teams": [
        "1a2b3c4d5e6f",
        "6f5e4d3c2b1a"
      ],
      "provenance": {
        "registered_by": "team",
        "registered_at": "2026-10-05T04:00:00.000Z",
        "updated_at": "2026-10-05T04:00:00.000Z"
      }
    }
  ]
}
exit 0
```

An argument the command does not take is the usage:

```console
$ team projects extra ; echo "exit $?"
team projects: unexpected "extra"
Usage: team projects [--json]
       team projects join --machine <node> --team <team> --project <project> [--dry-run] [--json]

Run from any folder. Lists the projects this machine's registry holds: each project's id, name,
entity, lead and teams. The lead is the seat whose role holds the leads capability. Reads the
registry and changes nothing.

join: run by the placed entity main orchestrator to put a team of its entity on another machine
into a project of that entity over its admitted remote-main route.

Exits 0 when the projects are listed or joined, 1 when the registry cannot be read or the join is refused, 2 when the invocation can't be read.
exit 2
```
