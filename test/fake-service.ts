// Stands in for launchctl, systemctl and loginctl: the first word names which. It records each
// call in ~/service-calls.log and changes nothing on the machine. The sandbox puts it first on the
// PATH of every test, so no test reaches the real ones, which sit in /bin and /usr/bin.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [name = '', ...args] = process.argv.slice(2);
const home = process.env.HOME!;
appendFileSync(join(home, 'service-calls.log'), `${[name, ...args].join(' ')}\n`);

if (name === 'launchctl' && args[0] === 'bootout') {
  // Nothing was loaded: launchctl's answer, and its exit code, when the label is unknown.
  console.error('Boot-out failed: 3: No such process');
  process.exit(3);
}
if (name === 'launchctl' && args[0] === 'bootstrap') {
  // ~/fake-launchctl-refuse holds how many times to refuse first, as when the old unit is leaving.
  const file = join(home, 'fake-launchctl-refuse');
  const left = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
  if (left > 0) {
    if (left === 1) rmSync(file);
    else writeFileSync(file, String(left - 1));
    console.error('Bootstrap failed: 5: Input/output error');
    process.exit(5);
  }
}
if (name === 'loginctl' && args[0] === 'show-user') console.log('Linger=no');
process.exit(0);
