import { expect, test } from 'bun:test';
import { idleWaitDiagnostic } from '../src/launch/execute.ts';

function diagnostic(text: string | null) {
  return JSON.parse(idleWaitDiagnostic('codex', text, 'unknown').split('idle-wait diagnostic: ')[1]!);
}

const STATUS = '  GPT-6.1-Sol high · main · Context 54% left · weekly 26% left';
const CHROME = `  ← for agents · ? for shortcuts${' '.repeat(134)}⚠ 1 warning · f2 to view`;

test('a timeout preserves the blank frame and accepts the corrected wide warning row', () => {
  const rows = ['', '› Ask Codex to do anything', '', STATUS, CHROME, ''];
  expect(diagnostic(rows.join('\n'))).toMatchObject({
    cli: 'codex', lastDuringWait: 'unknown', reading: 'idle', composer: 'idle', rows,
  });
});

test('a rejected trailing row and a missing composer frame name different reader boundaries', () => {
  const trailing = diagnostic(`\n› Ask Codex to do anything\n\n${STATUS}\n${CHROME}\nunknown tail`);
  expect(trailing.reading).toBe('unknown');
  expect(trailing.reason).toBe('no status row with accepted trailing chrome');
  const frame = diagnostic(`› Ask Codex to do anything\n\n${STATUS}\n${CHROME}\n`);
  expect(frame.reading).toBe('unknown');
  expect(frame.reason).toBe('status row found; a complete composer frame was not proven');
});

test('timeout output is bounded and removes styling, control strings and control characters', () => {
  const text = Array.from({ length: 25 }, (_, i) => `${i}:\x1b[31m${'x'.repeat(600)}\x1b[0m\x1b]0;hidden\x07\x00`).join('\n');
  const out = diagnostic(text);
  expect(out.rows).toHaveLength(20);
  expect(out.rows[0].startsWith('5:')).toBe(true);
  expect(out.rows.every((row: string) => row.length <= 513)).toBe(true);
  expect(JSON.stringify(out)).not.toContain('hidden');
  expect(out.rows.join('')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  expect(out.rows.at(-1)).toEndWith('…');
});

test('an unreadable timeout is distinct from an empty captured screen', () => {
  expect(diagnostic(null)).toMatchObject({ reading: 'unknown', rows: [], reason: 'the timeout screen could not be read' });
  expect(diagnostic('')).toMatchObject({ reading: 'unknown', rows: [''], reason: 'no status row with accepted trailing chrome' });
});
