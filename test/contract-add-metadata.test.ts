import { expect, test } from 'bun:test';
import { realSources, runAdd } from '../src/commands/add.ts';
import { commandContract } from './helpers/command-contract.ts';
import { testIo } from './helpers.ts';

test('add documents the CLI/model variant for the strict parser contract', () => {
  const command = commandContract('add');
  expect(command.usage).toContain('team add <name> --cli <cli> --model <model> [--vendor <vendor>] [--version <version>] [--role <role>] [--access <access>] [--dry-run] [--json]');
  expect(command.flags.find(flag => flag.name === '--cli')).toMatchObject({ takesValue: true, hidden: false });
});

test('remote add still refuses CLI selection before any runner, in text and JSON', async () => {
  const why = '--cli is not supported with --machine; use --like, --preset or --recipe for a remote add';
  for (const json of [false, true]) for (const machine of [['--machine', 'synthetic-server'], ['--machine=synthetic-server']]) {
    const io = testIo('/synthetic-unused', { kind: 'owner' }); let ran = false;
    const code = await runAdd(['synthetic-seat', '--cli', 'codex', '--model', 'synthetic-model', ...machine, '--team', 'synthetic-team', ...(json ? ['--json'] : [])], io,
      { ...realSources, home: '/synthetic-unused', remoteRun: () => { ran = true; throw new Error('must refuse before the runner'); } });
    expect(code).toBe(2); expect(ran).toBe(false);
    if (json) { expect(JSON.parse(io.out)).toMatchObject({ error: { id: 'add.invocation', message: why } }); expect(io.err).toBe(''); }
    else { expect(io.out).toBe(''); expect(io.err).toBe(`team add: ${why}\n`); }
  }
});
