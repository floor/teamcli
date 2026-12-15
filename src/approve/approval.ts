import { homedir } from 'node:os';
import type { ApprovedCheck } from '../budgets/checks.ts';
import { renameSeat, renameTeamIdentity } from '../file/lines.ts';
import type { TeamFile } from '../file/types.ts';
import { isLite, noteLiteOnce } from '../lite.ts';
import { defaultBudgets, defaultWatch, validateTeamFile } from '../file/validate.ts';
import {
  approvalStanding,
  LEGACY_LINE,
  storePath,
  withApprovalLock,
  writeApproval,
  type Approval,
  type ApprovalRecord,
  type Ceilings,
  type Standing,
} from '../store/store.ts';
import { canonicalRecord, isProtectedEnvelopeSeat, teamEnvelopeForDriftOf } from '../file/canonical-record.ts';
import { applyTempo, type Tempo } from '../file/sections/tempo.ts';
import { parseYaml } from '../yaml.ts';
import { compare, describe, fingerprints, legacyLabelDigests, legacySeatDigests, legacyWatchDigests, OWNER_SECTIONS, type Fingerprints } from './fingerprint.ts';

/** The launch ceilings declared in the file. An approval also stores a snapshot of them. */
export function ceilingsOf(team: TeamFile): Ceilings {
  return { seats: team.limits.seats, temporary: team.limits.temporary, vendors: { ...team.limits.vendors } };
}

/** The record an approval of this file writes. `actor` is the approved delegate pane that
 *  submitted it, on a delegated approval: the approving word stays the owner's, and the
 *  submission is written beside the signature so the record names who ran it. */
export function approvalOf(
  team: TeamFile,
  root: string,
  now: Date = new Date(),
  checks: Record<string, ApprovedCheck> = {},
  actor?: string,
): Approval {
  return {
    format: 2,
    approvedAt: now.toISOString(),
    root,
    // The seat that leads, pinned: a stored copy verifies under the lead it was approved with,
    // never under whatever the external default chain says later.
    lead: team.orchestrator,
    fingerprints: fingerprints(team),
    ceilings: ceilingsOf(team),
    checks,
    ...(actor !== undefined ? { actor } : {}),
  };
}

/** Approval Format 3: signs only the owner-reserved team envelope (`team-envelope-c14n-v1`),
 *  so lead-managed non-orchestrator seat edits stay inside the verified envelope. */
export function envelopeApprovalOf(
  team: TeamFile,
  root: string,
  now: Date = new Date(),
  checks: Record<string, ApprovedCheck> = {},
  actor?: string,
): Approval {
  return {
    ...approvalOf(team, root, now, checks, actor),
    format: 3,
  };
}

/** Whether owner-reserved fields drifted from a verified Format 3 approval. Policies are
 * independently verified, and omitted on both comparison sides, never from signature bytes. */
export function envelopeMatchesStanding(
  standing: Standing,
  liveTeam: TeamFile,
  home: string = homedir(),
): boolean {
  if (standing.kind !== 'verified' || standing.record.approval.format !== 3) return false;
  try {
    const approved = validateTeamFile(standing.record.file, {
      home,
      root: standing.record.approval.root,
      ...(standing.record.approval.lead !== undefined ? { lead: standing.record.approval.lead } : {}),
    });
    if (!approved.ok) return false;
    const live = canonicalRecord(teamEnvelopeForDriftOf(liveTeam as unknown as Record<string, unknown> & { seats: object[] }));
    return live === canonicalRecord(teamEnvelopeForDriftOf(approved.team as unknown as Record<string, unknown> & { seats: object[] }));
  } catch {
    return false;
  }
}

/** A standing that is not `verified`: no record, a legacy one, or one the verification refused. */
export type NotVerified = Exclude<Standing, { kind: 'verified' }>;

/**
 * The one line a command that needs an approval in force refuses on: never
 * approved, the legacy record's line, or the case the verification refused.
 */
export function notInForce(standing: NotVerified, source?: 'registry' | 'team-file'): string {
  if (standing.kind === 'none') {
    return source === 'registry'
      ? "the team's registry config was never approved on this machine"
      : 'the file was never approved on this machine';
  }
  if (standing.kind === 'legacy') return LEGACY_LINE;
  return standing.why;
}

/**
 * An approval's fingerprints, with the sections a record written before them has none for read
 * from the copy it stored: `watch` and `watch.checks` arrived after records did, and the section's
 * arrival alone is not a difference — an approval recorded before it stays valid while the section
 * is unchanged (as `watch.checks` has since #48). A copy that can't be read leaves the record as
 * it is, and the section reads as a difference.
 */
export function approvedFingerprints(record: ApprovalRecord, home: string = homedir()): Fingerprints {
  const stored = record.approval.fingerprints;
  // The stored copy is read with the home and root it was approved under, and with the lead the
  // approval pinned: a team whose lead comes from the default chain validates here too, and a
  // later chain edit does not change how the stored copy reads.
  const checked = validateTeamFile(record.file, {
    home,
    root: record.approval.root,
    ...(record.approval.lead !== undefined ? { lead: record.approval.lead } : {}),
  });
  let sections = stored.sections;
  if (!OWNER_SECTIONS.every((name) => stored.sections[name] !== undefined) && checked.ok) {
    sections = { ...fingerprints(checked.team).sections, ...stored.sections };
  }
  // A record written before `tasks` has no fingerprint for it. The omitted section is null, so
  // the arrival baseline is that null: a file that still omits `tasks` matches, and a file that
  // adds the section differs. Filling from the current file would hide the add.
  if (checked.ok && stored.sections.tasks === undefined) {
    const omitted = fingerprints({ ...checked.team, tasks: null }).sections.tasks;
    if (omitted !== undefined) sections = { ...sections, tasks: omitted };
  }
  // A record written before `grant` has no fingerprint for it. The omitted section is null, so
  // the arrival baseline is that null: a file that still omits `grant` matches, and a file that
  // adds the section differs. Filling from the live file would hide the add.
  if (checked.ok && stored.sections.grant === undefined) {
    const omitted = fingerprints({ ...checked.team, grant: null }).sections.grant;
    if (omitted !== undefined) sections = { ...sections, grant: omitted };
  }
  // A record written before `clients` has no fingerprint for it. The omitted section is null, so
  // the arrival baseline is that null: a file that still omits `clients` matches, and a file that
  // adds the section differs.
  if (checked.ok && stored.sections.clients === undefined) {
    const omitted = fingerprints({ ...checked.team, clients: null }).sections.clients;
    if (omitted !== undefined) sections = { ...sections, clients: omitted };
  }
  // A record written before `tempo` has no fingerprint for it. The omitted section is `normal`,
  // so the arrival baseline is that word: a file that still omits it, or sets `normal`, matches,
  // and `relaxed` or `urgent` differs. Filling from the live file would hide the change.
  if (checked.ok && stored.sections.tempo === undefined) {
    const omitted = fingerprints({ ...checked.team, tempo: 'normal' }).sections.tempo;
    if (omitted !== undefined) sections = { ...sections, tempo: omitted };
  }
  // A record written before `idle_owner`, `blind_after` and `unread_after` joined `watch` — or
  // before `idle_repeat` defaulted to off — carries a digest of the section as it read then. The
  // arrival alone is not an edit: a stored digest in one of the earlier shapes is adopted as the
  // current one, so a later edit is judged against the section as it reads now.
  if (checked.ok) {
    const legacy = legacyWatchDigests(checked.team, !wroteKey(record.file, 'watch', 'idle_first'));
    if (stored.sections['watch'] !== undefined && legacy.includes(stored.sections['watch'])) {
      const currentWatch = fingerprints(checked.team).sections['watch'];
      if (currentWatch && sections['watch'] !== currentWatch) {
        sections = { ...sections, watch: currentWatch };
      }
    }
  }
  let seats = checked.ok ? adoptLegacyDigests(stored.seats, checked.team) : stored.seats;
  if (checked.ok) {
    const currentSeats = fingerprints(checked.team).seats;
    if (Object.entries(seats).some(([name, digest]) => currentSeats[name] !== digest)) {
      // Only a digest of the signed snapshot's original cwd classification may be adopted.
      // Both sides come from that snapshot, never the live file, so an actual seat edit stays
      // drift while ordinary worktrees no longer acquire an outside-folder privilege.
      const frozen = validateTeamFile(record.file, {
        home, root: record.approval.root, signatureCwd: true,
        ...(record.approval.lead !== undefined ? { lead: record.approval.lead } : {}),
      });
      if (frozen.ok) {
        const previousSeats = fingerprints(frozen.team).seats;
        for (const [name, digest] of Object.entries(seats)) {
          const current = currentSeats[name];
          if (current !== undefined && current !== digest && previousSeats[name] === digest) {
            seats = { ...seats, [name]: current };
          }
        }
      }
    }
  }
  if (sections === stored.sections && seats === stored.seats) return stored;
  return { sections, seats };
}

/**
 * Whether the approved copy writes `section.key` at the top level. The parsed team cannot tell a
 * default from a written value; the record's copy of the text can, and the digest a record
 * stored was computed from that text.
 */
function wroteKey(text: string, section: string, key: string): boolean {
  try {
    const root = parseYaml(text);
    if (root.kind !== 'map') return false;
    const entry = root.entries.find((one) => one.key === section);
    if (entry === undefined || entry.value.kind !== 'map') return false;
    return entry.value.entries.some((one) => one.key === key);
  } catch {
    return false;
  }
}

/**
 * A record from before `parked` and `stopped` were in the digest, or from when
 * an omitted label was the seat's name, still names the seat as it was
 * approved, read from the stored copy. A digest already in the new shape is
 * left alone, so a later edit of the file is not adopted from a stale copy.
 * A copy that can't be read is left alone.
 */function adoptLegacyDigests(stored: Record<string, string>, team: TeamFile): Record<string, string> {
  const current = fingerprints(team).seats;
  const legacyFlags = legacySeatDigests(team);
  const legacyLabels = legacyLabelDigests(team);
  let changed = false;
  const next = { ...stored };
  for (const [name, previous] of Object.entries(stored)) {
    const adopted = current[name];
    const old =
      previous === legacyFlags[name] ||
      previous === legacyLabels.named[name] ||
      previous === legacyLabels.namedWithoutFlags[name];
    if (adopted !== undefined && old && previous !== adopted) {
      next[name] = adopted;
      changed = true;
    }
  }
  return changed ? next : stored;
}

/**
 * `remove --keep` and `add` write `stopped` and nothing else. The new digest is
 * recorded only when putting `stopped` back to its approved value makes the
 * seat match the approval. A launch line or a `parked` flag edited beside the
 * mark stays drift. A stored copy that can't be read records nothing. The
 * amendment re-signs the whole record, so it moves the generation — every
 * signing `team` performs does; a process holding the key could re-sign at the
 * same number instead, which nothing `team` shows would differ from.
 */
export function recordSeatDigestOf(standing: Standing, team: TeamFile, root: string, name: string, home: string = homedir()): void {
  if (standing.kind !== 'verified') return;
  const store = storePath(team.project, root, home);
  const record = standing.record;
  if (!validateTeamFile(record.file, { home, root, ...(record.approval.lead !== undefined ? { lead: record.approval.lead } : {}) }).ok) return;
  const approved = approvedFingerprints(record, home).seats[name];
  const digest = fingerprints(team).seats[name];
  if (approved === undefined || digest === undefined || record.approval.fingerprints.seats[name] === digest) return;
  const withStopped = (stopped: boolean) => fingerprints({
    ...team,
    seats: team.seats.map((seat) => (seat.name === name ? { ...seat, stopped } : seat)),
  }).seats[name];
  if (withStopped(true) !== approved && withStopped(false) !== approved) return;
  writeApproval(store, {
    approval: {
      ...record.approval,
      fingerprints: {
        ...record.approval.fingerprints,
        seats: { ...record.approval.fingerprints.seats, [name]: digest },
      },
    },
    file: record.file,
  }, [], home);
}

/**
 * A handed-out name (src/registry/names.ts:autoNamePlan) writes a seat's `nickname` and `label`
 * and nothing else, and both are in the seat's digest. The approval follows that one change the
 * way it follows `stopped` above: a seat's new digest is recorded only when putting its
 * `nickname`, `label` (and `stopped`, which `add` clears in the same write) back to what `before`
 * held makes it match the approval exactly. Every other field of the stanza stays bound: a seat
 * edited beside its name stays drift, and a seat the approval does not hold records nothing. The
 * name is the entity's own standing word (`names.auto`, `names.pool`) applied, not a new choice,
 * so the approval is not widened — the seat can do nothing it could not do before.
 */
export function recordNamedSeatDigestsOf(standing: Standing, before: TeamFile, after: TeamFile, root: string, names: readonly string[], home: string = homedir()): string[] {
  if (standing.kind !== 'verified' || names.length === 0) return [];
  const store = storePath(after.project, root, home);
  // Read again at commit time, under the approval's own lock: the amendment applies only to the
  // approval the naming run judged. One the owner changed or revoked since is left as it is, and
  // the name reads as drift there, as a name set by hand does.
  return withApprovalLock(standing.record.approval.root, home, () => {
    const fresh = approvalStanding(root, home);
    if (fresh.kind !== 'verified' || fresh.generation !== standing.generation) return [];
    const record = fresh.record;
    if (!validateTeamFile(record.file, { home, root, ...(record.approval.lead !== undefined ? { lead: record.approval.lead } : {}) }).ok) return [];
    const approved = approvedFingerprints(record, home).seats;
    const current = fingerprints(after).seats;
    const updates: Record<string, string> = {};
    for (const name of names) {
      const was = before.seats.find((seat) => seat.name === name);
      const now = after.seats.find((seat) => seat.name === name);
      const held = approved[name];
      if (was === undefined || now === undefined || held === undefined || current[name] === undefined) continue;
      const reverted = (stopped: boolean) => fingerprints({
        ...after,
        seats: after.seats.map((seat) => {
          if (seat.name !== name) return seat;
          const { nickname: _nickname, labelWritten: _written, ...rest } = seat;
          return {
            ...rest,
            label: was.label,
            stopped,
            ...(was.nickname !== undefined ? { nickname: was.nickname } : {}),
            ...(was.labelWritten === true ? { labelWritten: true as const } : {}),
          };
        }),
      }).seats[name];
      if (reverted(true) !== held && reverted(false) !== held) continue;
      if (record.approval.fingerprints.seats[name] !== current[name]) updates[name] = current[name]!;
    }
    if (Object.keys(updates).length === 0) return [];
    writeApproval(store, {
      approval: {
        ...record.approval,
        fingerprints: { ...record.approval.fingerprints, seats: { ...record.approval.fingerprints.seats, ...updates } },
      },
      file: record.file,
    }, [], home);
    return Object.keys(updates);
  });
}

/** `recordSeatDigest` as a command uses it: the caller's own standing, read once. */
export function recordSeatDigest(team: TeamFile, root: string, name: string, home: string = homedir()): void {
  recordSeatDigestOf(approvalStanding(root, home), team, root, name, home);
}

/**
 * Carries the approved record across `team rename` by applying the rename to `record.file`
 * and moving a seat or lead section digest only when the live file matches the renamed record.
 */
export function recordSeatRenameOf(
  standing: Standing,
  team: TeamFile,
  root: string,
  renames: ReadonlyArray<{ from: string; to: string }>,
  home: string = homedir(),
): void {
  if (standing.kind !== 'verified' || renames.length === 0) return;
  const store = storePath(team.project, root, home);
  const record = standing.record;
  const pin = record.approval.lead;
  if (!validateTeamFile(record.file, { home, root, ...(pin !== undefined ? { lead: pin } : {}) }).ok) return;
  let renamedRecordFile = record.file;
  for (const { from, to } of renames) {
    renamedRecordFile = renameSeat(renamedRecordFile, from, to);
  }
  // A rename of the seat the approval pinned carries the pin with it: the stored copy is read
  // and signed under the new name, exactly as the live file now resolves it.
  const renamedPin = pin === undefined ? undefined : renames.reduce((name, rename) => (name === rename.from ? rename.to : name), pin);
  const renamedRecord = validateTeamFile(renamedRecordFile, { home, root, ...(renamedPin !== undefined ? { lead: renamedPin } : {}) });
  if (!renamedRecord.ok) return;
  const approved = approvedFingerprints(record, home);
  const expectedAfter = fingerprints(renamedRecord.team);
  const live = fingerprints(team);

  const nextSeats = { ...record.approval.fingerprints.seats };
  for (const { from, to } of renames) {
    const after = expectedAfter.seats[to];
    if (approved.seats[from] !== undefined && after !== undefined && live.seats[to] === after) {
      delete nextSeats[from];
      nextSeats[to] = after;
    }
  }

  const nextSections = { ...record.approval.fingerprints.sections };
  for (const section of ['orchestrator', 'operator', 'grant'] as const) {
    const after = expectedAfter.sections[section];
    if (record.approval.fingerprints.sections[section] === undefined || after === undefined) continue;
    // The stored copy resolves its lead under the pin it is signed with, so when the pin moves
    // with a renamed seat the orchestrator digest always moves with it: the signed record must
    // agree with its own `approval.lead`, never with the live chain. Drift in that chain then
    // shows as a difference against the live file — it is reported, not signed over.
    const followsPin = section === 'orchestrator' && renamedPin !== undefined;
    if (followsPin || live.sections[section] === after) nextSections[section] = after;
  }

  writeApproval(
    store,
    {
      approval: {
        ...record.approval,
        ...(renamedPin !== undefined ? { lead: renamedPin } : {}),
        fingerprints: {
          sections: nextSections,
          seats: nextSeats,
        },
      },
      file: renamedRecordFile,
    },
    [],
    home,
  );
}

/**
 * Carries the approved record across `team rename --team` (and `--rekey`) by applying the team
 * identity change to `record.file`, updating `approval.project` and `approval.root`, and moving
 * `session` / `grant` section digests when the live file matches the renamed record.
 */
export function recordTeamRenameOf(
  standing: Standing,
  team: TeamFile,
  root: string,
  opts: { project: string; inProject?: string; session?: string; oldSession?: string },
  home: string = homedir(),
): void {
  if (standing.kind !== 'verified') return;
  const store = storePath(team.project, root, home);
  const record = standing.record;
  const pin = record.approval.lead;
  if (!validateTeamFile(record.file, { home, root, ...(pin !== undefined ? { lead: pin } : {}) }).ok) return;
  const renamedRecordFile = renameTeamIdentity(record.file, opts);
  const renamedRecord = validateTeamFile(renamedRecordFile, {
    home,
    root,
    ...(pin !== undefined ? { lead: pin } : {}),
  });
  if (!renamedRecord.ok) return;
  const expectedAfter = fingerprints(renamedRecord.team);
  const live = fingerprints(team);

  const nextSections = { ...record.approval.fingerprints.sections };
  for (const section of ['session', 'grant'] as const) {
    const after = expectedAfter.sections[section];
    if (
      record.approval.fingerprints.sections[section] !== undefined &&
      after !== undefined &&
      live.sections[section] === after
    ) {
      nextSections[section] = after;
    }
  }

  writeApproval(
    store,
    {
      approval: {
        ...record.approval,
        root,
        fingerprints: {
          sections: nextSections,
          seats: { ...record.approval.fingerprints.seats },
        },
      },
      file: renamedRecordFile,
    },
    [],
    home,
  );
}

/**
 * The differences of a file against one verified snapshot: the caller's own standing, read once.
 */
export function approvalDifferencesOf(
  standing: Extract<Standing, { kind: 'verified' }>,
  team: TeamFile,
  home: string = homedir(),
): string[] {
  if (isLite({ home, team })) {
    noteLiteOnce({ home, team });
    return [];
  }
  const approved = approvedFingerprints(standing.record, home);
  const current = fingerprints(team);
  if (standing.record.approval.format === 3) {
    const checked = validateTeamFile(standing.record.file, {
      home,
      root: standing.record.approval.root,
      ...(standing.record.approval.lead !== undefined ? { lead: standing.record.approval.lead } : {}),
    });
    const protectedApproved = new Set(
      checked.ok
        ? checked.team.seats
            .filter((seat) => isProtectedEnvelopeSeat(seat as unknown as Record<string, unknown>, checked.team.orchestrator))
            .map((seat) => seat.name)
        : Object.keys(approved.seats),
    );
    const protectedCurrent = new Set(
      team.seats
        .filter((seat) => isProtectedEnvelopeSeat(seat as unknown as Record<string, unknown>, team.orchestrator))
        .map((seat) => seat.name),
    );
    const keep = (seats: Record<string, string>, names: ReadonlySet<string>) =>
      Object.fromEntries(Object.entries(seats).filter(([name]) => names.has(name)));
    const dropOperator = (sections: Record<string, string>) =>
      Object.fromEntries(Object.entries(sections).filter(([name]) => name !== 'operator'));
    const diffs = compare(
      { sections: dropOperator(approved.sections), seats: keep(approved.seats, protectedApproved) },
      { sections: dropOperator(current.sections), seats: keep(current.seats, protectedCurrent) },
      team,
    ).map(describe);
    const liveSeatNames = new Set(team.seats.map((seat) => seat.name));
    for (const name of protectedApproved) {
      if (!protectedCurrent.has(name)) {
        diffs.push(
          liveSeatNames.has(name)
            ? `protected seat ${name} lost its protected status`
            : `protected seat ${name} was removed`,
        );
      }
    }
    if (!envelopeMatchesStanding(standing, team, home) && diffs.length === 0) {
      diffs.push('the signed team envelope changed after approval');
    }
    return diffs;
  }
  return compare(approved, current, team).map(describe);
}

/**
 * What in the file the owner has not approved on this machine, one line per
 * difference. Empty when the file matches the last approval; null when no verified
 * approval is in force for this root — never approved, or a record that does
 * not verify. A file runs only when this is empty.
 */
export function approvalDifferences(
  team: TeamFile,
  root: string,
  home: string = homedir(),
): string[] | null {
  const standing = approvalStanding(root, home);
  return standing.kind === 'verified' ? approvalDifferencesOf(standing, team, home) : null;
}

/**
 * The default-session move, as the one note `team check` prints: a verified record approved
 * under a historical prefixed default for a file whose session is now the team name. The same line the approval's own comparison names. Empty otherwise.
 */
export function sessionDefaultMoveNotes(standing: Standing, team: TeamFile, home: string = homedir()): string[] {
  if (standing.kind !== 'verified') return [];
  return compare(approvedFingerprints(standing.record, home), fingerprints(team), team)
    .filter((difference) => difference.kind === 'section' && difference.moved !== undefined)
    .map(describe);
}

/**
 * The watch values in force. The live file is the record: a verified standing runs the watch
 * section as the file writes it, tempo included, and a file that changed since the last
 * approval is not held back. A standing that is not verified — never approved, legacy, or a
 * record the verification refused — runs the defaults.
 */
export function watchInForceOf(standing: Standing, team: TeamFile): TeamFile['watch'] {
  if (standing.kind !== 'verified') return defaultWatch();
  return applyTempo(team.watch, team.tempo);
}

/**
 * The budget values in force. The live file is the record: a verified standing runs the
 * `budgets` section as the file writes it. A standing that is not verified runs the defaults —
 * no accounts — so nothing counts before the first approval, exactly as before.
 */
export function budgetsInForceOf(standing: Standing, team: TeamFile): TeamFile['budgets'] {
  if (standing.kind !== 'verified') return defaultBudgets();
  return team.budgets;
}

/** The wrappers a standalone caller uses: each does its own one read, then derives. */
export function watchInForce(team: TeamFile, root: string, home: string = homedir()): TeamFile['watch'] {
  return watchInForceOf(approvalStanding(root, home), team);
}

export function budgetsInForce(team: TeamFile, root: string, home: string = homedir()): TeamFile['budgets'] {
  return budgetsInForceOf(approvalStanding(root, home), team);
}

/**
 * What a command needs to know about the approval in one answer: the
 * differences when a verified record is in force, or the reason there are
 * none. `none` is not a reason — nothing was ever approved, and the caller
 * says so in its own words.
 */
export function approvalCase(standing: Standing, team: TeamFile, home: string = homedir()): { differences: string[] | null; reason: string | null } {
  if (isLite({ home, team })) {
    noteLiteOnce({ home, team });
    return { differences: null, reason: null };
  }
  if (standing.kind === 'verified') return { differences: approvalDifferencesOf(standing, team, home), reason: null };
  if (standing.kind === 'none') return { differences: null, reason: null };
  if (standing.kind === 'legacy') return { differences: null, reason: LEGACY_LINE };
  return { differences: null, reason: standing.why };
}

/**
 * A verified standing for a file, without touching any store: the record an
 * approval of it would leave. For tests and scratch homes, where writing a
 * real signed record would be ceremony; nothing verifies it afterwards, so it
 * must never leave a test.
 */
export function verifiedOf(
  team: TeamFile,
  file: string,
  root: string,
  now: Date = new Date(),
): Extract<Standing, { kind: 'verified' }> {
  return { kind: 'verified', record: { approval: approvalOf(team, root, now), file }, generation: 1, signedAt: now.toISOString() };
}
