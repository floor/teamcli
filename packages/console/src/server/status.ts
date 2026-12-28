import {
  DEFAULT_REMOTE_TEAMS,
  logSnapshotArgv,
  parseLogSnapshot,
  parseStatus,
  remoteStatusArgv,
  seatKey,
  sendArgv,
  statusArgv,
  type LogSnapshot,
  type Seat,
  type StatusSnapshot,
  type StatusWarning,
} from "./team1";
import { parseSendJson } from "./attachments";

export type CommandRunner = (argv: string[]) => Promise<string>;
export type SendCommandRunner = (argv: string[], stdin: string) => Promise<string>;

export async function sendSeatMessage(
  run: SendCommandRunner,
  team: string,
  seat: string,
  text: string,
  options: { task?: boolean; attach?: readonly string[] } = {},
): Promise<{ message: string; attachments?: { name: string; size: number; sha256: string }[] }> {
  const send = sendArgv(team, seat, text, options);
  const stdout = await run(send.argv, send.stdin);
  if (!options.attach?.length) return { message: stdout.trim() };
  // The client gets names, sizes and hashes only; the stored paths stay on the server.
  const parsed = parseSendJson(stdout);
  return {
    message: parsed.message,
    attachments: parsed.attachments.map(a => ({ name: a.name, size: a.size, sha256: a.sha256 })),
  };
}

export type RefreshResult =
  | { skipped: false; snapshot: StatusSnapshot }
  | { skipped: true; snapshot: StatusSnapshot | null };

export async function fetchCombinedStatus(
  run: CommandRunner,
  remoteTeams: readonly string[] = DEFAULT_REMOTE_TEAMS,
  now: () => Date = () => new Date(),
): Promise<StatusSnapshot> {
  const sources: Array<{
    source: string;
    machine: string;
    local: boolean;
    team: string | null;
    argv: string[];
  }> = [
    { source: "local", machine: "local", local: true, team: null, argv: statusArgv() },
    ...remoteTeams.map(team => ({
      source: "@" + team,
      machine: "remote",
      local: false,
      team,
      argv: remoteStatusArgv(team),
    })),
  ];

  const settled = await Promise.allSettled(
    sources.map(async src => {
      const stdout = await run(src.argv);
      return parseStatus(stdout, src.machine).map(seat => ({ ...seat, local: src.local }));
    }),
  );

  const seats: Seat[] = [];
  const seen = new Set<string>();
  const warnings: StatusWarning[] = [];
  let localMachine = "local";

  for (let i = 0; i < sources.length; i++) {
    const src = sources[i]!;
    const result = settled[i]!;
    if (result.status === "fulfilled") {
      if (src.local && result.value.length > 0) {
        localMachine = result.value[0]!.machine;
      }
      for (const seat of result.value) {
        const key = seatKey(seat);
        if (!seen.has(key)) {
          seen.add(key);
          seats.push(seat);
        }
      }
    } else {
      const reason = result.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      warnings.push({
        source: src.source,
        machine: src.machine,
        team: src.team,
        message,
      });
    }
  }

  return {
    seats,
    warnings,
    updatedAt: now().toISOString(),
    localMachine,
  };
}

export class StatusRefresher {
  private inFlight: Promise<StatusSnapshot> | null = null;
  private latest: StatusSnapshot | null = null;

  constructor(
    private readonly run: CommandRunner,
    private readonly remoteTeams: readonly string[] = DEFAULT_REMOTE_TEAMS,
    private readonly now: () => Date = () => new Date(),
  ) {}

  isRunning(): boolean {
    return this.inFlight !== null;
  }

  getLatest(): StatusSnapshot | null {
    return this.latest;
  }

  async refresh(): Promise<RefreshResult> {
    if (this.inFlight) {
      return { skipped: true, snapshot: this.latest };
    }
    const promise = fetchCombinedStatus(this.run, this.remoteTeams, this.now);
    this.inFlight = promise;
    try {
      const snapshot = await promise;
      this.latest = snapshot;
      return { skipped: false, snapshot };
    } finally {
      this.inFlight = null;
    }
  }

  async getStatus(): Promise<StatusSnapshot> {
    if (this.inFlight) {
      return this.latest ?? await this.inFlight;
    }
    const result = await this.refresh();
    return result.snapshot!;
  }
}

export class LogSnapshotStore {
  private readonly inFlight = new Map<string, Promise<LogSnapshot>>();
  private readonly latest = new Map<string, LogSnapshot>();

  constructor(
    private readonly run: CommandRunner,
    private readonly now: () => Date = () => new Date(),
  ) {}

  isRunning(team: string, seat: string): boolean {
    return this.inFlight.has(seat + "@" + team);
  }

  /**
   * fresh: the caller needs a read that starts after now (a turn just ended), so neither the
   * cached snapshot nor a read already in flight (which may predate the end) is good enough.
   */
  async getSnapshot(team: string, seat: string, options: { fresh?: boolean } = {}): Promise<LogSnapshot> {
    const argv = logSnapshotArgv(team, seat);
    const key = seat + "@" + team;
    let running = this.inFlight.get(key);
    if (running && options.fresh) {
      const older = running;
      await older.catch(() => undefined);
      running = this.inFlight.get(key);
      // A read started while we waited began after our request: share it.
      if (running && running !== older) return await running;
      running = undefined;
    }
    if (running) {
      return this.latest.get(key) ?? await running;
    }
    const promise = (async () => {
      const stdout = await this.run(argv);
      const parsed = parseLogSnapshot(stdout);
      const snapshot: LogSnapshot = { ...parsed, updatedAt: this.now().toISOString() };
      if (this.latest.size >= 100 && !this.latest.has(key)) {
        const firstKey = this.latest.keys().next().value;
        if (firstKey !== undefined) this.latest.delete(firstKey);
      }
      this.latest.set(key, snapshot);
      return snapshot;
    })();
    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }
}
