---
description: "Restore the original Moira execution and continue its current step"
---

# Resume workflow

Use an execution ID already known from the task or `$ARGUMENTS`. Otherwise inspect the task's
locally ignored `agent_temp_files_local/moira-ws/` workspace for its `process-id.txt`, then use
`execution` with `action: "executions"` to reconcile available runs if necessary. Compare task and
repository context before choosing; ask when several candidates remain genuinely ambiguous.
An absent local file or one missing list page is not proof that the original run disappeared.

Call `execution` with `action: "current_step"` and the original `executionId`. Inspect
`execution_context` when saved variables, ownership, status or pending effects matter. Reconcile pending effects before continuing.

On a version notice, [refresh the guides](../docs/reference/execution.md#keeping-downloaded-guidance-current)
without overwriting working records. Only after installing the current guides and reading the
applicable topics, call `execution({ action: "acknowledge-guidance", executionId, guidanceVersion })`
with the version in the notice. Read `current_step` again. Confirmation alone cannot repair an
incompatible pause.

Use the current returned `attemptId`. Verify existing artifacts against the completion condition
and finish only the missing work before calling `execution` with `action: "step"` and the required
answer. Never submit an archived presentation.

For an unavailable or stale attempt, refresh the current presentation as directed. For a genuinely
blocked execution, use the [diagnosis and recovery contract](../docs/reference/execution.md#diagnosis-and-recovery).
Do not recover a healthy run, invent missing persisted state, replay an unknown external mutation
or replace an errored run with another start. A completed or stopped execution stays terminal.
Report unresolved access or original-outcome uncertainty without pretending it was resolved.

Read the [Agent Guide](../packages/mcp-server/src/help/content/integration/agent-guide.md) for
start/step receipt rules. Use the configured client's actual `execution` tool instead of guessing a host-specific prefix. Preserve the selected identity and its existing workspace.
