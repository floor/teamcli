// team usage: the share used, the reset, the pace and the tokens of each account.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Store } from '../src/store.ts';
import { pace, usageReport } from '../src/usage.ts';
import { machine } from './sandbox.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-18T12:00:00Z');

describe('the pace of a window', () => {
  test('is the share used over the share of the window gone', () => {
    // Half of five hours gone, 60% used: 1.2, and the wall at 14:05, before the reset at 14:30.
    expect(pace('five_hour', 0.6, NOW + 2.5 * HOUR, NOW)).toEqual({ pace: 1.2, fullAt: NOW + (0.4 / 0.6) * 2.5 * HOUR });
    // Behind the even line: no wall before the reset.
    expect(pace('seven_day', 0.2, NOW + 84 * HOUR, NOW)).toEqual({ pace: 0.4, fullAt: null });
  });

  test('says nothing when it cannot: an unknown window, no reset, or too soon', () => {
    expect(pace('plan', 0.5, NOW + HOUR, NOW)).toEqual({ pace: null, fullAt: null });
    expect(pace('five_hour', 0.5, null, NOW)).toEqual({ pace: null, fullAt: null });
    expect(pace('five_hour', 0.01, NOW + 4.9 * HOUR, NOW)).toEqual({ pace: null, fullAt: null });
  });
});

describe('the report', () => {
  const before = { ...process.env };
  let place: Paths;
  let config: Config;
  let store: Store;
  beforeEach(() => {
    const box = machine();
    Object.assign(process.env, box.env);
    place = paths(box.env);
    config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'),
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic }\nsonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic }\ngemini: { cli: agy, model: gemini-4-neon, account: google }\n');
    store = new Store(place.db);
  });
  afterEach(() => {
    Object.assign(process.env, before);
  });

  test('names each account with its labs, its windows, its wall and its tokens by day', () => {
    const now = Date.now();
    store.recordUsage({ account: 'anthropic', window: 'five_hour', used: 0.6, resets: now + 2.5 * HOUR, warned: false });
    store.setLimit('google', now + HOUR, 'its five hour limit is reached');
    const turn = store.beginTurn({ team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'anthropic', brief: 'b', mark: 'm', messages: [] });
    store.endTurn(turn.id, { outcome: 'done', text: 'ok', tokens: 1200, answered: false });
    const [anthropic, google] = usageReport(store, config, 7, now);
    expect(anthropic).toMatchObject({ account: 'anthropic', labs: ['cedar/claude', 'cedar/sonnet'], wall: null });
    expect(anthropic!.windows).toEqual([expect.objectContaining({ window: 'five_hour', used: 0.6, pace: 1.2 })]);
    expect(anthropic!.windows[0]!.fullAt).not.toBeNull();
    expect(anthropic!.tokens).toEqual([{ day: new Date(turn.began).toISOString().slice(0, 10), tokens: 1200 }]);
    expect(google).toMatchObject({ account: 'google', labs: ['cedar/gemini'], windows: [], tokens: [], wall: { reason: 'its five hour limit is reached' } });
  });
});
