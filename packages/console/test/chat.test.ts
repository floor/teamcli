import { describe, expect, test } from "bun:test";
import { fileLinkLabel, parseInline } from "../src/client/markdown";
import { buildConversation, isEmptyAnswer } from "../src/client/chat";

const seat = { seat: "reviewer-1", team: "gamma-docs", machine: "local" };

describe("chat links, markdown, and turn summaries", () => {
  test("a file link reads as its name and line range", () => {
    expect(fileLinkLabel("file:///workspace/acme/worktrees/gamma-docs/reviewer-1/AGENTS.md#L3-L11")).toEqual({
      label: "AGENTS.md:3–11",
      path: "/workspace/acme/worktrees/gamma-docs/reviewer-1/AGENTS.md",
    });
    expect(fileLinkLabel("file:///repo/package.json#L38")?.label).toBe("package.json:38");
    expect(fileLinkLabel("docs/commands/migrate.md")?.label).toBe("migrate.md");
    expect(fileLinkLabel("javascript:alert(1)")).toBeNull();
  });

  test("links and code inside bold are parsed, not shown raw", () => {
    const runs = parseInline("**Rule from [AGENTS.md](file:///r/AGENTS.md#L5-L7):** use `m-list` and [docs](https://example.com)");
    expect(runs[0]).toEqual({
      kind: "strong",
      children: [{ kind: "text", text: "Rule from " }, { kind: "file", text: "AGENTS.md:5–7", path: "/r/AGENTS.md" }, { kind: "text", text: ":" }],
    });
    expect(runs).toContainEqual({ kind: "code", text: "m-list" });
    expect(runs).toContainEqual({ kind: "link", text: "docs", href: "https://example.com" });
    expect(parseInline("**Revision (`HEAD`):**")[0]).toEqual({
      kind: "strong",
      children: [{ kind: "text", text: "Revision (" }, { kind: "code", text: "HEAD" }, { kind: "text", text: "):" }],
    });
  });

  test("an answer that is only the seat's address shows nothing; one worked line per turn, no 'Turn started'", () => {
    expect(isEmptyAnswer("reviewer-1@gamma-docs", seat)).toBe(true);
    expect(isEmptyAnswer("  ", seat)).toBe(true);
    expect(isEmptyAnswer("Done: reviewer-1@gamma-docs checked it", seat)).toBe(false);
    const items = buildConversation({
      seat,
      entries: [
        { id: 1, at: "2026-12-28T17:00:00.000Z", startedAt: "2026-12-28T17:00:00.000Z", endedAt: "2026-12-28T17:00:28.000Z", outcome: "done", text: "The answer." },
        { id: 2, at: "2026-12-28T18:00:00.000Z", startedAt: "2026-12-28T18:00:00.000Z", endedAt: "2026-12-28T18:00:04.000Z", outcome: "done", text: "reviewer-1@gamma-docs" },
      ],
      inboxTeams: [],
      localSends: [],
    });
    expect(items.map(item => item.text)).toEqual(["The answer.", "Worked for 28s", "Worked for 4s"]);
  });
});
