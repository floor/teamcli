/** The lifecycle operations an owner can grant to a placed seat. */
export const PLACED_SEAT_GRANT_OPS = [
  'init', 'up', 'add', 'remove', 'restart', 'queues-prove', 'queues-activate',
] as const;
export type PlacedSeatGrantOp = typeof PLACED_SEAT_GRANT_OPS[number];

export const PLACED_SEAT_GRANT_ACTION = 'team-placed-seat-grant';
export const PLACED_SEAT_GRANT_ID = /^sg_[0-9a-f]{24}$/;

export type PlacedSeatIdentity = {
  entity: string;
  team: string;
  agent: string;
  session: string;
  pane: string;
  seat: string;
  process: { pid: number; started: number };
};

export type PlacedGrantTerms = {
  subject: PlacedSeatIdentity;
  roots: readonly string[];
  ops: readonly PlacedSeatGrantOp[];
  expires: string | null;
  local?: { machine: string; account: string };
};

export function parseSeatGrantOps(input: string): PlacedSeatGrantOp[] | null {
  const ops = input.split(',');
  if (new Set(ops).size !== ops.length || ops.some(op => !PLACED_SEAT_GRANT_OPS.some(known => op === known))) return null;
  return PLACED_SEAT_GRANT_OPS.filter(op => ops.includes(op));
}

/** Request shorthand is expanded before signing. Persisted grants only accept explicit ops. */
export function requestedSeatGrantOps(input: string): PlacedSeatGrantOp[] | null {
  if (input === 'all') return [...PLACED_SEAT_GRANT_OPS];
  return parseSeatGrantOps(input.split(',').flatMap(op => op === 'queues' ? ['queues-prove', 'queues-activate'] : [op]).join(','));
}

export function matchesPlacedSeat(signed: PlacedSeatIdentity, live: PlacedSeatIdentity): boolean {
  return signed.entity === live.entity && signed.team === live.team && signed.agent === live.agent
    && signed.session === live.session && signed.pane === live.pane && signed.seat === live.seat
    && signed.process.pid === live.process.pid && signed.process.started === live.process.started;
}

export function grantTermsLive(grant: PlacedGrantTerms, now: Date): boolean {
  return grant.expires === null || Date.parse(grant.expires) > now.getTime();
}

/** One canonical spelling shared by the card, spend, and later permission checks. */
export function placedGrantWords({ subject, roots, ops, expires, local }: PlacedGrantTerms): string[] {
  return ['placed-seat', subject.entity, subject.team, subject.agent, subject.session, subject.pane, subject.seat,
    String(subject.process.pid), String(subject.process.started), ops.join(','), expires ?? 'never', JSON.stringify(roots),
    ...(local === undefined ? [] : ['mac', local.machine, local.account])];
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
export function isGrantExpiry(value: string): boolean {
  if (!ISO.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === (value.length === 20 ? value.replace('Z', '.000Z') : value);
}

export function parsePlacedGrantWords(words: readonly string[]): PlacedGrantTerms | null {
  const [form, entity, team, agent, session, pane, seat, pid, started, rawOps, expires, rawRoots, platform, machine, account] = words;
  if ((words.length !== 12 && words.length !== 15) || form !== 'placed-seat' || !entity || !/^[a-z0-9][a-z0-9-]*$/.test(entity)
    || !team || !/^[0-9a-f]{12}$/.test(team) || !agent || !/^agt_[0-9a-f]{12}$/.test(agent)
    || !session || !pane || !seat || [session, pane, seat].some(word => /[\x00-\x1f\x7f]/.test(word))
    || !pid || !started || !/^[1-9][0-9]*$/.test(pid) || !/^[1-9][0-9]*$/.test(started)
    || !Number.isSafeInteger(Number(pid)) || !Number.isSafeInteger(Number(started))
    || !rawOps || !expires || (expires !== 'never' && !isGrantExpiry(expires))) return null;
  const local = words.length === 15 && platform === 'mac' && machine && /^[0-9a-f]{32}$/.test(machine)
    && account && /^[a-z_][a-z0-9_-]{0,31}$/.test(account) ? { machine, account } : undefined;
  if (words.length === 15 && local === undefined) return null;
  const ops = parseSeatGrantOps(rawOps);
  if (ops === null || ops.join(',') !== rawOps || rawRoots === undefined) return null;
  let roots: unknown;
  try { roots = JSON.parse(rawRoots); } catch { return null; }
  if (!Array.isArray(roots) || roots.length === 0 || !roots.every((root): root is string => typeof root === 'string'
    && root.startsWith('/') && !/[\x00-\x1f\x7f]/.test(root))
    || JSON.stringify([...new Set(roots)].sort()) !== rawRoots) return null;
  return {
    subject: { entity, team, agent, session, pane, seat, process: { pid: Number(pid), started: Number(started) } },
    roots, ops,
    expires: expires === 'never' ? null : expires,
    ...(local === undefined ? {} : { local }),
  };
}
