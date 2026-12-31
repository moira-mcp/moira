# Architecture and source ownership

Moira runs authored workflow graphs through the same engine from MCP and the web backend.
The browser edits that authored model and derives display models from it. Start with
[getting started](getting-started.md) for local commands and the
[testing guide](../../tests/TESTING-GUIDE.md) for verification.

## Packages and composition

| Owner                                                                       | Responsibility                                                                                                                         |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/workflow-engine`                                                  | Authored graph contracts, migrations, graph validation, authoring operations, execution and process/run projections                    |
| `packages/shared`                                                           | Foundation primitives plus explicitly separate application services, SQL repositories and catalog orchestration                        |
| `packages/mcp-server`                                                       | MCP transport, authenticated request context, typed tool registration and portable help delivery                                       |
| `packages/web-backend`                                                      | HTTP admission, route presentation and application composition over the shared services and engine                                     |
| `packages/web-frontend`                                                     | Editor/run-page views, browser state and API view models                                                                               |
| `packages/workflow-cli`                                                     | The maintained `moira-workflow` command, using engine authoring, migration and validation                                              |
| `packages/docs`                                                             | Website presentation of portable content and typed tool contracts                                                                      |
| `packages/workspace-service`, `packages/local`, `packages/extension-runner` | Workspace execution, computer-owned lifecycle operations and trusted extension execution; see [workspaces](../reference/workspaces.md) |

The package dependency graph is mutually dependent at application composition points. It is not a
layered package DAG. The narrower foundation module graph must remain closed: importing a logger,
error, configuration getter, canonical serializer, metadata revision, crypto or HTTP framing
primitive must not pull application services, database composition or the engine back into it.

Engine runtime imports name the actual narrow shared owner, such as
`@mcp-moira/shared/logging/logger`, `/errors`, `/canonical-json`, `/metadata-revision`,
`/settings-encryption` or `/http/owner-stream-frame`. A root shared import used only as a type is
erased; it is not evidence of a runtime dependency. Do not route a primitive through an application
barrel to make it reachable.

SQL repositories and `@mcp-moira/shared/services` are application modules, even when imported by a
narrow subpath. Installed callers share application services by root database connection.
Catalog loading uses the engine's pure migration entry; gate decisions use its pure human-gate
entry; live graph validation uses its validation entry. Composition supplies required semantic
operations where the dependency boundary requires injection. It does not substitute an optional
validator, copy an algorithm or defer a synchronous SQL operation into an asynchronous callback.
Keep writes, revision guards, change events and notification enqueueing in their owning synchronous
transactions.

For a runtime SQLite mutation, await admission to the writer before changing data.
Use `executeDrizzleWrite(db, query)` for an individual Drizzle statement (including
`RETURNING`), `withDrizzleWrite(db, callback)` for an existing synchronous unit of work,
or `withSqliteWrite(callback, sqlite)` for a native connection. Pass the connection that
will execute the mutation. SQLite serializes writers across processes. The application
waits asynchronously for `BEGIN IMMEDIATE` with a bounded deadline. Only acquisition can
be retried. Perform database checks that guard the mutation inside the admitted callback,
and keep network requests, file transfers and user-facing notifications outside it.

The package export maps are the import contract. Implementation entry points include
[service factories](../../packages/shared/src/services/index.ts),
[catalog loading](../../packages/shared/src/services/workflow-catalog-loader.ts),
[definition upgrades](../../packages/shared/src/services/workflow-definition-upgrade.ts) and
[workflow mutation](../../packages/shared/src/services/workflow-mutation-service.ts).

## One authored model

`WorkflowGraph`, `GraphNode` and `ProgressContentTemplate` belong to the engine. Frontend and backend
type facades reuse them with type-only exports. An authored graph may not yet have an ID; a loaded
workflow's server identity is a separate required fact. API wrappers and rendered editor/run models
remain transport or UI types; they do not redefine the authored node union.

Preserve the complete authored object through load, edit, undo and save, including fields the current
panel does not display. Keep absence distinct from an explicit empty value. In particular, progress
content is an object with summary/details/outcome/next, materialize entries use `files[].path`, and
schema integers remain integers. Extensions contribute schemas through the live node-type catalog;
the browser does not load extension frontend code.

Use [`@mcp-moira/workflow-engine/authoring`](../../packages/workflow-engine/src/authoring/index.ts)
for graph edits and `/process` for pure process derivation. These browser-safe entry points use
engine types and pure dependencies. Importing the engine root as a browser runtime dependency can
bring Node, persistence or rendering code into the bundle. Full graph validation stays on the
server/CLI; a pure authoring operation is not a validation or authorization boundary.

Definition shape uses `metadata.schemaVersion`, separately from the content version in
`metadata.version`. Entry points share the engine's pure, idempotent migration; stored definitions,
catalog baselines and recorded conflicts are upgraded through their existing startup owner.
See [schema migration](../../packages/mcp-server/src/help/content/reference/validation.md#schema-version-and-migration)
and the CLI `migrate` command rather than maintaining another shape converter.

## Execution pipeline

Use [`createWorkflowRuntime`](../../packages/workflow-engine/src/core/workflow-runtime.ts) to
execute stored graphs with instance-owned dependencies. Provide a migrated Drizzle connection,
the server base URL and the application path prefix. Supply the extension registry and its runner
together for custom nodes. The factory uses that registry for validation and execution.
Communication channels, trusted Telegram delivery, file ownership and cloud delivery must be
provided by the caller when needed. Missing adapters do not select the installed server's clients.
An unavailable optional picture permits text delivery. A lost reply after submission requires
collecting the original operation before considering any further action.

For direct tool tests, `createWorkflowRuntime(options, "memory")` keeps the workflow repository
in memory. It uses the supplied registry and settings encryption. Application services and the
MCP audit log still use the caller's migrated database. A test user must exist there before
an audited call. Use the default database runtime for embedded servers and durable operations.

Use the returned executor and its companion operations for diagnosis, recovery and materialization.
The caller authorizes each request and supplies the current owned execution. Reuse the returned
`statistics` service across requests. It shares the repository cache and resolves run links in
historical samples with the same address as `progressImages`. The factory starts no timers.
The host owns shutdown and process-wide telemetry.

[`GraphExecutionEngine`](../../packages/workflow-engine/src/core/graph-execution-engine.ts) runs one
cycle from a node until pause or completion. It selects a built-in handler or a live extension
handler, passes input once, merges declared results and follows the returned connection. It emits
chronological per-cycle visits, including the actual exit key. It does not persist the complete run.

[`UniversalGraphExecutor`](../../packages/workflow-engine/src/core/universal-graph-executor.ts)
loads the saved graph and run, coordinates durable attempt ownership, invokes that cycle, folds
visits and commits the resulting execution with its response receipt and next presentation.
Operational handler failures are recorded and pause for repair/retry; programmer errors propagate
to the outer boundary. A node's explicit error output applies where its handler implements it,
not as a universal exception-catching connection.

The [execution contract](../reference/execution.md) owns replay, unknown outcomes, continuation,
waiting, stop and projections. The [HTTP reference](../reference/http-api.md) owns wire fields and
route admission. MCP tool schemas and descriptions belong to the typed tool contract, rather than a
second handwritten action catalog. Portable [node](../../packages/mcp-server/src/help/content/concepts/nodes.md)
and [template](../../packages/mcp-server/src/help/content/concepts/templates.md) references own
author-facing syntax.

## Context, templates and validation

The workflow's `variableRegistry` declares global values with JSON Schema descriptors. Descriptors
require a type and meaningful description; defaults seed the run. An agent node declares global
writes in `inputSchema.globalInputs` and local outputs in `inputSchema.properties`. The engine
inlines global descriptors for response validation, but routes the accepted answer by the original
scope declaration. A local output is read as `node-id.field`; matching a global's name alone does
not promote a local field into that global. Undeclared answer keys are refused. Other automatic
handlers keep their results under their node IDs; expression assignments write declared globals.

Template resolution distinguishes declared globals, known node scopes, system values and explicit
Note/Playbook references. Runtime data is not trusted as an authored template fragment. Registry
defaults designated as template fragments can expand; data values must not inject template syntax.
`directive` and `completionCondition` are rendered, while `inputSchema` is a schema, not templated
prose. Missing values produce the engine's visible undefined placeholder, not evidence that work
can be skipped. Do not replace the shared resolver with a direct `context.variables[name]` lookup.

Expressions and structured conditions have dedicated parsers; they do not execute arbitrary
JavaScript. Expression writes are checked against the registry and published only on success.
Ordered cases select the first matching authored output; reserved control outputs are not cases.
Use the existing validation and authoring owners when adding a field or node behavior:

- [GraphValidator](../../packages/workflow-engine/src/validation/graph-validator.ts) combines graph
  structure, schemas, references, node semantics and process diagnostics into located issues.
- [SchemaValidator](../../packages/workflow-engine/src/utils/schema-validator.ts) validates responses
  and declared variables. Each schema resolves its own names and local references, including
  during simulation and recovery. A previous request cannot supply a missing definition.
  Shape validation does not prove the truth of an agent's evidence.
- [VariableResolver](../../packages/workflow-engine/src/templates/variable-resolver.ts) and the
  [template processor](../../packages/workflow-engine/src/templates/graph-template-core.ts) define
  scope, serialization and fragment trust.

## Persistence and revisions

Production state is SQLite through the shared connection and repositories.
`DatabaseRepository` is the engine-facing adapter; `InMemoryRepository` is an isolated execution/test
implementation. Production workflow and execution state does not live in a graph-storage directory.
Repository reads still require the appropriate user/resource authorization at their caller or
domain service; possession of a storage adapter is not authority.

For an independent store, pass a migrated root Drizzle database, a base URL and a validator to
[`createApplicationServices`](../../packages/shared/src/services/index.ts). Pass those services and
the same extension registry to `new DatabaseRepository(services, registry)`. Use explicit `null` for
both registry inputs to disable installed extensions. Omitting the validator's registry selects
the installation's active registry at validation time, including after late activation.

An independent store needs an `encryption` provider to read or write stored encrypted values.
Without one the browser receives a mask. Internal readers can still obtain unencrypted defaults
from declarations when there is no stored value. Use
[`createSettingsEncryption`](../../packages/shared/src/utils/settings-encryption.ts) with the
instance's own key source. The caller owns the connection. If it starts periodic grant cleanup
with `services.tokens.startCleanup()`, use `await services.tokens.stopCleanup()` to drain a pending
cleanup. Finish other outstanding operations before closing the database.

There are distinct revisions: a workflow's authored `metadata.version` is its semantic version;
saved definitions have optimistic write revisions and separately numbered immutable content
snapshots. Executions have step-generation revisions and separately guarded metadata. Workflows,
Notes, Playbooks and global settings use append-only content revisions. Do not interchange these tokens. The
[shared revision repository](../../packages/shared/src/database/repositories/revision-repository.ts)
stores an opaque entity kind/ID, revision content and retention chosen by its entity owner. History
lists transfer bounded previews, comparison distinguishes a missing revision from equal content,
and restoring appends a revision. Null content is distinct from an absent or pruned revision.

Workflow history stores complete, independently gzip-compressed JSON payloads. Object keys use
locale-independent ordinal ordering; array order remains significant. Equal canonical content
shares one payload within the same workflow, while every save retains its own revision number,
author and timestamp. Reads and comparisons return formatted JSON. Lists read a bounded stored
preview without decompressing every payload. Deleting or pruning a revision removes its payload
only after the last reference is gone; Notes, Playbooks and settings retain their text storage.
The schema initializer atomically converts existing workflow history to this representation,
preserving revision metadata. Conversion is idempotent; malformed content fails rather than
discarding the original history.

Workflow snapshots and graph writes share the owning synchronous transaction. Ordinary guarded
mutations also keep the optimistic check and gate recomputation in that transaction. Catalog
reconciliation and stored definition upgrades use the same history writer. A definition without history gains its actual
preceding baseline at its next content write. Historical content requires editing authority;
publication of the current definition does not publish its private past. Rollback validates the
selected content and appends a guarded save while preserving current identity and sharing.
Soft deletion retains history; permanent workflow/account deletion removes owned history.
See [HTTP history operations](../reference/http-api.md#workflow-content-history) and the
[author guide](../../packages/mcp-server/src/help/content/guides/editing-workflows.md#definition-versions-and-saved-history).

List selection, predicates, count and pagination belong in the shared query/repository layer;
enrich the selected page rather than filtering it afterwards. Overview reads use a consistent
snapshot and dependency-aware projections; a narrowed read is never a complete execution that may
be saved back. See [execution reads](../reference/execution.md#overview-and-live-reads).

Authored `connections` route the engine. Progress blocks own authored nodes through `progressNodeId`;
their displayed transitions are derived from those real edges and labels. Block order, a rendered
`connections.default` or a list binding is presentation, not an alternative executable route.
Keep task identity, progress presentation and arbitrary run notes separate.

Bundled definitions are installed through catalog/reconciliation services. Managed identity,
previous/current/incoming content and explicit conflict decisions determine whether an update is
safe. A definition edit also has to respect
[running-execution compatibility](../reference/execution.md#running-execution-compatibility).
Use the [bundled catalog reference](../reference/bundled-catalog.md) for installation/reconciliation
actions and [workflow CLI](../reference/workflow-cli.md) for local authored files.

## Embedding the MCP server

Use [the application entry point](../../packages/mcp-server/src/application.ts). Importing
the package root starts the HTTP server. Create one container per application. Given a
migrated Drizzle connection, an authenticated caller and an SDK transport, use:

```ts
import { createMoiraContainer } from "@mcp-moira/mcp-server/application";

const container = createMoiraContainer()
  .register("db", db)
  .register("baseUrl", baseUrl)
  .register("appPrefix", appPrefix)
  .register("adapters", { staticDomain });
const app = container.resolve("mcp");
const server = await app.createServer({ userId, agent, model });
await server.connect(transport);
```

Services are built on first use and shared within that container. Register replacements
before the first `resolve` or `run`. A registered value, including a function, belongs to
the caller. Use `registerFactory` to build a service per instance and register cleanup
with the factory's second argument. `fork()` copies the factories, so provide any
borrowed inputs again. Keep construction in registrations and pass the selected
dependencies to consumers. See the [test example](../../tests/TESTING-GUIDE.md#replace-one-service).

Supply a nonempty `staticDomain` for the application's artifact links and help. A getter
must keep returning a domain when those tools run. Upload resolves it before creating the artifact.

Create a server for each authenticated session. The host supplies identity and client context.
Initialization reads the current prompt. Tool calls use the shared registry and check permissions
against the instance's data. Pass the tool context through each binding when adding a handler.
For direct calls, resolve `tools` from the same container and pass it as the last argument.
Handlers have no implicit installation. The server binds the registry to its own context.
The request scope covers dispatch and failure handling. For exceptions reaching the registration wrapper
or the reconciliation failure handler, both paths use the instance's `toolLogger`. The [failure handler](../../packages/mcp-server/src/core/tool-failure.ts)
keeps the original exception for diagnosis, omits contextual arguments and resource IDs
from that log entry, and sanitizes the client response. Keep access to server logs restricted.
If the advisory reconciliation read fails after a tool call, the server logs the failure
and returns the original tool result without retrying the action.

For controller or workspace file delivery, provide both the runtime's `fileOwner` and the
application's `workspace` adapter so the caller can recover an interrupted operation.
Cloud delivery uses the runtime's `delivery` adapter. Setting a bot token can register a webhook
only with explicit permission. Set `adapters.registerWebhook` to `true` to use the runtime's
Telegram client or supply a callback to handle registration. Omitting this option keeps
registration disabled even if a messaging client is available.

The [web server](../../packages/web-backend/src/server.ts) mounts the account
registration handler. Its [successful-registration callback](../../packages/web-backend/src/auth.ts)
uses the web container. The `registrationNotifications` service selects the
deployment policy, recipients, settings and communication channels from that instance.
Embedded callers must register `features` before resolving this service. Using
`container.run` lets shutdown wait for pending delivery while the sign-up response
can return immediately. See [registration semantics](../reference/authentication.md#sessions-and-client-authentication).

To keep service logs off a protocol stream, construct the runtime and application inside
[`withoutServiceLogs`](../../packages/shared/src/logging/context.ts). The policy follows
deferred SDK calls. Process metrics remain shared. Stop accepting sessions and close
transports. Await direct calls on resolved objects before releasing their dependencies.
For direct work that can overlap shutdown use `container.run(({ note }) => note.list(userId))`.
Await `container.close()` to drain the embedded MCP and tracked operations and run cleanup.
Stop any host jobs before releasing borrowed storage.

If you already own a workflow runtime, `createMcpApplication(runtime, adapters)` borrows
it. Its `close()` drains that MCP client. The runtime owner remains responsible for
token cleanup and the database, including when several clients share a runtime.

Installed servers activate extensions before constructing the executor. The
[web answer handler](../../packages/web-backend/src/routes/execution-answer.ts) checks access,
revision and locks using the selected runtime. The engine records who answered, retires the
previous presentation and provides the next attempt through `execution current_step`.

## Transport and presentation boundaries

MCP and HTTP are separate process entry points sharing domain services and persisted state. MCP
request context carries authenticated user and detected agent/model for effective text resolution;
tool registration applies the common input preprocessing instead of each handler parsing its own
stringified objects. Typed tool schemas use native Zod 4. The central `getToolJsonSchema` exporter
publishes the original input schema for discovery, catalog revisions and generated references;
registration applies preprocessing separately. It preserves each object's unknown-field policy,
refinements and parse-time defaults, including grouped action branches. JSON Schema expresses the
structural input contract; runtime refinements still enforce constraints that JSON Schema cannot
represent. The file default prompt, portable help and typed tool projection each have one
source owner; [documentation development](documentation.md) explains their delivery paths.

Each grouped MCP action owns a single object with all of its parameters. Declare constraints
between fields with `constrained` in the public tool contract. The same rule drives server
admission and the published JSON Schema. Its description supplies a safe correction hint
without echoing request values. Claude Code receives a flat discovery schema with those hints
because some versions skip tools with root unions. The server enforces the same strict
action contract for every client.

Workspace source bytes and long-running owner operations use their dedicated authenticated
transport, not ordinary JSON/body logging. Shared framing/body primitives own their wire mechanics;
Local bootstrap remains Local-owned and the guest builder assembles the common distribution.
Executable asset names and installed/sealed identities are runtime contracts.

Resource authorization, admission and credential handling are detailed in
[authentication](../reference/authentication.md) and [security](security.md). Errors cross the
transport boundary with sanitized context; operational diagnostics and audit/metrics belong to
[observability](observability.md), rather than copied logger APIs here.
