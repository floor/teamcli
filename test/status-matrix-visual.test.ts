// Real captures from the status matrix, with synthetic hosts only: no CLI or pane is used.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { namedLaunchDialog } from '../src/launch/named-dialog.ts';
import { deliverTypedWake, type TypedWakeHost } from '../src/send/typed-wake.ts';
import { readSeatState } from '../src/status/state-reading.ts';
import { classifyComposer, hasBackgroundWork, readBox, readScreen } from '../src/watch/screen.ts';

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
const NOW = new Date('2026-12-13T13:40:00Z');
const state = (cli: string, screenText: string, status = 'idle') => readSeatState({
  cli, name: 'worker', status, screenText, unsentSince: undefined, now: NOW,
});
const named = [
  ['claude-code/2.1.346/folder-trust-repository.txt', 'trust', 'folder trust'],
  ['claude-code/2.1.346/mcp-project-approval.txt', 'confirmation', 'MCP server approval'],
  ['claude-code/2.1.330/bypass-permissions.txt', 'confirmation', 'Bypass Permissions'],
] as const;

describe('status matrix named Claude dialogs', () => {
  test.each(named)('%s keeps its concrete kind', (path, kind, name) => {
    const raw = fixture(path);
    expect(namedLaunchDialog('claude-code', raw)?.name).toContain(name);
    expect(readScreen('claude-code', raw).kind).toBe(kind);
    expect(state('claude-code', raw).state).toContain(kind === 'trust' ? 'blocked: trust' : 'blocked: dialog (confirmation)');
  });

  test.each(named)('%s above a ready composer is history', (path) => {
    const raw = `${fixture(path)}\n${fixture('claude-code/2.1.302/idle.txt')}`;
    expect(readScreen('claude-code', raw).kind).toBe('idle');
  });

  test('a real question keeps its question classification', () => {
    const raw = fixture('claude-code/2.1.302/question.txt');
    expect(readScreen('claude-code', raw).kind).toBe('question');
    expect(state('claude-code', raw).state).toBe('blocked: dialog (question)');
  });

  test.each([
    fixture('claude-code/2.1.330/bypass-permissions.txt'),
    'Quick safety check:\nThis folder is part of the repository at:\n❯ No, exit\nYes, I trust this folder and its repository\nenter to confirm · esc to cancel',
  ])('a historical warning cannot rename a later real question with the same footer', (history) => {
    const footer = history.includes('Bypass Permissions') ? 'Enter to confirm · Esc to cancel' : 'enter to confirm · esc to cancel';
    const raw = `${history}\n☐ Strategy\nWhich path?\n❯ 1. Existing\n  2. New\n${footer}`;
    expect(readScreen('claude-code', raw).kind).toBe('question');
  });
});

describe('status matrix background work', () => {
  const panel = fixture('claude-code/background-tasks-panel.txt');
  test('the captured Claude task panel shows running background work', () => {
    expect(readScreen('claude-code', panel).kind).toBe('working');
    expect(hasBackgroundWork('claude-code', panel)).toBe(true);
    expect(state('claude-code', panel).state).toBe('working: background');
    expect(state('claude-code', panel, 'working').state).toBe('working: background');
  });

  test('a scheduled-only panel does not claim work is running', () => {
    const scheduled = panel.replace(/^.*⏺.*running.*\n/gm, '');
    expect(readScreen('claude-code', scheduled).kind).not.toBe('working');
    expect(hasBackgroundWork('claude-code', scheduled)).toBe(false);
  });

  test.each([
    ['cursor', 'cursor/2026.10.01/task-idle.txt'],
    ['cursor', 'cursor/2026.10.01/tasks-idle.txt'],
    ['antigravity', 'antigravity/background-tasks-idle.txt'],
  ])('%s %s keeps its composer and reports background work', (cli, path) => {
    const raw = fixture(path);
    expect(readScreen(cli, raw).kind).toBe(cli === 'antigravity' ? 'working' : 'idle');
    expect(classifyComposer(cli, raw.split('\n')).kind).toBe('idle');
    expect(hasBackgroundWork(cli, raw)).toBe(true);
    expect(state(cli, raw).state).toBe('working: background');
    expect(state(cli, raw, 'done').state).toBe('working: background');
  });

  test('a task count quoted above a ready Cursor composer is not a background hint', () => {
    const raw = `  2 tasks\n${fixture('cursor/2026.10.01/idle.txt')}`;
    expect(hasBackgroundWork('cursor', raw)).toBe(false);
  });

  test('a Claude agent count alone does not turn a captured ready prompt into working status', () => {
    // The capture README says nothing was submitted; agents may exist without a live task.
    expect(state('claude-code', fixture('claude-code/2.1.326/idle.txt')).state).toBe('ready');
  });

  test('background text cannot take precedence over a real Claude question', () => {
    const raw = `${panel}\n${fixture('claude-code/2.1.302/question.txt')}`;
    expect(readScreen('claude-code', raw).kind).toBe('question');
    expect(state('claude-code', raw).state).toBe('blocked: dialog (question)');
  });
});

describe('status matrix alternate composers', () => {
  test('Claude shell-mode draft is visible to status, never an automatic wake target', async () => {
    const raw = fixture('claude-code/2.1.289/bash-mode-ansi.txt');
    expect(readScreen('claude-code', raw).kind).toBe('unsent');
    expect(state('claude-code', raw).state).toBe('draft ?');
    expect(classifyComposer('claude-code', raw.split('\n')).kind).toBe('unknown');
    expect(readBox('claude-code', raw)).toBeNull();
    const writes: string[] = [];
    const host: TypedWakeHost = { read: async () => raw, type: async () => { writes.push('text'); return true; },
      enter: async () => { writes.push('enter'); return true; },
      key: async () => { writes.push('key'); return true; }, wait: async () => {} };
    const out = await deliverTypedWake(host, 'pane-1', 'read the inbox', 'claude-code', { settleMs: 1, pollMs: 1, verifyMs: 1 });
    expect(out.delivered).toBe(false);
    expect(writes).toEqual([]);
  });

  test('narrow Cursor paste remains a draft', () => {
    const raw = fixture('cursor/2026.10.01/rules-pasted-narrow.txt');
    expect(readScreen('cursor', raw).kind).toBe('unsent');
    expect(state('cursor', raw).state).toBe('draft ?');
    expect(classifyComposer('cursor', raw.split('\n')).kind).toBe('unknown');
    expect(readBox('cursor', raw)).toBeNull();
  });

  test('compact Grok empty input is ready', () => {
    const raw = fixture('grok/1.0.50/compact-mode.txt');
    expect(readScreen('grok', raw).kind).toBe('idle');
    expect(classifyComposer('grok', raw.split('\n')).kind).toBe('idle');
    expect(state('grok', raw).state).toBe('ready');
  });

  test.each([
    ['claude-code', 'claude-code/2.1.302/question.txt'],
    ['cursor', 'cursor/2026.10.01/question.txt'],
    ['grok', 'grok/1.0.52/question.txt'],
  ])('%s question is never an alternate composer', (cli, path) => {
    expect(readScreen(cli, fixture(path)).kind).toBe('question');
  });
});
