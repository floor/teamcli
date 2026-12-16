# TeamCLI roadmap

This is the plan for the next releases. Items move between versions as work lands. The [changelog](CHANGELOG.md) records what has shipped.

## What TeamCLI is

TeamCLI sets up and runs a team of AI agents for a project. The agents can come from any lab: Claude, GPT, Gemini, Grok, GLM, DeepSeek, Mistral, Kimi and more. They work under one owner and one set of rules.

Managing the team must be smooth. Adding, removing, swapping, pausing, restarting and seeing every seat should just work, whether a team lead or the coordinator does it, with no step by the owner.

## 1.0: the efficient TeamCLI

1.0 is built from scratch on a clean `1.0` branch, bringing modules over from 0.5.x one at a time, each with its tests, and only when 1.0 needs them. It is the efficient TeamCLI, removing every mechanism that gets in the way of ordinary team work. 0.5.x stays on `main` and receives only fixes that keep teams running until teams have moved to 1.0.

### Principles

1. **Team management first.** No new feature lands until add, remove, swap, pause, up, down and restart each work end to end, on every supported machine, from a lead and from the coordinator. A daily acceptance run checks them.
2. **The owner is asked only for what is theirs:** major releases, spending, credentials and logins, and their own machine. Any team operation that answers "only the owner" is a defect.
3. **The vendor CLI is the security.** Each seat runs under its own CLI's permission system. Bypass, auto-approve and similar modes are off by default.
4. **A small, stable surface:** fewer commands, fewer policy keys, clear defaults.
5. **Running out of tokens never blocks.** A seat that runs out of quota moves to another lab by rule, not by hand.

### Scope

| # | Item | What it means | Done when |
|---|---|---|---|
| 1 | **Remove development mode** | The development-mode command and every gate behind it go. Leads and the coordinator act directly. | No command checks a development-mode setting, and no message tells a seat to set one. |
| 2 | **Messaging through a dedicated library** | TeamCLI stops carrying messages itself: no bus, no drop files, no unguarded typed wakes, no delivery states. Messages between seats go through a separate messaging library. TeamCLI keeps a thin adapter that addresses a seat, sends, and knows whether the message was delivered. | `team send` and `team reply` use the library. A send to a blocked seat says so. A seat is woken without typing wherever its CLI allows it. For a CLI with no other path, the adapter keeps one guarded typed wake that never types into a dialog, a usage limit screen or a draft. It is used only until that CLI's own hook checks its inbox at the end of a turn. |
| 3 | **Finish removing the old security layer** | The 0.5 security layer comes out one piece at a time, each piece tested. Its code stays in the repository history. Approvals remain as one simple mechanism, used only where a policy or workflow asks for one on purpose. | A published inventory lists each piece as removed, kept or simplified. No owner approval or re-signing is needed for team work. |
| 4 | **Each CLI's own permissions, per role** | Bypass flags are off by default. Each role carries a permission profile for each CLI, as an allow-list, so seats don't stall on prompts. For example, a builder writes in its worktree and runs the tests, and a reviewer reads. Seats are also confined against accidents: by the worktree, the CLI's sandbox, per-team containers on a server, and network allow-lists. | For each CLI, measured on that CLI: every seat launches without bypass, and a day of normal work passes with no seat stuck on a permission prompt. Where a CLI has no fine enough allow-list, the profile states what confines the seat instead. A seat is never bypassed silently. |
| 5 | **Policies, rethought and scoped** | Policies have four levels: entity (your organisation), project, team and seat. There are few keys, each with a written default and meaning. The fallback labs for running out of quota are set once per entity, in order. | The list of policy keys is short and each key is documented. The effective value of any key can be explained in one line. |
| 6 | **Roles, skills and workflows, per seat** | A role carries its skills, its permission profile for each CLI and its effort. Adding a seat means choosing a role and a lab. Workflows (triggers, steps, an owning seat, alerts) are TeamCLI objects, created from the command line or the console. | `team add <name> --role <role> --lab <lab>` gives a working seat. A table maps each lab to a launch recipe, and refuses a model it cannot prove is running. The first workflows (release, review, usage pace) run as TeamCLI workflows. |
| 7 | **Seat health and quota** | TeamCLI detects seats that are blocked, idle, done or out of usage, including each CLI's own limit screens. It alerts the team lead and the coordinator once per episode, saying what the seat was holding. A daily digest shows each lab's usage pace. A seat that is out of quota can be swapped. | **In progress, mostly built:** honest replies when sending to a blocked seat; no keys typed into dialogs; one alert per episode to the lead and the coordinator; out-of-usage screens recognised; swapping a seat that is out of quota; no owner step to swap a seat. **Still open:** the daily digest, and an alert when a lab runs ahead of its pace, before it runs out. |
| 8 | **Command review** | Each of the 90 commands in 0.5 is kept, merged or dropped. The target is about 25. | Every command has a decision. Merged commands keep a short alias through 1.0.x; the aliases are removed in 1.1. |

### Order

1. Item 1, and the owner-only gates from item 3. These unblock everything else.
2. Item 7, so teams keep working while the rest is rebuilt.
3. Item 2, first on a test team, then on live teams.
4. Items 4 and 6 together, so that turning off bypass doesn't stall the seats.
5. Items 5 and 8, with the design documents rewritten. The 0.5 documents are archived, not deleted.
6. The rest of item 3. Every removed security piece is listed and reviewed by an agent from a different lab before the release, because a removal can open a hole next to it. 1.0.0 ships after that; publishing a major release stays with the owner.

### Exit criteria for 1.0

- The daily acceptance run for team management passes on every supported machine for a week.
- No owner step was needed for team work during that week.
- The getting-started path runs on a clean machine in five minutes.

## 0.5.x (frozen: fixes only)

0.5.x receives only fixes that keep teams running while 1.0 is built.

- Prove that a machine reboot and agent swaps recover cleanly on a server.

## Later (1.x)

- **Security returns, designed for the new core:** an identity and signing key for each seat, and confinement by default.
- **Projects as first-class objects,** holding teams, issues and planning.
- **Built-in planning and schedules.**
- **Session restore across down and up for every vendor:** `team down` records the vendor's own conversation id, and `team up` resumes that conversation through the vendor's resume mechanism.
- **Start from a chat:** the user asks their own agent to install TeamCLI and start a team, under one approval signed once with the machine's biometric key.
- **The console on the phone,** the same product as the desktop console.
- **More terminal hosts** behind the adapter, and **a Rust rewrite**.
