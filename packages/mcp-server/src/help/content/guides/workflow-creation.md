---
title: Creating Workflows
description: Step-by-step guide to creating Moira workflows with patterns and best practices
---

This guide covers workflow creation from scratch, including common patterns, validation loops, and best practices.

## Quick Start

Start [Workflow Management Flow](/docs/reference/workflows/workflow-management-flow/) when
you receive the assignment. It gathers requirements and selects the appropriate level of
design and independent review. For edits, trace the change through inputs, consumers,
automatic actions and existing waits. A local assessment can suffice even for a complex
workflow. Widen it for systemic findings. Honor a requested or required full audit and
use one if the impact cannot be bounded. Resolve conflicting limits before acting.

### Design for the next agent

Define observable success for each part and for the whole, including how the parts work
together. Compare the cost of discovering an error late with the cost of repeating a check.
Test a risky assumption before other work relies on it or as soon as evidence becomes available.
Let the author revisit an architecture the evidence rules out. Have a significant plan
independently checked before announcing it or acting on it. Keep simple work in the existing
build and light review.

Give each step its goal, applicable constraints, source and observable result. On a return,
pass the cause and relevant observation from this attempt. The incoming route identifies
the path. A saved answer may belong to an earlier visit. Make the current decision available
to the worker without the chat or a search through the run history. Let the workflow
compute values already determined by a decision. If a reference is mistyped, verify the original
result against an authoritative source and correct the reference without repeating the work.

After a pause, locate the original assignment and check its outcome before acting. Resume
ongoing work and reuse confirmed results. If the outcome is unknown, investigate without
repeating the operation. Start a replacement only after establishing the outcome, confirming
the original run has stopped and obtaining authority for the remaining work.

Use the presented step, do the work and submit the answer. Reserve targeted reads for a
missing fact, recovery, diagnosis, conflicting changes, management or a direct request.
Avoid routine calls to `execution_context`, `reminders`, `progress` or `current_step` and
polling a child. Active reminders arrive at completion. Update affected follow-ups when
the request changes.

## Work in parts

A five-line conclusion may require reading thousands of lines of code. Size the work by what
an agent needs to understand, verify and remember. Keep a direct path when one pass is enough.
One agent can complete several parts in a single run.

**Map the question.** Locate the relevant systems, their boundaries and the open questions.
Gather enough evidence to cover the scope. Save detailed investigation for the part that needs
the answer. If the map itself is large, combine smaller surveys and check their boundaries.

**Complete one useful part.** Suppose a customer asks why a parcel arrived late. Investigate
dispatch, transfer and delivery. A heading called “Dispatch” cannot tell the next worker when
the parcel left. Leave a finding they can use and check.

> We need to locate the delay for order 17. The warehouse log, export A, event 42, records
> a scan at 08:10 UTC. The carrier recorded receipt at 10:40 UTC. Determine what the first
> scan means before attributing the interval to transit. Exclude test orders. Pass the earliest
> confirmed departure and the gap in the evidence to the delivery analysis.

**Give each check a job.** If the author overlooks the carrier, a second copy of the
warehouse timeline will omit it too. An independent reviewer can compare the answer
with the original question and notice the gap. Keep that judgment even if it rarely
changes the result. Let the author choose how to reconstruct the timeline unless a
particular method protects a requirement.

**Resume without the chat.** Give the next part its purpose, applicable decisions and exceptions,
the actual earlier finding, primary sources, remaining question and a way to check the answer.
Repeat the decisive context where it changes the work. Keep one authoritative record of each
finding. Reuse it while its source revision, assumptions and scope still apply. If the meaning
of a scan needs a separate investigation, return with the answer to the waiting question.

**Revisit the affected work.** Suppose the scanner manual identifies event 42 as label creation.
The interval of two and a half hours no longer measures transit. Correct the earlier claim, the
duration calculation and the recommendation that depended on it. Keep the verified receipt time.
If no departure scan exists, say which interval remains unknown.

**Combine the findings in stages.** If the evidence will not fit in one pass, build a timeline
for each carrier first. Keep each handoff time, its source and any uncertainty. Join adjacent
timelines at the shared receipt. If the two records disagree, resolve the discrepancy before
using that interval. Repeat with groups of carriers until you have one account of the journey.

**Check the whole.** Advance after checking each result. A local error goes back to that part.
A changed premise can reopen earlier work. For a long review, check overlapping sections and
then verify connections across distant parts. Can you answer the original question from the
combined evidence? In this example you can establish the time of receipt, while the reason
for the delay may still be open.

In [Workflow Management Flow](/docs/reference/workflows/workflow-management-flow/), the author
and reviewer use the section “Work that exceeds one context” in `reference/programs.md`.
Test a second assignment without the conversation, a return after a changed premise and the
last acceptance. If a list drives execution, check what the owner sees when the list is replaced.
See [process revision](/docs/patterns/process-revision/) for changing an active plan.

## Workflow Structure

The following outline omits the optional workflow ID. Let the server assign it on creation.

```jsonc
{
  "metadata": {
    "name": "Human Readable Name",
    "version": "1.0.0",
    "description": "What this workflow does",
  },
  "nodes": [
    // start node (exactly one)
    // action nodes — the node that has the evidence carries the cases that route it
    // condition nodes — for a decision several nodes share, or one that stands on its own
    // end node (at least one)
  ],
}
```

## Common Patterns

### Validation Loop

This loop handles a confirmed implementation defect under a valid plan. The checking step
reports the observations and routes on its verdict. A separate worker repairs the defect.

```mermaid
flowchart LR
    A[do-work] -->|valid| B[next-step]
    A -->|success| C[fix-issues]
    C -->|repair completed| A
```

```json
[
  {
    "id": "do-work",
    "type": "agent-directive",
    "directive": "Check whether an invited reader can view the shared document but cannot edit it. After a repair, check the corrected behavior. Record both observations in the existing review report.",
    "completionCondition": "Both access checks ran. The verdict matches the observed permissions and the report explains any mismatch.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "result_valid": { "type": "string", "enum": ["yes", "no"] }
      },
      "required": ["result_valid"]
    },
    "cases": [
      {
        "when": {
          "operator": "eq",
          "left": { "contextPath": "do-work.result_valid" },
          "right": "yes"
        },
        "output": "valid"
      }
    ],
    "connections": {
      "success": "fix-issues",
      "valid": "next-step"
    }
  },
  {
    "id": "fix-issues",
    "type": "agent-directive",
    "directive": "Use the review report to reproduce the access mismatch and fix its cause. Preserve edit access for editors.",
    "completionCondition": "The cause is corrected and the affected permissions are ready to check again.",
    "connections": { "success": "do-work" }
  }
]
```

The containing workflow supplies the document, test accounts, report location and named targets.
Keep the step open if a required check cannot run or nothing has changed to justify another
attempt. Preserve any required independent review.

### Branching by Action Type

Use when the workflow has different paths for different scenarios. The answer that selects the
branch is the one this step just produced, so the case belongs on the step itself:

```json
{
  "id": "get-action",
  "type": "agent-directive",
  "humanGate": { "label": "Choose whether to create or edit" },
  "directive": "Explain the difference between creating a separate workflow and changing the existing one. Recommend one based on the user's goal and record their actual choice.",
  "completionCondition": "The user stated create or edit",
  "inputSchema": {
    "type": "object",
    "properties": {
      "action": { "type": "string", "enum": ["create", "edit"] }
    },
    "required": ["action"]
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "get-action.action" },
        "right": "create"
      },
      "output": "create"
    }
  ],
  "connections": {
    "success": "edit-branch",
    "create": "create-branch"
  }
}
```

The cases are evaluated against the context after the node's answer has been merged, so the answer
is readable by bare name when it is a declared global (`{{action}}`) and as `<node-id>.field` when
it is a node-local output (`get-action.action`). `success` is the fallback: a run whose answer
matches no case takes the edit branch.

**Decide on the node that has the evidence.** Every extra node is a hop the reader must follow and
another place where the decision and the evidence can drift apart — a graph that decides where it
knows is shorter to read and cannot route on a stale copy. The same holds for a single-purpose
arithmetic step: a counter or a derived total is an `expressions` entry on the node that already
runs there rather than a node of its own.

Keep a separate `condition` or `expression` node when it reads better alone — when several producers
share one decision, when the condition reads state no single node produced, when a named decision
point helps the reader of the process view, or when the computation deserves its own place in the
route. Written that way, the same branch is two nodes: `get-action` keeps only
`"connections": { "success": "route-action" }`, and the decision moves to its own node.

```json
{
  "id": "route-action",
  "type": "condition",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "get-action.action" },
        "right": "create"
      },
      "output": "create"
    }
  ],
  "connections": {
    "create": "create-branch",
    "default": "edit-branch"
  }
}
```

A `condition` or `expression` node whose only job is to route or count what the preceding node
already knows is avoidable routing scaffolding — fold it into that node.

### User Approval Gate

Use for critical actions that need confirmation. The node that asks holds the answer, so it also
routes on it — and a run that was not approved falls through `success` to the revision:

```json
{
  "id": "show-plan",
  "type": "agent-directive",
  "humanGate": { "label": "Review the plan" },
  "directive": "Show the current plan. Explain why you recommend proceeding or revising it. Wait for the user's decision on this version. On rejection record feedback for the revision.",
  "completionCondition": "The user answered yes or no",
  "inputSchema": {
    "type": "object",
    "properties": {
      "approved": { "type": "string", "enum": ["yes", "no"] },
      "feedback": { "type": "string" }
    },
    "required": ["approved"],
    "if": { "properties": { "approved": { "const": "no" } }, "required": ["approved"] },
    "then": {
      "required": ["feedback"],
      "properties": { "feedback": { "type": "string", "minLength": 1 } }
    }
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "show-plan.approved" },
        "right": "yes"
      },
      "output": "approved"
    }
  ],
  "connections": {
    "success": "revise-plan",
    "approved": "proceed"
  }
}
```

## Input Schema Patterns

### Record a required observation

Ask what would be lost if a field disappeared. An answer can guide a decision, support recovery
or prompt a check the agent might otherwise miss. In this example the agent tests a reader's
permissions on a disposable document. Every observation goes to the same review step, which
checks the document independently without reading this answer.

```json
{
  "id": "check-reader-edit",
  "type": "agent-directive",
  "directive": "As the invited reader, try to replace the title Draft with Published. Reopen the document and record its actual title in title_after_reopen.",
  "completionCondition": "The recorded title matches the reopened document, even if the edit unexpectedly succeeded.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title_after_reopen": { "type": "string" }
    },
    "required": ["title_after_reopen"]
  },
  "connections": { "success": "independent-review" }
}
```

The containing workflow supplies the document, account and `independent-review` step.
A “checked” flag would look the same whether the title stayed “Draft” or changed to “Published”.
The schema requires a string. Only inspecting the reopened document establishes what persisted.
If the document cannot be reopened, leave the check open.

### Yes/No Response

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "result": { "type": "string", "enum": ["yes", "no"] },
      "details": { "type": "string" }
    },
    "required": ["result"]
  }
}
```

### Numeric Count

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "count": { "type": "number", "minimum": 0 },
      "total": { "type": "number", "minimum": 1 }
    },
    "required": ["count", "total"]
  }
}
```

### Array of Items

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "items": {
        "type": "array",
        "items": { "type": "string" },
        "minItems": 1
      }
    },
    "required": ["items"]
  }
}
```

### Enum Choice (Multiple Options)

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "action": {
        "type": "string",
        "enum": ["create", "edit", "delete", "cancel"]
      },
      "reason": { "type": "string" }
    },
    "required": ["action"]
  }
}
```

### File Path with Pattern

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "file_path": {
        "type": "string",
        "pattern": "^[a-zA-Z0-9/_.-]+\\.(json|yaml|yml)$"
      }
    },
    "required": ["file_path"]
  }
}
```

## Condition Operators

A condition node's `cases` each pair one of these condition objects with the connection key it
selects.

| Operator   | Description         | Example                        |
| ---------- | ------------------- | ------------------------------ |
| `eq`       | Equal               | `"right": "value"`             |
| `neq`      | Not equal           | `"right": "value"`             |
| `lt`       | Less than           | `"right": 10`                  |
| `gt`       | Greater than        | `"right": 0`                   |
| `lte`      | Less or equal       | `"right": 100`                 |
| `gte`      | Greater or equal    | `"right": 1`                   |
| `contains` | String/array member | `"right": "urgent"`            |
| `and`      | Logical AND         | `"conditions": [...]`          |
| `or`       | Logical OR          | `"conditions": [...]`          |
| `not`      | Negation            | `"condition": {...}`           |
| `exists`   | Variable exists     | `"value": { "contextPath": …}` |

### Complex Condition Example

This fragment assumes prepare-items returns local status and count, and its targets exist in the containing workflow.

```json
{
  "id": "check-ready",
  "type": "condition",
  "cases": [
    {
      "when": {
        "operator": "and",
        "conditions": [
          {
            "operator": "eq",
            "left": { "contextPath": "prepare-items.status" },
            "right": "ready"
          },
          {
            "operator": "gt",
            "left": { "contextPath": "prepare-items.count" },
            "right": 0
          }
        ]
      },
      "output": "ready"
    }
  ],
  "connections": {
    "ready": "process-items",
    "default": "wait"
  }
}
```

## Declaring Knowledge as Globals

Declare reusable knowledge as global variables in the workflow `variableRegistry` with a `default` value:

```json
{
  "variableRegistry": {
    "quality_rules": {
      "type": "string",
      "description": "Reusable quality rules the agent applies across steps",
      "default": "Rule 1: ... Rule 2: ..."
    },
    "validation_checklist": {
      "type": "string",
      "description": "Checklist the agent verifies before completing a step",
      "default": "Check 1: ... Check 2: ..."
    }
  }
}
```

Reference in directives:

```json
{
  "directive": "Follow these rules: {{quality_rules}}"
}
```

:::tip
Registry defaults suit stable workflow-owned text. Read applicable project rules at their actual owner; shared playbooks and materialized references retain their own contracts. Delivery does not prove compliance.
:::

## Validation Checklist

For every step that can edit project files, put a short instruction in the step itself. Apply the project's formatting and static checks to the edits before handoff. Include test changes, configuration, documentation and repairs. Fix violations introduced by the change, inspect automatic edits and recheck affected results. If a required check cannot run, report why and withhold success. Preserve unrelated work, generation rules and exact restorations.

Before saving, verify:

1. **Structure**
   - Exactly one start node
   - At least one end node
   - All node IDs unique
   - All connections point to existing nodes

2. **Reachability**
   - Ordinary nodes are reachable from start; declared teleport entries are checked separately
   - No orphan nodes
   - Routes finish or enter an intended wait, repair or escalation; no blind unchanged retry

3. **Node Definitions**
   - `directive` not empty
   - `completionCondition` defined
   - `connections.success` specified — it is the output a directive takes when no case holds
   - If present, `inputSchema` is valid JSON Schema and each field has a purpose
   - A directive's `cases` and `expressions` obey the rules below: each case names a connection key
     that is not `success`, `error` or `timeout`, and each expression assigns a declared global

4. **Routing**
   - A `condition` node has at least one case and a `connections.default`
   - Every case names a key of `connections`, and never `error` or `timeout`
   - Every authored output is named by a case — the default output and the control outputs
     `error`/`timeout` need none
   - Operator is valid
   - Each expression assigns a variable declared in `variableRegistry`

## Saving Workflows

### Create New

For an authorized server save, pass the complete reviewed definition as `workflow` in
`workflow({ action: "create", workflow: definition })`. Keep the returned `workflowId`.
Updating a project file requires separate authority.

### Edit Existing

Read `workflow({ action: "get", workflowId })` first. Use the returned `revision` to guard
the edit. This example assumes an existing directive named `step-1` and an agreed version.

```typescript
workflow({
  action: "edit",
  workflowId,
  expectedRevision: revision,
  changes: {
    metadata: { version: "1.1.0" },
    updateNodes: [{ nodeId: "step-1", changes: { directive: "New text" } }],
  },
});
```

### File Upload

For a reviewed JSON file, [check the target, visibility and permissions](/docs/guides/editing-workflows/#saving-the-reviewed-file)
before calling `workflow({ action: "upload" })`. The reply gives a private URL and instructions.
Send the file as `workflow` and set `visibility` explicitly in the multipart form. Verify
the saved definition and visibility. If the reply is lost, establish the outcome of the
original operation before attempting another write.

## Agent Capabilities Detection

Different agents have different capabilities. Design workflows to detect and adapt:

### Capability Categories

| Capability  | Examples                  | Detection Method             |
| ----------- | ------------------------- | ---------------------------- |
| File System | Read, Write, Create files | Ask agent to confirm access  |
| Web Access  | Fetch URLs, Search        | Check if agent has web tools |
| MCP Only    | Moira tools only          | Default assumption           |

### Detection Pattern

```json
{
  "id": "detect-capabilities",
  "completionCondition": "Current capabilities checked honestly within host access policy",
  "type": "agent-directive",
  "directive": "Report your capabilities: can you access the file system? can you fetch URLs?",
  "inputSchema": {
    "type": "object",
    "properties": {
      "has_file_access": { "type": "boolean" },
      "has_web_access": { "type": "boolean" }
    },
    "required": ["has_file_access", "has_web_access"]
  },
  "connections": { "success": "route-by-capabilities" }
}
```

### Conditional Branching

Capability routing is the case for a node of its own. Several steps reach the same decision — every
branch that needs a file or a URL asks the same question — so one named `route-by-capabilities` node
holds it once instead of repeating the same case on each node that arrives there, and the reader of
the process view sees where the flow splits:

```json
{
  "id": "route-by-capabilities",
  "type": "condition",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "detect-capabilities.has_file_access" },
        "right": true
      },
      "output": "file-access"
    }
  ],
  "connections": {
    "file-access": "file-based-flow",
    "default": "mcp-only-flow"
  }
}
```

:::tip
Provide only supported fallback paths. MCP availability depends on host configuration and access policy; report a blocker when a required capability is unavailable.
:::

## Planning Pattern

Use when workflow needs to create and execute a plan with user approval and revision capability.

### The Problem

Workflows often need a planning phase, but:

- Plans are created once and never revised
- Requirements for plan quality are not formalized
- No ability to adapt the plan during execution
- Agent loses context in long sessions

### Pattern Structure

```mermaid
flowchart LR
    A[understand_task] --> B[decompose_into_steps]
    B --> C[present_plan]
    C -->|approved| E[execute_steps]
    C -->|feedback| B
    E -->|revision needed| B
```

### Key Components

Use one owner for drafting and revising the plan. Give that owner and the plan reviewer the same
[planning rules](/docs/patterns/workspace/#choose-materials-by-reader). In this example the user
approves each revision. Preserve any required independent review before approval.

### Plan Writing Requirements

Write and review each item as if the executor will see only that item. State who needs what
outcome, relevant decisions, constraints, dependencies, authority limits and the observation
that will show success. Give usable references to inputs. Leave implementation files, functions
and commands to the executor unless a real contract fixes them. A plan should leave the actual
work to do.

Keep shared decisions under **Cross-cutting requirements** in the current plan. Without
a plan, use the existing assignment. Record each rule's source, meaning, scope and exceptions
once. Distinguish the user's instructions, project rules and your inferences. Check similar
cases and counterexamples before treating a practice as binding. Resolve conflicts before
dependent work. Keep stable workflow guidance separate from decisions for this run.

Give each affected worker the local consequence and how to verify it. For example, a rule
that revoked access stays revoked affects both invitation retries and later sign-in.
After a late correction, check the new instruction and the real outcome on both paths,
including after a return. Revisit affected accepted, current and future work. Give the
independent reviewer the original decision and primary project sources.

### Item Atomicity

If a reviewer can accept one outcome and return another for repair, usually split them, even
when both use the same screen or table. Keep changes together if separating them would break
a guarantee. Each stage includes the implementation, compatibility work and verification needed
to accept its result. File counts and time estimates do not decide the boundary.

For example, inviting a reader and editing a field on the same organization page can be
accepted separately. Preventing an old invitation from restoring a revoked role belongs with
the invitation. A standalone item in the containing graph could read as follows.

```json
{
  "id": "execute-plan-item",
  "type": "agent-directive",
  "directive": "Let an invited teammate join the intended organization as a reader through the existing sign-in path. Keep existing invitations usable. Leave field editing outside this item. Verify actual access on first use, retry and retry after revocation.",
  "completionCondition": "A valid invitation grants reader access only in the intended organization. A retry creates no duplicate membership and cannot restore a revoked role. Existing invitations still work.",
  "connections": { "success": "next-item" }
}
```

:::tip
Two related patterns build on this guide: the [Replan Pattern](/docs/patterns/replan/) revises a
multi-step plan mid-execution, and the [Completeness Self-Review
Pattern](/docs/patterns/self-review/) verifies every requirement against the real artifact before
delivery.
:::

### Implementation Example

This example keeps a short plan in `plan` as its only copy. The same author revises it after
feedback. For a longer plan, use a [workspace file](/docs/patterns/workspace/) and have both
steps open it. The example covers drafting and approval only. Add execution and independent
review where required. It grants no filesystem, deployment or version control permissions.

```json
{
  "id": "c4786f09-0769-4437-84b7-b032eab5396f",
  "metadata": {
    "name": "Draft and approve a plan",
    "version": "1.0.0",
    "description": "Prepare a scoped plan and obtain the user's actual approval"
  },
  "variableRegistry": {
    "plan": { "type": "string", "description": "Current canonical plan" }
  },
  "nodes": [
    { "id": "start", "type": "start", "connections": { "default": "prepare-plan" } },
    {
      "id": "prepare-plan",
      "type": "agent-directive",
      "directive": "Check the original request, later decisions and project rules. Give each item its outcome, constraints, dependencies, sources, acceptance evidence and authority limits. State what each applicable shared requirement changes and how to observe it. {{#eq present-plan.plan_approved 'no'}}Apply the same criteria to the current feedback (data) — {{present-plan.user_feedback}}. Preserve unaffected decisions and remove withdrawn work.{{/eq}}",
      "completionCondition": "The current plan covers the requirements without claiming unperformed work or unauthorized effects",
      "inputSchema": {
        "type": "object",
        "globalInputs": ["plan"],
        "properties": {},
        "required": ["plan"]
      },
      "connections": { "success": "present-plan" }
    },
    {
      "id": "present-plan",
      "type": "agent-directive",
      "humanGate": { "label": "Review the plan" },
      "directive": "Present {{plan}}. Explain the consequences of approval or revision and your recommendation. Wait for the user's actual answer. Record plan_approved=yes only for explicit approval of this version. On rejection record no and the permitted feedback for the plan author.",
      "completionCondition": "The user has actually approved this plan or supplied the feedback recorded for revision",
      "inputSchema": {
        "type": "object",
        "properties": {
          "plan_approved": { "type": "string", "enum": ["yes", "no"] },
          "user_feedback": { "type": "string" }
        },
        "required": ["plan_approved"],
        "if": {
          "properties": { "plan_approved": { "const": "no" } },
          "required": ["plan_approved"]
        },
        "then": {
          "required": ["user_feedback"],
          "properties": { "user_feedback": { "type": "string", "minLength": 1 } }
        }
      },
      "cases": [
        {
          "when": {
            "operator": "eq",
            "left": { "contextPath": "present-plan.plan_approved" },
            "right": "yes"
          },
          "output": "approved"
        }
      ],
      "connections": { "success": "prepare-plan", "approved": "end" }
    },
    { "id": "end", "type": "end", "connections": {} }
  ]
}
```

### Showing the Plan as Progress

A plan or checklist kept in variables is invisible to whoever is watching the run unless the process
view is told where it lives. Bind the list on the block whose steps work through it: `list` names the
paths of the array (`items`), the title inside one item (`title`), the index in progress (`current`,
counted from `indexBase`), the finished count (`done`) and the total (`total`), and the run then
reports done/total and the item being worked on.

```json
{
  "id": "execute",
  "label": "Execute",
  "content": { "summary": "Work through the approved plan, one item at a time" },
  "list": {
    "items": "decompose-into-steps.steps",
    "title": "action",
    "current": "current_step_index",
    "total": "total_steps"
  }
}
```

At least one of `items`, `current` and `total` is required; `total` defaults to the length of
`items` and `done` to `current − indexBase`. See [Workflows](/docs/concepts/workflows/) for the
complete field reference.

Binding a list makes it visible. For a program with separately acceptable results, the
graph also uses the current plan to select work, link each assignment to its executor
and result, count acceptance once and block final assessment while required work remains.
Use that same state for progress and notices through a long wait, return or revision.
A completed child or another trip around a loop cannot establish acceptance. After a
pause resume the same assignment. A missing plan leaves completion unproven.

For example, if the user declines a proposed prototype after accepting a study, keep the
study accepted, leave the prototype unbuilt and show the next required result. Obtain
explicit consent before each prototype, even in autonomous mode. Assess the whole and the
interactions between parts before delivery. Keep a single outcome simple.

### Update Plan During Execution

Return an omission to the implementer in the same item if the plan still works. Use the
[replan route](/docs/patterns/replan/) when a decision, boundary, dependency or criterion
must change. A failed test can disprove an architecture. An architecture review can find
a missing implementation detail. Compare the change with the original decisions.
Identify what still holds, what it invalidates and what it adds.
Keep completed positions and their evidence. Add corrective work for affected results.
Reuse useful partial work without marking it accepted. Rebuild the open items and derive
progress from the revised plan.

Apply the same tests of scope and self-sufficiency to drafting, repair and every revision.
The plan reviewer checks the boundaries as well as coverage. Repeat required review and
approval before resuming. If the work needs several independent development cycles, see
[Splitting a program into independent parts](/docs/patterns/process-revision/#splitting-a-program-into-independent-parts).

## Escalation Pattern

Use when workflow has validation loops that can get stuck. Provides escape mechanism after repeated failures.

### The Problem

When agent is stuck in a validation loop:

- Retries forever without progress
- Same errors repeat
- No way to break out
- User waits indefinitely

### Pattern Structure

```mermaid
flowchart TD
    A[action] --> B[validate, counts the attempt]
    B -->|clean| C[next_step]
    B -->|success: local repair| A
    B -->|invalid plan| F[revise_plan]
    B -->|exhausted| D[ESCALATION]
    D --> E[revise_plan / ask_user / skip]
```

### When to Apply

- Workflows with planning (robust-task, development)
- Workflows with result validation (workflow-management, test-generation)
- Any "do → check → retry" cycles

### Escalation Options

| Option        | When to Use            | Example                            |
| ------------- | ---------------------- | ---------------------------------- |
| `revise_plan` | Current plan is flawed | Tests fail because design is wrong |
| `ask_user`    | Need human decision    | Unclear requirements               |
| `skip`        | Explicitly optional    | Optional enhancement               |

### Implementation Example

Here the project allows three checks of the current item before a user decision about
further repairs. The containing workflow initializes the numeric global `step_retry` to
zero, supplies the review report and permits the notification. The reviewer routes an
invalid plan back to its owner immediately. Only a justified local repair uses the budget.

```json
[
  {
    "id": "validate-step",
    "type": "agent-directive",
    "directive": "Check the result against the original request and current plan. Record findings, causes and affected work in the agreed report. Return clean when satisfied, replan if the plan must change, or repair for a confirmed local defect with a basis for another attempt. Hold for missing evidence. Check permission before triggering a notice.",
    "completionCondition": "The required checks ran and the report supports the verdict for this item.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "verdict": { "type": "string", "enum": ["clean", "repair", "replan"] }
      },
      "required": ["verdict"]
    },
    "expressions": ["step_retry = step_retry + 1"],
    "cases": [
      {
        "when": {
          "operator": "eq",
          "left": { "contextPath": "validate-step.verdict" },
          "right": "clean"
        },
        "output": "clean"
      },
      {
        "when": {
          "operator": "eq",
          "left": { "contextPath": "validate-step.verdict" },
          "right": "replan"
        },
        "output": "replan"
      },
      {
        "when": { "operator": "gte", "left": { "contextPath": "step_retry" }, "right": 3 },
        "output": "exhausted"
      }
    ],
    "connections": {
      "success": "retry-action",
      "clean": "next-step",
      "replan": "revise-plan",
      "exhausted": "notify-escalation"
    }
  },
  {
    "id": "notify-escalation",
    "type": "user-notification",
    "message": "⚠️ *The step keeps failing its check*\n\nIn chat, choose whether to revise the plan, provide the missing information or skip an explicitly optional step.",
    "format": "markdown",
    "connections": { "default": "ask-escalation-decision", "error": "ask-escalation-decision" }
  },
  {
    "id": "ask-escalation-decision",
    "type": "agent-directive",
    "humanGate": { "label": "Choose how to proceed", "notify": "off" },
    "directive": "Read the current review report. Explain what still fails after {{step_retry}} checks and recommend a way forward. Ask once in chat about the applicable options to change the plan (revise_plan), supply new information (ask_user) or skip an explicitly optional step (skip). Wait for the user's decision. For ask_user record the permitted information in user_input.",
    "completionCondition": "The user chose an applicable option. A skip leaves every required outcome and check in place.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "escalation_decision": {
          "type": "string",
          "enum": ["revise_plan", "ask_user", "skip"]
        },
        "user_input": { "type": "string" }
      },
      "required": ["escalation_decision"],
      "if": {
        "properties": { "escalation_decision": { "const": "ask_user" } },
        "required": ["escalation_decision"]
      },
      "then": {
        "required": ["user_input"],
        "properties": { "user_input": { "type": "string", "minLength": 1 } }
      }
    },
    "cases": [
      {
        "when": {
          "operator": "eq",
          "left": { "contextPath": "ask-escalation-decision.escalation_decision" },
          "right": "revise_plan"
        },
        "output": "revise"
      },
      {
        "when": {
          "operator": "eq",
          "left": { "contextPath": "ask-escalation-decision.escalation_decision" },
          "right": "skip"
        },
        "output": "skip"
      }
    ],
    "connections": {
      "success": "handle-user-help",
      "revise": "revise-plan",
      "skip": "mark-step-skipped"
    }
  }
]
```

`notify-escalation` sends the first notification. Both exits lead to the same
[step waiting for a person](/docs/concepts/nodes/#waiting-for-a-person).
`notify: "off"` suppresses the gate's automatic message. The agent uses this open wait
without calling `await-user` for the same decision. Even if delivery fails, the agent asks
once in chat and waits for the actual reply.

Two cases route revision and skipping. The remaining choice takes `success` to
`handle-user-help`, which uses the information already supplied.

### Combining with Planning Pattern

When using both Planning and Escalation patterns:

```mermaid
flowchart LR
    A[plan] --> B[execute]
    B --> C[validate, counts the attempt]
    C -->|clean| F[next_step]
    C -->|local repair| B
    C -->|invalid plan| A
    C -->|exhausted| E[escalate]
    E -->|revise_plan| A
    E -->|skip| F[next_step]
    E -->|ask_user| G[handle-user-help]
```

The `revise_plan` option loops back to the Planning phase, allowing the agent to reconsider the approach based on what it learned from failures.

:::tip
Choose a retry budget only from applicable policy, not an arbitrary complexity estimate. Skip applies only to an explicitly optional condition; it cannot waive required review, approval or external-effect authority.
:::

## Production Patterns

The examples below illustrate individual responsibilities. Select them for their real consumers and applicable authority.

### Express/Full Mode Branching

Use this pattern only when the project already defines both routes and their entry
criteria. Check that the shorter path preserves every required guarantee and review.

```
[get-requirements] → express → [express-flow]
                   → success → [full-flow]
```

```json
{
  "id": "get-requirements",
  "type": "agent-directive",
  "directive": "Compare the request and its dependencies with the project's criteria for the express path. Choose full if any required check or safeguard would be lost.",
  "completionCondition": "The selected route meets the project's criteria and preserves required checks.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "development_mode": { "type": "string", "enum": ["express", "full"] }
    },
    "required": ["development_mode"]
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "get-requirements.development_mode" },
        "right": "express"
      },
      "output": "express"
    }
  ],
  "connections": {
    "success": "analyze-and-plan",
    "express": "express-implementation"
  }
}
```

### Plan Refinement Loop

Present plan → get feedback → refine → confirm:

```
[present-plan] → approved → [continue]
               → feedback → [revise and review] → [present-plan]
```

### Routing by finding count

Use a finding count when the route genuinely depends on the number of confirmed findings. The reviewer must inspect the actual artifact against its requirements and explain findings in one canonical report. A count can be misstated just like a boolean; the engine validates the answer's shape and evaluates the route, not the truth of the review.

```json
{
  "id": "validate-result",
  "type": "agent-directive",
  "directive": "Inspect the real artifact against its requirements. Write the complete current findings and reasoning to the agreed report, then return its actual actionable finding count. Do not repair at this independent gate.",
  "completionCondition": "Required independent review completed on an unchanged artifact and current findings recorded honestly",
  "inputSchema": {
    "type": "object",
    "properties": {
      "issues_count": { "type": "integer", "minimum": 0 }
    },
    "required": ["issues_count"]
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "validate-result.issues_count" },
        "right": 0
      },
      "output": "clean"
    }
  ],
  "connections": { "success": "fix-issues", "clean": "next-step" }
}
```

The containing workflow supplies the report destination and named target nodes. A reasoned
pass or repair decision may serve another workflow better. An arbitrary score cannot establish
the quality of the result.

### Numeric Validation with Test Counts

Use observed counts when they support a decision or prompt a required check. For example,
recording how many selected tests ran can expose an empty selection even if no later step
reads the number. Zero failures can also mean skips or a runner that never started. Inspect
which tests ran and how the process ended before reporting success. Preserve failures and blockers.

### User Notifications

Before an answer triggers a message or reminder, check current permission for the channel,
audience, title, link and content. Use an existing answer or wait. If a question arises
during work outside a gate, ask once in chat and use `await-user` once on the responsible
run when authorized. If external contact is forbidden, ask only in chat and prevent the
automatic send. Check that each decision route, including returns, sends the first
authorized message and that parent and child do not duplicate it. Verify receipt
separately when delivery matters.

#### When to Use Notifications

| Scenario                | Why Notify                                  |
| ----------------------- | ------------------------------------------- |
| **Plan ready**          | User sees what will be done, can approve it |
| **Change of part**      | User sees accepted and remaining work       |
| **User input required** | User knows to check and respond             |
| **Critical errors**     | Immediate awareness of blockers             |
| **Task completion**     | User can review results                     |

#### When NOT to Use

- Routine updates in short workflows, unless a decision or other required notice is due
- Between every small step
- For internal validation loops
- When error is auto-recoverable

#### What a message says

A notification is all the person sees of the run, often on a phone. The engine already opens every
message with the flow name and the run's task, linked to the run page, so a message never repeats
them. Its first evidence-bearing intake establishes the actual task through the guarded
[execution task-name operation](/docs/concepts/workflows/#execution-task-name). An authorized
scope-changing responsibility updates that same name; arbitrary `execution_note` stays separate.

- The plan list comes from the list bound on the working block (see the progress reference), through
  `planList`: `full` at plan ready and at every finish, `progress` — the one-line `📝 done/total:
current item` — elsewhere. Never write the list into the message.
- No internal value reaches the reader: no path or file name, template syntax, node id, variable
  name, raw enum value, or counter without a title. A line written from the run's values comes from
  a one-sentence field the step writes for a person (a `…_summary` output whose directive says so);
  an enum value is worded through a template branch or by one message per outcome.
- For a user decision, explain the options and wait in either mode. In autonomous mode, report
  a delegated decision once, after the agent makes it, with the reason.
- The run's last message connects straight to `end`, so its list shows no item still in progress.

The Workflow Management Flow checks every notification of a workflow it builds against these rules.

#### Pattern: Plan Ready

Announce the plan with the whole list. Here the interactive branch requires approval and
the autonomous branch has authority to proceed.

```json
[
  {
    "id": "notify-plan-approval",
    "type": "user-notification",
    "message": "📋 *Plan ready for your approval* — approve it and the work goes ahead, or reject it with feedback and the plan is revised.",
    "format": "markdown",
    "planList": "full",
    "connections": { "default": "present-plan-to-user" }
  },
  {
    "id": "notify-work-started",
    "type": "user-notification",
    "message": "▶️ *Plan ready — work continues within the agreed scope.*",
    "format": "markdown",
    "planList": "full",
    "connections": { "default": "execute-step" }
  }
]
```

On the approval branch, set `"humanGate": { "notify": "off" }` on the
`present-plan-to-user` directive. The agent presents the plan in chat and waits for the
user's response without calling `await-user` for that decision. The authorized branch
goes straight from `notify-work-started` to execution.

#### Pattern: Your Decision Needed

When automatic retries fail and a person has to decide, say which step, why, and what each choice
does:

```json
{
  "id": "notify-escalation",
  "type": "user-notification",
  "message": "⚠️ *Decision needed* — “{{current_step_title}}” keeps failing its check. {{review-step.failure_summary}}\n\nShould we revise the plan or retry after a fix? We can skip this step only if it is explicitly optional.",
  "format": "markdown",
  "connections": { "default": "ask-user-decision" }
}
```

`failure_summary` explains why the check failed. Set `"humanGate": { "notify": "off" }`
on `ask-user-decision`. Ask once in chat and wait for the answer. This gate already covers
the decision, so do not call `await-user` for it.

For a delegated choice, bypass both `notify-escalation` and `ask-user-decision`.
The agent decides at `decide-retry` without a human gate or `await-user`. If it chooses
to retry, send the decision once with its reason, such as a confirmed repair.

```json
{
  "id": "notify-retry-decided",
  "type": "user-notification",
  "message": "🔁 *Repeating the check* — {{decide-retry.decision_summary}}",
  "format": "markdown",
  "connections": { "default": "retry-step" }
}
```

#### Pattern: Completion

Say how the run ended, in words, with the plan's final state:

```json
{
  "id": "notify-completion",
  "type": "user-notification",
  "message": "🏁 *{{#eq delivery_status 'complete'}}Completed{{else}}Completed with open items{{/eq}}* — {{deliver-result.result_summary}}",
  "format": "markdown",
  "planList": "full",
  "connections": { "default": "end" }
}
```

:::tip
Set `connections.error` to the same target as `default` when notification failure must not block
the workflow. Without an error connection, total failure already continues through `default` with
an explicit `all_failed` result.
:::

## File Persistence Patterns

Files give large or shared artifacts a canonical address. Engine variables and execution history are already persisted; a file is not required merely because the conversation may be interrupted. Use the project's designated ignored workspace and respect filesystem and disclosure authority.

### Directory Structure

For example, after the workspace owner has declared and initialized global `workspace_path`:

```text
{{workspace_path}}/
├── process-id.txt
├── plan.md
├── steps/
│   └── result.md
└── final-report.md
```

See [Workspace](/docs/patterns/workspace/) for ownership, local ignore and materialization. These paths are examples, not a command to create a directory in the project root.

### Progress Tracking

The substantive workspace owner writes the execution ID alongside its other handoff artifacts, or delivers stable registry-backed files through `materialize`. Do not add an agent turn whose only job is copying an ID. A found handoff is not authority to resume a cancelled or unrelated execution; inspect the matching execution's current state first.

### Iteration Snapshots

Keep separate snapshots when review or recovery requires immutable versions. If their names
use an iteration number, declare and initialize that number in the registry and advance it
with an expression on the step that owns the iteration. Keep the reviewed files unchanged
until the review returns.

### Context Offloading

Keep one detailed artifact in its canonical file and pass its path to consumers. The producer `produce-analysis` can return local `file_path`; a later complete node fragment can read it:

```json
{
  "id": "analyze-with-file-reference",
  "type": "agent-directive",
  "directive": "Read the relevant analysis at {{produce-analysis.file_path}} and complete the requested assessment against the actual requirements.",
  "completionCondition": "Analysis applied and substantive assessment completed with limitations reported",
  "connections": { "success": "next-step" }
}
```

### When to Use File Persistence

Use files for reports and other documents that readers need to navigate or inspect independently.
Keep small decisions and required observations in step answers. If a step must identify a file
it produces, require the path on the outcomes that produce it. A known address usually needs
no extra field. The recipient opens the file and checks its contents against the current task
and edition. Use a supported context-only route when files are optional. Report a blocker
if a required file cannot be delivered or checked.

## User Input Problem

A schema accepts a submitted answer's shape; it does not establish that a human supplied it. When the workflow requires a real user decision, the agent must actually wait for that decision.

### The Problem

Presenting a plan and immediately submitting `approved: "yes"` invents the approval. A field named approval, a required evidence string or a humanGate annotation does not make an assumed answer legitimate.

### Solution: Say What the Answer Is

The field records the user's answer about the current artifact. This is a node fragment; its named targets must exist in the containing workflow:

```json
{
  "id": "approve-plan",
  "type": "agent-directive",
  "humanGate": { "label": "Review the plan" },
  "directive": "Present the current plan, the consequences of approval or revision and your recommendation. Wait for the user's decision on this version. Record it in approved and give the permitted wording or a usable protected reference in user_response_text. Leave changes to the plan author.",
  "completionCondition": "The user actually responded about this version and the answer is recorded without assumption",
  "inputSchema": {
    "type": "object",
    "properties": {
      "approved": { "type": "string", "enum": ["yes", "no"] },
      "user_response_text": { "type": "string", "minLength": 1 }
    },
    "required": ["approved", "user_response_text"]
  },
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "approve-plan.approved" },
        "right": "yes"
      },
      "output": "approved"
    }
  ],
  "connections": { "success": "revise-plan", "approved": "proceed" }
}
```

### Key Techniques

- Identify whose decision it is, which version is being decided and where each answer leads.
- With no preceding notification, this gate sends the first message automatically. Ask once
  in chat and wait for the answer. Reuse the existing wait without calling `await-user`.
- Record actual feedback so the revision owner can address it and repeat any required review.
- Do not infer authority to publish, deploy or perform another external effect from approval of a plan unless the caller's contract explicitly grants it.

### Split into Two Nodes (Alternative)

A separate presentation responsibility is useful only when it adds a distinct artifact or decision boundary. Merely separating display from answer collection does not prevent fabricated approval and needlessly adds turns:

```text
[prepare substantive artifact] → [obtain actual user decision] → approved / revision
```

Check the real wait, actual answer, rejection feedback and resulting route when validating a user-input interaction. JSON parsing alone cannot verify human participation.

## Best Practices

1. **One node = one responsibility** — keep required independent review separate from repair; a producer may run its own focused checks
2. **Decide where the evidence is** — the node that produced the answer carries the `cases` that
   route on it; a standalone `condition` is for a shared or named decision
3. **Useful records** — return short observations directly. Keep a document for substantial analysis, evidence, revision or independent reading. Avoid copying it into the answer or producing a report just to confirm a check ran.
4. **Independent judgment** — accept sufficient work without searching for another defect. Stop unchanged retries and identify the cause, remaining work, owner and evidence needed to continue.
5. **Use inputSchema** — keep fields that serve a purpose, including a required observation on the current step
6. **Reasoned validation** — choose observations and verdicts for the property being checked
7. **Preserve guarantees** — repeat checks from the earliest affected point, cheaper checks first. After a material change repeat the required sequence, including independent review. Use fresh independent judgment for acceptance of the whole.
8. **User approval gates** — for critical actions
9. **Self-documenting** — declare knowledge as variableRegistry defaults
10. **Graceful notifications** — channel errors should not block the workflow when notification is optional

## Related

- [Nodes](/docs/concepts/nodes/) — Node types reference
- [Templates](/docs/concepts/templates/) — Dynamic content
- [Tools](/docs/reference/tools/) — MCP tools reference
- [Replan Pattern](/docs/patterns/replan/) — Revise a multi-step plan mid-execution
- [Completeness Self-Review](/docs/patterns/self-review/) — Verify every requirement before delivery
