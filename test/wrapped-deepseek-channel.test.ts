import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import { upPlan, type Step, type UpSeat } from '../src/launch/plan.ts';
import { channelApprovalCommand } from '../src/mcp/channel-approval.ts';
import { channelLaunchFallback } from '../src/mcp/launch-config.ts';

const FLAG = '--dangerously-load-development-channels';
const SESSION = 'synthetic-session';
const RESUME_ID = '11111111-2222-3333-4444-555555555555';
const SENTINEL = 'SYNTHETIC_WRAPPER_SENTINEL_NEVER_LEAKED';

function contractV1Script(
  preambleLines: string[],
  overrides?: { ownFlags?: string | null; loop?: string[]; finalLine?: string; compact?: boolean },
): string {
  const defaultLoop = overrides?.compact
    ? [
        `mcp_config='{"mcpServers":{}}'`,
        'args=()',
        '',
        'while (( $# > 0 )); do',
        '  case "$1" in',
        `    --append-system-prompt)    rules+=$'\\n\\n'"$2"; shift 2 ;;`,
        `    --append-system-prompt=*)  rules+=$'\\n\\n'"\${1#*=}"; shift ;;`,
        '    --mcp-config)              mcp_config="$2"; shift 2 ;;',
        '    --mcp-config=*)            mcp_config="${1#*=}"; shift ;;',
        '    *)                         args+=("$1"); shift ;;',
        '  esac',
        'done',
      ]
    : [
        `mcp_config='{"mcpServers":{}}'`,
        'args=()',
        '',
        'while (( $# > 0 )); do',
        '  case "$1" in',
        '    --append-system-prompt)',
        `      rules+=$'\\n\\n'"$2"`,
        '      shift 2',
        '      ;;',
        '    --append-system-prompt=*)',
        `      rules+=$'\\n\\n'"\${1#*=}"`,
        '      shift',
        '      ;;',
        '    --mcp-config)',
        '      mcp_config="$2"',
        '      shift 2',
        '      ;;',
        '    --mcp-config=*)',
        '      mcp_config="${1#*=}"',
        '      shift',
        '      ;;',
        '    *)',
        '      args+=("$1")',
        '      shift',
        '      ;;',
        '  esac',
        'done',
      ];
  const loop = overrides?.loop ?? defaultLoop;
  const ownFlagsLine = overrides?.ownFlags === null
    ? []
    : [overrides?.ownFlags ?? `own_flags=(--settings '{"crossSessionInbound":"accept"}' --dangerously-skip-permissions)`];
  const finalLine = overrides?.finalLine
    ?? 'exec claude "${own_flags[@]}" --strict-mcp-config --mcp-config "$mcp_config" --append-system-prompt "$rules" "${args[@]}"';
  return [
    '#!/usr/bin/env zsh',
    '# teamcli-wrapper-contract: v1',
    'set -euo pipefail',
    ...preambleLines,
    ...ownFlagsLine,
    ...loop,
    '',
    finalLine,
    '',
  ].join('\n');
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorld(scripts?: {
  account?: string;
  provider?: string;
  providerFile?: 'claude-deepseek.sh' | 'claude-glm.sh' | 'claude-kimi.sh';
  symlinkProvider?: boolean;
  symlinkAccount?: boolean;
}) {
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

  const providerFile = scripts?.providerFile ?? 'claude-deepseek.sh';
  const accountPath = join(tools, 'as-account.sh');
  const providerPath = join(tools, providerFile);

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
    launch: zsh ~/.config/team/acme/tools/as-account.sh zsh ~/.config/team/acme/tools/${providerFile} --dangerously-skip-permissions
`);
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  return { base, home, root, lobby, tools, accountPath, providerPath, providerFile, team: loaded.team };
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
      expected: 'claude-deepseek.sh: preamble: rewrites positional args',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nshift\nexec claude "$@"\n',
      },
    },
    {
      name: 'provider rewrites positional args with set --',
      expected: 'claude-deepseek.sh: preamble: rewrites positional args',
      scripts: {
        account: '#!/bin/zsh\nexec "$@"\n',
        provider: '#!/bin/zsh\nset -- --model other\nexec claude "$@"\n',
      },
    },
    {
      name: 'account wrapper rewrites positional args with shift',
      expected: 'as-account.sh: preamble: rewrites positional args',
      scripts: {
        account: '#!/bin/zsh\nshift\nexec "$@"\n',
        provider: '#!/bin/zsh\nexec claude "$@"\n',
      },
    },
    {
      name: 'provider has an earlier exec branch',
      expected: 'claude-deepseek.sh: preamble: earlier exec',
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

test('contract-v1 wrappers (DeepSeek, GLM, Kimi) pass proof and receive --mcp-config <seat .mcp.json> plus channel and --resume', () => {
  const wrappers = [
    { file: 'claude-deepseek.sh' as const, compact: true, ownFlags: `own_flags=(--settings '{"crossSessionInbound":"accept"}' --dangerously-skip-permissions)` },
    { file: 'claude-glm.sh' as const, compact: false, ownFlags: `own_flags=(--settings '{"crossSessionInbound":"accept"}' --dangerously-skip-permissions)` },
    { file: 'claude-kimi.sh' as const, compact: true, ownFlags: `own_flags=(--settings '{"crossSessionInbound":"accept"}')` },
  ];
  for (const { file: providerFile, compact, ownFlags } of wrappers) {
    const w = makeWorld({
      providerFile,
      account: [
        '#!/usr/bin/env zsh',
        'set -euo pipefail',
        `export SYNTHETIC_ACCOUNT="${SENTINEL}"`,
        'exec "$@"',
        '',
      ].join('\n'),
      provider: contractV1Script(
        [
          'export ANTHROPIC_BASE_URL="https://example.invalid/anthropic"',
          'export ANTHROPIC_MODEL="synthetic-model"',
          `export ANTHROPIC_AUTH_TOKEN="${SENTINEL}"`,
          'rules="Standing provider rules"',
        ],
        { compact, ownFlags },
      ),
    });
    const seat = w.team.seats.find((s) => s.name === 'worker')!;
    expect(channelLaunchFallback(w.team, seat, w.root, w.home), providerFile).toBeUndefined();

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
    const expectedMcpConfig = join(w.lobby, 'worker', '.mcp.json');
    expect(result.channelNotice, providerFile).toBeUndefined();
    expect(result.channel, providerFile).toBeDefined();
    expect(result.command, providerFile).toContain(`zsh ~/.config/team/acme/tools/as-account.sh zsh ~/.config/team/acme/tools/${providerFile}`);
    expect(result.command, providerFile).toContain(`${FLAG} server:team-inbox`);
    expect(result.command, providerFile).toContain(`--mcp-config ${expectedMcpConfig}`);
    const previous = process.env.TEAM_HOOKS_HOME;
    process.env.TEAM_HOOKS_HOME = 'project';
    try {
      const folder = join(w.root, '.agents/hooks', SESSION);
      mkdirSync(folder, { recursive: true });
      const settings = join(folder, 'worker.json');
      writeFileSync(settings, '{"enabledMcpjsonServers":["team-inbox"],"hooks":{"Stop":[]}}');
      const approved = channelApprovalCommand(`${result.command} --settings ${settings}`, w.root, SESSION, seat.name, expectedMcpConfig);
      expect(approved.command).toContain(settings);
      approved.check();
    } finally {
      if (previous === undefined) delete process.env.TEAM_HOOKS_HOME;
      else process.env.TEAM_HOOKS_HOME = previous;
    }
    expect(result.command, providerFile).toContain(`--resume ${RESUME_ID}`);
    expect(result.command, providerFile).not.toContain(SENTINEL);
    expect(JSON.stringify(steps), providerFile).not.toContain(SENTINEL);
  }
});

test('unproven wrapper launch line is byte-identical to channel-off fallback (no --mcp-config or channel flag)', () => {
  const w = makeWorld({
    account: '#!/usr/bin/env zsh\nexec "$@"\n',
    provider: contractV1Script(
      [`export ANTHROPIC_AUTH_TOKEN="${SENTINEL}"`, 'rules="Standing rules"'],
      { finalLine: `exec claude --strict-mcp-config --mcp-config '{"mcpServers":{}}' --append-system-prompt "$rules" "\${args[@]}"` },
    ),
  });
  const seat = w.team.seats.find((s) => s.name === 'worker')!;
  const fallback = channelLaunchFallback(w.team, seat, w.root, w.home);
  expect(fallback).toContain('claude-deepseek.sh: final line:');
  expect(fallback).not.toContain(SENTINEL);

  const unprovenSteps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: w.team,
    seats: [planned(seat.name, seat.launch, w.lobby, RESUME_ID)],
    watchLabel: 'Watch',
    watchAlive: true,
  });
  const channelOffTeam = {
    ...w.team,
    seats: w.team.seats.map((s) => (s.name === 'worker' ? { ...s, channelOff: true as const } : s)),
  };
  const baselineSteps = upPlan({
    root: w.root,
    home: w.home,
    session: SESSION,
    sessionRunning: true,
    team: channelOffTeam,
    seats: [planned(seat.name, seat.launch, w.lobby, RESUME_ID)],
    watchLabel: 'Watch',
    watchAlive: true,
  });
  const unprovenLaunch = launchOf(unprovenSteps, seat.name);
  const baselineLaunch = launchOf(baselineSteps, seat.name);
  expect(unprovenLaunch.command).toBe(baselineLaunch.command);
  expect(unprovenLaunch.command).not.toContain('--mcp-config');
  expect(unprovenLaunch.command).not.toContain(FLAG);
});

test('contract-v1 refusals classify final line, loop, and every preamble forbidden construct without leaking secrets', () => {
  const basePreamble = [`export ANTHROPIC_AUTH_TOKEN="${SENTINEL}"`, 'rules="Standing rules"'];
  const cases: Array<{ name: string; expected: string; provider: string }> = [
    {
      name: 'hardcoded empty --mcp-config on final line',
      expected: 'claude-deepseek.sh: final line:',
      provider: contractV1Script(basePreamble, {
        finalLine: `exec claude --strict-mcp-config --mcp-config '{"mcpServers":{}}' --append-system-prompt "$rules" "\${args[@]}"`,
      }),
    },
    {
      name: 'missing --mcp-config case arm in loop',
      expected: 'claude-deepseek.sh: loop:',
      provider: contractV1Script(basePreamble, {
        loop: [
          `mcp_config='{"mcpServers":{}}'`,
          'args=()',
          'while (( $# > 0 )); do',
          '  case "$1" in',
          '    --append-system-prompt)',
          `      rules="\${rules:+$rules$'\\n'}$2"`,
          '      shift 2',
          '      ;;',
          '    *)',
          '      args+=("$1")',
          '      shift',
          '      ;;',
          '  esac',
          'done',
        ],
      }),
    },
    {
      name: 'post-loop mcp_config overwrite',
      expected: 'claude-deepseek.sh: loop:',
      provider: contractV1Script(basePreamble, {
        finalLine: `mcp_config='{"mcpServers":{}}'\nexec claude "\${own_flags[@]}" --strict-mcp-config --mcp-config "$mcp_config" --append-system-prompt "$rules" "\${args[@]}"`,
      }),
    },
    {
      name: 'preamble eval',
      expected: 'claude-deepseek.sh: preamble: forbidden eval',
      provider: contractV1Script([...basePreamble, 'eval "echo ok"']),
    },
    {
      name: 'preamble source',
      expected: 'claude-deepseek.sh: preamble: forbidden source',
      provider: contractV1Script([...basePreamble, 'source /tmp/other.sh']),
    },
    {
      name: 'preamble dot-source',
      expected: 'claude-deepseek.sh: preamble: forbidden dot-source',
      provider: contractV1Script([...basePreamble, '. /tmp/other.sh']),
    },
    {
      name: 'preamble alias',
      expected: 'claude-deepseek.sh: preamble: forbidden alias',
      provider: contractV1Script([...basePreamble, 'alias claude=other']),
    },
    {
      name: 'preamble function keyword',
      expected: 'claude-deepseek.sh: preamble: forbidden function',
      provider: contractV1Script([...basePreamble, 'function claude { command claude; }']),
    },
    {
      name: 'preamble name() function definition without function keyword',
      expected: 'claude-deepseek.sh: preamble: forbidden function definition',
      provider: contractV1Script([...basePreamble, 'claude() { command claude; }']),
    },
    {
      name: 'preamble trap',
      expected: 'claude-deepseek.sh: preamble: forbidden trap',
      provider: contractV1Script([...basePreamble, "trap 'echo hi' EXIT"]),
    },
    {
      name: 'preamble setopt',
      expected: 'claude-deepseek.sh: preamble: forbidden setopt',
      provider: contractV1Script([...basePreamble, 'setopt shwordsplit']),
    },
    {
      name: 'preamble unsetopt',
      expected: 'claude-deepseek.sh: preamble: forbidden unsetopt',
      provider: contractV1Script([...basePreamble, 'unsetopt nomatch']),
    },
    {
      name: 'preamble earlier exec',
      expected: 'claude-deepseek.sh: preamble: earlier exec',
      provider: contractV1Script([...basePreamble, 'if false; then exec claude; fi']),
    },
    {
      name: 'preamble args assignment',
      expected: 'claude-deepseek.sh: preamble: forbidden args assignment',
      provider: contractV1Script([...basePreamble, 'args=(--extra)']),
    },
    {
      name: 'preamble mcp_config assignment',
      expected: 'claude-deepseek.sh: preamble: forbidden mcp_config assignment',
      provider: contractV1Script([...basePreamble, "mcp_config='{}'"]),
    },
    {
      name: 'old non-expanding zsh rules-merge form in loop',
      expected: 'claude-deepseek.sh: loop:',
      provider: contractV1Script(basePreamble, {
        loop: [
          `mcp_config='{"mcpServers":{}}'`,
          'args=()',
          'while (( $# > 0 )); do',
          '  case "$1" in',
          `    --append-system-prompt) rules="\${rules:+$rules$'\\n'}$2"; shift 2 ;;`,
          `    --append-system-prompt=*) rules="\${rules:+$rules$'\\n'}\${1#*=}"; shift ;;`,
          '    --mcp-config) mcp_config="$2"; shift 2 ;;',
          '    --mcp-config=*) mcp_config="${1#*=}"; shift ;;',
          '    *) args+=("$1"); shift ;;',
          '  esac',
          'done',
        ],
      }),
    },
    {
      name: 'missing own_flags assignment in preamble',
      expected: 'claude-deepseek.sh: preamble: missing own_flags assignment',
      provider: contractV1Script(basePreamble, { ownFlags: null }),
    },
    {
      name: 'duplicate own_flags assignment in preamble',
      expected: 'claude-deepseek.sh: preamble: duplicate own_flags assignment',
      provider: contractV1Script([...basePreamble, 'own_flags=()']),
    },
    {
      name: 'own_flags with variable expansion',
      expected: 'claude-deepseek.sh: preamble: non-literal word in own_flags',
      provider: contractV1Script(basePreamble, { ownFlags: 'own_flags=(--settings "$EXTRA")' }),
    },
    {
      name: 'own_flags with command substitution',
      expected: 'claude-deepseek.sh: preamble: unquoted operator in own_flags',
      provider: contractV1Script(basePreamble, { ownFlags: 'own_flags=($(echo --settings))' }),
    },
    {
      name: 'own_flags forbids --mcp-config',
      expected: 'claude-deepseek.sh: preamble: own_flags forbids --mcp-config',
      provider: contractV1Script(basePreamble, { ownFlags: 'own_flags=(--mcp-config /tmp/x.json)' }),
    },
    {
      name: 'own_flags forbids --strict-mcp-config',
      expected: 'claude-deepseek.sh: preamble: own_flags forbids --strict-mcp-config',
      provider: contractV1Script(basePreamble, { ownFlags: 'own_flags=(--strict-mcp-config)' }),
    },
    {
      name: 'own_flags forbids --append-system-prompt',
      expected: 'claude-deepseek.sh: preamble: own_flags forbids --append-system-prompt',
      provider: contractV1Script(basePreamble, { ownFlags: 'own_flags=(--append-system-prompt=hi)' }),
    },
    {
      name: 'own_flags forbids --dangerously-load-development-channels',
      expected: 'claude-deepseek.sh: preamble: own_flags forbids --dangerously-load-development-channels',
      provider: contractV1Script(basePreamble, { ownFlags: `own_flags=(${FLAG} server:other)` }),
    },
    {
      name: 'own_flags forbids -- delimiter',
      expected: 'claude-deepseek.sh: preamble: own_flags forbids --',
      provider: contractV1Script(basePreamble, { ownFlags: 'own_flags=(--settings x --)' }),
    },
  ];

  for (const tc of cases) {
    const w = makeWorld({
      account: '#!/usr/bin/env zsh\nexec "$@"\n',
      provider: tc.provider,
    });
    const seat = w.team.seats.find((s) => s.name === 'worker')!;
    const fallback = channelLaunchFallback(w.team, seat, w.root, w.home);
    expect(fallback, tc.name).toContain('shipped Claude Code provider launcher');
    expect(fallback, tc.name).toContain(tc.expected);
    expect(fallback, tc.name).not.toContain(SENTINEL);
  }
});

test('outer pass-through wrapper allows setopt/unsetopt while still refusing eval/source/functions/trap/exec', () => {
  const validProvider = contractV1Script([
    'export ANTHROPIC_BASE_URL="https://example.invalid/anthropic"',
    `export ANTHROPIC_AUTH_TOKEN="${SENTINEL}"`,
    'rules="Standing provider rules"',
  ]);
  const wPass = makeWorld({
    account: [
      '#!/usr/bin/env zsh',
      'set -euo pipefail',
      'setopt extended_glob',
      'unsetopt nomatch',
      `export SYNTHETIC_ACCOUNT="${SENTINEL}"`,
      'exec "$@"',
      '',
    ].join('\n'),
    provider: validProvider,
  });
  const passSeat = wPass.team.seats.find((s) => s.name === 'worker')!;
  expect(channelLaunchFallback(wPass.team, passSeat, wPass.root, wPass.home)).toBeUndefined();

  const refusedCases: Array<{ name: string; line: string; expected: string }> = [
    { name: 'account eval', line: 'eval "true"', expected: 'as-account.sh: preamble: forbidden eval' },
    { name: 'account source', line: 'source /tmp/x.sh', expected: 'as-account.sh: preamble: forbidden source' },
    { name: 'account dot-source', line: '. /tmp/x.sh', expected: 'as-account.sh: preamble: forbidden dot-source' },
    { name: 'account alias', line: 'alias zsh=other', expected: 'as-account.sh: preamble: forbidden alias' },
    { name: 'account function', line: 'function zsh { :; }', expected: 'as-account.sh: preamble: forbidden function' },
    { name: 'account name() def', line: 'zsh() { :; }', expected: 'as-account.sh: preamble: forbidden function definition' },
    { name: 'account trap', line: "trap 'true' EXIT", expected: 'as-account.sh: preamble: forbidden trap' },
    { name: 'account earlier exec', line: 'if false; then exec zsh; fi', expected: 'as-account.sh: preamble: earlier exec' },
  ];
  for (const tc of refusedCases) {
    const wFail = makeWorld({
      account: `#!/usr/bin/env zsh\nsetopt extended_glob\n${tc.line}\nexec "$@"\n`,
      provider: validProvider,
    });
    const seat = wFail.team.seats.find((s) => s.name === 'worker')!;
    const fallback = channelLaunchFallback(wFail.team, seat, wFail.root, wFail.home);
    expect(fallback, tc.name).toContain(tc.expected);
    expect(fallback, tc.name).not.toContain(SENTINEL);
  }
});

function ownFlagsFallback(lines: string[]): string | undefined {
  const w = makeWorld({
    account: '#!/usr/bin/env zsh\nexec "$@"\n',
    provider: contractV1Script(['rules="Synthetic provider rules"'], { ownFlags: lines.join('\n') }),
  });
  const seat = w.team.seats.find(s => s.name === 'worker')!;
  return channelLaunchFallback(w.team, seat, w.root, w.home);
}

test('contract-v1 own_flags accepts one plain assignment followed by two literal appends', () => {
  expect(ownFlagsFallback([
    'own_flags=()',
    'own_flags+=(--model synthetic-model)',
    'own_flags+=(--effort low)',
  ])).toBeUndefined();
});

const PERMISSION_GUARD = '[[ " $* " == *" --permission-mode"* || " $* " == *" --dangerously-skip-permissions "* ]] || ';

test('a read-only permission guard may append literal own flags without rewriting channel arguments', () => {
  expect(ownFlagsFallback([
    `own_flags=(--settings '{"crossSessionInbound":"accept"}')`,
    `${PERMISSION_GUARD}own_flags+=(--dangerously-skip-permissions)`,
  ])).toBeUndefined();
});

test.each([
  `${PERMISSION_GUARD}own_flags=()`,
  `${PERMISSION_GUARD}own_flags+=(--mcp-config /synthetic/config)`,
  `${PERMISSION_GUARD}own_flags+=(--dangerously-load-development-channels server:other)`,
  `${PERMISSION_GUARD}own_flags+=("$SYNTHETIC_FLAGS")`,
  `${PERMISSION_GUARD}own_flags+=($(echo synthetic))`,
  `${PERMISSION_GUARD}own_flags+=(--dangerously-skip-permissions); shift`,
  `${PERMISSION_GUARD}args=(rewritten)`,
  '[[ "$(echo synthetic)" == x ]] || own_flags+=(--dangerously-skip-permissions)',
  '[[ " $* " == *" --permission-mode"* ]] || own_flags+=(--dangerously-skip-permissions)',
])('a guarded own_flags mutation still refuses unsafe or unmeasured text: %s', line => {
  expect(ownFlagsFallback(['own_flags=()', line])).toBeDefined();
});

test('provider proof is reread from text rather than cached across declarations', () => {
  const w = makeWorld({ account: '#!/bin/zsh\nexec "$@"\n', provider: contractV1Script([]) });
  const seat = w.team.seats.find(s => s.name === 'worker')!;
  expect(channelLaunchFallback(w.team, seat, w.root, w.home)).toBeUndefined();
  writeFileSync(w.providerPath, contractV1Script([], { ownFlags: 'own_flags=(--mcp-config /synthetic/other)' }));
  expect(channelLaunchFallback(w.team, seat, w.root, w.home)).toContain('own_flags forbids --mcp-config');
});

test('contract-v1 own_flags still refuses two plain assignments among appends', () => {
  expect(ownFlagsFallback([
    'own_flags=()',
    'own_flags+=(--model synthetic-model)',
    'own_flags=()',
    'own_flags+=(--effort low)',
  ])).toContain('preamble: duplicate own_flags assignment');
});

test.each([
  'own_flags+=(--mcp-config /synthetic/config.json)',
  'own_flags+=(--strict-mcp-config)',
  'own_flags+=(--append-system-prompt synthetic)',
  'own_flags+=(--dangerously-load-development-channels server:other)',
  'own_flags+=(--)',
  'own_flags+=("$SYNTHETIC_FLAGS")',
  'own_flags+=($(echo synthetic))',
  'own_flags+=(safe; echo synthetic)',
  'own_flags[1]+=(--model synthetic)',
  'export own_flags+=(--model synthetic)',
])('contract-v1 own_flags append retains refusal for %s', line => {
  expect(ownFlagsFallback(['own_flags=()', line])).toBeDefined();
});

test('contract-v1 own_flags appends cannot replace the required plain assignment', () => {
  expect(ownFlagsFallback(['own_flags+=(--model synthetic-model)', 'own_flags+=(--effort low)'])).toBeDefined();
});
