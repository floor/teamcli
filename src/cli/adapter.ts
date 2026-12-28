// What TeamCLI needs from a CLI: a command line for one turn, and a way to read what it prints.
// An adapter knows nothing about teams, queues or states.
import type { Recipe, Role } from '../config.ts';
import type { HookDetail } from '../state-hooks.ts';
import type { Outcome } from '../store.ts';

/** One turn, as an adapter sees it. */
export interface Launch {
  recipe: Recipe;
  role: Role;
  effort?: string;
  bypass: boolean;
  /** `sandbox`: the CLI's sandbox confines the shell too. `worktree`: only the CLI's own rules. */
  confine?: 'sandbox' | 'worktree';
  cwd: string;
  /** Absolute folders. What a seat may write it may also read. */
  read: string[];
  write: string[];
  /** The repository's own .git, when the seat works in a worktree of it: a commit writes there. */
  gitDir?: string;
  /** Holds the input of the turn, for a CLI that reads its prompt from a file. */
  promptFile: string;
  /** The daemon's socket, so the seat can run `team`. */
  socket: string;
  /** To resume, the id the CLI gave. For a new conversation, one it may take if it lets us choose. */
  conversation: { id: string; resume: boolean };
  /** The value of the recipe's key, for a recipe that names one. */
  key?: string;
  /** The seat's own GitHub key and commit author, when its role or entity names them (design, section 7). */
  github?: string;
  author?: Author;
  /** The seat's own `gh` settings folder, so it never uses the shared login. Confined seats only. */
  ghDir?: string;
}

export interface Author {
  name: string;
  email: string;
}

export interface ContextUsage {
  used: number;
  limit: number;
}

export type RunEvent =
  | { type: 'started'; conversation: string; model: string | null }
  /** `said` is an answer that a later, empty `ended` stands for. */
  | { type: 'activity'; said?: string; toolError?: boolean; contextUsed?: number; contextLimit?: number }
  | { type: 'usage'; window: string; used: number | null; resetsAt: number | null; overage: boolean }
  | { type: 'denied'; tool: string; input: string }
  /** Safe allow-listed mid-turn attention signal (permission/approval/elicitation/auth); never carries prompt text. */
  | { type: 'attention'; detail: HookDetail }
  | { type: 'ended'; outcome: Outcome; text: string; tokens: number; retryable?: false; context?: ContextUsage | null; contextLimit?: number };

export interface CliAdapter {
  command: string;
  /** What a person runs to sign in again, for a CLI on its own account. */
  signIn: string;
  /** An interrupt is proved to keep the conversation, so `send --now` may use it. */
  interrupts: boolean;
  argv(launch: Launch): string[];
  /** Variables for this CLI only, on top of the short list every turn gets. */
  env(launch: Launch): Record<string, string>;
  /** What the CLI reads, when it isn't the plain text. */
  input?(text: string, launch: Launch): string;
  /** The output is one JSON document, read when the process has ended, and not one per line. */
  whole?: true;
  /** The events one line of output holds. A line that says nothing gives none. */
  parse(line: string): RunEvent[];
  /** The same line for a person who follows the work; null when it has nothing to show. */
  show(line: string): string | null;
  /** Whether an error says the conversation to resume does not exist. */
  lostConversation(text: string): boolean;
  /**
   * How to read the account's usage outside a turn, at no cost: the arguments, and the readings in
   * what they print. For a CLI that gives no reading in its turns, so the wall is seen coming.
   */
  usage?: { argv: string[]; parse(text: string): Extract<RunEvent, { type: 'usage' }>[] };
}
