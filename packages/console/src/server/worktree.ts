// Shows a local seat's worktree branch and diff summary (`git diff --shortstat`).
// Fixed argv, no shell; the folder comes from CLI status and must be an absolute path.
import { isAbsolute } from "node:path";

export type WorktreeInfo = {
  branch: string | null;
  files: number;
  insertions: number;
  deletions: number;
};

export const EMPTY_WORKTREE: WorktreeInfo = { branch: null, files: 0, insertions: 0, deletions: 0 };

export function parseShortstat(stdout: string): Omit<WorktreeInfo, "branch"> {
  const num = (re: RegExp) => Number(re.exec(stdout)?.[1] ?? 0) || 0;
  return {
    files: num(/(\d+) files? changed/),
    insertions: num(/(\d+) insertions?\(\+\)/),
    deletions: num(/(\d+) deletions?\(-\)/),
  };
}

async function git(folder: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-C", folder, ...args], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  const timer = setTimeout(() => proc.kill(), 5_000);
  try {
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) throw new Error("git exited with code " + code);
    return stdout;
  } finally { clearTimeout(timer); }
}

/**
 * Lists a seat's tracked paths via read-only `git ls-files` inside its worktree.
 * Paths only, never file contents.
 */
export const TRACKED_FILES_MAX = 5000;
export type TrackedFiles = { paths: string[]; truncated: boolean };
export const EMPTY_FILES: TrackedFiles = { paths: [], truncated: false };

export function parseLsFiles(stdout: string, max = TRACKED_FILES_MAX): TrackedFiles {
  const all = stdout.split("\0").filter(path => path.length > 0);
  return { paths: all.slice(0, max), truncated: all.length > max };
}

const filesCache = new Map<string, { at: number; files: Promise<TrackedFiles> }>();

export function readTrackedFiles(folder: string): Promise<TrackedFiles> {
  if (!isAbsolute(folder) || folder.includes("\0")) return Promise.resolve(EMPTY_FILES);
  const hit = filesCache.get(folder);
  if (hit && Date.now() - hit.at < 30_000) return hit.files;
  const files = git(folder, ["ls-files", "-z"]).then(stdout => parseLsFiles(stdout), () => EMPTY_FILES);
  if (filesCache.size >= 50 && !filesCache.has(folder)) {
    const first = filesCache.keys().next().value;
    if (first !== undefined) filesCache.delete(first);
  }
  filesCache.set(folder, { at: Date.now(), files });
  return files;
}

const cache = new Map<string, { at: number; info: Promise<WorktreeInfo> }>();

export function readWorktree(folder: string): Promise<WorktreeInfo> {
  if (!isAbsolute(folder) || folder.includes("\0")) return Promise.resolve(EMPTY_WORKTREE);
  const hit = cache.get(folder);
  if (hit && Date.now() - hit.at < 15_000) return hit.info;
  const info = (async () => {
    try {
      const [branchOut, statOut] = await Promise.all([
        git(folder, ["rev-parse", "--abbrev-ref", "HEAD"]),
        git(folder, ["diff", "--shortstat", "HEAD"]),
      ]);
      const branch = branchOut.trim();
      return { branch: branch && branch !== "HEAD" ? branch : null, ...parseShortstat(statOut) };
    } catch {
      return EMPTY_WORKTREE;
    }
  })();
  cache.set(folder, { at: Date.now(), info });
  return info;
}
