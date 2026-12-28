import { describe, expect, test } from "bun:test";
import {
  ancestorFolders,
  breadcrumbs,
  filterVaultTree,
  headingSlug,
  notePaths,
  parseWikiLink,
  resolveWikiTarget,
  stripFrontMatter,
  type VaultNode,
} from "../src/client/vault";
import { parseInline } from "../src/client/markdown";

const nodes: VaultNode[] = [
  { id: "decisions", name: "decisions", type: "folder", children: [
    { id: "decisions/owner.md", name: "owner.md", type: "file" },
    { id: "decisions/now.md", name: "now.md", type: "file" },
  ] },
  { id: "index.md", name: "index.md", type: "file" },
  { id: "now.md", name: "now.md", type: "file" },
];
const paths = notePaths(nodes);

describe("vault model", () => {
  test("note paths in tree order", () => {
    expect(paths).toEqual(["decisions/owner.md", "decisions/now.md", "index.md", "now.md"]);
  });
  test("the filter keeps a match's folders and expands them", () => {
    const { nodes: out, expand } = filterVaultTree(nodes, "OWN");
    expect(notePaths(out)).toEqual(["decisions/owner.md"]);
    expect(expand).toEqual(["decisions"]);
    expect(filterVaultTree(nodes, " ").nodes).toHaveLength(3);
  });
  test("breadcrumbs and ancestors", () => {
    expect(ancestorFolders("a/b/c.md")).toEqual(["a", "a/b"]);
    expect(breadcrumbs("a/c.md")).toEqual([{ label: "a", path: null }, { label: "c", path: "a/c.md" }]);
  });
  test("wiki links: note, heading, alias", () => {
    expect(parseWikiLink("owner")).toEqual({ target: "owner", heading: null, label: "owner" });
    expect(parseWikiLink("decisions/owner#Why|the why")).toEqual({ target: "decisions/owner", heading: "Why", label: "the why" });
    expect(parseWikiLink("#Top")).toEqual({ target: "", heading: "Top", label: "Top" });
  });
  test("wiki targets resolve sibling, exact, and closest note", () => {
    expect(resolveWikiTarget("owner", paths, "index.md")).toBe("decisions/owner.md");
    expect(resolveWikiTarget("now", paths, "decisions/owner.md")).toBe("decisions/now.md");
    expect(resolveWikiTarget("now", paths, "index.md")).toBe("now.md");
    expect(resolveWikiTarget("Decisions/Owner.md", paths, "index.md")).toBe("decisions/owner.md");
    expect(resolveWikiTarget("missing", paths, "index.md")).toBeNull();
    expect(resolveWikiTarget("", paths, "index.md")).toBe("index.md");
  });
  test("front matter is left out; heading slugs are unique", () => {
    expect(stripFrontMatter("---\ntags: [a]\n---\n# Title")).toBe("# Title");
    expect(stripFrontMatter("# No front matter")).toBe("# No front matter");
    const used = new Map<string, number>();
    expect(headingSlug("Why it matters!", used)).toBe("why-it-matters");
    expect(headingSlug("Why it matters", used)).toBe("why-it-matters-1");
  });
  test("markdown reads [[wiki links]] only when asked", () => {
    expect(parseInline("see [[owner|the owner]]", { wiki: true })).toEqual([
      { kind: "text", text: "see " },
      { kind: "wiki", text: "the owner", target: "owner", heading: null },
    ]);
    expect(parseInline("see [[owner]]")).toEqual([{ kind: "text", text: "see [[owner]]" }]);
  });
});
