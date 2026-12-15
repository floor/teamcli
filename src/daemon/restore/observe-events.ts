// TeamCLI lifecycle writes wake one shared observation, rather than each consumer listing
// sessions on a timer. File notifications are hints only: the existing host/process proofs
// still decide what is recorded and what the restore runner may start.
import { closeSync, constants, fstatSync, lstatSync, readFileSync, readSync, watch, type FSWatcher } from 'node:fs';
import { openSync } from '../../host/guarded-fs.ts';
import { basename, dirname, join } from 'node:path';
import { readStateShared, STATE_FILE } from '../../state.ts';
import { teamsFile } from '../../registry/teams.ts';
import { teamConfigDir } from '../../registry/team-config-store.ts';
import { readPresenceReading, readPresenceRecord, PRESENCE_SESSION_START_RAW } from '../presence/contract.ts';
import { presencePaths } from '../presence/spool.ts';
import type { HerdrSession } from '../../herdr.ts';
import type { BootRoute } from './boot-sessions.ts';

/** An owner can attach/recreate a session directly, close a pane, or kill a CLI without
 * its exit hook. Those host-only changes have no TeamCLI write. Five minutes is their
 * sole backstop; normal launch, restart, down and binding changes never wait for it. */
export const BOOT_HOST_BACKSTOP_MS = 5 * 60_000;
export type BootObservationChange = (retryMs?: number, interrupt?: AbortSignal) => Promise<boolean>;
export type BootObservationSnapshot = { sessions: ReadonlyMap<string, boolean> | null; liveSeats: ReadonlyMap<string, string[] | undefined> };
type Route = BootRoute & { stateDir: string; file: string };
export type BootObservationEvents = {
  sessions(): Promise<ReadonlyMap<string, boolean> | null>;
  snapshot(): Promise<BootObservationSnapshot>;
  changes(): BootObservationChange;
  /** A verified TeamCLI session start also invalidates the shared observation. */
  request(root?: string): void;
  refresh(): void;
  close(): void;
};

/** Presence files are small records, never arbitrary linked files or unbounded streams. */
function presenceText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd), cap = 64 * 1024;
    if (!stat.isFile() || stat.size > cap) throw new Error('presence record is not a bounded regular file');
    const bytes = Buffer.alloc(cap + 1); let size = 0, count = 0;
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += count;
    if (size > cap) throw new Error('presence record exceeds the byte limit');
    return bytes.subarray(0, size).toString('utf8');
  } finally { closeSync(fd); }
}

export function createBootObservationEvents(input: {
  home: string;
  routes(): readonly Route[];
  sessions(): Promise<readonly HerdrSession[] | null>;
  liveSeats(route: BootRoute): Promise<string[] | undefined>;
  observed(sessions: readonly HerdrSession[]): void;
  signal: AbortSignal;
  log(line: string): void;
}): BootObservationEvents {
  let closed = false, queued = false, dirty = false, version = 0;
  let running: Promise<void> | null = null;
  let sessions: ReadonlyMap<string, boolean> | null = null;
  let seats = new Map<string, string[] | undefined>();
  let backstop: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const watches = new Set<FSWatcher>();
  const roots = new Map<string, { key: string; close(): void }>();
  const fingerprints = new Map<string, string>();
  const lifecycleSpools = new Set<string>();
  let failed = false;
  let allRoutesDirty = true;
  const dirtyRoots = new Set<string>();
  const announce = (): void => { version++; for (const listener of [...listeners]) listener(); };

  const request = (root?: string): void => {
    if (closed) return;
    if (root === undefined) allRoutesDirty = true;
    else dirtyRoots.add(root);
    dirty = true;
    if (queued || running !== null) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (closed || running !== null) return;
      running = (async () => {
        do {
          dirty = false;
          const all = allRoutesDirty, changedRoots = new Set(dirtyRoots);
          allRoutesDirty = false; dirtyRoots.clear();
          const listed = await input.sessions();
          if (closed) return;
          const next = new Map(seats);
          if (listed !== null) {
            const active = new Set(listed.filter(session => session.running).map(session => session.name));
            const routes = input.routes(), hosted = new Set(routes.map(route => route.root));
            for (const root of next.keys()) if (!hosted.has(root)) next.delete(root);
            for (const route of routes) {
              if (closed) return;
              if (!active.has(route.session)) { next.delete(route.root); continue; }
              // A lifecycle event for one route never scans every sibling's panes. A full
              // catch-up/backstop or a session returning running refreshes the whole live set.
              if (all || changedRoots.has(route.root) || sessions?.get(route.session) !== true || !next.has(route.root)) {
                next.set(route.root, await input.liveSeats(route));
              }
            }
            if (closed) return;
            input.observed(listed);
          }
          sessions = listed === null ? null : new Map(listed.map(session => [session.name, session.running]));
          seats = next;
          announce();
        } while (dirty && !closed);
      })().catch(() => {
        // An unanswered proof is unknown, never an empty observation or a start permission.
        sessions = null; seats = new Map(); announce();
      }).finally(() => { running = null; if (dirty && !closed) request(); });
    });
  };
  const unavailable = (): void => {
    if (closed || failed) return;
    failed = true;
    input.log('restore: lifecycle file notifications unavailable; one catch-up read requested; restart the daemon to restore the file watch');
    request(); // once per failed feed, never a fast fallback poll
  };
  const changed = (key: string, value: string, root?: string): void => {
    if (fingerprints.get(key) === value) return;
    fingerprints.set(key, value); request(root);
  };
  const stateStamp = (route: Route): string => {
    const state = readStateShared(route.stateDir).sessions[route.session];
    return JSON.stringify([state?.started, state?.stopped_seats,
      Object.entries(state?.seats ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, seat]) =>
        [name, seat.presence_binding, seat.launched, seat.pane, seat.workspace, seat.pane_shell, seat.pane_shell_start, seat.agent_session,
          seat.exit_watch?.episode, seat.exit?.episode, seat.exit?.at])]);
  };

  /** Watch the parent until a not-yet-created state/presence folder appears. No polling and
   * no store is created merely because the observer looked. Every acquired handle is owned. */
  const watchFolder = (folder: string, recursive: boolean, read: (file: string) => void): (() => void) => {
    let watcher: FSWatcher | null = null, stopped = false;
    const retire = (): void => { if (watcher !== null) { watches.delete(watcher); watcher.close(); watcher = null; } };
    const attach = (): void => {
      if (closed || stopped) return;
      retire();
      try {
        watcher = watch(folder, { recursive }, (event, file) => {
          if (closed || stopped) return;
          if (file === null) { unavailable(); return; }
          if (event === 'rename' && String(file) === basename(folder)) {
            try { if (!lstatSync(folder).isDirectory()) throw new Error('not a folder'); }
            catch { attach(); request(); return; }
          }
          try { read(String(file)); } catch { unavailable(); }
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { unavailable(); return; }
        let parent = dirname(folder), child = basename(folder);
        for (;;) {
          try { watcher = watch(parent, (_event, file) => {
            if (String(file) === child) { attach(); request(); }
          }); break; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dirname(parent)) { unavailable(); return; }
            child = basename(parent); parent = dirname(parent);
          }
        }
      }
      watcher.on('error', () => { retire(); unavailable(); });
      watcher.unref(); watches.add(watcher);
    };
    attach();
    return () => { stopped = true; retire(); };
  };

  const refresh = (): void => {
    if (closed) return;
    const declared = input.routes(), remaining = new Set(declared.map(route => route.root));
    for (const [root, held] of roots) if (!remaining.has(root)) { held.close(); roots.delete(root); fingerprints.delete(root); }
    for (const route of declared) {
      const key = `${route.session}\0${route.stateDir}\0${route.file}`;
      if (roots.get(route.root)?.key === key) continue;
      roots.get(route.root)?.close();
      try {
        fingerprints.set(route.root, stateStamp(route));
        // Existing projections belong to the initial catch-up. Do not mistake their first
        // ordinary turn update after daemon start for a new launch.
        const state = readStateShared(route.stateDir).sessions[route.session];
        for (const seat of Object.keys(state?.seats ?? {})) {
          const paths = presencePaths(route.stateDir, route.session, seat);
          if (paths === null) continue;
          try {
            const read = readPresenceReading(presenceText(paths.current));
            if (read.kind === 'ok') fingerprints.set(paths.current, JSON.stringify([read.reading.binding, read.reading.state === 'gone']));
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unavailable(); }
        }
      } catch { unavailable(); }
      const stateWatch = watchFolder(route.stateDir, false, file => {
        if (file === STATE_FILE) changed(route.root, stateStamp(route), route.root);
        else if (file === basename(route.file)) request(route.root);
      });
      const presenceWatch = watchFolder(join(route.stateDir, 'presence'), true, file => {
        if (/^[^/]+\/[^/]+\/spool\/[^/]+\.json$/.test(file)) {
          // Also see launch/end hooks before (or without) the projection ingester. A spool
          // moved by the ingester is covered by its ensuing current.json notification.
          let text: string;
          try { text = presenceText(join(route.stateDir, 'presence', file)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
          const read = readPresenceRecord(text);
          if (read.kind !== 'ok') return;
          const record = read.record, state = readStateShared(route.stateDir).sessions[route.session];
          if (record.session === route.session && state?.seats[record.seat]?.presence_binding === record.binding
            && (record.event === 'session-end' || record.raw === PRESENCE_SESSION_START_RAW)) {
            const key = `${route.root}\0${record.id}`;
            if (!lifecycleSpools.has(key)) {
              lifecycleSpools.add(key);
              if (lifecycleSpools.size > 1024) lifecycleSpools.delete(lifecycleSpools.values().next().value!);
              request(route.root);
            }
          }
          return;
        }
        if (!/^[^/]+\/[^/]+\/current\.json$/.test(file)) return;
        const path = join(route.stateDir, 'presence', file);
        const read = readPresenceReading(presenceText(path));
        if (read.kind !== 'ok') { unavailable(); return; }
        // Turn/activity churn is not a launch or exit. A current incarnation's appearance,
        // disappearance or return from gone is; the subsequent proof still fences the binding.
        changed(path, JSON.stringify([read.reading.binding, read.reading.state === 'gone']), route.root);
      });
      roots.set(route.root, { key, close: () => { stateWatch(); presenceWatch(); } });
    }
  };
  const registry = teamsFile(input.home);
  const registryWatch = watchFolder(dirname(registry), false, file => {
    if (file === basename(registry)) changed('registry', readFileSync(registry, 'utf8'));
  });
  const configWatch = watchFolder(teamConfigDir(input.home), false, file => { if (/^[a-f0-9]{12}\.json$/.test(file)) request(); });
  refresh();
  request(); // exactly one initial catch-up, coalesced with watch installation failures
  const armBackstop = (): void => {
    backstop = setTimeout(() => { if (closed) return; request(); armBackstop(); }, BOOT_HOST_BACKSTOP_MS);
    backstop.unref();
  };
  armBackstop();
  const close = (): void => {
    if (closed) return;
    closed = true;
    sessions = null; seats = new Map();
    if (backstop !== null) clearTimeout(backstop);
    registryWatch(); configWatch(); for (const held of roots.values()) held.close();
    for (const watcher of watches) watcher.close(); watches.clear();
    input.signal.removeEventListener('abort', close);
    for (const listener of [...listeners]) listener(); listeners.clear();
  };
  input.signal.addEventListener('abort', close, { once: true });
  if (input.signal.aborted) close();
  const current = async (): Promise<void> => { while (queued || running !== null) { if (running !== null) await running; else await Promise.resolve(); } };
  return { request, refresh: () => { refresh(); request(); }, close,
    snapshot: async () => { await current(); return { sessions, liveSeats: seats }; },
    sessions: async () => { await current(); return sessions; },
    changes: () => {
      let seen = 0;
      return (retryMs, interrupt) => {
        if (closed) return Promise.resolve(false);
        if (version !== seen) { seen = version; return Promise.resolve(true); }
        return new Promise<boolean>(resolve => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done = (): void => {
            clearTimeout(timer); listeners.delete(done); interrupt?.removeEventListener('abort', done);
            seen = version; resolve(!closed);
          };
          listeners.add(done); interrupt?.addEventListener('abort', done, { once: true });
          if (retryMs !== undefined) timer = setTimeout(done, retryMs);
          if (interrupt?.aborted || closed || version !== seen) done();
        });
      };
    },
  };
}
