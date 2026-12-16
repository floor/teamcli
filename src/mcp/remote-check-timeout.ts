// src/daemon/remote-check.ts REMOTE_CHECK_DEADLINE_MS is 600 seconds. The client adds
// 30 seconds in src/daemon/remote-check-client.ts (DAEMON_REMOTE_CHECK_DEADLINE_MS and
// askDaemonRemoteCheck). Add 30 seconds here for MCP result delivery: one shared launch/tool
// value, 660 seconds. The thirty-minute memory gate stays CLI-only.
// Supported mcp_servers.<id>.tool_timeout_sec measured on codex-cli 0.177.3 in an isolated
// home: 630 accepts a 65-second tool, and 0.4 expires with a cancellation notification.
export const MCP_REMOTE_CHECK_TIMEOUT_SECONDS = 660;
