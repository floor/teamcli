// Restart's read-only channel preflight, with synthetic checkout files and metadata only.
import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channelDocument, channelStart, ConfigRefusal, planChannelPair } from '../src/mcp/launch-config.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'restart-channel-document-')));
  dirs.push(base);
  const home = join(base, 'home'); const root = join(base, 'project'); const lobby = join(home, 'lobby');
  for (const dir of [home, root, lobby, join(root, '.claude')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mcp = join(root, '.mcp.json'); const settings = join(root, '.claude', 'settings.local.json');
  fs.writeFileSync(mcp, '{"mcpServers":{}}\n', { mode: 0o600 });
  fs.writeFileSync(settings, '{"enabledMcpjsonServers":[]}\n', { mode: 0o600 });
  const start = channelStart({ cli: 'claude-code', name: 'orchestrator', cwd: '.' }, root, lobby, true);
  if (start === null) throw new Error('expected a channel start');
  const plan = () => planChannelPair({ home, root, cwd: start.cwd, seat: 'orchestrator', session: 'synthetic-session', env: { TALKYAI_CARRIER: '0' } }, start.lobby);
  // The live lead already has an owned, approved pair: preserve that content while changing
  // only its filesystem shape below, so this is not the missing-pair fallback case.
  for (const { doc, text } of plan().documents) if (text !== undefined) fs.writeFileSync(doc.path, text, { mode: 0o600 });
  return { root, mcp, settings, start, plan };
}

function refusal(run: () => unknown): Error {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(ConfigRefusal);
    return error as Error;
  }
  throw new Error('expected a channel refusal');
}

test('the project-root orchestrator preflight reads the checkout pair, without writing either file', () => {
  const w = fixture();
  const before = [w.mcp, w.settings].map(path => fs.readFileSync(path, 'utf8'));
  expect(w.start).toEqual({ cwd: w.root, lobby: false });
  expect(w.plan().documents.map(({ doc }) => doc.path)).toEqual([w.mcp, w.settings]);
  expect([w.mcp, w.settings].map(path => fs.readFileSync(path, 'utf8'))).toEqual(before);
});

for (const member of ['mcp', 'settings'] as const) {
  for (const fault of ['symlink', 'hardlink', 'directory', 'foreign-owner', 'replacement'] as const) {
    test(`the ${member} ${fault} refusal names the exact file and failed condition`, () => {
      const w = fixture(); const target = w[member];
      const originalText = fs.readFileSync(target, 'utf8');
      const partner = member === 'mcp' ? w.settings : w.mcp;
      const partnerText = fs.readFileSync(partner, 'utf8');
      let metadata: ReturnType<typeof spyOn> | undefined;
      let detail: string; let repair: string;
      if (fault === 'symlink') {
        fs.renameSync(target, `${target}.original`); fs.symlinkSync(`${target}.original`, target);
        detail = 'symbolic link';
        repair = 'replace the link';
      } else if (fault === 'hardlink') {
        fs.linkSync(target, `${target}.alias`);
        expect(fs.lstatSync(target).nlink).toBe(2);
        detail = 'has 2 hard links';
        repair = 'single-link copy (cp -p';
      } else if (fault === 'directory') {
        fs.rmSync(target); fs.mkdirSync(target); detail = 'not a regular file';
        repair = 'move it aside';
      } else {
        const original = fs.lstatSync; let calls = 0;
        metadata = spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
          if (args[0] !== target) return Reflect.apply(original, fs, args);
          if (fault === 'replacement' && ++calls === 2) {
            fs.renameSync(target, `${target}.original`);
            fs.writeFileSync(target, originalText, { mode: 0o600 });
          }
          const stat = original(target);
          return fault === 'foreign-owner' ? Object.assign(Object.create(stat), { uid: (process.getuid?.() ?? 0) + 1 }) : stat;
        }) as never);
        detail = fault === 'foreign-owner' ? 'owner uid' : 'file identity changed';
        repair = fault === 'foreign-owner' ? 'correct the file ownership' : 'other writers finish';
      }
      try {
        const error = refusal(w.plan);
        expect(error.message).toContain(target);
        expect(error.message).toContain(detail);
        expect(error.message).toContain(repair);
        expect(error.message).toContain('retry');
        if (fault === 'hardlink') {
          expect(error.message.split('\n')).toHaveLength(2);
          expect(error.message.split('\n')[1]).toBe('hint: a local file: dependency installed by a package manager can hard-link this folder (look for node_modules/<name>/<file>)');
        } else {
          expect(error.message).not.toContain('local file: dependency');
        }
        expect(fs.readFileSync(partner, 'utf8')).toBe(partnerText);
        if (fault !== 'directory') expect(fs.readFileSync(target, 'utf8')).toBe(originalText);
      } finally { metadata?.mockRestore(); }
    });
  }
}

test('a different identity after open is still refused, with the path and read boundary', () => {
  const w = fixture(); const original = fs.fstatSync;
  const metadata = spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
    const stat = Reflect.apply(original, fs, args);
    return Object.assign(Object.create(stat), { ino: Number(stat.ino) + 1 });
  }) as never);
  try {
    const error = refusal(() => channelDocument(w.mcp));
    expect(error.message).toContain(w.mcp);
    expect(error.message).toContain('file identity changed between lstat and open');
    expect(error.message).toContain('other writers finish');
  } finally { metadata.mockRestore(); }
});

test('an unchanged owned file remains readable, an in-place edit invalidates its snapshot, and a replacement refuses', () => {
  const w = fixture(); const doc = channelDocument(w.mcp);
  expect(doc.unchanged()).toBe(true);
  const check = doc.bind(doc.before!);
  expect(check()).toBe(true);
  fs.writeFileSync(w.mcp, '{"mcpServers":{},"changed":true}\n');
  expect(doc.unchanged()).toBe(false);
  expect(check()).toBe(false);
  fs.renameSync(w.mcp, `${w.mcp}.original`); fs.writeFileSync(w.mcp, doc.before!);
  const error = refusal(() => doc.unchanged());
  expect(error.message).toContain(w.mcp);
  expect(error.message).toContain('file identity changed');
});
