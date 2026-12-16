// Ten-minute daemon check + 30-second socket-client margin + 30-second MCP result margin.
// Supported mcp_servers.<id>.tool_timeout_sec measured on codex-cli 0.177.3 in an isolated
// home: 630 accepts a 65-second tool, and 0.4 expires with a cancellation notification.
export const MCP_REMOTE_CHECK_TIMEOUT_SECONDS = 660;
