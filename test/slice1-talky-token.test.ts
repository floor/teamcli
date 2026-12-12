// Slice 1 acceptance test 2: per-seat launch bearer token enforcement, replay-before-auth,
// join takeover & leave-then-join protection, hook-join preservation, and no token/hash echo.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTalkyCarrier,
  mintSeatToken,
  readSeatToken,
  registerSeatWithTalky,
  talkySeatAddress,
} from '../src/send/talky-carrier.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSock() {
  const base = mkdtempSync(join(tmpdir(), 'slice1-token-'));
  dirs.push(base);
  return { base, sock: join(base, 'hub.sock') };
}

describe('slice 1 per-seat launch bearer token', () => {
  test('acceptance 2: forged --as, replay without token, join takeover, and leave-then-join are all refused; hook join preserves hash; no token/hash echoed', async () => {
    const { base, sock } = makeSock();
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const carrier = createTalkyCarrier(sock);
    const seatA = talkySeatAddress('seat-a', 'acme');
    const seatB = talkySeatAddress('seat-b', 'acme');

    const regA = await registerSeatWithTalky({
      sockPath: sock,
      root: base,
      session: 'acme',
      team: 'acme',
      seat: 'seat-a',
      cli: 'claude-code',
      cwd: base,
    });
    expect(regA.kind).toBe('registered');
    if (regA.kind !== 'registered') return;
    expect(statSync(regA.tokenPath).mode & 0o777).toBe(0o600);
    expect(readSeatToken(base, 'acme', 'seat-a')).toBe(regA.token);
    expect(regA.token).toMatch(/^[0-9a-f]{64}$/);

    const tokB = mintSeatToken(base, 'acme', 'seat-b');
    const jB = await carrier.join({ seat: seatB, cli: 'grok', cwd: base, tokenHash: tokB.tokenHash });
    expect(jB.ok).toBe(true);

    // Valid send succeeds with proven: 'seat'
    const okSend = await carrier.send({
      from: seatA,
      epoch: regA.epoch,
      messageId: 'm-auth-1',
      to: seatB,
      text: 'legitimate message',
      bearerToken: regA.token,
    });
    expect(okSend.ok).toBe(true);
    if (okSend.ok) expect(okSend.proven).toBe('seat');

    // Forged --as: seat B claims from=seatA using seat B's token -> 403 invalid_token
    const forged = await carrier.send({
      from: seatA,
      epoch: regA.epoch,
      messageId: 'm-forged',
      to: seatB,
      text: 'impersonation',
      bearerToken: tokB.token,
    });
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.code).toBe('invalid_token');

    // Replay of existing messageId without valid bearer -> 403 invalid_token (checked before replay)
    const replayBad = await carrier.send({
      from: seatA,
      epoch: regA.epoch,
      messageId: 'm-auth-1',
      to: seatB,
      text: 'legitimate message',
      bearerToken: tokB.token,
    });
    expect(replayBad.ok).toBe(false);
    if (!replayBad.ok) expect(replayBad.code).toBe('invalid_token');

    // Non-hook join takeover attempt without current bearer -> 403 invalid_token
    const takeover = await carrier.join({ seat: seatA, cli: 'grok', cwd: base, tokenHash: tokB.tokenHash });
    expect(takeover.ok).toBe(false);
    if (!takeover.ok) expect(takeover.code).toBe('invalid_token');

    // Leave-then-join attack without current bearer -> 403 invalid_token
    const badLeave = await carrier.leave({ seat: seatA, epoch: regA.epoch, bearerToken: tokB.token });
    expect(badLeave.ok).toBe(false);
    if (!badLeave.ok) expect(badLeave.code).toBe('invalid_token');

    // Hook join preserves existing token_hash (does not clear it)
    const hookJoin = await carrier.join({ seat: seatA, cli: 'claude-code', cwd: base, hook: true });
    expect(hookJoin.ok).toBe(true);
    const stillProtected = await carrier.send({
      from: seatA,
      epoch: hookJoin.ok ? hookJoin.epoch : regA.epoch,
      messageId: 'm-after-hook',
      to: seatB,
      text: 'forged after hook',
      bearerToken: tokB.token,
    });
    expect(stillProtected.ok).toBe(false);
    if (!stillProtected.ok) expect(stillProtected.code).toBe('invalid_token');

    // Raw token and tokenHash never appear in hub logs or who response
    const whoRes = await fetch('http://localhost/v0/who', { unix: sock } as RequestInit);
    const whoText = await whoRes.text();
    expect(whoText).not.toContain(regA.token);
    expect(whoText).not.toContain(regA.tokenHash);
    expect(hub.logs().join('\n')).not.toContain(regA.token);
    expect(hub.logs().join('\n')).not.toContain(regA.tokenHash);
  });
});
