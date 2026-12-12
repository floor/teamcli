// Slice 1 acceptance test 3: body secret guard (shared unanchored patterns & length floors on both
// TeamCLI client and TalkyAI hub) refuses credentials before hub.db without logging the secret,
// while commit SHAs, UUIDs, and ordinary words ("token", "secret", "key") pass cleanly.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTalkyCarrier,
  mintSeatToken,
  scanBodyForSecret,
  talkySeatAddress,
} from '../src/send/talky-carrier.ts';
import { startFakeTalkyHub, type FakeTalkyHub } from './helpers/fake-talky-hub.ts';

const dirs: string[] = [];
const hubs: FakeTalkyHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('slice 1 body secret guard', () => {
  test('acceptance 3: refuses high-confidence secrets anywhere in body before hub.db and allows SHAs, UUIDs, and ordinary words', async () => {
    const base = mkdtempSync(join(tmpdir(), 'slice1-secret-'));
    dirs.push(base);
    const sock = join(base, 'hub.sock');
    const hub = startFakeTalkyHub(sock);
    hubs.push(hub);

    const carrier = createTalkyCarrier(sock);
    const seatA = talkySeatAddress('lead', 'acme');
    const seatB = talkySeatAddress('worker', 'acme');
    const tokA = mintSeatToken(base, 'acme', 'lead');
    const tokB = mintSeatToken(base, 'acme', 'worker');
    const jA = await carrier.join({ seat: seatA, cli: 'claude-code', cwd: base, tokenHash: tokA.tokenHash });
    const jB = await carrier.join({ seat: seatB, cli: 'grok', cwd: base, tokenHash: tokB.tokenHash });
    expect(jA.ok && jB.ok).toBe(true);
    if (!jA.ok || !jB.ok) return;

    const secretCases: Array<{ label: string; secret: string; rule: string }> = [
      { label: 'sk prefix mid-body', secret: 'sk-ant-api03-1234567890abcdef', rule: 'token-prefix' },
      { label: 'ghp prefix mid-body', secret: 'ghp_1234567890abcdefghij123456', rule: 'token-prefix' },
      { label: 'xoxb prefix mid-body', secret: 'xoxb-1234567890-abcdef', rule: 'token-prefix' },
      { label: 'PEM private key', secret: '-----BEGIN PRIVATE KEY-----', rule: 'pem-private-key' },
      { label: 'Authorization Bearer', secret: 'Authorization: Bearer supersecretvalue123', rule: 'authorization-header' },
    ];

    for (let i = 0; i < secretCases.length; i += 1) {
      const c = secretCases[i]!;
      const body = `Here is a note with ${c.secret} embedded inside text.`;
      const scan = scanBodyForSecret(body);
      expect(scan.ok).toBe(false);
      if (!scan.ok) expect(scan.rule as string).toBe(c.rule);

      const res = await carrier.send({
        from: seatA,
        epoch: jA.epoch,
        messageId: `m-secret-${i}`,
        to: seatB,
        text: body,
        bearerToken: tokA.token,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('secret_in_body');
        expect(res.message).not.toContain(c.secret);
      }
    }
    // Nothing was stored in hub.db
    expect(hub.messages()).toHaveLength(0);

    // Ordinary commit SHAs, UUIDs, and words like token/key/secret pass cleanly
    const safeBody = 'Merged 349c4c738f1a2b3c4d5e6f708192a3b4c5d6e7f8 for request 90c7b9c4-e836-4e4f-824c-22117a59faba: the token, key, and secret guard are green.';
    expect(scanBodyForSecret(safeBody)).toEqual({ ok: true });
    const sent = await carrier.send({
      from: seatA,
      epoch: jA.epoch,
      messageId: 'm-safe-1',
      to: seatB,
      text: safeBody,
      bearerToken: tokA.token,
    });
    expect(sent.ok).toBe(true);
    expect(hub.messages()).toHaveLength(1);
  });
});
