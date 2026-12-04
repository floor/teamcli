// The signing drift: what a seat's registry record says it signs as against what its pane runs.
// The record's `signing` triple is the launch's own declaration (`src/registry/sync.ts`), and the
// commits a seat writes are checked against it — so a pane running another model than the record
// signs is a finding `team check` prints as `signs as X, runs Y`, with the re-record or the
// relaunch beside it. The record's own words spell X, unless the file still declares exactly what
// the record signs: then the seat's `display` spelling stands, the spelling every other line
// gives it. Nothing here writes: the check is a read, and the record is only re-made by
// `team register` once the drift is accepted. A team the registry holds no record for reads as
// before, and a screen the reader cannot name a model from — unread, or another maker's through
// Claude Code — is never wrong.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTeamCheck } from '../src/check/team.ts';
import type { HerdrAgent } from '../src/herdr.ts';
import { registerAgent } from '../src/registry/agents.ts';
import type { AgentSigning } from '../src/registry/agents.ts';
import { teamIdOf } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
import { approvalStanding } from '../src/store/store.ts';
import type { Live } from '../src/status/compare.ts';
import { watchLabel } from '../src/watch/pane.ts';
import { testIo } from './helpers.ts';

const example = readFileSync(new URL('./fixtures/example.yaml', import.meta.url), 'utf8');
const NOW = new Date('2026-10-04T09:00:00Z');

const claudeScreen = (model: string) => `❯ \n${'─'.repeat(40)}\n  main · …/acme · ${model} · S: $1.2 · W: 12%\n  ⏵⏵ bypass permissions on\n`;
const codexScreen = (name: string) => readFileSync(new URL(`./fixtures/codex/0.157.0/${name}.txt`, import.meta.url), 'utf8');

function agent(name: string | null, workspace: string, status = 'idle', kind = 'claude'): HerdrAgent {
  return { name, agent: kind, pane: `${workspace}:p1`, workspace, status, cwd: null };
}

/** A seat's pane as the fixture shows it, so a scene names the pane without writing its shape. */
const paneOf = (live: Live, name: string): string => live.agents.find((one) => one.name === name)?.pane ?? '';

// The example's team as herdr would show it; the codex seat's pane is added by the scenes that
// need its captured footer.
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

let base: string;
let root: string;
let home: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'team-signing-')));
  root = join(base, 'acme-web');
  home = join(base, 'home');
  mkdirSync(join(root, '.agents'), { recursive: true });
  mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, '.agents/team.yaml'), example);
  // The state a launch leaves: every live seat recorded on its own pane. The signing drift is
  // read on the pane the state recorded, as the attention and label differences read theirs.
  updateState(join(root, '.agents'), (state) => {
    const session = (state.sessions['acme-web'] ??= emptySession());
    for (const [name, workspace] of [
      ['claude-coordinator-acme', 'w1'],
      ['codex-acme', 'w2'],
      ['deepseek-acme', 'w3'],
      ['deepseek-acme-2', 'w4'],
    ] as const) {
      session.seats[name] = { stage: 'ready', pane: `${workspace}:p1`, workspace };
    }
  });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

// One agent record, the way a launch would have written it: the seat's own pane and session, and
// the signing triple under test.
function record(seat: string, signing: AgentSigning, pane: string, over: { team?: string; cli?: string; lab?: string; launch?: string } = {}) {
  return registerAgent(home, {
    name: seat,
    signing,
    lab: over.lab ?? 'openai',
    cli: over.cli ?? 'codex',
    launcher: null,
    launch: over.launch ?? 'codex',
    reach: { team: over.team ?? teamIdOf(root), seat, session: 'acme-web', pane, address: null },
    mcp: [],
    skills: [],
    lifecycle: 'running',
    by: 'the test',
  });
}

function check(live: Live = built(), development = false, modelCatalogue?: () => readonly string[] | null) {
  const io = testIo(root, { kind: 'owner' });
  if (development) io.env.TEAMCLI_DEV_MODE = '1';
  const code = runTeamCheck({ file: '.agents/team.yaml' }, io, {
    live: () => live,
    ...(modelCatalogue === undefined ? {} : { modelCatalogue }),
    branch: () => 'main',
    standing: (at) => approvalStanding(at, home),
    now: () => NOW,
    home,
  });
  return { code, out: io.out, err: io.err };
}

// The registry as it stands on disk: every agent file's bytes, for the scenes that prove the
// check read it and wrote nothing.
function registryOnDisk(): Record<string, string> {
  const dir = join(home, '.config', 'team', 'agents');
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) out[name] = readFileSync(join(dir, name), 'utf8');
  return out;
}

describe('the signing drift', () => {
  test('only a successful catalogue with the base model and no effort variants suggests unsetting effort', () => {
    const file = join(root, '.agents/team.yaml');
    writeFileSync(file, example.replace(
      /    name: codex-acme\n[\s\S]*?    parked: true/,
      '    name: codex-acme\n    cli: cursor\n    vendor: xai\n    model: Grok\n    version: "4.7"\n    effort: medium\n    launch: cursor-agent --model grok-4.7',
    ));
    const live = built();
    live.agents[1] = agent('codex-acme', 'w2', 'idle', 'cursor');
    live.screens['w2:p1'] = readFileSync(new URL('./fixtures/cursor/2.0.9/live-idle.txt', import.meta.url), 'utf8')
      .replace('256K High', '256K');
    const finding = 'team config unset seats.codex-acme.effort';
    expect(check(live, true, () => ['grok-4.7', 'grok-4.7-fast']).out).toContain(finding);
    expect(check(live, true, () => ['grok-4.7', 'grok-4.7-high']).out).not.toContain(finding);
    expect(check(live, true, () => null).out).not.toContain(finding);
    live.screens['w2:p1'] = live.screens['w2:p1']!.replace('256K ·', '256K None ·');
    const none = check(live, true, () => ['grok-4.7']).out;
    expect(none).toContain(finding);
    expect(none).not.toContain('effort none, file says medium');
  });

  test('a record that signs what the pane runs is no finding', () => {
    record('codex-acme', { model: 'GPT Terra', version: '5.6', role: 'implementer' }, 'w2:p1');
    const live = { ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } };
    const { out } = check(live);
    expect(out).not.toContain('signs as');
    // The pane still runs another model than the file declares — that finding is the file's, and
    // it stands beside this one, unchanged.
    expect(out).toContain('codex-acme: running GPT Terra 5.6 medium, file says GPT-6 Sol');
  });

  test('a record spelling the same model in another word order is no finding', () => {
    // The record carries the display order with the version written into the model name; the
    // pane runs the split spelling. The words and the version are the same, so no drift.
    record('codex-acme', { model: 'GPT Terra 5.6', version: '5.6', role: 'implementer' }, 'w2:p1');
    const live = { ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } };
    const { out } = check(live);
    expect(out).not.toContain('signs as codex-acme');
  });

  test('a record that signs another model than the pane runs is a finding, and nothing is written', () => {
    record('codex-acme', { model: 'GPT Sol', version: '6', role: 'implementer' }, 'w2:p1');
    const before = registryOnDisk();
    const { code, out } = check({ ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } });
    expect(out).toContain('difference: codex-acme: signs as GPT-6 Sol, runs GPT Terra 5.6');
    expect(out).toContain(
      "  repair: update the team file's model, then team register codex-acme, " +
        'or relaunch on the recorded model (team remove codex-acme --keep, then team add codex-acme)',
    );
    expect(code).toBe(1);
    expect(registryOnDisk()).toEqual(before);
  });

  test('a name herdr lists on another pane than the state recorded is not the seat', () => {
    record('codex-acme', { model: 'GPT Sol', version: '6', role: 'implementer' }, 'w2:p1');
    // herdr now lists the name on the watchdog's pane; the state still records the seat on
    // w2:p1, so the screen there is not this seat's and no drift is read from it.
    const live = built();
    live.agents = live.agents.map((item) =>
      item.name === 'codex-acme' ? { ...item, pane: 'w9:p1', workspace: 'w9' } : item,
    );
    live.screens = { ...live.screens, 'w9:p1': codexScreen('idle') };
    const { out } = check(live);
    expect(out).not.toContain('signs as');
  });

  test('a lead\'s relaunch names the whole team, and the file\'s display spells the record', () => {
    record('claude-coordinator-acme', { model: 'Claude Opus', version: '5.5', role: 'project coordinator' }, 'w1:p1', {
      cli: 'claude-code',
      lab: 'anthropic',
    });
    const live = { ...built(), screens: { 'w1:p1': claudeScreen('Fable 5.1') } };
    const { out } = check(live);
    expect(out).toContain('difference: claude-coordinator-acme: signs as Claude Opus 5.5, runs Claude Fable 5.1');
    expect(out).toContain(
      "  repair: update the team file's model, then team register claude-coordinator-acme, " +
        'or relaunch on the recorded model (team down, then team up (to restart the whole team))',
    );
  });

  test('a file edited past the record spells the record\'s own words', () => {
    record('codex-acme', { model: 'GPT Sol', version: '6', role: 'implementer' }, 'w2:p1');
    // The file now declares what the pane runs: the model drift is gone, and the stale record is
    // all that is left — spelled as it stands, never through the file's display.
    writeFileSync(
      join(root, '.agents/team.yaml'),
      example.replace('    model: GPT Sol\n    version: "6"', '    model: GPT Terra\n    version: "5.6"').replace('    display: GPT-6 Sol', '    display: GPT-5.6 Terra'),
    );
    const { out } = check({ ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } });
    expect(out).toContain('difference: codex-acme: signs as GPT Sol 6, runs GPT Terra 5.6');
    expect(out).not.toContain('signs as GPT-5.6 Terra');
  });

  test('a seat the registry holds no record for is not a finding', () => {
    record('codex-acme', { model: 'GPT Sol', version: '6', role: 'implementer' }, 'w2:p1', { team: 'deadbeef0000' });
    const live = { ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } };
    const { out } = check(live);
    // Another team's record is not this seat's; nor is a seat with no record at all.
    expect(out).not.toContain('signs as');
  });

  test('a provider wrapper\'s Claude Code screen is never a drift against the registry signing', () => {
    record('deepseek-acme', { model: 'DeepSeek Flash', version: 'V4.1', role: 'implementer' }, 'w3:p1', {
      cli: 'claude-code',
      lab: 'deepseek',
      // The record names the launch it ran, as `team up` writes it: the seat's own wrapper.
      launch: 'team-deepseek',
    });
    // The seat runs another maker's model through its launcher, and Claude Code's footer prints
    // its own default family whatever the launcher selected: that family is not the seat's model,
    // so it is never a difference. The signing and the screen's own id compare here instead.
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    const live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { out } = check(live);
    expect(out).not.toContain('signs as');
  });

  test('a bare Claude Code launch of a foreign model is compared with the registry signing', () => {
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    record('deepseek-acme', { model: 'DeepSeek Flash', version: 'V4.1', role: 'implementer' }, pane, {
      cli: 'claude-code',
      lab: 'deepseek',
      launch: 'claude',
    });
    // No launcher: the CLI cannot run the signed model, and the family on its screen is the
    // contradiction the record needs — still compared, like the bare launch it is.
    writeFileSync(
      join(root, '.agents/team.yaml'),
      example.replace('launch: team-deepseek', 'launch: claude'),
    );
    const live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { out } = check(live);
    expect(out).toContain('difference: deepseek-acme: signs as DeepSeek V4.1 Flash, runs Claude Opus 5.5');
  });

  // The provenance is the launch the record was made from: a team file edited after the launch —
  // to name a wrapper, or to name the bare CLI — cannot say what the running process started.
  test('a recorded wrapper launch speaks for the pane, whatever launch line the file carries now', () => {
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    record('deepseek-acme', { model: 'DeepSeek Flash', version: 'V4.1', role: 'implementer' }, pane, {
      cli: 'claude-code',
      lab: 'deepseek',
      launch: 'team-deepseek',
    });
    writeFileSync(join(root, '.agents/team.yaml'), example.replace('launch: team-deepseek', 'launch: claude'));
    const live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { out } = check(live);
    expect(out).not.toContain('signs as');
  });

  test('a recorded bare launch is compared even when the file now names a wrapper', () => {
    const shown = built();
    const pane = paneOf(shown, 'deepseek-acme');
    record('deepseek-acme', { model: 'DeepSeek Flash', version: 'V4.1', role: 'implementer' }, pane, {
      cli: 'claude-code',
      lab: 'deepseek',
      launch: 'claude',
    });
    // The file still carries the example's `team-deepseek`: the record proves the CLI itself ran,
    // so the Claude family on the pane contradicts the foreign model it signs.
    const live = { ...shown, screens: { ...shown.screens, [pane]: claudeScreen('Opus 5.5') } };
    const { out } = check(live);
    expect(out).toContain('difference: deepseek-acme: signs as DeepSeek V4.1 Flash, runs Claude Opus 5.5');
  });
});

test('development mode tells the lead how to repair model and effort drift in place', () => {
  record('codex-acme', { model: 'GPT Sol', version: '6', role: 'implementer' }, 'w2:p1');
  const { out } = check({ ...built(), screens: { ...built().screens, 'w2:p1': codexScreen('idle') } }, true);
  expect(out).toContain("who: the team's lead");
  expect(out).toContain('team restart codex-acme --when-idle');
  expect(out).toContain('team config set seats.codex-acme.model=<model> seats.codex-acme.version=<version>');
  expect(out).not.toContain('team remove codex-acme --keep');
});
