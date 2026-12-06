import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdirSync } from '../host/guarded-fs.ts';
import { join } from 'node:path';
import { readLeadMachineConfig } from '../remote-main/lead-config.ts';
import { exchangeLeadMessages } from '../remote-main/lead-exchange.ts';
import { remoteMainCommandLine, type RemoteMainRun } from '../remote-main/route.ts';
import { runtimeDir } from './paths.ts';

const EVERY_MS = 2_000;
const MAX_WAIT_MS = 30_000;
const CALL_MS = 10_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const noLog = (_: string) => {};

function runOnLink(target: string, args: readonly string[], stdin: string, control: string, signal: AbortSignal): Promise<ReturnType<RemoteMainRun>> {
  return new Promise((resolve) => {
    const child = spawn('ssh', [
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=3',
      '-o', 'ControlMaster=auto', '-o', 'ControlPersist=15', '-o', `ControlPath=${control}`,
      target, remoteMainCommandLine(args),
    ], { stdio: ['pipe', 'pipe', 'ignore'], signal, timeout: CALL_MS });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) child.kill();
      else chunks.push(chunk);
    });
    child.once('error', () => resolve({ ok: false, sent: 'unknown', why: 'the lead SSH call was interrupted' }));
    child.once('close', (code) => {
      if (code === null || code === 255 || size > MAX_OUTPUT) {
        resolve({ ok: false, sent: 'unknown', why: 'the peer lead SSH call did not complete' });
        return;
      }
      resolve({ ok: true, code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: '' });
    });
    child.stdin.end(stdin);
  });
}

/** Separate from alarms: an alarm export or backoff never gates the lead link. SSH multiplexes
 * the existing remote-main calls onto one Mac-initiated connection per configured peer. */
export function startConfiguredLeadLink(home: string, log: (line: string) => void = noLog): { stop: () => void } | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const config = readLeadMachineConfig(uid);
  if (config?.link === undefined || config.home !== home) return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let last = '';
  let delay = EVERY_MS;
  const dir = join(runtimeDir(home), 'lead-ssh');
  const pass = async () => {
    let outcome = '';
    try {
      const current = readLeadMachineConfig(uid);
      if (current?.link === undefined || current.home !== home) return;
      const link = current.link;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error('the lead SSH control directory is not private');
      const hash = createHash('sha256').update(link.target).digest('hex').slice(0, 12);
      const control = join(dir, hash);
      const { realHost } = await import('../commands/send.ts');
      const io = { cwd: home, env: {}, stdinIsTTY: false, stdout: noLog, stderr: noLog };
      const exchanged = await exchangeLeadMessages({
        link, io, host: { ...realHost, home },
        run: (target, args, stdin) => runOnLink(target, args, stdin, control, controller.signal),
      });
      outcome = exchanged.error ?? '';
      if (exchanged.pushed > 0 || exchanged.pulled > 0) {
        log(`lead link: ${exchanged.pushed} pushed, ${exchanged.pulled} pulled`);
      }
    } catch { outcome = 'the lead link could not be run'; }
    if (controller.signal.aborted) return;
    if (outcome !== last) log(outcome || 'lead link: reached the signed peer');
    last = outcome;
    delay = outcome === '' ? EVERY_MS : Math.min(MAX_WAIT_MS, delay * 2);
    timer = setTimeout(() => { void pass(); }, delay);
  };
  timer = setTimeout(() => { void pass(); }, EVERY_MS);
  return { stop: () => { controller.abort(); clearTimeout(timer); } };
}
