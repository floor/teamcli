import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetLiteLogForTests } from '../src/lite.ts';
import { preserveCodexSandboxAndApprovalFlags, runPresetSwap } from '../src/swap/preset.ts';
import { testIo } from './helpers.ts';

const NOW = new Date('2026-12-12T11:15:00Z');
const dirs: string[] = [];

afterEach(() => {
  resetLiteLogForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Codex swap preserves seat sandbox and approval flags', () => {
  test('preserveCodexSandboxAndApprovalFlags keeps seat flags unless target names its own', () => {
    expect(
      preserveCodexSandboxAndApprovalFlags('codex -m gpt-6.1-sol -a never -s workspace-write', 'codex -m gpt-6.2-sol'),
    ).toBe('codex -m gpt-6.2-sol -a never -s workspace-write');

    expect(
      preserveCodexSandboxAndApprovalFlags('codex --ask-for-approval=never --sandbox=workspace-write', 'codex -m gpt-6.2-sol'),
    ).toBe('codex -m gpt-6.2-sol --ask-for-approval=never --sandbox=workspace-write');

    // Target names its own sandbox; seat's approval flag is still kept, sandbox is not overwritten
    expect(
      preserveCodexSandboxAndApprovalFlags('codex -m gpt-6.1-sol -a never -s workspace-write', 'codex -m gpt-6.2-sol -s read-only'),
    ).toBe('codex -m gpt-6.2-sol -s read-only -a never');

    // Target names --full-auto (covers both approval and sandbox): nothing appended
    expect(
      preserveCodexSandboxAndApprovalFlags('codex -m gpt-6.1-sol -a never -s workspace-write', 'codex -m gpt-6.2-sol --full-auto'),
    ).toBe('codex -m gpt-6.2-sol --full-auto');
  });

  test('swap --dry-run on a Codex seat shows kept -a never -s workspace-write for shipped and YAML presets', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'swap-keeps-sandbox-')));
    dirs.push(base);
    const home = join(base, 'home');
    const root = join(base, 'repo');
    const lobby = join(home, 'lobby');
    const launchersDir = join(root, '.agents', 'launchers');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    mkdirSync(lobby, { mode: 0o700 });
    mkdirSync(launchersDir, { recursive: true });

    writeFileSync(
      join(launchersDir, 'codex-62.yaml'),
      [
        'format: 1',
        'name: codex-62',
        'kind: preset',
        'harness: codex',
        'writable_folders:',
        '  - path: "{root}"',
        'args:',
        '  - "-m"',
        '  - "gpt-6.2-sol"',
        'seat:',
        '  vendor: openai',
        '  model: GPT Sol',
        '  version: "6.2"',
        '  display: GPT Sol 6.2',
      ].join('\n') + '\n',
    );

    writeFileSync(
      join(launchersDir, 'codex-ro.yaml'),
      [
        'format: 1',
        'name: codex-ro',
        'kind: preset',
        'harness: codex',
        'writable_folders:',
        '  - path: "{root}"',
        'args:',
        '  - "-m"',
        '  - "gpt-6.2-sol"',
        '  - "-s"',
        '  - "read-only"',
        'seat:',
        '  vendor: openai',
        '  model: GPT Sol',
        '  version: "6.2"',
        '  display: GPT Sol 6.2',
      ].join('\n') + '\n',
    );

    const teamText = [
      'format: 1',
      'project: demo',
      'entity: acme',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      `lobby: ${lobby}`,
      'trust:',
      `  - ${root}`,
      `  - ${lobby}`,
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: orchestrator',
      '    cli: claude-code',
      '    vendor: anthropic',
      '    model: Claude Opus',
      '    version: "5.5"',
      '    launch: claude',
      '    cwd: .',
      '  - name: s-codex',
      '    role: builder',
      '    cli: codex',
      '    vendor: openai',
      '    model: GPT Sol',
      '    version: "6.1"',
      '    display: GPT Sol 6.1',
      '    launch: codex -m gpt-6.1-sol -a never -s workspace-write',
      '    cwd: .',
    ].join('\n') + '\n';
    writeFileSync(join(root, '.agents', 'team.yaml'), teamText);

    const unplaced = { kind: 'unplaced' as const, reason: 'no pane' };

    // 1. Shipped launcher codex --version 6.2 --dry-run keeps -a never -s workspace-write
    const shippedIo = testIo(root, unplaced);
    shippedIo.env = { ...shippedIo.env, TEAMCLI_LITE: '1' };
    const shippedCode = await runPresetSwap(['s-codex', 'codex', '--version', '6.2', '--dry-run', '--json'], shippedIo, { home, now: () => NOW });
    expect(shippedCode, shippedIo.out + shippedIo.err).toBe(0);
    const shippedDoc = JSON.parse(shippedIo.out);
    expect(shippedDoc.changes.launch.to).toContain('-a never');
    expect(shippedDoc.changes.launch.to).toContain('-s workspace-write');

    // 2. YAML preset naming no sandbox/approval flags keeps -a never -s workspace-write
    const presetIo = testIo(root, unplaced);
    presetIo.env = { ...presetIo.env, TEAMCLI_LITE: '1' };
    const presetCode = await runPresetSwap(['s-codex', 'codex-62', '--dry-run', '--json'], presetIo, { home, now: () => NOW });
    expect(presetCode, presetIo.out + presetIo.err).toBe(0);
    const presetDoc = JSON.parse(presetIo.out);
    expect(presetDoc.changes.launch.to).toContain('-a never');
    expect(presetDoc.changes.launch.to).toContain('-s workspace-write');

    // 3. YAML preset naming its own -s read-only keeps -a never and uses -s read-only
    const roIo = testIo(root, unplaced);
    roIo.env = { ...roIo.env, TEAMCLI_LITE: '1' };
    const roCode = await runPresetSwap(['s-codex', 'codex-ro', '--dry-run', '--json'], roIo, { home, now: () => NOW });
    expect(roCode, roIo.out + roIo.err).toBe(0);
    const roDoc = JSON.parse(roIo.out);
    expect(roDoc.changes.launch.to).toContain('-a never');
    expect(roDoc.changes.launch.to).toContain('-s read-only');
    expect(roDoc.changes.launch.to).not.toContain('workspace-write');
  });
});
