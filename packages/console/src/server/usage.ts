export const EVEN_PACE = 1;

export const USAGE_VIEW_TITLE = "Usage on this machine";

export const USAGE_SORT_REASON =
  "Sorted with limited accounts first, then by highest window pace (above 1.00x even pace at the top); accounts without windows appear below.";

export type PaceLevel = "over" | "normal" | "unknown";

export type UsageWindow = {
  window: string;
  used: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
  pace: number | null;
  paceLevel: PaceLevel;
  fullAt: string | null;
  at: string | null;
};

export type UsageTokenDay = {
  day: string;
  tokens: number | null;
};

export type UsageWall = {
  until: string | null;
  reason: string;
};

export type UsageAccount = {
  account: string;
  labs: string[];
  windows: UsageWindow[];
  wall: UsageWall | null;
  tokens: UsageTokenDay[];
  maxPace: number | null;
  overPace: boolean;
};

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

function timestampOrRaw(value: unknown): string | null {
  const parsed = iso(value);
  if (parsed !== null) return parsed;
  return nonEmptyString(value);
}

function nonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

export function paceLevel(
  window: Pick<UsageWindow, "pace">,
  evenPace: number = EVEN_PACE,
): PaceLevel {
  if (window.pace === null || !Number.isFinite(window.pace) || window.pace < 0) {
    return "unknown";
  }
  return window.pace > evenPace ? "over" : "normal";
}

export function formatPaceLabel(pace: number | null): string {
  if (pace === null || !Number.isFinite(pace) || pace < 0) {
    return "pace not yet known";
  }
  return pace.toFixed(2) + "x even";
}

export function formatWallLabel(
  wall: UsageWall,
  formatTime: (isoTime: string) => string = value => value,
): string {
  const suffix = wall.until ? "until " + formatTime(wall.until) : "until further notice";
  return "limited: " + wall.reason + ", " + suffix;
}

function parseWall(value: unknown): UsageWall | null {
  if (value === null || value === undefined || value === false) return null;
  if (record(value)) {
    const until = iso(value.until);
    const reason =
      nonEmptyString(value.reason) ??
      nonEmptyString(value.message) ??
      "limit active";
    return { until, reason };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const until = iso(trimmed);
    return until
      ? { until, reason: "limit active" }
      : { until: null, reason: trimmed };
  }
  if (typeof value === "number") {
    const until = iso(value);
    return until ? { until, reason: "limit active" } : null;
  }
  if (value === true) {
    return { until: null, reason: "limit active" };
  }
  return null;
}

function parseWindow(raw: unknown): UsageWindow | null {
  if (!record(raw)) return null;
  const name = nonEmptyString(raw.window) ?? "Window";
  const used = nonNegativeNumber(raw.used);
  const usedPercent = used !== null ? Math.round(used * 100) : null;
  const pace = nonNegativeNumber(raw.pace);
  const level = paceLevel({ pace });
  return {
    window: name,
    used,
    usedPercent,
    resetsAt: timestampOrRaw(raw.resetsAt),
    pace,
    paceLevel: level,
    fullAt: timestampOrRaw(raw.fullAt),
    at: timestampOrRaw(raw.at),
  };
}

function parseTokenDay(raw: unknown): UsageTokenDay | null {
  if (!record(raw)) return null;
  const day = nonEmptyString(raw.day);
  if (!day) return null;
  const tokens = nonNegativeNumber(raw.tokens);
  return { day, tokens: tokens !== null ? Math.trunc(tokens) : null };
}

export function sortUsageAccounts(accounts: readonly UsageAccount[]): UsageAccount[] {
  return [...accounts].sort((a, b) => {
    const aWalled = a.wall !== null;
    const bWalled = b.wall !== null;
    if (aWalled !== bWalled) return aWalled ? -1 : 1;

    const aHasPace = a.maxPace !== null;
    const bHasPace = b.maxPace !== null;
    if (aHasPace && bHasPace && a.maxPace !== b.maxPace) {
      return b.maxPace! - a.maxPace!;
    }
    if (aHasPace !== bHasPace) return aHasPace ? -1 : 1;

    const aHasWindows = a.windows.length > 0;
    const bHasWindows = b.windows.length > 0;
    if (aHasWindows !== bHasWindows) return aHasWindows ? -1 : 1;

    return a.account.localeCompare(b.account);
  });
}

export function parseUsageAccounts(stdout: string): UsageAccount[] {
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("team1 usage did not return an array");

  const accounts: UsageAccount[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!record(row)) continue;
    const account = nonEmptyString(row.account) ?? "Account " + (i + 1);
    const labs = Array.isArray(row.labs)
      ? row.labs.map(nonEmptyString).filter((lab): lab is string => lab !== null)
      : [];
    const windows = (Array.isArray(row.windows) ? row.windows : [])
      .map(parseWindow)
      .filter((w): w is UsageWindow => w !== null)
      .sort((a, b) => {
        if (a.pace !== null && b.pace !== null && a.pace !== b.pace) return b.pace - a.pace;
        if ((a.pace !== null) !== (b.pace !== null)) return a.pace !== null ? -1 : 1;
        return a.window.localeCompare(b.window);
      });
    const tokens = (Array.isArray(row.tokens) ? row.tokens : [])
      .map(parseTokenDay)
      .filter((t): t is UsageTokenDay => t !== null)
      .sort((a, b) => b.day.localeCompare(a.day));
    const wall = parseWall(row.wall);

    let maxPace: number | null = null;
    let overPace = false;
    for (const win of windows) {
      if (win.pace !== null && (maxPace === null || win.pace > maxPace)) {
        maxPace = win.pace;
      }
      if (win.paceLevel === "over") overPace = true;
    }

    accounts.push({
      account,
      labs,
      windows,
      wall,
      tokens,
      maxPace,
      overPace,
    });
  }

  return sortUsageAccounts(accounts);
}
