// A withdrawn channel is not walked: the send goes to the next route, says so, and leaves the mark
// the main orchestrator's last-resort pointer reads. Fixtures only: no live pane.
import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as send from '../src/commands/send.ts';
import { CHANNEL_IDLE_CONFIRM_MS } from '../src/queue/channel-liveness.ts';
import { readHistory } from '../src/send/history.ts';
import { pushTriedAtOf } from '../src/send/main-pane-fallback.ts';
import { readState } from '../src/state.ts';
import { testIo } from './helpers.ts';
import { fake } from './send-native-fixtures.ts';
import { cleanups, FIRST, observe, place, pushedMessage, SEAT, SECOND, SESSION, THIRD } from './channel-liveness-fixtures.ts';

afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

describe('a send to a withdrawn channel', () => {
  test('the next send skips the channel, says so, and leaves the mark the last resort reads', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32), 300_000);
    pushedMessage(at, SECOND, 'b'.repeat(32), 300_000);
    const t = Date.now() - 2 * CHANNEL_IDLE_CONFIRM_MS;
    await observe(at, t + 10_000);
    await observe(at, t + 10_000 + CHANNEL_IDLE_CONFIRM_MS);
    const state = readState(at.dir);
    state.sessions[SESSION]!.seats[SEAT]!.launch_line = 'claude --dangerously-load-development-channels server:team-inbox';
    writeFileSync(join(at.dir, 'team.state.json'), JSON.stringify(state));
    const io = testIo(at.root, { kind: 'owner' });
    const code = await send.runSend([SEAT, 'hello', '--json'], io, fake(at, { sendId: () => THIRD, channelGraceMs: 0, now: () => new Date() }));
    const doc = JSON.parse(io.out.trim() === '' ? io.err : io.out) as { status?: string; action_summary?: string; error?: { message: string }; delivery: { leg: string; state: string; reason?: string }[] };
    // The re-send scheduler owns the stored record: queued, never "not delivered".
    expect(code).toBe(0);
    expect(doc.status).toBe('queued');
    expect(doc.action_summary).toContain(`${SEAT}: queued: delivery 1 will follow (up to two automatic reoffers); do not resend`);
    expect(JSON.stringify(doc)).not.toContain('not delivered');
    expect(doc.delivery.find((leg) => leg.leg === 'channel')).toEqual({ leg: 'channel', state: 'skipped', reason: send.CHANNEL_WITHDRAWN });
    expect(JSON.stringify(doc)).toContain('its channel is not proven');
    const read = readHistory('acme', at.root, at.home);
    if (!read.ok) throw new Error(read.reason);
    const line = read.entries.find((one) => one.id === THIRD)!;
    expect(line.failed?.some((one) => one.startsWith('channel: '))).toBe(true);
    expect(pushTriedAtOf(line)).not.toBeNull();
    expect(line.outcome).toBe('queued, not woken');
  });
});
