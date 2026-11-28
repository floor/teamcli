// The out-of-tokens and model-fault readers (src/quota/token-fallback.ts) on a Claude Code pane
// as it is really drawn: the box between two rules, two status rows under it, and a trailing
// blank. Seen 2026-11-28: tester-glm's GLM limit rows and md3io's Kimi model fault both sat above
// that chrome, out of the six-row tail, so the readers missed them. No live pane.
import { describe, expect, test } from 'bun:test';
import { modelFaultTail, outOfTokensReset, outOfTokensTail, repeatedApiErrorTail } from '../src/quota/token-fallback.ts';
import { readScreen } from '../src/watch/screen.ts';
import { claudeBox } from './helpers.ts';

const ECHO = '❯ team: 11 unread messages waiting — read them all with: team drops --read --seat tester-glm [w:9cfb]';
// The incident row: the compaction failure and the 429 on one row, the limit in brackets.
const GLM_COMPACTION = '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7] · /clear to start fresh';
// The limit alone, as a GLM endpoint prints it.
const GLM_LIMIT = '  ⎿  API Error: Request rejected (429) · [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28][20261128064658cbdff62381d941a7]';
// The incident row as a narrower pane wraps it onto the text column.
const GLM_WRAPPED = [
  '  ⎿  Prompt is too long · automatic compaction failed: API Error: Request rejected (429) ·',
  '     [1310][Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-29 16:33:28]',
  '     [20261128064658cbdff62381d941a7] · /clear to start fresh',
].join('\n');
const KIMI = "  ⎿  API Error: 404 There's an issue with the selected model (k3-256k). It may not exist or you may not have access to it. Run /model to pick a different model.";

const pane = (row: string): string => `${ECHO}\n${row}\n\n${claudeBox('')}`;

describe('the live tail of a Claude Code pane reaches above its box', () => {
  test('the row sits seventh from the bottom or higher: the six-row tail never saw it', () => {
    for (const row of [GLM_COMPACTION, GLM_LIMIT, KIMI]) {
      const rows = pane(row).split('\n');
      expect(rows.length - 1 - rows.lastIndexOf(row)).toBeGreaterThanOrEqual(6);
    }
  });

  for (const [name, row] of [['the GLM compaction row', GLM_COMPACTION], ['the GLM compaction row, wrapped', GLM_WRAPPED], ['the GLM limit row', GLM_LIMIT]] as const) {
    test(`${name} is out of tokens, its zone-less reset read as printed`, () => {
      expect(outOfTokensTail('claude-code', pane(row))).toBe(true);
      expect(outOfTokensReset(pane(row), 'claude-code')).toBe('2026-11-29 16:33:28');
      expect(modelFaultTail('claude-code', pane(row))).toBe(false);
    });
  }

  test('the Kimi row is a model fault, never quota', () => {
    expect(modelFaultTail('claude-code', pane(KIMI))).toBe(true);
    expect(outOfTokensTail('claude-code', pane(KIMI))).toBe(false);
    expect(readScreen('claude-code', pane(KIMI))).toEqual({ kind: 'provider error', reason: 'model' });
  });

  test('a 429 after the compaction failure is a limit, not a repeated client error', () => {
    // Two turns that both ended on the incident row: the row is read past its prefix, and a 429
    // stays the out-of-tokens reading's.
    const twice = `${ECHO}\n${GLM_COMPACTION}\n${ECHO}\n${GLM_COMPACTION}\n\n${claudeBox('')}`;
    expect(repeatedApiErrorTail('claude-code', twice)).toBeNull();
    const four = twice.replaceAll('Request rejected (429)', 'Request rejected (403)');
    expect(repeatedApiErrorTail('claude-code', four)).toBe('403');
  });

  test('a row above the turn, or typed at the prompt, is not the tail', () => {
    // A finished turn: the completion row ends it, and the sentence above it is history.
    const finished = `⏺ Bash(cat notes)\n${KIMI}\n${GLM_LIMIT}\n\n✻ Worked for 3s · done 4:00 AM\n\n${claudeBox('')}`;
    expect(modelFaultTail('claude-code', finished)).toBe(false);
    expect(outOfTokensTail('claude-code', finished)).toBe(false);
    // An answer that quotes the row with later prose under it: the turn went on.
    const answered = `⏺ The sender quoted:\n${GLM_LIMIT}\n  so I checked the quota first.\n\n${claudeBox('')}`;
    expect(outOfTokensTail('claude-code', answered)).toBe(false);
    // The words in a prompt echo are typed text, never the CLI's own output.
    const typed = `❯ quoting: ${GLM_LIMIT.trim()}\n\n${claudeBox('')}`;
    expect(outOfTokensTail('claude-code', typed)).toBe(false);
  });
});
