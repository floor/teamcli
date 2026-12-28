import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatTable } from '../src/commands/command.ts';
import { checkDisplayName, Config, DISPLAY_NAME_MAX } from '../src/config.ts';
import { paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { Seats, type SeatStatus } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { machine, teamRunner } from './sandbox.ts';

const beforeEnv = { ...process.env };
const cleanup: string[] = [];

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
  Object.assign(process.env, beforeEnv);
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function isolatedPaths() {
  const box = machine();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 't1dn-')));
  const teamHome = join(root, 'team');
  const talkyHome = join(root, 'talky');
  mkdirSync(teamHome);
  mkdirSync(talkyHome);
  cleanup.push(box.home, root);
  const env = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
  return { box, env, teamHome, talkyHome, place: paths(env) };
}

describe('seat display names', () => {
  test('validates safe nonempty bounded one-line text and rejects blanks, control chars and oversized values', () => {
    expect(checkDisplayName('Alex')).toBe('Alex');
    expect(checkDisplayName('  Robin · Worker A  ')).toBe('Robin · Worker A');
    expect(checkDisplayName('José — Équipe (Lead)')).toBe('José — Équipe (Lead)');
    expect(checkDisplayName('a'.repeat(DISPLAY_NAME_MAX))).toBe('a'.repeat(DISPLAY_NAME_MAX));

    for (const bad of [
      '', '   ', '\t', '\n', 'Line 1\nLine 2', 'Line 1\rLine 2', 'Tab\tName', 'Null\x00Byte',
      '\x1b[31mRed', 'Del\x7fChar', 'Next\u0085Line', 'Line\u2028Sep', 'Para\u2029Sep',
      'Bidi\u202eOverride', 'Isolate\u2066Ctrl', 'a'.repeat(DISPLAY_NAME_MAX + 1),
      123, true, ['Alex'], { label: 'Alex' },
    ]) {
      expect(() => checkDisplayName(bad)).toThrow();
    }
  });

  test('loads optional seat name into displayName, rejects invalid YAML names, allows duplicates and preserves routing', () => {
    const { box, env, place } = isolatedPaths();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    const teamFile = join(place.home, 'cedar/teams/demo.yaml');

    // Legacy file without any `name:` field still loads cleanly.
    const legacy = config.team('demo');
    expect(legacy.seats.lead!.name).toBe('lead');
    expect(legacy.seats.lead!.displayName).toBeUndefined();
    expect('displayName' in legacy.seats.lead!).toBe(false);

    // Invalid names in YAML are refused.
    for (const rawYaml of ['""', '"   "', '"One\\nTwo"', '"Tab\\tName"', `"${'x'.repeat(DISPLAY_NAME_MAX + 1)}"`, '123']) {
      writeFileSync(teamFile, [
        'host: local',
        `root: ${box.root}`,
        'lead: lead',
        'policies:',
        '  labs: [claude]',
        'seats:',
        `  lead: { name: ${rawYaml}, role: lead, lab: claude }`,
      ].join('\n') + '\n');
      expect(() => config.team('demo')).toThrow(/seats\.lead\.name/);
    }

    // Duplicate display names across seats are allowed while internal stable SeatConfig.name addresses stay distinct.
    writeFileSync(teamFile, [
      'host: local',
      `root: ${box.root}`,
      'lead: lead',
      'policies:',
      '  labs: [claude]',
      'seats:',
      '  lead:      { name: "  Alex  ", role: lead, lab: claude }',
      '  worker-a: { name: "Builder", role: builder, lab: claude }',
      '  worker-b: { name: "Builder", role: builder, lab: claude }',
      '  plain:     { role: reviewer, lab: claude }',
    ].join('\n') + '\n');

    const loaded = config.team('demo');
    expect(loaded.seats.lead!.name).toBe('lead');
    expect(loaded.seats.lead!.displayName).toBe('Alex');
    expect(loaded.seats['worker-a']!.name).toBe('worker-a');
    expect(loaded.seats['worker-a']!.displayName).toBe('Builder');
    expect(loaded.seats['worker-b']!.name).toBe('worker-b');
    expect(loaded.seats['worker-b']!.displayName).toBe('Builder');
    expect(loaded.seats.plain!.name).toBe('plain');
    expect(loaded.seats.plain!.displayName).toBeUndefined();

    // Routing still uses stable seat addresses, never displayName.
    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    try {
      expect(seats.send(loaded, 'worker-a', 'owner', 'for one').word).toBe('held: stopped');
      expect(seats.send(loaded, 'worker-b', 'owner', 'for two').word).toBe('held: stopped');
      expect(() => seats.send(loaded, 'Builder', 'owner', 'wrong target')).toThrow('no seat "Builder"');
      expect(() => seats.send(loaded, 'Alex', 'owner', 'wrong target')).toThrow('no seat "Alex"');
      expect(store.waiting('demo', 'worker-a').map((m) => m.text)).toEqual(['for one']);
      expect(store.waiting('demo', 'worker-b').map((m) => m.text)).toEqual(['for two']);

      // Status omits `name` when absent and exposes `name` when set; nullish fallback `name ?? seat` works.
      const statuses = seats.status(loaded);
      const bySeat = Object.fromEntries(statuses.map((one) => [one.seat, one]));
      expect(bySeat.lead!.name).toBe('Alex');
      expect(bySeat['worker-a']!.name).toBe('Builder');
      expect(bySeat['worker-b']!.name).toBe('Builder');
      expect(bySeat.plain!.name).toBeUndefined();
      expect('name' in bySeat.plain!).toBe(false);
      expect(statuses.map((one) => one.name ?? one.seat)).toEqual(['Alex', 'Builder', 'Builder', 'plain']);

      // Plain status table remains address-based and does not alter columns.
      const rendered = seatTable(statuses);
      expect(rendered).toContain('lead@demo');
      expect(rendered).toContain('worker-a@demo');
      expect(rendered).toContain('plain@demo');
      expect(rendered).not.toContain('Alex');
    } finally {
      seats.close();
      store.close();
    }
  });

  test('config writes preserve seat display names on round-trip', () => {
    const { box, env, place } = isolatedPaths();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: a }',
      'glm:    { cli: claude, model: glm-5.3, account: z }',
    ].join('\n') + '\n');
    writeFileSync(join(place.home, 'cedar/teams/demo.yaml'), [
      'host: local',
      `root: ${box.root}`,
      'lead: lead',
      'policies:',
      '  labs: [claude, glm]',
      'seats:',
      '  lead: { name: "Alex", role: lead, lab: claude }',
    ].join('\n') + '\n');

    let team = config.team('demo');
    team = config.addSeat(team, { name: 'worker-a', displayName: 'Robin', role: 'builder', lab: 'claude' });
    team = config.addSeat(team, { name: 'temp', role: 'reviewer', lab: 'claude' });
    team = config.setSeat(team, 'lead', 'lab', 'glm');
    config.setPolicy(team, 'seat', 'worker-a', 'effort', 'medium');
    team = config.removeSeat(config.team('demo'), 'temp');

    // Re-read fresh Config instance from disk to verify YAML round-trip.
    const reloaded = new Config(place).team('demo');
    expect(reloaded.seats.lead).toMatchObject({ name: 'lead', displayName: 'Alex', lab: 'glm' });
    expect(reloaded.seats['worker-a']).toMatchObject({ name: 'worker-a', displayName: 'Robin', effort: 'medium' });
    expect(reloaded.seats.temp).toBeUndefined();
  });

  test('real CLI status --json exposes name only for seats with name while plain status stays unchanged', async () => {
    const { box, teamHome, talkyHome } = isolatedPaths();
    const env = { TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
    const run = teamRunner(box);
    try {
      expect((await run(['init', 'demo', '--entity', 'cedar', '--json'], { env })).code).toBe(0);
      writeFileSync(join(teamHome, 'cedar/recipes.yaml'), 'claude: { cli: claude, model: claude-opus-5-5, account: a }\n');
      writeFileSync(join(teamHome, 'cedar/teams/demo.yaml'), [
        'host: local',
        `root: ${box.root}`,
        'lead: lead',
        'policies:',
        '  labs: [claude]',
        'seats:',
        '  lead:      { name: "Alex", role: lead, lab: claude }',
        '  worker-a: { name: "Builder", role: builder, lab: claude }',
        '  worker-b: { name: "Builder", role: builder, lab: claude }',
        '  plain:     { role: reviewer, lab: claude }',
      ].join('\n') + '\n');

      const jsonRun = await run(['status', '@demo', '--json'], { env });
      expect(jsonRun.code).toBe(0);
      const parsed = JSON.parse(jsonRun.out) as SeatStatus[];
      expect(parsed.map((one) => ({ seat: one.seat, hasName: 'name' in one, name: one.name, label: one.name ?? one.seat }))).toEqual([
        { seat: 'lead', hasName: true, name: 'Alex', label: 'Alex' },
        { seat: 'worker-a', hasName: true, name: 'Builder', label: 'Builder' },
        { seat: 'worker-b', hasName: true, name: 'Builder', label: 'Builder' },
        { seat: 'plain', hasName: false, name: undefined, label: 'plain' },
      ]);

      const textRun = await run(['status', '@demo'], { env });
      expect(textRun.code).toBe(0);
      expect(textRun.out).toContain('lead@demo');
      expect(textRun.out).toContain('worker-a@demo');
      expect(textRun.out).toContain('plain@demo');
      expect(textRun.out).not.toContain('Alex');
    } finally {
      await run(['daemon', 'stop'], { env });
    }
  }, 20_000);
});
