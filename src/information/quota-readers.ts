import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { stripSgr } from '../ansi.ts';
import { execText, wasKilled } from '../child.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { QUOTA_WINDOWS, QUOTA_WINDOW_MS, type QuotaObservation, type QuotaWindow } from './quota.ts';

export const usageAccounts = {
  agy: 'google-antigravity', codex: 'openai', 'cursor-agent': 'cursor', grok: 'xai',
  kimi: 'moonshot', muse: 'meta', vibe: 'mistral', zai: 'zai',
} as const;
export type UsageReader = keyof typeof usageAccounts;
export type UsageFailure = 'missing' | 'signed-out' | 'no-subscription' | 'timeout' | 'no-data' | 'unavailable' | 'interactive' | 'manual' | 'grok-plan-unavailable';
export type UsageReply = { text: string } | { failure: UsageFailure };
export type UsageExec = (cli: UsageReader) => UsageReply | Promise<UsageReply>;

const readersByAccount = new Map<string, UsageReader>(Object.entries(usageAccounts).map(([cli, account]) => [account, cli as UsageReader]));

export function usageReaderForAccount(account: string): UsageReader | undefined {
  return readersByAccount.get(account);
}

export function usageReaderForSeat(cli: string, account: string): UsageReader | undefined {
  const reader = usageReaderForAccount(account);
  if (cli === 'claude-code' && (reader === 'kimi' || reader === 'zai')) return reader;
  const binary = cli === 'antigravity' ? 'agy' : cli === 'cursor' ? 'cursor-agent' : cli;
  return binary === reader ? reader : undefined;
}

function reading(cli: UsageReader, window: QuotaWindow, used: number, resetsAt: number | null, now: number): QuotaObservation {
  return {
    account: usageAccounts[cli], window, used, left: 100 - used, resetsAt, resetText: null,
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
    const window = QUOTA_WINDOWS.find((one) => {
      const length = QUOTA_WINDOW_MS[one];
      return length !== null && part?.windowDurationMins === length / 60_000;
    });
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
export const automaticUsageAccounts = Object.keys(usageParsers).map((cli) => usageAccounts[cli as keyof typeof usageParsers]);

export function usageParser(cli: UsageReader): ((text: string, now: number) => QuotaObservation[]) | undefined {
  return cli === 'agy' || cli === 'codex' || cli === 'muse' ? usageParsers[cli] : undefined;
}

const TIMEOUT_MS = 15_000;
const CODEX_MAX_BYTES = 256 * 1024;

function usageRefusal(text: string): UsageFailure | undefined {
  const clean = stripSgr(text);
  if (/(?:^|\n)\s*(?:error:\s*)?(?:you are\s+)?(?:not (?:logged|signed) in\b|not authenticated\b|please (?:log|sign) in\b|authentication required\b)/i.test(clean)) return 'signed-out';
  if (/(?:^|\n)\s*No usage data available\b/i.test(clean)) return 'no-data';
  return undefined;
}

function processFailure(error: unknown): UsageFailure {
  if (typeof error !== 'object' || error === null) return 'unavailable';
  if ('code' in error && error.code === 'ENOENT') return 'missing';
  if (wasKilled(error)) return 'timeout';
  return error instanceof Error ? usageRefusal(error.message) ?? 'unavailable' : 'unavailable';
}

/** Ask a private stdio app-server for the signed-in ChatGPT account's limits. */
export function readCodexUsage(executable = 'codex', timeoutMs = TIMEOUT_MS): Promise<UsageReply> {
  hostedCommit('node:child_process.spawn');
  return new Promise((resolve) => {
    const child = spawn(executable, ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    let expectedId = 1;
    let bytes = 0;
    let buffer = '';
    const finish = (result: UsageReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // npm's launcher can pass this pipe down to its native app-server. EOF closes that
      // server's transport even if the launcher itself is the process we signal.
      child.stdin.end();
      child.kill('SIGKILL');
      resolve(result);
    };
    const timer = setTimeout(() => finish({ failure: 'timeout' }), timeoutMs);
    const send = (message: object): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };
    child.on('error', (error) => finish({ failure: processFailure(error) }));
    const lost = () => finish({ failure: 'unavailable' });
    child.on('close', lost);
    child.stdin.on('error', lost);
    child.stdout.on('error', lost);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > CODEX_MAX_BYTES) { lost(); return; }
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === '') continue;
        let reply: { id?: unknown; error?: { message?: unknown } | null; result?: unknown } | null;
        try { reply = JSON.parse(line); } catch { lost(); return; }
        if (reply?.id !== expectedId) continue;
        if (reply.error != null || reply.result == null) {
          const message = reply.error?.message;
          finish({ failure: typeof message === 'string' ? usageRefusal(message) ?? 'unavailable' : 'unavailable' });
          return;
        }
        if (expectedId === 1) {
          expectedId = 2;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (expectedId === 2) {
          const { account } = reply.result as { account?: { type?: unknown; planType?: unknown } | null };
          if (account === null) { finish({ failure: 'signed-out' }); return; }
          if (account?.type === undefined) { lost(); return; }
          if (account.type !== 'chatgpt' || account.planType === 'free') { finish({ failure: 'no-subscription' }); return; }
          expectedId = 3;
          send({ id: 3, method: 'account/rateLimits/read' });
        } else {
          finish({ text: JSON.stringify(reply.result) });
          return;
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'teamcli', version: '0.1.0' } } });
  });
}

function executableOnPath(binary: string): boolean {
  return (process.env.PATH ?? '').split(delimiter).some((folder) => {
    const file = join(folder, binary);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

export async function runUsageCommand(cli: UsageReader, run = execText): Promise<UsageReply> {
  if (cli === 'codex') return readCodexUsage();
  if (cli === 'kimi') return { failure: executableOnPath(cli) ? 'interactive' : 'missing' };
  if (cli === 'vibe') return { failure: executableOnPath(cli) ? 'manual' : 'missing' };
  if (cli === 'zai') return { failure: 'manual' };
  hostedCommit('node:child_process.execFile');
  const args = cli === 'agy' ? ['--print', '/usage']
    : cli === 'cursor-agent' ? ['status']
      : cli === 'grok' ? ['usage', '--json'] : ['usage'];
  try {
    const text = await run(cli, args, { timeoutMs: TIMEOUT_MS });
    const failure = usageRefusal(text);
    if (cli === 'cursor-agent') return { failure: failure ?? 'manual' };
    return failure === undefined ? { text } : { failure };
  } catch (error) {
    if (cli === 'grok' && error instanceof Error) {
      if (/can['’]t show your plan['’]s usage here yet/i.test(error.message)) return { failure: 'grok-plan-unavailable' };
      if (/unrecognized subcommand ['"]usage['"]/i.test(error.message)) return { failure: 'interactive' };
    }
    return { failure: processFailure(error) };
  }
}
