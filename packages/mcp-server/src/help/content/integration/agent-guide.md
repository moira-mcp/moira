---
title: MCP Agent Guide
description: How to use MCP Moira tools and execute workflows
sidebar:
  order: 2
---

This guide explains how AI agents use MCP Moira tools to execute workflows.

## MCP Tools Overview

Workflow and delivery tools include:

| Tool                                    | Purpose                                                    |
| --------------------------------------- | ---------------------------------------------------------- |
| `workflow` (`list`)                     | List available workflows                                   |
| `execution` (`prepare`, `execute`)      | Prepare or execute a start                                 |
| `execution` (`step`)                    | Advance workflow with input                                |
| `workflow`                              | CRUD operations on workflows                               |
| `execution`                             | User info and execution state                              |
| `settings`                              | User settings                                              |
| `communication` (`send`)                | Text through configured user channels                      |
| `communication` (`deliver`)             | Send a native file via the server or a selected controller |
| `communication` (`deliver_publication`) | Existing immutable owner publication                       |
| `collect` in the originating group      | Inspect an original operation by its returned reference    |
| `find` in the originating group         | Find recorded operations and choose the matching one       |
| `workflow`                              | Upload/download tokens                                     |
| `help`                                  | Documentation                                              |

## Basic Workflow Execution

### 1. Prepare and Start Workflow

Check for an existing run first. For new work, start the selected workflow before substantive
analysis. Limit preparation to choosing a suitable workflow and checking that it can start safely.
Check permission for any messages the workflow can send. It can send a notification during
`execute`, even before you receive your first instruction.

To group runs by project and type of work, include optional `tags` in `prepare`.

```js
execution({
  action: "prepare",
  workflowId: "moira/robust-task",
  parentExecutionId: "none",
  tags: ["Atlas", "release"],
});
```

Preparation reserves a Process ID and a Start attempt ID without running a node. Read the expiry and copy the Start attempt ID into `startAttemptId`. For a child, replace `none` with the actual running parent's Process ID at preparation.

```js
execution({ action: "execute", startAttemptId });
```

On success, read the Process ID, Step attempt ID and first instruction in the returned text. Start the work from that instruction.

During `execute`, a generic notification workflow with no configured user channel returns a stable
`START_PRECONDITION_CHANGED` receipt containing Settings > Notifications guidance and creates no
execution. Legacy Telegram-notification workflows return Telegram setup guidance. Set
`skipNotificationCheck: true` during `prepare` only to skip the optional check for ordinary
notifications. It neither disables nor authorizes delivery. A `lock` node still requires Telegram.

Repeat `execute` with the same Start attempt ID when its response is lost: a completed attempt
returns the stored result with the current common language instruction and cannot create a second execution. Preparing again is an
intentional request for a separate execution.

### 2. Execute Step

Work from the returned instruction, agreed assignment and relevant materials, including on a
return for corrections. Skip routine reads of `execution_context`, `reminders`, `progress` and
`current_step`. Do not poll related runs. Read only what you need to meet a step requirement,
answer a user question, resolve uncertainty, manage the run or recover from a failure.

Complete the instruction and check each success criterion. Pass the Process ID as `processId`,
the Step attempt ID as `attemptId` and the answer matching the current schema as `input`.

```js
execution({ action: "step", processId, attemptId, input });
```

Read the next instruction or the completion message.

### 3. Continue Until Complete

Follow each returned instruction until completion. Pause for a required decision, missing permission
or unresolved blocker. Finish the current stage or plan item before starting the next. While waiting,
you can parallelize independent work allowed within this stage. Researching or delegating the next
item already starts it. Overlap stages only with explicit workflow permission. If the order needs
to change, use the workflow's revision path.

Apply the user's requirements and relevant project principles to each affected task. Keep your
inferences distinct from the user's decisions and check them against comparable cases and
exceptions. Tell the next agent and reviewer how each shared requirement affects their work.
If a decision changes, revisit affected work, including accepted results and pending actions.
Check the combined result against the current requirements.

Look for omissions and unnecessary complexity. If the evidence already answers the question,
move on. Weigh uncertainty, the likelihood of error and its consequences when choosing extra
checks. During implementation, run only checks needed to decide, diagnose or proceed now.
For example, reproduce a failing case now, but leave a full build for its assigned step
unless you need it to investigate that failure. When a check is due, cover
its full scope, including required repeats and independent reviews. Reuse evidence where allowed.

Use the current Step attempt ID even for a step with empty input. Each new step uses its own
attempt. Keep the complete request until the result is known. Repeating a completed request
unchanged returns its stored result without advancing again.

Ordinary steps, current-step reads and replay presentations carry the same common instruction:
write all free-form text you author in the user's requested or preferred language, even when the
directive uses another language. Preserve schema keys, identifiers, enum values, code, commands
and exact quotations. Presentation does not rewrite the stored original response, attempt IDs or
fingerprints. Pass objects, arrays, numbers and booleans in their declared types; serialize JSON
only when the particular schema requires text.

## Response Format

Read the labels in the presented text. The identifiers belong to the run and its current attempt. The instruction (`directive`) explains what to do. The success criteria (`completionCondition`) tell you what to check. When present, the input schema (`inputSchema`) describes the answer. A completion message has no next step.

The optional `Incoming route` line shows which exits led here. For example,
`task.success → decision.repair (Revise the draft)` means the run took the `success` exit from
`task`, then the `decision` node automatically sent the draft back for revision. If the route
and instruction explain the work, continue without polling the run or loading its history.
The route contains no previous answers and grants no permission.

A new transition can include a short label. Reading a saved instruction preserves its route.
When Moira rebuilds an instruction after recovery, it can show recorded node IDs and exits
without labels. A simple sequence or an unverified route may have no line. An embedded child
does not inherit the parent's route.
If the sequence of transitions exceeds 500 characters, Moira drops the labels and omits the
line if the node IDs and exits alone still exceed the limit.

Workflow authors can insert the relevant result directly into the instruction, for example
`{{task.report}}` for a report path. An omitted field can retain a value from an earlier visit.
Require the field on every pass or explicitly clear it when it no longer applies.

## Understanding Directives vs Conditions

**directive** = WHAT to do
**completionCondition** = WHEN you're successfully done

Example:

- directive: "Run all project tests"
- completionCondition: "All tests pass (0 failures)"

The agent must:

1. Execute the directive (run tests)
2. Verify the completionCondition is met (check for 0 failures)
3. Only then proceed with `execution({ action: "step", processId, attemptId, input })`

## Input Schema

When `inputSchema` is provided, your response must match the schema exactly.

Example schema:

```json
{
  "type": "object",
  "properties": {
    "result": {
      "type": "string",
      "enum": ["pass", "fail"]
    },
    "evidence": {
      "type": "string"
    }
  },
  "required": ["result", "evidence"]
}
```

Valid response:

```json
{
  "result": "pass",
  "evidence": "All 302 tests passed"
}
```

Submit one object matching the presented schema, with every required property present. It may contain nested objects or arrays when declared. Response keys must be declared even when additionalProperties is true. Global and node-local fields are already combined in the presented schema; callers do not add a separate scope wrapper. Schema validity does not establish that an external action happened: inspect the evidence before reporting completion.

## Navigation Tools

### List Executions

```js
execution({ action: "executions", tags: ["Atlas", "release"] });
```

This returns the first page of your active runs with both `Atlas` and `release`. A note
mentioning Atlas or a tag like `atlas` or `Atlas-next` cannot satisfy the `Atlas` filter.
Each result includes status, workflow ID, tags and any note. Use `tags: []` to remove the
tag filter and `limit` and `offset` for additional pages.

### Get Current Step

Resume workflow after interruption:

```js
execution({ action: "current_step", executionId: "abc-123" });
```

Returns the current agent-facing step presentation without advancing the workflow, including the
Process ID, Step attempt ID, directive, success criteria, and input schema when present. Applicable child-workflow,
system-reminder, and teleport context is included as well.

For an unchanged `lock` request, `current_step` shows the original question and its current
status without sending another message. If you see `Approved request` and may proceed, use the
displayed Step attempt ID with `input: {}`. An exact replay of a completed `step` still returns
its saved result, which may show the earlier wait.

The child list reflects the time the step was presented. A listed child may already have finished.
Reuse a verified result. If you only need the child's status or parent, use `execution_context`
with its Process ID and `metadataOnly: true`. Check `displayStatus`, `stopReason` or
`parentExecutionId` as needed. Status alone cannot establish the outcome. If it is unknown,
recover the actual result from that run before assigning the work again.

When a child finishes, resume the active parent with its current instruction and Step attempt ID.
Read the parent's `current_step` if either is missing or uncertain.

### Get Full Context

```js
execution({ action: "execution_context", executionId: "abc-123" });
```

By default, `execution_context` returns the full context. Use it to check `awaitingUser`,
inspect variables and node states, or investigate an error or interrupted operation.
It includes the execution `revision` and separate revisions for the task name, tags, parent link,
context and reminders. Use `progress` for the recorded route.

### Read revisions for a change

To rename a task, edit tags, change a parent link or stop a run, check your authority
and use the selected run's `executionId` to get revisions without loading variables or node states.

```js
execution({ action: "execution_context", executionId, metadataOnly: true });
```

Check the run and pass its `revision` as `expectedRevision`. For `update-task-title`, also pass
`metadataRevisions.taskIdentity` as `expectedTaskIdentityRevision`. For `set-parent`, read the
child's metadata and pass `metadataRevisions.parent` as `expectedParentRevision`. Set
`parentExecutionId` to the Process ID of another running workflow you own or `"none"` to detach.

To replace `release` with `review` on the run above, first check that the response (`current`)
shows `["Atlas", "release"]` in `tags`. Send the full set you want to keep.

```js
execution({
  action: "update-tags",
  executionId,
  tags: ["Atlas", "review"],
  expectedRevision: current.revision,
  expectedTagsRevision: current.metadataRevisions.tags,
});
```

Here `tags: []` clears all saved tags on this run. After a conflict or lost reply,
[check the saved tags before retrying](/docs/integration/troubleshooting/#a-tag-update-conflicts-or-the-reply-is-lost).

Successful changes to the name, tags, parent link or reminders return the updated target revision
and preserve the step revision.

### Follow-up reminders

If the user asks you to act when a running workflow finishes, use `add-reminder` on that run.
If the user revises or withdraws the request, use `update-reminder` or `remove-reminder`
with the reminder ID.
Take both current revisions from `execution({ action: "reminders", executionId })` or a
successful reminder change. Pass `revision` as `expectedRevision` and `remindersRevision` as
`expectedRemindersRevision`. No separate context read is needed.

Moira lists active reminders automatically under **NEXT REQUESTED ACTIONS** on successful
completion. Skip the routine lookup before finishing. Before taking an external action, verify
that the request still applies and you have permission to act. A saved reminder grants no authority.

## Naming the task

At intake, save the actual task name before submitting the step. If you lack the current
revisions for this change, read `execution_context` with `metadataOnly: true`.

```javascript
execution({
  action: "update-task-title",
  executionId,
  taskTitle: "Implement authentication",
  expectedRevision: current.revision,
  expectedTaskIdentityRevision: current.metadataRevisions.taskIdentity,
});
```

`current` is the execution-context result. Apply the [task-name contract](/docs/concepts/workflows/#execution-task-name)
for limits, stale guards and no-op behavior. Rename at an authorized actual scope change;
ordinary progress retains the name and the current step attempt. Notes below remain separate.

## Execution Notes

Use the optional `note` in a new `prepare` request to identify the work. To change it during a step, include `execution_note` with the other required answers only if that step declares it. For a separate note update, use the actual Process ID as `executionId`.

```js
execution({ action: "update-note", executionId, note: "Checking integration" });
```

## When the assignment is in doubt

Fix defects and revise the technical approach in the same run while the goal holds. If evidence
challenges the goal, a requirement or feasibility, keep the step open and pause dependent work and
delivery. Check the original decisions. Explain the conflict, evidence, consequences, options and
your recommendation. Refer only the disputed choice to an available parent authorized to decide it.
A parent link alone grants no authority. If no such parent is available or the user reserved the
choice, ask the user. Never create a parent just to ask.

Record the answer and its source, update the affected assignment, decisions and reminders, and
continue the same run if still authorized. Preserve useful work. Do not raise the same issue again
without new evidence.

When planning each part, consider whether a prototype would clarify a decision, especially for
visuals, motion or interaction. If so, propose what to show and where to stop. Wait for explicit
user approval before building it, even in autonomous mode. If the user already requested that
prototype, do not ask again. Declining the prototype leaves the main task in place.

## Waiting for the User

Use the current instructions and any answer that still applies. If you still need the user's
decision, ask once in chat, where the user answers. If an open question or a step waiting for
the user (`humanGate`) already covers the decision, keep that wait. Read `awaitingUser` in the
relevant run's `execution_context` only if you're unsure whether a question is open.

Opening a question with `await-user` queues a notification.
Check that the audience and configured channels are authorized
for the question, choices, title and run link. If the user prohibited external messages or
you lack permission, ask only in chat. For example, if the user requested a local review
without notifications, clarify the scope in chat and leave the dependent work on hold.

For a new, authorized notification, call `await-user` once on one run. For a decision shared
by a parent and child, use the parent unless the workflow assigns the question to the child.
Without an available parent authorized to ask, use the current run.
Leave the other run on its step. For example,
if both runs need the same release target and the parent handles the question, use its Process ID.

```js
execution({
  action: "await-user",
  executionId: parentExecutionId,
  question: "Which environment should the release go to?",
  options: ["staging", "production"],
});
```

Moira shows the question and choices on the selected run and marks it as waiting for the user.
It queues a notification with the question and a link to that run for the user's configured
channels. Calling `await-user` on both runs queues two notifications, even with a single
channel. The ten-minute pause between notifications about agent questions applies only
within the same run.

Ask separately for independent decisions, even if the wording matches.
Wait for the first answer before asking another question
on that run because a new question replaces the open one. `question` accepts up to 500 characters
and `options` up to four choices.

After the answer, you can clear the question with
`execution({ action: "await-user", executionId, resolve: true })` using the same `executionId`.
The question also clears when you submit your next step, set a variable with `set-variable`
or the run leaves the step. Raising or clearing a question preserves the step revision and
the current Step attempt.

## Stopping a Workflow

When the user cancels the run or asks to continue outside it, read its `revision` with
`execution({ action: "execution_context", executionId, metadataOnly: true })`. Use that response
as `current` to stop the run you own.

```js
execution({
  action: "stop-execution",
  executionId,
  expectedRevision: current.revision,
  reason: "The user cancelled this workflow and asked to continue directly.",
});
```

Use the actual returned revision. The reason is required and contains 1–500 characters after
trimming. Stopping permanently ends the run, records `stopReason`, clears its waits and advances
the revision once; it does not certify successful task completion. Do not invent step results to
finish a cancelled workflow. If an execution operation, including recovery or a run-page answer,
is still in progress, stopping is refused:
wait for it to finish and read the context again. A stale revision or an already finished run is
also refused. After a lost response, repeat the original revision and reason to receive the same
stopped result without another change. Stopped runs do not match the default active overview;
use **Stopped** or **All** to find them and choose **All time** for older runs. A stopped ancestor
can remain as labelled context for an eligible child. Their active child runs continue independently.
The web UI's owner stop controls use the same guarded operation. Read `stopCapability` as an advisory
snapshot; the stored mutation repeats ownership, revision and executing-operation checks.

## Finding Workflows

### List the First Page

```json
workflow({ action: "list" })
```

### Search by Name

```json
workflow({ action: "list", search: "test" })
```

### Filter by Visibility

```json
workflow({ action: "list", visibility: "public", limit: 10 })
```

## Reading and changing definitions

For `list`, `total` counts the whole filtered query. Follow the returned `nextOffset` rather than
inferring the next page from its length; `nextOffset: null` ends the listing. Filters apply together.

`workflow` (`get`) returns metadata, variable registry, runtime policy, progress and reminder definitions
as well as structure. `includeNodes: false` omits only node definitions; `includeValidation: false`
omits only validation results. Use `list-nodes`, `get-nodes` or `analyze-variables` for a focused read.
Mutations validate the complete resulting graph before saving; a rejected mutation is not partly
applied. Moving a node changes array order, not its connections. Cloning requires an existing source
and an unused target ID. Node search supports bounded RE2-compatible expressions and falls back to
case-insensitive literal matching for invalid or unsupported patterns. Visibility, access grants
and invites require the appropriate owner authority.

Reconciliation compares the previous bundled definition, current database definition and incoming
image definition. Status is available to agents; full candidates and resolution require an
administrator. Resolve semantic conflicts through Workflow Management Flow, not mechanical JSON merging.

## Settings

Read one exact `key`, one `category`, or all accessible settings; do not combine key and category.
`list` returns currently available definitions, not stored values. Definitions come from the database
and installed extension manifests. Administrator-only definitions and values remain hidden from
other users. Database secrets return `[encrypted]`; extension secrets return a dotted mask with
the last four characters. A mask is not a value to write back.

Writing requires an existing definition and obeys its type, JSON Schema and built-in numeric bounds,
administrator restrictions and encryption policy.
Structured JSON must survive serialization and reading without data loss or coercion. Extension
defaults pass the same type/schema checks before a manifest is accepted. Removing an extension
hides its definitions but retains user values for reinstallation.

When you save a Telegram bot token, Moira tries to register the webhook that receives approval
button presses. A successful save does not confirm registration. Use the PIN supplied by the
user for the pending request if the button is unavailable. Get the owner's permission before
saving the token again to retry registration.

For workflow JSON import/export use `workflow` actions `upload` and `download` for short-lived
grants; upload uses multipart field `workflow`. Ordinary definition reads and mutations use the
other `workflow` actions.

## Common Patterns

### Resume After Interruption

Resolve outstanding operations first. If the current instruction or attempt is missing or
uncertain, request it on the original run. Use `executions` to find its Process ID if needed.

```js
execution({ action: "current_step", executionId });
```

Check completed work before answering. For routine continuation, use
the current step, agreed assignment and relevant materials. At intake, planning, revision or
independent review, and whenever evidence is missing or contradictory, return to the original
request and later decisions. Keep obligations that a summary omitted.

If the assignment grows too large, the developer proposes
[independent parts](/docs/patterns/process-revision/#splitting-a-program-into-independent-parts).
Unless already agreed, the calling agent asks the user to approve the split and how to coordinate
it, even in autonomous mode. If approved, the caller preserves existing links, can create a suitable
parent if needed and keeps the same Software Development Flow (SDF) run for the first part.
If declined, keep the full scope in that run. Follow the active workflow's required steps.
For a coordination example, see [Product Orchestrator](/docs/reference/workflows/product-orchestrator/).

### Workflow version changes

On `GUIDANCE_UPDATE_REQUIRED`, stay on the same run. Moira shows the previous and current
workflow versions in `current_step` and blocks a new `step` before it runs, even if you submit
an earlier answer directly. This also applies to teleports and answers from the run page.
The Step attempt stays available for a compatible step.

Moira compares the active version with the last acknowledged version or, initially, the
launch version. You do not need to track versions. If neither baseline is known or an edit
keeps the same version, Moira cannot detect a change.

[Refresh all guides downloaded for this run](/docs/reference/materialize/#refresh-guidance-after-a-version-change).
Use a fresh link from `current_step` if available. If any destination file exists
or a transfer was interrupted, extract into a new empty directory. Preserve edits and never
copy a starter template over completed work. If the pause is incompatible and no fresh link is available, include the current step
when looking up guides. For all guides without a fresh archive, use `workflow`
actions `list-nodes`, `get-node` and `get-variable` to read the current sources. If anything
is missing or unresolved, report the gap and leave the update unconfirmed.

Read the parts needed now. Moira cannot inspect or update your local files. Only the owner
of the active run with access to the workflow can confirm the refresh. After updating the guides, call
`execution` separately with the Process ID and the active version from the notice. This example
assumes a change from `1.0.0` to `2.0.0`.

```js
execution({ action: "acknowledge-guidance", executionId, guidanceVersion: "2.0.0" });
```

If the action is missing, [reconnect the MCP client](/docs/integration/mcp-clients/#static-catalog-refresh)
and reload the tools. If the reply is lost, repeat the same acknowledgement. A successful
`changed: false` means that version is already current for this run. Acknowledgement preserves
the launch version and leaves the step unanswered. Read `current_step` again to continue.
Never add `guidanceVersion` to `step`.

Moira rejects a stale version. Read `current_step` again. If the version changed, refresh the guides and acknowledge
the version from the latest notice. Otherwise follow the returned instruction or
[diagnose an incompatible step](/docs/integration/troubleshooting/#current_presentation_stale).
Reuse guides for the same version unless they are missing or stale.

## Validation Errors

If `execution({ action: "step", processId, attemptId, input })` returns validation error, check:

1. **Field names** - Must match schema exactly (case sensitive)
2. **Required fields** - All required properties must be present
3. **Data types** - String vs number vs boolean must match
4. **Enum values** - Must be one of allowed values

### Interrupted requests and attempt errors

After a lost step response, repeat the complete original request at most once. Keep `processId`, `attemptId`,
`input` and `teleportTo` exactly as sent, leaving omitted fields absent. If you lack the full
request, inspect the run without guessing or redoing the work. A stored result can predate a
version change. If you need the live instruction after replay, read `current_step`.

- `ATTEMPT_PROCESSING` means the request is still in progress. Repeat that exact request. For
  `execute`, use the original `startAttemptId`.
- On `ATTEMPT_STALE`, automatically read `current_step` and handle any required guidance update. Check the
  current task, schema and intent. Use only the current Step attempt ID, even if unchanged.
  Preserve newer answers. On `CURRENT_PRESENTATION_STALE`, diagnose without retrying.
- On `ATTEMPT_CONFLICT`, discard the rejected request and read `current_step` automatically. For a
  new attempt, follow the returned directive and input schema. For the same attempt, retry only
  as directed and only with the full original request.
- If a step-level `ATTEMPT_INVALID_OR_EXPIRED` directs you to `current_step`, read it automatically
  and discard the unavailable attempt. This does not apply to a start.
- On `ATTEMPT_OUTCOME_UNKNOWN`, inspect `current_step`. If it offers a retry of the unknown step,
  submit the exact original request at most once. Moira refuses if it cannot establish safety.
  After a refusal, inspect the execution and any external effects. Do not retry or bypass the
  refusal with `recover`. For an unknown start, inspect its reserved Process ID and external
  effects without repeating `execute`. The owner can retire a blocked start with
  `execution({ action: "cancel-execution", executionId, expectedRevision })` using its current revision.

A write made on a revision that is no longer current — a reminder, parent, context or cancellation
whose `expectedRevision` or target revision is older than the stored one, or a message that says
"reload" or "is stale" — is rejected before anything is written. Re-read that state (`reminders`,
`variables`, `execution_context`, or the workflow for a workflow revision). Reconcile the intended
change with the new state before using its revisions; stale guards do not authorize replacing concurrent work.

When an error carries an `AGENT INSTRUCTIONS` section, follow it. It tells you to stop only where a
person is needed: missing permission, an authentication or connection problem you cannot resolve, a
workflow that does not exist, or an effect that may already have happened. Any other error — an
invalid input, a missing execution, an error with no specific instructions — is yours to resolve:
diagnose it with `help`, `execution` (`diagnose`, `current_step`, `execution_context`) and `workflow` (`list`),
fix what lies within your task, and ask the user only for a decision, permission, credential or fact
you cannot obtain yourself.

## Related Documentation

- [MCP Tools Reference](/docs/reference/tools/) - Full tool documentation
- [Agent Instructions](/docs/integration/agent-instructions/) - System prompt
- [Troubleshooting](/docs/integration/troubleshooting/) - Common issues
