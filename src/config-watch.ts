// Watches TeamCLI configuration directories (<TEAM_HOME>, <entity>/, teams/, projects/) for
// atomic rename/replace and in-place YAML edits. Ignores daemon runtime files (SQLite, sockets,
// turns, temporary atomic-write files). On watcher overflow or error, triggers a single rescan
// and retries re-attaching watches with bounded degraded backoff rather than silently dropping them.
import { existsSync, readdirSync, watch, type Dirent, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { NAME } from './config.ts';
import { DeadlineQueue, systemClock, type Clock } from './deadlines.ts';

/** Runtime subdirectories directly under TEAM_HOME that never hold entity configs. */
const RUNTIME_DIRS = new Set(['bin', 'turns', 'worktrees', 'attachments', 'doctor', 'gh', 'reviews', 'terminals', 'locks', 'tmp']);
const DEBOUNCE_MS = 50;
const DEGRADED_BASE_MS = 2_000;
const DEGRADED_MAX_MS = 60_000;

export type WatchListener = (event: string, filename: string | Buffer | null) => void;
export type DirectoryWatchHandle = Pick<FSWatcher, 'close' | 'on'>;
export type DirectoryWatchFactory = (dir: string, listener: WatchListener) => DirectoryWatchHandle;

export interface ConfigWatcherOptions {
  home: string;
  onChange: (reason: 'change' | 'rescan') => void;
  clock?: Clock;
  debounceMs?: number;
  degradedBaseMs?: number;
  degradedMaxMs?: number;
  watchDir?: DirectoryWatchFactory;
  onError?: (error: unknown, dir: string) => void;
}

const defaultWatchDir: DirectoryWatchFactory = (dir, listener) => {
  const handle = watch(dir, { persistent: false }, listener);
  return handle;
};

type DirKind = 'home' | 'entity' | 'yaml';

function relevantChange(kind: DirKind, rawName: string | Buffer | null): boolean {
  if (rawName === null) return true; // OS coalesced/overflow event -> always rescan once
  const name = typeof rawName === 'string' ? rawName : rawName.toString('utf8');
  if (name === '' || name.endsWith('.tmp') || name.startsWith('.')) return false;
  if (kind === 'home') {
    return NAME.test(name) && !RUNTIME_DIRS.has(name);
  }
  if (kind === 'entity') {
    return name === 'entity.yaml' || name === 'recipes.yaml' || name === 'teams' || name === 'projects' || name === 'roles';
  }
  return name.endsWith('.yaml');
}

export class ConfigWatcher {
  readonly #home: string;
  readonly #onChange: (reason: 'change' | 'rescan') => void;
  readonly #clock: Clock;
  readonly #deadlines: DeadlineQueue;
  readonly #debounceMs: number;
  readonly #degradedBaseMs: number;
  readonly #degradedMaxMs: number;
  readonly #watchDir: DirectoryWatchFactory;
  readonly #onError: (error: unknown, dir: string) => void;
  readonly #watchers = new Map<string, { kind: DirKind; handle: DirectoryWatchHandle }>();
  #pendingReason: 'change' | 'rescan' | null = null;
  #degradedAttempts = 0;
  #degraded = false;
  #closed = false;

  constructor(options: ConfigWatcherOptions) {
    this.#home = options.home;
    this.#onChange = options.onChange;
    this.#clock = options.clock ?? systemClock;
    this.#deadlines = new DeadlineQueue(this.#clock, (error) => this.#onError(error, this.#home));
    this.#debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    this.#degradedBaseMs = options.degradedBaseMs ?? DEGRADED_BASE_MS;
    this.#degradedMaxMs = options.degradedMaxMs ?? DEGRADED_MAX_MS;
    this.#watchDir = options.watchDir ?? defaultWatchDir;
    this.#onError = options.onError ?? ((error, dir) => console.error(`config watch (${dir}):`, error));
  }

  /** True when at least one config directory could not be watched and degraded recovery is active. */
  get degraded(): boolean {
    return this.#degraded;
  }

  /** Sorted paths currently watched (for inspection and tests). */
  get watchedDirs(): string[] {
    return [...this.#watchers.keys()].sort();
  }

  /** Number of pending internal timers (0 when steady and healthy). */
  get pendingTimers(): number {
    return this.#deadlines.timerCount;
  }

  open(): void {
    if (this.#closed) return;
    this.#syncWatches();
  }

  close(): void {
    this.#closed = true;
    this.#deadlines.close();
    for (const entry of this.#watchers.values()) {
      try { entry.handle.close(); } catch { /* already closed */ }
    }
    this.#watchers.clear();
  }

  /** Discovers all config directories that should currently be watched. */
  #desiredDirs(): Map<string, DirKind> {
    const desired = new Map<string, DirKind>();
    if (!existsSync(this.#home)) return desired;
    desired.set(this.#home, 'home');
    let entries: Dirent[];
    try {
      entries = readdirSync(this.#home, { withFileTypes: true });
    } catch {
      return desired;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!NAME.test(entry.name) || RUNTIME_DIRS.has(entry.name)) continue;
      const entityDir = join(this.#home, entry.name);
      desired.set(entityDir, 'entity');
      const teamsDir = join(entityDir, 'teams');
      if (existsSync(teamsDir)) desired.set(teamsDir, 'yaml');
      const projectsDir = join(entityDir, 'projects');
      if (existsSync(projectsDir)) desired.set(projectsDir, 'yaml');
    }
    return desired;
  }

  #syncWatches(): boolean {
    if (this.#closed) return true;
    const desired = this.#desiredDirs();
    for (const [dir, entry] of [...this.#watchers]) {
      if (!desired.has(dir)) {
        try { entry.handle.close(); } catch { /* already closed */ }
        this.#watchers.delete(dir);
      }
    }
    let allOk = true;
    for (const [dir, kind] of desired) {
      if (this.#watchers.has(dir)) continue;
      if (!this.#attach(dir, kind)) allOk = false;
    }
    if (allOk) {
      this.#degraded = false;
      this.#degradedAttempts = 0;
      this.#deadlines.cancel('degraded');
    } else {
      this.#enterDegraded(false);
    }
    return allOk;
  }

  #attach(dir: string, kind: DirKind): boolean {
    try {
      const handle = this.#watchDir(dir, (_event, filename) => {
        if (this.#closed) return;
        if (!relevantChange(kind, filename)) return;
        this.#scheduleChange(filename === null ? 'rescan' : 'change');
      });
      handle.on('error', (error: unknown) => {
        if (this.#closed) return;
        const current = this.#watchers.get(dir);
        if (current?.handle === handle) {
          this.#watchers.delete(dir);
        }
        try { handle.close(); } catch { /* already closed */ }
        if (!existsSync(dir)) {
          this.#scheduleChange('rescan');
          return;
        }
        this.#onError(error, dir);
        this.#enterDegraded(true);
      });
      this.#watchers.set(dir, { kind, handle });
      return true;
    } catch (error) {
      if (!existsSync(dir)) return true;
      this.#onError(error, dir);
      return false;
    }
  }

  #scheduleChange(reason: 'change' | 'rescan'): void {
    if (this.#closed) return;
    if (this.#pendingReason !== 'rescan') this.#pendingReason = reason;
    this.#deadlines.set('debounce', this.#clock.now() + this.#debounceMs, () => {
      const next = this.#pendingReason ?? 'change';
      this.#pendingReason = null;
      if (this.#closed) return;
      this.#syncWatches();
      this.#onChange(next);
    });
  }

  #enterDegraded(triggerImmediateRescan: boolean): void {
    if (this.#closed) return;
    this.#degraded = true;
    if (triggerImmediateRescan) this.#scheduleChange('rescan');
    if (this.#deadlines.has('degraded')) return;
    this.#degradedAttempts += 1;
    const delay = Math.min(this.#degradedMaxMs, this.#degradedBaseMs * (2 ** Math.min(this.#degradedAttempts - 1, 8)));
    this.#deadlines.set('degraded', this.#clock.now() + delay, () => {
      if (this.#closed) return;
      const recovered = this.#syncWatches();
      this.#onChange('rescan');
      if (!recovered && !this.#closed) this.#enterDegraded(false);
    });
  }
}
