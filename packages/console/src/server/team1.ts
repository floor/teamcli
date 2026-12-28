export type Seat = {
  seat: string;
  team: string;
  machine: string;
  project: string | null;
  projectOrchestrator: string | null;
  state: string;
  since: string | null;
  reason: string | null;
  role: string | null;
  model: string | null;
  lab: string | null;
  cli: string | null;
  recipe: string | null;
  waiting: number;
  /** Shown read-only in the chat composer and footer when the CLI reports them. */
  effort?: string;
  folder?: string;
  /** Display name; shown as name ?? seat. */
  name?: string;
  /** Context window usage, or null when not reported. */
  context?: SeatContext | null;
  /** True when the seat belongs to the local machine; false for configured remote teams. */
  local?: boolean;
};

export type SeatContext = { used: number; limit: number; at: string | null };

/** team1's context {used, limit, at}; null unless both numbers are sane. */
export function parseContext(value: unknown): SeatContext | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const used = raw.used, limit = raw.limit;
  if (typeof used !== "number" || typeof limit !== "number" || !Number.isFinite(used) || !Number.isFinite(limit)) return null;
  if (limit <= 0 || used < 0) return null;
  return { used, limit, at: typeof raw.at === "string" ? raw.at : null };
}

/** What the console shows for a seat: its 1.0 display name, else the seat. */
export const seatLabel = (seat: Pick<Seat, "seat" | "name">): string => seat.name || seat.seat;

export type StatusWarning = {
  source: string;
  machine: string;
  team: string | null;
  message: string;
};

export type StatusSnapshot = {
  seats: Seat[];
  warnings: StatusWarning[];
  updatedAt: string;
  localMachine?: string;
};

export type TeamGroup = {
  key: string;
  machine: string;
  team: string;
  seats: Seat[];
};

export type LogSnapshotEntry = {
  id: number | null;
  at: string | null;
  text: string;
  /** Turn outcome and timestamps, when reported by the CLI. */
  outcome?: string;
  startedAt?: string;
  endedAt?: string;
};

export type LogSnapshot = {
  entries: LogSnapshotEntry[];
  text: string;
  updatedAt?: string;
};

export type Team1Event = {
  id?: number;
  at: string;
  type: string;
  team?: string | null;
  seat?: string | null;
  entity?: string;
  data?: unknown;
  [key: string]: unknown;
};

export const DEFAULT_REMOTE_TEAMS: readonly string[] = [];

const MAX_LOG_TEXT = 200_000;

const families: Record<string, string> = {
  claude: "anthropic", gpt: "openai", gemini: "google", grok: "xai",
  deepseek: "deepseek", kimi: "moonshot", glm: "zhipu",
  mistral: "mistral", devstral: "mistral", codestral: "mistral",
};

export function labFromModel(model: string | null): string | null {
  if (!model) return null;
  if (model.toLowerCase() === "k3-256k") return "moonshot";
  const matches = model.toLowerCase().matchAll(/\b(claude|gpt|gemini|grok|deepseek|kimi|glm|mistral|devstral|codestral)(?=$|[^a-z])/g);
  const labs = new Set(Array.from(matches, match => families[match[1]!]));
  return labs.size === 1 ? [...labs][0] ?? null : null;
}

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

export const teamKey = (machine: string, team: string): string => machine + ":" + team;

export const seatKey = (seat: Pick<Seat, "machine" | "team" | "seat">): string =>
  seat.machine + ":" + seat.seat + "@" + seat.team;

export function groupTeams(seats: readonly Seat[], localMachine = "local"): TeamGroup[] {
  const map = new Map<string, TeamGroup>();
  for (const seat of seats) {
    const key = teamKey(seat.machine, seat.team);
    let group = map.get(key);
    if (!group) {
      group = { key, machine: seat.machine, team: seat.team, seats: [] };
      map.set(key, group);
    }
    group.seats.push(seat);
  }
  return [...map.values()]
    .map(group => ({
      ...group,
      seats: [...group.seats].sort((a, b) => a.seat.localeCompare(b.seat)),
    }))
    .sort((a, b) => {
      if (a.machine !== b.machine) {
        const aLocal = a.machine === localMachine || a.seats.some(s => s.local === true);
        const bLocal = b.machine === localMachine || b.seats.some(s => s.local === true);
        if (aLocal !== bLocal) return aLocal ? -1 : 1;
        return a.machine.localeCompare(b.machine);
      }
      return a.team.localeCompare(b.team);
    });
}

export function parseStatus(stdout: string, defaultMachine = "local"): Seat[] {
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("team1 status did not return an array");
  return rows.filter(
    (row: unknown): row is Record<string, unknown> =>
      record(row) &&
      typeof row.seat === "string" &&
      typeof row.team === "string" &&
      typeof row.state === "string",
  ).map(row => {
    const model = nonEmptyString(row.model);
    const modelLab = nonEmptyString(row.modelLab);
    const project = nonEmptyString(row.project);
    const projectOrchestrator = nonEmptyString(row.projectOrchestrator);
    return {
      seat: row.seat as string,
      team: row.team as string,
      machine: nonEmptyString(row.machine) ?? defaultMachine,
      project,
      projectOrchestrator,
      state: row.state as string,
      since: iso(row.since),
      reason: nonEmptyString(row.reason),
      role: nonEmptyString(row.role),
      model,
      lab: row.modelLab === null ? null : modelLab ?? labFromModel(model),
      cli: nonEmptyString(row.cli),
      recipe: nonEmptyString(row.recipe),
      waiting: typeof row.waiting === "number" && Number.isFinite(row.waiting)
        ? Math.max(0, Math.trunc(row.waiting)) : 0,
      ...(nonEmptyString(row.effort) ? { effort: nonEmptyString(row.effort)! } : {}),
      ...(nonEmptyString(row.folder) ? { folder: nonEmptyString(row.folder)! } : {}),
      ...(nonEmptyString(row.name) ? { name: nonEmptyString(row.name)! } : {}),
      ...("context" in row ? { context: parseContext(row.context) } : {}),
    };
  });
}

function extractLogArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (record(parsed)) {
    for (const key of ["entries", "turns", "logs", "items", "lines"]) {
      if (Array.isArray(parsed[key])) return parsed[key] as unknown[];
    }
  }
  return null;
}

export function parseLogSnapshot(stdout: string): LogSnapshot {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed === "string") {
    const text = parsed.slice(-MAX_LOG_TEXT);
    return { entries: text ? [{ id: null, at: null, text }] : [], text };
  }
  const rows = extractLogArray(parsed);
  if (!rows && record(parsed) && typeof parsed.text === "string") {
    const text = parsed.text.slice(-MAX_LOG_TEXT);
    return { entries: text ? [{ id: null, at: null, text }] : [], text };
  }
  if (!rows) throw new Error("team1 log did not return a valid snapshot");

  if (rows.length > 0 && rows.every(row => typeof row === "string")) {
    const lines = (rows as string[]).filter(line => line.length > 0);
    const entries: LogSnapshotEntry[] = lines.map(text => ({ id: null, at: null, text }));
    const text = lines.join("\n").slice(-MAX_LOG_TEXT);
    return { entries, text };
  }

  type IndexedEntry = LogSnapshotEntry & { index: number };
  const indexed: IndexedEntry[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (typeof row === "string") {
      if (row.length > 0) indexed.push({ id: null, at: null, text: row, index: i });
      continue;
    }
    if (!record(row)) continue;
    if (typeof row.text !== "string" || row.text.length === 0) continue;
    const id = typeof row.id === "number" && Number.isFinite(row.id) ? row.id : null;
    const at = iso(row.began) ?? iso(row.started) ?? iso(row.ended) ?? iso(row.at);
    const outcome = nonEmptyString(row.outcome);
    const startedAt = iso(row.started);
    const endedAt = iso(row.ended);
    indexed.push({
      id, at, text: row.text, index: i,
      ...(outcome ? { outcome } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
    });
  }

  indexed.sort((a, b) => {
    if (a.id !== null && b.id !== null) return a.id - b.id;
    const ta = a.at ? Date.parse(a.at) : NaN;
    const tb = b.at ? Date.parse(b.at) : NaN;
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
    return a.index - b.index;
  });

  const entries: LogSnapshotEntry[] = indexed.map(({ index: _index, ...entry }) => entry);
  const text = entries.map(entry => entry.text).join("\n\n").slice(-MAX_LOG_TEXT);
  return { entries, text };
}

export function parseEventLine(line: string): Team1Event | null {
  try {
    const row: unknown = JSON.parse(line);
    if (!record(row) || (row.id !== undefined && (typeof row.id !== "number" || !Number.isFinite(row.id))) ||
        typeof row.at !== "string" || !iso(row.at) ||
        typeof row.type !== "string" || row.type.length === 0) return null;
    return row as Team1Event;
  } catch { return null; }
}

/** Event IDs define order; records without IDs fall back to their timestamps. */
export function newestFirst(events: Team1Event[]): Team1Event[] {
  return [...events].sort((a, b) => {
    if (typeof a.id === "number" && Number.isFinite(a.id) &&
        typeof b.id === "number" && Number.isFinite(b.id)) return b.id - a.id;
    return (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0);
  });
}

export function parseUsage(stdout: string): unknown[] {
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("team1 usage did not return an array");
  return rows;
}

function validateName(value: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value))
    throw new Error("Invalid team or seat");
  return value;
}

function address(team: string, seat: string): string {
  return validateName(seat) + "@" + validateName(team);
}

export function parseRemoteTeams(envValue: string | undefined): string[] {
  if (envValue === undefined) return [...DEFAULT_REMOTE_TEAMS];
  const seen = new Set<string>();
  const teams: string[] = [];
  for (const part of envValue.split(",")) {
    const raw = part.trim().replace(/^@/, "");
    if (!raw) continue;
    validateName(raw);
    if (!seen.has(raw)) {
      seen.add(raw);
      teams.push(raw);
    }
  }
  return teams;
}

export type NonOverlappingRun<T> =
  | { skipped: false; value: T }
  | { skipped: true };

export function createNonOverlapping<T>(task: () => Promise<T>): {
  run: () => Promise<NonOverlappingRun<T>>;
  isRunning: () => boolean;
} {
  let running = false;
  return {
    isRunning: () => running,
    async run(): Promise<NonOverlappingRun<T>> {
      if (running) return { skipped: true };
      running = true;
      try {
        return { skipped: false, value: await task() };
      } finally {
        running = false;
      }
    },
  };
}

export type SendCommand = { argv: string[]; stdin: string };
/**
 * Task sends pass `--task`; every send keeps `--owner-inbox`.
 * Attachments pass `--attach <file>` once per staged absolute path with `--json`.
 */
export function sendArgv(
  team: string,
  seat: string,
  text: string,
  options: { task?: boolean; attach?: readonly string[] } = {},
): SendCommand {
  if (typeof text !== "string" || !text.trim()) throw new Error("Message is empty");
  if (text.includes("\0")) throw new Error("Message contains a null character");
  const flags = options.task === true ? ["--task", "--owner-inbox"] : ["--owner-inbox"];
  const attach = options.attach ?? [];
  if (attach.length > 10) throw new Error("At most 10 files a message");
  for (const path of attach) {
    if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) throw new Error("Bad attachment path");
  }
  const files = attach.flatMap(path => ["--attach", path]);
  const json = attach.length ? ["--json"] : [];
  return { argv: ["send", address(team, seat), ...flags, ...files, ...json, "--file", "-"], stdin: text };
}

// Model selection: list choices (`model <seat>@<team> --list --json`) and apply from next turn.
export const modelListArgv = (team: string, seat: string): string[] => ["model", address(team, seat), "--list", "--json"];

const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
export function modelSetArgv(team: string, seat: string, model: string, effort?: string | null): string[] {
  if (typeof model !== "string" || !MODEL_VALUE.test(model)) throw new Error("Unknown model");
  if (effort != null && (typeof effort !== "string" || !MODEL_VALUE.test(effort))) throw new Error("Unknown effort");
  return ["model", address(team, seat), model, ...(effort ? ["--effort", effort] : [])];
}

export type ModelChoice = {
  recipe: string | null;
  model: string;
  modelLab: string | null;
  cli: string | null;
  efforts: string[];
  current: boolean;
  proved: boolean;
  supported: boolean;
  apply: string | null;
  reason: string | null;
};
export type ModelList = {
  current: { recipe: string | null; model: string | null; modelLab: string | null; effort: string | null } | null;
  choices: ModelChoice[];
  effortLocked: boolean;
  activeTurn: boolean;
};

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/** The list as the menu needs it (history and restarts are left server side). */
export function parseModelList(stdout: string): ModelList {
  const raw: unknown = JSON.parse(stdout);
  if (!record(raw)) throw new Error("team1 model --list did not return an object");
  const current = record(raw.current)
    ? { recipe: str(raw.current.recipe), model: str(raw.current.model), modelLab: str(raw.current.modelLab), effort: str(raw.current.effort) }
    : null;
  const choices = (Array.isArray(raw.choices) ? raw.choices : []).flatMap((item): ModelChoice[] => {
    if (!record(item) || !str(item.model)) return [];
    return [{
      recipe: str(item.recipe),
      model: item.model as string,
      modelLab: str(item.modelLab),
      cli: str(item.cli),
      efforts: Array.isArray(item.efforts) ? item.efforts.filter((e): e is string => typeof e === "string" && !!e) : [],
      current: item.current === true,
      proved: item.proved === true,
      supported: item.supported !== false,
      apply: str(item.apply),
      reason: str(item.reason),
    }];
  });
  return { current, choices, effortLocked: raw.effortLocked === true, activeTurn: raw.activeTurn === true };
}

export const statusArgv = (): string[] => ["status", "--all", "--json"];
export const remoteStatusArgv = (team: string): string[] => ["status", "@" + validateName(team), "--json"];
export const logArgv = (team: string, seat: string): string[] => ["log", address(team, seat), "-f"];
export const logSnapshotArgv = (team: string, seat: string): string[] => ["log", address(team, seat), "--json"];
/** Live turn stream in NDJSON format (`log <seat>@<team> -f --json`). */
export const liveLogArgv = (team: string, seat: string): string[] => ["log", address(team, seat), "-f", "--json"];
export const eventsArgv = (): string[] => ["events", "-f", "--json"];
/**
 * Event stream per source, resuming after the last event id (`events [@<team>] -f --json [--after N]`).
 */
export const liveEventsArgv = (afterId: number | null, team?: string): string[] => {
  const argv = team ? ["events", "@" + validateName(team), "-f", "--json"] : ["events", "-f", "--json"];
  if (typeof afterId === "number" && Number.isInteger(afterId) && afterId > 0) {
    argv.push("--after", String(afterId));
  }
  return argv;
};
export const alarmEventsArgv = (afterId?: number | null): string[] => {
  const argv = ["events", "-f", "--type", "alarm", "--json"];
  if (typeof afterId === "number" && Number.isInteger(afterId) && afterId > 0) {
    argv.push("--after", String(afterId));
  }
  return argv;
};
export const usageArgv = (): string[] => ["usage", "--json"];
