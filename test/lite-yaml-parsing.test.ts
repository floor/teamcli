import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLite, readLite } from '../src/lite.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('lite.ts YAML parsing and team.yaml false precedence', () => {
  test('nested lite: true in YAML is ignored; only top-level lite counts', () => {
    const base = mkdtempSync(join(tmpdir(), 'lite-yaml-nested-'));
    dirs.push(base);
    const root = join(base, 'repo');
    const home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(join(home, '.config', 'team'), { recursive: true });

    writeFileSync(
      join(root, '.agents', 'team.yaml'),
      'format: 1\nproject: demo\nworkspace:\n  lite: true\n',
    );
    expect(isLite({ home, root, env: {} })).toBe(false);

    writeFileSync(
      join(root, '.agents', 'team.yaml'),
      'format: 1\nproject: demo\nlite: true\n',
    );
    expect(readLite({ home, root, env: {} })).toEqual({ on: true, source: 'team', reason: 'lite' });
  });

  test('top-level lite: false in team.yaml stops entity and machine config from turning lite on', () => {
    const base = mkdtempSync(join(tmpdir(), 'lite-yaml-false-'));
    dirs.push(base);
    const root = join(base, 'repo');
    const home = join(base, 'home');
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(join(home, '.config', 'team', 'entities'), { recursive: true });

    writeFileSync(join(home, '.config', 'team', 'config.yaml'), 'lite: true\n');
    writeFileSync(join(home, '.config', 'team', 'entities', 'acme.yaml'), 'lite: true\n');
    writeFileSync(join(root, '.agents', 'team.yaml'), 'format: 1\nproject: demo\nentity: acme\nlite: false\n');

    expect(readLite({ home, root, entity: 'acme', env: {} })).toEqual({ on: false, source: 'default', reason: null });
    expect(isLite({ home, root, entity: 'acme', env: {} })).toBe(false);

    // Without team.yaml lite: false, entity config turns it on
    writeFileSync(join(root, '.agents', 'team.yaml'), 'format: 1\nproject: demo\nentity: acme\n');
    expect(readLite({ home, root, entity: 'acme', env: {} })).toEqual({ on: true, source: 'entity', reason: 'lite' });
  });
});
