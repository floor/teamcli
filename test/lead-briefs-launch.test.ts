import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leadBriefsDirForLaunch } from '../src/file/briefs.ts';
import type { TeamFile } from '../src/file/types.ts';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { applyConfinementToLaunch } from '../src/launch/confinement.ts';

const created: string[] = [];
const prevHooksHome = process.env.TEAM_HOOKS_HOME;

afterEach(() => {
  if (prevHooksHome === undefined) delete process.env.TEAM_HOOKS_HOME;
  else process.env.TEAM_HOOKS_HOME = prevHooksHome;
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeScene() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-briefs-launch-')));
  created.push(base);
  const home = join(base, 'home');
  const hooksHome = join(base, 'hooks-home');
  process.env.TEAM_HOOKS_HOME = hooksHome;
  const entityRoot = join(base, 'entity');
  const worktrees = join(entityRoot, 'worktrees');
  const root = join(entityRoot, 'proj');
  const dir = join(root, '.agents');
  const briefsDir = join(worktrees, 'proj', 'briefs');
  const outsideDir = join(base, 'outside');

  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  mkdirSync(hooksHome, { recursive: true, mode: 0o700 });
  chmodSync(hooksHome, 0o700);
  mkdirSync(dir, { recursive: true });
  mkdirSync(briefsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(
    join(home, '.config', 'team', 'entities.yaml'),
    `acme:\n  root: ${entityRoot}\n  worktrees: ${worktrees}\n`,
  );

  const team = {
    project: 'proj',
    entity: 'acme',
    orchestrator: 'lead',
    briefs: briefsDir,
    seats: [
      { name: 'lead', role: 'coordinator', cli: 'claude-code', cwd: '.' },
      { name: 'builder-1', role: 'builder', cli: 'claude-code', cwd: '.' },
    ],
  } as unknown as TeamFile;

  return { base, home, hooksHome, worktrees, root, dir, briefsDir, outsideDir, team };
}

describe('launch-time lead briefs write root', () => {
  test('leadBriefsDirForLaunch admits lead only, skips missing with note, and refuses post-config symlink escape', () => {
    const s = makeScene();

    expect(leadBriefsDirForLaunch(s.team, s.home, s.root, 'lead')).toEqual({
      kind: 'ok',
      path: s.briefsDir,
    });
    expect(leadBriefsDirForLaunch(s.team, s.home, s.root, 'builder-1')).toEqual({
      kind: 'none',
    });

    const undeclared = { ...s.team, briefs: undefined };
    expect(leadBriefsDirForLaunch(undeclared, s.home, s.root, 'lead')).toEqual({
      kind: 'none',
    });

    const missingPath = join(s.worktrees, 'proj', 'not-created-yet');
    const missingTeam = { ...s.team, briefs: missingPath };
    const missingRes = leadBriefsDirForLaunch(missingTeam, s.home, s.root, 'lead');
    expect(missingRes.kind).toBe('missing');
    if (missingRes.kind === 'missing') expect(missingRes.note).toContain('does not exist');

    // Symlink swapped in after config validation -> refused at launch.
    const swappedLink = join(s.worktrees, 'proj', 'swapped-briefs');
    symlinkSync(s.outsideDir, swappedLink);
    const swappedTeam = { ...s.team, briefs: swappedLink };
    expect(leadBriefsDirForLaunch(swappedTeam, s.home, s.root, 'lead').kind).toBe('refused');
  });

  test('confinement.ts adds extraWritableRoots across claude-code, codex, grok, agy, cursor, vibe', () => {
    const s = makeScene();

    const claude = applyConfinementToLaunch({
      cli: 'claude-code',
      command: 'claude --model claude-opus-5-5',
      cwd: s.root,
      root: s.root,
      session: 'proj',
      seat: 'lead',
      writeFiles: true,
      gitCommonDir: null,
      extraWritableRoots: [s.briefsDir],
    });
    expect(claude.writableRoots).toContain(s.briefsDir);
    expect(claude.command).toContain(`--add-dir ${s.briefsDir}`);
    const claudeSettings = JSON.parse(readFileSync(claude.settingsPath!, 'utf8')) as {
      permissions: { allow: string[]; additionalDirectories?: string[] };
    };
    expect(claudeSettings.permissions.additionalDirectories).toEqual([s.briefsDir]);
    expect(claudeSettings.permissions.allow).toContain(`Read(${s.briefsDir}/**)`);
    expect(claudeSettings.permissions.allow).toContain(`Edit(${s.briefsDir}/**)`);
    expect(claudeSettings.permissions.allow).toContain(`Write(${s.briefsDir}/**)`);

    const codex = applyConfinementToLaunch({
      cli: 'codex',
      command: 'codex -m gpt-6',
      cwd: s.root,
      root: s.root,
      session: 'proj',
      seat: 'lead',
      gitCommonDir: null,
      extraWritableRoots: [s.briefsDir],
    });
    expect(codex.writableRoots).toContain(s.briefsDir);
    expect(codex.command).toContain(`--add-dir ${s.briefsDir}`);
    expect(codex.command).toContain(s.briefsDir);

    const grok = applyConfinementToLaunch({
      cli: 'grok',
      command: 'grok',
      cwd: s.root,
      root: s.root,
      session: 'proj',
      seat: 'lead',
      writeFiles: true,
      gitCommonDir: null,
      extraWritableRoots: [s.briefsDir],
    });
    expect(grok.command).toContain(`--add-dir ${s.briefsDir}`);
    expect(readFileSync(grok.sandboxProfile!, 'utf8')).toContain(JSON.stringify(s.briefsDir));

    for (const cli of ['agy', 'cursor', 'vibe'] as const) {
      const res = applyConfinementToLaunch({
        cli,
        command: cli,
        cwd: s.root,
        root: s.root,
        session: 'proj',
        seat: 'lead',
        gitCommonDir: null,
        extraWritableRoots: [s.briefsDir],
      });
      expect(res.writableRoots).toContain(s.briefsDir);
      expect(res.command).toContain(`--add-dir ${s.briefsDir}`);
    }
  });

  test('cli-hook.ts adds additionalDirectories and scoped Read/Edit/Write allows for Claude lead in default or dontAsk mode, not builder', () => {
    const s = makeScene();
    const landed = installCliHooks(
      s.dir,
      'proj',
      [
        {
          name: 'lead',
          cli: 'claude-code',
          launcher: 'claude-code',
          role: 'coordinator',
          permissionMode: 'default',
          launch: 'claude --model claude-opus-5-5',
          briefsDir: s.briefsDir,
        },
        {
          name: 'lead-dontask',
          cli: 'claude-code',
          launcher: 'claude-code',
          role: 'coordinator',
          launch: 'claude --permission-mode dontAsk --model claude-opus-5-5',
          briefsDir: s.briefsDir,
        },
        {
          name: 'builder-1',
          cli: 'claude-code',
          launcher: 'claude-code',
          role: 'builder',
          permissionMode: 'default',
          launch: 'claude --model claude-opus-5-5',
        },
      ],
      { project: 'proj', root: s.root, home: s.home, entity: 'acme' },
      s.root,
      null,
    );

    for (const seat of ['lead', 'lead-dontask'] as const) {
      const parsed = JSON.parse(readFileSync(landed[seat]!, 'utf8')) as {
        permissions?: { allow?: string[]; additionalDirectories?: string[] };
      };
      expect(parsed.permissions?.additionalDirectories).toContain(s.briefsDir);
      expect(parsed.permissions?.additionalDirectories).toHaveLength(2);
      expect(parsed.permissions?.allow).toContain(`Read(${s.briefsDir}/**)`);
      expect(parsed.permissions?.allow).toContain(`Edit(${s.briefsDir}/**)`);
      expect(parsed.permissions?.allow).toContain(`Write(${s.briefsDir}/**)`);
    }

    const builderParsed = JSON.parse(readFileSync(landed['builder-1']!, 'utf8')) as {
      permissions?: { allow?: string[]; additionalDirectories?: string[] };
    };
    expect(builderParsed.permissions?.additionalDirectories).toHaveLength(1);
    expect(builderParsed.permissions?.additionalDirectories).not.toContain(s.briefsDir);
    expect(builderParsed.permissions?.allow ?? []).not.toContain(`Edit(${s.briefsDir}/**)`);
  });
});
