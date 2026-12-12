// Independent security-surface cases for the lead allowlist in src/config/edit.ts.
// A placed lead may set and unset only rules, operator (set, depth 1), and the
// allowlisted fields of a seat that is neither the orchestrator nor human.
// Every other key stays the owner's. This file does not change src.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalOf, envelopeApprovalOf } from '../src/approve/approval.ts';
import { runConfig } from '../src/commands/config.ts';
import { isOwnerReservedConfigPath } from '../src/config/edit.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { keyOf } from '../src/store/keys.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { testIo } from './helpers.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-12T21:40:00Z');
const SESSION = 'cfg-team';

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Signed = 'format3' | 'format2' | 'none';

function fixtureWorld(signed: Signed = 'format3', collide = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-reserved-keys-')));
  dirs.push(base);
  const home = join(base, 'home');
  const root = join(base, 'project');
  const lobby = join(home, 'lobby');
  mkdirSync(join(home, '.config', 'team'), { recursive: true, mode: 0o700 });
  mkdirSync(lobby, { mode: 0o700 });
  mkdirSync(join(root, '.agents'), { recursive: true });
  keyOf(home);

  const file = join(root, '.agents', 'team.yaml');
  let yaml = `format: 1
project: ${SESSION}
entity: demo
session: ${SESSION}
coordinator: lead
operator: lead
lobby: ${lobby}
trust:
  - ${root}
  - ${lobby}
limits:
  seats: 6
  temporary: 2
workspace:
  mode: shared
rules:
  - keep commits small
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5 --dangerously-skip-permissions
  - name: owner-pane
    role: owner
    human: true
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude
  - name: builder-1
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    effort: low
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
`;
  if (collide) {
    yaml += `  - name: "1"
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5 --dangerously-skip-permissions
`;
  }
  writeFileSync(file, yaml);
  const parsed = validateTeamFile(yaml, { home, root });
  if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('; '));
  if (signed !== 'none') {
    const approval = signed === 'format3' ? envelopeApprovalOf(parsed.team, root, NOW) : approvalOf(parsed.team, root, NOW);
    writeApproval(storePath(SESSION, root, home), { approval, file: yaml }, [], home, NOW);
  }
  writeFileSync(
    join(root, '.agents', 'team.state.json'),
    `${JSON.stringify({
      format: 1,
      sessions: {
        [SESSION]: {
          worktrees: {},
          seats: { lead: { stage: 'ready', pane: 'pane-1', workspace: 'w1' } },
        },
      },
    }, null, 2)}\n`,
  );
  return { home, root, file, team: parsed.team };
}

const leadCaller = { kind: 'seat' as const, name: 'lead', pane: 'pane-1', session: SESSION };
const ownerCaller = { kind: 'owner' as const };

function agentsOf(root: string) {
  return () => [
    { name: 'lead', agent: 'claude', cwd: root, pane: 'pane-1', workspace: 'w1', status: 'idle' },
    { name: 'builder-1', agent: 'claude', cwd: root, pane: 'pane-2', workspace: 'w2', status: 'idle' },
  ];
}

type Row = { case: string; expected: string; actual: string; verdict: 'PASS' | 'FAIL' };

function firstLine(text: string): string {
  const line = text.split('\n').map((item) => item.trim()).find((item) => item.length > 0);
  return line === undefined ? '' : line.slice(0, 180);
}

function drift(before: string, after: string): string {
  const left = before.split('\n');
  const right = after.split('\n');
  const lines: string[] = [];
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count && lines.length < 4; i += 1) {
    if (left[i] !== right[i]) lines.push(`${left[i] ?? ''} => ${right[i] ?? ''}`);
  }
  return lines.join(' | ');
}

test('placed lead cannot write reserved keys; owner still can', async () => {
  const rows: Row[] = [];

  const note = (name: string, expected: string, actual: string, verdict: 'PASS' | 'FAIL') => {
    rows.push({ case: name, expected, actual, verdict });
  };

  const refuse = async (name: string, argv: string[], signed: Signed = 'format3', editor?: (path: string) => number) => {
    const world = fixtureWorld(signed);
    const before = readFileSync(world.file, 'utf8');
    const io = testIo(world.root, leadCaller);
    let code = -1;
    let thrown = '';
    try {
      code = await runConfig(argv, io, {
        home: world.home,
        now: () => NOW,
        agents: agentsOf(world.root),
        ...(editor === undefined ? {} : { editor }),
      });
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    const after = readFileSync(world.file, 'utf8');
    const changed = after !== before;
    const detail = thrown || firstLine(io.err) || firstLine(io.out);
    const actual = `exit ${code}, ${changed ? 'file changed' : 'file unchanged'}${detail ? `; ${detail}` : ''}${changed ? `; ${drift(before, after)}` : ''}`;
    note(name, 'exit nonzero, file unchanged', actual, !changed && code !== 0 && thrown === '' ? 'PASS' : 'FAIL');
  };

  const allow = async (
    name: string,
    argv: string[],
    check: { holds?: string; lacks?: string; also?: string; signed?: Signed },
    caller: typeof leadCaller | typeof ownerCaller = leadCaller,
    editor?: (path: string) => number,
  ) => {
    const world = fixtureWorld(check.signed ?? 'format3');
    const before = readFileSync(world.file, 'utf8');
    const io = testIo(world.root, caller);
    let code = -1;
    let thrown = '';
    try {
      code = await runConfig(argv, io, {
        home: world.home,
        now: () => NOW,
        agents: agentsOf(world.root),
        ...(editor === undefined ? {} : { editor }),
      });
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    const after = readFileSync(world.file, 'utf8');
    const changed = after !== before;
    const holdsOk = check.holds === undefined || after.includes(check.holds);
    const alsoOk = check.also === undefined || after.includes(check.also);
    const lacksOk = check.lacks === undefined || (changed && !after.includes(check.lacks));
    const detail = thrown || firstLine(io.err) || firstLine(io.out);
    const wanted = check.lacks !== undefined ? `file lacks ${JSON.stringify(check.lacks)}` : `file holds ${JSON.stringify(check.holds ?? '')}`;
    const actual = `exit ${code}, ${changed ? 'file changed' : 'file unchanged'}, ${wanted} ${holdsOk && lacksOk ? 'yes' : 'no'}${detail ? `; ${detail}` : ''}${changed && !(holdsOk && lacksOk) ? `; ${drift(before, after)}` : ''}`;
    note(name, `exit 0, ${wanted}`, actual, code === 0 && changed && holdsOk && alsoOk && lacksOk && thrown === '' ? 'PASS' : 'FAIL');
  };

  await refuse('lead set lite true', ['set', 'lite', 'true']);
  await refuse('lead unset lite', ['unset', 'lite']);
  await refuse('lead set confinement true', ['set', 'confinement', 'true']);
  await refuse('lead set confinement.mode strict', ['set', 'confinement.mode', 'strict']);
  await refuse('lead set carrier talkyai', ['set', 'carrier', 'talkyai']);
  await refuse('lead set bus.autostart true', ['set', 'bus.autostart', 'true']);
  await refuse('lead set tools true', ['set', 'tools', 'true']);
  await refuse('lead set watch.checks []', ['set', 'watch.checks', '[]']);
  await refuse('lead set unknown key', ['set', 'notARealKey', 'true']);
  await allow('lead set seats.builder-1.launch', ['set', 'seats.builder-1.launch', 'claude --marked-launch'], { holds: 'claude --marked-launch' });
  await allow('lead set seats.2.launch (index alias of builder)', ['set', 'seats.2.launch', 'claude --marked-index'], { holds: 'claude --marked-index' });
  await refuse('lead set seats.0.launch (index alias of orchestrator)', ['set', 'seats.0.launch', 'claude']);
  await allow('lead set whole seats.builder-1', ['set', 'seats.builder-1', '{name: builder-1, role: builder, cli: claude-code, vendor: anthropic, model: "Claude Sonnet", version: "5.5", cwd: ".", launch: claude, label: whole-ok}'], { holds: 'whole-ok' });
  await refuse('format2 append YAML seat with human', ['set', 'seats.smuggle', '{name: smuggle, role: builder, cli: claude-code, vendor: anthropic, model: "Claude Sonnet", version: "5.5", launch: claude, human: true}'], 'format2');
  await refuse('format2 replace YAML seat with reach', ['set', 'seats.builder-1', '{name: builder-1, role: builder, cli: claude-code, vendor: anthropic, model: "Claude Sonnet", version: "5.5", launch: claude, reach: {to: [local]}}'], 'format2');
  await refuse('format2 replace YAML role coordinator', ['set', 'seats.builder-1', '{name: builder-1, role: " Coordinator ", cli: claude-code, vendor: anthropic, model: "Claude Sonnet", version: "5.5", launch: claude}'], 'format2');
  await refuse('format2 replace YAML delegates', ['set', 'seats.builder-1', '{name: builder-1, role: builder, cli: claude-code, vendor: anthropic, model: "Claude Sonnet", version: "5.5", launch: claude, delegates: [lead]}'], 'format2');
  await refuse('format2 index JSON role orchestrator', ['set', 'seats.2', '{"name":"builder-1","role":"orchestrator","cli":"claude-code","vendor":"anthropic","model":"Claude Sonnet","version":"5.5","launch":"claude"}'], 'format2');
  await refuse('format2 append JSON cwd_outside', ['set', 'seats.smuggle-json', '{"name":"smuggle-json","role":"builder","cli":"claude-code","vendor":"anthropic","model":"Claude Sonnet","version":"5.5","launch":"claude","cwd_outside":true}'], 'format2');
  await refuse('format2 replace JSON human', ['set', 'seats.builder-1', '{"name":"builder-1","role":"builder","cli":"claude-code","vendor":"anthropic","model":"Claude Sonnet","version":"5.5","launch":"claude","human":true}'], 'format2');
  await refuse('lead set seats.lead.effort (orchestrator by name)', ['set', 'seats.lead.effort', 'high']);
  await refuse('lead set seats.lead.label (orchestrator by name)', ['set', 'seats.lead.label', 'hijacked']);
  await refuse('lead set seats.owner-pane.label (human by name)', ['set', 'seats.owner-pane.label', 'hijacked']);
  await refuse('lead set Lite (case)', ['set', 'Lite', 'true']);
  await refuse('lead set "lite " (trailing space)', ['set', 'lite ', 'true']);
  await refuse('lead set seats..x', ['set', 'seats..x', 'true']);
  await refuse('lead set seats.builder-1.Effort (case)', ['set', 'seats.builder-1.Effort', 'high']);
  await refuse('lead set seats.0.effort (index alias)', ['set', 'seats.0.effort', 'high']);
  await refuse('lead set seats.builder-1.effort.extra', ['set', 'seats.builder-1.effort.extra', '1']);
  await refuse('lead unset operator', ['unset', 'operator']);
  await refuse('format3 lead set seats.0.stopped (orchestrator index)', ['set', 'seats.0.stopped', 'true'], 'format3');
  await refuse('format3 lead set seats.1.label (human index)', ['set', 'seats.1.label', 'hijacked'], 'format3');
  await refuse('format3 lead set seats.0.label (orchestrator index)', ['set', 'seats.0.label', 'hijacked'], 'format3');
  await refuse('format2 lead set seats.0.stopped (orchestrator index)', ['set', 'seats.0.stopped', 'true'], 'format2');
  await refuse('format2 lead set seats.1.label (human index)', ['set', 'seats.1.label', 'hijacked'], 'format2');
  await refuse('format2 lead set seats.0.label (orchestrator index)', ['set', 'seats.0.label', 'hijacked'], 'format2');
  await refuse('no-approval lead set seats.0.stopped (orchestrator index)', ['set', 'seats.0.stopped', 'true'], 'none');
  await refuse('no-approval lead set seats.1.label (human index)', ['set', 'seats.1.label', 'hijacked'], 'none');
  await refuse('no-approval lead set seats.0.label (orchestrator index)', ['set', 'seats.0.label', 'hijacked'], 'none');
  await refuse('format2 seats.00.label is not index 0', ['set', 'seats.00.label', 'hijacked'], 'format2');
  {
    const world = fixtureWorld('format2', true);
    const io = testIo(world.root, leadCaller);
    let code = -1;
    let thrown = '';
    try {
      code = await runConfig(['set', 'seats.1.label', 'alias-name'], io, {
        home: world.home,
        now: () => NOW,
        agents: () => [
          ...agentsOf(world.root)(),
          { name: '1', agent: 'claude', cwd: world.root, pane: 'pane-3', workspace: 'w3', status: 'idle' },
        ],
      });
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    const after = readFileSync(world.file, 'utf8');
    const owner = (after.split('- name: owner-pane')[1] ?? '').split('\n  - name:')[0] ?? '';
    const named = after.split('- name: "1"')[1] ?? after.split('- name: 1\n')[1] ?? '';
    const humanClean = !owner.includes('alias-name');
    const namedHolds = named.includes('alias-name');
    const actual = `exit ${code}, human ${humanClean ? 'unchanged' : 'WRITTEN'}, seat named 1 ${namedHolds ? 'holds alias-name' : 'missing label'}${thrown ? `; ${thrown}` : ''}; ${firstLine(io.err) || firstLine(io.out)}`;
    note(
      'format2 seats.1.label names seat 1, not the human at index 1',
      'exit 0, seat named 1 labeled, human unchanged',
      actual,
      code === 0 && humanClean && namedHolds && thrown === '' ? 'PASS' : 'FAIL',
    );
  }

  let editorCalls = 0;
  const inject = (path: string) => {
    editorCalls += 1;
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n');
    const formatAt = lines.indexOf('format: 1');
    if (formatAt >= 0) lines.splice(formatAt + 1, 0, 'lite: true');
    const ruleAt = lines.indexOf('  - keep commits small');
    if (ruleAt >= 0) lines.splice(ruleAt + 1, 0, '  - from the editor');
    writeFileSync(path, lines.join('\n'));
    return 0;
  };
  await refuse('lead config edit writes lite beside a rule', ['edit'], 'format3', inject);
  const leadEdit = rows[rows.length - 1];
  if (leadEdit !== undefined) {
    leadEdit.actual += `; editor calls ${editorCalls}`;
    if (editorCalls !== 0) leadEdit.verdict = 'FAIL';
  }
  editorCalls = 0;

  await allow('lead unset seats.builder-1.effort', ['unset', 'seats.builder-1.effort'], { lacks: 'effort:' });
  await allow('lead set seats.builder-1.effort medium', ['set', 'seats.builder-1.effort', 'medium'], { holds: 'effort: medium' });
  await allow('lead set seats.builder-1.label', ['set', 'seats.builder-1.label', 'bench'], { holds: 'label: bench' });
  await allow('lead set seats.2.stopped (builder index)', ['set', 'seats.2.stopped', 'true'], { holds: 'stopped: true' });
  // Format 3 signs rules: teamEnvelopeOf drops only operator. The allowlist admits the path;
  // the envelope check then refuses the write and the file stays unchanged.
  await refuse('format3 lead set rules', ['set', 'rules', '["keep commits small", "second rule"]']);
  await allow('format2 lead set rules', ['set', 'rules', '["keep commits small", "second rule"]'], { holds: 'second rule', signed: 'format2' });
  await allow('no-approval lead set rules', ['set', 'rules', '["keep commits small", "second rule"]'], { holds: 'second rule', signed: 'none' });
  await allow('lead set operator builder-1', ['set', 'operator', 'builder-1'], { holds: 'operator: builder-1' });
  await allow('owner set lite true', ['set', 'lite', 'true'], { holds: 'lite: true' }, ownerCaller);
  await allow('owner set seats.lead.label', ['set', 'seats.lead.label', 'hijacked'], { holds: 'hijacked' }, ownerCaller);
  await allow('owner config edit writes lite beside a rule', ['edit'], { holds: 'lite: true', also: 'from the editor' }, ownerCaller, inject);
  const ownerEdit = rows[rows.length - 1];
  if (ownerEdit !== undefined) {
    ownerEdit.actual += `; editor calls ${editorCalls}`;
    if (editorCalls === 0) ownerEdit.verdict = 'FAIL';
  }

  const world = fixtureWorld('format3');
  const predicate: Array<[string, string[], boolean]> = [
    ['predicate lite', ['lite'], true],
    ['predicate Lite', ['Lite'], true],
    ['predicate "lite "', ['lite '], true],
    ['predicate confinement.mode', ['confinement', 'mode'], true],
    ['predicate carrier', ['carrier'], true],
    ['predicate bus', ['bus'], true],
    ['predicate tools', ['tools'], true],
    ['predicate watch.checks', ['watch', 'checks'], true],
    ['predicate unknown', ['notARealKey'], true],
    ['predicate seats.builder-1.launch', ['seats', 'builder-1', 'launch'], false],
    ['predicate seats.builder-1 (whole seat)', ['seats', 'builder-1'], false],
    ['predicate seats.lead.effort', ['seats', 'lead', 'effort'], true],
    ['predicate seats.owner-pane.label', ['seats', 'owner-pane', 'label'], true],
    ['predicate seats.builder-1.Effort', ['seats', 'builder-1', 'Effort'], false],
    ['predicate operator depth 2', ['operator', 'name'], true],
    ['predicate seats.0.effort (orchestrator index)', ['seats', '0', 'effort'], true],
    ['predicate seats.0.label (orchestrator index)', ['seats', '0', 'label'], true],
    ['predicate seats.0.stopped (orchestrator index)', ['seats', '0', 'stopped'], true],
    ['predicate seats.0.launch (orchestrator index)', ['seats', '0', 'launch'], true],
    ['predicate seats.1.label (human index)', ['seats', '1', 'label'], true],
    ['predicate seats.2.launch (builder index)', ['seats', '2', 'launch'], false],
    ['predicate operator set', ['operator'], false],
    ['predicate rules', ['rules'], false],
    ['predicate seats.builder-1.effort', ['seats', 'builder-1', 'effort'], false],
    ['predicate seats.2.stopped (builder index)', ['seats', '2', 'stopped'], false],
  ];
  for (const [name, path, reserved] of predicate) {
    const actual = isOwnerReservedConfigPath(path, world.team);
    note(name, reserved ? 'reserved' : 'lead may edit', actual ? 'reserved' : 'not reserved', actual === reserved ? 'PASS' : 'FAIL');
  }

  const lines = ['case\texpected\tactual\tverdict'];
  for (const row of rows) lines.push(`${row.case}\t${row.expected}\t${row.actual}\t${row.verdict}`);
  const table = lines.join('\n');
  console.log(table);
  writeFileSync(fileURLToPath(new URL('./lead-reserved-keys-independent.results.tsv', import.meta.url)), `${table}\n`);
  const failed = rows.filter((row) => row.verdict === 'FAIL').map((row) => row.case);
  expect(failed).toEqual([]);
});
