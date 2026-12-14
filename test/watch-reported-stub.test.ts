// An unread report marker is not a message. All records, homes and delivery sources are synthetic.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTeamFile } from '../src/file/load.ts';
import { signRecord } from '../src/send/record.ts';
import { dropMessage } from '../src/send/native.ts';
import { MailPass } from '../src/watch/mail-pass.ts';
import { reportUnreadDrops, wakeUnreadDrops } from '../src/watch/unread.ts';
import type { RetryScene } from '../src/watch/retry.ts';
import { world } from './send-native-fixtures.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const AT = new Date('2026-12-14T06:00:00Z');
const ID = 'aaaaaaaa-0000-4000-8000-000000000001';

function fixture() {
  const w = world(null, [{ name: 'worker', role: 'reviewer', cli: 'antigravity', launch: 'agy' }]);
  cleanups.push(w.cleanup);
  const loaded = loadTeamFile(w.root, { home: w.home });
  if (!loaded.ok) throw new Error('synthetic team did not load');
  const team = loaded.team;
  const dir = join(w.dir, 'send-drops', team.session, 'worker');
  mkdirSync(dir, { recursive: true });
  const seed = (to: string) => {
    const record = signRecord({ kind: 'message', id: ID, to, to_id: null, root: w.root,
      session: team.session, at: AT.toISOString(), body: 'Synthetic work',
      from: team.orchestrator, from_id: null, rule: 'synthetic lead', thread: ID }, w.home);
    dropMessage(dir, ID, JSON.stringify(record));
    utimesSync(join(dir, ID), AT, AT);
  };
  const marker = () => writeFileSync(join(dir, `${ID}.reported`), JSON.stringify({
    id: ID, at: AT.toISOString(), state: 'reported', to: [],
  }));
  const mail = () => new MailPass({ dir: w.dir, root: w.root, session: team.session, home: w.home, lead: team.orchestrator });
  const said: string[] = [];
  let wakes = 0;
  const scene: RetryScene = { dir: w.dir, root: w.root, session: team.session, home: w.home,
    team, live: { running: true, agents: [], workspaces: [], screens: {} }, ownPane: null,
    now: new Date(AT.getTime() + 120_000), say: line => { said.push(line); },
    sources: { screen: () => { wakes++; throw new Error('no message may read a pane'); },
      status: () => 'idle', typeText: () => { wakes++; return false; }, pressEnter: () => false, sleep: async () => {} },
  };
  return { w, dir, seed, marker, mail, scene, said, wakes: () => wakes };
}

test('a bare reported marker cannot seed unread recovery or a wake alarm', async () => {
  const s = fixture();
  // Create the synthetic message key, then leave only the marker, as after record cleanup.
  s.seed('worker');
  unlinkSync(join(s.dir, ID));
  s.marker();
  expect(s.mail().unacked()).toEqual([]);
  expect(s.mail().unread('worker')).toEqual([]);
  await wakeUnreadDrops(s.scene, { unreadAfter: 60 });
  reportUnreadDrops(s.scene, { unreadAfter: 60 });
  expect(s.wakes()).toBe(0);
  expect(s.said).toEqual([]);
});

test('a record never addressed to this folder cannot seed unread recovery', async () => {
  const s = fixture();
  s.seed('helper');
  s.marker();
  expect(s.mail().unacked()).toEqual([]);
  expect(s.mail().unread('worker')).toEqual([]);
  await wakeUnreadDrops(s.scene, { unreadAfter: 60 });
  reportUnreadDrops(s.scene, { unreadAfter: 60 });
  expect(s.wakes()).toBe(0);
  expect(s.said).toEqual([]);
});

test('empty report recipients can reflect a suppressed lead report, without inventing a message', () => {
  const s = fixture();
  s.seed('worker');
  expect(s.mail().unread('worker').map(one => one.id)).toEqual([ID]);
  // A young proven turn suppresses the generic lead copy. The signed sender has no agent id,
  // so sender resolution also falls back to the lead; no additional recipient is owed.
  reportUnreadDrops(s.scene, { unreadAfter: 60 }, { workingSince: new Map([['worker', AT.toISOString()]]), stuckAfterSeconds: 600 });
  expect(existsSync(join(s.dir, `${ID}.reported`))).toBe(true);
  expect(JSON.parse(readFileSync(join(s.dir, `${ID}.reported`), 'utf8'))).toMatchObject({ state: 'reported', to: [] });
  unlinkSync(join(s.dir, ID));
  expect(s.mail().unacked()).toEqual([]);
  expect(s.mail().unread('worker')).toEqual([]);
});
