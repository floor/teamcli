import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

let file: string;
let store: Store;

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), 'team-store-')), 'state.db');
  store = new Store(file);
  store.addSeat('demo', 'lead');
});

const send = (text: string) => store.enqueue({ team: 'demo', seat: 'lead', sender: 'a person', text }).id;
const begin = (messages: string[]) => store.beginTurn({ team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'the-mark', messages });

describe('store', () => {
  test('a state change is one event, and the same state twice is none', () => {
    store.setState('demo', 'lead', 'starting');
    store.setState('demo', 'lead', 'starting');
    store.setState('demo', 'lead', 'failed', 'it broke');
    expect(store.events({ after: 0 }).map((event) => event.data)).toEqual([
      { from: 'stopped', to: 'starting' },
      { from: 'starting', to: 'failed', reason: 'it broke' },
    ]);
  });

  test('a message waits until a turn answered it, and waits again when the turn broke', () => {
    const ids = [send('one'), send('two')];
    const broken = begin(ids);
    expect(store.messagesOf(broken.id).map((m) => m.text)).toEqual(['one', 'two']);
    store.endTurn(broken.id, { outcome: 'error', text: '', tokens: 0, answered: false });
    expect(store.waiting('demo', 'lead').map((m) => [m.text, m.turn])).toEqual([['one', null], ['two', null]]);
    const whole = begin(ids);
    store.endTurn(whole.id, { outcome: 'done', text: 'ok', tokens: 12, answered: true });
    expect(store.waiting('demo', 'lead')).toEqual([]);
  });

  test('a mark is good for its own turn only, and is never stored', () => {
    const turn = begin([]);
    expect(store.turnByMark('the-mark')!.id).toBe(turn.id);
    expect(store.turnByMark('another')).toBeNull();
    store.endTurn(turn.id, { outcome: 'done', text: '', tokens: 0, answered: true });
    expect(store.turnByMark('the-mark')).toBeNull();
    store.close();
    expect(readFileSync(file).includes('the-mark')).toBe(false);
  });

  test('everything is there after a restart', () => {
    send('kept');
    const turn = begin([]);
    store.turnProcess(turn.id, 42, '1.2');
    store.close();
    store = new Store(file);
    expect(store.openTurns()).toMatchObject([{ id: turn.id, pid: 42, start: '1.2', started: null }]);
    expect(store.waiting('demo', 'lead')).toHaveLength(1);
  });

  test('removing a seat drops what waits for it', () => {
    send('gone');
    store.removeSeat('demo', 'lead');
    expect(store.seat('demo', 'lead')).toBeNull();
    expect(store.waiting('demo', 'lead')).toEqual([]);
  });
});
