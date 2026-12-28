# teamcli-console

Prebuilt local web console assets and server entry for TeamCLI 1.0 (`team`).

`teamcli-console` ships prebuilt browser assets (`dist/client/`), the Bun server
entry (`dist/server.js`), and the standalone executable (`teamcli-console` ->
`dist/bin.js`) with zero runtime dependencies.

## Running with `team`

When installed alongside `team@1.0.0-beta.1` (either as a separate exact-version
dependency or bundled inside the `team` package):

```sh
team console
```

(`team1 console` is also available as a compatibility alias.)

This starts the console bound to `127.0.0.1` on port `4401` (or `PORT` /
`--port <port>`) and invokes the exact `team` executable that started it.

## Running standalone

`teamcli-console` can also be installed and launched on its own alongside a
separately installed compatible TeamCLI 1.0 binary:

```sh
teamcli-console
teamcli-console --port 4500
teamcli-console --cli /path/to/team
```

In standalone mode, the CLI executable is resolved in this order:

1. `--cli <path>`
2. `TEAMCLI_BIN` environment variable
3. A compatible TeamCLI 1.0 binary on `PATH` (`team`, then `team1`)

If an explicit path is invalid or no compatible TeamCLI 1.0 binary is found,
startup fails with an actionable error instead of falling back silently.

## Environment variables

- `PORT`: Loopback port to listen on (default `4401`, integer `1..65535`).
- `TEAMCLI_BIN`: Explicit path to a TeamCLI 1.0 executable or entry script (standalone mode).
- `CONSOLE_REMOTE_TEAMS`: Optional comma-separated list of remote team names to query (default empty).
- `CONSOLE_VAULTS_ROOT`: Optional absolute directory containing read-only documentation vaults (disabled when unset).

## Security and locality

- The server binds exclusively to `127.0.0.1` (localhost).
- Remote forwarded invocations (`--from`) are refused.
- Build-time UI libraries (`material`, `vlist`, `marked`, `highlight.js`) are
  bundled into `dist/client/` at build time and are not runtime dependencies.
  See `THIRD_PARTY_NOTICES.md` for license attributions.

## Building from the TeamCLI workspace

```sh
bun run build:console
```

Generated build outputs under `dist/` are excluded from version control and
produced prior to packing or local execution.
