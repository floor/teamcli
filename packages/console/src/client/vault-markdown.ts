// Renders a Markdown vault note as safe HTML using marked with a custom renderer
// (heading ids, internal links, highlight.js code blocks, and [[wiki links]]).
//
// Pure (no DOM), so it is tested as strings. Safe by construction: raw HTML in a note is shown as
// text, every value is escaped, and only http(s), mailto and the vault's own notes become links.
// The note pane still runs the result through `allowedTag` / `allowedAttribute` in an inert
// document before any of it reaches the page.
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";
import hljs from "highlight.js/lib/core";

// Register commonly used languages (keep bundle small, highlight.js core only).
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import css from "highlight.js/lib/languages/css";
import scss from "highlight.js/lib/languages/scss";
import xml from "highlight.js/lib/languages/xml";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import shell from "highlight.js/lib/languages/shell";
import yaml from "highlight.js/lib/languages/yaml";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import kotlin from "highlight.js/lib/languages/kotlin";
import diff from "highlight.js/lib/languages/diff";
import nginx from "highlight.js/lib/languages/nginx";
import properties from "highlight.js/lib/languages/properties";

import {
  headingSlug,
  parseFrontmatter,
  parseWikiLink,
  resolveDocPath,
  resolveRelativePath,
  resolveWikiTarget,
  type Frontmatter,
} from "./vault";

hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("css", css);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("json", json);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("md", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("nginx", nginx);
hljs.registerLanguage("properties", properties);

/** Heading ids carry a prefix so a note can never take an id the console uses. */
export const NOTE_ID_PREFIX = "note-";

/** Escape HTML special characters for safe insertion. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The id a heading (or a link's #heading) gets in the note pane. */
export function noteHeadingId(text: string, used: Map<string, number> = new Map()): string {
  return NOTE_ID_PREFIX + headingSlug(text, used);
}

type RenderContext = { path: string; paths: readonly string[]; used: Map<string, number> };
let context: RenderContext = { path: "", paths: [], used: new Map() };

type WikiToken = Tokens.Generic & { type: "wiki"; target: string; heading: string | null; text: string };

/** [[note]], [[note|alias]], [[note#heading]], [[#heading]]: a note of this vault. */
const wikiLink: TokenizerAndRendererExtension = {
  name: "wiki",
  level: "inline",
  start: src => {
    const at = src.indexOf("[[");
    return at < 0 ? undefined : at;
  },
  tokenizer(src) {
    const match = /^\[\[([^\[\]\n]+)\]\]/.exec(src);
    if (!match) return undefined;
    const link = parseWikiLink(match[1]!);
    return { type: "wiki", raw: match[0], target: link.target, heading: link.heading, text: link.label } satisfies WikiToken;
  },
  renderer(token) {
    const { target, heading, text } = token as WikiToken;
    const resolved = resolveWikiTarget(target, context.paths, context.path);
    return internalLink(resolved, heading, escapeHtml(text), "markdown__wiki", target || "#" + (heading ?? ""));
  },
};

/** A link to a note of this vault: opened in the tree, never followed by the browser. */
function internalLink(target: string | null, heading: string | null, html: string, extraClass: string, wanted: string): string {
  const classes = ["docs-internal-link", extraClass].filter(Boolean);
  if (!target) {
    classes.push("docs-internal-link--missing");
    return `<a href="#" class="${classes.join(" ")}" title="${escapeHtml("No note " + wanted)}">${html}</a>`;
  }
  const headingAttr = heading ? ` data-heading="${escapeHtml(heading)}"` : "";
  return `<a href="#" class="${classes.join(" ")}" data-doc-path="${escapeHtml(target)}"${headingAttr} title="${escapeHtml(target)}">${html}</a>`;
}

/** The plain text of inline tokens (for a heading's id). */
function plainText(tokens: readonly Tokens.Generic[] | undefined): string {
  if (!tokens?.length) return "";
  return tokens.map(t => (t.tokens?.length ? plainText(t.tokens) : String(t.text ?? ""))).join("");
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Configure marked renderer: heading ids, safe link handling, highlighted code. */
const notes = new Marked({
  gfm: true,
  breaks: false,
  extensions: [wikiLink],
  renderer: {
    // Add IDs to headings for anchor links
    heading({ tokens, depth }) {
      const id = noteHeadingId(plainText(tokens), context.used);
      return `<h${depth} id="${escapeHtml(id)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
    },

    // Make links that point to vault notes / folders navigable internally
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      const url = (href ?? "").trim();

      // External links open in new tab
      if (/^https?:\/\//i.test(url)) {
        return `<a href="${escapeHtml(url)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
      }
      if (/^mailto:/i.test(url)) return `<a href="${escapeHtml(url)}"${titleAttr}>${text}</a>`;

      // Anchor-only links scroll the note (the console's own URL lives in the hash)
      if (url.startsWith("#")) {
        let anchor = url.slice(1);
        try { anchor = decodeURIComponent(anchor); } catch { /* as written */ }
        return `<a href="#" class="docs-anchor-link" data-heading="${escapeHtml(anchor)}"${titleAttr}>${text}</a>`;
      }

      // Any other scheme (javascript:, data:, file:, …) is not a link here
      if (!url || SCHEME.test(url)) return `<span class="docs-link-text">${text}</span>`;

      // All other relative links are internal note navigation
      const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : "";
      let heading: string | null = null;
      if (hash) {
        try { heading = decodeURIComponent(hash); } catch { heading = hash; }
      }
      const resolved = resolveDocPath(resolveRelativePath(context.path, url), context.paths);
      return internalLink(resolved, heading, text, "", url);
    },

    // No embeds: an image is its alt text (a link when it is on the web)
    image({ href, text }) {
      const label = escapeHtml(text || "image");
      const url = (href ?? "").trim();
      if (/^https?:\/\//i.test(url)) {
        return `<a href="${escapeHtml(url)}" class="docs-image-link" target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
      return `<span class="docs-image-link">${label}</span>`;
    },

    // Raw HTML in a note is shown as text (comments are left out)
    html({ text }) {
      return /^\s*<!--[\s\S]*-->\s*$/.test(text) ? "" : escapeHtml(text);
    },

    // Syntax-highlighted fenced code blocks
    code({ text, lang }) {
      const language = (lang || "").trim().split(/\s+/)[0] ?? "";
      let highlighted: string;
      if (language && hljs.getLanguage(language)) {
        try {
          highlighted = hljs.highlight(text, { language }).value;
        } catch {
          highlighted = escapeHtml(text);
        }
      } else if (language) {
        // Unknown language — try auto-detect
        try {
          highlighted = hljs.highlightAuto(text).value;
        } catch {
          highlighted = escapeHtml(text);
        }
      } else {
        highlighted = escapeHtml(text);
      }
      const langClass = language ? ` class="hljs language-${escapeHtml(language)}"` : ` class="hljs"`;
      return `<pre><code${langClass}>${highlighted}</code></pre>\n`;
    },
  },
});

export type RenderedNote = { html: string; frontmatter: Frontmatter };

/** Renders a note as HTML with parsed frontmatter (pure string transform). */
export function renderNoteHtml(source: string, options: { path: string; paths: readonly string[] }): RenderedNote {
  const { frontmatter, content } = parseFrontmatter(source || "");
  context = { path: options.path, paths: options.paths, used: new Map() };
  try {
    return { html: notes.parse(content, { async: false }), frontmatter };
  } finally {
    context = { path: "", paths: [], used: new Map() };
  }
}

// --- The allowlist the note pane keeps (everything else is dropped in an inert document) ---

const TAGS = new Set([
  "a", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote",
  "pre", "code", "span", "strong", "em", "del", "s", "table", "thead", "tbody", "tr", "th", "td",
  "input", "sup", "sub",
]);
const COMMON_ATTRS = new Set(["class", "title"]);

/** A tag the note pane keeps. */
export function allowedTag(tag: string): boolean {
  return TAGS.has(tag.toLowerCase());
}

/** An attribute the note pane keeps on a tag, given its value. */
export function allowedAttribute(tag: string, name: string, value: string): boolean {
  const t = tag.toLowerCase();
  const n = name.toLowerCase();
  if (COMMON_ATTRS.has(n)) return true;
  if (/^h[1-6]$/.test(t) && n === "id") return value.startsWith(NOTE_ID_PREFIX);
  if (t === "a") {
    if (n === "href") return value === "#" || /^(https?:\/\/|mailto:)/i.test(value);
    if (n === "target") return value === "_blank";
    if (n === "rel") return value === "noopener noreferrer";
    return n === "data-doc-path" || n === "data-heading";
  }
  if (t === "input") return (n === "type" && value === "checkbox") || n === "checked" || n === "disabled";
  if (t === "ol") return n === "start";
  if (t === "th" || t === "td") return n === "align";
  return false;
}
