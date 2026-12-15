---
title: Input Schema Reference
description: JSON Schema validation for workflow inputs
---

## Overview

Agent-directive nodes use JSON Schema (Draft 7) to validate agent responses. Validation stops
once it can reject the answer. For example, an array may have several invalid items and the
message may identify only the first one. Check the entire answer against the schema before retrying.

## Basic Structure

```json
{
  "inputSchema": {
    "type": "object",
    "properties": {
      "field_name": { "type": "string" }
    },
    "required": ["field_name"]
  }
}
```

## Type Definitions

### String

```json
{
  "properties": {
    "name": { "type": "string" },
    "description": { "type": "string", "minLength": 10 },
    "code": { "type": "string", "maxLength": 100 }
  }
}
```

### Number

```json
{
  "properties": {
    "score": { "type": "number", "minimum": 0, "maximum": 100 },
    "count": { "type": "integer", "minimum": 1 }
  }
}
```

### Boolean

```json
{
  "properties": {
    "confirmed": { "type": "boolean" }
  }
}
```

### Array

```json
{
  "properties": {
    "items": {
      "type": "array",
      "items": { "type": "string" },
      "minItems": 1,
      "maxItems": 10
    }
  }
}
```

### Object

```json
{
  "properties": {
    "config": {
      "type": "object",
      "properties": {
        "enabled": { "type": "boolean" },
        "value": { "type": "number" }
      },
      "required": ["enabled"]
    }
  }
}
```

## Enum Constraints

### String Enum

```json
{
  "properties": {
    "status": { "type": "string", "enum": ["pending", "approved", "rejected"] },
    "decision": { "type": "string", "enum": ["yes", "no"] }
  }
}
```

### Boolean-like Enum

For Russian responses:

```json
{
  "properties": {
    "confirmed": { "type": "string", "enum": ["да", "нет"] }
  }
}
```

:::tip
Choose boolean or a string enum according to the actual answer contract. Strings `"да"` and `"нет"` are both truthy in template conditionals: compare the selected enum value explicitly instead of treating it as a boolean.
:::

## Optional vs Required

### Required Fields

```json
{
  "required": ["result", "confidence"]
}
```

### Optional Fields with Default

```json
{
  "properties": {
    "verbose": { "type": "boolean", "default": false }
  }
}
```

`default` above is a schema annotation; response validation does not fill an omitted value. Registry defaults have a separate initialization contract.

### Optional Skip Pattern

```json
{
  "properties": {
    "result": { "type": "string" },
    "skip": { "type": "string", "enum": ["yes"] }
  },
  "oneOf": [{ "required": ["result"] }, { "required": ["skip"] }]
}
```

Agent provides either `result` or `skip`, not both.

## Pattern Validation

### File Path Pattern

```json
{
  "properties": {
    "file_path": {
      "type": "string",
      "pattern": "^[a-zA-Z0-9/_.-]+\\.(json|yaml|md)$"
    }
  }
}
```

The preceding path regex is an illustrative format restriction, not filesystem authorization or traversal protection; it also excludes spaces and Unicode paths. Use the actual storage/materialize boundary for path safety.

### Email Pattern

```json
{
  "properties": {
    "email": {
      "type": "string",
      "pattern": "^[^@]+@[^@]+\\.[^@]+$"
    }
  }
}
```

### URL Pattern

```json
{
  "properties": {
    "url": {
      "type": "string",
      "pattern": "^https?://"
    }
  }
}
```

## Array Validation

### Typed Array Items

```json
{
  "properties": {
    "tags": {
      "type": "array",
      "items": { "type": "string" }
    }
  }
}
```

### Object Array Items

```json
{
  "properties": {
    "steps": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": { "type": "string" },
          "status": { "type": "string", "enum": ["done", "pending"] }
        },
        "required": ["name", "status"]
      },
      "minItems": 1
    }
  }
}
```

## Additional Properties

### Strict Schema (Default)

```json
{
  "type": "object",
  "properties": {
    "result": { "type": "string" }
  },
  "required": ["result"],
  "additionalProperties": false
}
```

Rejects any fields not defined in properties. The engine automatically enforces `additionalProperties: false` on all object schemas with `properties`, so this is the default behavior even without explicit setting.

### Allow Extra Fields

```json
{
  "additionalProperties": true
}
```

Explicitly set `additionalProperties: true` to admit extra fields during input validation. For an
agent-directive answer, every object key still needs a top-level output declaration in `properties`
or `globalInputs`; the engine rejects an undeclared key before the step can advance.

## Description for Agents

Add descriptions to help agents understand fields:

```json
{
  "properties": {
    "issues_count": {
      "type": "number",
      "minimum": 0,
      "description": "Number of reproducible blocking findings in the report; zero is valid"
    },
    "evidence": {
      "type": "string",
      "description": "Concrete proof that work is complete (test output, command results)"
    }
  }
}
```

> **note:** Descriptions are shown to agents in validation errors and help prompts.

## Magic Variables

Special variable `execution_note` updates an arbitrary execution note, independently of
[the task name](/docs/concepts/workflows/#execution-task-name):

```json
{
  "properties": {
    "execution_note": {
      "type": "string",
      "description": "Note to identify this execution"
    }
  }
}
```

See [Magic Variables](/docs/reference/magic-variables/) for details.

## Common Patterns

### Yes/No Response

```json
{
  "type": "object",
  "properties": {
    "result": { "type": "string", "enum": ["yes", "no"] },
    "reason": { "type": "string" }
  },
  "required": ["result"]
}
```

### Numeric with Evidence

```json
{
  "type": "object",
  "properties": {
    "error_count": { "type": "number", "minimum": 0 },
    "evidence": { "type": "string", "minLength": 10 }
  },
  "required": ["error_count", "evidence"]
}
```

### Multi-Choice

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": ["create", "edit", "delete", "skip"]
    },
    "details": { "type": "string" }
  },
  "required": ["action"]
}
```

## See Also

- [Magic Variables](/docs/reference/magic-variables/) - Special input fields
- [Validation](/docs/reference/validation/) - How validation works
