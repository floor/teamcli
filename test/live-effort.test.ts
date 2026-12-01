import { expect, test } from 'bun:test';
import { applyTypedEffort } from '../src/config/live-effort.ts';
import { withNativeEffort, type NativeEffortRequest } from '../src/launch/codex-live-effort.ts';
import { profileFor, type LiveEffort } from '../src/profiles/profile.ts';

const rule = '─'.repeat(111);
const screen = (value = '', report = '') => `${report}\n${rule}\n❯ ${value}\n${rule}\n  ⏵⏵ don't ask on (shift+tab to cycle) · ← for agents\n`;
function typedCapability(): Extract<LiveEffort, { kind: 'typed' }> {
  const found = profileFor('claude-code')!.liveEffort;
  if (found.kind !== 'typed') throw new Error('the measured Claude selector is missing');
  return found;
}
const capability = typedCapability();

function panel(column: number): string {
  return `  Effort\n                             Faster                             Smarter\n${' '.repeat(29)}${'─'.repeat(column)}▲${'─'.repeat(41 - column)}      Ultracode  off\n                             low     medium     high     xhigh      max      Tab to toggle\n\n  ${capability.panel}\n`;
}

function scene(screens: string[], current: () => boolean = () => true) {
  const keys: string[] = [];
  const take = (key: string) => { keys.push(key); return true; };
  return { keys, run: () => applyTypedEffort({ cli: 'claude-code', effort: 'medium', pane: 'p1', capability, current,
    host: { read: () => screens.shift() ?? null, wait: async () => {}, type: (_pane, value) => take(value), enter: () => take('enter'), key: (_pane, key) => take(key) } }) };
}

test('the measured slider uses the session-only key and requires new matching read-back', async () => {
  const w = scene([screen(), screen(), screen('/effort'), panel(1), panel(11), panel(11), screen('', '  ⎿ Set effort level to medium (this session only): fixture')]);
  expect(await w.run()).toBeNull();
  expect(w.keys).toEqual(['/effort', 'enter', 'right', 's']);
});

test('occupied input and a changed launch receive zero keys', async () => {
  const occupied = scene([screen('leave this intact')]);
  expect(await occupied.run()).toContain('empty composer');
  expect(occupied.keys).toEqual([]);
  const changed = scene([screen(), screen()], () => false);
  expect(await changed.run()).toContain('changed');
  expect(changed.keys).toEqual([]);
});

test('a selector that changed or a reply showing another level cannot confirm success', async () => {
  const stale = scene([screen(), screen(), screen('/effort'), panel(1), panel(1)]);
  expect(await stale.run()).toContain('did not move');
  expect(stale.keys).toEqual(['/effort', 'enter', 'right']);
  const mismatch = scene([screen(), screen(), screen('/effort'), panel(11), panel(11), screen('', '  ⎿ Set effort level to low (this session only): fixture')]);
  expect(await mismatch.run()).toContain('showed low');
  expect(mismatch.keys).toEqual(['/effort', 'enter', 's']);
});

test('the native route changes only the bound thread’s next turn and preserves its input', () => {
  const requested: NativeEffortRequest = { binding: 'fixture', thread: 'ours', effort: 'medium', generation: 'fixture', home: '/fixture', source: 'registry' };
  const turn = { id: 17, method: 'turn/start', params: { threadId: 'ours', effort: 'high', input: [{ type: 'text', text: 'fixture' }] } };
  const override = withNativeEffort(JSON.stringify(turn), requested);
  expect(override.id).toBe(17);
  expect(JSON.parse(override.frame)).toEqual({ ...turn, params: { ...turn.params, effort: 'medium' } });
  const other = JSON.stringify({ ...turn, params: { ...turn.params, threadId: 'another' } });
  const config = JSON.stringify({ ...turn, method: 'config/value/write' });
  expect(withNativeEffort(other, requested)).toEqual({ frame: other, id: null });
  expect(withNativeEffort(config, requested)).toEqual({ frame: config, id: null });
  expect(withNativeEffort(override.frame, null)).toEqual({ frame: override.frame, id: null });
});
