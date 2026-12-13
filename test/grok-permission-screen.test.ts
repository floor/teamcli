// Grok 1.0.77's command approval is read as a permission prompt, so a seat stopped on it is
// routed like any other prompt and never read as unknown.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyPromptKind } from '../src/watch/status-events.ts';
import { classify } from '../src/watch/screen.ts';
import { readPermissionPrompt, permissionVersionSupported } from '../src/profiles/permission-answer.ts';

const fixture = (version: string, name: string): string =>
  readFileSync(join(import.meta.dir, 'fixtures', 'grok', version, name), 'utf8');

test('the 1.0.77 command approval classifies as permission', () => {
  const raw = fixture('1.0.77', 'permission.txt');
  expect(classify('grok', raw.split('\n')).kind).toBe('permission');
  expect(classifyPromptKind('grok', raw)).toBe('permission');
});

test('the 1.0.77 command approval in a narrow pane, its footer without the scrollback cell, classifies as permission', () => {
  // 2026-11-15: a seat stopped on this dialog was reported as an unrecognised screen. The capture
  // is from a live pane; its paths, ids and names are replaced.
  const raw = fixture('1.0.77', 'permission-narrow.txt');
  expect(raw).not.toContain('Esc:scrollback');
  expect(classify('grok', raw.split('\n')).kind).toBe('permission');
  expect(classifyPromptKind('grok', raw)).toBe('permission');
});

test('the 1.0.92 five-choice approval is permission in the watch’s 14-row pane read', () => {
  const raw = fixture('1.0.92', 'permission-macos.txt');
  const rows = raw.trimEnd().split('\n');
  expect(rows).toHaveLength(14);
  expect(classify('grok', rows).kind).toBe('permission');
  expect(classifyPromptKind('grok', raw)).toBe('permission');
});

test('the 1.0.52 answer widget stays a question, and an idle prompt is no permission', () => {
  expect(classify('grok', fixture('1.0.52', 'permission.txt').split('\n')).kind).toBe('question');
  expect(classify('grok', fixture('1.0.50', 'idle.txt').split('\n')).kind).not.toBe('permission');
});

test('the choices alone, without the select footer, are not read as the approval', () => {
  for (const raw of [fixture('1.0.77', 'permission.txt'), fixture('1.0.92', 'permission-macos.txt')]) {
    const rows = raw.split('\n').filter((line) => !/[0-9]+\/[0-9]+:select/.test(line));
    expect(classify('grok', rows).kind).not.toBe('permission');
  }
});

// Supplied layout only: no pane capture and no inferred version or answer keys.

const scoped = fixture('synthetic', 'permission-command-scoped.txt');

test('scoped command approval with nonconsecutive numbers is permission', () => {
  expect(classify('grok', scoped.split('\n')).kind).toBe('permission');
  expect(classifyPromptKind('grok', scoped)).toBe('permission');
});

test('Grok reader preserves the action, exact command, visible numbers and selected marker', () => {
  const prompt = readPermissionPrompt('grok', scoped)!;
  expect(prompt.kind).toBe('permission');
  expect(prompt.action).toBe('Read Antigravity help for directory flags');
  expect(prompt.command).toBe('agy --help');
  expect(prompt.question).toContain(prompt.action!); expect(prompt.question).toContain(prompt.command!);
  expect(prompt.options.map(option => option.option)).toEqual(['1', '3', '4', '5']);
  expect(prompt.options.map(option => option.label)).toEqual(['Always allow: agy --help', 'Yes, proceed',
    'No, reject (type to add feedback)', 'Never allow: agy --help']);
  expect(prompt.selectedOption).toBe('3');
  expect(prompt.unnumberedOptions).toEqual([{ label: "Yes, and don't ask again for anything (always-approve mode)", selected: false }]);
  expect(prompt.complete).toBe(true);
  expect(prompt.options.every(option => option.key === null)).toBe(true);
  expect(prompt.target).toBeNull();
  expect(permissionVersionSupported('grok', '2.0.15')).toBe(false);
});

test('outer frame and ANSI decoration do not change the command or selected choice', () => {
  for (const raw of [scoped.replace(/^\s*┃ ?/gm, ''), scoped.replaceAll('agy --help', '\x1b[32magy --help\x1b[0m')]) {
    const prompt = readPermissionPrompt('grok', raw)!;
    expect(prompt.command).toBe('agy --help'); expect(prompt.selectedOption).toBe('3'); expect(prompt.complete).toBe(true);
  }
});

test('the select footer is required; a transcript of the rows alone is not a permission dialog', () => {
  const raw = scoped.split('\n').filter(line => !line.includes('1/5:select')).join('\n');
  expect(classify('grok', raw.split('\n')).kind).not.toBe('permission');
  expect(readPermissionPrompt('grok', raw)).toBeNull();
});

test('missing command, duplicate numbers, two selections, extra rows or a clipped block stay incomplete', () => {
  for (const raw of [scoped.replace('  ┃  │ agy --help\n', ''),
    scoped.replace('  ┃  5 (○)', '  ┃  3 (○)'), scoped.replace('1 (○)', '1 (●)'),
    scoped.replace('  ┃  ← widen', '  ┃  unexpected row\n  ┃  ← widen'),
    scoped.replace('1/5:select', '1/6:select')]) {
    const prompt = readPermissionPrompt('grok', raw, 'permission')!;
    expect(prompt.complete).toBe(false); expect(prompt.options.every(option => option.key === null)).toBe(true);
  }
});

test('fingerprints cover command, action and the selected marker', () => {
  const first = readPermissionPrompt('grok', scoped)!;
  for (const raw of [scoped.replace('│ agy --help', '│ agy --version'),
    scoped.replace('directory flags', 'workspace flags'), scoped.replace('1 (○)', '1 (●)').replace('3 (●)', '3 (○)')]) {
    expect(readPermissionPrompt('grok', raw)!.fingerprint).not.toBe(first.fingerprint);
  }
});

test('long or hidden text is bounded and cannot be treated as a complete permission reading', () => {
  const oversized = readPermissionPrompt('grok', scoped.replace('│ agy --help', '│ ' + 'x'.repeat(10000)))!;
  expect(oversized.complete).toBe(false); expect(oversized.command!.length).toBeLessThanOrEqual(2048);
  expect(oversized.question.length).toBeLessThanOrEqual(512);
  const hidden = readPermissionPrompt('grok', scoped.replace('agy --help', 'agy\u202e --help'))!;
  expect(hidden.complete).toBe(false); expect(hidden.command).not.toContain('\u202e');
});
