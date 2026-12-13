// `team envelope sign`: inspect and batch-sign Format 3 team envelopes for an entity
// through one owner-seat approval card (`--dry-run`, `--request`, `--approval <id>`).
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { readArgs } from '../args.ts';
import { describeCaller, walkCaller } from '../caller.ts';
import { envelopeApprovalOf, envelopeMatchesStanding } from '../approve/approval.ts';
import { OWNER_SECTIONS } from '../approve/fingerprint.ts';
import {
  admitOwnerAction,
  createOwnerActionRequest,
  presentOwnerActionToOwnerSeat,
  readOwnerActionRecord,
} from '../client/owner-action.ts';
import { ownerSeatHelperPath, systemOwnerSeatKeyStore, type OwnerSeatKeyStore } from '../client/owner-seat.ts';
import { canonicalRecord, isProtectedEnvelopeSeat, teamEnvelopeOf } from '../file/canonical-record.ts';
import { readTeamConfig } from '../file/team-config.ts';
import { readTeamText } from '../file/team-text.ts';
import type { TeamFile } from '../file/types.ts';
import type { Command, Io } from '../io.ts';
import { plainLine, plainText } from '../launch/plain.ts';
import { hasJsonFlag, writeJson, writeJsonError } from '../output/index.ts';
import { readTeams } from '../registry/teams.ts';
import { approvalStanding, approvedEnvelopeOf, storePath, writeApproval, type LedgerEntry } from '../store/store.ts';

export const USAGE = `Usage: team envelope sign --entity <entity> --dry-run [--json]
       team envelope sign --entity <entity> --request [--reason <text>] [--json]
       team envelope sign --entity <entity> --approval <request-id> [--json]

Inspects or signs Format 3 team envelopes for every registered team of <entity>
through a single owner-seat approval card.

  --dry-run            show every team's current standing, envelope scope, and invalid reason; write nothing
  --request            record one batch request covering all readable entity teams (including drifted, unsigned, and legacy) and notify the owner seat
  --approval <id>      verify the owner's signed answer and write each unchanged team's Format 3 envelope atomically
  --reason <text>      short reason shown on the owner's approval card
  --json               structured JSON output

Exits 0 when the dry run, request, or batch signing succeeds, 1 when refused or any team drifted, 2 on invalid invocation.
`;

export type EnvelopeSources = {
  home?: string;
  now?: () => Date;
  ownerSeatStore?: OwnerSeatKeyStore;
  present?: boolean;
};

export type TeamEnvelopeStanding = 'valid-envelope' | 'valid-record' | 'unsigned' | 'legacy' | 'invalid' | 'unreadable';

export type TeamEnvelopeEntry = {
  team: string;
  root: string;
  standing: TeamEnvelopeStanding;
  why?: string;
  envelopeSha256?: string;
  previousEnvelopeSha256?: string;
  ownerSections: readonly string[];
  protectedSeats: readonly string[];
  limits?: { seats: number; temporary: number; vendors: Record<string, number> };
  policies: readonly string[];
  teamFile?: TeamFile;
  rawText?: string;
};

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function envelopeHashOf(team: TeamFile): string {
  return sha256Hex(canonicalRecord(teamEnvelopeOf(team as unknown as Record<string, unknown> & { seats: object[] })));
}

function protectedSeatsOf(team: TeamFile): string[] {
  return team.seats
    .filter((seat) => isProtectedEnvelopeSeat(seat as unknown as Record<string, unknown>, team.orchestrator))
    .map((seat) => seat.name);
}

function ledgerOf(team: TeamFile): LedgerEntry[] {
  return team.seats.map((seat) => ({
    display: seat.display,
    role: seat.role,
    model: seat.model,
    version: seat.version,
  }));
}

/** Reads every registered team of `entity` and evaluates its current standing and Format 3 envelope summary. */
export function inspectEntityEnvelopes(home: string, entity: string): TeamEnvelopeEntry[] {
  const registered = Object.values(readTeams(home))
    .filter((row) => row.entity === entity)
    .sort((a, b) => a.project.localeCompare(b.project) || a.root.localeCompare(b.root));

  const entries: TeamEnvelopeEntry[] = [];
  for (const row of registered) {
    const loaded = readTeamConfig(row.root, { home });
    if (!loaded.ok) {
      entries.push({
        team: row.project,
        root: row.root,
        standing: 'unreadable',
        why: loaded.errors.map((e) => e.message).join('; '),
        ownerSections: OWNER_SECTIONS,
        protectedSeats: [],
        policies: [],
      });
      continue;
    }
    let rawText: string;
    try {
      rawText = readTeamText(loaded.path, { home, command: 'approve' });
    } catch (error) {
      entries.push({
        team: loaded.team.project,
        root: loaded.root,
        standing: 'unreadable',
        why: String(error),
        ownerSections: OWNER_SECTIONS,
        protectedSeats: [],
        policies: [],
      });
      continue;
    }

    const standing = approvalStanding(loaded.root, home);
    let kind: TeamEnvelopeStanding;
    let why: string | undefined;
    let previousEnvelopeSha256: string | undefined;
    if (standing.kind === 'none') {
      kind = 'unsigned';
      why = 'never approved on this machine';
    } else if (standing.kind === 'legacy') {
      kind = 'legacy';
      why = 'pre-signing legacy approval record';
    } else if (standing.kind === 'refused') {
      kind = 'invalid';
      why = standing.why;
    } else if (standing.record.approval.format === 3 && envelopeMatchesStanding(standing, loaded.team, home)) {
      kind = 'valid-envelope';
    } else if (standing.record.approval.format === 3) {
      kind = 'invalid';
      why = 'envelope changed after approval';
      const approvedCanonical = approvedEnvelopeOf(standing.record.file, {
        home,
        root: standing.record.approval.root,
        ...(standing.record.approval.lead !== undefined ? { lead: standing.record.approval.lead } : {}),
      });
      if (approvedCanonical !== null) previousEnvelopeSha256 = sha256Hex(approvedCanonical);
    } else {
      kind = 'valid-record';
    }

    entries.push({
      team: loaded.team.project,
      root: loaded.root,
      standing: kind,
      ...(why !== undefined ? { why } : {}),
      envelopeSha256: envelopeHashOf(loaded.team),
      ...(previousEnvelopeSha256 !== undefined ? { previousEnvelopeSha256 } : {}),
      ownerSections: OWNER_SECTIONS,
      protectedSeats: protectedSeatsOf(loaded.team),
      limits: {
        seats: loaded.team.limits.seats,
        temporary: loaded.team.limits.temporary,
        vendors: { ...loaded.team.limits.vendors },
      },
      policies: policiesOf(loaded.team),
      teamFile: loaded.team,
      rawText,
    });
  }
  return entries;
}

function policiesOf(team: TeamFile): string[] {
  const raw = team.policies;
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw).sort();
}

export function pinnedWordsFor(entity: string, entries: readonly TeamEnvelopeEntry[]): string[] {
  const words = ['--entity', entity];
  for (const entry of entries) {
    if (entry.envelopeSha256 !== undefined) {
      words.push(`team:${encodeURIComponent(entry.team)}:${encodeURIComponent(entry.root)}:${entry.envelopeSha256}`);
      const seats = entry.protectedSeats.join(',');
      const lim = entry.limits ? `${entry.limits.seats}/${entry.limits.temporary}` : 'n/a';
      const hashTag = entry.previousEnvelopeSha256 !== undefined
        ? `${entry.previousEnvelopeSha256.slice(0, 12)}->${entry.envelopeSha256.slice(0, 12)}`
        : entry.envelopeSha256.slice(0, 12);
      words.push(`cover:${encodeURIComponent(entry.team)}:${encodeURIComponent(seats)}:${lim}:${hashTag}`);
    }
  }
  return words;
}

type PinnedTarget = { team: string; root: string; expectedSha256: string };

export function parsePinnedTargets(words: readonly string[]): PinnedTarget[] {
  const out: PinnedTarget[] = [];
  for (const word of words) {
    if (!word.startsWith('team:')) continue;
    const parts = word.slice('team:'.length).split(':');
    if (parts.length !== 3) continue;
    const [rawTeam, rawRoot, expectedSha256] = parts;
    if (!rawTeam || !rawRoot || !expectedSha256 || !/^[0-9a-f]{64}$/.test(expectedSha256)) continue;
    try {
      out.push({
        team: decodeURIComponent(rawTeam),
        root: decodeURIComponent(rawRoot),
        expectedSha256,
      });
    } catch {
      continue;
    }
  }
  return out;
}

function formatDryRunLines(entity: string, entries: readonly TeamEnvelopeEntry[]): string {
  const invalid = entries.filter((e) => e.standing === 'invalid' || e.standing === 'unsigned' || e.standing === 'legacy' || e.standing === 'unreadable');
  const lines = [
    `envelope sign dry run for entity "${plainLine(entity)}": ${entries.length} team(s), ${invalid.length} needing attention`,
  ];
  for (const e of entries) {
    const status = e.why ? `${e.standing} (${plainText(e.why)})` : e.standing;
    const seats = e.protectedSeats.length > 0 ? e.protectedSeats.join(', ') : 'none';
    const lim = e.limits ? `seats=${e.limits.seats} temp=${e.limits.temporary}` : 'n/a';
    const hash = e.envelopeSha256 ? e.envelopeSha256.slice(0, 12) : 'n/a';
    lines.push(`  - ${plainLine(e.team)}: ${status} | protected: [${seats}] | limits: ${lim} | envelope: ${hash}`);
  }
  return `${lines.join('\n')}\n`;
}

export const envelope: Command = (argv, io) => runEnvelope(argv, io);
export default envelope;

export async function runEnvelope(argv: string[], io: Io, sources: EnvelopeSources = {}): Promise<number> {
  const json = hasJsonFlag(argv);
  const fail = (id: string, message: string, code: 1 | 2 = 1): number => {
    if (json) writeJsonError(io, id, plainText(message), null, code);
    else io.stderr(`team envelope: ${plainText(message)}\n`);
    return code;
  };

  if (argv[0] === '--help' || argv[0] === '-h' || argv.length === 0) {
    io.stdout(USAGE);
    return 0;
  }
  const args = readArgs(argv.slice(1), ['entity', 'approval', 'reason'], ['dry-run', 'request', 'json']);
  // Keep the leading word positional: flags before the subcommand remain invalid, and an
  // unknown subcommand still takes precedence over errors in its options.
  args.rest.unshift(argv[0]!);
  const sub = args.rest[0];
  if (sub !== 'sign') {
    return fail('envelope.invocation', `unknown subcommand "${plainLine(sub ?? '')}"; expected "sign"`, 2);
  }

  if (args.error) return fail('envelope.invocation', args.error, 2);
  const entity = args.values.entity?.trim();
  if (!entity) return fail('envelope.invocation', '--entity <entity> is required', 2);

  const dry = args.flags.has('dry-run');
  const request = args.flags.has('request');
  const approvalId = args.values.approval?.trim();
  const modeCount = Number(dry) + Number(request) + Number(approvalId !== undefined && approvalId !== '');
  if (modeCount !== 1) {
    return fail('envelope.invocation', 'choose exactly one of --dry-run, --request, or --approval <request-id>', 2);
  }

  const home = sources.home ?? homedir();
  const now = (sources.now ?? (() => new Date()))();
  const store = sources.ownerSeatStore ?? systemOwnerSeatKeyStore(ownerSeatHelperPath(home));
  const entityRoot = resolve(home);

  if (dry) {
    const entries = inspectEntityEnvelopes(home, entity);
    if (entries.length === 0) return fail('envelope.empty', `no registered teams found for entity "${plainLine(entity)}"`, 1);
    const payload = {
      format: 1,
      dry_run: true,
      entity,
      teams: entries.map(({ teamFile: _tf, rawText: _rt, ...pub }) => pub),
    };
    if (json) writeJson(io, 'team.envelope', payload);
    else io.stdout(formatDryRunLines(entity, entries));
    return 0;
  }

  if (request) {
    const entries = inspectEntityEnvelopes(home, entity);
    if (entries.length === 0) return fail('envelope.empty', `no registered teams found for entity "${plainLine(entity)}"`, 1);
    const signable = entries.filter((e) => e.envelopeSha256 !== undefined);
    if (signable.length === 0) return fail('envelope.unreadable', `no readable team configs for entity "${plainLine(entity)}"`, 1);

    const words = pinnedWordsFor(entity, signable);
    const needsSign = signable.filter((e) => e.standing !== 'valid-envelope').length;
    const names = signable.map((e) => e.team).join(', ');
    const defaultReason = `sign envelopes for entity ${entity}: ${signable.length} team(s) (${names}); ${needsSign} invalid/unsigned/format-2`;
    const reason = args.values.reason?.trim() || defaultReason;
    const caller = walkCaller(io);

    const made = createOwnerActionRequest(home, {
      actions: ['team-envelope-sign'],
      root: entityRoot,
      team: entity,
      head: null,
      args: { 'team-envelope-sign': words },
      requestedBy: describeCaller(caller),
      reason,
    }, now);
    if (!made.ok) return fail('envelope.request', made.why, 1);

    const presence = sources.present === false
      ? { delivered: false as const, approved: false as const, why: 'local presence skipped' }
      : presentOwnerActionToOwnerSeat(home, made.record.request_id, store, now);

    const run = `team envelope sign --entity ${entity} --approval ${made.record.request_id}`;
    if (json) {
      writeJson(io, 'team.envelope', {
        format: 1,
        status: 'requested',
        entity,
        teams: signable.length,
        request_id: made.record.request_id,
        expires_at: made.record.expires_at,
        approved: presence.approved,
        reason,
        run,
      });
    } else {
      io.stdout(`envelope sign request ${made.record.request_id} recorded for ${signable.length} team(s) of "${plainLine(entity)}"\nthen run: ${run}\n`);
    }
    return 0;
  }

  // --approval <request-id>: verify owner answer, claim single-use, apply per-team atomically with drift check.
  const record = readOwnerActionRecord(home, approvalId!);
  if (typeof record === 'string') return fail('envelope.approval', record, 1);
  const pinnedWords = record.params.words?.['team-envelope-sign'] ?? [];
  const targets = parsePinnedTargets(pinnedWords);
  if (targets.length === 0 || pinnedWords[0] !== '--entity' || pinnedWords[1] !== entity) {
    return fail('envelope.approval', `approval ${plainLine(approvalId!)} does not match entity "${plainLine(entity)}"`, 1);
  }

  const admitted = admitOwnerAction(home, approvalId!, {
    action: 'team-envelope-sign',
    root: entityRoot,
    team: entity,
    head: null,
    words: pinnedWords,
    claim: true,
  }, store, now);
  if (!admitted.ok) return fail('envelope.approval', admitted.why, 1);

  const signed: string[] = [];
  const refused: { team: string; why: string }[] = [];
  for (const target of targets) {
    const loaded = readTeamConfig(target.root, { home });
    if (!loaded.ok) {
      refused.push({ team: target.team, why: `unreadable: ${loaded.errors.map((e) => e.message).join('; ')}` });
      continue;
    }
    let rawText: string;
    try {
      rawText = readTeamText(loaded.path, { home, command: 'approve' });
    } catch (error) {
      refused.push({ team: target.team, why: `unreadable: ${String(error)}` });
      continue;
    }
    const liveSha = envelopeHashOf(loaded.team);
    if (liveSha !== target.expectedSha256) {
      refused.push({ team: target.team, why: 'envelope changed after request; re-run dry-run and request for this team' });
      continue;
    }
    const approval = envelopeApprovalOf(loaded.team, loaded.root, now);
    writeApproval(storePath(loaded.team.project, loaded.root, home), { approval, file: rawText }, ledgerOf(loaded.team), home, now);
    signed.push(target.team);
  }

  if (json) {
    writeJson(io, 'team.envelope', {
      format: 1,
      status: refused.length === 0 ? 'signed' : 'partial',
      entity,
      request_id: approvalId,
      signed,
      refused,
    });
  } else {
    io.stdout(`signed ${signed.length} envelope(s): ${signed.join(', ') || 'none'}\n`);
    for (const item of refused) io.stderr(`team envelope: refused ${plainLine(item.team)}: ${plainText(item.why)}\n`);
  }
  return refused.length === 0 ? 0 : 1;
}
