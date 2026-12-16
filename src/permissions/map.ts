// The command-to-capability map: the decision record's table as code — one row per command,
// each saying what admits a caller before any caller is read, and the words a refusal repeats
// (decided-grants-minimum-2026-10-17, point (f); the Kernel's table, §9). The record's rows are
// the first block below; 0.5.2 adds a row for every remaining CLI word, read from the gate the
// word's own module applies, so the contract (`contract/cli.json`) can state who may run every
// word the adapter exposes. The map stays closed: a word with no row here is still refused by
// the resolver (src/permissions/resolve.ts) rather than judged, and the code invents no
// capability. A command whose verbs gate differently carries a `command:subcommand` row for
// each verb, and a subcommand node of the contract repeats that row. The vocabulary's own half
// — the eight grantable words — is imported from grants.ts, the one source both sides share: a
// grant carries only the names in that list, and the map's rows for them are those same names,
// as commands. The four administrative names a team grant never carries (`grant`, `create`,
// `agree`, `leads`, grants.ts's TEAM_GRANT_FORBIDDEN) are a different namespace: they are
// never capability words, and `create` — named in the record's init row "where it exists" — is
// today no command, so the map holds no row for it.
import { GRANT_CAPABILITIES } from './grants.ts';

/** The grantable capabilities, as the map's vocabulary: the eight words a grant may carry, and
 *  the only names a grant may use. */
export type Capability = (typeof GRANT_CAPABILITIES)[number];

/** Whether a word is one of the eight. */
export function isCapability(word: string): word is Capability {
  return (GRANT_CAPABILITIES as readonly string[]).includes(word);
}

/** What admits a caller to one command, before any caller is read, and the words a refusal
 *  repeats. The gate is what the record's table says under "authorised by (0.5.0)". The
 *  `admission` and `pane-authority` rows name the gate that owns their commands: this map
 *  admits no one to either, and the resolver refuses them with the owner named.
 *
 *  The rows added in 0.5.2 are named after the verdict function their command's module calls,
 *  never a rule copied by hand, so a row cannot admit a caller its module refuses:
 *  `any-caller` asks for no record at all; `seat-only` admits a seat of the team on its
 *  recorded pane and not the owner; `leads-only` admits a seat the file marks `leads` and not
 *  the owner; `team-change` is `mayChangeTeamVerdict` (the owner, the orchestrator's seat or
 *  the operator's seat, on its recorded pane); `team-pause` is `mayPauseTeamVerdict` (the
 *  owner or the orchestrator's seat, on its recorded pane — the operator is not admitted);
 *  `team-read` is `mayReadTeam` (a seat the state
 *  places on its recorded pane, or an approved delegate pane). A row may also carry
 *  `terminal`: the module refuses a run with no terminal through `detachedRefusal`, and the
 *  requirement stands on top of the kind (`watch` is any caller with a terminal or its own
 *  pane). */
export type GateTerminal = { who: string; where: string };

export type Gate = (
  | { kind: 'owner-only'; why: string }
  | { kind: 'owner-or-leads'; why: string }
  | { kind: 'owner-or-own-team'; why: string }
  | { kind: 'seat-record'; why: string }
  | { kind: 'capability'; why: string }
  | { kind: 'admission'; why: string }
  | { kind: 'pane-authority'; why: string }
  | { kind: 'any-caller'; why: string }
  | { kind: 'seat-only'; why: string }
  | { kind: 'leads-only'; why: string }
  | { kind: 'team-change'; why: string }
  | { kind: 'team-pause'; why: string }
  | { kind: 'team-read'; why: string }
) & {
  /** A run with no terminal is refused, by the same `detachedRefusal` the module calls. */
  terminal?: GateTerminal;
};

/** The nine read surfaces the record names; each admits any seat with a registry record. Two
 *  of them — `available`, `waits` — are Runtime words the table names and no command module
 *  exists for yet; their rows stand all the same, because the map is the table. */
const READ_SURFACES = ['messages', 'feed', 'status', 'list', 'check', 'usage', 'available', 'next', 'waits'] as const;

/** The whole map: the command's own word (the CLI's, src/commands/*) to what admits it. */
export const COMMAND_GATES: Readonly<Record<string, Gate>> = buildGates();

function buildGates(): Record<string, Gate> {
  const gates: Record<string, Gate> = {
    ack: {
      kind: 'owner-or-own-team',
      why: 'marking a message read is the record\'s addressee on its own pane, or the owner: the signed receipt is the same gate team messages writes, and it never reaches another seat\'s folder',
      terminal: { who: 'the owner or a seat of this team', where: 'a terminal outside herdr or its own pane' },
    },
    done: {
      kind: 'owner-or-own-team',
      why: 'a placed seat of this team records completion for itself, and a lead or the owner may pass --seat for any declared seat of this team',
      terminal: {
        who: 'the owner or a placed seat of this team',
        where: 'a terminal outside the pane host or its own pane',
      },
    },
    wait: {
      kind: 'owner-or-own-team',
      why: 'a seat of this team asks to be told once when CI ends on one pull request: one record in the machine folder and one detached watcher that reads the checks with the seat\'s own GitHub identity; it writes nothing else and types nothing',
    },
    'wait:ci': {
      kind: 'owner-or-own-team',
      why: 'a seat of this team records one CI wait and starts its watcher; the owner and any other caller are refused by the command itself',
    },
    'wait:ci-lane': {
      kind: 'team-read',
      why: 'checks the configured hosted lane for an exact pull request head and reads the nightly stop; it does not merge or write to GitHub',
    },
    git: {
      kind: 'owner-or-own-team',
      why: 'git push, fetch and pull with the entity\'s GitHub identity: the token is read for that one command and handed to that process only; force pushes, pushes to main or master, deletes and mirrors are refused before anything runs',
    },
    gh: {
      kind: 'owner-or-own-team',
      why: 'the gh CLI with the entity\'s GitHub identity, the token held by that one process; merges, releases, repository deletes and renames, API writes, and credential, secret, key, variable and settings commands are refused before anything runs',
    },
    init: {
      kind: 'owner-only',
      why: 'writing a team where none exists is the owner\'s act in 0.5.0: no create-bounds exist yet, so no agent holds `create`; since 0.5.7 an owner-signed general grant covering `init` (or every op, `*`) admits it (`team init --general <grant> --key <client.key>`), and a grant that lists entities is not supported in this release',
    },
    start: {
      kind: 'owner-only',
      why: 'an empty account is not admitted; once a durable record exists, only the owner runs the pass from a terminal outside a team session; a general grant never admits it, and the lead send stays on the ordinary map',
    },
    up: {
      kind: 'owner-or-leads',
      why: '`start`: it runs the hash-pinned start command, and an operation is reached only through `leads` held in a role, never through a grant',
    },
    down: {
      kind: 'owner-or-leads',
      why: '`stop`: the owner or `leads` for its own team, and the owner may always stop',
    },
    approvals: {
      kind: 'any-caller',
      why: 'listing approval rules reads the owner\'s folder and changes nothing; revoking one is the owner\'s, or an owner-seat answer for that revoke',
    },
    envelope: {
      kind: 'admission',
      why: 'any caller may inspect entity envelopes with --dry-run or record an owner approval card with --request; --approval requires the signed, single-use owner answer and unchanged targets. The command\'s owner-action gate decides, and this map admits no one to it',
    },
    'envelope:sign': {
      kind: 'admission',
      why: 'any caller may inspect entity envelopes with --dry-run or record an owner approval card with --request; --approval requires the signed, single-use owner answer and unchanged targets. The command\'s owner-action gate decides, and this map admits no one to it',
    },
    archive: {
      kind: 'owner-or-leads',
      why: '`stop` first, as `down`, then a move of the team\'s own state; `--out` stays the owner\'s',
    },
    restart: {
      kind: 'owner-or-leads',
      why: 'the `start` row for a seat: as `start`',
    },
    checkpoint: {
      kind: 'owner-or-leads',
      why: 'recording a standing checkpoint ask for a seat: the owner or `leads`, as `restart`',
    },
    reload: {
      kind: 'owner-or-leads',
      why: 'the `start` row for a running seat, as `restart`: closing and relaunching one seat is the same act',
    },
    launchers: {
      kind: 'owner-or-leads',
      why: 'rewriting a team\'s launch lines off repo and temp scripts is the owner, or a lead of that team',
      terminal: { who: 'the owner or a lead of this team', where: 'a terminal outside herdr or its own pane' },
    },
    'launchers:migrate': {
      kind: 'owner-or-leads',
      why: 'rewriting a team\'s launch lines off repo and temp scripts is the owner, or a lead of that team',
      terminal: { who: 'the owner or a lead of this team', where: 'a terminal outside herdr or its own pane' },
    },
    order: {
      kind: 'owner-or-leads',
      why: 'the `restart` row per out-of-order seat: reordering the sidebar closes and relaunches seats, one `restart` each',
    },
    add: {
      kind: 'owner-only',
      why: 'adding a seat is the owner\'s in 0.5.0, where no `agree` or `grant` holders stand',
    },
    remove: {
      kind: 'owner-or-leads',
      why: 'removing a seat: the owner or `leads`; a seat holding `grant`, `agree` or `leads` stands only by the owner',
    },
    rename: {
      kind: 'owner-or-leads',
      why: 'renaming a seat: the owner or `leads` for its own team',
    },
    register: {
      kind: 'owner-or-own-team',
      why: 'a registry record is a report and confers no right: the owner, or the seat\'s own team',
    },
    grant: {
      kind: 'owner-only',
      why: 'granting is the approval, and the owner grants alone in 0.5.0',
    },
    revoke: {
      kind: 'owner-only',
      why: 'removing a standing grant is the owner\'s edit, and the revocation channel of 0.5.0 is the owner at a terminal',
    },
    delegate: {
      kind: 'owner-only',
      why: 'a standing grant with a command list, written against this map: the owner\'s',
    },
    send: {
      kind: 'admission',
      why: 'admission is chain position and the pair\'s setting, never a role\'s name: it is decided by the send admission, and this map admits no one to it',
    },
    answer: {
      kind: 'pane-authority',
      why: 'a key into another agent\'s pane belongs to the pane\'s lead, a seat above it, or the owner\'s word for that case; trust, login and security prompts to the owner\'s alone — pane authority is its own gate, and this map admits no one to it',
    },
    // The table's rows above are the decision record's. The rows below name the commands the
    // table does not, each read from the gate its own module applies: the adapter that generates
    // tools from the contract asks who may run every word, and a row that copied its guard by
    // hand would drift from the module. `any-caller` admits any caller, owner or not, record or
    // not; `seat-only` admits a declared seat of the team on its recorded pane and not the
    // owner; `leads-only` admits a seat the file marks `leads` and not the owner;
    // `team-change` is the row whose module calls `mayChangeTeamVerdict`, and `team-read` the
    // row whose module calls `mayReadTeam` — the same functions decide, never a copy of their
    // rule. A row whose module refuses a run with no terminal carries `terminal` as well, so
    // the requirement is stated instead of hidden behind a kind that reads wider. A command
    // whose verbs differ says so in its `why`, and the module, never this map, decides the
    // verb's own refusal.
    'ask-show': {
      kind: 'any-caller',
      why: 'it verifies signed ask and marker files under a key the caller already holds: no team file, no seat and no terminal is read',
    },
    analyse: {
      kind: 'any-caller',
      why: 'the command runs its own analyser gate before any project file or git history is read: only the owner or a seat named in the owner\'s analyser setting for the target scope is admitted, and a public-only analyser is refused on a non-public project',
    },
    broker: {
      kind: 'owner-only',
      why: 'the broker reads the tracker credential from the owner\'s keychain, one per clone, from a terminal outside herdr',
    },
    brief: {
      kind: 'team-read',
      why: 'the rollout plan reads the team\'s seats and their delivery claims: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; --file and --session are the owner\'s alone, and --apply delivers the general seat brief to the team\'s live seats. The prune verb is seat-only, and its own row says so',
    },
    'brief:rollout': {
      kind: 'team-read',
      why: 'the plan is read by the owner, a seat the read gate places on its recorded pane, or an approved delegate pane, and --apply writes only the seat\'s claim and its signed drop',
    },
    'brief:prune': {
      kind: 'seat-only',
      why: 'a retry marker is one seat\'s mailbox: the seat the team declares, on the pane the state records for it, and never the owner; the dry run changes nothing, and --apply removes only that seat\'s launch-brief retry markers',
    },
    bus: {
      kind: 'owner-or-leads',
      why: 'the bus reconciles the project\'s event log, one per clone: the owner from a terminal outside herdr, or a seat that holds `leads` from its own pane',
      terminal: { who: 'the owner or a `leads` seat', where: 'a terminal outside herdr or its own pane' },
    },
    daemon: {
      kind: 'owner-only',
      why: 'the one machine daemon is the owner\'s: install, restart, uninstall and run are gated to the owner, or to a verified general grant for install and restart, or to the owner\'s signed answer to that exact install or uninstall, and the system service manager\'s no-terminal start is the owner\'s own login session',
    },
    'daemon:status': {
      kind: 'any-caller',
      why: 'the status reading is one health probe over the machine socket and reads no team file and no secret',
    },
    'daemon:run': {
      kind: 'owner-only',
      why: 'starting the one machine daemon is the owner\'s, or the system service manager starting it in the owner\'s login session; a seat or a pane never starts it',
    },
    'daemon:install': {
      kind: 'owner-only',
      why: 'registering the user service unit is the owner\'s act; a verified general grant whose ops name `daemon`, the owner\'s dev-mode admission for a placed lead, or the owner\'s signed answer to that exact install (`--request`, `--approval`) are the other ways',
    },
    'daemon:restart': {
      kind: 'owner-only',
      why: 'restarting the daemon the installed unit runs is the owner\'s act; a verified general grant whose ops name `daemon`, or the owner\'s dev-mode admission for a placed lead, is the other way; the restart writes nothing',
    },
    'daemon:refresh': {
      kind: 'any-caller',
      why: 'only the placed entity main orchestrator runs it, forwarding `team remote-main daemon-refresh` over ssh to a machine listed in the entity\'s alarm-sources policy',
    },
    'daemon:fault-watch': {
      kind: 'owner-only',
      why: 'the diagnostic asks the running daemon to end one hosted run under the install/uninstall admission: the owner, or the owner\'s dev-mode admission for a placed lead; it starts, stops and kills no process',
    },
    'daemon:restore': {
      kind: 'owner-only',
      why: 'running a reboot-restore pass is the owner\'s act under the daemon gate (the owner, or the owner\'s dev-mode admission for a placed lead); --dry-run inspects the plan and changes nothing for any caller',
    },
    'daemon:uninstall': {
      kind: 'owner-only',
      why: 'removing the user service unit is the owner\'s act; the owner\'s dev-mode admission for a placed lead, or the owner\'s signed answer to that exact removal (`--request`, `--approval`), are the other ways',
    },
    'daemon:chores': {
      kind: 'owner-only',
      why: 'the hidden child start is the daemon\'s own act: the daemon starts its chores children through their own program entry, and this verb is the same start with the whole command table loaded, so it runs only from the daemon\'s one-use token — never from a seat or a pane, and the owner\'s terminal is the one interactive caller the row admits while the token still decides inside',
    },
    client: {
      kind: 'any-caller',
      why: 'its one verb writes a fresh app key pair and reads no team file, seat or terminal: the key is the caller\'s own, and only the owner\'s signed grant makes it authoritative',
    },
    'client:bridge': {
      kind: 'any-caller',
      why: 'it reads only the inbox of the client whose owner-signed grant and key it is handed, refuses inside a team pane, and writes to the sink that client configured: the grant, not the caller, is the authority',
    },
    'client:general-grant': {
      kind: 'any-caller',
      why: 'the owner issues only through the owner seat (a verified Touch ID signature), and a holder issues only from a verified general grant, never to itself and never wider: the signatures, not the caller, are the authority',
    },
    'client:keygen': {
      kind: 'any-caller',
      why: 'it writes a fresh app key pair into a directory the caller names, and reads no team file, seat or terminal: the key is the caller\'s own, and only the owner\'s signed grant makes it authoritative',
    },
    commits: {
      kind: 'any-caller',
      why: 'it reads the commit range and the ledger only, from any folder, and asks for no session and no terminal',
    },
    'conformance-adapter': {
      kind: 'any-caller',
      why: 'the hidden port answers classify and yaml requests on stdin: it reads no team file and asks for no caller',
    },
    config: {
      kind: 'any-caller',
      why: 'with no subcommand it only prints its usage; each subcommand carries its own gate: keys and get read and change nothing, set, unset and edit are the owner\'s',
    },
    'config:keys': {
      kind: 'any-caller',
      why: 'the listing reads the settings registry only: no team, seat or terminal is read',
    },
    'config:get': {
      kind: 'any-caller',
      why: 'it prints one value of the team\'s record and changes nothing, as reading the team file did',
    },
    names: {
      kind: 'any-caller',
      why: 'with no subcommand it only prints its usage; fill carries its own gate',
    },
    'names:fill': {
      kind: 'owner-only',
      why: 'filling names writes the team\'s record through `team config edit`, which is the owner\'s (a charter or dev mode admits it as it admits that edit); a dry run reads and changes nothing',
    },
    'development-mode': {
      kind: 'any-caller',
      why: 'it reads the machine development mode and, with `--show` or `--dry-run`, prints the owner-authorization fingerprint for the switch; it changes nothing and asks for no team file, seat or terminal',
    },
    'development-mode:set': {
      kind: 'owner-only',
      why: 'the owner alone switches the machine development mode, from a terminal outside herdr, or with the existing out-of-band owner-authorization token for exactly this machine, mode and prior generation; the switch is signed with the owner key and logged',
    },
    'owner-seat': {
      kind: 'any-caller',
      why: 'it reads the owner seat and the security profile; it changes nothing',
    },
    'owner-seat:status': {
      kind: 'any-caller',
      why: 'it reads the owner seat and the security profile; it changes nothing',
    },
    'owner-seat:setup': {
      kind: 'any-caller',
      why: 'an agent may start it, but nothing is registered until the owner confirms with Touch ID on the Secure Enclave key it creates; the owner-device signature is the authority',
    },
    'owner-seat:profile': {
      kind: 'any-caller',
      why: 'an agent may propose a security profile; it counts only once signed by an owner-seat signer (Touch ID or passkey), with an expiry, and is audited',
    },
    'owner-seat:serve': {
      kind: 'any-caller',
      why: 'it serves the owner page on 127.0.0.1 behind a per-run token; every act on it needs an owner-device passkey or Touch ID signature',
    },
    'owner-seat:export': {
      kind: 'any-caller',
      why: 'an agent may start it, but the export is written only once the owner signs it on the owner\'s device; it carries the seat\'s public keys and no private key',
    },
    'owner-seat:install': {
      kind: 'any-caller',
      why: 'with --dry-run it prints the steps and changes nothing; a real run changes the machine only as the system\'s administrator, which on a shared Linux machine is the owner\'s own account alone, and asks for no team file, seat or terminal',
    },
    'owner-seat:install-placed-grants': {
      kind: 'any-caller',
      why: 'the dry run prints the system paths; only the administrator can install the verified public pin used by local placed-seat grants',
    },
    'owner-seat:revoke-grant': {
      kind: 'any-caller',
      why: 'it ends a placed-seat or general grant only as the system\'s administrator',
    },
    'owner-seat:pin': {
      kind: 'owner-only',
      why: 'the first pin is the owner\'s, from a terminal outside the terminal host on a machine with no pin yet (trust on first use); a changed seat is pinned only from a newer export signed by a signer already pinned there',
    },
    setup: {
      kind: 'any-caller',
      why: 'an agent may start it, but nothing is written until the owner signs the charter; the owner-device signature is the authority',
    },
    doctor: {
      kind: 'any-caller',
      why: 'the report changes nothing; the owner alone gets the budget checks, and every other caller gets the same report without them',
    },
    drops: {
      kind: 'seat-only',
      why: 'a drop folder is one seat\'s mailbox: the seat the team declares, on the pane the state records for it, and never the owner; --read is the launch line\'s own invocation and asks for no caller',
    },
    'drops:archive': {
      kind: 'team-change',
      why: 'the owner, the orchestrator or the operator archives every seat folder; a seat on its own pane archives only its own',
    },
    help: {
      kind: 'any-caller',
      why: 'the help text reads no team file and asks for no caller',
    },
    queues: {
      kind: 'owner-only',
      why: 'every verb but status changes what every seat of the root does: the owner, or the owner\'s dev-mode admission for a placed lead, as the daemon\'s rows; status states its own row',
    },
    'queues:status': {
      kind: 'any-caller',
      why: 'the report reads the root\'s floor state, the reader switch and each seat queue\'s check; it drains, signs and moves nothing and asks for no caller',
    },
    'queues:activate': {
      kind: 'owner-only',
      why: 'turning on at-least-once delivery changes every seat of the root: the owner, or the owner\'s dev-mode admission for a placed lead',
    },
    'queues:prove': {
      kind: 'owner-only',
      why: 'a channel proof probe is placed in another seat\'s delivery: the owner, or the owner\'s dev-mode admission for a placed lead, as activate',
    },
    'queues:deactivate': {
      kind: 'owner-only',
      why: 'the rollback to dark changes every seat of the root: the owner, or the owner\'s dev-mode admission for a placed lead, as activate',
    },
    'queues:reader': {
      kind: 'owner-only',
      why: 'the reader switch moves every seat\'s reader at once: the owner, or the owner\'s dev-mode admission for a placed lead, as activate',
    },
    hold: {
      kind: 'team-change',
      why: 'a hold is the team\'s: the owner, the orchestrator\'s seat or the operator\'s seat, on its recorded pane, places and releases it',
    },
    issues: {
      kind: 'any-caller',
      why: 'it lists the task file the owner committed, from the checkout, and asks for no session and no terminal',
    },
    lock: {
      kind: 'any-caller',
      why: 'any caller may take a free machine lock from a folder whose team file loads; a lock another caller holds is refused, and unlock releases only the caller\'s own',
    },
    mcp: {
      kind: 'any-caller',
      why: 'status and doctor write nothing and ask for no caller; setup and serve state their own gates in their subcommand rows',
    },
    pause: {
      kind: 'team-pause',
      why: 'a pause stops every seat\'s intake of new work, the orchestrator\'s own lever on the team: the owner or the orchestrator\'s seat, on its recorded pane; the operator is not admitted, and its own stop is `team hold`',
      terminal: { who: 'the owner or the orchestrator', where: 'a terminal outside herdr or its own seat' },
    },
    ping: {
      kind: 'admission',
      why: 'each message is an ordinary team send from the caller\'s own folder, decided by the send admission; the acknowledgement is the seat\'s own read receipt, so this map admits no one to it',
    },
    peek: {
      kind: 'team-read',
      why: 'the last lines of one seat\'s screen are read by the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; the screen is read and never typed into, the owner\'s own pane and a name the file does not declare are refused, and every attempt after the file loads is logged',
    },
    plan: {
      kind: 'seat-only',
      why: 'a declared seat of this team plans, on the pane the state records for it; the owner and a run with no terminal are not admitted',
    },
    policy: {
      kind: 'team-read',
      why: 'the view is read by the owner, a seat the state places on its recorded pane, or an approved delegate pane; set and unset are the owner\'s alone, from a terminal outside herdr',
    },
    pr: {
      kind: 'any-caller',
      why: 'it reads a pull request body and the checks only, from any folder, and asks for no session and no terminal',
    },
    'presence-hook': {
      kind: 'any-caller',
      why: 'the hidden hook stages one presence record under the project folder its own launch wrote into its argv: it reads no team file, no seat and no terminal, and its words are the launch\'s own',
    },
    queue: {
      kind: 'any-caller',
      why: 'list reads the local task queue from the checkout and asks no caller; add is the owner\'s or a seat of this team\'s, on the pane the state records for it',
    },
    'queue:add': {
      kind: 'owner-or-own-team',
      why: 'adding to the local queue is the owner\'s or a declared seat\'s; the module refuses a seat the state cannot place on its recorded pane',
    },
    'queue:install': {
      kind: 'owner-or-own-team',
      why: 'an install is the owner\'s, or the one seat the file designates with an approved `installer:` on its recorded pane; the module refuses every other seat',
    },
    'queue:list': {
      kind: 'any-caller',
      why: 'the listing reads the checkout and the queue only, and asks for no session and no terminal',
    },
    'queue:ready': {
      kind: 'seat-only',
      why: 'a green slice ready is a declared seat\'s own record of the task its live lease holds, on the pane the state records for it; the owner is not admitted',
    },
    proc: {
      kind: 'owner-or-own-team',
      why: 'add and done are the owner\'s or a declared seat\'s, from a terminal; list reads what status does, so an approved delegate pane may list too',
      terminal: { who: 'the owner or a seat of this team', where: 'a terminal outside herdr or its own pane' },
    },
    projects: {
      kind: 'any-caller',
      why: 'it reads the project registry and changes nothing, from any folder',
    },
    raise: {
      kind: 'leads-only',
      why: 'the line is the lead\'s: the orchestrator\'s seat or a seat the team marks `leads`, on its recorded pane, and the owner is not admitted',
    },
    release: {
      kind: 'any-caller',
      why: 'it reads the release facts and asks for no session, terminal or login; the Linear check alone needs the owner\'s keychain',
    },
    reply: {
      kind: 'admission',
      why: 'a reply is judged by the send admission exactly as a send is, with the reply rule; the caller must be the record\'s addressee',
    },
    resume: {
      kind: 'team-pause',
      why: 'a resume reopens the intake a pause closed, by the same gate: the owner or the orchestrator\'s seat, on its recorded pane; the operator is not admitted',
      terminal: { who: 'the owner or the orchestrator', where: 'a terminal outside herdr or its own seat' },
    },
    route: {
      kind: 'admission',
      why: 'a route is judged by the send admission: the owner and admitted seats are answered, and a run with no terminal is refused',
    },
    seat: {
      kind: 'team-read',
      why: 'one seat as an object — its settings, its status row and its newest session: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; `--file` and `--session` are the owner\'s alone, and the lifecycle verbs gate as the commands they run (their rows below)',
    },
    seats: {
      kind: 'team-read',
      why: 'the owner, a seat the state places on its recorded pane, or an approved delegate pane reads the seats; --session and --file are the owner\'s alone',
    },
    signature: {
      kind: 'team-read',
      why: 'the owner, a placed seat of this team or an admitted delegate reads the current seat signatures; changes nothing',
    },
    sessions: {
      kind: 'any-caller',
      why: 'it lists the machine-wide session registry the state records and changes nothing: no team file, no seat and no terminal is read',
    },
    settings: {
      kind: 'team-read',
      why: 'one seat\'s settings and where each value comes from: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; `--file` is the owner\'s alone, and set and unset are the owner\'s outright (their rows below)',
    },
    show: {
      kind: 'owner-or-own-team',
      why: 'showing a message record is the record\'s addressee on its own pane, or the owner: it reads only the caller\'s own mailbox and writes the same signed read receipt team messages and team ack write',
      terminal: { who: 'the owner or a seat of this team', where: 'a terminal outside herdr or its own pane' },
    },
    swap: {
      kind: 'team-read',
      why: 'the view and `--rule` read is the team\'s: the owner, a seat the read gate places on its recorded pane, or an approved delegate pane; `queue`, `now` and `cancel` have their own rows, and `--run` changes the team through the same verdict they call',
    },
    import: {
      kind: 'owner-only',
      why: 'the team\'s configuration is the owner\'s: making a file its registry record is the owner\'s act, from a terminal outside herdr',
    },
    'config:set': {
      kind: 'owner-only',
      why: 'the team\'s record, and an entity\'s record in the owner\'s entities file, are the owner\'s: editing either is the owner\'s act, as editing the team file was, from a terminal outside herdr, or the owner\'s signed answer to that exact edit (`--request`, `--approval`)',
    },
    'config:unset': {
      kind: 'owner-only',
      why: 'the team\'s record, and an entity\'s record in the owner\'s entities file, are the owner\'s: editing either is the owner\'s act, as editing the team file was, from a terminal outside herdr, or the owner\'s signed answer to that exact edit (`--request`, `--approval`)',
    },
    'config:export': {
      kind: 'owner-or-leads',
      why: 'the owner or a placed lead copies the authoritative record to its own checkout without editing the registry',
    },
    'config:edit': {
      kind: 'owner-only',
      why: 'the team\'s record is the owner\'s: editing it is the owner\'s act, as editing the team file was, from a terminal outside herdr',
    },
    migrate: {
      kind: 'owner-only',
      why: 'moving the team into the registry is the owner\'s act, from a terminal outside herdr, or an owner-seat approval of that exact record; --dry-run only reads, and anyone in the project may run it',
    },
    tempo: {
      kind: 'owner-only',
      why: 'the tempo word is the owner\'s, from a terminal outside herdr',
    },
    trace: {
      kind: 'seat-record',
      why: 'a trace reads the team\'s own verified event log and changes nothing: any seat with a registry record reads one message\'s steps, as it reads the Runtime\'s read surfaces',
    },
    unlock: {
      kind: 'any-caller',
      why: 'a lock is anyone\'s to take, and its release is the holder\'s alone: the caller the holder file names releases it, and anyone else is shown the holder',
    },
    watch: {
      kind: 'any-caller',
      why: 'anyone in a terminal or its own pane starts the watch; a run with no terminal is refused before it starts',
      terminal: { who: 'the owner or a placed seat', where: 'a terminal outside herdr or its own pane' },
    },
    worktree: {
      kind: 'team-change',
      why: 'the owner, the orchestrator\'s seat or the operator\'s seat manages worktrees; --session and --file are the owner\'s',
    },
    // Subcommand rows, keyed `command:subcommand`: a verb whose gate differs from its command's
    // states its own row, and every subcommand node of the contract repeats one — never the
    // command's row standing in for a verb the module gates differently. Where the verb and the
    // command share a gate, the row repeats the command's own sentence.
    'commits:check': {
      kind: 'any-caller',
      why: 'the check reads the commit range and the ledger only, from any folder, and asks for no session and no terminal',
    },
    'mcp:doctor': {
      kind: 'any-caller',
      why: 'the report writes nothing and asks for no caller',
    },
    'mcp:serve': {
      kind: 'seat-only',
      why: 'the launch line starts it for its own seat: the process it starts must place as the seat --seat names, on the pane the state records for it in the team\'s own session, and never the owner; the seat\'s current claim, when there is one, must be the --epoch the server carries',
    },
    'mcp:setup': {
      kind: 'owner-only',
      why: 'the owner or the named seat itself may request setup; the existing config editor must admit its launch change, and register must admit its calling pane before the scoped project pair is published',
    },
    'mcp:status': {
      kind: 'any-caller',
      why: 'the report writes nothing and asks for no caller',
    },
    'approvals:list': {
      kind: 'any-caller',
      why: 'the list reads team-create and owner-action always rules and writes nothing',
    },
    'approvals:details': {
      kind: 'any-caller',
      why: 'the details read one recorded request and its audit entries and write nothing; they print what the card deliberately leaves out',
    },
    'approvals:withdraw': {
      kind: 'seat-only',
      why: 'the command proves the caller is the recorded request\'s own team lead on its recorded pane, and only withdraws that lead\'s unanswered card',
    },
    'approvals:revoke': {
      kind: 'owner-only',
      why: 'removing an always rule is the owner\'s, from a terminal outside herdr or by an owner-seat answer for that revoke',
      terminal: { who: 'the owner', where: 'a terminal outside herdr' },
    },
    alarms: {
      kind: 'any-caller',
      why: 'the verbs move alarms between machines for the entity\'s orchestrator: export and ack refuse a seat, so no seat reads or silences its own team\'s alarms; pull writes only alarms whose signature verifies against the pinned machine key',
    },
    'alarms:export': {
      kind: 'any-caller',
      why: 'it prints the alarms this machine keeps for an entity orchestrator on another machine and changes nothing but the read time; the command refuses a seat',
    },
    'alarms:ack': {
      kind: 'any-caller',
      why: 'it marks alarms another machine took; the command refuses a seat, so a seat cannot silence its own team\'s alarms',
    },
    'alarms:follow': {
      kind: 'any-caller',
      why: 'the same seat-refused export and acknowledgement path over one stream; main-outbox reads and acknowledgements retain their existing remote-main admission',
    },
    'alarms:pull': {
      kind: 'any-caller',
      why: 'it reads another machine\'s alarm outbox over this user\'s own ssh access and writes only alarms whose signature verifies against the pinned machine key, as runtime records in the project grand orchestrator\'s or entity orchestrator\'s mailbox',
    },
    'alarms:list': {
      kind: 'any-caller',
      why: 'read-only listing of pulled alarms recorded on this machine',
    },
    'remote-main': {
      kind: 'any-caller',
      why: 'the entity\'s main orchestrator of another machine: allow writes its record only on the owner\'s signed answer, revoke refuses a seat, and send, reply, export and ack admit only a call that arrived over ssh, named in a record that verifies against this machine\'s owner key',
    },
    'remote-main:allow': {
      kind: 'any-caller',
      why: 'an agent may ask, but the record is written only with --approval on the owner\'s signed answer to exactly that entity, seat and machine; a plain run writes nothing',
    },
    'remote-main:show': {
      kind: 'any-caller',
      why: 'it reads the record and says whether it verifies; it writes nothing',
    },
    'remote-main:revoke': {
      kind: 'any-caller',
      why: 'it moves the record aside so it admits nothing; the command refuses a seat',
    },
    'remote-main:send': {
      kind: 'any-caller',
      why: 'admitted only for a call over ssh, with no terminal host or agent of this machine between, that names the verified record\'s entity, seat and machine; the send is the ordinary one, to a declared seat of that entity\'s teams',
    },
    'remote-main:reply': {
      kind: 'any-caller',
      why: 'admitted as send is; it answers a seat that wrote to the main orchestrator outbox',
    },
    'remote-main:export': {
      kind: 'any-caller',
      why: 'admitted as send is; it prints the main orchestrator outbox of the entity, signed by this machine\'s key',
    },
    'remote-main:ack': {
      kind: 'any-caller',
      why: 'admitted as send is; it marks outbox messages the other machine wrote into the orchestrator\'s mailbox',
    },
    'remote-main:daemon-refresh': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); refreshes the machine daemon unit keeping its current opt-ins',
    },
    'remote-main:project-join': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); puts a team of its entity on this machine into a project of that entity',
    },
    'remote-main:policy-set': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only; sets only cycle for a bound team of that entity (no --for origin or owner flags)',
    },
    'remote-main:seat-restart': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); restarts a seat of a team of its entity on this machine',
    },
    'remote-main:seat-swap': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); swaps a seat of a team of its entity onto a shipped launcher or recipe',
    },
    'remote-main:seat-config-set': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only; edits allowlisted seat launch and display settings in a checked target of the admitted entity (no --for origin or owner flags)',
    },
    'remote-main:team-status': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only; reads status of a bound team of the admitted entity without writing or waking (no --for origin or owner flags)',
    },
    'remote-main:channel-setup': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin); writes the project channel pair (.mcp.json and .claude/settings.local.json) for a Claude channel seat',
    },
    'remote-main:team-init': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); creates a new team of the entity on this machine',
    },
    'remote-main:team-add': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); adds a seat to a team of the entity on this machine',
    },
    'remote-main:team-up': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main or project grand orchestrator (--for within project, no owner flags); starts a team of the entity on this machine',
    },
    'remote-main:team-down': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main or project grand orchestrator (--for within project, no owner flags); stops a team of the entity on this machine',
    },
    'remote-main:team-pause': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); pauses a team or seat of the entity on this machine',
    },
    'remote-main:team-resume': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); resumes a team or seat of the entity on this machine',
    },
    'remote-main:seat-remove': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no --abandon or --keep, orchestrator and operator seats refused); removes an ordinary seat of a team of the entity on this machine',
    },
    'remote-main:entity-config-set': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); sets the entity worktrees or root folder on this machine',
    },
    'remote-main:legacy-trust': {
      kind: 'any-caller',
      why: 'admitted by sshd ancestry and the owner-signed remote-main record for the entity main only (no --for origin, no owner flags); read-only list of the entity\'s teams whose trust is still legacy',
    },
    'projects:join': {
      kind: 'any-caller',
      why: 'only the placed entity main orchestrator runs it, forwarding `team remote-main project-join` over ssh to a machine listed in the entity\'s alarm-sources policy',
    },
    'remote-main:signer': {
      kind: 'any-caller',
      why: 'only an isolated service account with the protected host route, key and socket directory can run the signer',
    },
    'remote-main:signer-key': {
      kind: 'any-caller',
      why: 'only the isolated service account can create a key in its private directory, and the command prints only the public key fingerprint',
    },
    'approvals:export': {
      kind: 'any-caller',
      why: 'it writes a waiting request of a machine whose owner seat is pinned to a file; the request grants nothing until the owner signs an answer on the machine that holds the signers',
    },
    'approvals:sign': {
      kind: 'any-caller',
      why: 'an agent may start it, but the answer is written only once the owner signs it (on the owner\'s device, or with a passkey); the request it answers runs only on the machine it names',
    },
    'approvals:answer': {
      kind: 'any-caller',
      why: 'it records an answer carried from another machine, and only one that verifies against this machine\'s pinned owner seat and is bound to a request of this machine; the command still runs with --approval and is checked again there',
    },
    forget: {
      kind: 'owner-only',
      why: 'the owner removes team registry records from a terminal outside herdr or by an owner-seat answer; development mode also admits a placed lead for its team and the placed main orchestrator for a team under it or an inactive team of the same entity after a successful inactivity check',
      terminal: { who: 'the owner', where: 'a terminal outside herdr' },
    },
    agents: {
      kind: 'any-caller',
      why: 'the listing reads the machine agent registry and the team registry and changes nothing, so any caller reads it; --apply retires a record no roster names, and that write is the owner\'s, from a terminal outside herdr',
    },
    'agents:prune': {
      kind: 'any-caller',
      why: 'the only verb: the listing changes nothing and is any caller\'s, and --apply retires the records it lists and is the owner\'s, from a terminal outside herdr',
    },
    fallback: {
      kind: 'any-caller',
      why: 'the listing reads the project\'s fallback store and the signed retention word and changes nothing, so any caller reads it; --apply retires finished episodes and reclaims stale lock folders, and that write is the owner\'s, from a terminal outside herdr',
    },
    'fallback:prune': {
      kind: 'any-caller',
      why: 'the only verb: the listing changes nothing and is any caller\'s, and --apply retires the listed episodes and is the owner\'s, from a terminal outside herdr',
    },
    batch: {
      kind: 'any-caller',
      why: 'it records several owner-seat actions as one request, or runs a batch the owner seat already signed; it does not grant, change owner-signers, or change approval-mode',
    },
    'policy:keys': {
      kind: 'any-caller',
      why: 'the listing reads the built-in policy names and changes nothing, so any caller reads it without an account or team record',
    },
    'policy:history': {
      kind: 'team-read',
      why: 'reads the resolved bus history setting for the current team through the existing policy view read gate, without changing policy or history',
    },
    'policy:set': {
      kind: 'owner-only',
      why: 'the owner alone sets the policy, from a terminal outside herdr, signed and logged',
    },
    'policy:unset': {
      kind: 'owner-only',
      why: 'the owner alone unsets the policy, from a terminal outside herdr, signed and logged',
    },
    'pr:check': {
      kind: 'any-caller',
      why: 'the check reads the pull request body and the checks only, from any folder, and asks for no session and no terminal',
    },
    'proc:add': {
      kind: 'owner-or-own-team',
      why: 'the owner or a declared seat records its process; a seat of another team and a run with no terminal are refused',
      terminal: { who: 'the owner or a seat of this team', where: 'a terminal outside herdr or its own pane' },
    },
    'proc:done': {
      kind: 'owner-or-own-team',
      why: 'a seat clears its own, a lead clears another seat\'s, and the owner clears any; a run with no terminal is refused',
      terminal: { who: 'the owner or a seat of this team', where: 'a terminal outside herdr or its own pane' },
    },
    'proc:list': {
      kind: 'team-read',
      why: 'the owner, a seat the state places on its own pane, or an approved delegate pane reads the list',
    },
    'release:check': {
      kind: 'any-caller',
      why: 'the check reads the release facts and asks for no session, terminal or login; the Linear check alone needs the owner\'s keychain',
    },
    'revoke:delegate': {
      kind: 'owner-only',
      why: 'removing a standing delegation is the owner\'s edit, and the revocation channel of 0.5.0 is the owner at a terminal',
    },
    'revoke:grant': {
      kind: 'owner-only',
      why: 'removing a standing grant is the owner\'s edit, and the revocation channel of 0.5.0 is the owner at a terminal',
    },
    'seat:add': {
      kind: 'owner-only',
      why: 'the `add` row for a seat: adding a seat is the owner\'s in 0.5.0, where no `agree` or `grant` holders stand',
    },
    'seat:remove': {
      kind: 'owner-or-leads',
      why: 'the `remove` row for a seat: the owner or `leads`; a seat holding `grant`, `agree` or `leads` stands only by the owner',
    },
    'seat:rename': {
      kind: 'owner-or-leads',
      why: 'the `rename` row for a seat: the owner or `leads` for its own team',
    },
    'seat:restart': {
      kind: 'owner-or-leads',
      why: 'the `restart` row for a seat: as `start`, the owner or `leads` for its own team',
    },
    'settings:set': {
      kind: 'owner-only',
      why: 'recording a seat\'s setting is the owner\'s: a lead\'s write within its role policy waits for the role policy the approved minimum leaves out, and this build refuses rather than admit a write no policy authorized',
    },
    'settings:unset': {
      kind: 'owner-only',
      why: 'removing a seat\'s setting is the owner\'s by the same gate as set: a lead\'s write within its role policy is not shipped yet, and this build refuses rather than admit one',
    },
    'swap:cancel': {
      kind: 'team-change',
      why: 'cancelling a queued swap is the team\'s: the owner, the orchestrator\'s seat or the operator\'s seat, on its recorded pane, through `mayChangeTeamVerdict`',
    },
    'swap:now': {
      kind: 'owner-only',
      why: 'forcing a swap is the owner\'s word, from a terminal outside herdr or its own seat',
      terminal: { who: 'the owner', where: 'a terminal outside herdr or its own seat' },
    },
    'swap:queue': {
      kind: 'team-change',
      why: 'queueing a swap is the team\'s: the owner, the orchestrator\'s seat or the operator\'s seat, on its recorded pane, through `mayChangeTeamVerdict`',
    },
    'worktree:list': {
      kind: 'team-change',
      why: 'the owner, the orchestrator\'s seat or the operator\'s seat lists the worktrees; --session and --file are the owner\'s',
    },
    'worktree:new': {
      kind: 'team-change',
      why: 'the owner, the orchestrator\'s seat or the operator\'s seat creates a worktree; --session and --file are the owner\'s',
    },
    'worktree:pull': {
      kind: 'team-change',
      why: 'the owner, the orchestrator\'s seat or the operator\'s seat pulls a remote session\'s result into a worktree; --session and --file are the owner\'s',
    },
    'worktree:remove': {
      kind: 'team-change',
      why: 'the owner, the orchestrator\'s seat or the operator\'s seat removes a worktree; --session and --file are the owner\'s',
    },
    workflow: {
      kind: 'any-caller',
      why: 'the workflow subcommand group: checking, dry-running, or replaying a workflow definition needs no session and no seat',
    },
    'workflow:check': {
      kind: 'any-caller',
      why: 'checks a workflow definition and its transition graph: read-only, so any seat, CI or the owner may run it',
    },
    'workflow:replay': {
      kind: 'any-caller',
      why: 're-evaluates a dry-run journal against a workflow definition and supplied evidence: read-only, so any seat, CI or the owner may run it',
    },
    'workflow:run': {
      kind: 'any-caller',
      why: 'runs a workflow definition in pure in-memory dry mode against a script: writes no state or ledger, so any seat, CI or the owner may run it',
    },
  };
  gates.events = {
    kind: 'team-read',
    why: 'the change feed is a read of the team: a seat on its recorded pane or an approved delegate reads its own team, the owner reads the entity, and a client reads the teams its signed grants carrying events name',
  };
  for (const word of READ_SURFACES) {
    gates[word] = {
      kind: 'seat-record',
      why: `a read surface of the Runtime and the modules: any seat with a registry record, and the \`read\` scope is not enforced in 0.5.0`,
    };
  }
  for (const capability of GRANT_CAPABILITIES) {
    gates[capability] = {
      kind: 'capability',
      why: 'the Kernel\'s operational capability, held by the seat it names, within its scope and the constraints of §5; 0.5.0 gates none of them',
    };
  }
  return gates;
}
