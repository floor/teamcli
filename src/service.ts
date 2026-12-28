// `team daemon install`: a login item, so the daemon is back after a reboot (design, section 15).
// Without it, teams come back at the first `team` command. On macOS a LaunchAgent; on Linux a
// systemd user unit. Ported from 0.5's daemon/service-darwin.ts and service-linux.ts, without what
// 0.5 needed to find and replace its older daemons.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UserError } from './errors.ts';
import type { Paths } from './paths.ts';
import { which } from './process.ts';
import { PASSED } from './runner.ts';

export interface Service {
  system: 'launchd' | 'systemd';
  label: string;
  file: string;
  text: string;
}

/** The variables the daemon starts with: those a turn gets, as they are now. */
function environment(): [string, string][] {
  return PASSED.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]!]);
}

const xml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
/** One word of a systemd line, quoted whole; `%` and `$` are its own specifiers. */
const unitWord = (word: string): string => `"${word.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`;

export function service(paths: Paths, home: string, platform = process.platform): Service {
  // The usual home has the usual name; another TEAM_HOME gets one of its own.
  const label = paths.home === join(home, '.team') ? 'teamcli.daemon' : `teamcli.daemon.${createHash('sha256').update(paths.home).digest('hex').slice(0, 8)}`;
  const program = [process.execPath, join(import.meta.dir, 'main.ts'), 'daemon', 'run'];
  if (platform === 'darwin') {
    const env = environment().map(([name, value]) => `    <key>${xml(name)}</key>\n    <string>${xml(value)}</string>`).join('\n');
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((word) => `    <string>${xml(word)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>WorkingDirectory</key>
  <string>${xml(paths.home)}</string>
  <key>StandardOutPath</key>
  <string>${xml(paths.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(paths.log)}</string>
</dict>
</plist>
`;
    return { system: 'launchd', label, file: join(home, 'Library', 'LaunchAgents', `${label}.plist`), text };
  }
  if (platform === 'linux') {
    const unit = `${label.replaceAll('.', '-')}.service`;
    const text = `[Unit]
Description=TeamCLI daemon

[Service]
ExecStart=${program.map(unitWord).join(' ')}
WorkingDirectory=${paths.home}
${environment().map(([name, value]) => `Environment=${unitWord(`${name}=${value}`)}`).join('\n')}
StandardOutput=append:${paths.log}
StandardError=append:${paths.log}
# A crash is restarted; a clean exit, such as a daemon that finds another one running, is not.
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
    return { system: 'systemd', label: unit, file: join(home, '.config', 'systemd', 'user', unit), text };
  }
  throw new UserError(`team daemon install knows macOS and Linux, not ${platform}`, 'the daemon still starts at the first team command');
}

/** Runs one command of the service manager; the program is found on the PATH it has now. */
function run(command: string, args: string[]): { ok: boolean; text: string } {
  const program = which(command);
  if (program === null) throw new UserError(`${command} is not on the PATH`);
  const out = spawnSync(program, args, { encoding: 'utf8', timeout: 30_000 });
  return { ok: out.status === 0, text: `${out.stdout ?? ''}${out.stderr ?? ''}`.trim() };
}

/** Installs the login item, or takes it away. Returns what a person reads. */
export async function installService(paths: Paths, home: string, remove: boolean, platform = process.platform): Promise<{ file: string; system: string; installed: boolean; note: string }> {
  const plan = service(paths, home, platform);
  if (plan.system === 'launchd') {
    const uid = process.getuid?.() ?? 0;
    // A unit loaded before goes first; it is not there the first time, and that is no error.
    run('launchctl', ['bootout', `gui/${uid}/${plan.label}`]);
    if (remove) {
      rmSync(plan.file, { force: true });
      return { file: plan.file, system: plan.system, installed: false, note: 'removed: the daemon still starts at the first team command' };
    }
    mkdirSync(dirname(plan.file), { recursive: true });
    writeFileSync(plan.file, plan.text, { mode: 0o644 });
    // The unit just booted out may still be leaving: a refusal is tried again, a few times.
    let loaded = run('launchctl', ['bootstrap', `gui/${uid}`, plan.file]);
    for (let tries = 1; !loaded.ok && tries < 4; tries++) {
      await Bun.sleep(500 * tries);
      loaded = run('launchctl', ['bootstrap', `gui/${uid}`, plan.file]);
    }
    if (!loaded.ok) throw new UserError(`launchctl refused ${plan.file}: ${loaded.text}`);
    return { file: plan.file, system: plan.system, installed: true, note: 'it starts at each login; a daemon already running stays the one that answers' };
  }
  if (remove) {
    run('systemctl', ['--user', 'disable', plan.label]);
    rmSync(plan.file, { force: true });
    run('systemctl', ['--user', 'daemon-reload']);
    return { file: plan.file, system: plan.system, installed: false, note: 'removed: the daemon still starts at the first team command' };
  }
  mkdirSync(dirname(plan.file), { recursive: true });
  writeFileSync(plan.file, plan.text, { mode: 0o644 });
  for (const args of [['--user', 'daemon-reload'], ['--user', 'enable', plan.label]]) {
    const done = run('systemctl', args);
    if (!done.ok) throw new UserError(`systemctl ${args.join(' ')} failed: ${done.text}`);
  }
  const linger = run('loginctl', ['show-user', String(process.getuid?.() ?? 0), '-p', 'Linger']);
  const note = /Linger=yes/.test(linger.text) ? 'it starts when the machine starts'
    : 'it starts at each login. To start it with the machine, without a login, a person runs: loginctl enable-linger';
  return { file: plan.file, system: plan.system, installed: true, note };
}

export function serviceInstalled(paths: Paths, home: string): boolean {
  try {
    return existsSync(service(paths, home).file);
  } catch {
    return false;
  }
}
