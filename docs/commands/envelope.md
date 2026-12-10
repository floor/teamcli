# `team envelope sign`

Batch-signs Format 3 team envelopes for every registered team of an entity through a single owner approval card, without requiring an owner terminal.

## Usage

```sh
team envelope sign --entity <entity> --dry-run [--json]
team envelope sign --entity <entity> --request [--reason <text>] [--json]
team envelope sign --entity <entity> --approval <request-id> [--json]
```

## How It Works

1. **Dry run (`--dry-run`):** Lists every registered team of `<entity>`, its current approval standing (`valid-envelope`, `valid-record`, `unsigned`, `legacy`, `invalid`, or `unreadable`), the reason if invalid, which owner-reserved sections and protected seats its envelope covers, its seat limits, and its canonical envelope digest. Writes nothing.
2. **Request (`--request`):** Computes the canonical Format 3 envelope digest for every readable team of `<entity>`, pins every `(team, root, digest)` tuple into one single-use owner approval request (`team-envelope-sign`), and sends one approval card to the owner seat showing the team count and summary. Never writes approvals during `--request`.
3. **Apply (`--approval <request-id>`):** Verifies the owner's signed answer and claims the request single-use. For each pinned team:
   - If the live team's envelope digest still matches the pinned digest, writes its Format 3 approval atomically using the system's signing key.
   - If a team's owner-reserved envelope changed between `--request` and `--approval`, refuses that team and lists it while still applying the unchanged teams (exits `1` so the caller sees the partial result and can re-request the drifted team).

## Why Per-Team Atomic Apply on Drift

Pinning each team's canonical envelope hash inside the signed batch guarantees that no drifted team is ever silently signed. Refusing only the drifted team avoids forcing the owner to re-approve every unchanged team in a large entity when one unrelated team edited its limits mid-flight.
