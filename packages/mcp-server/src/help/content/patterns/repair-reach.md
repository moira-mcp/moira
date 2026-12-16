---
title: Repair Reach Pattern
description: Route a repair by where the correction actually landed, so a small fix does not pay for the whole validation chain
---

A workflow with several validation gates normally sends every repair back to the earliest gate whose
evidence could have gone stale. That is right when the fix changed behaviour and absurd when it
corrected a sentence in a test name. Paying the full chain for a one-line correction is not only
slow: it teaches the run to batch findings until a round feels worth the chain, and it tempts the
author to delete gates that were earning their cost.

This pattern gives the run a way to establish which gates actually went stale — one answer from the
agent that made the correction, and one condition that reads it.

## Structure

```mermaid
flowchart LR
    G[Gate] -->|findings| R[Repair owner]
    R --> C{reach}
    C -->|contained| G
    C -->|spreading| A[Advance the round]
    A --> V[First gate of the chain]
    V --> G
```

## 1. The repair owner states the reach after the repair

The value is a node-local property — declared in the node's `inputSchema` but not in `globalInputs`,
so it is read as `node-id.field`. It remains in persisted execution context; node scoping identifies its producer, not its lifetime. A registry
global would be wrong here: one shared name would keep the last answer written to it, and the
condition after another gate's repair could route on a value that repair never produced.

```json
{
  "id": "repair-test-adequacy",
  "type": "agent-directive",
  "directive": "Reproduce every confirmed gap and repair it at the root …\n\nAfter the repair, state its reach as repair_reach: a description of what you actually changed, never of how important the finding was. It is `contained` when the change stayed in the tests, fixtures and coverage artifacts this gate judges, left production behaviour untouched, and the project's own deterministic checks over what you changed have been run and pass. It is `spreading` when it reached production code, contracts, schemas, configuration, dependencies or generated output, or when those checks could not be run or did not pass.",
  "completionCondition": "Repository content changed to repair all reproduced test-adequacy defects",
  "inputSchema": {
    "type": "object",
    "properties": {
      "repair_reach": {
        "type": "string",
        "enum": ["contained", "spreading"],
        "description": "Where the correction actually landed"
      }
    },
    "required": ["repair_reach"]
  },
  "connections": { "success": "route-test-adequacy-reach" }
}
```

The value is required and its enum has exactly two members, so every response the schema accepts
picks a route deliberately.

## 2. A condition routes on it

```json
{
  "id": "route-test-adequacy-reach",
  "type": "condition",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "repair-test-adequacy.repair_reach" },
        "right": "contained"
      },
      "output": "contained"
    }
  ],
  "connections": {
    "contained": "review-test-adequacy",
    "default": "advance-evidence-iteration"
  }
}
```

Write the single case so it names `contained`; the full chain is then what `default` takes, which is
every answer other than `contained`. The conservative direction is the default output.

If the workflow already uses numbered evidence directories, declare `current_iteration` as a numeric registry entry with an initial default. The spreading branch can then advance that real consumer's round before entering the chain. Do not add a counter only to record that a repair happened.

```json
{
  "id": "advance-evidence-iteration",
  "type": "expression",
  "expressions": ["current_iteration = current_iteration + 1"],
  "connections": { "default": "validate-cheap" }
}
```

Keep that arithmetic in the engine. A repair owner asked to return the next number cannot render the
directory it is about to create — on its turn the counter still holds the round being closed — so its
directive ends up describing a path instead of naming one, and the agent invents a file name nobody
reads. With the counter advanced by a node, the repair renders the round it closes and the chain
renders the round it opens.

## What keeps the short route honest

**Reach describes what changed, not how much the finding mattered.** A severity tier invites an
argument about importance; a reach answer can be checked against the diff that was just made.

**The repair owner reports the actual change.** Trace the failed behavior to its source and
check every affected path. If the same defect returns elsewhere, revisit the shared cause
before applying another local fix. The independent reviewer judges whether the evidence
supports the proposed scope and closes the finding.

**Use the short route only where the workflow allows it.** In this example, `contained` requires
the applicable lint, type and targeted tests to pass. Correcting an evidence link can leave the
underlying observation valid. Changing how an import handles retries requires checking the
original failure and affected paths again, then reassessing the whole item.

**A repair that outgrew its label takes the long route.** The answer describes the change that
happened, not the intention it started with.

:::caution
The short route is not an exemption from the gate. It returns to the gate that raised the finding,
and that gate confirms closure before the run moves on.
:::

## Where the delegated review fits

Both routes return to the required independent review. Follow the workflow's rule for who
reviews the revision. A shorter route cannot waive a required repeat or final assessment.

## Related

- [Validation Loop](/docs/patterns/validation-loop/) - the ordinary loop this pattern refines
- [Subagent Review](/docs/patterns/subagent-review/) - the delegated gate a contained repair returns to
- [Minimal Graph](/docs/patterns/minimal-graph/) - what earns a branch of its own
- [Anti-Patterns](/docs/patterns/anti-patterns/) - severity tiers, counters, and state without a consumer
