// A fresh managed Codex seat's standing instructions, handed to its app-server over the socket.
//
// The rules and the general brief used to ride the app-server's start words as a `-c` value, where
// any account on a machine that does not restrict `/proc` can read them. `thread/start` takes the
// same text as `developerInstructions` on the launch's owner-only socket, so it never reaches a
// process argument. The TUI then attaches to that thread with `resume <id>`.
//
// Measured on codex-cli 0.167.0 (2026-11-23):
//   - `thread/start` alone leaves no rollout, and `codex resume <id> --remote` stops at "no rollout
//     found", with the starting client connected or not;
//   - one `thread/inject_items` writes the rollout, and the same resume then attaches in 0.4 s;
//   - asked for a word only the developer instructions held, the attached seat answered it in one
//     turn with no tool call.
import { cliWordList } from '../profiles/profile.ts';
import { codexRpcSession } from './codex-thread-release.ts';

/** The one item that makes the thread resumable. It is model-visible, so it says only what is so. */
export const STANDING_THREAD_MARK = 'Session opened by the team launch. Your standing instructions are in force.';

const START_TIMEOUT_MS = 5000;
const INJECT_TIMEOUT_MS = 3000;
const RESUME_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StandingThread = { ok: true; threadId: string } | { ok: false; why: string };

export type StandingThreadInput = {
  /** The endpoint's `unix://` URL. */
  url: string;
  cwd?: string;
  instructions: string;
  model?: string;
  rpc?: typeof codexRpcSession;
};

export type ResumeEffortInput = {
  url: string;
  threadId: string;
  effort: string;
  model?: string;
  cwd?: string;
  rpc?: typeof codexRpcSession;
};

/** Load the existing thread with its saved effort before the TUI joins it. The startup `-c`
 *  establishes a fresh thread's default. A resumed rollout keeps its previous turn's effort
 *  unless the cold `thread/resume` request overrides it. */
export async function resumeCodexEffort({ url, threadId, effort, model, cwd, rpc = codexRpcSession }: ResumeEffortInput): Promise<string | null> {
  if (!url.startsWith('unix:///')) return 'its app-server is not on a Unix socket';
  if (!THREAD_ID.test(threadId)) return 'the selected conversation is not a Codex thread ID';
  const resumed = await rpc(url.slice('unix://'.length), [{
    method: 'thread/resume',
    params: {
      threadId,
      config: { model_reasoning_effort: effort },
      excludeTurns: true,
      ...(model === undefined ? {} : { model }),
      ...(cwd === undefined ? {} : { cwd }),
    },
  }], START_TIMEOUT_MS, RESUME_MAX_FRAME_BYTES);
  if (!resumed.ok) return `its app-server could not load and confirm the conversation with the saved effort (${resumed.why})`;
  const reply = resumed.replies[0];
  if (reply?.ok !== true) return 'its app-server could not confirm the saved effort';
  const reading = reply.result as {
    thread?: { id?: unknown; reasoningEffort?: unknown };
    reasoningEffort?: unknown;
    collaborationMode?: { settings?: { reasoning_effort?: unknown } } | null;
  } | null;
  if (reading?.thread?.id !== threadId) return 'its app-server did not name the selected conversation';
  const observed = reading.reasoningEffort ?? reading.thread?.reasoningEffort ?? reading.collaborationMode?.settings?.reasoning_effort;
  return observed === effort ? null : 'its app-server did not read back the saved effort';
}

/** The model a Codex line names. A thread started here is the seat's, so it must start on the
 *  line's model: an attached TUI does not change the model of a thread that is already loaded. */
export function codexLineModel(command: string): string | null {
  const words = cliWordList('codex', command);
  if (words === null) return null;
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at]!;
    if (word === '--') return null;
    if (word === '-m' || word === '--model') return words[at + 1] ?? null;
    if (word.startsWith('--model=')) return word.slice('--model='.length) || null;
    if (word.startsWith('-m=')) return word.slice(3) || null;
  }
  return null;
}

/** Starts the seat's thread with its standing instructions and makes it resumable. */
export async function startStandingThread(input: StandingThreadInput): Promise<StandingThread> {
  if (!input.url.startsWith('unix://')) return { ok: false, why: 'the endpoint is not a unix socket' };
  const socket = input.url.slice('unix://'.length);
  const rpc = input.rpc ?? codexRpcSession;
  const started = await rpc(socket, [{
    method: 'thread/start',
    params: {
      developerInstructions: input.instructions,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.model === undefined ? {} : { model: input.model }),
    },
  }], START_TIMEOUT_MS);
  if (!started.ok) return { ok: false, why: started.why };
  const reply = started.replies[0];
  const threadId = reply?.ok === true ? (reply.result as { thread?: { id?: unknown } } | null)?.thread?.id : undefined;
  if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) {
    return { ok: false, why: 'thread/start named no thread' };
  }
  const injected = await rpc(socket, [{
    method: 'thread/inject_items',
    params: { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: STANDING_THREAD_MARK }] }] },
  }], INJECT_TIMEOUT_MS);
  if (!injected.ok) return { ok: false, why: injected.why };
  return { ok: true, threadId };
}

/** Starts a turn on the seat's thread: mail that landed while the seat was being replaced has no
 *  live reader to wake, and a seat on standing rules has no first turn that would find it. */
export async function startStandingTurn(input: { url: string; threadId: string; text: string; rpc?: typeof codexRpcSession }): Promise<{ ok: true } | { ok: false; why: string }> {
  if (!input.url.startsWith('unix://')) return { ok: false, why: 'the endpoint is not a unix socket' };
  const rpc = input.rpc ?? codexRpcSession;
  const started = await rpc(input.url.slice('unix://'.length), [{
    method: 'turn/start',
    params: { threadId: input.threadId, input: [{ type: 'text', text: input.text, text_elements: [] }] },
  }], START_TIMEOUT_MS);
  return started.ok ? { ok: true } : { ok: false, why: started.why };
}
