// A fresh Codex seat takes its rules and the general brief as standing instructions on its managed
// endpoint, so its first model turn is its first real message. Everything else keeps a first turn:
// a resume, a handover, a quiet start, and a seat with no endpoint. Plans and records only; nothing
// here starts a CLI.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resumeMustRideLine } from '../../src/commands/restart.ts';
import { validateTeamFile } from '../../src/file/validate.ts';
import { withFirstTurn } from '../../src/launch/first-turn.ts';
import { currentBriefClaim, GENERAL_BRIEF, GENERAL_BRIEF_SHA256, markBriefCarried } from '../../src/launch/general-brief.ts';
import { MAIL_FIRST_TURN, upPlan, type Step, type UpInput, type UpSeat } from '../../src/launch/plan.ts';
import { quietRulesDelivery, rulesFileHash, rulesLine, rulesLineWithMail } from '../../src/launch/rules-file.ts';
import { rulesOf } from '../../src/launch/rules.ts';
import { listUnread } from '../../src/mcp/inbox.ts';
import { profileFor } from '../../src/profiles/index.ts';
import { cliWordList, standingRulesText, STANDING_RULES_MAX_BYTES } from '../../src/profiles/profile.ts';
import { seatDropDir } from '../../src/queue/mail-tree.ts';
import { emptySession, readState, updateState } from '../../src/state.ts';

const LINE = 'Read /state/rules/coder.md (sha256 abcdefabcdef): your standing rules for this session; reply ready and wait for your brief.';
const CONV = '01a20733-6b1b-7421-8cb2-c2984473d15d';
const BRIEF_ID = '337c8ef7-fc02-5b12-96b4-1d7193ee1c70';

const folders: string[] = [];
afterEach(() => { for (const one of folders.splice(0)) rmSync(one, { recursive: true, force: true }); });
function folder(): string {
  const made = mkdtempSync(join(tmpdir(), 'standing-'));
  folders.push(made);
  return made;
}

function seat(extra: Partial<UpSeat> = {}): UpSeat {
  return {
    name: 'coder', cli: 'codex', launch: 'codex -m gpt-6.1-sol', cwd: '/w', label: 'coder', stopped: false,
    rules: 'Rules.', repairLine: 'repair', codexDaemon: 'on', rulesFile: { path: '/state/rules/coder.md', line: LINE },
    ...extra,
  };
}

function plan(one: UpSeat, extra: Partial<UpInput> = {}): Step[] {
  return upPlan({ root: '/w', session: 'acme', sessionRunning: true, watchAlive: true, watchLabel: 'Watch · acme', stateDir: '/w/.agents', seats: [one], ...extra });
}
const opOf = <K extends string>(steps: Step[], kind: K) => steps.find((step) => step.do?.do === kind)?.do as (Extract<Step['do'], { do: K }> | undefined);

describe('a fresh managed Codex seat', () => {
  test('takes its rules and the brief as standing instructions, in no word of its launch', () => {
    const rules = 'Private rule text 7f3a.';
    const steps = plan(seat({ rules }));
    const launch = opOf(steps, 'launch')!;
    expect(launch.rulesCarried).toBe(true);
    expect(launch.standingRules).toBe(`${rules}\n\n${GENERAL_BRIEF}`);
    // The text travels over the socket: no step of the plan holds it in an argument.
    for (const step of steps) {
      const argv = step.kind === 'run' ? step.argv.join(' ') : '';
      expect(argv).not.toContain(rules);
      expect(argv).not.toContain('developer_instructions');
    }
    expect(launch.command).not.toContain(rules);
    expect(launch.command).not.toContain('developer_instructions');
    expect(launch.command).not.toContain('reply ready');
    expect(cliWordList('codex', launch.command)?.at(-1)).not.toBe(LINE);
    expect(opOf(steps, 'deliver')?.awaitInbox).toBe('/w');
  });

  test('never asks for a ready reply in rules that stay in force on every turn', () => {
    const checked = validateTeamFile(`format: 1
project: acme
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - role: coordinator
    name: lead
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex
`);
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    const text = rulesOf(checked.team, checked.team.seats[0]!, '/w', null);
    expect(text).not.toContain('reply ready');
    expect(text.endsWith('These are standing rules, not a task.')).toBe(true);
  });

  test('with mail waiting, keeps the standing rules and gets a short inbox prompt', () => {
    const steps = plan(seat({ rulesFile: { path: '/state/rules/coder.md', line: LINE, mailWaits: true } }));
    const launch = opOf(steps, 'launch')!;
    expect(launch.standingRules).toBeDefined();
    expect(launch.standingPrompt).toBe(MAIL_FIRST_TURN);
    expect(launch.command).not.toContain(MAIL_FIRST_TURN);
    expect(opOf(steps, 'idle')?.readyWhileWorking).toBe('/w');
  });
});

describe('a launch that keeps the rules line as its first turn', () => {
  const keepsLine = (steps: Step[]) => {
    const launch = opOf(steps, 'launch')!;
    expect(launch.standingRules).toBeUndefined();
    expect(cliWordList('codex', launch.command)?.at(-1)).toBe(LINE);
    expect(opOf(steps, 'deliver')?.awaitInbox).toBeUndefined();
  };
  test('a resume', () => keepsLine(plan(seat({ launch: `codex -m gpt-6.1-sol resume ${CONV}` }))));
  test('a handover', () => keepsLine(plan(seat({ rulesFile: { path: '/state/rules/coder.md', line: LINE, firstTurn: true } }))));
  test('a quiet start', () => keepsLine(plan(seat(), { keepFirstTurn: true })));
  test('a seat with no managed endpoint', () => keepsLine(plan(seat({ codexDaemon: 'off' }))));
  test('rules too long for one request', () => keepsLine(plan(seat({ rules: 'x'.repeat(STANDING_RULES_MAX_BYTES + 1) }))));
});

describe('the standing text', () => {
  test('is the rules as they are', () => {
    expect(standingRulesText(profileFor('codex')!, 'a "b"\nc\u007f')).toBe('a "b"\nc\u007f');
  });
  test('a CLI with no such setting has none', () => {
    expect(standingRulesText(profileFor('gemini')!, 'Rules.')).toBeNull();
  });
});

describe('the brief a launch carried', () => {
  function world(sha = GENERAL_BRIEF_SHA256) {
    const root = folder();
    const dir = join(root, '.agents');
    mkdirSync(dir, { recursive: true });
    updateState(dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.briefs = { coder: { id: BRIEF_ID, at: '2026-11-05T01:00:00.000Z', incarnation: 'inc_0123456789ab', epoch: 'run_0123456789ab', sha256: sha, attempt: 0, stage: 'ready' } };
    });
    const drops = seatDropDir(root, 'acme', 'coder');
    mkdirSync(drops, { recursive: true });
    writeFileSync(join(drops, BRIEF_ID), 'a plain drop');
    return { root, dir, drops };
  }
  const unread = (root: string, drops: string) => listUnread(drops, { to: 'coder', root, session: 'acme' }, folder(), undefined, undefined, { legacy: 'include', queue: 'skip' }).map((one) => one.id);

  test('survives a state read and is no longer waiting mail', () => {
    const { root, dir, drops } = world();
    expect(unread(root, drops)).toEqual([BRIEF_ID]);
    expect(markBriefCarried(dir, 'acme', 'coder')).toBe(true);
    expect(currentBriefClaim(readState(dir).sessions.acme?.briefs?.coder)?.carried).toBe(true);
    expect(unread(root, drops)).toEqual([]);
  });

  test('another brief text is not what the instructions hold, and stays mail', () => {
    const { root, dir, drops } = world('0'.repeat(64));
    expect(markBriefCarried(dir, 'acme', 'coder')).toBe(false);
    expect(unread(root, drops)).toEqual([BRIEF_ID]);
  });

  test('a seat with other mail is marked for a first turn', () => {
    const { root, drops } = world();
    const other = '11111111-2222-4333-8444-555555555555';
    writeFileSync(join(drops, other), 'a plain drop');
    const delivery = { rulesFile: { path: '/p', line: 'l' } };
    // Plain drops are legacy, which the default listing leaves out: nothing real waits.
    expect(withFirstTurn(delivery, root, 'acme', 'coder', folder()).rulesFile).toEqual({ path: '/p', line: 'l' });
  });
});

describe('a restart that resumes', () => {
  test('puts the conversation on a shipped launcher’s line, and on a self-restart’s', () => {
    expect(resumeMustRideLine('codex', false)).toBe(true);
    expect(resumeMustRideLine('claude-code', false)).toBe(true);
    expect(resumeMustRideLine('my-team-launcher', false)).toBe(false);
    expect(resumeMustRideLine('my-team-launcher', true)).toBe(true);
  });
});

describe('a seat with mail waiting at launch', () => {
  test('its typed line asks it to act on the mail, in place of the ready reply', () => {
    const line = rulesLineWithMail(rulesLine('/state/rules/coder.md', 'abcdefabcdef'));
    expect(line).toContain('(sha256 abcdefabcdef)');
    expect(line).toContain(MAIL_FIRST_TURN);
    expect(line).toContain('instead of replying ready');
    expect(line).not.toContain('reply ready and wait');
  });

  test('a line that does not end with the ready request is left alone', () => {
    const handover = `${rulesLine('/state/rules/coder.md', 'abcdefabcdef')} Your predecessor wrote a handover.`;
    expect(rulesLineWithMail(handover)).toBe(handover);
  });

  test('a quiet start keeps the mail line, under the hash of its own text', () => {
    const text = 'rules\n';
    const path = '/state/rules/coder.md';
    const quiet = quietRulesDelivery({ text, path, line: rulesLineWithMail(rulesLine(path, rulesFileHash(text))) });
    expect(quiet.line).toContain(MAIL_FIRST_TURN);
    expect(quiet.line).toContain(rulesFileHash(quiet.text));
    const plain = quietRulesDelivery({ text, path, line: rulesLine(path, rulesFileHash(text)) });
    expect(plain.line).toContain('reply ready and wait');
  });
});
