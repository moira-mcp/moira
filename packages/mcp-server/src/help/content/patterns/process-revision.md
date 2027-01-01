---
title: Process Revision Pattern
description: Let a running workflow change the contract it carries for its own work — a plan, a checklist, a corpus, acceptance criteria
---

A workflow often carries a contract for its own process: a plan it will execute, a checklist it will
walk, a corpus it will study, the criteria it will accept. Reality argues with that contract halfway
through — an item turns out obsolete, a requirement appears that invalidates the agreed approach, an
executed step makes the remaining work wrong. This pattern gives the executing agent a legitimate way
to change the contract from inside the run, at the moment it sees the problem, instead of finishing a
process it already knows is wrong. Changing a plan is the best-known case, not the whole pattern.

## Structure

```mermaid
flowchart LR
    A[Work in progress] -.->|step teleportTo| T[teleport entry]
    T --> O[Revision owner]
    O --> R[Existing loop node]
    R --> A
```

The three parts are an entry, an owner, and a re-entry.

The fragments below simplify `moira/todo-list`. Its `variableRegistry` declares the checklist
(`tasks`), its length (`total_tasks`), the current position (`current_task`, starting at 1),
the array index (`projection_index`) and two progress summaries. When preparing a task, the
engine sets `projection_index = current_task - 1`. That index also counts the completed items.

## 1. The entry is a teleport

A `teleport` node has no ordinary incoming connections, so no route walks into it: an agent reaches
it only with `execution({ action: "step", processId, attemptId, teleportTo: "..." })`, using the attempt ID from the
current presentation. Check the available jumps. An active lock still requires approval.
Use `hint` to say which premise must change. A check or review can invalidate that premise.
Use its [replan route](/docs/patterns/replan/) when available. If the plan still holds, leave
the correction with its owner.

```json
{
  "id": "teleport-revise-tasks",
  "type": "teleport",
  "hint": "Revise an accepted checklist only when it misstates the remaining work or its order. Report blockers and stay on the blocked task.",
  "directive": "Return {} before checklist acceptance or to abandon the jump. Otherwise verify authority for the change. Before removing all remaining work, obtain a positive independent review of the entire current assignment against the original decisions and changes. Hold if unresolved. Return the whole revised checklist and both progress summaries. Keep completed items exactly as written and in place.",
  "completionCondition": "The jump was abandoned or the revision preserves completed work and accounts for all remaining obligations, with independent confirmation of the whole result before closing.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {},
    "globalInputs": ["progress_checklist_outcome", "progress_execution_outcome", "tasks"],
    "oneOf": [
      { "maxProperties": 0 },
      { "required": ["progress_checklist_outcome", "progress_execution_outcome", "tasks"] }
    ],
    "xPreservePlanPrefix": {
      "planProperty": "tasks",
      "boundaryContextProperty": "projection_index"
    }
  },
  "connections": { "success": "check-revision-basis" }
}
```

## 2. The owner re-collects the contract as typed globals

The engine validates the revised list against the same registry schema used at intake.
In Todo List the teleport itself owns the revision. The agent submits the whole list with
`progress_checklist_outcome` explaining what changed and why, and `progress_execution_outcome`
giving the latest completed result that still holds, or `Pending`. Omit `resume_from_task`.
The simplified schema omits this field. Todo List accepts it from older clients and ignores it.

When the revision is substantive work with its own artifact,
the owner is the node the teleport lands on, and the teleport only justifies the change. That is the
shape in `moira/quick-task`, where `teleport-replan` states why the approved plan no longer fits and
lands on the existing `revise-plan`, which publishes the next immutable plan iteration.

:::caution
Omit `input` when jumping. Answer the teleport's own directive on the next step. In Todo List,
submit `{}` there if you jumped by mistake or the checklist has yet to be accepted.
:::

## 3. The re-entry is an existing node

Reuse the workflow's ordinary checks. In Todo List, `check-revision-basis` checks whether
`current_task` exists. Before intake has established that position, the workflow presents the
guide bundle again and returns to checklist intake. Preserve any installed files and working records.
With an accepted list, it recalculates the length
and returns to `check-tasks-remaining`. An empty answer leaves the current task in place.

In `moira/quick-task` the revised plan returns to `plan-review` and, in interactive mode,
goes through user approval again before execution.

## Two invariants

**The engine recomputes derived state.** If the agent returns both a new list and its length,
the two can disagree. Let an `expression` node calculate the length from the list.

```json
{
  "id": "derive-revised-plan-state",
  "type": "expression",
  "expressions": ["total_tasks = tasks.length"],
  "connections": { "default": "check-tasks-remaining" }
}
```

**Preserve completed work and define where to resume.** When position identifies a task,
`xPreservePlanPrefix` rejects a revision that changes or removes any completed item, including
its expected result. The agent checks the reason and authority for removing or replacing unfinished
work. Editing the list does not stop a child run or undo its actions.

After task 1 of 3, Todo List keeps `current_task` at 2. If you swap the remaining items, the
former third item runs next. If the caller withdraws both remaining tasks, first have an independent
reviewer compare the whole current result with the original assignment and its amendments. Hold
until the reviewer confirms fulfillment. Then submit the unchanged first item alone. Position 2
now exceeds the list length, so the final notification follows without another pause.

## Why not an API that sets variables directly

The platform supports policy-controlled `execution` (`set-variable`): it requires a declared registry variable, explicit external-write policy for the current paused step, current execution/context revisions and a schema-valid value, and records the adjustment. It is not an unrestricted bypass. For substantive plan or checklist revision, prefer the authored teleport/owner route: it preserves reasoning, dependent-state derivation and required review/approval. An allowed single-variable edit alone does not perform that process.

## When a workflow needs this

A workflow needs the pattern when it carries a contract for its own process that the agent can
discover to be wrong while executing it. A workflow whose only state is the current step does not.

## Cross-cutting requirements

When an example may apply to several outcomes, check the original request, later decisions,
project rules and comparable behavior, including contrary cases. Distinguish a user decision
from a project obligation and your own inference. Resolve material conflicts before acting.

Record the source, meaning, scope and exceptions once under **Cross-cutting requirements**
in the current plan. Without a plan, use the task or step input. Keep stable guidance separate.
Give each affected worker the local consequence, how to observe it and access to the source.
One sentence can suffice.

Suppose the owner changes the definition of an active customer to exclude trial accounts.
Recheck the accepted selection, the calculation in progress and the planned chart. Preserve
valid work, correct affected results and remove superseded instructions before the next action.
After a pause, repair or replan, check the actual assignment a new worker receives. Have the
independent reviewer compare the original decisions and project sources with the selected rows,
total and chart label together. A correct total under an obsolete label can still mislead.

## Splitting a program into independent parts

A request to add invitations might grow to include importing an organization and managing
roles. Could the owner accept one outcome and send another back? If so, consider separate
parts. Keep changes together if separating them would expose another organization's data or
restore revoked access. Use the same criterion when revising a plan. File counts and elapsed time
tell you little about this boundary.

### When the plan controls the work

A loop revisits a decision. A displayed list can describe one build. Use a program when
several results need separate acceptance and coordination. Research or a design decision
can be an outcome in its own right. One small result needs no program.

Use the same current plan to select the next eligible part, bind its assignment to the
executor and result, and determine what remains. Count each acceptance once. A completed
child, supporting study or repeated visit cannot close a larger assignment on its own.
Block final acceptance while required work remains or the plan is unknown. Once complete,
assess the whole against the original goal, including the connections between parts.

Bind progress and authorized notices to that same state. Check the plan, current part,
accepted work, remainder and whose answer is needed during a long wait, after a return
and on resumption. For example, if the owner declines a proposed prototype after accepting
a study, keep the study accepted. Drop the prototype without starting or counting it.
The next required part must still be visible and govern what starts.

Choose events the owner needs, such as plan readiness, a change of part with the remaining
work, a decision, a blocker and the outcome. Check the first authorized notice on each
applicable route. Give each question one owner across runs and keep private details out of
messages. Verify delivery separately when it matters.

### Starting with one development run

A single fix, such as making a retried invitation safe, can stay in one Software Development
Flow (SDF). If planning or replanning reveals several independent outcomes, the developer
proposes the boundaries, the first result and what remains. The calling agent owns the split.
For standalone work that is the agent who took the request.

Unless already agreed, ask the user to approve the split and how to coordinate it, even in
autonomous mode. On refusal, keep the full assignment in the same run. On approval, preserve
the entire program, completed work and useful partial work. Revise the current assignment
through its supported route. Keep the existing SDF for the first part.

Use the existing parent if appropriate. The caller may also create one. Consider Todo List
for known outcomes, Robust Task for investigation and revision, or the optional Product Orchestrator
for product decisions. Check the available definitions and follow their actual gates. A parent
link records a relationship. It cannot change an installed workflow's contract.

When linking a standalone run, check that the intended parent is active, belongs to the same
owner and would not create a cycle. To get the child's current link and revisions, call
`execution({ action: "execution_context", executionId: childId, metadataOnly: true })`.
Use the result as `child`. If `child.parentExecutionId` already names a parent, preserve the
link and resolve any conflict before changing it. For an unlinked child, pass both revisions
from that same read.

```js
execution({
  action: "set-parent",
  executionId: childId,
  parentExecutionId: parentId,
  expectedRevision: child.revision,
  expectedParentRevision: child.metadataRevisions.parent,
});
```

Check `parentExecutionId` in the `set-parent` result. After a conflict or lost response,
repeat the child's metadata read and establish what happened before acting again.
If a required revision is unavailable, keep the affected work open.

### Designing a handoff

When designing a program with product acceptance between development cycles, give the developer one
useful outcome at a time. A coordinator such as Product Orchestrator retains the full request.
For each implementation, the worker [chooses a public development workflow](/docs/reference/workflows/product-orchestrator/#collect-the-result).
The coordinator waits for that run to finish, judges the result and decides what can proceed.
The first assignment should make sense on its own.

> An invited teammate can open one email link, join the intended organization as a reader
> and see it in their account. Stop when this works on the existing sign-in path. Retrying
> the link must not duplicate membership or restore a revoked role. Leave bulk invitations,
> other roles and a new sign-in screen for separate decisions.

The developer owns implementation, failure handling, engineering review and any authorized
local closure for that part. Fix a broken link in the same run. If the organization forbids
email links, pause dependent work and delivery. Describe the evidence, impact, options and
recommendation. Resolve the disputed premise with its authorized owner or
[ask the user once](/docs/integration/agent-guide/#waiting-for-the-user). Keep the run open,
revise the affected assignment and resume it. A technical plan change can stay local.
Resolve only the disputed decision here. Product acceptance follows the completed SDF in this design.

Before each part or material revision, assess whether a prototype would settle a real choice.
Retry handling may need none. To assess a swipe gesture, propose one working interaction,
its stopping point, extra effort and what will carry forward. Wait for explicit user consent
even in autonomous mode. Respect a decision already made for this demonstration. Refusal
leaves the main task intact. Consent does not extend to another prototype or release.
Show the agreed result. Reuse an accepted screen or interaction directly. To assess discovery,
give a fresh participant only the goal and product. Preserve their first observations before
sharing any hints. Have a separate reviewer inspect the full interaction with its requirements.

### Continuing without duplicating work

The coordinator checks the original assignment, actual run and latest decision before
preparing another child, including after a pause.

| Situation                                             | Next action                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Work is active, a link is missing or a reply was lost | Locate the run and collect the original operation. Do not start a replacement.                                                                                |
| Development ended                                     | Verify the assignment, actual outcome and limits. A stop or technical failure cannot establish readiness. Judge the finished result against its intended use. |
| Evidence is missing                                   | Inspect the existing result. If the link opens, check whether the teammate can identify the organization.                                                     |
| A part is accepted                                    | Carry it forward. Give the next cycle only the new outcome and affected connections.                                                                          |
| A defect emerges after closure                        | Keep the closed run. Assign only the confirmed gap and its consequences to another SDF if code is needed.                                                     |
| A premise changes                                     | Preserve the original decision. Revisit dependent work, evidence, approvals and notifications.                                                                |
| A → B → A with no new grounds                         | Before another preparation, halt retries. State the cause, remaining work, decision owner and condition for resuming. Keep delivery on hold.                  |

For example, after accepting invitations, add role management. If the role policy changes,
reconsider the invitation's default role and any queued notices. Keep the accepted sign-in
path where the evidence still holds. If the teammate cannot tell which organization they joined,
the engineering checks may pass while the product result remains limited. Finally check the whole journey, including what happens
when someone retries an invitation after access is revoked. Use existing observations where
permitted. Honor required repeats and independent judgments.

Even with a technical pass, an unresolved product limitation blocks dependent work and delivery.
This includes opening a pull request in autonomous mode. Before each external action, confirm
acceptance and current permission for its exact scope. For a staged release, check the entire
version intended for that audience, including how its parts work together. The final review
still covers the whole program. An earlier receipt or reminder cannot authorize a release.

## Related

- [Replan Pattern](/docs/patterns/replan/) - the plan-shaped case with its concrete routes
- [Operating Mode](/docs/patterns/operating-mode/) - what a revision must still pass through in each mode
- [Validation Loop](/docs/patterns/validation-loop/) - the ordinary review a revision re-enters
- [Anti-Patterns](/docs/patterns/anti-patterns/) - state and machinery a revision must not add
