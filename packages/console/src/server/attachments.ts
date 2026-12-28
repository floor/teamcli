// Stages uploaded attachments as private regular files, passes their paths to `send --attach`
// (which stores its own copy), and cleans up the staging directory afterward. Paths come only
// from staged uploads, never from message text.
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ATTACH_MAX_FILES = 10;
export const ATTACH_MAX_BYTES = 20 * 1024 * 1024;

/** One plain file name: no folders, no leading dot, no control characters, at most 120 characters. */
export function safeAttachmentName(raw: string, index: number): string {
  const base = String(raw ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(-120);
  return cleaned || "attachment-" + (index + 1);
}

export type AttachmentUpload = { name: string; size: number; bytes: () => Promise<ArrayBuffer> };

/** Checks the uploads against 1.0's limits; returns a plain reason, or null when fine. */
export function attachmentProblem(files: readonly { size: number }[]): string | null {
  if (files.length > ATTACH_MAX_FILES) return "At most " + ATTACH_MAX_FILES + " files a message";
  if (files.some(file => file.size > ATTACH_MAX_BYTES)) return "Each file must be 20 MiB or less";
  if (files.some(file => file.size === 0)) return "A file is empty";
  return null;
}

/** Writes the uploads to a fresh private folder; `cleanup` removes it. Unique names inside it. */
export async function stageAttachments(files: readonly AttachmentUpload[]): Promise<{ paths: string[]; cleanup: () => Promise<void> }> {
  const problem = attachmentProblem(files);
  if (problem) throw new Error(problem);
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "teamcli-console-attach-"));
  await chmod(dir, 0o700);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const used = new Set<string>();
    const paths: string[] = [];
    for (let i = 0; i < files.length; i++) {
      let name = safeAttachmentName(files[i]!.name, i);
      while (used.has(name.toLowerCase())) name = (i + 1) + "-" + name;
      used.add(name.toLowerCase());
      const path = join(dir, name);
      const bytes = await files[i]!.bytes();
      if (bytes.byteLength > ATTACH_MAX_BYTES) throw new Error("Each file must be 20 MiB or less");
      await writeFile(path, new Uint8Array(bytes), { mode: 0o600, flag: "wx" });
      paths.push(path);
    }
    return { paths, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export type SentAttachment = { name: string; originalName: string; path: string; size: number; sha256: string };

/** `team1 send --json`: its message and its attachments (name, size, sha256; paths kept server side). */
export function parseSendJson(stdout: string): { message: string; attachments: SentAttachment[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { message: stdout.trim(), attachments: [] };
  }
  const raw = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  const list = Array.isArray(raw.attachments) ? raw.attachments : [];
  const attachments = list.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const a = item as Record<string, unknown>;
    if (typeof a.name !== "string" || typeof a.size !== "number") return [];
    return [{
      name: a.name,
      originalName: typeof a.originalName === "string" ? a.originalName : a.name,
      path: typeof a.path === "string" ? a.path : "",
      size: a.size,
      sha256: typeof a.sha256 === "string" ? a.sha256 : "",
    }];
  });
  const message = typeof raw.message === "string" ? raw.message
    : attachments.length ? "Message sent with " + attachments.length + (attachments.length === 1 ? " file" : " files")
      : "Message sent";
  return { message, attachments };
}
