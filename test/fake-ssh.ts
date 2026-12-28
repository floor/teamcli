// Stands in for ssh: records each call in ~/ssh-calls.log and runs the far command here, with the
// folder ~/far/<destination> as the far home. It never opens a connection. The sandbox puts it first
// on the PATH of every test, since the real ssh sits in /usr/bin.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
appendFileSync(join(process.env.HOME!, 'ssh-calls.log'), `${args.join(' ')}\n`);
// Options with a value come in pairs (-o X); the destination, then the command, follow them.
let at = 0;
while (args[at]?.startsWith('-')) at += args[at] === '-o' ? 2 : 1;
const destination = args[at] ?? '';
const command = args.slice(at + 1).join(' ');
if (destination === 'nobody@unreachable') {
  console.error(`ssh: connect to host unreachable port 22: Connection refused`);
  process.exit(255);
}
const home = join(process.env.HOME!, 'far', destination);
mkdirSync(home, { recursive: true });
const ran = spawnSync('/bin/sh', ['-c', command], { cwd: home, stdio: 'inherit', env: { ...process.env, HOME: home } });
process.exit(ran.status ?? 1);
