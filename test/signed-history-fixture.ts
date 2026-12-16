// Signature, tamper and seal scenes opt into history verification explicitly. History defaults
// off since c4e64317c; message-record signing is a separate policy and is not changed here.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eventLogSettingsFor } from '../src/bus/log-settings.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf } from '../src/registry/teams.ts';

export function enableSignedHistory(root: string, home: string, teamText?: string): void {
  const file = join(root, '.agents', 'team.yaml');
  if (!existsSync(file)) {
    // Low-level log fixtures previously had no team at all. Give the policy resolver a neutral
    // synthetic team; existing team fixtures retain their own declaration unchanged.
    mkdirSync(join(root, '.agents'), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root, env: { PATH: process.env.PATH, HOME: home, LANG: 'C' } });
    writeFileSync(file, teamText ?? `format: 1
project: synthetic
session: synthetic
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`);
  }
  const written = writePolicySet(home, { level: 'team', target: teamIdOf(root), teamRoot: root,
    name: 'bus-signed-history', value: 'on' });
  if (!written.ok) throw new Error(`synthetic signed-history policy: ${written.why}`);
  if (!eventLogSettingsFor(root, home).signedHistory) throw new Error('the synthetic history policy did not resolve on');
}
