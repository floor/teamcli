// A line TeamCLI typed that is still in a seat's box is TeamCLI's own, never a person's draft
// (src/watch/own-box.ts). The watch's unsent check does not report it as somebody's input; any
// other text in the box still is. Frames are the Codex 0.167.0 unsent capture with the box's text
// replaced. No live pane.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rulesFileHash, rulesLine } from '../src/launch/rules-file.ts';
import type { CheckContext, Report, SeatObservation } from '../src/watch/check.ts';
import { unsent } from '../src/watch/checks/unsent.ts';
import { ownBoxText } from '../src/watch/own-box.ts';

const UNSENT = readFileSync(new URL('./fixtures/codex/0.167.0/unsent.txt', import.meta.url), 'utf8');
const boxed = (text: string): string => UNSENT.replace('Fix the failing test', text);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('what TeamCLI typed, proven by its exact form or its record', () => {
  test('the exit text alone is TeamCLI\'s own; with more words it is a draft', () => {
    expect(ownBoxText('codex', 'builder', boxed('/exit'))).toEqual({ kind: 'exit', text: '/exit' });
    expect(ownBoxText('codex', 'builder', boxed('/exit the loop first'))).toBeNull();
  });

  test('the seat\'s own pointer line is TeamCLI\'s; another seat\'s, or a recorded line\'s look-alike, is not', () => {
    const pointer = 'team: 3 unread messages waiting — read them all with: team drops --read --seat builder';
    expect(ownBoxText('codex', 'builder', boxed(pointer))?.kind).toBe('wake');
    expect(ownBoxText('codex', 'tester', boxed(pointer))).toBeNull();
    expect(ownBoxText('codex', 'builder', boxed('please read your inbox'))).toBeNull();
    expect(ownBoxText('codex', 'builder', boxed('please read your inbox'), () => ['please read your inbox'])?.kind).toBe('wake');
  });

  test('a rules line is TeamCLI\'s only while its file still has the hash it names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-box-'));
    dirs.push(dir);
    const path = join(dir, 'rules.md');
    writeFileSync(path, 'the standing rules\n');
    const line = rulesLine(path, rulesFileHash('the standing rules\n'));
    expect(ownBoxText('codex', 'builder', boxed(line))?.kind).toBe('rules');
    writeFileSync(path, 'other rules\n');
    expect(ownBoxText('codex', 'builder', boxed(line))).toBeNull();
  });

  test('the live Codex frame of 2026-11-28 (`› /exit`, two blank rows, the status row) is TeamCLI\'s own exit text', () => {
    // Six GPT seats showed this after f5cef8123 was installed, and status still read "unsent text":
    // the empty frame row in the box made the capture refuse the box.
    const live = readFileSync(new URL('./fixtures/exit-typing/codex-exit-leftover-ansi.txt', import.meta.url), 'utf8');
    expect(ownBoxText('codex', 'builder-codex-1', live)).toEqual({ kind: 'exit', text: '/exit' });
    // The same frame with a word on its empty row is a draft.
    const drafted = live.replace(/(\/exit[^\n]*\n[^\n]*\x1b\[48;2;65;69;76m) /, '$1x');
    expect(ownBoxText('codex', 'builder-codex-1', drafted)).toBeNull();
  });

  test('an empty box and an unreadable screen are nobody\'s', () => {
    expect(ownBoxText('codex', 'builder', null)).toBeNull();
    expect(ownBoxText('codex', 'builder', '')).toBeNull();
  });
});

describe('the unsent check never calls TeamCLI\'s own line somebody\'s input', () => {
  const ctx = (now: number): CheckContext => ({
    now,
    watch: { unsentAfter: 1 },
    once: (key: string, text: string, to: Report['to'] = 'operator') => ({ key, text, to }),
    keep: () => {},
    memory: (() => { const kept: Record<string, unknown> = {}; return <T>(kind: string, start: () => T): T => (kept[kind] ??= start()) as T; })(),
  }) as unknown as CheckContext;
  const seat = (ownBox?: 'exit' | 'wake'): SeatObservation => ({
    name: 'builder', running: true, quiet: true, working: false, prompt: false, queued: false,
    screen: { kind: 'unsent' }, draftSince: 0, ...(ownBox === undefined ? {} : { ownBox }),
  }) as unknown as SeatObservation;

  test('its own exit text is not reported; a draft is', () => {
    const at = ctx(0);
    const later = { ...at, now: 5_000 } as CheckContext;
    expect([...unsent.run(seat('exit'), at), ...unsent.run(seat('exit'), later)]).toEqual([]);
    const fresh = ctx(0);
    unsent.run(seat(), fresh);
    const told = [...unsent.run(seat(), { ...fresh, now: 5_000 } as CheckContext)] as Report[];
    expect(told.map((one) => one.text)).toEqual(['builder: its input box reads as holding text; nothing is typed there']);
  });
});
