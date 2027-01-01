# Workflow scenario testing

Describe the situation, the replies and the expected decisions in [external YAML cases](../workflow/cases/).
These files live in the test tree. People can create, publish and run their own workflows without
supplying any tests. The local simulator runs the graph engine in memory. CI also exercises
selected messages and waiting states through the persisted executor with a test channel.

When changing a decision, find an existing case by the request it visits. Keep its expectations
independent of the router names. Choose a wrong outcome the case must catch, such as allowing
delivery before approval or resetting a completed step. Checking the whole path and checking
the outcome answer different questions. Use the [testing guide](../TESTING-GUIDE.md) for other levels.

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

To replay the file against a local draft, add `--graph my-draft.json`. You can pipe
an expanded suite to `npm run simulate -- -`. Only one input can use standard input.

### Trace a change of plan around a release

Find the [staff pilot cases](../workflow/cases/product-orchestrator/cases/staged-release.yaml)
that actually reach delivery. Expand a case to see what the shared `ready-for-staff` steps
approved, then compare the two traces.

```bash
npm run simulate -- tests/workflow/cases/product-orchestrator.yaml --node deliver-release
npm run --silent simulate -- tests/workflow/cases/product-orchestrator.yaml --case feedback-after-dispatch --expand
npm run simulate -- tests/workflow/cases/product-orchestrator.yaml --case cancel-before-dispatch --trace
npm run simulate -- tests/workflow/cases/product-orchestrator.yaml --case feedback-after-dispatch --trace
```

Before dispatch, the owner can remove the pilot from the plan. After a matching receipt,
the plan must retain the delivered pilot even when feedback changes the next task.
A final `release_state` of `held` in the successful staged example prevents another
dispatch. The receipt is an input to the simulation. No build is sent.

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
rejections, notices and status, and partial fields in `checks.final` when supplied. Include the fields that
matter, such as `delivery_status`, before relying on a passing comparison.

### Share a case with a persisted test

Give the case a stable ID and describe what a caller must observe. For a refused answer, check
the rejection rule and supply a corrected reply. Keep the observable decision independent of
private router names. For example, the [assignment cases](../workflow/cases/product-orchestrator/cases/upgrade.yaml)
use [the same two replies](../workflow/cases/product-orchestrator/fixtures/upgrade.yaml) for a regular
assignment and a staged release.

From the repository root, run both cases and then check the persisted upgrade.

```bash
npm run simulate -- tests/workflow/cases/product-orchestrator.yaml --group upgrade
npm run test:workflow -- --file tests/workflow/scenarios/product-orchestrator.test.ts
```

The [upgrade test](../workflow/scenarios/product-orchestrator.test.ts) reads the cases with
`loadCases`. Version 5 accepts the old selection. On version 6 the caller must omit it.
The simulator checks the corrected route. The persisted test also verifies which attempt
survives a guide refresh and whether the assignment stays intact. Preserve rejected inputs
when replaying that boundary. A delivery-only run can skip those inputs.

When a previous version accepted a different sequence, keep its inputs beside its fixture.
Run the historical case on that version before exercising recovery on the stored execution.

```bash
previous=tests/fixtures/task-identity-earlier/product-orchestrator-2.0.0
npm run simulate -- "$previous.yaml" --graph "$previous.json.fixture"
```

For example, the [earlier Todo List](../fixtures/task-identity-earlier/todo-list-3.11.1.yaml)
and the [current list](../workflow/cases/todo-list.yaml) both cover revising the second task.
The archive suite runs `identity-` cases against the adjacent snapshot. The integration
test switches definitions on a saved execution and submits the old attempt before recovery.
A pause before the first reply needs only the stored execution test. A new simulation
cannot prove that an existing attempt, workspace or receipt survived.

```bash
npm run simulate -- tests/workflow/cases/todo-list.yaml --case identity-revise-second-task
npm run test:workflow -- --file tests/workflow/scenarios/task-identity-versions.test.ts
npm run test:integration -- --file tests/integration/catalog-task-identity.test.ts
```

Use `--compare` with a local graph copy to check the same replies after an edit.
A renamed internal router can appear in the trace while both cases still pass.
Routing an assignment to a premature stop must fail at the next expected request.

### Write and organize examples

Keep a small suite in one file with `workflow` and `cases`. For a larger suite, use an
[entry file](../workflow/cases/robust-task.yaml) with `workflow` and `layout: grouped`.
The loader reads two directories under the entry file's name without its extension.
Both directories must exist. Use regular `.yaml` or `.yml` files directly inside each one.

- Each file in `cases/` contains a `cases` list. Its filename without the extension is the
  group name. Give each case a unique ID and a title explaining the decision at stake.
- Put reusable `answers`, `sequences`, `outcomes`, `observations` and `strings` in
  [fixtures/](../workflow/cases/robust-task/fixtures/). Use names across files and keep YAML
  anchors within one file. Answers and sequences share a namespace. A case can reference
  an outcome by name in `expect`. A standalone suite can define the same sections inline.

For editions that share a graph, reuse the grouped suite with
[`localization.suite`](../workflow/cases/software-development-flow-ru.yaml). Give the sibling directory
name and map each node's exact inline check fragments to their translations in `localization.wording`.
Unused translations fail loading. Fixture references, inputs, variables and expected routes stay shared.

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
  named fields. Use `without: [tasks.0.expected_result]` to omit a field in one reply.
  A literal key takes precedence over a dotted path. A nested override must exist and
  leaves the shared answer intact.
  Keep names about the task, leaving automatic routing to the engine.
- For an invalid reply, specify `reject` with the expected validation `rule`, optional
  `field` and a human explanation in `because`. Follow it with a corrected answer or
  end with `expect: { status: rejected, at: review }` to test just the refusal.
  Before adding another refusal, expand the cases and compare the preceding accepted actions,
  the invalid input, the rule and the field. Keep a repeated input when its history or a client
  checks a distinct consequence, such as retaining the same open attempt after a refusal.
  A refusal must leave variables unchanged.
  The engine reports the first error. Change one thing at a time to distinguish the intended
  refusal from a broken fixture.
- Use `expect.status: completed` and `expect.variables` to check selected outcomes, or
  `expect.status: waiting` and `expect.at` to stop at a particular question. A mismatch
  reports the first differing step in the expanded case or the differing outcome.
  Text traces preview long fields. Add `--json --trace` for full observations including
  the active schema, rendered requests and variable changes. Use synthetic inputs only.

For completed cases use `at` to require a particular end and `absent` to forbid top-level
or nested fields such as `end-withheld.public_url`. Reserve `reaches` and `avoids` for important
actions such as publishing. Keep internal routers and assignments out of these lists.
Each key in `variables` selects a top-level value. An object there must match in full.
To verify the collected result, check the object named after the end node. A value saved
earlier in the run can still be missing from that object. Use `${executionId}` in answer
inputs and expected values for run-specific paths.

Each case can supply `fixtures` for virtual actions. Use `playbooks` for named literal text,
`materializeError: true` for a failed workspace handoff or `notification` for a delivery
outcome (`delivered`, `partial`, `no_configured_channels` or `all_failed`). For plain Telegram
messages supply one result per visit, such as `telegram: [error, sent]`. Use `skipped`
for a message that was never sent. A virtual send and the recipient's reply are separate
events. See [Telegram setup](../workflow/cases/telegram-setup.yaml).

### Inspect a decision in the middle of a run

The [Quick Task revision case](../workflow/cases/quick-task/cases/revision.yaml) jumps back to
planning during the second unit. It must resume there. A final count of two could hide repeating
the first unit. The following checks inspect the third presentation of the work and the full
history of cursor changes after initialization.

```yaml
checks:
  - at: execute-step
    visit: 3
    variables: { current_step: 1 }
  - changes: { current_step: [1, 2] }
```

Run `npm run simulate -- tests/workflow/cases/quick-task.yaml --group revision --trace`.
In the trace, look for the jump and the new plan file beside the unchanged cursor.

- Place `checks` beside `steps` and `expect`. A name in the list expands an `observations`
  group. Use `at` for a waiting request and `notify` for a message. Visits count from 1.
  The default is the first visit. `last` selects the last occurrence and `all` requires
  at least one match and checks each occurrence.
- On a request, use `directive` or `notDirective` for specific required or forbidden fragments.
  Use `directiveOnce` when each listed fragment must appear exactly once.
  To ensure an earlier answer does not change the next question, compare the complete rendered
  instructions with `{ at: ask, visit: 2, sameDirectiveAsVisit: 1 }`. The reference must be a
  positive visit number strictly earlier than the selected visit of the same request. Both
  instructions must contain text. Select a later visit explicitly or use `last` on a repeated
  request. See the [renewed audit choice](../workflow/cases/workflow-management-flow/cases/audit.yaml).
  Use `directiveVars` or `notDirectiveVars` for complete text held in a named variable.
  `variables` selects fields at that pause and `absent` forbids top-level keys.
- `final` selects fields from the last state. Objects in checkpoints may have extra keys.
  Arrays must match in length and order. Use `expect.variables` to reject extra nested keys.
  `exits` maps a node to its ordered non-null exit keys. Use it when two choices reach
  the same successor but must stay distinguishable.
- Use `changedTo` to check that a value changed in time. The interval starts with
  the first visit to `from` and ends just before the first visit to `before`. Both visits
  must exist in that order. Each named field must change within the interval and its last
  observed change must match. The initial snapshot and assignments that leave the value
  unchanged do not count. See [delivery decisions](../workflow/cases/workflow-management-flow/cases/delivery.yaml).

  ```yaml
  checks:
    - from: ask-upload
      before: notify-upload-not-saving
      changedTo: { upload_success: declined, repository_result: not_requested }
  ```

- For a length boundary, declare a [repeated character](../workflow/cases/software-development-flow/fixtures/strings.yaml)
  under `strings`, for example `limit: { text: R, repeat: 8000 }`. Use `${limit}` and
  `${limit}R` in inputs to distinguish 8,000 from 8,001 characters. A character may repeat
  up to 10,000 times. `--expand` shows the resulting data.

### Check user messages and gates

Use `notify` in the ordered steps. To check its text, add a checkpoint with `notify` and
`includes`, `excludes` or an exact `firstLine`. Use `includesOnce` for fragments that must occur
exactly once in each selected message, such as the [reason for an audit decision](../workflow/cases/workflow-management-flow/cases/messages-publication.yaml).
Use ordered steps to check the number of messages.
With `delivery`, use `progressList` to match everything from
the first 📝 to the end of the message, or `progressList: null` to require that it is absent.
Local simulation records the authored message.
For the full message with its heading and progress, mark a production catalog case with
`delivery`. The examples catalog rejects this option. Use `notify` there. See
[Quick Task notifications](../workflow/cases/quick-task/cases/messages.yaml).

```bash
npm run test:workflow -- --file tests/workflow/scenarios/notification-harness.test.ts
```

This adapter reads the production graphs and their matching YAML suites in
`tests/workflow/cases/`. It ignores standalone copies, standard input and graphs passed to
`simulate` via `--graph` or `--compare`. The adapter validates each definition once and takes a
[snapshot](../TESTING-GUIDE.md#start-two-clients-at-the-same-visit) before starting a run.
Each case gets its own SQLite copy and local channel. It submits accepted replies against the
current attempt and stops on an unexpected refusal. Only the simulator exercises `reject` steps.

The adapter checks the delivered text after the heading is composed. It pairs messages with
notification nodes by position. To catch swapped messages, check a distinctive phrase or first
line for each relevant visit. The CLI reports when delivery needs the adapter. No message is
sent to a real recipient.

- `delivery.gates` lists the pauses that must await a person, in order. Use an empty array for none.
  `questions` checks English requests for decisions and waiting markers. `noRequests: true`
  rules out requests for approval, acceptance or rework even without a question mark.
- `delivery.title` specifies `at`, `text` and optionally `format` (`markdown` by default or
  `plain`). It checks the persisted title, correct heading and link, including earlier messages
  sent before naming. `note` is independent. `private` lists text that must never reach a message.

### Run the demonstration catalog

```bash
npm run simulate -- tests/workflow/cases/examples/notes-demo-metrics-collector.yaml --coverage
npm run simulate -- tests/workflow/cases/examples/notes-demo-metrics-reporter.yaml --case snapshot-without-summary --trace
```

Set `catalog: examples` to select a graph from `workflows/examples`. With `fixtures.notes: {}`
the run starts with an empty store in memory. Supply `entries` by key with `value` and optional
`tags`. Declare deliberately missing keys in `missing` to exercise the missing-note marker.
An undeclared template lookup stops the run. Set `fail` to `read-note`, `write-note` or
`upsert-note` to test a particular failure. The store models a small result set and a deterministic
clock. Database pagination, quotas and SQL matching rules require separate service checks.

### Check a catalog change in CI

Pull requests run `npm run test:workflow`. The [catalog suite](../workflow/scenarios/catalog-simulation.test.ts)
checks the entry files against the two source catalogs separately. Each production graph needs
`tests/workflow/cases/<slug>.yaml` and each demonstration graph needs
`tests/workflow/cases/examples/<slug>.yaml`. Ordinary
workflow creation, saving and execution require no case files. To diagnose a failure,
find the source file, case title and rerun command in the workflow failure report
under `artifacts/runs/<runId>/artifacts/failures/workflow/` in the `unit-test-results` artifact.
Use the run ID printed in `TESTFOLD_RUN` for the workflow suite.
Run the case first, inspect its trace separately and then check the whole suite.

```bash
npm run simulate -- tests/workflow/cases/verified-research.yaml --case missing-policy-reviewer --check-inputs
npm run simulate -- tests/workflow/cases/verified-research.yaml --case missing-policy-reviewer --trace
npm run simulate -- tests/workflow/cases/verified-research.yaml --check-inputs --coverage
```

Here the researcher must stop before collecting evidence when the required reviewer
is missing. The blocked result must still name the report. If `end-blocked.artifact_path`
is missing, follow the path from the answer at `finalize-blocked` to the collected result.
Compare the correction against the original case before changing its expectations.

`--check-inputs` runs each example first. After a pass it tries smaller answers in
groups, separating optional choices from other data and preserving explicitly checked
outputs. It probes top-level fields, including omissions, empty arrays and strings in
place of arrays. A schema refusal can be correct. An accepted change of exit is reported
as a different branch. Write a separate example for the new decision. A missing value
that stops rendering fails the run. Probes retain the outcome contract while omitting
checkpoints specific to the original data. Only the original cases contribute coverage.
Use `--json` for individual probes and possible paths to unprotected template reads
across the whole graph. The CI summary points to `workflow-template-risks.json` in
the same artifact. Check the listed path and guards before treating a possible read
as a defect. A path can combine incompatible decisions from different nodes.

For example, Data Analysis reads `workspace_path` inside `{{#eq delivery_mode 'filesystem'}}`.
The answer schema requires the path in that mode. The analyzer checks the initial
state and the writers of both globals before using this guarantee. Moving the read
outside the guard or making the path optional can expose a missing value.

CI requires successful examples, every node and every declared exit except two
defensive exits of Product Orchestrator. A fresh run cannot supply the inconsistent
state for [select-position:hold](../workflow/cases/product-orchestrator/cases/review.yaml)
or [route-use:default](../workflow/cases/product-orchestrator/cases/binding.yaml).
The CLI flag `--coverage` returns code 1 for **any** missing node or exit on the
selected cases, including those two. A passing example can therefore fail this threshold.

[GraphSimulation](../../packages/workflow-engine/src/core/graph-simulation.ts) runs trusted local
graphs through the engine with a separate repository and a bounded number of visits. It renders
materialized paths and content in memory and records the authored body of user notifications.
The engine selects the notification exit from the supplied outcome. With no user-notification
outcome the trace only shows the authored text. Use [delivery checks](#check-user-messages-and-gates)
to verify the rendered heading and progress.

With `materializeError: true`, the simulated workspace handoff fails before rendering files.
Otherwise a path collision follows the node's error connection when one exists, and a missing
file source stops simulation. An unresolved template in a note operation stops the case before
the corresponding service call. Supply the template values to exercise the failure route.

No delivery, attachment processing or file installation takes place. External template reads,
unsupported handlers and exhausted budgets stop with a reason. The command does not exercise
live permissions, delivery providers, agent judgment or every possible combination of inputs.

## Technical checks in TypeScript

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

### Choose the right test

Keep one source of answers for each catalog situation. Extend the YAML before adding another
programmed run. A [technical suite](../workflow/scenarios/) can own an observation the simulator
cannot supply, such as recovering a persisted pause from an older graph, inspecting a real
materialization grant, checking the process projection or comparing two language definitions.
Reuse `loadCases` and `runCase` from [simulation-cases.ts](../helpers/simulation-cases.ts)
when a technical assertion needs the visits of a catalog example.

For a linear MCP or browser setup, [caseReplies](../helpers/case-replies.ts) expands the execution
ID and returns accepted answers in order. Use `input(nodeId)` only if that request has one accepted
answer. Use `actions` for repeated visits. Both skip refusals and notifications. For a form or API
test, `rejectedInput(nodeId, field)` retrieves the single refused answer matching the rejection
field. Submit it through the client and check the error and unchanged state before retrying.
These helpers reject jumps. For a teleport or an external actor,
[replay the actual steps](../workflow/engine/execution-route.test.ts) and check the waiting
node before submitting each action.

For an upgrade, run the [archived replies](../fixtures/task-identity-earlier/) up to the original
pause, then take the continuation from the current case. [Question recovery](../helpers/resume-earlier-question.ts)
uses the first accepted answer at the named boundary. Choose a case where that occurrence represents
the saved question. Check the original attempt, guide update and subsequent state on the stored run.

Test the simulator itself with a [small standalone graph](../fixtures/comparison/graph.json).
For example, to inspect only reviews in one group, run

```bash
npm run simulate -- tests/fixtures/comparison/replies.yaml --graph tests/fixtures/comparison/graph.json --group basic --node review
```

The [synthetic scenario runner](../helpers/scenario-runner.ts) serves engine tests with small
graphs built for a single property. It drives the same simulation frames as YAML cases.
Use [branching scenarios](../workflow/scenarios/conditional-branching.test.ts) for an
example of a missing field and an allowed retry. Check the rejected input against the
engine's format before changing a step bound. A teleport does not consume an answer.
See [coverage measurements](../workflow/scenarios/coverage.test.ts) for visit assertions.

For PIN enforcement, use the [lock cases](../workflow/scenarios/lock-node.test.ts).
They start a saved graph in isolated SQLite, capture the PIN through a local Telegram
client and check the stored lock after wrong and correct answers. This exercises the
real lock handler without sending a message to Telegram.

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
npm run test:workflow -- --file tests/workflow/scenarios/catalog-simulation.test.ts
npm run typecheck:tests
```

Read the selected suite's Markdown coverage/failure artifacts first, then the executor log for
crashes or setup failures. Do not lower a threshold to hide a gap, delete tests because a keyword
scanner calls them duplicates, or add a second observer framework to reproduce the engine.
