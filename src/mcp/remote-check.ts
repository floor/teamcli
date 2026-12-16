// A bound inbox forwards checks through the ordinary command and daemon admission.
import { isAbsolute } from 'node:path';
import { runRemoteCheckCommand } from '../commands/remote-check.ts';
import type { askDaemonRemoteCheck } from '../daemon/remote-check-client.ts';
import { validateRemoteCheckSpec } from '../daemon/remote-check.ts';
import type { MailContext } from './mail-tools.ts';
import { MCP_REMOTE_CHECK_TIMEOUT_SECONDS } from './remote-check-timeout.ts';

export const REMOTE_CHECK_TOOL = 'remote_check';
export const REMOTE_CHECK_TOOL_SCHEMA = {
  name: REMOTE_CHECK_TOOL,
  description: `Run typecheck, build, or named test files for this seat’s worktree HEAD through the machine daemon and configured check server. No local execution or automatic retry. A lost or cancelled call may still be running; do not resubmit automatically. The memory gate is CLI-only. Allow at least ${MCP_REMOTE_CHECK_TIMEOUT_SECONDS} seconds for this tool.`,
  inputSchema: { type: 'object', properties: {
    check: { type: 'string', enum: ['typecheck', 'build', 'test'] },
    worktree: { type: 'string', description: 'Absolute path to this seat’s admitted worktree.' },
    files: { type: 'array', maxItems: 64, items: { type: 'string' }, description: 'Named test/ files; required only for test.' },
  }, required: ['check', 'worktree'], additionalProperties: false },
};
export type RemoteCheckContext = Pick<MailContext, 'home' | 'seat' | 'session' | 'alive' | 'commandIo'> & {
  askDaemon?: typeof askDaemonRemoteCheck;
  /** Bound outstanding daemon requests even when their MCP caller cancels its wait. */
  active: Set<Promise<number>>;
};
const error = (text: string) => ({ content: [{ type: 'text', text }], isError: true });
const unconfirmed = () => error('remote check completion is unknown; the daemon job may still be queued or running; do not retry automatically');

export async function runInboxRemoteCheck(raw: unknown, context: RemoteCheckContext, signal?: AbortSignal): Promise<unknown> {
  const stale = context.alive();
  if (stale !== null) return error(stale);
  if (signal?.aborted) return unconfirmed();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return error('remote_check needs an argument object');
  const args = raw as Record<string, unknown>;
  if (Object.keys(args).some(key => !['check', 'worktree', 'files'].includes(key))) return error('remote_check takes only check, worktree and files; caller and execution overrides are not allowed');
  if (args.check === 'memory-gate') return error('the memory gate is CLI-only; remote_check allows typecheck, build or named tests');
  const spec = validateRemoteCheckSpec(args.check, args.files);
  if (!spec.ok) return error(spec.message);
  if (typeof args.worktree !== 'string' || args.worktree.length > 4096 || !isAbsolute(args.worktree) || /[\0\r\n]/.test(args.worktree)) return error('worktree must be one absolute folder path');
  const io = context.commandIo();
  if (io?.caller?.kind !== 'seat' || io.caller.name !== context.seat || io.caller.session !== context.session) return error('the inbox server cannot prove its bound seat; nothing was run');
  // Four outstanding calls bound this server's waiters. Cancellation releases the caller,
  // not its daemon job's slot; it cannot build an unbounded queue by cancel/resubmit.
  if (context.active.size >= 4) return error('this inbox already has four outstanding remote checks; wait for completion rather than retrying');
  let out = ''; let err = '';
  const command = { ...io, cwd: args.worktree, stdout: (text: string) => { out += text; }, stderr: (text: string) => { err += text; } };
  const again = context.alive();
  if (again !== null) return error(again);
  const running = runRemoteCheckCommand([spec.check, ...spec.files, '--json'], command, {
    home: context.home, ...(context.askDaemon === undefined ? {} : { askDaemon: context.askDaemon }),
  });
  context.active.add(running);
  // Both branches consume completion; the daemon owns its job and cleanup after cancellation.
  void running.then(() => context.active.delete(running), () => context.active.delete(running));
  let abort: (() => void) | undefined;
  const cancelled = new Promise<null>(resolve => {
    abort = () => resolve(null);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
  try {
    const code = await Promise.race([running, cancelled]);
    if (code === null || signal?.aborted) return unconfirmed();
    const changed = context.alive();
    if (changed !== null) return error(`the remote check may have run, but its result is withheld because this inbox binding changed: ${changed}`);
    const current = context.commandIo()?.caller;
    if (current?.kind !== 'seat' || current.name !== io.caller.name || current.session !== io.caller.session || current.pane !== io.caller.pane) return error('the remote check may have run, but its result is withheld because this inbox cannot prove the same bound seat');
    try {
      const result: unknown = JSON.parse(out);
      return { content: [{ type: 'text', text: out.trim() }], structuredContent: result, ...(code === 0 ? {} : { isError: true }) };
    } catch { return error(err.trim() || 'the remote check returned an unreadable result; completion is unknown; do not retry automatically'); }
  } catch { return unconfirmed(); }
  finally { if (abort !== undefined) signal?.removeEventListener('abort', abort); }
}
