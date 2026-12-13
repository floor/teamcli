import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { runGitHub } from '../commands/git.ts';
import { machineConfigDir } from '../daemon/paths.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { agentListAsync } from '../herdr.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '../host/guarded-fs.ts';
import { acquireLockAt } from '../launch/seat-lock.ts';
import { teamCyclePhase } from '../policy/cycle.ts';
import { logCycleRefusal } from '../policy/cycle-gate.ts';
import { readNoFollow } from '../send/history.ts';
import { readState, writeAtomic } from '../state.ts';
import type { CiGitHub, GitHubRun } from './github-read.ts';
import {
  lanePullProblems,
  laneTick,
  newLaneState,
  parseLaneRules,
  parseSelectorOutput,
  readLanePull,
  type LanePickSelector,
  type LaneSelectorConfig,
  type LaneState,
} from './lane.ts';
import { nextHead, readNextVerdict, retainNextStop } from './next-verdict.ts';
import { CI_WAIT_INTERVAL_MS } from './wait-record.ts';
import type { CiSend } from './wait.ts';

const exec = promisify(execFile);

const github: GitHubRun = async (_via, cwd, args) => {
  let stdout = '';
  let stderr = '';
  const code = await runGitHub('gh', [...args], {
    cwd, env: process.env, stdinIsTTY: false,
    stdout: (line) => { stdout += line; }, stderr: (line) => { stderr += line; },
  });
  return { code, stdout, stderr };
};

type LaneConfig = { root: string; rules: string };

function laneStatePath(dir: string, root: string, repository: string): string {
  const key = createHash('sha256').update(JSON.stringify([root, repository])).digest('hex');
  return join(dir, `ci-lane-${key}.json`);
}

function configOf(path: string): LaneConfig | null {
  const text = readNoFollow(path);
  if (text === null) return null;
  try {
    const row = JSON.parse(text) as LaneConfig;
    if (typeof row.root !== 'string' || typeof row.rules !== 'string' || !isAbsolute(row.root) || !isAbsolute(row.rules)) return null;
    return row;
  } catch { return null; }
}

function stateOf(path: string, now: number): LaneState | null {
  const raw = readNoFollow(path);
  if (raw === null || raw === '') {
    try { lstatSync(path); return null; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? newLaneState(now) : null; }
  }
  try {
    const state = JSON.parse(raw) as LaneState;
    if (!Number.isFinite(state.started) || !state.reviews || !state.pending || !state.measured) return null;
    return state;
  } catch { return null; }
}

const DEFAULT_SELECTOR_TIMEOUT_MS = 30_000;

const BASE_REF_NAME = /^[A-Za-z0-9._/-]+$/;

type SelectorExec = (
  file: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export function makePickSelector(
  root: string,
  selector: LaneSelectorConfig | undefined,
  runExec: SelectorExec = exec,
): LanePickSelector | undefined {
  if (selector === undefined || 'disabled' in selector) return undefined;
  const timeout = selector.timeoutMs ?? DEFAULT_SELECTOR_TIMEOUT_MS;
  const changedFilesEnv = selector.changedFilesEnv ?? 'CI_CHANGED_FILES';
  const changedFilesMode = selector.changedFilesMode ?? 'file';
  return async ({ next, head, lane, baseRef }) => {
    if (!BASE_REF_NAME.test(baseRef) || baseRef.startsWith('-') || baseRef.includes('..')) {
      return { ok: false, problem: `invalid PR base branch name for the pick selector` };
    }
    let baseSha: string;
    try {
      await runExec('git', ['-C', root, 'fetch', '--no-tags', '--quiet', 'origin', baseRef], {
        timeout,
        maxBuffer: 256 * 1024,
      });
      const resolved = await runExec('git', ['-C', root, 'rev-parse', '--verify', `refs/remotes/origin/${baseRef}^{commit}`], {
        timeout,
        maxBuffer: 64 * 1024,
      });
      baseSha = resolved.stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(baseSha)) {
        return { ok: false, problem: `could not resolve PR base branch ${baseRef} for the pick selector` };
      }
    } catch {
      return { ok: false, problem: `could not fetch PR base branch ${baseRef} for the pick selector` };
    }
    let changedFiles: string;
    try {
      const diff = await runExec('git', ['-C', root, 'diff', '--name-only', `${next}...${head}`], {
        timeout,
        maxBuffer: 512 * 1024,
      });
      changedFiles = diff.stdout.trim();
    } catch {
      return { ok: false, problem: `could not compute changed files for ${next}...${head} in the project checkout` };
    }
    if (changedFiles === '') {
      return { ok: false, problem: `the diff between Next ${next} and Head ${head} is empty` };
    }
    const baseLabel = `${baseRef}@${baseSha.slice(0, 7)}`;
    const cmdLabel = selector.command.join(' ');
    let tempDir: string | undefined;
    try {
      tempDir = mkdtempSync(join(tmpdir(), 'ci-lane-base-'));
      const baseDir = join(tempDir, 'base');
      mkdirSync(baseDir, { mode: 0o700 });
      const tarPath = join(tempDir, 'base.tar');
      try {
        await runExec('git', ['-C', root, 'archive', '--format=tar', '-o', tarPath, baseSha], {
          timeout,
          maxBuffer: 256 * 1024,
        });
        await runExec('tar', ['-xf', tarPath, '-C', baseDir], {
          timeout,
          maxBuffer: 256 * 1024,
        });
        rmSync(tarPath, { force: true });
      } catch {
        return { ok: false, problem: `could not materialize PR base tip ${baseSha.slice(0, 12)} for the pick selector` };
      }
      let envValue = changedFiles;
      if (changedFilesMode === 'file') {
        const filePath = join(tempDir, 'changed-files.txt');
        writeFileSync(filePath, `${changedFiles}\n`, { mode: 0o600 });
        envValue = filePath;
      }
      const [file, ...args] = selector.command;
      const run = await runExec(file!, args, {
        cwd: baseDir,
        env: {
          ...process.env,
          ...selector.env,
          ...selector.laneEnv?.[lane],
          [changedFilesEnv]: envValue,
        },
        timeout,
        maxBuffer: 256 * 1024,
      });
      const parsed = parseSelectorOutput(run.stdout);
      if (parsed === null) {
        return { ok: false, problem: `the pick selector printed nothing parseable at ${baseLabel}: ${cmdLabel}` };
      }
      return { ok: true, picks: parsed.items, exactCommands: parsed.exactCommands };
    } catch (error) {
      const err = error as { killed?: boolean; code?: unknown; signal?: unknown };
      if (err.killed === true || err.code === 'ETIMEDOUT') {
        return { ok: false, problem: `the pick selector timed out after ${timeout} ms at ${baseLabel}: ${cmdLabel}` };
      }
      return { ok: false, problem: `the pick selector failed to run at ${baseLabel}: ${cmdLabel}` };
    } finally {
      if (tempDir !== undefined) {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
    }
  };
}

/** The merge command consults the same nightly stop and exact-head evidence as the watch. */
export async function ciLaneMergeGate(input: CiGitHub & { pr: number; head: string }): Promise<string | null> {
  const dir = machineConfigDir(input.home);
  const config = configOf(join(dir, 'ci-lane.json'));
  if (config === null) return 'the CI lane is not configured on this machine';
  const root = realpathSync(config.root);
  const loaded = readTeamConfig(input.cwd, { home: input.home });
  if (!loaded.ok || loaded.root !== root) return 'this checkout does not belong to the configured CI lane';
  const text = readNoFollow(config.rules);
  const rules = text === null ? null : parseLaneRules(text);
  if (rules === null) return 'the CI lane rules could not be read';
  const state = stateOf(laneStatePath(dir, root, rules.repository), input.now());
  if (state?.next === undefined) return 'the CI lane has not recorded a next verdict';
  // The actual merge can spend a minute checking or fetching. Check its evidence afresh;
  // the scheduled watcher and seat waits still share their cached reads.
  const query = { ...input, cwd: root, repo: rules.repository, scope: () => null };
  const branch = retainNextStop(state.next, await readNextVerdict(query, rules.repository));
  if (branch.kind === 'red') return `the nightly on next is red at ${branch.status.head}; hold this merge`;
  const tip = nextHead(branch);
  if (tip === undefined) return 'the current next status could not be read';
  const evidence = await readLanePull(query, rules, input.pr, input.head);
  const problems = await lanePullProblems(query, rules, evidence, tip, makePickSelector(root, rules.selector));
  return problems.length === 0 ? null : problems.join('. ');
}

export async function publishLaneMeasurement(script: string, input: CiGitHub, repo: string, number: number, sha: string): Promise<'pending' | 'skip' | 'written'> {
  const marker = `<!-- teamcli-fast-lane:${sha} -->`;
  // Read every comments page after a retry. The marker covers the cut between a successful
  // public comment and persisting the result on this machine.
  const seen = await input.github(input.via, input.cwd, [
    'api', '--paginate', '--slurp', `repos/${repo}/issues/${number}/comments?per_page=100`,
  ]);
  if (seen.code !== 0) return 'pending';
  try {
    const pages = JSON.parse(seen.stdout) as unknown;
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) return 'pending';
    if (pages.flat().some((comment) => typeof comment?.body === 'string' && comment.body.startsWith(marker + '\n')
      && ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(comment.author_association))) return 'written';
  } catch { return 'pending'; }

  let out: string;
  try {
    const { stdout } = await exec(process.versions.bun === undefined ? 'bun' : process.execPath,
      ['--no-env-file', script, '--merge', sha, '--github-cwd', input.cwd],
      { cwd: dirname(script), timeout: 120_000, maxBuffer: 64 * 1024 });
    out = stdout.trim();
  } catch (error) {
    return (error as { code?: unknown }).code === 2 ? 'skip' : 'pending';
  }
  if (!out.startsWith('Fast lane · ') || /[\r\n]/.test(out)) return 'pending';
  const posted = await input.github(input.via, input.cwd, ['pr', 'comment', String(number),
    '--repo', repo, '--body', `${marker}\n${out}`]);
  return posted.code === 0 ? 'written' : 'pending';
}

/** Opt in from the machine that hosts the material team. The local daemon configuration
 *  supplies both the hosted checkout and the trusted docs script's folder. GitHub contents
 *  never name a file to execute, a recipient beyond this team, or a command to run. */
export async function ciLaneBeat(input: {
  home: string; now: Date; hosted: readonly string[]; send: CiSend; log: (line: string) => void;
}, sources = { github, agents: agentListAsync }): Promise<void> {
  const dir = machineConfigDir(input.home);
  const config = configOf(join(dir, 'ci-lane.json'));
  if (config === null) return;

  const root = realpathSync(config.root);
  if (!input.hosted.some((candidate) => {
    try { return realpathSync(candidate) === root; } catch { return false; }
  })) return;
  const loaded = readTeamConfig(root, { home: input.home });
  if (!loaded.ok || loaded.root !== root) return;
  const { team } = loaded;
  const text = readNoFollow(config.rules);
  const rules = text === null ? null : parseLaneRules(text);
  const script = join(dirname(config.rules), 'fast-lane-measure.ts');
  if (rules === null || !lstatSync(script).isFile()) return;

  const destination = (address: string) => {
    const [seat, project] = address.split('@');
    return project === team.project && team.seats.some((one) => one.name === seat && !one.stopped && !one.human) ? seat : undefined;
  };
  if (destination(rules.escalation.lead) !== team.orchestrator) return;

  const statePath = laneStatePath(dir, root, rules.repository);
  const lock = acquireLockAt(join(dir, 'ci-lane.lock'), dir);
  if (!('release' in lock)) return;
  try {
    const now = input.now.getTime();
    const state = stateOf(statePath, now);
    if (state === null || (state.polled !== undefined && now - state.polled < CI_WAIT_INTERVAL_MS)) return;
    state.polled = now;
    const save = () => writeAtomic(statePath, JSON.stringify(state));
    if (teamCyclePhase(input.home, root, input.now, team) === 'build') {
      if (state.cycleBuildLogged !== true) {
        state.cycleBuildLogged = true;
        input.log(`ci lane: team ${team.project} is in cycle=build; skipping automatic reviewer asks`);
        logCycleRefusal(dirname(loaded.path), 'ci-lane', 'reviewer-asks', 'daemon', input.now);
      }
      save();
      return;
    }
    if (state.cycleBuildLogged === true) delete state.cycleBuildLogged;
    save();
    const session = team.session;
    const stored = readState(dirname(loaded.path));
    const sessionState = stored.sessions[session];
    const agents = await sources.agents(session);
    const available = new Set(rules.reviewers.filter(({ address }) => {
      const seat = destination(address);
      if (seat === undefined || stored.pause !== undefined || stored.seat_pauses?.[seat] !== undefined) return false;
      const recorded = sessionState?.seats[seat];
      return recorded?.stage === 'ready' && agents?.some((agent) => agent.name === seat && agent.pane === recorded.pane
        && ['working', 'idle', 'done'].includes(agent.status));
    }).map(({ address }) => address));
    const query: CiGitHub = { github: sources.github, cwd: root, via: 'team-gh', home: input.home, now: Date.now };
    const operator = `${team.operator}@${team.project}`;
    await laneTick(rules, state, {
      github: query, available, save,
      ...(destination(operator) === undefined ? {} : { operator }),
      selectPicks: makePickSelector(root, rules.selector),
      next: () => readNextVerdict(query, rules.repository),
      notify: async (address, body, id) => {
        const seat = destination(address);
        if (seat === undefined) return false;
        const result = await input.send({ reminder: 'ci-lane', due: id, recipients: [{ root, session, seat }] }, { root, seat, body, id });
        if (!result.ok && !result.staged) input.log(`ci lane: notice to ${seat} will retry`);
        return result.ok || result.staged;
      },
      measure: ({ number, sha }) => publishLaneMeasurement(script, query, rules.repository, number, sha),
    });
  } finally { lock.release(); }
}
