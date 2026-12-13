import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProjects, USAGE } from '../src/commands/projects.ts';
import { commandContract } from './helpers/command-contract.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'contract-projects-')); dirs.push(home);
  return { home, list: () => [], byName: () => null, ofTeam: () => null,
    remoteRun: () => { throw new Error('a refused call must not run SSH'); } };
}

test('projects exposes join through the shared positional parser', () => {
  expect(commandContract('projects').subcommands.map(node => node.name)).toContain('join');
});

test('projects keeps its existing list output and all pre-admission invocation refusals', async () => {
  const sources = fixture(); const io = testIo(sources.home, { kind: 'owner' });
  expect(await runProjects(['--json'], io, sources)).toBe(0);
  expect(JSON.parse(io.out)).toEqual({ schema: { name: 'team.projects', version: 1 }, format: 1, projects: [] }); expect(io.err).toBe('');
  for (const [argv, why] of [
    [['join'], 'join needs --machine <node>, --team <team> and --project <project>'],
    [['join', 'extra'], 'unexpected "extra"'],
    [['join', '--machine'], '--machine needs a value'],
    [['join', '--unknown'], 'unknown option --unknown'],
    [['--json', 'join'], 'unexpected "join"'],
    [['--dry-run', 'join'], 'unknown option --dry-run'],
    [['--json', 'join', '--machine', 'synthetic-server'], 'unknown option --machine'],
    [['join', '--json', 'extra'], 'unexpected "extra"'],
  ] as [string[], string][]) {
    const bad = testIo(sources.home, { kind: 'owner' });
    expect(await runProjects(argv, bad, sources)).toBe(2);
    if (argv.includes('--json')) { expect(JSON.parse(bad.out)).toMatchObject({ error: { id: 'projects.invocation', message: why } }); expect(bad.err).toBe(''); }
    else { expect(bad.out).toBe(''); expect(bad.err).toBe(`team projects: ${why}\n${USAGE}`); }
  }
});

test('join still refuses an owner terminal instead of admitting a remote membership write', async () => {
  const sources = fixture(); const io = testIo(sources.home, { kind: 'owner' });
  expect(await runProjects(['join', '--machine', 'synthetic-server', '--team', 'synthetic-team', '--project', 'synthetic-project', '--json'], io, sources)).toBe(1);
  expect(JSON.parse(io.out)).toMatchObject({ error: { id: 'projects.refused', message: 'only the placed entity main orchestrator can join a remote team to a project' } });
  expect(io.err).toBe('');
});
