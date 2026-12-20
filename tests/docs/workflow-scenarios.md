# Workflow scenario testing

The scenario harness runs `GraphExecutionEngine` directly with a fresh `InMemoryRepository`,
controlled answers and dependencies. These scenarios protect authored graph paths and contracts;
mock review answers do not establish independent agent judgment. The workflow test family also
contains executor contract tests. Use the [testing guide](../TESTING-GUIDE.md) for level selection.

## Run a case without writing a test harness

The [Robust Task examples](../workflow/cases/robust-task/cases/) describe reconciling a ledger.
From the repository root, list situations and source files, find a node or run one topic.

```bash
npm run simulate -- --list
npm run simulate -- --node review-plan
npm run simulate -- --group replanning
npm run simulate -- --case no-statement
npm run --silent simulate -- --case no-statement --expand
npm run simulate -- --coverage
```

Use `--group` and `--case` to narrow execution after loading the suite. For example,
[replanning](../workflow/cases/robust-task/cases/replanning.yaml) checks whether a replacement
plan preserves accepted work and still requires approval. Add `--node review-plan` to find
which selected cases visit plan review. Search uses actual visits, including automatic nodes
and waiting requests. Coverage and failures include **all scanned cases**. A known node can
have zero matches. An unknown node or a failed case returns code 1, even if the failure
prevented a visit from being recorded. JSON lists such failures under `search.missed`.
Use `--json --trace` for full search results. Use `--list` or `--expand` separately from
execution options such as `--node`.

In [`no-statement`](../workflow/cases/robust-task/cases/basic.yaml) the bank cannot provide
a statement. The agent cannot propose a plan and
report that planning is blocked in the same reply. After a valid explanation, even an attempt
to deliver a complete result must be refused. `PASS` means the example met its expectations.
`completed` means execution ended. The ledger still needs attention because the returned
`delivery_status` is `incomplete`.

Use `npm run --silent simulate` for clean YAML or JSON output. Use `--expand` to print a
standalone YAML document with all shared steps, repetitions and expectations filled in.
Copy the output to `my-cases.yaml` and change the case ID to `delayed-statement`.
Change only `expect.variables.delivery_status` to `complete`. The first command below should
fail with `expected "complete", got "incomplete"`. Restore the expectation to `incomplete`
and check that the case passes. Then adapt its title, inputs and expectations to your task.

```bash
npm run simulate -- my-cases.yaml --case delayed-statement
npm run simulate -- my-cases.yaml --case delayed-statement --trace
npm run --silent simulate -- my-cases.yaml --case delayed-statement --json --trace
```

To replay the file against a local draft, add `--graph my-draft.json`.

### Compare two local revisions

When editing a flow, pick the example that protects the decision you are changing. Keep
its answers and expectations fixed. Compare the bundled definition with a draft, or
supply both files. A graph filename of `-` reads JSON from standard input.

```bash
npm run simulate -- --case no-statement --compare my-draft.json
npm run simulate -- my-cases.yaml --graph before.json --compare after.json
npm run --silent simulate -- --compare my-draft.json --case no-statement --json --trace
```

Each pair shares a synthetic execution ID. The two runs have separate state. Read the
before and after verdicts first. A failure on either side returns code 1. The report
shows the first observed difference **in each category** independently, including exits,
requests, completion conditions, schemas, notices, rejections, variable changes and
outcomes. The number counts observations within that category from 1. Use the full JSON
traces to inspect later differences. A renamed internal router or edited instruction can
change the trace while both runs pass. Check the wording yourself.

With `--node`, comparisons show cases visiting the node in either run and all failed cases.
Coverage includes every case selected before that search. Add `--coverage` to require full
coverage of both graphs. If a case declares `variables: {}`, it can still check requests,
rejections, notices and status, but it checks no final values. Include the fields that
matter, such as `delivery_status`, before relying on a passing comparison.

### Write and organize examples

Keep a small suite in one file with `workflow` and `cases`. For a larger suite, use an
[entry file](../workflow/cases/robust-task.yaml) with `workflow` and `layout: grouped`.
The loader reads two directories under the entry file's name without its extension.
Both directories must exist. Use regular `.yaml` or `.yml` files directly inside each one.

- Each file in `cases/` contains a `cases` list. Its filename without the extension is the
  group name. Give each case a unique ID and a title explaining the decision at stake.
- Put reusable `answers`, `sequences` and `outcomes` in
  [fixtures/](../workflow/cases/robust-task/fixtures/). Use names across files and keep YAML
  anchors within one file. Answers and sequences share a namespace. A case can reference
  an outcome by name in `expect`. A standalone suite can define the same sections inline.

For example, the [monthly plan](../workflow/cases/robust-task/fixtures/large-plans.yaml)
uses the same two actions for each day with a different evidence path.

```yaml
- repeat: 30
  steps:
    - answer: match-entries
      with:
        evidence_file: steps/${index}/plans/001/attempts/1/evidence.md
    - answer: accept-matches
      with:
        verdict_file: steps/${index}/plans/001/attempts/1/verdict.md
```

Inside a repeat, `${index}` counts from 1 in string values of the expanded answer input.
Repeats cannot nest or evaluate expressions. A case can expand to at most 500 steps.
Inspect `--case full-month --expand` to see every input. A trace shows changes, so an
unchanged decision can be absent from a later visit. An exit name alone does not tell you
how someone answered.

- A case starts a fresh in-memory run. Use `given` for intentional start inputs.
  List visible requests and notices in order. Use `at` and `input` to answer a request, or
  `notify` to require a notice. Repeat entries for repeat visits. A jump uses `at` and
  `teleportTo` at a waiting step. Answer the new request in a separate entry.
- A string in `steps` refers to an answer or sequence. `answer` with `with` replaces the
  specified top-level fields in a named answer. Use a separate input to omit a field.
  Keep names about the task, leaving automatic routing to the engine.
- For an invalid reply, specify `reject` with the expected validation `rule`, optional
  `field` and a human explanation in `because`. Follow it with the corrected answer.
  The engine reports the first error. Change one thing at a time to distinguish the intended
  refusal from a broken fixture.
- Use `expect.status: completed` and `expect.variables` to check selected outcomes, or
  `expect.status: waiting` and `expect.at` to stop at a particular question. A mismatch
  reports the first differing step in the expanded case or the differing outcome.
  Text traces preview long fields. Add `--json --trace` for full observations including
  the active schema, rendered requests and variable changes. Use synthetic inputs only.

The [simulation suite](../workflow/scenarios/robust-task-simulation.test.ts) requires all examples
to pass and every node and exit of the bundled Robust Task to be exercised. The optional CLI flag
`--coverage` enforces the same coverage threshold on the selection. A single passing case can
therefore return code 1 with that flag. Ordinary workflow creation, saving and execution require
no case files. The examples live outside the definition.

[GraphSimulation](../../packages/workflow-engine/src/core/graph-simulation.ts) runs trusted local
graphs through the engine with a separate repository and a bounded number of visits. It renders
materialized paths and content in memory and records the authored body of user notifications.
No delivery, attachment processing or file installation takes place. External template reads,
unsupported handlers and exhausted budgets stop with a reason. The command does not exercise
live permissions, delivery providers, agent judgment or every possible combination of inputs.

## TypeScript scenarios

### Read the authored contract

Inspect the current graph before writing answers. The repository CLI exposes the actual node
schemas and routes:

```bash
node packages/workflow-cli/bin/moira-workflow.js workflows/production/flows/5dd9c5c3-1176-4967-9d6c-798134b769df.json list
node packages/workflow-cli/bin/moira-workflow.js workflows/production/flows/5dd9c5c3-1176-4967-9d6c-798134b769df.json structure --graph
```

Use `get <node-id>` for each answering step. Read required fields, enum values, nested schemas,
declared globals, node-local outputs and routing cases. Do not guess an answer from a step's title.
`"yes"` is not `true`; a string is not an array; an array of objects needs each required property.
Use [catalog-graphs.ts](../helpers/catalog-graphs.ts) to obtain an editable copy of a bundled graph
instead of reproducing catalog lookup and casts. The [CLI reference](../../docs/reference/workflow-cli.md)
describes the command owner.

### Inputs and loops

[scenario-runner.ts](../helpers/scenario-runner.ts) accepts a static object, an array of per-visit
objects, or a function receiving `variables`, engine-owned `executionId`, `visitCount`, `nodeId`
and the presented `directive`. Arrays cycle through their elements on repeated visits. Include
the inputs needed for rejection, repair and later approval rather than hoping a loop terminates.

```typescript
const mockInputs = {
  "review-result": [{ approved: "no", feedback: "Missing evidence" }, { approved: "yes" }],
};
```

This illustrates input sequencing; field names and values must match the graph under test.
Dynamic answers can use the current directive and execution identity for run-correlated paths.
Use `initialVariables` only for an intentional focused scenario; do not seed hidden state that
allows an ordinary route to pass without its producer.

Node-local answers remain under their node scope; a later `contextPath` such as
`review-result.approved` reads that output. Bare global names require the registry and declared
input contract. Do not flatten answers in fixtures to bypass scope validation.

### Run and assert

For a scenario file in `tests/workflow/scenarios/`, reuse the existing harness:

```typescript
import { expect } from "@jest/globals";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { runScenario, type TestScenario } from "../../helpers/scenario-runner.js";

async function checkScenario(graph: WorkflowGraph, scenario: TestScenario) {
  const result = await runScenario(graph, scenario);
  expect(result.passed).toBe(true);
}
```

Pass the actual graph and schema-valid scenario to this assertion helper from the test case.
Use `expect.reaches`, `avoids` and `contextContains` for the relevant outcome in addition to status.
The runner's `stepCount` counts engine cycles, not authored nodes. On a bounded retry scenario,
declare expected validation errors through `allowValidationErrorsAt`; do not broadly silence
unexpected refusals. Use the existing `engineSetup` option for controlled handlers such as notes
rather than starting unrelated services or copying engine behavior.

The runner validates rendered directive and completion-condition text for unresolved template
markers. Read `failedExpectations`, `error`, `visitedNodes`, `visits`, submitted inputs and final context
when a case fails. At the cycle bound it reports repeated/missing/unused inputs and route
diagnostics. Fix the schema, producer, answer or routing cause before raising a bound.

## Coverage and its limits

[scenario-runner.ts](../helpers/scenario-runner.ts) retains each returned engine cycle's
`visitedNodes` and `visits` before running its own diagnostics. `ScenarioResult.visits` contains
raw chronological `EngineVisit` observations, including open waits and later resumes. This is not
the persisted execution journal: the stateful executor separately assigns sequence numbers,
folds a resumed wait into its open visit and records actor adjustments. The harness does not
reconstruct absent engine observations from neighboring node IDs.

[coverage-calculator.ts](../helpers/coverage-calculator.ts) reports distinct facts:

- Node coverage is the set of authored node IDs present in `visitedNodes`, relative to all
  authored nodes.
- Branch coverage is the set of observed `(nodeId, exitKey)` pairs with non-null exits that match
  declared connections, relative to all declared connections. Repeated traversals count once.
- `passedCount` counts results whose scenario expectations and runner diagnostics passed; it is
  independent of node and branch coverage. Executed observations from a failed scenario can
  contribute coverage, so assert scenario success separately from coverage thresholds.

If `approved` and `default` both target `end`, only the observed selected exit receives credit.
A wait, rejected answer or completion has a null exit and credits no outgoing branch; an accepted
resume or loop traversal contributes its actual exit. A harness teleport redirect does not credit
the paused source's connection merely because it points to the same target. The target's own
observed declared exit can still count.

Use the gap report to locate missing nodes and outputs, preserve meaningful existing thresholds,
and inspect observations when diagnosing a gap. Coverage establishes execution under the supplied
fixtures; it does not prove independent review quality, correctness of every answer, external
provider delivery or physical native effects.

```bash
npm run test:workflow -- --file tests/workflow/scenarios/coverage.test.ts
npm run test:workflow -- --file tests/workflow/scenarios/quick-task.test.ts
npm run typecheck:tests
```

Read the selected suite's Markdown coverage/failure artifacts first, then the executor log for
crashes or setup failures. Do not lower a threshold to hide a gap, delete tests because a keyword
scanner calls them duplicates, or add a second observer framework to reproduce the engine.
