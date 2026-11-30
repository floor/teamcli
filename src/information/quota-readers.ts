import { spawn } from 'node:child_process';
import { stripSgr } from '../ansi.ts';
import { execText } from '../child.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { QUOTA_WINDOWS, QUOTA_WINDOW_MS, type QuotaObservation, type QuotaWindow } from './quota.ts';

const accounts = { agy: 'google-antigravity', codex: 'openai', muse: 'meta' } as const;
export type UsageReader = keyof typeof accounts;
export type UsageExec = (cli: UsageReader) => string | null | Promise<string | null>;

export function usageReader(cli: string, account: string): UsageReader | null {
  if (cli === 'antigravity') cli = 'agy';
  if (cli !== 'agy' && cli !== 'codex' && cli !== 'muse') return null;
  return accounts[cli] === account ? cli : null;
}

function reading(cli: UsageReader, window: QuotaWindow, used: number, resetsAt: number | null, now: number): QuotaObservation {
  return {
    account: accounts[cli], window, used, left: 100 - used, resetsAt, resetText: null,
    observedAt: now, source: 'cli usage', seat: null, margin: null, wall: false,
  };
}

function isoReset(text: string): number | null {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(text)) return null;
  const epoch = Date.parse(text);
  return epoch > 0 ? epoch : null;
}

/** The CLI's TSV lists each pool and window separately, with the percentage remaining. */
export function parseAntigravityUsage(text: string, now: number): QuotaObservation[] {
  const found: QuotaObservation[] = [];
  for (const line of stripSgr(text).split('\n')) {
    const parts = line.split('\t').map((part) => part.trim());
    if (parts.length < 4) continue;
    const [poolLabel = '', windowLabel = '', figure = '', reset = ''] = parts;
    const pool = /^gemini/i.test(poolLabel) ? 'gemini' : /claude|gpt/i.test(poolLabel) ? 'claude-gpt' : null;
    const window = /five[- ]hour/i.test(windowLabel) ? 'session' : /weekly/i.test(windowLabel) ? 'weekly' : null;
    if (pool === null || window === null || !/^\d{1,3}%$/.test(figure)) continue;
    const left = Number(figure.slice(0, -1));
    if (left > 100) continue;
    found.push({ ...reading('agy', window, 100 - left, isoReset(reset), now), pool });
  }
  return found;
}

type LimitWindow = { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
type Limits = { limitId?: unknown; primary?: LimitWindow | null; secondary?: LimitWindow | null };

/** Use only the Codex subscription bucket. Other model buckets are separate limits. */
export function parseCodexUsage(text: string, now: number): QuotaObservation[] {
  let result: { rateLimits?: Limits; rateLimitsByLimitId?: Record<string, Limits> | null } | null;
  try { result = JSON.parse(text); } catch { return []; }
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (limits == null || (limits.limitId != null && limits.limitId !== 'codex')) return [];
  const found: QuotaObservation[] = [];
  for (const part of [limits.primary, limits.secondary]) {
    const used = part?.usedPercent;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const window = QUOTA_WINDOWS.find((one) => part?.windowDurationMins === QUOTA_WINDOW_MS[one] / 60_000);
    if (window === undefined) continue;
    const seconds = part?.resetsAt;
    const resetsAt = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8_640_000_000_000
      ? seconds * 1000 : null;
    found.push(reading('codex', window, used, resetsAt, now));
  }
  return found;
}

const MUSE_ROW = /^(Current|Weekly)\s+(\d{1,3}(?:\.\d+)?)%\s+used(?:\s*·\s*Resets\s+(.*))?$/i;
const MUSE_CLOCK = /^(?:[A-Za-z]{3}\s+\d{1,2}\s+)?at\s+\d{1,2}:\d{2}(?:\s+[AP]M)?$/i;

/** Keep a reset printed in local time as text because the output carries no timezone. */
export function parseMuseUsage(text: string, now: number): QuotaObservation[] {
  const lines = stripSgr(text).split('\n').map((line) => line.trim().replace(/^│|│$/g, '').trim());
  const found: QuotaObservation[] = [];
  for (const [index, line] of lines.entries()) {
    const match = MUSE_ROW.exec(line);
    if (match === null) continue;
    const used = Number(match[2]);
    if (used > 100) continue;
    const window = match[1]?.toLowerCase() === 'current' ? 'session' : 'weekly';
    const reset = match[3] ?? '';
    const continuation = lines[index + 1] ?? '';
    const clock = /^\d{1,2}:\d{2}$/.test(reset.split(' ').at(-1) ?? '') && /^[AP]M$/i.test(continuation)
      ? `${reset} ${continuation}` : reset;
    const resetsAt = isoReset(reset.replace(/^at\s+/i, ''));
    const resetText = resetsAt === null && MUSE_CLOCK.test(clock) ? clock : null;
    found.push({ ...reading('muse', window, used, resetsAt, now), resetText });
  }
  return found;
}

export const usageParsers = { agy: parseAntigravityUsage, codex: parseCodexUsage, muse: parseMuseUsage };

const TIMEOUT_MS = 15_000;
const CODEX_MAX_BYTES = 256 * 1024;

/** Start a private stdio app-server and ask only for rate limits. No threads or turns are opened. */
export function readCodexUsage(executable = 'codex', timeoutMs = TIMEOUT_MS): Promise<string | null> {
  hostedCommit('node:child_process.spawn');
  return new Promise((resolve) => {
    const child = spawn(executable, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    let initialized = false;
    let bytes = 0;
    let buffer = '';
    const finish = (result: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // npm's launcher can pass this pipe down to its native app-server. EOF closes that
      // server's transport even if the launcher itself is the process we signal.
      child.stdin.end();
      child.kill('SIGKILL');
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const send = (message: object): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.on('error', () => finish(null));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > CODEX_MAX_BYTES) { finish(null); return; }
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === '') continue;
        let reply: { id?: unknown; error?: unknown; result?: unknown } | null;
        try { reply = JSON.parse(line); } catch { finish(null); return; }
        if (!initialized && reply?.id === 1) {
          if (reply.error != null || reply.result == null) { finish(null); return; }
          initialized = true;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (initialized && reply?.id === 2) {
          finish(reply.error == null && reply.result != null ? JSON.stringify(reply.result) : null);
          return;
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'teamcli', version: '0.1.0' } } });
  });
}

export async function runUsageCommand(cli: UsageReader): Promise<string | null> {
  if (cli === 'codex') return readCodexUsage();
  hostedCommit('node:child_process.execFile');
  const args = cli === 'agy' ? ['--print', '/usage'] : ['usage'];
  return execText(cli, args, { timeoutMs: TIMEOUT_MS }).catch(() => null);
}
