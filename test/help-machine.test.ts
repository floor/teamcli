import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

const root = join(import.meta.dir, '..');
const commands = ['add', 'config', 'daemon', 'down', 'init', 'list', 'mcp', 'pause', 'projects', 'remove', 'restart', 'resume', 'swap', 'up'];
function source(name: string) {
  const path = join(root, 'src/commands', `${name}.ts`);
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
}
function help(name: string): string {
  for (const statement of source(name).statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === 'USAGE' && declaration.initializer
        && (ts.isStringLiteral(declaration.initializer) || ts.isNoSubstitutionTemplateLiteral(declaration.initializer))) return declaration.initializer.text;
    }
  }
  throw new Error(`${name} has no literal help`);
}

test('every command parser accepting --machine is covered by the help audit', () => {
  const found: string[] = [];
  for (const file of readdirSync(join(root, 'src/commands')).filter(name => name.endsWith('.ts'))) {
    let accepts = false;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'readArgs') {
        const values = node.arguments[1];
        if (values && ts.isArrayLiteralExpression(values) && values.elements.some(value => ts.isStringLiteral(value) && value.text === 'machine')) accepts = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source(file.slice(0, -3)));
    if (accepts) found.push(file.slice(0, -3));
  }
  expect(found.sort()).toEqual(commands);
});

test.each(commands)('%s help shows a machine invocation and explains its remote meaning on one line', name => {
  const lines = help(name).split('\n');
  expect(lines.some(line => /^\s*(?:Usage: )?team /.test(line) && line.includes('--machine'))).toBe(true);
  expect(lines.some(line => !/^\s*(?:Usage: )?team /.test(line) && line.includes('--machine') && /\b(?:another|remote)\b/i.test(line))).toBe(true);
});

test('remote init, add and config advertise their required destination companions', () => {
  expect(help('init')).toMatch(/team init[^\n]*--machine[^\n]*--root/);
  expect(help('add')).toMatch(/team add[^\n]*--machine[^\n]*--team/);
  expect(help('config')).toMatch(/team config set[^\n]*--machine[^\n]*--team/);
  expect(help('config')).toMatch(/team config set <entity-folder-key> <absolute-path> --machine/);
});

test('policy-set usage writes enum values as value placeholders the contract reader accepts', () => {
  const line = help('remote-main').split('\n').find(line => line.includes('team remote-main policy-set'));
  expect(line).toContain('--name <cycle|codex-thread-isolation>');
  expect(line).toContain('--level <entity|project|team|seat>');
});
