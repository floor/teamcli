// Swap model and effort reach the CLI (antigravity, grok-build) with no doubled version:
// 1. No doubled version for any CLI (e.g. --model "gemini hydrogen 4" -> model "Gemini Hydrogen",
//    version "4", display "Gemini Hydrogen 4", never "gemini hydrogen 4 4").
// 2. Antigravity launch passes --model and --effort from agy --help, or refuses if unmappable.
// 3. Antigravity ready check treats working screen (reading launch-prompt rules) as ready/starting.
// 4. Grok-build swap on a wrapped launch line whose outer wrapper passes the pass-through contract
//    keeps the wrapper and updates only grok's flags; an unproven wrapper refuses naming the rule.
// Synthetic fixtures only.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Seat } from '../src/file/types.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';
import { shippedLauncher } from '../src/launchers/shipped.ts';
import { swapAccountNotice } from '../src/swap/launch.ts';
import { shippedRecipe } from '../src/swap/preset.ts';
import { readScreen } from '../src/watch/screen.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSeat(overrides: Partial<Seat> = {}): Seat {
  return {
    name: 'worker',
    label: 'worker',
    role: 'implementer',
    cli: 'antigravity',
    vendor: 'google',
    model: 'Gemini Neon',
    version: '4',
    display: 'Gemini Neon 4',
    cwd: '.',
    mode: 'shared',
    parked: false,
    stopped: false,
    launch: 'agy',
    declared: 'worker',
    count: 1,
    instance: 1,
    line: 1,
    ...overrides,
  };
}

describe('swap model, effort, ready check, and wrapped grok-build', () => {
  test('never doubles the version in shippedRecipe for any CLI', () => {
    const agy = shippedRecipe('antigravity', { model: 'gemini hydrogen 4', effort: 'high' }, makeSeat());
    expect('why' in agy).toBe(false);
    if (!('why' in agy)) {
      expect(agy.model).toBe('Gemini Hydrogen');
      expect(agy.version).toBe('4');
      expect(agy.display).toBe('Gemini Hydrogen 4');
      expect(agy.effort).toBe('high');
    }

    const grok = shippedRecipe('grok-build', { model: 'Grok 4.7', effort: 'high' }, makeSeat({ cli: 'grok', vendor: 'xai', launch: 'grok' }));
    expect('why' in grok).toBe(false);
    if (!('why' in grok)) {
      expect(grok.model).toBe('Grok');
      expect(grok.version).toBe('4.7');
      expect(grok.display).toBe('Grok 4.7');
    }

    const codex = shippedRecipe('codex', { model: 'GPT Sol 6.1', version: '6.1', effort: 'high' }, makeSeat({ cli: 'codex', vendor: 'openai', launch: 'codex' }));
    expect('why' in codex).toBe(false);
    if (!('why' in codex)) {
      expect(codex.model).toBe('GPT Sol');
      expect(codex.version).toBe('6.1');
      expect(codex.display).toBe('GPT Sol 6.1');
    }
  });

  test('antigravity shippedLauncher passes both --model and --effort, and unmappable model is refused in shippedRecipe', () => {
    const def = shippedLauncher('antigravity', { role: 'reviewer', model: 'Gemini Hydrogen', version: '4', effort: 'high' });
    expect(def).not.toBeNull();
    expect(def!.argv).toEqual(['agy', '--model', 'gemini-4-hydrogen-high', '--effort', 'high']);

    const bad = shippedRecipe('antigravity', { model: 'totally-unknown-model', version: '9' }, makeSeat());
    expect('why' in bad).toBe(true);
  });

  test('antigravity ready check accepts working screen when launched with --prompt-interactive rules', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'agy-ready-')));
    dirs.push(base);
    const dir = join(base, '.agents');
    mkdirSync(dir, { recursive: true });

    const agyWorking = [
      '  ╭──────────────────────────────────────────────╮',
      '  │ ❯                                            │',
      '  ╰──────────────────────────────────────────────╯',
      '  ⣾  Reading file...',
      '  esc to cancel   Gemini 4 Hydrogen · high',
    ].join('\n');

    let tick = 1_000_000;
    const host = {
      allow: () => null,
      sessionRunning: () => true,
      startServer: () => true,
      createWorkspace: () => ({ workspace: 'ws-1', pane: 'pane-1' }),
      closeWorkspace: () => true,
      paneCwd: () => base,
      paneText: () => agyWorking,
      classify: (_s: string, _p: string, cli: string) => readScreen(cli, agyWorking).kind,
      paneRun: () => true,
      run: () => true,
      sendText: () => true,
      sendKey: () => true,
      renamePane: () => true,
      setTitle: () => true,
      agentStatus: () => 'working',
      agents: () => [{ name: 'worker', agent: 'agy', workspace: 'ws-1', cwd: base, pane: 'pane-1', session: 'acme', status: 'working' }],
      foreground: () => ['agy'],
      sleep: async (ms: number) => { tick += ms; },
      now: () => tick,
      deliverRules: async () => true,
      log: () => {},
      say: () => {},
      record: () => {},
      running: () => {},
      ready: () => {},
      failed: () => {},
      registerStart: () => {},
      setPane: () => {},
      setLabel: () => {},
      updateState: () => {},
    } as unknown as Host;

    const steps: Step[] = [
      {
        kind: 'run',
        argv: [],
        do: {
          do: 'launch',
          seat: 'worker',
          cli: 'antigravity',
          label: 'worker',
          cwd: base,
          command: 'agy --model gemini-4-hydrogen-high --effort high --prompt-interactive "Read rules"',
          pane: 'pane-1',
          rulesCarried: true,
        },
      },
      {
        kind: 'run',
        argv: [],
        do: {
          do: 'idle',
          seat: 'worker',
          label: 'worker',
          cli: 'antigravity',
          seconds: 1,
          command: 'agy --model gemini-4-hydrogen-high --effort high --prompt-interactive "Read rules"',
          repairLine: 'Read rules',
        },
      },
      {
        kind: 'run',
        argv: [],
        do: {
          do: 'deliver',
          seat: 'worker',
          label: 'worker',
          cli: 'antigravity',
          rules: 'Read rules',
          path: join(dir, 'rules.md'),
          line: 'Read rules',
          seconds: 1,
        },
      },
    ];

    const report = await executePlan(steps, 'acme', host);
    expect(report.held).toBe(false);
    expect(report.dropped).toEqual([]);
  });

  test('grok-build swap keeps a provable outer pass-through wrapper and updates only grok flags, refusing an unproven wrapper by rule', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'grok-wrap-swap-')));
    dirs.push(base);
    const home = join(base, 'home');
    const tools = join(home, '.config', 'team', 'acme', 'tools');
    mkdirSync(tools, { recursive: true, mode: 0o700 });
    const wrapper = join(tools, 'as-account.sh');
    writeFileSync(wrapper, '#!/usr/bin/env zsh\nset -euo pipefail\nsetopt extended_glob\nexec "$@"\n', { mode: 0o700 });

    const beforeSeat = makeSeat({
      cli: 'grok',
      vendor: 'xai',
      model: 'Grok',
      version: '4.7',
      display: 'Grok 4.7',
      launch: `zsh ${wrapper} grok --model grok-4.7 --always-approve`,
    });

    const ok = shippedRecipe('grok-build', { effort: 'high' }, beforeSeat, { root: base, home });
    expect('why' in ok).toBe(false);
    if (!('why' in ok)) {
      expect(ok.launch).toContain(`zsh ${wrapper} grok`);
      expect(ok.launch).toContain('--model grok-4.7');
      expect(ok.launch).toContain('--reasoning-effort high');
      expect(ok.effort).toBe('high');
      expect(ok.launcher).toBeUndefined();
      expect(swapAccountNotice(beforeSeat, ok)).toBeNull();
    }

    // Unproven wrapper (e.g. eval in preamble) refuses naming the rule
    writeFileSync(wrapper, '#!/usr/bin/env zsh\neval "true"\nexec "$@"\n', { mode: 0o700 });
    const bad = shippedRecipe('grok-build', { effort: 'high' }, beforeSeat, { root: base, home });
    expect('why' in bad).toBe(true);
    if ('why' in bad) {
      expect(bad.why).toContain('as-account.sh');
      expect(bad.why).toContain('forbidden eval');
    }
  });
});
