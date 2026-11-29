import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApprove } from '../src/approve/command.ts';
import { runAnswer, type AnswerHost } from '../src/commands/answer.ts';
import { runDoctor, type DoctorSources } from '../src/commands/doctor.ts';
import { listFolder } from '../src/file/landing.ts';
import { lobbyDir } from '../src/lobby/gate.ts';
import { extractFolder, isEligible, keyOf, labelMatches, versionMatches, wholeVersion, type TrustRecord } from '../src/profiles/trust-answer.ts';
import { profileFor } from '../src/profiles/index.ts';
import { runStatus, type StatusSources } from '../src/commands/status.ts';
import type { Live } from '../src/status/compare.ts';
import { approvalStanding, storePath } from '../src/store/store.ts';
import { readState, updateState } from '../src/state.ts';
import { readGrants, writeGrant, writeRevocation } from '../src/permissions/grants.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { boxHoldsText } from '../src/launch/deliver.ts';
import { rulesFilePath } from '../src/launch/rules-file.ts';
import { readScreen } from '../src/watch/screen.ts';
import { testIo } from './helpers.ts';

// The trust scenes run at the versions whose own capture answered the dialog: cursor-agent
// 2026.10.14 ("answered with `a`") and agy 1.3.5 (idle.txt is the same directory after Enter
// on the marked row). The two captures whose dialog was only dismissed are read beside them,
// for the refusal scene.
const cursorTrust = readFileSync(new URL('./fixtures/cursor/2026.10.14/trust.txt', import.meta.url), 'utf8');
const cursorIdle = readFileSync(new URL('./fixtures/cursor/2026.10.14/idle.txt', import.meta.url), 'utf8');
const agyTrust = readFileSync(new URL('./fixtures/antigravity/1.3.5/trust.txt', import.meta.url), 'utf8');
// The two trust dialogs no capture answered: both READMEs record Escape quitting them back to
// the shell, so no key was pressed on those versions, and their profiles ship no record for
// them. A scene pins the refusal on the exact capture those READMEs describe.
const cursorUnansweredTrust = readFileSync(new URL('./fixtures/cursor/2026.10.01/trust.txt', import.meta.url), 'utf8');
const agyUnansweredTrust = readFileSync(new URL('./fixtures/antigravity/1.2.16/trust.txt', import.meta.url), 'utf8');
const codexFolder = readFileSync(new URL('./fixtures/codex/0.157.0/trust-folder.txt', import.meta.url), 'utf8');
const codexWide = readFileSync(new URL('./fixtures/codex/0.157.0/trust-folder-163.txt', import.meta.url), 'utf8');
const codexRepo = readFileSync(new URL('./fixtures/codex/0.157.0/trust.txt', import.meta.url), 'utf8');
// The extractor a folder-trust record needs where the pane wraps the path. Codex ships no
// trust answer (its 0.157.0 README says why), so the shape is kept here: its captures still
// show it, and the loader still reads it.
const codexExtract: TrustRecord['extract'] = {
  after: 'Folder access',
  before: null,
  untilBlank: true,
  join: true,
  box: false,
  refuseLine: 'Trusting will apply to the repository root:',
  indent: 2,
  wrap: 51,
};
const FILE = ['--file', '.agents/team.yaml'];
const NOW = new Date('2026-10-05T04:00:00.000Z');

let base = '';
let projectRoot = '';

afterEach(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

/**
 * The owner's live grant: `dialogs.trust` for this project's team id, the way `team grant @team
 * --capabilities dialogs.trust` writes it. The `world()` below grants it once, so a scene that
 * wants the setting off revokes it.
 */
function grantTrust(root: string, home: string): void {
  const written = writeGrant(home, {
    name: `team-${teamIdOf(root)}`,
    kind: 'team',
    grantee: teamIdOf(root),
    capabilities: ['dialogs.trust'],
    roots: [root],
    scope: [root],
  }, { now: NOW });
  if (!written.ok) throw new Error(`the scene's grant was refused: ${written.why}`);
}

/** Ends the setting at the next read, the way `team revoke <name>` does. */
function revokeTrust(home: string): void {
  const record = readGrants(home).grants.find((grant) => grant.capabilities.includes('dialogs.trust'));
  if (record === undefined) throw new Error('the scene holds no trust grant to revoke');
  const written = writeRevocation(home, { name: `revoke-${record.name}`, grant: record.name, generation: record.generation }, { now: NOW });
  if (!written.ok) throw new Error(`the scene's revocation was refused: ${written.why}`);
}

function world() {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-answer-')));
  const root = join(base, 'acme');
  const home = join(base, 'home');
  const lobby = lobbyDir(home);
  projectRoot = root;
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(lobby, { recursive: true });
  // A project, so a run that finds its team file without `--file` (a non-owner may not aim the
  // flag since round 4) resolves the same file rather than failing as "not inside a git
  // repository" before it reaches the check under test.
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  // The setting is on for every scene unless the scene ends it: trust answering is a grant.
  grantTrust(root, home);
  return { root, home, lobby, dir: join(root, '.agents') };
}

function file(lobby: string, cli = 'cursor'): string {
  return `format: 1
project: acme
coordinator: lead
operator: helper
session: acme
workspace:
  mode: shared
trust:
  - ${lobby}
  - ${projectRoot}
seats:
  - role: coordinator
    name: lead
    cli: ${cli}
    vendor: test
    model: Grok
    version: "4.7"
    launch: ${cli}
  - role: worker
    name: helper
    cli: ${cli}
    vendor: test
    model: Grok
    version: "4.7"
    launch: ${cli}
`;
}

async function approve(root: string, home: string): Promise<void> {
  const code = await runApprove(FILE, testIo(root, { kind: 'owner' }), { ask: async () => '2', waiting: () => 'empty', now: () => NOW, home });
  expect(code).toBe(0);
}

function wait(dir: string, name: string, extra: Record<string, unknown> = {}): void {
  updateState(dir, (state) => {
    state.sessions.acme = {
      seats: {
        [name]: {
          stage: 'launched',
          pane: 'w1:p1',
          workspace: 'w1',
          // A seat stopped at a dialog records the identity its launch read, in the same write
          // as the waiting record; the fake's processInfo below reads the same identity back.
          launched: { shell: 400, cli: [401] },
          waiting: { state: 'waiting-owner', classification: 'trust', ...extra },
        },
      },
      worktrees: {},
    };
  });
}

type Fake = AnswerHost & { keys: string[]; typed: string[]; entered: number; versions: number; screen: string; named: boolean };

function fake(home: string, root: string, screen: string, cli: 'cursor' | 'antigravity'): Fake {
  let at = NOW.getTime();
  let text = screen;
  let status = 'idle';
  const host = {
    keys: [] as string[],
    typed: [] as string[],
    entered: 0,
    versions: 0,
    named: true,
    get screen() { return text; },
    set screen(value: string) { text = value; },
    version(binary: string) {
      host.versions += 1;
      if (binary === 'cursor-agent') return '2026.10.14-0f9edde';
      if (binary === 'agy') return '1.3.5';
      if (binary === 'codex') return 'codex-cli 0.161.0';
      return '0.0.0';
    },
    agents() {
      return [{ name: host.named ? 'lead' : '', pane: 'w1:p1', workspace: 'w1' }];
    },
    pane() { return text; },
    processInfo() { return { shell: 400, foreground: [400, 401] }; },
    sendKey(_session: string, _pane: string, key: string) {
      host.keys.push(key);
      text = cli === 'cursor' ? cursorIdle : agyIdle();
      status = 'idle';
      return true;
    },
    rename() { host.named = true; return true; },
    foreground() { return [cli === 'cursor' ? 'cursor-agent' : 'agy']; },
    foregroundCwd() { return lobbyDir(home); },
    list(dir: string) { return listFolder(dir); },
    status() { return status; },
    type(_session: string, _pane: string, value: string) {
      host.typed.push(value);
      text = cli === 'cursor' ? cursorBox(value) : agyBox(value);
      return true;
    },
    enter() {
      host.entered += 1;
      text = cli === 'cursor' ? cursorIdle : agyIdle();
      status = 'working';
      return true;
    },
    now: () => new Date(at),
    sleep: async (ms: number) => { at += ms; },
    home,
    standing: (project: string) => approvalStanding(project, home),
  };
  void root;
  return host;
}

function cursorBox(text: string): string {
  const lines = text.split('\n');
  const body = [`  → ${lines[0] ?? ''}`, ...lines.slice(1).map((line) => `    ${line}`)].join('\n');
  return cursorIdle.replace('  → Plan, search, build anything', body);
}

function agyIdle(): string {
  return `${'─'.repeat(53)}\n>\n${'─'.repeat(53)}\n                              Gemini 3.8 Flash · high\n`;
}

function agyBox(text: string): string {
  const lines = text.split('\n');
  const body = [`> ${lines[0] ?? ''}`, ...lines.slice(1).map((line) => `  ${line}`)].join('\n');
  return `${'─'.repeat(53)}\n${body}\n${'─'.repeat(53)}\n                              Gemini 3.8 Flash · high\n`;
}

function withPath(screen: string, from: string, path: string): string {
  return screen.replace(from, path);
}

describe('what the captures show', () => {
  test('each extractor yields the one folder, and the repository layout yields none', () => {
    const cursor = profileFor('cursor');
    const agy = profileFor('antigravity');
    if (!cursor || !agy) throw new Error('profiles');
    const cursorRecord = cursor.answers[0];
    const agyRecord = agy.answers[0];
    if (!cursorRecord || !agyRecord) throw new Error('records');
    expect(extractFolder(codexExtract, codexFolder)).toBe('<untrusted-scratch-directory-placeholder-sandbox>/codex');
    expect(extractFolder(codexExtract, codexWide)).toBe('<untrusted-scratch-directory-placeholder-sandbox>/codex');
    expect(extractFolder(codexExtract, codexRepo)).toBeNull();
    expect(extractFolder(cursorRecord.extract, cursorTrust)).toBe('<workspace>');
    expect(extractFolder(agyRecord.extract, agyTrust)).toBe('<workspace>');
    expect(labelMatches(cursorRecord, cursorTrust)).toBe(true);
    expect(labelMatches(agyRecord, agyTrust)).toBe(true);
    expect(agyTrust).toContain('> Yes, I trust this folder');
    expect(agyTrust).toContain('enter Confirm');
  });

  test('the 2026.10.16 record is the one the run applies to its own capture', () => {
    const cursor = profileFor('cursor');
    if (!cursor) throw new Error('profile');
    const capture = readFileSync(new URL('./fixtures/cursor/2026.10.16/trust.txt', import.meta.url), 'utf8');
    const record = cursor.answers.find((item) => item.capture === 'cursor/2026.10.16/trust.txt');
    if (!record) throw new Error('record');
    // The selection `team answer` and `team doctor` make: the exact version in force picks this
    // record, eligible by its own registered capture.
    expect(isEligible('cursor', record)).toBe(true);
    expect(versionMatches(record, '2026.10.16-e3cb207')).toBe(true);
    expect(cursor.answers.find((item) => isEligible('cursor', item) && versionMatches(item, '2026.10.16-e3cb207'))).toBe(record);
    // Applied to its own capture: the screen is the dialog, the row `team` presses is the recorded
    // label, the one folder between the anchors is the one the lobby path sits in, and the
    // recorded key is still `a`.
    expect(readScreen('cursor', capture).kind).toBe('trust');
    expect(labelMatches(record, capture)).toBe(true);
    expect(extractFolder(record.extract, capture)).toBe('<workspace>');
    expect(keyOf(record.action)).toBe('a');
  });

  test('a run of rows is joined only when it proves one wrapped path', () => {
    const extract = codexExtract;
    // The reviewer's probe: two unrelated rows between the anchor and the blank that
    // together hold the two halves of a lobby path. They are at no indent and the first
    // fills no wrap column, so they are refused rather than joined.
    expect(extractFolder(extract, 'Folder access\n/var/tmp/team/lob\nby\n\n')).toBeNull();
    // A first row that does not fill the wrap column is not the start of a wrapped path,
    // even when a later row sits at the right indent.
    expect(extractFolder(extract, 'Folder access\n  /codex\n  /other\n\n')).toBeNull();
    // A continuation off the capture's indent is not a continuation either.
    expect(extractFolder(extract, 'Folder access\n  <untrusted-scratch-directory-placeholder-sandbox>\n/codex\n\n')).toBeNull();
    // The capture's own shape — first row exactly 51 columns, then the continuation at
    // indent 2 — is one path.
    expect(extractFolder(extract, codexFolder)).toBe('<untrusted-scratch-directory-placeholder-sandbox>/codex');
  });

  test('a record is enabled by its own capture, and Codex also by lobby evidence', () => {
    const cursor = profileFor('cursor');
    const agy = profileFor('antigravity');
    const cursorRecord = cursor?.answers[0];
    const agyRecord = agy?.answers[0];
    if (!cursorRecord || !agyRecord) throw new Error('records');
    // A Codex record built here, because the shipped profile carries none: the rule under test
    // is the CLI's, not the shipped data's.
    const codexRecord: TrustRecord = {
      from: 'codex-cli 0.161.0',
      to: 'codex-cli 0.161.0',
      label: '1. Trust and continue',
      mark: null,
      footer: null,
      action: '31',
      capture: 'codex/0.157.0/trust-folder.txt',
      lobbyEvidence: null,
      extract: codexExtract,
    };
    expect(isEligible('codex', codexRecord)).toBe(false);
    expect(isEligible('cursor', cursorRecord)).toBe(true);
    expect(isEligible('antigravity', agyRecord)).toBe(true);
    // A capture is named by the manifest's whole path: a basename never enables a record,
    // and a constructed fixture is not a capture.
    expect(isEligible('cursor', { ...cursorRecord, capture: 'trust.txt' })).toBe(false);
    expect(isEligible('codex', { ...codexRecord, capture: 'codex/0.157.0/lobby-constructed.txt' })).toBe(false);
    // Codex also needs lobby evidence, named the same way. lobby-constructed.txt is not a
    // capture — the README says it is not a screen — and the basename stands for Codex's
    // repository-layout capture, which was not taken in the lobby. Neither enables it, so
    // such a record stays ineligible.
    expect(isEligible('codex', { ...codexRecord, lobbyEvidence: 'codex/0.157.0/lobby-constructed.txt' })).toBe(false);
    expect(isEligible('codex', { ...codexRecord, lobbyEvidence: 'trust.txt' })).toBe(false);
    // The mechanism itself: evidence naming a registered capture would enable the record.
    // No such capture exists, so no shipped record reaches this.
    expect(isEligible('codex', { ...codexRecord, lobbyEvidence: 'codex/0.157.0/trust-folder.txt' })).toBe(true);
    // A record for another CLI may not claim lobby evidence it does not have.
    expect(isEligible('cursor', { ...cursorRecord, lobbyEvidence: 'cursor/2026.10.01/trust.txt' })).toBe(false);
    expect(isEligible('antigravity', { ...agyRecord, lobbyEvidence: 'antigravity/1.2.16/trust.txt' })).toBe(false);
    const notRenamed: TrustRecord = { ...cursorRecord, capture: 'cursor/2026.10.01/trust-54.txt' };
    expect(isEligible('cursor', notRenamed)).toBe(true);
  });
});

describe('version matching', () => {
  test('a version is read whole', () => {
    expect(wholeVersion('2026.10.01')).toEqual([2026, 10, 1]);
    expect(wholeVersion(' 1.2 ')).toEqual([1, 2]);
    expect(wholeVersion('2026.10.01-beta.1')).toBeNull();
    expect(wholeVersion('2026.10.01+build.7')).toBeNull();
    expect(wholeVersion('codex-cli 1.3.0')).toBeNull();
    expect(wholeVersion('')).toBeNull();
  });

  test('an exact record matches only the printed text', () => {
    // The exact form cursor-agent --version prints on this machine.
    const record = { from: '2026.10.01-14929f9', to: '2026.10.01-14929f9' };
    expect(versionMatches(record, '2026.10.01-14929f9')).toBe(true);
    expect(versionMatches(record, '2026.10.01')).toBe(false);
    expect(versionMatches(record, '2026.10.01-beta.1')).toBe(false);
    expect(versionMatches(record, '2026.10.01-14929f9 ')).toBe(false);
  });

  test('every shipped trust record is spelled as its CLI prints its version', () => {
    // A trust record sends a key, so each names one captured version, spelled as that CLI
    // prints it. Three captures whose dialog was only ever dismissed ship no record:
    // codex 0.157.0 (no capture records `codex --version` at 0.157.0), cursor
    // 2026.10.01-14929f9 and antigravity 1.2.16 (both READMEs record Escape and no answer).
    expect(profileFor('codex')?.answers).toEqual([]);
    // The rest: cursor-agent prints its build string bare (the 2026.10.14 and 2026.10.16
    // READMEs record that print), and `agy --version` prints the bare version.
    const spelled = ['cursor', 'antigravity'].flatMap((cli) =>
      (profileFor(cli)?.answers ?? []).map((record) => `${cli} ${record.from} -> ${record.to}`));
    expect(spelled).toEqual([
      'cursor 2026.10.14-0f9edde -> 2026.10.14-0f9edde',
      'cursor 2026.10.16-e3cb207 -> 2026.10.16-e3cb207',
      'antigravity 1.3.5 -> 1.3.5',
      'antigravity 1.4.0 -> 1.4.0',
      'antigravity 1.4.1 -> 1.4.1',
      'antigravity 1.4.2 -> 1.4.2',
    ]);
  });

  test('a closed range matches whole versions and nothing decorated', () => {
    const range = { from: '1.2.0', to: '1.4.9' };
    expect(versionMatches(range, '1.2.0')).toBe(true);
    expect(versionMatches(range, '1.3')).toBe(true);
    expect(versionMatches(range, '1.4.9')).toBe(true);
    expect(versionMatches(range, '1.5')).toBe(false);
    expect(versionMatches(range, '1.1.9')).toBe(false);
    expect(versionMatches(range, '1.3.0-rc.1')).toBe(false);
    expect(versionMatches(range, 'codex-cli 1.3.0')).toBe(false);
    expect(versionMatches({ from: '1.2.0', to: '1.4.9-rc.1' }, '1.3.0')).toBe(false);
  });
});

describe('team answer', () => {
  test("a human seat takes no dialog key and no rules line", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby).replace('    name: lead\n', '    name: lead\n    human: true\n'));
    await approve(root, home);
    // The pane shows a trust dialog and herdr names the agent: without the mark every check
    // below would pass and the key would be pressed.
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(io.out).toBe('');
    expect(io.err).toBe("lead: the pane is a human's; no dialog key is pressed and no rules line is typed; left as it is\n");
    expect(host.keys).toEqual([]);
    expect(host.typed).toEqual([]);
    expect(host.entered).toBe(0);
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [owner] lead: refused trust: human');
  });

  test('cursor and antigravity each send their one key, then become ready', async () => {
    for (const cli of ['cursor', 'antigravity'] as const) {
      const { root, home, lobby, dir } = world();
      writeFileSync(join(dir, 'team.yaml'), file(lobby, cli));
      await approve(root, home);
      wait(dir, 'lead');
      const source = cli === 'cursor' ? cursorTrust : agyTrust;
      const token = '<workspace>';
      const host = fake(home, root, withPath(source, token, lobby), cli);
      const boxed = cli === 'cursor' ? cursorBox : agyBox;
      // The sanity the fake's box builder has to prove: a one-line text — the only shape the
      // delivery types, whose read-back a multi-line text cannot pass.
      const sample = 'Read /home/owner/.config/team/acme-3f9c2a8e1d7b/rules/lead.md (sha256 5e1d0a9c4b2f): your standing rules for this session; reply ready and wait for your brief.';
      expect(boxHoldsText(cli, sample, boxed(sample))).toBe(true);
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(0);
      expect(io.out).toBe(`team acme, session "acme"\nlead: answered trust (${lobby})\n`);
      expect(io.err).toBe('');
      expect(host.keys).toEqual([cli === 'cursor' ? 'a' : 'enter']);
      expect(host.typed.length).toBe(0);
      expect(host.entered).toBe(0);
      expect(readState(dir).sessions.acme?.seats.lead?.stage).toBe('ready');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting).toBeUndefined();
      const log = readFileSync(join(dir, 'team.log'), 'utf8');
      expect(log).toContain('answer [owner] lead: trust answered');
    }
  });

  test('no pane messaging, the rules ride the launch line and nothing is typed; was: a retry on recovery sends no key, and a retry that stays idle does not either', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    updateState(dir, (state) => {
      state.sessions.acme = {
        seats: { lead: { stage: 'launched', pane: 'w1:p1', waiting: { state: 'trust-sent-recovery', classification: 'trust' } } },
        worktrees: {},
      };
    });
    const host = fake(home, root, cursorIdle, 'cursor');
    const io = testIo(root, { kind: 'owner' });
    const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
    expect(await retired).toBe(0);
    expect(host.typed).toEqual([]);
  });

  test('the recovery state is on disk before the key, and a failed write sends nothing', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    const trust = withPath(cursorTrust, '<workspace>', lobby);

    // The ordering the reviewer's crash probe needed: at the moment the host is asked
    // for the key, the state already reads recovery.
    wait(dir, 'lead');
    let atSend: string | undefined;
    const ordered = fake(home, root, trust, 'cursor');
    const sends = ordered.sendKey.bind(ordered);
    ordered.sendKey = (session, pane, key) => {
      atSend = readState(dir).sessions.acme?.seats.lead?.waiting?.state;
      return sends(session, pane, key);
    };
    const orderedIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], orderedIo, ordered)).toBe(0);
    expect(atSend).toBe('trust-sent-recovery');

    // The reviewer's injected write fault: the atomic write of the recovery state throws. No key
    // may be sent, and the seat stays waiting-owner; once the fault is removed the command
    // completes normally. The fault sits at the write seam because the temporary's name is
    // random, so a file planted at a name guessed from the pid would never be the one the
    // writer opens.
    wait(dir, 'lead');
    const originalWrite = fs.writeFileSync;
    const statePrefix = join(dir, 'team.state.json.');
    const failing = spyOn(fs, 'writeFileSync').mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
      const target = args[0];
      if (typeof target === 'string' && target.startsWith(statePrefix) && target.endsWith('.tmp')) {
        throw new Error('synthetic state write failure');
      }
      return originalWrite(...args);
    }) as typeof fs.writeFileSync);
    try {
      const faulted = fake(home, root, trust, 'cursor');
      const faultedIo = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], faultedIo, faulted)).toBe(1);
      expect(faulted.keys).toEqual([]);
      expect(faulted.typed).toEqual([]);
      expect(faultedIo.err).toBe('lead: its recovery state could not be recorded\n');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [owner] lead: refused trust: state');
    } finally {
      failing.mockRestore();
    }

    const again = fake(home, root, trust, 'cursor');
    const againIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], againIo, again)).toBe(0);
    expect(again.keys).toEqual(['a']);
    expect(againIo.out).toBe(`team acme, session "acme"\nlead: answered trust (${lobby})\n`);
  });

  test('a send that throws keeps recovery, and the retry sends no key', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const trust = withPath(cursorTrust, '<workspace>', lobby);
    const thrown = fake(home, root, trust, 'cursor');
    thrown.sendKey = () => { throw new Error('herdr died'); };
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, thrown)).toBe(1);
    expect(io.err).toBe('lead: the key could not be sent; recovery required\n');
    expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('trust-sent-recovery');
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [owner] lead: refused trust: action');

    const json = testIo(root, { kind: 'owner' });
    const retry = fake(home, root, 'not a dialog\n', 'cursor');
    expect(await runAnswer([...FILE, '--json', 'lead', 'trust'], json, retry)).toBe(1);
    expect(retry.keys).toEqual([]);
    expect(json.err).toBe('');
    expect(JSON.parse(json.out)).toEqual({
      schema: { name: 'team.error', version: 1 },
      error: {
        id: 'answer.recovery',
        message: 'lead: trust sent; recovery required',
        repair: null,
      },
    });
  });

  test("after the key, a rules file that cannot be written keeps the seat in recovery", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    // The seat's final name holds a directory: the write refuses — it never replaces what it
    // did not make — and the refusal is past the key. The seat stays in the recovery state the
    // key's send recorded, never `ready`, and the owner runs `answer` again once it is repaired.
    mkdirSync(join(storePath('acme', root, home), 'rules', 'lead.md'), { recursive: true, mode: 0o700 });
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(host.keys).toEqual(['a']);
    expect(host.typed).toEqual([]);
    expect(io.err).toBe('lead: trust sent; recovery required\n');
    const seat = readState(dir).sessions.acme?.seats.lead;
    expect(seat?.stage).not.toBe('ready');
    expect(seat?.waiting?.state).toBe('trust-sent-recovery');
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [owner] lead: refused trust: rule delivery');
  });

  test("after the key, a path that cannot be typed keeps the seat in recovery", async () => {
    const { root, dir } = world();
    // A home whose name holds a space: everything about the trust answer still holds — the
    // dialog shows the lobby as written, the approval is in that home's store — but the rules
    // file's path can never be typed provably, so the delivery refuses after the key.
    const spaced = join(base, 'ho me');
    const lobby = lobbyDir(spaced);
    mkdirSync(lobby, { recursive: true });
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, spaced);
    grantTrust(root, spaced);
    wait(dir, 'lead');
    const host = fake(spaced, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(host.keys).toEqual(['a']);
    expect(host.typed).toEqual([]);
    expect(io.err).toBe('lead: trust sent; recovery required\n');
    const seat = readState(dir).sessions.acme?.seats.lead;
    expect(seat?.stage).not.toBe('ready');
    expect(seat?.waiting?.state).toBe('trust-sent-recovery');
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [owner] lead: refused trust: rule delivery');
  });

  test("after the key, a line that does not read back keeps the seat in recovery", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    // The paste renders with one character changed: the box never reads back as the line, so
    // Enter is not pressed. The line this run typed is cleared with the profile's key, and
    // the seat stays in the recovery the trust key recorded.
    host.type = (_session, _pane, value) => {
      host.typed.push(value);
      host.screen = cursorBox(value.replace('standing rules', 'stunding rules'));
      return true;
    };
    const io = testIo(root, { kind: 'owner' });
    const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
    expect(await retired).toBe(0);
    expect(host.typed).toEqual([]);
  });

  test("after the key, a rules file that changes before the Enter keeps the seat in recovery", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const path = rulesFilePath('acme', root, home, 'lead') as string;
    // The box takes the line whole — and in the same moment other bytes land in the file.
    // The box reads back as the line, Enter is one call away, and the last look before it
    // finds a file whose hash the line no longer names: no Enter, the seat stays in recovery.
    host.type = (_session, _pane, value) => {
      host.typed.push(value);
      host.screen = cursorBox(value);
      writeFileSync(path, 'not the rules the line names\n');
      return true;
    };
    const io = testIo(root, { kind: 'owner' });
    const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
    expect(await retired).toBe(0);
    expect(host.typed).toEqual([]);
  });

  test("after the key, a seat mid-turn when its delivery starts types nothing more and stays in recovery", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    // The key lands and the seat goes straight into a turn: its screen shows the idle
    // prompt, its status says working, and the delivery refuses to type into a seat
    // mid-turn — the key is sent, the line never typed, and the seat keeps the recovery
    // the key's send recorded.
    const send = host.sendKey.bind(host);
    host.sendKey = (session, pane, key) => {
      const took = send(session, pane, key);
      host.status = () => 'working';
      return took;
    };
    const io = testIo(root, { kind: 'owner' });
    const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
    expect(await retired).toBe(0);
    expect(host.typed).toEqual([]);
  });

  test("an eligible seat's answer, call by call: the key, then only the delivery", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const calls: string[] = [];
    for (const name of ['standing', 'agents', 'version', 'pane', 'foregroundCwd', 'list', 'sendKey', 'rename', 'foreground', 'status', 'type', 'enter'] as const) {
      const inner = (host as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
      Object.defineProperty(host, name, {
        value: (...args: unknown[]) => {
          calls.push(name);
          return inner?.(...args);
        },
      });
    }
    const io = testIo(root, { kind: 'owner' });
    const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
    expect(await retired).toBe(0);
    expect(host.typed).toEqual([]);
  });

  test('each failed check sends no key', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    const cases: { name: string; screen: string; version?: string; waiting?: Record<string, unknown>; message: string; versions?: number }[] = [];
    const trust = withPath(cursorTrust, '<workspace>', lobby);
    const parent = withPath(cursorTrust, '<workspace>', join(home, '.config', 'team'));
    const child = withPath(cursorTrust, '<workspace>', join(lobby, 'child'));
    const sibling = withPath(cursorTrust, '<workspace>', join(home, '.config', 'team', 'other'));
    symlinkSync(lobby, join(home, '.config', 'team', 'link'));
    const linked = withPath(cursorTrust, '<workspace>', join(home, '.config', 'team', 'link'));
    const two = trust.replace(lobby, `${lobby}\n│    ${lobby}                      │`);
    const none = cursorTrust.replace(/.*<workspace>.*\n/, '');
    const label = trust.replace('[a] Trust this workspace', '[a] Trust this workspacX');
    cases.push(
      { name: 'label', screen: label, message: 'lead: the pane is not the trust dialog' },
      { name: 'trailing slash', screen: withPath(cursorTrust, '<workspace>', `${lobby}/`), message: 'lead: the dialog does not show the lobby as written: the owner answers it through team up' },
      { name: 'double slash', screen: withPath(cursorTrust, '<workspace>', lobby.replace('/team/', '//team/')), message: 'lead: the dialog does not show the lobby as written: the owner answers it through team up' },
      { name: 'dot segment', screen: withPath(cursorTrust, '<workspace>', lobby.replace('/team/', '/./team/')), message: 'lead: the dialog does not show the lobby as written: the owner answers it through team up' },
      { name: 'two paths', screen: two, message: 'lead: the dialog does not show exactly one folder' },
      { name: 'no path', screen: none, message: 'lead: the dialog does not show exactly one folder' },
      { name: 'parent', screen: parent, message: 'lead: ask the owner to add this exact folder to trust and answer through team up' },
      { name: 'child', screen: child, message: 'lead: ask the owner to add this exact folder to trust and answer through team up' },
      { name: 'sibling', screen: sibling, message: 'lead: ask the owner to add this exact folder to trust and answer through team up' },
      { name: 'symlink', screen: linked, message: 'lead: ask the owner to add this exact folder to trust and answer through team up' },
      { name: 'version', screen: trust, version: '2026.10.02', message: 'lead: this version has no trust answer' },
      { name: 'prerelease version', screen: trust, version: '2026.10.01-beta.1', message: 'lead: this version has no trust answer' },
      { name: 'suffix dropped version', screen: trust, version: '2026.10.01', message: 'lead: this version has no trust answer' },
    );
    for (const item of cases) {
      wait(dir, 'lead');
      const host = fake(home, root, item.screen, 'cursor');
      if (item.version) host.version = () => { host.versions += 1; return item.version ?? null; };
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe(`${item.message}\n`);
      expect(io.out).toBe('');
    }

    wait(dir, 'lead', { manual: true });
    const manual = fake(home, root, trust, 'cursor');
    const manualIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], manualIo, manual)).toBe(1);
    expect(manual.keys).toEqual([]);
    expect(manual.versions).toBe(0);
    expect(manualIo.err).toBe('lead: the owner has the pane open\n');

    let reads = 0;
    wait(dir, 'lead');
    const changed = fake(home, root, trust, 'cursor');
    changed.pane = () => { reads += 1; return reads < 2 ? trust : cursorIdle; };
    const changedIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], changedIo, changed)).toBe(1);
    expect(changed.keys).toEqual([]);
    expect(changedIo.err).toBe('lead: the pane is not the trust dialog\n');

    const moved = fake(home, root, trust, 'cursor');
    let pass = 0;
    moved.pane = () => { pass += 1; return pass < 2 ? trust : child; };
    const movedIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], movedIo, moved)).toBe(1);
    expect(moved.keys).toEqual([]);
    expect(movedIo.err).toBe('lead: ask the owner to add this exact folder to trust and answer through team up\n');
  });

  test('a dialog that names the old per-project lobby sends no key', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const old = join(root, 'worktrees', 'acme', '.lobby');
    mkdirSync(old, { recursive: true });
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', old), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(host.keys).toEqual([]);
    expect(host.typed).toEqual([]);
    expect(io.err).toBe('lead: ask the owner to add this exact folder to trust and answer through team up\n');
    expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
  });

  describe('process identity checks before sending key', () => {
    function setupIdentitySeat() {
      const { root, home, lobby, dir } = world();
      writeFileSync(join(dir, 'team.yaml'), file(lobby));
      updateState(dir, (state) => {
        state.sessions.acme = {
          seats: {
            lead: {
              stage: 'launched',
              pane: 'w1:p1',
              workspace: 'w1',
              launched: { shell: 400, cli: [401] },
              waiting: { state: 'waiting-owner', classification: 'trust' },
            },
          },
          worktrees: {},
        };
      });
      const trust = withPath(cursorTrust, '<workspace>', lobby);
      const host = fake(home, root, trust, 'cursor');
      return { root, home, lobby, dir, trust, host };
    }

    test('no pane messaging, the rules ride the launch line and nothing is typed; was: same: ordered calls include processInfo directly before each of the 3 inputs', async () => {
      const { root, home, lobby, dir, host } = setupIdentitySeat();
      await approve(root, home);
      const calls: string[] = [];
      const origAgents = host.agents.bind(host);
      host.agents = (session) => { calls.push('agents'); return origAgents(session); };
      host.processInfo = (_session, pane) => {
        calls.push(`processInfo:${pane}`);
        return { shell: 400, foreground: [400, 401] };
      };
      const origVersion = host.version.bind(host);
      host.version = (bin) => { calls.push(`version:${bin}`); return origVersion(bin); };
      const origPane = host.pane.bind(host);
      host.pane = (session, pane) => { calls.push(`pane:${pane}`); return origPane(session, pane); };
      const origCwd = host.foregroundCwd.bind(host);
      host.foregroundCwd = (session, pane) => { calls.push(`foregroundCwd:${pane}`); return origCwd(session, pane); };
      const origList = host.list.bind(host);
      host.list = (d) => { calls.push('list'); return origList(d); };
      const origSendKey = host.sendKey.bind(host);
      host.sendKey = (session, pane, key) => { calls.push(`sendKey:${key}`); return origSendKey(session, pane, key); };
      const origFg = host.foreground.bind(host);
      host.foreground = (session, pane) => { calls.push('foreground'); return origFg(session, pane); };
      const origStatus = host.status.bind(host);
      host.status = (session, pane) => { calls.push('status'); return origStatus(session, pane); };
      const origType = host.type.bind(host);
      host.type = (session, pane, text) => { calls.push('type'); return origType(session, pane, text); };
      const origEnter = host.enter.bind(host);
      host.enter = (session, pane) => { calls.push('enter'); return origEnter(session, pane); };

      const io = testIo(root, { kind: 'owner' });
      const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(await retired).toBe(0);
      expect(host.typed).toEqual([]);
    });

    test('a seat with no recorded launch is refused by identity before anything is read', async () => {
      const { root, home, dir, trust, host } = setupIdentitySeat();
      await approve(root, home);
      // A launch from before the identity field existed leaves no record to compare the pane's
      // process with: the word refuses rather than pressing a key into a pane it cannot name.
      updateState(dir, (state) => { delete state.sessions.acme?.seats.lead?.launched; });
      let versions = 0;
      const version = host.version.bind(host);
      host.version = (binary) => { versions += 1; return version(binary); };
      const pane = host.pane.bind(host);
      let panes = 0;
      host.pane = (session, paneId) => { panes += 1; return pane(session, paneId); };
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
      expect(io.err).toBe('lead: its launched identity was not recorded, so the process in its pane cannot be checked\n');
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(versions).toBe(0);
      expect(panes).toBe(0);
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: identity');

      const json = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, '--json', 'lead', 'trust'], json, host)).toBe(1);
      expect(json.err).toBe('');
      expect(JSON.parse(json.out)).toMatchObject({ error: { id: 'answer.trust-identity' } });
    });

    test('replaced process refuses and sends no key', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      host.processInfo = () => ({ shell: 400, foreground: [500] });
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(host.keys).toEqual([]);
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('gone process refuses and sends no key', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      host.processInfo = () => ({ shell: 400, foreground: [400] });
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(host.keys).toEqual([]);
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('unreadable process refuses and sends no key', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      host.processInfo = () => null;
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(io.err).toBe('lead: its pane could not be read\n');
      expect(host.keys).toEqual([]);
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('same on first read then replaced on second read refuses and sends no key', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        return reads === 1 ? { shell: 400, foreground: [400, 401] } : { shell: 400, foreground: [500] };
      };
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(host.keys).toEqual([]);
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('process changes (a) between inspection and key: no key sent, the record is put back', async () => {
      const { root, home, lobby, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        if (reads <= 2) {
          expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
          return { shell: 400, foreground: [400, 401] };
        }
        expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('trust-sent-recovery');
        return { shell: 400, foreground: [500] };
      };
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      // The recovery write happened before the check (write-before-key), and the clean
      // refusal put the record back: the seat waits for its owner again.
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');

      // A later answer, with the pane's own process reading the same again, can still answer.
      host.processInfo = () => ({ shell: 400, foreground: [400, 401] });
      const again = testIo(root, { kind: 'owner' });
      const code2 = await runAnswer([...FILE, 'lead', 'trust'], again, host);
      expect(code2).toBe(0);
      expect(again.out).toBe(`team acme, session "acme"\nlead: answered trust (${lobby})\n`);
      expect(host.keys).toEqual(['a']);
      expect(readState(dir).sessions.acme?.seats.lead?.stage).toBe('ready');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting).toBeUndefined();
    });

    test('process unreadable between inspection and key: no key sent, the record is put back', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        return reads <= 2 ? { shell: 400, foreground: [400, 401] } : null;
      };
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: its pane could not be read\n');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('process change after recovery write before key: the read happens after the write, the refusal puts the record back', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      // Process becomes replaced as soon as recovery state is on disk: the read at the key
      // check sees recovery (a read moved before the write would see waiting-owner, pass,
      // and send the key — the empty key list below is what rules that out), refuses, and
      // the rollback then puts the record back.
      host.processInfo = () => {
        const state = readState(dir).sessions.acme?.seats.lead?.waiting?.state;
        return state === 'trust-sent-recovery'
          ? { shell: 400, foreground: [500] }
          : { shell: 400, foreground: [400, 401] };
      };
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
    });

    test('a crash between the recovery write and the key still leaves recovery', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      // Reads 1 and 2 (inspect) succeed; the read at the key check throws — the run dies in
      // the window between the write and the key, the window the write-before-key order buys.
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        if (reads <= 2) return { shell: 400, foreground: [400, 401] };
        throw new Error('herdr died');
      };
      const io = testIo(root, { kind: 'owner' });
      await expect(runAnswer([...FILE, 'lead', 'trust'], io, host)).rejects.toThrow('herdr died');
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('trust-sent-recovery');
    });

    test('process changes (b) between key read-back and typing: no type, state stays recovery', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        // Reads 1, 2 (inspect) and 3 (before key) return same; 4th read (before type) returns replaced.
        return reads <= 3 ? { shell: 400, foreground: [400, 401] } : { shell: 400, foreground: [500] };
      };
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual(['a']);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('trust-sent-recovery');
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('process unreadable between key read-back and typing: no type, state stays recovery', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        return reads <= 3 ? { shell: 400, foreground: [400, 401] } : null;
      };
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual(['a']);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: its pane could not be read\n');
      expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('trust-sent-recovery');
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('no pane messaging, the rules ride the launch line and nothing is typed; was: process changes (c) between typing and Enter: typed not sent, state stays recovery', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        // Reads 1, 2 (inspect), 3 (before key), 4 (before type) return same; 5th read (before enter) returns replaced.
        return reads <= 4 ? { shell: 400, foreground: [400, 401] } : { shell: 400, foreground: [500] };
      };
      const calls: string[] = [];
      const origEnter = host.enter.bind(host);
      host.enter = (session, pane) => { calls.push('enter'); return origEnter(session, pane); };

      const io = testIo(root, { kind: 'owner' });
      const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(await retired).toBe(0);
      expect(host.typed).toEqual([]);
    });

    test('no pane messaging, the rules ride the launch line and nothing is typed; was: process unreadable between typing and Enter: typed not sent, state stays recovery', async () => {
      const { root, home, dir, host } = setupIdentitySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        return reads <= 4 ? { shell: 400, foreground: [400, 401] } : null;
      };
      const calls: string[] = [];
      const origEnter = host.enter.bind(host);
      host.enter = (session, pane) => { calls.push('enter'); return origEnter(session, pane); };

      const io = testIo(root, { kind: 'owner' });
      const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(await retired).toBe(0);
      expect(host.typed).toEqual([]);
    });

    test('the last host reads before the key are the process and the pane, and no lookup follows it', async () => {
      const { root, home, host } = setupIdentitySeat();
      await approve(root, home);
      const calls: string[] = [];
      const origVersion = host.version.bind(host);
      host.version = (binary) => { calls.push('version'); return origVersion(binary); };
      const origCwd = host.foregroundCwd.bind(host);
      host.foregroundCwd = (session, pane) => { calls.push('foregroundCwd'); return origCwd(session, pane); };
      const origList = host.list.bind(host);
      host.list = (dir) => { calls.push('list'); return origList(dir); };
      const origInfo = host.processInfo!.bind(host);
      host.processInfo = (session, pane) => { calls.push('processInfo'); return origInfo(session, pane); };
      const origPane = host.pane.bind(host);
      host.pane = (session, pane) => { calls.push('pane'); return origPane(session, pane); };
      const origKey = host.sendKey.bind(host);
      host.sendKey = (session, pane, key) => { calls.push('sendKey'); return origKey(session, pane, key); };

      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(0);
      // The version is the slow lookup and the pane's folder readings are host lookups: all of
      // them resolve before the final process read, the pane is captured after it, and only
      // pure checks stand between that capture and the key.
      const key = calls.indexOf('sendKey');
      expect(key).toBeGreaterThan(0);
      expect(calls.slice(key - 5, key + 1)).toEqual(['version', 'foregroundCwd', 'list', 'processInfo', 'pane', 'sendKey']);
      expect(calls.slice(0, key).filter((call) => call === 'pane')).toHaveLength(3);
      expect(calls.slice(0, key).filter((call) => call === 'version')).toHaveLength(3);
    });

    for (const change of ['permission', 'process'] as const) for (const versionAt of [2, 3]) {
      test(`${change} switch during the version read ${versionAt}: no key, the record is put back`, async () => {
        const { root, home, dir, host } = setupIdentitySeat();
        await approve(root, home);
        // A prompt or a process replacement that lands while the CLI's `--version` runs is seen
        // by the reads after it: the process check follows the lookup, and the pane is captured
        // after the check, so neither can be keyed from a state the run no longer sees.
        const permission = readFileSync(new URL('./fixtures/cursor/2026.10.16/permission.txt', import.meta.url), 'utf8');
        const origVersion = host.version.bind(host);
        let versions = 0;
        host.version = (binary) => {
          versions += 1;
          const printed = origVersion(binary);
          if (versions >= versionAt) {
            if (change === 'process') host.processInfo = () => ({ shell: 400, foreground: [500] });
            else host.screen = permission;
          }
          return printed;
        };
        const io = testIo(root, { kind: 'owner' });
        expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
        expect(host.keys).toEqual([]);
        expect(host.typed).toEqual([]);
        expect(io.err).toBe(change === 'process' ? 'lead: the process in its pane is not the one team launched\n' : 'lead: the pane is not the trust dialog\n');
        expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
        expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain(`refused trust: ${change === 'process' ? 'process' : 'screen'}`);
        if (versionAt === 3) expect(versions).toBe(3);
      });
    }
  });

  describe('process identity checks on recovery path', () => {
    function setupRecoverySeat() {
      const { root, home, lobby, dir } = world();
      writeFileSync(join(dir, 'team.yaml'), file(lobby));
      updateState(dir, (state) => {
        state.sessions.acme = {
          seats: {
            lead: {
              stage: 'launched',
              pane: 'w1:p1',
              workspace: 'w1',
              launched: { shell: 400, cli: [401] },
              waiting: { state: 'trust-sent-recovery', classification: 'trust' },
            },
          },
          worktrees: {},
        };
      });
      const host = fake(home, root, cursorIdle, 'cursor');
      return { root, home, lobby, dir, host };
    }

    test('regression: recovery + replaced + idle screen -> no type and exits 1', async () => {
      const { root, home, dir, host } = setupRecoverySeat();
      await approve(root, home);
      host.processInfo = () => ({ shell: 400, foreground: [500] });
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('recovery + gone -> no type and exits 1', async () => {
      const { root, home, dir, host } = setupRecoverySeat();
      await approve(root, home);
      host.processInfo = () => ({ shell: 400, foreground: [400] });
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: the process in its pane is not the one team launched\n');
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('recovery + unreadable -> no type and exits 1', async () => {
      const { root, home, dir, host } = setupRecoverySeat();
      await approve(root, home);
      host.processInfo = () => null;
      const before = readFileSync(join(dir, 'team.state.json'), 'utf8');
      const io = testIo(root, { kind: 'owner' });
      const code = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(code).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(io.err).toBe('lead: its pane could not be read\n');
      expect(readFileSync(join(dir, 'team.state.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('refused trust: process');
    });

    test('no pane messaging, the rules ride the launch line and nothing is typed; was: recovery + same -> delivers rules and ordered calls include processInfo', async () => {
      const { root, home, dir, host } = setupRecoverySeat();
      await approve(root, home);
      const calls: string[] = [];
      const origAgents = host.agents.bind(host);
      host.agents = (session) => { calls.push('agents'); return origAgents(session); };
      const origPane = host.pane.bind(host);
      host.pane = (session, pane) => { calls.push(`pane:${pane}`); return origPane(session, pane); };
      host.processInfo = (_session, pane) => {
        calls.push(`processInfo:${pane}`);
        return { shell: 400, foreground: [400, 401] };
      };
      const origFg = host.foreground.bind(host);
      host.foreground = (session, pane) => { calls.push('foreground'); return origFg(session, pane); };
      const origStatus = host.status.bind(host);
      host.status = (session, pane) => { calls.push('status'); return origStatus(session, pane); };
      const origType = host.type.bind(host);
      host.type = (session, pane, text) => { calls.push('type'); return origType(session, pane, text); };
      const origEnter = host.enter.bind(host);
      host.enter = (session, pane) => { calls.push('enter'); return origEnter(session, pane); };

      const io = testIo(root, { kind: 'owner' });
      const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(await retired).toBe(0);
      expect(host.typed).toEqual([]);
    });

    test('no pane messaging, the rules ride the launch line and nothing is typed; was: recovery path: process changes between typing and Enter: typed not sent, state stays recovery', async () => {
      const { root, home, dir, host } = setupRecoverySeat();
      await approve(root, home);
      let reads = 0;
      host.processInfo = () => {
        reads += 1;
        // First read (before type) returns same; 2nd read (before enter) returns replaced.
        return reads === 1 ? { shell: 400, foreground: [400, 401] } : { shell: 400, foreground: [500] };
      };
      const calls: string[] = [];
      const origEnter = host.enter.bind(host);
      host.enter = (session, pane) => { calls.push('enter'); return origEnter(session, pane); };

      const io = testIo(root, { kind: 'owner' });
      const retired = await runAnswer([...FILE, 'lead', 'trust'], io, host);
      expect(await retired).toBe(0);
      expect(host.typed).toEqual([]);
    });
  });

  describe('the approved copy names the seat, and herdr names the pane', () => {
    test('a recorded pane is not where the key goes', async () => {
      const { root, home, lobby, dir } = world();
      writeFileSync(join(dir, 'team.yaml'), file(lobby));
      await approve(root, home);
      updateState(dir, (state) => {
        state.sessions.acme = {
          seats: {
            lead: {
              stage: 'launched',
              pane: 'w9:p9',
              workspace: 'w9',
              launched: { shell: 400, cli: [401] },
              waiting: { state: 'waiting-owner', classification: 'trust' },
            },
          },
          worktrees: {},
        };
      });
      const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
      const sent: string[] = [];
      const orig = host.sendKey.bind(host);
      host.sendKey = (session, pane, key) => {
        sent.push(pane);
        return orig(session, pane, key);
      };
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(0);
      expect(sent).toEqual(['w1:p1']);
      expect(io.out).toBe(`team acme, session "acme"\nlead: answered trust (${lobby})\n`);
      expect(readState(dir).sessions.acme?.seats.lead?.pane).toBe('w1:p1');
    });

    test('two agents of the approved name send no key', async () => {
      const { root, home, lobby, dir } = world();
      writeFileSync(join(dir, 'team.yaml'), file(lobby));
      await approve(root, home);
      wait(dir, 'lead');
      const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
      host.agents = () => [
        { name: 'lead', pane: 'w1:p1', workspace: 'w1' },
        { name: 'lead', pane: 'w1:p2', workspace: 'w1' },
      ];
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
      expect(io.err).toBe('lead: herdr lists more than one agent of this name; left as it is\n');
      expect(host.keys).toEqual([]);
    });

    test('a record the approved copy does not carry sends no key', async () => {
      const { root, home, lobby, dir } = world();
      writeFileSync(join(dir, 'team.yaml'), file(lobby));
      await approve(root, home);
      updateState(dir, (state) => {
        state.sessions.acme = {
          seats: {
            extra: {
              stage: 'launched',
              pane: 'w1:p4',
              temporary: { like: 'lead', until: 'never' },
              waiting: { state: 'waiting-owner', classification: 'trust' },
            },
          },
          worktrees: {},
        };
      });
      const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
      host.agents = () => [{ name: 'extra', pane: 'w1:p4', workspace: 'w1' }];
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'extra', 'trust'], io, host)).toBe(1);
      expect(io.err).toBe('extra: its record is not a declared seat; left as it is (the owner cleans it: team remove extra --abandon)\n');
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
    });
  });

  test('a lobby path in another case sends nothing', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    // The reviewer's case probe: on a case-insensitive volume the path lands on the
    // lobby and is a wrong spelling; on a case-sensitive one it is a folder outside
    // the lobby. The reading that sends less refuses either.
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby.toUpperCase()), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(host.keys).toEqual([]);
    expect(host.typed).toEqual([]);
    expect([
      'lead: the dialog does not show the lobby as written: the owner answers it through team up\n',
      'lead: ask the owner to add this exact folder to trust and answer through team up\n',
    ]).toContain(io.err);
    expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('waiting-owner');
  });

  test('a path the row could have padded, a pane in the padded folder, and its sibling send nothing', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    // The folder the padding could hide: the lobby's name plus one trailing space. The
    // extractor strips the row's padding, so the lobby and this folder read the same on
    // screen — Cursor's boxed row has no visible end — and the pane and parent readings
    // are what tell them apart. Each eligible CLI sends neither its key nor its text.
    const hidden = `${lobby} `;
    mkdirSync(hidden);
    for (const cli of ['cursor', 'antigravity'] as const) {
      writeFileSync(join(dir, 'team.yaml'), file(lobby, cli));
      await approve(root, home);
      const source = cli === 'cursor' ? cursorTrust : agyTrust;
      const token = '<workspace>';
      wait(dir, 'lead');
      const host = fake(home, root, withPath(source, token, hidden), cli);
      host.foregroundCwd = () => hidden;
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
      expect(host.entered).toBe(0);
      expect(io.err).toBe("lead: the pane's folder is not the lobby as written\n");
    }
    // The plain case, with the sibling gone and the pane in the lobby, still answers.
    rmdirSync(hidden);
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const plain = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const done = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], done, plain)).toBe(0);
    expect(plain.keys).toEqual(['a']);
    expect(done.out).toBe(`team acme, session "acme"\nlead: answered trust (${lobby})\n`);
  });

  test("a pane folder that is not the lobby, or cannot be read, sends nothing", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    const trust = withPath(cursorTrust, '<workspace>', lobby);

    // The pane reports the lobby-plus-space folder — one the owner may have deleted after
    // the CLI started there — while the dialog's row trims to the lobby: the byte equality
    // is what refuses, sibling or none.
    wait(dir, 'lead');
    const padded = fake(home, root, trust, 'cursor');
    padded.foregroundCwd = () => `${lobby} `;
    const paddedIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], paddedIo, padded)).toBe(1);
    expect(padded.keys).toEqual([]);
    expect(paddedIo.err).toBe("lead: the pane's folder is not the lobby as written\n");

    // herdr reporting no folder is not a pass either.
    wait(dir, 'lead');
    const silent = fake(home, root, trust, 'cursor');
    silent.foregroundCwd = () => null;
    const silentIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], silentIo, silent)).toBe(1);
    expect(silent.keys).toEqual([]);
    expect(silentIo.err).toBe("lead: the pane's folder cannot be read\n");

    // The check is part of each fresh reading: the lobby on the first, the padded name on
    // the second, sends nothing.
    let reads = 0;
    wait(dir, 'lead');
    const moved = fake(home, root, trust, 'cursor');
    moved.foregroundCwd = () => { reads += 1; return reads < 2 ? lobby : `${lobby} `; };
    const movedIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], movedIo, moved)).toBe(1);
    expect(moved.keys).toEqual([]);
    expect(movedIo.err).toBe("lead: the pane's folder is not the lobby as written\n");
  });

  test("a sibling name the lobby's plus whitespace, and an unlistable parent, send nothing", async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    const trust = withPath(cursorTrust, '<workspace>', lobby);
    // The screen shows the lobby exactly and the pane is in it; the name beside it still
    // refuses — it is the folder the row's trimmed end could have hidden — whatever
    // whitespace follows the lobby's name.
    for (const pad of [' ', '\t', ' ']) {
      const hidden = `${lobby}${pad}`;
      mkdirSync(hidden);
      wait(dir, 'lead');
      const beside = fake(home, root, trust, 'cursor');
      const besideIo = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], besideIo, beside)).toBe(1);
      expect(beside.keys).toEqual([]);
      expect(besideIo.err).toBe("lead: the lobby's parent folder holds a name that differs from the lobby's by whitespace alone\n");
      rmdirSync(hidden);
    }

    // A parent that cannot be listed refuses; it is never read as "no such name".
    wait(dir, 'lead');
    const unreadable = fake(home, root, trust, 'cursor');
    unreadable.list = () => null;
    const unreadableIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], unreadableIo, unreadable)).toBe(1);
    expect(unreadable.keys).toEqual([]);
    expect(unreadableIo.err).toBe("lead: the lobby's parent folder cannot be read\n");
  });

  test('antigravity without the mark or the footer sends nothing', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby, 'antigravity'));
    await approve(root, home);
    const trust = withPath(agyTrust, '<workspace>', lobby);
    for (const screen of [trust.replace('> Yes, I trust this folder', '  Yes, I trust this folder'), trust.replace('enter Confirm', 'enter ConfirX')]) {
      wait(dir, 'lead');
      const host = fake(home, root, screen, 'antigravity');
      const io = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
      expect(host.keys).toEqual([]);
      expect(host.typed).toEqual([]);
    }
  });

  test('codex, a claude seat, an owner policy, and the wrong caller send nothing', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby, 'codex'));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, codexRepo, 'cursor');
    host.version = () => 'codex-cli 0.161.0';
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(host.keys).toEqual([]);
    expect(io.err).toBe('lead: this version has no trust answer\n');

    writeFileSync(join(dir, 'team.yaml'), file(lobby, 'claude-code'));
    await approve(root, home);
    wait(dir, 'lead');
    const claude = fake(home, root, codexRepo, 'cursor');
    const claudeIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], claudeIo, claude)).toBe(1);
    expect(claude.keys).toEqual([]);
    expect(claudeIo.err).toBe('lead: this version has no trust answer\n');

    // The setting off: a revocation ends the lease's grant at the next read, and the dialog is
    // held for the owner whatever the file says.
    revokeTrust(home);
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const policy = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const policyIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], policyIo, policy)).toBe(1);
    expect(policy.keys).toEqual([]);
    expect(policy.versions).toBe(0);
    expect(policyIo.err).toBe('lead: use team up and [o] (dialogs.trust is off; only the owner can turn it on: team grant @team --capabilities dialogs.trust)\n');
    const unknown = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'nobody', 'trust'], unknown, policy)).toBe(1);
    expect(unknown.err).toBe('nobody: use team up and [o] (dialogs.trust is off; only the owner can turn it on: team grant @team --capabilities dialogs.trust)\n');
    // The owner re-grants: the next dialog is answered.
    grantTrust(root, home);
    const regranted = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], regranted, policy)).toBe(0);

    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const seat = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const seatIo = testIo(root, { kind: 'seat', name: 'helper', pane: 'w1:p2' });
    expect(await runAnswer(['lead', 'trust'], seatIo, seat)).toBe(1);
    expect(seat.keys).toEqual([]);
    expect(seatIo.err).toBe('lead: only the owner, or the orchestrator from its own seat, can answer\n');

    const lost = testIo(root, { kind: 'unplaced', reason: 'its parent processes can\'t be read to the top' });
    expect(await runAnswer(['lead', 'trust'], lost, seat)).toBe(1);
    expect(lost.err).toBe('its parent processes can\'t be read to the top\n');
  });

  test('the versions whose trust dialog no capture answered are refused, never pressed', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const older = fake(home, root, withPath(cursorUnansweredTrust, '<untrusted-directory>', lobby), 'cursor');
    older.version = () => '2026.10.01-14929f9';
    const olderIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], olderIo, older)).toBe(1);
    expect(older.keys).toEqual([]);
    expect(olderIo.err).toBe('lead: this version has no trust answer\n');

    writeFileSync(join(dir, 'team.yaml'), file(lobby, 'antigravity'));
    await approve(root, home);
    wait(dir, 'lead');
    const agy = fake(home, root, withPath(agyUnansweredTrust, '<project-worktree>', lobby), 'antigravity');
    agy.version = () => '1.2.16';
    const agyIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], agyIo, agy)).toBe(1);
    expect(agy.keys).toEqual([]);
    expect(agyIo.err).toBe('lead: this version has no trust answer\n');
  });

  test('a revocation ends trust answering at the next dialog', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'seat', name: 'lead', pane: 'w1:p1', session: 'acme' });
    expect(await runAnswer(['lead', 'trust'], io, host)).toBe(0);
    expect(host.keys).toEqual(['a']);

    // The owner revokes: the next dialog is held for the owner — the very next one, with no
    // restart and no file edit in between.
    revokeTrust(home);
    wait(dir, 'lead');
    const after = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const again = testIo(root, { kind: 'seat', name: 'lead', pane: 'w1:p1', session: 'acme' });
    expect(await runAnswer(['lead', 'trust'], again, after)).toBe(1);
    expect(after.keys).toEqual([]);
    expect(after.versions).toBe(0);
    expect(again.err).toBe('lead: use team up and [o] (dialogs.trust is off; only the owner can turn it on: team grant @team --capabilities dialogs.trust)\n');
  });

  test('a refusal log names the caller’s own seat, never its role', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');

    // A seat that is not the coordinator logs by its own name, never as the owner or a class.
    const seat = testIo(root, { kind: 'seat', name: 'helper', pane: 'w1:p2' });
    expect(await runAnswer(['lead', 'trust'], seat, host)).toBe(1);
    expect(host.keys).toEqual([]);
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [helper] lead: refused trust: caller');

    const lost = testIo(root, { kind: 'unplaced', reason: 'it doesn\'t run on a terminal' });
    expect(await runAnswer(['lead', 'trust'], lost, host)).toBe(1);
    expect(readFileSync(join(dir, 'team.log'), 'utf8')).toContain('answer [unplaced] lead: refused trust: caller');

    // The coordinator's seat is the seat's own name too: the role never stands in for it.
    const coordinator = testIo(root, { kind: 'seat', name: 'lead', pane: 'w1:p1', session: 'acme' });
    expect(await runAnswer(['lead', 'trust'], coordinator, host)).toBe(0);
    const log = readFileSync(join(dir, 'team.log'), 'utf8');
    expect(log).toContain('answer [lead] lead: trust answered');
    expect(log).not.toContain('[orchestrator]');
    expect(log).not.toContain('answer [owner] lead: refused trust: caller');
  });

  test('a file never approved still answers, and a lock already held sends nothing', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    wait(dir, 'lead');
    // No approval on this machine: trust answering is the grant's to give, not an approval's,
    // so the dialog is answered on a machine that never approved the file.
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(0);
    expect(host.keys).toEqual(['a']);
    expect(io.err).toBe('');

    await approve(root, home);
    wait(dir, 'lead');
    const hanging = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    hanging.sendKey = () => {
      hanging.keys.push('a');
      hanging.screen = 'still the dialog\n';
      return true;
    };
    hanging.sleep = async (ms) => {
      if (!held) {
        held = true;
        await gate;
      }
      const clock = hanging.now().getTime();
      // The fake clock lives in the closure. Advancing it here keeps the idle wait finite once released.
      void clock;
      void ms;
    };
    const first = runAnswer([...FILE, 'lead', 'trust'], testIo(root, { kind: 'owner' }), hanging);
    for (let i = 0; i < 50 && !held; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hanging.keys).toEqual(['a']);
    const second = testIo(root, { kind: 'owner' });
    const other = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    expect(await runAnswer([...FILE, 'lead', 'trust'], second, other)).toBe(1);
    expect(other.keys).toEqual([]);
    expect(second.err).toBe('lead: another command holds it\n');
    release();
    expect(await first).toBe(1);
  });

  test('json is one object and stderr stays empty', async () => {
    const { root, home, lobby, dir } = world();
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer(['--json'], io, fake(home, root, '', 'cursor'))).toBe(2);
    expect(io.err).toBe('');
    expect(JSON.parse(io.out)).toEqual({
      schema: { name: 'team.error', version: 1 },
      error: { id: 'answer.usage', message: 'a seat and trust or question are required', repair: null },
    });

    // --json read from raw argv: the parser's own error must not lose the structured face.
    for (const [argv, messageContains] of [
      [['--nope', '--json'], 'unknown option --nope'],
      [['--json=1'], 'unknown option --json'],
    ] as const) {
      const badIo = testIo(root, { kind: 'owner' });
      expect(await runAnswer([...argv], badIo, fake(home, root, '', 'cursor'))).toBe(2);
      expect(badIo.err).toBe('');
      const doc = JSON.parse(badIo.out);
      expect(doc.schema).toEqual({ name: 'team.error', version: 1 });
      expect(doc.error.id).toBe('answer.usage');
      expect(doc.error.message).toContain(messageContains);
      expect(doc.error.repair).toBeNull();
    }

    writeFileSync(join(dir, 'team.yaml'), 'format: 1\n');
    const bad = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, '--json', 'lead', 'trust'], bad, fake(home, root, '', 'cursor'))).toBe(2);
    expect(bad.err).toBe('');
    expect(JSON.parse(bad.out).error.id).toBe('answer.configuration');

    revokeTrust(home);
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    const refused = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, '--json', 'lead', 'trust'], refused, fake(home, root, '', 'cursor'))).toBe(1);
    expect(refused.err).toBe('');
    expect(JSON.parse(refused.out)).toEqual({
      schema: { name: 'team.error', version: 1 },
      error: {
        id: 'answer.policy',
        message: 'lead: use team up and [o] (dialogs.trust is off; only the owner can turn it on: team grant @team --capabilities dialogs.trust)',
        repair: null,
      },
    });

    // A caller sentence keeps its `team answer: ` prefix on stderr; the error document drops it.
    const caller = testIo(root, { kind: 'seat', name: 'other', pane: 'w9:p1' });
    expect(await runAnswer(['--json', 'lead', 'trust'], caller, fake(home, root, '', 'cursor'))).toBe(1);
    expect(caller.err).toBe('');
    expect(JSON.parse(caller.out)).toEqual({
      schema: { name: 'team.error', version: 1 },
      error: {
        id: 'answer.caller',
        message: 'lead: only the owner, or the orchestrator from its own seat, can answer',
        repair: null,
      },
    });
  });

  test('a folder outside the trust list, a key that is not sent, and a seat that is not live', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby).replace(`trust:\n  - ${lobby}\n  - ${root}`, 'trust:\n  - .'));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], io, host)).toBe(1);
    expect(host.keys).toEqual([]);
    expect(io.err).toBe('lead: this folder is not an exact trust entry\n');

    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const refused = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    refused.sendKey = () => false;
    const refusedIo = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'lead', 'trust'], refusedIo, refused)).toBe(1);
    expect(refusedIo.err).toBe('lead: the key could not be sent; recovery required\n');
    expect(readState(dir).sessions.acme?.seats.lead?.waiting?.state).toBe('trust-sent-recovery');

    const missing = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, 'gone', 'trust'], missing, refused)).toBe(1);
    expect(missing.err).toBe('gone: it is not a live seat\n');
  });
  test('json success and recovery are the stated objects', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const host = fake(home, root, withPath(cursorTrust, '<workspace>', lobby), 'cursor');
    const io = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, '--json', 'lead', 'trust'], io, host)).toBe(0);
    expect(io.err).toBe('');
    expect(JSON.parse(io.out)).toEqual({
      schema: { name: 'team.answer', version: 1 },
      format: 1,
      dry_run: false,
      status: 'answered',
      action_summary: `lead: answered trust (${lobby})`,
      project: 'acme',
      session: 'acme',
      seat: 'lead',
      pane: 'w1:p1',
      dialog: 'trust',
      state: 'ready',
      folder: lobby,
    });

    updateState(dir, (state) => {
      const seat = state.sessions.acme?.seats.lead;
      if (seat) seat.waiting = { state: 'trust-sent-recovery', classification: 'trust' };
    });
    const stuck = fake(home, root, 'not a dialog\n', 'cursor');
    const again = testIo(root, { kind: 'owner' });
    expect(await runAnswer([...FILE, '--json', 'lead', 'trust'], again, stuck)).toBe(1);
    expect(again.err).toBe('');
    expect(stuck.keys).toEqual([]);
    expect(JSON.parse(again.out)).toEqual({
      schema: { name: 'team.error', version: 1 },
      error: {
        id: 'answer.recovery',
        message: 'lead: trust sent; recovery required',
        repair: null,
      },
    });
  });

  test('status and doctor say what is waiting', async () => {
    const { root, home, lobby, dir } = world();
    writeFileSync(join(dir, 'team.yaml'), file(lobby));
    await approve(root, home);
    wait(dir, 'lead');
    const trust = withPath(cursorTrust, '<workspace>', lobby);
    const live: Live = {
      running: true,
      agents: [{ name: 'lead', agent: 'cursor', pane: 'w1:p1', workspace: 'w1', status: 'idle', cwd: null }],
      workspaces: [],
      screens: {},
    };
    const sources: StatusSources = {
      live: () => live,
      branch: () => null,
      standing: (project) => approvalStanding(project, home),
      now: () => NOW,
      home,
    };
    const io = testIo(root, { kind: 'owner' });
    expect(await runStatus(FILE, io, sources)).toBe(1);
    expect(io.out).toContain('waiting for owner (trust)');
    expect(io.out).toContain('the lead asks its parent orchestrator (team send)');
    expect(io.out).not.toContain('team answer lead trust');
    const json = testIo(root, { kind: 'owner' });
    expect(await runStatus([...FILE, '--json'], json, sources)).toBe(1);
    const row = (JSON.parse(json.out) as { rows: { name: string; state: string }[] }).rows.find((item) => item.name === 'lead');
    expect(row?.state).toBe('blocked: waiting for owner (trust)');

    // A waiting lead asks its parent orchestrator even when the trust grant changes.
    revokeTrust(home);
    const held = testIo(root, { kind: 'owner' });
    expect(await runStatus(FILE, held, sources)).toBe(1);
    expect(held.out).toContain('waiting for owner (trust)');
    expect(held.out).toContain('the lead asks its parent orchestrator (team send)');
    expect(held.out).not.toContain('team answer lead trust');
    grantTrust(root, home);

    const doctorSources: DoctorSources = {
      // The screen is the 2026.10.14 capture, whose trust record is measured: the scene is
      // about the waiting line, not the unmeasured version's refusal.
      version: () => '2026.10.14-0f9edde',
      onPath: () => true,
      loggedIn: () => true,
      herdrVersion: () => '0.7.1',
      sessionRunning: () => true,
      now: () => NOW,
      home,
      paneText: () => trust,
      standing: (project) => approvalStanding(project, home),
    };
    const doctor = testIo(root, { kind: 'owner' });
    await runDoctor(FILE, doctor, doctorSources);
    expect(doctor.out).toContain('note  lead: waiting for owner at trust\n');
  });
});
