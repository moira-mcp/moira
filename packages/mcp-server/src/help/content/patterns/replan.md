---
title: Replan Pattern
description: Revise a multi-step plan mid-execution via teleport, step review, and a coverage check before delivery
---

A workflow that builds a multi-step plan and then executes its items needs a way to change that plan
after execution has started. This is the plan-shaped case of
[Process Revision](/docs/patterns/process-revision/): the same three parts — a jump entry, a revision
owner, a re-entry into the normal loop — applied to a plan. Three situations reach the revision: the
agent sees mid-execution that the plan itself is wrong, a step review invalidates a decision,
or a coverage check before delivery finds requirements the plan never covered.

Choose the return by cause. An architecture reviewer may find that the importer omitted an
agreed duplicate check. Repair it in the same item without asking for plan approval again.
A failing test may show the chosen identifier cannot distinguish two valid rows. If a decision,
boundary, dependency or criterion must change, revise the affected plan first. Preserve valid
work. If evidence alone is missing, obtain it before deciding. After repair, follow the
[checks affected by the change](/docs/patterns/repair-reach/), including all mandatory repeats.

## The routes

```mermaid
flowchart TD
    A[build-plan] --> B[execute-step]
    B --> R[review-step]
    R -->|step ok| B
    R -->|plan must change| U[revise-plan]
    B --> F[validate-requirements-coverage]
    F -->|plan gap| U
    F -->|implementation gap| B
    F -->|covered| D[final review]
    T[teleport-replan] -.when available.-> U
    U --> V[review-plan] --> B
```

One revision owner serves all three routes. Adding a second revision node, or a dispatcher variable
that selects between several of them, duplicates the same contract and lets the copies drift apart.

## Teleport during execution

A `teleport` node is reachable with `execution({ action: "step", processId, attemptId, teleportTo: "teleport-replan" })`,
using the attempt ID from the current presentation. It has no
incoming connections — it is excluded from unreachable-node warnings and cannot be reached through
normal routing. Use an available jump only when the current step lacks a suitable return.
An active lock still requires approval.

```json
{
  "type": "teleport",
  "id": "teleport-replan",
  "hint": "Jump when new facts invalidate the plan and the step has no replan route. Keep local defects with the repair owner.",
  "directive": "You jumped here because the approved plan no longer fits the real work. State plainly what changed and what the plan must become: which units are obsolete, which must be added or reordered, and which completed outcomes stay valid.\n\nKeep every unit already executed at its position: the cursor is unchanged, so preserved positions are what let the run continue instead of repeating finished work. Their evidence entries stay as written.",
  "completionCondition": "The reason the plan no longer fits and the required plan change are stated, with executed units preserved at their positions and their recorded execution evidence left as written",
  "inputSchema": { "type": "object", "properties": {} },
  "connections": { "success": "revise-plan" }
}
```

:::caution
Do NOT provide `input` when teleporting. The teleport node presents its own directive once the
jump lands. Execution context, including the cursor over the plan, is preserved across the jump.
:::

## Step review that finds the plan wrong

When a per-step review concludes that the plan — not just the current step — must change, it routes
to the same revision owner instead of retrying the step:

```json
{
  "type": "condition",
  "id": "route-plan-change",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "review-step.step_scope" },
        "right": "plan"
      },
      "output": "plan"
    }
  ],
  "connections": {
    "plan": "revise-plan",
    "default": "execute-step"
  }
}
```

The `review-step` node declares local `step_scope` with enum `step` / `plan` in inputSchema. No global is needed. These fragments assume their named targets exist in the containing workflow.

## Coverage check before delivery

Check the cause of any gap against the original request and its amendments. Here `execute-step`
resumes the affected item from the finding. The final review checks the whole result before
any separately authorized delivery.

```json
{
  "type": "agent-directive",
  "id": "validate-requirements-coverage",
  "directive": "Compare the current work with the original request and later decisions. Resolve missing evidence before deciding. Return plan if any agreed decision must change, repair if all gaps fit the current plan, or covered if all obligations are met. For a gap identify the item, cause and evidence for the next owner.",
  "completionCondition": "The result accounts for every current requirement and explains the cause of any gap.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "outcome": { "type": "string", "enum": ["plan", "repair", "covered"] },
      "finding": { "type": "string", "minLength": 1 }
    },
    "required": ["outcome"],
    "if": { "properties": { "outcome": { "enum": ["plan", "repair"] } } },
    "then": { "required": ["finding"] }
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "validate-requirements-coverage.outcome" },
        "right": "plan"
      },
      "output": "plan"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "validate-requirements-coverage.outcome" },
        "right": "repair"
      },
      "output": "repair"
    }
  ],
  "connections": {
    "plan": "revise-plan",
    "repair": "execute-step",
    "success": "final-review"
  }
}
```

## What the revision owner must preserve

The owner publishes the new plan and keeps two things true, exactly as the general pattern requires.
Units already executed stay at their positions, so the execution cursor remains meaningful and
finished work is not repeated; their recorded evidence stays as written. The plan length is derived
from the plan the owner just published, not asserted separately, and it becomes authoritative for
execution only after the new plan passes its independent review — and, in interactive mode, the
user's approval.

## Related

- [Process Revision](/docs/patterns/process-revision/) - the general pattern behind these routes
- [Validation Loop](/docs/patterns/validation-loop/) - bounded re-validation around a single node
- [Completeness Self-Review](/docs/patterns/self-review/) - the coverage check before delivery
- [Escalation](/docs/patterns/escalation/) - routing a loop bound to the user
- [Workflow Creation](/docs/guides/workflow-creation/) - plan-item atomicity rules
