// The one canonical serialization of a team/registry record: `team-record-c14n-v1`. FROZEN.
//
// A signature over a team covers these bytes, never the text of a file, so how a source orders
// its keys, indents, quotes or comments cannot change what is signed. Changing any rule below
// changes signed bytes and invalidates every signature: a change is a new version with a new
// tag, never an edit of this one. `test/file/canonical-record.test.ts` holds the golden fixture.
//
// The rules, applied recursively:
//   1. Encoding: UTF-8, no BOM, no whitespace between tokens, no trailing newline.
//   2. Objects: plain objects only (a Date, Map, class instance or symbol key is an error). Keys
//      are NFC-normalized and sorted by Unicode code point; two keys that normalize to the same
//      string are an error. A member whose value is `undefined` is omitted, so an absent field
//      and an `undefined` one encode the same.
//   3. Arrays: order is kept (it is meaning: seats, scopes, rules). An `undefined` element is an
//      error, never silently `null`.
//   4. `null` is kept as `null`; it is distinct from an omitted member.
//   5. Strings: NFC-normalized, then JSON-escaped as `JSON.stringify` does (", \\ and controls
//      escaped, `\u00XX` lowercase hex for controls without a short form; everything else
//      literal). A lone surrogate is an error: it has no UTF-8 form.
//   6. Numbers: finite only (NaN and ±Infinity are errors); `-0` is `0`; otherwise the
//      ECMAScript shortest round-trip form (`3`, not `3.0`; `0.5`; `1e+21`).
//   7. Booleans: `true` / `false`. bigint, function and symbol values are errors.
//
// A team record is the validated `TeamFile` minus the fields that only say where the source
// wrote something (`seats[].line`): see `teamRecordOf`.

export const CANONICAL_RECORD_VERSION = 'team-record-c14n-v1';
export const CANONICAL_ENVELOPE_VERSION = 'team-envelope-c14n-v1';

/** Fields that record a position in the source text, not the team: dropped from a team record. */
const SEAT_SOURCE_FIELDS: readonly string[] = ['line'];

/** A UTF-16 surrogate without its pair: it has no UTF-8 form. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export class CanonicalRecordError extends Error {}

function fail(path: string, why: string): never {
  throw new CanonicalRecordError(`${path || '<root>'}: ${why}`);
}

function codePointCompare(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i]!.codePointAt(0) ?? 0) - (y[i]!.codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function encodeString(value: string, path: string): string {
  if (LONE_SURROGATE.test(value)) fail(path, 'a string with a lone surrogate has no UTF-8 form');
  return JSON.stringify(value.normalize('NFC'));
}

function encode(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return encodeString(value, path);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) fail(path, `the number ${value} is not finite`);
      return Object.is(value, -0) ? '0' : String(value);
    case 'object':
      break;
    default:
      fail(path, `a ${typeof value} has no canonical form`);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item, index) => {
        if (item === undefined) fail(`${path}[${index}]`, 'an array element is undefined');
        return encode(item, `${path}[${index}]`);
      })
      .join(',')}]`;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(path, 'only plain objects have a canonical form');
  if (Object.getOwnPropertySymbols(value).length) fail(path, 'a symbol key has no canonical form');
  const members = new Map<string, unknown>();
  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    if (member === undefined) continue;
    if (LONE_SURROGATE.test(key)) fail(path, 'a key with a lone surrogate has no UTF-8 form');
    const normal = key.normalize('NFC');
    if (members.has(normal)) fail(path, `two keys normalize to "${normal}"`);
    members.set(normal, member);
  }
  const keys = [...members.keys()].sort(codePointCompare);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(members.get(key), `${path}.${key}`)}`).join(',')}}`;
}

/** The canonical text of a record (rules above). Throws `CanonicalRecordError` on what has no form. */
export function canonicalRecord(value: unknown): string {
  if (value === undefined) fail('', 'the record is undefined');
  return encode(value, '');
}

/** The canonical bytes of a record: the UTF-8 of `canonicalRecord`. */
export function canonicalRecordBytes(value: unknown): Buffer {
  return Buffer.from(canonicalRecord(value), 'utf8');
}

/** A validated team as a record: the same value without the seats' source positions. Empty
 *  messaging and alsoIn, and later watch keys at their arrival defaults, are loaded values for
 *  omitted words; leave them out so old files keep their frozen record bytes. Non-default
 *  declarations keep their meaning. Pure. */
export function teamRecordOf(team: { seats?: readonly object[] } & Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...team };
  const messaging = copy.messaging;
  if (messaging !== null && typeof messaging === 'object' && !Array.isArray(messaging) && Object.keys(messaging).length === 0) {
    delete copy.messaging;
  }
  if (Array.isArray(copy.alsoIn) && copy.alsoIn.length === 0) delete copy.alsoIn;
  const watch = copy.watch;
  if (watch !== null && typeof watch === 'object' && !Array.isArray(watch)
    && (Object.getPrototypeOf(watch) === Object.prototype || Object.getPrototypeOf(watch) === null)) {
    const projected: Record<string, unknown> = { ...watch };
    // These are the defaults when the keys arrived, not whatever a later reader defaults to.
    if (projected.leadUnreadAfter === 180) delete projected.leadUnreadAfter;
    if (projected.watchStartLimit === 120) delete projected.watchStartLimit;
    if (projected.childLateLimit === 30) delete projected.childLateLimit;
    copy.watch = projected;
  }
  if (!Array.isArray(copy.seats)) return copy;
  return {
    ...copy,
    seats: (copy.seats as readonly object[]).map((seat) =>
      Object.fromEntries(Object.entries(seat)
        .filter(([key]) => !SEAT_SOURCE_FIELDS.includes(key) && key !== 'cwdDefaulted')
        // A seat folder the file did not write is a loaded default: the record keeps the `.`
        // the file implies, so approvals signed before the seat folder existed still verify.
        .map(([key, value]) => (key === 'cwd' && (seat as { cwdDefaulted?: true }).cwdDefaulted === true ? [key, '.'] : [key, value]))),
    ),
  };
}

/** Whether a seat stanza belongs in the owner-signed envelope: the orchestrator seat, every
 *  human seat, and any seat carrying owner-reserved privileges (`reach`, `cwdOutside`). */
export function isProtectedEnvelopeSeat(seat: Record<string, unknown>, orchestrator: unknown): boolean {
  if (typeof orchestrator === 'string' && seat.name === orchestrator) return true;
  if (seat.human === true) return true;
  if (seat.reach !== undefined) return true;
  if (seat.cwdOutside === true) return true;
  return false;
}

/** The owner-signed team envelope (`team-envelope-c14n-v1`): every owner-reserved top-level
 *  field (excluding lead-managed `operator`) plus only protected seat stanzas. Adding, removing,
 *  swapping ordinary non-orchestrator agent seats, or reassigning `operator` leaves these bytes
 *  identical. Policies stay included: existing Format 3 signatures cover these exact bytes. Pure. */
export function teamEnvelopeOf(team: { seats?: readonly object[] } & Record<string, unknown>): Record<string, unknown> {
  const { operator: _operator, ...record } = teamRecordOf(team);
  if (!Array.isArray(record.seats)) return record;
  const orchestrator = record.orchestrator;
  return {
    ...record,
    seats: (record.seats as readonly Record<string, unknown>[]).filter((seat) => isProtectedEnvelopeSeat(seat, orchestrator)),
  };
}


/** Live-versus-approved drift only. Policies have their own verification path, so changing
 * them must not require another envelope approval. Never use this projection to sign or verify
 * a Format 3 signature: that frozen contract is teamEnvelopeOf, including policies. */
export function teamEnvelopeForDriftOf(team: { seats?: readonly object[] } & Record<string, unknown>): Record<string, unknown> {
  const { policies: _policies, ...record } = teamEnvelopeOf(team);
  // OD-20261215-01: ordinary team-scope names do not require an owner card.
  // Only the drift comparison changes; the frozen signature projection still verifies
  // existing approvals. A written label mirrors the nickname before ·: preserve its
  // suffix and every model, effort, role and privilege field.
  return { ...record, seats: (record.seats as Record<string, unknown>[]).map(seat => {
    const { nickname: _nickname, ...stable } = seat;
    if (stable.labelWritten === true && typeof stable.label === 'string') {
      const separator = stable.label.indexOf('·');
      stable.label = separator < 0 ? '' : stable.label.slice(separator + 1).trim();
    }
    return stable;
  }) };
}
