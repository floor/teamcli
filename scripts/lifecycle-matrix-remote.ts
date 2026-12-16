// Synthetic peer helper for scripts/lifecycle-matrix.py.
// Keeps all synthetic keys, policies, and remote-main records strictly inside the
// throwaway scratch homes; never reads the machine's credential store or live home.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'setup-local-policy') {
    const [home, entity, alarmValue] = rest;
    if (!home || !entity || !alarmValue) {
      process.stderr.write('usage: setup-local-policy <home> <entity> <alarm-sources-value>\n');
      return 2;
    }
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    keyOf(home);
    const written = writePolicySet(
      home,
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
    const [home, entity, seatAddr, fromMachine, keyFile] = rest;
    if (!home || !entity || !seatAddr || !fromMachine || !keyFile) {
      process.stderr.write('usage: setup-peer <home> <entity> <seat@team> <from-machine> <key-file>\n');
      return 2;
    }
    const now = new Date();
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    keyOf(home);
    const store = fileOwnerStore(keyFile);
    const made = registerOwnerSeat(home, { team: entity, signer: 'matrix-signer' }, store);
    if (!made.ok) {
      process.stderr.write(`registerOwnerSeat failed: ${made.why}\n`);
      return 1;
    }
    const accepted = acceptOwnerSigner(home, entity, 'matrix-signer');
    if (!accepted.ok) {
      process.stderr.write(`acceptOwnerSigner failed: ${accepted.why}\n`);
      return 1;
    }
    const resolvedFrom = fromMachine === 'auto' ? defaultMachineName() : fromMachine;
    const words = ['allow', '--entity', entity, '--seat', seatAddr, '--from-machine', resolvedFrom];
    const askIo = captureIo(home, { kind: 'owner-no-tty' });
    const pendingStore: OwnerSeatKeyStore = { ...store, available: () => false };
    const askCode = await runRemoteMain([...words, '--request'], askIo, {
      home,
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
    const approved = approveOwnerAction(home, id, 'oui', store, now);
    if (!approved.ok) {
      process.stderr.write(`approveOwnerAction failed: ${approved.why}\n`);
      return 1;
    }
    const commitIo = captureIo(home, { kind: 'owner-no-tty' });
    const commitCode = await runRemoteMain([...words, '--approval', id], commitIo, {
      home,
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
    const [home, ...daemonArgs] = rest;
    if (!home || daemonArgs.length === 0) {
      process.stderr.write('usage: daemon <home> <daemon-args...>\n');
      return 2;
    }
    const io: Io = {
      cwd: home,
      env: { ...process.env },
      stdinIsTTY: false,
      caller: { kind: 'owner' },
      stdout: (text: string) => { process.stdout.write(text); },
      stderr: (text: string) => { process.stderr.write(text); },
    };
    return await runDaemon(daemonArgs, io, { home });
  }

  if (cmd === 'run') {
    const sep = rest.indexOf('--');
    if (sep < 2) {
      process.stderr.write('usage: run <home> <key-file> -- <remote-main-args...>\n');
      return 2;
    }
    const [home, keyFile] = rest.slice(0, sep);
    const remoteArgs = rest.slice(sep + 1);
    if (!home || !keyFile) return 2;
    const store = fileOwnerStore(keyFile);
    const io = liveStreamIo(home);
    return await runRemoteMain(remoteArgs, io, {
      home,
      now: () => new Date(),
      ownerSeatStore: store,
    });
  }

  process.stderr.write(`unknown command: ${cmd ?? '(none)'}\n`);
  return 2;
}

const code = await main();
process.exit(code);
