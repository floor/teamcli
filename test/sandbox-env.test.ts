// Regression tests for restoreEnv() handling both absent keys (e.g. unset TMPDIR)
// and present prior values across machine() fixtures strictly inside the assigned scratch dir.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machine, restoreEnv } from './sandbox.ts';

const originalEnv = { ...process.env };
const cleanup: string[] = [];

afterEach(() => {
  restoreEnv(originalEnv);
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

describe('restoreEnv', () => {
  const envOf = (key: string): string | undefined => process.env[key];

  test('deletes keys absent from the snapshot and restores present prior values', () => {
    const scratchRoot = realpathSync(tmpdir());
    const priorPath = envOf('PATH');
    const priorHome = envOf('HOME');

    // Keep TMP pointing to the permitted scratch dir while simulating TMPDIR unset.
    process.env.TMP = scratchRoot;
    delete process.env.TMPDIR;
    delete process.env.TEAM_TEST_EXTRA;
    const before = { ...process.env };

    const box = machine();
    cleanup.push(box.home);
    Object.assign(process.env, box.env);
    process.env.TEAM_TEST_EXTRA = 'added-during-test';
    expect(envOf('TMPDIR')).toBe(box.home);
    expect(envOf('HOME')).toBe(box.home);

    restoreEnv(before);
    rmSync(box.home, { recursive: true, force: true });

    // Absent keys are deleted rather than left pointing at deleted fixture paths.
    expect('TMPDIR' in process.env).toBe(false);
    expect('TEAM_TEST_EXTRA' in process.env).toBe(false);
    // Present prior values are restored verbatim.
    expect(envOf('TMP')).toBe(scratchRoot);
    expect(envOf('PATH')).toBe(priorPath);
    expect(envOf('HOME')).toBe(priorHome);

    // Subsequent fixtures and tmpdir() callers succeed inside the permitted scratch dir.
    const nextBox = machine();
    cleanup.push(nextBox.home);
    expect(existsSync(nextBox.home)).toBe(true);
    expect(nextBox.home.startsWith(`${scratchRoot}/`)).toBe(true);
    const direct = realpathSync(mkdtempSync(join(tmpdir(), 't1-restore-')));
    cleanup.push(direct);
    expect(existsSync(direct)).toBe(true);
    expect(direct.startsWith(`${scratchRoot}/`)).toBe(true);
  });

  test('restores a present TMPDIR back to its prior value after machine() overrides it', () => {
    const priorTmpdir = realpathSync(mkdtempSync(join(tmpdir(), 't1-prior-tmp-')));
    cleanup.push(priorTmpdir);
    process.env.TMPDIR = priorTmpdir;
    const before = { ...process.env };

    const box = machine();
    cleanup.push(box.home);
    Object.assign(process.env, box.env);
    expect(envOf('TMPDIR')).toBe(box.home);

    restoreEnv(before);
    rmSync(box.home, { recursive: true, force: true });

    expect(envOf('TMPDIR')).toBe(priorTmpdir);
    expect(realpathSync(tmpdir())).toBe(priorTmpdir);
  });
});
