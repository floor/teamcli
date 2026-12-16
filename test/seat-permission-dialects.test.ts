import { expect, test } from 'bun:test';
import { launchCommandOrRefusal, cliWordList, profileFor, inboxEntryName } from '../src/profiles/profile.ts';
import { shippedEnv } from '../src/launchers/shipped.ts';
import * as adapters from '../src/launch/seat-permissions.ts';
const scratch = '/synthetic/home/.config/team/seat-tmp/0123456789abcdef0123';
const place = { seat: 'worker', session: 'synthetic', command: '/bin/sh', entry: '/synthetic/runner', scratch };
const tools = ['ack', 'inbox_ack', 'inbox_check', 'inbox_read'];

test('Antigravity launch grants its exact registered server tools and recursive own scratch in session settings', () => {
  const profile = profileFor('antigravity')!;
  const result = launchCommandOrRefusal(profile, 'agy', 'Rules.', undefined, place, undefined, undefined, undefined, undefined, '/synthetic/work');
  expect(result.refusal).toBeUndefined();
  const words = cliWordList('antigravity', result.command)!;
  const settings = JSON.parse(words[words.indexOf('--settings') + 1]!);
  expect(settings.trustedWorkspaces).toEqual(['/synthetic/work']);
  expect(settings.permissions.allow).toEqual([
    ...tools.map(tool => `mcp(${inboxEntryName(place.session, place.seat)}/${tool})`), `read_file(${scratch})`, `write_file(${scratch})`,
  ]);
});

test('Grok launch uses exact native MCP filters and path-scoped file filters alongside its existing options', () => {
  const profile = profileFor('grok')!;
  const result = launchCommandOrRefusal(profile, 'grok --permission-mode dontAsk --allow "Bash(synthetic *)"', 'Rules.', undefined, place);
  expect(result.refusal).toBeUndefined();
  const words = cliWordList('grok', result.command)!;
  const allows = words.flatMap((word, at) => word === '--allow' ? [words[at + 1]!] : []);
  for (const tool of tools) expect(allows).toContain(`MCPTool(team-inbox__${tool})`);
  expect(allows).toContain(`Read(${scratch}/**)`);expect(allows).toContain(`Edit(${scratch}/**)`);
  expect(allows).toContain('Bash(synthetic *)');
  expect(allows.some(rule => rule.includes('inbox_send') || rule.includes('inbox_reply'))).toBe(false);
});

test('Vibe retains its rules-file grant without replacing write or edit allowlists from lower settings layers', () => {
  const env = shippedEnv('vibe', { role: 'builder', rulesFile: '/synthetic/rules.md', scratch } as Parameters<typeof shippedEnv>[1]);
  expect(env.find(word => word.startsWith('VIBE_TOOLS__READ_FILE__ALLOWLIST='))).toContain('vibe-path:exact:/synthetic/rules.md');
  for (const tool of ['WRITE_FILE', 'EDIT']) {
    expect(env.find(word => word.startsWith(`VIBE_TOOLS__${tool}__ALLOWLIST=`))).toBeUndefined();
  }
  expect(env.some(word => word.includes(scratch))).toBe(false);
});

test('Cursor merge keeps existing allow and deny entries and adds only its own four exact tools and scratch', () => {
  const fn = (adapters as Record<string, unknown>).cursorOwnPermissions as ((settings: Record<string, unknown>, scratch: string) => Record<string, unknown>) | undefined;
  expect(fn).toBeFunction(); if (fn === undefined) return;
  const before = { theme: 'synthetic', permissions: { allow: ['Shell(synthetic)'], deny: ['Write(//private/**)'] } };
  const once = fn(before, scratch), twice = fn(once, scratch);
  expect(twice).toEqual(once);expect(twice.theme).toBe('synthetic');
  const permissions = twice.permissions as { allow: string[]; deny: string[] };
  expect(permissions.deny).toEqual(before.permissions.deny);
  expect(permissions.allow).toEqual(['Shell(synthetic)', ...tools.map(tool => `Mcp(team-inbox:${tool})`), `Read(${scratch}/**)`, `Write(${scratch}/**)`]);
});

test('Codex launch approves only its listed mutating MCP tools and preserves explicit policy', () => {
  const result = launchCommandOrRefusal(profileFor('codex')!, 'codex', 'Rules.', undefined, place);
  expect(result.refusal).toBeUndefined();
  const words = cliWordList('codex', result.command)!;
  const config = words.flatMap((word, at) => word === '-c' ? [words[at + 1]!] : []);
  expect(config.filter(word => word.startsWith('mcp_servers.team_inbox.tools.'))).toEqual([...tools, 'remote_check'].map(tool => `mcp_servers.team_inbox.tools.${tool}.approval_mode="approve"`));
  const custom = launchCommandOrRefusal(profileFor('codex')!, `codex -c 'mcp_servers.team_inbox.tools.inbox_ack.approval_mode="prompt"'`, 'Rules.', undefined, place);
  const customWords = cliWordList('codex', custom.command)!;
  expect(customWords).toContain('mcp_servers.team_inbox.tools.inbox_ack.approval_mode="prompt"');
  expect(customWords).not.toContain('mcp_servers.team_inbox.tools.inbox_ack.approval_mode="approve"');
  const parent = launchCommandOrRefusal(profileFor('codex')!, `codex -c 'mcp_servers.team_inbox.tools={inbox_ack={approval_mode="prompt"}}'`, 'Rules.', undefined, place);
  expect(cliWordList('codex', parent.command)?.filter(word => word.startsWith('mcp_servers.team_inbox.tools.') && word.includes('approve'))).toEqual([]);
  expect(config.some(word => word.includes('default_tools_approval_mode'))).toBe(false);
  expect(config.some(word => word.includes('inbox_reply.approval_mode') || word.includes('inbox_send.approval_mode'))).toBe(false);
});

test('Gemini receives its exact own directory and a dedicated four-tool policy without replacing existing policy paths', () => {
  const policy = '/synthetic/managed/inbox.toml';
  const result = launchCommandOrRefusal(profileFor('gemini')!, 'gemini --policy /synthetic/existing.toml', 'Rules.', undefined, { ...place, nativePolicy: policy } as typeof place);
  expect(result.refusal).toBeUndefined();
  const words = cliWordList('gemini', result.command)!;
  expect(words).toContain('/synthetic/existing.toml');expect(words).toContain(policy);
  expect(words[words.indexOf('--include-directories') + 1]).toBe(scratch);
});

test('Antigravity merges a prior inline settings object idempotently and refuses malformed lists', () => {
  const profile = profileFor('antigravity')!;
  const prior = { theme: 'synthetic', permissions: { allow: ['read_url(example.invalid)'], deny: ['command(synthetic)'] } };
  const launch = `agy --settings '${JSON.stringify(prior)}'`;
  const first = launchCommandOrRefusal(profile, launch, '', undefined, place);
  expect(first.refusal).toBeUndefined();
  const words = cliWordList('antigravity', first.command)!;
  const settings = JSON.parse(words[words.indexOf('--settings') + 1]!);
  expect(settings.theme).toBe(prior.theme);expect(settings.permissions.deny).toEqual(prior.permissions.deny);
  expect(settings.permissions.allow).toContain(prior.permissions.allow[0]);
  const second = launchCommandOrRefusal(profile, first.command, '', undefined, place);
  const next = cliWordList('antigravity', second.command)!;
  expect(JSON.parse(next[next.indexOf('--settings') + 1]!)).toEqual(settings);
  expect(launchCommandOrRefusal(profile, `agy --settings '{"permissions":{"allow":"bad"}}'`, '', undefined, place).refusal).toContain('cannot be merged');
});
