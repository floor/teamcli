import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { machineConfigDir } from '../daemon/paths.ts';
import { verifyLeadEnvelope, type LeadEnvelope, type LeadReceiver } from './lead.ts';

export const REMOTE_LEAD_RULE = 'a placed team lead on another machine of the entity';

export function leadInboxId(machine: string, id: string): string {
  const hex = createHash('sha256').update(`lead-message\0${machine}\0${id}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-b${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function leadOriginPath(home: string, id: string): string {
  return join(machineConfigDir(home), 'remote-main-inbox', `lead-${id}.json`);
}

/** Revalidates the remote signature before any caller treats the origin as authority. */
export function readLeadOrigin(home: string, id: string, route: LeadReceiver): LeadEnvelope | null {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  try {
    const raw = JSON.parse(readFileSync(leadOriginPath(home, id), 'utf8')) as unknown;
    const verified = verifyLeadEnvelope(raw, route);
    if (!verified.ok) return null;
    const { machine, id: remoteId } = verified.message.payload;
    return leadInboxId(machine, remoteId) === id ? verified.message : null;
  } catch {
    return null;
  }
}
