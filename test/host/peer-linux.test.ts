// The send host's Linux peer reader (rfc-bus-send-server §2.3): the peer from `SO_PEERCRED`, its
// parent, start, uids and folder from `/proc`, and confinement from its namespaces and seccomp.
// A system stand-in plays libc and `/proc`; one test, on Linux only, starts the real host with the
// reader the platform binds, which failed there with "the kernel peer reader cannot be bound here".
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tryHost } from '../../src/host/client.ts';
import { linuxPeerReader, peerReader, type LinuxSystem } from '../../src/host/peer.ts';
import { startSendHost, type SendHost } from '../../src/host/server.ts';

const PID = 4242;
const NS = { user: 'user:[4026531837]', mnt: 'mnt:[4026531841]', pid: 'pid:[4026531836]', net: 'net:[4026531840]', ipc: 'ipc:[4026531839]', uts: 'uts:[4026531838]' };

function ucred(pid: number, uid: number): Uint8Array {
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, pid, true);
  view.setUint32(4, uid, true);
  view.setUint32(8, 1000, true);
  return bytes;
}

function status(uid: string, seccomp = '0'): string {
  return `Name:\tteam\nState:\tS (sleeping)\nPid:\t${String(PID)}\nPPid:\t77\nUid:\t${uid}\nGid:\t1000\t1000\t1000\t1000\nNoNewPrivs:\t0\nSeccomp:\t${seccomp}\n`;
}

type World = { files: Record<string, string>; links: Record<string, string>; cred: Uint8Array | null };

function world(): World {
  const links: Record<string, string> = { [`/proc/${String(PID)}/cwd`]: '/home/floor/teamtest' };
  for (const [space, id] of Object.entries(NS)) {
    links[`/proc/${String(PID)}/ns/${space}`] = id;
    links[`/proc/self/ns/${space}`] = id;
  }
  return {
    cred: ucred(PID, 1000),
    links,
    files: {
      // A command name holding a parenthesis and spaces: the fields start after the last `)`.
      [`/proc/${String(PID)}/stat`]: `${String(PID)} (team (x) y) S 77 4242 77 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 987654 1000 100 0`,
      [`/proc/${String(PID)}/status`]: status('1000\t1000\t1000\t1000'),
      '/proc/self/status': status('1000\t1000\t1000\t1000'),
    },
  };
}

function system(at: World): LinuxSystem {
  return {
    peerCred: () => at.cred,
    readText: (path) => at.files[path] ?? null,
    readLink: (path) => at.links[path] ?? null,
  };
}

describe('the Linux peer reader', () => {
  test('credentials: the pid and uid of the struct ucred', () => {
    const at = world();
    expect(linuxPeerReader(system(at)).credentials(9)).toEqual({ pid: PID, uid: 1000 });
    at.cred = ucred(1, 1000);
    expect(linuxPeerReader(system(at)).credentials(9)).toBeNull();
    at.cred = null;
    expect(linuxPeerReader(system(at)).credentials(9)).toBeNull();
    at.cred = new Uint8Array(8);
    expect(linuxPeerReader(system(at)).credentials(9)).toBeNull();
  });

  test('process: parent and start from stat past the command name, uid from status', () => {
    const at = world();
    expect(linuxPeerReader(system(at)).process(PID)).toEqual({ ppid: 77, uid: 1000, startSec: 987654n, startUsec: 0n });
  });

  test('process: a set-uid process, another pid\'s stat, or an unreadable file is not read', () => {
    const setuid = world();
    setuid.files[`/proc/${String(PID)}/status`] = status('1000\t0\t0\t0');
    expect(linuxPeerReader(system(setuid)).process(PID)).toBeNull();
    const other = world();
    other.files[`/proc/${String(PID)}/stat`] = other.files[`/proc/${String(PID)}/stat`]!.replace(/^4242/, '4243');
    expect(linuxPeerReader(system(other)).process(PID)).toBeNull();
    const gone = world();
    delete gone.files[`/proc/${String(PID)}/stat`];
    expect(linuxPeerReader(system(gone)).process(PID)).toBeNull();
    expect(linuxPeerReader(system(world())).process(1)).toBeNull();
  });

  test('cwd: the link, never a deleted folder or a non-path', () => {
    const at = world();
    expect(linuxPeerReader(system(at)).cwd(PID)).toBe('/home/floor/teamtest');
    at.links[`/proc/${String(PID)}/cwd`] = '/home/floor/gone (deleted)';
    expect(linuxPeerReader(system(at)).cwd(PID)).toBeNull();
    delete at.links[`/proc/${String(PID)}/cwd`];
    expect(linuxPeerReader(system(at)).cwd(PID)).toBeNull();
  });

  test('confined: the host\'s own namespaces and no extra seccomp filter is not confined', () => {
    expect(linuxPeerReader(system(world())).confined(PID)).toBe(false);
  });

  for (const space of Object.keys(NS)) {
    test(`confined: another ${space} namespace, or one that cannot be read`, () => {
      const other = world();
      other.links[`/proc/${String(PID)}/ns/${space}`] = `${space}:[1]`;
      expect(linuxPeerReader(system(other)).confined(PID)).toBe(true);
      const unread = world();
      delete unread.links[`/proc/${String(PID)}/ns/${space}`];
      expect(linuxPeerReader(system(unread)).confined(PID)).toBe(true);
    });
  }

  test('confined: a seccomp filter the host does not run under; the same filter as the host is not', () => {
    const filtered = world();
    filtered.files[`/proc/${String(PID)}/status`] = status('1000\t1000\t1000\t1000', '2');
    expect(linuxPeerReader(system(filtered)).confined(PID)).toBe(true);
    filtered.files['/proc/self/status'] = status('1000\t1000\t1000\t1000', '2');
    expect(linuxPeerReader(system(filtered)).confined(PID)).toBe(false);
    const unread = world();
    delete unread.files[`/proc/${String(PID)}/status`];
    expect(linuxPeerReader(system(unread)).confined(PID)).toBe(true);
  });
});

describe('the send host on Linux', () => {
  let base = '';
  let host: SendHost | null = null;
  afterEach(async () => {
    await host?.close('test');
    host = null;
    if (base !== '') rmSync(base, { recursive: true, force: true });
    base = '';
  });
  const begin = async (reader: Parameters<typeof startSendHost>[0]['reader']): Promise<SendHost> => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'peer-linux-')));
    const cliEntry = join(base, 'cli.js');
    writeFileSync(cliEntry, '// a build\n');
    writeFileSync(join(base, 'build-id'), `${'a'.repeat(64)}\n`);
    host = await startSendHost({
      home: base, cliEntry, main: async () => 0, ownEnv: {}, socketPath: join(base, 'h.sock'),
      ...(reader === undefined ? {} : { reader }),
    });
    return host;
  };

  test('starts with the Linux reader', async () => {
    expect((await begin(linuxPeerReader(system(world())))).path).toBe(join(base, 'h.sock'));
  });

  test.skipIf(process.platform !== 'linux')('the platform binds a reader, and the host starts with it', async () => {
    const bound = peerReader();
    expect(bound).not.toBeNull();
    expect(bound!.process(process.pid)?.uid).toBe(process.getuid!());
    expect(bound!.cwd(process.pid)).toBe(realpathSync(process.cwd()));
    expect(bound!.confined(process.pid)).toBe(false);
    expect((await begin(undefined)).path).toBe(join(base, 'h.sock'));
  });

  test.skipIf(process.platform !== 'linux')('a real client over the real socket is proven from the kernel and served', async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'peer-linux-')));
    const cliEntry = join(base, 'cli.js');
    writeFileSync(cliEntry, '// a build\n');
    writeFileSync(join(base, 'build-id'), `${'a'.repeat(64)}\n`);
    let runs = 0;
    host = await startSendHost({
      home: base, cliEntry, ownEnv: {}, socketPath: join(base, 'h.sock'),
      main: async (_argv, io) => { runs += 1; io.stdout('served\n'); return 0; },
      callerSources: () => ({
        ancestors: () => [{ pid: 101, name: 'claude' }, { pid: 100, name: 'herdr' }],
        agents: () => [{ name: 'builder', pane: 'w1:p1', agent: 'claude', workspace: 'w1', status: 'idle' as const, cwd: null }],
        paneRootPid: () => 101, env: { HERDR_PANE_ID: 'w1:p1' }, stdinIsTTY: false,
      }),
    });
    // This process is the client: same uid, same namespaces, its own folder named.
    const outcome = await tryHost({
      argv: ['send', 'lead', 'hi'], cwd: realpathSync(process.cwd()), env: {}, tty: { stdin: false, stdout: false, stderr: false },
      cliEntry, socketPath: join(base, 'h.sock'), connectWindowMs: 2_000,
    });
    expect(outcome).toEqual({ kind: 'ran', code: 0, stdout: 'served\n', stderr: '' });
    expect(runs).toBe(1);
  });
});
