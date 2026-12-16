import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
const worlds: string[] = [];
afterEach(() => { for (const root of worlds.splice(0)) rmSync(root, { recursive: true, force: true }); });
function write(path: string, text: string) { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, text, { mode: 0o700 }); }
function world(libc: 'glibc' | 'musl' | 'unknown', os = 'Linux', arch = 'x86_64') {
  const root = mkdtempSync(join(tmpdir(), 'runtime-libc-')); worlds.push(root);
  const pkg = join(root, 'node_modules', 'team'), tools = join(root, 'tools');
  write(join(pkg, 'bin/team'), readFileSync(new URL('../bin/team', import.meta.url), 'utf8')); write(join(pkg, 'dist/cli.js'), '');
  write(join(tools, 'uname'), `#!/bin/sh\ncase "$1" in -s) printf '%s\\n' '${os}';; -m) printf '%s\\n' '${arch}';; *) exit 1;; esac\n`);
  write(join(tools, 'getconf'), libc === 'glibc' ? '#!/bin/sh\nprintf "glibc 2.39\\n"\n' : '#!/bin/sh\nexit 1\n');
  write(join(tools, 'ldd'), libc === 'musl' ? '#!/bin/sh\nprintf "musl libc (fixture)\\nVersion fixture\\n" >&2\nexit 1\n' : '#!/bin/sh\nprintf "unrecognized fixture loader\\n" >&2\nexit 1\n');
  return { pkg, tools, runtime(name: string, nested = false) { write(join(nested ? join(pkg, 'node_modules') : join(root, 'node_modules'), '@oven', name, 'bin/bun'), `#!/bin/sh\nprintf '%s\\n' '${name}'\n`); },
    run() { return spawnSync('/bin/sh', [join(pkg, 'bin/team'), '--version'], { encoding: 'utf8', env: { PATH: tools, HOME: root, LC_ALL: 'C' } }); } };
}
test('a glibc probe chooses glibc when both libc runtime packages exist', () => {
  const w = world('glibc'); w.runtime('bun-linux-x64'); w.runtime('bun-linux-x64-musl'); const run = w.run();
  expect(run.status).toBe(0); expect(run.stdout.trim()).toBe('bun-linux-x64'); expect(run.stderr).toBe('');
});
test('a musl host probe chooses musl, including a nonzero ldd version exit', () => {
  const w = world('musl'); w.runtime('bun-linux-x64'); w.runtime('bun-linux-x64-musl'); const run = w.run();
  expect(run.status).toBe(0); expect(run.stdout.trim()).toBe('bun-linux-x64-musl');
});
test('a glibc host with only musl installed gives one line and never executes musl', () => {
  const w = world('glibc'); w.runtime('bun-linux-x64-musl'); const run = w.run();
  expect(run.status).toBe(1); expect(run.stdout).toBe(''); expect(run.stderr.trim().split('\n')).toHaveLength(1); expect(run.stderr).toContain('glibc');
});
test('a musl host with only glibc installed gives one line and never executes glibc', () => {
  const w = world('musl'); w.runtime('bun-linux-x64'); const run = w.run();
  expect(run.status).toBe(1); expect(run.stdout).toBe(''); expect(run.stderr.trim().split('\n')).toHaveLength(1); expect(run.stderr).toContain('musl');
});
test('unknown libc never guesses from installed runtime packages', () => {
  const w = world('unknown'); w.runtime('bun-linux-x64'); w.runtime('bun-linux-x64-musl'); const run = w.run();
  expect(run.status).toBe(1); expect(run.stdout).toBe(''); expect(run.stderr.trim().split('\n')).toHaveLength(1); expect(run.stderr).toContain('libc');
});
test('architecture and platform are selected before libc package lookup', () => {
  const w = world('glibc', 'Linux', 'aarch64'); w.runtime('bun-linux-x64-musl'); w.runtime('bun-linux-aarch64');
  expect(w.run().stdout.trim()).toBe('bun-linux-aarch64');
  const d = world('unknown', 'Darwin', 'arm64'); d.runtime('bun-linux-x64-musl'); d.runtime('bun-darwin-aarch64');
  expect(d.run().stdout.trim()).toBe('bun-darwin-aarch64');
});
test('a matching nested package wins over a hoisted package without trying another libc', () => {
  const w = world('glibc'); w.runtime('bun-linux-x64-musl', true); w.runtime('bun-linux-x64');
  expect(w.run().stdout.trim()).toBe('bun-linux-x64');
});
test('without a matching bundled runtime a verified PATH Bun still works', () => {
  const w = world('glibc'); w.runtime('bun-linux-x64-musl');
  write(join(w.tools, 'bun'), '#!/bin/sh\nif [ "$1" = --version ]; then printf "1.4.2\\n"; else printf "path-runtime\\n"; fi\n');
  const run = w.run(); expect(run.status).toBe(0); expect(run.stdout.trim()).toBe('path-runtime');
});
