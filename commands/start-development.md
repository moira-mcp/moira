---
description: "Start the available Software Development Flow in Moira"
---

# Start development

Use the configured Moira MCP connection and its current tool names. Read the repository's
contribution and issue-coordination contract. Check the current branch and working tree without
discarding unrelated work. Continue a matching active development execution rather than starting
a second lifecycle for the same implementation.

Discover the current executable `software-development-flow` through `workflow({ action: "list" })`.
Select the exact authorized workflow identity returned by discovery. Do not hardcode a version or substitute a
different owner's flow. If it is unavailable, report that fact rather than creating or publishing it.

Use `execution` with `action: "prepare"`, the selected `workflowId` and an explicit intended
`parentExecutionId` (or `"none"` for a new top-level task). Pass task context only through fields
supported by the current tool contract. Then call `execution` with `action: "execute"` and the exact
returned `startAttemptId`. If execute loses its response, collect that same start attempt.
A new preparation requests a separate execution. If the outcome is explicitly unknown, inspect
the reserved process and resolve the uncertainty before retrying.

Start before requirements analysis and planning. Keep one run for a coherent change. If planning
reveals independent outcomes, propose boundaries and wait for the user's decision before splitting.
The caller can organize approved parts under an existing or new parent and retain the active run.
Get specific approval before building a proposed prototype, even in autonomous mode.

Preserve the returned process identity in the project's locally ignored agent workspace. Execute
the presented directive and its completion condition, then send the required answer through
`execution({ action: "step", processId, attemptId, input })` for that presentation.
Follow the existing [Agent Guide](../packages/mcp-server/src/help/content/integration/agent-guide.md)
for continuation and uncertainty. Do not simulate evidence or add commit, publication or deployment
effects beyond the selected workflow and the user's authorization. `$ARGUMENTS` supplies task context.
