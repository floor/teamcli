import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/config.ts';
import { paths } from '../src/paths.ts';

let home: string;
let root: string;
let config: Config;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'team-config-'));
  root = join(home, 'project');
  mkdirSync(root);
  config = new Config(paths({ HOME: home }));
});

const create = (team = 'demo') => config.createTeam({ team, entity: 'cedar', root, lab: 'claude' });
const file = (name: string) => join(home, '.team/cedar', name);

describe('a GitHub key and an author', () => {
  test('a role names its own; the entity names one for the roles that name none; a key is only a reference', () => {
    create();
    writeFileSync(file('entity.yaml'), `${readFileSync(file('entity.yaml'), 'utf8')}github: { store: keychain, item: gh-acme }\nauthor: { name: Acme, email: team@example.com }\n`);
    mkdirSync(file('roles/maker'), { recursive: true });
    writeFileSync(file('roles/maker/role.yaml'), 'github: { store: sops, item: gh-maker }\n');
    expect(config.entity('cedar')).toMatchObject({ github: { store: 'keychain', item: 'gh-acme' }, author: { name: 'Acme', email: 'team@example.com' } });
    expect(config.role('cedar', 'maker').github).toEqual({ store: 'sops', item: 'gh-maker' });
    writeFileSync(file('roles/maker/role.yaml'), 'author: { name: Acme, email: not-an-address }\n');
    expect(() => config.role('cedar', 'maker')).toThrow('author');
  });
});

describe('config', () => {
  test('the orchestrator team is explicit, can be on another host, and must be a team name', () => {
    const team = config.createTeam({ team: 'demo', project: 'demo', entity: 'cedar', root, lab: 'claude' });
    expect(team.projectOrchestrator).toBeUndefined();
    mkdirSync(file('projects'), { recursive: true });
    const project = file('projects/demo.yaml');
    writeFileSync(project, 'folders: { briefs: /example }\n');
    expect(config.team('demo').projectOrchestrator).toBeUndefined();
    writeFileSync(project, 'orchestrator: demo-1\nfolders: { briefs: /example }\n');
    expect(config.team('demo')).toMatchObject({ name: 'demo', project: 'demo', projectOrchestrator: 'demo-1', folders: { briefs: '/example' } });
    config.setPolicy(config.team('demo'), 'project', null, 'keep.turns', '3d');
    const updated = config.team('demo');
    expect(updated.projectOrchestrator).toBe('demo-1');
    expect(updated.folders).toEqual({ briefs: '/example' });
    expect(config.policy(updated, null, 'keep.turns')).toMatchObject({ shown: '3d', level: 'project' });
    for (const bad of ['bad.name', '../escape', 'lead@demo', '[]', '42', 'a'.repeat(41)]) {
      writeFileSync(project, `orchestrator: ${bad}\n`);
      expect(() => config.team('demo')).toThrow('orchestrator');
    }
  });

  test('only project identifiers can contain dots between segments', () => {
    const options = { team: 'docs', entity: 'cedar', root, lab: 'claude' };
    const team = config.createTeam({ ...options, project: 'web.app' });
    expect(team.project).toBe('web.app');
    mkdirSync(file('projects'), { recursive: true });
    writeFileSync(file('projects/web.app.yaml'), 'folders: { briefs: /example }\n');
    expect(config.team('docs').folders).toEqual({ briefs: '/example' });
    expect(() => create('web.app')).toThrow();
    const teamFile = file('teams/docs.yaml');
    const original = readFileSync(teamFile, 'utf8');
    for (const project of ['.', '..', '../other', 'a/b', '.hidden', 'a..b', 'a.', 'A.B', 'a'.repeat(41)]) {
      expect(() => config.createTeam({ ...options, team: 'other', project })).toThrow();
      writeFileSync(teamFile, original.replace('web.app', project));
      expect(() => config.team('docs')).toThrow();
    }
  });

  test('the first team creates its entity, with roles, recipes and a lead', () => {
    const team = create();
    expect(team).toMatchObject({ name: 'demo', entity: 'cedar', host: 'local', root, lead: 'lead', labs: ['claude'] });
    expect(config.resolve(team, team.seats.lead!)).toMatchObject({ effort: 'high', recipe: { cli: 'claude' } });
    expect(config.localTeams().map((one) => one.name)).toEqual(['demo']);
    expect(config.recipe('cedar', 'glm').key!.item).toBe('glm-api-key');
  });

  test('a team name is used once, and its folder must exist', () => {
    create();
    expect(() => create()).toThrow('already has a team');
    expect(() => config.createTeam({ team: 'x', entity: 'cedar', root: '/nowhere', lab: 'claude' })).toThrow('does not exist');
    expect(() => config.createTeam({ team: '../x', entity: 'cedar', root, lab: 'claude' })).toThrow('not a team name');
    expect(() => config.team('other')).toThrow('no team "other"');
  });

  test('an edit keeps the comments of the file', () => {
    const team = create();
    writeFileSync(file('teams/demo.yaml'), `# ours\n${readFileSync(file('teams/demo.yaml'), 'utf8')}`);
    const added = config.addSeat(team, { name: 'builder', role: 'builder', lab: 'glm', worktree: 'builder' });
    expect(added.seats.builder).toMatchObject({ lab: 'glm', worktree: 'builder', bypass: false });
    expect(config.setSeat(added, 'builder', 'lab', 'claude').seats.builder!.lab).toBe('claude');
    expect(readFileSync(file('teams/demo.yaml'), 'utf8')).toStartWith('# ours\n');
    expect(Object.keys(config.removeSeat(added, 'builder').seats)).toEqual(['lead']);
  });

  test('a seat that could not start is refused before it is written', () => {
    const team = create();
    const before = readFileSync(file('teams/demo.yaml'), 'utf8');
    expect(() => config.addSeat(team, { name: 'lead', role: 'lead', lab: 'claude' })).toThrow('already has a seat');
    expect(() => config.addSeat(team, { name: 'b', role: 'builder', lab: 'gpt' })).toThrow('no lab "gpt"');
    expect(() => config.addSeat(team, { name: 'b', role: 'poet', lab: 'claude' })).toThrow('no role "poet"');
    expect(() => config.addSeat(team, { name: 'b', role: 'builder', lab: 'claude', effort: 'huge' })).toThrow('not an effort');
    expect(readFileSync(file('teams/demo.yaml'), 'utf8')).toBe(before);
  });

  test('a mistake names its file and its key', () => {
    create();
    writeFileSync(file('teams/demo.yaml'), `root: ${root}\nseats: { lead: { role: lead, lab: claude, modle: x } }\n`);
    expect(() => config.team('demo')).toThrow(/teams\/demo\.yaml: seats\.lead\.modle is not a known key/);
    writeFileSync(file('teams/demo.yaml'), 'root: [\n');
    expect(() => config.team('demo')).toThrow('teams/demo.yaml');
    writeFileSync(file('recipes.yaml'), 'glm: { cli: claude, model: m, account: a, endpoint: "https://x" }\n');
    expect(() => config.recipe('cedar', 'glm')).toThrow('go together');
  });
});
