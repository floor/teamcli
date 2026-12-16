# Release Checklist

Run every gate below before tagging or publishing a TeamCLI release. Keep the outputs together as release evidence (see [packing and installing a local release candidate](internal/rc-pack-install.md) and [post-publish release checks](internal/release.md)).

## Pre-Release Gates

1. **Typecheck, build, and suite on the check server**
   - `team check remote typecheck`
   - `team check remote build`
   - `bun run ci` on the check server (typecheck, test suite, build, conformance, schema, contract, coverage, brief, public-names, readme checks).
2. **Memory gate on the check server (required before every release)**
   - Run through the daemon remote-check verb or directly on the check server (never on a developer workstation):
     - `team check remote memory-gate`
     - or directly on the check server: `bun scripts/memory-gate.ts`
   - Fixture shape (prepared in an isolated process that exits before the measured processes start):
     - 12 hosted roots, 96 seats
     - per-root bus history split into ~50 segments (~100 MB on the primary root) with `.index.jsonl` files
     - 9 MB presence log on the primary root
     - ~26,000 retired fallback proof files on the primary root
     - realistic 30-second traffic (presence ticks, sends, alarm frames, spool watch, and observe events) over 20 minutes
   - Budgets (every process in the daemon tree must stay under budget, including per-pass peak RSS):
     - **daemon:** `250 MB` RSS (source: 2026-12-16 measurements across 12 roots / ~96 seats)
     - **chores child:** `200 MB` RSS (source: owner's 200 MB target for chores, 2026-12-15)
     - **any other child:** `100 MB` RSS (source: 2026-12-16 child measurements)
   - PASS requires `VERDICT: PASS` (exit `0`) with the full 30-second sample CSV archived alongside the release evidence.
3. **Pack and verify the release candidate tarball**
   - `bun run pack --pack-destination <artifact-dir>`
   - `bun scripts/check-pack.ts <artifact-dir>/team-<version>.tgz <source-sha>`
   - Follow [packing and installing a local release candidate](internal/rc-pack-install.md) for guarded dry-run, forward install, and rollback preservation.
4. **Post-publish verification**
   - Run `team release check <package>@<version>` (see [post-publish release checks](internal/release.md)).
