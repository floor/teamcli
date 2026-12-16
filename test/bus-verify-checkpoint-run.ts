// The reading side of the cross-process signed-history verification scenes in
// bus-verify-checkpoint.test.ts: a fresh process holds no in-memory offset cache yet, so any
// trusted shortcut comes from persisted `.seal.json` / `.index.jsonl` sidecars alone (or falls
// back to full raw verification). Prints one JSON line on stdout.
import { readEvents, readEventsFromCursor } from '../src/bus/log.ts';

const [root, home, cursorArg] = process.argv.slice(2);
if (root === undefined || home === undefined) {
  throw new Error('usage: bus-verify-checkpoint-run.ts <root> <home> [cursorSeq]');
}

if (cursorArg !== undefined) {
  const cursor = Number(cursorArg);
  const read = readEventsFromCursor('acme', root, home, cursor);
  console.log(
    JSON.stringify(
      read.ok && read.kind === 'events'
        ? {
            ok: true,
            kind: read.kind,
            full: read.full,
            checked: read.checked,
            unverified: read.unverified,
            seqs: read.events.map((event) => event.payload.seq),
            ids: read.events.map((event) => event.payload.record_id),
          }
        : read.ok
          ? { ok: true, kind: read.kind }
          : { ok: false, reason: read.reason },
    ),
  );
  process.exit(0);
}

const read = readEvents('acme', root, home);
console.log(
  JSON.stringify(
    read.ok
      ? {
          ok: true,
          full: read.full,
          checked: read.checked,
          unverified: read.unverified,
          seqs: read.events.map((event) => event.payload.seq),
          ids: read.events.map((event) => event.payload.record_id),
        }
      : { ok: false, reason: read.reason },
  ),
);
