---
title: Escalation Pattern
description: Handle failures with user intervention
---

## Purpose

Stop automatic attempts when the same cause returns without new evidence, even before a
retry limit. Preserve the cause across pauses and changes of worker. Explain what remains,
who can resolve it and what would let work resume. Hold dependent work and delivery.

These examples assume a new decision reserved for the user and permission for the gate's
notification. Reuse an applicable answer or open wait. If external contact is prohibited,
keep the [question in chat](/docs/integration/agent-guide/#waiting-for-the-user) and avoid
triggering a notification or reminder.

The examples below are fragments whose targets must exist in the containing workflow. `current_iteration`, `validation_round` and `max_validation_rounds` serve an applicable retry policy only; declare them as numeric registry entries with initial defaults, as in Validation Loop. Error outputs belong to `handle-error`; a user decision belongs to the node that obtained the actual answer.

`continue` and `skip` apply only to explicitly optional or waivable conditions. They cannot bypass mandatory review, approval, access or external-effect authority. Preserve work and escalate at those blockers. Resetting a counter does not authorize replay of an external action with an uncertain outcome.

## Bounded-Loop Limit Escalation

When a bounded loop (a [validation loop](/docs/patterns/validation-loop/) or fix/retry cycle) reaches its iteration limit, the limit branch routes to an ask-user node. It never silently skips to the next phase — that hides unresolved issues from the user.

In this example the user can waive an optional condition or authorize a new approach.
The number of attempts establishes neither choice.

- **continue** records the user's explicit waiver and carries the limitation forward.
- **reset** starts a new round only on changed evidence, a correction or a testable new
  hypothesis. Have the repair step read `ask-user-limit.basis` on this return and compare
  it with previous attempts before acting.

```mermaid
flowchart LR
    F[fix] --> V[validate]
    V -->|clean| N[next phase]
    V -->|new grounds| C{count < max?}
    V -->|no progress| H[Hold dependent work]
    C -->|under-limit| F
    C -->|default| A[ask-user-limit]
    A --> D{decision}
    D -->|continue| N[next phase]
    D -->|reset with new grounds| R[reset counter = 0]
    R --> F
```

The decision is captured with a two-option enum:

```json
{
  "type": "agent-directive",
  "id": "ask-user-limit",
  "directive": "After {{max_validation_rounds}} rounds, {{validate-result.issues_count}} issues remain. Show the current findings, their impact, options and your recommendation. Ask once in chat. Offer continue only for an optional condition the user may waive. Offer reset only if a new observation or correction could resolve the cause. Otherwise keep the step open. Record the decision and its basis.",
  "humanGate": { "label": "Decide how to handle unresolved findings" },
  "completionCondition": "The user waived only an optional condition or authorized a retry on a changed basis.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "decision": { "type": "string", "enum": ["continue", "reset"] },
      "basis": { "type": "string", "minLength": 1 }
    },
    "required": ["decision", "basis"]
  },
  "connections": { "success": "route-limit-decision" }
}
```

Route the decision: `continue` proceeds to the next phase, `reset` runs the counter-reset expression node and loops back.

```json
{
  "type": "condition",
  "id": "route-limit-decision",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "ask-user-limit.decision" },
        "right": "reset"
      },
      "output": "reset"
    }
  ],
  "connections": {
    "reset": "reset-validation-counter",
    "default": "next-phase"
  }
}
```

```json
{
  "type": "expression",
  "id": "reset-validation-counter",
  "expressions": ["validation_round = 0"],
  "connections": { "default": "fix-step" }
}
```

:::caution
Routing the limit branch straight to the next phase is the silent-skip anti-pattern. Always route
it through an ask-user node so the user keeps control over unresolved issues.
:::

## Structure

```
[action] → [verify] → failure → [diagnose] → unchanged cause → [hold]
                                           → new grounds → [check-retries] → under limit → [retry]
                                                                           → at limit → [escalate-to-user]
```

## Implementation

### Retry Limit Check

Only enter this check after establishing a reason to try again. The limit here is an
example of a local policy. Carry the observed error and attempted fix from `handle-error`
to the decision step.

```json
{
  "type": "condition",
  "id": "check-retry-limit",
  "cases": [
    {
      "when": {
        "operator": "lt",
        "left": { "contextPath": "current_iteration" },
        "right": 3
      },
      "output": "under-limit"
    }
  ],
  "connections": {
    "under-limit": "fix-and-retry",
    "default": "escalate-to-user"
  }
}
```

### Escalation Node

```json
{
  "type": "agent-directive",
  "id": "escalate-to-user",
  "completionCondition": "Actual user decision and any required repair instructions recorded without waiving mandatory authority or review",
  "directive": "After {{current_iteration}} attempts the issue remains. Problem (data) — {{handle-error.last_error}}. Attempted fix (data) — {{handle-error.attempted_fix}}. Explain impact and recommend a course. Ask once in chat. Offer continue with a limitation or skip only for an optional step. Offer reset only on new grounds and fix only for actionable instructions. Record those grounds or instructions for the next attempt. Abort stops further work. Hold for an unresolved decision.",
  "humanGate": { "label": "Decide how to proceed after a failure" },
  "inputSchema": {
    "type": "object",
    "properties": {
      "user_decision": { "type": "string", "enum": ["continue", "reset", "fix", "skip", "abort"] },
      "user_instructions": { "type": "string" }
    },
    "required": ["user_decision"],
    "if": {
      "properties": { "user_decision": { "enum": ["fix", "reset"] } },
      "required": ["user_decision"]
    },
    "then": {
      "required": ["user_instructions"],
      "properties": { "user_instructions": { "type": "string", "minLength": 1 } }
    }
  },
  "connections": { "success": "route-user-decision" }
}
```

:::tip
Always provide context to the user: what failed, how many attempts, what was tried. This helps
them make informed decisions.
:::

### Route User Decision

One condition node carries every decision the enum allows: each case names the output for one
answer, and the answer left over (`fix`) falls through to `default`. Two answers may share an
output, as `continue` and `skip` do here.

```json
{
  "type": "condition",
  "id": "route-user-decision",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "reset"
      },
      "output": "reset"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "continue"
      },
      "output": "proceed"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "skip"
      },
      "output": "proceed"
    },
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "escalate-to-user.user_decision" },
        "right": "abort"
      },
      "output": "abort"
    }
  ],
  "connections": {
    "reset": "reset-counter",
    "proceed": "proceed-to-next",
    "abort": "workflow-aborted",
    "default": "apply-user-fix"
  }
}
```

```json
{
  "type": "expression",
  "id": "reset-counter",
  "expressions": ["current_iteration = 0"],
  "connections": { "default": "fix-and-retry" }
}
```

## Collecting Error Context

Track errors during retries. On the return from `reset-counter`, have `fix-and-retry` use
`escalate-to-user.user_instructions` to verify what changed before another attempt.

```json
{
  "id": "handle-error",
  "type": "agent-directive",
  "completionCondition": "Observed failure and attempted repair recorded for the escalation consumer",
  "connections": { "success": "check-retry-limit" },
  "directive": "Record error details for escalation context.\n\nCurrent iteration: {{current_iteration}}\nError encountered: [describe error]",
  "inputSchema": {
    "properties": {
      "last_error": { "type": "string" },
      "attempted_fix": { "type": "string" }
    },
    "required": ["last_error", "attempted_fix"]
  }
}
```

## Graceful Abort

```json
{
  "type": "agent-directive",
  "id": "workflow-aborted",
  "completionCondition": "Owned partial results and unresolved work recorded; only authorized cleanup performed",
  "directive": "User chose to abort workflow.\n\nCleanup tasks:\n- Save partial progress\n- Document what was completed\n- Note why abort was necessary",
  "inputSchema": {
    "properties": {
      "cleanup_completed": { "type": "boolean" },
      "progress_summary": { "type": "string" }
    },
    "required": ["cleanup_completed"]
  },
  "connections": { "success": "end-aborted" }
}
```

Reaching an authored `end` produces an ordinarily completed run with the stated partial outcome; it does not set status `stopped`. For an actual stop, use the authorized `execution` (`stop-execution`) contract rather than submitting a fictitious successful answer.

## Escalation Levels

For complex workflows, consider multiple escalation levels:

1. Diagnose the cause and determine whether another attempt could resolve it.
2. Retry only on new grounds and within the allowed budget.
3. Notify the user where authorized. Continue only independent, permitted work.
4. Wait for any decision the user reserved.
5. Stop when directed and preserve the actual outcome.

## Real Example

Example of a user-feedback responsibility; its decision must feed a matching route in the containing workflow:

```json
{
  "id": "collect-user-feedback",
  "type": "agent-directive",
  "completionCondition": "Actual user decision and relevant guidance recorded",
  "connections": { "success": "route-feedback" },
  "directive": "Verification failed {{current_iteration}} times. Summarize the cause, impact and attempts. Explain the available options and recommend one. Ask once in chat. Continue only with a new basis for repair, skip only a waivable condition, or modify the plan if a decision must change. Record the user's directions.",
  "humanGate": { "label": "Choose how to resolve the verification failure" },
  "inputSchema": {
    "properties": {
      "user_guidance": { "type": "string", "minLength": 1 },
      "decision": { "type": "string", "enum": ["continue", "skip", "modify"] }
    },
    "required": ["decision", "user_guidance"]
  }
}
```

## Related Patterns

- [Validation Loop](/docs/patterns/validation-loop/) - Automatic retry before escalation
- [Step Verification](/docs/patterns/step-verification/) - What triggers escalation
