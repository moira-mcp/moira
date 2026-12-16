---
title: Completeness Self-Review
description: Verify every requirement against the real artifact before delivery
---

Before handing work to the next stage, compare the actual result with the original request,
accepted changes and the current unit. Check what each shared requirement means here.
Look for missing or partial work. For example, an export might quote commas but omit the
agreed handling of line breaks. Complete the missing behavior within the plan. If the model
cannot represent the required result, return the decision to its owner for revision.

## Rules

Use primary evidence for each applicable requirement. Finish the current task without running
later checks early or attempting a second full review. The workflow still owns mandatory
checks, repeats, independent review and final acceptance.

Return a short conclusion in the step answer. Update an existing record when a future reader
needs the details. [Software Development Flow](/docs/reference/workflows/software-development-flow/)
keeps the unit report for this purpose. Self-review alone cannot authorize delivery.

Todo List manages an ordered checklist. Its internal end record may contain context variables. It provides no coverage report. Do not use it as a transport for coverage classifications, outcomes, or counters.

## Variable registry

The example below applies when an independent reader needs a detailed coverage report and the
workflow uses totals to track gaps. Keep the report in one place and pass its address and the
counts together. Omit these fields for a simple handoff. Declare no default counts.

```json
{
  "coverage_report_path": {
    "type": "string",
    "description": "Canonical completed coverage report path",
    "minLength": 1
  },
  "total_requirements": {
    "type": "integer",
    "description": "Actual number of requirements reviewed",
    "minimum": 1
  },
  "requirements_gaps_count": {
    "type": "integer",
    "description": "Requirements without adequate completion evidence",
    "minimum": 0
  }
}
```

## Coverage action

The producing `agent-directive` records the reviewed edition in the report and returns the values together.

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {},
  "required": ["coverage_report_path", "total_requirements", "requirements_gaps_count"],
  "globalInputs": ["coverage_report_path", "total_requirements", "requirements_gaps_count"]
}
```

The report may use domain terms such as `COVERED` and `GAP`; those classifications remain inside the owning workflow. JSON Schema proves only the returned types and bounds. The agent remains responsible for reading every requirement and making an evidence-based classification.

Use the result only for the edition it covers. After a change, a count from an earlier visit
cannot establish current coverage. A gap returns to its owner. With zero gaps the next
required check can begin.

## Gap check

```json
{
  "type": "condition",
  "id": "check-requirements-gaps",
  "cases": [
    {
      "when": {
        "operator": "eq",
        "left": { "contextPath": "requirements_gaps_count" },
        "right": 0
      },
      "output": "complete"
    }
  ],
  "connections": {
    "complete": "independent-review",
    "default": "fix-gaps"
  }
}
```

:::caution
A zero default is not evidence that review ran. Keep review outputs absent until the coverage
action returns a complete schema-valid response.
:::

## Related

- [Validation Loop](/docs/patterns/validation-loop/) - Re-validation mechanics
- [Replan Pattern](/docs/patterns/replan/) - Extending the plan when coverage finds gaps
- [Todo List](/docs/reference/workflows/todo-list/) - Generic sequential checklist semantics
