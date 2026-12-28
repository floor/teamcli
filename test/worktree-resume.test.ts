import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { Config } from '../src/config.ts';
import { paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { machine, proveLabs, until } from './sandbox.ts';

for (const cli of ['agy', 'codex', 'grok', 'claude']) {
  test(cli + ' keeps the conversation only in its original worktree across daemon restarts', async () => {
    const box = machine();
    const env = { ...box.env, TEAM_HOME: join(box.home, 'team'), TALKYAI_HOME: join(box.home, 'hub') };
    const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
    const place = paths(env);
    const config = new Config(place);
    const store = new Store(place.db);
    const start = () => new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    let seats = start();
    try {
      Object.assign(process.env, env);
      const git = (cwd: string, ...args: string[]) => execFileSync('git', [
        '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args,
      ], { cwd, env, encoding: 'utf8' }).trim();
      const commit = (cwd: string, label: string) => {
        writeFileSync(join(cwd, 'AGENTS.md'), label + '\n');
        git(cwd, 'add', '--', 'AGENTS.md');
        git(cwd, 'commit', '-qm', label);
        return git(cwd, 'rev-parse', 'HEAD');
      };
      git(box.root, 'init', '-q');
      commit(box.root, 'base');
      const lead = commit(box.root, 'lead');
      const folder = join(place.worktrees, 'demo/reviewer');
      git(box.root, 'worktree', 'add', '--detach', '-q', folder, 'HEAD~1');
      const reviewer = commit(folder, 'reviewer');
      expect(reviewer).not.toBe(lead);

      config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
      appendFileSync(join(place.home, 'cedar/recipes.yaml'), 'check: { cli: ' + cli + ', model: test, account: fixture }\n');
      writeFileSync(join(place.home, 'cedar/roles/reviewer/role.yaml'),
        'read: [root, worktree]\nwrite: []\nrun: [git]\n');
      const team = () => config.team('demo');
      config.addSeat(team(), { name: 'reviewer', role: 'reviewer', lab: 'check' });
      await seats.open();
      proveLabs(store, config);
      seats.up(team(), 'reviewer');
      const inspect = async (count: number, cwd: string, head: string, file: string) => {
        seats.send(team(), 'reviewer', 'a person', 'gitproof');
        const turn = await until('git proof ' + count, () => {
          const rows = store.turns('demo', 'reviewer', 10);
          return rows.length === count && Boolean(rows.at(-1)?.ended) && rows.at(-1);
        });
        expect(turn.outcome).toBe('done');
        const evidence = JSON.parse(turn.text);
        expect(evidence).toMatchObject({ cwd, head, file });
        expect(evidence.diff).toContain('+' + file);
        const id = store.seat('demo', 'reviewer')?.conversation;
        expect(id).toBeTruthy();
        return id;
      };
      const first = await inspect(1, box.root, lead, 'lead');
      seats.close();
      const file = join(place.home, 'cedar/teams/demo.yaml');
      const doc = parseDocument(readFileSync(file, 'utf8'));
      doc.setIn(['seats', 'reviewer', 'worktree'], 'reviewer');
      writeFileSync(file, doc.toString());
      seats = start();
      await seats.open();
      const next = await inspect(2, folder, reviewer, 'reviewer');
      expect(next).not.toBe(first);
      seats.close();
      seats = start();
      await seats.open();
      expect(await inspect(3, folder, reviewer, 'reviewer')).toBe(next);
    } finally {
      seats.close();
      store.close();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 30_000);
}
