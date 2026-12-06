import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, readFileSync } from 'node:fs';
import { chmodSync, openSync } from '../host/guarded-fs.ts';
import { dirname, join } from 'node:path';
import { currentCaller, readAncestors, standingOf } from '../caller.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { peerReader, type PeerReader } from '../host/peer.ts';
import { createExclusive } from '../queue/durable.ts';
import { readTeams } from '../registry/teams.ts';
import { serving, socketRuntime, type Conn } from '../runtime/bun-socket.ts';
import { leadKeyFingerprint, type LeadPlacement } from './lead.ts';
import { leadSignerSocket } from './lead-client.ts';
import { createLeadSeal, type LeadSignerRequest, type LeadSignerSetup } from './lead-signer.ts';
import { readLeadMachineConfig } from './lead-config.ts';

const LIMIT = 512 * 1024;
const TIMEOUT = 3_000;

function requestOf(value: unknown): LeadSignerRequest | null {
  if (value === null || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.body !== 'string') return null;
  if (raw.kind === 'reply' && typeof raw.id === 'string') return { kind: 'reply', id: raw.id, body: raw.body };
  if (raw.kind !== 'send' || typeof raw.to !== 'string' || (raw.subject !== undefined && typeof raw.subject !== 'string')) return null;
  return { kind: 'send', to: raw.to, body: raw.body, ...(raw.subject === undefined ? {} : { subject: raw.subject }) };
}

function place(home: string, entity: string, machine: string, pid: number): LeadPlacement | null {
  const ancestry = readAncestors(pid);
  if (ancestry === null) return null;
  const placed: LeadPlacement[] = [];
  for (const team of Object.values(readTeams(home))) {
    if (team.entity !== entity || team.lifecycle !== 'running') continue;
    const leads = team.roster.filter((entry) => entry.leads === true);
    if (leads.length !== 1) continue;
    const caller = currentCaller({ env: {}, stdinIsTTY: false }, team.session, { ancestors: () => ancestry, home });
    if (caller.kind !== 'seat' || caller.session !== team.session || caller.name !== leads[0]?.seat) continue;
    const at = standingOf(join(team.root, '.agents'), team.session, caller);
    if (at.recordedPane === undefined || at.recordedPane !== caller.pane) continue;
    const loaded = readTeamConfigForMail(team.root, { home });
    if (!loaded.ok || loaded.root !== team.root || loaded.team.session !== team.session
      || loaded.team.entity !== entity || loaded.team.project !== team.project || loaded.team.orchestrator !== caller.name) continue;
    placed.push({ entity, machine, team: team.project, seat: caller.name });
  }
  return placed.length === 1 ? placed[0]! : null;
}

/** Separate host process. The private key stays in this process and its own protected files.
 * The socket request carries a draft only; the kernel reports the source account and process. */
function signerAccount(sourceUid: number): { uid: number; path: string } {
  const signerUid = process.getuid?.();
  if (signerUid === undefined || signerUid === sourceUid || sourceUid === 0) throw new Error('an isolated host signer is required');
  const path = leadSignerSocket(sourceUid);
  const root = lstatSync(dirname(dirname(path)));
  const directory = lstatSync(dirname(path));
  if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0
    || !directory.isDirectory() || directory.uid !== signerUid || (directory.mode & 0o022) !== 0) {
    throw new Error('the lead signer socket directory is not host-owned');
  }
  return { uid: signerUid, path };
}

export function startLeadSignerServer(input: LeadSignerSetup & { sourceUid: number; reader?: PeerReader }) {
  const { path } = signerAccount(input.sourceUid);
  const reader = input.reader ?? peerReader();
  if (reader === null) throw new Error('the signer kernel peer reader could not be bound');
  const seal = createLeadSeal(input);
  const identity = (socket: Conn) => {
    const peer = socket.fd === null ? null : reader.credentials(socket.fd);
    if (peer === null || peer.uid !== input.sourceUid) return null;
    const process = reader.process(peer.pid);
    return process?.uid === input.sourceUid ? { pid: peer.pid, process } : null;
  };
  const Bun = socketRuntime();
  const listener = Bun.listen(serving(path, (socket) => {
    const first = identity(socket);
    const unchanged = () => {
      const current = identity(socket);
      return first !== null && current !== null && current.pid === first.pid
        && current.process.ppid === first.process.ppid && current.process.startSec === first.process.startSec
        && current.process.startUsec === first.process.startUsec;
    };
    let data = '';
    let bytes = 0;
    let answered = false;
    socket.setTimeout(TIMEOUT, () => socket.destroy());
    const answer = (value: ReturnType<typeof seal>) => {
      answered = true;
      socket.end(`${JSON.stringify(value)}\n`);
    };
    return { text(chunk) {
      if (answered) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > LIMIT) { answered = true; socket.destroy(); return; }
      data += chunk;
      const end = data.indexOf('\n');
      if (end < 0) return;
      try {
        const request = requestOf(JSON.parse(data.slice(0, end)));
        if (request === null || first === null || !unchanged()) {
          answer({ ok: false, why: 'the lead signer could not verify the request or its kernel peer' });
          return;
        }
        const caller = place(input.home, input.outgoing.entity, input.outgoing.fromMachine, first.process.ppid);
        answer(seal(unchanged() ? caller : null, request));
      } catch {
        answer({ ok: false, why: 'the lead signer could not prove placement' });
      }
    } };
  }));
  try { chmodSync(path, 0o660); }
  catch (error) { listener.stop(true); throw error; }
  return listener;
}

/** The service account starts this with its own key file in a private directory. The seat
 * account cannot start it for itself or ask it to open a key at a path named in a request. */
export function startConfiguredLeadSigner(sourceUid: number, keyPath: string) {
  const key = readSignerKey(requireSignerKeyDirectory(sourceUid, keyPath), keyPath);
  const route = readLeadMachineConfig(sourceUid);
  if (route === null) throw new Error('the host-owned lead route is absent or unreadable');
  return startLeadSignerServer({ ...route, sourceUid, key, now: () => new Date() });
}

function requireSignerKeyDirectory(sourceUid: number, keyPath: string): number {
  const { uid } = signerAccount(sourceUid);
  if (!keyPath.startsWith('/')) throw new Error('an absolute private key path is required');
  const parent = lstatSync(dirname(keyPath));
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0) {
    throw new Error('the lead signer private directory is not exclusive to the service account');
  }
  return uid;
}

function readSignerKey(uid: number, keyPath: string) {
  const fd = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.size > 4096) {
      throw new Error('the lead key is not a private file of the service account');
    }
    return createPrivateKey(readFileSync(fd));
  } finally { closeSync(fd); }
}

/** Provision one host key, once. Private bytes stay inside the signer service account. */
export function prepareLeadSignerKey(sourceUid: number, keyPath: string): string {
  const uid = requireSignerKeyDirectory(sourceUid, keyPath);
  try { return leadKeyFingerprint(readSignerKey(uid, keyPath)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = generateKeyPairSync('ed25519').privateKey;
  const outcome = createExclusive(keyPath, key.export({ type: 'pkcs8', format: 'pem' }).toString());
  if (outcome === 'failed') throw new Error('the lead host key could not be created');
  return leadKeyFingerprint(readSignerKey(uid, keyPath));
}
