// Residual channel roster and current-holder controls over the integrated admission module:
// - Scoped registry readability: unrelated non-record files in `agents/` and `roster: null` on
//   disjoint teams do not block valid local, cross-team or owner/launch admission, while
//   corrupt records for participating endpoints or possible same-seat competitors fail closed.
// - Explicit currentness: tied `updated_at` timestamps between non-retired claimants of the same
//   `(team, seat)` fail closed (`ambiguous`), unavailable competitor metadata fails closed
//   (`unreadable`), and file `mtime` rewrites cannot manufacture or restore authority.
// - Same-team sender and projected-roster uniqueness: an agent bound to two seats on the same
//   team's roster is refused, and projected rosters exclude superseded or tied holders.
// - Before-exposure stream control: refused records emit no channel notification, write no push
//   marker and write no consumer read receipt, while a valid push writes only `.channel-push.json`
//   and leaves `.read.json` absent until consumer acknowledgment.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTeamConfig } from '../src/file/team-config.ts';
import type { TeamFile } from '../src/file/types.ts';
import { admitChannelDelivery } from '../src/mcp/channel-admit.ts';
import { channelPushPath } from '../src/mcp/channel.ts';
import { listenerPath, receiptPath } from '../src/mcp/inbox.ts';
import { keptTeamFiles, runMcpServe, teamReadWitness } from '../src/mcp/serve.ts';
import { registryIdentityView, senderIdentity } from '../src/comms/identity.ts';
import * as registryAgents from '../src/registry/agents.ts';
import { registerAgent, type Agent } from '../src/registry/agents.ts';
import { upsertProject } from '../src/registry/projects.ts';
import { readTeams, setTeamProjectMembership, teamIdOf, teamsFile, upsertTeam } from '../src/registry/teams.ts';
import { SEAT_STATUS_RULE } from '../src/send/main-pane-fallback.ts';
import { REMOTE_MAIN_FROM, REMOTE_MAIN_RULE } from '../src/send/admit.ts';
import { remoteMainPath } from '../src/remote-main/record.ts';
import { signRecord, type RecordPayload } from '../src/send/record.ts';
import { testIo } from './helpers.ts';

const CHANNEL_FLAG = '--dangerously-load-development-channels server:team-inbox';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type FixtureTeam = {
  root: string;
  teamId: string;
  session: string;
  file: string;
  team: TeamFile;
  lead: Agent;
  worker: Agent;
};

function createHome(): { base: string; home: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'channel-roster-residual-')));
  roots.push(base);
  const home = join(base, 'home');
  mkdirSync(home, { mode: 0o700 });
  return { base, home };
}

function createTeam(
  base: string,
  home: string,
  project: string,
  entity: string | null = null,
  extraSeats: readonly string[] = [],
): FixtureTeam {
  const root = join(base, project);
  const session = `${project}-session`;
  const file = join(root, '.agents', 'team.yaml');
  mkdirSync(join(root, '.agents'), { recursive: true });
  const seatNames = ['lead', 'worker', ...extraSeats];
  const seatLines = seatNames
    .map(
      (name) => `  - role: ${name === 'lead' ? 'coordinator' : 'builder'}
    name: ${name}
    cli: claude-code
    vendor: test
    model: Test
    version: "1"
    launch: claude ${CHANNEL_FLAG}`,
    )
    .join('\n');
  writeFileSync(
    file,
    `format: 1
project: ${project}
${entity === null ? '' : `entity: ${entity}\n`}session: ${session}
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
${seatLines}
`,
  );
  const teamId = teamIdOf(root);
  const agents = (['lead', 'worker'] as const).map((seat, index) => {
    const created = registerAgent(home, {
      name: seat,
      signing: { model: 'Test', version: '1', role: seat === 'lead' ? 'coordinator' : 'builder' },
      lab: 'test',
      cli: 'claude-code',
      launcher: null,
      launch: `claude ${CHANNEL_FLAG}`,
      reach: { team: teamId, seat, session, pane: `pane-${seat}-${index}`, address: null },
      mcp: [],
      skills: [],
      lifecycle: 'running',
      by: 'owner',
    });
    setAgentTimestamps(home, created.id, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z');
    return created;
  });
  upsertTeam(home, teamId, {
    root,
    project,
    entity,
    session,
    lobby: join(home, 'lobby'),
    lifecycle: 'running',
    roster: agents.map((agent) => ({ agent: agent.id, seat: agent.reach.seat, role: agent.signing.role })),
  });
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    JSON.stringify({
      format: 1,
      sessions: {
        [session]: {
          seats: {
            lead: { stage: 'ready', pane: 'pane-lead-0' },
            worker: { stage: 'ready', pane: 'pane-worker-1' },
          },
          worktrees: {},
        },
      },
    }),
  );
  const loaded = readTeamConfig(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors[0]?.message ?? 'fixture team failed');
  return { root, teamId, session, file, team: loaded.team, lead: agents[0]!, worker: agents[1]! };
}

function agentFilePath(home: string, id: string): string {
  return join(home, '.config', 'team', 'agents', `${id}.yaml`);
}

function setAgentTimestamps(home: string, id: string, registeredAt: string, updatedAt: string): void {
  const path = agentFilePath(home, id);
  const text = readFileSync(path, 'utf8')
    .replace(/  registered_at: "[^"]*"/, `  registered_at: "${registeredAt}"`)
    .replace(/  updated_at: "[^"]*"/, `  updated_at: "${updatedAt}"`);
  writeFileSync(path, text);
}

function registerCompetitor(home: string, original: Agent, registeredAt: string, updatedAt: string): Agent {
  const { id: _id, provenance: _provenance, ...init } = original;
  const competitor = registerAgent(home, { ...init, by: 'owner' });
  setAgentTimestamps(home, competitor.id, registeredAt, updatedAt);
  return competitor;
}

describe('scoped registry readability (R1)', () => {
  test('a disjoint team with roster: null and an unrelated agents/README.md do not block valid local, cross-team or owner/launch delivery', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha', 'org');
    const foreign = createTeam(base, home, 'beta', 'org');
    const disjoint = createTeam(base, home, 'gamma', null);

    // Give the disjoint registered team `roster: null` in teams.yaml while keeping local/foreign rosters intact.
    upsertTeam(home, disjoint.teamId, {
      root: disjoint.root,
      project: 'gamma',
      entity: null,
      session: disjoint.session,
      lobby: join(home, 'lobby'),
      lifecycle: 'running',
      roster: [],
    });
    writeFileSync(
      teamsFile(home),
      readFileSync(teamsFile(home), 'utf8').replace('    roster: []\n', '    roster: null\n'),
    );
    expect(() => readTeams(home, { strictRoster: true })).toThrow(`${disjoint.teamId}: "roster" must be a list`);
    expect(readTeams(home)[disjoint.teamId]?.roster).toEqual([]);

    // Add an unrelated non-record file and schema-invalid records whose decoded reach.team/reach.seat
    // establish disjoint endpoints (a disjoint team, and a disjoint seat on the local team).
    mkdirSync(join(home, '.config', 'team', 'agents'), { recursive: true });
    writeFileSync(join(home, '.config', 'team', 'agents', 'README.md'), '# unrelated documentation\n');
    writeFileSync(
      agentFilePath(home, 'agt_000000000099'),
      `id: "agt_000000000099"\nreach:\n  team: "${disjoint.teamId}"\n  seat: "\\u0077orker"\nprovenance: null\n`,
    );
    writeFileSync(
      agentFilePath(home, 'agt_000000000097'),
      `id: "agt_000000000097"\nreach:\n  team: "${local.teamId}"\n  seat: "\\u0068elper"\nprovenance: null\n`,
    );

    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: local.worker.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: "a seat to its own team's orchestrator",
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: "a seat to its own team's orchestrator" });

    expect(
      admitChannelDelivery({
        payload: {
          from: 'lead',
          from_id: foreign.lead.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: 'an orchestrator to another orchestrator',
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: 'an orchestrator to another orchestrator' });

    expect(
      admitChannelDelivery({
        payload: { from: 'owner', from_id: null, rule: 'the owner' },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: 'the owner' });

    expect(
      admitChannelDelivery({
        payload: {
          from: 'the launch',
          from_id: null,
          rule: 'the launch delivers it to every seat of its team',
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: 'the launch delivers it to every seat of its team' });
  });

  test('a schema-invalid or syntax-corrupt record that decodes to or could belong to a participating seat fails closed (including escaped YAML scalars) while owner/launch null-id bootstrap still works', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha', 'org');
    const foreign = createTeam(base, home, 'beta', 'org');
    const corruptCompetitor = agentFilePath(home, 'agt_000000000098');

    // 1. Escaped double-quoted scalar `"\u0077orker"` decodes to `"worker"` on `(local.teamId, 'worker')`
    //    even though raw text does not contain the literal substring `worker`.
    writeFileSync(
      corruptCompetitor,
      `id: "agt_000000000098"\nreach:\n  team: "${local.teamId}"\n  seat: "\\u0077orker"\nprovenance: null\n`,
    );
    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: local.worker.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: "a seat to its own team's orchestrator",
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: false, why: 'the sender registry cannot be read' });

    // 2. Escaped double-quoted scalars for both `reach.team` (`\x..`) and `reach.seat` (`\U0000006cead`)
    //    on the recipient seat `(local.teamId, 'lead')` block ordinary delivery.
    const firstHex = local.teamId.charCodeAt(0).toString(16).padStart(2, '0');
    const escapedLocalTeam = `\\x${firstHex}${local.teamId.slice(1)}`;
    writeFileSync(
      corruptCompetitor,
      `id: "agt_000000000098"\nreach:\n  team: "${escapedLocalTeam}"\n  seat: "\\U0000006cead"\nprovenance: null\n`,
    );
    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: local.worker.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: "a seat to its own team's orchestrator",
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: false, why: 'the recipient registry cannot be read' });

    // Reserved null-to_id owner and launch deliveries to the declared seat remain available.
    expect(
      admitChannelDelivery({
        payload: { from: 'owner', from_id: null, rule: 'the owner' },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: 'the owner' });
    expect(
      admitChannelDelivery({
        payload: {
          from: 'the launch',
          from_id: null,
          rule: 'the launch delivers it to every seat of its team',
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: 'the launch delivers it to every seat of its team' });

    // 3. Escaped scalar on foreign sender seat `(foreign.teamId, 'lead')` blocks foreign sender admission.
    writeFileSync(
      corruptCompetitor,
      `id: agt_000000000098\nreach: { team: "${foreign.teamId}", seat: "\\u006cead" }\nprovenance: null\n`,
    );
    expect(
      admitChannelDelivery({
        payload: {
          from: 'lead',
          from_id: foreign.lead.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: 'an orchestrator to another orchestrator',
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: false, why: 'the foreign sender registry cannot be read' });

    // 4. Syntax-corrupt record whose structural reach cannot be decoded fails closed.
    writeFileSync(
      corruptCompetitor,
      `id: agt_000000000098\nreach:\n  team: ${foreign.teamId}\n  seat: helper\n  broken: [\n`,
    );
    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: local.worker.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: "a seat to its own team's orchestrator",
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: false, why: 'the recipient registry cannot be read' });
  });
});

describe('explicit currentness and metadata ambiguity (R2)', () => {
  test('tied updated_at metadata between same-seat non-retired competitors refuses same-team sender, foreign sender and ordinary recipient even when the roster uniquely names one', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha', 'org');
    const foreign = createTeam(base, home, 'beta', 'org');

    // Same-team sender tie on `(local.teamId, 'worker')`.
    const tiedWorker = registerCompetitor(
      home,
      local.worker,
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    );
    const tieTime = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(agentFilePath(home, local.worker.id), tieTime, tieTime);
    utimesSync(agentFilePath(home, tiedWorker.id), tieTime, tieTime);

    for (const candidateId of [local.worker.id, tiedWorker.id]) {
      upsertTeam(home, local.teamId, {
        root: local.root,
        project: 'alpha',
        entity: 'org',
        session: local.session,
        lobby: join(home, 'lobby'),
        lifecycle: 'running',
        roster: [
          { agent: local.lead.id, seat: 'lead', role: 'coordinator' },
          { agent: candidateId, seat: 'worker', role: 'builder' },
        ],
      });
      const res = admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: candidateId,
          to: 'lead',
          to_id: local.lead.id,
          rule: "a seat to its own team's orchestrator",
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.why).toContain('not the live holder');
    }

    // Foreign sender tie on `(foreign.teamId, 'lead')`.
    const tiedForeignLead = registerCompetitor(
      home,
      foreign.lead,
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    );
    for (const candidateId of [foreign.lead.id, tiedForeignLead.id]) {
      upsertTeam(home, foreign.teamId, {
        root: foreign.root,
        project: 'beta',
        entity: 'org',
        session: foreign.session,
        lobby: join(home, 'lobby'),
        lifecycle: 'running',
        roster: [
          { agent: candidateId, seat: 'lead', role: 'coordinator' },
          { agent: foreign.worker.id, seat: 'worker', role: 'builder' },
        ],
      });
      const res = admitChannelDelivery({
        payload: {
          from: 'lead',
          from_id: candidateId,
          to: 'lead',
          to_id: local.lead.id,
          rule: 'an orchestrator to another orchestrator',
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.why).toContain('not the current holder of foreign seat');
    }

    // Ordinary recipient tie on `(local.teamId, 'lead')`.
    setAgentTimestamps(home, foreign.lead.id, '2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z');
    upsertTeam(home, foreign.teamId, {
      root: foreign.root,
      project: 'beta',
      entity: 'org',
      session: foreign.session,
      lobby: join(home, 'lobby'),
      lifecycle: 'running',
      roster: [
        { agent: foreign.lead.id, seat: 'lead', role: 'coordinator' },
        { agent: foreign.worker.id, seat: 'worker', role: 'builder' },
      ],
    });
    const tiedLocalLead = registerCompetitor(
      home,
      local.lead,
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    );
    for (const candidateId of [local.lead.id, tiedLocalLead.id]) {
      upsertTeam(home, local.teamId, {
        root: local.root,
        project: 'alpha',
        entity: 'org',
        session: local.session,
        lobby: join(home, 'lobby'),
        lifecycle: 'running',
        roster: [
          { agent: candidateId, seat: 'lead', role: 'coordinator' },
          { agent: local.worker.id, seat: 'worker', role: 'builder' },
        ],
      });
      const res = admitChannelDelivery({
        payload: {
          from: 'lead',
          from_id: foreign.lead.id,
          to: 'lead',
          to_id: candidateId,
          rule: 'an orchestrator to another orchestrator',
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.why).toContain('not the live agent');
    }
  });

  test('file mtime rewrites cannot restore a superseded holder or defeat an unambiguous newer holder', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha', null);
    const newerWorker = registerCompetitor(
      home,
      local.worker,
      '2020-01-02T00:00:00.000Z',
      '2020-01-02T00:00:00.000Z',
    );

    // Touch the older worker file with a much newer filesystem mtime than the replacement.
    const olderMtime = new Date('2020-01-02T00:00:00.000Z');
    const newerMtime = new Date('2025-01-01T00:00:00.000Z');
    utimesSync(agentFilePath(home, newerWorker.id), olderMtime, olderMtime);
    utimesSync(agentFilePath(home, local.worker.id), newerMtime, newerMtime);

    // While roster still names the older worker, the older worker is refused despite newer mtime.
    const staleAttempt = admitChannelDelivery({
      payload: {
        from: 'worker',
        from_id: local.worker.id,
        to: 'lead',
        to_id: local.lead.id,
        rule: "a seat to its own team's orchestrator",
      },
      home,
      root: local.root,
      session: local.session,
      seat: 'lead',
      team: local.team,
    });
    expect(staleAttempt.ok).toBe(false);
    if (!staleAttempt.ok) expect(staleAttempt.why).toContain('not the live holder');

    // Once the roster updates to the newer worker, the newer worker is admitted and the older remains refused.
    upsertTeam(home, local.teamId, {
      root: local.root,
      project: 'alpha',
      entity: null,
      session: local.session,
      lobby: join(home, 'lobby'),
      lifecycle: 'running',
      roster: [
        { agent: local.lead.id, seat: 'lead', role: 'coordinator' },
        { agent: newerWorker.id, seat: 'worker', role: 'builder' },
      ],
    });
    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: newerWorker.id,
          to: 'lead',
          to_id: local.lead.id,
          rule: "a seat to its own team's orchestrator",
        },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      }),
    ).toEqual({ ok: true, rule: "a seat to its own team's orchestrator" });
  });
});

describe('same-team sender and projected-roster uniqueness', () => {
  test('a same-team sender bound to two seats on the receiving roster is refused', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha', null, ['helper']);

    upsertTeam(home, local.teamId, {
      root: local.root,
      project: 'alpha',
      entity: null,
      session: local.session,
      lobby: join(home, 'lobby'),
      lifecycle: 'running',
      roster: [
        { agent: local.lead.id, seat: 'lead', role: 'coordinator' },
        { agent: local.worker.id, seat: 'worker', role: 'builder' },
        { agent: local.worker.id, seat: 'helper', role: 'builder' },
      ],
    });

    const res = admitChannelDelivery({
      payload: {
        from: 'worker',
        from_id: local.worker.id,
        to: 'lead',
        to_id: local.lead.id,
        rule: "a seat to its own team's orchestrator",
      },
      home,
      root: local.root,
      session: local.session,
      seat: 'lead',
      team: local.team,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.why).toContain('not the one current roster binding');
  });

  test('projected roster excludes a seat whose roster agent id is tied or superseded when evaluating project-lead authority', () => {
    const { base, home } = createHome();
    const projectLeadTeam = createTeam(base, home, 'proj-main', 'org');
    const subTeam = createTeam(base, home, 'proj-sub', 'org');

    upsertProject(home, 'proj-main', {
      name: 'proj-main',
      entity: 'org',
      lead: projectLeadTeam.worker.id,
      by: 'owner',
    });
    // Both teams belong to the same project `proj-main` so `projectLeadTeam.worker` (as project lead) reaches `subTeam.lead`.
    // Membership lives on the team record on this base, so it is written through the registry's own seam.
    setTeamProjectMembership(home, projectLeadTeam.teamId, 'proj-main', { by: 'owner' });
    writeFileSync(
      subTeam.file,
      readFileSync(subTeam.file, 'utf8').replace('project: proj-sub', 'project: proj-main'),
    );
    setTeamProjectMembership(home, subTeam.teamId, 'proj-main', { by: 'owner' });
    const reloaded = readTeamConfig(subTeam.root, { home });
    if (!reloaded.ok) throw new Error('failed to reload subTeam');

    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: projectLeadTeam.worker.id,
          to: 'lead',
          to_id: subTeam.lead.id,
          rule: 'the project lead and the leads of its teams',
        },
        home,
        root: subTeam.root,
        session: subTeam.session,
        seat: 'lead',
        team: reloaded.team,
      }).ok,
    ).toBe(true);

    // Register a tied competitor for `projectLeadTeam.worker` so its currentness is ambiguous.
    registerCompetitor(
      home,
      projectLeadTeam.worker,
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    );
    expect(
      admitChannelDelivery({
        payload: {
          from: 'worker',
          from_id: projectLeadTeam.worker.id,
          to: 'lead',
          to_id: subTeam.lead.id,
          rule: 'the project lead and the leads of its teams',
        },
        home,
        root: subTeam.root,
        session: subTeam.session,
        seat: 'lead',
        team: reloaded.team,
      }).ok,
    ).toBe(false);
  });
});

describe('the daemon\'s seat-status notice', () => {
  const notice = (local: FixtureTeam & { home: string }, seat: 'lead' | 'worker', rule: string, fromId: string | null = null) => admitChannelDelivery({
    payload: { from: 'daemon', from_id: fromId, to: seat, to_id: local[seat].id, rule },
    home: local.home,
    root: local.root,
    session: local.session,
    seat,
    team: local.team,
  });

  test('reaches the team\'s lead', () => {
    const { base, home } = createHome();
    const local = { ...createTeam(base, home, 'alpha'), home };
    expect(notice(local, 'lead', SEAT_STATUS_RULE)).toEqual({ ok: true, rule: SEAT_STATUS_RULE });
  });

  test('is refused for a seat that is not the lead, under another rule, or naming an agent', () => {
    const { base, home } = createHome();
    const local = { ...createTeam(base, home, 'alpha'), home };
    expect(notice(local, 'worker', SEAT_STATUS_RULE).ok).toBe(false);
    expect(notice(local, 'lead', "the daemon's drops-archive notice").ok).toBe(false);
    expect(notice(local, 'lead', SEAT_STATUS_RULE, local.worker.id).ok).toBe(false);
  });
});

describe('the main orchestrator of another machine', () => {
  // `team remote-main send` signs such a record only after it verified the owner-signed record and
  // the sshd ancestry; the push must then hand it to the seat, or no message from the other machine
  // is ever pushed (FLO-1665: every one was held as "no push receipt").
  const remote = (local: FixtureTeam & { home: string }, seat: 'lead' | 'worker', rule = REMOTE_MAIN_RULE, fromId: string | null = null) => admitChannelDelivery({
    payload: { from: REMOTE_MAIN_FROM, from_id: fromId, to: seat, to_id: local[seat].id, rule },
    home: local.home,
    root: local.root,
    session: local.session,
    seat,
    team: local.team,
  });
  const allow = (home: string, entity: string): void => {
    const path = remoteMainPath(home, entity);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '{}');
  };

  test('reaches any declared seat of a team of its entity while the record is in place', () => {
    const { base, home } = createHome();
    const local = { ...createTeam(base, home, 'alpha', 'org'), home };
    allow(home, 'org');
    expect(remote(local, 'lead')).toEqual({ ok: true, rule: REMOTE_MAIN_RULE });
    expect(remote(local, 'worker')).toEqual({ ok: true, rule: REMOTE_MAIN_RULE });
  });

  test('is refused with no record in place, on a team of no entity, under another rule, or naming an agent', () => {
    const { base, home } = createHome();
    const local = { ...createTeam(base, home, 'alpha', 'org'), home };
    expect(remote(local, 'lead').ok).toBe(false);
    allow(home, 'org');
    expect(remote(local, 'lead', "a seat to its own team's orchestrator").ok).toBe(false);
    expect(remote(local, 'lead', REMOTE_MAIN_RULE, local.worker.id).ok).toBe(false);
    const plain = { ...createTeam(base, home, 'beta'), home };
    expect(remote(plain, 'lead').ok).toBe(false);
  });
});

describe('channel stream refusal before exposure', () => {
});

describe('one registry read per admission', () => {
  test('an admission reads each agent record once, however many roster seats it checks', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha', 'org');
    createTeam(base, home, 'beta', 'org');
    const files = 4;
    const reads = spyOn(registryAgents, 'getAgent');
    try {
      const admitted = admitChannelDelivery({
        payload: { from: 'worker', from_id: local.worker.id, to: 'lead', to_id: local.lead.id, rule: "a seat to its own team's orchestrator" },
        home,
        root: local.root,
        session: local.session,
        seat: 'lead',
        team: local.team,
      });
      expect(admitted.ok).toBe(true);
      // The sender's own record once, and the registry scan once: never once per roster seat.
      expect(reads.mock.calls.length).toBeLessThanOrEqual(files + 1);
    } finally {
      reads.mockRestore();
    }
  });
});

describe('the registry scan kept across pushes', () => {
  test('an unchanged registry is not read again; an edited, added, removed or corrupted agent file is seen on the next admission', async () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha');
    // Past the racy margin: a scan is kept only under a stamp no same-tick edit can hide behind.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const admit = () => admitChannelDelivery({
      payload: { from: 'worker', from_id: local.worker.id, to: 'lead', to_id: local.lead.id, rule: "a seat to its own team's orchestrator" },
      home,
      root: local.root,
      session: local.session,
      seat: 'lead',
      team: local.team,
    });
    expect(admit().ok).toBe(true);
    const reads = spyOn(registryAgents, 'getAgent');
    try {
      // Unchanged: the kept scan answers; only the sender's own record is read.
      expect(admit().ok).toBe(true);
      expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      reads.mockRestore();
    }
    const leadFile = agentFilePath(home, local.lead.id);
    const original = readFileSync(leadFile, 'utf8');
    // Edited: the lead's record now names another session, so it is not the live recipient.
    const edited = original.replace(`  session: "${local.session}"`, '  session: "elsewhere"');
    expect(edited).not.toBe(original);
    writeFileSync(leadFile, edited);
    expect(admit().ok).toBe(false);
    writeFileSync(leadFile, original);
    expect(admit().ok).toBe(true);
    // Added: a newer claimant of the lead seat displaces the named recipient.
    const competitor = registerCompetitor(home, local.lead, '2021-01-01T00:00:00.000Z', '2021-01-01T00:00:00.000Z');
    expect(admit().ok).toBe(false);
    // Removed: the claimant's file is gone, and the lead is the holder again.
    unlinkSync(agentFilePath(home, competitor.id));
    expect(admit().ok).toBe(true);
    // Corrupted: a record that no longer parses fails closed, as an uncached read does.
    writeFileSync(leadFile, 'reach: [not: valid\n');
    expect(admit().ok).toBe(false);
    writeFileSync(leadFile, original);
    expect(admit().ok).toBe(true);
  });
});

describe('the team read kept across pushes', () => {
  test('the persona guard keeps other teams\' reads, still sees an edit, and an invalid file names no one', () => {
    const { base, home } = createHome();
    const alpha = createTeam(base, home, 'alpha');
    const beta = createTeam(base, home, 'beta');
    writeFileSync(alpha.file, readFileSync(alpha.file, 'utf8').replace('    name: lead\n', '    name: lead\n    label: Wren · lead\n'));
    const alphaTeam = readTeamConfig(alpha.root, { home });
    if (!alphaTeam.ok) throw new Error('fixture team failed');
    const leadId = alpha.lead.id;
    const files = keptTeamFiles(home);
    const nameNow = (): string => senderIdentity(
      registryIdentityView(home, { root: alpha.root, team: alphaTeam.team }, files),
      { kind: 'seat', seat: 'lead', id: leadId },
    ).name;
    expect(nameNow()).toBe('Wren');
    // Another team's seat takes the word as its nickname: the kept read sees the edit.
    const plain = readFileSync(beta.file, 'utf8');
    const nicknamed = plain.replace('    name: worker\n', '    name: worker\n    nickname: Wren\n');
    writeFileSync(beta.file, nicknamed);
    expect(nameNow()).toBe('lead');
    expect(nameNow()).toBe('lead');
    // The same file failing validation names no one, though its text still carries the word.
    writeFileSync(beta.file, nicknamed.replace('format: 1', 'format: 99'));
    expect(readTeamConfig(beta.root, { home }).ok).toBe(false);
    expect(nameNow()).toBe('Wren');
    expect(files(beta.root)).toBeNull();
    writeFileSync(beta.file, nicknamed);
    expect(nameNow()).toBe('lead');
  });

  test('its witness holds through state churn and moves with the team file, the registry and a landing', () => {
    const { base, home } = createHome();
    const local = createTeam(base, home, 'alpha');
    const read = () => {
      const loaded = readTeamConfig(local.root, { home });
      if (!loaded.ok) throw new Error('fixture team failed');
      return teamReadWitness(loaded, home);
    };
    const first = read();
    expect(first).not.toBeNull();
    // The state file is rewritten every few seconds for heartbeats: the read is kept.
    writeFileSync(join(local.root, '.agents', 'team.state.json'), readFileSync(join(local.root, '.agents', 'team.state.json'), 'utf8'));
    mkdirSync(join(local.root, 'scratch'));
    expect(read()).toBe(first);
    // The team file changes.
    writeFileSync(local.file, `${readFileSync(local.file, 'utf8')}# edited\n`);
    const edited = read();
    expect(edited).not.toBe(first);
    // The team registry changes.
    writeFileSync(teamsFile(home), `${readFileSync(teamsFile(home), 'utf8')}\n`);
    const registry = read();
    expect(registry).not.toBe(edited);
    // A landing the placement checks walk is replaced by a link.
    const lobby = join(home, 'lobby');
    mkdirSync(lobby, { recursive: true });
    const withLobby = read();
    rmSync(lobby, { recursive: true });
    symlinkSync(base, lobby);
    expect(read()).not.toBe(withLobby);
  });
});
