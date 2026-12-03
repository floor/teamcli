// Scratch entry point. Production admission stays outside this module so an unmeasured
// seat cannot become eligible for a broker by starting a probe.
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { previewWall, type WallInput } from './linux-wall.ts';
import { SEAT_MAIL_NAME, SEAT_MAIL_PATH } from './seat-mail.ts';
import { ContainmentSupervisor, type Reservation, type SeatKey } from './supervisor.ts';

type Started = { kind: 'started'; token: Reservation; exited: Promise<number | null> };
type Refused = { kind: 'unavailable'; reason: string };
export type StagedOverlay = {
  configs?: readonly { name: string; target: string }[];
  linearSocket?: true;
  seatMailSocket?: true;
};

/** Host broker hooks. The staging root is never visible to the seat as a directory. */
export type ScratchWallHooks = {
  onReserved?(token: Reservation, staging: string): StagedOverlay | void | Promise<StagedOverlay | void>;
  onVerified?(token: Reservation, privateInfo: string): void;
  onRetired?(token: Reservation): void;
};

const PROOF_TIMEOUT_MS = 5_000;
// Bubblewrap's block-fd treats EOF as release. Require a host-owned marker instead.
const WAIT_FOR_HOST = 'i=0; while [ "$i" -lt 100 ]; do if [ -f /launch-gate/ready ]; then exec "$@"; fi; i=$((i + 1)); sleep 0.1; done; exit 125';

const CONFIG_TARGETS = new Set([
  '.gemini/settings.json', '.agents/mcp_config.json', '.cursor/mcp.json', '.grok/config.toml', '.vibe/config.toml',
]);
const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;

function stagedMounts(dir: string, cwd: string, overlay: StagedOverlay | void): string[] {
  const args: string[] = [];
  if (overlay === undefined) return args;
  const admit = (name: string, target: string, socket: boolean) => {
    if (!SAFE_NAME.test(name) || basename(name) !== name) throw new Error('an overlay source is not one staged name');
    const source = join(dir, name);
    const stat = lstatSync(source);
    if (stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0
      || (socket ? !stat.isSocket() : !stat.isFile() || stat.size > 256 * 1024)) {
      throw new Error('an overlay source is not a private regular file or socket');
    }
    args.push('--ro-bind', source, target);
  };
  const targets = new Set<string>();
  for (const { name, target } of overlay.configs ?? []) {
    if (!CONFIG_TARGETS.has(target) || targets.has(target) || (name === 'linear.sock' || name === SEAT_MAIL_NAME)) {
      throw new Error('an overlay target is not a unique CLI config path');
    }
    targets.add(target);
    admit(name, join(cwd, target), false);
  }
  if (overlay.linearSocket === true) admit('linear.sock', '/run/team-linear/linear.sock', true);
  if (overlay.seatMailSocket === true) admit(SEAT_MAIL_NAME, SEAT_MAIL_PATH, true);
  return args;
}

function clearGate(root: string): void {
  for (const name of ['release', 'overlays']) {
    const folder = join(root, name);
    try {
      if (realpathSync(folder) !== folder || !lstatSync(folder).isDirectory()) continue;
      for (const entry of readdirSync(folder)) {
        if (SAFE_NAME.test(entry)) {
          try { unlinkSync(join(folder, entry)); } catch { /* Leave unexpected content for inspection. */ }
        }
      }
      rmdirSync(folder);
    } catch { /* Keep unexpected content for inspection. */ }
  }
  try { rmdirSync(root); } catch { /* Keep unexpected content for inspection. */ }
}

export async function launchScratchWall(
  supervisor: ContainmentSupervisor, seat: SeatKey, input: WallInput, hooks: ScratchWallHooks = {},
): Promise<Started | Refused> {
  const no = (reason: string): Refused => ({ kind: 'unavailable', reason });
  if (process.platform !== 'linux') return no('the Linux scratch wall needs a Linux host');
  const plan = previewWall(input);
  if (plan.kind !== 'planned') return plan;
  let token: Reservation;
  try { token = supervisor.reserve(seat, 'walled'); } catch { return no('the seat already holds an admission'); }
  let retired = false;
  const retire = () => {
    if (retired) return;
    retired = true;
    supervisor.retire(token);
    try { hooks.onRetired?.(token); } catch { /* The generation is already invalid. */ }
  };
  let gate: string | undefined;
  let mounts: string[];
  try {
    gate = mkdtempSync(join(input.detachedRoot, 'launch-gate-'));
    const staging = join(gate, 'overlays');
    mkdirSync(join(gate, 'release'), { mode: 0o700 });
    mkdirSync(staging, { mode: 0o700 });
    mounts = stagedMounts(staging, input.cwd, await hooks.onReserved?.(token, staging));
  } catch {
    retire();
    if (gate !== undefined) clearGate(gate);
    return no('the host launch gate or its staged overlay could not be prepared');
  }
  const gateRoot = gate;
  if (!supervisor.holdsWalledReservation(token)) {
    retire();
    clearGate(gateRoot);
    return no('the reservation ended before bubblewrap was started');
  }
  const release = join(gateRoot, 'release');
  const launcher = plan.args.slice(0, -input.command.length - 1);
  launcher.push(...mounts, '--ro-bind', release, '/launch-gate', '--', '/usr/bin/sh', '-c', WAIT_FOR_HOST, '--', ...input.command);
  let child: ChildProcess;
  try {
    child = spawn(plan.binary, launcher, { stdio: ['ignore', 'inherit', 'inherit', 'pipe'], env: {} });
  } catch {
    retire();
    clearGate(gateRoot);
    return no('bubblewrap could not be started');
  }
  return new Promise((resolve) => {
    let acted = false;
    let payload = '';
    let end!: (code: number | null) => void;
    const exited = new Promise<number | null>((finish) => { end = finish; });
    const timer = setTimeout(() => fail('the host could not prove the wall before its deadline'), PROOF_TIMEOUT_MS);
    const cleanup = (code: number | null) => {
      retire();
      clearGate(gateRoot);
      end(code);
    };
    function fail(reason: string) {
      if (acted) return;
      acted = true;
      clearTimeout(timer);
      retire();
      child.kill('SIGKILL');
      resolve(no(reason));
    }
    child.once('error', () => fail('bubblewrap could not be started'));
    child.once('close', (code) => {
      if (!acted) fail('bubblewrap exited before the host verified it');
      cleanup(code);
    });
    const info = child.stdio[3];
    if (!info || child.pid === undefined) { fail('the private launcher pipe is absent'); return; }
    info.on('error', () => fail('the private launcher pipe could not be read'));
    info.on('data', (data: Buffer) => {
      if (acted) return;
      payload += data.toString('utf8');
      if (payload.length > 4096) { fail('bubblewrap returned oversized launch metadata'); return; }
      if (!payload.trimEnd().endsWith('}')) return;
      if (!supervisor.publish(token, payload, child.pid!)) { fail('the launch metadata disagrees with host procfs'); return; }
      try { hooks.onVerified?.(token, payload); } catch {
        fail('the host declined the verified generation');
        return;
      }
      if (supervisor.wallOf(token) === null) { fail('the verified generation retired before release'); return; }
      try { writeFileSync(join(release, 'ready'), '', { flag: 'wx', mode: 0o400 }); } catch {
        fail('the host launch gate could not be released');
        return;
      }
      acted = true;
      clearTimeout(timer);
      resolve({ kind: 'started', token, exited });
    });
  });
}
