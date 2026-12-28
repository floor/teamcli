// Context usage ring: amber from 80%, red from 90%, "—" when the seat has not
// reported its context; the hover shows used / limit and when it was reported. Pure, for tests.
import type { ComposerContext } from "./types";

export type ContextLevel = "ok" | "amber" | "red";

export const CONTEXT_AMBER = 0.8;
export const CONTEXT_RED = 0.9;

/** A context that can be drawn: numbers that make sense and a limit above 0. */
export function reportedContext(context: ComposerContext | null | undefined): ComposerContext | null {
  if (!context) return null;
  const { used, limit } = context;
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0 || used < 0) return null;
  return context;
}

/** The ring's share of the window in use, 0 to 1. */
export function contextShare(context: ComposerContext): number {
  return Math.min(1, context.used / context.limit);
}

export function contextLevel(share: number): ContextLevel {
  return share >= CONTEXT_RED ? "red" : share >= CONTEXT_AMBER ? "amber" : "ok";
}

const count = (n: number) => Math.round(n).toLocaleString("en-US");

function reportedAt(at: string | null | undefined): string {
  if (!at) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** The hover text: "Context 82% · 164,000 / 200,000 tokens · reported Dec 28, 20:31:05". */
export function contextLabel(context: ComposerContext | null | undefined, formatAt: (at: string | null | undefined) => string = reportedAt): string {
  const valid = reportedContext(context);
  if (!valid) return "Context not reported";
  const when = formatAt(valid.at);
  return "Context " + Math.round(contextShare(valid) * 100) + "% · " + count(valid.used) + " / " + count(valid.limit) + " tokens"
    + (when ? " · reported " + when : "");
}
