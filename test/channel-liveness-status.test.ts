// `team status` shows a withdrawn channel as not proven. Fixtures only: no live pane.
import { afterEach, describe, expect, test } from 'bun:test';
import { loadTeamFile } from '../src/file/load.ts';
import { CHANNEL_IDLE_CONFIRM_MS } from '../src/queue/channel-liveness.ts';
import { channelNotProvenNote, seatWakeReadingOf, wakeCell } from '../src/status/wake.ts';
import { cleanups, FIRST, observe, place, pushedMessage, SEAT, SECOND, SESSION } from './channel-liveness-fixtures.ts';

afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

describe('team status', () => {
  test('a withdrawn channel reads as not proven, in the cell and a note', async () => {
    const at = place();
    pushedMessage(at, FIRST, 'a'.repeat(32));
    pushedMessage(at, SECOND, 'b'.repeat(32));
    const t = Date.now();
    await observe(at, t);
    await observe(at, t + CHANNEL_IDLE_CONFIRM_MS);
    const loaded = loadTeamFile(at.root, { home: at.home });
    if (!loaded.ok) throw new Error('fixture team failed to load');
    const seat = loaded.team.seats.find((one) => one.name === SEAT)!;
    const reading = seatWakeReadingOf({ dir: at.dir, root: at.root, session: SESSION, seat: SEAT, cli: seat.cli, declared: seat, team: loaded.team, home: at.home, now: new Date(t + CHANNEL_IDLE_CONFIRM_MS + 1), lead: 'lead' } as never);
    expect(reading.wake.channel_not_proven).toBe(true);
    expect(wakeCell(reading.wake)).toContain('channel not proven');
    expect(channelNotProvenNote(SEAT, reading.wake)).toContain('channel not proven');
  });
});
