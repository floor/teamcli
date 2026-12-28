#!/usr/bin/env bun
// Owned, silent, bounded launch-scoped status hook invoked by Claude Code terminal seats.
//
// Security and lifecycle invariants:
// - Imports no daemon, client, or command modules: structurally cannot launch a daemon or send commands.
// - Never writes to stdout or stderr and always exits 0 so it cannot pollute Claude Code output or stall hooks.
// - Reads strictly bounded stdin with a tight timeout and strips all prompt/message/tool payloads.
// - Ignores subagent hooks and Cursor sessions.
// - Authenticates solely via the launch's `TEAM_TURN` mark and local caller PID over `TEAM_SOCKET`.
import { existsSync } from 'node:fs';
import {
  HOOK_POST_TIMEOUT_MS, hookSequenceNow, mapClaudeHookInput,
  MAX_HOOK_STDIN_BYTES, type StateHookReport,
} from './state-hooks.ts';

const STDIN_TIMEOUT_MS = 150;

/** Reads at most `MAX_HOOK_STDIN_BYTES` from stdin with a hard timeout; never hangs on TTY/open pipes. */
async function readBoundedStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return await new Promise<string>((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let total = 0;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
      try { process.stdin.pause(); } catch { /* ignore */ }
      resolve(chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const room = MAX_HOOK_STDIN_BYTES - total;
      if (room > 0) {
        chunks.push(buf.byteLength <= room ? buf : buf.subarray(0, room));
        total += Math.min(buf.byteLength, room);
      }
      if (total >= MAX_HOOK_STDIN_BYTES) finish();
    };
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
    process.stdin.on('data', onData);
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
    try { process.stdin.resume(); } catch { finish(); }
  });
}

async function main(): Promise<void> {
  // Capture sequence timestamp immediately at process entry before stdin I/O so delayed hooks retain order.
  const seq = hookSequenceNow();
  const eventArg = process.argv[2] ?? '';
  const socket = process.env.TEAM_SOCKET ?? '';
  const mark = process.env.TEAM_TURN ?? '';
  if (eventArg === '' || socket === '' || mark === '' || !existsSync(socket)) return;

  const stdinText = await readBoundedStdin();
  const mapped = mapClaudeHookInput(eventArg, stdinText, process.env);
  if (mapped === null) return;

  const report: StateHookReport = {
    version: 1,
    source: 'claude',
    mark,
    pid: process.pid,
    seq,
    event: mapped.event,
    state: mapped.state,
    ...(mapped.detail === undefined ? {} : { detail: mapped.detail }),
  };

  await fetch('http://team/hook', {
    method: 'POST',
    unix: socket,
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(HOOK_POST_TIMEOUT_MS),
  } as RequestInit);
}

try {
  await main();
} catch {
  // Silent by contract: never print to stdout/stderr or fail a Claude Code hook.
}
process.exit(0);
