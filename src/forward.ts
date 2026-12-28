// A command for a team on another machine runs on that machine, over ssh (design, section 2). This
// daemon checks the caller's rights first, then runs the same words there as `team --from <caller>`;
// the far daemon takes `--from` only from a command that came in through sshd. The far answer is
// printed as it came, with its exit code.
import {
  type AttachmentManifestEntry, type FramedByteReader, type StoredAttachment,
  validateRemoteAttachments,
} from './attachments.ts';
import type { Caller } from './caller.ts';
import type { Entity } from './config.ts';
import { UserError } from './errors.ts';
import { which } from './process.ts';
import { WITH_AGENT } from './runner.ts';
import { createChildStreamSource, type RemoteFollowSpec, type StreamSource } from './stream.ts';

const SSH = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];
/** Streaming SSH flags: keepalives detect stalled links; -T prevents TTY mangling; no 120s lifetime cap. */
const STREAM_SSH = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=15',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-T',
];
/** A forwarded command that has not ended in this long is stopped. */
export const FORWARD_MS = 120_000;

export interface Forwarded {
  host: string;
  code: number;
  stdout: string;
  stderr: string;
}

/** A word for the far shell, quoted whole. */
const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** What the far side reads as the caller. A client belongs to its own machine and never goes. */
export function fromWord(caller: Caller): string {
  switch (caller.kind) {
    case 'seat': return `${caller.seat}@${caller.team}`;
    case 'person': return 'person';
    case 'agent': return 'agent';
    default: throw new UserError(`refused: ${caller.kind === 'client' ? 'a client' : 'a command that came by ssh'} is not sent on to another machine`);
  }
}

function sshCommand(entity: Entity, host: string, caller: Caller, argv: string[]): { ssh: string; target: string; line: string; env: Record<string, string> } {
  const machine = entity.machines[host];
  if (machine?.ssh === undefined) {
    throw new UserError(`the team runs on ${host}, and ${entity.name} has no machines.${host}.ssh`, `team config set machines.${host}.ssh <user@host> in its entity.yaml`);
  }
  const ssh = which('ssh');
  if (ssh === null) throw new UserError('ssh is not on the PATH');
  const program = machine.team ?? 'team';
  const remote = program.startsWith('~/') ? '"$HOME"/' + quote(program.slice(2)) : quote(program);
  const line = [remote, ...['--from', fromWord(caller), ...argv].map(quote)].join(' ');
  const env = Object.fromEntries(WITH_AGENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
  return { ssh, target: machine.ssh, line, env };
}

export async function forward(entity: Entity, host: string, caller: Caller, argv: string[]): Promise<Forwarded> {
  const { ssh, target, line, env } = sshCommand(entity, host, caller, argv);
  const child = Bun.spawn([ssh, ...SSH, target, line], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill(), FORWARD_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { host, code: child.signalCode === null ? code : 1, stdout, stderr: child.signalCode === null ? stderr : `${stderr}team: ${host} did not answer in ${FORWARD_MS / 1000} s\n` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Opens a long-lived read-only NDJSON follow stream over the entity's existing configured SSH
 * transport. Uses fixed reconstructed argv only, no 120s lifetime cap, SSH ServerAlive probes,
 * bounded stderr capture, and deterministic child reaping on close/abort.
 */
export function forwardStream(spec: RemoteFollowSpec): StreamSource {
  const { ssh, target, line, env } = sshCommand(spec.entity, spec.host, spec.caller, spec.argv);
  const child = Bun.spawn([ssh, ...STREAM_SSH, target, line], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  return createChildStreamSource(child);
}

export interface RemoteUploadSpec {
  entity: Entity;
  host: string;
  to: string;
  caller: Caller;
  files: AttachmentManifestEntry[];
  reader: FramedByteReader;
}

export type UploadTransport = (spec: RemoteUploadSpec, signal: AbortSignal) => Promise<StoredAttachment[]>;

/**
 * Streams validated attachment payloads over the entity's existing configured SSH transport to
 * the fixed remote receiver `attach-receive <seat>@<team>`. Sends only sanitized basenames and
 * raw bytes on stdin (never local host paths or argv).
 */
export async function forwardUpload(spec: RemoteUploadSpec, signal: AbortSignal): Promise<StoredAttachment[]> {
  const { ssh, target, line, env } = sshCommand(spec.entity, spec.host, spec.caller, ['attach-receive', spec.to]);
  const child = Bun.spawn([ssh, ...STREAM_SSH, target, line], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const onAbort = (): void => {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  const stdoutPromise = new Response(child.stdout).text();
  const stderrPromise = new Response(child.stderr).text();
  try {
    let pipeFailed = false;
    const writeStdin = async (data: string | Uint8Array): Promise<boolean> => {
      try {
        await child.stdin.write(data);
        return true;
      } catch {
        pipeFailed = true;
        return false;
      }
    };
    const manifestLine = `${JSON.stringify({ version: 1, files: spec.files })}\n`;
    if (await writeStdin(manifestLine)) {
      let expectedTotal = 0;
      for (const file of spec.files) expectedTotal += file.size;
      let forwarded = 0;
      for (;;) {
        if (signal.aborted) throw new UserError('attachment upload aborted');
        const chunk = await spec.reader.nextChunk();
        if (chunk === null) break;
        forwarded += chunk.byteLength;
        if (forwarded > expectedTotal) {
          throw new UserError('attachment upload exceeded declared total size');
        }
        if (!await writeStdin(chunk)) break;
      }
      if (!pipeFailed && forwarded !== expectedTotal) {
        throw new UserError(`attachment upload truncated (expected ${expectedTotal} bytes, got ${forwarded})`);
      }
      if (!pipeFailed) {
        try { await child.stdin.end(); } catch { pipeFailed = true; }
      }
    }

    const [stdout, stderr, code] = await Promise.all([stdoutPromise, stderrPromise, child.exited]);
    if (code !== 0 || pipeFailed) {
      const firstLine = stderr.split('\n').find((entry) => entry.trim() !== '')?.replace(/^team:\s*/, '') ?? '';
      throw new UserError(firstLine || `remote attachment upload on ${spec.host} failed with exit ${code}`);
    }
    let reply: { ok?: boolean; result?: { attachments?: unknown }; error?: string; hint?: string };
    try {
      reply = JSON.parse(stdout.trim()) as typeof reply;
    } catch {
      throw new UserError(`remote attachment receiver on ${spec.host} returned invalid JSON`);
    }
    if (reply.ok !== true || reply.result === undefined) {
      throw new UserError(reply.error || `remote attachment receiver on ${spec.host} failed`, reply.hint);
    }
    return validateRemoteAttachments(reply.result.attachments, spec.files);
  } catch (error) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await child.exited.catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
