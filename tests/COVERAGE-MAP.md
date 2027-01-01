# Coverage map

Use this map to find the existing owner for a behavior and select the smallest useful suite.
Directories contain the maintained family; named files locate distinctive contracts. This is a
responsibility map, not an inventory of every assertion or a claim that all listed tests were run.
The [testing guide](TESTING-GUIDE.md) owns commands, level selection and cleanup. Actual discovery
belongs to the [runner configs](docs/test-infrastructure.md#discovery-and-preparation).

## Account access and deployment

[Administrator logout](integration/admin-logout-all.test.ts) exercises the SaaS route against
a private in-memory SQLite database. It checks access refusals, revocation of other sessions
including a second login by the same administrator, continued access for the calling session
and the audit entry for that request. The [self-host capability suite](api/capability-boundary-api.test.ts)
verifies that even an authenticated administrator cannot perform this operation on a self-host installation.

| Level       | Boundary and suite                                                                                                                                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Account/session policy, tokens, encryption and deployment capabilities: [shared](unit/shared/), [backend](unit/web-backend/), [email](unit/email/). Central owner/public/grant/operator distinctions: [authorization](unit/shared/authorization.test.ts). |
| Integration | Real session, account and credential transitions: [integration](integration/), including [user blocking](integration/user-blocking.test.ts) and [admin resolution](integration/user-admin-resolution.test.ts).                                            |
| API         | Actual deployment-specific admission: [auth](api/auth/), [capability boundary](api/capability-boundary-api.test.ts), [execution access](api/execution-access-boundaries.test.ts). SaaS and self-host evidence remain separate.                            |
| MCP         | Authenticated public tool behavior: [MCP suites](mcp-tools/), including [tool catalog](mcp-tools/tool-catalog.test.ts).                                                                                                                                   |
| E2E         | Account forms, profiles, blocking and operator surfaces: [browser suites](e2e/), including [settings security](e2e/settings-security.spec.ts). Form interaction adds evidence beyond HTTP setup.                                                          |

## Execution, attempts and waiting

[Assignment scenarios](workflow/cases/product-orchestrator/cases/upgrade.yaml) supply the
[stored version transition](workflow/scenarios/product-orchestrator.test.ts) with the old
selection and its correction. The same suite reopens stored requests from the
[decision](workflow/cases/product-orchestrator/cases/resumption.yaml) and
[delivery](workflow/cases/product-orchestrator/cases/release-resumption.yaml) cases.
[Earlier replies](fixtures/task-identity-earlier/product-orchestrator-2.0.0.yaml) run against the
matching historical graph before the upgrade test checks stale attempts and recovery.

[Branching](workflow/scenarios/conditional-branching.test.ts) covers rejected input and
retry through simulation. [Earlier questions](helpers/resume-earlier-question.ts) exercise
guidance changes and recovery with saved attempts. [Materialization](workflow/engine/materialize-node.test.ts)
distinguishes presenting the same step again from advancing it.

[Lock cases](workflow/scenarios/lock-node.test.ts) check persisted PIN challenges and retries
with a local client. [Trusted delivery](integration/trusted-lock-delivery-lifecycle.test.ts)
exercises the channel lifecycle. [Registration](integration/registration-success.test.ts)
uses a local HTTP receiver. These observations stop at the test transport.

[MCP failures](unit/mcp-server/tool-definitions.test.ts) cover repeated sanitization,
server-specific logs and errors handled inside reconciliation. The embedded client in
[moira-container](integration/moira-container.test.ts) also checks attribution when the
caller already has a request context. [Telegram failures](unit/workflow-engine/telegram-handler-errors.test.ts)
cover interrupted settings reads and changes during fallback, using a local transport.

[Container tests](integration/moira-container.test.ts) exercise audit substitution through
MCP and direct calls, transactional rollback, workflow visibility, isolated forks and shutdown
with pending operations and borrowed resources.
[Scenario copies](integration/workflow-scenario.test.ts) cover identical visits in separate
projects and SQLite stores, stale continuation, local delivery and replay across SDK clients.
They also check declared refusals, distinct identities and recovery from invalid file names.
They check that direct and registered calls agree on the current attempt, and separate
historical receipts, granted access and fresh materialization links.
[Independent stores](integration/runtime-data.test.ts) covers instance-specific access, settings,
attempts, token writes and cleanup, and rollback after late extension activation.
[Runtime isolation](integration/workflow-runtime.test.ts) exercises concurrent instances, nested
execution, grants, locks, attachment availability and per-instance settings in memory.
[Direct MCP calls](integration/replay-safe-step-mcp-boundary.test.ts) check the journal
for a run in memory across start, reading, replay and completion.
[Version statistics](unit/workflow-engine/execution-statistics.test.ts)
checks cache separation when different stores have matching run identifiers and completion times.
[Progress images](unit/workflow-engine/progress-image-service.test.ts) checks link resolution for
the current run and completed samples during redemption.
[Embedded MCP](integration/mcp-application.test.ts) exercises the registered SDK tools against
separate databases and concurrent users. It covers competing web answers and MCP steps, audit
of inline refusals and trimmed journals, and web answer attribution across nested waits and
missing visit history. It also checks recovery, receipt collection, schema reuse across
installations and jumps, artifact domains and log suppression in a standalone Node process.
It verifies webhook permission and checks that revocation and deletion hide the current
definition in lists, search and home summaries while preserving the user's run and title.
[Schema validation](unit/workflow-engine/strict-schema-validation.test.ts)
checks local reference resolution across repeated names and compilation failures.
[Waiting notifications](integration/waiting-notifications.test.ts) verifies that shutdown waits
for a delivery receipt before its database can close.

[Reminder presentation](workflow/engine/system-reminder-priority.test.ts) exercises the actual
executor's one-line step heading, teleport placement, reminder precedence and universal language instruction. Ordinary/current/replayed
presentations retain durable originals and attempt identity through the
[current/replay MCP boundary](integration/replay-safe-step-mcp-boundary.test.ts) and
[prepared-start recovery](integration/replay-safe-start-attempts.test.ts).
[Child snapshots](integration/step-response-child-info.test.ts) distinguish a resumed step from a fresh presentation after a child finishes.

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Status/summary/current-wait policies: [shared](unit/shared/). Engine visits, context, progress, continuation and locks: [workflow engine](unit/workflow-engine/).                                                                                                                                                                                        |
| Integration | Durable step/start identity, replay, leases and unknown-outcome recovery: [step attempts](integration/replay-safe-step-attempts.test.ts), [start attempts](integration/replay-safe-start-attempts.test.ts), [attempt persistence](integration/execution-attempt-persistence-migration.test.ts).                                                          |
| Integration | Wait arrival versus later variable edits, question lifetime and notification identity: [human gates](integration/human-gate-waiting.test.ts), [agent questions](integration/agent-awaiting-user.test.ts), [waiting notifications](integration/waiting-notifications.test.ts).                                                                            |
| Integration | Owner/revision guarded stop, unfinished stages, completion metrics and replay: [execution stop](integration/execution-stop.test.ts). Parent linkage and reminders have independent revision contracts in [integration](integration/).                                                                                                                    |
| Integration | Stored activity, visit history, compact projection cost and coherent snapshot membership/headings: [overview cost](integration/execution-overview-cost.test.ts), [snapshot](integration/execution-overview-snapshot.test.ts), [title coherence](integration/execution-summary-title-coherence.test.ts). Null timestamps remain distinct from epoch zero. |
| API         | Authenticated projections, filters, stop and streams through the server: [overview API](api/execution-overview-api.test.ts), [overview stream](api/execution-overview-stream-api.test.ts).                                                                                                                                                               |
| MCP         | Public attempt/input/current-step and external answer contracts: [workflow execution](mcp-tools/workflow-execution.test.ts), [execution answer](mcp-tools/execution-answer.test.ts), [variables](mcp-tools/execution-variables.test.ts).                                                                                                                 |
| E2E         | Live run inspection and route lifetime: [inspector](e2e/execution-inspector-ux.spec.ts), [inspector lifetime](e2e/execution-inspector-lifetime.spec.ts). Backend authority and browser stale-response isolation are distinct.                                                                                                                            |

## Authoring and development workflows

Both development workflows use the same [required inputs](workflow/cases/software-development-flow/cases/reader-inputs.yaml),
[review checklists](workflow/cases/software-development-flow/cases/checklist-inputs.yaml) and
[review decisions](workflow/cases/software-development-flow/cases/dispositions.yaml).
The decision cases check that a documentation failure alone can send a review back for
each reason, alongside refusals for inconsistent decisions. Use the corresponding suite
entry to check each language.

Workflow Management Flow uses [response cases](workflow/cases/workflow-management-flow/cases/response-contracts.yaml)
for accepted answers and refusals. The [compatibility suite](workflow/scenarios/workflow-management-flow-compatibility.test.ts)
combines archived pauses with [current replies](workflow/cases/workflow-management-flow/cases/continuation.yaml)
to check recovery on the same execution. The [template tests](unit/workflow-engine/wmf-complexity-tiers.test.ts)
run [approval and repair cases](fixtures/workflow-templates/) against the graphs delivered by the bootstrap.

## Task identity

[Current scenarios](workflow/cases/) exercise task changes, review decisions and completion.
[Historical scenarios](workflow/scenarios/task-identity-versions.test.ts) run the `identity-`
cases beside each [earlier definition](fixtures/task-identity-earlier/) up to the saved pause.
They contribute no coverage to the current release. See [shared replies](docs/workflow-scenarios.md#share-a-case-with-a-persisted-test).

[Catalog identity](integration/catalog-task-identity.test.ts) starts complete earlier definitions,
then verifies ordinary continuation where the paused contract is compatible or explicit public
diagnosis and recovery on the same execution where it changed. Task state, captured originals and
caller-owned guide/evidence files remain distinct from the current catalog definition.

[Execution tags](integration/execution-tags.test.ts) covers guarded edits in both stores and
preservation across concurrent writes. [Migration](integration/execution-attempt-persistence-migration.test.ts)
checks existing runs and attempts. [MCP metadata](mcp-tools/execution-task-identity.test.ts)
checks tag selection and replay through the SDK. [Execution selection](integration/execution-overview-selection.test.ts)
checks lock filtering, status combinations and totals across pages.

[HTTP metadata](api/execution-task-identity.test.ts) distinguishes inspection from ownership,
checks tag replacement on finished runs and verifies filtered counts. [Browser and agent](e2e/execution-tags.spec.ts)
follows one run from creation through filtering and editing to a refused stale edit and a replayed
step. [Inspector lifetime](unit/web-frontend/execution-inspector-lifetime.test.tsx) covers retained
drafts, missing definitions and changes of access. [List results](unit/web-frontend/list-retained-regions.test.tsx)
checks refresh during an older read, paging across filter changes and removal of operator
data after a role change.
[Home summary](api/dashboard-summary.test.ts) distinguishes recent finishes from recent
edits to older runs and checks the public list's sort options independently.

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Integration | Persisted task name independent of notes, guarded updates, no-op bytes/activity and concurrent writers: [identity](integration/execution-task-identity.test.ts). Bundled flow compatibility uses [catalog identity](integration/catalog-task-identity.test.ts) and complete earlier-definition fixtures. |
| API / MCP   | Public rename guards and metadata-only projection: [API identity](api/execution-task-identity.test.ts), [MCP identity](mcp-tools/execution-task-identity.test.ts).                                                                                                                                       |
| Unit / E2E  | Current run ownership, notes versus names and actual desktop/mobile rename: [inspector lifetime](unit/web-frontend/execution-inspector-lifetime.test.tsx), [identity browser](e2e/execution-task-identity.spec.ts).                                                                                      |

## Workflow authoring and CLI

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Shared structural edits and browser-safe authoring: [authoring](unit/workflow-engine/workflow-authoring.test.ts), [browser safety](unit/workflow-engine/authoring-browser-safety.test.ts). Process derivation, scope and continuation rules live in [engine unit suites](unit/workflow-engine/).                                                         |
| Unit        | Actual CLI subprocesses: [workflow-cli](unit/workflow-cli/). Identity, process blocks, progress, human gates and variables use the package executable; [persisted contracts](unit/workflow-cli/workflow-tool-contracts.test.ts) checks empty/missing inputs, schema/version preservation, complete diff semantics and collision-safe exact-byte backups. |
| Unit        | [Executable adapter](unit/workflow-cli/workflow-bin.test.ts) uses controlled child exit events to assert signal and exit-code forwarding. [CLI fixture](helpers/workflow-cli-fixture.ts) gives subprocess cases their own cwd for inputs, auxiliary files and backups, with owned-tree cleanup.                                                          |
| Integration | Actual CLI schema/migration output: [schema CLI](integration/workflow-schema-cli.test.ts). Mutation/revision/catalog service behavior: [integration suites](integration/).                                                                                                                                                                               |
| API / MCP   | Stored graph preservation and concurrency: [HTTP update](api/workflow-update.test.ts), [MCP revision](mcp-tools/workflow-revision.test.ts), [MCP CRUD](mcp-tools/workflow-crud.test.ts).                                                                                                                                                                 |
| Unit / E2E  | Draft operations, diagnostics, save gates and graphical edits: [frontend unit](unit/web-frontend/), [flow page](e2e/flow-page.spec.ts). Browser effects complement pure edit operations. Saved definition history has its own [versioned-content owners](#versioned-content-and-sharing).                                                                |

## Engine execution and scenarios

[Local simulation](workflow/engine/graph-simulation.test.ts) covers isolated handler execution,
refusals, jumps, distinct exits, virtual actions and bounded loops. It distinguishes unresolved
inputs from failures of a configured service and checks the next wait after partial delivery,
missing channels or complete failure.
[Catalog simulation](workflow/scenarios/catalog-simulation.test.ts) exercises the
[external cases](workflow/cases/) for every bundled graph and checks outcomes separately
from observed nodes and exits. The same runner checks the separate
[demonstration catalog](workflow/cases/examples/), including artifact publication and isolated
note reads, writes, summary updates and failures. [Smaller answers](workflow/engine/minimal-inputs.test.ts)
cover valid omissions, lists and changed decisions. [Template paths](workflow/engine/template-paths.test.ts)
cover possible missing reads through joins, guards, loops and jumps.
[Decision checks](workflow/engine/decision-order.test.ts) distinguish a change before a notice
from a late one, compare repeated questions and check exact occurrence counts in [translated notices](fixtures/decision-fr.yaml).
[Simulation CLI](workflow/scenarios/simulation-cli.test.ts) uses an independent
[comparison graph](fixtures/comparison/) for case loading, search, rejection, open questions
and revision comparisons. [Recorded routes](workflow/engine/execution-route.test.ts) replay
shared cases on the stateful executor and verify visit timing, adjustments, the projected list
and the revision of the rendered image.
See [running a case](docs/workflow-scenarios.md#run-a-case-without-writing-a-test-harness).

[Product coordination cases](workflow/cases/product-orchestrator/cases/) cover prototype consent,
acceptance, repair, missing evidence, changed assignments and delivery holds.
[Compatibility](workflow/scenarios/product-orchestrator.test.ts) exercises recovery of an old pause.
[Notification adapter checks](workflow/engine/notification-adapter.test.ts) use an independent
graph for internal value detection and the refusal of an invalid answer on a stored run.
[Notification delivery](workflow/scenarios/notification-harness.test.ts) reuses the cases marked
with `delivery` to check stored gates, named runs and messages on a local channel in separate
[scenario copies](TESTING-GUIDE.md#start-two-clients-at-the-same-visit).
[Continuation recovery](integration/continuation-recovery.test.ts) uses the same fixture to check
ownership, audit records and rejection of the old attempt even when the node stays the same.

| Level              | Boundary and suite                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow           | Handler contracts, routing, expression/template/schema validation, materialize, subgraphs, registry and system values: [engine](workflow/engine/). [Node routing](workflow/engine/node-routing.test.ts) protects output selection; [execution route](workflow/engine/execution-route.test.ts) protects recorded visits and progress.                                                                                                                                                |
| Unit / Integration | Continuation compatibility, diagnosis and guarded recovery: [engine unit](unit/workflow-engine/), [diagnosis](integration/continuation-diagnosis.test.ts), [recovery](integration/continuation-recovery.test.ts). Existing runs after compatible or incompatible content rollback: [history continuation](integration/workflow-content-history-continuation.test.ts). Input retry, degradation and a genuinely broken saved state are different outcomes.                           |
| Integration        | Nested root/child error provenance and authored recovery: [subgraph errors](integration/subgraph-error-scenarios.test.ts), [nested levels](integration/subgraph-nested-levels.test.ts).                                                                                                                                                                                                                                                                                             |
| Workflow           | [External cases](workflow/cases/) own repair, replanning, authority, operating modes and outcomes. [Technical suites](workflow/scenarios/) protect the authoring contract, older pauses, materialization and progress projection.                                                                                                                                                                                                                                                   |
| Workflow           | Measurement behavior: [coverage regression](workflow/scenarios/coverage.test.ts). [Coverage semantics](docs/workflow-scenarios.md#coverage-and-its-limits) distinguish observed nodes, declared non-null engine exits and scenario success, including failed-scenario observations. Waits, retries and teleport redirects do not invent branches; raw cycle visits are separate from the persisted journal. A percentage is not independent semantic review or provider acceptance. |

## Communication, files and artifacts

[Materialize degradation](e2e/run-degradation-display.spec.ts) and [SDF progress](e2e/sdf-progress-ui.spec.ts)
use an [account without paired devices](fixtures/browser-cloud-user.ts) on the selected loopback backend.
The first downloads a server archive and inspects the run diagnostic. The second downloads the server PNG
and checks its run page. [Export views](mcp-tools/progress-image-views.test.ts) exercise server-rendered
PNG options. The [MCP client flow](integration/codespace-mcp-client-flow.test.ts) exercises an explicitly
selected controller. See the [browser testing guide](docs/e2e-testing.md#prerequisite-versus-observed-action)
for setup and cleanup.

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Channel registry, capability routing, recipient authority, trusted lock delivery, content fitting and redaction: [engine](unit/workflow-engine/), [backend](unit/web-backend/). [Registration notification](unit/workflow-engine/registration-notification.test.ts) specifically protects Telegram selection.                                                                                                                                                                                                                                                                                                                |
| Unit        | Durable owner communication/publication and original collection: [workspace service](unit/workspace-service/). Lost vendor replies remain uncertain; private stored completion is not necessarily confirmed delivery.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Unit        | Repeatable exact owner bytes/headers, denial without private metadata and opened-stream cleanup: [publication route](unit/mcp-server/workspace-publication-route.test.ts). Materialize and progress grants retain context/version/identity/lifetime guards in [backend](unit/web-backend/) and [MCP](unit/mcp-server/) suites.                                                                                                                                                                                                                                                                                               |
| Integration | A materialize grant returns repeatable server tar bytes without a device and rejects stale authority: [workflow file tokens](integration/workflow-file-tokens.test.ts). An assigned controller grant still collects its original archive: [MCP client flow](integration/codespace-mcp-client-flow.test.ts).                                                                                                                                                                                                                                                                                                                  |
| Integration | [Server attachment delivery](integration/cloud-delivery.test.ts) checks exact native bytes, progress PNGs, account-scoped receipt discovery, capacity and uncertain outcomes. Fixed transport and multipart bytes with a local vendor fixture: [Telegram stream](integration/telegram-stream-delivery.test.ts); compiled installed binary and supervised settlement: [extension owner](integration/extension-owner.test.ts). Neither sends to a real provider.                                                                                                                                                               |
| API / MCP   | Public grants/downloads, fallback and refusal: [MCP tokens](mcp-tools/workflow-tokens.test.ts), [materialize fallback](mcp-tools/materialize-fallback.test.ts), [communication](mcp-tools/communication-tool.test.ts), [API](api/).                                                                                                                                                                                                                                                                                                                                                                                          |
| Unit        | Artifact policy inheritance, exact UTF-8 content limits and token refusal: [artifact service](unit/shared/artifact-service.test.ts). Global file-size validation: [global settings](unit/services/global-settings-service.test.ts). Authenticated finite JSON/multipart framing: [HTTP body](unit/web-backend/artifact-body.test.ts), [MCP admission](unit/mcp-server/authenticated-request.test.ts).                                                                                                                                                                                                                        |
| Integration | Persisted per-user file-size overrides, omission/reset, audit, authorization and populated migration: [file quota](integration/artifact-file-size-quota.test.ts). Real token refusal/success and exact content boundaries: [upload admission](integration/artifact-upload-admission.test.ts).                                                                                                                                                                                                                                                                                                                                |
| API / MCP   | Artifact HTTP lifecycle and valid-token content refusal without consumption: [artifact API](api/artifacts-api.test.ts). Packaged ingress, raised owner limits and exact served bytes across session create/update, token JSON/multipart and MCP: [size admission](mcp-tools/artifact-size-admission.test.ts).                                                                                                                                                                                                                                                                                                                |
| Unit / E2E  | Quota draft retention and independent/full reset: [admin user regions](unit/web-frontend/admin-user-detail-regions.test.tsx). Desktop save/reload, phone file-size inheritance with other overrides retained, and full quota reset: [admin artifact quota](e2e/admin-artifacts.spec.ts). Neutral missing/removed pages under nondefault retention: [missing page](e2e/artifact-missing-page.spec.ts). Security and abuse reports: [artifact security](e2e/artifact-security.spec.ts), [reported artifacts](e2e/admin-reported-artifacts.spec.ts). Browser presentation and stored/served bytes protect different boundaries. |

## Extension runtime

| Level                | Boundary and suite                                                                                                                                                                                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit                 | Manifest discovery, containment, namespace and settings/permission validation: [bundle loader](unit/extension-runner/bundle-loader.test.ts), [extension registry](unit/workflow-engine/extension-registry.test.ts).                                                                          |
| Unit                 | Custom node dispatch, scoped schemas, registry refresh and error routing: [handler](unit/workflow-engine/extension-node-handler.test.ts), [execution](unit/workflow-engine/extension-node-execution.test.ts), [registry propagation](unit/workflow-engine/extension-registry-reach.test.ts). |
| Integration / Docker | Native handler supervision and packaged closure: [extension owner](integration/extension-owner.test.ts), [extension profile](docker/extensions-profile.sh).                                                                                                                                  |
| E2E                  | Actual catalog-driven node and settings presentation: [node catalog](e2e/node-type-catalog.spec.ts), [extension settings](e2e/extension-settings.spec.ts).                                                                                                                                   |

## Versioned content and sharing

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unit        | Immutable revisions, bounded histories, restore, null versus empty and entity isolation: [revision store](unit/shared/revision-store.test.ts). Note/playbook/settings policies: [shared](unit/shared/), [services](unit/services/).                                                                                                                                                                                                                    |
| Unit        | Shared dialog request/account retirement, visible refusal and draft protection: [history dialog](unit/web-frontend/revision-history-dialog.test.tsx). Explicit workflow history identities, snapshot/write guards and conflict projection: [history API adapter](unit/web-frontend/workflow-history-api.test.ts).                                                                                                                                      |
| Integration | Complete compressed workflow snapshots, content reuse with separate revisions, atomic graph/history writes, forward conversion and malformed/corrupt-content refusal, last-reference cleanup, legacy baseline, catalog/startup writers, restoration authority and deletion: [workflow content history](integration/workflow-content-history.test.ts). Running-execution consequences belong to [engine continuation](#engine-execution-and-scenarios). |
| Integration | Catalog baseline/local edits and reference access: [playbook catalog](integration/playbook-catalog.test.ts), [reference validation](integration/playbook-reference-validation.test.ts), [sharing](integration/workflow-sharing-service.test.ts).                                                                                                                                                                                                       |
| Workflow    | Live text resolution, owner qualification and safe expansion: [playbook references](workflow/engine/playbook-references.test.ts), [note handlers](workflow/engine/note-handlers.test.ts). Missing behavior text is a degradation, not an input refusal.                                                                                                                                                                                                |
| API / MCP   | Versioned content lifecycle and resource grants: [API](api/), [notes tool](mcp-tools/notes-tool.test.ts), [playbooks tool](mcp-tools/playbooks-tool.test.ts), [workflow sharing](mcp-tools/workflow-sharing.test.ts).                                                                                                                                                                                                                                  |
| API / MCP   | Real workflow history, immutable content, exact identity namespaces, legal operation-like slugs, private past access and guarded rollback: [workflow history transport](mcp-tools/workflow-content-history.test.ts).                                                                                                                                                                                                                                   |
| E2E         | Notes/playbooks/history and accessible retained mutation errors: [notes](e2e/notes-management.spec.ts), [playbooks](e2e/playbooks-management.spec.ts), [settings history](e2e/settings-value-history.spec.ts). Workflow desktop/mobile comparison, persisted restore, draft retention and concurrent-write refusal: [workflow history](e2e/workflow-content-history.spec.ts).                                                                          |

## Browser state, diagrams and language

Localized browser journeys live in [login/navigation](e2e/i18n-login-navigation.spec.ts),
[layout](e2e/i18n-layout-navigation.spec.ts), [application pages](e2e/i18n-application-pages.spec.ts),
[admin page titles](e2e/i18n-admin-page-titles.spec.ts),
[admin content](e2e/i18n-admin-content.spec.ts) and
[language preference](e2e/i18n-language-preference.spec.ts).
[Admin controls](e2e/admin-page-controls.spec.ts), [resource lists](e2e/resource-list-queries.spec.ts),
[admin list APIs](e2e/admin-list-api.spec.ts) and [application shell](e2e/application-shell-cards.spec.ts)
locate the broader page/read smoke cases. Their rendered-heading or response checks do not by
themselves establish each named control's full behavior; use the boundary-specific suites below.

| Level | Boundary and suite                                                                                                                                                                                                                                                                                                                                 |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit  | Accepted resource data, request retirement, account/route lifetime and retained independent regions: [frontend](unit/web-frontend/), especially [use-resource](unit/web-frontend/use-resource.test.tsx), [conditional reads](unit/web-frontend/conditional-api-reads.test.ts), [admin regions](unit/web-frontend/admin-settings-regions.test.tsx). |
| Unit  | Actual prompt load/edit/save/switch and history parsing including null: [prompt editor](unit/web-frontend/mcp-prompts-editor.test.tsx). Parent-screen region cases separately protect refusal, draft identity and recovery.                                                                                                                        |
| Unit  | Shared diagram models, routing, layout, viewport, tokens and measured placement: [frontend](unit/web-frontend/). [Group header](unit/web-frontend/graph-group-header.test.tsx) checks flow-only entry-strip styling; browser geometry is separate evidence.                                                                                        |
| Unit  | Translation keys, locale plurals, guides registry/revisions, optional targets, keyboard/focus and contrast: [frontend](unit/web-frontend/). Pure geometry models do not establish CSS paint.                                                                                                                                                       |
| E2E   | Actual responsive diagram interaction and steps: [graph mode](e2e/graph-mode.spec.ts), [diagram interaction](e2e/diagram-interaction.spec.ts), [steps list](e2e/steps-list.spec.ts).                                                                                                                                                               |
| E2E   | Tours, target visibility, retained navigation, modal layering and localized settings: [guides](e2e/guides.spec.ts), [navigation](e2e/navigation-flicker.spec.ts), [modal layering](e2e/modal-layering.spec.ts), [settings layout](e2e/settings-layout.spec.ts).                                                                                    |
| E2E   | Platform-dependent image comparison: [visual regression](e2e/visual-regression.spec.ts), behind its external opt-in and actual baseline preparation.                                                                                                                                                                                               |

## HTTP, observability and security

[Image packaging](unit/config/docker-image-contract.test.ts) checks release selection.
[Build metadata](unit/shared/build-info.test.ts) covers rebuilt, modified and incomplete builds.
[MCP initialization](api/auth/mcp-version-check.test.ts) compares the SDK response with
HTTP discovery, the version endpoint, both health responses and upgrade guidance.

| Level             | Boundary and suite                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit              | Error classification, sanitization, bounded logging, metrics labels, headers and trust proxy: [logging](unit/logging/), [shared](unit/shared/), [backend](unit/web-backend/).                                                                                                                                                                                                                                                                     |
| Integration       | Real mounted API discovery advertises the package release and reachable configuration route without retired folder entries; the same suite preserves single admission/quota ordering and pending-account guards: [server admission](integration/server-workflow-admission.test.ts). Trusted client address: [client IP](integration/client-ip-trust.test.ts); conditional reads: [conditional notes](integration/conditional-note-reads.test.ts). |
| Integration / API | Change-feed isolation, stream limits and reconnect/reset behavior: [feed](integration/execution-change-feed.test.ts), [stream API](api/execution-overview-stream-api.test.ts).                                                                                                                                                                                                                                                                    |
| Unit / API / E2E  | Health, analytics, audit, administration, pagination and deployment-limited operator surfaces: [shared/backend](unit/), [API](api/), [browser](e2e/). Absence of a timestamp/sample remains distinct from a measured zero.                                                                                                                                                                                                                        |

## Catalog, persistence and operator tooling

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Reconciliation classification and path-safe candidate bundles: [reconciler](unit/shared/managed-resource-reconciler.test.ts), [bundle](unit/shared/workflow-reconciliation-bundle.test.ts).                                                                                                             |
| Integration | Real migrated catalog/revision/CAS, rollback, staged evidence and local choices: [catalog loader](integration/workflow-catalog-loader.test.ts). Compatibility bridge with populated rows and refusal on unknown/partial states: [migration compatibility](integration/migration-compatibility.test.ts). |
| Docker      | Self-host conflict, retained database and explicit local resolution: [reconciliation lifecycle](docker/self-host-reconciliation-lifecycle.sh).                                                                                                                                                          |
| Unit        | Repository automation and operator scripts: [config](unit/config/), [scripts](unit/scripts/), [GitHub automation](unit/github/). [Runner result guard](unit/config/test-runner-result-guard.test.cjs) distinguishes framework assertions from process/setup/report failure.                             |

## Documentation and client contracts

The [typed catalog tests](unit/mcp-server/tool-definitions.test.ts) cover grouped actions, strict
cross-action refusal, native input-schema publication, structured/stringified SDK calls,
conditional native-file metadata and native result blocks. [Input preprocessing](unit/mcp-server/input-parser-simple.test.ts)
preserves object policies, refinements, omission/null and parse-time defaults.
[Catalog lifecycle](unit/mcp-server/mcp-catalog-lifecycle.test.ts) owns accepted connection revision
and refresh behavior. [Inspector tools](e2e/inspector-mcp-tools.spec.ts) exercises the maintained
Inspector 2.12 UI with discovery, JSON action editing and an actual `workflow` list result;
it does not establish the separate v1 Inspector OAuth registration flow or native ChatGPT delivery.

| Level       | Boundary and suite                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Public EN/RU topic identities and runtime Markdown: [help rendering](unit/mcp-server/get-help-mdx.test.ts). Typed tool catalog/schema/examples: [tool definitions](unit/mcp-server/tool-definitions.test.ts). Site paths/sidebar and learning examples: [docs](unit/docs/).                                                                                                                                 |
| Integration | Real Astro rendering of EN/RU typed tools/default prompts and native TOC links matching headings in long imported topics, ordered fragments, prompts and ordinary MDX; production custom Markdown transformations remain covered: [tool rendering](integration/docs-tool-contract-rendering.test.ts). Client-registry propagation: [client registry](integration/docs-client-registry-propagation.test.ts). |
| Unit        | Client-native JSON/YAML/TOML, shell arguments and installation payloads: [client configuration](unit/shared/mcp-clients.test.ts). Shared EN/RU instructions, selected endpoint, clipboard and hosted-plugin distinction: [Quick Start card](unit/web-frontend/quick-start-card.test.ts).                                                                                                                    |
| MCP / E2E   | Authenticated help discoverability and browser prompts: [documentation tool](mcp-tools/workflow-documentation.test.ts), [MCP prompts](e2e/mcp-prompts.spec.ts). Actual mobile tab containment and copy: [dashboard](e2e/dashboard.spec.ts). Packaged documentation and compact native install links: [docs serving](e2e/docs-serving.spec.ts).                                                              |

## codespace-connections

Workspace suites distinguish current observations from retained history and original operations.
An unavailable provider is not healthy absence; one provider's unresolved observation must not
block independent discovery of another. Original uncertainty and custody survive restart and
authority changes; collecting them does not repeat the effect or fabricate lifecycle authority.

[State JSON snapshot tests](unit/workspace-service/state-json.test.cjs) read complete versions during
atomic publication by a separate process and refuses unsafe file types and malformed state.
This mutable-state reader is distinct from the private receipt identity guard.

[Controller availability](integration/local/controller-native-failure.test.ts) exercises real
archive publication and original collection during controlled native failure.
[Native admission](integration/local/native-admission.test.ts) covers retained authentication
refusal and runner exclusion; [runtime settlement](integration/local/runtime-settlement.test.ts)
covers exact-profile shutdown and preservation on refusal. These fixtures do not establish
physical VM or provider acceptance.

The [packaged host CLI](integration/local/cli-admission.test.ts) observes a selected Local or
GitHub resource while full native inventory is held. [Controller and CLI identity cases](unit/local/controller.test.ts)
preserve explicit full listing, current connection checks, exact provider/resource binding and
selected native refusal. The fixtures do not start a physical VM or establish installed-owner acceptance.

Management independence and current policy are covered by [controller HTTP](unit/local/controller.test.ts)
and [Local provider](integration/local-codespace-provider.test.ts): metadata and exact Git authority
complete while native inventory is held, addressed Local reads inspect only the selected VM,
and changed registration/binding refuses. Confirmed lifecycle snapshots survive unavailable
follow-up reads, while device-specific authority/schema failures leave healthy peers visible.
[Enrollment scheduling](unit/local/enrollment-scheduling.test.ts) holds one VM's attempt while a
peer fails and retries, verifies that the held attempt is not duplicated, and closes the manager
without waiting for it. It also retires admission during owner initialization, explicit open and
actual runner-file-lock acquisition, checking both close and release without leaving a late guard
or retained lock. This exercises controlled scheduling and local locks, not a live cloud enrollment.
[Semantic workspaces](unit/web-backend/semantic-workspaces.test.ts) covers real GitHub retained-result
projection and dispatch without live reads, separate confirmed-effect/observation outcomes, and
account/device revocation during both successful and failed projection. The Local provider suite
collects actual controller receipts after a lost create reply and after later lifecycle changes;
retirement cannot replace an earlier snapshot with a newly invented historical state.
[Device control](integration/local-device-control.test.ts)
owns settings CAS and unchanged collection of recognized historical receipts.

[Device observation](unit/local/device-observation.test.ts) checks that a stalled container lookup
leaves a healthy peer visible at the shared deadline. It also checks refusal on an occupied broker
port. [Local relay](integration/local/relay.test.ts) exercises the host CLI and controller journal
after SDK failure and restart, including recovery of the original stop, refused starts, lost confirmation,
superseded requests and creation without a verified VM identity. [Native capture](integration/local/runtime-control.test.ts)
covers per-scan absence filtering, endpoint replacement, late-worker fallback and retained kernel
identity. On macOS it checks surviving worker processes against a changed container, a stale stop
and explicit recovery. These fixtures do not establish physical VM shutdown or installed-owner latency
and cannot authorize socket cleanup.

The [Local provider](integration/local-codespace-provider.test.ts) distinguishes a running VM with
an interrupted stop from a usable environment and directs collection of an earlier stop to a fresh
observation after a newer start. [Local settings](e2e/local-device-settings.spec.ts) checks both
languages with controlled responses, including the original result, unavailable actions and restored
controls after a later confirmed observation.

Exact setup/security association and uncertain-original preservation belong to
[credential receipts](unit/local/git-credential.test.ts), [Git broker](unit/local/git-broker.test.ts)
and [runtime owner](unit/local/runtime-observation.test.ts). [Guard IPC](integration/local/guard.test.ts)
delivers an addressed safe diagnostic during held bootstrap; [repository bootstrap](integration/local/empty-repository.test.ts)
observes real Git's transient marker without changing persistent origin/configuration. That HTTP
fixture does not traverse GuestProxy. [Native source](unit/workspace-service/native-source.test.cjs)
and [Git/PR owner](unit/workspace-service/github-owner.test.cjs) exercise direct Node entry paths
and distinguish absent PR dispatch from a lost reply; packaged builds alone do not cover raw imports.

[Workspace diagnostics](unit/workspace-service/diagnostics.test.cjs) exercises precise cwd
no-start results and original collection through the owner HTTP tools, repository-relative
command/file success, and safe file-containment refusals without outside paths or content.
[State JSON snapshots](unit/workspace-service/state-json.test.cjs) reads complete versions while
a separate process atomically publishes replacements, and refuses symlinks, hardlinks,
directories, FIFOs, missing files and malformed JSON.
[Pending operation UI](unit/web-frontend/codespace-pending-operation.test.tsx) distinguishes
accepted work from unknown outcomes in EN/RU and retains every unfinished original across
collection and inventory refreshes without resubmitting lifecycle work.

| Level                        | Boundary and suite                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit                         | Local policy, durable controller receipts, exact generation/grant authority, runtime observation and custody: [Local](unit/local/). Common Unix owner, semantic references, exact bytes, retained input/output and physical reader settlement: [workspace service](unit/workspace-service/).                                                                                                             |
| Unit                         | Selected-provider routes, scoped credentials, connection services and token-free projections: [backend](unit/web-backend/), [shared](unit/shared/), [MCP](unit/mcp-server/).                                                                                                                                                                                                                             |
| Integration                  | Real SQL and authenticated HTTP reaching a private Unix controller with substituted native runtime: [Local provider](integration/local-codespace-provider.test.ts), [device control](integration/local-device-control.test.ts). Current authority is distinct from connection availability.                                                                                                              |
| Integration                  | Original lifecycle, provider setup/resume and minimal stored identity: [resource lifecycle](integration/codespace-resource-lifecycle.test.ts), [device relay](integration/local-devices-relay.test.ts). Migration fixtures preserve complete inaccessible archives and unresolved custody rather than replaying them.                                                                                    |
| Integration                  | Scoped acquisition/collection/disposal and account retirement: [credential service](integration/scoped-credential-service.test.ts), [account deletion](integration/scoped-credential-account-deletion.test.ts). Revocation alone cannot erase unresolved child credentials or disk custody.                                                                                                              |
| Integration                  | Real transport/backpressure, reconnect and admitted-work preservation: [router](integration/workspace-router.test.ts), [MCP client flow](integration/codespace-mcp-client-flow.test.ts). Controlled remote dependencies do not certify external provider availability.                                                                                                                                   |
| Integration                  | Controlled processes/sockets, SDK/storage responses, network admission and native ownership witnesses: [Local integration](integration/local/). A fixture proves its stated host boundary, not physical VM isolation. Platform-native cases retain their explicit opt-in and skips.                                                                                                                      |
| API / MCP                    | Default-disabled admission, strict purpose schemas and owned resource discovery: [management API](api/codespace-management-api.test.ts), [connection API](api/codespace-connections-api.test.ts), [workspace tools](mcp-tools/codespace-tools.test.ts).                                                                                                                                                  |
| Unit / E2E                   | Independent targets/inventory and provider regions, safe offline/diagnostic/history state, captured preconditions, original collection and fresh-observation guards after historical receipts: [frontend](unit/web-frontend/), [Local settings](e2e/local-device-settings.spec.ts), [management](e2e/codespace-management.spec.ts). Intercepted replies and screenshots do not establish native effects. |
| Packaged guest               | [Guest verifier](../scripts/verify-workspace-service-guest.js): installed Linux daemon/CLI, renderer/extension closure, repository preparation, exact bytes and restart collection in a network-disabled container.                                                                                                                                                                                      |
| Native / provider acceptance | [Acceptance instructions](TESTING-GUIDE.md#native-and-provider-acceptance): approved disposable VM/repository, settled ownership, actual private Git/PR delivery and controlled receiver/guest network probes. Root unit/API/browser/container passes cannot substitute for this evidence.                                                                                                               |

## Maintaining this map

When adding, moving or removing tests, update the relevant responsibility and suite location. Keep
one primary description and cross-link a shared suite rather than repeating its assertions under
multiple domains. Read actual cases before describing a boundary. Do not infer semantic overlap
from names, counts or shared keywords, and do not turn unavailable native/provider acceptance into
a fixture pass.
