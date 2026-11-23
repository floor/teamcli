// The change feed's engine: one follower's watchers, its pump into the entity's journal, and the
// lines it hands to its reader.
//
// Event-driven: the operating system's file notifications wake the pump, and the pump reads only
// what the notification named. Nothing runs while nothing changes, except the heartbeat, which
// also re-reads every source once: a notification the platform dropped delays a change by at most
// one heartbeat and never loses it.
//
// It costs a sender nothing. The feed has no hook in the send path: it reads what the send already
// wrote, from another process, only while a follower is running. With no follower nothing here
// runs, and the next one catches up from the team logs, which the feed does not own.
//
// Several followers can run at once. The pump takes the journal lock, reads what others appended,
// and adds only what is still missing, so each change gets one seq whoever saw it first.
import { randomBytes, type KeyObject } from 'node:crypto';
import { readFileSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { actionRequestsFolder } from '../client/team-create.ts';
import { grantRequestsFolder } from '../client/emission.ts';
import { machineReadingsPath } from '../information/machine-readings.ts';
import { sessionMailRoots } from '../queue/mail-tree.ts';
import { teamConfigDir } from '../registry/team-config-store.ts';
import { readTeams, teamsFile } from '../registry/teams.ts';
import { LockBusyError, withLock, writeAtomic } from '../state.ts';
import { messageKeyState } from '../store/keys.ts';
import { eventLogPath } from '../bus/log.ts';
import type { FeedDraft } from './envelope.ts';
import { feedPaths, Journal, type FeedPaths, type JournalLine } from './journal.ts';
import {
  draftOfMailChange,
  draftsFromLog,
  draftsFromModels,
  draftsFromRequests,
  draftsFromSeatFacts,
  drainLog,
  freshPosition,
  mailChangeOf,
  ownerRequests,
  placeAtLogEnd,
  definitionStamp,
  requestsStamp,
  usageWord,
  type FeedTeam,
  type RequestRow,
  type TeamPosition,
} from './sources.ts';

/** What the feed remembers between runs, beside the journal. */
type FeedState = {
  v: 1;
  /** The highest seq ever issued: a journal that was removed never reissues one. */
  high: number;
  teams: Record<string, TeamPosition>;
  usage: string | null;
  requests: Record<string, RequestRow> | null;
};

function emptyState(): FeedState {
  return { v: 1, high: 0, teams: {}, usage: null, requests: null };
}

function readFeedState(paths: FeedPaths): FeedState {
  try {
    const value = JSON.parse(readFileSync(paths.state, 'utf8')) as Partial<FeedState> | null;
    if (value === null || value.v !== 1 || !Number.isSafeInteger(value.high) || typeof value.teams !== 'object' || value.teams === null) return emptyState();
    return { v: 1, high: value.high!, teams: value.teams, usage: value.usage ?? null, requests: value.requests ?? null };
  } catch {
    return emptyState();
  }
}

/** The teams one journal covers: the entity's own, and any team a client's grant names under that
 *  entity even though the team's record names no entity (a grant binds the team by its id). */
export function teamsOfEntity(home: string, entity: string | null, also: ReadonlySet<string> = new Set()): FeedTeam[] {
  try {
    return Object.entries(readTeams(home))
      .filter(([id, team]) => ((team.entity ?? null) === entity || also.has(id)) && team.lifecycle !== 'archived')
      .map(([id, team]) => ({ id, name: team.project, root: team.root, session: team.session }));
  } catch {
    return [];
  }
}

/** The `<session>/<seat>` folders under one mail tree. */
function seatFoldersOf(tree: string): string[] {
  const out: string[] = [];
  let sessions: string[];
  try {
    sessions = readdirSync(tree);
  } catch {
    return out;
  }
  for (const session of sessions) {
    try {
      for (const entry of readdirSync(join(tree, session), { withFileTypes: true })) {
        if (entry.isDirectory()) out.push(`${session}/${entry.name}`);
      }
    } catch {
      // Not a folder, or just removed.
    }
  }
  return out;
}

export type FeedOptions = {
  home: string;
  entity: string | null;
  now?: () => Date;
  /** Called with each batch of lines this follower has not seen, in seq order. */
  onLines: (lines: readonly JournalLine[]) => void;
  /** How long a pump waits for the journal lock before leaving the work to the next one. */
  lockWaitMs?: number;
  /** The most lines the journal keeps. */
  kept?: number;
  /** Team ids a client's grants name, beyond the entity's own records. */
  also?: () => ReadonlySet<string>;
};

type Dirty = {
  all: boolean;
  logs: Set<string>;
  facts: Set<string>;
  models: Set<string>;
  mail: Map<string, Map<string, Set<string>>>;
  requests: boolean;
  usage: boolean;
  teams: boolean;
};

function clean(): Dirty {
  return { all: false, logs: new Set(), facts: new Set(), models: new Set(), mail: new Map(), requests: false, usage: false, teams: false };
}

const RETRY_MS = 20;

export class ChangeFeed {
  readonly paths: FeedPaths;
  readonly journal: Journal;
  private readonly home: string;
  private readonly entity: string | null;
  private readonly now: () => Date;
  private readonly onLines: FeedOptions['onLines'];
  private readonly lockWaitMs: number;
  private readonly also: () => ReadonlySet<string>;
  private teams: FeedTeam[] = [];
  private dirty: Dirty = clean();
  private readonly watchers = new Map<string, FSWatcher>();
  /** Folders a watcher waits for: a team's first event creates its store, and so on. */
  private readonly missing = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private retrying = false;
  /** What the last read of each definition and of the request folders saw, so a heartbeat skips
   *  the parse of anything a stat shows unchanged. */
  private readonly definitions = new Map<string, string>();
  private requestsSeen: string | null = null;
  /** The `<session>/<seat>` folders each mail tree held when its watch began, and since. */
  private readonly seatFolders = new Map<string, Set<string>>();
  private readonly rescan = new Map<string, FeedTeam>();

  constructor(options: FeedOptions) {
    this.home = options.home;
    this.entity = options.entity;
    this.now = options.now ?? (() => new Date());
    this.onLines = options.onLines;
    this.lockWaitMs = options.lockWaitMs ?? 15;
    this.paths = feedPaths(options.home, options.entity);
    this.journal = new Journal(this.paths, options.entity, options.kept);
    this.also = options.also ?? (() => new Set());
    this.teams = teamsOfEntity(options.home, options.entity, this.also());
  }

  /** The newest seq this entity has issued. A feed with no change yet stands at the moment it
   *  was opened, so every reader always holds a cursor it can resume from. */
  position(): number {
    return Math.max(readFeedState(this.paths).high, this.journal.newest ?? 0);
  }

  teamList(): readonly FeedTeam[] {
    return this.teams;
  }

  /** Takes the place of every source without reporting anything, then reports what is new. */
  open(): JournalLine[] {
    this.dirty.all = true;
    return this.pumpNow();
  }

  /** Starts the file notifications. */
  watch(): void {
    this.attachWatchers();
  }

  /** The heartbeat's pass: re-reads every source and re-attaches any watcher that was lost. */
  sweep(): void {
    if (this.closed) return;
    this.dirty.all = true;
    this.dirty.teams = true;
    this.attachWatchers();
    this.flush();
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Already closed.
      }
    }
    this.watchers.clear();
  }

  private schedule(delay = 1): void {
    if (this.closed || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
    this.timer.unref?.();
  }

  private flush(): void {
    if (this.closed) return;
    if (this.retrying) this.attachMissing();
    if (this.rescan.size > 0) this.scanNewFolders();
    // Told only that the journal grew: another follower did the work, and reading it needs no lock.
    const lines = isClean(this.dirty) ? this.journal.refresh() : this.pumpNow();
    if (lines.length > 0) this.onLines(lines);
  }

  private attach(path: string, recursive: boolean, handler: (name: string | null) => void): void {
    const id = `${recursive ? 'r' : 'd'}:${path}`;
    if (this.watchers.has(id)) return;
    try {
      const watcher = watch(path, { recursive, persistent: true }, (_event, name) => {
        handler(typeof name === 'string' ? name : null);
      });
      watcher.on('error', () => {
        this.watchers.delete(id);
        try {
          watcher.close();
        } catch {
          // Already closed.
        }
      });
      this.watchers.set(id, watcher);
      this.missing.delete(id);
    } catch {
      // The folder does not exist yet: its parent's notification, or the heartbeat, attaches it.
      this.missing.add(id);
    }
  }

  /** A watched parent changed while some folder was still missing: try them again, and read the
   *  logs once, because whatever created the folder may already have written to it. */
  private retryMissing(): void {
    if (this.missing.size === 0) return;
    // Attached from the timer, never from inside a watcher's own callback: a new watcher added
    // during a dispatch can cost another watcher of the same folder that notification.
    this.retrying = true;
    this.schedule();
  }

  private attachMissing(): void {
    this.retrying = false;
    const before = this.missing.size;
    this.attachWatchers();
    if (this.missing.size < before) for (const team of this.teams) this.dirty.logs.add(team.id);
  }

  private attachWatchers(): void {
    // Another follower's append reaches this one here, whatever this one's own notifications did.
    mkdirSync(this.paths.folder, { recursive: true, mode: 0o700 });
    const journalName = basename(this.paths.journal);
    this.attach(this.paths.folder, false, (name) => {
      if (name === null || name === journalName) this.schedule();
    });
    const config = dirname(teamsFile(this.home));
    this.attach(config, false, (name) => {
      this.retryMissing();
      if (name === null || name.startsWith('teams.yaml')) {
        this.dirty.teams = true;
        this.schedule();
      }
    });
    this.attach(grantRequestsFolder(this.home), false, () => {
      this.dirty.requests = true;
      this.schedule();
    });
    this.attach(actionRequestsFolder(this.home), false, () => {
      this.dirty.requests = true;
      this.schedule();
    });
    this.attach(dirname(machineReadingsPath(this.home)), false, () => {
      this.dirty.usage = true;
      this.schedule();
    });
    this.attach(teamConfigDir(this.home), false, (name) => {
      for (const team of this.teams) {
        if (name === null || name.startsWith(team.id)) this.dirty.models.add(team.id);
      }
      this.schedule();
    });
    for (const team of this.teams) this.attachTeam(team);
  }

  private attachTeam(team: FeedTeam): void {
    this.attach(dirname(eventLogPath(team.name, team.root, this.home)), false, (name) => {
      if (name === null || name.startsWith('events.jsonl')) {
        this.dirty.logs.add(team.id);
        this.schedule();
      }
    });
    this.attach(join(team.root, '.agents'), false, (name) => {
      this.retryMissing();
      if (name === null || name.startsWith('team.state.json')) {
        this.dirty.facts.add(team.id);
        this.schedule();
      }
      if (name === null || name.startsWith('team.yaml')) {
        this.dirty.models.add(team.id);
        this.schedule();
      }
    });
    for (const tree of sessionMailRoots(team.root)) {
      const wasMissing = this.missing.has(`r:${tree}`);
      this.attach(tree, true, (name) => {
        if (name === null) {
          this.dirty.logs.add(team.id);
        } else if (mailChangeOf(name) !== null) {
          this.queueMail(team, tree, name);
        } else if (name.split('/').length <= 2) {
          // A session or seat folder: a new one may have been written to before its own
          // notifications started.
          this.rescan.set(tree, team);
        } else {
          return;
        }
        this.schedule();
      });
      if (this.watchers.has(`r:${tree}`) && !this.seatFolders.has(tree)) {
        // What stands when the watch starts is history, and none of it is news. A tree that
        // appears later is entirely new.
        this.seatFolders.set(tree, new Set(wasMissing ? [] : seatFoldersOf(tree)));
        if (wasMissing) this.rescan.set(tree, team);
      }
    }
  }

  private queueMail(team: FeedTeam, tree: string, name: string): void {
    const byTree = this.dirty.mail.get(team.id) ?? new Map<string, Set<string>>();
    const names = byTree.get(tree) ?? new Set<string>();
    names.add(name);
    byTree.set(tree, names);
    this.dirty.mail.set(team.id, byTree);
  }

  /** Reads each seat folder that appeared since the watch began, once. */
  private scanNewFolders(): void {
    for (const [tree, team] of this.rescan) {
      const known = this.seatFolders.get(tree) ?? new Set<string>();
      this.seatFolders.set(tree, known);
      for (const folder of seatFoldersOf(tree)) {
        if (known.has(folder)) continue;
        known.add(folder);
        let files: string[];
        try {
          files = readdirSync(join(tree, folder));
        } catch {
          continue;
        }
        for (const file of files) {
          const name = `${folder}/${file}`;
          if (mailChangeOf(name) !== null) this.queueMail(team, tree, name);
        }
      }
    }
    this.rescan.clear();
  }

  private collect(state: FeedState, dirty: Dirty): { drafts: FeedDraft[]; again: boolean } {
    const at = this.now().toISOString();
    const nonce = randomBytes(4).toString('hex');
    const drafts: FeedDraft[] = [];
    let again = false;
    let key: KeyObject | null | undefined;
    const messageKey = (): KeyObject | null => {
      if (key === undefined) {
        const held = messageKeyState(this.home);
        key = held.kind === 'key' ? held.key : null;
      }
      return key;
    };
    if (dirty.all || dirty.teams) {
      this.teams = teamsOfEntity(this.home, this.entity, this.also());
      if (!this.closed && this.watchers.size > 0) for (const team of this.teams) this.attachTeam(team);
    }
    for (const team of this.teams) {
      let position = state.teams[team.id];
      if (position === undefined) {
        // First sight of this team: its present is the baseline, and none of it is news.
        position = freshPosition();
        placeAtLogEnd(team, position, this.home);
        draftsFromSeatFacts(team, position, at, nonce);
        draftsFromModels(team, position, this.home, at, nonce);
        state.teams[team.id] = position;
        continue;
      }
      if (dirty.all || dirty.logs.has(team.id)) {
        const read = drainLog(team, position, this.home);
        if (read.more) again = true;
        if (read.gap) {
          drafts.push({ at, team: team.name, tid: team.id, seat: null, kind: 'resync', ref: null, key: `g:${team.id}:${nonce}`, patch: { reason: 'source-gap' } });
        }
        drafts.push(...draftsFromLog(team, read.records));
      }
      if (dirty.all || dirty.facts.has(team.id)) drafts.push(...draftsFromSeatFacts(team, position, at, nonce));
      if (dirty.models.has(team.id) || (dirty.all && this.definitions.get(team.id) !== definitionStamp(team, this.home))) {
        this.definitions.set(team.id, definitionStamp(team, this.home));
        drafts.push(...draftsFromModels(team, position, this.home, at, nonce));
      }
      const trees = dirty.mail.get(team.id);
      if (trees !== undefined) {
        for (const [tree, names] of trees) {
          for (const name of names) {
            const change = mailChangeOf(name);
            if (change === null) continue;
            const made = draftOfMailChange(team, tree, change, messageKey(), at);
            if (made !== null) drafts.push(made);
          }
        }
      }
    }
    const known = new Set(this.teams.map((team) => team.id));
    for (const id of Object.keys(state.teams)) if (!known.has(id)) delete state.teams[id];

    if (dirty.requests || state.requests === null || (dirty.all && this.requestsSeen !== requestsStamp(this.home))) {
      this.requestsSeen = requestsStamp(this.home);
      const next = ownerRequests(this.home, this.entity, this.teams);
      if (state.requests !== null) drafts.push(...draftsFromRequests(state.requests, next, at));
      state.requests = next;
    }
    if (dirty.all || dirty.usage || state.usage === null) {
      const word = usageWord(this.home, this.entity);
      if (state.usage !== null && state.usage !== word) {
        drafts.push({ at, team: null, tid: null, seat: null, kind: 'seat', ref: 'usage', key: `u:${nonce}`, patch: { field: 'usage' } });
      }
      state.usage = word;
    }
    return { drafts: drafts.sort(byTime), again };
  }

  /** One pass under the journal lock. A busy lock means another follower is doing this same work:
   *  this one reads what it wrote and looks again shortly, keeping what it was told. */
  private pumpNow(): JournalLine[] {
    const dirty = this.dirty;
    this.dirty = clean();
    const out: JournalLine[] = [];
    try {
      withLock(this.paths.lock, () => {
        out.push(...this.journal.refresh());
        const state = readFeedState(this.paths);
        const before = JSON.stringify(state);
        // A new sequence starts at the current time, above anything an earlier journal issued.
        state.high = Math.max(state.high, this.journal.newest ?? 0);
        if (state.high === 0) state.high = this.now().getTime();
        const { drafts, again } = this.collect(state, dirty);
        const fresh: FeedDraft[] = [];
        const batch = new Set<string>();
        for (const one of drafts) {
          if (this.journal.keys.has(one.key) || batch.has(one.key)) continue;
          batch.add(one.key);
          fresh.push(one);
        }
        const appended = this.journal.append(fresh, state.high, this.now().getTime());
        if (appended.length > 0) state.high = appended[appended.length - 1]!.seq;
        const after = JSON.stringify(state);
        if (after !== before) writeAtomic(this.paths.state, `${after}\n`);
        this.journal.compact();
        out.push(...appended);
        if (again) {
          this.dirty.all = true;
          this.schedule();
        }
      }, { waitMs: this.lockWaitMs });
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      merge(this.dirty, dirty);
      out.push(...this.journal.refresh());
      this.schedule(RETRY_MS);
    }
    return out;
  }
}

function isClean(dirty: Dirty): boolean {
  return !dirty.all && !dirty.requests && !dirty.usage && !dirty.teams && dirty.logs.size === 0 && dirty.facts.size === 0 && dirty.models.size === 0 && dirty.mail.size === 0;
}

function merge(into: Dirty, from: Dirty): void {
  into.all ||= from.all;
  into.requests ||= from.requests;
  into.usage ||= from.usage;
  into.teams ||= from.teams;
  for (const id of from.logs) into.logs.add(id);
  for (const id of from.facts) into.facts.add(id);
  for (const id of from.models) into.models.add(id);
  for (const [team, trees] of from.mail) {
    const held = into.mail.get(team) ?? new Map<string, Set<string>>();
    for (const [tree, names] of trees) {
      const set = held.get(tree) ?? new Set<string>();
      for (const name of names) set.add(name);
      held.set(tree, set);
    }
    into.mail.set(team, held);
  }
}

function byTime(a: FeedDraft, b: FeedDraft): number {
  const left = Date.parse(a.at);
  const right = Date.parse(b.at);
  if (Number.isNaN(left) || Number.isNaN(right)) return 0;
  return left - right;
}
