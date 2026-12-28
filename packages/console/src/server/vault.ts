// Read-only Markdown vault browser confined to an explicitly configured CONSOLE_VAULTS_ROOT.
// Disabled unless configured: no "..", no absolute note paths, no symlinks followed, hidden
// entries (.git, dotfiles) skipped, and .md files only.
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

/** Configured absolute vault root from explicit option or CONSOLE_VAULTS_ROOT; null when disabled. */
export function vaultsRoot(explicit?: string | null): string | null {
  const raw = explicit !== undefined ? explicit : process.env.CONSOLE_VAULTS_ROOT;
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!isAbsolute(trimmed)) throw new Error("CONSOLE_VAULTS_ROOT must be an absolute path");
  return resolve(trimmed);
}
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$/;
export const NOTE_MAX_BYTES = 2 * 1024 * 1024;
export const TREE_MAX_ENTRIES = 20_000;

export type VaultNode = {
  /** The path inside the vault ("decisions/owner.md"); folders have no trailing slash. */
  id: string;
  name: string;
  type: "folder" | "file";
  children?: VaultNode[];
};

export type VaultNote = { vault: string; path: string; text: string; modifiedAt: string };
export type VaultSearchHit = { path: string; line: number; text: string };

export function validVaultName(name: string): boolean {
  return NAME.test(name) && !name.includes("..");
}

/** A vault-relative note path: plain segments, no "." or "..", no hidden segment, ends in .md. */
export function validNotePath(path: string): boolean {
  if (typeof path !== "string" || !path || path.length > 1024 || path.includes("\0") || path.includes("\\")) return false;
  if (path.startsWith("/")) return false;
  const parts = path.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.startsWith("."))) return false;
  return /\.md$/i.test(path);
}

const isPinned = (name: string) => /^(index|readme)\.md$/i.test(name);
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

/** Folders first, then files, alphabetically; index.md and README.md first among the files. */
export function sortNodes(nodes: VaultNode[]): VaultNode[] {
  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    if (a.type === "file") {
      const pa = isPinned(a.name), pb = isPinned(b.name);
      if (pa !== pb) return pa ? -1 : 1;
    }
    return byName(a.name, b.name);
  });
}

async function vaultDir(vault: string, explicitRoot?: string | null): Promise<string> {
  if (!validVaultName(vault)) throw new Error("Unknown vault");
  const configured = vaultsRoot(explicitRoot);
  if (!configured) throw new Error("Vaults are disabled");
  const root = await realpath(configured);
  const dir = join(root, vault);
  const info = await lstat(dir).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) throw new Error("Unknown vault");
  return dir;
}

export async function listVaults(explicitRoot?: string | null): Promise<string[]> {
  const configured = vaultsRoot(explicitRoot);
  if (!configured) return [];
  const entries = await readdir(configured, { withFileTypes: true }).catch(() => []);
  return entries
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && validVaultName(entry.name))
    .map(entry => entry.name)
    .sort(byName);
}

export async function readVaultTree(vault: string, explicitRoot?: string | null): Promise<{ nodes: VaultNode[]; truncated: boolean }> {
  const dir = await vaultDir(vault, explicitRoot);
  let count = 0;
  let truncated = false;
  const walk = async (abs: string, rel: string): Promise<VaultNode[]> => {
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    const nodes: VaultNode[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (count >= TREE_MAX_ENTRIES) { truncated = true; break; }
      const id = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        count++;
        const children = await walk(join(abs, entry.name), id);
        if (children.length) nodes.push({ id, name: entry.name, type: "folder", children });
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        count++;
        nodes.push({ id, name: entry.name, type: "file" });
      }
    }
    return sortNodes(nodes);
  };
  const nodes = await walk(dir, "");
  return { nodes, truncated };
}

/** The note's absolute path, after checking every segment on disk is a plain folder or file. */
async function notePath(vault: string, path: string, explicitRoot?: string | null): Promise<string> {
  if (!validNotePath(path)) throw new Error("Not a note");
  const dir = await vaultDir(vault, explicitRoot);
  let abs = dir;
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    abs = join(abs, parts[i]!);
    const info = await lstat(abs).catch(() => null);
    const last = i === parts.length - 1;
    if (!info || info.isSymbolicLink() || (last ? !info.isFile() : !info.isDirectory())) throw new Error("Not a note");
  }
  if (!abs.startsWith(dir + sep)) throw new Error("Not a note");
  return abs;
}

export async function readVaultNote(vault: string, path: string, explicitRoot?: string | null): Promise<VaultNote> {
  const abs = await notePath(vault, path, explicitRoot);
  const info = await lstat(abs);
  if (info.size > NOTE_MAX_BYTES) throw new Error("Note too large");
  return { vault, path, text: await readFile(abs, "utf8"), modifiedAt: info.mtime.toISOString() };
}

/** Full-text search across a vault's notes: name matches first, then matching lines. */
export function searchNoteText(path: string, text: string, query: string, limit: number): VaultSearchHit[] {
  const needle = query.toLowerCase();
  const hits: VaultSearchHit[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && hits.length < limit; i++) {
    if (lines[i]!.toLowerCase().includes(needle)) hits.push({ path, line: i + 1, text: lines[i]!.trim().slice(0, 200) });
  }
  return hits;
}

export async function searchVault(
  vault: string,
  query: string,
  limit = 100,
  explicitRoot?: string | null,
): Promise<VaultSearchHit[]> {
  const q = query.trim();
  if (q.length < 2 || q.length > 200) return [];
  const { nodes } = await readVaultTree(vault, explicitRoot);
  const files: string[] = [];
  const collect = (list: VaultNode[]) => {
    for (const node of list) node.type === "file" ? files.push(node.id) : collect(node.children ?? []);
  };
  collect(nodes);
  const needle = q.toLowerCase();
  const hits: VaultSearchHit[] = files.filter(f => f.toLowerCase().includes(needle)).slice(0, limit)
    .map(path => ({ path, line: 0, text: "" }));
  for (const path of files) {
    if (hits.length >= limit) break;
    const note = await readVaultNote(vault, path, explicitRoot).catch(() => null);
    if (note) hits.push(...searchNoteText(path, note.text, q, Math.min(3, limit - hits.length)));
  }
  return hits;
}

/** A recursive watch on one vault; calls back with the changed vault-relative path (debounced). */
export async function watchVault(
  vault: string,
  onChange: (paths: string[]) => void,
  explicitRoot?: string | null,
): Promise<() => void> {
  const dir = await vaultDir(vault, explicitRoot);
  let pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watcher: FSWatcher | null = watch(dir, { recursive: true }, (_event, file) => {
    const rel = typeof file === "string" ? file.split(sep).join("/") : "";
    if (!rel || rel.split("/").some(part => part.startsWith("."))) return;
    pending.add(rel);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const paths = [...pending];
      pending = new Set();
      onChange(paths);
    }, 300);
  });
  return () => {
    if (timer) clearTimeout(timer);
    watcher?.close();
    watcher = null;
  };
}
