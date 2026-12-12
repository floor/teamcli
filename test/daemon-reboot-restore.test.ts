// Tests for the post-reboot team restore pass:
// 1. Boot UUID gating: runs once per boot; ordinary daemon restart in same boot is a no-op.
// 2. Lead first (resume recorded conversation, else fresh under dev mode or general grant),
//    then seats live before reboot in team.state.json; stopped/parked seats and paused teams stay down.
// 3. Never kills or replaces a live agent TeamCLI did not launch: refuses and names it.
// 4. Load guard waits while loadPerCore exceeds bound, then continues.
// 5. Persisted once-per-boot failure reports go to the team's lead (never into the seat's own
//    inbox) and to the entity main, with zero repeats on later passes; one summary line per team.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueOwnerGeneralGrant } from '../src/client/general-grant.ts';
import { newClientKeyPair } from '../src/client/records.ts';
import { observeRunning, workBootQueue, type BootRunDeps } from '../src/daemon/restore/boot-run.ts';
import {
  planBootQueue,
  readBootQueue,
  readSessionsRunning,
  writeBootQueue,
  writeSessionsRunning,
} from '../src/daemon/restore/boot-sessions.ts';
import {
  observeLiveSeatsForRoute,
  readRebootRestoreState,
  rebootRestoreOwnsBoot,
  runRebootRestorePass,
  type RebootRestoreDeps,
} from '../src/daemon/restore/reboot-restore.ts';
import type { HerdrAgent, PaneProcesses } from '../src/herdr.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { messageKeyOf } from '../src/store/keys.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-12T06:30:00.000Z');
const BOOT_MS = Date.parse('2026-12-12T01:41:34.000Z');
const PRE_BOOT_RECENT = '2026-12-12T01:30:00.000Z';

function makeWorld(opts: { withGeneralGrant?: boolean; pausedTeam?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'reboot-restore-')));
  dirs.push(base);
  const home = join(base, 'home');
  const mainRoot = join(base, 'entity-main');
  const teamRoot = join(base, 'sub-team');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(join(mainRoot, '.agents'), { recursive: true });
  mkdirSync(join(teamRoot, '.agents'), { recursive: true });
  messageKeyOf(home);

  writeFileSync(join(mainRoot, '.agents', 'team.yaml'), [
    'format: 1',
    'project: acme',
    'entity: acme',
    'session: acme',
    'coordinator: chief',
    'operator: chief',
    'workspace:',
    '  mode: shared',
    'trust:',
    `  - ${mainRoot}`,
    `  - ${join(home, '.config', 'team', 'lobbies', 'acme')}`,
    'seats:',
    '  - name: chief',
    '    role: coordinator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    cwd: .',
    '    launch: claude',
    '',
  ].join('\n'));

  writeFileSync(join(teamRoot, '.agents', 'team.yaml'), [
    'format: 1',
    'project: alpha',
    'entity: acme',
    'session: acme-alpha',
    'coordinator: lead',
    'operator: lead',
    'workspace:',
    '  mode: shared',
    'trust:',
    `  - ${teamRoot}`,
    `  - ${join(home, '.config', 'team', 'lobbies', 'acme')}`,
    'seats:',
    '  - name: lead',
    '    role: coordinator',
    '    leads: true',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    cwd: .',
    '    launch: claude',
    '  - name: builder-resumable',
    '    role: implementer',
    '    cli: codex',
    '    vendor: synthetic',
    '    model: Codex',
    '    version: "1"',
    '    cwd: .',
    '    launch: codex',
    '  - name: builder-fresh',
    '    role: implementer',
    '    cli: cursor',
    '    vendor: synthetic',
    '    model: Cursor',
    '    version: "1"',
    '    cwd: .',
    '    launch: cursor',
    '  - name: builder-unlaunched',
    '    role: implementer',
    '    cli: grok',
    '    vendor: synthetic',
    '    model: Grok',
    '    version: "1"',
    '    cwd: .',
    '    launch: grok',
    '  - name: builder-stopped',
    '    role: implementer',
    '    stopped: true',
    '    cli: codex',
    '    vendor: synthetic',
    '    model: Codex',
    '    version: "1"',
    '    cwd: .',
    '    launch: codex',
    '  - name: builder-never-live',
    '    role: implementer',
    '    cli: codex',
    '    vendor: synthetic',
    '    model: Codex',
    '    version: "1"',
    '    cwd: .',
    '    launch: codex',
    '  - name: builder-stale-ghost',
    '    role: implementer',
    '    cli: codex',
    '    vendor: synthetic',
    '    model: Codex',
    '    version: "1"',
    '    cwd: .',
    '    launch: codex',
    '  - name: builder-exited-yesterday',
    '    role: implementer',
    '    cli: claude-code',
    '    vendor: synthetic',
    '    model: Claude',
    '    version: "1"',
    '    cwd: .',
    '    launch: claude',
    '',
  ].join('\n'));

  upsertTeam(home, teamIdOf(mainRoot), {
    project: 'acme',
    root: mainRoot,
    entity: 'acme',
    session: 'acme',
    roster: [{ agent: 'agt_main_chief', seat: 'chief', role: 'coordinator', leads: true }],
    lifecycle: 'running',
  });
  upsertTeam(home, teamIdOf(teamRoot), {
    project: 'alpha',
    root: teamRoot,
    entity: 'acme',
    session: 'acme-alpha',
    roster: [
      { agent: 'agt_alpha_lead', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_alpha_b1', seat: 'builder-resumable', role: 'implementer' },
      { agent: 'agt_alpha_b2', seat: 'builder-fresh', role: 'implementer' },
      { agent: 'agt_alpha_b3', seat: 'builder-unlaunched', role: 'implementer' },
      { agent: 'agt_alpha_b4', seat: 'builder-stopped', role: 'implementer' },
      { agent: 'agt_alpha_b5', seat: 'builder-never-live', role: 'implementer' },
      { agent: 'agt_alpha_b6', seat: 'builder-stale-ghost', role: 'implementer' },
      { agent: 'agt_alpha_b7', seat: 'builder-exited-yesterday', role: 'implementer' },
    ],
    lifecycle: 'running',
  });

  updateState(join(teamRoot, '.agents'), (s) => {
    if (opts.pausedTeam) {
      s.pause = { at: NOW.toISOString(), by: 'owner', reason: 'maintenance', stops: [] };
    }
    const sess = (s.sessions['acme-alpha'] ??= emptySession());
    sess.seats.lead = {
      stage: 'ready',
      pane: 'pane-lead',
      workspace: 'ws-lead',
      agent_session: 'conv-lead-123',
      last_active: PRE_BOOT_RECENT,
      launched: { shell: 100, cli: [200], cli_start: [BOOT_MS - 3_600_000] },
    };
    sess.seats['builder-resumable'] = {
      stage: 'ready',
      pane: 'pane-b1',
      workspace: 'ws-b1',
      agent_session: 'conv-b1-456',
      last_active: PRE_BOOT_RECENT,
      launched: { shell: 101, cli: [201], cli_start: [BOOT_MS - 3_600_000] },
    };
    sess.seats['builder-fresh'] = {
      stage: 'ready',
      pane: 'pane-b2',
      workspace: 'ws-b2',
      last_active: PRE_BOOT_RECENT,
      launched: { shell: 102, cli: [202], cli_start: [BOOT_MS - 3_600_000] },
    };
    sess.seats['builder-unlaunched'] = {
      stage: 'ready',
      pane: 'pane-b3',
      workspace: 'ws-b3',
      last_active: PRE_BOOT_RECENT,
      launched: { shell: 103, cli: [9993], cli_start: [BOOT_MS - 3_600_000] },
    };
    sess.seats['builder-stopped'] = {
      stage: 'ready',
      pane: 'pane-b4',
      workspace: 'ws-b4',
      last_active: PRE_BOOT_RECENT,
    };
    // builder-stale-ghost: stage=launched, no cli_start, 20 days old (like builder-1 / operator-1)
    sess.seats['builder-stale-ghost'] = {
      stage: 'launched',
      pane: 'pane-b6',
      workspace: 'ws-b6',
      last_active: '2026-11-22T07:56:03.292Z',
    };
    // builder-exited-yesterday: exited 5h before reboot on quota (presence_applied 20:44Z < boot - 2h)
    sess.seats['builder-exited-yesterday'] = {
      stage: 'ready',
      pane: 'pane-b7',
      workspace: 'ws-b7',
      agent_session: 'conv-b7-old',
      last_active: NOW.toISOString(),
      launched: { shell: 107, cli: [207], cli_start: [Date.parse('2026-12-08T22:48:28.000Z')] },
      presence_applied: { seat_id: 'seat_b7', binding: 'prs_b7', seq: 1, applied_at: '2026-12-11T20:44:52.140Z' },
    };
    // builder-never-live has NO entry in team.state.json
  });

  if (opts.withGeneralGrant !== false) {
    const pair = newClientKeyPair();
    const issued = issueOwnerGeneralGrant(home, {
      clientId: 'entity-main-client',
      publicKey: pair.publicKey,
      entities: ['acme'],
      ops: ['up', 'down', 'restart', 'forget'],
      mayIssue: false,
      expires: new Date(NOW.getTime() + 7 * 86_400_000),
    }, NOW);
    if (!issued.ok) throw new Error(issued.why);
  }

  mkdirSync(join(mainRoot, '.agents', 'send-drops', 'acme', 'chief'), { recursive: true });
  mkdirSync(join(teamRoot, '.agents', 'send-drops', 'acme-alpha', 'lead'), { recursive: true });

  return { base, home, mainRoot, teamRoot };
}

describe('post-reboot team restore pass', () => {
  test('runs once per boot, restores lead first then live seats, skips stopped/never-live, refuses unlaunched agents, and reports once per boot', async () => {
    const w = makeWorld({ withGeneralGrant: true });
    const BOOT = 'BOOT-UUID-0002';
    writeBootQueue(w.home, {
      boot: BOOT,
      from: 'BOOT-UUID-0001',
      pending: [],
      settled: [{ route: { root: w.teamRoot, team: 'alpha', session: 'acme-alpha' }, outcome: 'started' }],
    });

    const agents: HerdrAgent[] = [
      // lead and builder-resumable panes are back at bare shells; builder-fresh pane is gone
      { name: null, agent: null, pane: 'pane-lead', workspace: 'ws-lead', status: 'unknown', cwd: w.teamRoot },
      { name: null, agent: null, pane: 'pane-b1', workspace: 'ws-b1', status: 'unknown', cwd: w.teamRoot },
      // builder-unlaunched holds a live grok process NOT launched by TeamCLI (pid 777 != 9993)
      { name: null, agent: 'grok', pane: 'pane-b3', workspace: 'ws-b3', status: 'idle', cwd: w.teamRoot },
    ];
    const procs: Record<string, PaneProcesses> = {
      'pane-lead': { shell: 100, foreground: [100] },
      'pane-b1': { shell: 101, foreground: [101] },
      'pane-b3': { shell: 103, foreground: [777] },
    };

    const calls: string[] = [];
    const logs: string[] = [];
    const deps: RebootRestoreDeps = {
      home: w.home,
      bootId: async () => BOOT,
      bootTimeMs: async () => BOOT_MS,
      agents: () => agents,
      processes: (_s, pane) => procs[pane] ?? null,
      loadPerCore: () => 0.5,
      wait: async () => true,
      now: () => NOW,
      log: (line) => logs.push(line),
      gapMs: 0,
      restoreSeat: async (input) => {
        calls.push(`${input.seat}:${input.mode}${input.conversation ? `:${input.conversation}` : ''}`);
        return { ok: true };
      },
    };

    // 1. Dry-run is read-only: plans lead first, writes no state and calls no restoreSeat
    const dry = await runRebootRestorePass(deps, { dryRun: true });
    expect(dry.ran).toBe(true);
    expect(calls).toEqual([]);
    expect(readRebootRestoreState(w.home)).toBeNull();
    expect(dry.plans[0]!.seats.map((s) => `${s.seat}:${s.kind}`), dry.plans[0]!.skippedTeam).toEqual([
      'lead:resume',
      'builder-resumable:resume',
      'builder-fresh:fresh',
      'builder-unlaunched:refused',
      'builder-stopped:skipped',
    ]);

    // 2. Real pass: restores lead first, then builder-resumable (resume) and builder-fresh (fresh);
    // refuses builder-unlaunched (never killed/replaced); skips builder-stopped and builder-never-live.
    const run1 = await runRebootRestorePass(deps);
    expect(run1.ran).toBe(true);
    expect(calls).toEqual([
      'lead:resume:conv-lead-123',
      'builder-resumable:resume:conv-b1-456',
      'builder-fresh:fresh',
    ]);
    expect(run1.results).toHaveLength(1);
    expect(run1.results[0]!.summaryLine).toContain('reboot-restore acme-alpha: restored 3, left down 1');
    expect(run1.results[0]!.summaryLine).toContain('builder-unlaunched: pane pane-b3 (grok) holds a live agent TeamCLI did not launch; left untouched');

    // Persisted failure report sent once to team lead AND to entity main
    const leadDrops = readdirSync(join(w.teamRoot, '.agents', 'send-drops', 'acme-alpha', 'lead')).filter((f) => !f.startsWith('.') && !f.endsWith('.json'));
    const mainDrops = readdirSync(join(w.mainRoot, '.agents', 'send-drops', 'acme', 'chief')).filter((f) => !f.startsWith('.') && !f.endsWith('.json'));
    expect(leadDrops).toHaveLength(1);
    expect(mainDrops).toHaveLength(1);
    expect(readFileSync(join(w.mainRoot, '.agents', 'send-drops', 'acme', 'chief', mainDrops[0]!), 'utf8'))
      .toContain('acme-alpha: reboot-restore could not restore builder-unlaunched');

    // 3. Ordinary daemon restart in the SAME boot -> no-op, zero repeats!
    const run2 = await runRebootRestorePass(deps);
    expect(run2.ran).toBe(false);
    expect(calls).toHaveLength(3);
    expect(readdirSync(join(w.mainRoot, '.agents', 'send-drops', 'acme', 'chief')).filter((f) => !f.startsWith('.') && !f.endsWith('.json'))).toHaveLength(1);
  });

  test('waits under load guard until load drops, and skips paused teams', async () => {
    const w = makeWorld({ withGeneralGrant: true, pausedTeam: true });
    const BOOT = 'BOOT-UUID-0003';
    writeBootQueue(w.home, {
      boot: BOOT,
      from: 'BOOT-UUID-0002',
      pending: [],
      settled: [{ route: { root: w.teamRoot, team: 'alpha', session: 'acme-alpha' }, outcome: 'started' }],
    });

    const loads = [6.0, 4.5, 1.2];
    let idx = 0;
    let waits = 0;
    const logs: string[] = [];
    const deps: RebootRestoreDeps = {
      home: w.home,
      bootId: async () => BOOT,
      agents: () => [],
      processes: () => null,
      loadPerCore: () => loads[Math.min(idx++, loads.length - 1)]!,
      wait: async () => { waits += 1; return true; },
      now: () => NOW,
      log: (line) => logs.push(line),
      loadMaxPerCore: 3,
      retryMs: 1,
      gapMs: 0,
      restoreSeat: async () => ({ ok: true }),
    };

    const out = await runRebootRestorePass(deps);
    expect(out.ran).toBe(true);
    expect(waits).toBe(2);
    expect(logs.some((l) => l.includes('exceeds limit 3'))).toBe(true);
    expect(logs.some((l) => l.includes('skipped (team is paused)'))).toBe(true);
    expect(existsSync(join(w.home, '.config', 'team', 'reboot-restore-state.json'))).toBe(true);
    expect(rebootRestoreOwnsBoot(w.home, BOOT)).toBe(true);
    expect(rebootRestoreOwnsBoot(w.home, 'OTHER-BOOT')).toBe(false);
    expect(rebootRestoreOwnsBoot(w.home, null)).toBe(false);
  });

  test('writes liveSeats in sessions-running.json, preserves through boot-restore.json, and restores exact live set', async () => {
    const w = makeWorld({ withGeneralGrant: true });
    // Make builder-resumable quiet for 10h before boot (would miss 2h fallback window),
    // while builder-fresh was recently active (would pass fallback) but exited before reboot.
    const QUIET_PRE_BOOT = '2026-12-11T15:00:00.000Z';
    updateState(join(w.teamRoot, '.agents'), (s) => {
      const sess = s.sessions['acme-alpha']!;
      sess.seats['builder-resumable']!.last_active = QUIET_PRE_BOOT;
      sess.seats['builder-resumable']!.presence_applied = { seat_id: 'seat_b1', binding: 'prs_b1', seq: 1, applied_at: QUIET_PRE_BOOT };
      sess.seats['builder-resumable']!.launched = { shell: 200, cli: [201], cli_start: [1765460000000] };
      sess.seats['lead']!.launched = { shell: 100, cli: [101], cli_start: [1765460000000] };
      sess.seats['builder-fresh']!.launched = { shell: 300, cli: [301], cli_start: [1765460000000] };
    });

    const route = { root: w.teamRoot, team: 'alpha', session: 'acme-alpha' };
    const preBootAgents: HerdrAgent[] = [
      { name: 'lead', agent: 'claude', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', cwd: w.teamRoot },
      { name: 'builder-resumable', agent: 'codex', pane: 'pane-b1', workspace: 'ws-b1', status: 'idle', cwd: w.teamRoot },
      { name: 'builder-fresh', agent: null, pane: 'pane-b2', workspace: 'ws-b2', status: 'unknown', cwd: w.teamRoot },
      { name: 'builder-unlaunched', agent: 'grok', pane: 'pane-b3', workspace: 'ws-b3', status: 'running', cwd: w.teamRoot },
    ];
    const preBootProcs: Record<string, PaneProcesses> = {
      'pane-lead': { shell: 100, foreground: [101] },
      'pane-b1': { shell: 200, foreground: [201] },
      'pane-b2': { shell: 300, foreground: [300] },
      'pane-b3': { shell: 400, foreground: [499] },
    };

    // 1. Daemon observation pass before reboot writes BootRoute.liveSeats into sessions-running.json
    const OLD_BOOT = 'BOOT-UUID-OLD-0001';
    let ticks = 0;
    const bootDeps: BootRunDeps = {
      bootId: async () => OLD_BOOT,
      readObserved: () => readSessionsRunning(w.home),
      writeObserved: (rec) => writeSessionsRunning(w.home, rec),
      dropObserved: () => true,
      readQueue: () => readBootQueue(w.home),
      writeQueue: (q) => writeBootQueue(w.home, q),
      sessions: async () => new Map([['acme-alpha', true]]),
      start: async () => ({ kind: 'started' }),
      lock: () => ({ release: () => {} }),
      childState: () => 'gone',
      hosted: () => [route],
      liveSeatsOf: async (r) => observeLiveSeatsForRoute(r, {
        agents: () => preBootAgents,
        processes: (_s, pane) => preBootProcs[pane] ?? null,
      }),
      lifecycleProblem: () => null,
      loadPerCore: () => 0.5,
      wait: async () => (ticks++ === 0),
      now: () => BOOT_MS - 10_000,
      log: () => {},
      facts: async () => ({
        boot: 'BOOT-UUID-NEW-0002',
        hosted: route,
        registry: { root: w.teamRoot, team: 'alpha', session: 'acme-alpha', lifecycle: 'running' },
      }),
      factsNow: () => ({
        boot: 'BOOT-UUID-NEW-0002',
        hosted: route,
        registry: { root: w.teamRoot, team: 'alpha', session: 'acme-alpha', lifecycle: 'running' },
      }),
      loadMaxPerCore: 3,
      observeEveryMs: 1,
      retryMs: 1,
      gapMs: 0,
      budgetMs: 10_000,
    };

    await observeRunning(bootDeps, OLD_BOOT);
    const observed = readSessionsRunning(w.home);
    expect(observed?.running).toEqual([{
      root: w.teamRoot,
      team: 'alpha',
      session: 'acme-alpha',
      liveSeats: ['builder-resumable', 'lead'],
    }]);

    // 2. After reboot: planBootQueue + writeBootQueue + readBootQueue + workBootQueue preserve liveSeats
    const NEW_BOOT = 'BOOT-UUID-NEW-0002';
    const planned = planBootQueue(observed, null, NEW_BOOT);
    expect(planned?.isNew).toBe(true);
    expect(planned?.queue.pending[0]?.liveSeats).toEqual(['builder-resumable', 'lead']);
    writeBootQueue(w.home, planned!.queue);
    const reloaded = readBootQueue(w.home)!;
    expect(reloaded.pending[0]?.liveSeats).toEqual(['builder-resumable', 'lead']);

    await workBootQueue({
      ...bootDeps,
      bootId: async () => NEW_BOOT,
      sessions: async () => new Map([['acme-alpha', false]]),
      wait: async () => true,
    }, reloaded);

    const settled = readBootQueue(w.home)!;
    expect(settled.settled[0]?.route.liveSeats).toEqual(['builder-resumable', 'lead']);

    // 3. Reboot restore uses exact liveSeats: restores quiet builder-resumable, skips exited builder-fresh!
    const calls: string[] = [];
    const restoreOut = await runRebootRestorePass({
      home: w.home,
      bootId: async () => NEW_BOOT,
      bootTimeMs: async () => BOOT_MS,
      agents: () => [],
      processes: () => null,
      loadPerCore: () => 0.5,
      wait: async () => true,
      now: () => NOW,
      log: () => {},
      gapMs: 0,
      restoreSeat: async (req) => {
        calls.push(`${req.seat}:${req.mode}`);
        return { ok: true };
      },
    });
    expect(restoreOut.ran).toBe(true);
    expect(calls).toEqual(['lead:resume', 'builder-resumable:resume']);
  });
});
