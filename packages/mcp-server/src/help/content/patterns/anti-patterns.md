---
title: Anti-Patterns
description: Common workflow design mistakes to avoid
---

## Overview

Anti-patterns are recurring design mistakes that make workflows unreliable, inefficient, or hard to
maintain. When editing a workflow, Workflow Management Flow (WMF) traces the consequences
of the change. Even a complex workflow can have a local defect.

:::tip
Check the definition available to you. Design guidance does not change a running workflow's
required steps or approvals.
:::

## Step design mistakes

Read a later step and a return for correction as a new worker would. Could they act on the
current decision, explain why the work returned and show when it is complete?

- **Routine status checks.** Requiring `execution_context`, `reminders`, `progress` or
  `current_step` on every visit, polling a child or checking reminders just to finish adds
  work. Moira returns active reminders at completion. Request the smallest useful view for
  a real gap, conflict, diagnosis, recovery, management action or explicit request.
- **Instructions that depend on the chat.** “Fix it as discussed” loses the cause. Supply
  the current finding or its accessible source, the affected result and the applicable limits.
  The incoming route identifies a path. It carries no previous answer. A value left by
  another visit may be stale.
- **Copying a document into an answer.** Return a concise observation or decision for this
  attempt. Keep substantial analysis, primary evidence and material for revision, recovery
  or independent reading at one accessible address. Update the reference after a correction.
- **Reports with no use.** A file saying “verified” tells the next reader little. Ask what
  the worker actually observed. Keep a required record or one that prompts a necessary
  check, even if no later node reads it.
- **Review without a stopping point.** Challenge a plausible failure in proportion to its
  risk. A review can identify missing work, flag unnecessary work or accept the result as
  sufficient. Resolve the relevant uncertainty and stop.
- **Simplifying away a guarantee.** Before removing a step, trace what would happen on
  refusal, repair and resume. Preserve the order from cheap to expensive checks, mandatory
  repeats after material changes and fresh independent acceptance of the whole.

## State and Outputs

### Data Roundtrip

Copying a whole file or tool response into `inputSchema` makes the agent maintain a second
copy. Keep each plan, requirement or review at one stable address. Ask for just the values
needed to decide, check, present or resume the work.

For example, keep the requirements in one readable document. If the author chooses its
location, require the path on outcomes that produce the document. Return any decision or
identifiers needed for handoff. A fixed, shared path usually needs no field. In either case
the recipient must open the current document, check its scope and contents and hold dependent
work if the evidence is missing. The schema can validate a path string even when the file
is empty or stale.

### Decorative Outputs

Before requiring or removing a field, ask what could go wrong without it. A required
`checked: true` can accompany either a careful check or a guess. A successful transition
records the answer. Its truth still needs evidence.

- If no value is needed after the work, the completion condition may suffice.
- If a review routes on the number of findings, return `issues_count` and keep the findings
  in the review itself.
- If a rejected edit must preserve the old value, require the agent to reopen the record
  and report the value it found. This makes a specific observation part of the task even
  when every answer takes the same route and no later step reads the field.
- If refusal ends the run, a required reason can still explain the decision to its recipient.
  Require it only for refusal.

### State Without a Consumer

Keep a value local to the step when its purpose ends there. Before making it global, identify
who writes it, where it is used and who updates it when a decision changes. Remove redundant
state only after checking what guarantee it provides.

### Duplicate Source of Truth

A review report and a full list of the same findings in the workflow can disagree after a
correction. Keep the review at one address. Give the repair owner the current reference and
require them to inspect it. Retain a concise decision or observation where it serves a
separate purpose.

### Context Duplication

An agent's conversation may be unavailable after a pause. Preserve decisions and the sources
needed to resume. Avoid storing directory listings and other snapshots merely because they
appeared in the discussion. Read current data at its source when the task needs it.

### Dynamic Data in Workflow Variables

Storing **dynamic data generated during workflow execution** (file contents, API responses, HTML output, extraction results) in workflow variables. Values are injected only where templates reference them. Repeatedly interpolating large payloads bloats context; an observed value for a real reader is legitimate.

**Detection:** Variables that receive dynamic content through `inputSchema` during execution, where large or growing payloads are repeatedly interpolated instead of keeping a canonical file.

**Scope:** This anti-pattern applies to **data flowing between workflow steps** — NOT to static configuration stored as a `variableRegistry` default. See the [Static Workflow Configuration](/docs/patterns/static-configuration/) pattern for the distinction.

```
❌ inputSchema: { html_content: string }
   Next directive: "Publish {{step.html_content}}"
   // Entire HTML page stored in variable, copied through context instead of keeping a canonical file

❌ inputSchema: { extraction_results: object }
   Next directive: "Analyze {{extraction_results}}"
   // Potentially large extraction data round-tripped through variables

✅ Directive: "Save HTML to {{workspace_path}}/report.html"
   inputSchema: { file_path: string }
   Next directive: "Publish file at {{step.file_path}}"
   // Only the path stored in variable, agent reads file when needed
```

**Exception:** Static instructional content stored as a `variableRegistry` default (rules, standards, checklists) is a **correct pattern**, not variable abuse. These are deliberately placed to ensure the agent sees them on every relevant step. See [Static Workflow Configuration](/docs/patterns/static-configuration/).

### Duplicate Aliases

Two names carry one canonical value — `mode` beside `operating_mode`, `plan_path` beside
`current_plan_file` — so every writer must remember to update both, and a reader cannot tell which
one the routes actually use. An alias needs a proven external compatibility contract, not a
preference for a shorter name.

### Premature Authoritative Derived Data

A count or summary derived from something that can still change is used for routing or shown to the
user as final. The plan length before the plan is approved, the issue count before the review file is
complete, and the item total before the list is confirmed are all provisional.

```
❌ present the step count to the user while the plan can still be revised
✅ derive and present the count after the source it summarizes is fixed
```

## Engine and Variables

### Reimplementing the Workflow Engine

The workflow builds its own runtime with step run IDs, phases, handoff protocols, locks, hashes,
manifests, ledgers, or transaction and deduplication layers without a demonstrated requirement.
Moira already persists the current node, node completion, and graph transition.

**Detection:** A new control value duplicates execution state already owned by the engine and has no
independent observable purpose.

```
❌ create pass IDs and phase state to remember which graph node is active
✅ rely on the execution record and graph connections
```

Add a control mechanism only after showing that the engine's model cannot satisfy a concrete
requirement. The `lock` node is a legitimate exception when real concurrency or ownership requires
it; a decorative locking protocol is not.

### Mechanical Validation State Machine

A workflow recreates the official validator using `validation_passed`, error arrays, counters,
reset expressions, and limit branches. This duplicates platform behavior and can drift from it.

```
❌ change → validation node → validation flags/counters → repair → reset → validation
✅ change and run the official validator in the same node; complete only after it succeeds
```

Use a separate validation node only when validation is itself an observable workflow stage required
by the user, not merely an implementation detail of creating a valid artifact.

### Undeclared Variable / Implicit Promotion

Referencing a bare-name variable that is not declared in the workflow `variableRegistry`, or expecting a node's local output to become a global variable through name matching. Globals must be declared explicitly; a node writes a global only when it lists that name in `inputSchema.globalInputs`.

**Detection:** A bare-name template reference (not a `node-id.name` local and not a system variable like `executionId`) that has no matching entry in `variableRegistry`. Or a workflow that relies on a node's returned key being promoted to a global by name match.

```
❌ Directive references a bare-name variable that is not declared in variableRegistry
   // No registry entry → value is undefined at runtime

❌ Node returns a key and expects it to become global because the name matches
   // No implicit promotion — the value stays a node-local output

✅ Declare every global in variableRegistry
   A node writes a global only via inputSchema.globalInputs (list the name)
   Reference node-local outputs as node-id.name
```

### Declared-But-No-Default Variable

`{{var}}` renders `[[UNDEFINED_VARIABLE]]` at runtime even though `var` is declared in `variableRegistry`; an expression like `var = var + 1` yields `NaN`.

**Detection:** A `variableRegistry` declaration with no `default`, where the variable is not seeded in start `initialData` and not written by any upstream node's `globalInputs`.

```
❌ variableRegistry: { validation_round: { type: "number" } }   // no default
   Directive: "Pass {{validation_round}} ..."  // renders [[UNDEFINED_VARIABLE]]
   Expression: validation_round = validation_round + 1  // NaN

✅ variableRegistry: { validation_round: { type: "number", default: 0 } }
   // Counter starts at a real value; increments and templates resolve
```

Initialize arithmetic inputs before use. Keep review verdicts and evidence outputs absent until their owner produces them; default pass/zero/false can conceal that a review never ran. Schema property defaults do not populate answers. The validator emits a declared-but-no-default warning when a referenced variable has no `default` and is never written upstream.

### Manual Index Management by Agent

Agent manually tracks array indices, counters, or pagination through `inputSchema`. Error-prone and breaks on retry.

**Detection:** `inputSchema` with fields like `current_index`, `next_item_number`, or counter values that agent must calculate.

```
❌ inputSchema: { current_index: number, next_item: string }
   // Agent calculates arithmetic, prone to errors

✅ Expression node: current_index = current_index + 1
   Directive: "Process {{items[current_index]}}"
   // Workflow engine handles arithmetic deterministically
```

### Template-in-Data

A `{{name}}` inside returned data stays literal when interpolated later. The defect is expecting substituted data to be evaluated recursively.

**Detection:** Returned `inputSchema` values that contain bare `{{...}}` template syntax.

```
❌ execution({ action: "step", processId, attemptId, input }) returns: { summary: "Report for {{project_name}}" }
   Next directive: "Publish {{step-id.summary}}"  // {{project_name}} remains literal

✅ execution({ action: "step", processId, attemptId, input }) returns: { summary: "Report for acme-api" }
   // Substituted data values are treated as literal text, never re-parsed as templates
```

Return resolved text when the consumer needs a computed value. Literal template examples are valid data and stay literal; templates execute in author-controlled static fields.

### Template Injection (SSTI)

Untrusted input containing template syntax interpolated into a directive could attempt to dump the variable bag (`{{context.variables}}`), run an `each`/`if` helper, or traverse another node's scope via `node-id.field`.

**Detection:** A directive interpolates a variable whose value comes from untrusted input that may contain `{{...}}` syntax.

```
❌ Directive: "Summarize the user's note: {{user_note}}"
   where user_note = "{{context.variables}}"   // attempt to dump all variables

✅ Interpolated VALUES are literal — the engine neutralizes brace syntax originating from
   substituted data, so {{context.variables}} in user_note renders as plain text.
   Don't echo untrusted template syntax into directives; prefer explicit named vars
   over {{context.variables}} full-dumps.
```

Interpolated values are never re-parsed as templates. Author-controlled static fields are where templates live.

### SystemReminder Modification

System-level consideration. `systemReminder` is static and applied to ALL steps. Step-specific instructions belong in node directives, not in `systemReminder`.

### File Upload via Content

Passing entire workflow JSON through MCP tool parameters for large workflows. Hits size limits.

**Detection:** `workflow({ action: "create", workflow: <large JSON> })` where a file-based upload would avoid copying a large body.

```
❌ workflow({ action: "create", workflow: <large JSON> })
   // May hit parameter size limits

✅ workflow({ action: "upload" }) → follow the returned upload instructions
   // Observe active upload limits and response; do not assume a method or unlimited size
```

### Hidden Runtime in Temporary Tools

A one-off script, generator, or intermediate format written to make one edit becomes an undeclared
dependency: the workflow only works where that tool exists, and nothing in the definition says so.
Perform the edit with the official CLI or API, and keep the workflow JSON the artifact of record.

## Graph Shape and Routing

### Implicit Fix Loops

A directive authorizes blind repetition across an ownership, approval or external-effect boundary. Ordinary diagnosis, repair and focused checking inside one substantive responsibility do not need a node per tool call.

**Detection:** An unchanged action repeats without diagnosis, or a required independent review/user decision is hidden inside a producer turn.

```
❌ Directive: "Keep fixing tests until they all pass"
   // No graph structure, agent loops internally without workflow control

✅ [fix] → [run-tests] → condition(passed?) → [fix] / [next]
   // Explicit graph loop with workflow visibility into each iteration
```

### False Variation

The user is asked to choose between options that reach the same behaviour: two answers routed to the
same node, or a value nothing reads. A choice must have an observable consequence — a different
route, a different request, a different artifact.

```
❌ ask "quick or thorough?" and continue to the same node either way
✅ route the two answers to responsibilities that differ, or do not ask
```

### Declaration/Route Mismatch

The schema allows an answer the graph cannot act on: an enum value with no matching route, feedback
that a rejection route reads but the schema leaves optional, or an error detail required on successful outcomes.

**Detection:** An `inputSchema` value or enum member whose outcome is missing, or a conditional field
required by a route yet not required by the schema on that branch.

```
❌ enum ["yes", "no", "later"] with a case for "yes" only and every other answer falling to default
✅ every allowed answer has a reachable outcome, and a route that consumes feedback
   requires that feedback on the branch that produces it
```

### Procedural Fragmentation

Creating a separate agent turn to make a directory, copy a known value, rename a report, assemble
a prompt from known files, or record the previous step adds coordination without new reasoning. Every
relay turn is also a place where the work can be misreported while nobody adds judgement, and the
owner's own account of it becomes second-hand. The owner of a substantive operation should create its
own artifacts.

### Abstraction Without Reuse

A subgraph, child workflow, adapter, or protocol is introduced to hide local complexity rather than
to serve an independent reusable contract. The complexity stays, and now it is split across two
definitions with a mapping between them.

### A child workflow depends on the parent's internals

“Read the parent's plan, run its approval step and copy its verdict” ties a reusable task to
one caller. Remove the parent's files, step names and progress state from the assignment.
Can the same developer still complete it independently?

Give the developer the decision itself, its scope, constraints, source and observable outcome.
For example, “The user chose to keep the existing file format. If the connection drops after
import, retrying must leave one copy of each row. Report the result and limits.” The caller
manages the relationship and
[coordinates the parts](/docs/patterns/process-revision/#splitting-a-program-into-independent-parts).

Fix duplicate rows within development. If the source cannot distinguish a retry from a second
intended import, keep the step open and pause dependent work and delivery. Explain the evidence,
consequences, options and recommendation. Ask the parent to decide only if it has that
authority. A link alone grants none. If no parent can decide or the user reserved the choice,
[ask the user once](/docs/integration/agent-guide/#waiting-for-the-user). Update the assignment
and resume the same run when authorized. Clarification does not approve the product.

### Lost Conditionality

Consolidating nodes makes work unconditional that used to be skipped: a browser check that only ran
for UI changes, an integration suite that only ran when the touched area required it, a step that a
user could skip. Consolidation must preserve applicability, order, and failure and skip semantics.

## Review and Repair

### Review Loop via InputSchema Instead of Files

Detailed review findings lack a canonical address or are duplicated between report and workflow fields. Node outputs persist; they are not lost just because a retry occurs.

**Detection:** Review/fix cycle where fix node receives feedback only via `inputSchema` text, not via persistent file.

```
❌ Review node → inputSchema: { feedback: string } → Fix node reads feedback from input
   // Detailed findings have no separate address for other readers

✅ Review node writes review.md → Fix node reads review.md
   // Results persist across iterations and retries
```

The positive contract is described in [Subagent Review](/docs/patterns/subagent-review/).

### Review-Loop Control Algebra

An ordinary review loop is expanded into a second state machine with pass IDs, counters, frozen
finding sets, status codes, reset branches, and limit escalation even though none of these values
serve a separate product requirement.

**Detection:** More state is used to control review bookkeeping than to produce and check the
artifact itself.

```
❌ review → pass-id/counter/frozen-findings/status/limit machinery → fix → review

✅ change → review { issues_count } → issues_count == 0 ? next : fix → review
```

:::note
Add retry limits and escalation only when the workflow has a real retry policy that requires them.
Do not add them mechanically to every review loop.
:::

### Unchanged or Unbounded Repetition

A parent tries matching imported rows by name (A). A child tries row position (B). After a pause
the parent plans to assign name matching to another child. That is A → B → A, even under a new task title.

Before preparing another child or retrying, trace the unresolved requirement across related runs.
Recover the original outcome and compare the proposed method and observation with earlier attempts.
If the history is missing, the outcome is unknown or nothing new could settle the question,
keep the step open and hold automatic retries and delivery.
State what remains, who can resolve it and what would allow progress. A newly available stable row
identifier, for example, gives a reason to test a different match. A counter alone does not.

### Mixed Validation and Repair

At an independent review gate, the reviewer also mutates the artifact, so the report no longer describes a frozen version produced by someone else. Keep that review separate and return repaired work to it. A producer may diagnose, fix and rerun mechanical checks within its own substantive responsibility; that does not replace required independent review.

### Repeating Irrelevant Checks

A failure is answered by rerunning broad validation that cannot diagnose or change it — a full test
suite after a rejected publication request, a complete re-review after an unrelated external error.
Route the failure to the closest owner of its cause.

### Reviewer Designing Machinery

A reviewer, instead of proving a defect, proposes new fields, protocols, loops, or abstraction layers
for robustness that no requirement asks for. A reviewer's output is reproducible findings about the
agreed artifact.

### Reviewer Required to Find an Issue

Zero blocking findings is a valid review. A reviewer that must return something searches until it
finds a naming preference or a hypothetical future need, and the repair loop then churns on
non-defects.

### Reviewer Without the Engine Model

Coordination machinery is proposed without checking how the engine actually executes: execution
order, output scopes, transition rules, persistence, and whether any concurrency exists at all.
Verify the engine's behaviour before blocking on a race that cannot happen.

## Validation and Cost

### Wrong Cost Order and Validation Amplification

Expensive or environment-dependent checks run before cheap deterministic ones, so a missing
prerequisite is discovered after a long suite; or a full suite is repeated for a small later change
whose evidence targeted checks already cover.

```
❌ full browser + integration run → then discover the artifact fails schema validation
✅ identity and access → cheap structural checks → runtime checks → expensive checks → review
```

### Mutation After a Final Gate

The final artifact changes after the gate whose evidence it invalidates — a fix applied after the
approving review, a plan edited after acceptance. Every mutation happens before the gates that
depend on it, or the run returns through the earliest gate whose evidence became stale.

### Fixed Semantic Quality Score

Architecture, completeness, testability, or semantic retention is reduced to a threshold number, and
a passing score is treated as permission to accept a regression elsewhere. Required guarantees are
hard gates; cost diagnostics stay separate and cannot compensate for lost behaviour.

The same defect arrives as a minimum: a count of sources, of alternatives, of decision records, of
test cases. What separates a requirement from a fabricated threshold is where the number comes from.
A bound an external contract imposes states an obligation, and its violation is observable outside
the run. A bound invented inside the workflow does not distinguish two states of the result: the
difference between seven sources and eight says nothing about whether the research answers its
question, and it is met by adding the eighth.

**Detection:** ask what the neighbouring value would mean. If nothing, the number stands in for the
reading nobody did.

## Scope and Authority

### Unauthorized Side Effects

Publishing, deleting, overwriting, switching external context, or any other external mutation
performed because a tool permits it. Tool availability is not authorization: the user's task or an
explicit approval is. Different user choices must produce observably different routes or request
semantics.

### Bulk Change Without Responsibility Tracing

A concept is removed or renamed across a workflow after reading a plan rather than the graph. It
takes its routes, artifacts and skip conditions with it silently, and the loss surfaces later as a run
that ends in the wrong place. Before the change, inspect its definitions, all uses, incoming and
outgoing edges, artifacts, failure and skip routes, and any external contract that depends on it.

### Project-Specific Policy Made Universal

One project's VCS, CI, directory layout, command names, UI, test framework, or documentation policy
is embedded in a general workflow, which then misfires everywhere else. A general workflow discovers
the applicable local rules instead of asserting them.

### Planning an Edit Blind to the Source's Own Defects

An edit can work on one route and still fail on another. For example, a new approval step on the
main route offers little protection if a retry still goes straight to publication. Trace the
requested change and its dependencies even when you skip the full audit.

Use the current graph to locate inputs, consumers and indirect effects. Confirm them in the
definition. A change to a question can affect both the notification before it and runs
already waiting there. Check a known refusal and a genuinely open question. Expand the
analysis if you find a common cause or the boundary is unclear.

At `simple` there is no separate audit. A full audit request or an impact you cannot bound
requires at least `standard`. At `standard`, WMF honors the latest applicable choice for the
current source. If undecided, you choose in interactive mode and the agent decides by impact
in autonomous mode. At `complex`, impact assessment is required. A justified local scope
retains the level and its independent reviews.

Run a full audit if requested, required by the applicable rules or necessary because the
impact remains unclear. Resolve conflicting limits with the owner first. Cover the entire
current workflow at the chosen level and all lower levels. Reassess coverage after a
revision or level change.

Which findings to fix is a separate decision. In interactive mode, you choose. In autonomous mode,
the agent includes confirmed defects that block the requested outcome or that it can safely fix
as part of closely related work. It records the rest for later. If you withdraw a repair, WMF
keeps it out of the revised plan and result without reopening the audit decision.

### Mechanical Implementation Plan

A plan becomes an exhaustive script of microsteps, exact commands, file allowlists, local rewrite
order, or implementation pseudocode. This prematurely chooses tactics and prevents the executor
from following dependencies discovered during implementation.

A useful plan fixes the outcome, scope, contracts, invariants, dependencies, acceptance criteria,
behavioral checks, and material risks. Known nodes and files are entry points, not an exhaustive
allowlist, unless an external contract explicitly makes them one.

### Plan That Carries the Deliverable

The mirror image of the previous entry. A plan unit contains the result instead of describing it:
the paragraphs the task is meant to produce, the full text of a brief for another agent, the answer
of an investigation.

Where the deliverable is code, plan and result live in different media and the altitude holds by
itself. Where the deliverable is prose — documentation, briefs, a body of rules, an analysis — they
share a medium and nothing separates them by construction. The plan review then reviews the result,
the result review reads the same text a second time, and no gate has judged the step that was
supposed to produce it.

**Detection:** after the plan is approved, is there work an intelligent executor still has to do? A
unit a later step could satisfy by copying text out of the plan is a unit whose result is already
written there.

### Order of Telling Taken for Order of Work

A checklist supplied by a person is treated as a queue, and the workflow forbids the executor to
reorder it. A list written by a human records their thinking: the condition the first item depends
on is often realised while writing the third and written down there, and a remark that governs the
whole job lands in the middle looking like another item.

Preserve the requested content and scope. When planning, follow dependencies where the user has
left the order open. Once the user or workflow sets the order, use the agreed revision path to
change it.

**Detection:** one prohibition covering both, usually through the word `renumber`, which reads
equally as "do not restate the items" and as "do not work out which runs first".

### Starting the next item while waiting

While an import fix is under review, an agent starts researching the planned export feature.
Reading a shared parser to diagnose the import failure serves the current decision. Delegating
the export research or starting its build early does not. Keep parallel work within the current
stage where permitted. Overlap stages only if the workflow explicitly allows it. Run later
checks when requested, including required repeats and independent reviews.

### Redundancy Required in Every Plan Item

A rule demands that every plan item repeat every nuance and duplicate every cross-cutting action,
unconditionally, because an executor may receive one item alone.

Copies drift when the decision changes. State the
[local consequence of a shared requirement](/docs/patterns/process-revision/#cross-cutting-requirements)
and give each worker access to the current terms.

## Instructions and Context

### Externalizing Critical Instructions to Files

A reference fails when the executor cannot identify or open the right file. Make the current
edition available to each reader, including independent reviewers.

Keep a short rule for a single step in its directive. If the planner, executor and reviewer
need different rules, [deliver separate topics](/docs/reference/materialize/) and name the
relevant file for each role. Keep shared rules in one place. On a version change, refresh the
guides and preserve working documents. Read project instructions from the project itself.

### A Reference With No Address

A body of criteria that outlives the step — planning rules, engineering principles, a review contract
— is carried only as text rendered into node directives, so it has no address anywhere.

A reader that needs one section receives the whole body, again on every visit, although nothing in it
changed since the run began. Worse, a reader outside the run's context cannot be given the text at
all: a subagent never sees the parent's directive, so the parent starts copying the body into a
prompt and the same criteria end up in two places that drift apart.

The defect is the missing address; repeated delivery is only its symptom. The fix is the
[run-owned reference](/docs/patterns/static-configuration/#when-the-text-needs-an-address): keep the
registry default as the source, write it into the workspace once, and let every reader consult the
path.

### Context-Blind Forced Reread

A directive orders the same agent to reopen a file it just wrote and still holds in context, or
tracks `file_loaded` style state to guess what the agent remembers. Name the canonical path and let
the agent read when the content is absent, uncertain, changed, or needed verbatim. An independent
reviewer is different: it inspects its primary sources itself.

### Legacy Capability Scaffolding

Ceremony kept only because earlier models needed it — fixed search counts, filename recipes,
prescribed plan templates, mandatory tool sequences, and microsteps split across turns. Each of these
needs a current contract or a reproduced failure to justify it.

### Directive as a Drill Order

A directive spells out the sequence of moves an executor would derive from the goal on its own, or
raises its voice to make a rule stick — capitals, warning signs, MANDATORY, NEVER, CRITICAL, FIX IT,
NO REPORTS — and usually does both.

Volume adds no executability. There is no state of the world in which "do this ACTUALLY critically"
holds or fails, so nothing can accept or refuse it, and the executor performs the form instead of
judging the work. The steps fail from the other side: they are right only for the case the author
pictured, and an executor meeting a different one either follows them into the wrong result or
ignores the directive, having learned that its words are decoration.

**Detection, two signs.** Remove the capitals and the signs: if the rule stops requiring anything,
there was no requirement, only tone. Or read the steps and ask whether an executor holding the goal
would have arrived at them anyway — a directive built as "STEP 1 … STEP 2 …" can be quiet and still
be a drill order.

## Related

- [Minimal Graph](/docs/patterns/minimal-graph/) - the shape these mistakes distort
- [Subagent Review](/docs/patterns/subagent-review/) - the review and repair contract
- [Validation Loop](/docs/patterns/validation-loop/) - bounded verification around a node
- [Static Workflow Configuration](/docs/patterns/static-configuration/) - when a registry default is correct
