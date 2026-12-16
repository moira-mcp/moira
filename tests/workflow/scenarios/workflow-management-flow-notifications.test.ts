/**
 * What a person receives from a Workflow Management Flow run, at the simple, standard and complex levels, for
 * a new workflow and an edit, in both operating modes: the plan when the build starts (to approve,
 * in an interactive run at the standard level), the questions an interactive run asks, one message
 * after each decision an autonomous run takes, and the finish — reviewed file, name and
 * version, separate catalogue and project outcomes, or cancellation — with the current plan and
 * its state. Every text is headed by the flow and the task, linked to the run, with nothing
 * internal in it.
 */

import { describe, expect, test } from "@jest/globals";
import { GraphValidator, runPageUrl, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import {
  internalValues,
  runNotificationScenario,
  type NotificationMockContext,
  type NotificationMockInput,
  type NotificationScenario,
  type NotificationScenarioResult,
} from "../../helpers/notification-scenario.js";

const workflow = catalogGraph("workflow-management-flow");
const taskTitle = "Build the release checklist";
const note = "Keep publication authorization separate from the task";
const requestBasis =
  "Collect and check each release item. Keep the original sign-off decisions in the release brief.";
const runScenario = (scenario: NotificationScenario) =>
  runNotificationScenario(workflow, {
    ...scenario,
    note,
    taskTitle: { atNode: "get-action-type", title: taskTitle },
  });
const stages = [{ title: "Collect the release items" }, { title: "Check each item" }];
const approved = { work_approved: "yes", delivery_predecided: false };
const raiseToStandard = {
  light_repair_pending: "",
  light_review_outcome: "escalate",
  complexity_tier: "standard",
  audit_predecided: true,
  escalation_reason: "A new approval route needs review",
};
const reviseCurrent = {
  revision_base: "current",
  light_repair_pending: "",
  additional_edit_scope: "none",
};
const projectTarget = {
  escalation_reason: "",
  local_workflow_path: "workflows/release-checklist.json",
  workflow_artifact_path: "./moira-ws/release-checklist/workflow.json",
};
const projectUpdate = { sync_authorized: true, repository_result: "authorized" };
const declinedUpload = {
  workflow_name: "Release checklist",
  workflow_version: "1.2.0",
  delivery_ref: "./moira-ws/release-checklist/delivery.md",
  upload_confirmed: false,
  upload_method: "none",
  upload_success: "declined",
  sync_authorized: false,
  repository_result: "not_requested",
  decision_summary: "No upload was authorized for this run",
};
const authorizedUpload = {
  ...declinedUpload,
  upload_confirmed: true,
  upload_method: "standard",
  upload_success: "pending",
  decision_summary: "The task asked for the new workflow to be published",
};
const QUESTION = /\b(?:choose|approve|reject)\b|\?/iu;

type Answer = Record<string, unknown>;
type Mode = "interactive" | "autonomous";

/** Every step's own progress outcomes, which the flow requires beside the step's answer. */
function withProgress(nodeId: string, answer: Answer): Answer {
  if (["approve-structure", "present-edit-plan"].includes(nodeId) && !answer.lowering_request) {
    return answer;
  }
  const target = workflow.nodes.find((candidate) => candidate.id === nodeId) as
    { inputSchema?: { globalInputs?: string[] } } | undefined;
  const progress = (target?.inputSchema?.globalInputs ?? []).filter((name) =>
    name.startsWith("progress_"),
  );
  return { ...Object.fromEntries(progress.map((name) => [name, "Pending"])), ...answer };
}

function prepared(mocks: Record<string, NotificationMockInput>) {
  return Object.fromEntries(
    Object.entries(mocks).map(([nodeId, mock]) => [
      nodeId,
      typeof mock === "function"
        ? (ctx: NotificationMockContext) => withProgress(nodeId, mock(ctx))
        : Array.isArray(mock)
          ? mock.map((item) => withProgress(nodeId, item))
          : withProgress(nodeId, mock),
    ]),
  );
}

function answers(
  action: "create" | "edit",
  mode: Mode,
  tier: "simple" | "standard" | "complex",
  extra: Record<string, NotificationMockInput> = {},
): Record<string, NotificationMockInput> {
  const workspace = `./moira-ws/workflow-management-flow-${action}-${tier}-${mode}`;
  return prepared({
    "get-action-type": {
      action_type: action,
      request_basis: requestBasis,
      operating_mode: mode,
      workspace_path: workspace,
      execution_note: note,
      ...(action === "edit" ? { workflow_identity: "release-checklist", offline_mode: false } : {}),
    },
    "prepare-edit-workflow": {
      escalation_reason: "",
      local_workflow_path: "",
      workflow_artifact_path: `${workspace}/workflow.json`,
    },
    "gather-workflow-requirements": { complexity_tier: tier, planned_changes: stages },
    "gather-edit-requirements": {
      recorded_tier: tier,
      complexity_tier: tier,
      audit_predecided: false,
      planned_changes: stages,
    },
    "ask-full-antipattern-audit": {
      full_antipattern_audit: "no",
      decision_summary: "The change is narrow and the flow was audited last week",
    },
    "audit-complete-workflow": { additional_edit_scope: "none" },
    "design-workflow-structure": { planned_changes: stages },
    "create-edit-plan": { planned_changes: stages },
    "review-workflow-design": { design_review_outcome: "pass" },
    "approve-structure": { structure_approved: "yes" },
    "present-edit-plan": { plan_approval: "yes" },
    "create-workflow-json": { workflow_artifact_path: `${workspace}/workflow.json` },
    "apply-workflow-changes": {},
    "review-workflow-minimum": { light_repair_pending: "", light_review_outcome: "pass" },
    "review-workflow-quality": { quality_review_outcome: "pass" },
    "user-final-review": approved,
    "report-final-result": {},
    "ask-upload": declinedUpload,
    ...extra,
  });
}

const heading = (run: NotificationScenarioResult) =>
  `[Workflow Management Flow · ${taskTitle}](${runPageUrl({ executionId: run.executionId })})`;

/** The messages that put a question to the person; an autonomous run sends none of them. */
const ASKING = new Set([
  "notify-structure-approval",
  "notify-edit-plan-approval",
  "notify-audit-question",
  "notify-final-review",
  "notify-upload-question",
  "notify-upload-error",
]);

/** The steps where the flow waits for the person's decision (`humanGate`). */
const GATES = new Set([
  "approve-structure",
  "present-edit-plan",
  "user-final-review",
  "ask-full-antipattern-audit",
  "ask-upload",
  "handle-upload-error",
]);

/** The stored «waiting for you» mark at each visit of a step, in order. */
const gateMarks = (run: NotificationScenarioResult, nodeId: string) =>
  run.pauses.filter((pause) => pause.nodeId === nodeId).map((pause) => pause.gateWaiting);

function expectClean(
  run: NotificationScenarioResult,
  mode: Mode,
  resolvedVisit: Record<string, number> = {},
) {
  expect(run.taskIdentity?.title).toBe(taskTitle);
  expect(run.note).toBe(note);
  for (const { text } of run.notifications) {
    expect(text.startsWith(heading(run))).toBe(true);
    expect(text).not.toContain(requestBasis);
    expect(internalValues(text, workflow)).toEqual([]);
  }
  // Exactly the questions ask: none in an autonomous run, each question in an interactive one.
  const sent = run.notifications.map((message) => message.nodeId);
  expect(
    run.notifications.filter((message) => QUESTION.test(message.text)).map((m) => m.nodeId),
  ).toEqual(mode === "autonomous" ? [] : sent.filter((id) => ASKING.has(id)));
  // Only an open decision needs the person, even in an interactive run.
  const atGates = run.pauses.filter((pause) => GATES.has(pause.nodeId));
  expect(atGates.map((pause) => [pause.nodeId, pause.gateWaiting])).toEqual(
    atGates.map(({ nodeId, visit }) => [
      nodeId,
      mode === "interactive" && resolvedVisit[nodeId] !== visit,
    ]),
  );
  if (mode === "autonomous") expect(run.pauses.filter((pause) => pause.gateWaiting)).toEqual([]);
  for (const message of run.notifications.filter((m) => ASKING.has(m.nodeId))) {
    expect(message.text).toMatch(/🙋 waiting for you: [^\n]+$/u);
  }
}

const ids = (run: NotificationScenarioResult) => run.notifications.map((message) => message.nodeId);
const text = (run: NotificationScenarioResult, nodeId: string) =>
  run.notifications.find((message) => message.nodeId === nodeId)!.text;
const PLAN_READY = new Set([
  "notify-create-started",
  "notify-edit-started",
  "notify-structure-approval",
  "notify-edit-plan-approval",
]);
const LIST_PENDING = "📝 0/2\n○ 1. Collect the release items\n○ 2. Check each item";
const LIST_DONE = "📝 2/2\n✓ 1. Collect the release items\n✓ 2. Check each item";

describe("Workflow Management Flow notifications", () => {
  test.each([
    [
      "create",
      "simple",
      "interactive",
      ["notify-create-started", "notify-final-review", "notify-upload-question", "notify-finished"],
    ],
    [
      "create",
      "simple",
      "autonomous",
      ["notify-create-started", "notify-upload-not-saving", "notify-finished"],
    ],
    [
      "create",
      "standard",
      "interactive",
      [
        "notify-structure-approval",
        "notify-final-review",
        "notify-upload-question",
        "notify-finished",
      ],
    ],
    [
      "create",
      "standard",
      "autonomous",
      ["notify-create-started", "notify-upload-not-saving", "notify-finished"],
    ],
    [
      "edit",
      "simple",
      "interactive",
      ["notify-edit-started", "notify-final-review", "notify-upload-question", "notify-finished"],
    ],
    [
      "edit",
      "standard",
      "interactive",
      [
        "notify-audit-question",
        "notify-edit-plan-approval",
        "notify-final-review",
        "notify-upload-question",
        "notify-finished",
      ],
    ],
    [
      "edit",
      "standard",
      "autonomous",
      [
        "notify-audit-skipped",
        "notify-edit-started",
        "notify-upload-not-saving",
        "notify-finished",
      ],
    ],
    [
      "edit",
      "simple",
      "autonomous",
      ["notify-edit-started", "notify-upload-not-saving", "notify-finished"],
    ],
    // A complex edit requires an impact assessment before plan approval, without an audit question.
    [
      "create",
      "complex",
      "autonomous",
      ["notify-create-started", "notify-upload-not-saving", "notify-finished"],
    ],
    [
      "edit",
      "complex",
      "interactive",
      [
        "notify-edit-plan-approval",
        "notify-final-review",
        "notify-upload-question",
        "notify-finished",
      ],
    ],
  ] as const)(
    "%s at the %s level, %s: the plan, the questions, the finish",
    async (action, tier, mode, sequence) => {
      const run = await runScenario({
        mockInputs: answers(action, mode, tier),
      });
      expect(ids(run)).toEqual(sequence);
      expectClean(run, mode);
      // The autonomous run enters the save question itself, and the audit question in a standard
      // edit, and answers them without the person.
      if (mode === "autonomous") {
        expect(gateMarks(run, "ask-upload")).toEqual([false]);
        expect(text(run, "notify-upload-not-saving")).toContain(
          "🔁 *Decision* — keeping this revision off the server. No upload was authorized for this run",
        );
        if (action === "edit" && tier === "standard") {
          expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([false]);
        }
      }
      // The plan when it is announced: nothing done yet, every stage or change listed.
      const plan = run.notifications.find((message) => PLAN_READY.has(message.nodeId))!;
      expect(plan.text).toContain(LIST_PENDING);
      const finish = text(run, "notify-finished");
      expect(finish).toContain(
        `🏁 *Workflow ready* — “Release checklist” version 1.2.0, no server save requested for this revision.\n\nNo project update requested.`,
      );
      expect(finish).toContain(LIST_DONE);
    },
  );

  test("interactive plan approval names the choices and lists the stages", async () => {
    const run = await runScenario({
      mockInputs: answers("create", "interactive", "standard"),
    });
    const approval = text(run, "notify-structure-approval");
    expect(approval).toContain(
      "approve it and the workflow is built, or reject it with feedback and the structure is revised",
    );
    expect(approval).toContain(LIST_PENDING);
    const review = text(run, "notify-final-review");
    expect(review).toContain("approve it and review the delivery choices, or ask for changes");
    expect(review).toContain("📝 2/2");
    expect(review).not.toContain(stages[0].title);
    expect(text(run, "notify-upload-question")).toContain(
      "💾 *Delivery choices* — keep any decisions already made. A server save under the same id can replace your own workflow. A separate copy leaves the original intact. Replacing another owner’s workflow requires administrator rights. A project update overwrites an existing project file.\n\nChoose only the remaining operations and their targets.",
    );
  });

  test.each([
    [false, "No project update requested."],
    [true, "Project copy updated."],
  ] as const)(
    "known audit and delivery choices skip both questions with project permission %s",
    async (sync, projectOutcome) => {
      const run = await runScenario({
        mockInputs: answers("edit", "interactive", "standard", {
          "prepare-edit-workflow": projectTarget,
          "gather-edit-requirements": {
            recorded_tier: "standard",
            complexity_tier: "standard",
            audit_predecided: true,
          },
          "user-final-review": { ...approved, delivery_predecided: true },
          "ask-upload": sync ? { ...declinedUpload, ...projectUpdate } : declinedUpload,
          "sync-local-file": { repository_result: "synced" },
        }),
      });
      expect(ids(run)).toEqual([
        "notify-edit-plan-approval",
        "notify-final-review",
        "notify-finished",
      ]);
      expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([false]);
      expect(gateMarks(run, "ask-upload")).toEqual([false]);
      expect(
        run.route.filter((id) => ["save-workflow-to-target", "sync-local-file"].includes(id)),
      ).toEqual(sync ? ["sync-local-file"] : []);
      expect(text(run, "notify-finished")).toContain(
        `no server save requested for this revision.\n\n${projectOutcome}`,
      );
      expectClean(run, "interactive", { "ask-full-antipattern-audit": 1, "ask-upload": 1 });
    },
  );

  test.each([true, false])(
    "raising the level honors a new audit request (previously declined: %s)",
    async (previouslyDeclined) => {
      const run = await runScenario({
        mockInputs: answers("edit", "interactive", "simple", {
          "gather-edit-requirements": {
            recorded_tier: "simple",
            complexity_tier: "simple",
            planned_changes: stages,
            audit_predecided: previouslyDeclined,
          },
          "review-workflow-minimum": raiseToStandard,
          "ask-full-antipattern-audit": {
            full_antipattern_audit: "yes",
            decision_summary: "The person requested a full audit",
          },
        }),
      });
      expect(ids(run)).toEqual([
        "notify-edit-started",
        "notify-edit-plan-approval",
        "notify-final-review",
        "notify-upload-question",
        "notify-finished",
      ]);
      expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([false]);
      expect(run.route).toContain("audit-complete-workflow");
      expect(gateMarks(run, "ask-upload")).toEqual([true]);
      expectClean(run, "interactive", { "ask-full-antipattern-audit": 1 });
    },
  );

  test("a full audit requested at final review needs no second question before plan approval", async () => {
    const run = await runScenario({
      mockInputs: answers("edit", "interactive", "simple", {
        "user-final-review": [
          { work_approved: "no", final_feedback: "Audit the entire workflow before rebuilding" },
          approved,
        ],
        "teleport-revise-process": {
          ...reviseCurrent,
          revision_base: "audit",
          audit_predecided: true,
          planned_changes: stages,
        },
        "gather-edit-requirements": [
          {
            recorded_tier: "simple",
            complexity_tier: "simple",
            planned_changes: stages,
            audit_predecided: false,
          },
          { recorded_tier: "simple", complexity_tier: "standard", audit_predecided: true },
        ],
        "ask-full-antipattern-audit": {
          full_antipattern_audit: "yes",
          decision_summary: "The person requested a full audit at final review",
        },
      }),
      teleportAt: { node: "revise-edit-requirements", teleportTo: "teleport-revise-process" },
    });
    expect(ids(run)).toEqual([
      "notify-edit-started",
      "notify-final-review",
      "notify-edit-plan-approval",
      "notify-final-review",
      "notify-upload-question",
      "notify-finished",
    ]);
    expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([false]);
    expect(run.route).toContain("audit-complete-workflow");
    expect(text(run, "notify-edit-plan-approval")).toContain(LIST_PENDING);
    expect(text(run, "notify-finished")).toContain(LIST_DONE);
    expectClean(run, "interactive", { "ask-full-antipattern-audit": 1 });
  });

  test("a repair raising the level asks once when the original audit choice expired", async () => {
    const run = await runScenario({
      mockInputs: answers("edit", "interactive", "simple", {
        "gather-edit-requirements": {
          recorded_tier: "simple",
          complexity_tier: "simple",
          planned_changes: stages,
          audit_predecided: true,
        },
        "review-workflow-minimum": { light_repair_pending: "", light_review_outcome: "repair" },
        "fix-light-review-findings": {
          repair_outcome: "escalate",
          light_repair_pending: "",
          complexity_tier: "standard",
          escalation_reason: "The approval loop lies outside the original audit decision",
          audit_predecided: false,
        },
      }),
    });
    expect(ids(run)).toEqual([
      "notify-edit-started",
      "notify-audit-question",
      "notify-edit-plan-approval",
      "notify-final-review",
      "notify-upload-question",
      "notify-finished",
    ]);
    expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([true]);
    expect(run.route).not.toContain("audit-complete-workflow");
    expectClean(run, "interactive");
  });

  test("returning to standard reuses the person's earlier refusal of the audit", async () => {
    const run = await runScenario({
      mockInputs: answers("edit", "interactive", "standard", {
        "present-edit-plan": [
          {
            plan_approval: "yes",
            lowering_request: "Apply this as a simple edit",
            complexity_tier: "simple",
            escalation_reason: "",
            planned_changes: stages,
            additional_edit_scope: "none",
          },
          { plan_approval: "yes" },
        ],
        "review-workflow-minimum": raiseToStandard,
      }),
    });
    expect(ids(run)).toEqual([
      "notify-audit-question",
      "notify-edit-plan-approval",
      "notify-edit-started",
      "notify-edit-plan-approval",
      "notify-final-review",
      "notify-upload-question",
      "notify-finished",
    ]);
    expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([true, false]);
    expect(run.route).not.toContain("audit-complete-workflow");
    expectClean(run, "interactive", { "ask-full-antipattern-audit": 2 });
  });

  test("reassessment reopens an expired audit choice before planning again", async () => {
    const run = await runScenario({
      mockInputs: answers("edit", "interactive", "standard", {
        "gather-edit-requirements": {
          recorded_tier: "standard",
          complexity_tier: "standard",
          audit_predecided: true,
        },
        "ask-full-antipattern-audit": [
          { full_antipattern_audit: "no", decision_summary: "Only check the label change" },
          { full_antipattern_audit: "yes", decision_summary: "Review the wider approval change" },
        ],
        "review-workflow-design": [
          { design_review_outcome: "replan" },
          { design_review_outcome: "pass" },
        ],
        "reassess-design-contract": {
          planned_changes: stages,
          additional_edit_scope: "none",
          revision_base: "audit",
          audit_predecided: false,
        },
      }),
    });
    expect(
      run.route.filter((id) =>
        [
          "ask-full-antipattern-audit",
          "create-edit-plan",
          "reassess-design-contract",
          "notify-audit-question",
          "audit-complete-workflow",
        ].includes(id),
      ),
    ).toEqual([
      "ask-full-antipattern-audit",
      "create-edit-plan",
      "reassess-design-contract",
      "notify-audit-question",
      "ask-full-antipattern-audit",
      "audit-complete-workflow",
      "create-edit-plan",
    ]);
    expect(gateMarks(run, "ask-full-antipattern-audit")).toEqual([false, true]);
    expectClean(run, "interactive", { "ask-full-antipattern-audit": 1 });
  });

  test("a plan revised after the person rejects the result is announced again with nothing done", async () => {
    const revised = [...stages, { title: "Publish the checklist" }];
    const run = await runScenario({
      mockInputs: answers("create", "interactive", "simple", {
        "user-final-review": [
          { work_approved: "no", final_feedback: "Add a publishing step" },
          approved,
        ],
        "revise-create-requirements": { planned_changes: revised },
      }),
    });
    expect(ids(run)).toEqual([
      "notify-create-started",
      "notify-final-review",
      "notify-create-started",
      "notify-final-review",
      "notify-upload-question",
      "notify-finished",
    ]);
    expect(run.notifications[2].text).toContain(
      "📝 0/3\n○ 1. Collect the release items\n○ 2. Check each item\n○ 3. Publish the checklist",
    );
    expect(text(run, "notify-finished")).toContain(
      "📝 3/3\n✓ 1. Collect the release items\n✓ 2. Check each item\n✓ 3. Publish the checklist",
    );
  });

  test("a plan revised at the standard level after the person rejects the result is announced again with nothing done", async () => {
    const redesigned = [{ title: "Collect the release items" }, { title: "Sign off the release" }];
    const run = await runScenario({
      mockInputs: answers("create", "interactive", "standard", {
        "user-final-review": [
          { work_approved: "no", final_feedback: "Replace the check with a sign-off" },
          approved,
        ],
        "revise-create-requirements": { planned_changes: redesigned },
        "design-workflow-structure": [{ planned_changes: stages }, { planned_changes: redesigned }],
      }),
    });
    const approvals = run.notifications.filter((m) => m.nodeId === "notify-structure-approval");
    expect(approvals).toHaveLength(2);
    // Built once already, the new plan still reads as nothing done.
    expect(approvals[1].text).toContain(
      "📝 0/2\n○ 1. Collect the release items\n○ 2. Sign off the release",
    );
    expect(text(run, "notify-finished")).toContain(
      "📝 2/2\n✓ 1. Collect the release items\n✓ 2. Sign off the release",
    );
  });

  test("a process revision on the simple level announces the corrected plan before the new build", async () => {
    const corrected = [{ title: "Collect the release items" }, { title: "Tag the release" }];
    const run = await runScenario({
      mockInputs: answers("create", "interactive", "simple", {
        "teleport-revise-process": { ...reviseCurrent, planned_changes: corrected },
      }),
      teleportAt: {
        node: "review-workflow-minimum",
        visit: 1,
        teleportTo: "teleport-revise-process",
      },
    });
    const started = run.notifications.filter((m) => m.nodeId === "notify-create-started");
    expect(started).toHaveLength(2);
    expect(started[1].text).toContain(
      "📝 0/2\n○ 1. Collect the release items\n○ 2. Tag the release",
    );
    expect(text(run, "notify-finished")).toContain(
      "📝 2/2\n✓ 1. Collect the release items\n✓ 2. Tag the release",
    );
  });

  test("a person who lowers the level at the approval is told the lowered plan before it is built", async () => {
    const lowered = [{ title: "List the release items" }];
    const run = await runScenario({
      mockInputs: answers("create", "interactive", "standard", {
        "approve-structure": {
          structure_approved: "no",
          structure_feedback: "Too many stages for this",
          lowering_request: "Just a simple list, please",
          complexity_tier: "simple",
          escalation_reason: "",
          planned_changes: lowered,
        },
        "revise-create-requirements": { planned_changes: lowered },
      }),
    });
    expect(ids(run).slice(0, 2)).toEqual(["notify-structure-approval", "notify-create-started"]);
    expect(text(run, "notify-create-started")).toContain("📝 0/1\n○ 1. List the release items");
    expect(text(run, "notify-finished")).toContain("📝 1/1\n✓ 1. List the release items");
    expectClean(run, "interactive");
  });

  test("a lowering without the lowered plan is refused", async () => {
    await expect(
      runScenario({
        mockInputs: answers("create", "interactive", "standard", {
          "approve-structure": {
            structure_approved: "no",
            structure_feedback: "Too many stages for this",
            lowering_request: "Just a simple list, please",
            complexity_tier: "simple",
            escalation_reason: "",
          },
        }),
      }),
    ).rejects.toThrow(/The answer for approve-structure \(visit 1\) was rejected/u);
  });

  test("after a save and a revision, the finish reports only the current choices and plan", async () => {
    const remaining = [stages[0]];
    const run = await runScenario({
      mockInputs: answers("edit", "interactive", "simple", {
        "prepare-edit-workflow": projectTarget,
        "ask-upload": [
          { ...authorizedUpload, ...projectUpdate },
          {
            ...declinedUpload,
            decision_summary: "The person keeps the revised version local",
            workflow_version: "1.3.0",
            delivery_ref: "./moira-ws/release-checklist/revised.md",
          },
        ],
        "save-workflow-to-target": { upload_success: "yes" },
        "teleport-revise-process": { ...reviseCurrent, planned_changes: remaining },
      }),
      teleportAt: { node: "sync-local-file", visit: 1, teleportTo: "teleport-revise-process" },
    });
    expect(gateMarks(run, "ask-upload")).toEqual([true, true]);
    const starts = run.notifications.filter((message) => message.nodeId === "notify-edit-started");
    expect(starts).toHaveLength(2);
    expect(starts[0].text).toContain(LIST_PENDING);
    expect(starts[1].text).toContain("📝 0/1\n○ 1. Collect the release items");
    for (const message of run.notifications.slice(run.notifications.indexOf(starts[1]))) {
      expect(message.text).not.toContain(stages[1].title);
    }
    expect(text(run, "notify-finished")).toContain(
      "“Release checklist” version 1.3.0, no server save requested for this revision.\n\nNo project update requested.",
    );
    expect(text(run, "notify-finished")).toContain("📝 1/1\n✓ 1. Collect the release items");
    expectClean(run, "interactive");
  });

  test.each([
    ["yes", "notify-audit-chosen", "auditing the whole workflow before planning the change"],
    ["no", "notify-audit-skipped", "planning only the requested change, without a full audit"],
  ] as const)(
    "autonomous audit decision %s is announced after it, with the reason",
    async (value, nodeId, words) => {
      const run = await runScenario({
        mockInputs: answers("edit", "autonomous", "standard", {
          "ask-full-antipattern-audit": {
            full_antipattern_audit: value,
            decision_summary: "The flow was imported from an unknown source",
          },
          "audit-complete-workflow": { additional_edit_scope: "none" },
        }),
      });
      expect(ids(run).filter((id) => id.startsWith("notify-audit"))).toEqual([nodeId]);
      expect(run.route.indexOf("ask-full-antipattern-audit")).toBeLessThan(
        run.route.indexOf(nodeId),
      );
      expect(text(run, nodeId)).toContain(
        `🔁 *Decision* — ${words}. The flow was imported from an unknown source`,
      );
      expectClean(run, "autonomous");
    },
  );

  test("an autonomous upload the task authorized is announced, and the finish says it is in the catalogue", async () => {
    const run = await runScenario({
      mockInputs: answers("create", "autonomous", "standard", {
        "ask-upload": authorizedUpload,
        "save-workflow-to-target": { upload_success: "yes" },
      }),
    });
    expect(ids(run)).toEqual(["notify-create-started", "notify-upload-saving", "notify-finished"]);
    expect(text(run, "notify-upload-saving")).toContain(
      "🔁 *Decision* — saving the workflow on the server. The task asked for the new workflow to be published",
    );
    expect(text(run, "notify-finished")).toContain(
      "“Release checklist” version 1.2.0, a new workflow was saved on the server.\n\nNo project update requested.",
    );
    expectClean(run, "autonomous");
  });

  const failedUpload = {
    upload_success: "no",
    upload_error: "HTTP 503 from /api/workflows/5727de67",
    failure_summary: "The server was unavailable.",
  };

  test.each([
    ["withheld", "server permission was withdrawn before the save."],
    [
      "retry_withheld",
      "the earlier save failed and the next attempt was withdrawn before it started.",
    ],
  ] as const)(
    "the finish distinguishes %s from refusal and preserves independent project consent",
    async (outcome, summary) => {
      const withdrawal = { upload_success: outcome, upload_confirmed: false };
      const retry = outcome === "retry_withheld";
      const run = await runScenario({
        mockInputs: answers("edit", "autonomous", "simple", {
          "prepare-edit-workflow": projectTarget,
          "ask-upload": { ...authorizedUpload, ...projectUpdate },
          "save-workflow-to-target": retry ? [failedUpload, withdrawal] : withdrawal,
          "handle-upload-error": {
            error_action: "retry",
            decision_summary: "A single retry was authorized",
          },
          "sync-local-file": { repository_result: "synced" },
        }),
      });
      expect(ids(run)).toEqual([
        "notify-edit-started",
        "notify-upload-saving",
        ...(retry ? ["notify-upload-retrying"] : []),
        "notify-finished",
      ]);
      expect(text(run, "notify-finished")).toContain(
        `“Release checklist” version 1.2.0, ${summary}\n\nProject copy updated.`,
      );
      expectClean(run, "autonomous");
    },
  );

  test.each([
    ["copy_new", "saving a separate copy", "a separate copy was saved. The original is unchanged."],
    [
      "admin_override",
      "replacing the other owner's workflow",
      "the other owner's workflow was replaced.",
    ],
  ] as const)(
    "reports the actual %s operation on an edit, including after a method change",
    async (method, intent, result) => {
      for (const recovery of [false, true]) {
        const permission = "The owner authorized this operation";
        const saved = { upload_success: "yes" };
        const run = await runScenario({
          mockInputs: answers("edit", "autonomous", "simple", {
            "ask-upload": {
              ...authorizedUpload,
              upload_method: recovery ? "standard" : method,
              decision_summary: permission,
            },
            "save-workflow-to-target": recovery ? [failedUpload, saved] : saved,
            "handle-upload-error": {
              error_action: method,
              upload_method: method,
              decision_summary: permission,
            },
          }),
        });
        expect(text(run, "notify-upload-saving")).toContain(
          recovery ? "saving the workflow on the server" : intent,
        );
        if (recovery) expect(ids(run)).toContain("notify-upload-retrying");
        expect(text(run, "notify-finished")).toContain(`version 1.2.0, ${result}`);
        expectClean(run, "autonomous");
      }
    },
  );

  test.each(["interactive", "autonomous"] as const)(
    "%s recovery and delivery report the new refusal after a lost reply",
    async (mode) => {
      const refusal = {
        upload_success: "no",
        upload_error: "HTTP 403 from /api/workflows/5727de67",
        failure_summary: "Permission to save this workflow was denied.",
      };
      const failures: unknown[][] = [];
      const run = await runScenario({
        mockInputs: answers("edit", mode, "simple", {
          "prepare-edit-workflow": projectTarget,
          "ask-upload": { ...authorizedUpload, ...projectUpdate },
          "save-workflow-to-target": [failedUpload, { upload_success: "unknown" }],
          "reconcile-upload": refusal,
          "handle-upload-error": ({ variables, visit }) => {
            failures.push([variables.upload_error, variables.failure_summary]);
            return visit === 1
              ? { error_action: "retry", decision_summary: "A single retry was authorized" }
              : { error_action: "skip", decision_summary: "Keep the approved project copy" };
          },
          "sync-local-file": { repository_result: "synced" },
        }),
      });
      expect(failures).toEqual([
        [failedUpload.upload_error, failedUpload.failure_summary],
        [refusal.upload_error, refusal.failure_summary],
      ]);
      const questions = run.notifications.filter((m) => m.nodeId === "notify-upload-error");
      expect(questions.map((m) => m.text)).toEqual(
        mode === "interactive"
          ? [failedUpload, refusal].map(({ failure_summary }) =>
              expect.stringContaining(
                `⚠️ *Saving the workflow failed* — ${failure_summary}\n\nChoose`,
              ),
            )
          : [],
      );
      const finish = text(run, "notify-finished");
      expect(finish).toContain(
        `server save failed. ${refusal.failure_summary}\n\nProject copy updated.`,
      );
      expect(finish).not.toContain(failedUpload.failure_summary);
      expectClean(run, mode);
    },
  );

  test.each([
    ["yes", "failed", "the existing workflow was updated on the server.", "Project update failed."],
    [
      "yes",
      "unknown",
      "the existing workflow was updated on the server.",
      "Project update unconfirmed.",
    ],
    [
      "yes",
      "withheld",
      "the existing workflow was updated on the server.",
      "Project update withheld.",
    ],
    [
      "unknown",
      "synced",
      "server save unconfirmed. Verify the original request before any further save.",
      "Project copy updated.",
    ],
    [
      "unknown",
      "withheld",
      "server save unconfirmed. Verify the original request before any further save.",
      "Project update withheld.",
    ],
  ] as const)(
    "the finish distinguishes a %s server result from a %s project update",
    async (server, project, serverOutcome, projectOutcome) => {
      const run = await runScenario({
        mockInputs: answers("edit", "autonomous", "simple", {
          "prepare-edit-workflow": projectTarget,
          "ask-upload": { ...authorizedUpload, ...projectUpdate },
          "save-workflow-to-target": { upload_success: "unknown" },
          "reconcile-upload": { upload_success: server },
          "sync-local-file": { repository_result: project },
        }),
      });
      expect(
        run.route.filter((id) => ["save-workflow-to-target", "reconcile-upload"].includes(id)),
      ).toEqual(["save-workflow-to-target", "reconcile-upload"]);
      expect(ids(run)).toEqual(["notify-edit-started", "notify-upload-saving", "notify-finished"]);
      expect(text(run, "notify-finished")).toContain(
        `“Release checklist” version 1.2.0, ${serverOutcome}\n\n${projectOutcome}`,
      );
      expectClean(run, "autonomous");
    },
  );

  test("interactive: a failed upload asks with the reason and the choices; cancelling ends the run cancelled", async () => {
    const run = await runScenario({
      mockInputs: answers("create", "interactive", "simple", {
        "ask-upload": authorizedUpload,
        "save-workflow-to-target": failedUpload,
        "handle-upload-error": {
          error_action: "cancel",
          repository_result: "cancelled",
          decision_summary: "The person cancelled because the server is down.",
        },
      }),
    });
    expect(ids(run).slice(-2)).toEqual(["notify-upload-error", "notify-cancelled"]);
    expect(text(run, "notify-upload-error")).toContain(
      "⚠️ *Saving the workflow failed* — The server was unavailable.\n\nChoose: try again, skip the server save, or cancel. When the workflow belongs to someone else, you can instead save a separate copy, or replace the original if you have administrator rights.",
    );
    const cancelled = text(run, "notify-cancelled");
    expect(cancelled).toContain(
      "⏹ *Cancelled* — “Release checklist” version 1.2.0 remains in the workspace. The server save failed. The server was unavailable. The person cancelled because the server is down. No further project update will run.",
    );
    expect(cancelled).toContain(LIST_DONE);
    expect(gateMarks(run, "handle-upload-error")).toEqual([true]);
    expectClean(run, "interactive");
  });

  test.each([
    ["retry", "trying the upload again"],
    ["copy_new", "saving it as a separate copy"],
    ["admin_override", "replacing the original workflow"],
  ] as const)(
    "autonomous upload error: %s is announced after the decision, then a skip",
    async (action, words) => {
      const run = await runScenario({
        mockInputs: answers("create", "autonomous", "simple", {
          "ask-upload": authorizedUpload,
          "save-workflow-to-target": [failedUpload, failedUpload],
          "handle-upload-error": [
            {
              error_action: action,
              ...(action === "retry" ? {} : { upload_method: action }),
              decision_summary: "The task authorized this method",
            },
            { error_action: "skip", decision_summary: "The server stays unavailable" },
          ],
        }),
      });
      expect(ids(run)).toEqual([
        "notify-create-started",
        "notify-upload-saving",
        "notify-upload-retrying",
        "notify-upload-skipped",
        "notify-finished",
      ]);
      expect(text(run, "notify-upload-retrying")).toContain(
        `🔁 *Decision* — ${words}. The task authorized this method`,
      );
      expect(text(run, "notify-upload-skipped")).toContain(
        "🔁 *Decision* — skipping the server save. The server stays unavailable",
      );
      expect(text(run, "notify-finished")).toContain(
        "server save failed. The server was unavailable.\n\nNo project update requested.",
      );
      expect(gateMarks(run, "handle-upload-error")).toEqual([false, false]);
      expectClean(run, "autonomous");
    },
  );

  test("accepts intake without the optional note and keeps the persisted task title independent", async () => {
    const mocks = answers("create", "autonomous", "simple");
    const { execution_note: _note, ...intake } = mocks["get-action-type"] as Answer;
    const run = await runScenario({ mockInputs: { ...mocks, "get-action-type": intake } });
    expectClean(run, "autonomous");
  });

  // The decision needs both a reader-facing explanation and its delivery record.
  test.each([
    ["get-action-type", "request_basis", "create", "simple"],
    ["gather-edit-requirements", "audit_predecided", "edit", "standard"],
    ["gather-workflow-requirements", "planned_changes", "create", "simple"],
    ["design-workflow-structure", "planned_changes", "create", "standard"],
    ["create-edit-plan", "planned_changes", "edit", "standard"],
    ["ask-full-antipattern-audit", "decision_summary", "edit", "standard"],
    ["user-final-review", "delivery_predecided", "edit", "simple"],
    ["ask-upload", "decision_summary", "create", "simple"],
    ["ask-upload", "workflow_version", "create", "simple"],
    ["ask-upload", "delivery_ref", "create", "simple"],
    ["ask-upload", "sync_authorized", "edit", "simple"],
  ] as const)("%s refuses an answer without %s (%s, %s)", async (nodeId, field, action, tier) => {
    const base = answers(action, "interactive", tier);
    const answer: Answer = { ...(base[nodeId] as Answer) };
    delete answer[field];
    await expect(runScenario({ mockInputs: { ...base, [nodeId]: answer } })).rejects.toThrow(
      new RegExp(`The answer for ${nodeId} \\(visit 1\\) was rejected`, "u"),
    );
  });

  test.each([
    ["copy without server consent", { ...declinedUpload, upload_method: "copy_new" }],
    [
      "project update without project consent",
      { ...authorizedUpload, repository_result: "authorized" },
    ],
  ] as const)("the delivery decision rejects a %s", async (_, decision) => {
    await expect(
      runScenario({
        mockInputs: answers("edit", "autonomous", "simple", {
          "prepare-edit-workflow": projectTarget,
          "ask-upload": decision,
          "save-workflow-to-target": { upload_success: "yes" },
          "sync-local-file": { repository_result: "synced" },
        }),
      }),
    ).rejects.toThrow(/The answer for ask-upload \(visit 1\) was rejected/u);
  });

  test("a failed upload is refused without its reason, and an autonomous error decision without its summary", async () => {
    const upload = { "ask-upload": authorizedUpload };
    const { failure_summary: _reason, ...failedWithoutReason } = failedUpload;
    await expect(
      runScenario({
        mockInputs: answers("create", "interactive", "simple", {
          ...upload,
          "save-workflow-to-target": failedWithoutReason,
        }),
      }),
    ).rejects.toThrow(/The answer for save-workflow-to-target \(visit 1\) was rejected/u);
    await expect(
      runScenario({
        mockInputs: answers("create", "autonomous", "simple", {
          ...upload,
          "save-workflow-to-target": failedUpload,
          "handle-upload-error": { error_action: "skip" },
        }),
      }),
    ).rejects.toThrow(/The answer for handle-upload-error \(visit 1\) was rejected/u);
  });

  test("the flow validates without a notification content warning", async () => {
    const result = await new GraphValidator().validateUnified(workflow as WorkflowGraph);
    expect(result.valid).toBe(true);
    expect(result.issues.filter((issue) => issue.message.startsWith("Notification "))).toEqual([]);
  });
});
