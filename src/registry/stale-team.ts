// Evidence for the entity orchestrator to retire a stopped registration in dev mode.
// This reader neither changes the team nor launches or closes anything.
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { eventLogPath } from '../bus/log.ts';
import { readTeamConfig } from '../file/team-config.ts';
import type { SessionState } from '../herdr.ts';
import { processStartOf } from '../launch/codex-endpoint.ts';
import { linuxGrokProcesses } from '../launch/linux-grok.ts';
import { isGeneralBriefRecord } from '../launch/general-brief.ts';
import { messageNameOk } from '../mcp/inbox.ts';
import { nativePendingDir, sessionMailRoots } from '../queue/mail-tree.ts';
import { IMPORTED_ALARM_RULE, RUNTIME_FROM, RUNTIME_RULE } from '../send/endpoint-notice.ts';
import { SEAT_BLOCKED_RULE, SEAT_STATUS_RULE, STUCK_CHILD_RULE } from '../send/main-pane-fallback.ts';
import { DROP_ARCHIVE_UNREAD, DROP_MONTH_ARCHIVE } from '../send/drop-folder.ts';
import { pendingDir, readPending } from '../send/pending.ts';
import { READ_CLAIMS } from '../send/read-claim.ts';
import { readHistory } from '../send/history.ts';
import { isReadOrCleared, readRecord, verifyRecord, type RecordPayload } from '../send/record.ts';
import { sessionNameRefusal } from '../session-names.ts';
import { readStateShared } from '../state.ts';
import { messageKeyState } from '../store/keys.ts';
import { git, unpublishedCommits } from '../worktree/git.ts';
import { readAgentsComplete } from './agents.ts';
import type { TeamRecord } from './teams.ts';

const STALE_DAYS = 14;
const DAY_MS = 86_400_000;

export type StaleTeamProof = { ok: true; sessions: string[]; summary: string } | { ok: false; why: string };

function present(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function entries(path: string) {
  const stat = present(path);
  if (stat === null) return [];
  if (!stat.isDirectory()) throw new Error(`${path} is not a directory`);
  return readdirSync(path, { withFileTypes: true });
}

function text(path: string): string {
  const stat = present(path);
  if (stat === null) return '';
  if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
  return readFileSync(path, 'utf8');
}

function mailFolders(dir: string): string[] {
  const archive = join(dir, DROP_MONTH_ARCHIVE);
  return [dir, ...entries(archive)
    .filter((entry) => /^\d{4}-\d{2}$/.test(entry.name))
    .map((entry) => {
      if (!entry.isDirectory()) throw new Error(`${archive}/${entry.name} is not a directory`);
      return join(archive, entry.name, DROP_ARCHIVE_UNREAD);
    })];
}

const DAEMON_NOTICE_RULES = new Set([
  SEAT_STATUS_RULE, SEAT_BLOCKED_RULE, STUCK_CHILD_RULE,
  "the daemon's drops-archive notice", "the daemon's reminder authority",
]);

type SystemMail = { verified: Set<string>; unread: Set<string> };

/** Call only after verifying the signature and the record's inbox binding. These
 * pairs are written by the notice producers, never inferred from body text. */
function isSystemNotice(payload: RecordPayload): boolean {
  if (payload.from_id !== null) return false;
  return (payload.from === RUNTIME_FROM && (payload.rule === RUNTIME_RULE || payload.rule === IMPORTED_ALARM_RULE))
    || (payload.from === 'daemon' && DAEMON_NOTICE_RULES.has(payload.rule));
}

function mailProblem(home: string, root: string, activity: (time: unknown) => void, system: SystemMail, onlySeat?: string): string | null {
  let key: ReturnType<typeof messageKeyState> | undefined;
  const folders = (base: string, session: string) => entries(base)
    .filter((entry) => !entry.name.startsWith('.') && (onlySeat === undefined || entry.name === onlySeat))
    .flatMap((entry) => {
      if (!entry.isDirectory()) throw new Error(`${base}/${entry.name} is not a seat folder`);
      const dir = join(base, entry.name);
      return mailFolders(dir).map((folder) => ({ dir: folder, seat: entry.name, session }));
    });
  const targets = sessionMailRoots(root).flatMap((base) => entries(base)
    .filter((entry) => !entry.name.startsWith('.'))
    .flatMap((entry) => {
      if (!entry.isDirectory()) throw new Error(`${base}/${entry.name} is not a session folder`);
      return folders(join(base, entry.name), entry.name);
    }));
  // The retired inbox can still contain unread older records, including for a removed seat.
  const legacy = join(root, '.agents', 'messages');
  targets.push(...folders(legacy, ''));
  for (const { dir, seat, session } of targets) {
    if (entries(join(dir, READ_CLAIMS)).length > 0) return `an outstanding mail read claim for ${seat}`;
    for (const entry of entries(dir)) {
      if (!messageNameOk(entry.name) && (session || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(entry.name))) continue;
      if (!entry.isFile()) return `could not verify mail for ${seat}`;
      key ??= messageKeyState(home);
      if (key.kind !== 'key') return `could not verify mail for ${seat}`;
      const read = readRecord(join(dir, entry.name), entry.name);
      if (!read.ok || read.record === null || !verifyRecord(read.record, key.key)) return `could not verify mail for ${seat}`;
      const payload = read.record.payload;
      const context = { to: seat, root, session: session || payload.session };
      if (payload.to !== seat || payload.session !== context.session || payload.root !== root) return `could not verify mail for ${seat}`;
      const systemNotice = isSystemNotice(payload);
      if (systemNotice) system.verified.add(payload.id);
      else activity(payload.at);
      if (isGeneralBriefRecord(payload) || isReadOrCleared(dir, entry.name, context, key.key)) continue;
      if (!systemNotice) return `unread mail for ${seat}`;
      system.unread.add(payload.id);
    }
  }
  return null;
}

function eventActivity(paths: readonly string[], activity: (time: unknown) => void, systemIds: ReadonlySet<string>, onlySeat?: string): string | null {
  const claims = new Map<string, number>();
  for (const path of paths) {
    for (const line of text(path).split('\n')) {
      if (line.trim() === '') continue;
      let event: { payload?: Record<string, unknown> } & Record<string, unknown>;
      try { event = JSON.parse(line) as typeof event; }
      catch { throw new Error(`an event in ${path} could not be read`); }
      const payload = event?.payload ?? event;
      if (typeof payload?.kind !== 'string') throw new Error(`an event in ${path} could not be read`);
      const systemMessage = typeof payload.record_id === 'string' && systemIds.has(payload.record_id);
      if (payload.kind.startsWith('work.') || payload.kind === 'seat.working' || payload.kind === 'seat.done'
        || payload.kind === 'message.read' || payload.kind === 'message.replied'
        || (payload.kind === 'message.staged' && !systemMessage)) {
        activity(payload.at ?? payload.ts ?? event.at ?? event.ts);
      }
      if (payload.kind === 'work.claimed' || payload.kind === 'work.done' || payload.kind === 'work.released') {
        const seat = payload.seat ?? payload.from ?? payload.subject;
        if (typeof seat !== 'string') throw new Error(`a work claim in ${path} names no seat`);
        if (onlySeat !== undefined && seat !== onlySeat) continue;
        const key = `${typeof payload.session === 'string' ? payload.session : ''}\0${seat}`;
        const count = claims.get(key) ?? 0;
        claims.set(key, payload.kind === 'work.claimed' ? count + 1 : Math.max(0, count - 1));
      }
    }
  }
  for (const [key, count] of claims) if (count > 0) return `an outstanding work claim for ${key.split('\0')[1]}`;
  return null;
}

function eventSegments(path: string): string[] {
  const parent = dirname(path);
  const prefix = `${basename(path)}.`;
  const rotated = entries(parent)
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(prefix) && /^[1-9][0-9]*$/.test(name.slice(prefix.length)))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
  return [...rotated.map((name) => join(parent, name)), path];
}

// Generated runtime files can remain in an otherwise empty test checkout. Skip them
// only in the untracked listing. Git still inspects all changes to indexed paths.
const RUNTIME_FILE = /^\.agents\/(?:bus\.pid$|bus\.sock$|team\.log$|team\.state\.json$|events\.jsonl(?:\.\d+)?$|(?:presence|queues|seat-locks|seat-state|messages|send-drops|send-stamped)\/)/;

function untrackedWork(path: string): boolean | null {
  const others = git(path, ['--no-optional-locks', '--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z']);
  if (others.code !== 0) return null;
  for (const file of others.stdout.split('\0').filter(Boolean)) {
    if (RUNTIME_FILE.test(file)) continue;
    if (file === 'team.log') {
      const lines = text(join(path, file)).split('\n').filter(Boolean);
      if (lines.length > 0 && lines.every((line) => /^\d{4}-\d{2}-\d{2}T[^ ]+Z [A-Za-z0-9._-]+ \[[^\]]+\] /.test(line))) continue;
    }
    return true;
  }
  return false;
}

function worktreeProblem(root: string, recorded: ReadonlySet<string>, base: string | null, listRepository = true): string | null {
  const paths = new Set(recorded);
  const unborn = new Set<string>();
  if (listRepository && present(join(root, '.git')) !== null) {
    const listed = git(root, ['worktree', 'list', '--porcelain', '-z']);
    if (listed.code !== 0) return 'Git could not list the worktrees';
    let current: string | null = null;
    for (const field of listed.stdout.split('\0')) {
      if (field.startsWith('worktree ')) {
        current = field.slice('worktree '.length);
        paths.add(current);
      } else if (current !== null && /^HEAD 0{40,64}$/.test(field)) unborn.add(current);
    }
  }
  if (paths.size === 0) return null;
  const repositoryRemotes = listRepository ? git(root, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes']) : undefined;
  for (const path of paths) {
    if (!present(path)?.isDirectory()) return `worktree ${path} could not be inspected`;
    const status = git(path, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=no']);
    const untracked = untrackedWork(path);
    if (status.code !== 0 || untracked === null) return `worktree ${path} could not be inspected`;
    if (status.stdout.trim() !== '' || untracked) return `worktree ${path} has uncommitted files`;
    if (unborn.has(path)) continue;
    const remotes = repositoryRemotes ?? git(path, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes']);
    if (remotes.code !== 0) return 'Git could not read the worktrees’ published history';
    // A local-only repository with no remotes has no upstream to compare against; the clean
    // working-tree check above (zero modified or untracked files) is its proof of nothing unsaved.
    if (remotes.stdout.trim() === '' && (base === null || path === root)) continue;
    const pending = unpublishedCommits(listRepository ? root : path, path, ['HEAD'], base, true);
    if (!pending.ok) return `worktree ${path} could not be compared to its published history`;
    if (pending.commits.length > 0) return `worktree ${path} has unpushed commits`;
  }
  return null;
}

/** Read only the chosen seat's work. The caller proves terminal and process state separately. */
export function proveStaleSeatWork(input: {
  home: string; root: string; dir: string; project: string; session: string; seat: string; cwd?: string;
}): { ok: true; summary: string } | { ok: false; why: string } {
  const { home, root, dir, project, session, seat, cwd } = input;
  const fail = (why: string) => ({ ok: false as const, why });
  try {
    const state = readStateShared(dir);
    const system: SystemMail = { verified: new Set(), unread: new Set() };
    const mail = mailProblem(home, root, () => {}, system, seat);
    if (mail !== null) return fail(mail);
    for (const pending of new Set([nativePendingDir(root), pendingDir(project, root, home)])) {
      for (const entry of entries(pending)) {
        if (!entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -5);
        if (!entry.isFile() || !messageNameOk(id)) return fail('a pending delivery could not be verified');
        const read = readPending(project, root, home, id);
        if (!read.ok) return fail('a pending delivery could not be verified');
        if (read.record?.to === seat) return fail('an unsettled message delivery remains for the seat');
      }
    }
    const worktrees = new Set<string>();
    for (const [name, current] of Object.entries(state.sessions)) {
      const record = current.seats[seat];
      if (name !== session && record !== undefined) return fail('the seat is also recorded in another session');
      const claim = current.idle_claims?.[seat];
      if (record?.temporary?.task || (claim && ('unreadable' in claim || claim.state === 'pending' || claim.state === 'inflight'))) {
        return fail('the seat has an outstanding work claim');
      }
      for (const [key, worktree] of Object.entries(current.worktrees)) {
        if (worktree.seat === seat || (worktree.seat === undefined && key === seat)) worktrees.add(resolve(root, worktree.path));
      }
      for (const folder of [cwd, record?.start_cwd]) {
        if (folder === undefined) continue;
        const path = resolve(root, folder);
        if (path === root) continue;
        const top = git(path, ['rev-parse', '--show-toplevel']);
        if (top.code === 0 && top.stdout.trim() !== root) worktrees.add(top.stdout.trim());
        else if (present(join(path, '.git')) !== null) return fail(`worktree ${path} could not be inspected`);
      }
    }
    for (const path of new Set([join(dir, 'events.jsonl'), eventLogPath(project, root, home)])) {
      const problem = eventActivity(eventSegments(path), () => {}, system.verified, seat);
      if (problem !== null) return fail(problem);
    }
    const work = worktreeProblem(root, worktrees, null, false);
    if (work !== null) return fail(work);
    const notices = system.unread.size === 0 ? '' : `, ignored unread system notices: ${[...system.unread].sort().join(', ')}`;
    return { ok: true, summary: `no live CLI, no unread human or seat mail, no outstanding claims, no unpublished work${notices}` };
  } catch (error) {
    return fail(`stale seat evidence could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function proveStaleTeam(input: {
  team: TeamRecord;
  home: string;
  now: Date;
  sessionState: (name: string) => SessionState | null;
  allowRunningSession?: boolean;
}): StaleTeamProof {
  const { team, home, now } = input;
  const fail = (why: string): StaleTeamProof => ({ ok: false, why });
  let latest = Number.NEGATIVE_INFINITY;
  const activity = (value: unknown) => {
    if (value === undefined) return;
    const at = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(at)) throw new Error('an activity timestamp could not be read');
    latest = Math.max(latest, at);
  };
  try {
    const root = team.root;
    if (realpathSync(root) !== root) return fail('the registered path no longer names the team root');
    const dir = join(root, '.agents');
    const configDir = present(dir);
    if (configDir !== null && !configDir.isDirectory()) return fail('the project state folder is not a directory');
    const state = readStateShared(dir);
    const agents = readAgentsComplete(home);
    if (agents === null) return fail('the seat registry could not be read');
    const registered = agents.filter((agent) => agent.reach.team === team.id);
    const sessions = [...new Set([team.session, ...Object.keys(team.lobbies), ...Object.keys(state.sessions),
      ...registered.map((agent) => agent.reach.session),
      ...Object.values(state.sessions).flatMap((session) => session.renamed_from === undefined ? [] : [session.renamed_from])])].sort();
    const sessionReadings: string[] = [];
    for (const session of sessions) {
      if (!session || session === '.' || session === '..' || /[\\/\0]/.test(session) || sessionNameRefusal(session) !== null) {
        return fail('a recorded terminal session name could not be verified');
      }
      const standing = input.sessionState(session);
      if (standing === 'running' && input.allowRunningSession !== true) return fail(`session ${session} is running`);
      if (standing === null) return fail(`session ${session} could not be read`);
      sessionReadings.push(`${session} ${standing}`);
    }
    activity(team.provenance.registered_at);
    activity(team.provenance.updated_at);
    for (const agent of registered) activity(agent.provenance.updated_at);
    const worktrees = new Set<string>();
    for (const session of Object.values(state.sessions)) {
      activity(session.started?.at);
      for (const seat of [...Object.values(session.seats), ...Object.values(session.retained_seats ?? {})]) {
        activity(seat.last_active);
      }
      for (const [name, seat] of Object.entries(session.seats)) {
        const launch = seat.launched;
        const livePid = launch?.cli.some((pid, index) => {
          const start = launch.cli_start?.[index];
          return start !== undefined && processStartOf(pid) === start;
        });
        const grok = launch?.grok;
        if (livePid || (grok !== undefined && linuxGrokProcesses?.process(grok.pid)?.birth === grok.birth)) {
          return fail(`the recorded process for ${name} is still running`);
        }
      }
      if (Object.values(session.idle_claims ?? {}).some((claim) => 'unreadable' in claim || claim.state === 'pending' || claim.state === 'inflight')) {
        return fail('a seat has an outstanding idle work claim');
      }
      if (Object.values(session.seats).some((seat) => seat.temporary?.task)) {
        return fail('a temporary seat still holds a task');
      }
      for (const worktree of Object.values(session.worktrees)) worktrees.add(resolve(root, worktree.path));
    }
    const system: SystemMail = { verified: new Set(), unread: new Set() };
    const mail = mailProblem(home, root, activity, system);
    if (mail !== null) return fail(mail);
    for (const pending of [nativePendingDir(root), pendingDir(team.project, root, home)]) {
      for (const entry of entries(pending)) {
        if (!entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -5);
        if (!entry.isFile() || !messageNameOk(id)) return fail('a pending delivery could not be verified');
        const record = readPending(team.project, root, home, id);
        if (!record.ok || record.record !== null) return fail('an unsettled message delivery remains');
      }
    }
    const history = readHistory(team.project, root, home);
    if (!history.ok) return fail('the team mail history could not be read');
    for (const entry of history.entries) {
      if (!system.verified.has(entry.id) || entry.outcome === 'delivered (read)' || entry.outcome === 'answered') activity(entry.ts);
    }
    for (const path of [join(dir, 'events.jsonl'), eventLogPath(team.project, root, home)]) {
      const problem = eventActivity(eventSegments(path), activity, system.verified);
      if (problem !== null) return fail(problem);
    }
    const loaded = readTeamConfig(root, { home });
    const work = worktreeProblem(root, worktrees, loaded.ok ? loaded.team.workspace.base ?? null : null);
    if (work !== null) return fail(work);
    const days = Math.floor((now.getTime() - latest) / DAY_MS);
    if (!Number.isFinite(days) || days < STALE_DAYS) return fail(`last activity was less than ${STALE_DAYS} days ago`);
    const notices = system.unread.size === 0 ? '' : `, ignored unread system notices: ${[...system.unread].sort().join(', ')}`;
    const mailProof = system.unread.size === 0 ? 'no unread mail' : 'no unread human or seat mail';
    return { ok: true, sessions, summary: `no running sessions (${sessionReadings.join(', ')}), no live seat, ${mailProof}, no outstanding claims, no unpublished work, last activity ${new Date(latest).toISOString()} (${days} days ago)${notices}` };
  } catch (error) {
    return fail(`stale-team proof could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}
