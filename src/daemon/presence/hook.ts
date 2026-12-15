// The settings-file half of the runtime adapters: one event, staged under the launch's
// binding. The command is hidden — it is written into a seat's per-launch settings file, never
// typed by a person and never listed in the help text.
//
// Identity comes from argv, baked into the private launch settings. Native block adapters read
// bounded hook JSON and require their documented exact event/type pair. Only bounded prompt
// detail is retained; no transcript or session file is opened, and no permission is answered.
// Legacy Notification filtering remains intact for existing Claude settings.
//
// The hook writes nothing but the seat's spool record: the daemon's ingester owns the log, the
// projection and the rejection folders. Arguments are revalidated here because a settings file
// is a file: the binding must be the launch's shape even if the text was edited.
//
// The function returns 0 after a refusal as it does after a stage. The command in the settings
// file also discards its output and ignores its exit, so a presence fault can never break the
// turn it observes; the honest record of a refused stage is the missing spool file.
import { readSync } from 'node:fs';
import { BLOCK_HOOKS, blockHookPayload, blockHookEvent, type BlockHook } from './block-hook-payload.ts';
import { PRESENCE_SESSION_START_RAW, isPresenceBinding, isPresenceEvent, type PresenceEvent } from './contract.ts';
import { stagePresenceRecord } from './spool.ts';
import { nativeHookEnabled, stageNativeHook } from './native-feed.ts';
import type { Io } from '../../io.ts';

/** The one notification type measured to mean a person is being waited on. The runtime's word is
 *  carried into the record as `raw`, so the log keeps the adapter's own vocabulary. */
const PERMISSION_PROMPT = 'permission_prompt';

/** The session-start filter's word. Claude Code's SessionStart hook names its `source`; only a
 *  start that leaves the CLI at its prompt (`startup`, `resume`, `clear`) stages the launch's
 *  first `turn-end`. `compact` can fire inside a running turn, so it, and any other or missing
 *  source, declines. Without this a fresh incarnation that has not taken a turn has no projection
 *  of its own, and the watch holds it (and its first message) behind its predecessor's. */
const SESSION_START = PRESENCE_SESSION_START_RAW;
const AT_PROMPT_SOURCES = new Set(['startup', 'resume', 'clear']);

type Parsed = {
  dir: string;
  session: string;
  seat: string;
  binding: string;
  event: PresenceEvent;
  /** Present only on the notification command: the payload must also match its fields. */
  notification?: typeof PERMISSION_PROMPT;
  /** Present only on the session-start command: the payload must name an at-prompt start. */
  start?: typeof SESSION_START;
  hook?: BlockHook;
};

const FLAGS = new Set(['--dir', '--session', '--seat', '--binding', '--event', '--notification', '--start', '--hook']);

function parse(argv: readonly string[]): Parsed | null {
  const found = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !FLAGS.has(flag) || found.has(flag)) return null;
    found.set(flag, value);
  }
  const dir = found.get('--dir');
  const session = found.get('--session');
  const seat = found.get('--seat');
  const binding = found.get('--binding');
  const event = found.get('--event');
  const notification = found.get('--notification');
  const start = found.get('--start');
  const hook = found.get('--hook');
  if (hook !== undefined && !BLOCK_HOOKS.includes(hook as BlockHook)) return null;
  if (hook !== undefined && (notification !== undefined || start !== undefined
    || event !== blockHookEvent(hook as BlockHook))) return null;
  if (dir === undefined || dir === '' || session === undefined || session === '') return null;
  if (seat === undefined || seat === '') return null;
  if (binding === undefined || !isPresenceBinding(binding)) return null;
  if (event === undefined || !isPresenceEvent(event)) return null;
  // The filter and the event are one unit: `human-wait` is only ever staged from the measured
  // permission prompt, and the measured permission prompt is only ever `human-wait`.
  if (notification !== undefined && notification !== PERMISSION_PROMPT) return null;
  if (notification !== undefined && event !== 'human-wait') return null;
  if (notification === undefined && hook === undefined && event === 'human-wait') return null;
  // The session-start filter only ever stages the at-prompt word, and never with a notification.
  if (start !== undefined && (start !== SESSION_START || event !== 'turn-end' || notification !== undefined)) return null;
  return {
    dir, session, seat, binding, event,
    ...(notification !== undefined ? { notification } : {}),
    ...(start !== undefined ? { start } : {}),
    ...(hook !== undefined ? { hook: hook as BlockHook } : {}),
  };
}

/** The exact payload the runtime measured on this adapter: a JSON object naming the Notification
 *  hook and the permission prompt. Every other shape, type or extra read declines. */
function isPermissionPromptPayload(text: string): boolean {
  if (text.length > 65_536) return false;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return false;
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  return record.hook_event_name === 'Notification' && record.notification_type === PERMISSION_PROMPT;
}

/** A SessionStart payload whose source leaves the CLI at its prompt; every other shape declines. */
function isAtPromptStartPayload(text: string): boolean {
  if (text.length > 65_536) return false;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return false;
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  return record.hook_event_name === 'SessionStart'
    && typeof record.source === 'string' && AT_PROMPT_SOURCES.has(record.source);
}

/** Deadline (ms) for reading hook payload from stdin before carrying on.
 *  Engineering decision: Claude Code writes its small JSON payload immediately at hook spawn;
 *  250 ms bounds an unclosed pipe well under the 10 s Stop hook timeout. */
export const STDIN_READ_DEADLINE_MS = 250;

/** Reads up to 65,537 bytes from `stream` (default `process.stdin`), stopping at EOF or after
 *  `deadlineMs` so an unclosed pipe can never stall a turn-end hook. */
export function readPayloadBounded(
  deadlineMs = STDIN_READ_DEADLINE_MS,
  stream: NodeJS.ReadableStream & { isTTY?: boolean; pause?: () => unknown } = process.stdin,
): Promise<string> {
  if (stream.isTTY === true) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', finish);
      stream.removeListener('error', finish);
      try { stream.pause?.(); } catch { /* ignore */ }
      const full = Buffer.concat(chunks, size);
      resolve(full.subarray(0, 65_537).toString('utf8'));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const room = 65_537 - size;
      if (room > 0) {
        chunks.push(buf.length > room ? buf.subarray(0, room) : buf);
        size += Math.min(buf.length, room);
      }
      if (size >= 65_537) finish();
    };
    const timer = setTimeout(finish, Math.max(1, deadlineMs));
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    stream.on('data', onData);
    stream.on('end', finish);
    stream.on('error', finish);
    if (typeof (stream as { resume?: () => unknown }).resume === 'function') {
      (stream as { resume: () => unknown }).resume();
    }
  });
}

/** The CLI's payload buffer. A terminal never carries one, so the command declines without
 *  blocking on a read that would wait for a person's EOF. */
function readPayload(): string {
  if (process.stdin.isTTY === true) return '';
  try {
    const buffer = Buffer.alloc(65_537);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(0, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    return buffer.subarray(0, size).toString('utf8');
  } catch {
    return '';
  }
}

export default function run(argv: readonly string[], readInput: () => string = readPayload, io?: Io,
  nativeHome?: () => string): number {
  const parsed = parse(argv);
  // exit: team.presence-hook-invalid
  if (parsed === null) return 1;
  let payload: string | undefined;
  const input = (): string => payload ??= readInput();
  // Without a current daemon marker, preserve the old stdin/staging path exactly. For turn-end
  // (Stop), seat/session/dir/binding are baked into the 0600 per-seat settings file and matched
  // against the daemon's marker, so placement (ps + herdr) is skipped and nativeHookEnabled runs once.
  const identity = { stateDir: parsed.dir, session: parsed.session, seat: parsed.seat, binding: parsed.binding };
  const skipPlacement = parsed.event === 'turn-end';
  const native = parsed.hook === undefined && io !== undefined && nativeHookEnabled(identity, io, undefined, nativeHome, { skipPlacement });
  // The session-start bootstrap is a presence word only: it is filtered before any write and never
  // feeds the native advisory channel, so a `compact` start (or any other shape) writes nothing.
  // exit: team.presence-hook-ignored
  if (parsed.start !== undefined && !isAtPromptStartPayload(input())) return 0;
  if (native && parsed.start === undefined) {
    stageNativeHook(identity, input(), io!, nativeHome, { verified: true, skipPlacement });
  }
  // exit: team.presence-hook-ignored
  if (parsed.notification !== undefined && !isPermissionPromptPayload(input())) return 0;
  const observed = parsed.hook === undefined ? undefined : blockHookPayload(parsed.hook, input());
  if (observed === null) return 0;
  const staged = stagePresenceRecord(parsed.dir, {
    session: parsed.session,
    seat: parsed.seat,
    binding: parsed.binding,
    source: 'runtime-hook',
    event: parsed.event,
    ...(parsed.notification !== undefined ? { raw: parsed.notification } : {}),
    ...(parsed.start !== undefined ? { raw: parsed.start } : {}),
    ...observed,
  });
  // exit: team.presence-hook-staged
  // exit: team.presence-hook-refused
  return staged.kind === 'staged' ? 0 : 1;
}

/** Async entry used by `src/cli.ts`: bounds any stdin read to `deadlineMs` so an unclosed pipe
 *  can never stall a Stop/Notification/SessionStart hook. */
export async function runWithBoundedStdin(
  argv: readonly string[],
  io?: Io,
  nativeHome?: () => string,
  deadlineMs = STDIN_READ_DEADLINE_MS,
): Promise<number> {
  const parsed = parse(argv);
  if (parsed === null) return 1;
  const identity = { stateDir: parsed.dir, session: parsed.session, seat: parsed.seat, binding: parsed.binding };
  const skipPlacement = parsed.event === 'turn-end';
  const native = parsed.hook === undefined && io !== undefined && nativeHookEnabled(identity, io, undefined, nativeHome, { skipPlacement });
  const needsStdin = parsed.start !== undefined
    || parsed.hook !== undefined
    || parsed.notification !== undefined
    || (native && parsed.start === undefined);
  const payload = needsStdin ? await readPayloadBounded(deadlineMs) : '';
  if (parsed.start !== undefined && !isAtPromptStartPayload(payload)) return 0;
  if (native && parsed.start === undefined) {
    stageNativeHook(identity, payload, io!, nativeHome, { verified: true, skipPlacement });
  }
  if (parsed.notification !== undefined && !isPermissionPromptPayload(payload)) return 0;
  const observed = parsed.hook === undefined ? undefined : blockHookPayload(parsed.hook, payload);
  if (observed === null) return 0;
  const staged = stagePresenceRecord(parsed.dir, {
    session: parsed.session,
    seat: parsed.seat,
    binding: parsed.binding,
    source: 'runtime-hook',
    event: parsed.event,
    ...(parsed.notification !== undefined ? { raw: parsed.notification } : {}),
    ...(parsed.start !== undefined ? { raw: parsed.start } : {}),
    ...observed,
  });
  return staged.kind === 'staged' ? 0 : 1;
}
