// Refusals when adding allowed directories to a Claude seat's private generated settings must
// name their exact cause rather than failing with an opaque generic message.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installCliHooks } from '../src/launch/cli-hook.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import { managedPermissionsPath } from '../src/launch/managed-permissions.ts';
import { upPlan } from '../src/launch/plan.ts';
import { seatTempOf } from '../src/launch/seat-temp.ts';
import type { TeamFile } from '../src/file/types.ts';

const dirs: string[] = [];
const priorHooksHome = process.env.TEAM_HOOKS_HOME;

afterEach(() => {
  if (priorHooksHome === undefined) delete process.env.TEAM_HOOKS_HOME;
  else process.env.TEAM_HOOKS_HOME = priorHooksHome;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeHost(over: Partial<Host> = {}): Host {
  return {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: (_s, _c, label) => ({ pane: 'fixture-pane-1', workspace: `ws-${label}` }),
    paneRun: () => true,
    typeLine: () => false,
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => ['fixture-pane-1'],
    classify: () => 'idle',
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: () => {},
    log: () => {},
    ...over,
  };
}

function makeWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'claude-dir-cause-')));
  dirs.push(base);
  const home = join(base, 'home');
  const hooksHome = join(base, 'hooks');
  const root = join(base, 'repo');
  const dir = join(root, '.agents');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(hooksHome, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env.TEAM_HOOKS_HOME = hooksHome;
  const team = {
    project: 'cause-fixture',
    entity: 'acme',
    session: 'cause-session',
    seats: [{ name: 'worker', role: 'builder', cli: 'claude-code', launch: 'claude' }],
    workspace: { mode: 'shared' },
  } as unknown as TeamFile;
  return { base, home, hooksHome, root, dir, team };
}

describe('Claude private generated settings directory refusal names its exact cause', () => {
  test('executePlan names why grantCliHookDirectories refused (mode wider than 0600, hardlink, symlink, missing, binding mismatch, non-private record)', async () => {
    const w = makeWorld();
    const temp = seatTempOf(w.home, w.root, 'cause-session', 'worker');
    const binding = { root: w.root, session: 'cause-session', seat: 'worker' };

    const runWithSettings = async (settingsPath: string) => {
      const steps = upPlan({
        root: w.root,
        home: w.home,
        team: w.team,
        session: 'cause-session',
        sessionRunning: true,
        watchAlive: true,
        watchLabel: 'Watch',
        stateDir: w.dir,
        seats: [{
          name: 'worker',
          cli: 'claude-code',
          channelOff: true,
          launch: 'claude',
          cwd: w.root,
          label: 'worker',
          stopped: false,
          rules: 'Rules.',
          repairLine: 'repair',
        }],
        cliHooks: { worker: settingsPath },
      });
      const op = steps.find((step) => step.do?.do === 'launch')?.do;
      expect(op?.do).toBe('launch');
      if (op?.do === 'launch') {
        delete op.channel;
        op.directoryAccess = {
          home: w.home,
          readOnly: [],
          readWrite: [temp.path],
          settingsPath,
          settingsBinding: binding,
        };
      }
      const logs: string[] = [];
      const report = await executePlan(steps, 'cause-session', makeHost({
        log: (_seat, line) => { logs.push(line); },
        say: (line) => { logs.push(line); },
      }));
      expect(report.dropped).toContain('worker');
      return logs.join('\n');
    };

    // 1. Missing file
    const missing = join(w.base, 'missing.json');
    expect(await runWithSettings(missing)).toContain('does not exist');

    // 2. Mode wider than 0600
    const wide = join(w.base, 'wide.json');
    writeFileSync(wide, '{"hooks":{}}\n', { mode: 0o644 });
    chmodSync(wide, 0o644);
    const wideOut = await runWithSettings(wide);
    expect(wideOut).toContain('0644');
    expect(wideOut).toContain('0600');

    // 3. Symlink
    const target = join(w.base, 'target.json');
    writeFileSync(target, '{"hooks":{}}\n', { mode: 0o600 });
    const link = join(w.base, 'link.json');
    symlinkSync(target, link);
    expect(await runWithSettings(link)).toContain('not a regular file');

    // 4. Hardlink
    const linked = join(w.base, 'linked.json');
    writeFileSync(linked, '{"hooks":{}}\n', { mode: 0o600 });
    linkSync(linked, join(w.base, 'linked-2.json'));
    expect(await runWithSettings(linked)).toContain('multiple hard links');

    // 5. Non-private managed-permissions sidecar (mode 0644 instead of 0600)
    const badSidecarSettings = join(w.base, 'sidecar.json');
    writeFileSync(badSidecarSettings, '{"hooks":{}}\n', { mode: 0o600 });
    const sidecarPath = managedPermissionsPath(badSidecarSettings, 'launch-directories');
    writeFileSync(sidecarPath, '{"format":1}\n', { mode: 0o644 });
    chmodSync(sidecarPath, 0o644);
    expect(await runWithSettings(badSidecarSettings)).toContain('managed permission record is not private');
  });

  test('executePlan names why no private generated settings file was installed (custom --settings flag or symlinked seat-state folder)', async () => {
    // 1. Seat launch declares its own --settings flag
    const w1 = makeWorld();
    const refusals1: Record<string, string> = {};
    const installed1 = installCliHooks(
      w1.dir,
      'cause-session',
      [{ name: 'worker', cli: 'claude-code', launch: 'claude --settings /tmp/custom.json', fresh: true }],
      { project: 'cause-fixture', root: w1.root, home: w1.home, entity: 'acme' },
      undefined,
      undefined,
      undefined,
      refusals1,
    );
    expect(installed1.worker).toBeUndefined();
    expect(refusals1.worker).toContain('--settings');

    const steps1 = upPlan({
      root: w1.root,
      home: w1.home,
      team: w1.team,
      session: 'cause-session',
      sessionRunning: true,
      watchAlive: true,
      watchLabel: 'Watch',
      stateDir: w1.dir,
      seats: [{
        name: 'worker',
        cli: 'claude-code',
        channelOff: true,
        launch: 'claude --settings /tmp/custom.json',
        cwd: w1.root,
        label: 'worker',
        stopped: false,
        rules: 'Rules.',
        repairLine: 'repair',
      }],
      cliHooks: installed1,
      cliHookRefusals: refusals1,
    });
    const op1 = steps1.find((step) => step.do?.do === 'launch')?.do;
    if (op1?.do === 'launch') delete op1.channel;
    const logs1: string[] = [];
    const report1 = await executePlan(steps1, 'cause-session', makeHost({
      log: (_seat, line) => { logs1.push(line); },
      say: (line) => { logs1.push(line); },
    }));
    expect(report1.dropped).toContain('worker');
    expect(logs1.join('\n')).toContain('--settings');

    // 2. seat-state directory is a symlink (still refused with exact cause, never set aside)
    const w2 = makeWorld();
    const outside = join(w2.base, 'outside-seat-state');
    mkdirSync(outside, { mode: 0o700 });
    const seatState = join(w2.dir, 'seat-state');
    symlinkSync(outside, seatState);
    const refusals2: Record<string, string> = {};
    const installed2 = installCliHooks(
      w2.dir,
      'cause-session',
      [{ name: 'worker', cli: 'claude-code', launch: 'claude', fresh: true }],
      { project: 'cause-fixture', root: w2.root, home: w2.home, entity: 'acme' },
      undefined,
      undefined,
      undefined,
      refusals2,
    );
    expect(installed2.worker).toBeUndefined();
    expect(refusals2.worker).toContain(seatState);
    expect(refusals2.worker).toContain('symbolic link');
    expect(refusals2.worker).not.toContain('chmod');

    const steps2 = upPlan({
      root: w2.root,
      home: w2.home,
      team: w2.team,
      session: 'cause-session',
      sessionRunning: true,
      watchAlive: true,
      watchLabel: 'Watch',
      stateDir: w2.dir,
      seats: [{
        name: 'worker',
        cli: 'claude-code',
        channelOff: true,
        launch: 'claude',
        cwd: w2.root,
        label: 'worker',
        stopped: false,
        rules: 'Rules.',
        repairLine: 'repair',
      }],
      cliHooks: installed2,
      cliHookRefusals: refusals2,
    });
    const op2 = steps2.find((step) => step.do?.do === 'launch')?.do;
    if (op2?.do === 'launch') delete op2.channel;
    const logs2: string[] = [];
    const report2 = await executePlan(steps2, 'cause-session', makeHost({
      log: (_seat, line) => { logs2.push(line); },
      say: (line) => { logs2.push(line); },
    }));
    expect(report2.dropped).toContain('worker');
    expect(logs2.join('\n')).toContain('symbolic link');
  });
});
