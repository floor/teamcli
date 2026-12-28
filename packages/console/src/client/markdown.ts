// Small, text-safe Markdown renderer for seat turns in chat.
// It builds DOM nodes with textContent only: no innerHTML, no raw HTML passthrough,
// and links only for http(s) URLs. Unknown syntax stays plain text.

import { headingSlug, parseWikiLink } from "./vault";

const SAFE_URL = /^https?:\/\/[^\s<>"']+$/i;

export function safeHref(raw: string): string | null {
  const url = raw.trim();
  return SAFE_URL.test(url) ? url : null;
}

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; text: string; href: string }
  | { kind: "file"; text: string; path: string }
  /** A vault [[wiki link]] (only with the `wiki` option). */
  | { kind: "wiki"; text: string; target: string; heading: string | null };

export type MarkdownOptions = {
  /** Vault notes: [[note]] and [[note|alias]] become links the caller opens. */
  wiki?: boolean;
  /** Heading levels are shifted by this much (the chat uses 2, a note 0). */
  headingOffset?: number;
  /** Headings get unique ids (for a table of contents). */
  headingIds?: boolean;
};

/**
 * A link to a local file (file:///…/AGENTS.md#L3-L11, or a plain path) reads as its file
 * name and line range: "AGENTS.md:3–11". Null for anything else.
 */
export function fileLinkLabel(target: string): { label: string; path: string } | null {
  const raw = target.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^file:/i.test(raw)) return null;
  const [pathPart, hash = ""] = raw.replace(/^file:\/\//i, "").split("#");
  let path = pathPart!;
  try {
    path = decodeURIComponent(path);
  } catch {}
  const name = path.split("/").filter(Boolean).pop();
  if (!name) return null;
  const lines = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(hash);
  const range = lines ? ":" + lines[1] + (lines[2] && lines[2] !== lines[1] ? "–" + lines[2] : "") : "";
  return { label: name + range, path };
}

/** Splits one line of inline Markdown into typed runs (pure, for tests). Bold and italic nest. */
export function parseInline(source: string, options: MarkdownOptions = {}): Inline[] {
  const out: Inline[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) out.push({ kind: "text", text: buffer });
    buffer = "";
  };
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    if (rest[0] === "`") {
      const end = source.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: "code", text: source.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (options.wiki && rest.startsWith("[[")) {
      const wiki = /^\[\[([^\]\n]+)\]\]/.exec(rest);
      if (wiki) {
        const link = parseWikiLink(wiki[1]!);
        flush();
        out.push({ kind: "wiki", text: link.label, target: link.target, heading: link.heading });
        i += wiki[0].length;
        continue;
      }
    }
    if (rest[0] === "[") {
      const match = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest);
      if (match) {
        const href = safeHref(match[2]!);
        const file = href ? null : fileLinkLabel(match[2]!);
        flush();
        out.push(
          href ? { kind: "link", text: match[1]!, href }
            : file ? { kind: "file", text: file.label, path: file.path }
            : { kind: "text", text: match[1]! },
        );
        i += match[0].length;
        continue;
      }
    }
    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const end = source.indexOf(marker, i + 2);
      if (end > i + 2) {
        flush();
        out.push({ kind: "strong", children: parseInline(source.slice(i + 2, end), options) });
        i = end + 2;
        continue;
      }
    }
    if ((rest[0] === "*" || rest[0] === "_") && rest[1] !== " " && rest[1] !== rest[0] && (rest[0] === "*" || i === 0 || /\W/.test(source[i - 1]!))) {
      const end = source.indexOf(rest[0], i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: "em", children: parseInline(source.slice(i + 1, end), options) });
        i = end + 1;
        continue;
      }
    }
    const bare = /^https?:\/\/[^\s<>"')\]]+/i.exec(rest);
    if (bare && (i === 0 || /\s|\(/.test(source[i - 1]!))) {
      flush();
      out.push({ kind: "link", text: bare[0], href: bare[0] });
      i += bare[0].length;
      continue;
    }
    buffer += source[i];
    i++;
  }
  flush();
  return out;
}

function appendRuns(parent: HTMLElement, runs: readonly Inline[]) {
  for (const run of runs) {
    if (run.kind === "text") {
      parent.append(document.createTextNode(run.text));
    } else if (run.kind === "link") {
      const a = document.createElement("a");
      a.href = run.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = run.text;
      parent.append(a);
    } else if (run.kind === "wiki") {
      // Opened by the vault view (click delegation on data-wiki-target); never a navigation.
      const a = document.createElement("a");
      a.href = "#";
      a.className = "markdown__wiki";
      a.dataset.wikiTarget = run.target;
      if (run.heading) a.dataset.wikiHeading = run.heading;
      a.textContent = run.text;
      parent.append(a);
    } else if (run.kind === "file") {
      // A local file: its name and line range, the full path on hover (not a link).
      const el = document.createElement("code");
      el.className = "markdown__file";
      el.textContent = run.text;
      el.title = run.path;
      parent.append(el);
    } else if (run.kind === "strong" || run.kind === "em") {
      const el = document.createElement(run.kind);
      appendRuns(el, run.children);
      parent.append(el);
    } else {
      const el = document.createElement("code");
      el.textContent = run.text;
      parent.append(el);
    }
  }
}

function appendInline(parent: HTMLElement, source: string, options: MarkdownOptions = {}) {
  appendRuns(parent, parseInline(source, options));
}

function appendInlineLines(parent: HTMLElement, lines: string[], options: MarkdownOptions = {}) {
  lines.forEach((line, index) => {
    if (index > 0) parent.append(document.createElement("br"));
    appendInline(parent, line, options);
  });
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const QUOTE = /^\s*>\s?(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/** Renders Markdown text into a fresh container element. */
export function renderMarkdown(text: string, options: MarkdownOptions = {}): HTMLElement {
  const root = document.createElement("div");
  root.className = "markdown";
  const offset = options.headingOffset ?? 2;
  const slugs = new Map<string, number>();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(marker)) {
        code.push(lines[i]!);
        i++;
      }
      i++;
      const pre = document.createElement("pre");
      const el = document.createElement("code");
      el.textContent = code.join("\n");
      pre.append(el);
      root.append(pre);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(6, heading[1]!.length + offset);
      const h = document.createElement("h" + level);
      appendInline(h, heading[2]!, options);
      if (options.headingIds) h.id = headingSlug(h.textContent ?? "", slugs);
      root.append(h);
      i++;
      continue;
    }
    if (RULE.test(line)) {
      root.append(document.createElement("hr"));
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        quoted.push(QUOTE.exec(lines[i]!)![1]!);
        i++;
      }
      const block = document.createElement("blockquote");
      appendInlineLines(block, quoted, options);
      root.append(block);
      continue;
    }
    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = !BULLET.test(line);
      const pattern = ordered ? ORDERED : BULLET;
      const list = document.createElement(ordered ? "ol" : "ul");
      while (i < lines.length && pattern.test(lines[i]!)) {
        const li = document.createElement("li");
        appendInline(li, pattern.exec(lines[i]!)![1]!, options);
        list.append(li);
        i++;
      }
      root.append(list);
      continue;
    }
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !FENCE.test(lines[i]!) &&
      !HEADING.test(lines[i]!) &&
      !BULLET.test(lines[i]!) &&
      !ORDERED.test(lines[i]!) &&
      !QUOTE.test(lines[i]!)
    ) {
      paragraph.push(lines[i]!);
      i++;
    }
    const p = document.createElement("p");
    appendInlineLines(p, paragraph, options);
    root.append(p);
  }
  return root;
}
