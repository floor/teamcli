// Gated command-level routing for TalkyAI 0.0.2 carrier (Slice 1 Commit 3).
// Live routing activates ONLY when `TALKYAI_CARRIER=1` is set in the caller environment and the
// pinned hub advertises `protocol === 0` + `capabilities.tokenAuth && capabilities.secretGuard`.
// When `TALKYAI_CARRIER=1` is active and the hub is down or incompatible, commands fail closed
// with zero fallback to legacy legs. When unset, returns `null` immediately so existing legs stay live.
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readArgs } from '../args.ts';
import { judgeCallerIn } from '../caller.ts';
import type { Io } from '../io.ts';
import { logLine } from '../log.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { isLite } from '../lite.ts';
import { readState } from '../state.ts';
import type { TeamFile } from '../file/types.ts';
import {
  createTalkyCarrier,
  defaultTalkySocket,
  randomUUIDv7,
  readSeatEpoch,
  readSeatToken,
  registerSeatWithTalky,
  talkySeatAddress,
  tryTalkyCarrierAck,
  tryTalkyCarrierDrops,
  tryTalkyCarrierSend,
  writeSeatEpochFile,
} from './talky-carrier.ts';

const HEX64 = /^[0-9a-f]{64}$/;

export type TalkyCarrierContext = {
  home?: string;
  team?: { carrier?: string | null; entity?: string | null } | null;
  root?: string | null;
  env?: Record<string, string | undefined>;
};

function readCarrierFromFile(path: string): boolean | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    const c = raw.match(/^\s*carrier\s*:\s*["']?(talkyai|legacy)["']?\s*(?:#.*)?$/im);
    if (c?.[1]?.toLowerCase() === 'talkyai') return true;
    if (c?.[1]?.toLowerCase() === 'legacy') return false;
    const b = raw.match(/^\s*talkyai_carrier\s*:\s*(true|false)\s*(?:#.*)?$/im);
    if (b?.[1]?.toLowerCase() === 'true') return true;
    if (b?.[1]?.toLowerCase() === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

export function isTalkyCarrierEnvEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env.TALKYAI_CARRIER?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** Resolves whether TalkyAI carrier is active (env TALKYAI_CARRIER overrides team.yaml carrier). */
export function isTalkyCarrierEnabled(ctx: TalkyCarrierContext = {}): boolean {
  const env = ctx.env ?? process.env;
  const rawEnv = env.TALKYAI_CARRIER?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true') return true;
  if (rawEnv === '0' || rawEnv === 'false') return false;
  if (ctx.team?.carrier === 'talkyai') return true;
  if (ctx.team?.carrier === 'legacy') return false;
  if (ctx.root) {
    const fileFlag = readCarrierFromFile(join(ctx.root, '.agents', 'team.yaml'));
    if (fileFlag !== null) return fileFlag;
  }
  return false;
}

function readTokenFromEnvFile(env: Record<string, string | undefined>): string | undefined {
  const fromFile = env.TALKY_TOKEN_FILE?.trim();
  if (!fromFile || !existsSync(fromFile)) return undefined;
  try {
    const raw = readFileSync(fromFile, 'utf8').trim();
    if (HEX64.test(raw)) return raw;
  } catch { /* unreadable token file */ }
  return undefined;
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Identifies the declared seat proved by TALKY_TOKEN_FILE by matching its 64-hex token
 *  against the team's stored per-seat tokens (constant-time). TALKY_SEAT is never trusted. */
export function seatFromTokenFile(
  root: string,
  session: string,
  team: Pick<TeamFile, 'seats'>,
  env: Record<string, string | undefined>,
): string | null {
  const envToken = readTokenFromEnvFile(env);
  if (envToken === undefined) return null;
  for (const declared of team.seats) {
    const stored = readSeatToken(root, session, declared.name);
    if (stored !== null && tokensEqual(envToken, stored)) {
      return declared.name;
    }
  }
  return null;
}

export function bearerTokenForSeat(
  root: string,
  session: string,
  seat: string,
  env: Record<string, string | undefined>,
): string | undefined {
  const stored = readSeatToken(root, session, seat);
  if (seat !== 'terminal') {
    const fromFile = readTokenFromEnvFile(env);
    if (fromFile !== undefined && (stored === null || tokensEqual(fromFile, stored))) {
      return fromFile;
    }
  }
  return stored ?? undefined;
}

function callerSeatName(io: Io, root: string, team: TeamFile): string | null {
  if (io.caller?.kind === 'seat') return io.caller.name;
  try {
    const judged = judgeCallerIn(io, join(root, '.agents'), team);
    const placed = judged.caller;
    if (placed.kind === 'seat' && team.seats.some((s) => s.name === placed.name)) {
      return placed.name;
    }
  } catch { /* fall through to token-file proof */ }
  return null;
}

export function seatEpochOf(root: string, session: string, seat: string): number {
  try {
    const state = readState(join(root, '.agents'));
    const fromState = state.sessions[session]?.seats[seat]?.talky?.epoch;
    if (typeof fromState === 'number' && fromState > 0) return fromState;
  } catch { /* fall back to epoch sidecar */ }
  return readSeatEpoch(root, session, seat) ?? 1;
}

/** Resolves the seat's live epoch from the TalkyAI hub (`GET /v0/who`), caching it to the
 *  local epoch sidecar and falling back to `seatEpochOf` when the seat is absent or the hub
 *  cannot be reached. Keeps TeamCLI strictly off `/v0/join` (hooks own join). */
export async function resolveLiveSeatEpoch(input: {
  sockPath: string;
  root: string;
  session: string;
  team: string;
  seat: string;
  lite?: boolean;
}): Promise<number> {
  const address = talkySeatAddress(input.seat, input.team);
  try {
    const carrier = createTalkyCarrier(input.sockPath, { ...(input.lite === undefined ? {} : { lite: input.lite }) });
    const who = await carrier.who(address);
    if (who.ok) {
      const match = who.seats.find((row) => row.seat === address);
      if (match !== undefined && match.epoch > 0) {
        try { writeSeatEpochFile(input.root, input.session, input.seat, match.epoch); } catch { /* best effort */ }
        return match.epoch;
      }
    }
  } catch { /* fall back to recorded epoch */ }
  return seatEpochOf(input.root, input.session, input.seat);
}

async function resolveTalkyCaller(input: {
  sockPath: string;
  root: string;
  session: string;
  team: TeamFile;
  seatArg?: string;
  io: Io;
  home?: string;
}): Promise<
  | { ok: true; seat: string; epoch: number; bearerToken: string | undefined; lite: boolean }
  | { ok: false; why: string }
> {
  const lite = isLite({ home: input.home, root: input.root, env: input.io.env, team: input.team });
  const seat = input.seatArg
    ?? callerSeatName(input.io, input.root, input.team)
    ?? seatFromTokenFile(input.root, input.session, input.team, input.io.env)
    ?? (lite ? 'terminal' : input.team.orchestrator);
  const existingToken = bearerTokenForSeat(input.root, input.session, seat, input.io.env);
  if (lite && seat === 'terminal' && existingToken === undefined) {
    const reg = await registerSeatWithTalky({
      sockPath: input.sockPath,
      root: input.root,
      session: input.session,
      team: input.team.project,
      seat: 'terminal',
      cli: 'terminal',
      cwd: input.root,
      lite,
    });
    if (reg.kind !== 'registered') {
      return { ok: false, why: reg.kind === 'failed' ? reg.why : reg.reason };
    }
    return { ok: true, seat: 'terminal', epoch: reg.epoch, bearerToken: reg.token, lite };
  }
  return {
    ok: true,
    seat,
    epoch: await resolveLiveSeatEpoch({
      sockPath: input.sockPath,
      root: input.root,
      session: input.session,
      team: input.team.project,
      seat,
      lite,
    }),
    bearerToken: existingToken,
    lite,
  };
}

/** Carries an already-admitted send over the TalkyAI hub when the carrier is enabled.
 *  Callers must run all ordinary send gates (owner-reserved rules, envelope/approval standing,
 *  roster, admission, cycle=build / Work-Kind) before invoking this helper. */
export async function routeAdmittedSendViaTalky(input: {
  team: TeamFile;
  root: string;
  target: string;
  toAddr: string;
  text: string;
  io: Io;
  home?: string;
  seatArg?: string;
}): Promise<number | null> {
  if (!isTalkyCarrierEnabled({ home: input.home, env: input.io.env, team: input.team, root: input.root })) return null;
  const session = input.team.session;
  const sockPath = defaultTalkySocket(input.home, input.io.env);
  const caller = await resolveTalkyCaller({
    sockPath,
    root: input.root,
    session,
    team: input.team,
    seatArg: input.seatArg,
    io: input.io,
    home: input.home,
  });
  if (!caller.ok) {
    input.io.stderr(`team send: ${caller.why}\n`);
    return 1;
  }
  const { seat: senderSeat, epoch, bearerToken, lite } = caller;
  const fromAddr = talkySeatAddress(senderSeat, input.team.project);
  const messageId = randomUUIDv7();

  const res = await tryTalkyCarrierSend({
    sockPath,
    carrierRequired: true,
    from: fromAddr,
    epoch,
    messageId,
    to: input.toAddr,
    text: input.text,
    lite,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  if (res.kind !== 'sent') {
    const why = res.kind === 'refused' ? res.why : res.reason;
    input.io.stderr(`team send: ${why}\n`);
    return 1;
  }
  logLine(join(input.root, '.agents'), 'send', senderSeat, `${input.target}: delivered via talky (${res.messageId}, proven=${res.proven})`);
  input.io.stdout(`${input.target}: delivered (talky, id ${res.messageId}, proven=${res.proven})\n`);
  return 0;
}

export async function maybeRouteSendViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!isTalkyCarrierEnabled({ home, env: io.env, ...(loaded.ok ? { team: loaded.team, root: loaded.root } : {}) })) return null;
  const args = readArgs(argv, ['as', 'file', 'timeout'], ['wait', 'json']);
  if (args.error) {
    io.stderr(`team send: ${args.error}\n`);
    return 2;
  }
  const target = args.rest[0];
  const text = args.rest.slice(1).join(' ');
  if (!target || text.trim() === '') return null;
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const toAddr = target.includes('@') ? target : talkySeatAddress(target, team.project);
  return routeAdmittedSendViaTalky({
    team,
    root,
    target,
    toAddr,
    text,
    io,
    home,
    seatArg: args.values.as,
  });
}

export async function maybeRouteReplyViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!isTalkyCarrierEnabled({ home, env: io.env, ...(loaded.ok ? { team: loaded.team, root: loaded.root } : {}) })) return null;
  const args = readArgs(argv, [], ['close', 'json']);
  if (args.error) {
    io.stderr(`team reply: ${args.error}\n`);
    return 2;
  }
  const id = args.rest[0];
  const text = args.rest.slice(1).join(' ');
  if (!id || text.trim() === '') return null;
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const sockPath = defaultTalkySocket(home, io.env);
  const caller = await resolveTalkyCaller({ sockPath, root, session, team, io, home });
  if (!caller.ok) {
    io.stderr(`team reply: ${caller.why}\n`);
    return 1;
  }
  const { seat: senderSeat, epoch, bearerToken, lite } = caller;
  const fromAddr = talkySeatAddress(senderSeat, team.project);

  const carrier = createTalkyCarrier(sockPath, { lite });
  const health = await carrier.checkCapabilities();
  if (!health.ok) {
    io.stderr(`team reply: ${health.reason}\n`);
    return 1;
  }
  const hist = await carrier.history(fromAddr, epoch, bearerToken);
  if (!hist.ok) {
    io.stderr(`team reply: ${hist.message}\n`);
    return 1;
  }
  const original = hist.messages.find((m) => m.messageId === id || m.messageId.startsWith(id));
  if (!original) {
    io.stderr(`team reply: message ${id} not found on talky hub\n`);
    return 1;
  }
  const replyId = randomUUIDv7();
  const sent = await tryTalkyCarrierSend({
    sockPath,
    carrierRequired: true,
    from: fromAddr,
    epoch,
    messageId: replyId,
    to: original.from,
    text,
    replyTo: original.messageId,
    lite,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  if (sent.kind !== 'sent') {
    const why = sent.kind === 'refused' ? sent.why : sent.reason;
    io.stderr(`team reply: ${why}\n`);
    return 1;
  }
  await tryTalkyCarrierAck({
    sockPath,
    carrierRequired: true,
    seat: fromAddr,
    epoch,
    messageIds: [original.messageId],
    lite,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  logLine(join(root, '.agents'), 'reply', senderSeat, `${original.from}: replied via talky (${sent.messageId} -> ${original.messageId})`);
  io.stdout(`${original.from}: replied (talky, id ${sent.messageId})\n`);
  return 0;
}

export async function maybeRouteAckViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!isTalkyCarrierEnabled({ home, env: io.env, ...(loaded.ok ? { team: loaded.team, root: loaded.root } : {}) })) return null;
  const args = readArgs(argv, [], ['json']);
  if (args.error) {
    io.stderr(`team ack: ${args.error}\n`);
    return 2;
  }
  const id = args.rest[0];
  if (!id) return null;
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const sockPath = defaultTalkySocket(home, io.env);
  const caller = await resolveTalkyCaller({ sockPath, root, session, team, io, home });
  if (!caller.ok) {
    io.stderr(`team ack: ${caller.why}\n`);
    return 1;
  }
  const { seat, epoch, bearerToken, lite } = caller;
  const addr = talkySeatAddress(seat, team.project);

  const res = await tryTalkyCarrierAck({
    sockPath,
    carrierRequired: true,
    seat: addr,
    epoch,
    messageIds: [id],
    lite,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  if (res.kind !== 'acked') {
    const why = res.kind === 'refused' ? res.why : res.reason;
    io.stderr(`team ack: ${why}\n`);
    return 1;
  }
  logLine(join(root, '.agents'), 'ack', seat, `${id}: read via talky`);
  io.stdout(`${id}: read\n`);
  return 0;
}

export async function maybeRouteDropsViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!isTalkyCarrierEnabled({ home, env: io.env, ...(loaded.ok ? { team: loaded.team, root: loaded.root } : {}) })) return null;
  const args = readArgs(argv, ['seat', 'session', 'epoch', 'id'], ['follow', 'json', 'read', 'dry-run', 'unread', 'due']);
  if (args.error) {
    io.stderr(`team drops: ${args.error}\n`);
    return 2;
  }
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const sockPath = defaultTalkySocket(home, io.env);
  const caller = await resolveTalkyCaller({ sockPath, root, session, team, seatArg: args.values.seat, io, home });
  if (!caller.ok) {
    io.stderr(`team drops: ${caller.why}\n`);
    return 1;
  }
  const { seat, epoch, bearerToken, lite } = caller;
  const addr = talkySeatAddress(seat, team.project);

  const res = await tryTalkyCarrierDrops({
    sockPath,
    carrierRequired: true,
    seat: addr,
    epoch,
    lite,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  if (res.kind !== 'unread') {
    const why = res.kind === 'refused' ? res.why : res.reason;
    io.stderr(`team drops: ${why}\n`);
    return 1;
  }
  if (args.flags.has('json')) {
    io.stdout(`${JSON.stringify({ unread: res.messages })}\n`);
  } else if (res.messages.length === 0) {
    io.stdout('no unread drops\n');
    return 0;
  } else {
    for (const m of res.messages) {
      io.stdout(`${m.messageId} from ${m.from}: ${m.text}\n`);
    }
  }
  if (args.flags.has('read') && res.messages.length > 0) {
    await tryTalkyCarrierAck({
      sockPath,
      carrierRequired: true,
      seat: addr,
      epoch,
      messageIds: res.messages.map((m) => m.messageId),
      lite,
      ...(bearerToken === undefined ? {} : { bearerToken }),
    });
  }
  return 0;
}
