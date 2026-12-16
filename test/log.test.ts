import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readdirSync, utimesSync, linkSync, lstatSync, symlinkSync, mkdirSync, renameSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { logLine } from '../src/log.ts';
import { cliHookSettingsPath } from '../src/launch/cli-hook.ts';
import { LOG_FILE } from '../src/state.ts';
import { updateState } from '../src/state.ts';
import { recordLeadChurn, recentLeadChurn } from '../src/config/staffing-limits.ts';
import { runSend } from '../src/commands/send.ts';
import { runReply } from '../src/commands/reply.ts';
import { plantRecord, recordDir } from '../src/commands/messages.ts';
import { recordAt, testIo } from './helpers.ts';
import { world, fake, NOW as MAIL_NOW } from './send-native-fixtures.ts';

describe('the log is evidence, never a decision', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'team-log-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const agents = () => join(dir, '.agents');

  test('a line lands whole when it can be written', () => {
    logLine(agents(), 'up', 'owner', 'refused: something', new Date('2026-10-07T12:00:00.000Z'));
    expect(readFileSync(join(agents(), LOG_FILE), 'utf8')).toBe('2026-10-07T12:00:00.000Z up [owner] refused: something\n');
  });

  test('a refused hard-linked log names its path and link count; moving it aside permits a fresh log', () => {
    mkdirSync(agents());
    const path = join(agents(), LOG_FILE);
    const sibling = join(dir, 'archive.log');
    writeFileSync(path, 'archived evidence\n');
    linkSync(path, sibling);
    const warnings: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { warnings.push(String(chunk)); return true; });
    try {
      logLine(agents(), 'up', 'owner', 'first refusal');
      logLine(agents(), 'up', 'owner', 'same refusal');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(path);
      expect(warnings[0]).toContain('2 hard links');
      expect(readFileSync(sibling, 'utf8')).toBe('archived evidence\n');
      renameSync(path, join(dir, 'moved-aside.log'));
      logLine(agents(), 'up', 'owner', 'fresh evidence');
      expect(statSync(path).nlink).toBe(1);
      expect(statSync(path).ino).not.toBe(statSync(sibling).ino);
      expect(readFileSync(path, 'utf8')).toContain('fresh evidence');
      expect(readFileSync(sibling, 'utf8')).toBe('archived evidence\n');
    } finally { stderr.mockRestore(); }
  });

  test('a log path that is a directory is dropped, never thrown', () => {
    // A write that can only fail is the owner's business, not the command's: nothing here throws.
    mkdirSync(join(agents(), LOG_FILE), { recursive: true });
    expect(() => logLine(agents(), 'up', 'owner', 'refused: something')).not.toThrow();
    expect(statSync(join(agents(), LOG_FILE)).isDirectory()).toBe(true);
  });

  test('a `.agents` that is a file is dropped, never thrown', () => {
    writeFileSync(agents(), 'not a directory\n');
    expect(() => logLine(agents(), 'watch', 'watch', 'readings: unread')).not.toThrow();
  });

  test('rotation accounts for the incoming line and keeps three complete segments', () => {
    mkdirSync(agents());
    const path = join(agents(), LOG_FILE), previous = 'x'.repeat(999_990);
    writeFileSync(path, previous);
    logLine(agents(), 'send', 'lead', 'a new evidence line');
    expect(statSync(path).size).toBeLessThanOrEqual(1_000_000);
    expect(readFileSync(`${path}.1`, 'utf8')).toBe(previous);
    for (let n = 0; n < 3; n++) {
      writeFileSync(path, 'x'.repeat(1_000_000));
      logLine(agents(), 'send', 'lead', `next segment ${n}`);
    }
    expect(existsSync(`${path}.2`)).toBe(true);
    expect(existsSync(`${path}.3`)).toBe(false);
  });

  test('an already over-cap log recovers on its next write and readers retain the prior evidence', () => {
    const now = new Date('2026-12-16T03:40:00.000Z');
    recordLeadChurn(agents(), 'add', 'lead', 'worker', now);
    const path = join(agents(), LOG_FILE), prior = readFileSync(path, 'utf8');
    writeFileSync(path, prior + ' '.repeat(1_000_013 - Buffer.byteLength(prior)));
    logLine(agents(), 'send', 'lead', 'fresh evidence after rotation', now);
    expect(readFileSync(path, 'utf8')).toContain('fresh evidence after rotation');
    expect(statSync(path).size).toBeLessThan(1_000_000);
    expect(readFileSync(`${path}.1`, 'utf8')).toStartWith(prior);
    expect(recentLeadChurn(agents(), now)).toBe(1);
  });

  test('hard-linked retained slots are preserved aside and the over-cap live log recovers automatically', () => {
    mkdirSync(agents()); const path = join(agents(), LOG_FILE);
    writeFileSync(path, 'x'.repeat(1_000_013));
    const snapshots: string[] = [];
    for (const n of [1, 2]) {
      const slot = `${path}.${n}`; writeFileSync(slot, `old evidence ${n}`);
      const snapshot = join(dir, `snapshot-${n}`); snapshots.push(snapshot);
      linkSync(slot, snapshot); linkSync(slot, join(dir, `other-snapshot-${n}`));
    }
    const warnings: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => { warnings.push(String(chunk)); return true; });
    try { logLine(agents(), 'reply', 'lead', 'fresh evidence'); }
    finally { stderr.mockRestore(); }
    expect(readFileSync(path, 'utf8')).toContain('fresh evidence');
    expect(statSync(path).size).toBeLessThan(1_000_000);
    expect(readdirSync(agents()).filter(name => name.includes('.quarantine-'))).toHaveLength(2);
    for (const [at, snapshot] of snapshots.entries()) {
      expect(readFileSync(snapshot, 'utf8')).toBe(`old evidence ${at + 1}`);
      expect(statSync(snapshot).nlink).toBe(3);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('quarantin');
  });

  test('a symlinked retained slot is moved as a link and never writes through its target', () => {
    mkdirSync(agents()); const path = join(agents(), LOG_FILE), target = join(dir, 'unrelated-target');
    writeFileSync(path, 'x'.repeat(1_000_013)); writeFileSync(target, 'untouched target'); symlinkSync(target, `${path}.1`);
    logLine(agents(), 'reply', 'lead', 'fresh evidence');
    expect(readFileSync(path, 'utf8')).toContain('fresh evidence');
    expect(readFileSync(target, 'utf8')).toBe('untouched target');
    const parked = readdirSync(agents()).find(name => name.includes('.quarantine-'));
    expect(parked).toBeDefined();
    expect(lstatSync(join(agents(), parked!)).isSymbolicLink()).toBe(true);
  });


  test('a successful socket send keeps its delivery result when the evidence log is unusable', async () => {
    const made = world(['socket', 'drop']);
    try {
      const settings = cliHookSettingsPath(made.dir, 'acme', 'lead')!;
      mkdirSync(dirname(settings), { recursive: true });
      writeFileSync(settings, JSON.stringify({ crossSessionInbound: 'accept' }));
      const before = new Date(Date.now() - 60_000);
      utimesSync(settings, before, before);
      writeFileSync(join(made.sockets, '222.sock'), '');
      const path = join(made.dir, LOG_FILE);
      if (existsSync(path)) renameSync(path, join(made.root, 'earlier-evidence.log'));
      mkdirSync(path);
      const io = testIo(made.root, { kind: 'owner' });
      const host = fake(made);
      const code = await runSend(['lead', 'synthetic socket send'], io, host);
      expect({ code, refusal: io.err }).toMatchObject({ code: 0 });
      expect(host.frames.length).toBeGreaterThan(0);
      expect(io.out).toContain('socket');
      expect(statSync(path).isDirectory()).toBe(true);
    } finally { made.cleanup(); }
  });

  for (const sink of ['throw', 'capture']) for (const command of ['send', 'reply']) {
    test(`${command} keeps its mail outcome when the log refuses and the warning sink is ${sink}`, async () => {
      const made = world(['drop']);
      try {
        updateState(made.dir, state => { state.sessions.acme = { seats: { helper: { stage: 'ready', pane: 'pane-helper' }, lead: { stage: 'ready', pane: 'pane-lead-1' } }, worktrees: {} }; });
        const answered = 'a1000000-0000-4000-8000-000000000001';
        const response = 'a1000000-0000-4000-8000-000000000002';
        if (command === 'reply') plantRecord(made.home, made.root, 'acme', 'helper', answered, 'synthetic question', { from: 'lead', at: MAIL_NOW.toISOString() });
        const path = join(made.dir, LOG_FILE);
        if (existsSync(path)) renameSync(path, join(made.root, 'earlier-evidence.log'));
        if (sink === 'throw') mkdirSync(path);
        else {
          writeFileSync(path, 'x'.repeat(1_000_013));
          writeFileSync(`${path}.1`, 'retained evidence');
          linkSync(`${path}.1`, join(made.root, 'retained-snapshot'));
        }
        const io = testIo(made.root, { kind: 'seat', name: 'helper', pane: 'pane-helper', session: 'acme' });
        let code: number | undefined, error: string | undefined;
        const warnings: string[] = [];
        const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => {
          if (sink === 'throw') throw new Error('synthetic warning sink failure');
          warnings.push(String(chunk)); return true;
        });
        try {
          code = command === 'send'
            ? await runSend(['lead', 'synthetic send'], io, fake(made))
            : await runReply([answered, 'synthetic reply'], io, { home: made.home, now: () => MAIL_NOW, newId: () => response, send: fake(made) });
        } catch (caught) { error = String(caught); }
        finally { stderr.mockRestore(); }
        expect({ command, code, error, refusal: io.err }).toMatchObject({ command, code: command === 'reply' ? 0 : 1, error: undefined });
        if (command === 'send') expect(io.err).toContain('no live route');
        const drops = recordDir(made.root, 'acme', 'lead');
        const records = readdirSync(drops).filter(name => /^[a-f0-9]{8}-[a-f0-9-]+$/.test(name));
        expect(records.some(name => recordAt(join(drops, name)).payload.body.includes(`synthetic ${command}`))).toBe(true);
        if (sink === 'capture') expect(warnings).toHaveLength(1);
      } finally { made.cleanup(); }
    });
  }
});
