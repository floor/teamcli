// Whether this machine's send host runs, and why not, for `team doctor` and `team status`.
//
// The host is the machine daemon's supervised child when its unit carries `--send-server`
// (src/host/supervise.ts). A host that refuses to start exits at once and is started again, so
// nothing but its log says why: `send host: not started: <reason>` (src/host/main.ts). The reading
// is three facts: the unit asks for the host, the host's socket answers a probe, and the last
// line the host wrote. Reads only; every unknown reads as not running.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { systemServiceManager } from '../daemon/service.ts';
import { clientSocketPath } from './client.ts';
import { probeSendHost } from './supervise.ts';

export type SendHostStanding =
  /** The daemon's unit does not run the host: nothing to report. */
  | { kind: 'off' }
  | { kind: 'running' }
  /** The unit runs the host and its socket does not answer; `why` is the host's own last word. */
  | { kind: 'down'; why: string | null };

export type SendHostReads = {
  /** Whether the daemon's installed unit carries `--send-server`. */
  asked: () => boolean;
  /** Whether the host's socket answers a probe. */
  answers: () => Promise<boolean>;
  /** The tail of the host's log, or null. */
  logTail: () => string | null;
};

const PROBE_MS = 1_000;
const TAIL_BYTES = 8_192;

/** The end of the host's log. Read only for a host that does not answer. */
function tailOf(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8');
    return text.length > TAIL_BYTES ? text.slice(-TAIL_BYTES) : text;
  } catch {
    return null;
  }
}

export function realSendHostReads(home: string): SendHostReads {
  return {
    asked: () => {
      try {
        return systemServiceManager()?.unit(home)?.programArguments?.includes('--send-server') === true;
      } catch {
        return false;
      }
    },
    answers: () => probeSendHost(clientSocketPath(home), PROBE_MS),
    logTail: () => tailOf(join(machineConfigDir(home), 'send-host.log')),
  };
}

/** Why the host last stopped, in its own words, from its log's last `send host:` line. */
export function lastHostWord(tail: string | null): string | null {
  if (tail === null) return null;
  const lines = tail.split('\n').filter((line) => line.includes(' send host: '));
  const last = lines.at(-1);
  if (last === undefined) return null;
  const said = last.slice(last.indexOf(' send host: ') + ' send host: '.length).trim();
  const refused = /^not started: (.+)$/.exec(said);
  if (refused !== null) return refused[1]!.replace(/; the send host does not start$/, '');
  const exited = /^exiting \((.+)\)$/.exec(said);
  return exited === null ? said : `it last exited (${exited[1]!})`;
}

export async function sendHostStanding(home: string, reads: SendHostReads = realSendHostReads(home)): Promise<SendHostStanding> {
  if (!reads.asked()) return { kind: 'off' };
  if (await reads.answers()) return { kind: 'running' };
  return { kind: 'down', why: lastHostWord(reads.logTail()) };
}

/** The one line both reports print for a host that does not run, or null. */
export function sendHostLine(standing: SendHostStanding): string | null {
  if (standing.kind !== 'down') return null;
  const why = standing.why ?? 'it logged no reason';
  return `the send server is not running: ${why}; each send runs in its own process until it does (its log: send-host.log)`;
}
