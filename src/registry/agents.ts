import { traceChildStep } from '../diagnostics/child-steps.ts';
// The agent registry (layer 2): one file per agent, `<home>/.config/team/agents/<id>.yaml`.
// The agent id is assigned once at registration and is immutable: it is never reused, never
// renamed, never re-derived from a seat name. Every write goes through a temporary file and a
// rename, and a read-modify-write holds the folder's lock.
//
// A record's identity is (reach.team, reach.seat) — the team id and the seat the live file
// declares — and never the pane: a pane change re-points the same record, and one pair holds at
// most one live record. Records are append-only: ending a seat marks its record ended and takes
// it out of the roster's reading, but nothing deletes it, so its history stays readable. And a
// record confers no right: it says which agent a seat is, never what the seat may do — admission
// decides from the pair's own relationships and capabilities, never from a record's existence
// (src/send/admit.ts).

import { authKind, type ConversationLaunch } from '../sessions/launch-context.ts';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { renameSync, unlinkSync, writeFileSync } from '../host/guarded-fs.ts';
import { join } from 'node:path';
import { isSeatId, updateState, withLock, type SeatState } from '../state.ts';
import type { LaunchedIdentity } from '../launch/identity.ts';
import { currentRunMemo } from '../run-memo.ts';
import { parseYaml, toValue, type YamlValue } from '../yaml.ts';

export const AGENT_ID_PATTERN = /^agt_[0-9a-f]{12}$/;

export const LIFECYCLES = ['registered', 'running', 'stopped', 'retired'] as const;
export type AgentLifecycle = (typeof LIFECYCLES)[number];

/** The triple the commit gate checks. */
export type AgentSigning = { model: string; version: string; role: string };

/** Where the agent can be reached: unifies the team, seat and herdr namespaces. */
export type AgentReach = {
  team: string;
  seat: string;
  session: string;
  /** The agent session herdr reported for the seat's live CLI — the CLI's own id, read from the
   *  same `agent list` reading the launch records in the seat state, never derived or invented.
   *  A launch re-points it beside the pane; a record written before it was kept reads null. */
  agent_session?: string | null;
  /** The current herdr pane; re-pointed on relaunch. */
  pane: string | null;
  /** A cross-session address if the agent has one, else null. */
  address: string | null;
};

/** The delegation a record's last write ran under: the owner signed it out of band — the file's
 *  `delegates` section — and the named pane is the actor that ran the command. A delegate
 *  authorizes nothing by itself: this says what the write ran under, for the one command it
 *  names, and confers no right on anyone. */
export type AgentDelegation = {
  signer: 'owner';
  actor: string;
  command: string;
};

/** Who wrote the record and when. `registered_by` and `registered_at` are the first
 *  registration's and never change; `dev_mode` says whether the run that last wrote the record's
 *  registration had dev mode on — the caller gate folded into a warning — and is set and cleared
 *  by the writers that know, so a record a dev-mode run made says so until a run in force
 *  rewrites it. `delegated` is the delegation the last write ran under, when one did: the owner
 *  as signer, the pane that ran it as actor, and the one command the mark speaks for. */
export type AgentProvenance = {
  registered_by: string;
  registered_at: string;
  updated_at: string;
  /** A count of writes in this folder, increasing by one under the folder lock. A tie on
   *  `updated_at` uses it after the conversation mark. An older file has none. The agent id is
   *  random and is never this count. */
  seq?: number;
  /** The mark of a record a dev-mode run wrote. `registered_by` is the registrant's and never
   *  changes, so the caller that run admitted — and when it wrote — is kept beside the mark: a
   *  record registered by the owner and re-written under dev mode by another caller names that
   *  caller, not the owner. An older record carries the mark without them. */
  dev_mode?: boolean;
  dev_mode_by?: string;
  dev_mode_at?: string;
  /** The delegation the last write ran under. A delegated run states it; the owner's own write
   *  in force takes an earlier mark off; another caller's routine write leaves it, as it leaves
   *  the dev-mode mark. */
  delegated?: AgentDelegation;
};

export type Agent = {
  /** `agt_` plus 12 lowercase hex. Immutable. */
  id: string;
  /** Display only: a rename edits this field and nothing else. */
  name: string;
  signing: AgentSigning;
  /** The vendor. */
  lab: string;
  cli: string;
  /** A launcher reference, once launchers exist; until then the raw line lives in `launch`. */
  launcher: string | null;
  launch: string;
  reach: AgentReach;
  mcp: string[];
  skills: string[];
  lifecycle: AgentLifecycle;
  provenance: AgentProvenance;
  /** The stable `seat_<12 hex>` handle `team seats` shows, kept for continuity when the seat had one. */
  seat_handle?: string | null;
  /** Launch-time provider/auth metadata, bound to this exact conversation. */
  conversation_launch?: ConversationLaunch;
  /** Owner-signed seat-level policy declarations (Kernel amendment 02 §2.12), when present. */
  policies?: Record<string, YamlValue>;
  /** Owner-signed seat-level settings, one signed entry per key, when present. */
  settings?: Record<string, YamlValue>;
  /**
   * When the team file stopped declaring the seat, this record is retained and marked orphaned:
   * the bootstrap ruling keeps every signed setting and never deletes the file. Absent on a record
   * whose seat is still declared (and on records written before the mark existed).
   */
  orphaned_at?: string | null;
};

export type AgentInit = Omit<Agent, 'id' | 'provenance'> & {
  by: string;
  devMode?: boolean;
  delegated?: AgentDelegation;
};

/** What `updateAgent` accepts. The nested records merge field by field, so a relaunch can re-point
 *  `reach.pane` alone; `id`, `provenance.registered_by` and `provenance.registered_at` are never
 *  changed. `provenance.dev_mode` is the mark a writer may state — true marks the record as one a
 *  dev-mode run wrote, false takes the mark off — and `provenance.dev_mode_by`, with it, names
 *  the caller that run admitted: the writer states who, `updateAgent` stamps when.
 *  `provenance.delegated` is the delegation the write ran under; null takes an earlier mark off. */
export type AgentProvenancePatch = Omit<Partial<AgentProvenance>, 'delegated'> & {
  delegated?: AgentDelegation | null;
};
export type AgentPatch = Partial<Omit<Agent, 'id' | 'signing' | 'reach' | 'provenance'>> & {
  signing?: Partial<AgentSigning>;
  reach?: Partial<AgentReach>;
  provenance?: AgentProvenancePatch;
  /** Entries to set, or to remove with `null`, inside the record's settings map. Applied to the
   *  record the writer reads under the folder lock, so two writes of different keys both land. */
  settingsDelta?: Record<string, YamlValue | null>;
};

export function agentsDir(home: string): string {
  return join(home, '.config', 'team', 'agents');
}

function agentFile(home: string, id: string): string {
  return join(agentsDir(home), `${id}.yaml`);
}

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value);
}

function cloneAgent(agent: Agent): Agent {
  return {
    ...agent,
    signing: { ...agent.signing },
    reach: { ...agent.reach },
    ...(agent.conversation_launch === undefined ? {} : { conversation_launch: { ...agent.conversation_launch } }),
    mcp: [...agent.mcp],
    skills: [...agent.skills],
    provenance: {
      ...agent.provenance,
      ...(agent.provenance.delegated !== undefined ? { delegated: { ...agent.provenance.delegated } } : {}),
    },
    ...(agent.policies !== undefined ? { policies: { ...agent.policies } } : {}),
    ...(agent.settings !== undefined ? { settings: { ...agent.settings } } : {}),
  };
}

function cloneAgents(agents: readonly Agent[]): Agent[] {
  return agents.map(cloneAgent);
}

/** Every valid agent record, by id. Invalid files are skipped; a numeric reach id refuses with a quoting repair.
 * A fresh read uses the same file/id/schema validation, bypassing and leaving the run memo alone. */
export function readAgents(home: string, options: { fresh?: boolean } = {}): Agent[] {
  return traceChildStep('registry readAgents', () => readAgentsMeasured(home, options));
}

function readAgentsMeasured(home: string, options: { fresh?: boolean } = {}): Agent[] {
  const memo = options.fresh === true ? null : currentRunMemo();
  if (memo !== null) {
    const cached = memo.agents.get(home);
    if (cached !== undefined) return cloneAgents(cached);
  }
  let names: string[];
  try {
    names = readdirSync(agentsDir(home));
  } catch {
    forgetCachedHome(home);
    memo?.agents.set(home, []);
    return [];
  }
  touchCachedHome(home);
  const dir = agentsDir(home);
  names = names.filter((name) => name.endsWith('.yaml') && isAgentId(name.slice(0, -'.yaml'.length))).sort();
  // The whole scan stands while every file it read stands as it was by stat: no file is read.
  const stamp = agentFolderStamp(dir, names);
  const kept = keptScans.get(home);
  if (stamp !== null && kept !== undefined && kept.stamp === stamp) {
    memo?.agents.set(home, kept.agents);
    return cloneAgents(kept.agents);
  }
  const agents: Agent[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const path = join(dir, name);
    seen.add(path);
    const agent = readAgentFileCached(path, name.slice(0, -'.yaml'.length));
    if (agent) agents.push(agent);
  }
  // A file gone from the folder leaves the cache with it.
  for (const path of parsedAgentFiles.keys()) {
    if (path.startsWith(`${dir}/`) && !seen.has(path)) parsedAgentFiles.delete(path);
  }
  // Kept only when the folder stood still across the read: a write during it is read again.
  if (stamp !== null && agentFolderStamp(dir, names) === stamp) keptScans.set(home, { stamp, agents: cloneAgents(agents) });
  else keptScans.delete(home);
  memo?.agents.set(home, cloneAgents(agents));
  return agents;
}

/** How close to its last change a stamped file is still "racy": Linux stamps a file with the
 *  kernel's coarse clock (one tick, up to 10 ms), so a same-size edit inside one tick keeps every
 *  field the stamp reads. The margin, ten ticks, is the state file's (src/state.ts `RACY_NS`). */
const RACY_MS = 100;

/** What a scan of the agents folder depends on, by stat only: the folder's own inode and mtime,
 *  and each agent file's name, inode, size, mtime and ctime (a mode change moves only the ctime),
 *  each read through a link exactly as the parser's read follows it.
 *  Null when the folder cannot be read, or when the folder or a file changed within the racy
 *  margin: such a stamp cannot show the next same-tick edit, so no scan is kept under it. */
export function agentFolderStamp(dir: string, names: readonly string[]): string | null {
  try {
    const folder = statSync(dir);
    let stamp = `${String(folder.ino)}:${String(folder.mtimeMs)}:${String(names.length)}`;
    let changed = Math.max(folder.mtimeMs, folder.ctimeMs);
    for (const name of names) {
      try {
        // The file the parser reads: a link is followed, so an edit of its target moves the stamp.
        const one = statSync(join(dir, name));
        stamp += `|${name}:${String(one.ino)}:${String(one.size)}:${String(one.mtimeMs)}:${String(one.ctimeMs)}`;
        changed = Math.max(changed, one.mtimeMs, one.ctimeMs);
      } catch (error) {
        stamp += `|${name}:${(error as NodeJS.ErrnoException).code ?? 'error'}`;
      }
    }
    return Date.now() - changed < RACY_MS ? null : stamp;
  } catch {
    return null;
  }
}

/**
 * Every agent record, or null when any part of the registry could not be read: the folder (other
 * than absent), a file, or a file that does not parse. For a caller that must not mistake a
 * record it could not read for a record that is not there. No cache and no memo are used.
 */
export function readAgentsComplete(home: string): Agent[] | null {
  let names: string[];
  try {
    names = readdirSync(agentsDir(home));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  const agents: Agent[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.yaml')) continue;
    const id = name.slice(0, -'.yaml'.length);
    if (!isAgentId(id)) return null;
    let text: string;
    try {
      text = readFileSync(join(agentsDir(home), name), 'utf8');
    } catch {
      return null;
    }
    let agent: Agent | null;
    try {
      agent = parseAgentText(text, join(agentsDir(home), name), id);
    } catch {
      return null;
    }
    if (agent === null) return null;
    agents.push(agent);
  }
  return agents;
}

/** Each agent file's last parse, by path, with the exact text it was parsed from. A long-lived
 *  process (the daemon's chores workers read the registry dozens of times a pass) still reads
 *  every file each time, but parses one again only when its text changed; every caller gets its
 *  own copy. */
const parsedAgentFiles = new Map<string, { text: string; agent: Agent | null }>();

/** Each cached home's last whole scan, with the stat stamp it was read under (`agentFolderStamp`).
 *  Its records are never handed out: every reader gets its own copy. */
const keptScans = new Map<string, { stamp: string; agents: Agent[] }>();

/** The homes whose files the cache holds, most recently read last; at most `CACHED_HOMES`. */
const cachedHomes: string[] = [];
const CACHED_HOMES = 4;

/** Drops every cached file of a home. */
function forgetCachedHome(home: string): void {
  const prefix = `${agentsDir(home)}/`;
  for (const path of [...parsedAgentFiles.keys()]) if (path.startsWith(prefix)) parsedAgentFiles.delete(path);
  keptScans.delete(home);
  const at = cachedHomes.indexOf(home);
  if (at !== -1) cachedHomes.splice(at, 1);
}

/** Marks a home as just read, and lets the least recently read go past the bound. */
function touchCachedHome(home: string): void {
  const at = cachedHomes.indexOf(home);
  if (at !== -1) cachedHomes.splice(at, 1);
  cachedHomes.push(home);
  while (cachedHomes.length > CACHED_HOMES) forgetCachedHome(cachedHomes[0]!);
}

/** A deep copy: the cache's own record is never reachable by a caller. */
function cachedCopy(agent: Agent): Agent {
  return structuredClone(agent);
}

function readAgentFileCached(path: string, id: string): Agent | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    parsedAgentFiles.delete(path);
    return null;
  }
  const cached = parsedAgentFiles.get(path);
  if (cached !== undefined && cached.text === text) return cached.agent === null ? null : cachedCopy(cached.agent);
  const agent = parseAgentText(text, path, id);
  parsedAgentFiles.set(path, { text, agent: agent === null ? null : cachedCopy(agent) });
  return agent;
}

export function getAgent(home: string, id: string): Agent | null {
  if (!isAgentId(id)) return null;
  const memo = currentRunMemo();
  const cached = memo?.agents.get(home);
  if (cached !== undefined) {
    const found = cached.find((agent) => agent.id === id);
    return found === undefined ? null : cloneAgent(found);
  }
  return readAgentFile(agentFile(home, id), id);
}

/** Assigns the id, records who registered and when, and writes the file atomically. A run under
 *  dev mode hands in `devMode` and the record keeps the mark. */
export function registerAgent(home: string, init: AgentInit): Agent {
  const dir = agentsDir(home);
  return withLock(dir, () => {
    let id = mintAgentId();
    while (existsSync(agentFile(home, id))) id = mintAgentId();
    const now = new Date().toISOString();
    const { by, devMode, delegated, ...fields } = init;
    const agent: Agent = {
      ...fields,
      id,
      mcp: [...fields.mcp],
      skills: [...fields.skills],
      provenance: {
        registered_by: by,
        registered_at: now,
        updated_at: now,
        seq: takeSeq(dir),
        ...(devMode === true ? { dev_mode: true, dev_mode_by: by, dev_mode_at: now } : {}),
        ...(delegated !== undefined ? { delegated } : {}),
      },
    };
    const problem = invalid(agent);
    if (problem) throw new Error(`cannot register the agent: ${problem}`);
    writeAgentFile(agentFile(home, id), agent);
    return agent;
  });
}

/** The record a patch produces from the record its writer read: `id`, `registered_by` and
 *  `registered_at` never change; `updated_at` is set to now, and `dev_mode` follows the patch when
 *  it states one, as `delegated` does (null taking an earlier mark off). */
function patchedAgent(current: Agent, patch: AgentPatch): Agent {
  const { signing, reach, provenance, settingsDelta, ...rest } = patch;
  const nextProvenance: AgentProvenance = { ...current.provenance, updated_at: new Date().toISOString() };
  if (provenance?.dev_mode === true) {
    nextProvenance.dev_mode = true;
    // Who wrote it under dev mode, and when: a record the owner registered and a later folded
    // run wrote again keeps `registered_by` the owner's, so the caller that run admitted is
    // recorded beside the mark. A state with no caller keeps the one an earlier dev write named.
    if (provenance.dev_mode_by !== undefined) nextProvenance.dev_mode_by = provenance.dev_mode_by;
    nextProvenance.dev_mode_at = nextProvenance.updated_at;
  } else if (provenance?.dev_mode === false) {
    delete nextProvenance.dev_mode;
    delete nextProvenance.dev_mode_by;
    delete nextProvenance.dev_mode_at;
  }
  if (provenance?.delegated === null) delete nextProvenance.delegated;
  else if (provenance?.delegated !== undefined) nextProvenance.delegated = provenance.delegated;
  const next: Agent = {
    ...current,
    ...definedOnly(rest),
    id: current.id,
    signing: { ...current.signing, ...definedOnly(signing ?? {}) },
    reach: { ...current.reach, ...definedOnly(reach ?? {}) },
    provenance: nextProvenance,
  };
  // `null` takes the orphan mark off the live record: the field is absent again, the way a
  // record that was never orphaned reads, with its id and signed settings kept.
  if (rest.orphaned_at === null) delete next.orphaned_at;
  if (settingsDelta !== undefined) {
    const settings: Record<string, YamlValue> = { ...(next.settings ?? {}) };
    for (const [key, entry] of Object.entries(settingsDelta)) {
      if (entry === null) delete settings[key];
      else settings[key] = entry;
    }
    next.settings = settings;
  }
  if (next.policies !== undefined && Object.keys(next.policies).length === 0) {
    delete next.policies;
  }
  if (next.settings !== undefined && Object.keys(next.settings).length === 0) {
    delete next.settings;
  }
  return next;
}

/** Applies the patch and rewrites the file atomically. `id`, `registered_by` and `registered_at`
 *  never change; `updated_at` is set to now, and `dev_mode` follows the patch when it states one,
 *  as `delegated` does (null taking an earlier mark off). Throws when there is no such agent. */
export function updateAgent(home: string, id: string, patch: AgentPatch): Agent {
  if (!isAgentId(id)) throw new Error(`"${id}" is not an agent id`);
  return withLock(agentsDir(home), () => {
    const file = agentFile(home, id);
    const current = readAgentFile(file, id);
    if (!current) throw new Error(`no agent ${id} in ${agentsDir(home)}`);
    const next = patchedAgent(current, patch);
    next.provenance.seq = takeSeq(agentsDir(home));
    const problem = invalid(next);
    if (problem) throw new Error(`cannot update ${id}: ${problem}`);
    writeAgentFile(file, next);
    return next;
  });
}

/** Records the agent's cross-session address — the socket a send can reach the live session at —
 *  or clears it with null. The launch and register paths write it; nothing here reads herdr, so a
 *  caller hands in what it found. The pid the path's own name carries is how a later read tells a
 *  live address from one a relaunch left behind. */
export function recordAgentAddress(home: string, id: string, address: string | null): Agent {
  return updateAgent(home, id, { reach: { address } });
}

/** Compare and record a proven socket under the registry lock. A replaced placement or
 * identity never receives an address measured for the previous record. */
export function recordProvenAgentAddress(home: string, expected: Agent, address: string): boolean {
  if (!isAgentId(expected.id)) return false;
  return withLock(agentsDir(home), () => {
    const file = agentFile(home, expected.id);
    const current = readAgentFile(file, expected.id);
    if (!current || current.lifecycle !== 'running' || current.cli !== expected.cli
      || current.reach.team !== expected.reach.team || current.reach.session !== expected.reach.session
      || current.reach.seat !== expected.reach.seat || current.reach.pane !== expected.reach.pane
      || current.reach.address !== expected.reach.address || current.provenance.seq !== expected.provenance.seq) return false;
    if (current.reach.address === address) return true;
    const next = patchedAgent(current, { reach: { address } });
    next.provenance.seq = takeSeq(agentsDir(home));
    const problem = invalid(next);
    if (problem) throw new Error(`cannot update ${expected.id}: ${problem}`);
    writeAgentFile(file, next);
    return true;
  });
}

/** Rebinds a conversation measured on the proven recorded pane. The caller supplies the
 * same live placement, process and socket proof as an address refresh. Both snapshots are
 * fenced under their locks; a successor's state or registry record is never overwritten.
 * The state is written first, as in the managed-thread binder. An I/O failure between the
 * two writes leaves disagreeing records, which conversation-bound readers refuse. */
export function recordProvenSeatConversation(
  home: string,
  expected: Agent,
  dir: string,
  held: SeatState,
  conversation: string,
  address: string | null,
  live?: () => boolean,
  /** The recorded launch lines that followed the conversation, written with it. */
  lines?: { launch?: string; launch_line?: string },
): boolean {
  if (!isAgentId(expected.id) || (expected.cli !== 'claude-code' && address !== null) || expected.lifecycle !== 'running'
    || !conversation.trim() || /[\x00-\x1f\x7f]/.test(conversation)
    || !held.launched || held.pane !== expected.reach.pane
    || !held.agent_session || held.agent_session !== expected.reach.agent_session
    || (held.id !== undefined && expected.seat_handle !== held.id)) return false;
  const snapshot = JSON.stringify(held);
  return withLock(agentsDir(home), () => {
    const file = agentFile(home, expected.id);
    const current = readAgentFile(file, expected.id);
    if (!current || current.lifecycle !== 'running' || current.cli !== expected.cli
      || current.reach.team !== expected.reach.team || current.reach.session !== expected.reach.session
      || current.reach.seat !== expected.reach.seat || current.reach.pane !== expected.reach.pane
      || current.reach.agent_session !== expected.reach.agent_session
      || current.reach.address !== expected.reach.address || current.provenance.seq !== expected.provenance.seq) return false;
    const next = patchedAgent(current, { reach: { agent_session: conversation, address }, ...(lines?.launch === undefined ? {} : { launch: lines.launch }) });
    const problem = invalid(next);
    if (problem) throw new Error(`cannot update ${expected.id}: ${problem}`);
    const written = updateState(dir, (state) => {
      const seat = state.sessions[current.reach.session]?.seats[current.reach.seat];
      if (seat === undefined || JSON.stringify(seat) !== snapshot) return false;
      // The caller's live proof, read again inside both locks, right before the first change.
      if (live !== undefined && !live()) return false;
      seat.agent_session = conversation;
      if (lines?.launch_line !== undefined) seat.launch_line = lines.launch_line;
      return true;
    }, { writeWhen: (result) => result });
    if (!written) return false;
    next.provenance.seq = takeSeq(agentsDir(home));
    writeAgentFile(file, next);
    return true;
  });
}

/**
 * Ties a seat whose pane the terminal host restored after a machine restart (the proof is
 * `rebootRebindProof`): the state takes the pane's live process identity and shell start, and
 * the registry its live socket or none. The conversation is unchanged: the proof requires the
 * pane to hold exactly the recorded one. Both snapshots must stand, as for a conversation write.
 */
export function recordRebootRebind(
  home: string,
  expected: Agent,
  dir: string,
  held: SeatState,
  live: { launched: LaunchedIdentity; paneShell: number; paneShellStart: number; address: string | null },
  stillLive?: () => boolean,
): boolean {
  // Any CLI the restart proof covers is tied. Only a Claude Code seat has a socket address; any
  // other CLI is written with none, so a socket reading never becomes another CLI's route.
  if (!isAgentId(expected.id) || (expected.cli !== 'claude-code' && live.address !== null) || expected.lifecycle !== 'running'
    || !held.launched || held.pane !== expected.reach.pane
    || !held.agent_session || held.agent_session !== expected.reach.agent_session
    || (held.id !== undefined && expected.seat_handle !== held.id)
    || live.launched.cli.length === 0 || !Number.isInteger(live.paneShell) || live.paneShell <= 0
    || !Number.isInteger(live.paneShellStart) || live.paneShellStart <= 0) return false;
  const snapshot = JSON.stringify(held);
  return withLock(agentsDir(home), () => {
    const file = agentFile(home, expected.id);
    const current = readAgentFile(file, expected.id);
    if (!current || current.lifecycle !== 'running' || current.cli !== expected.cli
      || current.reach.team !== expected.reach.team || current.reach.session !== expected.reach.session
      || current.reach.seat !== expected.reach.seat || current.reach.pane !== expected.reach.pane
      || current.reach.agent_session !== expected.reach.agent_session
      || current.reach.address !== expected.reach.address || current.provenance.seq !== expected.provenance.seq) return false;
    const next = patchedAgent(current, { reach: { address: live.address } });
    const problem = invalid(next);
    if (problem) throw new Error(`cannot update ${expected.id}: ${problem}`);
    const written = updateState(dir, (state) => {
      const seat = state.sessions[current.reach.session]?.seats[current.reach.seat];
      if (seat === undefined || JSON.stringify(seat) !== snapshot) return false;
      // The caller's live proof, read again inside both locks, right before the first change.
      if (stillLive !== undefined && !stillLive()) return false;
      seat.launched = {
        shell: live.launched.shell,
        cli: [...live.launched.cli],
        // The CLI's proved start times ride with the pids (E7b: the typed wake's full proof).
        ...(live.launched.cli_start === undefined ? {} : { cli_start: [...live.launched.cli_start] }),
      };
      seat.pane_shell = live.paneShell;
      seat.pane_shell_start = live.paneShellStart;
      // The terminal host resumed the conversation without the launch line, so the process
      // carries no channel flag: its pushes reach nothing until a launch through the line.
      if (expected.cli === 'claude-code') seat.channel_launch = false;
      return true;
    }, { writeWhen: (result) => result });
    if (!written) return false;
    next.provenance.seq = takeSeq(agentsDir(home));
    writeAgentFile(file, next);
    return true;
  });
}

/** Records the agent session herdr reported for the seat's live CLI — the id the launch also
 *  keeps in the seat state — or clears it with null. The caller hands in the measured reading;
 *  nothing here reads herdr, and nothing here derives an id from a pane, a pid or a name. */
export function recordAgentSession(home: string, id: string, agentSession: string | null): Agent {
  return updateAgent(home, id, { reach: { agent_session: agentSession } });
}

/** What a conditional session write did: `refused` names the reason it left the file untouched. */
export type AgentSessionWrite =
  | { kind: 'written'; agent: Agent }
  | { kind: 'refused'; why: string };

/** Records the conversation only if the record still passes `accept` when the write's own read
 *  sees it, under the folder lock. A writer that has to know the record it is about to replace —
 *  a bind that must not overwrite a conversation another writer recorded first — judges the
 *  record as it stands then; a refusal writes nothing and changes no `updated_at`. */
export function recordAgentSessionWhen(
  home: string,
  id: string,
  agentSession: string,
  accept: (current: Agent) => true | string,
): AgentSessionWrite {
  if (!isAgentId(id)) throw new Error(`"${id}" is not an agent id`);
  return withLock(agentsDir(home), () => {
    const file = agentFile(home, id);
    const current = readAgentFile(file, id);
    if (!current) throw new Error(`no agent ${id} in ${agentsDir(home)}`);
    const verdict = accept(current);
    if (verdict !== true) return { kind: 'refused', why: verdict };
    const next = patchedAgent(current, { reach: { agent_session: agentSession } });
    next.provenance.seq = takeSeq(agentsDir(home));
    const problem = invalid(next);
    if (problem) throw new Error(`cannot update ${id}: ${problem}`);
    writeAgentFile(file, next);
    return { kind: 'written', agent: next };
  });
}

/** Called only by the actual session-start seam. An old/live record is never
 * backfilled from a declaration, and a racing replacement is never overwritten. */
export function recordConversationLaunch(home: string, id: string, pane: string, context: ConversationLaunch): boolean {
  return withLock(agentsDir(home), () => {
    const file = agentFile(home, id), current = readAgentFile(file, id);
    if (current === null || current.reach.pane !== pane || current.reach.agent_session !== context.id) return false;
    const next = patchedAgent(current, { conversation_launch: context });
    next.provenance.seq = takeSeq(agentsDir(home));
    writeAgentFile(file, next);
    return true;
  });
}

/** The agent that holds a seat of a team. A retired agent no longer holds it. A newer
 *  `updated_at` wins. When two records share that millisecond, the one that names a conversation
 *  wins, and then the higher monotonic `seq`. The id is random and is not a tie-break. When
 *  `(team, seat)` finds none, an optional `seatHandle` match in the same team keeps the same
 *  agent id across a seat rename. */
export function findAgent(
  home: string,
  query: { team: string; seat: string; seatHandle?: string | null },
  options: { fresh?: boolean } = {},
): Agent | null {
  return findAgentIn(readAgents(home, options), query);
}

/** A caller-owned, read-only snapshot for one health tick. Selection and every
 * binding check are the same as the fresh registry path; this grants no right. */
export function findAgentIn(
  agents: readonly Agent[],
  query: { team: string; seat: string; seatHandle?: string | null },
): Agent | null {
  let found: Agent | null = null;
  for (const agent of agents) {
    if (agent.lifecycle === 'retired') continue;
    if (agent.reach.team !== query.team || agent.reach.seat !== query.seat) continue;
    if (!found || replaces(agent, found)) found = agent;
  }
  if (found || !query.seatHandle) return found;
  for (const agent of agents) {
    if (agent.lifecycle === 'retired' || agent.reach.team !== query.team) continue;
    if (agent.seat_handle !== query.seatHandle) continue;
    if (!found || replaces(agent, found)) found = agent;
  }
  return found;
}

/** Whether `candidate` is the record to keep. A newer timestamp wins. On one millisecond the
 *  record that names a conversation wins, then the later `seq`. An equal pair keeps the record
 *  already chosen, so the random id never decides. */
function replaces(candidate: Agent, current: Agent): boolean {
  if (candidate.provenance.updated_at !== current.provenance.updated_at) {
    return candidate.provenance.updated_at > current.provenance.updated_at;
  }
  const candidateNames = namesSession(candidate);
  const currentNames = namesSession(current);
  if (candidateNames !== currentNames) return candidateNames;
  return (candidate.provenance.seq ?? 0) > (current.provenance.seq ?? 0);
}

function namesSession(agent: Agent): boolean {
  const named = agent.reach.agent_session;
  return typeof named === 'string' && named.trim() !== '';
}

/** The next write count for this folder. Called only under the folder lock. A missing or
 *  unreadable counter starts at 1. */
function takeSeq(dir: string): number {
  const path = join(dir, 'seq');
  let current = 0;
  try {
    const parsed = Number(readFileSync(path, 'utf8').trim());
    if (Number.isSafeInteger(parsed) && parsed >= 1) current = parsed;
  } catch {
    // The first write in the folder starts the sequence.
  }
  const next = current + 1;
  writeFileSync(path, `${String(next)}\n`);
  return next;
}

function mintAgentId(): string {
  return `agt_${randomBytes(6).toString('hex')}`;
}

// A patch field set to `undefined` means "not given"; null is a real value (a pane that is gone).
function definedOnly<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

function writeAgentFile(path: string, agent: Agent): void {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, emit(agent));
    renameSync(temporary, path);
    currentRunMemo()?.agents.clear();
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

function readAgentFile(path: string, id: string): Agent | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  return parseAgentText(text, path, id);
}

/** One agent file's text as the record it names, or null; a numeric reach id throws. */
function parseAgentText(text: string, path: string, id: string): Agent | null {
  let value: YamlValue;
  try {
    value = toValue(parseYaml(text));
  } catch {
    return null;
  }
  if (isObj(value) && isObj(value.reach)) {
    for (const field of ['team', 'seat', 'session'] as const) {
      if (typeof value.reach[field] === 'number') {
        throw new Error(`${path}: reach.${field} must be text: quote it`);
      }
    }
  }
  const agent = fromValue(value);
  // The file name is the id: a file whose body says otherwise is not trusted. A record the writer
  // would refuse is not handed out either.
  if (!agent || agent.id !== id || invalid(agent)) return null;
  return agent;
}

// ---- validation --------------------------------------------------------------------------

type Obj = { [key: string]: YamlValue };

function isObj(value: YamlValue | undefined): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: YamlValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function seqOf(value: YamlValue | undefined): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : undefined;
  return parsed !== undefined && Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function strOrNull(value: YamlValue | undefined): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : undefined;
}

function strings(value: YamlValue | undefined): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    out.push(item);
  }
  return out;
}

// Model and version display fields retain compatibility with finite numbers in hand-edited files.
// Identity fields use str instead, so a numeric scalar cannot become another identifier.
function displayText(value: YamlValue | undefined): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** A delegation mark read from a file: all three fields, the signer `owner`, or nothing — a
 *  partial or foreign mark is not one this version writes. */
function delegationOf(value: YamlValue | undefined): AgentDelegation | null {
  if (!isObj(value)) return null;
  const signer = str(value.signer);
  const actor = str(value.actor);
  const command = str(value.command);
  if (signer !== 'owner' || !actor || !command) return null;
  return { signer, actor, command };
}

function fromValue(value: YamlValue): Agent | null {
  if (!isObj(value)) return null;
  const signing = value.signing;
  const reach = value.reach;
  const provenance = value.provenance;
  if (!isObj(signing) || !isObj(reach) || !isObj(provenance)) return null;
  const mcp = value.mcp === undefined ? [] : strings(value.mcp);
  const skills = value.skills === undefined ? [] : strings(value.skills);
  const launcher = strOrNull(value.launcher);
  const pane = strOrNull(reach.pane);
  const address = strOrNull(reach.address);
  // Optional: a record written before the id was kept has no field at all, which reads null.
  const agentSession = strOrNull(reach.agent_session);
  const handle = strOrNull(value.seat_handle);
  const orphanedAt = strOrNull(value.orphaned_at);
  const id = str(value.id);
  const name = str(value.name);
  const model = displayText(signing.model);
  const version = displayText(signing.version);
  const role = str(signing.role);
  const lab = str(value.lab);
  const cli = str(value.cli);
  const launch = value.launch === undefined || value.launch === null ? '' : str(value.launch);
  const team = str(reach.team);
  const seat = str(reach.seat);
  const session = str(reach.session);
  const registeredBy = str(provenance.registered_by);
  const registeredAt = str(provenance.registered_at);
  const updatedAt = str(provenance.updated_at);
  const seq = seqOf(provenance.seq);
  const delegated = delegationOf(provenance.delegated);
  const lifecycle = value.lifecycle;
  if (
    id === null || name === null || model === null || version === null || role === null ||
    lab === null || cli === null || launch === null || team === null || seat === null ||
    session === null || registeredBy === null || registeredAt === null || updatedAt === null ||
    mcp === null || skills === null || launcher === undefined || pane === undefined ||
    address === undefined || agentSession === undefined || handle === undefined || orphanedAt === undefined
  ) {
    return null;
  }
  if (typeof lifecycle !== 'string' || !(LIFECYCLES as readonly string[]).includes(lifecycle)) return null;
  // `null` and an absent field both read as "no measured id", so a record written before the
  // field existed parses to the same reach it always did; only a measured id is kept.
  const readReach: AgentReach = { team, seat, session, pane, address };
  if (agentSession !== null) readReach.agent_session = agentSession;
  const agent: Agent = {
    id,
    name,
    signing: { model, version, role },
    lab,
    cli,
    launcher,
    launch,
    reach: readReach,
    mcp,
    skills,
    lifecycle: lifecycle as AgentLifecycle,
    provenance: {
      registered_by: registeredBy,
      registered_at: registeredAt,
      updated_at: updatedAt,
      ...(seq === undefined ? {} : { seq }),
      // Only the writer's own `true` counts: any other value reads as no mark at all, and the
      // caller and time are the mark's own — a file without them is an older record.
      ...(provenance.dev_mode === true
        ? {
            dev_mode: true,
            ...(typeof provenance.dev_mode_by === 'string' ? { dev_mode_by: provenance.dev_mode_by } : {}),
            ...(typeof provenance.dev_mode_at === 'string' ? { dev_mode_at: provenance.dev_mode_at } : {}),
          }
        : {}),
      ...(delegated !== null ? { delegated } : {}),
    },
  };
  if (value.conversation_launch !== undefined) {
    const context = value.conversation_launch;
    if (!isObj(context) || typeof context.id !== 'string' || context.id === '' || typeof context.provider !== 'string' || context.provider === '' || !authKind(context.auth_kind)) return null;
    agent.conversation_launch = { id: context.id, provider: context.provider, auth_kind: context.auth_kind };
  }
  if (handle !== null) agent.seat_handle = handle;
  if (orphanedAt !== null) agent.orphaned_at = orphanedAt;
  if (isObj(value.policies) && Object.keys(value.policies).length > 0) {
    agent.policies = value.policies;
  }
  if (isObj(value.settings) && Object.keys(value.settings).length > 0) {
    agent.settings = value.settings;
  }
  return agent;
}

// What a record must hold to be written: the same rules a read applies, so a file never lands
// that the next read would skip.
function invalid(agent: Agent): string | null {
  if (!isAgentId(agent.id)) return 'the id is not agt_ plus 12 hex';
  if (!agent.name.trim()) return 'the name is empty';
  if (!agent.signing.model.trim() || !agent.signing.version.trim() || !agent.signing.role.trim()) {
    return 'the signing triple (model, version, role) is incomplete';
  }
  if (!agent.reach.team.trim() || !agent.reach.seat.trim()) return 'reach.team and reach.seat are required';
  if (agent.reach.agent_session != null && !agent.reach.agent_session.trim()) return 'reach.agent_session is empty';
  if (!(LIFECYCLES as readonly string[]).includes(agent.lifecycle)) return `"${agent.lifecycle}" is not a lifecycle state`;
  if (agent.seat_handle != null && !isSeatId(agent.seat_handle)) return 'seat_handle is not seat_ plus 12 hex';
  if (agent.orphaned_at != null && !Number.isFinite(Date.parse(agent.orphaned_at))) {
    return 'orphaned_at is not a readable timestamp';
  }
  if (agent.provenance.seq !== undefined && (!Number.isSafeInteger(agent.provenance.seq) || agent.provenance.seq < 1)) {
    return 'provenance.seq is not a write count';
  }
  if (agent.conversation_launch !== undefined && (!agent.conversation_launch.id || !agent.conversation_launch.provider || !authKind(agent.conversation_launch.auth_kind))) return 'the conversation launch metadata is incomplete';
  if (agent.settings !== undefined && !isObj(agent.settings)) return '"settings" must be a map';
  return null;
}

// ---- writing -----------------------------------------------------------------------------

// The yaml parser reads a subset and the repo has no writer, so this writes that subset: block
// maps, one flow-free layout, and every string double-quoted (JSON escapes are valid yaml ones).
function quote(value: string): string {
  return JSON.stringify(value);
}

function scalarOrNull(value: string | null | undefined): string {
  return value === null || value === undefined ? 'null' : quote(value);
}

function list(items: string[]): string {
  return items.length ? `[${items.map(quote).join(', ')}]` : '[]';
}

function emitYamlValue(v: YamlValue): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return quote(v);
  if (Array.isArray(v)) return `[${v.map((item) => emitYamlValue(item)).join(', ')}]`;
  return JSON.stringify(v);
}

function emitPolicies(policies: Record<string, YamlValue>): string[] {
  const keys = Object.keys(policies).sort();
  if (keys.length === 0) return [];
  const lines = ['policies:'];
  for (const name of keys) {
    const entry = policies[name];
    if (isObj(entry)) {
      lines.push(`  ${quote(name)}:`);
      for (const [k, v] of Object.entries(entry)) {
        lines.push(`    ${quote(k)}: ${emitYamlValue(v ?? null)}`);
      }
    } else {
      lines.push(`  ${quote(name)}: ${emitYamlValue(entry ?? null)}`);
    }
  }
  return lines;
}

function emitSettings(settings: Record<string, YamlValue>): string[] {
  const keys = Object.keys(settings).sort();
  if (keys.length === 0) return [];
  const lines = ['settings:'];
  for (const name of keys) {
    const entry = settings[name];
    if (isObj(entry)) {
      lines.push(`  ${quote(name)}:`);
      for (const [k, v] of Object.entries(entry)) {
        lines.push(`    ${quote(k)}: ${emitYamlValue(v ?? null)}`);
      }
    } else {
      lines.push(`  ${quote(name)}: ${emitYamlValue(entry ?? null)}`);
    }
  }
  return lines;
}

function emit(agent: Agent): string {
  const lines = [
    `id: ${quote(agent.id)}`,
    `name: ${quote(agent.name)}`,
    'signing:',
    `  model: ${quote(agent.signing.model)}`,
    `  version: ${quote(agent.signing.version)}`,
    `  role: ${quote(agent.signing.role)}`,
    `lab: ${quote(agent.lab)}`,
    `cli: ${quote(agent.cli)}`,
    `launcher: ${scalarOrNull(agent.launcher)}`,
    `launch: ${quote(agent.launch)}`,
    'reach:',
    `  team: ${quote(agent.reach.team)}`,
    `  seat: ${quote(agent.reach.seat)}`,
    `  session: ${quote(agent.reach.session)}`,
    `  agent_session: ${scalarOrNull(agent.reach.agent_session)}`,
    `  pane: ${scalarOrNull(agent.reach.pane)}`,
    `  address: ${scalarOrNull(agent.reach.address)}`,
    `mcp: ${list(agent.mcp)}`,
    `skills: ${list(agent.skills)}`,
    `lifecycle: ${quote(agent.lifecycle)}`,
    'provenance:',
    `  registered_by: ${quote(agent.provenance.registered_by)}`,
    `  registered_at: ${quote(agent.provenance.registered_at)}`,
    `  updated_at: ${quote(agent.provenance.updated_at)}`,
  ];
  if (agent.provenance.seq !== undefined) lines.push(`  seq: ${String(agent.provenance.seq)}`);
  // Written only when it holds: a record with no mark does not carry a `dev_mode: false` line,
  // so the files an ordinary launch writes read exactly as they always did. The caller the
  // dev-mode run admitted, and when, sit under the mark.
  if (agent.provenance.dev_mode === true) {
    lines.push('  dev_mode: true');
    if (agent.provenance.dev_mode_by !== undefined) lines.push(`  dev_mode_by: ${quote(agent.provenance.dev_mode_by)}`);
    if (agent.provenance.dev_mode_at !== undefined) lines.push(`  dev_mode_at: ${quote(agent.provenance.dev_mode_at)}`);
  }
  // The delegation the last write ran under, likewise: a record no delegated run wrote carries
  // no mark, and the mark names the owner as signer, the pane as actor and the one command.
  if (agent.provenance.delegated !== undefined) {
    lines.push('  delegated:');
    lines.push(`    signer: ${quote(agent.provenance.delegated.signer)}`);
    lines.push(`    actor: ${quote(agent.provenance.delegated.actor)}`);
    lines.push(`    command: ${quote(agent.provenance.delegated.command)}`);
  }
  if (agent.conversation_launch !== undefined) {
    lines.push('conversation_launch:', `  id: ${quote(agent.conversation_launch.id)}`,
      `  provider: ${quote(agent.conversation_launch.provider)}`, `  auth_kind: ${quote(agent.conversation_launch.auth_kind)}`);
  }
  if (agent.seat_handle != null) lines.push(`seat_handle: ${quote(agent.seat_handle)}`);
  // A retained record whose declaration is gone says so in its own line; a live seat's file
  // carries no mark, so the records every ordinary run writes read as they always did.
  if (agent.orphaned_at != null) lines.push(`orphaned_at: ${quote(agent.orphaned_at)}`);
  if (agent.policies && Object.keys(agent.policies).length > 0) {
    lines.push(...emitPolicies(agent.policies));
  }
  if (agent.settings && Object.keys(agent.settings).length > 0) {
    lines.push(...emitSettings(agent.settings));
  }
  return `${lines.join('\n')}\n`;
}
