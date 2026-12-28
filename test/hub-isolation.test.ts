import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { checkHubIsolation, paths } from '../src/paths.ts';
import { machine } from './sandbox.ts';

test('a separate TeamCLI home cannot claim the default hub, including through a symlink', () => {
  const { home } = machine();
  const env = { HOME: home, TEAM_HOME: join(home, 'trial') };
  const normal = join(home, '.talkyai');
  const alias = join(home, 'alias');
  mkdirSync(normal);
  symlinkSync(normal, alias);
  const linked = join(home, 'linked');
  mkdirSync(linked);
  symlinkSync(join(normal, 'hub.sock'), join(linked, 'hub.sock'));
  for (const hub of [undefined, normal, alias, linked, 'relative']) {
    expect(() => checkHubIsolation(paths(env), { ...env, TALKYAI_HOME: hub })).toThrow('own TalkyAI hub');
  }
  expect(() => checkHubIsolation(paths(env), { ...env, TALKYAI_HOME: join(home, 'private') })).not.toThrow();
  expect(() => checkHubIsolation(paths({ HOME: home }), { HOME: home })).not.toThrow();
});

test('both automatic and direct startup refuse before creating any daemon state', () => {
  const box = machine();
  const env = { ...box.env, TEAM_HOME: join(box.home, 'trial'), TALKYAI_HOME: join(box.home, '.talkyai') };
  for (const args of [['status'], ['daemon', 'run']]) {
    const result = spawnSync(process.execPath, [join(import.meta.dir, '../src/main.ts'), ...args], {
      env, encoding: 'utf8', timeout: 5000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TALKYAI_HOME');
    expect(existsSync(env.TEAM_HOME)).toBe(false);
  }
});
