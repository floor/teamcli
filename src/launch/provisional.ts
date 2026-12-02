import { randomUUID } from 'node:crypto';
import { forgetLaunchedPane } from '../file/launched-file.ts';
import { readState, updateState, type SeatState, type SessionState } from '../state.ts';

type Candidate = {
  token: string;
  prior: SeatState;
  pane: string;
  binding: string;
  published: boolean;
  onPublish?: () => void;
};

function bindingOf(record: SeatState): string {
  return JSON.stringify([record.id, record.stage, record.pane, record.workspace, record.pane_shell, record.pane_shell_start, record.launched, record.presence_binding]);
}

/** Restore a hook install's binding only while the seat still holds that successor. */
export function priorPresence(record: SeatState, minted: string | undefined, previous: string | undefined): SeatState {
  if (minted === undefined || minted === previous || record.presence_binding !== minted) return record;
  const prior = { ...record };
  if (previous === undefined) delete prior.presence_binding;
  else prior.presence_binding = previous;
  return prior;
}

/** A booting pane needs a placement record for its hooks. Keep the prior pane index until
 * readiness, and put the prior record back only while the candidate still owns its binding. */
export function provisionalBindings(
  dir: string, session: string, home: string, file: string,
  checkpoint: (name: string, prior: SeatState) => SeatState = (_name, prior) => prior,
) {
  const candidates = new Map<string, Candidate>();

  const owns = (candidate: Candidate, record: SeatState | undefined): boolean =>
    record !== undefined && record.launch_attempt?.token === candidate.token && bindingOf(record) === candidate.binding;
  const canWrite = (name: string, record: SeatState | undefined): boolean => {
    const candidate = candidates.get(name);
    return candidate === undefined || candidate.published || owns(candidate, record);
  };

  const restore = (name: string, candidate: Candidate): boolean => updateState(dir, (state) => {
    const current = state.sessions[session];
    const record = current?.seats[name];
    if (current === undefined || !owns(candidate, record)) return false;
    current.seats[name] = candidate.prior;
    if (candidate.pane !== candidate.prior.pane
      && !Object.values(current.seats).some((other) => other.pane === candidate.pane)) {
      forgetLaunchedPane(home, candidate.pane, session);
    }
    return true;
  }, { writeWhen: (restored) => restored });

  return {
    canWrite,
    /** Called under the state lock, before writing the candidate or updating its pane index.
     * A launch waiting at a dialog or backed by fresh live proof can publish before ready. */
    record(current: SessionState, name: string, next: SeatState, replace: boolean, publishUnready = false):
      { ok: false } | { ok: true; priorPane?: string; provisional?: true; publishedPane?: string } {
      const prior = current.seats[name];
      let candidate = candidates.get(name);
      if (candidate === undefined && replace && prior?.pane !== undefined && next.pane !== undefined) {
        candidate = { token: randomUUID(), prior: checkpoint(name, prior), pane: next.pane, binding: '', published: false };
        candidates.set(name, candidate);
      } else if (candidate !== undefined && !candidate.published && !owns(candidate, prior)) {
        return { ok: false };
      }
      if (candidate === undefined || candidate.published) {
        return { ok: true, ...(next.pane !== undefined && prior?.pane !== next.pane && prior?.pane !== undefined ? { priorPane: prior.pane } : {}) };
      }
      if (next.pane !== candidate.pane) return { ok: false };
      if (next.stage === 'ready' || publishUnready) {
        candidate.published = true;
        delete next.launch_attempt;
        const old = candidate.prior.pane;
        const retireOld = old !== undefined && old !== candidate.pane
          && !Object.entries(current.seats).some(([other, seat]) => other !== name && seat.pane === old);
        return { ok: true, publishedPane: candidate.pane, ...(retireOld ? { priorPane: old } : {}) };
      }
      const old = candidate.prior.pane;
      const priorFile = current.launched_file;
      next.launch_attempt = {
        token: candidate.token, file,
        ...(old !== undefined && old !== candidate.pane && priorFile !== undefined ? { prior: { pane: old, file: priorFile } } : {}),
      };
      candidate.binding = bindingOf(next);
      return { ok: true, provisional: true };
    },

    guard(name: string): string | null {
      if (candidates.get(name)?.published !== false) return null;
      return canWrite(name, readState(dir).sessions[session]?.seats[name]) ? null
        : 'its provisional pane binding changed while the launch was in progress';
    },

    unfinished(name: string): boolean {
      const candidate = candidates.get(name);
      return candidate !== undefined && !candidate.published;
    },

    unprepared(name: string): boolean {
      return !candidates.has(name);
    },

    onPublish(name: string, write: () => void): void {
      const candidate = candidates.get(name);
      if (candidate === undefined || candidate.published) write();
      else candidate.onPublish = write;
    },

    publish(name: string): void {
      const candidate = candidates.get(name);
      if (candidate?.published !== true) return;
      const write = candidate.onPublish;
      delete candidate.onPublish;
      write?.();
    },

    /** A close during this attempt drops its candidate, not the prior pane. */
    drop(name: string): boolean {
      const candidate = candidates.get(name);
      if (candidate === undefined || candidate.published) return false;
      restore(name, candidate);
      return true;
    },

    restoreUnfinished(): string[] {
      const restored: string[] = [];
      for (const [name, candidate] of candidates) {
        if (restore(name, candidate)) restored.push(name);
      }
      return restored;
    },
  };
}
