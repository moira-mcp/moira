---
title: Reading a run
description: How to read one execution as a process on the run page, follow its route, and answer a waiting step
---

Opening an execution in the web UI (`/executions/<id>`, or `/admin/executions/<id>` for an
administrator with cross-user management enabled) shows the **run page**: one run of a workflow
shown as the process the workflow declares. The diagram follows the recorded route through the
blocks. Their order alone tells you nothing about which ones ran.
A workflow without a process view (`progress`) shows the technical node graph and the
variables panel instead.

The header shows the canonical task name, the run's own flow name and its arbitrary note separately.
An own-run live rename refreshes the name without reloading the definition or resetting reading
position. Responses from a run you have left cannot replace the current run or redirect its answer
and variable-edit controls. Without authored progress, the page retains the technical graph and
variables, with metadata identity but no invented process stages.

## Opening a run from the list

Open **Executions** and choose the task name on a card. The card shows the start time separately
from the last recorded accepted step. Editing a run's note or tags leaves that step time unchanged.
**Last step unknown** means no retained accepted-step observation is available; a missing start
time is not replaced with another date. Notes, status, locks and refusal counts provide context
before opening the run. An administrator with cross-user management enabled can use the admin
run list, which also identifies the owner and is not filtered by analytics exclusions.
In either list, the **Locked** filter counts matching runs across all pages.
If your session changes while you inspect another person's run from **Executions**, Moira
returns you to the list. Reopen the run if you still have access.

## Finding runs by tag

In **Executions** (`/executions`), select a tag on a card or type it under **Match all tags
(case-sensitive)** and press Enter or **+**. Enter one tag at a time. For example, select
`Atlas` and then `QA, mobile` to find runs with both tags. The comma belongs to the second tag.
Runs may have other tags too. Neither `atlas`, `Atlas-next` nor a note mentioning Atlas matches
the tag `Atlas`.

Combine tags with text search, workflow and status. For example, choose **Locked** to find
matching runs with an active lock. The total covers all matching pages. Changing the tag filter
returns you to page one. While the list updates, check the filters shown with the results.
The previous results stay visible with page controls disabled until the new filters load.
If loading fails, choose **Retry**.
The banner of locked runs above the list is independent of these filters.

Select the tag again or use **×** to remove just that filter. **Reset** clears all filters
and restores the default sort order. Your saved tags stay on the runs.

## Editing tags on your run

Open your run from **Executions** and choose **Tags** in the header. Only the owner can edit
tags, even after completion or a stop. Administrators can inspect other people's tags.
You can still edit your tags if the diagram fails to load.

Add each tag with Enter or **+** and remove tags with **×**. You can use up to 10 single-line
tags of 1–50 characters each. Some symbols count twice. Leave out control and formatting
characters. Moira trims spaces at the ends, keeps internal spaces and ignores duplicates.
Choose **Save tags** to replace the whole set.
To clear it, remove every tag and save. Editing tags leaves the agent on the same step.

If the run or its tags change while you edit, compare your draft with **Current tags**.
**Load current tags** replaces your draft with the saved set. **Keep my draft** lets you
continue editing. Add any changes you want to keep from the saved set before choosing
**Save tags** again. If Moira cannot confirm a save, keep a copy of your draft and open
the run in a new tab to check the saved tags before retrying.

## Views

The two tabs above the picture show the same run in two ways; the choice is in the URL as `view`.

- **Map** (default) — the process as a diagram with its table of contents. The header above
  names the run: its task, its goal and the projection's facts as chips. The diagram draws the
  blocks left to right in process order: the main sequence on one row, each side branch on a row of
  its own above or below it, and a block many others lead into or that only loops reach beneath
  them. Each block is one card: a title band with the block's number badge, its name and its
  status, then its description and its fact chips (steps, time spent, pass count, `done/total` for
  a block bound to a list), with a column of input ports on the left and output ports on the
  right. A port names the transition and the block at the other end. A transition that sends the
  work back is a dashed return port marked ↻, every transition a block makes to itself shares the
  double port under the card, and a long link runs through the nearest free lane between rows
  rather than over the diagram. Hover a port or a line to light that one transition and read its
  condition or, for a return, its cause and exit; hover a card to light every connection it takes
  part in; click a port or a line to travel to the other end; select a block to keep its lines
  lit. The steps chip opens a tooltip listing the block's steps as small cards — click one to open
  it on the graph. The block the run is on is marked _in progress_, _agent on the step_ or
  _waiting for you_ and breathes; a completed block shows a tick, a block that ran several times
  its pass count (×2, ×3), a block the run bypassed is struck through as _skipped_, and blocks not
  reached yet are dimmed. The map opens on the current block; scroll or drag to pan, pinch (or hold
  Ctrl and scroll) to zoom; the fit control shows the whole process. The contents on the left lists
  every block with its status, pass count, `done/total` and, when the owner's other completed runs
  of this version give one, how long the block typically takes; click one to select it and move the
  camera there.
- **Graph** — the technical node graph: every workflow node as a step card grouped by block in
  process order, the run's block statuses as the groups' tints, the step the run is on breathing
  and the steps it has been through toned as done. A step card has the same title band, side ports
  and fact chips as a block card on the map; its chips carry the directive, the fields it must
  return and its expressions — hover one to read the full text. Every connection is drawn as a line
  between side ports, loops and links into other blocks included; an output port is named by the
  case that selects it, `success` and `default` are the outputs taken when no case holds, and
  `error` and `timeout` are control outputs. Hovering, clicking and selecting work exactly as on
  the map. The block selected on the map keeps its group ringed here, and the contents beside the
  graph moves the camera to a block's group. Clicking a card opens the panel's node level: the
  directive, the completion condition, the returned fields, the expressions, the cases, the
  connections as `output → target` with the case that selects each output, the validation, the
  playbooks and a catalog-drawn node's configuration, with a breadcrumb back to the block and a
  "Show on the graph" action that brings the step into view. When the graph opens on the current
  step or moves to a chosen step, its whole card fits in the diagram pane; zoom in to read a card
  that appears small in a narrow pane. The graph follows the run's current step. Once you travel
  inside it (the finder, a port, an arrival chip), it keeps your step in view until the run moves
  to another step.

Both views share one toolbar above the diagram: the **Map / Graph** switch, the contents fold
button, the route cursor, the step finder (it answers "which block is this step in" and, on the
graph, opens that step), the layout presets, zoom and fit, the navigator switch, the compass, the
status legend and **What is this?**. The presets re-lay the open diagram and bring the camera
back to the block you were reading; each view words them for what it moves — on the map _Rows_,
_Compact_, _Balanced_ (branches on both sides of the main line) and _Top to bottom_, on the graph
_Stacked groups_, _Compact_, _Groups in a row_ and _Steps top to bottom_ — and both views follow
the one you chose. The compass opens a note on how to read the view that is open and remembers
whether you left it open.

Switching tabs keeps the page as it is: the map keeps its selected block, the graph the position
you left it at. The diagram can show a local placeholder while its presentation first loads;
the page does not reload, and the header, panel and selected block stay available.

## The cursor

The slider above the picture is the **route cursor** (`at` in the URL). Dragging it, or clicking a
step in the route, shows the run as it stood at that step: the map and the panel show the block
statuses of that moment, and the variables tab shows the values written up to it. "Show whole run" returns to the present.

## The panel

The panel's tabs form one strip that wraps on a narrow panel instead of scrolling; hovering a tab
says what it holds, a count badge on **Errors** gives the number of recorded errors (a second,
amber count says how many steps ran without a playbook they name), and a `!` badge on
**Variables** or **Locks** means you can answer the paused step from the page or a lock is active.

- **Block** — the selected block (the current one by default): its status, description, outcome
  text, a muted facts line (steps, how many times it ran, visits), then **Time** — every pass
  through the block with when it started, when it ended and how long it took, the pass in
  progress ticking, the total, and beside them how long a pass and a whole run through this block
  typically take across the run owner's completed runs of this workflow version; a pass recorded before
  timestamps existed shows "—", never "0 s". A block bound to a list shows the list as a
  **checklist** — `done of total`, each item with its state and time, the current one marked (a
  binding that only counts shows the counters). **Where it leads** words the transitions,
  including why a loop happens and when it ends; **What happened here** is the block's route
  facts — each visit with the connection it left through, what it changed and who set it; then
  its steps as cards of one shape — the type badge in the same place on every card, then the
  step's name, the first sentence of its instruction and the fields it must return, the evidence
  Moira validates before the run continues. Clicking a step opens it on the graph view and at the
  panel's node level.
- **Variables** — the run's values as two collapsible groups of aligned rows: every declared
  variable (name, current value, a small count that opens the history of the steps that changed
  it) and every step's outputs under its step. Objects open as a tree inside the row. A declared
  variable the workflow's `runtimePolicy` allows to be edited at the current step is an input in
  its row: change it and save. A value set from outside the flow is marked _adjusted_. The
  filter narrows both groups; the expand button opens the same panel in a larger window.
- **Errors**, **Steps**, **Locks** — the execution's error history (and, above it, the steps
  that ran without a playbook they name — the process continued with a placeholder in place of
  that text, so this is not an error, but it is named with the step), every step of the definition
  on the same cards as the Block tab (block by block, the steps the run has visited marked
  completed, the current one marked), and lock history.

## Who is waited for

A paused run says who it waits for. _Waiting for you_ appears only when a person must act — a
PIN gate (a `lock` step), a step the workflow marks as waiting for a person's decision
(`humanGate`), or a question the agent raised because it cannot go on without you. For a marked step
a banner under the header says what you are asked to do; for the agent's question it shows the
question and the choices the agent offered. Either way the answer goes to the agent in the chat. The
agent's question goes away when the agent acts again or the run leaves the step, not when you edit a
variable here. A line under the banner says whether you were notified about the wait — sent through
which channels and how long ago, a reminder sent, still on its way, that no notification channel
is set up, that it could not be delivered, or that none was sent because the wait changed first. For a
step whose workflow sends its own message about the wait, the line appears only once Moira's reminder
has gone out. While an agent is on a step, the card, the legend and the
panel say _agent on the step_; the run is not waiting for you, even though you may answer the step
from the variables tab in the agent's place.

## Answering a waiting step

When the run waits for a step's input and you own the execution (or are an administrator), the
variables tab shows **Answer the waiting step** with the fields that step demands, including the
declared global variables it writes. Submitting runs the answer as an ordinary engine step: the
input is validated against the step's schema exactly as an agent's answer would be, and a rejected
answer is shown with the step's message. The step remains waiting, but refusal diagnostics and the execution revision can change; reread current state before another answer. An accepted answer continues the route
and is recorded on it as a runtime adjustment with your name, as is a variable edited in its
row of the variables panel.

If Moira requires a guidance update after a workflow version change, it also refuses answers
from this page. Ask the run owner's agent to
[refresh and confirm the guidance](/docs/reference/materialize/#refresh-guidance-after-a-version-change).
Then reload the page and check whether your answer still applies.

An agent that was holding the step you answered receives `ATTEMPT_STALE` on its next `step` and
reads `execution` (`current_step`) for the step the run is now on. An answer is refused while an agent is
executing the current step, on a locked or finished execution, and when the page's copy of the run
is behind the server's (reload, inspect the current step, and decide whether the answer still applies).

## Stopping your run

When the owner's run can be stopped, **Stop task** opens a confirmation with a required reason.
An executing operation temporarily disables the action; an administrator viewing another owner's
run does not gain it. Review the task before confirming. A failed request keeps the reason, and a
conflict requires **Use the current state for a new decision** before another submission.

**Stopped** and the recorded reason identify intentional termination, not successful task
completion. The route, completed stages and partial checklist remain readable. Unfinished stages
stay unfinished; the stopped frontier has no active pulse or waiting prompt, and its duration no
longer ticks. Stopping one run leaves child runs independent. Own-run updates arrive live;
administrator reads of another owner's run retain their manual refresh control.

## Explaining the page

**What is this?** opens a tour of the page, each card sitting beside the element it explains on the
live run, in whichever view is open, with the rest of the page dimmed. It covers the block and the
map and graph views; the current step, the evidence it must return and a loop; the route cursor;
the panel's tabs; answering the waiting step yourself — the answer form in the Variables tab gives
the step's answer instead of the agent, checked like the agent's and recorded in the route as your
adjustment; where Moira's notifications about the run lead (the plan ready for approval, the result
ready for review, the finished work — each opens with the flow and the task and links to this page);
tags and the toolbar. A highlighted card inside the diagram is brought into the camera. A step whose
element is not on this run (no loop, no waiting step) is skipped with a note on the next card. The
right arrow or Enter goes on, the left arrow goes back and Escape closes. On a phone the card is a
sheet along the top or the bottom of the screen, whichever leaves the element in sight. The tour
and its step are in the URL (`guide=run&step=…`), so a position can be linked to.
