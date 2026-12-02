// The daemon's alarm pull (first slice): every 20 s, while some entity on this machine
// names a machine in its `alarm-sources` policy, one `team alarms pull` runs as a child, so an
// ssh that hangs never holds the daemon's own beat. One child at a time; a pull that fails waits
// longer before the next, doubling up to five minutes, and a pull that succeeds resets the wait.
// A machine with no such policy runs nothing.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configuredNodes } from '../commands/alarms.ts';
import { hostedCommit } from '../host/request-scope.ts';

export const ALARM_PULL_EVERY_MS = 20_000;
const LAST_WAIT_MS = 5 * 60_000;

export type AlarmPuller = { stop: () => void };

export type AlarmPullDeps = {
  /** Whether any machine is configured now. */
  configured: () => boolean;
  /** Runs one pull to its end: true when it exited 0, with its last line. */
  pull: () => Promise<{ ok: boolean; line: string }>;
  log: (line: string) => void;
  everyMs?: number;
  setTimer?: (run: () => void, ms: number) => { cancel: () => void };
};

/** The real pull: this build's CLI, `alarms pull`, as a child of the daemon. */
export function realAlarmPull(home: string): () => Promise<{ ok: boolean; line: string }> {
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  return () => new Promise((settle) => {
    hostedCommit('node:child_process.spawn');
    const child = spawn(process.execPath, [cli, 'alarms', 'pull'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
    let text = '';
    child.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    const kill = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.once('error', (error) => { clearTimeout(kill); settle({ ok: false, line: error.message }); });
    child.once('exit', (code) => {
      clearTimeout(kill);
      const line = text.split('\n').map((one) => one.trim()).filter((one) => one !== '').join('; ').slice(0, 400);
      settle({ ok: code === 0, line });
    });
  });
}

export function startAlarmPuller(deps: AlarmPullDeps): AlarmPuller {
  const every = deps.everyMs ?? ALARM_PULL_EVERY_MS;
  const setTimer = deps.setTimer ?? ((run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return { cancel: () => clearTimeout(timer) }; });
  let stopped = false;
  let wait = every;
  let timer: { cancel: () => void } | null = null;
  let lastLine = '';
  const schedule = (ms: number): void => {
    if (!stopped) timer = setTimer(() => { void pass(); }, ms);
  };
  const pass = async (): Promise<void> => {
    if (stopped) return;
    let configured = false;
    try { configured = deps.configured(); } catch { configured = false; }
    if (!configured) { schedule(every); return; }
    const outcome = await deps.pull();
    if (stopped) return;
    // The log says a change, not every pass: a quiet pull with nothing to take is not a line.
    const line = `alarm pull: ${outcome.ok ? 'ok' : 'failed'}: ${outcome.line}`;
    if (!outcome.ok || (line !== lastLine && !/0 imported, 0 already in the mailbox, 0 acknowledged/.test(outcome.line))) deps.log(line);
    lastLine = line;
    wait = outcome.ok ? every : Math.min(LAST_WAIT_MS, wait * 2);
    schedule(wait);
  };
  schedule(every);
  return { stop: () => { stopped = true; timer?.cancel(); } };
}

/** Whether any entity on this machine names a machine to pull from. */
export function alarmPullConfigured(home: string, now: Date): boolean {
  return configuredNodes(home, now).length > 0;
}
