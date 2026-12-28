// Recipe proof: two short turns through the runner, with the fake CLIs.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../src/config.ts';
import { examine, forgetVersions, proveRecipe, unproved } from '../src/doctor.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { machine } from './sandbox.ts';

const before = { ...process.env };
let place: Paths;
let config: Config;
let store: Store;
let turns: Turns;

beforeEach(() => {
  const box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
  writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
    'claude: { cli: claude, model: claude-opus-5-5, account: a }',
    'gpt: { cli: codex, model: gpt-5.5, account: b }',
    'quiet: { cli: claude, model: fallback-model, account: c }',
    'liar: { cli: claude, model: liar-model, account: d }',
    'gone: { cli: claude, model: m, account: e }',
  ].join('\n'));
  store = new Store(place.db);
  turns = new Turns(place.turns);
  forgetVersions();
});
afterEach(() => {
  Object.assign(process.env, before);
});

const prove = (lab: string) => proveRecipe({ entity: 'cedar', lab, recipe: config.recipe('cedar', lab), store, turns, paths: place });

describe('a recipe is proved', () => {
  test('when its model answers and is reported, and a made-up id fails', async () => {
    expect(await prove('claude')).toEqual({ lab: 'claude', ok: true, detail: 'claude 2.1.352 (Claude Code); claude-opus-5-5 reported' });
    expect(store.proof('cedar', 'claude')).toMatchObject({ cli: 'claude', version: '2.1.352 (Claude Code)', model: 'claude-opus-5-5', reported: 1 });
    expect(unproved(store, 'cedar', 'claude', config.recipe('cedar', 'claude'))).toBeNull();
    expect((await prove('gpt')).ok).toBe(true);
  });

  test('never when a made-up id answers: the CLI would run another model unseen', async () => {
    const proved = await prove('quiet');
    expect(proved.ok).toBe(false);
    expect(proved.detail).toContain('the CLI falls back to another model');
    expect(store.proof('cedar', 'quiet')).toBeNull();
  });

  test('never when another model answers', async () => {
    expect(await prove('liar')).toEqual({ lab: 'liar', ok: false, detail: 'asked for liar-model, and another-model answered' });
  });

  test('for one version and one model: another of either asks for a new proof', async () => {
    store.setProof({ entity: 'cedar', lab: 'claude', cli: 'claude', version: '2.0.0 (Claude Code)', model: 'claude-opus-5-5', reported: 1 });
    expect(unproved(store, 'cedar', 'claude', config.recipe('cedar', 'claude')))
      .toBe('claude was proved for claude 2.0.0 (Claude Code) with claude-opus-5-5, and here is 2.1.352 (Claude Code) with claude-opus-5-5. Run: team doctor --recipes');
    expect(unproved(store, 'cedar', 'gone', config.recipe('cedar', 'gone'))).toBe('gone is not proved yet. Run: team doctor --recipes');
  });
});

describe('an unproved lab', () => {
  test('takes no seat, and doctor says why', async () => {
    const seats = new Seats({ config, store, turns, paths: place });
    await seats.open();
    try {
      await expect(seats.add(config.team('demo'), { name: 'helper', role: 'builder', lab: 'gone' })).rejects.toThrow('gone is not proved yet');
      await prove('claude');
      const found = await examine({ config, store, entity: 'cedar', hub: async () => false });
      expect(found.find((one) => one.check === 'lab claude')).toMatchObject({ state: 'ok' });
      expect(found.find((one) => one.check === 'lab gone')).toMatchObject({ state: 'warn', detail: 'gone is not proved yet. Run: team doctor --recipes' });
      expect(found.find((one) => one.check === 'cli claude')).toMatchObject({ state: 'ok', detail: '2.1.352 (Claude Code)' });
    } finally {
      seats.close();
    }
  });
});
