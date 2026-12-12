import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { keyOf } from '../src/store/keys.ts';
import { gitEnv, testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T21:35:00Z');
const LEAD = { kind: 'seat' as const, name: 'lead', pane: 'pane1', session: 'acme' };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeScene(): { root: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-reserved-keys-')));
  dirs.push(base);
  const root = join(base, 'acme');
  const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1
project: acme
coordinator: lead
operator: lead
trust:
  - ~/.config/team/lobby
  - ${root}
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - role: builder
    name: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`);
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({ format: 1, sessions: { acme: { seats: { lead: { stage: 'ready', pane: 'pane1' }, worker: { stage: 'ready', pane: 'pane2' } }, worktrees: {} } } }, null, 2)}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  keyOf(home);
  return { root, home };
}

describe('placed lead must not set owner-reserved top-level keys (lite, confinement, carrier)', () => {
  for (const [key, value] of [
    ['lite', 'true'],
    ['confinement', 'true'],
    ['carrier', 'talkyai'],
  ] as const) {
    test(`placed lead running team config set ${key} ${value} is refused`, async () => {
      const { root, home } = makeScene();
      const io = testIo(root, LEAD);
      const code = await runConfig(['set', key, value], io, { home, now: () => NOW });
      expect(code, `stdout=${JSON.stringify(io.out)} stderr=${JSON.stringify(io.err)}`).toBe(1);
      expect(io.err).toContain("only the owner edits the team's record");
    });
  }
});
