// The 0.5 import script, on a made-up 0.5 team file.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse } from 'yaml';
import { fromRegistry, importTeam, parseLabs, parseSeats } from '../scripts/import-0.5.ts';
import { Config } from '../src/config.ts';
import { paths, type Paths } from '../src/paths.ts';
import { machine, type Machine } from './sandbox.ts';

const OLD = `format: 1
project: shop
in_project: web
coordinator: boss
operator: boss
workspace:
  mode: worktrees
watch:
  unread_after: 30m
identity:
  humans: [someone]
seats:
  - role: coordinator
    name: boss
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: builder
    name: maker
    nickname: Max
    cli: codex
    vendor: openai
    model: GPT
    launch: codex -m gpt-5.5
`;

const before = { ...process.env };
let box: Machine;
let place: Paths;
let config: Config;

beforeEach(() => {
  box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
  config = new Config(place);
  config.createTeam({ team: 'first', entity: 'cedar', root: box.root, lab: 'claude' });
  writeFileSync(join(place.home, 'cedar/recipes.yaml'), 'claude: { cli: claude, model: claude-opus-5-5, account: a }\ngpt: { cli: codex, model: gpt-5.5, account: b }\n');
});
afterEach(() => {
  Object.assign(process.env, before);
});

describe('a 0.5 team', () => {
  test('becomes a 1.0 team file: its seats, their roles and labs, its lead, and what 1.0 leaves out', () => {
    const done = importTeam(OLD, { entity: 'cedar', team: 'shop', root: box.root }, config);
    expect(done.problems).toEqual([]);
    expect(parse(done.yaml)).toEqual({
      project: 'web', root: box.root, lead: 'boss',
      seats: { boss: { role: 'lead', lab: 'claude' }, maker: { role: 'builder', lab: 'gpt', worktree: 'maker' } },
    });
    expect(done.leftOut).toEqual(['format', 'project', 'operator', 'watch', 'identity', 'seats[].vendor', 'seats[].version', 'seats[].nickname']);
  });

  test('says what it cannot map, and names the recipe to add', () => {
    const odd = OLD.replace('launch: codex -m gpt-5.5', 'launch: codex -m gpt-9').replace('role: builder', 'role: poet').replace('cli: claude-code', 'cli: cursor-agent');
    expect(importTeam(odd, { entity: 'cedar', team: 'shop', root: box.root }, config).problems).toEqual([
      'seat boss: 1.0 does not run the CLI "cursor-agent"',
      'seat maker: cedar has no role "poet"; write roles/poet/role.yaml first',
      'seat maker: no lab of cedar runs gpt-9 on codex; add one to recipes.yaml, e.g. gpt-9: { cli: codex, model: gpt-9, account: <account> }',
    ]);
  });

  test('a 0.5.26 registry: the seats named, a lab given for a launch line with no model, and a wrapper reported', () => {
    const registry = join(box.home, 'old');
    mkdirSync(join(registry, 'agents'), { recursive: true });
    writeFileSync(join(registry, 'teams.yaml'), [
      'teams:',
      '  "aa11":',
      '    project: talk',
      '    roster:',
      '      - { agent: agt_1, seat: orchestrator, role: orchestrator, leads: true }',
      '      - { agent: agt_2, seat: maker, role: builder, nickname: Max }',
      '      - { agent: agt_3, seat: pen, role: builder }',
      '  "bb22":',
      '    project: other',
      '    roster: []',
    ].join('\n'));
    writeFileSync(join(registry, 'agents/agt_1.yaml'), 'name: orchestrator\ncli: "claude-code"\nlaunch: "zsh ~/tools/as-account.sh claude --model opus"\n');
    writeFileSync(join(registry, 'agents/agt_2.yaml'), 'name: maker\ncli: "codex"\nlaunch: "codex -m gpt-5.5"\n');
    writeFileSync(join(registry, 'agents/agt_3.yaml'), 'name: pen\ncli: "cursor"\nlaunch: "cursor-agent"\n');
    const text = fromRegistry(registry, 'talk');
    const done = importTeam(text, { entity: 'cedar', team: 'talk', root: box.root, seats: ['orchestrator', 'maker'], labs: { orchestrator: 'claude' } }, config);
    expect(done.problems).toEqual([]);
    expect(parse(done.yaml)).toEqual({
      project: 'talk', root: box.root, lead: 'orchestrator',
      seats: { orchestrator: { role: 'lead', lab: 'claude' }, maker: { role: 'builder', lab: 'gpt' } },
    });
    expect(done.leftOut).toContain('seat orchestrator launched through as-account.sh: set what it did on the role or the entity (github, author)');
    // Without the lab, "opus" is no recipe's model; a lab on the wrong CLI is refused; an unknown seat is named.
    expect(importTeam(text, { entity: 'cedar', team: 'talk', root: box.root, seats: ['orchestrator'] }, config).problems[0]).toContain('no lab of cedar runs opus on claude');
    expect(importTeam(text, { entity: 'cedar', team: 'talk', root: box.root, seats: ['orchestrator', 'maker'], labs: { orchestrator: 'claude', maker: 'claude' } }, config).problems)
      .toEqual(['seat maker: the lab claude runs claude, and the seat ran codex']);
    expect(importTeam(text, { entity: 'cedar', team: 'talk', root: box.root, seats: ['orchestrator', 'maker', 'ghost'], labs: { orchestrator: 'claude' } }, config).problems)
      .toEqual(['seat ghost: not in the 0.5 team']);
    // Excluding the team's lead is reported rather than silently promoting a builder.
    expect(importTeam(text, { entity: 'cedar', team: 'talk', root: box.root, seats: ['maker'] }, config).problems)
      .toEqual(['lead "orchestrator": not among the imported seats']);
    expect(() => fromRegistry(registry, 'none')).toThrow('has 0 teams named "none"');
  });

  test('registry preserves explicit workspace, project and agent.model, and catches missing lead', () => {
    const registry = join(box.home, 'explicit');
    mkdirSync(join(registry, 'agents'), { recursive: true });
    writeFileSync(join(registry, 'teams.yaml'), [
      'teams:',
      '  "aa11":',
      '    project: talk',
      '    in_project: web',
      '    workspace: { mode: shared }',
      '    roster:',
      '      - { agent: agt_1, seat: chief, role: orchestrator, leads: true }',
      '      - { agent: agt_2, seat: maker, role: builder }',
      '  "bb22":',
      '    project: nolead',
      '    in_project: null',
      '    roster:',
      '      - { agent: agt_2, seat: maker, role: builder }',
    ].join('\n'));
    writeFileSync(join(registry, 'agents/agt_1.yaml'), 'name: chief\ncli: "claude-code"\nmodel: "claude-opus-5-5"\nlaunch: "claude"\n');
    writeFileSync(join(registry, 'agents/agt_2.yaml'), 'name: maker\ncli: "codex"\nlaunch: "codex -m \'gpt-5.5\'"\n');
    const done = importTeam(fromRegistry(registry, 'talk'), { entity: 'cedar', team: 'talk', root: box.root }, config);
    expect(done.problems).toEqual([]);
    expect(parse(done.yaml)).toEqual({
      project: 'web', root: box.root, lead: 'chief',
      seats: { chief: { role: 'lead', lab: 'claude' }, maker: { role: 'builder', lab: 'gpt' } },
    });
    const missingLead = importTeam(fromRegistry(registry, 'nolead'), { entity: 'cedar', team: 'nolead', root: box.root }, config);
    expect(missingLead.problems).toEqual(['no seat to lead the team']);
    expect(parse(missingLead.yaml)).not.toHaveProperty('project');
    expect(parse(missingLead.yaml).lead).toBe('<lead>');
  });

  test('catches wrapper scripts, flag-like models, malformed mappings and bad or relative roots', () => {
    const wrapped = `format: 1
project: shop
coordinator: boss
workspace: { mode: worktrees }
seats:
  - { name: boss, role: lead, cli: claude, launch: "/usr/bin/env bash -e ~/tools/as-account.sh claude --model claude-opus-5-5" }
  - { name: a, role: builder, cli: codex, launch: "FOO=1 ~/tools/wrap.zsh codex -m gpt-5.5" }
  - { name: b, role: builder, cli: codex, launch: "/bin/zsh /opt/team/run-seat codex -m gpt-5.5" }
  - { name: c, role: builder, cli: codex, launch: "codex -m --verbose" }
`;
    const checked = importTeam(wrapped, { entity: 'cedar', team: 'shop', root: box.root, labs: { ghost: 'gpt' } }, config);
    expect(checked.leftOut).toEqual(expect.arrayContaining([
      'seat boss launched through as-account.sh: set what it did on the role or the entity (github, author)',
      'seat a launched through wrap.zsh: set what it did on the role or the entity (github, author)',
      'seat b launched through run-seat: set what it did on the role or the entity (github, author)',
    ]));
    expect(checked.problems).toEqual([
      '--lab ghost: seat is not in the imported seats',
      'seat c: no model id in its launch line or its model field',
    ]);

    expect(parseLabs(['boss=claude', 'maker=gpt'])).toEqual({ boss: 'claude', maker: 'gpt' });
    for (const bad of [['boss'], ['=claude'], ['boss='], ['boss=a=b'], ['boss=claude', 'boss=gpt']]) {
      expect(() => parseLabs(bad)).toThrow('--lab');
    }
    expect(parseSeats('boss, maker')).toEqual(['boss', 'maker']);
    for (const bad of ['', 'boss,,maker', 'boss,boss']) {
      expect(() => parseSeats(bad)).toThrow('--seats');
    }

    const missing = join(box.home, 'does-not-exist');
    expect(importTeam(OLD, { entity: 'cedar', team: 'shop', root: missing }, config).problems)
      .toEqual([`root "${missing}": the folder does not exist`]);
    const notDir = join(box.home, 'plain-file');
    writeFileSync(notDir, 'x');
    expect(importTeam(OLD, { entity: 'cedar', team: 'shop', root: notDir }, config).problems)
      .toEqual([`root "${notDir}": not a folder`]);
  });

  test('the script resolves relative --root from cwd, refuses malformed --lab/--seats, and writes cleanly', () => {
    const file = join(box.home, 'shop-0.5.yaml');
    writeFileSync(file, OLD);
    const script = join(import.meta.dir, '../scripts/import-0.5.ts');
    const run = (cwd: string, ...extra: string[]) => spawnSync(
      process.execPath, [script, file, '--entity', 'cedar', '--team', 'shop', ...extra], { cwd, env: box.env, encoding: 'utf8' },
    );
    const badLab = run(box.home, '--root', box.root, '--lab', 'boss');
    expect({ status: badLab.status, err: badLab.stderr.trim() }).toEqual({ status: 2, err: '--lab takes <seat>=<lab>, not "boss"' });
    const badSeats = run(box.home, '--root', box.root, '--seats', 'boss,,maker');
    expect(badSeats.status).toBe(2);
    const badRoot = run(box.home, '--root', join(box.home, 'nowhere'), '--write', '--host', 'local');
    expect(badRoot.status).toBe(1);
    expect(existsSync(join(place.home, 'cedar/teams/shop.yaml'))).toBe(false);
    // Relative --root is resolved from the caller's cwd, never stored relative to entity.dir.
    const rel = run(dirname(box.root), '--root', `./${basename(box.root)}`, '--write', '--host', 'local');
    expect({ status: rel.status, err: rel.stderr }).toEqual({ status: 0, err: '' });
    expect(new Config(place).team('shop').root).toBe(box.root);
    expect(run(box.home, '--root', box.root, '--write', '--host', 'local').status).toBe(1); // never twice
  });

  test('the script prints without --write, and with it adds a team that loads, stopped', () => {
    const file = join(box.home, 'shop-0.5.yaml');
    writeFileSync(file, OLD);
    const script = join(import.meta.dir, '../scripts/import-0.5.ts');
    const run = (...extra: string[]) => spawnSync(process.execPath, [script, file, '--entity', 'cedar', '--team', 'shop', '--root', box.root, ...extra], { env: box.env, encoding: 'utf8' });
    const dry = run();
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('# teams/shop.yaml');
    expect(existsSync(join(place.home, 'cedar/teams/shop.yaml'))).toBe(false);
    const wrote = run('--write', '--host', 'local');
    expect({ status: wrote.status, err: wrote.stderr }).toEqual({ status: 0, err: '' });
    expect(Object.keys(new Config(place).team('shop').seats)).toEqual(['boss', 'maker']);
    expect(run('--write', '--host', 'local').status).toBe(1); // never twice
  });
});
