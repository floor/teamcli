import { groupTeams, teamKey, type Seat } from "./team1";
import type { OwnerInboxItem } from "./attention";

export const MAX_INBOX_CONCURRENCY = 4;
export const OWNER_INBOX_MAX_AGE_MS = 60_000;
export const INBOX_WINDOW_LABEL = "recent messages (latest 50 per address)";

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type InboxMessageState =
  | "needs_action"
  | "unread_notice"
  | "answered"
  | "handled";

export type InboxMessage = {
  id: string | number | null;
  team: string | null;
  seat: string | null;
  from: string | null;
  to: string | null;
  at: string | null;
  text: string;
  turn: number | null;
  kind: string | null;
  task: boolean;
  replyTo: string | null;
  done: boolean;
  answered: boolean;
  state: InboxMessageState;
};

export function inboxTitle(message: Pick<InboxMessage, "kind" | "from" | "to">): string {
  const { kind, from, to } = message;
  const notice = kind === "notice" && from?.startsWith("team@");
  if (notice && from === to) return "TeamCLI";
  const sender = notice ? "TeamCLI" : kind === "owner" ? "Owner" : from ?? "unknown";
  const recipient = to?.startsWith("team@") ? "Owner" : to ?? "unknown";
  return sender + " → " + recipient;
}

export type InboxGroups = {
  needsAction: InboxMessage[];
  unreadNotice: InboxMessage[];
  answered: InboxMessage[];
  handled: InboxMessage[];
};

export type SeatInbox = {
  seat: string;
  address: string;
  groups: InboxGroups;
};

export type TeamInbox = {
  key: string;
  machine: string;
  team: string;
  ownerAddress: string;
  owner: InboxGroups;
  seats: SeatInbox[];
};

export type InboxWarning = {
  machine: string;
  team: string;
  address: string;
  code: number | null;
  stderr: string | null;
  message: string;
};

export type InboxSnapshot = {
  teams: TeamInbox[];
  warnings: InboxWarning[];
  windowLabel: string;
  updatedAt: string;
};

export type InboxCommandRunner = (argv: string[]) => Promise<string>;

export type InboxRefreshResult =
  | { skipped: false; snapshot: InboxSnapshot }
  | { skipped: true; snapshot: InboxSnapshot | null };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function iso(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseId(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return nonEmptyString(value);
}

function parseFlag(value: unknown): boolean {
  return value === true || value === 1;
}

function validateName(value: string): string {
  if (typeof value !== "string" || !NAME_RE.test(value)) {
    throw new Error("Invalid team or seat");
  }
  return value;
}

export function ownerInboxAddress(team: string): string {
  return "team@" + validateName(team);
}

export function seatInboxAddress(team: string, seat: string): string {
  return validateName(seat) + "@" + validateName(team);
}

/**
 * Only explicit <seat>@<team> addresses are permitted (never @<team> shorthand).
 */
export function validateInboxAddress(address: string): string {
  if (typeof address !== "string") throw new Error("Invalid inbox address");
  const parts = address.split("@");
  if (parts.length !== 2) throw new Error("Invalid inbox address");
  return validateName(parts[0]!) + "@" + validateName(parts[1]!);
}

/**
 * HARD RULE: Every inbox call MUST pass --peek --all --json so messages are never marked read.
 */
export function inboxArgv(address: string): string[] {
  return ["inbox", validateInboxAddress(address), "--peek", "--all", "--json"];
}

export function classifyInboxMessage(
  msg: Pick<InboxMessage, "task" | "done" | "answered">,
): InboxMessageState {
  if (!msg.done) {
    return msg.task ? "needs_action" : "unread_notice";
  }
  if (msg.task && msg.answered) {
    return "answered";
  }
  return "handled";
}

export function isWaitingMessage(msg: Pick<InboxMessage, "done">): boolean {
  return !msg.done;
}

function extractInboxArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (record(parsed)) {
    for (const key of ["messages", "items", "entries", "inbox", "rows"]) {
      if (Array.isArray(parsed[key])) return parsed[key] as unknown[];
    }
  }
  return null;
}

export function parseInbox(stdout: string, defaultTo: string | null = null): InboxMessage[] {
  const parsed: unknown = JSON.parse(stdout);
  const rows = extractInboxArray(parsed);
  if (!rows) throw new Error("team1 inbox did not return a message list");

  const messages: InboxMessage[] = [];
  for (const row of rows) {
    if (!record(row)) continue;
    const id = parseId(row.id);
    const team = nonEmptyString(row.team);
    const seat = nonEmptyString(row.seat);
    const from = nonEmptyString(row.sender ?? row.from);
    const to =
      nonEmptyString(row.to) ??
      (seat && team ? seat + "@" + team : seat ?? defaultTo);
    const at = iso(row.at);
    const text = typeof row.text === "string" ? row.text : "";
    const turn = typeof row.turn === "number" && Number.isFinite(row.turn) ? row.turn : null;
    const kind = nonEmptyString(row.kind);
    const task = parseFlag(row.task) || kind?.toLowerCase() === "task";
    const replyTo = nonEmptyString(row.replyTo);
    const done = parseFlag(row.done);
    const answered = parseFlag(row.answered);
    const state = classifyInboxMessage({ task, done, answered });

    messages.push({
      id,
      team,
      seat,
      from,
      to,
      at,
      text,
      turn,
      kind,
      task,
      replyTo,
      done,
      answered,
      state,
    });
  }
  return messages;
}

export function messageDedupeKey(
  message: Pick<InboxMessage, "id" | "from" | "to" | "at">,
): string {
  if (message.id !== null && message.id !== undefined) {
    return "id:" + String(message.id);
  }
  return "fta:" + [message.from ?? "", message.to ?? "", message.at ?? ""].join("\0");
}

function sortMessagesNewestFirst(messages: readonly InboxMessage[]): InboxMessage[] {
  return [...messages].sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : NaN;
    const tb = b.at ? Date.parse(b.at) : NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
    if (typeof a.id === "number" && typeof b.id === "number" && a.id !== b.id) return b.id - a.id;
    return String(b.id ?? "").localeCompare(String(a.id ?? ""));
  });
}

export function emptyInboxGroups(): InboxGroups {
  return { needsAction: [], unreadNotice: [], answered: [], handled: [] };
}

export function splitInbox(messages: readonly InboxMessage[]): InboxGroups {
  const seen = new Set<string>();
  const unique: InboxMessage[] = [];
  for (const msg of messages) {
    const key = messageDedupeKey(msg);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(msg);
  }

  const ordered = sortMessagesNewestFirst(unique);
  const groups = emptyInboxGroups();
  for (const msg of ordered) {
    if (msg.state === "needs_action") groups.needsAction.push(msg);
    else if (msg.state === "unread_notice") groups.unreadNotice.push(msg);
    else if (msg.state === "answered") groups.answered.push(msg);
    else groups.handled.push(msg);
  }
  return groups;
}

export function formatInboxError(reason: unknown): {
  code: number | null;
  stderr: string | null;
  message: string;
} {
  if (reason instanceof Error) {
    const extra = reason as Error & { code?: unknown; stderr?: unknown };
    const code = typeof extra.code === "number" && Number.isFinite(extra.code) ? extra.code : null;
    const stderr = nonEmptyString(extra.stderr);
    const detail = stderr ?? reason.message;
    const message =
      code !== null && !detail.includes("exit " + code) && !detail.includes("code " + code)
        ? "exit " + code + ": " + detail
        : detail;
    return { code, stderr, message };
  }
  if (record(reason)) {
    const code = typeof reason.code === "number" && Number.isFinite(reason.code) ? reason.code : null;
    const stderr = nonEmptyString(reason.stderr);
    const fallback = nonEmptyString(reason.message) ?? "team1 inbox failed";
    const detail = stderr ?? fallback;
    const message = code !== null ? "exit " + code + ": " + detail : detail;
    return { code, stderr, message };
  }
  return { code: null, stderr: null, message: String(reason) };
}

export async function runBoundedPool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const concurrency = Math.max(1, Math.trunc(limit));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        const value = await worker(items[index]!, index);
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function fetchCombinedInbox(
  run: InboxCommandRunner,
  seats: readonly Seat[],
  options?: { concurrency?: number; now?: () => Date },
): Promise<InboxSnapshot> {
  const groups = groupTeams(seats);
  const concurrency = options?.concurrency ?? MAX_INBOX_CONCURRENCY;
  const now = options?.now ?? (() => new Date());

  type Job = {
    teamKey: string;
    machine: string;
    team: string;
    kind: "owner" | "seat";
    seatName: string | null;
    address: string;
    argv: string[];
  };

  const jobs: Job[] = [];
  for (const group of groups) {
    const ownerAddr = ownerInboxAddress(group.team);
    jobs.push({
      teamKey: group.key,
      machine: group.machine,
      team: group.team,
      kind: "owner",
      seatName: null,
      address: ownerAddr,
      argv: inboxArgv(ownerAddr),
    });
    for (const seat of group.seats) {
      if (seat.seat === "team") continue;
      const seatAddr = seatInboxAddress(group.team, seat.seat);
      jobs.push({
        teamKey: group.key,
        machine: group.machine,
        team: group.team,
        kind: "seat",
        seatName: seat.seat,
        address: seatAddr,
        argv: inboxArgv(seatAddr),
      });
    }
  }

  const settled = await runBoundedPool(jobs, concurrency, async job => {
    const stdout = await run(job.argv);
    return parseInbox(stdout, job.address);
  });

  const ownerByTeam = new Map<string, InboxGroups>();
  const seatsByTeam = new Map<string, SeatInbox[]>();
  const warnings: InboxWarning[] = [];

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    const result = settled[i]!;
    if (result.status === "fulfilled") {
      const split = splitInbox(result.value);
      if (job.kind === "owner") {
        ownerByTeam.set(job.teamKey, split);
      } else {
        let list = seatsByTeam.get(job.teamKey);
        if (!list) {
          list = [];
          seatsByTeam.set(job.teamKey, list);
        }
        list.push({ seat: job.seatName!, address: job.address, groups: split });
      }
    } else {
      const formatted = formatInboxError(result.reason);
      warnings.push({
        machine: job.machine,
        team: job.team,
        address: job.address,
        code: formatted.code,
        stderr: formatted.stderr,
        message: formatted.message,
      });
    }
  }

  const teams: TeamInbox[] = groups.map(group => ({
    key: group.key,
    machine: group.machine,
    team: group.team,
    ownerAddress: ownerInboxAddress(group.team),
    owner: ownerByTeam.get(group.key) ?? emptyInboxGroups(),
    seats: (seatsByTeam.get(group.key) ?? []).sort((a, b) => a.seat.localeCompare(b.seat)),
  }));

  return {
    teams,
    warnings,
    windowLabel: INBOX_WINDOW_LABEL,
    updatedAt: now().toISOString(),
  };
}

export async function fetchOwnerInboxOnly(
  run: InboxCommandRunner,
  seats: readonly Seat[],
  options?: { concurrency?: number },
): Promise<{ ownerInbox: OwnerInboxItem[]; warnings: InboxWarning[] }> {
  const groups = groupTeams(seats);
  const concurrency = options?.concurrency ?? MAX_INBOX_CONCURRENCY;

  const jobs = groups.map(group => {
    const address = ownerInboxAddress(group.team);
    return {
      machine: group.machine,
      team: group.team,
      address,
      argv: inboxArgv(address),
    };
  });

  const settled = await runBoundedPool(jobs, concurrency, async job => {
    const stdout = await run(job.argv);
    return splitInbox(parseInbox(stdout, job.address));
  });

  const ownerInbox: OwnerInboxItem[] = [];
  const warnings: InboxWarning[] = [];

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    const result = settled[i]!;
    if (result.status === "fulfilled") {
      const item = ownerItemFromGroups(job.machine, job.team, result.value);
      if (item) ownerInbox.push(item);
    } else {
      const formatted = formatInboxError(result.reason);
      warnings.push({
        machine: job.machine,
        team: job.team,
        address: job.address,
        code: formatted.code,
        stderr: formatted.stderr,
        message: formatted.message,
      });
    }
  }

  return { ownerInbox, warnings };
}

function ownerItemFromGroups(
  machine: string,
  team: string,
  groups: InboxGroups,
): OwnerInboxItem | null {
  const needsAction = groups.needsAction.length;
  const unreadNotice = groups.unreadNotice.length;
  const count = needsAction + unreadNotice;
  if (count === 0) return null;

  let oldest: string | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const msg of [...groups.needsAction, ...groups.unreadNotice]) {
    if (!msg.at) continue;
    const ms = Date.parse(msg.at);
    if (!Number.isNaN(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldest = msg.at;
    }
  }

  return {
    machine,
    team,
    count,
    needsAction,
    unreadNotice,
    since: oldest,
  };
}

export function ownerInboxFromSnapshot(snapshot: InboxSnapshot): OwnerInboxItem[] {
  const items: OwnerInboxItem[] = [];
  for (const teamInbox of snapshot.teams) {
    const item = ownerItemFromGroups(teamInbox.machine, teamInbox.team, teamInbox.owner);
    if (item) items.push(item);
  }
  return items;
}

type OwnerInboxResult = { ownerInbox: OwnerInboxItem[]; warnings: InboxWarning[] };

export class InboxRefresher {
  private inFlight: Promise<InboxSnapshot> | null = null;
  private ownerInFlight: Promise<OwnerInboxResult> | null = null;
  private latest: InboxSnapshot | null = null;
  private ownerLatest: OwnerInboxResult | null = null;
  private ownerFetchedMs: number | null = null;
  private ownerFetchedTeamCount = 0;

  constructor(
    private readonly run: InboxCommandRunner,
    private readonly concurrency = MAX_INBOX_CONCURRENCY,
    private readonly now: () => Date = () => new Date(),
  ) {}

  isRunning(): boolean {
    return this.inFlight !== null || this.ownerInFlight !== null;
  }

  getLatest(): InboxSnapshot | null {
    return this.latest;
  }

  async refresh(seats: readonly Seat[]): Promise<InboxRefreshResult> {
    if (this.inFlight) {
      return { skipped: true, snapshot: this.latest };
    }
    // Reserve the full refresh before waiting so competing requests share it.
    const options = {
      concurrency: this.concurrency,
      now: this.now,
    };
    const fetchAll = () => fetchCombinedInbox(this.run, seats, options);
    const promise = this.ownerInFlight ? this.ownerInFlight.then(fetchAll) : fetchAll();
    this.inFlight = promise;
    try {
      const snapshot = await promise;
      this.latest = snapshot;
      this.ownerLatest = {
        ownerInbox: ownerInboxFromSnapshot(snapshot),
        warnings: snapshot.warnings.filter(w => w.address.startsWith("team@")),
      };
      this.ownerFetchedMs = this.now().getTime();
      this.ownerFetchedTeamCount = snapshot.teams.length;
      return { skipped: false, snapshot };
    } finally {
      this.inFlight = null;
    }
  }

  async getInbox(seats: readonly Seat[]): Promise<InboxSnapshot> {
    if (this.inFlight) {
      return this.latest ?? await this.inFlight;
    }
    const result = await this.refresh(seats);
    return result.snapshot!;
  }

  async getOwnerInbox(
    seats: readonly Seat[],
    maxAgeMs = OWNER_INBOX_MAX_AGE_MS,
  ): Promise<OwnerInboxResult> {
    const nowMs = this.now().getTime();
    const fresh =
      this.ownerLatest !== null &&
      this.ownerFetchedMs !== null &&
      nowMs - this.ownerFetchedMs < maxAgeMs &&
      (this.ownerFetchedTeamCount > 0 || seats.length === 0);
    if (fresh) {
      return this.ownerLatest!;
    }
    if (this.inFlight) {
      if (this.ownerLatest) return this.ownerLatest;
      const snapshot = await this.inFlight;
      return {
        ownerInbox: ownerInboxFromSnapshot(snapshot),
        warnings: snapshot.warnings.filter(w => w.address.startsWith("team@")),
      };
    }
    if (this.ownerInFlight) {
      return this.ownerLatest ?? await this.ownerInFlight;
    }
    const promise = fetchOwnerInboxOnly(this.run, seats, { concurrency: this.concurrency });
    this.ownerInFlight = promise;
    try {
      const result = await promise;
      this.ownerLatest = result;
      this.ownerFetchedMs = this.now().getTime();
      this.ownerFetchedTeamCount = groupTeams(seats).length;
      return result;
    } finally {
      this.ownerInFlight = null;
    }
  }
}
