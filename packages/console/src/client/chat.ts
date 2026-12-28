// Seat pane rendered as a conversation: oldest first, combining log turns,
// owner sends, and messages to the owner inbox with muted event lines between them.
import type { InboxMessage, TeamInbox } from "../server/inbox";
import type { LogSnapshotEntry, Seat } from "../server/team1";

export type ChatRole = "seat" | "owner";

export type ChatMessage = {
  type: "message";
  key: string;
  role: ChatRole;
  text: string;
  at: string | null;
  /** "inbox" for a seat's message to the owner inbox, "log" for a turn, "send" for a local send. */
  source: "log" | "inbox" | "send";
  /** Files of a send still pending in this tab before the CLI copy arrives. */
  attachments?: readonly { name: string; size: number }[];
};

export type ChatEventKind = "started" | "worked" | "failed" | "queued" | "notice" | "error";

export type ChatEvent = {
  type: "event";
  key: string;
  kind: ChatEventKind;
  text: string;
  at: string | null;
};

export type ChatItem = ChatMessage | ChatEvent;

export type LocalSend = {
  text: string;
  at: string;
  notice: string;
  failed?: boolean;
  /** Files confirmed by the server for this send (names and sizes only). */
  attachments?: { name: string; size: number }[];
};

function allMessages(groups: { needsAction: InboxMessage[]; unreadNotice: InboxMessage[]; answered: InboxMessage[]; handled: InboxMessage[] }) {
  return [...groups.needsAction, ...groups.unreadNotice, ...groups.answered, ...groups.handled];
}

const normalize = (text: string) => text.trim().replace(/\s+/g, " ");

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const total = Math.round(ms / 1000);
  if (total < 60) return total + "s";
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return minutes + "m " + seconds + "s";
  const hours = Math.floor(minutes / 60);
  return hours + "h " + (minutes % 60) + "m";
}

export function formatRelative(at: string | null, now = Date.now()): string {
  if (!at) return "";
  const t = Date.parse(at);
  if (Number.isNaN(t)) return "";
  const diff = Math.max(0, now - t);
  const s = Math.floor(diff / 1000);
  if (s < 45) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return Math.max(1, m) + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  const d = Math.floor(h / 24);
  return d + "d ago";
}

type Timed = { item: ChatItem; t: number; order: number };

/** An answer with nothing to read: empty, or just the seat's own name or address. */
export function isEmptyAnswer(text: string, seat: Pick<Seat, "seat" | "team" | "machine">): boolean {
  const value = text.trim().toLowerCase();
  if (!value) return true;
  const names = [seat.seat, seat.seat + "@" + seat.team, seat.seat + "@" + seat.team + "@" + seat.machine].map(n => n.toLowerCase());
  return names.includes(value);
}

export function buildConversation(options: {
  seat: Pick<Seat, "seat" | "team" | "machine">;
  entries: readonly LogSnapshotEntry[];
  inboxTeams: readonly TeamInbox[];
  localSends: readonly LocalSend[];
}): ChatItem[] {
  const { seat } = options;
  const address = seat.seat + "@" + seat.team;
  const team = options.inboxTeams.find(t => t.machine === seat.machine && t.team === seat.team);
  const timed: Timed[] = [];
  let order = 0;
  const push = (item: ChatItem, at: string | null, nudge = 0) => {
    const t = at ? Date.parse(at) : NaN;
    timed.push({ item, t: Number.isNaN(t) ? NaN : t + nudge, order: order++ });
  };

  options.entries.forEach((entry, index) => {
    const id = String(entry.id ?? "i" + index);
    const startAt = entry.startedAt ?? entry.at;
    // One muted summary line per turn, after the answer. A turn with
    // no answer (empty, or only the seat's own address) shows just that line.
    if (!isEmptyAnswer(entry.text, seat)) {
      push({ type: "message", key: "log:" + id, role: "seat", text: entry.text, at: entry.endedAt ?? entry.at, source: "log" }, startAt ?? entry.at);
    } else if (!entry.endedAt && !(entry.outcome && entry.outcome !== "done")) {
      return;
    }
    const failed = entry.outcome && entry.outcome !== "done";
    if (failed) {
      push({ type: "event", key: "end:" + id, kind: "failed", text: "Failed · " + entry.outcome, at: entry.endedAt ?? null }, startAt ?? entry.at, 1);
    } else if (entry.endedAt && startAt) {
      const took = formatDuration(Date.parse(entry.endedAt) - Date.parse(startAt));
      if (took) push({ type: "event", key: "end:" + id, kind: "worked", text: "Worked for " + took, at: entry.endedAt }, startAt, 1);
    }
  });

  const ownerTexts = new Map<string, ChatMessage>();
  if (team) {
    const seatInbox = team.seats.find(s => s.seat === seat.seat || s.address === address);
    if (seatInbox) {
      for (const message of allMessages(seatInbox.groups)) {
        if (message.kind !== "owner") continue;
        const key = "owner:" + (message.id ?? message.at ?? message.text.slice(0, 32));
        const item: ChatMessage = { type: "message", key, role: "owner", text: message.text, at: message.at, source: "send" };
        // team1's copy ends with its "Attachments:" list; the tab's own send does not.
        ownerTexts.set(normalize(splitAttachments(message.text).body), item);
        push(item, message.at);
        if (message.task) {
          push({ type: "event", key: key + ":queued", kind: "queued", text: message.done ? "Task done" : "Task queued", at: message.at }, message.at, 0.5);
        }
      }
    }
    for (const message of allMessages(team.owner)) {
      if (message.from !== address || message.kind === "notice") continue;
      push({
        type: "message",
        key: "reply:" + (message.id ?? message.at ?? message.text.slice(0, 32)),
        role: "seat",
        text: message.text,
        at: message.at,
        source: "inbox",
      }, message.at);
    }
  }

  options.localSends.forEach((send, index) => {
    const known = ownerTexts.get(normalize(send.text));
    const at = known?.at ?? send.at;
    if (!known) {
      push({
        type: "message",
        key: "local:" + index + ":" + send.at,
        role: "owner",
        text: send.text,
        at: send.at,
        source: "send",
        ...(send.attachments?.length ? { attachments: send.attachments } : {}),
      }, send.at);
    }
    push({
      type: "event",
      key: "notice:" + index + ":" + send.at,
      kind: send.failed ? "error" : "notice",
      text: send.notice,
      at: send.at,
    }, at, 0.25);
  });

  // Oldest first; items without a time keep their place after timed ones.
  return timed
    .sort((a, b) => {
      const aHas = !Number.isNaN(a.t);
      const bHas = !Number.isNaN(b.t);
      if (aHas && bHas && a.t !== b.t) return a.t - b.t;
      if (aHas !== bHas) return aHas ? -1 : 1;
      return a.order - b.order;
    })
    .map(({ item }) => item);
}

/** The chat header: the seat's current task (latest task or owner-inbox message). */
export function chatTitle(
  seat: Pick<Seat, "seat" | "team" | "machine" | "name">,
  inboxTeams: readonly TeamInbox[],
): string {
  const fallback = seat.name ? seat.name + " · " + seat.team : seat.seat + "@" + seat.team;
  const team = inboxTeams.find(t => t.machine === seat.machine && t.team === seat.team);
  const seatInbox = team?.seats.find(s => s.seat === seat.seat);
  if (!seatInbox) return fallback;
  const owner = allMessages(seatInbox.groups)
    .filter(m => m.kind === "owner" && m.text.trim())
    .sort((a, b) => (Date.parse(b.at ?? "") || 0) - (Date.parse(a.at ?? "") || 0));
  const latest = owner.find(m => m.task) ?? owner[0];
  if (!latest) return fallback;
  const firstLine = latest.text.trim().split("\n")[0]!.replace(/^#+\s*/, "").trim();
  return firstLine.length > 90 ? firstLine.slice(0, 88).trimEnd() + "…" : firstLine || fallback;
}

/** The first-pass footer line (kept for the unused first-pass pane until the review). */
export function chatFooterParts(seat: Pick<Seat, "team" | "machine" | "model" | "state" | "waiting">): string[] {
  const state = seat.waiting > 0 ? seat.state + " · " + seat.waiting + " waiting" : seat.state;
  return [seat.team, seat.machine, seat.model ?? null, state].filter((part): part is string => Boolean(part));
}

/** Model and effort, read only, on the right of the composer. */
export function composerModelLabel(seat: Pick<Seat, "model" | "effort">): string {
  return [seat.model, seat.effort].filter(Boolean).join(" · ");
}

/** "+281 -47" for the changes chip, or null when the worktree is clean. */
export function changesLabel(info: { insertions: number; deletions: number; files: number } | null): string | null {
  if (!info || (info.insertions === 0 && info.deletions === 0 && info.files === 0)) return null;
  return "+" + info.insertions + " -" + info.deletions;
}

/** The composer text for "reply": the answer quoted as Markdown, then a blank line. */
export function quoteForReply(text: string): string {
  const lines = text.trim().split("\n").slice(0, 12).map(line => "> " + line);
  return lines.join("\n") + "\n\n";
}

/** A file size in plain words ("12 KB", "3.4 MB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
}

/**
 * The CLI ends a message with files with a blank line, "Attachments:", then one line per
 * file "- <name> (<size> bytes): <absolute path>". The chat shows the names and sizes only; the
 * path in the text is never read, linked or loaded.
 */
export function splitAttachments(text: string): { body: string; files: { name: string; size: number }[] } {
  const match = /\n\nAttachments:\n((?:- .+ \(\d+ bytes\): .+(?:\n|$))+)\s*$/.exec(text);
  if (!match) return { body: text, files: [] };
  const files = match[1]!.split("\n").flatMap(line => {
    const file = /^- (.+) \((\d+) bytes\): .+$/.exec(line);
    return file ? [{ name: file[1]!, size: Number(file[2]) }] : [];
  });
  return { body: text.slice(0, match.index), files };
}

/** An Ask has no CLI flag; the message starts with "Question:". */
const QUESTION_PREFIX = /^\s*question:\s*/i;
export function askText(text: string): string {
  return QUESTION_PREFIX.test(text) ? text : "Question: " + text.trimStart();
}
/** An owner message sent as an Ask: the text after the prefix, or null for any other message. */
export function questionBody(text: string): string | null {
  return QUESTION_PREFIX.test(text) ? text.replace(QUESTION_PREFIX, "") : null;
}

/** Enter sends; Shift+Enter (and IME composition) keeps typing. */
export function isSendKey(event: Pick<KeyboardEvent, "key" | "shiftKey" | "isComposing" | "altKey">): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.altKey;
}
