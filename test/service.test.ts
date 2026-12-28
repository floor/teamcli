// team daemon install: the login item, written and loaded through fake service managers only.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths, type Paths } from '../src/paths.ts';
import { installService, service } from '../src/service.ts';
import { machine, type Machine } from './sandbox.ts';

const before = { ...process.env };
let box: Machine;
let place: Paths;
const calls = () => (existsSync(join(box.home, 'service-calls.log')) ? readFileSync(join(box.home, 'service-calls.log'), 'utf8').trim().split('\n') : []);
const uid = process.getuid!();

beforeEach(() => {
  box = machine();
  Object.assign(process.env, box.env);
  place = paths(box.env);
});
afterEach(() => {
  Object.assign(process.env, before);
});

describe('the unit', () => {
  test('on macOS: a LaunchAgent that runs the daemon at load, with the home, the PATH and the log', () => {
    const { label, file, text } = service(place, box.home, 'darwin');
    expect(label).toBe('teamcli.daemon');
    expect(file).toBe(join(box.home, 'Library/LaunchAgents/teamcli.daemon.plist'));
    expect(text).toContain(`<string>${process.execPath}</string>\n    <string>${join(import.meta.dir, '../src/main.ts')}</string>\n    <string>daemon</string>\n    <string>run</string>`);
    expect(text).toContain(`<key>HOME</key>\n    <string>${box.home}</string>`);
    expect(text).toContain(`<key>PATH</key>\n    <string>${box.env.PATH}</string>`);
    expect(text).toContain(`<key>StandardErrorPath</key>\n  <string>${place.log}</string>`);
    expect(text).toContain('<key>SuccessfulExit</key>\n    <false/>');
  });

  test('on Linux: a user unit restarted after a crash only; another TEAM_HOME gets a name of its own', () => {
    const { label, file, text } = service(place, box.home, 'linux');
    expect([label, file]).toEqual(['teamcli-daemon.service', join(box.home, '.config/systemd/user/teamcli-daemon.service')]);
    expect(text).toContain(`ExecStart="${process.execPath}" "${join(import.meta.dir, '../src/main.ts')}" "daemon" "run"`);
    expect(text).toContain('Restart=on-failure');
    expect(text).toContain('WantedBy=default.target');
    const other = service({ ...place, home: join(box.home, 'elsewhere') }, box.home, 'linux');
    expect(other.label).toMatch(/^teamcli-daemon-[0-9a-f]{8}\.service$/);
    expect(() => service(place, box.home, 'win32')).toThrow('team daemon install knows macOS and Linux, not win32');
  });
});

describe('installing', () => {
  test('on macOS: written, the old one booted out, loaded; a refusal is tried again; --remove takes it away', async () => {
    writeFileSync(join(box.home, 'fake-launchctl-refuse'), '2');
    const done = await installService(place, box.home, false, 'darwin');
    expect(done).toMatchObject({ system: 'launchd', installed: true });
    expect(existsSync(done.file)).toBe(true);
    expect(calls()).toEqual([
      `launchctl bootout gui/${uid}/teamcli.daemon`,
      `launchctl bootstrap gui/${uid} ${done.file}`, `launchctl bootstrap gui/${uid} ${done.file}`, `launchctl bootstrap gui/${uid} ${done.file}`,
    ]);
    const gone = await installService(place, box.home, true, 'darwin');
    expect(gone.installed).toBe(false);
    expect(existsSync(done.file)).toBe(false);
    expect(calls().at(-1)).toBe(`launchctl bootout gui/${uid}/teamcli.daemon`);
  });

  test('on Linux: reloaded and enabled; without linger, the note says what a person runs', async () => {
    const done = await installService(place, box.home, false, 'linux');
    expect(calls()).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable teamcli-daemon.service', `loginctl show-user ${uid} -p Linger`]);
    expect(done.note).toContain('a person runs: loginctl enable-linger');
    await installService(place, box.home, true, 'linux');
    expect(existsSync(done.file)).toBe(false);
    expect(calls().slice(3)).toEqual(['systemctl --user disable teamcli-daemon.service', 'systemctl --user daemon-reload']);
  });
});
