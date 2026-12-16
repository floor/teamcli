// Own scratch 0.9.5 measurement: at offset 80, visible returned history rows 126-165;
// recent returned rows 206-239 and the current empty composer without changing the offset.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { paneRead, sessionSnapshotAsync, setHerdrRun, setPaneExec } from '../src/herdr.ts';
import { directRequestOf } from '../src/herdr-direct.ts';
import { readScreen } from '../src/watch/screen.ts';

const HISTORY = Array.from({ length: 40 }, (_, i) => `HISTORY-ROW-${126 + i}`).join('\n');
const BOTTOM = `LIVE-BOTTOM-SENTINEL\n${'─'.repeat(60)}\n>\n${'─'.repeat(60)}\n? for shortcuts   auto · Gemini 4 Neon · high`;
afterEach(() => { setPaneExec(null); setHerdrRun(null); });

test('a scrolled viewport never replaces the live bottom used for classification', () => {
  const calls: string[][] = [];
  setPaneExec(args => {
    calls.push(args);
    return args[args.indexOf('--source') + 1] === 'recent' ? BOTTOM : HISTORY;
  });
  expect(readScreen('antigravity', paneRead('synthetic-pane', 40, 'synthetic-session') ?? undefined)).toEqual({ kind: 'idle' });
  expect(calls).toEqual([['--session', 'synthetic-session', 'pane', 'read', 'synthetic-pane', '--source', 'recent', '--lines', '40', '--format', 'ansi']]);
});

test('a plain retry keeps the live-bottom source and the same session and line bound', () => {
  const calls: string[][] = [];
  setPaneExec(args => {
    calls.push(args);
    if (args.includes('--format')) throw new Error('unsupported styled read');
    return args[args.indexOf('--source') + 1] === 'recent' ? BOTTOM : HISTORY;
  });
  expect(paneRead('synthetic-pane', 14, 'synthetic-session')).toBe(BOTTOM);
  expect(calls[1]).toEqual(['--session', 'synthetic-session', 'pane', 'read', 'synthetic-pane', '--source', 'recent', '--lines', '14']);
});

test('a normal-buffer Claude frame stays idle when its viewport shows older history', () => {
  const bottom = readFileSync(new URL('./fixtures/claude-code/2.1.289/idle-suggestion-plain.txt', import.meta.url), 'utf8');
  setPaneExec(args => args[args.indexOf('--source') + 1] === 'recent' ? bottom : HISTORY);
  expect(readScreen('claude-code', paneRead('synthetic-pane', 40, 'synthetic-session') ?? undefined)).toEqual({ kind: 'idle' });
});

test('the live-bottom read stays on the direct socket fast path', () => {
  expect(directRequestOf(['pane', 'read', 'synthetic-pane', '--source', 'recent', '--lines', '40', '--format', 'ansi']))
    .toEqual({ method: 'pane.read', params: { pane_id: 'synthetic-pane', source: 'recent', lines: 40, format: 'ansi' } });
});

for (const offset of [0, 80]) {
  test(`the existing session snapshot carries viewport offset ${offset} without another host read`, async () => {
    const calls: string[][] = [];
    setHerdrRun(args => {
      calls.push(args);
      return { snapshot: {
        agents: [{ name: 'worker', pane_id: 'synthetic-pane', workspace_id: 'synthetic-room', agent_status: 'done' }],
        workspaces: [{ workspace_id: 'synthetic-room' }],
        panes: [{ pane_id: 'synthetic-pane', scroll: { offset_from_bottom: offset, viewport_rows: 40 } }],
      } };
    });
    const reading = await sessionSnapshotAsync('synthetic-session', {});
    expect(reading?.agents[0]).toMatchObject({ viewport: { offsetFromBottom: offset, rows: 40 } });
    expect(calls).toEqual([['api', 'snapshot']]);
  });
}
