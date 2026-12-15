---
title: Workspace Pattern
description: Organize workflow files in a dedicated workspace directory
---

## Purpose

Use a dedicated directory for the plans, results, reports and backups a run needs.
Keep protected sources with their owners and give authorized readers a reference.

## Structure

```
./agent_temp_files_local/moira-ws/{workspace-name}/
├── process-id.txt       # Workflow execution ID for recovery
├── development-plan.md  # Plans and specifications
├── step-1/              # Step-specific results
│   └── step-results.md
├── *.backup.json        # Backup files
└── ...                  # Other working files
```

## Workspace Location

Use the current project's designated ignored working directory. For example:

```
./agent_temp_files_local/moira-ws/{workspace-name}/
```

:::caution
Follow project and caller ownership rules. Do not create an arbitrary directory in the project root or reuse another execution's workspace.
:::

## Naming Convention

Format: `{short-name}-{YYYYMMDD}-{HHMM}`

- `short-name`: Brief task description (max 20 chars, kebab-case)
- Date and time of creation

Examples:

- `wmf-edit-20251211-2145`
- `auth-fix-20251212-0930`
- `api-refactor-20251215-1400`

## Implementation

### The workspace owner

An existing early responsibility resolves the canonical workspace path. If later nodes need a shared
`workspace_path`, declare its string registry entry and promote the owner's answer with `globalInputs`. A node whose only job is choosing or creating a directory adds a turn without
adding judgment.

When stable files come from workflow registry defaults, place a `materialize` node immediately after
that owner. The node supplies a download command for a server-built archive. The agent executes the supported extraction command or the declared context fallback; returning from the node does not prove files were created.

This generic declaration fragment is independent of the bundled Workflow Management Flow. It
assumes a string registry default for each `from` entry, an established `workspace_path`
and a `create-plan` successor.

```json
{
  "id": "materialize-workspace-bootstrap",
  "type": "materialize",
  "basePath": "{{workspace_path}}",
  "files": [
    { "path": "process-id.txt", "from": "workspace_process_id_file" },
    { "path": "guides/planning.md", "from": "planning_rules" },
    { "path": "guides/repair.md", "from": "repair_rules" },
    { "path": "guides/review.md", "from": "review_rules" }
  ],
  "connections": { "success": "create-plan" }
}
```

### Choose materials by reader

One archive can serve several steps. Group questions that arise together in one guide. Split a
large manual where readers need different decisions, and give a shared rule one source. Keep a
one-time instruction in its directive. Each step names the materials it needs, so no one has to
read the whole directory to find a single rule.

| Reader                       | Give them                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Planner or plan reviewer     | The request, later decisions, constraints and `guides/planning.md`                                          |
| Developer fixing a finding   | The finding, a way to reproduce it, behavior to preserve, `guides/repair.md` and applicable project rules   |
| Independent reviewer         | The original requirements and decisions, the actual candidate, relevant observations and `guides/review.md` |
| Participant in a blind trial | Only the goal and the product. Keep expected findings and review notes outside their materials.             |

Write the assignment, analysis, plan and findings when the responsible step has content for them.
Keep reports needed for review, handoff or recovery. Empty report files and a returned path cannot
show that the work happened. Require readers to open the material they rely on. On a supported
file-free route, provide the applicable instructions directly and omit directory setup.

See [Materialize Files](/docs/reference/materialize/) for the complete declaration, archive, path,
security, and failure contract.

### Using the workspace path

Reference `{{workspace_path}}` in subsequent directives. If a path uses `current_step`, declare and initialize that number for its actual consumer.

```json
{
  "directive": "Use {{workspace_path}}/guides/planning.md and the agreed requirements to plan independently verifiable outcomes. Save the plan to {{workspace_path}}/development-plan.md."
}
```

```json
{
  "directive": "Record the observed result, evidence and remaining limits for the reviewer in {{workspace_path}}/step-{{current_step}}/step-results.md."
}
```

## What Goes in Workspace

**Include:**

- `process-id.txt` - Execution ID for workflow recovery
- Plans and specifications (`.md` files)
- Step results and reports
- Backup files before editing
- Temporary analysis outputs

**Exclude:**

- Project source code
- `node_modules` or dependencies
- Large binary files
- Sensitive credentials

## Git Configuration

Keep the designated workspace ignored. Use a local Git exclude unless project policy authorizes a tracked ignore change. For the example location:

```text
# Moira workflow workspaces
agent_temp_files_local/
```

Workspaces are temporary working directories and should not be committed.

## Recovery

When workflow is interrupted, agent can:

1. Read the owned workspace handoff and `process-id.txt`.
2. Confirm that execution belongs to this task and has not been cancelled or replaced.
3. Read `execution({ action: "current_step", executionId })` and resolve outstanding operations first.
   Use the current assignment and the materials this step needs. A pause alone requires no download.

On `GUIDANCE_UPDATE_REQUIRED`, [refresh the run's guides and confirm the active version](/docs/reference/materialize/#refresh-guidance-after-a-version-change).
Protect completed work from starter templates. If a guide moves, update every directive that
names it and make the new path available to earlier runs. Revisit the original decisions when
planning, revising, reviewing independently or resolving a gap.

## Workflow Management Flow Example

Workflow Management Flow resolves `workspace_path`, materializes the process ID, thematic references
and starting templates shared by both branches, and then routes to create or edit work:

```text
get-action-type
  -> materialize-workspace-bootstrap
  -> route-action-type
       | create -> gather-workflow-requirements
       | edit   -> prepare-edit-workflow
```

The archive writes `process-id.txt`, thematic Markdown files under `reference/`, and starting JSON
workflows under `reference/templates/`. String defaults named `workflow_reference_*` and
`workflow_template_*` supply those bodies. Each consumer reads the files its directive names; the
create and edit owners then write their branch-specific requirements and provenance without
duplicating stable references. The [Materialize Files example](/docs/reference/materialize/#apply-it-in-workflow-management-flow)
shows the actual bootstrap paths and registry sources.

## Converting a Manual Bootstrap

Move stable workflow-authored bodies to string registry defaults and deliver them through one
`materialize` node. Remove only the matching static write instructions from agent directives. Keep
dynamic files with the responsibility that judges their contents, and have its completion condition
verify the required files on disk.

## Related Patterns

- [Minimal Graph](/docs/patterns/minimal-graph/) - what earns a separate agent turn
- [Dynamic Files](/docs/patterns/dynamic-files/) - Use `{{workspace_path}}` in file paths
- [Materialize Files](/docs/reference/materialize/) - Deliver stable registry-backed workspace files
- [Step Verification](/docs/patterns/step-verification/) - Store verification results in workspace
