# Synthetic TeamCLI 1.0 console test fixtures

These files are entirely synthetic test fixtures matching the TeamCLI 1.0 JSON
and NDJSON CLI contracts (`status`, `events`, `usage`, `inbox`, `log`). No real
recordings, personal data, hostnames, or private paths are included.

- `status.json`: 12 synthetic local seats across `alpha-core`, `beta-core`, and `gamma-docs` (omits `project` fields to exercise unassigned fallback).
- `remote-status.json`: 10 synthetic remote seats across `delta-ui`, `gamma-ext`, and `alpha-web`.
- `status-projects.json`: 23 synthetic seats across `local` and `remote` machines with `project`, `projectOrchestrator`, `recipe`, `cli`, and `modelLab`.
- `events.ndjson`: 50 synthetic ascending-ID events.
- `usage.json`: 6 synthetic account usage records.
- `inbox.json`: synthetic owner inbox, shorthand, seat inbox, and CLI error payloads.
- `log.json`: synthetic turn log snapshot records.
