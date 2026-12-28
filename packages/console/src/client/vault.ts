// Pure read-only Markdown vault model (for client and tests). The server sends the tree
// (folders first, index.md / README.md first, .md only); the client filters it, resolves
// [[wiki links]], and builds breadcrumbs and a table of contents for a note.

export type VaultNode = {
  id: string;
  name: string;
  type: "folder" | "file";
  children?: VaultNode[];
};

/** Every note path in the tree, in tree order. */
export function notePaths(nodes: readonly VaultNode[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly VaultNode[]) => {
    for (const node of list) node.type === "file" ? out.push(node.id) : walk(node.children ?? []);
  };
  walk(nodes);
  return out;
}

/**
 * The tree narrowed to the notes whose path matches the query, with their folders kept
 * (vlist's search plugin cannot filter a tree, so the console does it). Folders that hold a
 * match are listed in `expand`.
 */
export function filterVaultTree(nodes: readonly VaultNode[], query: string): { nodes: VaultNode[]; expand: string[] } {
  const needle = query.trim().toLowerCase();
  if (!needle) return { nodes: [...nodes], expand: [] };
  const expand: string[] = [];
  const walk = (list: readonly VaultNode[]): VaultNode[] => {
    const out: VaultNode[] = [];
    for (const node of list) {
      if (node.type === "file") {
        if (node.id.toLowerCase().includes(needle)) out.push(node);
        continue;
      }
      const children = walk(node.children ?? []);
      if (children.length) {
        expand.push(node.id);
        out.push({ ...node, children });
      }
    }
    return out;
  };
  return { nodes: walk(nodes), expand };
}

/** The folders above a note, outermost first ("a/b/c.md" → ["a", "a/b"]). */
export function ancestorFolders(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** Breadcrumbs from a path: each folder, then the note's title (no ".md"). */
export function breadcrumbs(path: string): { label: string; path: string | null }[] {
  const parts = path.split("/");
  return parts.map((part, i) => ({
    label: i === parts.length - 1 ? part.replace(/\.md$/i, "") : part,
    path: i === parts.length - 1 ? path : null,
  }));
}

/** A [[wiki link]] split into its note, heading and label: [[note#Heading|alias]]. */
export function parseWikiLink(inner: string): { target: string; heading: string | null; label: string } {
  const [left, alias] = inner.split("|", 2) as [string, string | undefined];
  const [target, heading] = left.split("#", 2) as [string, string | undefined];
  const name = target.trim();
  const label = (alias ?? "").trim() || (name ? name.split("/").pop()! : (heading ?? "").trim());
  return { target: name, heading: heading?.trim() || null, label };
}

/**
 * Resolves the note a wiki link names: a sibling next to the linking note, then an
 * exact vault path, then the closest note with that file name. Null when no note matches.
 */
export function resolveWikiTarget(target: string, paths: readonly string[], from: string): string | null {
  const name = target.trim().replace(/^\/+/, "");
  if (!name) return from;
  const wanted = /\.md$/i.test(name) ? name : name + ".md";
  const lower = wanted.toLowerCase();
  const folder = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
  const sibling = paths.find(p => p.toLowerCase() === (folder + wanted).toLowerCase());
  if (sibling) return sibling;
  const exact = paths.find(p => p.toLowerCase() === lower);
  if (exact) return exact;
  const base = lower.split("/").pop()!;
  const matches = paths.filter(p => p.toLowerCase() === base || p.toLowerCase().endsWith("/" + base)
    || (lower.includes("/") && p.toLowerCase().endsWith("/" + lower)));
  if (!matches.length) return null;
  return [...matches].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0]!;
}

/** Front matter (--- … --- at the top) is left out of the rendered note. */
export function stripFrontMatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

// --- Document helpers (frontmatter, flattening, default index, search grouping, relative paths) ---

export type Frontmatter = { created?: string; updated?: string; status?: string };

/** Parses created, updated, and status frontmatter fields and strips the frontmatter block. */
export function parseFrontmatter(source: string): { frontmatter: Frontmatter; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(source);
  if (!match) return { frontmatter: {}, content: source };
  const meta: Frontmatter = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const [key, ...rest] = line.split(":");
    const value = rest.join(":").trim().replace(/^["']|["']$/g, "");
    const name = (key ?? "").trim();
    if (!value) continue;
    if (name === "created") meta.created = value;
    if (name === "updated") meta.updated = value;
    if (name === "status") meta.status = value;
  }
  return { frontmatter: meta, content: source.slice(match[0].length) };
}

/** Every note in tree order, with its name (no ".md"), for prev / next navigation. */
export function flattenNotes(nodes: readonly VaultNode[]): { path: string; name: string }[] {
  return notePaths(nodes).map(path => ({ path, name: noteTitle(path) }));
}

/** A note's title from its path ("a/b/install.md" → "install"). */
export function noteTitle(path: string): string {
  return (path.split("/").pop() ?? "").replace(/\.md$/i, "") || "Untitled";
}

/** A folder's index.md, else its README.md. */
export function folderIndex(folder: string, paths: readonly string[]): string | null {
  const prefix = folder ? folder.replace(/\/+$/, "") + "/" : "";
  const inFolder = (name: string) => paths.find(p => p.toLowerCase() === (prefix + name).toLowerCase()) ?? null;
  return inFolder("index.md") ?? inFolder("readme.md");
}

/** The root index / README, else the first folder's index note. */
export function defaultNote(nodes: readonly VaultNode[]): string | null {
  const isIndex = (node: VaultNode) => node.type === "file" && /^(index|readme)\.md$/i.test(node.name);
  const root = nodes.find(isIndex);
  if (root) return root.id;
  for (const node of nodes) {
    if (node.type !== "folder") continue;
    const child = (node.children ?? []).find(isIndex);
    if (child) return child.id;
  }
  return null;
}

/**
 * Resolves a note or folder path: an existing note resolves to itself; a folder (or missing
 * README / index) resolves to the folder's index note. Null when nothing matches.
 */
export function resolveDocPath(docPath: string, paths: readonly string[]): string | null {
  const path = docPath.replace(/^\/+|\/+$/g, "");
  if (/\.md$/i.test(path)) {
    const exact = paths.find(p => p.toLowerCase() === path.toLowerCase());
    if (exact) return exact;
    const index = /^(.+)\/(readme|index)\.md$/i.exec(path);
    return index ? folderIndex(index[1]!, paths) : null;
  }
  return folderIndex(path, paths) ?? (paths.find(p => p.toLowerCase() === (path + ".md").toLowerCase()) ?? null);
}

export type VaultSearchHit = { path: string; line: number; text: string };
export type VaultSearchResult = { path: string; title: string; snippet: string };

/** Groups server search hits (name match plus up to 3 lines per note) into one result per note. */
export function groupSearchHits(hits: readonly VaultSearchHit[]): VaultSearchResult[] {
  const byPath = new Map<string, VaultSearchResult>();
  for (const hit of hits) {
    const result = byPath.get(hit.path) ?? { path: hit.path, title: noteTitle(hit.path), snippet: "" };
    if (!result.snippet && hit.line > 0) result.snippet = hit.text.trim();
    byPath.set(hit.path, result);
  }
  return [...byPath.values()];
}

/** Resolves a relative link path against the note that holds it. */
export function resolveRelativePath(currentPath: string, relativePath: string): string {
  let rel = relativePath.split("#")[0]!.split("?")[0]!;
  try { rel = decodeURIComponent(rel); } catch { /* keep it as written */ }
  if (!currentPath || rel.startsWith("/")) return rel.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = currentPath.split("/");
  segments.pop();
  for (const part of rel.split("/").filter(Boolean)) {
    if (part === "..") segments.pop();
    else if (part !== ".") segments.push(part);
  }
  return segments.join("/");
}

/** A heading's anchor id (GitHub style), unique within the note. */
export function headingSlug(text: string, used: Map<string, number>): string {
  const base = text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-") || "section";
  const count = used.get(base) ?? 0;
  used.set(base, count + 1);
  return count ? base + "-" + count : base;
}
