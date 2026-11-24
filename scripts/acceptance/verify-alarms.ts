// Acceptance check (scripts/acceptance/lead-everyday.sh, point 7): the waiting alarms in this
// machine's outbox whose id starts with a prefix, each verified against this machine's alarm key.
// Prints one line per alarm: `<id> <verified|NOT VERIFIED>`. Exit 0 always; the caller counts.
//
//   bun scripts/acceptance/verify-alarms.ts <id-prefix>
import { createPublicKey } from 'node:crypto';
import { alarmPublicKeyPem, verifyAlarm, waitingAlarms } from '../../src/alarms/outbox.ts';

const prefix = process.argv[2] ?? '';
const home = process.env.HOME ?? '';
const key = createPublicKey(alarmPublicKeyPem(home));
for (const alarm of waitingAlarms(home)) {
  if (!alarm.payload.id.startsWith(prefix)) continue;
  console.log(`${alarm.payload.id} ${verifyAlarm(alarm, key) ? 'verified' : 'NOT VERIFIED'}`);
}
