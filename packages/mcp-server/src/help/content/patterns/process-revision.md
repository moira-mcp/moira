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
current presentation. Its `hint` is appended to every step of the
run, which makes the hint the place to state both when the jump is legitimate and when it is abuse.
The abuse boundary is the important half — a failing check, a flaky test, an unwelcome review
finding or a task that is merely hard belong to their repair owners, not to a process change.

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
`current_task` exists. Before intake has established that position, the workflow delivers the
guide again and returns to checklist intake. With an accepted list, it recalculates the length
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

## Related

- [Replan Pattern](/docs/patterns/replan/) - the plan-shaped case with its concrete routes
- [Operating Mode](/docs/patterns/operating-mode/) - what a revision must still pass through in each mode
- [Validation Loop](/docs/patterns/validation-loop/) - the ordinary review a revision re-enters
- [Anti-Patterns](/docs/patterns/anti-patterns/) - state and machinery a revision must not add
