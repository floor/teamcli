// Step 2A (workflow-build-cycle.md §4): the pinned built-in `cycle` workflow graph, verified
// with `team workflow check`, `team workflow run --dry`, and `team workflow replay`.
// Dry only: no live run store is opened and no daemon wiring is active.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dryRunId, runWorkflow } from '../../src/commands/workflow.ts';
import { buildCommandOutputSchema, ERROR_OUTPUT_SCHEMA, WORKFLOW_OUTPUT_SCHEMA } from '../../src/output/index.ts';
import { readScript } from '../../src/workflow/dry/index.ts';
import {
  BUILTIN_DEFINITION_NAMES,
  CYCLE_NAME,
  CYCLE_YAML,
  WORK_ITEM_NAME,
  builtinDefinition,
  builtinDefinitionYaml,
} from '../../src/workflow/index.ts';
import { testIo } from '../helpers.ts';
import { validateAgainstJsonSchema } from '../helpers/output.ts';

const DOCUMENTED_DIGEST =
  'sha256:8fc4e143189493c17e395792b6eb3a38efc801d637e52c0076d2525721fbbad2';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'team-cycle-builtin-')));
  dirs.push(dir);
  return dir;
}

describe('the built-in cycle definition', () => {
  test('parses to the documented build-cycle graph with pinned digest and caching', () => {
    const first = builtinDefinition(CYCLE_NAME);
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(builtinDefinition(CYCLE_NAME)).toBe(first);
    expect(BUILTIN_DEFINITION_NAMES).toEqual([WORK_ITEM_NAME, CYCLE_NAME]);
    expect(builtinDefinitionYaml(CYCLE_NAME)).toBe(CYCLE_YAML);

    expect(first.name).toBe('cycle');
    expect(first.definition.workflow).toBe('cycle');
    expect(first.definition.schemaVersion).toBe(1);
    expect(first.definition.digest).toBe(DOCUMENTED_DIGEST);

    const { workflow } = first;
    expect(workflow.initial).toBe('building');
    expect(workflow.error).toBe('failed');
    expect(workflow.inputs).toEqual(['project', 'integration-branch', 'integration-head']);
    expect(Object.keys(workflow.states)).toEqual([
      'building',
      'milestone-open',
      'testing-and-review',
      'release-ready',
      'released',
      'held',
      'failed',
    ]);
    expect(Object.keys(workflow.effects).sort()).toEqual(['dispatch-reviewer', 'dispatch-tester']);
    expect(workflow.transitions.length).toBe(20);
    expect(workflow.transitions.filter((t) => t.on === 'milestone-opened').length).toBe(1);
    expect(workflow.transitions.filter((t) => t.on === 'milestone-closed').length).toBe(5);
    expect(workflow.transitions.filter((t) => t.on === 'lead-stop').length).toBe(5);
  });

  test('passes team workflow check by built-in name and by file with zero refusals and zero orphan states', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'cycle.workflow.yaml'), CYCLE_YAML);

    for (const target of ['cycle', 'cycle.workflow.yaml']) {
      const humanIo = testIo(dir);
      expect(await runWorkflow(['check', target], humanIo)).toBe(0);
      expect(humanIo.err).toBe('');
      expect(humanIo.out).toContain(`team workflow check: ${target}: ok`);
      expect(humanIo.out).not.toContain('graph.orphan');

      const jsonIo = testIo(dir);
      expect(await runWorkflow(['check', target, '--json'], jsonIo)).toBe(0);
      expect(jsonIo.err).toBe('');
      const doc = JSON.parse(jsonIo.out);
      expect(validateAgainstJsonSchema(doc, buildCommandOutputSchema(WORKFLOW_OUTPUT_SCHEMA))).toEqual([]);
      expect(doc.ok).toBe(true);
      expect(doc.definition.workflow).toBe('cycle');
      expect(doc.definition.digest).toBe(DOCUMENTED_DIGEST);
      expect(doc.summary.refusals).toBe(0);
      expect(doc.findings.every((f: { code: string }) => f.code !== 'graph.orphan')).toBe(true);
    }
  });

  test('refuses live execution without --dry (workflow.dry-only, exit 1)', async () => {
    const dir = makeTempDir();
    const jsonIo = testIo(dir);
    expect(await runWorkflow(['run', 'cycle', '--json'], jsonIo)).toBe(1);
    expect(jsonIo.err).toBe('');
    const errDoc = JSON.parse(jsonIo.out);
    expect(validateAgainstJsonSchema(errDoc, buildCommandOutputSchema(ERROR_OUTPUT_SCHEMA))).toEqual([]);
    expect(errDoc.error.id).toBe('workflow.dry-only');
    expect(readdirSync(dir)).toEqual([]);
  });

  test('dry-runs the full build -> milestone -> testing-and-review -> release-ready -> released -> building loop and replays identically', async () => {
    const dir = makeTempDir();
    const builtin = builtinDefinition(CYCLE_NAME)!;
    const rawScript = `format: 1
target: "project://teamcli"
artifact:
  kind: ref
  value: "int-head-abc123"
inputs:
  project: teamcli
  integration-branch: int/0.5.26-restore
  integration-head: int-head-abc123
settings: {}
evidence:
  ev-open:
    type: milestone
    target: "project://teamcli"
  ev-ready:
    type: task
    target: "project://teamcli"
  ev-tester:
    type: outcome
    operation: dispatch
    result: done
    target: "project://teamcli"
    effect: <run>/3/dispatch-tester
  ev-reviewer:
    type: outcome
    operation: dispatch
    result: done
    target: "project://teamcli"
    effect: <run>/3/dispatch-reviewer
  ev-gate:
    type: gate
    target: "project://teamcli"
  ev-ci:
    type: outcome
    operation: ci-suite
    result: done
    target: "project://teamcli"
    effect: ci-suite-1
  ev-publish:
    type: outcome
    operation: release-publish
    result: done
    target: "project://teamcli"
    effect: publish-1
  ev-registry:
    type: outcome
    operation: registry-check
    result: done
    target: "project://teamcli"
    effect: registry-1
  ev-close:
    type: milestone
    target: "project://teamcli"
signals:
  - signal: milestone-opened
    at: "2026-12-13T16:00:00Z"
    request-id: req-1
    expected-revision: 0
    evidence: [ev-open]
  - signal: task-ready
    at: "2026-12-13T16:01:00Z"
    request-id: req-2
    expected-revision: 1
    evidence: [ev-ready]
  - signal: gate-passed
    at: "2026-12-13T16:15:00Z"
    request-id: req-3
    expected-revision: 2
    evidence: [ev-gate, ev-ci, ev-tester, ev-reviewer]
  - signal: publish-outcome
    at: "2026-12-13T16:30:00Z"
    request-id: req-4
    expected-revision: 3
    evidence: [ev-publish, ev-registry]
  - signal: milestone-closed
    at: "2026-12-13T16:35:00Z"
    request-id: req-5
    expected-revision: 4
    evidence: [ev-close]
`;
    const parsedScript = readScript(rawScript);
    if (!parsedScript.ok) throw new Error(parsedScript.why);
    const runId = dryRunId(builtin.definition, parsedScript.script);
    const scriptText = rawScript.replaceAll('<run>', runId);
    writeFileSync(join(dir, 'happy.yaml'), scriptText);

    const runJsonIo = testIo(dir);
    expect(await runWorkflow(['run', 'cycle', '--dry', '--script', 'happy.yaml', '--json'], runJsonIo)).toBe(0);
    expect(runJsonIo.err).toBe('');
    const journal = JSON.parse(runJsonIo.out);
    expect(validateAgainstJsonSchema(journal, buildCommandOutputSchema(WORKFLOW_OUTPUT_SCHEMA))).toEqual([]);
    expect(journal.kind).toBe('workflow-run-dry');
    expect(journal.authoritative).toBe(false);
    expect(journal.definition.digest).toBe(DOCUMENTED_DIGEST);
    expect(journal.steps).toHaveLength(5);
    expect(journal.steps.map((s: { transition: { to: string } }) => s.transition.to)).toEqual([
      'milestone-open',
      'testing-and-review',
      'release-ready',
      'released',
      'building',
    ]);
    expect(journal.steps[1].effects.map((e: { name: string; dispatched: boolean }) => [e.name, e.dispatched])).toEqual([
      ['dispatch-tester', false],
      ['dispatch-reviewer', false],
    ]);
    expect(journal.outcome).toEqual({ kind: 'script-exhausted' });
    // Dry run wrote nothing to disk.
    expect(readdirSync(dir)).toEqual(['happy.yaml']);

    // Replay the journal against the built-in definition and standalone evidence.
    writeFileSync(join(dir, 'journal.json'), runJsonIo.out);
    writeFileSync(
      join(dir, 'evidence.json'),
      JSON.stringify({
        'ev-open': { type: 'milestone', target: 'project://teamcli' },
        'ev-ready': { type: 'task', target: 'project://teamcli' },
        'ev-tester': { type: 'outcome', operation: 'dispatch', result: 'done', target: 'project://teamcli', effect: `${runId}/3/dispatch-tester` },
        'ev-reviewer': { type: 'outcome', operation: 'dispatch', result: 'done', target: 'project://teamcli', effect: `${runId}/3/dispatch-reviewer` },
        'ev-gate': { type: 'gate', target: 'project://teamcli' },
        'ev-ci': { type: 'outcome', operation: 'ci-suite', result: 'done', target: 'project://teamcli', effect: 'ci-suite-1' },
        'ev-publish': { type: 'outcome', operation: 'release-publish', result: 'done', target: 'project://teamcli', effect: 'publish-1' },
        'ev-registry': { type: 'outcome', operation: 'registry-check', result: 'done', target: 'project://teamcli', effect: 'registry-1' },
        'ev-close': { type: 'milestone', target: 'project://teamcli' },
      }),
    );

    const replayJsonIo = testIo(dir);
    expect(
      await runWorkflow(['replay', 'cycle', 'journal.json', '--evidence', 'evidence.json', '--json'], replayJsonIo),
    ).toBe(0);
    expect(replayJsonIo.err).toBe('');
    const replayed = JSON.parse(replayJsonIo.out);
    expect(replayed.ok).toBe(true);
    expect(replayed.stepsReplayed).toBe(5);
    expect(replayed.finalState).toBe('building');
    expect(replayed.revision).toBe(5);
  });

  test('supports milestone-closed abort from held and guard refusal + deterministic stop replay', async () => {
    const dir = makeTempDir();
    const builtin = builtinDefinition(CYCLE_NAME)!;
    const rawAbort = `format: 1
target: "project://teamcli"
artifact:
  kind: none
inputs: {}
settings: {}
evidence:
  ev-open:
    type: milestone
    target: "project://teamcli"
  ev-ready:
    type: task
    target: "project://teamcli"
  ev-tester:
    type: outcome
    operation: dispatch
    result: done
    target: "project://teamcli"
    effect: <run>/3/dispatch-tester
  ev-reviewer:
    type: outcome
    operation: dispatch
    result: done
    target: "project://teamcli"
    effect: <run>/3/dispatch-reviewer
  ev-blocked:
    type: step
    target: "project://teamcli"
  ev-close:
    type: milestone
    target: "project://teamcli"
  ev-stop:
    type: message
    target: "project://teamcli"
signals:
  - signal: milestone-opened
    at: "2026-12-13T17:00:00Z"
    request-id: req-1
    expected-revision: 0
    evidence: [ev-open]
  - signal: task-ready
    at: "2026-12-13T17:01:00Z"
    request-id: req-2
    expected-revision: 1
    evidence: [ev-ready]
  - signal: step-blocked
    at: "2026-12-13T17:05:00Z"
    request-id: req-3
    expected-revision: 2
    evidence: [ev-blocked, ev-tester, ev-reviewer]
  - signal: milestone-closed
    at: "2026-12-13T17:06:00Z"
    request-id: req-4
    expected-revision: 3
    evidence: [ev-close]
`;
    const abortScript = readScript(rawAbort);
    if (!abortScript.ok) throw new Error(abortScript.why);
    const abortRunId = dryRunId(builtin.definition, abortScript.script);
    writeFileSync(join(dir, 'abort.yaml'), rawAbort.replaceAll('<run>', abortRunId));

    const abortIo = testIo(dir);
    expect(await runWorkflow(['run', 'cycle', '--dry', '--script', 'abort.yaml', '--json'], abortIo)).toBe(0);
    const abortJournal = JSON.parse(abortIo.out);
    expect(abortJournal.steps.map((s: { transition: { to: string } }) => s.transition.to)).toEqual([
      'milestone-open',
      'testing-and-review',
      'held',
      'building',
    ]);

    // Refused ci-suite outcome fails ci-green-on-head guard (exit 1) and replays cleanly (exit 0).
    const rawFail = `format: 1
target: "project://teamcli"
artifact:
  kind: none
inputs: {}
settings: {}
evidence:
  ev-open:
    type: milestone
    target: "project://teamcli"
  ev-ready:
    type: task
    target: "project://teamcli"
  ev-tester:
    type: outcome
    operation: dispatch
    result: done
    target: "project://teamcli"
    effect: <run>/3/dispatch-tester
  ev-reviewer:
    type: outcome
    operation: dispatch
    result: done
    target: "project://teamcli"
    effect: <run>/3/dispatch-reviewer
  ev-gate:
    type: gate
    target: "project://teamcli"
  ev-ci-bad:
    type: outcome
    operation: ci-suite
    result: refused
    target: "project://teamcli"
    effect: ci-suite-2
signals:
  - signal: milestone-opened
    at: "2026-12-13T18:00:00Z"
    request-id: req-1
    expected-revision: 0
    evidence: [ev-open]
  - signal: task-ready
    at: "2026-12-13T18:01:00Z"
    request-id: req-2
    expected-revision: 1
    evidence: [ev-ready]
  - signal: gate-passed
    at: "2026-12-13T18:10:00Z"
    request-id: req-3
    expected-revision: 2
    evidence: [ev-gate, ev-ci-bad, ev-tester, ev-reviewer]
`;
    const failScript = readScript(rawFail);
    if (!failScript.ok) throw new Error(failScript.why);
    const failRunId = dryRunId(builtin.definition, failScript.script);
    writeFileSync(join(dir, 'fail.yaml'), rawFail.replaceAll('<run>', failRunId));

    const failIo = testIo(dir);
    expect(await runWorkflow(['run', 'cycle', '--dry', '--script', 'fail.yaml', '--json'], failIo)).toBe(1);
    const failJournal = JSON.parse(failIo.out);
    expect(failJournal.outcome.kind).toBe('stopped');
    expect(failJournal.outcome.decision).toBe('refused');
    expect(failJournal.outcome.code).toBe('core.guard-refused');

    writeFileSync(join(dir, 'fail-journal.json'), failIo.out);
    writeFileSync(
      join(dir, 'fail-evidence.json'),
      JSON.stringify({
        'ev-open': { type: 'milestone', target: 'project://teamcli' },
        'ev-ready': { type: 'task', target: 'project://teamcli' },
        'ev-tester': { type: 'outcome', operation: 'dispatch', result: 'done', target: 'project://teamcli', effect: `${failRunId}/3/dispatch-tester` },
        'ev-reviewer': { type: 'outcome', operation: 'dispatch', result: 'done', target: 'project://teamcli', effect: `${failRunId}/3/dispatch-reviewer` },
        'ev-gate': { type: 'gate', target: 'project://teamcli' },
        'ev-ci-bad': { type: 'outcome', operation: 'ci-suite', result: 'refused', target: 'project://teamcli', effect: 'ci-suite-2' },
      }),
    );

    const replayFailIo = testIo(dir);
    expect(
      await runWorkflow(['replay', 'cycle', 'fail-journal.json', '--evidence', 'fail-evidence.json', '--json'], replayFailIo),
    ).toBe(0);
    const replayFail = JSON.parse(replayFailIo.out);
    expect(replayFail.ok).toBe(true);
    expect(replayFail.finalState).toBe('testing-and-review');
    expect(replayFail.blocked?.code).toBe('core.guard-refused');
  });
});
