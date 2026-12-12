// Tests that ownedEntry and planChannelPair accept a saved team-inbox entry
// carrying the TalkyAI carrier env keys when the carrier is on, while still
// refusing any foreign env key or carrier keys when the carrier is off.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownedEntry, planChannelPair } from '../src/mcp/launch-config.ts';
import { teamIdOf } from '../src/registry/teams.ts';

const dirs: string[] = [];
const prevCarrier = process.env.TALKYAI_CARRIER;

afterEach(() => {
  if (prevCarrier === undefined) delete process.env.TALKYAI_CARRIER;
  else process.env.TALKYAI_CARRIER = prevCarrier;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(): { root: string; home: string; seatDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'carrier-channel-owned-')));
  dirs.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const seatDir = join(base, 'lobby', 's-claude');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(seatDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(root, '.agents', 'team.yaml'),
    [
      'format: 1',
      'project: demo',
      'session: demo',
      'coordinator: lead',
      'operator: lead',
      'carrier: talkyai',
      'workspace:',
      '  mode: shared',
      'seats:',
      '  - name: lead',
      '    role: coordinator',
      '    leads: true',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude',
      '  - name: s-claude',
      '    role: builder',
      '    cli: claude-code',
      '    vendor: synthetic',
      '    model: Claude',
      '    version: "1"',
      '    launch: claude',
      '',
    ].join('\n'),
  );
  return { root, home, seatDir };
}

describe('ownedEntry and planChannelPair with TalkyAI carrier env keys', () => {
  test('ownedEntry accepts carrier keys only when carrierOn is true and refuses any foreign key', () => {
    const owner = JSON.stringify({ v: 1, team: '0123456789ab', seat: 's-claude', session: 'demo' });
    const baseEntry = {
      command: '/usr/local/bin/node',
      args: ['/usr/local/lib/team/dist/cli.js', 'mcp', 'serve', '--seat', 's-claude', '--session', 'demo'],
      env: {
        TEAMCLI_CHANNEL_SCOPE: owner,
        TALKYAI_CARRIER: '1',
        TALKY_SEAT: 's-claude@demo',
        TALKY_TOKEN_FILE: '/tmp/token',
      },
    };

    expect(ownedEntry(baseEntry, owner, 's-claude', 'demo', { carrierOn: true })).toBe(true);
    expect(ownedEntry(baseEntry, owner, 's-claude', 'demo', { carrierOn: false })).toBe(false);
    expect(ownedEntry(baseEntry, owner, 's-claude', 'demo')).toBe(false);

    const foreignEntry = {
      ...baseEntry,
      env: {
        ...baseEntry.env,
        FOREIGN_KEY: 'unexpected',
      },
    };
    expect(ownedEntry(foreignEntry, owner, 's-claude', 'demo', { carrierOn: true })).toBe(false);
  });

  test('planChannelPair accepts a saved carrier-written .mcp.json entry and refuses a foreign key', () => {
    const { root, home, seatDir } = makeFixture();
    process.env.TALKYAI_CARRIER = '1';

    // First plan writes the carrier-enabled team-inbox entry
    const first = planChannelPair({ root, home, seat: 's-claude', session: 'demo', cwd: seatDir }, true);
    const mcpDoc = first.documents.find((d) => d.doc.path.endsWith('.mcp.json'));
    expect(mcpDoc?.text).toBeDefined();
    writeFileSync(join(seatDir, '.mcp.json'), mcpDoc!.text!, { mode: 0o600 });

    // Re-planning with the saved carrier entry on disk must succeed
    const second = planChannelPair({ root, home, seat: 's-claude', session: 'demo', cwd: seatDir }, true);
    expect(second.documents.length).toBe(2);

    // Adding any foreign env key must still be refused as owned by another configuration
    const parsed = JSON.parse(mcpDoc!.text!) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    const serverName = Object.keys(parsed.mcpServers)[0]!;
    expect(parsed.mcpServers[serverName]!.env.TEAMCLI_CHANNEL_SCOPE).toContain(teamIdOf(root));
    parsed.mcpServers[serverName]!.env.FOREIGN_KEY = 'nope';
    writeFileSync(join(seatDir, '.mcp.json'), `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });

    expect(() => planChannelPair({ root, home, seat: 's-claude', session: 'demo', cwd: seatDir }, true))
      .toThrow('already owned by another configuration');
  });
});
