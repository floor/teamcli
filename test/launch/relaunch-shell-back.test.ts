import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { executePlan, type Host } from '../../src/launch/execute.ts';
import type { Step } from '../../src/launch/plan.ts';
import { sendSeatLaunchLine } from '../../src/launch/shell-launch.ts';

// The runtime retry after a missing conversation goes only to an empty prompt in the pane's shell.
const SES = 'ses_a1b2c3d4e5f6';
const MISSING = `claude --resume ${SES}`;
const screenOf = (command: string): string => `${command}\nNo conversation found with session ID: ${SES}\n❯ `;

type Front = 'cli' | 'shell' | 'wrapper' | 'unread' | 'noread';

function hostOf(input: {
  front: Front;
  command?: string;
  exists?: boolean;
  refuseRun?: boolean;
}): { host: Host; runs: string[]; typed: string[]; logs: string[] } {
  const runs: string[] = [];
  const typed: string[] = [];
  const logs: string[] = [];
  const command = input.command ?? MISSING;
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: 'p1', workspace: 'w1' }),
    paneRun: (_session, _pane, command) => { runs.push(command); return input.refuseRun !== true; },
    ...(input.exists === undefined ? {} : { conversationExists: () => input.exists! }),
    typeLine: (_session, _pane, text) => { typed.push(text); return false; },
    renameAgent: () => true,
    closeWorkspace: () => true,
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => ['p1'],
    classify: () => 'unknown',
    paneText: () => screenOf(command),
    // Herdr reads its shell back in the scene that says so.
    shellBack: () => input.front === 'unread',
    processInfo: () => (input.front === 'cli' || input.front === 'wrapper'
      ? { shell: 100, foreground: [200] }
      : input.front === 'shell' ? { shell: 100, foreground: [100] } : null),
    ...(input.front === 'unread' || input.front === 'noread' ? {} : {
      foreground: () => {
        if (input.front === 'cli') return ['claude'];
        if (input.front === 'wrapper') return ['zsh', 'sleep'];
        return [];
      },
    }),
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: () => {},
    log: (_who, what) => { logs.push(what); },
  };
  return { host, runs, typed, logs };
}

function steps(command = MISSING): Step[] {
  return [
    {
      kind: 'run',
      argv: [],
      do: { do: 'launch', seat: 'worker', label: 'worker', command, pane: 'p1', cli: 'claude-code', cwd: '.' },
    },
    {
      kind: 'wait',
      text: 'until worker shows its idle prompt',
      do: { do: 'idle', seat: 'worker', label: 'worker', cli: 'claude-code', seconds: 5, command, pane: 'p1', repairLine: '`team remove worker --keep` then `team add worker`' },
    },
  ];
}

describe('the runtime relaunch types only once the CLI is gone', () => {
  test('a CLI still in front of the pane keeps it: no fresh line is typed into it', async () => {
    const { host, runs, typed } = hostOf({ front: 'cli' });
    await executePlan(steps(), 'acme', host);
    expect(runs.length).toBe(1);
    expect(runs[0]).toContain(`--resume ${SES}`);
    expect(typed).toEqual([]);
  });

  test('a pane back at its shell runs the relaunch once, fresh', async () => {
    const { host, runs, typed } = hostOf({ front: 'shell' });
    await executePlan(steps(), 'acme', host);
    expect(runs.length).toBe(2);
    expect(runs[0]).toContain(`--resume ${SES}`);
    expect(runs[1]).not.toContain('--resume');
    expect(runs[1]).toContain('--session-id');
    expect(typed).toEqual([]);
  });

  test('a wrapper still in front keeps the pane, even when its argv0 does not match the CLI', async () => {
    const { host, runs, typed } = hostOf({ front: 'wrapper' });
    await executePlan(steps(), 'acme', host);
    expect(runs).toHaveLength(1);
    expect(typed).toEqual([]);
  });

  for (const composer of [false, true]) {
    test(`checks the shell again before the fresh line, with ${composer ? 'a live composer' : 'an empty shell'}`, async () => {
      const { host, runs } = hostOf({ front: 'shell' });
      let clock = 0;
      host.now = () => clock;
      host.processStartOf = () => 123;
      host.sleep = async (ms) => { clock += ms; };
      host.seatLaunch = (session, pane, command, expected, beforeSend) => sendSeatLaunchLine({
        expected, beforeSend, born: () => 123,
        processes: () => ({ shell: 100, foreground: composer && runs.length > 0 ? [200] : [100] }),
        cwd: () => '/worktree',
        frame: () => '~/worktree\n❯ ',
        send: () => host.paneRun(session, pane, command),
      });
      const create: Step = { kind: 'run', argv: [], do: { do: 'create', seat: 'worker', label: 'worker', cwd: '/worktree', repairLine: 'team up' } };
      await executePlan([create, ...steps()], 'acme', host);
      expect(runs).toHaveLength(composer ? 1 : 2);
    });
  }

  test('herdr reporting the shell back still needs the process identity', async () => {
    const { host, runs } = hostOf({ front: 'unread' });
    await executePlan(steps(), 'acme', host);
    expect(runs.length).toBe(1);
  });

  test('a pane whose foreground cannot be read is not taken as gone: no fresh line is typed', async () => {
    const { host, runs, typed } = hostOf({ front: 'noread' });
    await executePlan(steps(), 'acme', host);
    expect(runs.length).toBe(1);
    expect(runs[0]).toContain(`--resume ${SES}`);
    expect(typed).toEqual([]);
  });

  test('a fresh start known before launch is logged as launched only once the pane took the line', async () => {
    const command = `claude --resume ${SES}`;
    const { host, runs, logs } = hostOf({ front: 'shell', command, exists: false });
    await executePlan(steps(command), 'acme', host);
    expect(runs.length).toBe(1);
    expect(runs[0]).not.toContain('--resume');
    expect(logs.some((line) => line.includes('launched a fresh one'))).toBe(true);
  });

  test('a fresh start whose pane refuses the line is logged as not run, never as launched', async () => {
    const command = `claude --resume ${SES}`;
    const { host, runs, typed, logs } = hostOf({ front: 'shell', command, exists: false, refuseRun: true });
    await executePlan(steps(command), 'acme', host);
    expect(runs.length).toBe(1);
    expect(runs[0]).not.toContain('--resume');
    expect(typed).toEqual([]);
    // The log is the only place this survives: the scrollback loses it. It must say the relaunch
    // did not run, with the plain reason, and must never claim a launch that did not happen.
    expect(logs.some((line) => line.includes('launched a fresh one'))).toBe(false);
    expect(logs.some((line) => line.includes('the fresh launch did not run: the pane did not take its line'))).toBe(true);
  });

  test('a resume inside a quoted script is stripped from the fresh line, and the CLI is handed none', async () => {
    // The runtime fallback relaunches the same line without its resume. Inside a quoted script the
    // resume is followed by the closing quote, so the line must be stripped there; the CLI the
    // fresh line runs is handed every other word and no --resume, read from a stub's argv.
    const command = `/bin/sh -c "claude --model claude-opus-5-5 --resume ${SES}"`;
    const { host, runs, typed } = hostOf({ front: 'shell', command });
    await executePlan(steps(command), 'acme', host);
    expect(runs.length).toBe(2);
    expect(runs[1]).not.toContain('--resume');
    expect(runs[1]?.startsWith('/bin/sh -c "claude --model claude-opus-5-5 --session-id ')).toBe(true);
    expect(runs[1]?.endsWith('"')).toBe(true);
    expect(typed).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'relaunch-argv-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      const argvFile = join(dir, 'argv.txt');
      writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\0' "$@" > '${argvFile}'\n`, { mode: 0o755 });
      execFileSync('/bin/sh', ['-c', runs[1] ?? ''], {
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: dir },
      });
      const argv = readFileSync(argvFile, 'utf8').split('\0').filter((word) => word !== '');
      expect(argv).not.toContain('--resume');
      expect(argv).toContain('--session-id');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
