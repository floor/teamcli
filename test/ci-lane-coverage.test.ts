// CI lane selector pick coverage (#776): synthetic git repo + fake selector script only.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ciLaneMergeGate } from '../src/ci/lane-runtime.ts';
import { parseLaneRules, parseSelectorPicks } from '../src/ci/lane.ts';
import { newLaneState } from '../src/ci/lane.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import { gitEnv } from './helpers.ts';

const REPO = 'floor/material';
const AT = Date.parse('2026-12-10T16:00:00Z');
const MARKER = '<!-- material-gate-log v1 -->';

function baseRules(selector?: unknown): string {
  return JSON.stringify({
    version: 2,
    repository: REPO,
    bases: ['next', 'main'],
    corePaths: ['src/core/**'],
    lanes: { fast: { reviewers: 1, firstVerdictMinutes: 5 }, core: { reviewers: 2, firstVerdictMinutes: 20 } },
    labs: { a: { models: ['GPT'] }, b: { models: ['Claude'] }, c: { models: ['Gemini'] } },
    reviewers: [
      { address: 'review-b@material', lab: 'b' },
      { address: 'review-c@material', lab: 'c' },
    ],
    escalation: { lead: 'orchestrator@material' },
    gateLog: {
      marker: MARKER,
      header: '^Gate log v1$',
      head: '^Head: ([0-9a-f]{40})$',
      next: '^Next: ([0-9a-f]{40})$',
      lane: '^Lane: (fast|core)$',
      row: String.raw`^\| (static|tests|build|package|browser|extra) \| \`?([^|\`]+?)\`? \| (pass|fail|n/a(?:: [^|]+)?) \| (\d+) \|$`.replaceAll('\\`', '`'),
      engines: '^Engines: ((?:chromium|firefox|webkit)(?: (?:chromium|firefox|webkit))*)$',
      size: '^Size: (.+)$',
      result: '^Result: (pass|fail)$',
      total: String.raw`^Total: (\d+) s$`,
      signature: String.raw`^\*\*Agent:\*\* (.+?) · (.+)$`,
    },
    ...(selector === undefined ? {} : { selector }),
  });
}

function makeGateLog(head: string, next: string, lane: 'fast' | 'core', rows: string[]): string {
  return [
    MARKER,
    'Gate log v1',
    `Head: ${head}`,
    `Next: ${next}`,
    `Lane: ${lane}`,
    '',
    '| Gate | Command | Result | Seconds |',
    '| --- | --- | --- | ---: |',
    ...rows,
    '',
    'Engines: chromium firefox webkit',
    'Size: 1,036,670 B packed',
    'Result: pass',
    'Total: 41 s',
    '',
    '**Agent:** GPT Sol · builder',
  ].join('\n');
}

function setupSyntheticProject(opts: {
  selector?: unknown;
  scriptBody?: string;
  changedFile?: string;
  lane?: 'fast' | 'core';
  rows: string[];
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-lane-cov-')));
  const home = join(root, 'home');
  const configDir = machineConfigDir(home);
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(join(root, 'src', 'components'), { recursive: true });
  mkdirSync(join(root, 'src', 'core'), { recursive: true });
  writeFileSync(join(root, '.agents', 'team.yaml'), readFileSync(new URL('./fixtures/example.yaml', import.meta.url)));

  const env = gitEnv();
  execFileSync('git', ['init', '-q', '-b', 'next', root], { env });
  writeFileSync(join(root, 'README.md'), 'base\n');
  execFileSync('git', ['-C', root, 'add', 'README.md'], { env });
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'base'], { env });
  const nextSha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', env }).trim();

  const changedFile = opts.changedFile ?? 'src/components/button.ts';
  writeFileSync(join(root, changedFile), 'export const x = 1;\n');
  execFileSync('git', ['-C', root, 'add', changedFile], { env });
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'change'], { env });
  const headSha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', env }).trim();

  const scriptPath = join(root, 'fake-selector.ts');
  if (opts.scriptBody !== undefined) {
    writeFileSync(scriptPath, opts.scriptBody);
  }
  const rulesPath = join(root, 'fast-lane-rules.json');
  writeFileSync(rulesPath, baseRules(opts.selector));
  writeFileSync(join(configDir, 'ci-lane.json'), JSON.stringify({ root, rules: rulesPath }));

  const status = { head: nextSha, id: 100, at: AT - 10_000, url: 'https://github.com/floor/material/actions/runs/100' };
  const key = createHash('sha256').update(JSON.stringify([root, REPO])).digest('hex');
  writeFileSync(join(configDir, `ci-lane-${key}.json`), JSON.stringify({ ...newLaneState(AT), next: { kind: 'green', status } }));

  const lane = opts.lane ?? 'fast';
  const gateBody = makeGateLog(headSha, nextSha, lane, opts.rows);
  const approvals = [
    { authorAssociation: 'MEMBER', body: `Approve at \`${headSha}\`\n\n**Agent:** Claude · reviewer` },
    ...(lane === 'core' ? [{ authorAssociation: 'MEMBER', body: `Approve at \`${headSha}\`\n\n**Agent:** Gemini · reviewer` }] : []),
  ];

  const input = {
    home,
    cwd: root,
    via: 'team-gh' as const,
    now: () => AT,
    pr: 42,
    head: headSha,
    github: (_via: unknown, _cwd: string, args: readonly string[]) => {
      if (args[1]?.includes('/status?')) {
        return {
          code: 0, stderr: '',
          stdout: JSON.stringify({
            sha: nextSha,
            statuses: [{ context: 'nightly', state: 'success', id: 100, created_at: new Date(AT - 10_000).toISOString(), target_url: status.url }],
          }),
        };
      }
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          headRefOid: headSha,
          baseRefName: 'next',
          state: 'OPEN',
          isDraft: false,
          body: 'PR body\nAgent: GPT Sol · builder',
          changedFiles: 1,
          files: [{ path: changedFile }],
          commits: [{ messageBody: 'Agent: GPT Sol · builder' }],
          comments: [...approvals, { authorAssociation: 'MEMBER', body: gateBody }],
        }),
      };
    },
  };

  return { root, scriptPath, nextSha, headSha, input, cleanup: () => rmSync(root, { force: true, recursive: true }) };
}

test('parseLaneRules validates selector config and explicit opt-out', () => {
  expect(parseLaneRules(baseRules({ disabled: true }))?.selector).toEqual({ disabled: true });
  expect(parseLaneRules(baseRules({
    command: ['bun', 'scripts/select.ts'],
    env: { CI_FAST_TIER: '1', CI_BASE_REF: 'main' },
    laneEnv: { core: { CI_LABELS: 'full-ci' } },
    changedFilesEnv: 'CI_CHANGED_FILES',
    changedFilesMode: 'file',
    timeoutMs: 15_000,
  }))?.selector).toEqual({
    command: ['bun', 'scripts/select.ts'],
    env: { CI_FAST_TIER: '1', CI_BASE_REF: 'main' },
    laneEnv: { core: { CI_LABELS: 'full-ci' } },
    changedFilesEnv: 'CI_CHANGED_FILES',
    changedFilesMode: 'file',
    timeoutMs: 15_000,
  });
  expect(parseLaneRules(baseRules({ command: ['bun'], changedFilesMode: 'names' }))?.selector).toEqual({
    command: ['bun'],
    changedFilesMode: 'names',
  });
  expect(parseLaneRules(baseRules({ command: ['bun'], commandTemplate: 'bun run {pick}' }))?.selector).toEqual({
    command: ['bun'],
    commandTemplate: 'bun run {pick}',
  });
  expect(parseLaneRules(baseRules({ command: ['bun'], commandTemplate: 'bun run fixed' }))).toBeNull();
  expect(parseLaneRules(baseRules({ command: ['bun'], changedFilesMode: 'invalid' }))).toBeNull();
  expect(parseLaneRules(baseRules({ command: [] }))).toBeNull();
  expect(parseLaneRules(baseRules({ command: ['bun'], timeoutMs: 0 }))).toBeNull();
  expect(parseLaneRules(baseRules({ command: ['bun'], env: { A: 1 } }))).toBeNull();
});

test('parseSelectorPicks parses JSON arrays, objects, and line lists, and fails closed on empty/prose', () => {
  expect(parseSelectorPicks('["ts:check","button-profile:check"]')).toEqual(['ts:check', 'button-profile:check']);
  expect(parseSelectorPicks('{"picks":["ts:check","preupgrade:check"]}')).toEqual(['ts:check', 'preupgrade:check']);
  expect(parseSelectorPicks('ts:check\nbutton-profile:check\n')).toEqual(['ts:check', 'button-profile:check']);
  expect(parseSelectorPicks('')).toBeNull();
  expect(parseSelectorPicks('[]')).toBeNull();
  expect(parseSelectorPicks('not json {')).toBeNull();
  expect(parseSelectorPicks('Error: something went wrong\n  at foo.ts:1')).toBeNull();
});

test('refuses when gate log misses a selector pick or marks it n/a; allows exact coverage plus extra rows', async () => {
  const script = `
    import { readFileSync } from 'node:fs';
    const filePath = process.env.CI_CHANGED_FILES ?? '';
    const files = readFileSync(filePath, 'utf8').trim().split('\\n').filter(Boolean);
    if (!files.includes('src/components/button.ts')) process.exit(2);
    console.log(JSON.stringify(['ts:check', 'button-profile:check', 'preupgrade:check']));
  `;
  const missing = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'], env: { CI_FAST_TIER: '1' } },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    const verdict = await ciLaneMergeGate(missing.input);
    expect(verdict).toContain('button-profile:check');
    expect(verdict).toContain('preupgrade:check');
  } finally { missing.cleanup(); }

  const naRow = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'], env: { CI_FAST_TIER: '1' } },
    rows: [
      '| static | bun run ts:check | pass | 10 |',
      '| static | bun run button-profile:check | n/a: skipped | 0 |',
      '| static | bun run preupgrade:check | pass | 5 |',
    ],
  });
  try {
    expect(await ciLaneMergeGate(naRow.input)).toContain('button-profile:check');
  } finally { naRow.cleanup(); }

  const fullWithExtra = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'], env: { CI_FAST_TIER: '1' } },
    rows: [
      '| static | bun run ts:check | pass | 10 |',
      '| static | bun run button-profile:check | pass | 12 |',
      '| static | bun run preupgrade:check | pass | 5 |',
      '| extra | bun run lint | pass | 3 |',
    ],
  });
  try {
    expect(await ciLaneMergeGate(fullWithExtra.input)).toBeNull();
  } finally { fullWithExtra.cleanup(); }
});

test('passes laneEnv.core on core lane and uses token boundaries when matching commands', async () => {
  const script = `
    const picks = ['check'];
    if (process.env.CI_LABELS === 'full-ci') picks.push('core:suite');
    console.log(picks.join('\\n'));
  `;
  const substringMismatch = setupSyntheticProject({
    scriptBody: script,
    changedFile: 'src/core/kernel.ts',
    lane: 'core',
    selector: {
      command: [process.execPath, 'fake-selector.ts'],
      env: { CI_FAST_TIER: '1', CI_BASE_REF: 'main' },
      laneEnv: { core: { CI_LABELS: 'full-ci' } },
    },
    rows: [
      '| static | bun run button-profile:check | pass | 10 |',
      '| tests | bun run core:suite | pass | 20 |',
    ],
  });
  try {
    expect(await ciLaneMergeGate(substringMismatch.input)).toContain('check');
  } finally { substringMismatch.cleanup(); }

  const exactCore = setupSyntheticProject({
    scriptBody: script,
    changedFile: 'src/core/kernel.ts',
    lane: 'core',
    selector: {
      command: [process.execPath, 'fake-selector.ts'],
      env: { CI_FAST_TIER: '1', CI_BASE_REF: 'main' },
      laneEnv: { core: { CI_LABELS: 'full-ci' } },
    },
    rows: [
      '| static | bun run check | pass | 10 |',
      '| tests | bun run core:suite | pass | 20 |',
    ],
  });
  try {
    expect(await ciLaneMergeGate(exactCore.input)).toBeNull();
  } finally { exactCore.cleanup(); }
});

test('fails closed on selector failure, selector timeout, unparseable output, and missing selector config', async () => {
  const failing = setupSyntheticProject({
    scriptBody: 'console.error("boom"); process.exit(1);',
    selector: { command: [process.execPath, 'fake-selector.ts'] },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(failing.input)).toContain('selector');
  } finally { failing.cleanup(); }

  const timedOut = setupSyntheticProject({
    scriptBody: 'await new Promise((r) => setTimeout(r, 5000)); console.log("ts:check");',
    selector: { command: [process.execPath, 'fake-selector.ts'], timeoutMs: 150 },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(timedOut.input)).toContain('timed out');
  } finally { timedOut.cleanup(); }

  const unparseable = setupSyntheticProject({
    scriptBody: 'console.log("   ");',
    selector: { command: [process.execPath, 'fake-selector.ts'] },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(unparseable.input)).toContain('parseable');
  } finally { unparseable.cleanup(); }

  const noSelector = setupSyntheticProject({
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(noSelector.input)).toContain('no pick selector');
  } finally { noSelector.cleanup(); }

  const optedOut = setupSyntheticProject({
    selector: { disabled: true },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(optedOut.input)).toBeNull();
  } finally { optedOut.cleanup(); }
});

test('supports changedFilesMode file (default, removes temp file after) and names (inline)', async () => {
  const fileMode = setupSyntheticProject({
    scriptBody: `
      import { readFileSync, writeFileSync } from 'node:fs';
      const p = process.env.CI_CHANGED_FILES ?? '';
      writeFileSync('observed-path.txt', p);
      const files = readFileSync(p, 'utf8').trim().split('\\n').filter(Boolean);
      if (!files.includes('src/components/button.ts')) process.exit(2);
      console.log('ts:check');
    `,
    selector: { command: [process.execPath, 'fake-selector.ts'], changedFilesMode: 'file' },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(fileMode.input)).toBeNull();
    const observedPath = readFileSync(join(fileMode.root, 'observed-path.txt'), 'utf8');
    expect(observedPath).toContain('changed-files.txt');
    expect(existsSync(observedPath)).toBe(false);
  } finally { fileMode.cleanup(); }

  const namesMode = setupSyntheticProject({
    scriptBody: `
      const files = (process.env.CI_CHANGED_FILES ?? '').trim().split('\\n').filter(Boolean);
      if (!files.includes('src/components/button.ts')) process.exit(2);
      console.log('ts:check');
    `,
    selector: { command: [process.execPath, 'fake-selector.ts'], changedFilesMode: 'names' },
    rows: ['| static | bun run ts:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(namesMode.input)).toBeNull();
  } finally { namesMode.cleanup(); }
});

test('refuses negating flags, argument-value mentions, and empty diffs; enforces exact commandTemplate / commands', async () => {
  const script = `console.log(JSON.stringify(['button-profile:check']));`;

  // Attack 1: --exclude button-profile:check must NOT cover button-profile:check
  const excludeAttack = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'] },
    rows: ['| static | bun run checks --exclude button-profile:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(excludeAttack.input)).toContain('button-profile:check');
  } finally { excludeAttack.cleanup(); }

  // Attack 2: pick named only as an argument value must NOT cover it
  const argAttack = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'] },
    rows: ['| static | bun run other --target button-profile:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(argAttack.input)).toContain('button-profile:check');
  } finally { argAttack.cleanup(); }

  // Exact commandTemplate: normalized equality required
  const templateMismatch = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'], commandTemplate: 'bun run {pick}' },
    rows: ['| static | npm run button-profile:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(templateMismatch.input)).toContain('bun run button-profile:check');
  } finally { templateMismatch.cleanup(); }

  const templateMatch = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'], commandTemplate: 'bun run {pick}' },
    rows: ['| static | bun   run   button-profile:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(templateMatch.input)).toBeNull();
  } finally { templateMatch.cleanup(); }

  // Exact commands JSON from selector
  const exactCommands = setupSyntheticProject({
    scriptBody: `console.log(JSON.stringify({ commands: ['bun run button-profile:check'] }));`,
    selector: { command: [process.execPath, 'fake-selector.ts'] },
    rows: ['| static | bun run button-profile:check | pass | 10 |'],
  });
  try {
    expect(await ciLaneMergeGate(exactCommands.input)).toBeNull();
  } finally { exactCommands.cleanup(); }

  // Empty diff (Next === Head) must fail closed
  const emptyDiff = setupSyntheticProject({
    scriptBody: script,
    selector: { command: [process.execPath, 'fake-selector.ts'] },
    rows: ['| static | bun run button-profile:check | pass | 10 |'],
  });
  try {
    const sameShaInput = {
      ...emptyDiff.input,
      head: emptyDiff.nextSha,
      github: (via: unknown, cwd: string, args: readonly string[]) => {
        const res = emptyDiff.input.github(via, cwd, args);
        return { ...res, stdout: res.stdout.replaceAll(emptyDiff.headSha, emptyDiff.nextSha) };
      },
    };
    expect(await ciLaneMergeGate(sameShaInput)).toContain('empty');
  } finally { emptyDiff.cleanup(); }
});
