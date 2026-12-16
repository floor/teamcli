// Synthetic bound inbox + daemon only. No live CLI, endpoint, credential or remote command.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexEndpointConfig } from '../src/launch/plan.ts';
import { OWN_INBOX_TOOLS } from '../src/launch/seat-permissions.ts';
import { profileFor } from '../src/profiles/index.ts';
import { launchCommand, cliWordList } from '../src/profiles/profile.ts';
import { runMcpServe, type ServeHost } from '../src/mcp/serve.ts';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { machineConfigDir } from '../src/daemon/paths.ts';
import { askDaemonRemoteCheck, type DaemonRemoteCheckOutcome, type DaemonRemoteCheckRequest } from '../src/daemon/remote-check-client.ts';
import type { RemoteCheckExec } from '../src/daemon/remote-check.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { intoRegistry } from './helpers/registry-team.ts';
import { gitEnv, testIo } from './helpers.ts';
const dirs: string[] = []; const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const request = (id: number, args: unknown) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'remote_check', arguments: args } });
const text = (result: any) => result.content.map((item: any) => item.text ?? '').join('\n');
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'inbox-remote-check-'))); dirs.push(base);
  const root = join(base, 'repo'); const home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true }); mkdirSync(home);
  mkdirSync(join(root, 'test')); writeFileSync(join(root, 'test', 'sample.test.ts'), 'export {};\n');
  execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['add', '.'], { cwd: root, env: gitEnv() });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'init'], { cwd: root, env: gitEnv() });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  writeFileSync(join(root, '.agents', 'team.yaml'), `format: 1\nproject: synthetic-check\nsession: synthetic-check\ncoordinator: lead\noperator: lead\nworkspace:\n  mode: shared\nseats:\n  - name: lead\n    role: coordinator\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    launch: codex\n  - name: peer\n    role: builder\n    cli: codex\n    vendor: openai\n    model: GPT Sol\n    version: "6.1"\n    launch: codex\n`);
  const statePath = join(root, '.agents', 'team.state.json');
  writeFileSync(statePath, JSON.stringify({ format: 1, sessions: { 'synthetic-check': { seats: { lead: { pane: 'pane-lead', stage: 'ready' }, peer: { pane: 'pane-peer', stage: 'ready' } }, worktrees: {} } } }));
  intoRegistry(root, home);
  upsertTeam(home, teamIdOf(root), { project: 'synthetic-check', root, session: 'synthetic-check', lifecycle: 'running', roster: ['lead', 'peer'].map((seat, i) => ({ seat, agent: `agt_synthetic_${i}`, role: i === 0 ? 'coordinator' : 'builder' })) });
  const calls: DaemonRemoteCheckRequest[] = [];
  let outcome: DaemonRemoteCheckOutcome = { kind: 'answer', answer: { ok: true, result: { exitCode: 0, sha, check: 'typecheck', files: [], log: 'synthetic check passed', logPath: null, truncated: false, durationMs: 1 } } };
  const ask: typeof askDaemonRemoteCheck = async (_socket, value) => { calls.push(value); return outcome; };
  const caller = { kind: 'seat' as const, name: 'lead', session: 'synthetic-check', pane: 'pane-lead' };
  const run = async (args: unknown, options: { before?: () => void; ask?: typeof askDaemonRemoteCheck; lines?: AsyncIterable<string>; write?: (reply: any) => void } = {}) => {
    const replies: any[] = []; const io = testIo(root, caller);
    let answered!: () => void; const answer = new Promise<void>(resolve => { answered = resolve; });
    const host = { home, build: { version: '0.0.0-fixture', build: 'fixture', builtAt: 0, head: null }, remoteCheck: { askDaemon: options.ask ?? ask } } as ServeHost;
    const code = await runMcpServe({ seat: 'lead', session: 'synthetic-check' }, io, {
      lines: options.lines ?? (async function* () { yield JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }); options.before?.(); yield request(1, args); await answer; })(),
      write: line => { const reply = JSON.parse(line); replies.push(reply); if (reply.id === 1) answered(); options.write?.(reply); },
    }, host);
    expect(code, io.err).toBe(0); return replies.find(reply => reply.id === 1)?.result;
  };
  return { base, root, home, sha, statePath, calls, run, outcome: (value: DaemonRemoteCheckOutcome) => { outcome = value; } };
}
test('bound tool uses the existing command and returns the checked commit and actual exit', async () => {
  const w = world(); const result = await w.run({ check: 'typecheck', worktree: w.root });
  expect(result.isError).not.toBe(true); expect(JSON.parse(text(result))).toMatchObject({ sha: w.sha, exit_code: 0, check: 'typecheck' });
  expect(w.calls).toHaveLength(1); expect(w.calls[0]!.scope).toMatchObject({ root: w.root, session: 'synthetic-check', seat: 'lead', pane: 'pane-lead' });
  w.outcome({ kind: 'answer', answer: { ok: true, result: { exitCode: 1, sha: w.sha, check: 'typecheck', files: [], log: 'synthetic failure', logPath: null, truncated: false, durationMs: 2 } } });
  const failed = await w.run({ check: 'typecheck', worktree: w.root }); expect(failed.isError).toBe(true); expect(JSON.parse(text(failed))).toMatchObject({ sha: w.sha, exit_code: 1 });
});
test.each(['seat', 'pane', 'root', 'session', 'home', 'host', 'command', 'env', 'caller', 'approval'])('identity or execution override %s never dispatches', async key => {
  const w = world(); const result = await w.run({ check: 'typecheck', worktree: w.root, [key]: 'foreign' });
  expect(result.isError).toBe(true); expect(text(result)).toContain('only'); expect(w.calls).toHaveLength(0);
});
test.each([
  { check: 'memory-gate' }, { check: 'sh' }, { check: 'test', files: [] }, { check: 'test', files: ['../outside'] },
  { check: 'test', files: ['test/ok;echo'] }, { check: 'test', files: Array(65).fill('test/sample.test.ts') }, { check: 'build', files: ['test/sample.test.ts'] },
])('unsupported specification refuses before dispatch: %j', async spec => {
  const w = world(); const result = await w.run({ worktree: w.root, ...spec }); expect(result.isError).toBe(true); expect(w.calls).toHaveLength(0);
});
test.each(['relative', '/missing/synthetic-worktree', 'line\nbreak', 'nul\0path'])('invalid worktree %j never dispatches', async worktree => {
  const w = world(); const result = await w.run({ check: 'typecheck', worktree }); expect(result.isError).toBe(true); expect(w.calls).toHaveLength(0);
});
test('a replaced pane refuses before dispatch', async () => {
  const w = world(); const result = await w.run({ check: 'build', worktree: w.root }, { before: () => {
    const state = JSON.parse(readFileSync(w.statePath, 'utf8')); state.sessions['synthetic-check'].seats.lead.pane = 'replacement'; writeFileSync(w.statePath, JSON.stringify(state));
  } }); expect(result.isError).toBe(true); expect(w.calls).toHaveLength(0);
});
test('replacement during a check withholds its result', async () => {
  const w = world(); const result = await w.run({ check: 'build', worktree: w.root }, { ask: async () => {
    const state = JSON.parse(readFileSync(w.statePath, 'utf8')); state.sessions['synthetic-check'].seats.lead.pane = 'replacement'; writeFileSync(w.statePath, JSON.stringify(state));
    return { kind: 'answer', answer: { ok: true, result: { exitCode: 0, sha: w.sha, check: 'build', files: [], log: 'withhold this log', logPath: null, truncated: false, durationMs: 1 } } };
  } }); expect(result.isError).toBe(true); expect(text(result)).toContain('may have run'); expect(text(result)).not.toContain('withhold this log');
});
test.each(['unavailable', 'wrong', 'deadline'] as const)('transport failure %s is preserved without retry', async kind => {
  const w = world(); w.outcome(kind === 'unavailable' ? { kind, code: 'EPERM', message: 'synthetic denied' } : { kind });
  const result = await w.run({ check: 'build', worktree: w.root }); expect(result.isError).toBe(true); expect(w.calls).toHaveLength(1);
  expect(JSON.parse(text(result)).error.id).toBe(`remote-check.${kind === 'unavailable' ? 'daemon-unavailable' : kind === 'wrong' ? 'protocol' : 'deadline'}`);
  if (kind === 'unavailable') { expect(text(result)).toContain('EPERM'); expect(text(result)).not.toContain('not running'); }
});
test('inbox reads stay responsive and client cancellation does not claim the daemon job stopped', async () => {
  const w = world(); let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void; const running = new Promise<void>(resolve => { finish = resolve; });
  let sawInbox!: () => void; const inbox = new Promise<void>(resolve => { sawInbox = resolve; }); let dispatches = 0;
  const result = await w.run({}, { ask: async () => { dispatches++; started(); await running; return { kind: 'deadline' }; },
    lines: (async function* () {
      yield request(1, { check: 'typecheck', worktree: w.root });
      await Promise.race([began, new Promise((_, reject) => setTimeout(() => reject(new Error('check did not start')), 2000))]);
      yield JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inbox_check', arguments: {} } });
      await Promise.race([inbox, new Promise((_, reject) => setTimeout(() => reject(new Error('inbox blocked behind check')), 2000))]);
      yield JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
      finish();
    })(), write: reply => { if (reply.id === 2) sawInbox(); },
  }); expect(result).toBeUndefined(); expect(dispatches).toBe(1);
});
test('the daemon still refuses foreign worktrees and escaped test files through MCP', async () => {
  const w = world(); mkdirSync(machineConfigDir(w.home), { recursive: true }); writeFileSync(join(machineConfigDir(w.home), 'config.yaml'), 'check_server: builder@synthetic-check-host\n', { mode: 0o600 });
  let executions = 0; const exec: RemoteCheckExec = async () => { executions++; throw new Error('must not execute'); };
  const started = await startMachineDaemon({ home: w.home, roots: [w.root], version: 'fixture', startedBy: 'test', heartbeatMs: 60000, restoreSweep: false, selfRestart: false, remoteCheckExec: exec });
  expect(started.kind).toBe('serving'); if (started.kind !== 'serving') return; stops.push(() => started.daemon.close());
  const foreign = join(w.base, 'foreign'); mkdirSync(foreign); execFileSync('git', ['init', '-q'], { cwd: foreign, env: gitEnv() });
  const denied = await w.run({ check: 'build', worktree: foreign }, { ask: askDaemonRemoteCheck }); expect(denied.isError).toBe(true); expect(executions).toBe(0);
  const outside = join(w.base, 'outside.ts'); writeFileSync(outside, 'export {};'); symlinkSync(outside, join(w.root, 'test', 'escape.test.ts'));
  const escaped = await w.run({ check: 'test', worktree: w.root, files: ['test/escape.test.ts'] }, { ask: askDaemonRemoteCheck });
  expect(escaped.isError).toBe(true); expect(text(escaped)).toContain('outside'); expect(executions).toBe(0);
});


test('both launch paths approve the listed mutating tools with a supported long timeout', () => {
  const profile = profileFor('codex')!;
  const place = { seat: 'worker', session: 'synthetic', command: '/synthetic/bun', entry: '/synthetic/team.ts' };
  const line = launchCommand(profile, 'codex', 'Synthetic rules', undefined, place);
  expect(cliWordList('codex', line)).toContain('mcp_servers.team_inbox.tool_timeout_sec=660');
  expect(cliWordList('codex', line)).toContain('mcp_servers.team_inbox.tools.remote_check.approval_mode="approve"');
  const endpoint = codexEndpointConfig(line);
  expect(endpoint).toContain('mcp_servers.team_inbox.tools.remote_check.approval_mode="approve"');
  expect(endpoint).toContain('mcp_servers.team_inbox.tool_timeout_sec=660');
  expect(line).not.toContain('default_tools_approval_mode');
  expect(OWN_INBOX_TOOLS).toEqual(['ack', 'inbox_ack', 'inbox_check', 'inbox_read']);
  for (const tool of OWN_INBOX_TOOLS) {
    expect(cliWordList('codex', line)).toContain(`mcp_servers.team_inbox.tools.${tool}.approval_mode="approve"`);
    expect(endpoint).toContain(`mcp_servers.team_inbox.tools.${tool}.approval_mode="approve"`);
  }
  const explicit = launchCommand(profile, "codex -c 'mcp_servers.team_inbox.tool_timeout_sec=900'", 'Synthetic rules', undefined, place);
  expect(cliWordList('codex', explicit)).toContain('mcp_servers.team_inbox.tool_timeout_sec=900');
  expect(explicit).not.toContain('tool_timeout_sec=660');
});


test('a bound MCP call reaches daemon admission and preserves its successful result', async () => {
  const w = world(); mkdirSync(machineConfigDir(w.home), { recursive: true });
  writeFileSync(join(machineConfigDir(w.home), 'config.yaml'), 'check_server: builder@synthetic-check-host\n', { mode: 0o600 });
  const calls: string[] = [];
  const exec: RemoteCheckExec = async (command, args) => {
    calls.push(command);
    if (command === 'git' && args[2] === 'rev-parse') return { exitCode: 0, stdout: w.sha+'\n', stderr: '' };
    if (command === 'git' && args[2] === 'bundle') { writeFileSync(args[4]!, 'synthetic bundle'); return { exitCode: 0, stdout: '', stderr: '' }; }
    return { exitCode: 0, stdout: command === 'ssh' && args.includes('/bin/sh') ? 'synthetic check passed' : '', stderr: '' };
  };
  const started = await startMachineDaemon({ home: w.home, roots: [w.root], version: 'fixture', startedBy: 'test', heartbeatMs: 60000, restoreSweep: false, selfRestart: false, remoteCheckExec: exec });
  expect(started.kind).toBe('serving'); if (started.kind !== 'serving') return; stops.push(() => started.daemon.close());
  const result = await w.run({ check: 'typecheck', worktree: w.root }, { ask: askDaemonRemoteCheck });
  expect(result.isError).not.toBe(true); expect(JSON.parse(text(result))).toMatchObject({ sha: w.sha, exit_code: 0, log: 'synthetic check passed' });
  expect(calls).toEqual(['git', 'git', 'ssh', 'scp', 'ssh']);
});
