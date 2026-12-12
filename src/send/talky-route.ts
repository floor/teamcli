// Gated command-level routing for TalkyAI 0.0.2 carrier (Slice 1 Commit 3).
// Live routing activates ONLY when `TALKYAI_CARRIER=1` is set in the caller environment and the
// pinned hub advertises `protocol === 0` + `capabilities.tokenAuth && capabilities.secretGuard`.
// When `TALKYAI_CARRIER=1` is active and the hub is down or incompatible, commands fail closed
// with zero fallback to legacy legs. When unset, returns `null` immediately so existing legs stay live.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readArgs } from '../args.ts';
import type { Io } from '../io.ts';
import { logLine } from '../log.ts';
import { readTeamConfigForMail } from '../file/team-config.ts';
import { readState } from '../state.ts';
import {
  createTalkyCarrier,
  defaultTalkySocket,
  readSeatToken,
  talkySeatAddress,
  tryTalkyCarrierAck,
  tryTalkyCarrierDrops,
  tryTalkyCarrierSend,
} from './talky-carrier.ts';

const HEX64 = /^[0-9a-f]{64}$/;

export function isTalkyCarrierEnvEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env.TALKYAI_CARRIER?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function bearerTokenForSeat(
  root: string,
  session: string,
  seat: string,
  env: Record<string, string | undefined>,
): string | undefined {
  const fromFile = env.TALKY_TOKEN_FILE?.trim();
  if (fromFile && existsSync(fromFile)) {
    try {
      const raw = readFileSync(fromFile, 'utf8').trim();
      if (HEX64.test(raw)) return raw;
    } catch { /* fall back to state token path */ }
  }
  return readSeatToken(root, session, seat) ?? undefined;
}

function callerSeatName(io: Io): string | null {
  if (io.caller?.kind === 'seat') return io.caller.name;
  return null;
}

function seatEpochOf(root: string, session: string, seat: string): number {
  try {
    const state = readState(join(root, '.agents'));
    return state.sessions[session]?.seats[seat]?.talky?.epoch ?? 1;
  } catch {
    return 1;
  }
}

export async function maybeRouteSendViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  if (!isTalkyCarrierEnvEnabled(io.env)) return null;
  const args = readArgs(argv, ['as', 'file', 'timeout'], ['wait', 'json']);
  if (args.error) {
    io.stderr(`team send: ${args.error}\n`);
    return 2;
  }
  const target = args.rest[0];
  const text = args.rest.slice(1).join(' ');
  if (!target || text.trim() === '') return null;

  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const senderSeat = args.values.as ?? callerSeatName(io) ?? team.orchestrator;
  const sockPath = defaultTalkySocket(home, io.env);
  const fromAddr = talkySeatAddress(senderSeat, team.project);
  const toAddr = target.includes('@') ? target : talkySeatAddress(target, team.project);
  const epoch = seatEpochOf(root, session, senderSeat);
  const bearerToken = bearerTokenForSeat(root, session, senderSeat, io.env);
  const messageId = randomUUID();

  const res = await tryTalkyCarrierSend({
    sockPath,
    carrierRequired: true,
    from: fromAddr,
    epoch,
    messageId,
    to: toAddr,
    text,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  if (res.kind !== 'sent') {
    const why = res.kind === 'refused' ? res.why : res.reason;
    io.stderr(`team send: ${why}\n`);
    return 1;
  }
  logLine(join(root, '.agents'), 'send', senderSeat, `${target}: delivered via talky (${res.messageId}, proven=${res.proven})`);
  io.stdout(`${target}: delivered (talky, id ${res.messageId}, proven=${res.proven})\n`);
  return 0;
}

export async function maybeRouteReplyViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  if (!isTalkyCarrierEnvEnabled(io.env)) return null;
  const args = readArgs(argv, [], ['close', 'json']);
  if (args.error) {
    io.stderr(`team reply: ${args.error}\n`);
    return 2;
  }
  const id = args.rest[0];
  const text = args.rest.slice(1).join(' ');
  if (!id || text.trim() === '') return null;

  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const senderSeat = callerSeatName(io) ?? team.orchestrator;
  const sockPath = defaultTalkySocket(home, io.env);
  const fromAddr = talkySeatAddress(senderSeat, team.project);
  const epoch = seatEpochOf(root, session, senderSeat);
  const bearerToken = bearerTokenForSeat(root, session, senderSeat, io.env);

  const carrier = createTalkyCarrier(sockPath);
  const health = await carrier.checkCapabilities();
  if (!health.ok) {
    io.stderr(`team reply: ${health.reason}\n`);
    return 1;
  }
  const hist = await carrier.history(fromAddr, epoch);
  if (!hist.ok) {
    io.stderr(`team reply: ${hist.message}\n`);
    return 1;
  }
  const original = hist.messages.find((m) => m.messageId === id || m.messageId.startsWith(id));
  if (!original) {
    io.stderr(`team reply: message ${id} not found on talky hub\n`);
    return 1;
  }
  const replyId = randomUUID();
  const sent = await tryTalkyCarrierSend({
    sockPath,
    carrierRequired: true,
    from: fromAddr,
    epoch,
    messageId: replyId,
    to: original.from,
    text,
    replyTo: original.messageId,
    ...(bearerToken === undefined ? {} : { bearerToken }),
  });
  if (sent.kind !== 'sent') {
    const why = sent.kind === 'refused' ? sent.why : sent.reason;
    io.stderr(`team reply: ${why}\n`);
    return 1;
  }
  await tryTalkyCarrierAck({ sockPath, carrierRequired: true, seat: fromAddr, epoch, messageIds: [original.messageId] });
  logLine(join(root, '.agents'), 'reply', senderSeat, `${original.from}: replied via talky (${sent.messageId} -> ${original.messageId})`);
  io.stdout(`${original.from}: replied (talky, id ${sent.messageId})\n`);
  return 0;
}

export async function maybeRouteAckViaTalky(argv: string[], io: Io, home?: string): Promise<number | null> {
  if (!isTalkyCarrierEnvEnabled(io.env)) return null;
  const args = readArgs(argv, [], ['json']);
  if (args.error) {
    io.stderr(`team ack: ${args.error}\n`);
    return 2;
  }
  const id = args.rest[0];
  if (!id) return null;

  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const seat = callerSeatName(io) ?? team.orchestrator;
  const sockPath = defaultTalkySocket(home, io.env);
  const addr = talkySeatAddress(seat, team.project);
  const epoch = seatEpochOf(root, session, seat);

  const res = await tryTalkyCarrierAck({ sockPath, carrierRequired: true, seat: addr, epoch, messageIds: [id] });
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
  if (!isTalkyCarrierEnvEnabled(io.env)) return null;
  const args = readArgs(argv, ['seat', 'session', 'epoch', 'id'], ['follow', 'json', 'read', 'dry-run', 'unread', 'due']);
  if (args.error) {
    io.stderr(`team drops: ${args.error}\n`);
    return 2;
  }
  const loaded = readTeamConfigForMail(io.cwd, { home });
  if (!loaded.ok) return null;
  const { team, root } = loaded;
  const session = team.session;
  const seat = args.values.seat ?? callerSeatName(io) ?? team.orchestrator;
  const sockPath = defaultTalkySocket(home, io.env);
  const addr = talkySeatAddress(seat, team.project);
  const epoch = seatEpochOf(root, session, seat);

  const res = await tryTalkyCarrierDrops({ sockPath, carrierRequired: true, seat: addr, epoch });
  if (res.kind !== 'unread') {
    const why = res.kind === 'refused' ? res.why : res.reason;
    io.stderr(`team drops: ${why}\n`);
    return 1;
  }
  if (res.messages.length === 0) {
    io.stdout('no unread drops\n');
    return 0;
  }
  for (const m of res.messages) {
    io.stdout(`${m.messageId} from ${m.from}: ${m.text}\n`);
  }
  if (args.flags.has('read')) {
    await tryTalkyCarrierAck({
      sockPath,
      carrierRequired: true,
      seat: addr,
      epoch,
      messageIds: res.messages.map((m) => m.messageId),
    });
  }
  return 0;
}
