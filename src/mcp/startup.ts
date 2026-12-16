import { updateState } from '../state.ts';
import type { BuildIdentity } from '../version.ts';

/** A requested start, not a placement, listener or launch proof. No admission reads this. */
export type InboxStartup = {
  authority: 'none';
  pid: number;
  supervisor_pid?: number;
  started_at: string;
  at: string;
  phase: 'starting' | 'waiting' | 'bound' | 'refused' | 'failed' | 'ended';
  requested_epoch?: string;
  bound_at?: string;
  reason?: string;
  exit_code?: number;
  /** Refusal evidence only, nearest parent first. Never arguments, environment or authority. */
  parents?: Array<{ pid: number; ppid: number | null; name: string; birth: number | null }>;
  version: string;
  head: string | null;
};

/** Best-effort, one bounded record per declared seat. A predecessor cannot replace a newer
 * attempt's diagnostic. Recording a requested seat confers no authority to read that seat. */
export function inboxStartup(dir: string, session: string, seat: string, build: BuildIdentity,
  epoch?: string, supervisor?: number, parents?: () => InboxStartup['parents'] | null) {
  const started = new Date().toISOString();
  let record: InboxStartup = { authority: 'none', pid: process.pid, started_at: started, at: started,
    phase: 'starting', version: build.version, head: build.head,
    ...(epoch === undefined ? {} : { requested_epoch: epoch }),
    ...(supervisor === undefined ? {} : { supervisor_pid: supervisor }) };
  let first = true;
  let pendingWrite = true;
  const note = (phase: InboxStartup['phase'], reason?: string, code?: number): void => {
    const clean = reason?.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1024);
    if (!pendingWrite && record.phase === phase && record.reason === clean && record.exit_code === code) return;
    pendingWrite = true;
    record = { ...record, phase, at: new Date().toISOString(),
      ...(phase === 'bound' ? { bound_at: new Date().toISOString() } : {}) };
    delete record.reason;
    delete record.exit_code;
    if (clean !== undefined) record.reason = clean;
    if (code !== undefined) record.exit_code = code;
    if ((phase === 'refused' || phase === 'failed') && record.parents === undefined) {
      try {
        const chain = parents?.();
        if (chain !== undefined && chain !== null) record.parents = chain.slice(0, 8);
      } catch { /* Missing process metadata never changes the refusal or its exit. */ }
    }
    try {
      // Evidence is best-effort: a busy state lock must not consume the MCP handshake deadline.
      // A later observation retries the same evidence instead of treating a missed write as saved.
      const written = updateState(dir, state => {
        const row = state.sessions[session]?.seats[seat];
        if (row === undefined) return false;
        const prior = row.inbox_startup;
        if (first ? prior !== undefined && prior.started_at > started
          : prior?.pid !== process.pid || prior.started_at !== started) return false;
        row.inbox_startup = { ...record };
        return true;
      }, { waitMs: 0, writeWhen: written => written });
      pendingWrite = !written;
      if (written) first = false;
    } catch { /* Diagnostics never change serving or admission. The stderr refusal remains. */ }
  };
  note('starting');
  return { note };
}
