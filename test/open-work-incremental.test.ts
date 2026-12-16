import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatOpenWorkOnDisk } from '../src/watch/status-events.ts';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('incremental openWorkOnDisk cursor', () => {
  test('streams multi-chunk events.jsonl, updates incrementally on append, and handles trailing partial lines', () => {
    const root = tempDir('open-work-inc-');
    const agents = join(root, '.agents');
    mkdirSync(agents, { recursive: true });
    const eventsPath = join(agents, 'events.jsonl');

    // Seed >140 KB of non-work lines spanning multiple 64 KB chunks plus work events.
    const lines: string[] = [];
    for (let i = 0; i < 600; i++) {
      lines.push(JSON.stringify({
        payload: {
          seq: i + 1,
          kind: 'seat.presence',
          record_id: `rec-${i}`,
          session: 'alpha',
          seat: 'worker-a',
          detail: 'x'.repeat(180),
        },
      }));
    }
    lines.push(JSON.stringify({ payload: { seq: 601, kind: 'work.claimed', seat: 'worker-a' } }));
    lines.push('not valid json { work.claimed');
    lines.push(JSON.stringify({ payload: { seq: 602, kind: 'work.claimed', from: 'worker-b' } }));
    lines.push(JSON.stringify({ payload: { seq: 603, kind: 'work.done', from: 'worker-b' } }));
    writeFileSync(eventsPath, `${lines.join('\n')}\n`, 'utf8');

    const now = Date.now();
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-a', now)).toBe('an open work claim');
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-b', now)).toBeNull();
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-c', now)).toBeNull();

    // Append an unterminated trailing line (no newline): counted immediately, not committed yet.
    const partialClaim = JSON.stringify({ payload: { seq: 604, kind: 'work.claimed', subject: 'worker-c' } });
    appendFileSync(eventsPath, partialClaim, 'utf8');
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-c', now)).toBe('an open work claim');

    // Finish that line with a newline and append a release: must not double-count worker-c's claim.
    appendFileSync(
      eventsPath,
      `\n${JSON.stringify({ payload: { seq: 605, kind: 'work.released', subject: 'worker-c' } })}\n`,
      'utf8',
    );
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-c', now)).toBeNull();

    // Append a release for worker-a and confirm the cursor catches it without rescanning from 0.
    appendFileSync(
      eventsPath,
      `${JSON.stringify({ payload: { seq: 606, kind: 'work.released', seat: 'worker-a' } })}\n`,
      'utf8',
    );
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-a', now)).toBeNull();
  });

  test('rescans cleanly on truncation, in-place rewrite, rotation, and deletion', () => {
    const root = tempDir('open-work-reset-');
    const agents = join(root, '.agents');
    mkdirSync(agents, { recursive: true });
    const eventsPath = join(agents, 'events.jsonl');
    const now = Date.now();

    writeFileSync(
      eventsPath,
      `${JSON.stringify({ payload: { seq: 1, kind: 'work.claimed', seat: 'worker-a' } })}\n`,
      'utf8',
    );
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-a', now)).toBe('an open work claim');

    // In-place rewrite with larger content that clears worker-a and claims worker-b instead.
    writeFileSync(
      eventsPath,
      `${JSON.stringify({ payload: { seq: 1, kind: 'seat.presence', seat: 'worker-a', pad: 'p'.repeat(120) } })}\n`
        + `${JSON.stringify({ payload: { seq: 2, kind: 'work.claimed', seat: 'worker-b' } })}\n`,
      'utf8',
    );
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-a', now)).toBeNull();
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-b', now)).toBe('an open work claim');

    // Truncation to empty clears all claims.
    writeFileSync(eventsPath, '', 'utf8');
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-b', now)).toBeNull();

    // Atomic rename replacement (new inode) picks up the new file's claims.
    const nextPath = join(agents, 'events.jsonl.next');
    writeFileSync(
      nextPath,
      `${JSON.stringify({ payload: { seq: 1, kind: 'work.claimed', seat: 'worker-d' } })}\n`,
      'utf8',
    );
    renameSync(nextPath, eventsPath);
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-d', now)).toBe('an open work claim');

    // Removal clears the cached entry.
    unlinkSync(eventsPath);
    expect(seatOpenWorkOnDisk(root, 'alpha', 'worker-d', now)).toBeNull();
  });
});
