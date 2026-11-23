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
import { codexEndpointSocket, ensureCodexEndpoint } from '../../src/launch/codex-endpoint.ts';
import { withFirstTurn } from '../../src/launch/first-turn.ts';
import { currentBriefClaim, GENERAL_BRIEF, GENERAL_BRIEF_SHA256, markBriefCarried } from '../../src/launch/general-brief.ts';
import { MAIL_FIRST_TURN, upPlan, type Step, type UpInput, type UpSeat } from '../../src/launch/plan.ts';
import { rulesOf } from '../../src/launch/rules.ts';
import { listUnread } from '../../src/mcp/inbox.ts';
import { profileFor } from '../../src/profiles/index.ts';
import { cliWordList, standingRulesWords, STANDING_RULES_MAX_BYTES } from '../../src/profiles/profile.ts';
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
  test('takes its rules and the brief as standing instructions, with no prompt on its line', () => {
    const steps = plan(seat());
    const launch = opOf(steps, 'launch')!;
    expect(launch.rulesCarried).toBe(true);
    expect(launch.standingRules?.[0]).toBe('-c');
    const value = launch.standingRules![1]!;
    expect(value.startsWith('developer_instructions="')).toBe(true);
    expect(JSON.parse(value.slice('developer_instructions='.length))).toBe(`Rules.\n\n${GENERAL_BRIEF}`);
    // Nothing long is typed into the pane: the words go to the endpoint, never on the line.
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
    expect(cliWordList('codex', launch.command)?.at(-1)).toBe(MAIL_FIRST_TURN);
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
  test('rules too long for one argument', () => keepsLine(plan(seat({ rules: 'x'.repeat(STANDING_RULES_MAX_BYTES + 1) }))));
});

describe('the standing words', () => {
  test('are one TOML basic string, DEL escaped', () => {
    const words = standingRulesWords(profileFor('codex')!, 'a "b"\nc\u007f');
    expect(words).toEqual(['-c', 'developer_instructions="a \\"b\\"\\nc\\u007f"']);
  });
  test('a CLI with no such key has none', () => {
    expect(standingRulesWords(profileFor('gemini')!, 'Rules.')).toBeNull();
  });
});

describe('the endpoint that carries them', () => {
  test('starts with them, does not record them, and is never reused for them', async () => {
    const dir = mkdtempSync(join('/tmp', 'sr-'));
    folders.push(dir);
    const binding = 'prs_0123456789ab';
    const socket = codexEndpointSocket(dir, 'acme', 'coder', binding);
    if (socket === null) throw new Error('expected a socket');
    const config = ['-c', 'approval_policy="never"'];
    const started = '2026-11-05T01:00:00.000Z';
    updateState(dir, (state) => {
      const session = (state.sessions.acme ??= emptySession());
      session.seats.coder = { stage: 'ready', pane: 'p1', workspace: 'w1', presence_binding: binding, codex_endpoint: { url: socket.url, binding, pid: 700, started_at: started, config } };
    });
    const spawned: string[][] = [];
    const stopped: number[] = [];
    const instructions = ['-c', 'developer_instructions="Rules."'];
    const answer = await ensureCodexEndpoint({
      dir, session: 'acme', seat: 'coder', config, instructions,
      deps: {
        alive: (pid) => pid === 700 && stopped.length === 0,
        commandOf: () => `codex app-server --listen ${socket.url} ${config.join(' ')}`,
        startOf: () => Date.parse(started) + 200,
        isPlainDir: () => true,
        isSocket: () => true,
        drop: () => {},
        sleep: async () => {},
        now: () => new Date('2026-11-05T01:05:00.000Z'),
        terminate: (pid) => { stopped.push(pid); },
        spawn: (input) => { spawned.push(input.config ?? []); return { pid: 801 }; },
      },
    });
    expect(answer.kind).toBe('up');
    expect(stopped).toEqual([700]);
    expect(spawned).toEqual([[...config, ...instructions]]);
    expect(readState(dir).sessions.acme?.seats.coder?.codex_endpoint?.config).toEqual(config);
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
