import { afterEach, expect, test } from 'bun:test';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as send from '../src/commands/send.ts';
import { runStatus } from '../src/commands/status.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { listenerPath, writeListener } from '../src/mcp/inbox.ts';
import { updateState } from '../src/state.ts';
import { seatWakeReadingOf, wakeCell } from '../src/status/wake.ts';
import { wakeUnreadDrops } from '../src/watch/unread.ts';
import { testIo } from './helpers.ts';
import { fake } from './send-native-fixtures.ts';
import { cleanups, dropOf, pass, place, SEAT, SESSION, THIRD } from './channel-liveness-fixtures.ts';

afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });
function fixture() {
  const at = place();
  updateState(at.dir, state => { Object.assign(state.sessions[SESSION]!.seats[SEAT]!, {
    channel_launch: true, launch_line: 'claude --dangerously-load-development-channels server:team-inbox',
  }); });
  const loaded = loadTeamFile(at.root, { home: at.home });
  if (!loaded.ok) throw new Error('fixture team cannot be read');
  const now = new Date();
  const input = { dir: at.dir, root: at.root, home: at.home, session: SESSION, seat: SEAT, team: loaded.team, now: () => now, inspectWalk: true };
  const reading = () => seatWakeReadingOf({ ...input, now, declared: loaded.team.seats.find(s => s.name === SEAT),
    state: { launch_line: 'claude --dangerously-load-development-channels server:team-inbox' } });
  return { at, loaded, input, now, reading, remove: () => unlinkSync(listenerPath(dropOf(at))) };
}

test('a live channel keeps its resolved walk and display; a missing listener becomes drop only', () => {
  const w = fixture();
  expect(send.permittedEventLegs(w.input).walk).toEqual(['channel', 'drop']);
  expect(wakeCell(w.reading().wake)).toBe('push (inbox)');
  w.remove();
  expect(send.permittedEventLegs(w.input).walk).toEqual(['drop']);
  expect(wakeCell(w.reading().wake)).toContain('drop only: no listener');
});

test('status text and JSON expose the missing listener and the restart hint', async () => {
  const w = fixture(); w.remove();
  const scene = pass(w.at, w.now, []);
  const sources = { home: w.at.home, now: () => w.now, live: () => scene.live,
    branch: () => 'main', standing: () => ({ kind: 'none' as const }) };
  const text = testIo(w.at.root, { kind: 'owner' });
  await runStatus(['--file', join(w.at.dir, 'team.yaml')], text, sources);
  expect(text.out).toContain('drop only: no listener');
  expect(text.out).toContain(`restart ${SEAT}`);
  const json = testIo(w.at.root, { kind: 'owner' });
  await runStatus(['--file', join(w.at.dir, 'team.yaml'), '--json'], json, sources);
  const row = JSON.parse(json.out).rows.find((r: { name: string }) => r.name === SEAT);
  expect(row.seat_wake).toMatchObject({ missing_listener: true, delivery: 'drop only: no listener', walk: ['drop'], wakeable: false });
});

test('watch reports a missing listener once, and the sender adds the same recovery hint', async () => {
  const w = fixture(); w.remove();
  const notices: string[] = [];
  const scene = pass(w.at, w.now, []);
  const rung = new Set(scene.team.seats.map(s => s.name));
  const look = () => wakeUnreadDrops({ ...scene, say: text => { if (text.includes('no listener')) notices.push(text); } },
    { unreadAfter: 600, rung, keysHeld: true });
  await look(); await look();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain(`restart ${SEAT}`);
  expect(writeListener(dropOf(w.at), w.at.listener)).toBe(true);
  await look();
  w.remove();
  await look(); await look();
  expect(notices).toHaveLength(2);
  const io = testIo(w.at.root, { kind: 'owner' });
  await send.runSend([SEAT, 'hello', '--json'], io, fake(w.at, { sendId: () => THIRD, channelGraceMs: 0, now: () => w.now }));
  const doc = JSON.parse(io.out || io.err);
  expect(JSON.stringify(doc)).toContain('no live route');
  expect(JSON.stringify(doc)).toContain(`restart ${SEAT}`);
});
