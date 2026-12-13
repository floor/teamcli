// Built-in `cycle` workflow definition (workflow-build-cycle.md §4, Step 2A).
// Models the team's build -> milestone -> tests and review -> release lifecycle as versioned data
// using the WF0 v1 schema, validated by `team workflow check`, exercised in pure dry mode with
// `--dry`, and replayed deterministically with `team workflow replay`.
// Dry only in Step 2A: nothing here opens a live run store, wires the daemon, or dispatches.

export const CYCLE_NAME = 'cycle';

/** The published `cycle` built-in definition, verbatim; SHA-256 8fc4e143189493c17e395792b6eb3a38efc801d637e52c0076d2525721fbbad2. */
export const CYCLE_YAML = `workflow: cycle
version: 1
initial: building
error: failed
inputs:
  - project
  - integration-branch
  - integration-head
states:
  building: {}
  milestone-open: {}
  testing-and-review:
    on-enter:
      - dispatch-tester
      - dispatch-reviewer
  release-ready: {}
  released: {}
  held: {}
  failed: {}
transitions:
  - from: building
    to: milestone-open
    on: milestone-opened
    role: owner
  - from: building
    to: failed
    on: lead-stop
    role: lead
  - from: milestone-open
    to: testing-and-review
    on: task-ready
    role: daemon
  - from: milestone-open
    to: building
    on: milestone-closed
    role: owner
  - from: milestone-open
    to: failed
    on: lead-stop
    role: lead
  - from: testing-and-review
    to: release-ready
    on: gate-passed
    role: daemon
    guard: ci-green-on-head
  - from: testing-and-review
    to: building
    on: milestone-closed
    role: owner
  - from: testing-and-review
    to: held
    on: step-blocked
    role: daemon
  - from: testing-and-review
    to: held
    on: seat-down
    role: daemon
  - from: testing-and-review
    to: testing-and-review
    on: redispatch
    role: daemon
  - from: testing-and-review
    to: failed
    on: step-failed
    role: daemon
  - from: testing-and-review
    to: failed
    on: lead-stop
    role: lead
  - from: held
    to: testing-and-review
    on: lead-word
    role: lead
  - from: held
    to: testing-and-review
    on: redispatch
    role: daemon
  - from: held
    to: building
    on: milestone-closed
    role: owner
  - from: held
    to: failed
    on: lead-stop
    role: lead
  - from: release-ready
    to: released
    on: publish-outcome
    role: owner
    guard: registry-shows-version
  - from: release-ready
    to: building
    on: milestone-closed
    role: owner
  - from: release-ready
    to: failed
    on: lead-stop
    role: lead
  - from: released
    to: building
    on: milestone-closed
    role: owner
effects:
  dispatch-tester:
    run: dispatch
    role: daemon
    capability: write
  dispatch-reviewer:
    run: dispatch
    role: daemon
    capability: write
`;
