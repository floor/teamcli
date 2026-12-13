/** Strict spec-only dialog envelope. Shared by bus ingestion and the hub poster so a signed
 * record accepted by one cannot grow fields or change meaning on its way to the other. */
export function dialogPayloadAllowed(p: Record<string, unknown>): boolean {
  const fields = new Set(['v', 'seq', 'ts', 'kind', 'session', 'record_id', 'entity', 'project',
    'seat', 'role', 'dialog_class', 'scope_match', 'target_path', 'question_summary', 'blocked_since', 'attempt']);
  const clean = (value: unknown, cap: number) => typeof value === 'string' && value.length > 0
    && value.length <= cap && !/[\x00-\x1f\x7f-\x9f]/.test(value);
  return !Object.keys(p).some(key => !fields.has(key)) && Buffer.byteLength(JSON.stringify(p)) <= 16_384
    && clean(p.entity, 256) && clean(p.project, 256) && clean(p.seat, 256) && clean(p.role, 256)
    && ['permission', 'folder-trust', 'owner-reserved', 'other'].includes(String(p.dialog_class))
    && ['project', 'vault', 'outside', 'unknown'].includes(String(p.scope_match))
    && (p.target_path === null || clean(p.target_path, 4096))
    && clean(p.question_summary, 2048) && typeof p.blocked_since === 'string' && Number.isFinite(Date.parse(p.blocked_since))
    && Number.isSafeInteger(p.attempt) && (p.attempt as number) > 0;
}
