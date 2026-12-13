import { join } from 'node:path';
import { extract } from '../../scripts/contract.ts';

/** Inspect one real command without unrelated commands' known renderer blockers. */
export function commandContract(name: 'add' | 'daemon' | 'projects') {
  const root = join(import.meta.dir, '..', '..');
  const cli = `const USAGE = 'Usage: team <command>';
    export const commands = { ${name}: () => import('./commands/${name}.ts') };`;
  const command = extract(root, new Map([['src/cli.ts', cli]])).commands.find(node => node.name === name);
  if (command === undefined) throw new Error(`missing ${name} contract`);
  return command;
}
