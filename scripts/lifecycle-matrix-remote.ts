// Synthetic peer helper for scripts/lifecycle-matrix.py.
// Keeps all synthetic keys, policies, and remote-main records strictly inside the
// throwaway scratch homes; never reads the machine's credential store or live home.
import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Caller, CallerSources, Process } from '../src/caller.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { defaultMachineName } from '../src/client/owner-pin.ts';
import { acceptOwnerSigner, registerOwnerSeat, type OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { runDaemon } from '../src/commands/daemon.ts';
import { runRemoteMain } from '../src/commands/remote-main.ts';
import type { Io } from '../src/io.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { keyOf } from '../src/store/keys.ts';

type KeyFile = {
  keys: Record<string, { privatePem: string; publicPem: string }>;
  pins: Record<string, string>;
};

const SSH_CHAIN: Process[] = [
  { pid: 40, name: 'zsh' },
  { pid: 39, name: 'sshd' },
  { pid: 38, name: 'sshd' },
  { pid: 1, name: 'systemd' },
];

function rawPoint(key: KeyObject): string {
  const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
  return `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
}

function loadKeyFile(path: string): KeyFile {
  if (!existsSync(path)) return { keys: {}, pins: {} };
  return JSON.parse(readFileSync(path, 'utf8')) as KeyFile;
}

function saveKeyFile(path: string, data: KeyFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function fileOwnerStore(path: string): OwnerSeatKeyStore {
  return {
    name: 'synthetic-matrix-store',
    available: () => true,
    create: (label) => {
      const data = loadKeyFile(path);
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      data.keys[label] = {
        privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      };
      saveKeyFile(path, data);
      return { ok: true, publicKey: rawPoint(pair.publicKey) };
    },
    publicKey: (label) => {
      const entry = loadKeyFile(path).keys[label];
      if (!entry) return { ok: false, why: `no synthetic key "${label}"` };
      return { ok: true, publicKey: rawPoint(createPublicKey(entry.publicPem)) };
    },
    sign: (label, message) => {
      const entry = loadKeyFile(path).keys[label];
      if (!entry) return { ok: false, why: `no synthetic key "${label}"` };
      const sig = cryptoSign('sha256', message, {
        key: createPrivateKey(entry.privatePem),
        dsaEncoding: 'der',
      }).toString('hex');
      return { ok: true, signature: sig };
    },
    pinSet: (label, value) => {
      const data = loadKeyFile(path);
      if (data.pins[label] !== undefined) return { ok: false, why: 'pin exists' };
      data.pins[label] = value;
      saveKeyFile(path, data);
      return { ok: true };
    },
    pinGet: (label) => {
      const val = loadKeyFile(path).pins[label];
      return val !== undefined ? { ok: true, value: val } : { ok: false, why: 'no pin' };
    },
  };
}

function captureIo(cwd: string, caller: Caller, sources?: () => CallerSources): Io & { out: string; err: string } {
  let out = '';
  let err = '';
  const io: Io & { out: string; err: string } = {
    cwd,
    env: { ...process.env },
    stdinIsTTY: false,
    caller,
    ...(sources ? { callerSources: sources } : {}),
    stdout: (text: string) => { out += text; },
    stderr: (text: string) => { err += text; },
    get out() { return out; },
    get err() { return err; },
  };
  return io;
}

function liveStreamIo(cwd: string): Io {
  const caller: Caller = {
    kind: 'unplaced',
    reason: "this machine's owner signs on another machine",
    pinned: true,
  };
  return {
    cwd,
    env: { ...process.env },
    stdinIsTTY: false,
    caller,
    callerSources: (): CallerSources => ({
      ancestors: () => SSH_CHAIN,
      agents: () => null,
      paneRootPid: () => null,
      env: { ...process.env },
      stdinIsTTY: false,
    }),
    stdout: (text: string) => { process.stdout.write(text); },
    stderr: (text: string) => { process.stderr.write(text); },
  };
}

const RUN_MARKER = '.lifecycle-matrix-run';

function realOsAccountHome(): string | null {
  const uid = process.getuid?.();
  if (uid !== undefined) {
    try {
      const passwd = readFileSync('/etc/passwd', 'utf8');
      for (const line of passwd.split('\n')) {
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(':');
        if (parts.length >= 6 && Number(parts[2]) === uid && parts[5]) {
          return parts[5];
        }
      }
    } catch {
      // Fall through to POSIX getpwuid on platforms without user rows in /etc/passwd (macOS).
    }
  }
  try {
    const out = execFileSync('python3', ['-c', 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    return out !== '' ? out : null;
  } catch {
    return null;
  }
}

function assertSyntheticHome(runRoot: string | undefined, home: string | undefined): { ok: true; home: string; runRoot: string } | { ok: false; why: string } {
  if (!runRoot || !home) {
    return { ok: false, why: 'refused: both <run-root> and <home> are required' };
  }
  let realRunRoot: string;
  let realHome: string;
  try {
    const rrStat = lstatSync(runRoot);
    if (!rrStat.isDirectory()) return { ok: false, why: `refused: run root "${runRoot}" is not a directory` };
    realRunRoot = realpathSync(runRoot);
  } catch {
    return { ok: false, why: `refused: run root "${runRoot}" does not exist` };
  }
  const markerPath = join(realRunRoot, RUN_MARKER);
  try {
    if (!lstatSync(markerPath).isFile()) {
      return { ok: false, why: `refused: "${realRunRoot}" is missing ${RUN_MARKER}` };
    }
  } catch {
    return { ok: false, why: `refused: "${realRunRoot}" is not a lifecycle-matrix throwaway run root (missing ${RUN_MARKER})` };
  }
  try {
    const hStat = lstatSync(home);
    if (!hStat.isDirectory()) return { ok: false, why: `refused: home "${home}" is not a directory` };
    realHome = realpathSync(home);
  } catch {
    return { ok: false, why: `refused: home "${home}" does not exist` };
  }
  const rawAccountHome = realOsAccountHome();
  if (rawAccountHome === null) {
    return { ok: false, why: 'refused: could not resolve the real OS account home to verify isolation' };
  }
  const realAccountHome = (() => {
    try {
      return realpathSync(rawAccountHome);
    } catch {
      return resolve(rawAccountHome);
    }
  })();
  if (realHome === realAccountHome || realAccountHome.startsWith(`${realHome}/`)) {
    return { ok: false, why: `refused: synthetic home "${realHome}" must never be the real account HOME "${realAccountHome}"` };
  }
  if (!realHome.startsWith(`${realRunRoot}/`)) {
    return { ok: false, why: `refused: home "${realHome}" is outside the run throwaway root "${realRunRoot}"` };
  }
  return { ok: true, home: realHome, runRoot: realRunRoot };
}

function buildIsolatedDaemonEnv(home: string): Record<string, string> {
  const tmpDir = join(home, 'tmp');
  const configDir = join(home, '.config');
  const dataDir = join(home, '.local', 'share');
  const cacheDir = join(home, '.cache');
  const stateDir = join(home, '.local', 'state');
  for (const dir of [tmpDir, configDir, dataDir, cacheDir, stateDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpDir,
    XDG_CONFIG_HOME: configDir,
    XDG_DATA_HOME: dataDir,
    XDG_CACHE_HOME: cacheDir,
    XDG_STATE_HOME: stateDir,
    TEAM_NO_SYSTEM_SECRETS: '1',
    TEAM_NO_SYSTEM_TRASH: '1',
  };
  for (const keep of ['USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL'] as const) {
    const val = process.env[keep];
    if (val !== undefined && val !== '') env[keep] = val;
  }
  return env;
}

function applyIsolatedProcessEnv(env: Record<string, string>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in env)) delete process.env[key];
  }
  for (const [key, val] of Object.entries(env)) {
    process.env[key] = val;
  }
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'setup-local-policy') {
    const [runRoot, home, entity, alarmValue] = rest;
    const checked = assertSyntheticHome(runRoot, home);
    if (!checked.ok) {
      process.stderr.write(`${checked.why}\n`);
      return 2;
    }
    if (!entity || !alarmValue) {
      process.stderr.write('usage: setup-local-policy <run-root> <home> <entity> <alarm-sources-value>\n');
      return 2;
    }
    mkdirSync(join(checked.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    keyOf(checked.home);
    const written = writePolicySet(
      checked.home,
      { level: 'entity', target: entity, name: 'alarm-sources', value: alarmValue },
      { now: new Date() },
    );
    if (!written.ok) {
      process.stderr.write(`writePolicySet failed: ${written.why}\n`);
      return 1;
    }
    return 0;
  }

  if (cmd === 'setup-peer') {
    const [runRoot, home, entity, seatAddr, fromMachine, keyFile] = rest;
    const checked = assertSyntheticHome(runRoot, home);
    if (!checked.ok) {
      process.stderr.write(`${checked.why}\n`);
      return 2;
    }
    if (!entity || !seatAddr || !fromMachine || !keyFile) {
      process.stderr.write('usage: setup-peer <run-root> <home> <entity> <seat@team> <from-machine> <key-file>\n');
      return 2;
    }
    if (!resolve(keyFile).startsWith(`${checked.home}/`)) {
      process.stderr.write(`refused: key file "${keyFile}" must live inside synthetic home "${checked.home}"\n`);
      return 2;
    }
    const now = new Date();
    mkdirSync(join(checked.home, '.config', 'team'), { recursive: true, mode: 0o700 });
    keyOf(checked.home);
    const store = fileOwnerStore(keyFile);
    const made = registerOwnerSeat(checked.home, { team: entity, signer: 'matrix-signer' }, store);
    if (!made.ok) {
      process.stderr.write(`registerOwnerSeat failed: ${made.why}\n`);
      return 1;
    }
    const accepted = acceptOwnerSigner(checked.home, entity, 'matrix-signer');
    if (!accepted.ok) {
      process.stderr.write(`acceptOwnerSigner failed: ${accepted.why}\n`);
      return 1;
    }
    const resolvedFrom = fromMachine === 'auto' ? defaultMachineName() : fromMachine;
    const words = ['allow', '--entity', entity, '--seat', seatAddr, '--from-machine', resolvedFrom];
    const askIo = captureIo(checked.home, { kind: 'owner-no-tty' });
    const pendingStore: OwnerSeatKeyStore = { ...store, available: () => false };
    const askCode = await runRemoteMain([...words, '--request'], askIo, {
      home: checked.home,
      now: () => now,
      ownerSeatStore: pendingStore,
    });
    if (askCode !== 0) {
      process.stderr.write(`remote-main allow --request failed (${askCode}): ${askIo.err || askIo.out}\n`);
      return 1;
    }
    const id = /owner-seat request (oa_[0-9a-f]{24})/.exec(askIo.out)?.[1] ?? '';
    if (!id) {
      process.stderr.write(`could not parse request id from: ${askIo.out}\n`);
      return 1;
    }
    const approved = approveOwnerAction(checked.home, id, 'oui', store, now);
    if (!approved.ok) {
      process.stderr.write(`approveOwnerAction failed: ${approved.why}\n`);
      return 1;
    }
    const commitIo = captureIo(checked.home, { kind: 'owner-no-tty' });
    const commitCode = await runRemoteMain([...words, '--approval', id], commitIo, {
      home: checked.home,
      now: () => now,
      ownerSeatStore: store,
    });
    if (commitCode !== 0) {
      process.stderr.write(`remote-main allow --approval failed (${commitCode}): ${commitIo.err || commitIo.out}\n`);
      return 1;
    }
    return 0;
  }

  if (cmd === 'daemon') {
    const [runRoot, home, ...daemonArgs] = rest;
    const checked = assertSyntheticHome(runRoot, home);
    if (!checked.ok) {
      process.stderr.write(`${checked.why}\n`);
      return 2;
    }
    if (daemonArgs.length === 0 || daemonArgs[0] !== 'run') {
      process.stderr.write('refused: synthetic daemon helper accepts only `run` in the foreground\n');
      return 2;
    }
    const isolatedEnv = buildIsolatedDaemonEnv(checked.home);
    applyIsolatedProcessEnv(isolatedEnv);
    const io: Io = {
      cwd: checked.home,
      env: isolatedEnv,
      stdinIsTTY: false,
      caller: { kind: 'owner' },
      stdout: (text: string) => { process.stdout.write(text); },
      stderr: (text: string) => { process.stderr.write(text); },
    };
    return await runDaemon(daemonArgs, io, { home: checked.home });
  }

  if (cmd === 'run') {
    const sep = rest.indexOf('--');
    if (sep < 3) {
      process.stderr.write('usage: run <run-root> <home> <key-file> -- <remote-main-args...>\n');
      return 2;
    }
    const [runRoot, home, keyFile] = rest.slice(0, sep);
    const checked = assertSyntheticHome(runRoot, home);
    if (!checked.ok) {
      process.stderr.write(`${checked.why}\n`);
      return 2;
    }
    const remoteArgs = rest.slice(sep + 1);
    if (!keyFile || !resolve(keyFile).startsWith(`${checked.home}/`)) {
      process.stderr.write(`refused: key file "${keyFile ?? ''}" must live inside synthetic home "${checked.home}"\n`);
      return 2;
    }
    const store = fileOwnerStore(keyFile);
    const io = liveStreamIo(checked.home);
    return await runRemoteMain(remoteArgs, io, {
      home: checked.home,
      now: () => new Date(),
      ownerSeatStore: store,
    });
  }

  process.stderr.write(`unknown command: ${cmd ?? '(none)'}\n`);
  return 2;
}

const code = await main();
process.exit(code);
