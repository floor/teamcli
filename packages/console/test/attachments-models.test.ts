// Attachments, model menu, context ring, and display names.
// No real model switches or uploads: argv builders, parsers, and temp-folder staging only.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { contextLabel, contextLevel, contextShare, reportedContext } from "../src/client/components/composer/context";
import {
  modelListArgv,
  modelSetArgv,
  parseContext,
  parseModelList,
  parseStatus,
  seatLabel,
  sendArgv,
} from "../src/server/team1";
import { sendSeatMessage } from "../src/server/status";
import {
  attachmentProblem,
  parseSendJson,
  safeAttachmentName,
  stageAttachments,
  ATTACH_MAX_BYTES,
} from "../src/server/attachments";
import { formatBytes, splitAttachments } from "../src/client/chat";
import { modelChoicesFor } from "../src/client/models";

describe("context ring thresholds and labels", () => {
  test("amber from 80%, red from 90%", () => {
    expect(contextLevel(0.79)).toBe("ok");
    expect(contextLevel(0.8)).toBe("amber");
    expect(contextLevel(0.89)).toBe("amber");
    expect(contextLevel(0.9)).toBe("red");
    expect(contextLevel(1)).toBe("red");
    expect(contextShare({ used: 300, limit: 200 })).toBe(1);
  });

  test("unreported is a dash, not hidden: the label says so", () => {
    expect(reportedContext(null)).toBeNull();
    expect(reportedContext({ used: 5, limit: 0 })).toBeNull();
    expect(reportedContext({ used: -1, limit: 10 })).toBeNull();
    expect(reportedContext({ used: Number.NaN, limit: 10 })).toBeNull();
    expect(contextLabel(null)).toBe("Context not reported");
  });

  test("hover: used / limit and when it was reported", () => {
    const at = "2026-12-28T20:31:05Z";
    expect(contextLabel({ used: 164000, limit: 200000, at }, value => (value === at ? "20:31:05" : "?")))
      .toBe("Context 82% · 164,000 / 200,000 tokens · reported 20:31:05");
    expect(contextLabel({ used: 1000, limit: 200000, at: null }, () => ""))
      .toBe("Context 1% · 1,000 / 200,000 tokens");
  });
});

describe("display names", () => {
  test("name ?? seat", () => {
    const [named, plain] = parseStatus(JSON.stringify([
      { seat: "lead", team: "beta-core", state: "idle", name: "Nova" },
      { seat: "worker-1", team: "beta-core", state: "idle" },
    ]));
    expect(seatLabel(named!)).toBe("Nova");
    expect(seatLabel(plain!)).toBe("worker-1");
    expect(plain!.name).toBeUndefined();
  });
});

describe("context", () => {
  test("parsed from status, null when unknown", () => {
    const [seat] = parseStatus(JSON.stringify([
      { seat: "a", team: "t", state: "idle", context: { used: 90000, limit: 200000, at: "2026-12-28T20:00:00Z" } },
    ]));
    expect(seat!.context).toEqual({ used: 90000, limit: 200000, at: "2026-12-28T20:00:00Z" });
    expect(parseContext(null)).toBeNull();
    expect(parseContext({ used: 1, limit: 0 })).toBeNull();
    expect(parseContext({ used: "1", limit: 2 })).toBeNull();
  });
});

describe("attachments", () => {
  test("argv: one --attach per file, --json, owner reply route kept", () => {
    expect(sendArgv("beta-core", "worker-1", "see files", { attach: ["/tmp/a.png", "/tmp/b.pdf"] }).argv).toEqual([
      "send", "worker-1@beta-core", "--owner-inbox", "--attach", "/tmp/a.png", "--attach", "/tmp/b.pdf", "--json", "--file", "-",
    ]);
    expect(() => sendArgv("beta-core", "worker-1", "x", { attach: ["relative.png"] })).toThrow();
    expect(() => sendArgv("beta-core", "worker-1", "x", { attach: Array.from({ length: 11 }, (_, i) => "/tmp/" + i) })).toThrow();
  });
  test("safe names: no folders, no leading dot, no control characters", () => {
    expect(safeAttachmentName("../../etc/passwd", 0)).toBe("passwd");
    expect(safeAttachmentName(".env", 0)).toBe("env");
    expect(safeAttachmentName("a\u0000b.txt", 0)).toBe("ab.txt");
    expect(safeAttachmentName("", 2)).toBe("attachment-3");
  });
  test("limits: 10 files, 20 MiB each, not empty", () => {
    expect(attachmentProblem([{ size: 1 }])).toBeNull();
    expect(attachmentProblem(Array.from({ length: 11 }, () => ({ size: 1 })))).toContain("10");
    expect(attachmentProblem([{ size: ATTACH_MAX_BYTES + 1 }])).toContain("20 MiB");
    expect(attachmentProblem([{ size: 0 }])).toContain("empty");
  });
  test("staging writes private regular files and removes them", async () => {
    const enc = new TextEncoder();
    const staged = await stageAttachments([
      { name: "../a.txt", size: 2, bytes: async () => enc.encode("hi").buffer as ArrayBuffer },
      { name: "a.txt", size: 2, bytes: async () => enc.encode("yo").buffer as ArrayBuffer },
    ]);
    expect(staged.paths).toHaveLength(2);
    expect(new Set(staged.paths).size).toBe(2);
    expect(readFileSync(staged.paths[0]!, "utf8")).toBe("hi");
    expect(statSync(staged.paths[0]!).isFile()).toBe(true);
    expect(statSync(staged.paths[0]!).mode & 0o077).toBe(0);
    await staged.cleanup();
    expect(existsSync(staged.paths[0]!)).toBe(false);
  });
  test("send --json: the client gets names, sizes and hashes, never paths", async () => {
    const stdout = JSON.stringify({
      attachments: [{ name: "a.png", originalName: "shot.png", path: "/secret/a.png", size: 12, sha256: "ab" }],
    });
    expect(parseSendJson(stdout).attachments[0]!.path).toBe("/secret/a.png");
    let seen: string[] = [];
    const reply = await sendSeatMessage(async argv => { seen = argv; return stdout; }, "beta-core", "worker-1", "hi", { attach: ["/tmp/a.png"] });
    expect(seen).toContain("--attach");
    expect(reply).toEqual({ message: "Message sent with 1 file", attachments: [{ name: "a.png", size: 12, sha256: "ab" }] });
    expect(JSON.stringify(reply)).not.toContain("/secret");
  });
  test("the chat shows the suffix as names and sizes", () => {
    const text = "see these\n\nAttachments:\n- a.png (2048 bytes): /var/tmp/team/a.png\n- b.pdf (12 bytes): /var/tmp/team/b.pdf\n";
    expect(splitAttachments(text)).toEqual({ body: "see these", files: [{ name: "a.png", size: 2048 }, { name: "b.pdf", size: 12 }] });
    expect(splitAttachments("no files here")).toEqual({ body: "no files here", files: [] });
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(3.5 * 1024 * 1024)).toBe("3.5 MB");
  });
});

describe("model menu", () => {
  const listJson = JSON.stringify({
    current: { recipe: "claude", model: "claude-opus-5-5", modelLab: "anthropic", effort: "high" },
    choices: [
      { recipe: "claude", model: "claude-opus-5-5", modelLab: "anthropic", cli: "claude", efforts: ["low", "high"], current: true, proved: true, supported: true, apply: "next-turn", history: [], restarts: 0, reason: null },
      { recipe: "gemini", model: "gemini-4-neon", modelLab: "google", cli: "gemini", efforts: [], current: false, proved: false, supported: false, apply: null, history: [], restarts: 0, reason: "no account" },
    ],
    effortLocked: false,
    activeTurn: true,
  });
  test("argv", () => {
    expect(modelListArgv("beta-core", "worker-1")).toEqual(["model", "worker-1@beta-core", "--list", "--json"]);
    expect(modelSetArgv("beta-core", "worker-1", "claude-opus-5-6", "high")).toEqual(["model", "worker-1@beta-core", "claude-opus-5-6", "--effort", "high"]);
    expect(modelSetArgv("beta-core", "worker-1", "claude-opus-5-6")).toEqual(["model", "worker-1@beta-core", "claude-opus-5-6"]);
    expect(() => modelSetArgv("beta-core", "worker-1", "--help")).toThrow();
    expect(() => modelSetArgv("beta-core", "worker-1", "x", "-y")).toThrow();
  });
  test("list → menu choices", () => {
    const list = parseModelList(listJson);
    expect(list.activeTurn).toBe(true);
    const choices = modelChoicesFor(list);
    expect(choices[0]).toEqual({
      value: "claude-opus-5-5", label: "Claude Opus 5.5", description: "anthropic · claude", current: true,
      efforts: [{ value: "low", label: "low", current: false }, { value: "high", label: "high", current: true }],
    });
    expect(choices[1]!.disabled).toBe(true);
    expect(choices[1]!.description).toBe("google · gemini · no account");
    expect(modelChoicesFor({ ...list, effortLocked: true })[0]!.efforts).toEqual([]);
  });
});
