import { constants, closeSync, fstatSync, lstatSync, readFileSync } from 'node:fs';
import { openSync } from '../host/guarded-fs.ts';
import { join } from 'node:path';
import { isEntityName } from '../file/sections/entity.ts';
import type { LeadReceiver } from './lead.ts';
import type { LeadLink } from './lead-exchange.ts';

const DIR = '/etc/teamcli/lead-routes';
const MACHINE = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const KEY = /^[0-9a-f]{64}$/;
const TARGET = /^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export type LeadMachineConfig = {
  home: string;
  incoming: LeadReceiver;
  outgoing: LeadReceiver;
  link?: LeadLink;
};

/** Provisioned by the machine administrator, outside the seat account's writable tree.
 * The Mac's target is optional on the passive end. The receiving SSH command also checks
 * the existing owner-signed remote-main record before serving the route. */
export function readLeadMachineConfig(uid: number): LeadMachineConfig | null {
  try {
    for (const dir of ['/etc/teamcli', DIR]) {
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0) return null;
    }
    const fd = openSync(join(DIR, `acct-${uid}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
    let raw: Record<string, unknown>;
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0 || info.size > 4096) return null;
      raw = JSON.parse(readFileSync(fd, 'utf8')) as typeof raw;
    } finally { closeSync(fd); }
    const { home, entity, machine, peer, local_key, peer_key, ssh, seat, team } = raw;
    if (typeof home !== 'string' || !home.startsWith('/') || lstatSync(home).uid !== uid
      || typeof entity !== 'string' || !isEntityName(entity)
      || typeof machine !== 'string' || !MACHINE.test(machine) || typeof peer !== 'string' || !MACHINE.test(peer) || peer === machine
      || typeof local_key !== 'string' || !KEY.test(local_key) || typeof peer_key !== 'string' || !KEY.test(peer_key) || peer_key === local_key) return null;
    const incoming = { entity, pin: peer_key, fromMachine: peer, localMachine: machine };
    const outgoing = { entity, pin: local_key, fromMachine: machine, localMachine: peer };
    if (ssh === undefined) return { home, incoming, outgoing };
    if (typeof ssh !== 'string' || !TARGET.test(ssh) || typeof seat !== 'string' || !NAME.test(seat)
      || typeof team !== 'string' || !NAME.test(team)) return null;
    return { home, incoming, outgoing, link: {
      ownerRoute: { entity, machine, seat, team }, target: ssh,
      peerMachine: peer, peerPin: peer_key, localPin: local_key,
    } };
  } catch {
    return null;
  }
}
