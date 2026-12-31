---
title: Editing Workflows
description: How to modify existing workflows safely
---

## Editing Methods

### Via MCP Tools

For an authorized server edit, use the `workflow` tool with the current revision.
See [Safe Editing Process](#safe-editing-process) for the complete read and write examples.

### Via workflow-management-flow

Start the management workflow before gathering requirements or designing the change.
It provides a conversation guide, authoring references and templates in the workspace.

```typescript
mcp__moira__execution({
  action: "prepare",
  workflowId: "moira/workflow-management-flow",
  parentExecutionId: "none",
});
mcp__moira__execution({ action: "execute", startAttemptId: "<Start attempt ID from prepare>" });
```

Choose `edit` and identify the workflow. State any restrictions on server access and where you
want the result saved.

:::tip
Ask explicitly for a full audit if you want the agent to examine the entire workflow for defects.
The level of the workflow alone does not determine how far an edit reaches.
:::

### Via the Workflow CLI

Repository authors can use the official `moira-workflow` CLI for file-backed edits. First confirm
which checkout supplies a globally linked command, especially when several Moira worktrees exist:

```bash
moira-workflow --version
```

The output includes both the package version and exact source path. Long descriptions and complete
variable schemas can be read from files, avoiding fragile shell quoting:

```bash
moira-workflow ./workflow.json set-description --file ./description.txt
moira-workflow ./workflow.json set-system-reminder --file ./reminder.txt
moira-workflow ./workflow.json set-tags research,verification,complexity:standard
moira-workflow ./workflow.json set-variable-schema result --file ./result-schema.json
```

`set-tags` replaces the whole tag list. A workflow authored by the Workflow Management Flow carries
exactly one level tag, `complexity:simple`, `complexity:standard` or `complexity:complex`; keep it in
the list you pass, or the next edit treats the workflow as having an unknown history.

Routing is edited through the same `update` command. `--cases` replaces the ordered cases of a
`condition` or `agent-directive` node, `--expressions` replaces the expressions it evaluates before
them (an empty array `[]` removes them), and connections are edited by key:

```bash
moira-workflow ./workflow.json update review \
  --cases '[{"when":{"operator":"eq","left":{"contextPath":"review.verdict"},"right":"blocked"},"output":"blocked"}]'
moira-workflow ./workflow.json update review --expressions '["attempts = attempts + 1"]'
moira-workflow ./workflow.json update review --add-connection blocked fix-issues
```

All three target the directive node that produced the verdict: its cases, the counter it keeps, and
the connection a case names. Here `verdict` is a field in `review`'s declared response schema;
`attempts` must already be a declared numeric global with an initial value in `variableRegistry`.
Read a local answer as `node-id.field`. In its own cases a directive can also use the bare field name.

The read-only commands show the result: `schema` prints one `CASE <output> WHEN <condition>` line
per case plus an `EDGE` line per connection, `structure --detailed` lists each case as
`Case: <output> when …`, and `diff` names `cases` among a node's changed fields — so a routing
change is reviewable without reading the raw JSON.

Structure is changed with `rename` and `delete`. `rename` gives a node a new kebab-case id and
rewrites every reference to it — connection targets, `{{node.name}}` templates, routing case and human-gate condition paths,
expressions, list bindings, subgraph mappings and write allowances — and prints each location it
changed. Prose that mentions the id outside a reference stays as it is. `delete` refuses while
another node still leads to the node being removed and names each such edge; decide every one with
`--retarget <source.key>=<target>`, or with `--drop <source.key>` for an output that is not the
source node's main one:

```bash
moira-workflow ./workflow.json rename review independent-review
moira-workflow ./workflow.json delete legacy-check --retarget review.success=deliver
```

To bring a file up to the current definition schema, run `migrate`. When a migration is needed,
it backs up the existing file before rewriting it. Otherwise it reports «Already at schema
version 1; nothing to migrate» without rewriting:

```bash
moira-workflow ./workflow.json migrate
```

Existing-file mutations keep a unique pre-write copy under `workflow-backups/` in the caller's
working directory. This is not a backup of every output: `create` and `copy` create new workflow
files, while `export-node` writes its selected output without automatically backing that output up.

The process view uses the same file-backed authoring surface. Set the complete block list from
JSON with `set-progress` (or grow it with `add-block` / `edit-block`), then give every node its
block with `set-block` — routing nodes included, since the derivation refuses an unowned node. Progress attachment is available on
`user-notification` and deprecated `telegram-notification` nodes; `none` and `false` clear the
corresponding optional fields.

```bash
moira-workflow ./workflow.json set-progress --file ./progress.json
moira-workflow ./workflow.json update implement --progress-node-id implementation
moira-workflow ./workflow.json update implement --progress-active-label "Implement {{unit}}/{{total}}"
moira-workflow ./workflow.json update notify --progress-node-id review --attach-progress-image true
moira-workflow ./workflow.json update approve --human-gate '{"label":"Approve the plan","notify":"off","remindAfter":"1d"}'
```

`--human-gate` marks an `agent-directive` as a step that waits for a person's decision (see
`humanGate` in the node reference) and `--human-gate none` removes the mark; `schema`, `structure` and
`diff` show it.

Here `notify: "off"` suppresses the initial gate message. The one-day reminder still fires
if the answer is pending. Omit `remindAfter` unless that contact is authorized.
The block contract has its own commands: own a node by a block, add or edit a block with its
description, bind a block to the list its steps work through, label a connection that leaves a
block, and explain a return with the cause of the loop and the condition that ends it. Each write
reports how many block-contract diagnostics
remain, so a flow is annotated iteratively until `derive` shows none; `--no-version-bump` keeps
the version while iterating. `--list`, accepted by `add-block` and `edit-block`, takes the binding
as JSON (`items`, `title`, `current`, `done`, `total`, `indexBase`) and `--list none` removes it;
an unknown field, an empty path, an `indexBase` other than `0` or `1` and a binding naming none of
`items`, `current` or `total` are refused on write.

```bash
moira-workflow ./workflow.json set-block present-plan plan
moira-workflow ./workflow.json add-block deliver "Deliver" "Hand the result over" --after execute
moira-workflow ./workflow.json edit-block deliver --summary "Present the result"
moira-workflow ./workflow.json edit-block work \
  --list '{"items":"tasks","title":"action","current":"current_task","total":"total_tasks"}'
moira-workflow ./workflow.json set-label present-plan approved "plan approved"
moira-workflow ./workflow.json set-label review success "review found defects" \
  --cause "The independent review reported blocking findings." --exit "The review passes."
moira-workflow ./workflow.json derive
```

Validate the definition with `validate` and inspect the full `schema` alongside the JSON.
For declared progress, resolve `derive` diagnostics. Check relevant behavior and keep
required independent review.

For a complete planned rewrite, `sync` preserves the destination identity and its catalog migration
aliases in `previousSlugs`. The catalog reader validates those aliases separately; only the
executable graph is passed to the engine validator. Aliases always come from the real destination,
not from a workspace copy. A metadata or graph validation failure leaves the destination unchanged.
The standalone `validate` command exits unsuccessfully for either class of error, so an agent or CI
script can use it as a real gate without weakening runtime/upload graph validation.

```bash
moira-workflow ./workspace/workflow.json sync ./workflows/production/flows/<flow>.json
moira-workflow ./workflows/production/flows/<flow>.json validate
```

Before reviewing or changing a graph in WMF, print its complete deterministic control-flow schema:

```bash
moira-workflow ./workflows/production/flows/<flow>.json schema
```

The schema names every real node and labelled connection, conditions, cycles, declared outputs and
mappings, context references, normal start paths, explicit teleport-only regions, and disconnected
components. When the workflow defines a process view, the same projection includes every
ordered block, any legacy display edge still stored on it, and every node-to-block mapping. It is a read-only structural
projection for agent or human reasoning; it does not run the workflow, interpret workflow-specific
meaning, or claim that a structurally visible route is semantically correct.

### How workflow-management-flow handles edits

The agent preserves the complete source versions in the workspace and records which one it uses
and why. With a local-only or offline instruction, it uses only local sources. Saving to a server
then requires new permission for that server.

The agent uses your stated mode for the run, infers it when unambiguous (for example, from an
autonomous parent run), or asks once. In `interactive` mode you approve the edit plan when there
is one and review the result. In `autonomous` mode the agent skips those approvals and reports
the result. In either mode, it reuses decisions that still apply and explains the options and its
recommendation when only you can resolve a remaining question.

#### Scope and review

The agent checks the requirements against your original request, examples and later decisions,
including material you approved by reference. Suggestions count only if you accepted them. Private
material stays at its authorized source. The agent records a safe reference that an authorized
reviewer can follow. At intake, `request_basis` carries the request or that reference.
Reuse current workspace guides. On `GUIDANCE_UPDATE_REQUIRED`, refresh and confirm the guidance
before continuing. If a required guide is missing, restore it first.

The agent starts from the workflow's `complexity:` tag. Without one it assesses the workflow and
your request. The tag records the final level, not which checks ran on a particular revision.

- **Simple** edits follow the current requirements directly, with no separate plan or full audit.
  An independent reviewer briefly checks the requirements and the complete result, explaining
  why any open questions can safely wait.
- **Standard** edits include a plan and full quality review. A separate audit of the whole source
  for known defects is optional. Without it, analysis covers the change and its dependencies.
- **Complex** edits require an impact assessment before planning. For a local change the agent
  follows the affected inputs, transitions and indirect effects. For example, changing when a
  question is open can affect existing pauses and messages sent before the question appears.

Widen the assessment for systemic findings. A full audit applies when you request it, when a rule
requires it or when the impact cannot be bounded. A late full audit request on a simple edit
returns to the level decision before rebuilding. The agent uses at least standard and applies
the existing choice without asking again. Resolve conflicting permissions before proceeding.

In interactive mode you decide any open question about the optional audit and required or
commissioned repairs. In autonomous mode the agent decides within its authority. A refused
required fix blocks affected work. New optional suggestions stay outside the edit.
Keep bounded analysis in the edit requirements and a full audit in its own report.

A bounded assessment preserves the level and its reviews. A review can raise the level for
the whole workflow. Only your explicit request in interactive mode can lower it.

After feedback, the agent checks affected decisions against the discussion and updates the
requirements. It preserves unaffected decisions, records the basis for each withdrawal and
compares the result with the preserved source to remove withdrawn changes, even from an
earlier build. Changing the list of fixes alone leaves the audit decision intact. Changing that
decision reopens it before planning. A different source or destination requires fresh comparison
and a check of the requirements and level. After a source change, retain only applicable agreed
fixes and reassess audit scope. If the assignment expands, check the level before building.

Trace the change through the actual architecture, inputs, dependent decisions and returns.
A wording change that preserves meaning can leave earlier evidence valid. A change to an
approval condition can affect existing waits and every route to publication. Keep required
checks. Prescribe a method when the outcome, contract or safety depends on it.

At standard and complex levels, independently review the plan before announcing or using it.
At every level the author validates the actual definition with the official CLI before
independent review of the whole. For each new judgment give a fresh reviewer one assignment
with the original decisions, constraints, criteria, sources and fixed edition. The reviewer
forms a view before considering prior findings and replies. Split disclosure only if a hint
would bias the observation.

For a behavioral defect show the action, expectation and failure through the real interface,
safe reproduction or reliable incident evidence. For a design conflict cite the obligation
and the affected route. A hypothesis alone warrants no repair. The author fixes the cause.
The reviewer who raised the issue checks bounded fixes across all intervening changes and
affected uses, or weighs new evidence on unchanged work. Only the reviewer changes the verdict.

Repeat the [full applicable review](/docs/reference/workflows/workflow-management-flow/#independent-review-and-corrections)
with a fresh reviewer if premises, criteria or architecture change, impact is uncertain,
the reviewer is unavailable or loses context or independence, or either side requests it.
Hold approval and dependent writes for missing authority, required evidence or unresolved
material disputes. Identify who can resolve the issue and what would allow work to resume.

#### Saving the reviewed file

Approving the result or identifying a project file grants no write permission. You can keep the
reviewed file in the workspace, authorize an update to one existing project file, authorize a
server save, or authorize both. For example, “Update the project file only” leaves the server
unchanged. The agent checks the target and preserves its identity during synchronization.
In either mode, supply a missing path only for the verified, authorized existing target.
Never replace a path recorded at `prepare-edit-workflow`. After a pause or changed decision,
reconcile both operations and recheck each permission before acting. Continue an open question
without a duplicate notice. Revocation stops pending writes and preserves earlier effects.

Before requesting an upload URL with `workflow({ action: "upload" })`, verify the account, owner,
target and authorized visibility. POST the reviewed JSON as the `workflow` file in a multipart
form. Set `visibility` explicitly to `public` or `private`, preserving existing visibility unless
you have permission to change it. Omitting the field selects `private` even on update, regardless
of the value in the file.

- `standard` uses neither special flag. For an edit, confirm the ID targets your existing workflow.
- `copy_new` requires explicit permission for a separate copy. Use only `forceNew=true`. The server
  ignores the file ID but can still reject a conflicting public slug.
- `admin_override` requires administrator rights and explicit permission to replace another owner's
  workflow. Use only `adminOverride=true`. A public slug can take precedence over the file ID.
  Resolve any conflict before sending.

Check the actual ending (`end` or `end-cancelled`). Use `execution_context` for missing evidence.
Use `delivery_ref` to find the record of this revision and its operations. Compare the permissions
(`upload_confirmed`, `sync_authorized`) and selected `upload_method` with the actual outcomes
(`upload_success`, `repository_result`). For a server save, verify ID, owner, slug, visibility, version and full
definition against the authorized request. For a copy, also verify the original is unchanged.

With `repository_result=written_unverified`, the project file was written. Compare it with
the reviewed edition and finish the required checks without writing again. Only `synced`
confirms successful verification. Keep the history when the edition changes and establish
the new edition's results separately.

If a reply is lost, check the original operation and destination without writing. An unresolved
result (`unknown`) blocks retries and dependent updates. Reuse a verified success. Retry only
after confirming no write occurred and identifying a reason to expect success. Keep the last
authorized method only while the permission still applies. Skipping a failed upload allows a separately authorized
project update. Cancelling stops remaining writes and leaves completed ones in place.

## Change Types

### Update Metadata

```typescript
mcp__moira__workflow({
  action: "edit",
  workflowId: "my-workflow",
  changes: {
    metadata: {
      version: "2.0.0",
      description: "Updated description",
    },
  },
});
```

### Update Node Content

```typescript
mcp__moira__workflow({
  action: "edit",
  workflowId: "my-workflow",
  changes: {
    updateNodes: [
      {
        nodeId: "task-node",
        changes: {
          directive: "New directive text",
          completionCondition: "New condition",
        },
      },
    ],
  },
});
```

### Add Nodes

```typescript
mcp__moira__workflow({
  action: "edit",
  workflowId: "my-workflow",
  changes: {
    addNodes: [
      {
        type: "agent-directive",
        id: "new-node",
        directive: "New task",
        completionCondition: "Task complete",
        connections: { success: "existing-node" },
      },
    ],
  },
});
```

### Remove Nodes

```typescript
mcp__moira__workflow({
  action: "edit",
  workflowId: "my-workflow",
  changes: {
    removeNodes: ["node-to-remove"],
  },
});
```

:::caution
When removing nodes, update connections in other nodes that referenced the removed node. The
CLI's `delete` does this with you: it refuses until every incoming edge is retargeted or dropped.
:::

## Safe Editing Process

1. **Load the complete baseline**

   ```typescript
   mcp__moira__workflow({
     action: "get",
     workflowId: "my-workflow",
     includeNodes: true,
     includeValidation: true,
   });
   ```

   Keep the returned revision and read all node definitions, connections, variable declarations,
   runtime policy and progress bindings before choosing the affected dependency set. Omit node
   pagination here; if you deliberately paginate, collect every page. `get-structure` is a summary,
   not an editing baseline. Inspect referenced subgraphs or playbooks when the change depends on
   them, within the authorized scope.

2. **Find nodes if needed**

   ```typescript
   mcp__moira__workflow({
     action: "search-nodes",
     workflowId: "my-workflow",
     query: "search term",
   });
   ```

3. **Inspect individual nodes if needed**

   ```typescript
   mcp__moira__workflow({
     action: "get-node",
     workflowId: "my-workflow",
     nodeId: "node-id",
   });
   ```

4. **Apply changes**

   Pass the baseline's returned revision as `expectedRevision`. On conflict, reload the current
   definition and reconcile the intended change; do not overwrite a newer graph blindly.

   ```typescript
   mcp__moira__workflow({
     action: "edit",
     workflowId: "my-workflow",
     expectedRevision: baselineRevision,
     changes: {/* ... */},
   });
   ```

5. **Check the saved definition**

   ```typescript
   mcp__moira__workflow({
     action: "get",
     workflowId: "my-workflow",
     includeNodes: true,
     includeValidation: true,
   });
   ```

   Read the returned `validation` alongside the complete saved definition. To validate an authored
   definition before saving, call `workflow({ action: "validate", workflow: completeWorkflow })`.
   Here `completeWorkflow` is the complete authored workflow JSON, not a workflow ID, structure
   summary or the response envelope from `get`. Preserve its graph and extension fields.

## Editing Without Extra Machinery

Keep these editing tools and checks with the author. In the resulting workflow, give each
step that edits project files the project's applicable formatting and static checks, including
on returns. Inspect automatic changes and repeat affected checks. Preserve read-only review
and exact restoration. Leave execution IDs, transport and recovery to Moira. Check the actual
result at its point of use and confirm any required external effect.

Make the change with the official MCP actions or the workflow CLI, and validate the real artifact
before you finish. A one-off generator, a migration script, or an intermediate format written to make
one edit becomes an undeclared dependency: the workflow then only round-trips correctly where that
tool exists, and nothing in the definition says so. The workflow JSON is the artifact of record.

## Reconciling Repository and Server Copies

A bundled workflow can have a repository file and a server catalog entry. For an offline edit,
use only local sources. When server access is allowed, match the public `owner/slug`, internal
UUID and local path, then compare the complete definitions. Reuse an authorized workspace copy
when its identity, version and full contents match a current authorized read. Otherwise, if
permitted, download the definition to the private workspace using a one-time URL.

```typescript
mcp__moira__workflow({ action: "download", workflowId: "moira/quick-task" });
```

When the two differ, decide the baseline deliberately: which definition the requested change actually
targets, which is newer by `metadata.version`, and what each one would lose. Combining the two JSON
documents mechanically produces a graph neither side reviewed.

Changing a bundled workflow's slug changes its catalog identity. To rename it without leaving the old
entry active after an upgrade, add the old slug to the catalog-only `previousSlugs` array. The loader
migrates that entry under the same owner and preserves its database ID; it fails if more than one
declared previous identity exists, rather than guessing or creating a duplicate. Do not use
`previousSlugs` to merge unrelated workflows.

## Updating Connections

### Single Connection Update

```typescript
{
  updateNodes: [
    {
      nodeId: "source-node",
      changes: {
        connections: {
          success: "new-target-node",
        },
      },
    },
  ];
}
```

### Routing

Both routing node types — `condition` and `agent-directive` — decide through ordered `cases`, and
both accept `expressions` that run before them. A node's outcomes are its `cases` and the
`connections` keys they name, so change the two together and every case still names an existing key:

```typescript
{
  updateNodes: [
    {
      nodeId: "condition-node",
      changes: {
        cases: [
          {
            when: { operator: "eq", left: { contextPath: "inspection.status" }, right: "success" },
            output: "passed",
          },
        ],
        connections: {
          passed: "success-node",
          default: "retry-node",
        },
      },
    },
  ];
}
```

Here `inspection.status` is a field produced by an existing inspection node. On an agent-directive
node the same three fields are edited the same way. Its default output is
`success` rather than `default`, its cases read the context after the node's own validated answer
has been merged, and `error`/`timeout` stay reserved for control flow — no case may name them:

```typescript
{
  updateNodes: [
    {
      nodeId: "review",
      changes: {
        expressions: ["review_round = review_round + 1"],
        cases: [
          {
            when: { operator: "eq", left: { contextPath: "review.verdict" }, right: "blocked" },
            output: "blocked",
          },
        ],
        connections: {
          success: "merge",
          blocked: "fix-issues",
        },
      },
    },
  ];
}
```

The review node must declare `verdict` in its response schema, and `review_round` must be a declared,
initialized numeric global before this expression increments it.

**Decide on the node that has the evidence.** When a step's own answer decides where the run goes,
move the cases onto that step and let `success` carry the remaining outcome; a single-purpose
counter or derived total becomes an `expressions` entry on the node that already runs there. Every
extra node is a hop the reader must follow and another place the decision and the evidence can drift
apart. Keep a separate `condition` or `expression` node when it reads better alone — several
producers share the decision, it reads state no single node produced, a named decision point helps
the reader of the process view, or the computation deserves its own place in the route. A node whose
only job is to route or count what the preceding node already knows is avoidable routing
scaffolding; folding it is an edit that removes the node and moves its `cases` and `connections`
onto its predecessor.

The same fields are edited file-side with `update --cases` and `update --expressions`, described
under «Via the Workflow CLI» above.

## Version Control

### Definition versions and saved history

Three values describe different things:

- `metadata.version` is the author's semantic version, such as `1.1.0`.
- `revision` from `workflow` (`get`) is the current write token. Pass it as `expectedRevision` when
  applying a guarded edit or rollback; it is not a historical snapshot number.
- `revision` in `workflow` (`history`) identifies an immutable snapshot of the complete saved definition.
  Separate saves retain separate snapshots even when their semantic versions are equal.

History compresses complete definitions and reuses identical content within a workflow. Each save
still retains its own history number, author and time; storage reuse does not discard revisions.
Reading or restoring a snapshot does not require replaying earlier changes, and JSON is returned
in a readable format.

Reading, comparing or restoring history requires editing authority: ownership or an explicit
`edit` grant, directly or through a group. Public visibility or a `use` grant alone does not expose
past private definitions. History records definition
writes, including catalog synchronization and stored-schema upgrades. When a definition has no
recorded history, its actual current content becomes the baseline before its next content write;
earlier unrecorded saves cannot be recovered. CLI file backups are separate from server history.

List the available snapshots, then read a selected snapshot or compare two returned numbers:

```typescript
mcp__moira__workflow({ action: "history", workflowId: "my-workflow" });
mcp__moira__workflow({ action: "get-revision", workflowId: "my-workflow", revision: 1 });
mcp__moira__workflow({
  action: "compare-revisions",
  workflowId: "my-workflow",
  fromRevision: 1,
  toRevision: 2,
});
```

Replace `1` and `2` with snapshot numbers returned by history. An absent snapshot is an error,
not an empty comparison. The snapshot contains the full graph, including registry, runtime policy
and process presentation, rather than only the fields visible in the browser editor.

Before restoring, read the current definition with `workflow` (`get`) and retain its write token.
After inspecting the selected content, pass that token to rollback:

```typescript
mcp__moira__workflow({
  action: "rollback",
  workflowId: "my-workflow",
  revision: 1,
  expectedRevision: currentWriteRevision,
});
```

Here `currentWriteRevision` is the `revision` from that current read, and `1` is the chosen history
number. Rollback validates and migrates the selected definition, preserves the existing workflow's
ID, owner and current sharing, and appends a new snapshot. The result returns the new write
`revision`, new `historyRevision` and `restoredFrom`. A stale token produces
`WORKFLOW_REVISION_CONFLICT` without changing the graph or history: reload and reassess the intended
restoration before retrying. Soft deletion retains history; permanent deletion removes it.
Content rollback is separate from an administrator restoring a deleted workflow.

Restoration leaves each run at its current step. If the restored `metadata.version` triggers
`GUIDANCE_UPDATE_REQUIRED`, the agent must [refresh and confirm the guidance](/docs/reference/materialize/#refresh-guidance-after-a-version-change)
before continuing, even on a compatible step. If the step itself changed incompatibly, inspect
it with `execution` (`diagnose`) and choose an authorized `execution` (`recover`) target.
Do not submit a stale answer, skip unfinished work or repeat an uncertain effect. See
[stale presentation diagnosis and recovery](/docs/integration/troubleshooting/#current_presentation_stale).
For browser inspection and guarded restoration, see the
[flow page](/docs/guides/flow-page/#version-history).

### Increment Version

Use semantic version changes to communicate the meaning of an authored change:

```typescript
{
  metadata: {
    version: "1.1.0"; // was 1.0.0
  }
}
```

Version semantics:

- **Major** (2.0.0): Breaking changes, restructured flow
- **Minor** (1.1.0): New features, new nodes
- **Patch** (1.0.1): Bug fixes, text corrections

### Compare Versions

To compare two different workflow definitions, rather than snapshots of one workflow, use `diff`:

```typescript
mcp__moira__workflow({
  action: "diff",
  workflowId: "my-workflow",
  compareWorkflowId: "my-workflow-old",
});
```

## Common Edits

### Fix Typo in Directive

```typescript
{
  updateNodes: [
    {
      nodeId: "task-node",
      changes: {
        directive: "Corrected directive text",
      },
    },
  ];
}
```

### Add Required Field to InputSchema

```typescript
{
  updateNodes: [
    {
      nodeId: "input-node",
      changes: {
        inputSchema: {
          type: "object",
          properties: {
            existing_field: { type: "string" },
            new_field: { type: "string" }, // added
          },
          required: ["existing_field", "new_field"], // updated
        },
      },
    },
  ];
}
```

### Insert Node in Flow

```typescript
{
  addNodes: [
    {
      type: "agent-directive",
      id: "inserted-node",
      directive: "New step",
      completionCondition: "The new step's stated result is verified",
      connections: { success: "original-target" }
    }
  ],
  updateNodes: [
    {
      nodeId: "original-source",
      changes: {
        connections: { success: "inserted-node" }
      }
    }
  ]
}
```

## Validation Errors

### Missing Connection Target

```
Error: Node 'task-1' connection target 'missing-node' not found
```

Fix: Update connection to valid node ID.

### Orphaned Node

```
Warning: Node 'orphan-node' is not reachable from start
```

Fix: Add connection from another node or remove orphaned node.

### Invalid Node Type

```
Error: Unknown node type 'custom-type'
```

Fix: Choose a built-in type from the [Nodes reference](/docs/concepts/nodes/). For a namespaced
extension type, make sure its extension is installed. A validator without authoritative live
registry data reports the type as unresolved; a live registry that does not contain it reports an
error.

## See Also

- [Creating Workflows](/docs/guides/workflow-creation/) - Building new workflows
- [MCP Tools](/docs/reference/tools/) - Tool reference
