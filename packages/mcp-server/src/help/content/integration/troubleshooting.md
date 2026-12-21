---
title: Troubleshooting
description: Common issues and solutions for AI agents working with MCP Moira
sidebar:
  order: 4
---

This guide helps recover from common issues when working with MCP Moira workflows.

## Context Recovery After Session Archive

If the conversation no longer shows your last step, Moira still holds the run. Resume it on
the original server. A shorter chat history alone does not require a new run or a fresh download.

1. Use the saved Process ID, for example from `process-id.txt` if the workflow supplied it.
   If it is missing, find the run with `execution({ action: "executions" })`. Match the task and
   any parent link in the results. If you only need to confirm a known run's task identity or
   parent, use `execution({ action: "execution_context", executionId, metadataOnly: true })`.
2. Resolve outstanding operations first. If the instruction or attempt is missing or uncertain,
   read `execution({ action: "current_step", executionId })` without advancing.
   [Update guidance if requested](/docs/integration/agent-guide/#workflow-version-changes).
3. Check the current assignment and materials. If the user already answered a question,
   apply the answer only to the decision it covers. For an outstanding decision,
   [use the existing wait](/docs/integration/agent-guide/#waiting-for-the-user).
   Continue from the current instruction when authorized.

## Navigation Tools Reference

### session - executions

Returns one page of your workflow runs. By default, the page shows active runs.
Each run includes `tags`, an empty array if you haven't assigned any.

For a new run, you can include `tags: ["Atlas", "QA"]` and `note: "auth"` in `prepare`.
Then call `execution({ action: "execute", startAttemptId })` with just the Start attempt ID
from the response.
Supply up to 10 single-line tags without control or formatting characters. Moira trims
each tag to check its length (1–50 UTF-16 code units) and ignores duplicates.

**Call:** `execution({ action: "executions" })`

**Filters:**

- `status: ["running"]` includes active runs with or without a lock. Adding `locked` to
  this filter gives the same results.
- `status: ["locked"]` selects only active runs with a lock in effect. An unknown start
  outcome alone does not count as a lock.
- `status: ["locked", "completed"]` adds completed runs and excludes active runs without a
  lock. The `completed` filter can include stopped runs. Look for `displayStatus: "stopped"`.
- The legacy filters `waiting` and `failed` select `running` and `completed` respectively.
- `workflowId` limits results to one workflow.
- `search` looks in execution IDs, workflow IDs and notes.
- `tags` requires every selected tag to match exactly, including case. A run can have
  additional tags. Omit `tags` or pass `[]` to remove this filter.

Moira applies all filters before counting matches and selecting a page with `limit` and
`offset`. The `total` field counts matches across all pages. If two runs match and you
request `offset: 2`, you get `executions: []` and `total: 2`. A missing run on one page
does not prove that it expired.

**Example with filters:**

```js
execution({
  action: "executions",
  status: ["running"],
  tags: ["Atlas", "QA"],
  search: "auth",
});
```

### session - current_step

Retrieves the current instruction without advancing the workflow. At a `lock` node with a
separate active request, `current_step` can tell you to wait even after an earlier approval.

**Call:** `execution({ action: "current_step", executionId: "..." })`

**Parameters:**

- `executionId` (required): Execution ID to check

**Returns:**

The response is text. Use the `Process ID` and `Step attempt ID` shown for the presented step.
Instructions, success criteria and an input schema appear when applicable. A separate lock
can replace the task instructions with a request to wait.

### session - execution_context

Returns full context by default. Use it for `awaitingUser` and when investigating a stalled run,
errors or an interrupted operation.

**Call:** `execution({ action: "execution_context", executionId: "..." })`

**Parameters:**

- `executionId` (required): Execution ID to inspect
- `metadataOnly: true` (optional) returns a short response with the run IDs, `taskIdentity`,
  `tags`, `displayStatus`, stop details and revisions for renaming, editing tags,
  changing the parent or stopping.
  It omits `awaitingUser`, variables, node states and errors. A `waiting-user` status alone
  cannot tell you which decision is pending. For reminder changes, read `revision` and
  `remindersRevision` from `reminders`.

**Full response**

- `executionId`: Execution UUID
- `workflowId`: Workflow being executed
- `status`: `running` (including waits for input), `locked` or `completed`. Older runs
  without an active lock may still report `waiting` or `failed`.
- `activeLock`: Current approval request, if any
- `currentNodeId`: Current node ID
- `waitingForInputNodeId`: Node waiting for input (if any)
- `parentExecutionId`: Linked parent, if any
- `awaitingUser`: Open agent question or `null`. A workflow step may independently require user input.
- `taskTitle`: Canonical task name, independent of the arbitrary note
- `taskIdentity`: Persisted `{ title, changedAt, changeId }` or `null`
- `revision`, `metadataRevisions.taskIdentity`: Step and independent task-name revision
- `tags`, `metadataRevisions.tags`: Saved tags and their independent revision, also
  available with `metadataOnly: true`
- `note`: Arbitrary execution note
- `context.variables`: Context variables
- `context.nodeStates`: Node execution states
- `createdAt`, `updatedAt`, `completedAt`: Timestamps
- `error`: Error message, if present

## Common Issues

### "Process not found or expired"

**Cause:** The supplied identity is unavailable to this caller. This alone does not establish expiry, deletion or the outcome of an earlier operation.

**Solution:**

1. Use `execution({ action: "executions" })` to find active executions
2. Use the correct executionId from the list
3. Process IDs are UUIDs like `abc123-def456-...`

### "Execution is not waiting for input"

**Cause:** The run has finished or the current node is not accepting an answer.

**Solution:**

1. Check execution status with `execution({ action: "execution_context", executionId: "..." })`
2. Inspect the actual waiting node and current presentation; a persisted `running` execution can be waiting for input. Do not infer readiness from a display status alone.
3. A terminal execution cannot be advanced. Start another only for a deliberate new task, never to collect or retry an uncertain original effect.

### `Invalid tool action parameters`

An HTTP 400 response with code `-32602` rejects the arguments before the action runs.
Check the action's fields in the current catalog and follow the hint in the error, if present.
For a jump, copy the current `processId` and `attemptId`, set `teleportTo` to the offered target
and leave out `input` entirely. Answer the new prompt with the attempt ID it returns.

If you expected a jump but received a validation prompt for the original step, read
`execution({ action: "current_step", executionId: processId })` before proceeding.
Check that your client sends the target field and refresh its tool catalog if necessary.
An omitted target can be a valid ordinary step. If you lost the reply, follow the
replay instructions below instead of changing the arguments.

### Step validation errors

**Cause:** Input doesn't match inputSchema

**Solution:**

1. Check `inputSchema` from current step
2. Verify field names match exactly (case sensitive)
3. Verify data types match (string vs number)
4. Include all required fields

### `GUIDANCE_UPDATE_REQUIRED`

The workflow version changed. Even a compatible step must wait. The run owner needs access to
the current definition to [refresh the guides](/docs/integration/agent-guide/#workflow-version-changes)
and call `execution({ action: "acknowledge-guidance", executionId, guidanceVersion })` separately
with the current version from the notice. If the action is missing,
[refresh the MCP catalog](/docs/integration/mcp-clients/#static-catalog-refresh).

Resolve an outstanding operation first. Reading the notice or submitting a step cannot clear
it. After acknowledgement, read `current_step` again. A `diagnose` result of `continuable: true`
means no repair is needed. It does not confirm a guidance update. Use `recover` only for a
diagnosed blocker after any required acknowledgement.

If `recover` was interrupted or reported a version change, inspect `execution_context` and
`current_step` before trying again. The new position may already be saved. If the presentation
is missing, `current_step` can show an existing lock or an embedded child's pending instruction.
Reading the step does not request approval, start a child or submit an answer.

### `Execution is locked`

Approval applies only to the request it resolved. A separate active lock blocks a new `step`
even if the user placed it on the same node after approval. `recover` returns `RECOVERY_REFUSED`
even for a different target. The refusal preserves the position and attempt and sends no new PIN.
The user can approve with the signed button for this request in the configured Telegram chat.
If the button is missing, unsigned or unresponsive, check whether approval is still pending.
Use `execution({ action: "unlock", executionId, pin })` only with the PIN the user supplied for
that active request. Then read `current_step` again. If requests overlap, `lock_status` and
`unlock` prioritize the separate hold. Resolving it can leave the gate's own question open.

If you lost the reply to a completed `step`, repeating the exact request can still retrieve its
stored result while the run is locked. This leaves the lock in place and grants no permission
to continue. Changing `input` or `teleportTo` for that attempt returns `ATTEMPT_CONFLICT`.

### `The approval request has changed`

`diagnose` reports `approval_changed` even if only the input data changed. This alone does
not permit moving to another step. The rendered question differs from the one sent to the
user. For example, a
deployment target changed from staging to production. Moira blocks the step and refuses
recovery on that changed request without replacing the attempt. Do not reuse the earlier PIN
or approval. If the original task still applies, have the workflow owner restore the original
question and values. For a different action, ask the owner for a separate approval step.

### `ATTEMPT_PROCESSING`

**Cause:** Another caller still has a live claim on this exact step mutation.

**Solution:** Repeat the complete original request unchanged. Keep `processId`, `attemptId`,
`input` and `teleportTo` as sent, leaving omitted fields absent. If any part is unknown,
inspect the execution without resubmitting.

### `ATTEMPT_STALE`

**Cause:** Moira rejected the request before running the handler. Someone may have answered
on the run page or edited the workflow while Moira was accepting the step. An edit can
invalidate the request even if the published version stays the same.

**Solution:** Automatically call `execution({ action: "current_step", executionId })`. If required,
refresh and acknowledge the guidance, then read `current_step` again. On `CURRENT_PRESENTATION_STALE`,
call `diagnose` without resubmitting. Otherwise check the current task, input schema and user intent.
Use only the Step attempt ID from the latest successful presentation. A compatible step can keep
the same ID. If a user has advanced the run, follow the new instruction. Never carry an old answer
into a different step or overwrite a newer answer.

### `ATTEMPT_CONFLICT`

**Cause:** The input or teleport target differs from the original request for this attempt.
Moira rejected the submission before running the handler.

**Solution:** Discard the rejected request and automatically call
`execution({ action: "current_step", executionId })`. For a new attempt, follow the returned
directive and input schema. For the same attempt, retry only as directed and only with the
complete original request.

### `ATTEMPT_INVALID_OR_EXPIRED` for a step

**Cause:** The step attempt is unavailable and was rejected before handler work. This recovery
applies only when the error explicitly directs the caller to `current_step`; an unavailable start
attempt has no current step to recover.

**Solution:** Automatically call `execution({ action: "current_step", executionId: "..." })`, discard
the unavailable attempt, and continue from the returned directive and input schema.

### `ATTEMPT_OUTCOME_UNKNOWN`

**Cause:** Moira could not prove whether a claimed mutation and its possible external effect
completed.

**Solution:** Read `execution({ action: "current_step", executionId: "..." })`. For an unknown step,
if this read offers a retry and you retain the complete request, submit that exact `step`
request at most once with the original IDs, input and teleport target. Keep omitted fields
absent. Do not guess the answer or repeat the directive's work.

Moira allows only a proven safe transition and returns the actual next directive on the same
execution. Completed attempts return their stored result. If the exact request is refused because
safety could not be established, stop retrying it: the execution and attempt remain preserved.
Inspect the execution and relevant external system before deciding what to do next; `recover`
does not bypass an unknown attempt.

This does not permit retrying a start with an unknown outcome. Inspect its reserved Process ID and
external effects without repeating `execute` or preparing a replacement start.

### `CURRENT_PRESENTATION_STALE`

**Cause:** The saved attempt belongs to a different node or no longer matches the paused step.
For example, the directive or a global input declaration changed. A version change alone does
not invalidate the attempt. Acknowledging guidance cannot make an incompatible attempt usable.

**Solution:** Do not retry the old attempt. If `current_step` also reports `GUIDANCE_UPDATE_REQUIRED`,
refresh and acknowledge the guidance first. Call `execution({ action: "diagnose", executionId })`
to see what changed and whether the paused node still exists. Use `recover` only for an active
run with a blocking cause (`blocks: true`). Finished and cancelled runs stay closed.

Choose a node the run can wait on (`agent-directive`, `teleport`, `materialize`, `lock` or
`subgraph`). Check the effects before choosing a target.

- For an unchanged `lock` request, `recover` shows the question and status without resending
  the PIN or advancing the run. While it is active, use `step` with `input: { pin }` and the user's
  PIN, or wait for approval. You cannot use `teleportTo` to bypass the lock. If the request is
  already approved and no other lock is active, continue with `input: {}`. A new lock needs
  the values used in its reason and can send an approval code.
- A `subgraph` can start a child. If an embedded child is already waiting, Moira checks its
  instruction against the child's saved variables. If a substitution is missing there,
  check the child's instructions and data source. Changing parent values cannot fill that gap.
  Only an embedded `agent-directive` or `teleport` can be shown again. A child paused on an
  automatic operation, `materialize` or `lock` cannot be recovered this way. The refusal preserves
  the position and attempt. If an operation lost its reply, establish its outcome before continuing.

If the paused node is still the right place to resume, use `currentNodeId` from `diagnose` as
`nodeId` in `execution({ action: "recover", executionId, nodeId })`. Keep the same run without
resubmitting earlier answers. Check which values the target needs before calling `recover`.

- `unresolved_references` lists missing substitutions in the text the step would show. This
  warning alone does not block an ordinary step. Both `diagnose` and `recover` ignore references
  used only in hidden branches, including those inside template fragments. For example, leave
  `repair.reason` unset on a first review if only the retry instruction uses it.
- Your notes and playbooks can supply templates too. Text from another owner's playbook stays literal.
- `missing_expression_variables` blocks continuation. An expression on the node being checked
  needs saved values that the answer cannot supply, even if the instruction never displays them.
  If a child's expression needs a saved value that its answer cannot provide, recovery to
  that child refuses before replacing the attempt. The missing value alone does not authorize
  moving the parent.

Use `variableValues` only for missing data in the run you are repairing. Leave out internal
lock and subprocess state. For `repair.reason` in that run,
supply the complete `repair` object with its other fields preserved. Moira replaces each supplied
variable as a whole. If a substitution or required expression variable is still missing,
Moira names it and refuses recovery without changing the run.

On success, follow the returned instruction and use its fresh Step attempt ID for the next
`step`. For `materialize`, perform the returned delivery to refresh local files.

### A tag update conflicts or the reply is lost

Read `execution({ action: "execution_context", executionId, metadataOnly: true })` again.
Use the result as `current`. If the intended change is already saved, stop here.
Otherwise, apply it to the latest tags. For example, if another client added `Mobile`
while you were replacing `QA` with `Review`, keep `Mobile` and use both fresh revisions.

```js
execution({
  action: "update-tags",
  executionId,
  tags: ["Atlas", "Review", "Mobile"],
  expectedRevision: current.revision,
  expectedTagsRevision: current.metadataRevisions.tags,
});
```

Only the owner can use `update-tags`, including on completed and stopped runs.
It replaces the entire set. Use `tags: []` to clear it. The Step attempt ID stays valid.
If `update-tags` is missing, [refresh the MCP catalog](/docs/integration/mcp-clients/#static-catalog-refresh).

### A task-name write is stale

Read `execution_context` again. Use `metadataOnly: true` if the saved name and revisions suffice.
Reconcile the actual task before retrying `update-task-title` with its current step and identity
revisions. A same-clock rename back to the original text still
invalidates the older identity revision. Do not bypass the guards or use a note as a title; see
[execution task naming](/docs/concepts/workflows/#execution-task-name).

### `STEP_BLOCKED` or `RECOVERY REQUIRED` for a missing expression variable

**Cause:** The current agent-directive node has an expression that needs saved execution state.
The named variable is absent, and Moira can establish that no answer field accepted by the input
schema and declared as a node output can provide it. An open input schema does not make undeclared
answer fields usable. A declared field is also unavailable when the input schema structurally
forbids it, such as with `maxProperties: 0`, a false property schema, or an `allOf` prohibition.
When the schema does not prove a prohibition, correct an invalid answer through the normal retry.
This can happen when the workflow definition changes while an execution is in progress. A recorded
error by itself is historical; the current missing value is what blocks continuation.

**Solution:** Call `execution({ action: "diagnose", executionId: "..." })` and check for the blocking
`missing_expression_variables` cause. Call `execution({ action: "recover", executionId: "...",
nodeId: "<current node>", variableValues: { ... } })` with the named values. Values for declared
variables must satisfy their registry schemas; `execution({ action: "variables", executionId: "..." })`
shows those declarations. If recovery refuses a missing or invalid value, correct `variableValues`
and retry; a refusal does not change the execution. On success, use the new Step attempt ID to send
the ordinary answer to the same node. Do not retry an unchanged answer while the saved state is
missing. If the submitted answer fails an earlier expression for its own reason, correct that
answer first; `diagnose` may still name a later missing saved value that needs recovery. A node's
authored error route remains in force.

### The same question appears twice

Compare the decisions and any answer already given. Identical wording can refer to independent
decisions. If a wait is unclear, check the relevant step and `execution_context.awaitingUser`
on that run. A step can already be waiting for the user even when that field is `null`.

If two runs asked for the same choice, keep both steps open until you have one applicable answer.
Clear only the questions it resolves. For a new decision, follow the
[rules for asking once](/docs/integration/agent-guide/#waiting-for-the-user).

### Seeing `[[UNDEFINED_VARIABLE]]` in a directive at runtime

**Cause:** The marker can be literal text in an example or returned data. Check
`unresolved_references` in `diagnose` for actual missing substitutions. Check each reported path.

1. The variable is not declared in `variableRegistry`.
2. The variable is declared but has no `default` and was not yet written by an upstream node before the directive used it.
3. A node-local output is absent or referenced by a bare name instead of `node-id.field`. Optional null values also render the placeholder when substituted directly.

The engine warning gives the marker count and `executionId`. Literal markers count too.

**Solution:**

1. Use a declared global or the actual node-local path; seed a meaningful default only when the contract has one.
2. Ensure the producing node runs before use; guard optional text instead of manufacturing evidence.
3. Returned step data is literal and is not re-scanned as templates. Braces inside returned source code or examples are valid data; authored dynamic behavior belongs in template-enabled static fields.

### Editing files while a command runs

A running command or development server does not itself block `codespace_edit` (`create`), `codespace_edit` (`replace`),
`codespace_edit` (`patch`) or `codespace_upload`. Supply expected complete text or a returned file reference for
replacement. If another writer changes the file, reread and reconcile before a new explicit edit.
Do not calculate a digest of a selected byte range as a whole-file precondition. Commit and
recovery use the guest's confined atomic transactions; recovery never overwrites a later edit.

### Large files and rejected file operations

For `COMMAND_CWD_OUTSIDE_WORKSPACE`, use `cwd: "."` for the selected repository root or an
existing directory inside it, such as `moira-ws/task`. `COMMAND_CWD_NOT_FOUND` requires creating
that directory from `cwd: "."` first; `COMMAND_CWD_NOT_DIRECTORY` requires selecting a directory
instead of a file. For `COMMAND_CWD_UNAVAILABLE`, check its access permissions. These responses
confirm that the command did not start; its returned operation remains collectable.

`FILE_REJECTED` with `reason: "unsafe_access"` requires a repository-relative file path without
an absolute prefix or `..`. File tools refuse symlinks and unsupported file types. A directory
created elsewhere in the VM is outside this boundary. Use commands from `cwd: "."` to create
`moira-ws/task`, then address its files as `moira-ws/task/file.md`. For `precondition` or
`concurrent_change`, reread the file and reconcile the intended edit. If a mutation returned an
operation reference, inspect that original before choosing another action.

Use `codespace_read` (`stat`) for metadata and `codespace_read` (`read`) with line windows or its returned cursor for text.
Continuation preserves complete UTF-8 characters; Cyrillic or emoji split across an internal
byte boundary is not a binary file. Use `codespace_download` for complete binary bytes. Name and MIME
are derived when omitted; no preliminary stat is required. Empty downloads are supported.
`codespace_read` (`preview`) returns complete valid PNG/JPEG content, not SVG or an image prefix. Its structural
validation is not proof that a browser ran or that the screenshot is visually correct.
Optional `max_bytes` is the caller's selected bound, not a shared transfer quota.

Commands and files remain subject to storage, current owner authority, repository/path safety and
expected-content checks. Native descriptors stream to the owner without base64. The direct
`~/.local/bin/moira-workspace` CLI uses the same Unix owner without requiring a cloud connection;
fixed bootstrap updates the service in place without replacing the VM or its disks.

For a native attachment, `communication` (`deliver`) fetches the host’s file on the server.
If you supplied an `owner` reference, delivery uses that paired controller.
`deliver_publication` uses the owner in the existing publication reference. Sending it
preserves the publication and its expiry. The optional `channel` selects a configured channel.

Keep the `operation` returned by the tool or workflow node. Use
`communication({ action: "collect", reference })` to read its original result.
If you lost the first reply, `communication({ action: "find" })` searches your server deliveries.
Supply the original `owner` for operations on a controller or workspace. Select the matching
operation and collect its stages. A partial result can include a successful channel. An
`unconfirmed` result means the provider may already have received the message. An empty search
or a disconnected observer does not establish a safe retry.

For `COMMUNICATION_OWNER_UNAVAILABLE`, restore the selected controller or guest route rather
than choosing a different owner. Ordinary text remains independent. Materialize archives download from the server without a paired device.
For a grant already assigned to a controller, HTTP 409 `COMMUNICATION_OUTCOME_UNCONFIRMED` is collected through the same grant URL; it cannot
resubmit or change owners. HTTP 422 reports an owner error and HTTP 503 an unavailable controller.
Do not complete a workflow step without its files. On a compatible `materialize` pause, `current_step`
issues a new download link while keeping the Step attempt ID. If the host cannot run the
command, the `execution` (`materialize`) text fallback requires no file owner.

## GitHub setup and remote readiness

Provider `available`, verified local Unix readiness and a live remote route are separate facts.
The guest CLI can work before first enrollment completes. Remote command/file tools require a
current enrolled connection; a saved `running` observation alone does not provide it.

For initial `unconfigured` or `enrollment_unavailable` remote state, first collect the original
operation and settle its scoped SSH custody. If `CODESPACE_LOCAL_SETUP_INCOMPLETE` remains on a
known GitHub environment, restore the selected controller and current GitHub access, then choose
**Resume setup** or use `codespace({ action: "lifecycle", workspace, operation: "resume_setup" })` with its
returned workspace reference. The controller uses the saved original root/repository, guest life,
installed release and assignment proof. It performs fixed configuration and enrollment without
provider start, payload installation, adoption or another VM. Missing proof or changed life,
generation or authority refuses continuation. Collection itself never enrolls or opens SSH.

An already enrolled guest's `connecting` or `unavailable` transport uses its existing reconnect
loop; do not use setup continuation to replace that authority. After a genuine cold life change,
retained renewal authority allows the Unix API to become ready before remote renewal. Network
and store failures retry the same durable renewal request; old-life credentials cannot open a
connection. Confirmed refusal requires authority repair and leaves locally authorized work
available. A guest that never enrolled cannot renew or regenerate its original proof after a
life change. Preserve its state and inspect the original with the assigned controller.

Later enrollment or renewal attaches to the same running Unix owner without replaying commands.
A cold restart can interrupt processes and does not promise uninterrupted command execution.

## Local codespaces

Local and GitHub lifecycle requests can return `pending` while the controller continues startup,
setup or shutdown. This confirms durable acceptance, not completion. Retain `operation` and use
`codespace({ action: "collect", reference: operation })` or host `collect OPERATION_REF`.
The response includes collection guidance and, when recorded, `original.phase` with the last
owner stage; this is not a progress percentage or a fresh VM observation. Do not submit another
create/start/stop/delete to check progress. A lost reply or unavailable live owner can instead
leave the outcome `unconfirmed`: collect the same original, or use `codespace` (`find`) at the
selected controller if its reference was lost. Neither a timeout nor an absent result proves
that the effect did not happen.

Use `codespace_terminal` (`run`) or `codespace_terminal` (`run_native`) with the returned workspace reference.
The adapter creates internal request identity; do not manufacture UUIDs or process IDs.
A live command may return before completion. Use its `operation` for `codespace_terminal` (`collect`), and its
`process` for `codespace_terminal` (`output`) or explicit `codespace_terminal` (`stop`). Observation does not cancel work;
pending cancellation is not a confirmed physical stop. Deliberately identical commands are
distinct intentions. An uncontrolled first reply has no automatic deduplication guarantee.

The guest owns command receipts and retained stdout/stderr. Collection requires
the service and retained guest data; cloud storage does not provide a second copy.
Operation identity, input digest/comparison metadata and original results remain retained.
Only a verified temporary native/stdin copy can be removed after a matching terminal result
and settled input readers; live, unknown or conflicting work retains it. Collection does not
reacquire the source or repeat the action.
A cloud disconnect does not cancel a guest command. VM shutdown, provider idle stop
or reboot can interrupt it. Missing or archived legacy receipts are not replayed.
Preserve existing UNKNOWN records for diagnosis rather than importing their IDs into
the new namespace. Explicit command deadlines and client wait bounds are separate.

Guest daemon diagnostics are in `~/.local/state/moira/workspace-service/daemon.log`,
`daemon.log.1` and `daemon.log.2`, each bounded to 1 MiB. Their rotation does not trim command
stdout/stderr. Read complete command streams with `codespace_terminal` (`output`) or
`moira-workspace output "$PROCESS_REF" --stream stdout` (use `stderr` for that stream).
Preserve journals and unresolved input when diagnosing an owner failure.

Workspace routing for both GitHub Codespaces and Local requires a live, already prepared and
enrolled owner service. Start the resource and complete its provider preparation explicitly
before calling workspace tools. An unavailable owner returns `CODESPACE_PROVIDER_UNAVAILABLE`
before dispatch; routing does not implicitly start a VM or perform cloud bootstrap.
A disconnected computer requires restoring the companion connection.
`CODESPACE_PROVIDER_DISABLED` indicates disabled GitHub provider configuration. Local work
uses its owner's grants, enabled permission and physical capacity rather than cloud operational controls.
For GitHub create/start/adopt, reconnect the assigned paired controller; remote guest access also
requires authenticated outbound registration. Configuration `ready` alone does not prove that.
A confirmed registration 401/403 requires current authority repair; temporary network loss can
reconnect the same valid identity without replaying the original operation.

`CODESPACE_AUTHORIZATION_REQUIRED` requires restoring actual account, device or
repository access in Settings. The host CLI supports `create OWNER/REPO --ref BRANCH`,
`start WORKSPACE_REF`, `resume-setup WORKSPACE_REF`, `stop WORKSPACE_REF`,
`remove WORKSPACE_REF --confirm`, `collect OPERATION_REF` and `operations CONTROLLER_REF`
through the running private controller. Raw host execution is unsupported. Privileged maintenance
and security requests retain their separate `collect ORIGINAL_REQUEST_ID` path; this is not
raw lifecycle submission. Fresh create requires cloud registration and initial Git authority.
Already admitted VMs remain subject to current local authority offline.

Use `codespace` (`targets`) to obtain the selected controller and personal installation references.
`codespace` (`repository_admit`) requires current applied existing-private consent and an App-accessible
repository owned by the connected personal account. It cannot broaden rights; a pending settings
revision must settle first. `codespace` (`repository_create`) requires new-private consent. Organization
installations and public creation are unsupported.

Preserve the returned original operation. `codespace` (`collect`) is read-only; after fixing permissions,
installation access or admission, `codespace` (`resume`) explicitly continues only the original
private-repository creation. It does not restart commands or create a replacement repository.
`setup_required` can retain a confirmed repository while admission remains incomplete.
Unknown creation checks the retained description marker; an unrelated same-name repository or
missing observation cannot settle it. Do not remove the marker while unresolved.
A rejected admission can leave the repository on GitHub: restore its grant in Settings or request
existing-private admission when the owner permits it. A rejection does not authorize another create.

Use **Settings → Development → Local computers** and the companion's `status` to distinguish pending
browser approval, revocation, an offline computer and disabled local work. An offline row is
not proof that the computer or its VM has physically stopped. Enable work on the computer with
`npm run local -- enable`; it remains permitted until explicit disable. Use `npm run local -- install` to stage the complete owner
release and register login startup, then `npm run local -- run` to start or connect to it.
The persistent host owner holds VM custody and the broker/tunnel; this client exits without
stopping them. Ordinary installation stages a release without replacing a running owner.
`npm run local -- service-status` reports its running release, readiness, cloud connection,
staged release and startup failure. A failure restoring Local VMs does not close the paired
controller or its file publications and original-operation collection. Native `ready: false`
can coexist with a connected controller; inspect both rather than treating a Docker refusal as
an unavailable file owner. Pairing authority and route reachability remain required. A confirmed
controller shutdown reports `offline`; an unresolved shutdown reports `faulted`.
A revoked device requires a new pairing and browser confirmation.

If startup reports `LOCAL_BROKER_PORT_IN_USE`, identify the process listening on the broker's
loopback port and check other sandbox profiles. The error alone does not identify the listener.
Resolve the conflict with its owner before following the startup recovery steps below. Do not
kill an unidentified process or reset a profile.

Open the computer's codespace card. For an interrupted stop with a retained operation, use
**Check original result**. For other pending changes, **Check state again** collects the original
when known or refreshes the observation. Neither check repeats the requested action.
That refresh observes only the selected VM. Errors and loaders stay on the affected card.
A collected successful result can describe the operation's historical observation. It remains
confirmed if a subsequent read fails, but does not authorize another lifecycle action. Use
**Check state again** to obtain current state before making that next decision.
For both Local and GitHub, collection returns the same public workspace shape as the immediate
result without another full scan. If the confirmed receipt cannot provide that snapshot, the UI
shows **Original operation completed** and retains the same original for another check. The API
returns `outcome:{ok:true,result:null}` with a separate safe `observation_error`; this is not an
unknown effect or permission to create again. A lost first create reply needs no existing card to
retain its confirmation. Current account/controller authority is still required: revocation during
collection refuses the response even when the private operation completed. Restore the permitted
access and inspect that same original rather than repeating the effect.
**Delete** requires a current workspace reference, no unresolved request blocking the card
and explicit confirmation. This also applies during creation or cleanup. Unavailable identities
have no lifecycle controls. Deletion targets that same captured observation and completes only
after confirmed absence. Owner cleanup needs active pairing, local web control and a reachable
owner, but not agent delete permission or enabled work; it changes neither permission.
MCP deletion retains its agent grant and enabled-permission checks.

A refusal stays in the confirmation dialog and ends its spinner. **Cancel** remains available.
A background refresh does not replace the captured delete target. After inspecting a different
observation, make a new explicit confirmation; an automatic retry must not refresh preconditions.
An operation's 403 refusal does not sign out the owner; session expiry and account admission
errors retain their authentication handling. Do not clear journals, edit database state or create
a replacement to bypass an unresolved removal.

`observed_at` in a codespace summary is the last verified provider observation, nullable until
one succeeds. `updated_at` is bookkeeping time and does not prove runtime
freshness. `lifecycle_error` is a safe diagnostic code, not raw provider output. A failed scoped
observation preserves the verified state/time and does not prove absence. Healthy sibling VMs
still refresh and run. A slow container check can leave one VM `unknown` in host `workspaces` with
`LOCAL_OBSERVATION_UNKNOWN` when the shared observation deadline expires. Check that VM again.
Physical startup alone does not mean guest preparation completed. A local
`created` VM remains actionable but needs independent native settlement before stop completion;
an SDK error does not itself complete a local stop. Before Local create/start/stop/delete,
use the returned target/workspace references unchanged. Lifecycle conflicts require a fresh
observation and explicit decision, not an automatic refreshed-precondition retry.
`codespace` (`collect`) collects the retained original; `pending_operations` restores collection after
reload. A lost first reply instead offers `codespace` (`find`) on the selected controller, with
explicit candidate selection. `absent` or newer metadata does not re-enable an uncertain mutation.

**Interrupted Local stop.** A card can show **Stopping · Needs attention** and a last check of
**running**. The requested shutdown is still unconfirmed (`CODESPACE_LOCAL_STOP_PENDING`).
The VM is unavailable for new work. On the owning computer, use the same `--state PATH` as
at setup if configured.

1. Run `npm run local -- workspaces`. Compare `desiredState`, `state` and `nativeStopConfirmed`.
   A newly created VM can still have a running process. The state `created` alone cannot confirm shutdown.
   Inspect the original stop with `npm run local -- collect OPERATION_REF`. Use the returned
   `interruptedStop` reference when present. If you lost the original reference, use
   `npm run local -- operations CONTROLLER_REF --kind lifecycle` with the `controller` from
   `workspaces` and select the original. For `pending`, keep checking that same operation.
2. For `unconfirmed`, check the reported cause. Only if the row offers `interruptedStop` for
   the intended shutdown and you still want it stopped, run
   `npm run local -- finish-stop OPERATION_REF --confirm` with that exact reference.
   The controller checks the original VM, profile, pairing and generation and preserves the disk.
   The pairing must still be valid and Local work enabled. A newer start invalidates the old stop.
   After a restart a surviving VM process can leave the state `unknown`. The owner must verify
   the process and container before confirming shutdown. Do not terminate the process manually.
3. If the reply is lost, collect the same reference first. Look for `completed` with
   `outcome.ok: true`, then check `workspaces` for current `nativeStopConfirmed: true`.
   If the reference is missing or refused, inspect the current VM and owner records. Do not
   substitute a workspace reference, another request or a fresh stop to check the original.

**An earlier stop remains unconfirmed.** A newer start or stop can supersede it. If
`codespace` (`collect`) returns `original.phase.superseded`, pass the returned `next.workspace`
as `workspace` to `codespace` (`observe`). This address only permits a read. In Settings, refresh the list and
check the original on the card. The browser checks the newer generation before restoring controls.
Use the fresh state for a new decision. Leave the earlier outcome unknown and never retry that stop.

Cloud registration is a route, not a machine observation. `codespace` (`observe`) can report
`CODESPACE_PROVIDER_UNAVAILABLE` without inventing state or generation. Call
`codespace({ action: "list", provider: "local-sandboxes", view: "diagnostics" })` for Local diagnostics, or
select `provider: "github-codespaces"` for GitHub. The normal actionable list keeps current useful
environments and known incomplete setup; diagnostics preserves uncertain or unavailable identities,
safe errors and original-operation references without lifecycle generations. `has_diagnostics`
points to retained diagnostics; `view: "history"` exposes confirmed retired environments.
A selected-provider failure is not an empty inventory, and Local does not await GitHub or billing.
Device/settings reads and exact repository Git authorization do not await all-VM native inventory.
They still require current owner policy and binding; reachable management or a healthy heartbeat
does not prove guest readiness or physical VM state. A pending settings request is not applied permission.
Repository/controller choices and VM inventory load and retry independently; a delayed inventory
does not remove the creation form or its draft. An authority or response-schema failure belonging
to one computer makes its owner observation unavailable without hiding healthy computers or
accepting its untrusted policy. An account-wide admission failure still refuses the request.
In Settings, select Diagnostics or History for that provider; billing has its own read and retry
in the GitHub subsection. A nullable machine is not a default profile or permission to start.

**Creation without a verified VM identifier.** For `CODESPACE_LOCAL_CREATION_UNKNOWN` or host
`LOCAL_CREATE_UNKNOWN`, collect the original creation from Diagnostics or use its operation
reference on the owning computer. Inspect `npm run local -- status`, the retained creation
record and the same SDK profile. Preserve the journal and disk. Without a verified runtime UUID,
never repeat creation or adopt, stop or delete a VM by name. The owner can retire a pending
record only after verifying absence. If the name is occupied or inventory fails, keep the
record and resolve the identity on that computer before taking further action.

To retire a retained record after creation has stopped, follow these steps. Keep the original
`--state PATH` on the owning computer if you set one.

1. Call `codespace({ action: "list", provider: "local-sandboxes", view: "diagnostics" })`.
   Select the exact `unavailable` entry. Collect the creation with
   `codespace({ action: "collect", reference: CREATE_OPERATION_REF })`. While pending, keep collecting.
2. Pass that entry's `identity` to `codespace({ action: "observe", workspace: IDENTITY_REF })`.
   Keep the returned `workspace` unchanged. Stop if the binding is uncertain or the reference is missing.
3. Run `npm run local -- observe WORKSPACE_REF`. Match the name to the private record
   `space-<id>.json` in the owner's state directory using the IDs in `npm run local -- status`.
   Check for `phase: failed`, `desiredState: stopped`, `LOCAL_CREATE_UNKNOWN` and `runtimeId: null`.
   Keep this file private. Neither `unknown` nor a missing UUID proves absence.
4. Only the owner who intends permanent removal of this exact resource should run
   `npm run local -- remove WORKSPACE_REF --confirm`. This command can delete a real VM if it has
   acquired a UUID. Do not run it while creation could still finish or if the identity is unclear.
   With no UUID, the owner checks its own inventory before and after cleanup without deleting by name.
5. Collect the **new** operation printed by the command with
   `codespace({ action: "collect", reference: REMOVE_OPERATION_REF })`. Look for `completed`,
   `outcome.ok: true` and `outcome.result.state: "deleted"` to confirm cloud retirement.
   If the reply is lost or projection fails, collect that same operation without repeating removal.

For Local `CODESPACE_LOCAL_SETUP_INCOMPLETE`, repair the reported prerequisite and choose **Resume setup**,
`codespace({ action: "lifecycle", workspace, operation: "resume_setup" })`, or host
`resume-setup WORKSPACE_REF`. This prepares the same known VM and preserves its files and original
create outcome. Ordinary Start and custody `recover` do not resume setup.
The optional `setup_failure` guides preserved-root inspection (`repository_unproven`),
Python3/libc/exclusive-publication prerequisites (`prerequisite_unavailable`), repository access/ref
repair (`repository_checkout_failed`) or fixed configuration diagnostics (`configuration_failed`).
Unknown creation or guest settlement still requires original collection, not adoption by name.
An owner-confirmed custody acknowledgement preserves incomplete setup; explicitly resume it afterward.

Preparation retains an exact setup-attempt identity and links its security requests before issuing
credentials. If the safe failure asks for original security collection, inspect `moira-local status --json`
and use `moira-local collect ORIGINAL_ID` for those requests before explicitly resuming that same VM.
Collection does not retry checkout. Older security originals without that association must be inspected
by their known IDs; do not infer a match from time, repository or pending state. Unavailable authority,
unconfirmed credential custody and a confirmed checkout/ref refusal require different repairs.
Without exact evidence the diagnostic names the failed phase rather than claiming a GitHub refusal.
Unknown physical execution retains its settlement/recovery requirement; a logical checkout refusal
alone does not require stopping or recovering the entire VM.

For `CODESPACE_LOCAL_PROTOCOL_ERROR`, coordinate matching server/companion builds and preserve
saved identity and journals. For `CODESPACE_LOCAL_RUNTIME_ERROR`, repair the actual runtime and
observe the same workspace again; the error does not imply shutdown.
`CODESPACE_LOCAL_DELETE_APPROVAL_REQUIRED` requires owner confirmation in Settings → Development →
Local computers with active web control, not a permanent agent-delete grant.

With locally approved `web-control`, request settings within the resource ceilings in the device editor.
Pending means the computer has not applied the request; rejected shows
the refusal and retains the last successfully acknowledged revision. A failed application can
disable work in the reported policy; that revision alone does not mean work remains enabled.
An offline computer exposes no current policy or grants. Saving is refused and the settings
draft remains in the editor; reconnect and refresh before explicitly saving. An already accepted
settings request retains its original identity for collection, which cannot repeat the effect.
An original historical success may have no typed current device projection; refresh current owner
settings separately rather than submitting the change again. Ordinary label/grant/Git-identity and
new-VM-default edits apply live when enablement and shared storage are unchanged. Existing admitted
VM profiles remain intact; changing enablement or shared storage uses the physical transition.
Git author changes update policy; repository-local Git config uses the value during workspace
preparation. Saving the setting does not force a rewrite in an already running checkout.

The daemon reports `connected`, `offline`, `faulted` or `disabled` in its structured stderr status.
Network/5xx failures make remote owner state unavailable without stopping admitted VM work.
New remote mutations are refused rather than queued. An addressed resource refusal returns a
bounded error for that request; a lost reply to an accepted effect requires original receipt collection.
Device-endpoint unauthorized responses or confirmed device identity/revocation failures retire
the remote route without turning local VM intent into stop. Local disable and
explicit physical stop remain independent controls. Current grants remain enforced.
Cached results can return without repeating effects; an offline row
cannot promise immediate delivery of a remote revocation.

Git and PR requests execute directly in the trusted owner's fixed broker. Original OAuth/refresh
credentials remain server-side; a broker child is limited to the approved repository/action.
`SCOPED_CREDENTIAL_OUTCOME_UNCONFIRMED`, `SCOPED_CREDENTIAL_CUSTODY_UNCONFIRMED` and
`SCOPED_CREDENTIAL_DISPOSAL_PENDING` require collection of the original `security_request_id`.
On the Local host use `moira-local status --json` and `moira-local collect ORIGINAL_ID`.
Pure collection cannot mint a token, replay Git or cancel a live stream; absence does not
authorize automatic reissuance. A refused issuer never enables a host-token fallback.

For an unknown PR create, retain its operation and collect with `codespace_git` (`collect`) or guest
`moira-workspace get OPERATION_REF`. Use `codespace_git` (`read`) or `pr-find HEAD BASE` to inspect
that head/base before a deliberate new create. Do not call `codespace_git` (`create`) again to collect.
A pre-dispatch PR refusal can coexist with uncertain credential custody; follow the separate
privileged security collection without issuing another token.

Account block or resource retirement can retain a scoped-disposal error without provider stop
completion. Account deletion returns `ACCOUNT_CREDENTIAL_RETIREMENT_PENDING` or
`ACCOUNT_RESOURCE_RETIREMENT_PENDING` while the account stays blocked and cleanup keys remain.
Explicitly delete owned managed resources through their confirmed cleanup before requesting deletion of the
account; stopping a persistent VM does not remove its disk, and account deletion does not do so implicitly.
Revoking a Local device or resource binding also does not confirm deletion. Unretired historical
resources, including those without a binding or with an unknown native outcome, retain their ownership witness and keep account deletion
pending until the exact resource is confirmed retired.

A Git identity HTTP 401/403 can safely direct the owner to refresh repository access,
add this repository to the App installation, or reconnect the verified GitHub identity in Settings.
Other response text remains private; a refusal never permits using a host token or widening rights.
The proxy authenticates package requests with its installed per-space broker
permission; package clients need not send a proxy-auth header. The host still enforces the computer's
enabled permission, repository authority and public-address/computer-network checks. A proxy refusal is not permission to broaden them
or use a host/GitHub token.
Local CONNECT timeouts guard establishment. After the fixed broker connection and verified
upstream connection are established, these guards no longer impose an idle deadline. Current
permission, revocation, socket closure and broker shutdown still end access.
Public destinations are independent of technology; network downloads have no cumulative traffic or
per-response byte, connection-count or established-transfer duration quota. Host, LAN and service destinations remain denied.

`doctor` requires enabled work permission and checks prerequisites, not live VM isolation.
Its bounded diagnostic window does not establish settlement of pending work. Current authority
is checked while SDK startup is pending; installation and registration have no general work deadline.
Device `active`/`enabled` and setup `ready` describe authorization and configuration, not a
successful guest connection. A working guest Unix API is ready before optional workspace-credential
acquisition and can remain ready while remote access is not. A held cloud reply does not hold local
work/lifecycle admission; current runtime, generation, grant and connection are revalidated before
applying it. Each VM has at most one active enrollment attempt; a held response for one VM does
not delay another VM's attempt or its retry after a confirmed failure. This does not replay commands
or bypass current authority. Warm preparation uses configured or exact retained author data; public checkout does
not depend on optional Git author lookup. Initial private checkout still requires current authority.
Optional observed `remote.state` is `unconfigured`, `enrollment_unavailable`, `connecting`, `connected`,
`unavailable` or `refused`; missing observation is unknown. Enrollment unavailability needs current
registration to become available; an existing unavailable transport reconnects with the same
authority. Temporary network/store failure is not confirmed revocation. A confirmed refusal closes
that remote authority without stopping locally authorized work. Later enrollment updates the same
Unix owner without replaying accepted commands. Check the current diagnostic when guest calls time out.
After login or a cold owner restart, the installed service restores intended work for the same
known VM identities and disks when runtime, credentials and current work permission are available.
`run` starts or connects to that owner. Recovery reclaims a stale runner marker only when its runner
and guard are proven absent under the system lock. It preserves saved work and never replays
accepted commands or unknown operations. A host reboot can interrupt commands and requires fresh
kernel custody; it is not uninterrupted execution.
Live or unverifiable owners remain refused; do not clear their lock or receipt to bypass the check.
If the default macOS storage mount is absent after reboot, inspect `service-status` with the same
state. Startup attaches only its existing owned `storage.sparsebundle`, verifies the native mount binding
and repeats volume ownership and approved capacity admission without a fixed free-space reserve. A lost attach reply is resolved
by observing that binding. `LOCAL_STORAGE_NOT_MOUNTED` means storage remains unavailable: mount a
custom volume manually, or check that the saved default image is present and can be mounted.
`LOCAL_STORAGE_OWNER` requires resolving an unsafe image/mount or conflicting binding. Preserve
the image and state; startup never creates a replacement disk or resets data to bypass a refusal.
After repairing a startup prerequisite, repeating `run` while the failed service endpoint remains
reachable only prints its retained status; it does not retry initialization. If no owner is
running, `run` starts the selected owner instead. If the original maintenance receipt remains in
phase `selected` for this running release, repeat that original intent with
`maintenance --request-id ORIGINAL_ID --confirm`;
for an original pause, use `maintenance --resume --request-id ORIGINAL_ID --confirm` instead.
This restarts the failed owner without repeating its already confirmed physical stop or selection.
Keep collecting the same ID; only the successor's recovery result confirms completion.
Other unconfirmed maintenance phases still require the physical-settlement repair described below;
they do not qualify for this startup-only retry.
If there is no unresolved maintenance request, explicitly restart the active release with
`maintenance --pause --confirm`, retain its ID, collect until `paused`, then use
`maintenance --resume --request-id ORIGINAL_ID --confirm`. This pause needs no newly staged
release and declares physical interruption. Use `run` if needed to start the selected owner,
then check `service-status` and the original receipt. Keep the same `--state PATH` throughout;
do not edit locks or sockets, replace pairing, or replay interrupted commands.

If maintenance remains `accepted` with `LOCAL_CUSTODY_UNCONFIRMED`, the controller has not yet
confirmed closure of an earlier provisioning process. It keeps original-operation discovery and
collection available while refusing new work. Use the retained controller reference with
`npm run local -- operations CONTROLLER_REF --kind lifecycle`, inspect the candidates, then run
`npm run local -- collect OPERATION_REF` with the selected returned operation reference.
Once collection confirms closure, continue the same maintenance action and ID; for an original
pause use `npm run local -- maintenance --pause --request-id ORIGINAL_MAINTENANCE_ID --confirm`.
Keep the same `--state PATH`. Do not replace the request ID or run login until the original reports
`paused`; an accepted request with an error does not prove physical shutdown.

For `LOCAL_DOCKER_LOGIN_REQUIRED`, the saved authentication refusal blocks native startup before
credential access. Installing or restarting the owner preserves it; communication does not
require repairing Docker sign-in. To restore native work, use an explicit maintenance pause and
the existing credential store:

```bash
npm run local -- maintenance --pause --confirm
npm run local -- collect ORIGINAL_MAINTENANCE_ID
# Continue only after this original reports paused.
npm run local -- login
npm run local -- maintenance --resume --request-id ORIGINAL_MAINTENANCE_ID --confirm
npm run local -- run
npm run local -- service-status
```

Keep the same `--state PATH` on every command when configured. Login can require Keychain access
or Docker browser sign-in; it is an explicit owner action, not a background file-transfer repair.
Do not use `--new-store` or delete the failure record to bypass this refusal. Only successful
same-store login clears the exact authentication failure it observed. Collect that same
maintenance ID and inspect its VM recovery result; completed maintenance can still report
unavailable VMs without replaying their interrupted commands.

If the companion reports `LOCAL_STORAGE_FULL` during shrink, the requested size cannot preserve
existing data or the native APFS minimum. Check the computer's shared backing-image capacity and
actual disk space separately from free space on the Mac; admission imposes no extra reserve.
To raise its approved maximum, pause the physical owner explicitly and retain the printed
maintenance request ID. Wait until collection reports `paused` before changing local approval:

```bash
npm run local -- maintenance --pause --confirm
npm run local -- collect ORIGINAL_MAINTENANCE_ID
npm run local -- web-control --confirm --storage-gib 50
npm run local -- maintenance --resume --request-id ORIGINAL_MAINTENANCE_ID --confirm
npm run local -- run
```

Use the same `--state PATH` on every command when configured. Collect the same maintenance ID
until its result is known; pause/resume declares physical interruption and restores saved intent,
not the interrupted commands. Closing a client or pressing Ctrl+C is not this pause.
Do not use `disable` just to revise
the maximum, since it disables and stops owned work. Omitted limits retain the existing
approval. Refresh **Local computers**, request Storage 50 in the computer's editor and wait for
the applied revision and actual capacity. Approval itself does not resize storage, enable work
or clear a pending request. A failed or interrupted resize keeps its existing recovery records;
do not reset state or recreate codespaces. Disabled work does not prevent management
from reporting the approval, but guest work still requires valid work permission. If the approval
reply is lost, reconnect with the same state so the same saved approval is reported again.
Direct local `login`, `setup`, `recover` and web-control approval require the physical runner gate.
With an installed owner, use the same explicit maintenance pause/resume boundary before those
commands; the paused service retains its management endpoint while releasing physical ownership.
Unsupported SDK
versions, Linux runtime ownership, unsafe mounts/settings or unknown identity refuse work;
do not reset the personal Docker profile, substitute an ordinary directory for bounded storage,
or relax network policy. For Docker sign-in use `npm run local -- login`. An unreadable SDK store
can be recovered explicitly with `login --new-store` only after local disable and owned shutdown;
existing stores are preserved.

For an owner update, stage the complete package with `install`, inspect `service-status`, then
request `maintenance --confirm`. Retain its printed request ID and use `collect ORIGINAL_ID`
after a lost reply. The owner settles exact physical custody before selecting the staged release;
kernel settlement validates the captured profile, absence of its former owner and unchanged
policy/custody records, even when no native observer was acquired. Closing the controller or
releasing an observer does not establish physical shutdown.
The successor restores the same saved VM identities, disks and intended running state. Accepted
commands are not replayed, and commands interrupted by maintenance may have uncertain outcomes.
If settlement is unconfirmed, no replacement owner starts. Preserve the receipt and resolve the
physical refusal; do not issue another stop or replace the maintenance identity. After an explicit
`recover --confirm` of the disabled device, resubmit that same maintenance intent to check its fresh
settlement proof. Pure collection does not perform recovery. An incompatible client reports
`LOCAL_SERVICE_MAINTENANCE_REQUIRED` rather than replacing a live owner.

After an update, a strict heartbeat or `web-control.json` rejection can mean the server, companion
and owner guard use different control-contract editions, even with delegation disabled. Rebuilding
the CLI alone does not replace a running guard or installed executable release.
Fixed guest bootstrap refreshes the common workspace service in place. A receipt without
launch proof keeps that start unconfirmed.
Inspect the original operation; an unknown
command result alone does not require restarting the companion or stopping its VM.
For an incompatible control-contract edition, use the explicit maintenance interruption and confirm
settlement. Before the coordinated cutover, back up the server database, the complete private companion
state and SDK backing storage, including VM disks. Keep matching bundles, coordinate server/companion
editions, then start the selected owner with the same state and disks. A coordinated rollback must
preserve any writes made since the backup; do not restore an old database over new accepted work.
Do not erase approval/journals, create replacement state or kill arbitrary guard processes. Management
can be interrupted; mixed-edition rolling upgrade is unsupported. Live append in a matched edition
does not make the upgrade itself uninterrupted.

For the management and addressed-resource read contracts, activate the matching controller producer
through supported maintenance before switching the server reader. An unavailable management or
addressed-resource route does not fall back to full native inventory. Check the active release and every VM's recovery result; staging a bundle,
server health or completed maintenance alone does not confirm that each VM recovered.

Archived cloud Local policy/control, relay, grants and operational rows remain diagnostic data;
archives do not authorize dispatch. The owner imports only verified existing native bindings
and retains unknown outcomes. An unsupported private owner format remains refused: preserve
the cold backup, identity, journals and disks instead of editing cloud policy or deleting state.
Rollback restores paired snapshots and matching bundles. Do not replace enrollment or reset the SDK.

An unknown command or file outcome belongs to its accepted operation; it does not itself require
stopping or recovering the entire VM. Inspect its result and the affected files before repeating
that effect or modifying those files. Independent work does not need to resolve that unknown
outcome. Do not automatically replay an unknown edit or clear its journal to admit new work.
For a runtime-owner refusal such as `LOCAL_GUEST_SETTLEMENT_UNKNOWN`, confirm physical stop before
`npm run local -- recover SPACE_ID --confirm`. This checks exact native identity and the network
boundary while preserving jobs and unknown outcomes without replay. With a running owner, first
use the maintenance pause above, then resume that original maintenance ID and use `run` if needed.
Use the same `--state PATH`. Ordinary stop/start requires no separate counter-recovery step.
If the acknowledged unknown arose during initial preparation, recovery preserves its original
operation and leaves setup incomplete. Repair the reported prerequisite, then explicitly
`resume-setup WORKSPACE_REF` on the same known VM; do not treat acknowledgement as completed setup
or permission for ordinary start.
`npm run local -- recover --confirm` is the separate
disabled-device orphan-shutdown acknowledgement. Neither deletes codespace data or authorizes
adoption by SDK name. If shutdown remains pending or identity is unknown, retain the records
and resolve that refusal before enabling more work. See [local setup](/docs/getting-started/self-hosting/#connect-local-codespaces).

## Recovery Scenarios

### Scenario: Resume After Interruption

```
User: Continue working on the auth feature

Agent:
1. execution({ action: "executions", search: "auth" })
   → Found: executionId: "abc-123", status: "running"

2. execution({ action: "current_step", executionId: "abc-123" })
   → attemptId: "attempt-current", directive: "Implement login endpoint"

3. [Does the work]

4. execution({ action: "step", processId: "abc-123", attemptId: "attempt-current", input: { result: "done" } })
```

### Scenario: Find Lost Process ID

```
User: What workflows am I running?

Agent:
1. execution({ action: "executions" })
   → Returns a page of active runs with executionId, taskTitle, parentExecutionId and notes
2. [Read any remaining pages with offset and report the active runs.]
```

### Scenario: Check Why Workflow Stuck

```
Agent:
1. execution({ action: "execution_context", executionId: "abc-123" })
   → status: "running", waitingForInputNodeId: "validation-step"

2. execution({ action: "current_step", executionId: "abc-123" })
   → Shows what the workflow is waiting for
```

## Related Documentation

- [MCP Agent Guide](/docs/integration/agent-guide/) - Tool usage basics
- [MCP Tools Reference](/docs/reference/tools/) - Full tool documentation
