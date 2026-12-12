// Verifies dist/ was built from the current git HEAD before packing.
// Refuses to pack when dist/build-id or dist/git-head is missing or stale.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const distDir = join(process.cwd(), 'dist');
const buildIdPath = join(distDir, 'build-id');
const gitHeadPath = join(distDir, 'git-head');

if (!existsSync(buildIdPath)) {
  fail('pack: dist/build-id is missing; run `bun run build` before packing');
}
const buildId = readFileSync(buildIdPath, 'utf8').trim();
if (!/^[0-9a-f]{64}$/.test(buildId)) {
  fail(`pack: dist/build-id is invalid (${JSON.stringify(buildId)}); run \`bun run build\` before packing`);
}

const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
if (head.error !== undefined || head.status !== 0) {
  fail(`pack: cannot read git HEAD: ${head.error?.message ?? head.stderr.trim()}`);
}
const expected = head.stdout.trim();
if (!/^[0-9a-f]{40}$/.test(expected)) {
  fail(`pack: git rev-parse HEAD returned ${JSON.stringify(expected)}, not a 40-char SHA`);
}

if (!existsSync(gitHeadPath)) {
  fail(`pack: dist/git-head is missing (expected ${expected}); run \`bun run build\` before packing`);
}
const actual = readFileSync(gitHeadPath, 'utf8').trim();
if (actual !== expected) {
  fail(`pack: stale dist/ — dist/git-head is ${actual}, but git HEAD is ${expected}; run \`bun run build\` before packing`);
}
