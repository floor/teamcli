// Synthetic homes and injected delivery only; no remote machine or terminal host reads.
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { sendHostedBlockedEpisodes } from '../src/commands/watch.ts';
import { waitingAlarms } from '../src/alarms/outbox.ts';
import { loadTeamFile } from '../src/file/load.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { newMemory } from '../src/watch/pass.ts';
import { world } from './send-native-fixtures.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const AT = new Date('2026-12-14T06:00:00Z');

async function scene(prompt: boolean, remote: boolean, refusal: string) {
  const w = world(null, [{ name: 'worker', role: 'reviewer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const team = loaded.team;
  upsertTeam(w.home, teamIdOf(w.root), { project: team.project, entity: 'fixture-entity',
    root: w.root, session: team.session, lifecycle: 'running',
    roster: [{ agent: 'agt_fixturelead', seat: team.orchestrator, role: 'coordinator', leads: true }] });
  const memory = newMemory();
  memory.slots['seat-cant-work'] = { worker: { since: AT.getTime(), open: true, reason: 'wake not taken' } };
  const reports = prompt
    ? [{ key: 'permission:worker', text: 'worker is at a permission prompt', to: 'lead' }]
    : [{ key: 'cant-work:worker', text: "worker: can't work: wake not taken", to: 'lead' }];
  const sent: { seat: string; body: string }[] = [];
  const run = () => sendHostedBlockedEpisodes(w.home, w.root, team, team.session, reports,
    AT.toISOString(), new Set(), memory, w.dir, () => AT, () => null, () => true, {
      main: () => remote ? null : { root: join(w.root, 'fixture-main'), session: 'fixture-main', seat: 'coordinator' },
      send: async (target, body) => {
        sent.push({ seat: target.seat, body });
        return target.seat === team.orchestrator ? { ok: false, text: refusal }
          : { ok: true, text: 'delivered' };
      },
    });
  await run();
  await run(); // episode coalescing remains the same for the lead and coordinator
  return { sent, alarms: waitingAlarms(w.home), lead: team.orchestrator };
}

for (const prompt of [false, true]) {
  for (const remote of [false, true]) {
    test(`${prompt ? 'prompt' : 'wake'} alarm ${remote ? 'outbox' : 'direct'} names a retained lead copy truthfully`, async () => {
      const s = await scene(prompt, remote, "not delivered: no live route; kept in lead's inbox");
      expect(s.sent.filter(one => one.seat === s.lead)).toHaveLength(1);
      const escalations = remote ? s.alarms.map(one => one.payload.text)
        : s.sent.filter(one => one.seat === 'coordinator').map(one => one.body);
      expect(escalations).toHaveLength(1);
      expect(escalations[0]).toContain('has this waiting in its inbox and has not taken it');
      expect(escalations[0]).not.toContain('cannot be reached');
      expect(escalations[0]).toContain('worker');
    });
  }
}

test('a failed live route without a retained copy still reports unreachable', async () => {
  const s = await scene(false, false, 'not delivered: no CLI');
  expect(s.sent.filter(one => one.seat === 'coordinator')).toHaveLength(1);
  expect(s.sent.find(one => one.seat === 'coordinator')!.body).toContain('cannot be reached');
});

for (const refusal of ['model-drift', 'the watch stopped', 'notice delivery deadline passed']) {
  test(`a ${refusal} refusal does not claim that the lead is unreachable`, async () => {
    const s = await scene(false, false, refusal);
    expect(s.sent.every(one => one.seat === s.lead)).toBe(true);
    expect(s.alarms).toEqual([]);
  });
}
