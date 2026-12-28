import { describe, expect, test } from "bun:test";
import {
  allowedAttribute,
  allowedTag,
  escapeHtml,
  noteHeadingId,
  renderNoteHtml,
} from "../src/client/vault-markdown";
import {
  defaultNote,
  flattenNotes,
  folderIndex,
  groupSearchHits,
  noteTitle,
  parseFrontmatter,
  resolveDocPath,
  resolveRelativePath,
  type VaultNode,
} from "../src/client/vault";

const PATHS = ["index.md", "decisions/index.md", "decisions/now.md", "guides/README.md", "guides/setup/install.md", "now.md"];
const render = (md: string, path = "decisions/now.md") => renderNoteHtml(md, { path, paths: PATHS }).html;

describe("note rendering as HTML (marked + highlight.js)", () => {
  test("headings get prefixed, unique ids", () => {
    const html = render("# Title\n\n## Getting started\n\n## Getting started\n");
    expect(html).toContain('<h1 id="note-title">Title</h1>');
    expect(html).toContain('<h2 id="note-getting-started">');
    expect(html).toContain('<h2 id="note-getting-started-1">');
    expect(noteHeadingId("Getting started")).toBe("note-getting-started");
  });

  test("raw HTML in a note is shown as text, comments are left out", () => {
    const html = render('<script>alert(1)</script>\n\nHi <img src=x onerror="alert(1)"> there\n\n<!-- hidden -->\n');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("hidden");
  });

  test("links: web links open a new tab, other schemes are text, notes open in the tree", () => {
    const html = render("[web](https://example.com) [bad](javascript:alert(1)) [data](data:text/html,x) [up](../guides/setup/install.md#step-2) [folder](../guides/) [gone](missing.md) [top](#Getting-Started)");
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">web</a>');
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text");
    expect(html).toContain('data-doc-path="guides/setup/install.md" data-heading="step-2"');
    expect(html).toContain('data-doc-path="guides/README.md"');
    expect(html).toContain("docs-internal-link--missing");
    expect(html).toContain('class="docs-anchor-link" data-heading="Getting-Started"');
  });

  test("wiki links: [[note]], [[note|alias]], [[note#heading]], missing", () => {
    const html = render("See [[now]], [[guides/setup/install|the install]], [[index#Plan]] and [[nowhere]].");
    expect(html).toContain('data-doc-path="decisions/now.md"');
    expect(html).toContain('data-doc-path="guides/setup/install.md" title="guides/setup/install.md">the install</a>');
    expect(html).toContain('data-doc-path="decisions/index.md" data-heading="Plan"');
    expect(html).toMatch(/docs-internal-link markdown__wiki docs-internal-link--missing" title="No note nowhere">nowhere</);
  });

  test("a wiki alias with markup stays text", () => {
    const html = render('[[now|<b onclick="x">bold</b>]]');
    expect(html).not.toContain("<b ");
    expect(html).toContain("&lt;b onclick=&quot;x&quot;&gt;bold&lt;/b&gt;");
  });

  test("code is highlighted with the listed languages, escaped otherwise", () => {
    const ts = render("```ts\nconst a: number = 1;\n```");
    expect(ts).toContain('<code class="hljs language-ts">');
    expect(ts).toContain('<span class="hljs-keyword">const</span>');
    const plain = render("```\n<b>x</b>\n```");
    expect(plain).toContain("&lt;b&gt;x&lt;/b&gt;");
  });

  test("images are not embedded", () => {
    const html = render("![logo](https://example.com/a.png) ![local](pic.png)");
    expect(html).not.toContain("<img");
    expect(html).toContain('class="docs-image-link" target="_blank" rel="noopener noreferrer">logo</a>');
    expect(html).toContain('<span class="docs-image-link">local</span>');
  });

  test("front matter is read off, not rendered", () => {
    const { html, frontmatter } = renderNoteHtml("---\nstatus: draft\ncreated: 2026-12-01\nupdated: \"2026-12-28\"\n---\n# Note\n", { path: "a.md", paths: [] });
    expect(frontmatter).toEqual({ status: "draft", created: "2026-12-01", updated: "2026-12-28" });
    expect(html).not.toContain("status");
  });

  test("escapeHtml covers quotes", () => {
    expect(escapeHtml(`<a href="x" title='y'>&`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;");
  });
});

describe("note pane HTML allowlist", () => {
  test("tags", () => {
    for (const tag of ["p", "a", "h2", "pre", "code", "span", "table", "input"]) expect(allowedTag(tag)).toBe(true);
    for (const tag of ["script", "style", "img", "iframe", "svg", "form", "object"]) expect(allowedTag(tag)).toBe(false);
  });

  test("attributes", () => {
    expect(allowedAttribute("a", "href", "#")).toBe(true);
    expect(allowedAttribute("a", "href", "https://example.com")).toBe(true);
    expect(allowedAttribute("a", "href", "javascript:alert(1)")).toBe(false);
    expect(allowedAttribute("a", "href", "decisions/now.md")).toBe(false);
    expect(allowedAttribute("a", "onclick", "x")).toBe(false);
    expect(allowedAttribute("a", "target", "_top")).toBe(false);
    expect(allowedAttribute("a", "data-doc-path", "now.md")).toBe(true);
    expect(allowedAttribute("h2", "id", "note-plan")).toBe(true);
    expect(allowedAttribute("h2", "id", "app")).toBe(false);
    expect(allowedAttribute("span", "style", "color:red")).toBe(false);
    expect(allowedAttribute("input", "type", "checkbox")).toBe(true);
    expect(allowedAttribute("input", "type", "text")).toBe(false);
  });

  test("everything the renderer makes passes the allowlist", () => {
    const html = render("# T\n\n- [x] done\n\n| a | b |\n|:-|-:|\n| 1 | 2 |\n\n> q\n\n`c` **b** *e* ~~d~~ [[now]] [w](https://x.io) [n](now.md)\n\n```js\nlet x = 1\n```");
    for (const match of html.matchAll(/<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
      const tag = match[1]!;
      expect(allowedTag(tag)).toBe(true);
      for (const attr of match[2]!.matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) {
        expect(`${tag} ${attr[1]}=${attr[2] ?? ""} ${allowedAttribute(tag, attr[1]!, attr[2] ?? "")}`).toBe(`${tag} ${attr[1]}=${attr[2] ?? ""} true`);
      }
    }
  });
});

describe("vault path helpers", () => {
  const nodes: VaultNode[] = [
    { id: "decisions", name: "decisions", type: "folder", children: [
      { id: "decisions/index.md", name: "index.md", type: "file" },
      { id: "decisions/now.md", name: "now.md", type: "file" },
    ] },
    { id: "README.md", name: "README.md", type: "file" },
    { id: "zeta.md", name: "zeta.md", type: "file" },
  ];

  test("resolveRelativePath", () => {
    expect(resolveRelativePath("guides/setup/install.md", "../overview.md")).toBe("guides/overview.md");
    expect(resolveRelativePath("guides/setup/install.md", "./a%20b.md#x")).toBe("guides/setup/a b.md");
    expect(resolveRelativePath("a/b.md", "/root.md")).toBe("root.md");
    expect(resolveRelativePath("a.md", "../../x.md")).toBe("x.md");
  });

  test("resolveDocPath and folderIndex", () => {
    expect(resolveDocPath("decisions/now.md", PATHS)).toBe("decisions/now.md");
    expect(resolveDocPath("guides", PATHS)).toBe("guides/README.md");
    expect(resolveDocPath("guides/index.md", PATHS)).toBe("guides/README.md");
    expect(resolveDocPath("decisions/now", PATHS)).toBe("decisions/now.md");
    expect(resolveDocPath("nope.md", PATHS)).toBeNull();
    expect(folderIndex("", PATHS)).toBe("index.md");
    expect(folderIndex("guides/setup", PATHS)).toBeNull();
  });

  test("defaultNote and flattenNotes", () => {
    expect(defaultNote(nodes)).toBe("README.md");
    expect(defaultNote([nodes[0]!])).toBe("decisions/index.md");
    expect(defaultNote([{ id: "a.md", name: "a.md", type: "file" }])).toBeNull();
    expect(flattenNotes(nodes)).toEqual([
      { path: "decisions/index.md", name: "index" },
      { path: "decisions/now.md", name: "now" },
      { path: "README.md", name: "README" },
      { path: "zeta.md", name: "zeta" },
    ]);
    expect(noteTitle("a/b/install.md")).toBe("install");
  });

  test("parseFrontmatter without front matter", () => {
    expect(parseFrontmatter("# x")).toEqual({ frontmatter: {}, content: "# x" });
  });

  test("groupSearchHits: one result per note, the first matching line as its snippet", () => {
    expect(groupSearchHits([
      { path: "decisions/now.md", line: 0, text: "now.md" },
      { path: "decisions/now.md", line: 4, text: "  the plan now  " },
      { path: "decisions/now.md", line: 9, text: "later" },
      { path: "zeta.md", line: 2, text: "now and then" },
    ])).toEqual([
      { path: "decisions/now.md", title: "now", snippet: "the plan now" },
      { path: "zeta.md", title: "zeta", snippet: "now and then" },
    ]);
  });
});
