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
  version: string;
  head: string | null;
};

/** Best-effort, one bounded record per declared seat. A predecessor cannot replace a newer
 * attempt's diagnostic. Recording a requested seat confers no authority to read that seat. */
export function inboxStartup(dir: string, session: string, seat: string, build: BuildIdentity,
  epoch?: string, supervisor?: number) {
  const started = new Date().toISOString();
  let record: InboxStartup = { authority: 'none', pid: process.pid, started_at: started, at: started,
    phase: 'starting', version: build.version, head: build.head,
    ...(epoch === undefined ? {} : { requested_epoch: epoch }),
    ...(supervisor === undefined ? {} : { supervisor_pid: supervisor }) };
  let first = true;
  const note = (phase: InboxStartup['phase'], reason?: string, code?: number): void => {
    const clean = reason?.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1024);
    if (!first && record.phase === phase && record.reason === clean && record.exit_code === code) return;
    record = { ...record, phase, at: new Date().toISOString(),
      ...(phase === 'bound' ? { bound_at: new Date().toISOString() } : {}) };
    delete record.reason;
    delete record.exit_code;
    if (clean !== undefined) record.reason = clean;
    if (code !== undefined) record.exit_code = code;
    try {
      updateState(dir, state => {
        const row = state.sessions[session]?.seats[seat];
        if (row === undefined) return false;
        const prior = row.inbox_startup;
        if (first ? prior !== undefined && prior.started_at > started
          : prior?.pid !== process.pid || prior.started_at !== started) return false;
        row.inbox_startup = { ...record };
        return true;
      }, { writeWhen: written => written });
    } catch { /* Diagnostics never change serving or admission. The stderr refusal remains. */ }
    first = false;
  };
  note('starting');
  return { note };
}
