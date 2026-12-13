// Output only: never changes the signed projection, admission, or the record being written.
import { canonicalRecord, teamEnvelopeForDriftOf } from '../file/canonical-record.ts';
import type { TeamFile } from '../file/types.ts';
import { approvalStanding } from '../store/store.ts';

function noticeEnvelope(team: TeamFile): string {
  // Rules are lead-managed and explicitly excluded from this notice. This does not alter
  // Format 3 signing, verification or the existing drift/admission check for those fields.
  const { rules: _rules, ...envelope } = teamEnvelopeForDriftOf(team as unknown as Record<string, unknown> & { seats: object[] });
  return canonicalRecord(envelope);
}

/** Capture the notice before the write, while the old standing can still be verified.
 * Compare the two records, not just the new record against the standing: an unrelated
 * ordinary-seat edit must not claim responsibility for pre-existing envelope drift. */
export function configEnvelopeDriftNotice(
  home: string, root: string, before: TeamFile, after: TeamFile, applied: boolean,
): string | null {
  const standing = approvalStanding(root, home);
  if (standing.kind !== 'verified' || standing.record.approval.format !== 3) return null;
  if (noticeEnvelope(before) === noticeEnvelope(after)) return null;
  const entity = after.entity ?? before.entity ?? '<entity>';
  return applied
    ? `team config: envelope changed after approval; the standing needs a new owner envelope signature; next: team envelope sign --entity ${entity} --request\n`
    : `team config: applying this change will change the signed envelope; the standing will need a new owner envelope signature; next: team envelope sign --entity ${entity} --request\n`;
}
