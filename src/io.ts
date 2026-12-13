import type { Caller, CallerSources } from './caller.ts';
import { plainLine } from './launch/plain.ts';

// What a command gets from the process, so tests can run one without a process.
export type Io = {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd: string;
  env: Record<string, string | undefined>;
  stdinIsTTY: boolean;
  /** Reads standard input to its end: what a lone `-` means where a body file is taken. Set by
   *  tests; the process's own io leaves it out, and a command reads descriptor 0 instead. */
  stdin?: () => string;
  /** Whether stdout is a terminal: only then does `up` or `add` draw a seat's provisional line.
   *  Absent counts as false — a caller that never reads it may leave it out. */
  stdoutIsTTY?: boolean;
  /** Whether stderr is a terminal: used by `ttyStyle` when colouring stderr diagnostics.
   *  Absent counts as false. */
  stderrIsTTY?: boolean;
  /** Set only by the dispatcher's general door (src/client/general-door.ts) on a run it admitted:
   *  the absolute paths of the verified grant and key, and the grant and client ids that grant
   *  names. `daemon install` records the paths in the service unit, so the service-started run is
   *  admitted through the same door, re-verified at every start; the ids are what an owner-only
   *  write's log credits the write to, so the line names the client and the grant that wrote it,
   *  not the owner whose place the door stands in. Never set from the environment or a command
   *  line. */
  general?: { grant: string; key: string; grantId: string; clientId: string };
  /** Set only by the watch's outbox relay on the run it makes for a confined seat: the operation
   *  that owns a relayed read's hand-over (src/send/read-claim.ts `relayClaimOwner`). A read run
   *  under it makes its claim durable and names this owner, so a cut-off run's messages belong to
   *  its recovery alone. Never set from the environment or a command line. */
  handoverOwner?: string;
  /** E7b revision 3 (carrier 4): a relayed run for an older requester (outbox protocol 1): stamped
   *  mail is left out of what it prints, and one line says how many were left out. */
  legacyRelay?: true;
  /** Set with `handoverOwner`: a read run under it names, just before each stdout write, the ids
   *  of the messages whose bodies that write holds whole, so the relay saves them with it. */
  handedIds?: (ids: readonly string[]) => void;
  // A caller already proved by a trusted runtime boundary (such as the seat-bound MCP server
  // or outbox relay), or injected by a test. Never populated from tool arguments or the environment.
  // Without one, `callerOf(io)` reads the process tree itself.
  caller?: Caller;
  // Set by tests only. A command asks `callerOf(io, session)`, which otherwise reads the
  // processes: these sources stand in for them, asked about the same session, so the placement
  // a test sees is the one the command itself made.
  callerSources?: (session: string | undefined) => CallerSources;
};

// `argv` is what follows the command's name. The result is the exit code.
export type Command = (argv: string[], io: Io) => Promise<number>;

/** The same `io` with both of its writers cleaning what they are given, before the raw writer
 *  writes it: every line the text holds is cleaned with the one cleaning (`plainLine`) and the
 *  text's own line structure — its line breaks and its trailing newline — is kept. A command
 *  takes it once at its entry and writes everything else through it, so nothing that command
 *  writes reaches a terminal uncleaned, whoever built the text.
 *
 *  The one writer that keeps the raw sinks is the progress writer: it draws its own control
 *  bytes (on a TTY a `\r\x1b[K` before each in-place rewrite), and cleaning would strip them;
 *  its text it cleans itself, field by field, before it composes those bytes. The record's
 *  fields are cleaned through `plainLine` either way, so the two never disagree about text.
 *
 *  The cleaning is idempotent — a line already cleaned comes back unchanged — so a value
 *  cleaned at a call site and again here is, in effect, cleaned once. */
export function cleanedIo(io: Io): Io {
  const clean = (text: string): string => text.split('\n').map((line) => plainLine(line)).join('\n');
  return {
    ...io,
    stdout: (text) => io.stdout(clean(text)),
    stderr: (text) => io.stderr(clean(text)),
  };
}
