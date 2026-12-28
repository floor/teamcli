// Reading the JSON a CLI prints, without trusting its shape.
import type { ContextUsage } from './adapter.ts';
import type { Outcome } from '../store.ts';
import { isLimit } from './limits.ts';

export type Json = Record<string, unknown>;

export const object = (value: unknown): Json => (typeof value === 'object' && value !== null ? value as Json : {});
export const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
export const string = (value: unknown): string => (typeof value === 'string' ? value : '');
export const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
export const sum = (from: Json, keys: string[]): number => keys.reduce((total, key) => total + (number(from[key]) ?? 0), 0);

/** Extracts explicit CLI-reported context occupancy `{ used, limit }`. Never estimates or uses billed totals. */
export function explicitContext(from: Json): ContextUsage | null {
  const nested = object(from.context);
  const used = number(nested.used) ?? number(from.context_tokens) ?? number(from.contextTokens);
  const limit = number(nested.limit) ?? number(nested.window) ?? number(nested.contextWindow)
    ?? number(from.context_window) ?? number(from.contextWindow) ?? number(from.model_context_window) ?? number(from.context_limit);
  if (used === null || limit === null || used < 0 || limit <= 0) return null;
  return { used: Math.round(used), limit: Math.round(limit) };
}

/** Extracts a single step's prompt context tokens from a per-call message.usage object, or null when absent. */
export function stepContextUsed(usage: Json, keys: readonly string[]): number | null {
  let seen = false;
  let total = 0;
  for (const key of keys) {
    const value = number(usage[key]);
    if (value === null || value < 0) continue;
    seen = true;
    total += value;
  }
  return seen ? Math.round(total) : null;
}

/** Extracts an unambiguous positive `contextWindow` from CLI-reported `modelUsage`, or null when absent/ambiguous. */
export function modelContextWindow(from: Json): number | null {
  const windows = new Set<number>();
  for (const entry of Object.values(object(from.modelUsage))) {
    const window = number(object(entry).contextWindow) ?? number(object(entry).context_window);
    if (window !== null && window > 0) windows.add(Math.round(window));
  }
  return windows.size === 1 ? [...windows][0]! : null;
}

export function json(text: string): Json | null {
  try {
    return object(JSON.parse(text));
  } catch {
    return null;
  }
}

/** What an error is, from its HTTP status where the CLI gives one, else from its words. */
export function failure(text: string, status: number | null = null): Exclude<Outcome, 'done' | 'cut'> {
  if (status === 429 || isLimit(text)) return 'quota';
  if (status === 401 || status === 403 || /\/login|not (logged|signed) in|(log|sign) in again|authentication|unauthorized/i.test(text)) return 'login';
  if (status === 404 || /issue with the selected model|model.{0,60}(not found|does not exist|not supported|unknown)|unknown model/i.test(text)) return 'model';
  return 'error';
}

/** A tool call as one line for a person: its command, its file, or its whole input. */
export function callLine(tool: string, input: Json): string {
  return `> ${tool} ${string(input.command) || string(input.file_path) || JSON.stringify(input)}`;
}
