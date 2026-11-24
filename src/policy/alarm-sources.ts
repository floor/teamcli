// The `alarm-sources` policy in force for an entity: the machines whose alarm outbox this machine
// pulls for the entity's orchestrator (FLO-1529). Entity-level only, from signed declarations; an
// expired one is unset, as everywhere in the chain. No declaration: no machine, nothing pulled.
import { parseAlarmSourcesValue, type AlarmSource } from '../settings/alarm-sources.ts';
import { readEntityPolicySource } from './sources.ts';
import { normalizePolicyName, type Policy } from './types.ts';

export type AlarmSourcesResolution = { ok: true; nodes: AlarmSource[] } | { ok: false; why: string };

export function resolveAlarmSources(home: string, entity: string, now: Date = new Date()): AlarmSourcesResolution {
  const source = readEntityPolicySource(home, entity);
  if (!source.ok) return { ok: false, why: source.why };
  for (const policy of source.policies) {
    if (normalizePolicyName(policy.name) !== 'alarm-sources') continue;
    if (!isSigned(policy) || expired(policy, now)) continue;
    const parsed = parseAlarmSourcesValue(policy.value);
    if (parsed === null) return { ok: false, why: `entity "${entity}": alarm-sources has an unreadable value` };
    return { ok: true, nodes: parsed };
  }
  return { ok: true, nodes: [] };
}

function isSigned(policy: Policy): boolean {
  return policy.setter !== null || policy.signature !== undefined;
}

function expired(policy: Policy, now: Date): boolean {
  if (!policy.expiry) return false;
  const at = Date.parse(policy.expiry);
  return Number.isFinite(at) && at <= now.getTime();
}
