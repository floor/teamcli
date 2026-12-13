# team signature

Print the current seat's commit signature, pull request signature and documented vendor co-author
trailer. The command and the rules renderer use the same team record and rendering function.

## Synopsis

    team signature <seat> [--json]

For a seat whose record declares Claude Opus, version 5.5, high effort and the builder role:

```text
Agent: Claude Opus 5.5 · high · builder
**Agent:** Claude Opus 5.5 · high · builder
Co-authored-by: Claude <noreply@anthropic.com>
```

No recorded effort means no effort field or extra separator. Existing signature templates gain
effort before the role; templates may also place `{effort}` explicitly. The standard middle-dot
separator next to an empty `{effort}` is omitted. Model, version and effort appear only in the
Agent lines. The co-author name is the vendor identity alone.

Commit trailers share the final paragraph, which holds trailers only. The pull request Agent
signature remains the body's last line. The co-author trailer is for commits.

The rules file is refreshed when a model or effort setting is saved, including `--live` and
`--when-idle`, and on a swap. Rules supplied as a launch option are rendered for the next launch.
A failure to refresh an existing rules file reports that the setting was saved and returns 1.

## Vendor identities

Only documented noreply identities are included. The model's vendor decides the trailer even
when its CLI also supports other vendors.

| Vendor | Co-author | Documentation |
| --- | --- | --- |
| `anthropic` | `Claude <noreply@anthropic.com>` | [Claude Code attribution setting](https://code.claude.com/docs/en/settings-reference#attributioncommit) |
| `openai` | `Codex <noreply@openai.com>` | [Codex attribution source at a pinned revision](https://github.com/openai/codex/blob/e4a3612/codex-rs/core/src/commit_attribution.rs) |

A vendor without an entry has no co-author line.

## JSON

`--json` returns `team.signature` with `format`, `seat`, `vendor`, `model`, `version`, `display`,
`role`, `commit`, `pullRequest` and `coAuthor`. `effort` is present only when recorded. `coAuthor`
is null when the vendor has no documented address.

## Access and exits

The owner, a placed seat of this team or an admitted delegate may read signatures. The command
changes nothing.

| Code | Outcome |
| --- | --- |
| 0 | `signature.shown`: signatures printed |
| 1 | `signature.refused`: caller refused; `signature.seat`: seat not declared |
| 2 | `signature.usage`: invalid invocation; `signature.configuration`: unreadable team record |
