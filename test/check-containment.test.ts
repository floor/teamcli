import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runTeamCheck } from '../src/check/team.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { launchContainment } from '../src/launch/containment-preview.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { beginSession, SESSIONS_FILE, sessionsPath } from '../src/sessions/registry.ts';
import { emptySession, updateState } from '../src/state.ts';
import type { Live } from '../src/status/compare.ts';
import { discardFixtures } from './fixture-cleanup.ts';
import { fixtureBase, testIo } from './helpers.ts';

const TEMP: string[] = [];
const NOW = new Date('2026-11-30T12:00:00Z');
afterEach(() => {
  for (const path of TEMP.splice(0)) discardFixtures([path], { roots: [dirname(path)] });
});

test('permission flags use the profile defaults and only genuine CLI words', () => {
  const home = '/synthetic';
  const describe = (cli: string, recipe: string) => launchContainment({ cli, recipe, home });
  expect(describe('claude-code', 'claude')).toMatchObject({ execution_mode: 'bypass', mode_source: 'profile' });
  expect(describe('claude-code', 'claude --dangerously-skip-permissions')).toMatchObject({ execution_mode: 'bypass', mode_source: 'line' });
  expect(describe('claude-code', "claude -c --dangerously-skip-permissions --add-dir '/shared docs' /shared/lib")).toEqual({
    execution_mode: 'bypass', mode_source: 'line', declared_folders: ['/shared docs', '/shared/lib'],
  });
  expect(describe('claude-code', 'zsh -lc "exec claude --permission-mode dontAsk"')).toMatchObject({
    execution_mode: 'restricted', mode_source: 'line',
  });
  expect(describe('claude-code', "claude --permission-mode dontAsk --prompt '--dangerously-skip-permissions' -- --dangerously-skip-permissions"))
    .toMatchObject({ execution_mode: 'restricted', mode_source: 'line' });
  expect(describe('codex', 'codex -asometimes -sread-only').execution_mode).toBe('unknown');
  expect(describe('codex', 'codex -anever -sread-only --add-dir /readable')).toEqual({
    execution_mode: 'restricted', mode_source: 'line', declared_folders: ['/readable'],
  });
  expect(describe('grok', 'grok --always-approve').execution_mode).toBe('bypass');
  expect(describe('cursor', 'cursor-agent').execution_mode).toBe('bypass');
  expect(describe('antigravity', 'agy').execution_mode).toBe('bypass');
  expect(describe('gemini', 'gemini --include-directories=/docs,/extra').declared_folders).toEqual(['/docs', '/extra']);
  expect(describe('muse', 'muse').execution_mode).toBe('bypass');
  expect(describe('vibe', 'vibe').execution_mode).toBe('unknown');
});

test('check reads live seats, compares the launch baseline, and leaves the session registry alone', async () => {
  const base = fixtureBase('containment-check-');
  TEMP.push(base);
  const root = join(base, 'project');
  const home = join(base, 'home');
  const dir = join(root, '.agents');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const script = join(base, 'launcher');
  const opaque = join(base, 'opaque.sh');
  const original = '#!/bin/sh\nexec "$@"\n';
  writeFileSync(script, original, { mode: 0o700 });
  writeFileSync(opaque, '#!/bin/sh\nif test -n "$SIDE"; then exit 1; fi\nexec "$@"\n');
  const literal = join(base, 'literal.sh');
  writeFileSync(literal, '#!/bin/sh\nexec claude --permission-mode dontAsk\n');
  expect(launchContainment({ cli: 'claude-code', recipe: `sh ${literal}`, home })).toMatchObject({
    execution_mode: 'restricted', mode_source: 'script',
  });
  expect(launchContainment({ cli: 'claude-code', recipe: `sh ${script} claude`, home })).toMatchObject({
    execution_mode: 'bypass', mode_source: 'profile',
  });
  const recipe = (name: string, role: string, launch: string) => `  - name: ${name}
    role: ${role}
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: ${JSON.stringify(launch)}
`;
  const scriptLaunch = `sh ${script} claude --dangerously-skip-permissions`;
  const file = 'format: 1\nproject: acme\ncoordinator: lead\noperator: lead\nsession: acme\nworkspace:\n  mode: shared\nseats:\n'
    + recipe('lead', 'coordinator', 'claude')
    + recipe('scripted', 'implementer', scriptLaunch)
    + recipe('opaque', 'implementer', `sh ${opaque} claude --permission-mode dontAsk`)
    + recipe('absent', 'implementer', 'claude');
  writeFileSync(join(dir, 'team.yaml'), file);
  const loaded = validateTeamFile(file, { root, home });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const team = loaded.team;
  const live: Live = { running: true, screens: {}, workspaces: [], agents: [] };
  updateState(dir, (value) => {
    const state = value.sessions.acme ??= emptySession();
    for (const [at, seat] of team.seats.slice(0, 3).entries()) {
      const workspace = `w${at + 1}`;
      const pane = `${workspace}:p1`;
      state.seats[seat.name] = { stage: 'ready', pane, workspace, start_cwd: root };
      live.agents.push({ name: seat.name, agent: 'claude', pane, workspace, status: 'working', cwd: root });
      live.workspaces.push({ id: workspace, label: seat.name });
    }
  });
  const scripted = team.seats.find((seat) => seat.name === 'scripted')!;
  const host: Host = {
    home, startServer: () => true, sessionUp: () => true, createWorkspace: () => null,
    paneRun: () => true, typeLine: () => false, renameAgent: () => true, closeWorkspace: () => true,
    stopSession: () => true, kill: () => true, agentPanes: () => [], classify: () => 'idle',
    sleep: async () => {}, now: () => NOW.getTime(), allow: () => null, record: () => {},
    running: () => {}, drop: () => {}, say: () => {}, log: () => {},
    sessionStarted: (_seat, started) => {
      const wrote = beginSession({ home, root, team, session: 'acme', seat: scripted, pane: started.pane,
        containment: started.containment, now: NOW });
      if ('note' in wrote) throw new Error(wrote.note);
    },
  };
  const sources = { home, live: () => live, branch: () => 'main', now: () => NOW, standing: () => ({ kind: 'none' as const }) };
  const json = () => {
    const io = testIo(root, { kind: 'owner' });
    runTeamCheck({ json: true }, io, sources);
    return JSON.parse(io.out).containment as { seat: string }[];
  };
  expect(json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ seat: 'lead', start_cwd: root, execution_mode: 'bypass', mode_source: 'profile', declared_folders: [] }),
    expect.objectContaining({ seat: 'scripted', basis: 'preview', mode_source: 'line',
      launch_script: expect.objectContaining({ path: script, state: 'no_baseline', baseline_sha256: null }) }),
    expect.objectContaining({ seat: 'opaque', execution_mode: 'unknown', mode_source: 'unknown' }),
  ]));
  expect(json().some((row) => row.seat === 'absent')).toBe(false);
  await executePlan([{ kind: 'run', argv: [], do: {
    do: 'launch', seat: 'scripted', label: 'scripted', pane: 'w2:p1', cwd: root, cli: 'claude-code', command: scriptLaunch,
  } }], 'acme', host);
  const registry = join(sessionsPath(team, root, home), SESSIONS_FILE);
  const checksum = (value: string) => createHash('sha256').update(value).digest('hex');
  expect(json()).toContainEqual(expect.objectContaining({ seat: 'scripted', basis: 'launch_record', launch_script: {
    path: script, sha256: checksum(original), baseline_sha256: checksum(original), state: 'unchanged',
  } }));
  const next = '#!/bin/sh\nexec claude --permission-mode dontAsk\n';
  const before = readFileSync(registry, 'utf8');
  writeFileSync(script, next);
  expect(json()).toContainEqual(expect.objectContaining({ seat: 'scripted', execution_mode: 'bypass', launch_script: {
    path: script, sha256: checksum(next), baseline_sha256: checksum(original), state: 'changed',
  } }));
  const io = testIo(root, { kind: 'owner' });
  runTeamCheck({}, io, sources);
  expect(io.out).toContain('folders none declared');
  expect(io.out).toContain('no baseline');
  expect(io.out).toContain(`SHA-256 ${checksum(next)}, changed`);
  unlinkSync(script);
  expect(json()).toContainEqual(expect.objectContaining({ seat: 'scripted', launch_script: {
    path: script, sha256: null, baseline_sha256: checksum(original), state: 'missing',
  } }));
  expect(readFileSync(registry, 'utf8')).toBe(before);
});
