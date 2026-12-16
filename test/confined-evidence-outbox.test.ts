import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { logLine } from '../src/log.ts';
import {
  outboxFolder,
  relayOutboxes,
  type OutboxCommand,
  type RelayCaller,
  type RelaySources,
} from '../src/send/confined-outbox.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { fixtureBase } from './helpers.ts';

let scratchParent: string | undefined;
const made: string[] = [];
const chmodRestore: { path: string; mode: number }[] = [];

afterEach(() => {
  for (const item of chmodRestore.splice(0).reverse()) {
    try { chmodSync(item.path, item.mode); } catch { /* cleaned below */ }
  }
  discardFixtures(made.splice(0), { roots: scratchParent === undefined ? [] : [scratchParent] });
});

function makeTeam(): { root: string; dir: string; outbox: string } {
  const root = fixtureBase('evidence-outbox-');
  scratchParent ??= dirname(root);
  made.push(root);
  const dir = join(root, '.agents');
  mkdirSync(join(dir, 'seat-state', 's', 'keeper', 'outbox-v2'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        s: {
          seats: {
            keeper: { stage: 'ready', pane: 'pane-k', workspace: 'w1' },
          },
          worktrees: {},
        },
      },
    }, null, 2)}\n`,
  );
  const outbox = outboxFolder(dir, 's', 'keeper', 2)!;
  return { root, dir, outbox };
}

type Ran = { command: OutboxCommand; argv: string[]; cwd: string; caller: RelayCaller };

function makeSources(now: () => Date, overrides: Partial<RelaySources> = {}): {
  sources: RelaySources;
  ran: Ran[];
  logged: string[];
} {
  const ran: Ran[] = [];
  const logged: string[] = [];
  const sources: RelaySources = {
    recordedPane: (seat) => (seat === 'keeper' ? 'pane-k' : undefined),
    agents: () => [{ name: 'keeper', pane: 'pane-k' }],
    run: async (command, argv, cwd, caller) => {
      ran.push({ command, argv, cwd, caller });
      return { code: 0, out: `sent ${argv.join(' ')}\n`, err: '' };
    },
    now,
    log: (line) => logged.push(line),
    seal: () => true,
    ...overrides,
  };
  return { sources, ran, logged };
}

function writeLogRecord(
  outbox: string,
  overrides: Record<string, unknown> = {},
  id = randomUUID(),
): { id: string; path: string } {
  const record = {
    v: 2,
    id,
    command: 'log',
    tag: 'send',
    what: 'delivered message',
    seat: 'keeper',
    session: 's',
    pane: 'pane-k',
    at: '2026-12-16T17:00:00.000Z',
    ...overrides,
  };
  const path = join(outbox, `${id}.log.json`);
  writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return { id, path };
}

function teamLogLines(dir: string): string[] {
  const path = join(dir, 'team.log');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0);
}

describe('confined evidence outbox (outbox-v2 fire-and-forget log records)', () => {
  test('a refused write on read-only .agents stages into outbox-v2 and lands one verified, daemon-stamped, namespaced line', async () => {
    const { dir, outbox } = makeTeam();
    const seatTime = new Date('2026-12-16T17:00:00.000Z');
    const daemonTime = new Date('2026-12-16T17:00:05.000Z');

    // Simulate sandbox refusal on .agents (EACCES/EPERM) while seat-state/<session>/<seat>/ remains writable.
    chmodSync(dir, 0o500);
    chmodRestore.push({ path: dir, mode: 0o700 });

    const prevPane = process.env.HERDR_PANE_ID;
    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      process.env.HERDR_PANE_ID = 'pane-k';
      logLine(dir, 'send', 'spoofed-caller', 'hello\x1b[31m\nworld', seatTime);
    } finally {
      process.stderr.write = origWrite;
      if (prevPane === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = prevPane;
    }

    // Staged in outbox-v2 with no "evidence write refused" warning.
    const staged = readdirSync(outbox).filter((name) => name.endsWith('.log.json'));
    expect(staged).toHaveLength(1);
    expect(warnings.join('')).not.toContain('evidence write refused');

    // Restore .agents so the daemon (outside the sandbox) can write team.log.
    chmodSync(dir, 0o700);
    const { sources } = makeSources(() => daemonTime);
    await relayOutboxes(dir, 's', ['keeper'], sources);

    // Fire-and-forget: outbox-v2 is completely clean (no .result.json or .consumed).
    expect(readdirSync(outbox)).toEqual([]);

    const lines = teamLogLines(dir);
    expect(lines).toHaveLength(1);
    // Daemon stamps its own time, namespaces the tag, uses verified seat caller, and runs plainLine.
    expect(lines[0]).toBe(`${daemonTime.toISOString()} seat-log:send [keeper] hello world`);
  });

  test('non-sandbox integrity refusal (hard-linked team.log) never falls back to outbox-v2', () => {
    const { root, dir, outbox } = makeTeam();
    const logPath = join(dir, 'team.log');
    writeFileSync(logPath, 'existing\n');
    linkSync(logPath, join(root, 'team.log.hardlink'));

    const prevPane = process.env.HERDR_PANE_ID;
    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      process.env.HERDR_PANE_ID = 'pane-k';
      logLine(dir, 'send', 'keeper', 'should refuse directly', new Date('2026-12-16T17:00:00.000Z'));
    } finally {
      process.stderr.write = origWrite;
      if (prevPane === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = prevPane;
    }

    expect(readdirSync(outbox)).toEqual([]);
    expect(warnings.join('')).toContain('evidence write refused');
  });

  test('forged seat, pane, privileged/malformed tag, symlink, hardlink (nlink > 1), oversized (> 2 KiB), and stale records are refused', async () => {
    const { root, dir, outbox } = makeTeam();
    const daemonTime = new Date('2026-12-16T17:01:00.000Z');
    const { sources } = makeSources(() => daemonTime);

    // 1. Forged seat name
    writeLogRecord(outbox, { seat: 'lead', what: 'FORGED_SEAT' });
    // 2. Forged session name
    writeLogRecord(outbox, { session: 'other', what: 'FORGED_SESSION' });
    // 3. Forged pane
    writeLogRecord(outbox, { pane: 'pane-other', what: 'FORGED_PANE' });
    // 4. Privileged / forbidden / malformed tags
    for (const badTag of ['lead-churn', 'grant', 'approve', 'delegate', 'record-write', 'send [owner]', 'seat-log:send', 'UPPER']) {
      writeLogRecord(outbox, { tag: badTag, what: `FORGED_TAG_${badTag}` });
    }
    // 5. Stale record (> 10 min old)
    writeLogRecord(outbox, { at: '2026-12-16T16:40:00.000Z', what: 'STALE_RECORD' });
    // 6. Oversized (> 2 KiB request)
    writeLogRecord(outbox, { what: 'X'.repeat(2_200) });
    // 7. Symlinked log file
    const linkTarget = join(root, 'outside.log.json');
    const linkId = randomUUID();
    writeFileSync(linkTarget, `${JSON.stringify({ v: 2, id: linkId, command: 'log', tag: 'send', what: 'SYMLINK_FORGERY', seat: 'keeper', session: 's', pane: 'pane-k', at: '2026-12-16T17:00:00.000Z' })}\n`);
    symlinkSync(linkTarget, join(outbox, `${linkId}.log.json`));
    // 8. Hard-linked log file (nlink === 2)
    const hardRec = writeLogRecord(outbox, { what: 'HARDLINK_FORGERY' });
    linkSync(hardRec.path, join(root, 'hardlinked.log.json'));

    // Also include ONE valid record whose `what` exceeds 1 KiB (within <= 2 KiB JSON) to prove 1 KiB truncation.
    writeLogRecord(outbox, { tag: 'reply', what: 'A'.repeat(1_400) });

    await relayOutboxes(dir, 's', ['keeper'], sources);
    expect(readdirSync(outbox)).toEqual([]);

    const lines = teamLogLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`${daemonTime.toISOString()} seat-log:reply [keeper] `);
    const messagePart = lines[0]!.slice(`${daemonTime.toISOString()} seat-log:reply [keeper] `.length);
    expect(Buffer.byteLength(messagePart, 'utf8')).toBeLessThanOrEqual(1_024);

    // Live terminal-host corroboration mismatch also refuses.
    writeLogRecord(outbox, { what: 'WRONG_LIVE_AGENT' });
    const { sources: wrongHost } = makeSources(() => daemonTime, {
      agents: () => [{ name: 'other', pane: 'pane-k' }],
    });
    await relayOutboxes(dir, 's', ['keeper'], wrongHost);
    expect(teamLogLines(dir)).toHaveLength(1);
  });

  test('a flood of evidence records is rate-capped with one note per window and never starves send requests', async () => {
    const { root, dir, outbox } = makeTeam();
    let currentTime = new Date('2026-12-16T17:05:00.000Z');
    const { sources, ran } = makeSources(() => currentTime);

    // Flood 45 valid evidence records PLUS 2 send requests in the same outbox-v2 folder.
    for (let i = 0; i < 45; i += 1) {
      writeLogRecord(outbox, { tag: 'send', what: `flood-line-${i}`, at: currentTime.toISOString() });
    }
    for (let i = 0; i < 2; i += 1) {
      const id = randomUUID();
      writeFileSync(
        join(outbox, `${id}.request.json`),
        `${JSON.stringify({
          v: 2,
          id,
          command: 'send',
          argv: ['lead', `urgent-${i}`],
          cwd: root,
          seat: 'keeper',
          session: 's',
          pane: 'pane-k',
          at: currentTime.toISOString(),
        })}\n`,
        { mode: 0o600 },
      );
    }

    // Pass 1: BOTH send commands run immediately despite 45 queued log records.
    await relayOutboxes(dir, 's', ['keeper'], sources);
    expect(ran).toHaveLength(2);
    expect(ran.map((r) => r.command)).toEqual(['send', 'send']);

    // Drain any remaining flooded log records on pass 2.
    await relayOutboxes(dir, 's', ['keeper'], sources);
    const remainingLogs = readdirSync(outbox).filter((name) => name.endsWith('.log.json'));
    expect(remainingLogs).toEqual([]);

    const lines = teamLogLines(dir);
    const normalLines = lines.filter((line) => line.includes(' seat-log:send [keeper] '));
    const rateNotes = lines.filter((line) => line.includes(' seat-log:rate-limit [keeper] '));
    expect(normalLines).toHaveLength(30);
    expect(rateNotes).toHaveLength(1);

    // Next minute window opens cleanly.
    currentTime = new Date(currentTime.getTime() + 61_000);
    writeLogRecord(outbox, { tag: 'send', what: 'after-window', at: currentTime.toISOString() });
    await relayOutboxes(dir, 's', ['keeper'], sources);
    expect(teamLogLines(dir).some((line) => line.includes('after-window'))).toBe(true);
  });
});
