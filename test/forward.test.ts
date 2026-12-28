// A command for a team on another machine runs there, over ssh, as `team --from <caller> …`, and
// its answer comes back as it came (design, section 2). The fake ssh runs the far line here; the far
// program is /bin/echo or /usr/bin/false, so this tests the side that sends. The side that receives
// is in caller.test.ts; both together are for the two-machine day.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { machine, teamRunner } from './sandbox.ts';

const box = machine();
const team = teamRunner(box);
afterAll(async () => { await team(['daemon', 'stop']); });

test('a command for a team elsewhere runs there by ssh, names its caller, and answers as it came', async () => {
  expect((await team(['init', 'demo'])).code).toBe(0);
  const file = join(box.home, '.team/tester/entity.yaml');
  const entity = parse(readFileSync(file, 'utf8'));
  entity.machines.far = { ssh: 'me@far', team: '/bin/echo' };
  entity.machines.dark = {};
  entity.teams.away = 'far';
  entity.teams.unlit = 'dark';
  writeFileSync(file, stringify(entity));

  expect(await team(['restart', 'lead@away', '--now'])).toEqual({ code: 0, out: '--from person restart lead@away --now', err: '' });
  expect(readFileSync(join(box.home, 'ssh-calls.log'), 'utf8'))
    .toContain("-o BatchMode=yes -o ConnectTimeout=15 me@far '/bin/echo' '--from' 'person' 'restart' 'lead@away' '--now'");

  // The far exit code is the answer's.
  entity.machines.far.team = '/usr/bin/false';
  writeFileSync(file, stringify(entity));
  expect((await team(['restart', 'lead@away'])).code).toBe(1);

  // A machine with no ssh says so; a person's own command is never sent on.
  const unlit = await team(['restart', 'lead@unlit']);
  expect(unlit.code).toBe(1);
  expect(unlit.err).toContain('has no machines.dark.ssh');
  const open = await team(['open', 'lead@away']);
  expect(open.code).toBe(1);
  expect(open.err).toContain('away runs on far: open its seats there');
  expect(readFileSync(join(box.home, 'ssh-calls.log'), 'utf8').trim().split('\n')).toHaveLength(2);

  // A command that says it came by ssh, but did not, runs as what it is: the claim is ignored.
  const forged = await team(['--from', 'lead@demo', 'status', '@demo'], { terminal: false });
  expect(forged.code).toBe(0);

  // With the caller check on, a person's own command is refused before ssh, and a forged --from is refused.
  writeFileSync(file, stringify({ ...entity, policies: { 'security.callers': 'on' } }));
  const personal = await team(['open', 'lead@away']);
  expect(personal.code).toBe(1);
  expect(personal.err).toContain('is for a person at a terminal of far');
  const refused = await team(['--from', 'lead@demo', 'status', '@demo'], { terminal: false });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('--from is only for a command that came in by ssh');
  expect(readFileSync(join(box.home, 'ssh-calls.log'), 'utf8').trim().split('\n')).toHaveLength(2);
  entity.machines.far.team = '~/bin/team1';
  const remoteBin = join(box.home, 'far/me@far/bin');
  mkdirSync(remoteBin, { recursive: true });
  // Some echo implementations reject other executable names when invoked via a symlink.
  writeFileSync(join(remoteBin, 'team1'), '#!/bin/sh\nexec /bin/echo "$@"\n', { mode: 0o755 });
  writeFileSync(file, stringify(entity));
  for (const args of [['status', '@away'], ['doctor', '--team', 'away'], ['role', 'list', '--team', 'away']]) {
    expect(await team(args)).toEqual({ code: 0, out: '--from person ' + args.join(' '), err: '' });
  }
  expect((await team(['remove', 'lead@away', '--successor', 'next'])).out)
    .toBe('--from person remove lead@away --successor next');
  expect((await team(['log', 'lead@away', '-f'])).err).toContain('follow the log on far');
}, 60_000);
