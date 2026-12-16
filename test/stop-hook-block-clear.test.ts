// Generated commands enter the real hook and ingester with synthetic state and payloads only.
// No CLI process, native lease, user home or transport is used.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSeatBlockEvents, type SeatBlockEvent } from '../src/daemon/presence/block-events.ts';
import runPresenceHook from '../src/daemon/presence/hook.ts';
import { createPresenceIngester, type PresenceIngester } from '../src/daemon/presence/ingest.ts';
import { readPresenceCurrent } from '../src/daemon/presence/read.ts';
import { presencePaths } from '../src/daemon/presence/spool.ts';
import { cliHookSettings } from '../src/launch/cli-hook.ts';
import { readShellWords } from '../src/launch/shell-words.ts';
import { emptySession, updateState } from '../src/state.ts';

const SESSION = 'synthetic';
const SEAT = 'worker';
const BINDING = 'prs_0123456789ab';
type Settings = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
const scenes: Array<{ base: string; ingester?: PresenceIngester; blocks?: ReturnType<typeof createSeatBlockEvents> }> = [];

afterEach(async () => {
  for (const scene of scenes.splice(0)) {
    scene.blocks?.close();
    await scene.blocks?.drain();
    await scene.ingester?.close();
    rmSync(scene.base, { recursive: true, force: true });
  }
});

function scene() {
  const base = mkdtempSync(join(tmpdir(), 'stop-observation-'));
  const stateDir = join(base, '.agents');
  mkdirSync(stateDir, { recursive: true });
  updateState(stateDir, (state) => {
    const session = state.sessions[SESSION] ??= emptySession();
    session.seats[SEAT] = { stage: 'ready', presence_binding: BINDING };
  });
  const settings = JSON.parse(cliHookSettings(join(base, 'hook-state.json'), undefined, undefined, null,
    { dir: stateDir, session: SESSION, seat: SEAT, binding: BINDING }, '/synthetic/team-runner')) as Settings;
  const cleanup: (typeof scenes)[number] = { base };
  scenes.push(cleanup);
  return { stateDir, settings, cleanup };
}

/** Use every generated presence command, not a hard-coded index that could hide a duplicate. */
function invoke(settings: Settings, event: string, payload: string): void {
  for (const group of settings.hooks[event] ?? []) for (const hook of group.hooks) {
    if (!hook.command.includes(' presence-hook ')) continue; // The legacy state word stages no presence record.
    const suffix = ' >/dev/null 2>&1 || true';
    expect(hook.command.endsWith(suffix)).toBe(true);
    const parsed = readShellWords(hook.command.slice(0, -suffix.length));
    if ('unreadable' in parsed) throw new Error('the generated hook command is unreadable');
    const words = parsed.words.map((word) => word.text);
    const at = words.indexOf('presence-hook');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(runPresenceHook(words.slice(at + 1), () => payload)).toBe(0);
  }
}

describe('one generated Stop presence observation', () => {
  test('one Stop stages exactly one turn-end record under the launch identity', () => {
    const { stateDir, settings } = scene();
    invoke(settings, 'Stop', JSON.stringify({ hook_event_name: 'Stop' }));
    const spool = presencePaths(stateDir, SESSION, SEAT)!.spool;
    const records = readdirSync(spool).map((name) => JSON.parse(readFileSync(join(spool, name), 'utf8')));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: 'turn-end', source: 'runtime-hook',
      session: SESSION, seat: SEAT, binding: BINDING });
  });

  test('a generated permission observation followed by Stop clears its episode exactly once', async () => {
    const { stateDir, settings, cleanup } = scene();
    const notices: SeatBlockEvent[] = [];
    const errors: string[] = [];
    const blocks = cleanup.blocks = createSeatBlockEvents({
      stateDir, session: SESSION, seats: [SEAT],
      eligible: (seat, binding) => seat === SEAT && binding === BINDING ? {} : null,
      subscribers: () => ['lead'],
      deliver: async (event) => { notices.push(event); return true; },
      log: (why) => { errors.push(why); },
    });
    const ingester = cleanup.ingester = createPresenceIngester({ stateDir, session: SESSION });
    expect(settings.hooks.PermissionRequest).toHaveLength(1);
    invoke(settings, 'PermissionRequest', JSON.stringify({ hook_event_name: 'PermissionRequest',
      tool_name: 'Read', tool_input: { path: 'synthetic.txt' } }));
    const blocked = await ingester.step();
    expect(blocked.errors).toEqual([]);
    expect(blocked.ingested).toHaveLength(1);
    expect(blocked.ingested[0]).toMatchObject({ event: 'human-wait', state: 'waiting-for-a-person', applied: true });
    blocks.observe(blocked.ingested);
    await blocks.drain();
    expect(notices.map((event) => event.state)).toEqual(['blocked']);

    invoke(settings, 'Stop', JSON.stringify({ hook_event_name: 'Stop' }));
    const ended = await ingester.step();
    expect(ended.errors).toEqual([]);
    const current = await readPresenceCurrent(stateDir, SESSION, SEAT);
    expect(current).toMatchObject({ kind: 'ok', value: { state: 'idle', event: 'turn-end', binding: BINDING } });
    blocks.observe(ended.ingested);
    await blocks.drain();
    // Re-observation and an ordinary retry cannot deliver a second clear.
    blocks.observe(ended.ingested);
    blocks.retry();
    await blocks.drain();
    expect(notices.map((event) => event.state)).toEqual(['blocked', 'cleared']);
    expect(notices[1]).toMatchObject({ kind: 'permission', binding: BINDING, episode: notices[0]!.episode });
    expect(errors).toEqual([]);
  });
});
