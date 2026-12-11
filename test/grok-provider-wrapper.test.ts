// Tests for the grok provider-wrapper contract:
// 1. Synthetic provider wrapper with env-var knobs passes proof (reading var names from the line).
// 2. Swap sets/replaces <MODELVAR>=<id> <EFFORTVAR>=<level> in the NAME=value prefix, adds no
//    --model or --reasoning-effort flags, and keeps the script (no account notice).
// 3. Refusals name their rule (missing knob, eval in preamble, wrapper shape).
// 4. Outer pass-through wrapper path (zsh <script> grok ...) stays unchanged.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Seat } from '../src/file/types.ts';
import { shippedLauncher } from '../src/launchers/shipped.ts';
import { profileFor, withLaunchOverrides } from '../src/profiles/profile.ts';
import { swapAccountNotice } from '../src/swap/launch.ts';
import { shippedRecipe } from '../src/swap/preset.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSeat(launch: string, overrides: Partial<Seat> = {}): Seat {
  return {
    name: 'worker',
    label: 'worker',
    role: 'implementer',
    cli: 'grok',
    vendor: 'xai',
    model: 'Grok',
    version: '4.7',
    display: 'Grok 4.7',
    cwd: '.',
    mode: 'shared',
    parked: false,
    stopped: false,
    launch,
    declared: 'worker',
    count: 1,
    instance: 1,
    line: 1,
    ...overrides,
  };
}

function makeWrapperDir() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'grok-provider-wrap-')));
  dirs.push(base);
  const home = join(base, 'home');
  const tools = join(home, '.config', 'team', 'acme', 'tools');
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  return { base, home, tools };
}

const PROVIDER_WRAPPER = [
  '#!/usr/bin/env zsh',
  'set -eu',
  'PATH="$PATH:$HOME/.grok/bin"',
  'unset XAI_API_KEY OPENAI_API_KEY',
  'AGENT_UNATTENDED=1',
  'command -v grok >/dev/null 2>&1 || exit 1',
  "rules='Stay inside your worktree.'",
  'exec grok --model "${GROK_MODEL:-grok-4.7}" --reasoning-effort "${GROK_EFFORT:-high}" --deny "git push" --rules "$rules" "$@"',
  '',
].join('\n');

describe('grok provider-wrapper swap contract', () => {
  test('proves synthetic provider wrapper, sets/replaces env prefix without adding CLI flags, and reads var names from the script', () => {
    const { base, home, tools } = makeWrapperDir();
    const wrapper = join(tools, 'grok-build.sh');
    writeFileSync(wrapper, PROVIDER_WRAPPER, { mode: 0o700 });

    const before = makeSeat(`zsh ${wrapper}`);
    const swapped = shippedRecipe('grok-build', { version: '4.7', effort: 'high' }, before, { root: base, home });
    expect('why' in swapped).toBe(false);
    if (!('why' in swapped)) {
      expect(swapped.launch).toBe(`GROK_MODEL=grok-4.7 GROK_EFFORT=high zsh ${wrapper}`);
      expect(swapped.launch).not.toContain('--model');
      expect(swapped.launch).not.toContain('--reasoning-effort');
      expect(swapped.effort).toBe('high');
      expect(swapped.launcher).toBeUndefined();
      expect(swapAccountNotice(before, swapped)).toBeNull();
    }

    // Second swap replaces existing env prefix values and keeps unrelated env vars
    const beforeWithEnv = makeSeat(`FOO=bar GROK_MODEL=grok-4.6 GROK_EFFORT=low zsh ${wrapper}`);
    const swappedAgain = shippedRecipe('grok-build', { version: '4.7', effort: 'medium' }, beforeWithEnv, { root: base, home });
    expect('why' in swappedAgain).toBe(false);
    if (!('why' in swappedAgain)) {
      expect(swappedAgain.launch).toBe(`FOO=bar GROK_MODEL=grok-4.7 GROK_EFFORT=medium zsh ${wrapper}`);
      expect(swappedAgain.launch).not.toContain('--model');
      expect(swappedAgain.launch).not.toContain('--reasoning-effort');
    }

    // Custom variable names are read from the script rather than hard-coded
    const customWrapper = join(tools, 'grok-custom.sh');
    writeFileSync(
      customWrapper,
      PROVIDER_WRAPPER.replace('GROK_MODEL', 'MY_MODEL').replace('GROK_EFFORT', 'MY_EFFORT'),
      { mode: 0o700 },
    );
    const custom = shippedRecipe('grok-build', { version: '4.7', effort: 'low' }, makeSeat(`zsh ${customWrapper}`), { root: base, home });
    expect('why' in custom).toBe(false);
    if (!('why' in custom)) {
      expect(custom.launch).toBe(`MY_MODEL=grok-4.7 MY_EFFORT=low zsh ${customWrapper}`);
    }
  });

  test('refuses naming the rule for a missing knob, an eval in preamble, or an unrecognised wrapper shape', () => {
    const { base, home, tools } = makeWrapperDir();

    // Missing --reasoning-effort knob (hard-coded literal instead of "${VAR:-literal}")
    const missingKnob = join(tools, 'no-knob.sh');
    writeFileSync(
      missingKnob,
      [
        '#!/usr/bin/env zsh',
        'set -eu',
        'exec grok --model "${GROK_MODEL:-grok-4.7}" --reasoning-effort high "$@"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const rKnob = shippedRecipe('grok-build', { effort: 'high' }, makeSeat(`zsh ${missingKnob}`), { root: base, home });
    expect('why' in rKnob).toBe(true);
    if ('why' in rKnob) {
      expect(rKnob.why).toContain('no-knob.sh');
      expect(rKnob.why).toContain('--reasoning-effort');
    }

    // Forbidden eval in preamble
    const withEval = join(tools, 'with-eval.sh');
    writeFileSync(
      withEval,
      PROVIDER_WRAPPER.replace('AGENT_UNATTENDED=1', 'eval "AGENT_UNATTENDED=1"'),
      { mode: 0o700 },
    );
    const rEval = shippedRecipe('grok-build', { effort: 'high' }, makeSeat(`zsh ${withEval}`), { root: base, home });
    expect('why' in rEval).toBe(true);
    if ('why' in rEval) {
      expect(rEval.why).toContain('with-eval.sh');
      expect(rEval.why).toContain('preamble: forbidden eval');
    }

    // Unrecognised wrapper shape names its rule
    const rShape = shippedRecipe('grok-build', { effort: 'high' }, makeSeat(`zsh ${missingKnob} --extra-flag`), { root: base, home });
    expect('why' in rShape).toBe(true);
    if ('why' in rShape) {
      expect(rShape.why).toContain('launch:');
    }
  });

  test('outer pass-through path (zsh <script> grok ...) stays unchanged', () => {
    const { base, home, tools } = makeWrapperDir();
    const passthrough = join(tools, 'as-account.sh');
    writeFileSync(passthrough, '#!/usr/bin/env zsh\nset -euo pipefail\nexec "$@"\n', { mode: 0o700 });

    const before = makeSeat(`zsh ${passthrough} grok --model grok-4.7 --always-approve`);
    const ok = shippedRecipe('grok-build', { effort: 'high' }, before, { root: base, home });
    expect('why' in ok).toBe(false);
    if (!('why' in ok)) {
      expect(ok.launch).toContain(`zsh ${passthrough} grok`);
      expect(ok.launch).toContain('--model grok-4.7');
      expect(ok.launch).toContain('--reasoning-effort high');
    }
  });

  test('seat on launcher grok-build with stale wrapped launch line takes the direct path, and --effort is overridden in place with no duplicate flag', () => {
    const { base, home, tools } = makeWrapperDir();
    const staleScript = join(tools, 'grok-build.sh');

    // Seat runs grok-build launcher directly on restart, even though seat.launch still has a stale wrapped line
    const launcherSeat = makeSeat(`zsh ${staleScript} --stale-arg`, {
      role: 'tester',
      launcher: 'grok-build',
      effort: 'medium',
    });
    const swapped = shippedRecipe('grok-build', { version: '4.7', effort: 'high' }, launcherSeat, { root: base, home });
    expect('why' in swapped).toBe(false);
    if (!('why' in swapped)) {
      expect(swapped.launcher).toBe('grok-build');
      expect(swapped.launch).toBe('grok');
      expect(swapped.effort).toBe('high');
      expect(swapAccountNotice(launcherSeat, swapped)).toBeNull();
    }
    const resolved = shippedLauncher('grok-build', { role: 'tester', version: '4.7', effort: 'high' });
    expect(resolved?.argv).toContain('--effort');
    expect(resolved?.argv).toContain('high');
    expect(resolved?.argv).not.toContain('--reasoning-effort');

    // Direct grok line with --effort and shell expansion / env prefix takes direct path and overrides in place
    const directLine = 'AGENT_UNATTENDED=1 grok --trust --model grok-4.7 --no-subagents --permission-mode dontAsk --effort medium --rules "$HOME/rules.md"';
    const profile = profileFor('grok')!;
    const rewritten = withLaunchOverrides(profile, directLine, { modelId: 'grok-4.8', effort: 'high' });
    expect(rewritten).toContain('--model grok-4.8');
    expect(rewritten).toContain('--effort high');
    expect(rewritten).not.toContain('--reasoning-effort');
    expect(rewritten.match(/--(?:reasoning-)?effort\b/g)).toHaveLength(1);

    const directSwap = shippedRecipe('grok-build', { version: '4.8', effort: 'high' }, makeSeat(directLine), { root: base, home });
    expect('why' in directSwap).toBe(false);
    if (!('why' in directSwap)) {
      expect(directSwap.launcher).toBe('grok-build');
      expect(directSwap.launch).toBe('grok');
      expect(directSwap.effort).toBe('high');
    }

    // Provider wrapper using the --effort alias from grok --help 2.0.15 is also accepted
    const aliasWrapper = join(tools, 'grok-alias.sh');
    writeFileSync(aliasWrapper, PROVIDER_WRAPPER.replace('--reasoning-effort', '--effort'), { mode: 0o700 });
    const aliasSwap = shippedRecipe('grok-build', { version: '4.7', effort: 'low' }, makeSeat(`zsh ${aliasWrapper}`), { root: base, home });
    expect('why' in aliasSwap).toBe(false);
    if (!('why' in aliasSwap)) {
      expect(aliasSwap.launch).toBe(`GROK_MODEL=grok-4.7 GROK_EFFORT=low zsh ${aliasWrapper}`);
    }
  });
});
