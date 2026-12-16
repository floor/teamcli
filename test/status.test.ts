import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { saveReadings, saveSpendReadings, type Seen } from '../src/budgets/readings.ts';
import { verifiedOf } from '../src/approve/approval.ts';
import { runStatus } from '../src/commands/status.ts';
import type { StatusSources } from '../src/commands/status.ts';
import type { DaemonHealth } from '../src/daemon/health.ts';
import { writePolicySet } from '../src/policy/index.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import type { Seat, TeamFile } from '../src/file/types.ts';
import { rulesOf } from '../src/launch/rules.ts';
import { rulesFileHash, rulesFilePathOf, writeRulesFile } from '../src/launch/rules-file.ts';
import { overridesPath } from '../src/profiles/overrides.ts';
import { registerAgent } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import type { Standing } from '../src/store/store.ts';
import { emptySession, readState, updateState } from '../src/state.ts';
import { enqueueSwap } from '../src/swap/queue.ts';
import { compare, type Live } from '../src/status/compare.ts';
import { modelDiffers, recordSignedModel, runningModel, signedSeatModel } from '../src/status/statusline.ts';
import { writeListener } from '../src/mcp/inbox.ts';
import { watchLabel } from '../src/watch/pane.ts';
import { testIo, withWas, wrapperPane } from './helpers.ts';
import { assertJsonErrorShape } from './helpers/output.ts';

const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
const NOW = new Date('2026-10-03T14:10:00Z');

/** The notice the example fixture carries: it still spells the lead `coordinator:`, on line 5. */
const WARNING = 'team status: warning, line 5: `coordinator:` is now `leads: true` on the lead\'s seat, and is still read\n';

const claudeScreen = (model: string) => `❯ \n${'─'.repeat(40)}\n  main · …/acme · ${model} · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on\n`;

/** The wakeability reading of every seat in this fixture: a hook or inbox watcher serves its
 *  turns, nothing wakes it while it is idle, and no home stands in for its receipts. */
const PULL_ONLY = {
  class: 'pull-on-turn', wakeable: false, conversation: false, endpoint: false, listener: false,
  unread: null, oldest_unread_seconds: null,
};
/** A seat whose profile declares a typed wake (Codex without a bound queue): its typed wake
 *  wakes it while it is idle. */
const TYPED_WAKE = { ...PULL_ONLY, class: 'typed-wake', wakeable: true };
const codexScreen = (name: string) => readFileSync(new URL(`./fixtures/codex/0.157.0/${name}.txt`, import.meta.url), 'utf8');
const codexRateLimitSwitch = `Approaching rate limits
Switch to gpt-6-luna for lower credit usage?


› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.
  2. Keep current model
  3. Keep current model (never show again)  Hide future rate limit reminders about switching models

  enter select · esc back
`;

function agent(name: string | null, workspace: string, status = 'idle', kind = 'claude'): HerdrAgent {
  return { name, agent: kind, pane: `${workspace}:p1`, workspace, status, cwd: null };
}

/** A seat's pane as the fixture shows it, so a scene names the pane without writing its shape. */
const paneOf = (live: Live, name: string): string => live.agents.find((one) => one.name === name)?.pane ?? '';

// The example's team as herdr would show it, fully built: grok-acme is stopped in the file.
function built(): Live {
  return {
    running: true,
    agents: [
      agent('claude-coordinator-acme', 'w1', 'working'),
      agent('codex-acme', 'w2', 'idle', 'codex'),
      agent('deepseek-acme', 'w3', 'done'),
      agent('deepseek-acme-2', 'w4'),
    ],
    workspaces: [
      { id: 'w1', label: 'claude opus 5.5' }, { id: 'w2', label: 'gpt sol 6' },
      { id: 'w3', label: 'deepseek flash v4.1' }, { id: 'w4', label: 'deepseek flash v4.1-2' }, { id: 'w9', label: watchLabel('acme-web') },
    ],
    screens: { 'w1:p1': claudeScreen('Opus 5.5') },
  };
}

/** One of the cases `approvalStanding` refuses on: a record whose standing still says what it is,
 *  and still carries the approval repair. */
const REFUSED_WHY = 'the record is signed, but its key is missing';

/** The repair a missing or stale watch names. The daemon carries the watch; a pane `team watch` does not. */
const WATCH_REPAIR = 'team daemon status, or the lead runs team daemon install';
const WATCH_HOSTING_REPAIR = 'the machine daemon runs without --watch, so no watch runs for any team: the owner runs team daemon install --watch, naming again every opt-in the unit runs with (such as --presence)';

let dir: string;
let file: string;
let live: Live | null;
let branch: string | null;

// The standing the report runs on: by default the file as approved, with no drift.
let standing: Standing;
const sources: StatusSources = {
  live: () => live,
  branch: () => branch,
  standing: () => standing,
  now: () => NOW,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'team-status-'));
  mkdirSync(join(dir, '.agents'));
  file = join(dir, '.agents', 'team.yaml');
  writeFileSync(file, example);
  live = built();
  branch = 'main';
  const checked = validateTeamFile(example);
  if (!checked.ok) throw new Error('the example fixture does not validate');
  standing = verifiedOf(checked.team, example, dir, NOW);
  updateState(join(dir, '.agents'), (state) => {
    state.sessions['acme-web'] = { ...emptySession(), watch: { pid: 1, heartbeat: '2026-10-03T14:09:00Z' } };
  });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function status(...argv: string[]) {
  // Every run here aims `--file` at the fixture, and that flag is the owner's: the io carries the
  // owner, as a terminal run of the command would.
  const io = testIo(dir, { kind: 'owner' });
  const code = await runStatus(['--file', file, ...argv], io, sources);
  return { code, out: io.out, err: io.err };
}

test('status exposes a sampled viewport offset separately from the live-bottom reading', async () => {
  live!.agents[1]!.viewport = { offsetFromBottom: 80, rows: 67 };
  const result = await status('--json');
  expect(result.code, result.err).toBe(0);
  const value = JSON.parse(result.out);
  expect(value.rows.find((row: { name: string }) => row.name === 'codex-acme').screen_view)
    .toEqual({ source: 'recent', offset_from_bottom: 80, viewport_rows: 67 });
  expect(value.notes).toContain('codex-acme: viewport scrolled up 80 rows; status reads the live bottom');
});

/** A daemon health whose one route may host this checkout's watch. The root is the canonical
 *  folder status compares, so a phase of `running` for the session is the hosted watch. */
function watchHealth(session: string, phase: 'running' | 'stopped'): DaemonHealth {
  const canonical = realpathSync(dir);
  return {
    daemon: 'teamcli',
    socket: 'socket-status',
    state: 'running',
    running: true,
    pid: 7,
    uid: null,
    since: null,
    startedBy: null,
    version: '1',
    gitHead: null,
    heartbeatAt: NOW.toISOString(),
    heartbeatSeconds: 1,
    features: null,
    stuck: [],
    roots: [{
      root: canonical,
      team: 'acme-web',
      send: 'serving',
      bus: 'serving',
      why: null,
      watch: {
        routeId: 'route-acme',
        root: canonical,
        team: 'acme-web',
        session,
        phase,
        startedAt: NOW.toISOString(),
        lastCycleAt: NOW.toISOString(),
        lastCycleOutcome: 'pass',
        cycles: 1,
        failures: 0,
        effects: 'open',
        required: true,
        why: null,
      },
    }],
    probe: { state: 'answered', at: NOW.toISOString() },
    why: null,
  };
}

async function statusHealth(health: DaemonHealth | null, ...argv: string[]) {
  const io = testIo(dir, { kind: 'owner' });
  const code = await runStatus(['--file', file, ...argv], io, {
    ...sources,
    ...(health === null ? {} : { daemonHealth: async () => health }),
  });
  return { code, out: io.out, err: io.err };
}

// Approve whatever the file on disk now holds: the tests below rewrite the file and mean the
// change to be in force, not a drift against the record beforeEach built.
function approveOnDisk() {
  const text = readFileSync(file, 'utf8');
  const parsed = validateTeamFile(text);
  if (!parsed.ok) throw new Error(`the rewritten file does not validate: ${JSON.stringify(parsed.errors)}`);
  standing = verifiedOf(parsed.team, text, dir, NOW);
}

describe('team status', () => {
  test('a seat herdr calls done while its turns keep failing with one API error reads blocked and says why', () => {
    const parsed = validateTeamFile(example);
    if (!parsed.ok) throw new Error('the example fixture does not validate');
    const failure = '  ⎿  API Error: 400 {"type":"error"}';
    const failing = `❯ one\n${failure}\n\n❯ two\n${failure}\n\n${'─'.repeat(40)}\n${claudeScreen('Opus 5.5')}`;
    const result = compare(parsed.team, 'acme-web', emptySession(), { ...built(), screens: { ...built().screens, 'w3:p1': failing } }, NOW);
    expect(result.rows.find((row) => row.name === 'deepseek-acme')?.state).toBe('blocked: API Error 400 on repeated turns');
  });

  test('a registry DeepSeek baseline is never read as the Claude CLI\'s default model', () => {
    const parsed = validateTeamFile(example);
    if (!parsed.ok) throw new Error('the example fixture does not validate');
    const live = { ...built(), screens: { ...built().screens, 'w3:p1': claudeScreen('Opus 5.5') } };
    const result = compare(
      parsed.team,
      'acme-web',
      emptySession(),
      live,
      NOW,
      parsed.team.watch,
      undefined,
      false,
      new Map([['deepseek-acme', { model: 'DeepSeek Flash', version: 'V4.1' }]]),
    );
    // The wrapper's pane prints Claude Code's own default family whatever the launcher selected:
    // that reading is not the seat's model, so it is never a drift against the signed record —
    // the record's own declaration is, like for like.
    expect(result.differences.some((difference) => difference.what.includes("deepseek-acme: running Claude Opus 5.5"))).toBe(false);
    const row = result.rows.find((candidate) => candidate.name === 'deepseek-acme');
    // The row keeps the registry's own label for the signed declaration.
    expect(row?.model).toBe('deepseek flash v4.1');
    expect(result.notes.some((note) => note.startsWith('deepseek-acme:'))).toBe(false);
  });

  test('a team that matches its file reads clean, hides stopped seats by default, shows them under --all, and exits 0', async () => {
    const { code, out } = await status();
    expect(out).toContain('team acme-web, session "acme-web"');
    expect(out).toContain('  SEAT                     STATE          MODEL                                   PANE   REACH   WAKE');
    // An unread screen keeps the declared display marked declared and unread together; the terminal host's word stands.
    expect(out).toMatch(new RegExp(`codex-acme\\s+ready, parked\\s+GPT-6 Sol \\(declared, unread\\)\\s+${paneOf(built(), 'codex-acme')}\\s+native\\s+typed-wake`));
    expect(out).toMatch(new RegExp(`claude-coordinator-acme\\s+working\\s+Claude Opus 5\\.5\\s+${paneOf(built(), 'claude-coordinator-acme')}\\s+drop\\s+!pull-on-turn`));
    expect(out).toMatch(/codex-acme\s+ready, parked/);
    expect(out).not.toMatch(/grok-acme\s+stopped/);
    const all = await status('--all');
    expect(all.out).toMatch(/grok-acme\s+-\s+-\s+reviewer\s+grok\s+Grok 4\.7\s+-\s+stopped/);
    // The suffix is a reading, not a difference: a team that matches its file still reads clean.
    expect(out).toContain('no differences');
    expect(code).toBe(0);
  });

  test('the wake cell carries its live inbox and its oldest unread drop', async () => {
    // The seat's own inbox, as a running server and a waiting send leave it: a listener whose
    // process is this one, and one unsigned drop five minutes old. The home holds the receipts;
    // without one the reading would call no message unread.
    const inbox = join(dir, '.agents', 'send-drops', 'acme-web', 'codex-acme');
    mkdirSync(inbox, { recursive: true });
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    expect(writeListener(inbox, {
      v: 1, seat: 'codex-acme', session: 'acme-web', root: dir, cli: 'codex',
      pid: process.pid, ts: NOW.toISOString(),
    })).toBe(true);
    const drop = '019a0000-4444-7555-8666-777788889999';
    // A record this home's key does not vouch for: unread mail. A plain-text drop an earlier build
    // wrote is not mail at all, and is counted apart (below).
    writeFileSync(join(inbox, drop), `${JSON.stringify({ body: 'hello' })}\n`);
    writeFileSync(
      join(inbox, `${drop}.pending`),
      `${JSON.stringify({ id: drop, from: 'lead', ts: new Date(NOW.getTime() - 5 * 60_000).toISOString() })}\n`,
    );
    // A home turns the rules-file reading on, and this fixture writes none: status exits nonzero
    // for that difference. The wakeability row is the reading under test here.
    const io = testIo(dir, { kind: 'owner' });
    expect(await runStatus(['--file', file], io, { ...sources, home })).toBe(1);
    // The class is the same word, flagged; the notes say what the class cannot: the inbox will
    // serve the drop on the seat's next turn, and it has been waiting five minutes.
    expect(io.out).toMatch(new RegExp(`codex-acme\\s+ready, parked\\s+GPT-6 Sol \\(declared, unread\\)\\s+${paneOf(built(), 'codex-acme')}\\s+native\\s+typed-wake \\(inbox, unread 5m\\)`));
    expect(io.out).toMatch(new RegExp(`${paneOf(built(), 'claude-coordinator-acme')}\\s+drop\\s+!pull-on-turn\\n`));

    const jsonIo = testIo(dir, { kind: 'owner' });
    expect(await runStatus(['--file', file, '--json'], jsonIo, { ...sources, home })).toBe(1);
    const row = JSON.parse(jsonIo.out).rows.find((one: { name: string }) => one.name === 'codex-acme');
    expect(row.seat_wake).toEqual({
      class: 'typed-wake', wakeable: true, conversation: false, endpoint: false,
      listener: true, unread: 1, oldest_unread_seconds: 300,
      unread_messages: [{ id: drop, from: 'lead', ts: new Date(NOW.getTime() - 5 * 60_000).toISOString() }],
    });

    // An old plain-text drop is never served: it does not ring the unread count, and is said apart.
    writeFileSync(join(inbox, '019a0000-4444-7555-8666-77778888aaaa'), 'an old raw drop\n');
    const legacyIo = testIo(dir, { kind: 'owner' });
    expect(await runStatus(['--file', file, '--json'], legacyIo, { ...sources, home })).toBe(1);
    const legacyRow = JSON.parse(legacyIo.out).rows.find((one: { name: string }) => one.name === 'codex-acme');
    expect(legacyRow.seat_wake).toMatchObject({ unread: 1, legacy_unsigned: 1 });
  });

  test('the note a stalled not-woken drop adds leads with the send\'s own outcome words', async () => {
    // The same world as the scene above, with the one fact that changes its reading: the drop
    // has waited eleven minutes, past this seat's own unread window. The file does not move
    // the watch's word, so a pull-on-turn seat takes the class default, 60s. The compact
    // table's note then names the stall with the same three words the send printed and the
    // history line carries — `queued, not woken` — and the class's own sentence.
    const inbox = join(dir, '.agents', 'send-drops', 'acme-web', 'codex-acme');
    mkdirSync(inbox, { recursive: true });
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    expect(writeListener(inbox, {
      v: 1, seat: 'codex-acme', session: 'acme-web', root: dir, cli: 'codex',
      pid: process.pid, ts: NOW.toISOString(),
    })).toBe(true);
    const drop = '019a0000-4444-7555-8666-777788889aaa';
    // A record this home's key does not vouch for: unread mail. A plain-text drop an earlier build
    // wrote is not mail at all, and is counted apart (below).
    writeFileSync(join(inbox, drop), `${JSON.stringify({ body: 'hello' })}\n`);
    writeFileSync(
      join(inbox, `${drop}.pending`),
      `${JSON.stringify({ id: drop, from: 'lead', ts: new Date(NOW.getTime() - 11 * 60_000).toISOString() })}\n`,
    );
    const io = testIo(dir, { kind: 'owner' });
    expect(await runStatus(['--file', file], io, { ...sources, home })).toBe(1);
    expect(io.out).toContain('note: codex-acme: queued, not woken — 1 unread; its oldest unread drop has waited 11m, past the 60s unread window; no typed wake has delivered it yet; a busy or drafted composer keeps it in the bus inbox');
  });

  test('a seat whose model can\'t be read is a note, not a difference', async () => {
    const { code, out } = await status();
    expect(out).toContain('note: codex-acme: its screen shows no model; the declared GPT-6 Sol stands, and the screen reading is unread');
    expect(code).toBe(0);
  });

  test('a hold is the first note, in the reading and in the document, and no exit moves', async () => {
    const clean = await status();
    const record = { reason: 'freeze deploys', by: 'owner', at: '2026-10-03T14:00:00.000Z', until: '2026-10-04T00:00:00.000Z' };
    updateState(join(dir, '.agents'), (state) => {
      state.hold = record;
    });
    const { code, out } = await status();
    expect(code).toBe(clean.code);
    expect(out).toBe(
      clean.out.replace(
        /^(note: )/m,
        `note: hold until ${record.until}: ${record.reason}\n$1`,
      ),
    );
    const doc = JSON.parse((await status('--json')).out) as { notes: string[]; hold?: typeof record };
    expect(doc.hold).toEqual(record);
    expect(doc.notes[0]).toBe(`hold until ${record.until}: ${record.reason}`);
    // A hold that has lapsed is not a hold: neither the note nor the document carries one.
    updateState(join(dir, '.agents'), (state) => {
      state.hold = { ...record, until: '2026-10-03T13:00:00.000Z' };
    });
    const lapsed = await status();
    expect(lapsed.code).toBe(clean.code);
    expect(lapsed.out).toBe(clean.out);
    const lapsedDoc = JSON.parse((await status('--json')).out) as { hold?: unknown };
    expect(lapsedDoc.hold).toBeUndefined();
  });

  test('a queued swap is one note, in the reading and in the document, and no exit moves', async () => {
    const clean = await status();
    const queuedAt = new Date('2026-10-03T14:00:00.000Z');
    enqueueSwap(join(dir, '.agents'), {
      seat: 'claude-coordinator-acme',
      from: { cli: 'claude-code', vendor: 'anthropic', model: 'Claude Opus', version: '5.5', display: 'Claude Opus 5.5' },
      to: { cli: 'claude-code', vendor: 'deepseek', model: 'DeepSeek Flash', version: '4.1', display: 'DeepSeek Flash 4.1', launch: 'claude --model deepseek-flash' },
      reason: 'model-rule',
      rule: '*=!anthropic',
      waitSeconds: 1800,
      waitFor: "the seat's boundary (quiet, no turn, no dialog, no lease, no work drop)",
      now: queuedAt,
    });
    const line = 'swap claude-coordinator-acme: anthropic Claude Opus 5.5 -> deepseek DeepSeek Flash 4.1 (the entity model rule), '
      + `queued ${queuedAt.toISOString()}, waits for the seat's boundary (quiet, no turn, no dialog, no lease, no work drop), `
      + `runs by ${new Date(queuedAt.getTime() + 1800 * 1000).toISOString()}`;
    const { code, out } = await status();
    expect(code).toBe(clean.code);
    // The note lands after the reading's other notes and before the summary line, where the
    // reading says what the team waits on.
    expect(out).toBe(clean.out.replace('no differences\n', `note: ${line}\nno differences\n`));
    const doc = JSON.parse((await status('--json')).out) as {
      notes: string[];
      swaps?: Array<{ seat: string; swap: { reason: string; rule: string } }>;
    };
    expect(doc.notes).toContain(line);
    expect(doc.swaps).toEqual([{ seat: 'claude-coordinator-acme', swap: expect.objectContaining({ reason: 'model-rule', rule: '*=!anthropic' }) }]);
  });

  test('a missing seat, with its repair', async () => {
    live = { ...built(), agents: built().agents.filter((one) => one.name !== 'deepseek-acme-2') };
    const { code, out } = await status();
    expect(out).toContain('difference: deepseek-acme-2 is in the file and is not running\n  repair: team restart deepseek-acme-2');
    expect(out).toContain('1 difference');
    expect(code).toBe(1);
  });

  test('a session that is not running: every seat is missing, and the repair is team up', async () => {
    live = { running: false, agents: [], workspaces: [], screens: {} };
    const { code, out } = await status();
    expect(out).toContain('note: the herdr session "acme-web" is not running');
    expect(out).toContain('repair: team up');
    expect(out).not.toContain('grok-acme is in the file');
    expect(out).toContain('4 differences');
    expect(code).toBe(1);
  });

  test('an agent in a seat\'s workspace under another name, or none', async () => {
    updateState(join(dir, '.agents'), (state) => {
      const session = state.sessions['acme-web'] ?? emptySession();
      session.seats['deepseek-acme'] = { stage: 'ready', workspace: 'w3', pane: 'w3:p1' };
      session.seats['codex-acme'] = { stage: 'ready', workspace: 'w2', pane: 'w2:p1' };
      state.sessions['acme-web'] = session;
    });
    const agents = built().agents.map((one) => (one.name === 'deepseek-acme' ? { ...one, name: null } : one.name === 'codex-acme' ? { ...one, name: 'codex-old' } : one));
    live = {
      ...built(),
      agents,
      screens: { ...built().screens, 'w2:p1': codexScreen('idle'), 'w3:p1': claudeScreen('Opus 5.5') },
    };
    const { out } = await status();
    expect(out).toContain('deepseek-acme: the agent in w3:p1 is unnamed\n  repair: herdr --session acme-web agent rename w3:p1 deepseek-acme');
    expect(out).toContain('codex-acme: the agent in w2:p1 is named "codex-old"');
    // Each pane is the seat's by its recorded workspace: the seat is read there, its STATE from
    // herdr and the screen, and its model is what the screen names — checked against the file,
    // so Codex's captured GPT Terra 5.6 footer is a drift. The lost names are the differences.
    expect(out).toMatch(/codex-acme\s+ready, parked\s+GPT Terra 5\.6 \(file: GPT-6 Sol\)\s+w2:p1/);
    expect(out).toMatch(/deepseek-acme\s+ready\s+DeepSeek V4\.1 Flash\s+w3:p1/);
    expect(out).not.toContain('wrong name');
    expect(out).toContain('difference: codex-acme: running GPT Terra 5.6');
    expect(out).toContain('3 differences');
  });

  test('an agent the file doesn\'t hold; the watch\'s own workspace is not one', async () => {
    live = { ...built(), agents: [...built().agents, agent('stranger', 'w7'), agent(null, 'w9')] };
    const { out } = await status();
    expect(out).toContain('difference: stranger (w7:p1) is running and is not in the file');
    expect(out).toContain('1 difference');
  });

  test('a seat that runs another model than the file\'s', async () => {
    live = { ...built(), screens: { 'w1:p1': claudeScreen('Fable 5.1') } };
    const { code, out } = await status();
    expect(out).toContain('difference: claude-coordinator-acme: running Claude Fable 5.1, file says Claude Opus 5.5');
    expect(code).toBe(1);
  });

  // The example's lead is both orchestrator and operator. `remove --keep` is refused for it;
  // an ordinary seat still gets that sequence. Correcting the file remains a repair for both.
  test('a lead model mismatch names team down, and an ordinary seat keeps remove --keep', async () => {
    live = {
      ...built(),
      screens: { 'w1:p1': claudeScreen('Fable 5.1'), 'w2:p1': codexScreen('idle') },
    };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain(
      'difference: claude-coordinator-acme: running Claude Fable 5.1, file says Claude Opus 5.5\n' +
        '  repair: restart the seat on the file\'s model (team down, then team up (to restart the whole team)), or correct the file\n' +
        "  who: the team's lead\n",
    );
    expect(out).toContain(
      'difference: codex-acme: running GPT Terra 5.6 medium, file says GPT-6 Sol\n' +
        '  repair: restart the seat on the file\'s model (team remove codex-acme --keep, then team add codex-acme), or correct the file\n' +
        '  who: the owner\n',
    );
    // The chain's second leg is `team add`, the owner's alone: the line belongs to the owner,
    // and the closing count follows the who the row prints.
    expect(out).toContain('2 differences, 1 for the owner\n');
    expect(out).not.toContain('team remove claude-coordinator-acme --keep');
  });

  // The example names one seat as both orchestrator and operator. These two runs split that:
  // codex is unparked so it can lead, and only the mismatched seat holds one of the two roles.
  function splitLeads(coordinator: string, operatorName: string) {
    const text = example
      .replace('coordinator: claude-coordinator-acme', `coordinator: ${coordinator}`)
      .replace('operator: claude-coordinator-acme', `operator: ${operatorName}`)
      .replace('    parked: true\n', '');
    writeFileSync(file, text);
    approveOnDisk();
  }

  test('an orchestrator who is not the operator is told team down for a model mismatch', async () => {
    splitLeads('claude-coordinator-acme', 'codex-acme');
    live = { ...built(), screens: { 'w1:p1': claudeScreen('Fable 5.1') } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain(
      'difference: claude-coordinator-acme: running Claude Fable 5.1, file says Claude Opus 5.5\n' +
        '  repair: restart the seat on the file\'s model (team down, then team up (to restart the whole team)), or correct the file\n',
    );
    expect(out).not.toContain('team remove claude-coordinator-acme --keep');
    expect(out).not.toContain('codex-acme runs');
  });

  test('an operator who is not the orchestrator is told team down for a model mismatch', async () => {
    splitLeads('codex-acme', 'claude-coordinator-acme');
    live = { ...built(), screens: { 'w1:p1': claudeScreen('Fable 5.1') } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain(
      'difference: claude-coordinator-acme: running Claude Fable 5.1, file says Claude Opus 5.5\n' +
        '  repair: restart the seat on the file\'s model (team down, then team up (to restart the whole team)), or correct the file\n',
    );
    expect(out).not.toContain('team remove claude-coordinator-acme --keep');
    expect(out).not.toContain('codex-acme runs');
  });

  // Each profile's own status line, through the same comparison: the codex seat's captured
  // footer names another model, and an id the map doesn't know is unread, never a difference.
  test('a codex seat whose captured status line names another model', async () => {
    live = { ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } };
    const { code, out } = await status();
    expect(out).toContain('difference: codex-acme: running GPT Terra 5.6 medium, file says GPT-6 Sol');
    expect(code).toBe(1);
  });

  // A seat with a `display` is spelled by it everywhere: the table's model column and the
  // difference line name the declared model in the same spelling (doctor's lines and the
  // watch's drift notice are held to the same one by their own tests).
  test('the table and the difference line spell a display seat alike', async () => {
    live = { ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } };
    const { out } = await status();
    expect(out).toContain('(file: GPT-6 Sol)');
    expect(out).toContain('file says GPT-6 Sol');
    expect(out).not.toContain('file says GPT Sol 6');
  });

  test('a status-line id the map doesn\'t know is unread: a note, never a difference', async () => {
    const screen = codexScreen('idle').replace('GPT-5.6-Terra medium ·', 'GPT-9-Nova medium ·');
    live = { ...built(), screens: { ...built().screens, 'w2:p1': screen } };
    const { code, out } = await status();
    expect(out).toContain('note: codex-acme: its screen shows no model; the declared GPT-6 Sol stands, and the screen reading is unread');
    expect(out).not.toContain('codex-acme runs');
    expect(code).toBe(0);
  });

  // Claude Code's line names Claude's families only: the DeepSeek seat's own status line says
  // nothing to compare, so it is never wrong — the launcher's declaration is the reading the
  // row shows, without the unread suffix a version the caller does not know would keep.
  test('a seat that runs another maker\'s model through Claude Code shows its declaration, never a mismatch', async () => {
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { code, out } = await status();
    expect(out).toMatch(new RegExp(`deepseek-acme\\s+ready\\s+DeepSeek V4\\.1 Flash\\s+${pane}`));
    expect(out).not.toContain('deepseek-acme runs');
    expect(out).not.toContain('note: deepseek-acme:');
    expect(code).toBe(0);
  });

  // The launcher's own script is the wrapper: Claude Code's status line prints its default
  // family whatever GLM the launcher selected, and the column shows the declared model instead.
  test('a claude-glm.sh launcher reads its declared model, never the Claude CLI default', async () => {
    writeFileSync(file, example.replace(
      '    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n    launch: team-deepseek',
      '    model: GLM 5\n    version: "5.3"\n    display: GLM 5.3\n    launch: claude-glm.sh',
    ));
    approveOnDisk();
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    const second = paneOf(shown, 'deepseek-acme-2');
    live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { code, out } = await status();
    // Both count instances carry the wrapper; the one with a screen shows the declaration, and
    // the one with no screen keeps the unread suffix the caller's missing version earns it.
    expect(out).toMatch(new RegExp(`deepseek-acme\\s+ready\\s+GLM 5\\.3\\s+${pane}`));
    expect(out).toMatch(new RegExp(`deepseek-acme-2\\s+ready\\s+GLM 5\\.3 \\(declared, unread\\)\\s+${second}`));
    expect(out).not.toMatch(/deepseek-acme\s+done\s+Claude/);
    expect(out).not.toContain('note: deepseek-acme:');
    expect(code).toBe(0);
  });

  // The CLI's own binary reached by a path, through env, or quoted is still a plain CLI launch:
  // no launcher there selects a model, so the declaration cannot be shown as a reading of the
  // pane — it keeps the unread suffix and the note.
  test('a plain CLI launch by path, env or quotes marks the declaration unread, never as the reading', async () => {
    for (const launch of ['/opt/fixture/bin/claude', 'env claude', '"claude"']) {
      writeFileSync(file, example.replace(
        '    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n    launch: team-deepseek',
        `    model: GLM 5\n    version: "5.3"\n    display: GLM 5.3\n    launch: ${launch}`,
      ));
      approveOnDisk();
      const shown = built();
      const pane = paneOf(shown, 'deepseek-acme');
      live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
      const { code, out } = await status();
      expect(out).toMatch(new RegExp(`deepseek-acme\\s+ready\\s+GLM 5\\.3 \\(declared, unread\\)\\s+${pane}`));
      expect(out).toContain('note: deepseek-acme: its screen shows no model; the declared GLM 5.3 stands, and the screen reading is unread');
      expect(code).toBe(0);
    }
  });

  // A launcher this reader cannot follow proves nothing: the declaration is a declaration, and
  // the column says so rather than passing it off as the pane's model.
  test('an unrecognized launcher leaves the declaration unread in the column', async () => {
    writeFileSync(file, example.replace(
      '    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n    launch: team-deepseek',
      '    model: GLM 5\n    version: "5.3"\n    display: GLM 5.3\n    launch: unknown-wrapper',
    ));
    approveOnDisk();
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { code, out } = await status();
    expect(out).toMatch(new RegExp(`deepseek-acme\\s+ready\\s+GLM 5\\.3 \\(declared, unread\\)\\s+${pane}`));
    expect(out).toContain('note: deepseek-acme: its screen shows no model; the declared GLM 5.3 stands, and the screen reading is unread');
    expect(code).toBe(0);
  });

  // The family test ignores case: `claude fable` is Claude's own family, so its screen is read
  // like any other Claude model's, and the CLI's Opus default is a drift.
  test('a Claude family spelled in lower case is read off the CLI screen', async () => {
    writeFileSync(file, example.replace(
      '    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n    launch: team-deepseek',
      '    model: claude fable\n    version: "5.1"\n    display: claude fable 5.1\n    launch: /opt/fixture/bin/claude',
    ));
    approveOnDisk();
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { code, out } = await status();
    expect(out).toContain('difference: deepseek-acme: running Claude Opus 5.5, file says claude fable 5.1');
    expect(code).toBe(1);
  });

  test('a foreign banner on bare Claude names the observation without claiming a proven provider', async () => {
    writeFileSync(file, example.replace(
      '    display: DeepSeek V4.1 Flash\n    launch: team-deepseek',
      '    display: DeepSeek Flash V4.1\n    launch: claude',
    ));
    approveOnDisk();
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    live = { ...shown, screens: { ...shown.screens, [pane]: wrapperPane('deepseek-flash') } };
    const expected = 'DeepSeek Flash V4.1 (declared, unread; screen shows deepseek-flash; provider is not proven)';
    const text = await status();
    expect(text.code).toBe(0);
    expect(text.out).toContain(expected);
    const doc = JSON.parse((await status('--json')).out);
    expect(doc.rows.find((row: { name: string }) => row.name === 'deepseek-acme').model).toBe(expected);
    expect(doc.notes).toContain('deepseek-acme: its screen shows deepseek-flash; the launch does not prove the provider or the declared version V4.1');
  });

  test('a foreign banner follows recorded launch provenance and keeps different models as mismatches', () => {
    const parsed = validateTeamFile(example);
    if (!parsed.ok) throw new Error('the example fixture does not validate');
    const declared = { cli: 'claude-code', model: 'DeepSeek Flash', version: 'V4.1', launch: 'team-deepseek' };
    const banner = wrapperPane('deepseek-flash');
    expect(signedSeatModel(declared, banner)).toEqual({ model: 'DeepSeek Flash', version: 'V4.1' });
    for (const other of ['deepseek-chat', 'deepseek-v4.2-flash', 'glm-5.3']) {
      const observed = signedSeatModel(declared, wrapperPane(other));
      expect(observed).not.toBeNull();
      expect(modelDiffers(observed!, declared)).toBe(true);
    }
    expect(recordSignedModel(declared, { cli: 'claude-code', launch: 'claude' }, banner)).toBeNull();
    const native = recordSignedModel(declared, { cli: 'claude-code', launch: 'claude' }, banner + claudeScreen('Opus 5.5'));
    expect(native).toEqual({ model: 'Claude Opus', version: '5.5' });
    expect(modelDiffers(native!, declared)).toBe(true);
    // The file still names a recognized wrapper; the bare launch in the record wins, even
    // while host presence says working. The diagnostic must not invent a measured match.
    const shown = built();
    shown.agents.find((one) => one.name === 'deepseek-acme')!.status = 'working';
    shown.screens[paneOf(shown, 'deepseek-acme')] = banner;
    const result = compare(parsed.team, 'acme-web', emptySession(), shown, NOW, parsed.team.watch,
      undefined, false, new Map([['deepseek-acme', { ...declared, launch: 'claude' }]]));
    expect(result.rows.find((one) => one.name === 'deepseek-acme')?.model)
      .toBe('deepseek flash v4.1 (declared, unread; screen shows deepseek-flash; provider is not proven)');
  });

  // A provider's id is its own spelling of the same model: the version's number inside the
  // model's name, a variant word after the version, an alphanumeric version family. An id
  // naming the declared model is the reading, and the column keeps the declaration.
  test('a wrapper banner naming the declared model in its own words is not a drift', async () => {
    const cases = [
      { block: '    model: GLM 5\n    version: "5.3"\n    display: GLM 5.3\n    launch: claude-glm.sh', banner: 'glm-5.3', row: 'GLM 5\\.3' },
      { block: '    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n    launch: claude-deepseek.sh', banner: 'deepseek-v4.1-flash', row: 'DeepSeek V4\\.1 Flash' },
    ];
    for (const one of cases) {
      writeFileSync(file, example.replace(
        '    model: DeepSeek Flash\n    version: "V4.1"\n    display: DeepSeek V4.1 Flash\n    launch: team-deepseek',
        one.block,
      ));
      approveOnDisk();
      const shown = built();
      const pane = paneOf(shown, 'deepseek-acme');
      live = { ...shown, screens: { ...shown.screens, [pane]: wrapperPane(one.banner) + claudeScreen('Opus 5.5') } };
      const { code, out } = await status();
      // The banner line is not the composer, so the row's state word alone is unread; the model
      // column is the reading this scene is about.
      expect(out).toMatch(new RegExp(`deepseek-acme\\s+ready: screen not recognised\\s+${one.row}\\s+${pane}`));
      expect(out).not.toContain('difference: deepseek-acme:');
      expect(code).toBe(0);
    }
  });

  test('a stored classification outside the closed list reads unknown in the row and the difference', async () => {
    // A state file as a hand-edited or corrupted one can hold: an escape sequence and a forged
    // line where the classification belongs. The row, the difference and its repair carry the
    // validated reading — `unknown` — never the stored bytes.
    const raw = JSON.parse(readFileSync(join(dir, '.agents', 'team.state.json'), 'utf8'));
    raw.sessions['acme-web'].seats['deepseek-acme'] = {
      stage: 'launched',
      pane: 'w3:p1',
      workspace: 'w3',
      waiting: { state: 'waiting-owner', classification: 'trust\x1b[2J\r\ninjected' },
    };
    writeFileSync(join(dir, '.agents', 'team.state.json'), JSON.stringify(raw));
    const { code, out } = await status();
    expect(out).toContain('deepseek-acme: waiting for owner (unknown)');
    expect(out).not.toContain('injected');
    expect(out).not.toContain('\x1b[2J');
    expect(code).toBe(1);
  });

  test('a stopped seat that runs', async () => {
    live = { ...built(), agents: [...built().agents, agent('grok-acme', 'w5', 'idle', 'grok')] };
    const { out } = await status();
    expect(out).toContain('grok-acme is marked stopped in the file and is running');
  });

  test('what the state records: a launch that stopped, rules not delivered, a temporary seat, a failed setup', async () => {
    updateState(join(dir, '.agents'), (state) => {
      const session = state.sessions['acme-web'] ?? emptySession();
      session.seats['codex-acme'] = { stage: 'named' };
      session.seats['deepseek-acme'] = { stage: 'ready', rules: 'undelivered' };
      session.seats['codex-acme-tmp-1'] = { stage: 'ready', temporary: { like: 'codex-acme', until: 'merged:fix/select-width' } };
      session.seats['codex-acme-tmp-2'] = { stage: 'ready', temporary: { like: 'codex-acme', until: 'result:out.md' } };
      session.worktrees['select-width'] = { path: '../worktrees/acme-web/select-width', branch: 'fix/select-width', setup: 'failed' };
    });
    live = { ...built(), agents: [...built().agents, agent('codex-acme-tmp-1', 'w6', 'working', 'codex')] };
    const { out } = await status();
    expect(out).toContain('codex-acme: its launch stopped at "named"\n  repair: team up (it resumes the launch)');
    // `team remove --keep, then team add` has an owner-only leg: the line is the owner's, and
    // the count says so; the other three rows are the lead's or the owner's in their own right.
    expect(out).toContain(
      "difference: deepseek-acme: its rules were not delivered\n" +
        '  repair: team remove deepseek-acme --keep, then team add deepseek-acme\n' +
        '  who: the owner\n',
    );
    expect(out).toContain('note: codex-acme-tmp-1 is temporary, until merged:fix/select-width');
    expect(out).toContain('codex-acme-tmp-2: a temporary seat is recorded and is not running');
    expect(out).toContain('worktree select-width: its setup failed\n  repair: team worktree remove select-width');
    expect(out).toContain('4 differences, 1 for the owner\n');
  });

  test('a watch whose last pass is older than two intervals, and no watch at all', async () => {
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ?? emptySession()).watch = { pid: 1, heartbeat: '2026-10-03T14:00:00Z' };
    });
    expect((await status()).out).toContain(`the watch's last pass was 10 minutes ago\n  repair: ${WATCH_REPAIR}`);
    updateState(join(dir, '.agents'), (state) => {
      delete state.sessions['acme-web']?.watch;
    });
    expect((await status()).out).toContain(`no watch has run for this session\n  repair: ${WATCH_REPAIR}`);
  });

  test('a protected checkout off its branch', async () => {
    branch = 'fix/select-width';
    const { code, out } = await status();
    expect(out).toContain('the protected checkout "." is on "fix/select-width", not on "main"');
    expect(code).toBe(1);
  });

  test('a file changed since the record was written, and a file with no record at all: neither is a difference', async () => {
    // What the record holds: one rules line and grok's model differ from the file on disk.
    const approvedText = example
      .replace('- Run the tests your change touches, not the whole suite.', '- Run the tests your change touches.')
      .replace('    model: Grok\n', '    model: Grok 5\n');
    const approvedFile = validateTeamFile(approvedText);
    if (!approvedFile.ok) throw new Error('the approved variant does not validate');
    standing = verifiedOf(approvedFile.team, approvedText, dir, NOW);
    const changed = await status();
    // The live file is the record: the commands read it as it stands, so the edit is no difference.
    expect(changed.out).not.toContain('changed since the last approval');
    expect(changed.out).not.toContain('difference:');
    expect(changed.code).toBe(0);
    // A machine that never approved the file is the ordinary case: the reading says nothing and
    // exits 0 for it.
    standing = { kind: 'none' };
    const unrecorded = await status();
    expect(unrecorded.out).not.toContain('never approved');
    expect(unrecorded.out).toContain('no differences');
    expect(unrecorded.code).toBe(0);
  });

  test('--session reads another session, with its own state', async () => {
    const { out } = await status('--session', 'sandbox');
    expect(out).toContain('session "sandbox"');
    expect(out).toContain(`no watch has run for this session\n  repair: ${WATCH_REPAIR}`);
  });

  test('a daemon hosting this session\'s watch is the watch; down or another session is not', async () => {
    updateState(join(dir, '.agents'), (state) => {
      delete state.sessions['acme-web']?.watch;
    });
    const missing = `difference: no watch has run for this session\n  repair: ${WATCH_REPAIR}\n  who: the team's lead\n`;
    // Phase running for this session, and no pane-watch record: the gap is not real.
    const hosted = await statusHealth(watchHealth('acme-web', 'running'));
    expect(hosted.out, hosted.err).not.toContain('no watch has run');
    expect(hosted.code, hosted.out).toBe(0);
    // The probe is absent: the daemon is down, and the difference names the daemon repair.
    const down = await statusHealth(null);
    expect(down.out).toContain(missing);
    expect(down.code).toBe(1);
    // A running watch for a different session is not this session's watch.
    const other = await statusHealth(watchHealth('other', 'running'));
    expect(other.out).toContain(missing);
    expect(other.code).toBe(1);
  });

  test('a running daemon that hosts no watch names its --watch as the repair', async () => {
    updateState(join(dir, '.agents'), (state) => {
      delete state.sessions['acme-web']?.watch;
    });
    // The daemon records it was started without --watch, so a plain reinstall would not bring a
    // watch back.
    const health = watchHealth('acme-web', 'running');
    const watchless: DaemonHealth = {
      ...health,
      features: { broker: 'absent', watch: 'off' },
      roots: health.roots.map(({ watch: _watch, ...entry }) => entry),
    };
    const reading = await statusHealth(watchless);
    expect(reading.out).toContain(`difference: no watch has run for this session\n  repair: ${WATCH_HOSTING_REPAIR}\n`);
    expect(reading.out).toContain('team daemon install --watch');
    expect(reading.code).toBe(1);
    // A stale pane-watch record left by an earlier daemon names the same repair.
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ?? emptySession()).watch = { pid: 1, heartbeat: '2026-10-03T14:00:00Z' };
    });
    const stale = await statusHealth(watchless);
    expect(stale.out).toContain(`the watch's last pass was 10 minutes ago\n  repair: ${WATCH_HOSTING_REPAIR}`);
  });

  test('a broken file: status falls back to the last valid copy and says so first', async () => {
    await status();
    expect(readState(join(dir, '.agents')).last_valid?.file).toBe(example);
    writeFileSync(file, example.replace('format: 1', 'format: 9'));
    const { code, out } = await status();
    expect(out.split('\n')[0]).toBe('team config is invalid (line 1: format must be 1: this version of team reads no other); using the copy of 2026-10-03T14:10:00.000Z');
    expect(out).toContain('no differences');
    expect(code).toBe(0);
  });

  test('a broken file with no valid copy: the problems, with their lines', async () => {
    writeFileSync(file, 'format: 9\n');
    const { code, err } = await status();
    expect(err).toContain('team config line 1: format must be 1');
    expect(code).toBe(2);
  });

  test('a named account with no reading is unknown, and a stored reading is a row', async () => {
    writeFileSync(file, example.replace(
      '  marks: [50, 75, 90]          # percent used, per account and window\n',
      `  marks: [50, 75, 90]
  accounts:
    openai: { kind: subscription, reserve: 10%, sources: [status_line] }
    deepseek: { kind: spend, floor: 5 USD, sources: [check], check: deepseek-balance }
`,
    ));
    approveOnDisk();
    saveReadings(join(dir, '.agents'), [{
      account: 'openai',
      window: 'weekly',
      left: 39,
      used: 61,
      changedAt: NOW.getTime() - 2 * 60 * 1000,
      resetsAt: NOW.getTime() + 44 * 60 * 1000,
      seat: 'codex-acme',
      source: 'status_line',
      confirmed: true,
    }], NOW.getTime());
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toContain('openai  weekly  left 39%  used 61%  resets in 44m  codex-acme  changed 2m ago  read from a seat’s status bar  fresh');
    expect(out).toContain('deepseek  unknown');
    const doc = JSON.parse((await status('--json')).out);
    expect(doc.budgets).toEqual([
      { account: 'deepseek', window: null, left: null, used: null, resetsIn: null, seat: null, age: null, source: null, fallback: false, state: 'unknown', inside: false, reserve: null, expired: false },
      { account: 'openai', window: 'weekly', left: 39, used: 61, resetsIn: '44m', seat: 'codex-acme', age: '2m', source: 'status_line', fallback: false, state: 'fresh', inside: false, reserve: 10, expired: false },
    ]);
  });

  test('a stored spend reading prints no figure: its row is unknown in the table and the JSON', async () => {
    writeFileSync(file, example.replace(
      '  marks: [50, 75, 90]          # percent used, per account and window\n',
      `  marks: [50, 75, 90]
  accounts:
    deepseek: { kind: spend, floor: 5 USD, sources: [check], check: deepseek-balance }
`,
    ));
    approveOnDisk();
    saveSpendReadings(join(dir, '.agents'), [
      { account: 'deepseek', amount: 4.996, currency: 'USD', at: NOW.getTime() - 3 * 60 * 1000 },
    ]);
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toContain('deepseek  unknown');
    expect(out).not.toContain('4.996');
    const doc = JSON.parse((await status('--json')).out);
    expect(doc.budgets).toEqual([
      { account: 'deepseek', window: null, left: null, used: null, resetsIn: null, seat: null, age: null, source: null, fallback: false, state: 'unknown', inside: false, reserve: null, expired: false },
    ]);
  });

  test('a stored check reading is a row with its own source, and no seat', async () => {
    writeFileSync(file, example.replace(
      '  marks: [50, 75, 90]          # percent used, per account and window\n',
      `  marks: [50, 75, 90]
  accounts:
    openai: { kind: subscription, reserve: 10%, sources: [check, status_line], check: openai-usage }
`,
    ));
    approveOnDisk();
    saveReadings(join(dir, '.agents'), [{
      account: 'openai',
      window: 'weekly',
      left: 5,
      used: 95,
      changedAt: NOW.getTime() - 2 * 60 * 1000,
      resetsAt: null,
      seat: null,
      source: 'check',
      confirmed: true,
    }], NOW.getTime());
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toContain('openai  weekly  left 5%  used 95%  resets not printed  -  read 2m ago  estimated  fresh, inside reserve 10%');
    const doc = JSON.parse((await status('--json')).out);
    expect(doc.budgets).toEqual([
      { account: 'openai', window: 'weekly', left: 5, used: 95, resetsIn: null, seat: null, age: '2m', source: 'check', fallback: false, state: 'fresh', inside: true, reserve: 10, expired: false },
    ]);
  });

  test('a figure the account\'s first source did not give is marked a fallback', async () => {
    writeFileSync(file, example.replace(
      '  marks: [50, 75, 90]          # percent used, per account and window\n',
      `  marks: [50, 75, 90]
  accounts:
    openai: { kind: subscription, reserve: 10%, sources: [check, status_line], check: openai-usage }
`,
    ));
    approveOnDisk();
    saveReadings(join(dir, '.agents'), [{
      account: 'openai',
      window: 'weekly',
      left: 39,
      used: 61,
      changedAt: NOW.getTime() - 2 * 60 * 1000,
      resetsAt: NOW.getTime() + 44 * 60 * 1000,
      seat: 'codex-acme',
      source: 'status_line',
      confirmed: true,
    }], NOW.getTime());
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toContain('openai  weekly  left 39%  used 61%  resets in 44m  codex-acme  changed 2m ago  read from a seat’s status bar (fallback)  fresh');
    const doc = JSON.parse((await status('--json')).out);
    expect(doc.budgets).toEqual([
      { account: 'openai', window: 'weekly', left: 39, used: 61, resetsIn: '44m', seat: 'codex-acme', age: '2m', source: 'status_line', fallback: true, state: 'fresh', inside: false, reserve: 10, expired: false },
    ]);
  });

  test('a point on a stored reading moves no row, no difference and no --json field', async () => {
    writeFileSync(file, example.replace(
      '  marks: [50, 75, 90]          # percent used, per account and window\n',
      `  marks: [50, 75, 90]
  accounts:
    openai: { kind: subscription, reserve: 10%, sources: [check, status_line], check: openai-usage }
`,
    ));
    approveOnDisk();
    const seeded: Seen[] = [
      {
        account: 'openai', window: 'session', left: 40, used: 60,
        changedAt: NOW.getTime() - 2 * 60 * 1000, resetsAt: NOW.getTime() + 44 * 60 * 1000,
        seat: null, source: 'check' as const, confirmed: true,
      },
      {
        account: 'openai', window: 'weekly', left: 39, used: 61,
        changedAt: NOW.getTime() - 2 * 60 * 1000, resetsAt: NOW.getTime() + 44 * 60 * 1000,
        seat: 'codex-acme', source: 'status_line' as const, confirmed: true,
      },
    ];
    // § 5: the point is a passenger on the stored reading. The same `team status`, the same rows
    // and differences, and the same `budgets` JSON, whether the state's readings carry points or
    // do not.
    const run = async (points: boolean) => {
      saveReadings(join(dir, '.agents'), points ? seeded.map(withWas) : seeded, NOW.getTime());
      const text = await status();
      const json = JSON.parse((await status('--json')).out) as { budgets: unknown[] };
      return { code: text.code, out: text.out, budgets: json.budgets };
    };
    const plain = await run(false);
    const pointed = await run(true);
    // Non-vacuity: the rows this pins are the stored readings' own, fallback mark and all.
    expect(plain.out).toContain('openai  session  left 40%  used 60%  resets in 44m  -  read 2m ago  estimated  fresh');
    expect(plain.out).toContain('openai  weekly  left 39%  used 61%  resets in 44m  codex-acme  changed 2m ago  read from a seat’s status bar (fallback)  fresh');
    expect(plain.budgets).toHaveLength(2);
    expect(pointed).toEqual(plain);
  });

  test('no budgets table when the file names no account and nothing is stored', async () => {
    const { out } = await status();
    const json = JSON.parse((await status('--json')).out);
    expect(out).not.toContain('budgets:');
    expect(json.budgets).toBeUndefined();
  });

  test('herdr that doesn\'t answer, and a bad option', async () => {
    live = null;
    expect(await status()).toMatchObject({ code: 2, err: expect.stringContaining('herdr doesn\'t answer') });
    expect(await status('--fix')).toMatchObject({ code: 2, err: expect.stringContaining('unknown option --fix') });
    expect((await status('--fix')).err).toContain('Usage: team status [--session <name>] [--file <path>] [--project <name>] [--all] [--json]\n');

    const badAfter = await status('--nope', '--json');
    expect(badAfter.code).toBe(2);
    expect(badAfter.err).toBe('');
    assertJsonErrorShape(badAfter.out, {
      id: 'status.invocation',
      messageContains: 'unknown option --nope',
      repair: null,
    });

    const badEquals = await status('--json=1');
    expect(badEquals.code).toBe(2);
    expect(badEquals.err).toBe('');
    assertJsonErrorShape(badEquals.out, {
      id: 'status.invocation',
      messageContains: 'unknown option --json',
      repair: null,
    });

    const herdrJson = await status('--json');
    expect(herdrJson.code).toBe(2);
    expect(herdrJson.err).toBe('');
    assertJsonErrorShape(herdrJson.out, {
      id: 'status.herdr',
      messageContains: "herdr doesn't answer",
      repair: 'start herdr and run `team status` again',
    });
  });

  test('--json: pins the stable format 1 shape on a clean team', async () => {
    const { code, out, err } = await status('--json');
    expect(code).toBe(0);
    expect(err).toBe('');
    const doc = JSON.parse(out);
    expect(Object.keys(doc).sort()).toEqual([
      'differences',
      'format',
      'notes',
      'notice',
      'project',
      'rows',
      'schema',
      'session',
      'summary',
    ]);
    expect(doc.schema).toEqual({ name: 'team.status', version: 1 });
    expect(doc.format).toBe(1);
    expect(doc.project).toBe('acme-web');
    expect(doc.session).toBe('acme-web');
    expect(doc.notice).toBeNull();
    expect(doc.differences).toEqual([]);
    expect(doc.summary).toEqual({ differences: 0, owner_differences: 0 });
    expect(doc.notes).toEqual([
      'codex-acme: its screen shows no model; the declared GPT-6 Sol stands, and the screen reading is unread',
      'deepseek-acme: its screen shows no model; the declared DeepSeek V4.1 Flash stands, and the screen reading is unread',
      'deepseek-acme-2: its screen shows no model; the declared DeepSeek V4.1 Flash stands, and the screen reading is unread',
      // The watch the state records, after the seats' notes: `status` lists it on every run.
      'watch: pane not recorded, pid 1, last heartbeat 60s ago',
    ]);
    // `state` and `seen` are the deprecated words, byte for byte as they published; `state_text`
    // is the table's STATE and `seat_condition` the same for a machine; each row also
    // carries the seat's own reading beside it, seat_state/seat_state_source — the expanded
    // table's STATE and SOURCE columns — and no `blind` key here: every row reads a word.
    expect(doc.rows).toEqual([
      { name: 'claude-coordinator-acme', reach: 'drop', state: 'working', state_text: 'working', seat_condition: { state: 'working', reason: null, reason_text: null, since: null }, seat_state: 'idle', seat_state_source: 'cli', seat_wake: PULL_ONLY, model: 'Claude Opus 5.5', pane: paneOf(built(), 'claude-coordinator-acme') },
      { name: 'codex-acme', reach: 'native', state: 'idle (screen not recognised), parked', seen: true, state_text: 'ready, parked', seat_condition: { state: 'unknown', reason: 'unread', reason_text: 'idle; its input box was not read', since: null }, seat_state: 'idle', seat_state_source: 'herdr', seat_wake: TYPED_WAKE, model: 'GPT-6 Sol (declared, unread)', pane: paneOf(built(), 'codex-acme') },
      { name: 'deepseek-acme', reach: 'drop', state: 'done (screen not recognised)', seen: false, state_text: 'ready', seat_condition: { state: 'unknown', reason: 'unread', reason_text: 'idle; its input box was not read', since: null }, seat_state: 'done', seat_state_source: 'herdr', seat_wake: PULL_ONLY, model: 'DeepSeek V4.1 Flash (declared, unread)', pane: paneOf(built(), 'deepseek-acme') },
      { name: 'deepseek-acme-2', reach: 'drop', state: 'idle (screen not recognised)', seen: true, state_text: 'ready', seat_condition: { state: 'unknown', reason: 'unread', reason_text: 'idle; its input box was not read', since: null }, seat_state: 'idle', seat_state_source: 'herdr', seat_wake: PULL_ONLY, model: 'DeepSeek V4.1 Flash (declared, unread)', pane: paneOf(built(), 'deepseek-acme-2') },
    ]);
  });

  test("--json: a grok seat's model — the footer names it, a question widget falls back to the launch line's", async () => {
    const grokScreen = (name: string) => readFileSync(new URL(`./fixtures/grok/1.0.52/${name}.txt`, import.meta.url), 'utf8');
    live = {
      ...built(),
      agents: [...built().agents, agent('grok-acme', 'w10', 'idle', 'grok')],
      workspaces: [...built().workspaces, { id: 'w10', label: 'grok 4.7' }],
      screens: { ...built().screens, 'w10:p1': grokScreen('idle') },
    };
    const clean = JSON.parse((await status('--json')).out) as { rows: { name: string; model: string; pane: string }[]; notes: string[] };
    expect(clean.rows.find((row) => row.name === 'grok-acme')).toMatchObject({ model: 'Grok 4.7', pane: 'w10:p1', effort_declared: null, effort_running: 'high' });
    expect(clean.notes).toEqual(clean.notes.filter((note) => !note.startsWith('grok-acme:')));

    live = { ...live, screens: { ...live.screens, 'w10:p1': grokScreen('question') } };
    const asked = JSON.parse((await status('--json')).out) as { rows: { name: string; model: string; pane: string }[]; notes: string[] };
    expect(asked.rows.find((row) => row.name === 'grok-acme')).toMatchObject({ model: 'Grok 4.7 (from launch)', pane: 'w10:p1' });
    expect(asked.notes).toContain("grok-acme: its screen shows no model; the launch line's Grok 4.7 stands");
  });

  test('--json: reports differences with exit 1 and the same structure', async () => {
    live = { ...built(), agents: built().agents.filter((one) => one.name !== 'deepseek-acme-2') };
    const { code, out } = await status('--json');
    expect(code).toBe(1);
    const doc = JSON.parse(out);
    expect(doc.format).toBe(1);
    expect(doc.differences).toEqual([
      { what: 'deepseek-acme-2 is in the file and is not running', repair: 'team restart deepseek-acme-2', who: "the team's lead" },
    ]);
    expect(doc.summary).toEqual({ differences: 1, owner_differences: 0 });
  });

  test('--json: includes notice when falling back to last valid copy', async () => {
    await status();
    writeFileSync(file, example.replace('format: 1', 'format: 9'));
    const { code, out } = await status('--json');
    expect(code).toBe(0);
    const doc = JSON.parse(out);
    expect(doc.format).toBe(1);
    expect(doc.notice).toContain('team config is invalid');
    expect(doc.differences).toEqual([]);
  });

  test('--json: notes when session is not running', async () => {
    live = { running: false, agents: [], workspaces: [], screens: {} };
    const { code, out } = await status('--json');
    expect(code).toBe(1);
    const doc = JSON.parse(out);
    expect(doc.format).toBe(1);
    expect(doc.notes).toContain('the herdr session "acme-web" is not running');
    expect(doc.differences.length).toBe(4);
  });

  test('A: the approval repair comes first and marks the repairs that wait on it; a missing watch marks nothing', async () => {
    // 1. A missing watch and two seats not running: the watch moves nothing and marks nothing
    live = {
      ...built(),
      agents: built().agents.filter(
        (one) => one.name !== 'deepseek-acme' && one.name !== 'deepseek-acme-2',
      ),
    };
    updateState(join(dir, '.agents'), (state) => {
      delete state.sessions['acme-web']?.watch;
    });

    const missingWatch = await status();
    expect(missingWatch.code).toBe(1);
    const restart1 = missingWatch.out.indexOf('difference: deepseek-acme is in the file and is not running\n  repair: team restart deepseek-acme\n');
    const restart2 = missingWatch.out.indexOf('difference: deepseek-acme-2 is in the file and is not running\n  repair: team restart deepseek-acme-2\n');
    const watch = missingWatch.out.indexOf(`difference: no watch has run for this session\n  repair: ${WATCH_REPAIR}\n`);
    expect(restart1).toBeGreaterThanOrEqual(0);
    expect(restart2).toBeGreaterThanOrEqual(0);
    // The differences keep the order they were created in: the watch's, made after them, stays after them.
    expect(watch).toBeGreaterThan(restart1);
    expect(watch).toBeGreaterThan(restart2);
    expect(missingWatch.out).not.toContain('(after:');

    // 2. A record the verification refused: the record's own row first, then the repairs that
    //    name a command that refuses on it. The watch is not blocked by it and is not marked
    //    either. A machine with no record has no such row at all — nothing to repair.
    standing = { kind: 'refused', why: REFUSED_WHY };
    const refused = await status();
    expect(refused.code).toBe(1);
    const approve = refused.out.indexOf(`difference: ${REFUSED_WHY}\n  repair: the live file is what the commands read`);
    expect(approve).toBeGreaterThanOrEqual(0);
    expect(refused.out).toContain('repair: team restart deepseek-acme (after: the live file is what the commands read)');
    expect(refused.out).toContain('repair: team restart deepseek-acme-2 (after: the live file is what the commands read)');
    expect(refused.out.indexOf('difference: deepseek-acme is in the file and is not running')).toBeGreaterThan(approve);
    expect(refused.out).toContain(`difference: no watch has run for this session\n  repair: ${WATCH_REPAIR}\n`);
  });

  test('B: whose repair: each repair string that names an owner command asserted exactly', async () => {
    // 1. the live file is what the commands read — the record's own row, for a standing that
    //    still says something
    standing = { kind: 'refused', why: REFUSED_WHY };
    const approveRun = await status();
    expect(approveRun.out).toContain('repair: the live file is what the commands read');

    // 2. team up: with the session down a lead cannot prove its pane, so the repair is the
    // owner's, named by the who line rather than the repair
    const validTeam = validateTeamFile(example);
    if (!validTeam.ok) throw new Error('invalid example');
    standing = verifiedOf(validTeam.team, example, dir, NOW);
    live = { running: false, agents: [], workspaces: [], screens: {} };
    const upRun = await status();
    expect(upRun.out).toContain('repair: team up');

    // 3. team up (it resumes the launch): the map's `up` row admits a lead, so the who line
    // names the team's lead and there is no owner count
    live = built();
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme'] = { stage: 'launched' };
    });
    const resumeRun = await status();
    expect(resumeRun.out).toContain('repair: team up (it resumes the launch)');
    expect(resumeRun.out).not.toContain('for the owner');

    // 4. the owner switches it back: git -C <shown> switch <base>
    branch = 'fix/other';
    const switchRun = await status();
    expect(switchRun.out).toContain('repair: the owner switches it back: git -C . switch main');
    branch = 'main';

    // 5. a person's draft with no message waiting on it is the row's STATE, never a repair
    // (the draft's own difference is pinned in test/status-state-identity.test.ts)
    const codexUnsent = codexScreen('unsent');
    live = {
      ...built(),
      screens: { ...built().screens, 'w2:p1': codexUnsent },
    };
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme'] = { stage: 'ready' };
    });
    const unsentRun = await status();
    expect(unsentRun.out).toMatch(/codex-acme\s+draft \?, parked/);
    expect(unsentRun.out).not.toContain('difference: codex-acme: a draft');

    // 6. the owner looks at it in the pane, then team up (it resumes the launch): the who line
    // names the team's lead
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme'] = { stage: 'named' };
    });
    const mergedRun = await status();
    expect(mergedRun.out).toContain(
      'repair: the owner looks at it in the pane, then team up (it resumes the launch)',
    );
  });

  test('C: unsent text: table cell, difference, merged form for named seat, unchanged for unknown', async () => {
    const codexUnsent = codexScreen('unsent');

    // Seat reads unsent (stage: ready)
    live = {
      ...built(),
      screens: { ...built().screens, 'w2:p1': codexUnsent },
    };
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme'] = { stage: 'ready' };
    });
    const unsentRes = await status();
    expect(unsentRes.out).toMatch(/codex-acme\s+draft \?, parked/);
    // A draft alone is the person's own business: no difference until it outlasts the unsent
    // limit while a message waits for the seat.
    expect(unsentRes.out).not.toContain('difference: codex-acme: a draft');
    expect(unsentRes.out).not.toContain('nothing is typed there');

    // merged form for a named seat
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme'] = { stage: 'named' };
    });
    const namedRes = await status();
    expect(namedRes.out).toContain('difference: codex-acme: its launch stopped at "named", and its input box holds a draft');
    expect(namedRes.out).toContain('repair: the owner looks at it in the pane, then team up (it resumes the launch)');

    // seat that reads unknown: no unsent reading; the row says what herdr's word could not
    live = {
      ...built(),
      screens: { ...built().screens, 'w2:p1': 'Some unknown output without composer\n' },
    };
    const unknownRes = await status();
    expect(unknownRes.out).toMatch(/codex-acme\s+ready: screen not recognised, parked/);
    expect(unknownRes.out).toContain('difference: codex-acme: its launch stopped at "named"\n  repair: team up (it resumes the launch)');
    expect(unknownRes.out).not.toContain('draft');
  });

  test('C2: done is as free as idle — a draft is read for both; working and blocked are not', async () => {
    const codexUnsent = codexScreen('unsent');
    const base = built();
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme'] = { stage: 'ready' };
    });

    const withStatus = async (state: string) => {
      live = {
        ...base,
        agents: base.agents.map((one) => (one.name === 'codex-acme' ? { ...one, status: state } : one)),
        screens: { ...base.screens, 'w2:p1': codexUnsent },
      };
      return status();
    };

    // idle and done: the same draft — team types into a done box too
    for (const state of ['idle', 'done']) {
      const quiet = await withStatus(state);
      expect(quiet.out).toMatch(/codex-acme\s+draft \?, parked/);
    }

    // working and blocked: the box is not team's to read as a draft
    const working = await withStatus('working');
    expect(working.out).toMatch(/codex-acme\s+working, parked/);
    const blocked = await withStatus('blocked');
    expect(blocked.out).toMatch(/codex-acme\s+blocked: dialog, parked/);
    for (const other of [working, blocked]) expect(other.out).not.toContain('draft');
  });

  test('C3: a quiet temporary seat on a screen nothing reads: the row says so', async () => {
    const tmp = agent('codex-acme-tmp-1', 'w5', 'done', 'codex');
    live = { ...built(), agents: [...built().agents, tmp] };
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['codex-acme-tmp-1'] = {
        stage: 'ready', temporary: { like: 'codex-acme', until: 'result:out.md' },
      };
    });
    // Nothing is recorded for its pane, so no profile reads it: herdr's done stands, as ready —
    // the cli comes from the like-seat.
    const unread = await status();
    expect(unread.out).toMatch(/codex-acme-tmp-1\s+ready, temporary/);
    // A screen the like-seat's profile does read: the same word.
    live = { ...built(), agents: [...built().agents, tmp], screens: { ...built().screens, 'w5:p1': codexScreen('idle') } };
    const readable = await status();
    expect(readable.out).toMatch(/codex-acme-tmp-1\s+ready, temporary/);
  });

  test('C4: a seat stopped at its usage limit: the row reads blocked: quota and the reset time', async () => {
    const limitScreen = readFileSync(new URL('./fixtures/claude-code/rate-limit.txt', import.meta.url), 'utf8');
    live = { ...built(), screens: { ...built().screens, 'w3:p1': limitScreen } };
    const stopped = await status();
    expect(stopped.out).toMatch(/deepseek-acme\s+blocked: quota, resets at 11:00/);
    // A temporary seat's row carries the same blocked quota detail and the temporary mark.
    const tmp = agent('deepseek-acme-tmp-1', 'w5', 'done');
    live = { ...built(), agents: [...built().agents, tmp], screens: { ...built().screens, 'w5:p1': limitScreen } };
    updateState(join(dir, '.agents'), (state) => {
      (state.sessions['acme-web'] ??= emptySession()).seats['deepseek-acme-tmp-1'] = {
        stage: 'ready', temporary: { like: 'deepseek-acme', until: 'result:out.md' },
      };
    });
    const temp = await status();
    expect(temp.out).toMatch(/deepseek-acme-tmp-1\s+blocked: quota, resets at 11:00, temporary/);
  });

  test('a Codex model-switch dialog makes the registry row blocked with the reason', async () => {
    const codexPane = built().agents.find((one) => one.name === 'codex-acme')?.pane ?? '';
    live = { ...built(), screens: { ...built().screens, [codexPane]: codexRateLimitSwitch } };
    const result = await status();
    expect(result.out).toMatch(/codex-acme\s+blocked: needs a choice: rate-limit model switch/);
  });

  test('a permission prompt is the lead\'s difference, a trust prompt the owner\'s', async () => {
    const codexPane = built().agents.find((one) => one.name === 'codex-acme')?.pane ?? '';
    const permScreen = codexScreen('permission');
    live = {
      ...built(),
      screens: { ...built().screens, [codexPane]: permScreen },
    };
    const permRes = await status();
    expect(permRes.code).toBe(1);
    expect(permRes.out).toContain(
      "difference: codex-acme waits at a permission prompt: its lead's to answer, or its owner's\n" +
        '  repair: its lead answers it in the pane\n' +
        "  who: the team's lead\n",
    );
    expect(permRes.out).toContain('1 difference\n');

    const trustScreen = codexScreen('trust-folder');
    live = {
      ...built(),
      screens: { ...built().screens, [codexPane]: trustScreen },
    };
    const trustRes = await status();
    expect(trustRes.code).toBe(1);
    expect(trustRes.out).toContain(
      "difference: codex-acme waits at a trust prompt: the owner's to answer\n" +
        '  repair: the owner answers it in the pane\n' +
        '  who: the owner\n',
    );
    expect(trustRes.out).toContain('1 difference, 1 for the owner\n');
  });

  test('D: summary line: with and without an owner repair', async () => {
    // 1. Without an owner repair: only a missing seat (repair: team restart <seat>)
    live = { ...built(), agents: built().agents.filter((one) => one.name !== 'deepseek-acme-2') };
    const noOwner = await status();
    expect(noOwner.out).toContain('1 difference\n');
    expect(noOwner.out).not.toContain('for the owner');

    // 2. With an owner repair: a refused record (repair: the live file is what the commands read)
    live = built();
    standing = { kind: 'refused', why: REFUSED_WHY };
    const withOwner = await status();
    expect(withOwner.out).toContain('1 difference, 1 for the owner\n');

    // 3. Mixed: 1 owner repair (the record's row) + 1 non-owner repair (restart)
    live = { ...built(), agents: built().agents.filter((one) => one.name !== 'deepseek-acme-2') };
    const mixed = await status();
    expect(mixed.out).toContain('2 differences, 1 for the owner\n');
  });
});

// A model the screen names is checked against the file; a model no screen names is never shown as
// one the screen was read for. The registry's own declaration is the one value a row may carry
// without a reading, and it says so.
describe('a model the screen cannot show', () => {
  afterEach(() => {
    delete sources.home;
  });

  /** The ready screen cursor-agent drew on 2026.10.19 for a model this version cannot spell: the
   *  status row is not one the profile's grammar knows, so the whole screen reads unknown. The
   *  observation is retained, not reproduced; the pane text is the one the review captured. */
  const CURSOR_UNKNOWN = '  Gemini 4 Argon High    Run Everything\n  ~/lobby\n';

  test('a registry record shows its model as declared, never as a reading', async () => {
    // The file's Cursor seat (the sample's stopped grok seat, rewritten in place) runs a model
    // the profile has no status rule for. `readScreen` returns unknown and `team register`
    // refuses the seat at its prompt (src/commands/register.ts, the screen refusal), so the
    // registry's signing triple is a declaration from launch, not a reading. The row names it
    // as one; a seat with no registry record carries the same declared-unread marking.
    writeFileSync(file, example.replace(
      /  - role: reviewer\n    name: grok-acme\n(?:    [^\n]*\n)+/,
      '  - role: implementer\n' +
      '    name: cursor-acme\n' +
      '    cli: cursor\n' +
      '    vendor: google\n' +
      '    model: Gemini\n' +
      '    version: "4 Argon"\n' +
      '    launch: cursor-agent --model gemini-4-argon-high\n',
    ));
    approveOnDisk();
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['cursor-acme'] = {
        stage: 'ready',
        pane: 'w10:p1',
        workspace: 'w10',
        launched: { shell: 400, cli: [401] },
      };
    });
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    sources.home = home;
    registerAgent(home, {
      name: 'cursor-acme',
      signing: { model: 'Gemini', version: '4 Argon', role: 'implementer' },
      lab: 'google',
      cli: 'cursor',
      launcher: null,
      launch: 'cursor-agent --model gemini-4-argon-high',
      reach: {
        team: teamIdOf(dir),
        seat: 'cursor-acme',
        session: 'acme-web',
        pane: 'w10:p1',
        address: null,
        agent_session: null,
      },
      mcp: [],
      skills: [],
      lifecycle: 'running',
      by: 'team up',
    });
    live = {
      ...built(),
      agents: [...built().agents, agent('cursor-acme', 'w10', 'idle', 'cursor')],
      workspaces: [...built().workspaces, { id: 'w10', label: 'cursor' }],
      screens: { ...built().screens, 'w10:p1': CURSOR_UNKNOWN },
      processes: { 'w10:p1': { shell: 400, foreground: [401] } },
    };
    const { out } = await status();
    expect(out).toMatch(/cursor-acme\s+ready: screen not recognised\s+gemini 4 argon \(declared, unread\)/);
    expect(out).toContain('cursor-acme: its screen shows no model; the registry declares gemini 4 argon, and the screen reading is unread');
    // No drift is claimed from an unread screen; the seat's only difference is the rules file
    // every seat in this fixture lacks under the home read.
    expect(out).not.toContain('difference: cursor-acme: running');
    // The control: a seat with no registry record carries the same declared-unread marking —
    // the declared display, never a reading, and never the bare marker either.
    expect(out).toMatch(/codex-acme\s+ready, parked\s+GPT-6 Sol \(declared, unread\)\s+w2:p1/);
    const doc = JSON.parse((await status('--json')).out);
    expect(doc.rows.find((row: { name: string }) => row.name === 'cursor-acme')).toMatchObject({
      state: 'idle (screen not recognised)',
      state_text: 'ready: screen not recognised',
      model: 'gemini 4 argon (declared, unread)',
      pane: 'w10:p1',
    });
    // The document carries the same wording for both branches, unregistered seats included.
    expect(doc.rows.find((row: { name: string }) => row.name === 'codex-acme')).toMatchObject({
      model: 'GPT-6 Sol (declared, unread)',
      pane: 'w2:p1',
    });
  });
});

// A pane is its seat only while the process team launched is still in it. Each case records a
// launch for codex-acme and hands the comparison one process-info reading for its pane.
describe('a pane that no longer holds the process team launched', () => {
  const GONE_REPAIR = '  repair: team up\n';

  function recordCodex(patch: Record<string, unknown> = {}) {
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['codex-acme'] = {
        stage: 'ready',
        pane: 'w2:p1',
        workspace: 'w2',
        launched: { shell: 400, cli: [401] },
        ...patch,
      };
    });
  }

  test('gone: the table cell, the difference, the repair and the JSON row', async () => {
    recordCodex();
    // The CLI ended, or the session was restored: the pane's own shell is what is left in front.
    live = { ...built(), processes: { 'w2:p1': { shell: 400, foreground: [400] } } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toMatch(/codex-acme\s+exited\s+GPT-6 Sol\s+w2:p1/);
    expect(out).toContain(
      'difference: codex-acme: its pane runs no CLI (the CLI ended or the session was restored)\n' + GONE_REPAIR,
    );
    // `team up` admits a lead: the difference is one the lead repairs, not one counted for the
    // owner.
    expect(out).toContain('1 difference\n');
    expect(out).not.toContain('for the owner');
    const doc = JSON.parse((await status('--json')).out);
    // The comparison's own 'exited' is a certainty: the reading is done, from the process,
    // even while herdr still lists the agent in the pane.
    expect(doc.rows.find((row: { name: string }) => row.name === 'codex-acme')).toEqual({
      name: 'codex-acme',
      reach: 'native',
      state: 'missing',
      state_text: 'exited',
      seat_condition: { state: 'exited', reason: null, reason_text: null, since: null },
      seat_state: 'done',
      seat_state_source: 'process',
      seat_wake: TYPED_WAKE,
      model: 'GPT-6 Sol',
      pane: 'w2:p1',
    });
  });

  test('two status reads keep the recorded exit time, or null when no exit time was recorded', async () => {
    const shown = built();
    const pane = paneOf(shown, 'codex-acme');
    for (const since of [null, '2026-10-03T14:08:00.000Z']) {
      recordCodex(since === null ? {} : { exit: {
        episode: `exit_${'a'.repeat(24)}`, at: since, observed_at: since, source: 'launch',
        pane, code: 0, signal: null, last_screen: [], intentional: false,
        cli_at_launch: null, cli_at_exit: null,
      } });
      live = { ...shown, processes: { [pane]: { shell: 400, foreground: [400] } } };
      const readings = [];
      for (const elapsed of [0, 1_000]) {
        const io = testIo(dir, { kind: 'owner' });
        expect(await runStatus(['--file', file, '--json'], io, {
          ...sources, now: () => new Date(NOW.getTime() + elapsed),
        })).toBe(1);
        const row = JSON.parse(io.out).rows.find((one: { name: string }) => one.name === 'codex-acme');
        readings.push({ text: row.state_text, since: row.seat_condition.since });
      }
      const expected = { text: since === null ? 'exited' : `exited since ${since}`, since };
      expect(readings).toEqual([expected, expected]);
    }
  });

  // herdr's own resume after a restart puts a new process in the pane: while it runs the seat's
  // own CLI it is the seat, read where it stands, and its model is checked against the file.
  test('replaced by the seat\'s own CLI: the seat is read, and its model is checked', async () => {
    recordCodex();
    live = {
      ...built(),
      processes: { 'w2:p1': { shell: 400, foreground: [500] } },
      screens: { ...built().screens, 'w2:p1': codexScreen('idle') },
    };
    const readable = await status();
    expect(readable.code).toBe(1);
    expect(readable.out).toMatch(/codex-acme\s+ready, parked\s+GPT Terra 5\.6 \(file: GPT-6 Sol\)\s+w2:p1/);
    expect(readable.out).toContain('difference: codex-acme: running GPT Terra 5.6');
    expect(readable.out).not.toContain('not the one team launched');
    live = { ...built(), processes: { 'w2:p1': { shell: 400, foreground: [500] } } };
    const unread = await status();
    expect(unread.out).toMatch(/codex-acme\s+ready, parked\s+GPT-6 Sol \(declared, unread\)\s+w2:p1/);
    expect(unread.out).not.toContain('difference: codex-acme');
  });

  test('replaced by another CLI than the seat\'s: unknown, never idle, never under the declared model', async () => {
    recordCodex();
    // herdr reports Claude Code in the pane the Codex seat recorded: a program team did not
    // launch, and not the seat's CLI.
    const agents = built().agents.map((one) => (one.name === 'codex-acme' ? { ...one, agent: 'claude' } : one));
    live = { ...built(), agents, processes: { 'w2:p1': { shell: 400, foreground: [500] } } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toMatch(/codex-acme\s+unknown\s+-\s+w2:p1/);
    expect(out).not.toMatch(/codex-acme\s+ready/);
    expect(out).toContain(
      'difference: codex-acme: its pane holds a process this record cannot tie to the launch\n' +
        '  repair: look at the pane\n',
    );
    const doc = JSON.parse((await status('--json')).out);
    // A pane running another CLI is not the seat's process, and herdr's idle word about
    // whatever runs there is not the seat's. It is untrusted: the reading is TeamCLI's own
    // records or nothing, and this record carries no trace — unknown, and past the blind
    // threshold the stale record is blind, which counts as not working.
    expect(doc.rows.find((row: { name: string }) => row.name === 'codex-acme')).toEqual({
      name: 'codex-acme',
      reach: 'native',
      state: 'restored, not launched by team',
      state_text: 'unknown',
      seat_condition: { state: 'unknown', reason: null, reason_text: null, since: null },
      seat_state: 'unknown',
      seat_state_source: 'none',
      seat_wake: TYPED_WAKE,
      blind: true,
      model: '-',
      pane: 'w2:p1',
    });
  });

  test('a matching agent session is the seat, not a repair that names team up', async () => {
    recordCodex({ agent_session: 'kept' });
    const agents = built().agents.map((one) => one.name === 'codex-acme' ? { ...one, session: 'kept' } : one);
    live = { ...built(), agents, processes: { 'w2:p1': { shell: 500, foreground: [501] } } };
    const { out } = await status();
    expect(out).not.toContain('restored');
    expect(out).not.toContain('codex-acme: its pane holds a process this record cannot tie to the launch');
    expect(out).not.toContain('difference: codex-acme');
    expect(out).toMatch(/codex-acme\s+ready/);
  });

  // The registry record's own binding is the proof of continuity where a seat has one: a state
  // written before the session was recorded names none, and the pane is still recognized. A
  // record that is not this seat's own — another session, another CLI — refuses, and the state
  // copy that would have agreed is never allowed to overrule it.
  describe('the registry record proves the pane', () => {
    afterEach(() => {
      delete sources.home;
    });

    /** The pane scene every case here shares: `codex-acme`'s recorded launch, and a process in
     *  its pane that is not the launched one, under the session herdr reports. */
    function replacedPane(liveSession: string) {
      return built().agents.map((one) => one.name === 'codex-acme' ? { ...one, session: liveSession } : one);
    }

    function registerRecord(fields: { cli?: string; agentSession: string }) {
      const home = join(dir, 'home');
      mkdirSync(home, { recursive: true });
      sources.home = home;
      registerAgent(home, {
        name: 'codex-acme',
        signing: { model: 'GPT Sol', version: '6', role: 'builder' },
        lab: 'openai',
        cli: fields.cli ?? 'codex',
        launcher: null,
        launch: 'codex -m gpt-6-sol -c model_reasoning_effort=high',
        reach: {
          team: teamIdOf(dir),
          seat: 'codex-acme',
          session: 'acme-web',
          pane: 'w2:p1',
          address: null,
          agent_session: fields.agentSession,
        },
        mcp: [],
        skills: [],
        lifecycle: 'running',
        by: 'team up',
      });
    }

    test('the state naming no session is recognized from the record alone', async () => {
      recordCodex();
      registerRecord({ agentSession: 'kept' });
      live = {
        ...built(),
        agents: replacedPane('kept'),
        processes: { 'w2:p1': { shell: 500, foreground: [501] } },
      };
      const { out } = await status();
      expect(out).not.toContain('restored');
      // The home turns the rules-file reading on, so other differences may appear; what must not
      // is one tying this pane to the launch.
      expect(out).not.toContain('difference: codex-acme: its pane holds a process this record cannot tie to the launch');
      expect(out).toMatch(/codex-acme\s+ready/);
    });

    test('a state copy that agrees with the pane does not overrule a record that disagrees', async () => {
      // The state says `kept`, which is what herdr reports; the record says `other`. The two
      // team-owned records disagree, so nothing ties the pane to the launch.
      recordCodex({ agent_session: 'kept' });
      registerRecord({ agentSession: 'other' });
      live = {
        ...built(),
        agents: replacedPane('kept'),
        processes: { 'w2:p1': { shell: 500, foreground: [501] } },
      };
      const { out } = await status();
      expect(out).toMatch(/codex-acme\s+unknown\s+-\s+w2:p1/);
      expect(out).toContain('difference: codex-acme: its pane holds a process this record cannot tie to the launch');
    });

    test('a record that ran another CLI refuses, even under a state copy that agrees', async () => {
      recordCodex({ agent_session: 'kept' });
      registerRecord({ agentSession: 'kept', cli: 'claude-code' });
      live = {
        ...built(),
        agents: replacedPane('kept'),
        processes: { 'w2:p1': { shell: 500, foreground: [501] } },
      };
      const { out } = await status();
      expect(out).toMatch(/codex-acme\s+unknown\s+-\s+w2:p1/);
      expect(out).toContain('difference: codex-acme: its pane holds a process this record cannot tie to the launch');
    });
  });

  test('a restored launcher is named, and nothing starts the seat', async () => {
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['deepseek-acme'] = {
        stage: 'ready',
        pane: 'w3:p1',
        workspace: 'w3',
        launched: { shell: 400, cli: [401] },
        agent_session: 'kept',
      };
    });
    const agents = built().agents.map((one) => one.name === 'deepseek-acme' ? { ...one, session: 'kept' } : one);
    live = { ...built(), agents, processes: { 'w3:p1': { shell: 500, foreground: [501] } } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).not.toMatch(/deepseek-acme\s+unknown/);
    // An ordinary seat is repaired seat by seat, never by stopping the whole team.
    expect(out).toContain(
      'difference: deepseek-acme: its launch line starts a launcher, and the process in its pane is not the one team launched\n' +
        '  repair: team restart deepseek-acme\n' +
        "  who: the team's lead\n",
    );
    expect(out).not.toContain('team down, then team up');
    expect(out).not.toContain('repair: team up\n');
  });

  test('a launcher the record cannot tie names the model and the restart', async () => {
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['deepseek-acme'] = {
        stage: 'ready',
        pane: 'w3:p1',
        workspace: 'w3',
        launched: { shell: 400, cli: [401] },
      };
    });
    live = {
      ...built(),
      processes: { 'w3:p1': { shell: 400, foreground: [500] } },
      screens: { ...built().screens, 'w3:p1': claudeScreen('Opus 5.5') },
    };
    const { out } = await status();
    expect(out).toMatch(/deepseek-acme\s+unknown\s+-\s+w3:p1/);
    // The registry signing is authoritative; the pane's Claude Code footer is the running model.
    expect(out).toContain(
      'difference: deepseek-acme runs Claude Opus 5.5; the file says DeepSeek V4.1 Flash; its launch line starts a launcher; the process in its pane is not the one team launched\n' +
        // The same pane the state recorded: `--abandon` is the restart that runs here.
        '  repair: team restart deepseek-acme --abandon\n' +
        "  who: the team's lead\n",
    );
    expect(out).not.toContain('team down, then team up');
    expect(out).toContain('deepseek-acme runs Claude Opus 5.5');
    expect(out).not.toContain('repair: look at the pane\n');
    expect(out).not.toContain('repair: team up\n');
  });

  test('a lead whose launcher the record cannot tie draws the note, never a restart', async () => {
    // The live state: the lead's record holds the launch but no agent session, so this pane is
    // not tied to it, and the launch line starts a launcher.
    writeFileSync(file, example.replace('    launch: claude --model claude-opus-5-5', '    launch: team-claude'));
    approveOnDisk();
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['claude-coordinator-acme'] = {
        stage: 'ready',
        pane: 'w1:p1',
        workspace: 'w1',
        launched: { shell: 400, cli: [401] },
      };
    });
    live = { ...built(), processes: { 'w1:p1': { shell: 400, foreground: [500] } } };
    const { out } = await status();
    expect(out).toMatch(/claude-coordinator-acme\s+unknown\s+-\s+w1:p1/);
    // A lead's own seat is never restarted alone: the reading is a note, and no repair stops
    // the team.
    expect(out).toContain('note: claude-coordinator-acme: started by a launcher; team cannot tell its process from the one it launched\n');
    expect(out).not.toContain('difference: claude-coordinator-acme: its launch line starts a launcher');
    expect(out).not.toContain('difference: claude-coordinator-acme runs');
    expect(out).not.toContain('team restart claude-coordinator-acme');
    expect(out).not.toContain('team down, then team up');
  });

  test('a lead resumed by herdr on another model names the drift, never a restart of the team', async () => {
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['claude-coordinator-acme'] = {
        stage: 'ready',
        pane: 'w1:p1',
        workspace: 'w1',
        launched: { shell: 400, cli: [401] },
      };
    });
    live = {
      ...built(),
      processes: { 'w1:p1': { shell: 400, foreground: [500] } },
      screens: { ...built().screens, 'w1:p1': claudeScreen('Opus 4.6') },
    };
    const { out } = await status();
    expect(out).toMatch(/claude-coordinator-acme\s+working\s+Claude Opus 4\.6 \(file: Claude Opus 5\.5\)\s+w1:p1/);
    expect(out).toContain('difference: claude-coordinator-acme: running Claude Opus 4.6');
    expect(out).not.toContain('team restart claude-coordinator-acme');
    expect(out).not.toContain('not the one team launched');
  });

  test('gone with no agent listed: its pane is read, not called a missing seat', async () => {
    recordCodex();
    // The name went from herdr's agent list with the CLI. Its recorded pane still stands, and the
    // shell in it is read: this is the launch that ended, not a seat a rename could put right.
    live = {
      ...built(),
      agents: built().agents.filter((one) => one.name !== 'codex-acme'),
      processes: { 'w2:p1': { shell: 400, foreground: [400] } },
    };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toMatch(/codex-acme\s+exited\s+GPT-6 Sol\s+w2:p1/);
    expect(out).toContain(
      'difference: codex-acme: its pane runs no CLI (the CLI ended or the session was restored)\n' + GONE_REPAIR,
    );
    expect(out).not.toContain('codex-acme is in the file and is not running');
  });

  test('replaced with no agent listed: the pane is not renamed into a seat', async () => {
    recordCodex();
    // A stranger runs in the recorded pane under no name of the file's: before, this pane was a
    // stray to rename into the seat. It is not the seat, and it is not ours to name.
    live = {
      ...built(),
      agents: [
        ...built().agents.filter((one) => one.name !== 'codex-acme'),
        agent('stranger', 'w2', 'idle', 'codex'),
      ],
      processes: { 'w2:p1': { shell: 400, foreground: [500] } },
    };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toMatch(/codex-acme\s+unknown\s+-\s+w2:p1/);
    // The proof names why it cannot adopt the pane: another agent owns it, and the repair is to
    // look — never a rename into the seat and never `team up`.
    expect(out).toContain(
      'difference: codex-acme: its pane is named stranger; team never adopts a pane another seat owns\n' +
        '  repair: look at the pane\n',
    );
    expect(out).not.toContain('repair: team up\n');
    expect(out).not.toContain('is named "stranger"');
    expect(out).not.toContain('agent rename');
  });

  test('a reading herdr cannot give keeps today: the seat reads as it did before', async () => {
    recordCodex();
    live = { ...built(), processes: { 'w2:p1': null } };
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toMatch(/codex-acme\s+ready, parked/);
    expect(out).not.toContain('its pane runs no CLI');
  });

  test('a ready seat with no process identity whose pane is a shell names abandon, then up', async () => {
    // 0.2.1 wrote the seat ready and named its pane, and never the process. The multiplexer
    // restored that pane as a shell. `up` will not relaunch it, so the repair is not `team up`.
    recordCodex({ launched: undefined });
    live = { ...built(), processes: { 'w2:p1': { shell: 400, foreground: [400] } } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toMatch(/codex-acme\s+exited\s+GPT-6 Sol\s+w2:p1/);
    expect(out).toContain(
      'difference: codex-acme: its pane runs no CLI and its process was never recorded\n' +
        '  repair: team remove codex-acme --abandon, then team up\n',
    );
    expect(out).not.toContain('repair: team up');
    expect(out).not.toMatch(/codex-acme\s+idle/);
  });

  test('a launch left on a shell with no process identity is not told that team up resumes it', async () => {
    recordCodex({ launched: undefined, stage: 'launched' });
    live = { ...built(), processes: { 'w2:p1': { shell: 400, foreground: [400] } } };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain('repair: team remove codex-acme --abandon, then team up');
    expect(out).not.toContain('it resumes the launch');
    expect(out).not.toContain('repair: team up');
  });

  test('a shell in the recorded pane, with no agent listed and no identity, is not a seat team up starts', async () => {
    recordCodex({ launched: undefined });
    live = {
      ...built(),
      agents: built().agents.filter((one) => one.name !== 'codex-acme'),
      processes: { 'w2:p1': { shell: 400, foreground: [400] } },
    };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain(
      'difference: codex-acme: its pane runs no CLI and its process was never recorded\n' +
        '  repair: team remove codex-acme --abandon, then team up\n',
    );
    expect(out).not.toContain('codex-acme is in the file and is not running');
    expect(out).not.toContain('repair: team up');
  });

  test('a model mismatch on a seat with no process identity names abandon, not remove --keep', async () => {
    recordCodex({ launched: undefined });
    live = {
      ...built(),
      processes: { 'w2:p1': { shell: 400, foreground: [401] } },
      screens: { ...built().screens, 'w2:p1': codexScreen('idle') },
    };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain('codex-acme: running GPT Terra 5.6 medium, file says GPT-6 Sol; its process was never recorded');
    expect(out).toContain('repair: team remove codex-acme --abandon, then team up');
    expect(out).not.toContain('team remove codex-acme --keep');
    expect(out).not.toContain('repair: team up');
  });

  test('a lead whose record has no process identity and whose screen is another model names down --abandon', async () => {
    updateState(join(dir, '.agents'), (state) => {
      const session = (state.sessions['acme-web'] ??= emptySession());
      session.seats['claude-coordinator-acme'] = { stage: 'ready', pane: 'w1:p1', workspace: 'w1' };
    });
    live = {
      ...built(),
      processes: { 'w1:p1': { shell: 10, foreground: [11] } },
      screens: { 'w1:p1': claudeScreen('Fable 5.1') },
    };
    const { code, out } = await status();
    expect(code).toBe(1);
    expect(out).toContain(
      'claude-coordinator-acme: running Claude Fable 5.1, file says Claude Opus 5.5; its process was never recorded',
    );
    expect(out).toContain('repair: team down --abandon, then team up');
    expect(out).not.toContain('team remove claude-coordinator-acme');
    expect(out).not.toContain('repair: team up');
  });

  test('a model mismatch on the process team launched still names remove --keep', async () => {
    recordCodex();
    live = {
      ...built(),
      processes: { 'w2:p1': { shell: 400, foreground: [401] } },
      screens: { ...built().screens, 'w2:p1': codexScreen('idle') },
    };
    const { out } = await status();
    expect(out).toContain('codex-acme: running GPT Terra 5.6 medium, file says GPT-6 Sol');
    expect(out).toContain('team remove codex-acme --keep, then team add codex-acme');
    expect(out).not.toContain('--abandon');
  });
});

describe('the status line of Claude Code', () => {
  test('a provider wrapper with only a cut footer reports the visible family and unread version', async () => {
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    const rule = '─'.repeat(48);
    live = { ...shown, screens: { ...shown.screens, [pane]: `${rule}\n❯ \n${rule}\n  main · /synthetic/project · deepseek-flas…\n` } };
    const { code, out } = await status();
    expect(out).toContain('screen shows deepseek-flas…; version unread');
    expect(out).not.toContain('difference: deepseek-acme: running');
    expect(code).toBe(0);
  });

  test('a complete contradictory wrapper footer is a measured status difference', async () => {
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    const rule = '─'.repeat(48);
    live = { ...shown, screens: { ...shown.screens, [pane]: `${rule}\n❯ \n${rule}\n  main · /synthetic/project · deepseek-v4.2-flash\n` } };
    const { code, out } = await status();
    expect(out).toContain('difference: deepseek-acme: running deepseek v4.2.flash');
    expect(code).toBe(1);
  });

  test('a direct CLI provider footer is read even without a registry record', async () => {
    writeFileSync(file, example.replace('launch: team-deepseek', 'launch: claude'));
    approveOnDisk();
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    const rule = '─'.repeat(48);
    live = { ...shown, screens: { ...shown.screens, [pane]: `${rule}\n❯ \n${rule}\n  main · /synthetic/project · deepseek-v4.2-flash\n` } };
    const { code, out } = await status();
    expect(out).toContain('difference: deepseek-acme: running deepseek v4.2.flash');
    expect(code).toBe(1);
  });

  test('is read from a real screen', () => {
    const screen = `❯\n${'─'.repeat(40)}\n  main · …/floor/docs · Opus 5.5 · S: $5.8 ⣿⣄⣀⣀⣀ 24% · L: 20% (2h6m) · W: 12% (+13.3%) (125h26m)\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents\n`;
    expect(runningModel('claude-code', screen)).toEqual({ model: 'Claude Opus', version: '5.5' });
  });
  test('is unread when the screen doesn\'t show it, and for a CLI without a normalisation', () => {
    expect(runningModel('claude-code', 'Do you want to proceed?\n1. Yes\n')).toBeNull();
    expect(runningModel('codex', 'GPT-6-Sol high')).toBeNull();
    expect(runningModel('antigravity', 'Do you trust the contents of this project?\n> Yes, I trust this folder\n')).toBeNull();
  });
  test('is read from an Antigravity screen', () => {
    const screen = 'Antigravity CLI\n? for shortcuts               Gemini 3.8 Flash · high\n';
    expect(runningModel('antigravity', screen)).toEqual({ model: 'Gemini Flash', version: '3.8' });
  });
});

describe('the rules files of message seats', () => {
  // The check needs a home the store lives in; the shared sources above set none, which reads
  // as no store at all. These tests give it one under the temp root, as the shipped command
  // gives the owner's.
  let home: string;
  beforeEach(() => {
    home = join(dir, 'home');
    mkdirSync(home);
    // The store already lives in this home, so `team`'s per-user state root is there with it.
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    sources.home = home;
  });
  afterEach(() => {
    delete sources.home;
  });

  const teamOf = (): TeamFile => {
    const parsed = validateTeamFile(example);
    if (!parsed.ok) throw new Error('the example fixture does not validate');
    return parsed.team;
  };
  const writeAll = (team: TeamFile, edit?: (seat: Seat, text: string) => string) => {
    for (const seat of team.seats) {
      if (seat.stopped) continue;
      const delivery = rulesOf(team, seat, dir);
      const text = edit ? edit(seat, delivery) : delivery;
      // Planted through the same resolution the check reads: the approval in force, not the
      // live file's project name.
      if (rulesFilePathOf(standing, seat.name, dir, home) === null) throw new Error('the fixture seat name must be typeable');
      const written = writeRulesFile(standing, seat.name, dir, home, text, rulesFileHash(text));
      if (!written.ok) throw new Error('the rules file did not write');
    }
  };

  test('a team whose files hold the file\'s rules reads clean', async () => {
    writeAll(teamOf());
    const { code, out } = await status();
    expect(out).toContain('no differences');
    expect(code).toBe(0);
  });

  test('a file that differs from the team file\'s rules is a difference a grant holder repairs with reload', async () => {
    writeAll(teamOf(), (seat) => (seat.cli === 'codex' ? 'other rules entirely' : rulesOf(teamOf(), seat, dir)));
    const { code, out } = await status();
    expect(out).toContain("codex-acme: its rules file differs from the team file's rules");
    expect(out).toContain('repair: team reload codex-acme');
    // The repair names `team reload`, a grant scope: the owner or an approved grant holder may
    // run it, and no `owner: true` narrows the row to the owner alone — the summary does not
    // count it among the owner's differences.
    expect(out).toContain('1 difference\n');
    expect(out).not.toContain('for the owner');
    expect(code).toBe(1);
  });

  test('a missing file is a difference, and a mode wider than 0600 is one too', async () => {
    writeAll(teamOf());
    const seatPath = rulesFilePathOf(standing, 'codex-acme', dir, home);
    if (seatPath === null) throw new Error('the fixture seat name must be typeable');
    rmSync(seatPath, { force: true });
    const missing = await status();
    expect(missing.out).toContain('codex-acme: its rules file is missing');
    expect(missing.code).toBe(1);
    writeAll(teamOf());
    chmodSync(seatPath, 0o644);
    const wide = await status();
    expect(wide.out).toContain('codex-acme: its rules file has mode 0644, not 0600');
    expect(wide.code).toBe(1);
  });
});

describe('dev mode: the approval and override state lines are quiet notes', () => {
  // A home, because the overrides live in the approval store and the policy chain is signed
  // there: no home is a test that stands in for no store at all, and neither is read.
  let home: string;
  beforeEach(() => {
    home = join(dir, 'home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
    sources.home = home;
  });
  afterEach(() => {
    delete sources.home;
  });

  /** The chain value the quiet count reads: a signed team-level `dev-mode`, the shape `team
   *  policy set` writes. Once it governs, `TEAMCLI_DEV_MODE` is ignored — the variable alone is
   *  not the reading. */
  function setDevMode(value: 'on' | 'off'): void {
    const written = writePolicySet(home, { level: 'team', target: dir, teamRoot: dir, name: 'dev-mode', value }, { now: NOW });
    if (!written.ok) throw new Error(written.why);
  }

  async function statusDev() {
    const io = testIo(dir, { kind: 'owner' });
    const code = await runStatus(['--file', file], io, sources);
    return { code, out: io.out, err: io.err };
  }

  test('a refused record is one quiet note under a governing on, and no repair waits on an approval', async () => {
    // One seat not running: a `team add` repair `orderAndAnnotateDifferences` would mark
    // `(after: …)` while the refused record stands.
    live = { ...built(), agents: built().agents.filter((one) => one.name !== 'deepseek-acme') };
    standing = { kind: 'refused', why: REFUSED_WHY };

    const forced = await status();
    expect(forced.out).toContain(`difference: ${REFUSED_WHY}`);
    expect(forced.out).toContain('  repair: the live file is what the commands read');
    expect(forced.out).toContain('repair: team restart deepseek-acme (after: the live file is what the commands read)');

    setDevMode('on');
    const dev = await statusDev();
    expect(dev.out).toContain(`note: ${REFUSED_WHY}; dev mode does not compare it`);
    expect(dev.out).not.toContain(`difference: ${REFUSED_WHY}`);
    // No approval row, so nothing waits on one: the annotation goes with it.
    expect(dev.out).toContain('repair: team restart deepseek-acme\n');
    expect(dev.out).not.toContain('(after: the live file is what the commands read)');
  });

  test('overrides drift is one counted note under dev mode, and its rows are not differences', async () => {
    const parsed = validateTeamFile(example);
    if (!parsed.ok) throw new Error('the example fixture does not validate');
    const path = overridesPath(parsed.team.project, dir, home);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `format: 1
profiles:
  claude-code:
    screen:
      permission:
        - any: ['Owner dialog']
`);

    const forced = await status();
    expect(forced.out).toContain('difference: the overrides differ from the stored copy: `overrides` changed');
    expect(forced.out).toContain('  who: the owner');

    setDevMode('on');
    const dev = await statusDev();
    expect(dev.out).toContain('note: 1 override difference; dev mode does not compare them');
    expect(dev.out).not.toContain('difference: the overrides differ from the stored copy');
  });

  test('a governing off retires the variable: the state row stays a difference under TEAMCLI_DEV_MODE=1', async () => {
    standing = { kind: 'refused', why: REFUSED_WHY };
    setDevMode('off');
    const io = testIo(dir, { kind: 'owner' });
    io.env.TEAMCLI_DEV_MODE = '1';
    const code = await runStatus(['--file', file], io, sources);
    expect(io.out).toContain(`difference: ${REFUSED_WHY}`);
    expect(io.out).not.toContain('dev mode does not compare it');
    expect(code).toBe(1);
  });
});

describe('team status and the owner-signed security profile', () => {
  const raw = (key: import('node:crypto').KeyObject) => {
    const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
    return `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
  };
  async function withProfile(profile: 'strict' | 'relaxed' | null, tamper = false) {
    const { generateKeyPairSync, sign } = await import('node:crypto');
    const { registerOwnerSeat } = await import('../src/client/owner-seat.ts');
    const { proposeSecurityProfile, signSecurityProfile, securityProfilePath } = await import('../src/security/profile.ts');
    const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
    const store = {
      name: 'fake', available: () => true,
      create: (l: string) => { const p = generateKeyPairSync('ec', { namedCurve: 'P-256' }); keys.set(l, p); return { ok: true as const, publicKey: raw(p.publicKey) }; },
      publicKey: (l: string) => (keys.has(l) ? { ok: true as const, publicKey: raw(keys.get(l)!.publicKey) } : { ok: false as const, why: 'no key' }),
      sign: (l: string, m: Buffer) => ({ ok: true as const, signature: sign('sha256', m, { key: keys.get(l)!.privateKey, dsaEncoding: 'der' }).toString('hex') }),
      pinSet: () => ({ ok: true as const }), pinGet: () => ({ ok: false as const, why: 'none' }),
    };
    const home = join(dir, 'home');
    mkdirSync(join(home, '.config', 'team'), { recursive: true });
    if (profile !== null) {
      registerOwnerSeat(home, { team: 'floor', signer: 'mac' }, store);
      proposeSecurityProfile(home, { profile, days: 7, reason: 'test' }, NOW);
      if (!signSecurityProfile(home, store, undefined, NOW).ok) throw new Error('not signed');
      if (tamper) {
        const path = securityProfilePath(home);
        writeFileSync(path, readFileSync(path, 'utf8').replace('"reason": "test"', '"reason": "edited"'));
      }
    }
    const io = testIo(dir, { kind: 'owner' });
    const code = await runStatus(['--file', file, '--json'], io, { ...sources, home, ownerSeatStore: store });
    return { code, notes: (JSON.parse(io.out) as { notes: string[] }).notes };
  }

  test('no record: no profile line (strict is the quiet default)', async () => {
    expect((await withProfile(null)).notes.some((n) => /security profile/i.test(n))).toBe(false);
  });
  test('relaxed: a loud line naming the rules and the expiry', async () => {
    const { notes } = await withProfile('relaxed');
    expect(notes.find((n) => n.startsWith('SECURITY PROFILE: RELAXED: 5 rules relaxed'))).toContain('until 2026-');
  });
  test('strict signed: a quiet strict line', async () => {
    expect((await withProfile('strict')).notes.some((n) => /^security profile: strict \(signed by mac/.test(n))).toBe(true);
  });
  test('a tampered record: strict, and the line says why', async () => {
    const { notes } = await withProfile('relaxed', true);
    expect(notes.find((n) => n.startsWith('security profile: strict (the security-profile record does not count'))).toBeDefined();
    expect(notes.some((n) => n.startsWith('SECURITY PROFILE: RELAXED'))).toBe(false);
  });
});

test.each(['question', 'confirmation'] as const)('a resolved %s owner wait clears at a fresh ready prompt', async (classification) => {
  const shown = built();
  const pane = paneOf(shown, 'deepseek-acme');
  live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
  updateState(join(dir, '.agents'), (state) => {
    state.sessions['acme-web']!.seats['deepseek-acme'] = {
      stage: 'launched', pane, workspace: pane.split(':')[0], cli: 'claude-code',
      waiting: { state: 'waiting-owner', classification },
    };
  });
  const { out } = await status();
  expect(out).not.toContain(`waiting for owner (${classification})`);
  expect(out).toContain('recorded wait');
});

test('a resolved question wait stays clear while the next turn runs', async () => {
  const shown = built(); const pane = paneOf(shown, 'deepseek-acme');
  const frame = readFileSync(new URL('./fixtures/claude-code/2.1.302/working.txt', import.meta.url), 'utf8');
  live = { ...shown, screens: { ...shown.screens, [pane]: frame } };
  updateState(join(dir, '.agents'), (state) => {
    state.sessions['acme-web']!.seats['deepseek-acme'] = { stage: 'launched', pane,
      waiting: { state: 'waiting-owner', classification: 'question' } };
  });
  const { out } = await status();
  expect(out).not.toContain('waiting for owner (question)');
});
test.each(['question-sent-recovery', 'trust-sent-recovery'] as const)('a ready prompt preserves %s', async (stateName) => {
  const shown = built(); const pane = paneOf(shown, 'deepseek-acme');
  live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
  updateState(join(dir, '.agents'), (state) => {
    state.sessions['acme-web']!.seats['deepseek-acme'] = { stage: 'launched', pane,
      waiting: { state: stateName, classification: stateName === 'question-sent-recovery' ? 'question' : 'trust' } };
  });
  const { out } = await status();
  expect(out).toContain('recovery required');
});

test('a recorded question wait remains while the captured MCP approval is still visible', async () => {
  const shown = built(); const pane = paneOf(shown, 'deepseek-acme');
  const frame = readFileSync(new URL('./fixtures/claude-code/2.1.346/mcp-project-approval.txt', import.meta.url), 'utf8');
  live = { ...shown, screens: { ...shown.screens, [pane]: frame } };
  updateState(join(dir, '.agents'), (state) => {
    state.sessions['acme-web']!.seats['deepseek-acme'] = { stage: 'launched', pane,
      waiting: { state: 'waiting-owner', classification: 'question' } };
  });
  const { out } = await status();
  expect(out).toContain('waiting for owner (question)');
});
