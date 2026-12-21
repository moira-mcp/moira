---
title: Notes
description: Persistent data storage between workflow executions for preferences, results, and cross-workflow communication
---

Notes provide persistent key-value storage scoped to each user. Data saved in notes survives across workflow executions, enabling preferences, accumulated results, and cross-workflow data pipelines.

## Use Cases

- **User preferences**: Store commit style, preferred region, coding conventions
- **Data accumulation**: Weekly analysis results compared over time
- **Cross-workflow pipelines**: Collector workflow saves data, Reporter workflow reads it
- **Session continuity**: Intermediate results survive session archiving

## MCP Tool

The `notes` MCP tool provides these actions for agent access:

```json
notes({ action: "save", key: "commit-style", value: "conventional", tags: ["preferences"] })
notes({ action: "get", key: "commit-style" })
notes({ action: "list", tag: "preferences" })
notes({ action: "history", key: "commit-style" })
notes({ action: "delete", key: "commit-style" })
notes({ action: "stats" })
```

| Action    | Purpose                                   |
| --------- | ----------------------------------------- |
| `save`    | Create or update a note                   |
| `get`     | Read note content by key                  |
| `list`    | List a page of notes with tag/key filters |
| `history` | View version history of a note            |
| `delete`  | Soft delete a note                        |
| `stats`   | Usage statistics and quota info           |

### Key Format

Keys accept alphanumeric characters, underscore, and hyphen. Length: 1-100 characters.

```
my-config          # valid
project_settings   # valid
2024-report        # valid
```

### Limits and pagination

Per-note size, total storage, and retained-version limits come from the active server policy. Use
`notes({ action: "stats" })` for the current total storage limit and usage; rejected writes report
the enforced size or quota boundary. The fixed key and tag syntax limits remain visible in the MCP
schema and validation errors.

`list` returns a page rather than the complete collection. Use `limit` and `offset`, and compare the
returned notes with `total` to determine whether another page is needed.

List and history entries contain short previews, not complete note text. Use `get` to read the
current value, or pass `version` to read a specific version; opening a version in the Web UI also
reads its full text. A truncated preview does not mean the stored value was truncated.

## Automatic Node Types

Three node types execute note operations without agent interaction. They run server-side and continue to the next node automatically.

The snippets are declaration fragments. Define their connection targets and producing agent nodes in the containing graph. Bare template names such as projectName, date, analysisData and metricsData require declared registry globals written before use; node-local values use `node-id.field` instead.

### read-note

Reads notes matching filter criteria into a context variable:

```json
{
  "type": "read-note",
  "id": "load-metrics",
  "outputVariable": "metricsNotes",
  "filter": {
    "tag": "metrics",
    "keyPattern": "metrics-"
  },
  "connections": {
    "default": "process-data",
    "error": "no-data-handler"
  }
}
```

| Property            | Required | Description                                                                  |
| ------------------- | -------- | ---------------------------------------------------------------------------- |
| `outputVariable`    | Yes      | Context variable to store results                                            |
| `filter.tag`        | No       | Exact tag match at any position by default                                   |
| `filter.tagIndex`   | No       | Match only at this position (integer 0–9). Requires a nonempty `filter.tag`  |
| `filter.keyPattern` | No       | Key search term (contains matching, not a prefix guarantee)                  |
| `filter.keySearch`  | No       | Search in key (contains)                                                     |
| `singleMode`        | No       | Object only when the returned page has exactly one match; otherwise an array |
| `connections.error` | No       | Error handler node                                                           |

`read-note` applies the filters before pagination. Its local output `{{load-metrics.metricsNotes}}`
contains one default-sized page. With no matches, the node returns `[]` and follows `default`.

### write-note

Writes data from context to a note:

```json
{
  "type": "write-note",
  "id": "save-results",
  "key": "results-{{projectName}}-{{date}}",
  "source": "{{analysisData}}",
  "tags": ["analysis", "{{projectName}}"],
  "connections": {
    "default": "next-step"
  }
}
```

| Property    | Required | Description                             |
| ----------- | -------- | --------------------------------------- |
| `key`       | No\*     | Note key (required in single mode)      |
| `source`    | Yes      | Context variable or template with value |
| `tags`      | No       | Tags to assign                          |
| `batchMode` | No       | Process array of `[{key, value, tags}]` |

When `source` resolves to an object or array, the value is auto-serialized to a JSON string. Strings pass through unchanged, numbers and booleans convert to their string form.

In batch mode, `source` is a raw context path such as `collect-items.items`, not `{{collect-items.items}}`.

### upsert-note

For a known key, omit `search`. The node creates or updates the exact key produced by `keyTemplate`.
If you supply `search`, the first match wins. A shared tag can select another project's note.

```json
{
  "type": "upsert-note",
  "id": "update-latest",
  "keyTemplate": "latest-metrics-{{projectName}}",
  "value": "{{metricsData}}",
  "tags": ["metrics", "{{projectName}}", "latest-metrics"],
  "connections": {
    "default": "next-step"
  }
}
```

| Property            | Required | Description                       |
| ------------------- | -------- | --------------------------------- |
| `search.tag`        | No       | Search by tag                     |
| `search.keyPattern` | No       | Search within key                 |
| `keyTemplate`       | Yes      | Key if search is absent or misses |
| `value`             | Yes      | Context variable with note value  |
| `tags`              | No       | Tags to assign                    |
| `outputVariable`    | No       | Store upsert result in context    |

The node serializes objects and arrays to JSON. Its local `upsertNoteResult` contains `key`,
`version` and `created`. Only a save at version `1` sets `created` to `true`.

:::tip
Keys, tags and string filters accept `{{variable}}` templates. Use a fixed integer for `tagIndex`.
:::

## Template Syntax

Reference note content in directive and completionCondition fields using `{{note:KEY}}` syntax:

```
Analyze the project using this configuration: {{note:project-config}}
```

Note content is injected before the agent sees the directive. Missing notes produce `[NOTE NOT FOUND: KEY]`.

Template variables inside note content are resolved after injection:

```
// Note "greeting" contains: "Hello, {{userName}}!"
// Directive: {{note:greeting}}
// Agent sees: "Hello, Alice!" (when userName="Alice")
```

## Tutorial: Cross-Workflow Data Pipeline

This example shows two workflows communicating through Notes: a Collector saves project metrics, a Reporter reads and analyzes them.

### Workflow 1: Metrics Collector

Collects metrics and saves them as notes:

```mermaid
flowchart LR
    A[start] --> B[gather-metrics]
    B --> C[write-note]
    C --> D[upsert-note]
    D --> E[confirm-saved]
    E --> F[end-success]
    C -->|error| G[end-error]
    D -->|error| G
```

**write-note** saves the metrics from `gather-metrics` as JSON under a dated key.

```json
{
  "type": "write-note",
  "id": "write-metrics-note",
  "key": "metrics-{{gather-metrics.projectName}}-{{gather-metrics.collectionDate}}",
  "source": "{{gather-metrics.metrics}}",
  "tags": ["metrics", "{{gather-metrics.projectName}}", "raw-data"]
}
```

**upsert-note** saves the same metrics under the project's fixed summary key.
If this save fails, the dated note remains available and the Collector skips confirmation.

```json
{
  "type": "upsert-note",
  "id": "upsert-latest-summary",
  "keyTemplate": "latest-metrics-{{gather-metrics.projectName}}",
  "value": "{{gather-metrics.metrics}}",
  "tags": ["metrics", "{{gather-metrics.projectName}}", "latest-metrics"],
  "outputVariable": "upsertResult"
}
```

### Workflow 2: Metrics Reporter

The Reporter generates a report only if it finds at least one matching note.
An empty page or a read error leads to `no-data`.

```mermaid
flowchart LR
    A[start] --> B[ask-project]
    B --> C[read-note]
    C -->|default| H[check-metrics]
    H -->|found| D[generate-report]
    H -->|default| F[no-data]
    D --> E[end-success]
    C -->|error| F
    F --> G[end-no-data]
```

**read-note** checks the project name in the second tag. Even for a project named `metrics`,
the shared first tag cannot select another project. The key search matches both dated notes and
the latest summary.

```json
{
  "type": "read-note",
  "id": "load-all-metrics",
  "outputVariable": "metricsNotes",
  "filter": {
    "tag": "{{ask-project.projectName}}",
    "tagIndex": 1,
    "keyPattern": "metrics-{{ask-project.projectName}}"
  }
}
```

The report directive reads the latest summary separately by key and includes the page from
`load-all-metrics`. Count each snapshot once, even if the summary repeats it. If the summary
is missing, mention the gap and use the available dated notes.

```
Generate a metrics report.

Latest metrics snapshot:
{{note:latest-metrics-{{ask-project.projectName}}}}

Matching metrics page:
{{load-all-metrics.metricsNotes}}
```

### Running the Pipeline

1. Run Metrics Collector with a project name such as `river`, a collection date and the metrics.
   The project name must fit both the key and the tag (up to 50 characters).
2. Use a distinct `collectionDate` for each separate snapshot. Reusing the same key creates another
   version of that note.
3. Run Metrics Reporter with the same project name. If it finds no data, check the name and access
   before collecting again.
4. For a longer history, page through MCP `notes list` using `tag` and `keySearch`. The tool matches
   tags at any position, so check `tags[1]` before reading each value with `get`. Compare the dates
   and flag any gaps in coverage.

## Web UI

Notes are managed through the web interface at the Notes page (accessible from sidebar navigation):

- Browse notes with key, tags, size, and preview
- Filter by tag or search by key name
- Create, edit, and delete notes
- View version history — a past version on its own, beside the current one, or as a line-by-line
  difference — and restore it; the history dialog is the same one playbooks and global settings use
- Monitor quota usage

## Related

- [MCP Tools Reference](/docs/reference/tools/) — `notes` tool actions and schemas
- [Nodes](/docs/concepts/nodes/) — Automatic node type configuration
- [Templates](/docs/concepts/templates/) — Template variable syntax including `{{note:KEY}}`
