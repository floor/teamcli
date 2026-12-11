import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { upPlan, type Step, type UpSeat } from '../src/launch/plan.ts';
import { channelLaunchFallback } from '../src/mcp/launch-config.ts';

const FLAG = '--dangerously-load-development-channels';
const SESSION = 'synthetic-session';
const RESUME_ID = '11111111-2222-3333-4444-555555555555';
const SENTINEL = 'SYNTHETIC_WRAPPER_SENTINEL_NEVER_LEAKED';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld(scripts?: { account?: string; provider?: string; symlinkProvider?: boolean; symlinkAccount?: boolean }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'wrapped-deepseek-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  const tools = join(home, '.config', 'team', 'acme', 'tools');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(tools, { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });

  const accountPath = join(tools, 'as-account.sh');
  const providerPath = join(tools, 'claude-deepseek.sh');

  if (scripts?.account !== undefined) {
    if (scripts.symlinkAccount) {
      const target = join(tools, 'real-account.sh');
      writeFileSync(target, scripts.account, { mode: 0o700 });
      symlinkSync(target, accountPath);
    } else {
      writeFileSync(accountPath, scripts.account, { mode: 0o700 });
    }
  }
  if (scripts?.provider !== undefined) {
    if (scripts.symlinkProvider) {
      const target = join(tools, 'real-provider.sh');
      writeFileSync(target, scripts.provider, { mode: 0o700 });
      symlinkSync(target, providerPath);
    } else {
      writeFileSync(providerPath, scripts.provider, { mode: 0o700 });
    }
  }

  const file = join(root, '.agents', 'team.yaml');
  writeFileSync(file, `format: 1
project: synthetic-project
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: synthetic
    model: Claude
    version: "1"
    launch: claude --model claude-opus-5-5
  - name: worker
    role: implementer
    cli: claude-code
    vendor: synthetic
    model: DeepSeek
    version: "4.1"
    launch: zsh ~/.config/team/acme/tools/as-account.sh zsh ~/.config/team/acme/tools/claude-deepseek.sh --dangerously-skip-permissions
`);
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return { base, home, root, lobby, tools, accountPath, providerPath, team: loaded.team };
}

function planned(name: string, launch: string, cwd: string, resume?: string): UpSeat {
  return {
    name,
    label: name,
    role: 'implementer',
    cli: 'claude-code',
    cwd,
    launch,
    repairLine: launch,
    stopped: false,
    rules: '',
    lobby: true,
    ...(resume === undefined ? {} : { resume }),
  };
}

function launchOf(steps: readonly Step[], seat: string) {
  const step = steps.find((one) => one.do?.do === 'launch' && one.do.seat === seat);
  if (!step?.do || step.do.do !== 'launch') throw new Error(`missing launch step for ${seat}`);
  return step.do;
}

test('provable wrapped DeepSeek launch line gets the channel while keeping both wrappers and --resume', () => {
  const w = makeWorld({
    account: [
      '#!/usr/bin/env zsh',
      'set -euo pipefail',
      `export SYNTHETIC_ACCOUNT="${SENTINEL}"`,
      '# forward all arguments to the wrapped command',
      'exec "$@"',
      '',
    ].join('\n'),
    provider: [
      '#!/usr/bin/env zsh',
      'set -euo pipefail',
      `export SYNTHETIC_KEY="${SENTINEL}"`,
      'exec claude --model "${DEEPSEEK_MODEL:-deepseek-chat}" "$@"',
      '',
    ].join('\n'),
  });
  const seat = w.team.seats.find((s) => s.name === 'worker')!;

  expect(channelLaunchFallback(w.team, seat, w.root, w.home)).toBeUndefined();

  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    seats: [planned(seat.name, seat.launch, w.lobby, RESUME_ID)],
    watchLabel: 'Watch',
    watchAlive: true,
  });
  const result = launchOf(steps, seat.name);
  expect(result.channelNotice).toBeUndefined();
  expect(result.channel).toBeDefined();
  expect(result.command).toContain('zsh ~/.config/team/acme/tools/as-account.sh zsh ~/.config/team/acme/tools/claude-deepseek.sh');
  expect(result.command).toContain(`${FLAG} server:team-inbox`);
  expect(result.command).toContain(`--resume ${RESUME_ID}`);
  expect(result.command).not.toContain(SENTINEL);
  expect(JSON.stringify(steps)).not.toContain(SENTINEL);
});

test('provable wrappers with exec env passthrough and absolute script paths also get the channel', () => {
  const w = makeWorld({
    account: '#!/bin/zsh\nexec env SYNTHETIC_ENV=1 "$@"\n',
    provider: '#!/bin/zsh\nexec env ANTHROPIC_BASE_URL=https://example.invalid /usr/local/bin/claude "$@"\n',
  });
  const launch = `zsh ${w.accountPath} zsh ${w.providerPath} --resume ${RESUME_ID} --dangerously-skip-permissions`;
  const seat = { ...w.team.seats.find((s) => s.name === 'worker')!, launch };
  const team = { ...w.team, seats: w.team.seats.map((s) => (s.name === 'worker' ? seat : s)) };

  expect(channelLaunchFallback(team, seat, w.root, w.home)).toBeUndefined();

  const steps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team,
    seats: [planned(seat.name, launch, w.lobby)],
    watchLabel: 'Watch',
    watchAlive: true,
  });
  const result = launchOf(steps, seat.name);
  expect(result.channelNotice).toBeUndefined();
  expect(result.channel).toBeDefined();
  expect(result.command).toContain(`zsh ${w.accountPath} zsh ${w.providerPath}`);
  expect(result.command).toContain(`--resume ${RESUME_ID}`);
  expect(result.command).toContain(`${FLAG} server:team-inbox`);
});

test('unprovable wrappers stay refused with script + rule name and never leak script contents', () => {
  const cases: Array<{ name: string; expected: string; scripts: Parameters<typeof makeWorld>[0] }> = [
    {
      name: 'missing scripts',
      expected: 'as-account.sh: missing or unreadable',
      scripts: {},
    },
    {
      name: 'symlinked account wrapper',
      expected: 'as-account.sh: symlink',
      scripts: {
        account: `#!/bin/zsh\nexport SECRET=${SENTINEL}\nexec "$@"\n`,
        provider: '#!/bin/zsh\nexec claude "$@"\n',
        symlinkAccount: true,
      },
    },
    {
      name: 'symlinked provider wrapper',
      expected: 'claude-deepseek.sh: symlink',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: `#!/bin/zsh\nexport SECRET=${SENTINEL}\nexec claude "$@"\n`,
        symlinkProvider: true,
      },
    },
    {
      name: 'provider drops "$@"',
      expected: 'claude-deepseek.sh: final line does not end in "$@',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: `#!/bin/zsh\nexport SECRET=${SENTINEL}\nexec claude --dangerously-skip-permissions\n`,
      },
    },
    {
      name: 'provider rewrites positional args with shift',
      expected: 'claude-deepseek.sh: rewrites positional args',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nshift\nexec claude "$@"\n',
      },
    },
    {
      name: 'provider rewrites positional args with set --',
      expected: 'claude-deepseek.sh: rewrites positional args',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nset -- --model other\nexec claude "$@"\n',
      },
    },
    {
      name: 'account wrapper rewrites positional args with shift',
      expected: 'as-account.sh: rewrites positional args',
      scripts: {
        account: '#!/bin/zsh\nshift\nexec "$@"\n',
        provider: '#!/bin/zsh\nexec claude "$@"\n',
      },
    },
    {
      name: 'provider has an earlier exec branch',
      expected: 'claude-deepseek.sh: earlier exec',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nif true; then exec claude; fi\nexec claude "$@"\n',
      },
    },
    {
      name: 'provider execs a non-claude binary',
      expected: 'claude-deepseek.sh: final exec target is not claude',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nexec other-cli "$@"\n',
      },
    },
    {
      name: 'provider puts -- delimiter before "$@"',
      expected: 'claude-deepseek.sh: delimiter "--" before "$@"',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nexec claude -- "$@"\n',
      },
    },
    {
      name: 'provider overrides development-channels flag',
      expected: 'claude-deepseek.sh: sets development-channels flag',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: `#!/bin/zsh\nexec claude ${FLAG}=server:other "$@"\n`,
      },
    },
    {
      name: 'provider has shell operator on final exec line',
      expected: 'claude-deepseek.sh: unquoted operator',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nexec claude "$@" || true\n',
      },
    },
    {
      name: 'account wrapper runs without exec',
      expected: 'as-account.sh: final line does not start with exec',
      scripts: {
        account: '#!/bin/zsh\n"$@"\n',
        provider: '#!/bin/zsh\nexec claude "$@"\n',
      },
    },
    {
      name: 'provider passes expansion to an unknown flag',
      expected: 'claude-deepseek.sh: unknown flag --custom-flag',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: `#!/bin/zsh\nexport SECRET=${SENTINEL}\nexec claude --custom-flag "$SECRET" "$@"\n`,
      },
    },
    {
      name: 'oversized script exceeds static inspection bound',
      expected: 'claude-deepseek.sh: too large',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: `#!/bin/zsh\n# ${'x'.repeat(20_000)}\nexec claude "$@"\n`,
      },
    },
  ];

  for (const tc of cases) {
    const w = makeWorld(tc.scripts);
    const seat = w.team.seats.find((s) => s.name === 'worker')!;
    const fallback = channelLaunchFallback(w.team, seat, w.root, w.home);
    expect(fallback, tc.name).toContain('shipped Claude Code provider launcher');
    expect(fallback, tc.name).toContain(tc.expected);
    expect(fallback, tc.name).not.toContain(SENTINEL);
  }
});
