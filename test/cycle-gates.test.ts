// Targeted unit tests for Step 1B `cycle=build` entry-point gates (synthetic fixtures only).
// Covers: shared refusal builder, send (+ remote-main & owner/lifecycle exemptions),
// ciLaneBeat (skip + log once), wait ci-lane, next (reviewer/tester vs builder & --release),
// add --temporary (reviewer/tester vs implementer), gh (pr create/review vs reads), and pr check (warn only).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf } from '../src/approve/approval.ts';
import { ciLaneBeat } from '../src/ci/lane-runtime.ts';
import { runAdd, type AddSources } from '../src/commands/add.ts';
import type { DoctorSources } from '../src/commands/doctor.ts';
import { runGitHub } from '../src/commands/git.ts';
import { runNext } from '../src/commands/next.ts';
import { pr } from '../src/commands/pr.ts';
import { runSend, type SendHost } from '../src/commands/send.ts';
import type { Launch } from '../src/commands/up.ts';
import { runWait } from '../src/commands/wait.ts';
import { loadTeamFile } from '../src/file/load.ts';
import {
  CYCLE_OPEN_MILESTONE_CMD,
  cycleBuildRefusalMessage,
  cycleBuildWarningMessage,
  cycleRefusalLogLine,
  isCycleGatedRole,
  cycleSendBlockedKind,
  readSendWorkKind,
  refuseCycleBuild,
} from '../src/policy/cycle-gate.ts';
import { writePolicySet } from '../src/policy/sources.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { CLAUDE_IDLE, gitEnv, recordRenames, testIo } from './helpers.ts';

const NOW = new Date('2026-12-13T12:00:00Z');
const owner = { kind: 'owner' } as const;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'ignore',
    env: gitEnv(),
  });
}

function makeWorld(projectName = 'cycle-proj') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cycle-gates-')));
  dirs.push(base);
  const home = join(base, 'home');
  const lobby = join(home, '.config', 'team', 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });

  const root = join(base, projectName);
  mkdirSync(join(root, '.agents'), { recursive: true });
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), `${projectName}\n`);
  git(root, 'add', 'README.md');
  git(root, 'commit', '-q', '-m', 'init');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', '-u', 'origin', 'main');

  const yaml = `format: 1
entity: acme-entity
project: ${projectName}
session: ${projectName}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
workspace:
  mode: shared
  base: main
tasks:
  source: file
  path: .agents/tasks.yaml
seats:
  - name: lead
    role: coordinator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: builder-1
    role: implementer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: reviewer-1
    role: reviewer
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
  - name: tester-1
    role: tester
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude --model claude-opus-5-5
`;
  writeFileSync(join(root, '.agents', 'team.yaml'), yaml);
  writeFileSync(join(root, '.agents', 'tasks.yaml'), `- id: T-1\n  title: Build task\n`);
  const loaded = loadTeamFile(root, { home });
  if (!loaded.ok) throw new Error(loaded.errors.map((e) => e.message).join('; '));
  writeApproval(
    storePath(loaded.team.project, loaded.root, home),
    { approval: approvalOf(loaded.team, loaded.root, NOW), file: yaml },
    loaded.team.seats,
    home,
    NOW,
  );
  upsertTeam(home, teamIdOf(root), {
    root,
    project: projectName,
    session: projectName,
    lobby,
    lifecycle: 'running',
    roster: [
      { agent: 'agt_000000000001', seat: 'lead', role: 'coordinator', leads: true },
      { agent: 'agt_000000000002', seat: 'builder-1', role: 'implementer' },
      { agent: 'agt_000000000003', seat: 'reviewer-1', role: 'reviewer' },
      { agent: 'agt_000000000004', seat: 'tester-1', role: 'tester' },
    ],
  });
  updateState(join(root, '.agents'), (state) => {
    const sess = (state.sessions[projectName] ??= emptySession());
    sess.seats.lead = { stage: 'ready', pane: 'pane-lead' };
    sess.seats['builder-1'] = { stage: 'ready', pane: 'pane-builder' };
    sess.seats['reviewer-1'] = { stage: 'ready', pane: 'pane-reviewer' };
    sess.seats['tester-1'] = { stage: 'ready', pane: 'pane-tester' };
  });

  const setCycle = (value: 'build' | 'milestone') => {
    const saved = writePolicySet(
      home,
      { level: 'team', target: teamIdOf(root), teamRoot: root, name: 'cycle', value },
      { now: NOW },
    );
    expect(saved.ok, saved.ok ? undefined : saved.why).toBe(true);
  };
  const teamLog = () => {
    try { return readFileSync(join(root, '.agents', 'team.log'), 'utf8'); } catch { return ''; }
  };

  return { base, home, lobby, root, dir: join(root, '.agents'), projectName, setCycle, teamLog };
}

function fakeSendHost(home: string, session: string, extra: Partial<SendHost> = {}): SendHost {
  return {
    home,
    now: () => NOW,
    sleep: async () => {},
    agents: () => [
      { name: 'lead', pane: 'pane-lead', workspace: 'ws-lead', status: 'idle', agent: 'claude-code', cwd: home },
      { name: 'builder-1', pane: 'pane-builder', workspace: 'ws-builder', status: 'idle', agent: 'claude-code', cwd: home },
      { name: 'reviewer-1', pane: 'pane-reviewer', workspace: 'ws-reviewer', status: 'idle', agent: 'claude-code', cwd: home },
      { name: 'tester-1', pane: 'pane-tester', workspace: 'ws-tester', status: 'idle', agent: 'claude-code', cwd: home },
    ],
    native: {
      send: async () => ({ delivered: true, mode: 'drop' as const }),
      paneText: () => CLAUDE_IDLE,
    },
    typeLine: () => true,
    ...extra,
  } as unknown as SendHost;
}

describe('shared cycle-gate refusal builder', () => {
  test('formats plain and JSON refusals and appends one team.log line', () => {
    const w = makeWorld('fmt-proj');
    expect(isCycleGatedRole('reviewer')).toBe(true);
    expect(isCycleGatedRole('tester')).toBe(true);
    expect(isCycleGatedRole('implementer')).toBe(false);
    expect(isCycleGatedRole('coordinator')).toBe(false);

    const ioPlain = testIo(w.root, owner);
    const code1 = refuseCycleBuild({
      io: ioPlain,
      json: false,
      command: 'send',
      id: 'send.cycle-blocked',
      project: 'fmt-proj',
      target: 'reviewer-1',
      caller: 'lead',
      dir: w.dir,
      now: NOW,
    });
    expect(code1).toBe(1);
    expect(ioPlain.err).toBe(`team send: ${cycleBuildRefusalMessage('fmt-proj')}\n`);
    expect(w.teamLog()).toContain(cycleRefusalLogLine('send', 'reviewer-1', 'lead'));

    const ioJson = testIo(w.root, owner);
    const code2 = refuseCycleBuild({
      io: ioJson,
      json: true,
      command: 'next',
      id: 'next.cycle-blocked',
      project: 'fmt-proj',
      target: 'tester-1 (tester)',
      caller: 'tester-1',
      dir: w.dir,
      now: NOW,
    });
    expect(code2).toBe(1);
    const doc = JSON.parse(ioJson.out);
    expect(doc.error.id).toBe('next.cycle-blocked');
    expect(doc.error.message).toContain('cycle=build');
    expect(doc.error.repair).toBe(CYCLE_OPEN_MILESTONE_CMD);
  });
});

describe('send.ts and remote-main cycle=build gate', () => {
  test('refuses seat work send and --brief to reviewer/tester in build, allows owner & builder & milestone', async () => {
    const w = makeWorld('send-gate');
    w.setCycle('build');

    const leadCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-lead', session: w.projectName };

    // 1. Lead work send to reviewer -> refused
    const io1 = testIo(w.root, leadCaller);
    const rc1 = await runSend(['reviewer-1', 'please review this'], io1, fakeSendHost(w.home, w.projectName));
    expect(rc1).toBe(1);
    expect(io1.err).toContain('cycle=build');
    expect(w.teamLog()).toContain('cycle: refused send (reviewer-1)');

    // 2. Lead --brief to tester -> refused (JSON)
    const briefPath = join(w.base, 'brief.md');
    writeFileSync(briefPath, 'test brief\n');
    const io2 = testIo(w.root, leadCaller);
    const rc2 = await runSend(['tester-1', '--brief', briefPath, '--json'], io2, fakeSendHost(w.home, w.projectName));
    expect(rc2).toBe(1);
    expect(JSON.parse(io2.out).error.id).toBe('send.cycle-blocked');
    expect(w.teamLog()).toContain('cycle: refused send (brief -> tester-1)');

    // 3. remote-main send to reviewer -> refused
    const io3 = testIo(w.root, owner);
    const rc3 = await runSend(
      ['reviewer-1', 'review request'],
      io3,
      fakeSendHost(w.home, w.projectName, {
        remoteMain: {
          entity: 'acme-entity',
          seat: 'orchestrator',
          team: 'acme-entity',
          machine: 'mac',
          recheck: () => ({ ok: true }),
        },
      }),
    );
    expect(rc3).toBe(1);
    expect(io3.err).toContain('cycle=build');

    // 4. Owner terminal send to reviewer -> NOT blocked by cycle gate
    const io4 = testIo(w.root, owner);
    await runSend(['reviewer-1', 'owner ping'], io4, fakeSendHost(w.home, w.projectName));
    expect(io4.err).not.toContain('cycle=build');

    // 5. Lead send to builder-1 -> NOT blocked by cycle gate
    const io5 = testIo(w.root, leadCaller);
    await runSend(['builder-1', 'build work'], io5, fakeSendHost(w.home, w.projectName));
    expect(io5.err).not.toContain('cycle=build');

    // 6. Switch to milestone -> lead send to reviewer is NOT blocked by cycle gate
    w.setCycle('milestone');
    const io6 = testIo(w.root, leadCaller);
    await runSend(['reviewer-1', 'milestone review'], io6, fakeSendHost(w.home, w.projectName));
    expect(io6.err).not.toContain('cycle=build');
  });
});

describe('send work kind is explicit and independent of the receiving role', () => {
  const principal = (session: string) => ({ kind: 'seat' as const, name: 'lead', pane: 'pane-lead', session });

  test('the leading work header is explicit, bounded and unambiguous', () => {
    for (const role of ['coordinator', 'implementer', 'operator', 'reviewer', 'tester', undefined]) {
      for (const kind of ['build', 'merge']) expect(cycleSendBlockedKind(role, `Work-Kind: ${kind}\n\nWork.`)).toBeNull();
      for (const kind of ['review', 'test']) expect(cycleSendBlockedKind(role, `Work-Kind: ${kind}\n\nWork.`)).toBe(kind);
    }
    expect(readSendWorkKind('\uFEFF\r\nwork-kind: test\r\n\r\nWork.').kind).toBe('test');
    expect(readSendWorkKind('kind: task\n\nWork.').kind).toBeNull();
    expect(cycleSendBlockedKind('reviewer', 'unmarked')).toBe('unknown');
    expect(cycleSendBlockedKind('implementer', 'unmarked')).toBeNull();
    expect(cycleSendBlockedKind('implementer', 'Work-Kind: build\nWork-Kind: review\n\nWork.')).toBe('ambiguous');
    const invalid = cycleSendBlockedKind('implementer', 'Work-Kind: ' + 'x'.repeat(10000));
    expect(invalid!.length).toBeLessThanOrEqual(64);
  });

  test('build briefs and merge lines pass to reviewers and testers during build', async () => {
    const w = makeWorld('kind-build'); w.setCycle('build');
    const brief = join(w.base, 'build.md'); writeFileSync(brief, 'Work-Kind: build\n\nImplement the fix.\n');
    for (const seat of ['reviewer-1', 'tester-1']) {
      for (const words of [[seat, '--brief', brief], [seat, 'Work-Kind: merge\n\nMerge the ready tip.']]) {
        const io = testIo(w.root, principal(w.projectName));
        const rc = await runSend([...words, '--dry-run'], io, fakeSendHost(w.home, w.projectName));
        expect(io.err).not.toContain('cycle=build'); expect(rc, io.err).toBe(0);
      }
    }
  });

  test('declared review and test work refuse every receiving role and name the kind', async () => {
    const w = makeWorld('kind-review'); w.setCycle('build');
    for (const kind of ['review', 'test']) for (const seat of ['lead', 'builder-1', 'reviewer-1', 'tester-1']) {
      const io = testIo(w.root, seat === 'lead' ? { ...principal(w.projectName), name: 'builder-1', pane: 'pane-builder' } : principal(w.projectName));
      expect(await runSend([seat, `Work-Kind: ${kind}\n\nDo the work.`, '--dry-run'], io, fakeSendHost(w.home, w.projectName)), io.err).toBe(1);
      expect(io.err).toContain('cycle=build'); expect(io.err).toContain(`work kind=${kind}`);
    }
  });

  test('file and stdin briefs use the delivered body header; a subject cannot declare the kind', async () => {
    const w = makeWorld('kind-files'); w.setCycle('build');
    const brief = join(w.base, 'review.md'); writeFileSync(brief, 'Work-Kind: review\n\nReview this.\n');
    const io = testIo(w.root, principal(w.projectName));
    expect(await runSend(['builder-1', '--file', brief, '--json'], io, fakeSendHost(w.home, w.projectName))).toBe(1);
    const refused = JSON.parse(io.out); expect(refused.error.id).toBe('send.cycle-blocked');
    expect(refused.error.message).toContain('work kind=review');
    const piped = testIo(w.root, principal(w.projectName)); piped.stdin = () => 'Work-Kind: build\n\nImplement this.';
    expect(await runSend(['reviewer-1', '--brief', '-', '--dry-run'], piped, fakeSendHost(w.home, w.projectName)), piped.err).toBe(0);
    const subject = testIo(w.root, principal(w.projectName));
    expect(await runSend(['reviewer-1', 'unmarked work', '--subject', 'Work-Kind: build'], subject, fakeSendHost(w.home, w.projectName))).toBe(1);
    expect(subject.err).toContain('work kind=unknown');
  });

  test('unknown reviewer/tester work stays closed and malformed declarations cannot hide a restricted kind', async () => {
    const w = makeWorld('kind-unknown'); w.setCycle('build');
    for (const body of ['unmarked work', 'Work-Kind: build\nWork-Kind: review\n\nWork.', 'Work-Kind: release\n\nWork.']) {
      const io = testIo(w.root, principal(w.projectName));
      expect(await runSend(['reviewer-1', body], io, fakeSendHost(w.home, w.projectName))).toBe(1);
      expect(io.err).toContain('cycle=build'); expect(io.err).toContain('work kind=');
    }
    const invalid = testIo(w.root, principal(w.projectName));
    expect(await runSend(['builder-1', 'Work-Kind: release\n\nWork.'], invalid, fakeSendHost(w.home, w.projectName))).toBe(1);
    expect(invalid.err).toContain('work kind=release');
    const ordinary = testIo(w.root, principal(w.projectName));
    expect(await runSend(['builder-1', 'unmarked work', '--dry-run'], ordinary, fakeSendHost(w.home, w.projectName)), ordinary.err).toBe(0);
  });

  test('remote-main uses the same body declaration and keeps caller attribution', async () => {
    const w = makeWorld('kind-remote'); w.setCycle('build');
    const host = fakeSendHost(w.home, w.projectName, { remoteMain: { entity: 'acme-entity', seat: 'orchestrator',
      team: 'acme-entity', machine: 'peer', origin: { seat: 'chief', team: 'source' }, recheck: () => ({ ok: true }) } });
    const build = testIo(w.root, owner);
    expect(await runSend(['reviewer-1', 'Work-Kind: merge\n\nMerge tip.', '--dry-run'], build, host), build.err).toBe(0);
    const review = testIo(w.root, owner);
    expect(await runSend(['builder-1', 'Work-Kind: review\n\nReview tip.'], review, host)).toBe(1);
    expect(review.err).toContain('work kind=review'); expect(w.teamLog()).toContain('chief@source');
  });

  test('a milestone allows declared review work while the existing owner and lifecycle exceptions stand', async () => {
    const w = makeWorld('kind-milestone'); w.setCycle('milestone');
    const io = testIo(w.root, principal(w.projectName));
    expect(await runSend(['reviewer-1', 'Work-Kind: review\n\nReview tip.', '--dry-run'], io, fakeSendHost(w.home, w.projectName)), io.err).toBe(0);
    w.setCycle('build'); const own = testIo(w.root, owner);
    expect(await runSend(['reviewer-1', 'Work-Kind: test\n\nOwner work.', '--dry-run'], own, fakeSendHost(w.home, w.projectName)), own.err).toBe(0);
  });
});

describe('ciLaneBeat cycle=build gate', () => {
  test('skips automatic reviewer asks and logs once per build cycle', async () => {
    const w = makeWorld('lane-gate');
    w.setCycle('build');

    const rulesPath = join(w.root, '.agents', 'lane-rules.json');
    const scriptPath = join(w.root, '.agents', 'fast-lane-measure.ts');
    writeFileSync(scriptPath, 'export {};\n');
    writeFileSync(rulesPath, JSON.stringify({
      version: 2,
      repository: 'floor/material',
      bases: ['next', 'main'],
      corePaths: ['src/core/**'],
      lanes: { fast: { reviewers: 1, firstVerdictMinutes: 5 }, core: { reviewers: 2, firstVerdictMinutes: 20 } },
      labs: { a: { models: ['GPT'] }, b: { models: ['Claude'] }, c: { models: ['Gemini'] } },
      reviewers: [{ address: `reviewer-1@${w.projectName}`, lab: 'c' }],
      escalation: { lead: `lead@${w.projectName}` },
      gateLog: {
        marker: '<!-- material-gate-log v1 -->',
        header: '^Gate log v1$',
        head: '^Head: ([0-9a-f]{40})$',
        next: '^Next: ([0-9a-f]{40})$',
        lane: '^Lane: (fast|core)$',
        row: String.raw`^\| (static|tests|build|package|browser|extra) \| \`?([^|\`]+?)\`? \| (pass|fail|n/a(?:: [^|]+)?) \| (\d+) \|$`.replaceAll('\\`', '`'),
        engines: '^Engines: ((?:chromium|firefox|webkit)(?: (?:chromium|firefox|webkit))*)$',
        size: '^Size: (.+)$',
        result: '^Result: (pass|fail)$',
        total: String.raw`^Total: (\d+) s$`,
        signature: String.raw`^\*\*Agent:\*\* (.+?) · (.+)$`,
      },
    }));
    writeFileSync(
      join(w.home, '.config', 'team', 'ci-lane.json'),
      JSON.stringify({ root: w.root, rules: rulesPath }),
    );

    const logs: string[] = [];
    let sendCalls = 0;
    let ghCalls = 0;
    const sources = {
      github: async () => { ghCalls += 1; return { code: 0, stdout: '[]', stderr: '' }; },
      agents: async () => [],
    };

    // First beat: logs once, skips github/send
    await ciLaneBeat({
      home: w.home,
      now: NOW,
      hosted: [w.root],
      send: async () => { sendCalls += 1; return { ok: true, code: 0, id: null, staged: false, text: '' }; },
      log: (line) => logs.push(line),
    }, sources);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('cycle=build');
    expect(sendCalls).toBe(0);
    expect(ghCalls).toBe(0);
    expect(w.teamLog()).toContain('cycle: refused ci-lane (reviewer-asks) for daemon: cycle=build');

    // Second beat 2 minutes later: still in build -> does NOT log a second time
    await ciLaneBeat({
      home: w.home,
      now: new Date(NOW.getTime() + 120_000),
      hosted: [w.root],
      send: async () => { sendCalls += 1; return { ok: true, code: 0, id: null, staged: false, text: '' }; },
      log: (line) => logs.push(line),
    }, sources);

    expect(logs).toHaveLength(1);
    expect(sendCalls).toBe(0);
    expect(ghCalls).toBe(0);
  });
});

describe('wait.ts (team wait ci-lane) cycle=build gate', () => {
  test('refuses team wait ci-lane in build and logs to team.log', async () => {
    const w = makeWorld('wait-gate');
    w.setCycle('build');

    const io = testIo(w.root, { kind: 'seat', name: 'lead', pane: 'pane-lead', session: w.projectName });
    const sha = 'a'.repeat(40);
    const rc = await runWait(['ci-lane', '42', sha], io, {
      home: w.home,
      now: () => NOW,
      github: async () => ({ code: 0, stdout: '{}', stderr: '' }),
      spawnWatcher: () => null,
      probe: { alive: () => false, startOf: () => null },
    });
    expect(rc).toBe(1);
    expect(io.err).toContain('cycle=build');
    expect(io.err).toContain(CYCLE_OPEN_MILESTONE_CMD);
    expect(w.teamLog()).toContain('cycle: refused wait ci-lane (pr #42)');
  });
});

describe('next.ts cycle=build gate', () => {
  test('refuses reviewer and tester claims in build, allows --release, builder claims, and milestone claims', async () => {
    const w = makeWorld('next-gate');
    w.setCycle('build');

    const reviewer = { kind: 'seat' as const, name: 'reviewer-1', pane: 'pane-reviewer', session: w.projectName };
    const tester = { kind: 'seat' as const, name: 'tester-1', pane: 'pane-tester', session: w.projectName };
    const builder = { kind: 'seat' as const, name: 'builder-1', pane: 'pane-builder', session: w.projectName };

    // 1. Reviewer claim refused (plain)
    const io1 = testIo(w.root, reviewer);
    expect(await runNext([], io1, { home: w.home, now: () => NOW.getTime() })).toBe(1);
    expect(io1.err).toContain('cycle=build');
    expect(w.teamLog()).toContain('cycle: refused next (reviewer-1 (reviewer)) for reviewer-1: cycle=build');

    // 2. Tester claim refused (JSON)
    const io2 = testIo(w.root, tester);
    expect(await runNext(['--json'], io2, { home: w.home, now: () => NOW.getTime() })).toBe(1);
    expect(JSON.parse(io2.out).error.id).toBe('next.cycle-blocked');

    // 3. Reviewer --release stays allowed
    const io3 = testIo(w.root, reviewer);
    expect(await runNext(['--release'], io3, { home: w.home, now: () => NOW.getTime() })).toBe(0);

    // 4. Builder claim stays allowed in build
    const io4 = testIo(w.root, builder);
    expect(await runNext([], io4, { home: w.home, now: () => NOW.getTime() })).toBe(0);
    expect(io4.out).toContain('T-1');

    // Release builder's lease and switch to milestone -> reviewer claim now succeeds
    await runNext(['--release'], testIo(w.root, builder), { home: w.home, now: () => NOW.getTime() });
    w.setCycle('milestone');
    const io5 = testIo(w.root, reviewer);
    expect(await runNext([], io5, { home: w.home, now: () => NOW.getTime() }), io5.out + io5.err).toBe(0);
    expect(io5.out).toContain('T-1');
  });
});

describe('add.ts (--temporary reviewer/tester) cycle=build gate', () => {
  function makeAddSources(home: string): AddSources {
    let clock = NOW.getTime();
    const launch: Launch = {
      sessionState: () => 'running',
      startServer: () => true,
      sessionUp: () => true,
      createWorkspace: () => ({ pane: 'pane-tmp', workspace: 'ws-tmp' }),
      paneRun: () => true,
      renameAgent: () => true,
      closeWorkspace: () => true,
      agentPanes: () => [],
      agents: () => [],
      workspacePanes: () => ['pane-tmp'],
      paneText: () => CLAUDE_IDLE,
      foreground: () => ['claude'],
      sleep: async (ms) => { clock += ms; },
      now: () => new Date(clock),
    };
    recordRenames(launch);
    const doctor: DoctorSources = {
      version: () => '2.1.288',
      onPath: () => true,
      loggedIn: () => true,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => true,
      now: () => NOW,
      home,
    };
    return { home, sessionState: () => 'running', agents: () => [], workspaces: () => [], doctor, now: () => NOW, launch };
  }

  test('refuses --temporary reviewer/tester seats in build, allows --temporary implementer and milestone', async () => {
    const w = makeWorld('add-gate');
    w.setCycle('build');

    // 1. --temporary --like reviewer-1 -> refused
    const io1 = testIo(w.root, owner);
    const rc1 = await runAdd(['--temporary', '--like', 'reviewer-1', '--until', 'result:out.md'], io1, makeAddSources(w.home));
    expect(rc1, io1.out + io1.err).toBe(1);
    expect(io1.err).toContain('cycle=build');
    expect(w.teamLog()).toContain('cycle: refused add (--temporary');

    // 2. --temporary --like tester-1 --json -> refused with add.cycle-blocked
    const io2 = testIo(w.root, owner);
    const rc2 = await runAdd(['--temporary', '--like', 'tester-1', '--until', 'result:out.md', '--json'], io2, makeAddSources(w.home));
    expect(rc2, io2.out + io2.err).toBe(1);
    expect(JSON.parse(io2.out).error.id).toBe('add.cycle-blocked');

    // 3. --temporary --like builder-1 -> NOT blocked by cycle gate
    const io3 = testIo(w.root, owner);
    const rc3 = await runAdd(['--temporary', '--like', 'builder-1', '--until', 'result:out.md', '--dry-run'], io3, makeAddSources(w.home));
    expect(rc3, io3.out + io3.err).toBe(0);

    // 4. Switch to milestone -> --temporary --like reviewer-1 --dry-run succeeds
    w.setCycle('milestone');
    const io4 = testIo(w.root, owner);
    const rc4 = await runAdd(['--temporary', '--like', 'reviewer-1', '--until', 'result:out.md', '--dry-run'], io4, makeAddSources(w.home));
    expect(rc4, io4.out + io4.err).toBe(0);
  });
});

describe('gh.ts (pr create / pr review) cycle=build gate', () => {
  test('refuses pr create and pr review from seats in build, leaves reads open and allows milestone', async () => {
    const w = makeWorld('gh-gate');
    w.setCycle('build');
    let spawned = 0;
    const sources = {
      store: null,
      run: async () => { spawned += 1; return 0; },
    };
    const seatCaller = { kind: 'seat' as const, name: 'builder-1', pane: 'pane-builder', session: w.projectName };

    const ioWithHome = (caller: typeof seatCaller | typeof owner) => {
      const io = testIo(w.root, caller);
      io.env.HOME = w.home;
      return io;
    };

    // 1. gh pr create -> refused before spawning
    const io1 = ioWithHome(seatCaller);
    const rc1 = await runGitHub('gh', ['pr', 'create', '--title', 'test'], io1, sources);
    expect(rc1).toBe(1);
    expect(io1.err).toContain('cycle=build');
    expect(spawned).toBe(0);
    expect(w.teamLog()).toContain('cycle: refused gh (pr create)');

    // 2. gh pr review -> refused before spawning
    const io2 = ioWithHome(seatCaller);
    const rc2 = await runGitHub('gh', ['pr', 'review', '12', '--approve'], io2, sources);
    expect(rc2).toBe(1);
    expect(io2.err).toContain('cycle=build');
    expect(spawned).toBe(0);
    expect(w.teamLog()).toContain('cycle: refused gh (pr review)');

    // 3. Read-only gh pr view -> NOT blocked by cycle gate (reaches entity identity check instead)
    const io3 = ioWithHome(seatCaller);
    await runGitHub('gh', ['pr', 'view', '12'], io3, sources);
    expect(io3.err).not.toContain('cycle=build');

    // 4. Switch to milestone -> gh pr create is NOT blocked by cycle gate
    w.setCycle('milestone');
    const io4 = ioWithHome(seatCaller);
    await runGitHub('gh', ['pr', 'create', '--title', 'release'], io4, sources);
    expect(io4.err).not.toContain('cycle=build');
  });
});

describe('pr.ts (team pr check) cycle=build warning', () => {
  test('warns only in build (exit 0 on valid body) and stays silent in milestone', async () => {
    const w = makeWorld('pr-warn');
    w.setCycle('build');
    const bodyFile = join(w.base, 'pr-body.md');
    writeFileSync(bodyFile, 'Summary of changes.\n\n**Agent:** Claude Opus 5.5 · coordinator\n');
    const ioWithHome = () => {
      const io = testIo(w.root, owner);
      io.env.HOME = w.home;
      return io;
    };

    // Plain mode: warns on stderr, still exits 0
    const io1 = ioWithHome();
    const rc1 = await pr(['check', bodyFile], io1);
    expect(rc1).toBe(0);
    expect(io1.err).toContain(cycleBuildWarningMessage(w.projectName));

    // JSON mode: includes warning in notes, still exits 0
    const io2 = ioWithHome();
    const rc2 = await pr(['check', bodyFile, '--json'], io2);
    expect(rc2).toBe(0);
    const doc = JSON.parse(io2.out);
    expect(doc.notes.some((n: string) => n.includes('cycle=build'))).toBe(true);

    // Milestone mode: no cycle warning
    w.setCycle('milestone');
    const io3 = ioWithHome();
    const rc3 = await pr(['check', bodyFile], io3);
    expect(rc3).toBe(0);
    expect(io3.err).not.toContain('cycle=build');
  });
});
