# Testing guide

Use this entry to choose and run an existing suite. The [coverage map](COVERAGE-MAP.md) locates
responsibilities; the test source owns its exact assertions.

## Quick start

Use the repository's Node 24 runtime and root npm scripts:

```bash
npm run test:unit -- --file tests/unit/web-frontend/mcp-prompts-editor.test.tsx
npm run simulate -- tests/workflow/cases/quick-task.yaml --group revision --trace
npm run test:workflow -- --file tests/workflow/scenarios/catalog-simulation.test.ts
npm run test:integration -- --file tests/integration/execution-stop.test.ts
npm run typecheck:tests
```

These suites do not require a deployed Moira server. Some fixtures compile native helpers or run
real processes, sockets and temporary databases; use the platform and dependency requirements of
the selected suite. Unit fixtures are not restricted to pure functions.

Server-facing suites need an intentionally selected test installation:

```bash
npm run test:api
npm run test:mcp-tools
npm run test:e2e -- --file tests/e2e/admin-panel.spec.ts
```

`npm test` selects all suites. `npm run verify` runs the local checks that do not require a server;
`npm run verify:docker` builds and checks the paired SaaS/self-host container contexts. Start the
ordinary development container with `npm run docker:restart` when appropriate. Before creating a
listener or assigning a worktree port, consult the local port inventory and keep environment files
out of Git. See [target selection and preparation](docs/test-infrastructure.md#target-selection).
Remote tests mutate their selected installation; use an authorized test target and owned data.

## Test level selection guide

| Boundary to prove                                                                             | Suite and source location                                                        |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Isolated logic, component state, controlled filesystem/process contracts                      | Unit: [unit](unit/)                                                              |
| Database transactions, component wiring, real transport with controlled external dependencies | Integration: [integration](integration/), including [functional](functional/)    |
| Bundled decisions and graph paths                                                             | Workflow: [external YAML cases](workflow/cases/)                                 |
| Execution, compatibility, delivery and simulation contracts                                   | Workflow: [engine](workflow/engine/) and [technical suites](workflow/scenarios/) |
| Deployed HTTP admission, status, persistence and authorization                                | API: [api](api/)                                                                 |
| Registered MCP schemas, SDK transport and public tool behavior                                | MCP: [mcp-tools](mcp-tools/)                                                     |
| Browser interaction, layout, focus, navigation and rendered language                          | E2E: [e2e](e2e/)                                                                 |

Choose the lowest level that observes the required behavior. Add another level when it protects a
different boundary: validation edge cases, HTTP refusal and visible form recovery are different
contracts. Do not repeat the same input table everywhere. A screenshot proves rendered state;
an intercepted browser response does not prove the backend effect. Scenario fixtures do not
establish independent agent judgment or external delivery.

## Writing and maintaining tests

Check the [coverage map](COVERAGE-MAP.md) before adding a suite. Name files for behavior:
`*.test.ts`, `*.test.tsx` or `*.test.cjs` under the supported Jest family; browser files use
`*.spec.ts`. Follow the actual [discovery configs](docs/test-infrastructure.md#discovery-and-preparation).
Update the map when responsibility or suite location changes; describe the boundary without
copying each assertion.

Reuse existing fixtures in `helpers/`, `utils/`, `fixtures/` and `e2e/helpers/` before creating a
new mechanism. Own temporary directories, listeners, processes, clients and test records, and
release them in cleanup even after an assertion fails. Abort event streams and await reader
closure. Do not globally change cwd or remove another run's backups. Workflow CLI subprocess
tests use [workflow-cli-fixture](helpers/workflow-cli-fixture.ts), whose owned cwd contains inputs,
auxiliary files and backups.

Assertions must distinguish a correct result from a plausible wrong result. Avoid no-op or
conditional assertions, empty stubs and copies of the production algorithm. Use concrete expected
values, meaningful failure cases and parameterized input tables. For object-preservation contracts
assert identity; for storage contracts inspect persisted representation.

Measure bounded synchronous work with [CPU time](utils/cpu-time.ts); loaded-machine wall time
does not isolate algorithm cost. Use controlled clocks for deadline behavior. Diagnose the source
of a timeout before changing its limit. Test failures caused by shared state need isolation, not
repeated runs until green.

## Replace one service

Use [createTestMoira](fixtures/runtime.ts) for a local MCP application with its own
migrated SQLite database. For example, given a test journal:

```ts
import { createTestMoira } from "../fixtures/runtime.js";

const container = createTestMoira();
try {
  container.register("audit", journal);
  const app = container.resolve("mcp");
  const server = await app.createServer({ userId });
  await server.close();
} finally {
  await container.close();
}
```

Seed the actor before an audited call. For a write with an atomic audit record, the
journal must write through the transaction's own SQLite connection. Supply a factory
when it needs the instance database. For an independent variation, use `container.fork()`
and register the new value before resolving anything. The [SDK tests](integration/moira-container.test.ts)
show how to check the actual destination of writes and substitute workflow read permissions
for single resources, batches and paged SQL listings.

Register values before the first `resolve` or `run`. A fork inherits factories.
Supply borrowed values again and close each container when its clients finish.

To test a workflow's own reminder, call
`container.register("workflowRemindersEnabled", () => true)` before resolving the runtime.
Isolated runtimes default to disabled. Only the installed registrations read
`MOIRA_ENABLE_WORKFLOW_REMINDERS`. An executor constructed without runtime bindings
adds no configured reminder. The language guidance is independent.
See [reminder priority and replay](workflow/engine/system-reminder-priority.test.ts).

To observe exceptions that reach the MCP registration wrapper, register a
`toolLogger` with `error` and `warn` methods. The [embedded client test](integration/moira-container.test.ts)
also registers `adapters` with a test `staticDomain` and a `workspace` factory that
throws `new Error("ENOENT")`. Resolve `mcp`, connect a client and call `codespace`
with `{ action: "list", provider: "local-sandboxes" }`. Check that the instance's
logger received the original exception once and the client received
`Error: Internal server error`. Use a second instance to check isolation.

A tool that handles an exception itself can return a domain refusal without
invoking the wrapper. Check that tool's contract before assuming a particular
error message or log entry.

## Observe delivery locally

For a handler or executor test, [executionContainer](fixtures/execution.ts) owns an
in-memory workflow store and closes it after the test. Register `"channels"` with
`captureChannel(deliver)` from [runtime.ts](fixtures/runtime.ts) to collect outgoing
text. This channel cannot deliver a trusted PIN.

To check recipient selection with saved settings, use
`createTestMoira().register("telegram", clientFactory)` and supply an instance
encryption key before resolving services. The [lock cases](workflow/scenarios/lock-node.test.ts)
show how to configure an actor and check the destination without network access.
For [registration notices](integration/workflow-runtime.test.ts), also register
`"features"` with the intended deployment policy, for example
`new ModeFeatureResolver("self-host")` from `@mcp-moira/shared/services`.

## Exercise a tool with the integration database

Use [integrationTools](fixtures/runtime.ts) when a direct call must share data with a web
handler or SQL query. Prepare the data through `tools.workflow`. Inside the authenticated
request pass `tools` last to the handler or `invokeToolDefinition`. For repeated calls,
`bindTool(tools, manageWorkflow)` keeps the same services while the caller can change.
Provide an instance encryption key for encrypted test settings.

For tests of the installed server's wiring, create `const getTools = testInstallation()`
once per suite, or per test if you replace methods on the selected services. Restore any
shared spies after each test. Call `getTools()` after setup to select the current installation. It uses
installed adapters, including webhook registration. For isolated tests, use the container
and inject the specific adapters the scenario needs.

For [attempts held in memory](integration/replay-safe-step-mcp-boundary.test.ts), use
`memoryTools({ db: getDatabase() })` or register a service on `memoryContainer(db)` before
resolving `tools`. Both are for direct calls. Seed the actor in the supplied database first.
The default journal still writes there. Use separate databases for independent audit histories. Exercise real transactions
and recovery after reopening with the database implementation.

## Exercise a graph or a paused attempt

For transitions and authored messages, use [workflow scenarios](docs/workflow-scenarios.md).
To exercise a handler's own contract, pass the inputs it consumes directly. This does
not check how an executor chooses the handler or saves a pause.

For stateful tests import [executionFixture](fixtures/execution.ts) to use a fresh
executor with an in-memory repository. Use `executionContainer()` for overrides before
resolving `runtime`, or `await createTestExecutor()` for the shared JSON examples.
Each test releases its services and private database. Use the explicit suite lifetime
only for a deliberately shared fixture. A materialization marker exercises presentation
without granting access. For redemption, transactions or SDK clients, use a scenario copy.

## Start two clients at the same visit

Use [openScenario](fixtures/workflow-scenario.ts) for local tests of permissions, attempts,
delivery or recovery. It runs on Node with the real application and an in-memory SQLite database.
For graph decisions alone use the [workflow scenarios](docs/workflow-scenarios.md).

To stop a local run before an effect, pass a synchronous predicate to a snapshot copy.
For example, `point.copy(({ phase, nodeId }) => phase === "before" && nodeId === "notify")`
leaves the notification unsent. The predicate belongs to that instance. You can also
pass it as the second argument to `openScenario` to include setup. Do not put code in YAML.

The host sees arrivals (`before`) and successful exits (`after`), including inline subgraphs.
Answering the current wait is not another arrival. Filter on `workflowId` or `executionId`
when node IDs overlap. Read `variables` at that instant without changing them. Returning
true stops the run with a reason and no new attempt. A completed root stays complete.
Retrying the same accepted step returns its receipt. Other copies remain independent.

Supply an object or YAML containing only authorized inputs available at the selected point.
Keep later files, grading rules, credentials and expected outcomes outside the project.
The caller selects and sanitizes that prefix. The fixture cannot infer when a file was written.

```ts
import assert from "node:assert/strict";
import { openScenario } from "../fixtures/workflow-scenario.js";

const source = await openScenario(`
files:
  draft.txt: Ready for review
runs:
  - graph:
      metadata: { name: Draft, version: 1.0.0, description: Review the draft }
      nodes:
        - { id: start, type: start, connections: { default: review } }
        - id: review
          type: agent-directive
          directive: Read draft.txt
          completionCondition: Reviewed
          connections: { success: end }
        - { id: end, type: end }
    at: { node: review, visit: 1 }
`);
const owned = [source];
try {
  const point = await source.snapshot();
  const a = point.copy();
  owned.push(a);
  const b = point.copy();
  owned.push(b);
  const client = await a.connect();
  const [executionId] = a.runIds;
  const step = await client.callTool({
    name: "execution",
    arguments: { action: "current_step", executionId },
  });
  const attempt = await b.runtime.repository.getCurrentExecutionAttempt(executionId, "owner");
  assert.ok(attempt && JSON.stringify(step.content).includes(attempt.attemptId));
} finally {
  await Promise.all(owned.map((instance) => instance.close()));
}
```

The [integration examples](integration/workflow-scenario.test.ts) exercise repeat visits,
roles, failures and parent links. Declare parents first. Each historical input identifies the
node and its one-based visit. Supply the destination `at` after history. Mark reconstructed
inputs with `reconstructedFrom` and record edits in `changes`. Declared `gaps` prevent startup.
An exact local copy preserves the provenance of the original data. It cannot certify an
external history.

Preparation stops on an unexpected refusal, even if the node and visit still match.
To start at a rejected answer, use e.g. `at: { node: review, visit: 1, expectRefusal: validation }`.
To replay a correction, put `expectRefusal` on the history entry **receiving** the refusal,
alongside the corrected input. It describes the wait before that input. The expected class
(`validation`, `handler` or `system`) must match the single new refusal. A degradation alone
does not count. Losing the previously observed journal prefix stops reconstruction.

Use well-formed Unicode and relative paths with forward slashes. Use the same spelling
for a shared directory. For example, declaring both `Src/a` and `src/b` gives `EEXIST` on a
case-insensitive volume. Correct the declaration or run it on a volume that distinguishes
the two directories. If a file name prevents a snapshot, correct it in the source project
and retry the snapshot before closing the scenario.

Finish direct service calls and stop project writers before taking a snapshot. The snapshot
closes SDK admission. Active locks, uncertain mutations and linked or special files prevent
capture. Copy only from the returned point in the same process. Treat the scenario owner,
database, prior messages and application APIs as trusted test infrastructure. Give a participant
only its project directory and a server bound to its assigned identity. Provide isolation for
any process you launch yourself.

Copies keep receipts and grants already accepted. Use `current_step` for a fresh link at a
materialization wait. Historical links, pending invitations and upload tokens grant no access
to another copy. Compare `prior` with `messages` for new delivery outcomes. Captured delivery
is a local observation only. A failed or unavailable channel does not prove receipt.

## Focused guides

- [Infrastructure](docs/test-infrastructure.md): discovery, setups, target routing, artifacts and result guards.
- [Browser tests](docs/e2e-testing.md): fixtures, authentication, prerequisites and browser evidence.
- [API and MCP](docs/api-mcp-testing.md): HTTP sessions, SDK clients and replay-safe execution helpers.
- [Workflow scenarios](docs/workflow-scenarios.md): authored schemas, loops and coverage limits.
- [Troubleshooting](docs/troubleshooting.md): diagnosis before rerunning.

## Native and provider acceptance

The [workspace coverage map](COVERAGE-MAP.md#codespace-connections) distinguishes controlled
process/Unix/SDK/HTTP/browser fixtures from physical VM and provider acceptance. Preserve that
distinction in reports. A skip or unavailable prerequisite is not a pass.

`npm run workspace:verify:guest` builds and packages the common service, then runs its installed
Linux daemon/CLI, renderer and extension closure in a network-disabled pinned container. The image
must already be available locally. This checks startup, ownership, repository preparation,
exact bytes, sessions, publication and restart collection; it does not establish live GitHub,
vendor delivery or physical sbx isolation.

Real sbx acceptance requires an explicitly approved disposable profile and repository on the
supported platform described in [workspace documentation](../docs/reference/workspaces.md#local-runtime). Verify mountless
creation, usable guest Docker, exit/output and byte integrity, sessions/files across stop/start,
continued work under ordinary live settings, and explicit disable/stop/emergency shutdown with
settled ownership. Check absence of host file, credential and socket forwarding; classify documented
public placeholder variables before treating their names as credential exposure.

Physical network evidence needs reachable controlled receivers, positive host-side controls and
guest probes for host, LAN, VPN, metadata and other-VM destinations, alongside successful approved
broker egress. Policy lookup or an unreachable receiver cannot prove packet isolation. Record each
unavailable receiver class as unexecuted. Controlled authority clocks do not prove days of elapsed
native operation. Native APFS storage cases require Darwin and their explicit
`MOIRA_LOCAL_NATIVE_STORAGE_TESTS=1` opt-in.
Persistent work permission does not waive finite provider or parent credential expiry.

Private Git delivery acceptance uses the supported companion and trusted owner broker with an
approved disposable private repository: empty-remote first push, feature push, typed PR
create/find/get, denied foreign repository/permission, and original collection after a lost reply
without credential exposure or repeated effects. Verify provider-confirmed revocation separately
from local access removal. Controlled subprocess/HTTP fixtures and a
network-disabled guest cannot certify external account, installation or provider acceptance.

## Analyzing failures

Use the `runDir` printed in `TESTFOLD_RUN`. Read the Markdown report under
`<runDir>/artifacts/failures/<suite>/` first. For preparation, teardown, crashes or missing
execution, inspect the executor log and `<runDir>/summary.json`. The
[result guard](docs/test-infrastructure.md#how-it-works) enforces that distinction.

Set `TESTFOLD_KEEP=1` at launch when you need to retain evidence. Diagnose the failure, run the
smallest relevant case, then broaden only for a concrete remaining risk. Workflow coverage reports
help locate gaps; full logs remain useful for runtime or infrastructure failures. Do not publish
credential-bearing environment values, request traces or OAuth logs.

For browser timing issues, `E2E_CPU_THROTTLE` in the shared fixture can reproduce slower execution.
Diagram tests wait for the actual settled state through `e2e/helpers/diagram.ts`; sample related
geometry facts in one browser evaluation when motion can change them between reads. See
[troubleshooting](docs/troubleshooting.md) for target, database and authentication diagnosis.
