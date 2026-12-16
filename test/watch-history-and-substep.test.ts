// Covers bounded send-history reads (`wanted`, `metadataOnly`, `lineIncludesAny`),
// pooled `readNoFollow` scratch decoding, `listUnreadSteps` sidecar filtering before yield,
// and allowlisted active watch substeps in the heap census.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatHeapCensusLines,
  readChoresActivePhases,
  WATCH_SUBSTEPS,
  type DaemonHeapCensus,
} from '../src/daemon/heap-census.ts';
import { listUnreadSteps } from '../src/mcp/inbox.ts';
import {
  appendHistory,
  parseHistoryLine,
  readHistory,
  readHistorySteps,
  readNoFollow,
} from '../src/send/history.ts';
import { messageKeyOf } from '../src/store/keys.ts';
import { storePath } from '../src/store/store.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

describe('bounded history reads, readNoFollow pooling, listUnreadSteps, and watch substep', () => {
  test('readHistory and readHistorySteps support wanted, metadataOnly, and lineIncludesAny', () => {
    const base = makeTempDir('hist-bounded-');
    const home = join(base, 'home');
    const root = join(base, 'root');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, '.agents'), { recursive: true });

    const bigBody = 'Large synthetic message body payload. '.repeat(200);
    for (let i = 0; i < 60; i += 1) {
      const id = `00000010-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const outcome = i === 17
        ? 'delivered-but-blocked'
        : i === 42
          ? 'delivered (typed wake)'
          : 'delivered';
      const write = appendHistory('team-alpha', root, home, {
        ts: new Date(Date.parse('2026-12-16T10:00:00Z') + i * 1000).toISOString(),
        from: 'seat-lead',
        to: 'worker-1',
        body: `${bigBody}#${i}`,
        id,
        outcome,
        via: i === 42 ? 'typed' : 'socket',
        note: i === 17 ? 'blocked by a dialog (confirm); reported to seat-lead' : undefined,
      });
      expect(write.ok).toBe(true);
    }

    const wantedId = '00000010-0000-4000-8000-000000000042';
    const wantedSet = new Set([wantedId]);

    const direct = readHistory('team-alpha', root, home, { wanted: wantedSet, metadataOnly: true });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.entries).toHaveLength(1);
    expect(direct.entries[0]!.id).toBe(wantedId);
    expect(direct.entries[0]!.body).toBe('');
    expect(direct.entries[0]!.via).toBe('typed');
    expect(direct.entries[0]!.outcome).toBe('delivered (typed wake)');

    // Sliced form with wanted + metadataOnly returns the exact same entry with minimal yields.
    const gen = readHistorySteps('team-alpha', root, home, 16, { wanted: wantedSet, metadataOnly: true });
    let yields = 0;
    let step = gen.next();
    while (!step.done) {
      yields += 1;
      step = gen.next();
    }
    expect(step.value.ok).toBe(true);
    if (!step.value.ok) return;
    expect(step.value.entries).toHaveLength(1);
    expect(step.value.entries[0]!.id).toBe(wantedId);
    expect(step.value.entries[0]!.body).toBe('');
    expect(yields).toBeLessThanOrEqual(4);

    // Empty wanted set returns empty entries without error.
    const emptyRead = readHistory('team-alpha', root, home, { wanted: new Set(), metadataOnly: true });
    expect(emptyRead.ok).toBe(true);
    if (emptyRead.ok) expect(emptyRead.entries).toHaveLength(0);

    // lineIncludesAny pre-filter finds matching outcome lines with stripped body.
    const blocked = readHistory('team-alpha', root, home, {
      metadataOnly: true,
      lineIncludesAny: ['delivered-but-blocked'],
    });
    expect(blocked.ok).toBe(true);
    if (!blocked.ok) return;
    expect(blocked.entries).toHaveLength(1);
    expect(blocked.entries[0]!.id).toBe('00000010-0000-4000-8000-000000000017');
    expect(blocked.entries[0]!.body).toBe('');
    expect(blocked.entries[0]!.note).toContain('blocked by a dialog');

    // Direct parseHistoryLine metadataOnly keeps validation intact while stripping body.
    const parsed = parseHistoryLine(
      JSON.stringify({
        ts: '2026-12-16T10:00:00.000Z',
        from: 'seat-lead',
        to: 'worker-1',
        body: 'must be stripped',
        id: 'id-1',
        outcome: 'delivered',
      }),
      { metadataOnly: true },
    );
    expect(parsed?.body).toBe('');
    expect(parsed?.id).toBe('id-1');
    // Still rejects lines where body is missing/non-string.
    expect(
      parseHistoryLine(
        JSON.stringify({ ts: '2026-12-16T10:00:00.000Z', from: 'seat-lead', to: 'worker-1', id: 'id-1', outcome: 'delivered' }),
        { metadataOnly: true },
      ),
    ).toBeNull();

    // Unicode-escaped id in raw JSONL is still matched by wanted / lineIncludesAny.
    const storeDir = storePath('team-alpha', root, home);
    const escapedLine = '{"ts":"2026-12-16T10:05:00.000Z","from":"seat-lead","to":"worker-1","body":"esc","id":"\\u0061bc-escaped","outcome":"delivered-but-blocked"}\n';
    writeFileSync(join(storeDir, 'messages.jsonl'), escapedLine, { flag: 'a', mode: 0o600 });
    const escapedRead = readHistory('team-alpha', root, home, {
      wanted: new Set(['abc-escaped']),
      metadataOnly: true,
    });
    expect(escapedRead.ok).toBe(true);
    if (escapedRead.ok) {
      expect(escapedRead.entries).toHaveLength(1);
      expect(escapedRead.entries[0]!.id).toBe('abc-escaped');
      expect(escapedRead.entries[0]!.body).toBe('');
    }
  });

  test('readNoFollow decodes multi-byte UTF-8 across 64 KiB chunk boundaries without per-chunk ArrayBuffer churn', () => {
    const base = makeTempDir('read-nofollow-');
    const file = join(base, 'utf8-chunks.jsonl');
    // Place multi-byte UTF-8 characters (`€`, `✳`, `❯`, `🚀`) across 64 KiB boundaries.
    const pad64k = 'a'.repeat(65_534) + '€✳❯🚀' + 'b'.repeat(65_533) + '€✳❯🚀' + 'c'.repeat(65_535) + '€✳❯🚀\n';
    writeFileSync(file, pad64k, { mode: 0o600 });

    // Warm pool once.
    expect(readNoFollow(file)).toBe(pad64k);

    const beforeAb = process.memoryUsage().arrayBuffers;
    for (let i = 0; i < 25; i += 1) {
      const got = readNoFollow(file);
      expect(got).toBe(pad64k);
    }
    const deltaAb = process.memoryUsage().arrayBuffers - beforeAb;
    // 25 reads of ~192 KiB (~4.8 MB total) must not allocate per-chunk ArrayBuffers.
    expect(deltaAb).toBeLessThan(512 * 1024);
  });

  test('listUnreadSteps skips non-message sidecars before yielding', () => {
    const base = makeTempDir('unread-sidecars-');
    const home = join(base, 'home');
    const root = join(base, 'root');
    const dropDir = join(root, '.agents', 'messages', 'team-alpha', 'worker-1');
    mkdirSync(home, { recursive: true });
    mkdirSync(dropDir, { recursive: true });
    messageKeyOf(home);

    // Populate 120 non-message sidecars and 3 real message filenames.
    for (let i = 0; i < 30; i += 1) {
      const id = `00000020-0000-4000-8000-${String(i).padStart(12, '0')}`;
      writeFileSync(join(dropDir, `${id}.read.json`), '{}', { mode: 0o600 });
      writeFileSync(join(dropDir, `${id}.ack.json`), '{}', { mode: 0o600 });
      writeFileSync(join(dropDir, `${id}.delivered.json`), '{}', { mode: 0o600 });
      writeFileSync(join(dropDir, `${id}.wake`), '{}', { mode: 0o600 });
    }
    for (let i = 0; i < 3; i += 1) {
      const id = `00000021-0000-4000-8000-${String(i).padStart(12, '0')}`;
      writeFileSync(join(dropDir, id), 'synthetic drop', { mode: 0o600 });
    }

    const gen = listUnreadSteps(
      dropDir,
      { to: 'worker-1', root, session: 'team-alpha', lead: 'seat-lead' },
      home,
    );
    let yields = 0;
    let next = gen.next();
    while (!next.done) {
      yields += 1;
      next = gen.next();
    }
    // 1 directory-listing yield + 3 real message yields; the 120 sidecars are skipped before yield.
    expect(yields).toBe(4);
  });

  test('heap census validates allowlisted watch substeps and formats them without path leaks', () => {
    for (const substep of WATCH_SUBSTEPS) {
      const parsed = readChoresActivePhases([
        { phase: 'watch', root: 'team-alpha', startedAt: '2026-12-16T10:00:00.000Z', substep },
      ]);
      expect(parsed).toEqual([
        { phase: 'watch', root: 'team-alpha', startedAt: '2026-12-16T10:00:00.000Z', substep },
      ]);
    }

    // Rejects non-allowlisted strings and filesystem paths.
    expect(
      readChoresActivePhases([
        { phase: 'watch', root: 'team-alpha', startedAt: '2026-12-16T10:00:00.000Z', substep: '/fixture/path' },
      ]),
    ).toBeNull();
    expect(
      readChoresActivePhases([
        { phase: 'watch', root: 'team-alpha', startedAt: '2026-12-16T10:00:00.000Z', substep: 'arbitrary free text' },
      ]),
    ).toBeNull();

    const census: DaemonHeapCensus = {
      at: '2026-12-16T10:01:00.000Z',
      daemon: null,
      chores: [
        {
          group: 'shared',
          mode: 'shared',
          teams: ['team-alpha'],
          pid: 1234,
          state: 'answered',
          heap: {
            pid: 1234,
            at: '2026-12-16T10:01:00.000Z',
            rssBytes: 64 * 1024 * 1024,
            heapSizeBytes: 32 * 1024 * 1024,
            heapCapacityBytes: 48 * 1024 * 1024,
            extraMemoryBytes: 8 * 1024 * 1024,
            objectCount: 50000,
            topTypes: [{ type: 'string', count: 20000 }],
          },
          activePhases: [
            { phase: 'watch', root: 'team-alpha', startedAt: '2026-12-16T10:00:40.000Z', substep: 'scan-mail' },
          ],
        },
      ],
    };
    const text = formatHeapCensusLines(census).join('\n');
    expect(text).toContain('watch@team-alpha:scan-mail since 2026-12-16T10:00:40.000Z');
  });
});
