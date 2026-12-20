---
title: Which ready flow to use
description: Quick Task, Robust Task and Todo List for everyday tasks, and when to ask your agent for a new flow instead
---

For most tasks you do not choose a flow at all: describe the task to your agent and it picks one.
This page is for when you want to know what it picks between, or to name a flow yourself. Three
universal flows cover clear tasks without special logic; each of them is started by saying so to
your agent, for example "Use Moira Quick Task for this: …".

## Quick Task

Start `moira/quick-task` before analyzing or planning a bounded task. The agent recovers the assignment from the discussion. Independent reviewers check the plan and result against the original decisions. The executor can reopen a faulty plan. A local correction goes straight back to review. In interactive mode you approve the plan and decide whether to accept the result. Autonomous runs deliver without asking for acceptance. Either mode may pause to clarify scope.

**Pick it when** the task is clear and bounded, is not a change to a code repository, and fits a
plan of up to ten steps: a document, a piece of research, a set of edits you want checked. It
needs an agent that can write files.

[Quick Task reference](/docs/reference/workflows/quick-task/)

## Robust Task

Start `moira/robust-task` before analyzing long or critical work. The agent recovers the assignment from the discussion. Independent reviewers check the plan, individual results and the whole outcome. Before retrying, the agent checks what changed and consults related runs only for missing evidence. If progress is blocked, the handoff preserves confirmed results and explains what remains and when work can resume.

**Pick it when** general non-development work is large or important, or likely to run into problems along the way. For repository implementation requiring a complete development lifecycle, select the matching software-development workflow from the current catalog.

[Robust Task reference](/docs/reference/workflows/robust-task/)

## Todo List

`moira/todo-list` checks your list against the discussion or builds one from known outcomes. It works through the items in order. You can revise the remaining work. There is no separate plan review. Before finishing, the agent obtains an independent check of the whole result.

**Pick it when** the steps are clear and just need doing in order.

[Todo List reference](/docs/reference/workflows/todo-list/)

## Product Orchestrator

Use [Product Orchestrator](/docs/reference/workflows/product-orchestrator/) when you need
to decide what would improve a product and whether the result works in use. The lead identifies
the important scenarios and sets the direction before assigning research, design or development.
It carries accepted work forward and judges how the parts fit together.
For staged delivery, put each release after the parts it needs. Verify the version and
audience, check authority and confirm actual delivery before continuing in the same run.
Only you can authorize a proposed prototype, including in autonomous mode.

## Something else

- **A change to a code repository** — `moira/software-development-flow` plans, implements, tests,
  documents and reviews it. See the [Software Development Flow reference](/docs/reference/workflows/software-development-flow/).
- **Research, content, analysis and more** — the [ready workflows catalog](/docs/reference/workflows/)
  lists every bundled flow; your agent reads the current list with `workflow({ action: "list" })` before it picks.
- **Nothing fits** — ask your agent: "Create a Moira flow for …". It builds one through the
  Workflow Management Flow, as simple or as complex as the task needs — it agrees the level with
  you first — and you can use it at once.
