import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listVaults,
  readVaultNote,
  readVaultTree,
  searchVault,
  validNotePath,
  validVaultName,
  vaultsRoot,
} from "../src/server/vault";

let root = "";
let outside = "";

beforeAll(() => {
  root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "vaults-"));
  outside = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "outside-"));
  writeFileSync(join(outside, "secret.md"), "secret");
  const v = join(root, "notes");
  mkdirSync(join(v, "decisions"), { recursive: true });
  mkdirSync(join(v, ".hidden-meta"));
  mkdirSync(join(v, ".git"));
  mkdirSync(join(v, "empty"));
  writeFileSync(join(v, ".hidden-meta", "workspace.json"), "{}");
  writeFileSync(join(v, "now.md"), "# Now\nworking on the vault");
  writeFileSync(join(v, "index.md"), "# Index\nsee [[now]]");
  writeFileSync(join(v, "Alpha.md"), "alpha");
  writeFileSync(join(v, "image.png"), "x");
  writeFileSync(join(v, "decisions", "adr.md"), "# ADR\nthe vault is read only");
  symlinkSync(join(outside, "secret.md"), join(v, "linked.md"));
  symlinkSync(outside, join(v, "out"));
  symlinkSync(outside, join(root, "escape"));
  process.env.CONSOLE_VAULTS_ROOT = root;
});

afterAll(() => {
  delete process.env.CONSOLE_VAULTS_ROOT;
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("vault root configuration", () => {
  test("disabled unless CONSOLE_VAULTS_ROOT is explicitly configured as an absolute path", async () => {
    expect(vaultsRoot(null)).toBeNull();
    expect(vaultsRoot("")).toBeNull();
    expect(() => vaultsRoot("relative/path")).toThrow(/absolute/i);
    expect(await listVaults(null)).toEqual([]);
    await expect(readVaultTree("notes", null)).rejects.toThrow(/disabled/i);
  });
});

describe("vault names and paths", () => {
  test("names", () => {
    expect(validVaultName("notes")).toBe(true);
    expect(validVaultName("..")).toBe(false);
    expect(validVaultName(".hidden")).toBe(false);
    expect(validVaultName("a/b")).toBe(false);
  });
  test("note paths", () => {
    expect(validNotePath("decisions/adr.md")).toBe(true);
    expect(validNotePath("../x.md")).toBe(false);
    expect(validNotePath("/etc/x.md")).toBe(false);
    expect(validNotePath(".hidden/workspace.md")).toBe(false);
    expect(validNotePath("a//b.md")).toBe(false);
    expect(validNotePath("image.png")).toBe(false);
  });
});

describe("vault reads, confined", () => {
  test("lists vault folders, not symlinks", async () => {
    expect(await listVaults()).toEqual(["notes"]);
  });
  test("tree: folders first, index first, .md only, hidden and links left out", async () => {
    const { nodes } = await readVaultTree("notes");
    expect(nodes.map(n => n.id)).toEqual(["decisions", "index.md", "Alpha.md", "now.md"]);
    expect(nodes[0]!.children!.map(n => n.id)).toEqual(["decisions/adr.md"]);
  });
  test("reads a note", async () => {
    const note = await readVaultNote("notes", "decisions/adr.md");
    expect(note.text).toContain("read only");
  });
  test("never follows a symlink out", async () => {
    await expect(readVaultNote("notes", "linked.md")).rejects.toThrow();
    await expect(readVaultNote("notes", "out/secret.md")).rejects.toThrow();
    await expect(readVaultTree("escape")).rejects.toThrow();
    await expect(readVaultNote("notes", "../x.md")).rejects.toThrow();
  });
  test("search: names, then lines", async () => {
    const hits = await searchVault("notes", "vault");
    expect(hits.map(h => h.path + ":" + h.line).sort()).toEqual(["decisions/adr.md:2", "now.md:2"]);
    const byName = await searchVault("notes", "adr");
    expect(byName[0]).toEqual({ path: "decisions/adr.md", line: 0, text: "" });
    expect(await searchVault("notes", "x")).toEqual([]);
  });
});
