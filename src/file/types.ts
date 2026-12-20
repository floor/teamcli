/** A problem in the team file: the line it is on (0 when no line names it) and the message a
 *  reader prints. `unreadable` marks the one failure no text names — the read itself failed —
 *  so a caller that tells a file that cannot be read from one that does not load keeps the two
 *  apart now that the loader returns this refusal instead of throwing it. */
export type Problem = { line: number; message: string; unreadable?: true };

import type { TaskPolicy } from '../broker/policy.ts';
import type { Delegates } from '../delegate-types.ts';
import type { CrossSessionInbound } from '../launch/declaration.ts';
import type { DeliveryLeg, LivenessThresholds, MessagingStore, OrderWord, SenderNameMode } from '../settings/inherit.ts';
import type { YamlValue } from '../yaml.ts';
import type { ReleaseDecl } from './sections/releases.ts';

/**
 * A field the file still reads and no longer acts on. Kept apart from `warnings`, which every
 * command that loads the file prints: a deprecation is printed by `team check` alone, with the
 * repair its record carries.
 */
export type Deprecation = { line: number; message: string; repair: string };

/** The acts `grant.scope` may name. Closed: a word outside this list is refused at validation.
 *  `swap` lets the granted seat stop another lead seat for a replacement (`team remove <lead>
 *  --keep`, then `team add <lead>`); never its own seat. */
export const GRANT_SCOPES = ['up', 'down', 'approve', 'init', 'reload', 'swap'] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

/**
 * The orchestrator seat's grant, or null when the file has no `grant` section. `session` is the
 * file's own session, `seat` is the orchestrator's name, and `scope` is the acts a later check
 * may admit, in the order the file wrote them.
 */
export type Grant = { session: string; seat: string; scope: GrantScope[] } | null;

export type Position = 'last-line' | 'trailer' | 'anywhere';
export type Mode = 'worktree' | 'shared';

export type BudgetSource = 'check' | 'status_line';

export type BudgetAccount = {
  kind: 'subscription' | 'spend';
  shared: boolean;
  /** Percent left that is held back. Null on a spend account. */
  reserve: number | null;
  /** Money still required on a spend account. Null on a subscription. */
  floor: { amount: number; currency: string } | null;
  sources: BudgetSource[];
  /** The command `check` names, or null when the account has no check. */
  check: string | null;
};

/**
 * A seat's `reach` block, the owner's grant that this seat's signed replies may be served to the
 * named fronts (the seat auto-discovery seam). Kept exactly as the file wrote it — alias, route,
 * key_id and guard_dir are derived at projection time, one default each in
 * `src/reach/projection.ts` — and it is part of the seat's digest, so writing or editing a grant
 * needs a new approval.
 */
export type SeatReach = {
  to: string[];
  alias?: string;
  route?: string;
  keyId?: string;
  guardDir?: string;
};

/** The body a seat's webhook routine reads: the bus envelope, or the seat-inbox record shape. */
export const WEBHOOK_BODY_SHAPES = ['event', 'inbox'] as const;
export type WebhookBodyShape = (typeof WEBHOOK_BODY_SHAPES)[number];

/**
 * The seat's webhook delivery adapter, when the file writes one: a routine that takes every
 * accepted signed message for the seat. The two values live in files, never in the record — the
 * record holds the two absolute paths and nothing that authenticates. Reading the files at POST
 * time keeps a rotated URL or secret working without rewriting the team file.
 */
export type SeatWebhook = {
  urlFile: string;
  secretFile: string;
  /**
   * The CLI the routine runs the seat as, when the row says so (`claude-code`, `cursor`, …). A
   * webhook counts as the seat's delivery only when this target is the seat's own declared CLI.
   * Absent, the target is read from the URL's host where that host names one CLI's vendor
   * service, and a host that names none leaves the target open, which counts as before.
   */
  target?: string;
  /**
   * The header the secret authenticates, when the routine reads it somewhere other than the
   * default. Set, the secret file's one line is that header's value verbatim — no scheme word is
   * added. Absent, the adapter sends the form rows used before this field existed:
   * `Authorization: Bearer <secret>`.
   */
  header?: string;
  /** The body the routine reads: the bus envelope when absent, the seat-inbox record shape when
   *  it says so. The record shape is flattened from the signed message the arrival names. */
  body?: WebhookBodyShape;
  /**
   * How long one POST waits for the routine's answer, in milliseconds: a whole number from 1 to
   * 60000, five seconds when absent. A routine that needs longer than the default to run says so
   *  here; an answer after the bound is not read, and the delivery is reported as sent with its
   *  response unknown rather than retried.
   */
  timeoutMs?: number;
};

/**
 * The words a team file writes in its `messaging` map, at the top level or on a seat. A file
 * that writes none carries an empty map, and a seat that does the same carries no field at all.
 */
export type MessagingWords = { store?: MessagingStore };

export type Seat = {
  role: string;
  name: string;
  /**
   * The human name for this seat, when the file writes one: unique in its team, never another
   * seat's name, and conferring nothing — the role keeps the grants. A send may address it as a
   * bare name in its own team or `<nickname>@<team>` elsewhere (src/send/resolve.ts). A field of
   * the built seat like every other, so it is part of the seat's digest and omitted when the
   * file omits the key — every file that writes none keeps the digest it had.
   */
  nickname?: string;
  cli: string;
  vendor: string;
  /**
   * The account whose budget this seat spends, when one vendor has two (RFC 0003 § 3b). Absent
   * means the vendor is the account; a seat that names one spends it instead of the vendor.
   */
  account?: string;
  /**
   * Says the model is chosen by the seat's launcher — a script or program that runs the CLI and
   * picks the model itself. Absent, `doctor` decides from the launch line's first words. Only
   * `launcher` exists; it is part of the seat's digest, so setting it needs a new approval.
   */
  modelFrom?: 'launcher';
  model: string;
  version: string;
  display: string;
  launch: string;
  /**
   * The declarative launcher this seat names, when the file writes one. Omitted when the
   * file omits it, so a file that names none keeps the digest it had. The launch reads it
   * only when asked to resolve a launcher; otherwise the launch line is the command.
   */
  launcher?: string;
  /** Opts a shipped launcher into this team's entity GitHub identity, independently of `account`. */
  gitIdentity?: 'entity';
  /** Use the CLI's permission default or explicitly select its bypass. Omitted keeps the launcher's policy. */
  permissionMode?: 'default' | 'bypass';
  /** Overrides what a shipped launcher's role default gives the seat: `read` holds it to reads
   *  and `team`, `write` lets it write whatever its role. Omitted: the role decides (reviewer,
   *  tester and assistant read; every other role writes). */
  access?: 'read' | 'write';
  /** Explicit single-segment worktree names under the entity `{worktrees}` directory granted
   *  to a non-operator seat with `access: write`. Never grants `{worktrees}` itself, the team
   *  root's `.git`, or `briefs`. */
  worktrees?: readonly string[];
  /** Set when the file names no cwd and placement supplies a private seat folder. Not a file word: the
   *  approved record keeps the `.` the file implies, so a record approved before the seat folder
   *  existed keeps its signature (team-record-c14n-v1 is frozen). */
  cwdDefaulted?: true;
  /** A file whose text is added to this seat's own rules at every launch, after the team's: a
   *  standing brief that is the seat's alone. Relative to the team's root, or absolute. */
  brief?: string;
  cwd: string;
  /**
   * Set when `cwd` is outside the project and matches no trust path. Not a file word and not
   * hashed: `up`, `add` and `check` refuse this seat unless the path is the worktree recorded
   * for it. Omitted otherwise, so every file that loaded before keeps the digest it had.
   */
  cwdOutside?: true;
  /**
   * The file's label: written, or `<model> <version>` in lowercase. Hashed with the seat.
   * A written one is the workspace title; `workspaceLabel` uses the name and role when it was omitted.
   */
  label: string;
  /**
   * Set when the file wrote `label:`. Not hashed: the stored `label` string is what an approval
   * seals, and this mark only tells a written label from the lowercase default.
   */
  labelWritten?: true;
  /**
   * The seat's effort word, when the file sets one. Absent otherwise, so a file that omits it
   * keeps the digest it had. A lab with a vocabulary warns when the word is outside it; the
   * warning does not fail the file. The launch line does not pass the word to the CLI. The
   * idle record stores it, and `team reload` compares it with the file.
   */
  effort?: string;
  mode: Mode;
  parked: boolean;
  stopped: boolean;
  /**
   * The entity's assistant: the seat the file marks with `assistant: true`. At most one seat
   * carries it, and admission reads it as a place in the chain — the entity's first assistant,
   * the one seat admitted to its coordinator — never a role's name. Absent means the seat is not
   * the assistant, so a file that marks none keeps every digest it had; marking one is a change
   * the owner approves, because the capability admits a send.
   */
  assistant?: true;
  /**
   * The pane is a person's: the file marks it with `human: true`. A send to it walks the drop
   * leg alone, whatever its order or the default says — every other leg and the watch's retry
   * and nudges are all skipped — so the message arrives in the drop file and nothing is typed.
   * Absent otherwise, so a file that marks none keeps every digest it had.
   */
  human?: true;
  /**
   * The seat's own word on whether it may control the computer (computer use, the user's
   * browser, desktop apps), when the file writes `desktop_control`. Absent otherwise, so a file
   * that writes none keeps the digest it had; the team's word, then on, stands under it.
   */
  desktopControl?: boolean;
  /**
   * The seat opts out of the team-inbox channel. Absent means on: every claude-code seat gets
   * the channel, and a file that writes no `channel` key keeps the digest it had. `off` is the
   * only stored word.
   */
  channelOff?: true;
  /**
   * The seat's own word on the watch's typed wake retry, when the file writes one: `on` lets
   * the watch type the same wake a send types once a message has gone unread past its window;
   * `off` keeps the seat on the drop-file leg alone. Absent, the seat's CLI profile decides
   * (on exactly where it declares `typed_wake`). A field of the built seat like every other,
   * so it is part of the seat's digest and omitted when the file omits the key — every file
   * that writes none keeps the digest it had.
   */
  watchWake?: boolean;
  /**
   * The seat's own word on cross-session socket frames, when the file writes one: `accept`
   * authorizes the socket leg, `hold` and `refuse` never let it dial. The launch must always
   * declare `crossSessionInbound: accept` itself — what the receiving CLI needs to take the
   * frame. With no `inbound` word, a seat TeamCLI launched (its generated settings file is on
   * the line) is authorized by that launch alone; a session launched some other way is not
   * dialed without `accept` here. A field of the built seat like every other, so it is part of
   * the seat's digest and omitted when the file omits the key — every file that writes none
   * keeps the digest it had.
   */
  inbound?: CrossSessionInbound;
  /**
   * The seat is public-only, when the file marks it with `public_only: true`: the team's rules are
   * never prepended to its briefs, a send reads the whole body against the machine's private
   * lists before the CLI's session call, and the session's target repository must be proven
   * public by one read of the forge's own record. A profile may declare every seat of its CLI
   * public-only on its own; a seat can only add the guard, never remove it — `public_only: false`
   * reads as absent. Omitted when the file marks none, so a file that marks no seat keeps its
   * digest.
   */
  publicOnly?: true;
  /**
   * The seat receives compact socket frames (`compact_delivery: true`): only the compact sender
   * header, the first content line of the message body, and `↩ team show <id> · team reply <id> ·
   * team ack <id>` are sent over the socket, while the full message remains on disk for `team show
   * <id>`. Omitted when unset or `false`, so a file that marks no seat keeps its digest.
   */
  compactDelivery?: true;
  /**
   * The seat's webhook delivery adapter, when the file writes one: the routine every accepted
   * signed message for the seat is POSTed to, with the drop file kept as the backup. Its two
   * paths are fields of the built seat like every other, so writing one is a change the owner
   * approves, and a file that writes none keeps the digest it had.
   */
  webhook?: SeatWebhook;
  /** The seat's reach grant, when the file writes one. Absent means not reachable — unchanged. */
  reach?: SeatReach;
  /**
   * The seat's own word on the delivery order, when the file writes one: the legs a send to this
   * seat may walk, in order, and the retired `mcp-inbox` alias, which is still read here and
   * dropped before any walk (`src/settings/inherit.ts`). Absent otherwise, so a file that writes
   * none keeps the digest it had. Only the word's shape is settled here; whether it drops or
   * reorders the order in force, or would add a leg, is settled when a send resolves the chain
   * (`src/settings/inherit.ts`).
   */
  deliveryOrder?: OrderWord[];
  /**
   * The seat's own word on how a sender reads in its own headlines, when the file writes one:
   * the presentation word a command run for this seat prints senders with. Absent otherwise, so
   * a file that writes none keeps the digest it had. Presentation only: every record keeps the
   * registry id.
   */
  senderName?: SenderNameMode;
  /**
   * The seat's own word on the store a send leaves for it, when the file writes one: `none`
   * stores nothing and the frame carries the signed bytes alone, `parallel` writes and wakes at
   * once, and `first` (the shape every file had before the key) stores before the first wake.
   * Absent otherwise, so a file that writes none keeps the digest it had.
   */
  messaging?: MessagingWords;
  /**
   * The seat's own word on the liveness defaults, when the file writes one: the idle-to-lead and
   * idle-to-owner windows its reports run by, and the blind window its state is read by. Absent
   * otherwise, so a file that writes none keeps the digest it had. Like every other field, a word
   * written here is part of the seat's digest — writing one is a change the owner approves.
   */
  liveness?: Partial<LivenessThresholds>;
  // The entry's `name` and `count` as written, and this seat's place in it (1 for the first).
  declared: string;
  count: number;
  instance: number;
  line: number;
};

export type TeamFile = {
  format: 1;
  project: string;
  /**
   * The project this team sits in, by the name the file wrote, or null when it names none — a
   * team with no project is its own. `project:` above is still the team's own name.
   */
  inProject: string | null;
  /** Additional projects served. Omitted in older hand-built values; validated files read []. */
  alsoIn?: string[];
  /**
   * Whether this team leads the project it sits in — the team-side `leads: true`. One team per
   * project sets it (`team check` refuses two), and the file must name the project it leads.
   */
  projectLead: boolean;
  /** The team's event bus: whether `team up` starts `team bus` and `team down` stops it. Absent in
   *  a team built by hand, which reads as autostart on. */
  bus?: { autostart: boolean };
  /** The entity the team belongs to, or null. Sets the team's lobby to
   *  `~/.config/team/lobbies/<slug>` unless `lobby` names one outright. */
  entity: string | null;
  /** The folder the team's seats start and wait in, as written (a `~` prefix is the home), or
   *  null. Overrides `entity`. Null with a null `entity` means the machine-global lobby. */
  lobby: string | null;
  visibility: 'public' | 'private';
  session: string;
  /** The lead's seat, however the file spelled it: the `coordinator:` key or `leads: true`. */
  orchestrator: string;
  operator: string;
  /**
   * The file's own word on the delivery order, or null when it writes none: the order a send to
   * any of its seats walks when the seat and the levels above say nothing, with the retired
   * `mcp-inbox` alias still read in the word and dropped before any walk. Non-owner and
   * additive — it changes no approval fingerprint, so a file written before it keeps its digests.
   */
  deliveryOrder: OrderWord[] | null;
  /**
   * The file's own word on how a sender reads in TeamCLI's headlines, or null when it writes
   * none. Non-owner and additive — it changes no approval fingerprint, so a file written before
   * it keeps its digests. A seat's own word is on the seat; the project's is the registry
   * record's.
   */
  senderName: SenderNameMode | null;
  /**
   * The file's own word on whether its seats may control the computer, or null/absent when it
   * writes none: on is the default. A seat's own word wins over it. Non-owner and additive, as
   * `sender_name` is: a file written before it keeps its digests.
   */
  desktopControl?: boolean | null;
  /** Whether this team is a declared test world (`test_world: true`). Off when omitted. */
  testWorld?: boolean;
  /** Whether this team runs in lite mode (`lite: true`). Off when omitted. */
  lite?: boolean;
  /** Optional messaging carrier (`carrier: talkyai` or `carrier: legacy`). */
  carrier?: 'talkyai' | 'legacy';
  /** Whether per-CLI worktree confinement settings are written at launch (under lite). */
  confinement?: boolean;
  /** Optional declared briefs folder strictly inside the entity root, added to the
   *  lead's allowed write roots at launch. */
  briefs?: string;
  /**
   * The file's own word on the store a send leaves for its seats, when the file writes one:
   * `first`, `parallel` or `none`, read for a seat whose chain says nothing nearer. Non-owner and
   * additive — it changes no approval fingerprint, so a file written before it keeps its digests.
   */
  messaging: MessagingWords;
  /**
   * Owner-signed team-level policy declarations (Kernel amendment 02 §2.12), when present.
   */
  policies?: YamlValue;
  tools: Record<string, Record<string, string>>;
  identity: {
    signature: {
      commits: { template: string; position: Position; exempt: 'merge'[] };
      pullRequests: { template: string; position: Position };
    };
    humans: string[];
    since: string | null;
    // The two defaults first, then the file's own.
    forbidden: string[];
    forbiddenPublic: string[];
  };
  rules: string[];
  trust: string[];
  workspace: {
    mode: Mode;
    path: string | null;
    branch: string;
    base: string | null;
    setup: string[];
    remove: 'on-merge' | 'manual';
    protected: string[];
    limit: number;
  };
  // Durations in seconds.
  watch: {
    interval: number;
    /** The idle lead threshold: how long a quiet seat waits before its lead is told. */
    idleFirst: number;
    /** The idle owner threshold: how long after that the owner is told, once per idle period. */
    idleOwner: number;
    /** How long a seat no source has heard from may read unknown before it is blind. */
    blindAfter: number;
    /** How often to repeat an idle report; absent when repeats are off (the default). */
    idleRepeat?: number;
    teamIdle: number;
    nudgeWait: number;
    unsentAfter: number;
    /** How long a delivered message may go without the seat's signed read receipt before the
     *  watch retries it once; the report follows at twice this window. */
    unreadAfter: number;
    /** How long a lead's unread drop waits before the lead itself is woken. Three minutes
     *  when the file omits it. A tempo scales it with the other waits. */
    leadUnreadAfter: number;
    /** How long a proven "working" presence may stand, with unread mail waiting, before the
     *  seat reads as stuck and the lead is told; 15 minutes when the file omits it. */
    stuckAfter: number;
    /** How long this root's watch may stay in `starting` without a watch work seam before the
     *  daemon restarts it; existing 120-second default, not scaled. Progress semantics are the
     *  lead's 2026-11-11 05:55Z decision; independent heartbeats do not refresh this clock. */
    watchStartLimit?: number;
    /** How many heartbeats this root's chores child may miss before that same restart, even
     *  while its CPU is still advancing; 30 when the file omits it. Not scaled. */
    childLateLimit?: number;
    quotaMarks: number[];
    // The checks this file turns off, by name. The four that can't be turned off never appear.
    checks: string[];
    /** Text sent to each idle worker. Absent: the watch's report line. */
    nudge?: string;
    /** Directory containing one Markdown queue per seat, relative to the project or absolute. */
    queueDir?: string;
  };
  budgets: {
    staleAfter: number;
    checkEvery: number;
    marks: number[];
    accounts: Record<string, BudgetAccount>;
  };
  // Load per core, memory in percent free, disk and swap in bytes, the window in seconds.
  machine: {
    loadStart: number;
    loadMax: number;
    memoryStart: number;
    memoryMin: number;
    diskMin: number;
    /** Carried unchanged in the record shape and ignored: free swap decides nothing, but the
     *  field is part of the frozen canonical record and the approval fingerprint, so dropping
     *  it would move signed records. Deprecated in `team check`. */
    swapFreeMin: number;
    swapGrowthMax: number;
    swapGrowthWindow: number;
  };
  limits: { seats: number; temporary: number; vendors: Record<string, number>; churn_per_hour?: number };
  /** The packages `team release check` verifies; empty when the file declares none. */
  releases: ReleaseDecl[];
  /**
   * The one task source, or null when the file has no `tasks` section. An owner section:
   * changing it needs a new approval. `file` is the list the owner committed; `linear` is read
   * by the broker with the owner's Keychain credential — the `linear` block names the project
   * and the Keychain service, and `policy` names which fields cross the broker's boundary.
   */
  tasks:
    | { source: 'file'; path: string; pull?: 'self' | 'any'; fallback?: 'file' | 'id'; cadence?: number }
    | {
        source: 'linear';
        linear: { project: string; keychainService: string };
        pull?: 'self' | 'any';
        fallback?: 'file' | 'id';
        cadence?: number;
        policy?: TaskPolicy;
      }
    | null;
  /**
   * How the watch's five waits are scaled: `relaxed` doubles them, `urgent` halves them, and
   * `normal` leaves them as written. Omitted in the file reads as `normal`. An owner section.
   */
  tempo: 'relaxed' | 'normal' | 'urgent';
  /**
   * The one seat that may record a green-slice install beside the owner, or null when the file
   * names none — then only the owner records an install. An owner section: naming or changing
   * the seat needs a new approval, and an unapproved designation never admits an install.
   */
  installer: string | null;
  /**
   * The seats an external client grant may address, by client id, or null when the file names
   * none — then a client reaches only the orchestrator. An owner section: naming or widening a
   * client's seats needs a new approval.
   */
  clients: Record<string, { seats: string[] }> | null;
  /**
   * The orchestrator seat's grant, or null when the file has no `grant` section. An owner
   * section: changing it needs a new approval. `approve` in `scope` is an ordinary approval;
   * this section itself stays the owner's.
   */
  grant: Grant;
  /**
   * The panes outside the team's session that may run named operational commands, or null when
   * the file has no `delegates` section. An owner section: changing it needs a new approval.
   */
  delegates: Delegates;
  // After `count` is expanded.
  seats: Seat[];
};

export type ValidateResult =
  | { ok: true; team: TeamFile; warnings: Problem[]; deprecations: Deprecation[] }
  // `parse` marks a failure of the YAML parse itself, told apart from a file that parses and
  // then fails validation: only the parse can fail transiently on a file replaced under the
  // reader, so only the parse is worth one more read (see `loadTeamFile`).
  | { ok: false; errors: Problem[]; parse?: true };

export type LoadResult =
  | {
      ok: true;
      team: TeamFile;
      root: string;
      path: string;
      warnings: Problem[];
      deprecations?: Deprecation[];
      text: string;
      /** Where the configuration was read from. The registry record when it exists; the team
       *  file only when the registry holds no config record for this root. */
      source?: 'registry' | 'team-file';
      /** One sentence, when this read used `.agents/team.yaml` because the registry holds no
       *  config record. Absent when the registry record was read, or when the file was named. */
      notice?: string;
      /** A `.agents/team.yaml` left beside a team read from the registry, and whether it still
       *  says what the registry's record says. The file is not read as the team either way. */
      leftover?: { path: string; matches: boolean };
    }
  | {
      ok: false;
      errors: Problem[];
      /** The path the failed read was pointed at: the team file's conventional place for a file
       *  read, and the conventional place too for a registry read whose record was the
       *  definition (the record itself lives under the home; `source` says which one failed). */
      path?: string;
      /** Where the failed read was pointed. The registry record when the record was the
       *  definition being read, the team file when the file was. Absent when the read failed
       *  before either could be chosen. */
      source?: 'registry' | 'team-file';
    };
