---
title: Materialize Files
description: Download registry-backed files as a tar archive or deliver them into agent context
---

A `materialize` node delivers workflow-authored files to the agent filesystem, keeping their rendered
bodies out of the step response. Moira issues a short-lived archive command, pauses the execution,
and advances only after the agent submits an empty completion. A host that cannot run that command
delivers through the context fallback described below and completes the step the same way.

Use this node for stable files owned by the workflow definition, such as instructions, standards,
or empty directory skeletons. Files whose contents depend on the agent's analysis remain the
responsibility of the agent-directive that produces them.

## Define the node

Store reusable text in a string entry of `variableRegistry`, then reference it with `from`:

This is a declaration fragment. The containing graph must also declare and establish the trusted string global `workspace_path` before this node, and define its start and connection targets.

```json
{
  "variableRegistry": {
    "workspace_reference": {
      "type": "string",
      "description": "Instructions delivered to the workspace",
      "default": "# Workspace reference\n\nFollow the project contract."
    }
  },
  "nodes": [
    {
      "id": "materialize-workspace",
      "type": "materialize",
      "basePath": "{{workspace_path}}",
      "files": [
        { "path": "reference.md", "from": "workspace_reference" },
        { "path": "plans/.keep", "content": "" }
      ],
      "connections": {
        "success": "work",
        "error": "materialize-failed"
      }
    }
  ]
}
```

| Property              | Required | Contract                                                                                           |
| --------------------- | -------- | -------------------------------------------------------------------------------------------------- |
| `basePath`            | Yes      | Templated destination directory; its rendered value must be non-empty and contain no NUL character |
| `files`               | Yes      | One or more archive entries                                                                        |
| `files[].path`        | Yes      | Templated safe path relative to `basePath`                                                         |
| `files[].from`        | One of   | Name of a string registry entry whose current `default` supplies the file body                     |
| `files[].content`     | One of   | Must be exactly `""`; creates an empty skeleton file                                               |
| `connections.success` | Yes      | Successor after an empty completion input                                                          |
| `connections.error`   | No       | Route for a presentation-time validation, configuration, database, or grant-issuance error         |

Every file must declare exactly one of `from` and `content`. Non-empty inline `content` is rejected;
use one registry entry as the source of truth instead.

## Run the generated command

When the node is presented, Moira renders `basePath` and the path summary, creates a five-minute
grant, and returns a POSIX command with every argument already shell-quoted:

```bash
mkdir -p -- '<basePath>' && curl -sSf -- '<reusable-url>' | tar -x -k -C '<basePath>'
```

Check the listed paths first. For a new destination, run the command as issued. If any path
already exists, or a download or extraction was partial, use the same fresh, empty directory
for both `mkdir` and `tar -C`. Keep the URL unchanged and private. It grants access to the
archive, so never log or share it.

The `-k` option leaves existing files untouched. Even a successful extraction can leave an old
guide in place. From the fresh directory, install missing files and update only the guides,
preserving local edits. For example, update `reference.md` but never replace a completed plan
with a starter template from the same archive. Verify delivery before completing the step
with `input: null` or `input: {}`.

## Refresh guidance after a version change

`GUIDANCE_UPDATE_REQUIRED` in `current_step` or a refused `step` means the workflow version
changed. Moira blocks continuation until you update all guides downloaded for this run and
confirm the active version. Moira cannot inspect or update your local files.

Use a fresh link if `execution({ action: "current_step", executionId })` supplies one.
A changed file list can make the pause incompatible and return `CURRENT_PRESENTATION_STALE`
without a new link. An old link can still deliver the old archive. For any guides outside the
fresh archive, including those at the current step if no link is available, use the `workflowId` from
the notice. The example above maps `reference.md` to `workspace_reference`.

1. Call `workflow({ action: "list-nodes", workflowId, typeFilter: "materialize" })`.
   Use each relevant `nodes[].id` as `nodeId`.
2. Call `workflow({ action: "get-node", workflowId, nodeId: "materialize-workspace" })`.
   Find the guide by `path` in `node.files`. Use its `from` as `variableName`.
3. Call `workflow({ action: "get-variable", workflowId, variableName: "workspace_reference" })`.
   The returned `value` is the current registry source. It may still contain templates.
   If you cannot obtain the complete guidance or resolve required references, leave the run blocked.

Include new topics and changed paths from the current file list. Preserve working files,
including filled templates. Read the sections needed now. Only after the refresh succeeds,
confirm separately with the run's `executionId` and the active version in the notice.
For example, for a change from `1.0.0` to `2.0.0`, call
`execution({ action: "acknowledge-guidance", executionId, guidanceVersion: "2.0.0" })`.
Reconnect the MCP client if the action is missing.

If the reply is lost, repeat the same confirmation. An already confirmed version returns
`changed: false`. A stale version is refused. No further confirmation is needed until the workflow
version changes again.

Confirmation leaves the step unanswered. Read `current_step` again and check that the waiting
step still fits the assignment and saved work. For a stale attempt,
[diagnose the incompatibility](/docs/integration/troubleshooting/#current_presentation_stale).
Use authorized recovery only for a confirmed blocker, at a position where existing work and
prior effects are accounted for. Answer the current step using its current attempt.

## Archive and path contract

On the first download for a grant, the server resolves current registry defaults and authorized
Note and Playbook references, encodes the files as UTF-8 and stores the resulting tar for that
grant. No paired controller or Moira Local installation is required. Concurrent requests and
retries receive the same bytes, even if a workflow author edits a source after the first download.

A grant already assigned to a controller continues to read the original publication from that
controller. Repeating the URL collects the existing operation. If its result is uncertain, use
the same URL to check again. A fresh `current_step` presentation creates a separate grant.

Archive entries contain only paths relative to `basePath`; the destination itself is not included.
Both declared and rendered paths must be normalized, non-empty, relative, and unique. Moira rejects
NUL characters, absolute or backslash-rooted paths, empty segments, and `.` or `..` segments.

Archive delivery has no generic file-count, individual-file or aggregate-byte ceiling.
Available server memory, storage and current grant authority still apply. The separate context
fallback below refuses text sets larger than 256 KiB.

Files are emitted with mode `0644`. The engine validates `basePath`, but it does not confine the
destination to a project directory. Workflow authors must derive it from a trusted workspace path,
and agents must inspect the emitted destination before running the command.

Recovery to a blocked materialize node re-presents delivery on that same node without advancing
it. Delivery resolves current workflow registry defaults into the files; preserved execution
context can still contain an earlier guide. Check the delivered guides before proceeding.
Changing a context variable alone does not refresh files already written on the caller's filesystem.

## Grant and error behavior

The five-minute grant is stored server-side and bound to the user, execution, node and context
revision. Recording a new guidance version changes that revision and invalidates the link. The
execution must still be running and waiting at that same materialize node. The server reauthorizes
every request against those bindings, so the same grant supports repeated downloads during the
absolute five-minute window but stops working immediately after the execution advances. Request
logging redacts the credential from the materialize URL.

| Failure                                                                                                                    | Result                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Invalid node definition, rendered destination, configuration, database access, or grant issuance while presenting the step | Follow `connections.error` when present; otherwise the execution surfaces the error                                                                    |
| Invalid, expired, or incorrectly bound URL                                                                                 | HTTP 401 with `Invalid or expired materialize token`                                                                                                   |
| Invalid rendered archive path, missing registry source, or template failure                                                | HTTP 400 with `Materialize archive could not be generated`                                                                                             |
| Local `curl`, pipe, filesystem, or `tar` failure                                                                           | Unreachable network qualifies for the context fallback; a local filesystem or `tar` failure is a blocker the agent reports without completing the step |
| Context delivery of a set larger than 256 KiB                                                                              | The tool answers with a named refusal and delivers no files                                                                                            |

For grants bound to an existing controller publication, an unavailable controller returns HTTP 503 with `COMMUNICATION_OWNER_UNAVAILABLE`.
An absent, accepted or unconfirmed original receipt returns HTTP 409 with
`COMMUNICATION_OUTCOME_UNCONFIRMED` and `request_id`; repeat the same grant to collect.
A completed owner refusal returns HTTP 422 with its safe code and original `request_id`.
These responses do not prove a file was delivered. Current user/node/context authority is checked
after asynchronous text resolution and again before streaming.

:::caution
`connections.error` cannot catch a download or extraction failure because those operations happen
after the step has already been presented.
:::

## Deliver into the agent's context instead

A host that cannot run a shell command or reach the network in the current turn has a second route:

```text
execution({ action: "materialize", executionId: "<process-id>" })
```

It resolves current authorized workflow text directly, one text block per file headed by that file's
path, and writes nothing to a filesystem. It requires no file owner and does not create or collect
an archive. It takes no grant parameter: the server resolves the
grant of the node's current presentation from the caller's own execution, so the archive URL never
has to travel through the response.

This route spends context, so it is the fallback rather than the default, and the presented directive
says so. Prefer the emitted command whenever the host can run it.

Its authorization is the archive channel's: the same user, the same execution still waiting at that
same node, the same context revision, the same five-minute window. Every refusal answers with one
message that does not say which condition failed, so a refusal never reveals whether an execution
belongs to someone else.

Because the bodies land in a context window rather than on a disk, this route also refuses a set
larger than 256 KiB in total. This is a context-response budget, not an archive quota. It refuses rather than truncating:
a shortened file is indistinguishable from a complete one to the agent reading it, and the emitted
command remains available for a set that large.

Verify delivery before completing the step with `null` or `{}`. Each subsequent reader must
consult the files their directive requires before acting. Context delivery alone cannot satisfy
a requirement for files on disk.

## Apply it in Workflow Management Flow

Workflow Management Flow resolves the workspace once, then materializes its stable bootstrap files
before routing to create or edit work:

```text
get-action-type
  -> materialize-workspace-bootstrap
  -> route-action-type
       | create -> gather-workflow-requirements
       | edit   -> prepare-edit-workflow
```

Its file-delivery declaration, with progress metadata omitted, is:

```json
{
  "id": "materialize-workspace-bootstrap",
  "type": "materialize",
  "basePath": "{{workspace_path}}",
  "files": [
    { "path": "process-id.txt", "from": "workspace_process_id_file" },
    { "path": "reference/engine.md", "from": "workflow_reference_engine" },
    { "path": "reference/design.md", "from": "workflow_reference_design" },
    { "path": "reference/artifacts.md", "from": "workflow_reference_artifacts" },
    { "path": "reference/review-repair.md", "from": "workflow_reference_review_repair" },
    { "path": "reference/validation.md", "from": "workflow_reference_validation" },
    { "path": "reference/authority.md", "from": "workflow_reference_authority" },
    { "path": "reference/patterns.md", "from": "workflow_reference_patterns" },
    { "path": "reference/antipatterns.md", "from": "workflow_reference_antipatterns" },
    { "path": "reference/progress.md", "from": "workflow_reference_progress" },
    { "path": "reference/conversation.md", "from": "workflow_reference_conversation" },
    { "path": "reference/templates/checklist.json", "from": "workflow_template_checklist" },
    { "path": "reference/templates/do-check-redo.json", "from": "workflow_template_do_check_redo" },
    { "path": "reference/templates/approval-gate.json", "from": "workflow_template_approval_gate" },
    { "path": "reference/identity.md", "from": "workflow_reference_identity" },
    { "path": "reference/waiting.md", "from": "workflow_reference_waiting" },
    { "path": "reference/delivery.md", "from": "workflow_reference_delivery" },
    { "path": "reference/state.md", "from": "workflow_reference_state" },
    { "path": "reference/handoffs.md", "from": "workflow_reference_handoffs" },
    { "path": "reference/evidence.md", "from": "workflow_reference_evidence" },
    { "path": "reference/programs.md", "from": "workflow_reference_programs" },
    { "path": "reference/review.md", "from": "workflow_reference_review" },
    { "path": "reference/reporting.md", "from": "workflow_reference_reporting" }
  ],
  "connections": { "success": "route-action-type" }
}
```

`get-action-type` sets `workspace_path`. The `workspace_process_id_file` default is
`{{executionId}}`. Each directive names the relevant topics under `reference/`. For example,
when gathering requirements for a new workflow, read `conversation.md` and `authority.md`.
For delegated work, also consult `programs.md`. When preparing an edit, read `engine.md`,
`artifacts.md` and `authority.md`. Independent design reviewers use `review.md` and
`review-repair.md` alongside the applicable sources.

The author records the requirements once in `workflow-requirements.md` for creation.
The next reader opens that file. The step answer carries the chosen complexity level
without copying the requirements.

## Convert a manual bootstrap

To replace an agent directive that manually writes stable workflow-authored files:

1. Move each stable body into one string `variableRegistry` default.
2. Have an existing early responsibility return the trusted global path used by `basePath`.
3. Insert one `materialize` node after that owner and before the first consumer.
4. Remove only the corresponding static-file instructions from later directives. Keep dynamic file
   creation with the responsibility that determines the content.
5. Validate the workflow and test the emitted command, archive entries, rendered bodies, and the
   success and failure routes.

## Related

- [Nodes](/docs/concepts/nodes/)
- [Workspace Pattern](/docs/patterns/workspace/)
- [Dynamic Files](/docs/patterns/dynamic-files/)
- [Workflow Validation](/docs/reference/validation/)
