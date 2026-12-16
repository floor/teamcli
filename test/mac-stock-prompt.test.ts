// Stock macOS zsh prompt (`PS1="%n@%m %1~ %# "` from /etc/zshrc:70-71): exact match gated on
// this user, this machine's short name, and the terminal host's proven pane folder; exact-line
// agent-marker exemption for model-named folders; and folder proof at the three execute.ts callers.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { bareShellEmptyPrompt, matchedAgentMarker, screenShowsAgentMarker } from '../src/launch/bare-shell.ts';
import { executePlan, type Host } from '../src/launch/execute.ts';
import type { Step } from '../src/launch/plan.ts';

const USER = { name: 'dev', home: '/home/dev' };
const HOST = 'box.example.net';
const SESSION = 'mac-stock-prompt-scene';
const SEAT = 'worker';
const PANE = 'fixture-pane-1';
const WORKSPACE = 'fixture-ws-1';
const RESUME_ID = '019a0000-0000-7000-8000-000000000001';

const at = (
  text: string,
  over: { host?: string; cwd?: string | null; user?: { name: string; home: string } } = {},
) => bareShellEmptyPrompt(
  text,
  over.host ?? HOST,
  over.cwd === undefined ? '/home/dev/acme' : over.cwd,
  over.user ?? USER,
);

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('macOS stock zsh prompt (%n@%m %1~ %# )', () => {
  test('home, root, folder, trailing slash, spaces, root glyph, and ANSI escapes are proof', () => {
    expect(at('dev@box ~ % ', { cwd: '/home/dev' })).toBe(true);
    expect(at('dev@box ~ %', { cwd: '/home/dev/' })).toBe(true);
    expect(at('dev@box / % ', { cwd: '/' })).toBe(true);
    expect(at('dev@box acme % ')).toBe(true);
    expect(at('dev@box acme %', { cwd: '/home/dev/acme/' })).toBe(true);
    expect(at('dev@box my repo % ', { cwd: '/home/dev/my repo' })).toBe(true);
    expect(at('Resume this session\n[1]+  Terminated  claude\ndev@box acme % ')).toBe(true);
    expect(at('\x1b[01;32mdev@box\x1b[00m \x1b[01;34macme\x1b[00m % ')).toBe(true);
    expect(at('root@box ~ # ', { cwd: '/var/root', user: { name: 'root', home: '/var/root' } })).toBe(true);
    expect(at('root@box / # ', { cwd: '/', user: { name: 'root', home: '/var/root' } })).toBe(true);
    expect(at('root@box acme # ', { cwd: '/srv/acme', user: { name: 'root', home: '/var/root' } })).toBe(true);
  });

  test('typed text, wrong identity or folder, wrong glyph, continuation, or unread folder never is', () => {
    for (const text of [
      'dev@box acme % ls',
      'dev@box acme % echo %',
      'dev@box acme % cat <<EOF\n> ',
      'dev@box acme % cat <<EOF\nheredoc>',
      'dev@box acme %\nrunning',
      'x dev@box acme % ',
      '  dev@box acme % ',
      'eve@box acme % ',
      'root@box acme # ',
      'dev@other acme % ',
      'dev@box.example.net acme % ',
      'dev@box other % ',
      'dev@box acme # ',
      'dev@box acme $ ',
      'dev@box acme > ',
      'dev@box acme',
      'dev@box ~/acme % ',
    ]) {
      expect(at(text), text).toBe(false);
    }
    expect(at('root@box ~ % ', { cwd: '/var/root', user: { name: 'root', home: '/var/root' } })).toBe(false);
    expect(at('dev@box acme % ', { cwd: null })).toBe(false);
    expect(at('dev@box acme % ', { cwd: 'acme' })).toBe(false);
    expect(at('dev@box ~ % ', { cwd: '/home/developer' })).toBe(false);
    expect(at('dev@box ~eloper % ', { cwd: '/home/developer' })).toBe(false);
    expect(at('dev@box developer % ', { cwd: '/home/developer' })).toBe(true);
  });

  test('a folder named like a model is exempted only as the exact expected stock prompt', () => {
    const modelCwd = '/home/dev/deepseek-v4';
    const exact = 'dev@box deepseek-v4 % ';
    expect(bareShellEmptyPrompt(exact, HOST, modelCwd, USER)).toBe(true);
    expect(matchedAgentMarker(exact, HOST, modelCwd, USER)).toBeNull();
    expect(screenShowsAgentMarker(exact, HOST, modelCwd, USER)).toBe(false);

    // No other user@host line skips the model-banner rule.
    for (const [label, text, cwd] of [
      ['wrong user', 'eve@box deepseek-v4 % ', modelCwd],
      ['wrong host', 'dev@other deepseek-v4 % ', modelCwd],
      ['wrong folder', 'dev@box deepseek-v4 % ', '/home/dev/acme'],
      ['unread folder', 'dev@box deepseek-v4 % ', null],
      ['wrong glyph', 'dev@box deepseek-v4 # ', modelCwd],
      ['typed text after glyph', 'dev@box deepseek-v4 % ls', modelCwd],
      ['leading spaces', '  dev@box deepseek-v4 % ', modelCwd],
      ['real agent banner', 'DeepSeek-V4 · ready\n> ', modelCwd],
    ] as const) {
      expect(matchedAgentMarker(text, HOST, cwd, USER), label).not.toBeNull();
      expect(screenShowsAgentMarker(text, HOST, cwd, USER), label).toBe(true);
      expect(bareShellEmptyPrompt(text, HOST, cwd, USER), label).toBe(false);
    }
  });
});

function currentStockPrompt(folder: string): string {
  const name = userInfo().username;
  const home = homedir();
  const short = hostname().split('.')[0]!;
  const tail = folder === home ? '~' : folder === '/' ? '/' : basename(folder);
  const glyph = name === 'root' ? '#' : '%';
  return `${name}@${short} ${tail} ${glyph} `;
}

function baseHost(over: Partial<Host> = {}): {
  host: Host;
  typed: string[];
  closed: string[];
  said: string[];
} {
  const typed: string[] = [];
  const closed: string[] = [];
  const said: string[] = [];
  const host: Host = {
    startServer: () => true,
    sessionUp: () => true,
    createWorkspace: () => ({ pane: PANE, workspace: WORKSPACE }),
    paneRun: (_session, _pane, command) => {
      typed.push(command);
      return true;
    },
    typeLine: async (_session, _pane, line) => {
      typed.push(line);
      return true;
    },
    typeText: () => true,
    sendKey: () => true,
    renameAgent: () => true,
    closeWorkspace: (_session, workspace) => {
      closed.push(workspace);
      return true;
    },
    stopSession: () => true,
    kill: () => true,
    agentPanes: () => [],
    agentList: () => [],
    workspacePanes: () => [PANE],
    workspaces: () => [{ id: WORKSPACE, label: SEAT }],
    seatStates: () => ({}),
    processInfo: () => ({ shell: 100, foreground: [100] }),
    foreground: () => ['zsh'],
    classify: () => 'idle',
    sleep: async () => {},
    now: () => 0,
    allow: () => null,
    record: () => {},
    running: () => {},
    drop: () => {},
    say: (line) => { said.push(line); },
    log: () => {},
    ...over,
  };
  return { host, typed, closed, said };
}

describe('execute.ts callers prove the pane folder for stock prompts', () => {
  test('post-wait launch re-proof (:2252) passes with matching paneCwd and fails closed on null or mismatch', async () => {
    const folder = makeTempDir('mac-prompt-launch-');
    const prompt = currentStockPrompt(folder);
    const step: Step[] = [{
      kind: 'run',
      argv: [],
      do: {
        do: 'launch',
        seat: SEAT,
        label: SEAT,
        cli: 'codex',
        pane: PANE,
        workspace: WORKSPACE,
        cwd: folder,
        command: `codex resume ${RESUME_ID}`,
      },
    }];

    const ok = baseHost({
      paneText: () => prompt,
      paneCwd: () => folder,
      codexThreadFree: async () => ({ free: true }),
    });
    await executePlan(step, SESSION, ok.host);
    expect(ok.typed).toHaveLength(1);
    expect(ok.said.join('')).not.toContain('its shell prompt is not empty');

    for (const [label, cwd] of [
      ['null', null],
      ['mismatch', makeTempDir('mac-prompt-other-')],
    ] as const) {
      const refused = baseHost({
        paneText: () => prompt,
        paneCwd: () => cwd,
        codexThreadFree: async () => ({ free: true }),
      });
      await executePlan(step, SESSION, refused.host);
      expect(refused.typed, label).toHaveLength(0);
      expect(refused.said.join(''), label).toContain('its shell prompt is not empty after the wait for its conversation');
    }
  });

  test('close-orphan (:4779) passes with matching paneCwd and fails closed when paneCwd is null', async () => {
    const folder = makeTempDir('mac-prompt-orphan-');
    const prompt = currentStockPrompt(folder);
    const step: Step[] = [{
      kind: 'run',
      argv: [],
      do: {
        do: 'close-orphan',
        seat: SEAT,
        workspace: WORKSPACE,
        label: SEAT,
        panes: [PANE],
        folder,
        cli: 'claude-code',
      },
    }];

    const ok = baseHost({
      paneText: () => prompt,
      paneCwd: () => folder,
    });
    await executePlan(step, SESSION, ok.host);
    expect(ok.closed).toEqual([WORKSPACE]);

    // Even when an agent row lets reproveOrphan confirm the folder, bareShellEmptyPrompt fails closed on null paneCwd.
    const refused = baseHost({
      paneText: () => prompt,
      paneCwd: () => null,
      agentList: () => [{ name: null, agent: 'claude', pane: PANE, workspace: WORKSPACE, status: 'idle', cwd: folder }],
    });
    await executePlan(step, SESSION, refused.host);
    expect(refused.closed).toEqual([]);
    expect(refused.said.join('')).toContain('not proven to be an empty shell prompt');
  });

  test('sweep of a labelled leftover (:4879) passes with matching paneCwd and fails closed on null or mismatch', async () => {
    const folder = makeTempDir('mac-prompt-sweep-');
    const prompt = currentStockPrompt(folder);
    const step: Step[] = [{
      kind: 'run',
      argv: [],
      do: {
        do: 'sweep',
        seat: SEAT,
        workspace: WORKSPACE,
        pane: PANE,
        cli: 'claude-code',
        orphan: true,
      },
    }];

    const ok = baseHost({
      paneText: () => prompt,
      paneCwd: () => folder,
    });
    await executePlan(step, SESSION, ok.host);
    expect(ok.closed).toEqual([WORKSPACE]);

    for (const [label, cwd] of [
      ['null', null],
      ['mismatch', makeTempDir('mac-prompt-sweep-other-')],
    ] as const) {
      const refused = baseHost({
        paneText: () => prompt,
        paneCwd: () => cwd,
      });
      await executePlan(step, SESSION, refused.host);
      expect(refused.closed, label).toEqual([]);
      expect(refused.said.join(''), label).toContain('not proven to be an empty shell prompt; left as it is');
    }
  });
});
