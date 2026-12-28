// How a command talks to the daemon, and starts it when it isn't running.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import type { Reply } from './api.ts';
import {
  buildFramedUploadStream, FramedByteReader, openSenderAttachments,
  validateAttachmentManifest, type AttachReceiveHeader, type AttachSendHeader,
  type StoredAttachment, type WireManifest,
} from './attachments.ts';
import { UserError } from './errors.ts';
import { checkHubIsolation, type Paths } from './paths.ts';
import { WITH_AGENT } from './runner.ts';
import { MAX_STREAM_LINE_BYTES, WIRE_KEEPALIVE_LINE, type StreamFrame } from './stream.ts';

const START_MS = 10_000;

// Bun resolves the executable symlink to main.ts. Inside a turn the daemon installs its own team shim.
export function openHint(hint: string | undefined, turn = process.env.TEAM_TURN): string | undefined {
  const name = turn ? 'team' : Object.keys(manifest.bin)[0];
  return hint?.replace(/^follow it with: team log /, `follow it with: ${name} log `);
}

async function post(paths: Paths, body: string): Promise<Reply | null> {
  let response: Response;
  try {
    response = await fetch('http://team/', { unix: paths.socket, method: 'POST', body, signal: AbortSignal.timeout(600_000) });
  } catch (error) {
    const { code } = error as { code?: string };
    if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'FailedToOpenSocket' || code === 'ConnectionRefused') return null;
    throw new UserError(`the daemon did not answer: ${(error as Error).message}`, `its log is ${paths.log}`);
  }
  return await response.json() as Reply;
}

function startDaemon(paths: Paths): void {
  checkHubIsolation(paths);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const log = openSync(paths.log, 'a', 0o600);
  // Only the short list of variables: nothing of the session that happens to start it.
  const env = Object.fromEntries(WITH_AGENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
  spawn(process.execPath, [join(import.meta.dir, 'main.ts'), 'daemon', 'run'], {
    cwd: paths.home, env, stdio: ['ignore', log, log], detached: true,
  }).unref();
  closeSync(log);
}

export async function call(paths: Paths, command: string, args: Record<string, unknown>, line: { argv?: string[]; from?: string } = {}): Promise<unknown> {
  const mark = process.env.TEAM_TURN;
  const client = process.env.TEAM_CLIENT;
  const body = JSON.stringify({ command, args, cwd: process.cwd(), pid: process.pid, ...(mark ? { mark } : {}), ...(client ? { client } : {}), ...line });
  let reply = await post(paths, body);
  if (reply === null) {
    // A seat runs inside its CLI's sandbox, and a daemon started there would be confined with it.
    if (mark) throw new UserError('the daemon is not running, and a seat may not start it', 'a person runs: team status');
    if (command === 'daemon stop') return { stopping: false };
    startDaemon(paths);
    for (const end = Date.now() + START_MS; reply === null && Date.now() < end;) {
      await Bun.sleep(20);
      reply = await post(paths, body);
    }
  }
  if (reply === null) throw new UserError('the daemon did not start', `its log is ${paths.log}`);
  if (!reply.ok) throw new UserError(reply.error, command === 'open' ? openHint(reply.hint) : reply.hint);
  if (reply.forwarded !== undefined) {
    // The command ran on the team's machine: its answer is printed as it came.
    process.stdout.write(reply.forwarded.stdout);
    process.stderr.write(reply.forwarded.stderr);
    process.exit(reply.forwarded.code);
  }
  if (command === 'daemon stop') {
    // Only once it is gone: a command sent before would reach a daemon on its way out, and one it
    // started would find the lock still held.
    const status = JSON.stringify({ command: 'daemon status', args: {}, cwd: process.cwd(), pid: process.pid });
    const gone = (): Promise<boolean> => post(paths, status).then((answer) => answer === null, () => true); // a reset: on its way out
    for (const end = Date.now() + START_MS; Date.now() < end && !await gone(); await Bun.sleep(20));
  }
  return reply.result;
}

async function openStream(paths: Paths, body: string, signal: AbortSignal): Promise<Response | null> {
  try {
    return await fetch('http://team/stream', { unix: paths.socket, method: 'POST', body, signal });
  } catch (error) {
    if (signal.aborted) return null;
    const { code } = error as { code?: string };
    if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'FailedToOpenSocket' || code === 'ConnectionRefused') return null;
    throw new UserError(`the daemon did not answer: ${(error as Error).message}`, `its log is ${paths.log}`);
  }
}

/**
 * Connects to the daemon's read-only NDJSON streaming endpoint (`POST /stream`) and invokes
 * `onItem` as each frame arrives before EOF. Never sends user argv. Cleans up on SIGINT/SIGTERM/EPIPE.
 */
export async function stream(
  paths: Paths,
  command: string,
  args: Record<string, unknown>,
  onItem: (item: unknown) => void,
  line: { from?: string } = {},
): Promise<void> {
  const mark = process.env.TEAM_TURN;
  const client = process.env.TEAM_CLIENT;
  const forwarded = line.from !== undefined;
  const body = JSON.stringify({
    command, args, cwd: process.cwd(), pid: process.pid,
    ...(mark ? { mark } : {}),
    ...(client ? { client } : {}),
    ...(forwarded ? { from: line.from, keepalive: true } : {}),
  });
  const controller = new AbortController();
  const stop = (): void => { controller.abort(); };
  const onStdoutError = (error: NodeJS.ErrnoException): void => {
    if (error.code === 'EPIPE') controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdout.on('error', onStdoutError);
  try {
    let response = await openStream(paths, body, controller.signal);
    if (response === null) {
      if (controller.signal.aborted) return;
      if (mark) throw new UserError('the daemon is not running, and a seat may not start it', 'a person runs: team status');
      startDaemon(paths);
      for (const end = Date.now() + START_MS; response === null && Date.now() < end && !controller.signal.aborted;) {
        await Bun.sleep(20);
        response = await openStream(paths, body, controller.signal);
      }
    }
    if (controller.signal.aborted) return;
    if (response === null) throw new UserError('the daemon did not start', `its log is ${paths.log}`);

    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || contentType.includes('application/json')) {
      const reply = await response.json() as Reply;
      if (!reply.ok) throw new UserError(reply.error, reply.hint);
      return;
    }
    if (response.body === null) return;

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let pending = '';
    let pendingBytes = 0;

    const handleLine = (raw: string): void => {
      const trimmed = raw.replace(/\r$/, '');
      if (trimmed === '') return;
      let frame: StreamFrame;
      try {
        frame = JSON.parse(trimmed) as StreamFrame;
      } catch {
        throw new UserError('the daemon stream emitted invalid JSON');
      }
      if (!frame.ok) throw new UserError(frame.error, frame.hint);
      if ('keepalive' in frame) {
        if (forwarded) process.stdout.write(`${WIRE_KEEPALIVE_LINE}\n`);
        return;
      }
      onItem(frame.item);
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let start = 0;
        for (let i = 0; i < value.byteLength; i += 1) {
          if (value[i] !== 0x0a) continue;
          const seg = value.subarray(start, i);
          pendingBytes += seg.byteLength;
          if (pendingBytes > MAX_STREAM_LINE_BYTES) {
            throw new UserError(`the daemon stream exceeded the ${MAX_STREAM_LINE_BYTES}-byte line limit`);
          }
          const lineText = pending + decoder.decode(seg, { stream: false });
          pending = '';
          pendingBytes = 0;
          handleLine(lineText);
          start = i + 1;
        }
        if (start < value.byteLength) {
          const rest = value.subarray(start);
          pendingBytes += rest.byteLength;
          if (pendingBytes > MAX_STREAM_LINE_BYTES) {
            throw new UserError(`the daemon stream exceeded the ${MAX_STREAM_LINE_BYTES}-byte line limit`);
          }
          pending += decoder.decode(rest, { stream: true });
        }
      }
      const trailing = pending + decoder.decode();
      if (trailing !== '') handleLine(trailing);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof UserError) throw error;
      throw new UserError(`the daemon stream closed: ${(error as Error).message}`);
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.stdout.off('error', onStdoutError);
  }
}

async function ensureDaemon(paths: Paths, mark: string | undefined): Promise<void> {
  const probe = JSON.stringify({ command: 'daemon status', args: {}, cwd: process.cwd(), pid: process.pid });
  if (await post(paths, probe) !== null) return;
  if (mark) throw new UserError('the daemon is not running, and a seat may not start it', 'a person runs: team status');
  startDaemon(paths);
  for (const end = Date.now() + START_MS; Date.now() < end; await Bun.sleep(20)) {
    if (await post(paths, probe) !== null) return;
  }
  throw new UserError('the daemon did not start', `its log is ${paths.log}`);
}

/**
 * Reads sender attachments locally (never on the daemon) and streams them with the send envelope
 * to `POST /attach` on the local daemon Unix socket.
 */
async function readAttachReply(response: Response): Promise<Reply> {
  const text = await response.text();
  try {
    return JSON.parse(text) as Reply;
  } catch {
    return { ok: false, error: `attachment upload failed with HTTP ${response.status}${text.trim() ? `: ${text.trim()}` : ''}` };
  }
}

export async function sendWithAttachments(
  paths: Paths,
  options: {
    seat: string;
    text: string;
    attach: string[];
    legacy?: string | null;
    ownerInbox?: boolean;
    task?: boolean;
    now?: boolean;
    from?: string;
  },
): Promise<{ id: string; to: string; word: string; attachments: StoredAttachment[] }> {
  const mark = process.env.TEAM_TURN;
  const client = process.env.TEAM_CLIENT;
  const opened = openSenderAttachments(options.attach, process.cwd());
  let streamStarted = false;
  try {
    await ensureDaemon(paths, mark);
    const header: AttachSendHeader = {
      version: 1,
      mode: 'send',
      seat: options.seat,
      text: options.text,
      ...(options.legacy !== undefined ? { legacy: options.legacy } : {}),
      ownerInbox: options.ownerInbox === true,
      task: options.task === true,
      now: options.now === true,
      cwd: process.cwd(),
      pid: process.pid,
      ...(mark ? { mark } : {}),
      ...(client ? { client } : {}),
      ...(options.from !== undefined ? { from: options.from } : {}),
      files: opened.map(({ name, size }) => ({ name, size })),
    };
    const body = buildFramedUploadStream(header, opened);
    streamStarted = true;
    const response = await fetch('http://team/attach', {
      unix: paths.socket,
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
    });
    const reply = await readAttachReply(response);
    if (!reply.ok) throw new UserError(reply.error, reply.hint);
    return reply.result as { id: string; to: string; word: string; attachments: StoredAttachment[] };
  } catch (error) {
    if (!streamStarted) {
      for (const file of opened) {
        try { closeSync(file.fd); } catch { /* ignore */ }
      }
    }
    throw error;
  }
}

/**
 * Fixed remote upload receiver invoked over configured SSH (`attach-receive <seat>@<team>`).
 * Reads `<manifest>\n<raw bytes>` from stdin, validates count & sizes, and streams directly to
 * the local daemon's `POST /attach` endpoint without buffering file contents in memory.
 */
export async function receiveAttachments(
  paths: Paths,
  targetSeat: string,
  from?: string,
): Promise<{ batchId: string; attachments: StoredAttachment[] }> {
  const reader = new FramedByteReader(Bun.stdin.stream());
  try {
    const line = await reader.readHeaderLine();
    let manifest: WireManifest;
    try {
      manifest = JSON.parse(line) as WireManifest;
    } catch {
      throw new UserError('attachment receive manifest is not valid JSON');
    }
    if (typeof manifest !== 'object' || manifest === null || manifest.version !== 1) {
      throw new UserError('unsupported attachment receive manifest');
    }
    const files = validateAttachmentManifest(manifest.files);
    await ensureDaemon(paths, undefined);

    const header: AttachReceiveHeader = {
      version: 1,
      mode: 'receive',
      seat: targetSeat,
      cwd: process.cwd(),
      pid: process.pid,
      ...(from !== undefined ? { from } : {}),
      files,
    };
    const headerBytes = new TextEncoder().encode(`${JSON.stringify(header)}\n`);
    let headerSent = false;
    const forwardBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(headerBytes);
          return;
        }
        const chunk = await reader.nextChunk();
        if (chunk === null) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      async cancel() {
        await reader.close();
      },
    });
    const response = await fetch('http://team/attach', {
      unix: paths.socket,
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: forwardBody,
    });
    const reply = await readAttachReply(response);
    if (!reply.ok) throw new UserError(reply.error, reply.hint);
    return reply.result as { batchId: string; attachments: StoredAttachment[] };
  } finally {
    await reader.close();
  }
}
