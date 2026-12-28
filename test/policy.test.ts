// Policies: five levels, locks, explain, and set.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Document, parseDocument } from 'yaml';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { flatten, KEYS, parseWord, resolve, type Layer } from '../src/policy.ts';
import { Store } from '../src/store.ts';
import { machine } from './sandbox.ts';

const before = { ...process.env };
let place: Paths;
let config: Config;

function set(file: string, key: string[], value: unknown): void {
  const doc = existsSync(file) ? parseDocument(readFileSync(file, 'utf8')) : new Document({});
  doc.setIn(key, value);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, doc.toString());
}
const entityFile = () => join(place.home, 'cedar/entity.yaml');
const teamFile = () => join(place.home, 'cedar/teams/demo.yaml');
const projectFile = () => join(place.home, 'cedar/projects/web.yaml');
const team = () => config.team('demo');

beforeEach(() => {
  const box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude', project: 'web' });
});
afterEach(() => {
  Object.assign(process.env, before);
});

describe('resolving one key', () => {
  const layer = (level: Layer['level'], values: Record<string, unknown>): Layer => ({ level, file: `${level}.yaml`, values });

  test('the closest level wins, and TeamCLI\'s default comes last', () => {
    const layers = [layer('seat', {}), layer('team', { 'turn.silent': '5m' }), layer('entity', { 'turn.silent': '1h' })];
    expect(resolve('turn.silent', layers, [])).toEqual({ key: 'turn.silent', value: 300_000, shown: '5m', level: 'team', file: 'team.yaml' });
    expect(resolve('keep.turns', layers, [])).toEqual({ key: 'keep.turns', value: 14 * 86_400_000, shown: '14d', level: 'default', file: null });
  });

  test('a lock keeps the entity\'s value, and says what it overruled', () => {
    const layers = [layer('team', { labs: ['gpt'] }), layer('entity', { labs: ['claude', 'gpt'] })];
    expect(resolve('labs', layers, ['labs'])).toMatchObject({ value: ['claude', 'gpt'], level: 'entity', overruled: { level: 'team', file: 'team.yaml' } });
    // With no value of the entity's, a lock keeps TeamCLI's default.
    expect(resolve('turn.silent', [layer('team', { 'turn.silent': '5m' })], ['turn.silent']))
      .toEqual({ key: 'turn.silent', value: 1_200_000, shown: '20m', level: 'default', file: null, overruled: { level: 'team', file: 'team.yaml' } });
  });

  test('both forms of a key are the same, and words read as the file keeps them', () => {
    expect(flatten({ quota: { swap: 'ask' }, 'quota.warn': '90%' }, 'x')).toEqual({ 'quota.swap': 'ask', 'quota.warn': '90%' });
    expect(parseWord('labs', 'claude, gpt')).toEqual(['claude', 'gpt']);
    expect(parseWord('quota.overage', 'true')).toBe(true);
    expect(parseWord('turns.max', '4')).toBe(4);
    expect(() => parseWord('turn.silent', 'soon')).toThrow('must be a time such as 90s, 20m, 2h or 14d');
  });
});

describe('the files', () => {
  test('a seat, its team, the project and the entity each set a key; explain names the file', () => {
    set(entityFile(), ['policies'], { 'turn.silent': '1h', 'keep.turns': '30d', 'quota.warn': '90%' });
    set(projectFile(), ['policies'], { 'turn.silent': '30m', 'keep.turns': '7d' });
    set(teamFile(), ['policies'], { turn: { silent: '10m' } });
    set(teamFile(), ['seats', 'lead', 'policies'], { 'turn.silent': '2m' });
    set(teamFile(), ['seats', 'lead', 'effort'], 'low');
    expect(config.policy(team(), 'lead', 'turn.silent')).toMatchObject({ shown: '2m', level: 'seat', file: `${teamFile()} (seats.lead)` });
    expect(config.policy(team(), null, 'turn.silent')).toMatchObject({ shown: '10m', level: 'team', file: teamFile() });
    expect(config.policy(team(), 'lead', 'keep.turns')).toMatchObject({ shown: '7d', level: 'project', file: projectFile() });
    expect(config.policy(team(), 'lead', 'quota.warn')).toMatchObject({ shown: '90%', level: 'entity', file: entityFile() });
    expect(config.policy(team(), 'lead', 'effort')).toMatchObject({ value: 'low', level: 'seat' });
    expect(config.resolve(team(), team().seats.lead!).effort).toBe('low');
    for (const key of Object.keys(KEYS) as (keyof typeof KEYS)[]) expect(config.policy(team(), 'lead', key).shown).not.toBe('');
  });

  test('a wrong key, a wrong value, or a key at a level it does not belong to, is refused with its file', () => {
    set(teamFile(), ['policies'], { 'quota.swp': 'ask' });
    expect(() => team()).toThrow(`${teamFile()}: there is no policy "quota.swp"`);
    set(teamFile(), ['policies'], { 'quota.swap': 'later' });
    expect(() => team()).toThrow(`${teamFile()}: quota.swap must be auto or ask`);
    set(teamFile(), ['policies'], { 'quota.overage': true });
    expect(() => team()).toThrow('quota.overage is set at the entity level only');
    set(teamFile(), ['policies'], {});
    set(entityFile(), ['lock'], ['quota.never']);
    expect(() => team()).toThrow('names "quota.never", which is no policy');
  });

  test('set writes the level asked for, unset takes it away, and a lock holds', () => {
    expect(config.setPolicy(team(), 'team', null, 'labs', ['claude', 'gpt'])).toBe(teamFile());
    expect(team().labs).toEqual(['claude', 'gpt']);
    config.setPolicy(team(), 'seat', 'lead', 'labs', ['gpt']);
    expect(config.policy(team(), 'lead', 'labs').value).toEqual(['gpt']);
    config.setPolicy(team(), 'entity', null, 'labs', ['claude']);
    config.setLock('cedar', 'labs', true);
    expect(config.policy(team(), 'lead', 'labs')).toMatchObject({ value: ['claude'], level: 'entity', overruled: { level: 'seat' } });
    config.setLock('cedar', 'labs', false);
    config.setPolicy(team(), 'seat', 'lead', 'labs', undefined);
    expect(config.policy(team(), 'lead', 'labs')).toMatchObject({ value: ['claude', 'gpt'], level: 'team' });
    expect(config.setPolicy(team(), 'project', null, 'keep.turns', '3d')).toBe(projectFile());
    expect(config.policy(team(), null, 'keep.turns').shown).toBe('3d');
    expect(() => config.setPolicy(team(), 'team', null, 'turns.max', 3)).toThrow('turns.max is set at the entity level only');
  });
});

describe('keep.turns', () => {
  test('old turns go with their answered messages; events after 30 days, closed episodes after 90', () => {
    const store = new Store(place.db);
    const day = 86_400_000;
    const { id } = store.enqueue({ team: 'demo', seat: 'lead', sender: 'a person', text: 'old' });
    const turn = store.beginTurn({ team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'm', messages: [id] });
    store.endTurn(turn.id, { outcome: 'done', text: 'ok', tokens: 1, answered: true });
    const now = Date.now();
    expect(store.pruneTurns('demo', now - day)).toEqual([]);
    expect(store.pruneTurns('demo', now + day)).toEqual([{ id: turn.id, team: 'demo', seat: 'lead' }]);
    expect(store.turn(turn.id)).toBeNull();
    expect(store.message(id)).toBeNull();
    store.event('test', 'demo', 'lead', {});
    store.pruneRecords(now + 31 * day);
    expect(store.events({ after: 0, type: 'test' })).toEqual([]);
  });

  test('a turn whose files stay keeps its row; a read notice to a person goes after 30 days', () => {
    const store = new Store(place.db);
    const day = 86_400_000;
    const { id } = store.enqueue({ team: 'demo', seat: 'lead', sender: 'a person', text: 'old' });
    const turn = store.beginTurn({ team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'm', messages: [id] });
    store.endTurn(turn.id, { outcome: 'done', text: 'ok', tokens: 1, answered: true });
    expect(store.pruneTurns('demo', Date.now() + day, () => false)).toEqual([]);
    expect(store.turn(turn.id)).not.toBeNull();
    const notice = store.enqueue({ team: 'demo', seat: 'team', sender: 'team@demo', text: 'an alarm' });
    store.markDone([notice.id]);
    store.pruneRecords(Date.now() + 29 * day);
    expect(store.message(notice.id)).not.toBeNull();
    store.pruneRecords(Date.now() + 31 * day);
    expect(store.message(notice.id)).toBeNull();
  });
});
