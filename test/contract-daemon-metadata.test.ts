import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDaemon, USAGE } from '../src/commands/daemon.ts';
import * as ts from 'typescript';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test('daemon has one shared parser form and retains restore team metadata', () => {
  // Inspect this metadata invariant directly: the full renderer has the separate,
  // pre-existing daemon:restore capability-row blocker, outside this parser-only fix.
  const source = ts.createSourceFile('daemon.ts', readFileSync(new URL('../src/commands/daemon.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const forms: { valued: string[]; flags: string[] }[] = [];
  const words = (node: ts.Expression | undefined) => {
    if (node === undefined || !ts.isArrayLiteralExpression(node)) throw new Error('expected literal parser options');
    return node.elements.map(item => { if (!ts.isStringLiteral(item)) throw new Error('expected a parser option'); return item.text; });
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'readArgs') forms.push({ valued: words(node.arguments[1]), flags: words(node.arguments[2]) });
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(forms).toEqual([{
    valued: ['home', 'root', 'started-by', 'route', 'inherited', 'approval', 'reason', 'machine', 'team'],
    flags: ['json', 'heap', 'dry-run', 'presence', 'watch', 'send-server', 'no-presence', 'no-watch', 'no-send-server', 'request'],
  }]);
  expect(USAGE).toContain('team daemon restore [--team <name>] [--dry-run] [--json]');
});

test('daemon parse refusals keep their current text before consulting any service', async () => {
  for (const [argv, why] of [
    [[], 'a subcommand is required (status, run, install, restart, uninstall or fault-watch)'],
    [['synthetic-unknown'], 'unknown subcommand "synthetic-unknown"'],
    [['restore', '--team'], '--team needs a value'],
    [['restore', '--team', 'synthetic-team', 'extra'], 'unexpected "extra"'],
    [['run', '--json'], '--json belongs to status, install, restart, uninstall or fault-watch'],
  ] as [string[], string][]) {
    const io = testIo('/synthetic-unused', { kind: 'owner' });
    expect(await runDaemon(argv, io, { home: '/synthetic-unused', service: null })).toBe(2);
    if (argv.includes('--json')) expect(JSON.parse(io.out)).toMatchObject({ error: { id: 'daemon.usage', message: why } });
    else { expect(io.out).toBe(''); expect(io.err).toBe(`team daemon: ${why}\n${USAGE}`); }
  }
});

test('restore dry-run retains its empty-registry output with repeated team filters', async () => {
  const home = mkdtempSync(join(tmpdir(), 'contract-daemon-')); dirs.push(home); mkdirSync(join(home, '.config/team'), { recursive: true });
  const io = testIo(home, { kind: 'owner' });
  expect(await runDaemon(['restore', '--team', 'synthetic-old', '--team=synthetic-final', '--dry-run'], io, { home, service: null })).toBe(0);
  expect(io.out).toBe('dry run: nothing was run\n'); expect(io.err).toBe('');
});
