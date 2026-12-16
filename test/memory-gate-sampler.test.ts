// Ensures the memory-gate process sampler walks only our synthetic daemon's descendants
// via numeric PIDs, RSS/status fields, and daemon-recorded chores PIDs — never reading
// process command lines, arguments, or environments.
import { describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  classifyRole,
  sampleProcessTree,
} from '../scripts/memory-gate.ts';

describe('memory-gate sampler', () => {
  test('scripts/memory-gate.ts never reads process command lines, args, environments, or /proc root', () => {
    const src = readFileSync(new URL('../scripts/memory-gate.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/\/cmdline\b/);
    expect(src).not.toMatch(/\/environ\b/);
    expect(src).not.toMatch(/readdirSync\(\s*['"]\/proc['"]\s*\)/);
    expect(src).not.toMatch(/['"][^'"]*\bargs=/);
    expect(src).not.toMatch(/['"][^'"]*\bcommand=/);
    expect(src).not.toMatch(/['"][^'"]*\bcomm=/);
  });

  test('classifyRole uses only daemonPid and daemon-recorded chores PIDs', () => {
    const chores = new Set([200, 201]);
    expect(classifyRole(100, 100, chores)).toBe('daemon');
    expect(classifyRole(200, 100, chores)).toBe('chores');
    expect(classifyRole(201, 100, chores)).toBe('chores');
    expect(classifyRole(300, 100, chores)).toBe('other');
  });

  test('sampleProcessTree discovers only descendants and classifies registered chores PIDs', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      stdio: 'ignore',
    });
    try {
      expect(child.pid).toBeDefined();
      const childPid = child.pid!;
      // Give child a moment to appear in process table
      await new Promise((r) => setTimeout(r, 80));

      const samples = sampleProcessTree(process.pid, new Set([childPid]));
      const selfRow = samples.find((s) => s.pid === process.pid);
      const childRow = samples.find((s) => s.pid === childPid);
      expect(selfRow).toBeDefined();
      expect(selfRow!.role).toBe('daemon');
      expect(selfRow!.rssKb).toBeGreaterThan(0);
      expect(childRow).toBeDefined();
      expect(childRow!.role).toBe('chores');
      expect(childRow!.rssKb).toBeGreaterThan(0);

      const asOther = sampleProcessTree(process.pid, new Set());
      const otherRow = asOther.find((s) => s.pid === childPid);
      expect(otherRow).toBeDefined();
      expect(otherRow!.role).toBe('other');
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  });
});
