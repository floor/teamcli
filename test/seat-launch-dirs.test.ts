import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existingLaunchDirectories, claudeDirectorySettings, vaultLaunchDirectories, codexDirectoryCommand, operatorLaunchDirectories } from '../src/launch/allowed-dirs.ts';
import { git } from '../src/worktree/git.ts';
import { grantCliHookDirectories } from '../src/launch/cli-hook.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import type { TeamFile } from '../src/file/types.ts';
import { prepareSeatTemp, seatTempOf } from '../src/launch/seat-temp.ts';
import { codexEndpointConfig, upPlan } from '../src/launch/plan.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { grokSandboxOf } from '../src/launch/grok-sandbox.ts';

function host(over: Partial<Host>): Host {
  return {
    startServer: () => true, sessionUp: () => true, createWorkspace: (_s, _c, label) => ({ pane: 'p1', workspace: `w-${label}` }),
    paneRun: () => true, typeLine: () => false, renameAgent: () => true, closeWorkspace: () => true, stopSession: () => true,
    kill: () => true, agentPanes: () => ['p1'], classify: () => 'idle', sleep: async () => {}, now: () => 0, allow: () => null,
    record: () => {}, running: () => {}, drop: () => {}, say: () => {}, log: () => {}, ...over,
  };
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'launch-dirs-'))); roots.push(base);
  const home = join(base, 'home'), root = join(base, 'repo'), vault = join(base, 'vault');
  for (const path of [home, root, vault]) mkdirSync(path);
  return { base, home, root, vault };
}

test('an existing resolved vault is granted read access without a write root', () => {
  const w = world(); const found = existingLaunchDirectories(w.home, { readOnly: [w.vault], readWrite: [] });
  expect(found).toEqual({ ok: true, directories: { readOnly: [w.vault], readWrite: [] } });
});

test('missing targets add nothing and duplicate physical folders appear once', () => {
  const w = world(); const alias = join(w.base, 'vault-alias'); symlinkSync(w.vault, alias);
  expect(existingLaunchDirectories(w.home, { readOnly: [w.vault, alias, join(w.base, 'absent')], readWrite: [] }))
    .toEqual({ ok: true, directories: { readOnly: [w.vault], readWrite: [] } });
});

test('credential folders and aliases to them are never granted, even as a vault', () => {
  const w = world(); const credentials = join(w.home, '.ssh'); mkdirSync(credentials);
  const alias = join(w.base, 'looks-like-vault'); symlinkSync(credentials, alias);
  for (const path of [credentials, alias, w.home]) {
    const found = existingLaunchDirectories(w.home, { readOnly: [path], readWrite: [] });
    expect(found.ok).toBe(false);
  }
});

test('Claude settings allow vault reads and deny edits while preserving hooks and existing restrictions', () => {
  const w = world();
  const before = { hooks: { Stop: [{ matcher: '', hooks: [] }] }, permissions: { defaultMode: 'dontAsk', allow: ['Bash(team *)'], deny: ['Edit(/private/**)'] } };
  const next = claudeDirectorySettings(before, { readOnly: [w.vault], readWrite: [] });
  expect(next.hooks).toEqual(before.hooks);
  expect(next.permissions).toMatchObject({ defaultMode: 'dontAsk', allow: ['Bash(team *)', `Read(/${w.vault}/**)`], deny: ['Edit(/private/**)', `Edit(/${w.vault}/**)`] });
  expect(JSON.stringify(next)).not.toContain(`Write(${w.vault}`);
  expect(JSON.stringify(before)).not.toContain(w.vault);
});

test('the launch reads the resolved vault-root from its policy chain', () => {
  const w = world(); const vault = join(w.home, 'vault'); mkdirSync(vault);
  expect(writePolicySet(w.home, { level: 'entity', target: 'acme', name: 'vault-root', value: '~/vault' }).ok).toBe(true);
  const team = { entity: 'acme', project: 'demo', seats: [], workspace: { mode: 'shared' } } as unknown as TeamFile;
  expect(vaultLaunchDirectories(w.home, w.root, team)).toEqual({ readOnly: [vault], readWrite: [] });
  const projectVault = join(w.home, 'project-vault'); mkdirSync(projectVault);
  expect(writePolicySet(w.home, { level: 'project', target: 'demo', name: 'vault-root', value: '~/project-vault' }).ok).toBe(true);
  expect(vaultLaunchDirectories(w.home, w.root, { ...team, inProject: 'demo' })).toEqual({ readOnly: [projectVault], readWrite: [] });
});

test('only a private, unlinked generated Claude settings file can be extended', () => {
  const w = world(); const settings = join(w.base, 'settings.json');
  const before = '{"hooks":{"Stop":[]},"permissions":{"defaultMode":"dontAsk"}}\n';
  writeFileSync(settings, before, { mode: 0o600 });
  expect(grantCliHookDirectories(settings, { readOnly: [w.vault], readWrite: [] }, { root: w.root, session: 'synthetic', seat: 'worker' })).toBe(true);
  const after = JSON.parse(readFileSync(settings, 'utf8'));
  expect(after.hooks).toEqual({ Stop: [] });
  expect(after.permissions.allow).toContain(`Read(/${w.vault}/**)`);
  const alias = join(w.base, 'alias'); symlinkSync(settings, alias);
  expect(grantCliHookDirectories(alias, { readOnly: [], readWrite: [w.root] })).toBe(false);
  linkSync(settings, join(w.base, 'hardlink'));
  expect(grantCliHookDirectories(settings, { readOnly: [], readWrite: [w.root] })).toBe(false);
  expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(after);
});

test('only this seat’s prepared scratch root is writable, never its parent or a peer’s root', () => {
  const w = world(); const own = prepareSeatTemp(seatTempOf(w.home, w.root, 'demo', 'worker'));
  const peer = prepareSeatTemp(seatTempOf(w.home, w.root, 'demo', 'peer'));
  expect(existingLaunchDirectories(w.home, { readOnly: [w.vault], readWrite: [own] }, own))
    .toEqual({ ok: true, directories: { readOnly: [w.vault], readWrite: [own] } });
  for (const path of [join(w.home, '.config/team/seat-tmp'), peer]) {
    expect(existingLaunchDirectories(w.home, { readOnly: [], readWrite: [path] }, own).ok).toBe(false);
  }
});

test('Codex preserves wrapper and sandbox mode, merges writable roots and carries them to app-server config', () => {
  const w = world(); const own = prepareSeatTemp(seatTempOf(w.home, w.root, 'demo', 'worker'));
  const before = `zsh ./as-account.sh codex -s workspace-write -a never -c 'sandbox_workspace_write.writable_roots=["${w.root}"]' -- 'a prompt'`;
  const changed = codexDirectoryCommand(before, [own], codexEndpointConfig(before));
  expect(changed.ok).toBe(true); if (!changed.ok) return;
  expect(changed.command).toStartWith('zsh ./as-account.sh codex -s workspace-write -a never');
  expect(changed.command).toEndWith("-- 'a prompt'");
  const config = codexEndpointConfig(changed.command);
  expect(config).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify([w.root, own])}`);
  expect(changed.command).not.toContain(w.vault);
});

test('Claude adds the own scratch root through native writable roots and permission scope', () => {
  const w = world(); const own = prepareSeatTemp(seatTempOf(w.home, w.root, 'demo', 'worker'));
  const next = claudeDirectorySettings({ sandbox: { enabled: true, filesystem: { allowWrite: [w.root] } }, permissions: { deny: ['Bash(git *)'] } }, { readOnly: [w.vault], readWrite: [own] });
  expect(next.sandbox).toEqual({ enabled: true, filesystem: { allowWrite: [w.root, own] } });
  expect(next.permissions).toMatchObject({ additionalDirectories: [own], deny: ['Bash(git *)', `Edit(/${w.vault}/**)`] });
  const permissions = next.permissions as { allow: string[] };
  expect(permissions.allow).toContain(`Read(/${own}/**)`);
  expect(permissions.allow).toContain(`Edit(/${own}/**)`);
  expect(permissions.allow.some(rule => rule.startsWith('Write('))).toBe(false);
});

test('execution prepares and grants only the own scratch folder before the native launch', async () => {
  for (const cli of ['codex', 'claude-code', 'grok']) {
    const w = world(); const runs: string[] = [];
    const temp = seatTempOf(w.home, w.root, 'scratch', 'worker');
    const settings = join(w.base, 'settings.json');
    writeFileSync(settings, '{"hooks":{"Stop":[]}}', { mode: 0o600 });
    const steps = upPlan({ root: w.root, home: w.home, session: 'scratch', sessionRunning: true, watchAlive: true,
      watchLabel: 'Watch', stateDir: join(w.root, '.agents'),
      seats: [{ name: 'worker', cli, channelOff: true, launch: cli === 'claude-code' ? `claude --settings '${settings}'` : cli,
        cwd: w.root, label: 'worker', stopped: false, rules: 'Rules.', repairLine: 'repair' }],
    });
    const op = steps.find((step) => step.do?.do === 'launch')?.do;
    expect(op?.do).toBe('launch'); if (op?.do !== 'launch') continue;
    delete op.channel;
    op.command = cli === 'claude-code' ? `claude --settings '${settings}'` : cli;
    op.directoryAccess = { home: w.home, readOnly: [w.vault], readWrite: [temp.path], settingsPath: settings,
      settingsBinding: { root: w.root, session: 'scratch', seat: 'worker' } };
    const sandbox = grokSandboxOf({ home: w.home, root: w.root, cwd: w.root, project: 'demo', seat: 'worker', session: 'scratch', env: {} });
    if (cli === 'grok') op.grokSandbox = sandbox;
    const notes: string[] = [];
    await executePlan(steps, 'scratch', host({ say: (line) => { notes.push(line); }, log: (_seat, line) => { notes.push(line); }, paneRun: (_s, _p, line) => { runs.push(line); return true; } }));
    expect({ cli, notes: runs.length === 0 ? notes : [], launched: runs.length > 0 }).toEqual({ cli, notes: [], launched: true });
    if (cli === 'codex') expect(runs.join('\n')).toContain('sandbox_workspace_write.writable_roots=');
    if (cli === 'claude-code') expect(JSON.parse(readFileSync(settings, 'utf8')).sandbox.filesystem.allowWrite).toContain(temp.path);
    if (cli === 'grok') expect(readFileSync(sandbox.file, 'utf8')).toContain(temp.path);
  }
});

function operatorWorld() {
  const w = world(), entityRoot = join(w.base, 'entity'), root = join(entityRoot, 'repo');
  const worktrees = join(entityRoot, 'worktrees'), briefs = join(worktrees, 'briefs');
  mkdirSync(root, { recursive: true });
  mkdirSync(briefs, { recursive: true }); mkdirSync(join(w.home, '.config/team'), { recursive: true, mode: 0o700 });
  writeFileSync(join(w.home, '.config/team/entities.yaml'), `acme:\n  root: ${entityRoot}\n  worktrees: ${worktrees}\n`);
  expect(git(root, ['init', '--quiet']).code).toBe(0);
  const team = { entity: 'acme', project: 'demo', operator: 'builder', workspace: { mode: 'shared' },
    seats: [{ name: 'operator', role: 'operator', cli: 'codex' }, { name: 'builder', role: 'implementer', cli: 'codex' }] } as unknown as TeamFile;
  return { ...w, root, entityRoot, worktrees, briefs, team };
}

test('operator role adds the entity worktrees, Git common directory and only a declared existing briefs folder', () => {
  const w = operatorWorld();
  const found = operatorLaunchDirectories(w.home, w.root, { ...w.team, briefs: w.briefs }, 'operator');
  expect(found.notes).toEqual([]);
  expect(found.readWrite).toEqual([w.worktrees, join(w.root, '.git'), w.briefs]);
  expect(operatorLaunchDirectories(w.home, w.root, w.team, 'builder').readWrite).toEqual([]);
  const absent = operatorLaunchDirectories(w.home, w.root, w.team, 'operator');
  expect(absent.readWrite).toEqual([w.worktrees, join(w.root, '.git')]);
  expect(absent.notes.join(' ')).toContain('team.briefs');
  expect(operatorLaunchDirectories(w.home, w.root, { ...w.team, briefs: join(w.worktrees, 'missing') }, 'operator').readWrite).not.toContain(join(w.worktrees, 'missing'));
});

test('operator grants follow the repository common directory from a linked worktree', () => {
  const w = operatorWorld();
  expect(git(w.root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'Initial']).code).toBe(0);
  const linked = join(w.worktrees, 'integration');
  expect(git(w.root, ['worktree', 'add', '--quiet', '-b', 'integration', linked]).code).toBe(0);
  expect(operatorLaunchDirectories(w.home, linked, w.team, 'operator').readWrite).toContain(join(w.root, '.git'));
  expect(existingLaunchDirectories(w.home, { readOnly: [w.vault], readWrite: [w.worktrees, join(w.root, '.git')] }).ok).toBe(true);
  expect(existingLaunchDirectories(w.home, { readOnly: [w.worktrees], readWrite: [w.worktrees] }).ok).toBe(false);
});

test('the launch plan carries operator roots and the executor forwards them to the managed endpoint', async () => {
  const w = operatorWorld();
  const steps = upPlan({ root: w.root, home: w.home, team: { ...w.team, briefs: w.briefs }, session: 'scratch',
    sessionRunning: true, watchAlive: true, watchLabel: 'Watch', stateDir: join(w.root, '.agents'), confinement: false, talkyCarrier: false,
    seats: [{ name: 'operator', cli: 'codex', launch: 'codex -s workspace-write -a never', cwd: w.root,
      label: 'operator', stopped: false, rules: 'Rules.', repairLine: 'repair' }],
  });
  const op = steps.find((step) => step.do?.do === 'launch')?.do;
  expect(op?.do).toBe('launch'); if (op?.do !== 'launch') return;
  const own = seatTempOf(w.home, w.root, 'scratch', 'operator').path;
  expect(op.directoryAccess?.readWrite).toEqual([own, w.worktrees, join(w.root, '.git'), w.briefs]);
  op.codexEndpoint = { dir: join(w.root, '.agents') };
  let config: string[] | undefined;
  const runs: string[] = [], notes: string[] = [];
  await executePlan(steps, 'scratch', host({
    say: line => { notes.push(line); }, log: (_seat,line) => { notes.push(line); },
    record: (...args) => { notes.push(JSON.stringify(args)); }, drop: (...args) => { notes.push(JSON.stringify(args)); },
    managedCodexEndpoint: async (input) => { config = input.config; return { kind: 'unmanaged', why: 'synthetic endpoint boundary' }; },
    paneRun: (_s, _p, line) => { runs.push(line); return true; },
  }));
  expect(config, notes.join('\n')).toBeDefined();
  expect(config).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify([own, w.worktrees, join(w.root, '.git'), w.briefs, join(w.root, '.agents', 'seat-state', 'scratch', 'operator')])}`);
  expect(runs).toEqual([]);
});

test('a refused launch directory set retires the post-launch writer grants without launching', async () => {
  const w = world(), settings = join(w.base, 'refused-settings.json');
  writeFileSync(settings, '{"hooks":{"Stop":[]}}', { mode: 0o600 });
  const binding = { root: w.root, session: 'scratch', seat: 'worker' };
  expect(grantCliHookDirectories(settings, { readOnly: [], readWrite: [w.vault] }, binding)).toBe(true);
  const steps = upPlan({ root: w.root, home: w.home, session: 'scratch', sessionRunning: true, watchAlive: true,
    watchLabel: 'Watch', stateDir: join(w.root, '.agents'),
    seats: [{ name: 'worker', cli: 'claude-code', channelOff: true, launch: 'claude', cwd: w.root,
      label: 'worker', stopped: false, rules: 'Rules.', repairLine: 'repair' }],
  });
  const op = steps.find(step => step.do?.do === 'launch')?.do;
  expect(op?.do).toBe('launch'); if (op?.do !== 'launch') return;
  delete op.channel;
  op.directoryAccess = { home: w.home, settingsPath: settings, settingsBinding: binding,
    readOnly: [w.vault], readWrite: [w.vault] };
  const runs: string[] = [];
  const report = await executePlan(steps, 'scratch', host({ paneRun: (_s, _p, line) => { runs.push(line); return true; } }));
  expect(report.dropped).toContain('worker');
  expect(runs).toEqual([]);
  const after = JSON.parse(readFileSync(settings, 'utf8'));
  expect(after.permissions.additionalDirectories).not.toContain(w.vault);
  expect(after.permissions.allow).not.toContain(`Read(/${w.vault}/**)`);
  expect(after.permissions.allow).not.toContain(`Edit(/${w.vault}/**)`);
  expect(after.sandbox.filesystem.allowWrite).not.toContain(w.vault);
});
