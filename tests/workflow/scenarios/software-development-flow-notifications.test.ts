/**
 * What a person receives from a Software Development Flow run, in both operating modes: the plan
 * with its goal after review and before activation, each unit as its report or its
 * approval requires — one message when a unit needs both — a blocker with choices or the agent's
 * decision to retry, the final result to approve and the outcome with the plan's units and their
 * state. Every text links the flow and the task to the run and keeps internal details private.
 */

import { describe, expect, test } from "@jest/globals";
import { GraphValidator, runPageUrl } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import {
  internalValues,
  runNotificationScenario,
  type NotificationMockContext,
  type NotificationMockInput,
  type NotificationScenario,
  type NotificationScenarioResult,
} from "../../helpers/notification-scenario.js";

const workflow = catalogGraph("software-development-flow");
const taskTitle = "Add the export button";
const note = "The spreadsheet format still needs a separate review";
const runScenario = (scenario: NotificationScenario) =>
  runNotificationScenario(workflow, {
    ...scenario,
    note,
    taskTitle: { atNode: "capture-task-and-context", title: taskTitle },
  });
const UNITS = [{ title: "Add the export endpoint" }, { title: "Add the export button" }];
const GOAL = "Users can download their data as a spreadsheet";
const reviewedPlan = (goal: string) => ({
  review_outcome: "pass",
  goal_summary: goal,
});
const checkedExport = {
  technical_status: "passed",
  checked_scope: "Spreadsheet export from settings",
  result_ref: "./moira-ws/sdf-notifications/final-reviews/001/review.md#export-build-2",
};
const settledExport = {
  ...checkedExport,
  local_closure: "settled",
  next_owner: "Maintainer",
  handoff_summary:
    "The export changes remain uncommitted in the working tree for maintainer review.",
};
const REPORT = "https://moira.example/artifacts/unit-report.html";
const FINAL = "https://5bd31ded.static.moira.example/";
const QUESTION = /\b(?:choose|approve|reject)\b|\?/iu;

type Answer = Record<string, unknown>;
type Mode = "interactive" | "autonomous";

/** Every step's own progress outcomes, which the flow requires beside the step's answer. */
function withProgress(nodeId: string, answer: Answer): Answer {
  const target = workflow.nodes.find((candidate) => candidate.id === nodeId) as
    { inputSchema?: { globalInputs?: string[] } } | undefined;
  const progress = (target?.inputSchema?.globalInputs ?? []).filter((name) =>
    name.startsWith("progress_"),
  );
  return { ...Object.fromEntries(progress.map((name) => [name, "Pending"])), ...answer };
}

function answers(
  mode: Mode,
  extra: Record<string, NotificationMockInput> = {},
): Record<string, NotificationMockInput> {
  const mocks: Record<string, NotificationMockInput> = {
    "capture-task-and-context": {
      workspace_path: "./moira-ws/sdf-notifications",
      operating_mode: mode,
      visual_validation_preference: "disabled",
      execution_note: note,
      goal_summary: GOAL,
    },
    "confirm-requirements": { requirements_approval: "yes" },
    "assess-project-health": { health_outcome: "pass" },
    "create-plan": { plan_units: UNITS },
    "review-plan": reviewedPlan(GOAL),
    "approve-plan": { plan_approval: "yes" },
    "activate-reviewed-plan": { current_step_index: 1, vcs_commits_authorized: false },
    "prepare-plan-unit-implementation": {
      preparation_outcome: "ready",
      visual_mode: "disabled",
      approval_required: false,
    },
    "implement-plan-unit": {},
    "complete-plan-unit": { completion_outcome: "ready" },
    "validate-cheap": {
      issues_count: 0,
      observation: "The export test returned the selected rows",
    },
    "review-test-adequacy": { review_outcome: "pass" },
    "review-architecture": { review_outcome: "pass" },
    "validate-runtime": {
      validation_outcome: "pass",
      observation: "The export opened with all columns. Inspected captures in evidence/export/",
    },
    "validate-expensive": {
      validation_outcome: "not_applicable",
      observation: "The project has no separate packaging check",
    },
    "update-unit-documentation": { documentation_outcome: "ready" },
    "review-unit-completeness": {
      review_outcome: "pass",
      unit_result_summary: "The endpoint returns the data as a spreadsheet",
    },
    "create-and-upload-step-report": { report_url: REPORT },
    "review-plan-unit-with-user": { acceptance_decision: "accepted" },
    "checkpoint-plan-unit": {},
    "validate-feature-wide": {
      validation_outcome: "pass",
      observation: "The button downloaded the spreadsheet from the new endpoint",
    },
    "review-final-semantics": {
      review_outcome: "pass",
      gaps_count: 0,
      review_file: "./moira-ws/sdf-notifications/final-reviews/001/review.md",
    },
    "create-final-report": {
      final_report_url: FINAL,
      outcome_summary: "Users can export their data from the settings page",
      limitations_summary: "Exports larger than 10,000 rows are not paged yet",
    },
    "report-and-accept-feature": { feature_decision: "accepted" },
    "finalize-feature": { finalization_outcome: "pass" },
    "reconcile-completion": settledExport,
    "reconcile-stop": {
      technical_status: "stopped",
      local_closure: "aborted",
      checked_scope: "No final result accepted",
      result_ref: "stop-record-1",
      next_owner: "Task owner",
      handoff_summary: "The task owner will decide when to resume.",
    },
    ...extra,
  };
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

const heading = (run: NotificationScenarioResult) =>
  `[Software Development Flow · ${taskTitle}](${runPageUrl({ executionId: run.executionId })})`;
const ids = (run: NotificationScenarioResult) => run.notifications.map((m) => m.nodeId);
function dialogue(run: NotificationScenarioResult) {
  const visible = new Set([...run.pauses.map((pause) => pause.nodeId), ...ids(run)]);
  return run.route.filter((id) => visible.has(id));
}
const text = (run: NotificationScenarioResult, nodeId: string) =>
  run.notifications.find((m) => m.nodeId === nodeId)!.text;

/** The messages that put a choice to the person. */
const ASKING = new Set([
  "notify-plan-approval",
  "notify-unit-approval",
  "notify-unit-approval-report",
  "notify-final-approval",
  "notify-health-blocker",
  "notify-runtime-blocker",
  "notify-expensive-blocker",
  "notify-feature-blocker",
  "notify-finalization-blocker",
  "notify-unit-closure",
]);

function expectClean(run: NotificationScenarioResult) {
  expect(run.taskIdentity?.title).toBe(taskTitle);
  expect(run.note).toBe(note);
  for (const { text: body } of run.notifications) {
    expect(body.startsWith(heading(run))).toBe(true);
    expect(internalValues(body, workflow)).toEqual([]);
  }
  // Exactly the questions ask.
  expect(run.notifications.filter((m) => QUESTION.test(m.text)).map((m) => m.nodeId)).toEqual(
    ids(run).filter((id) => ASKING.has(id)),
  );
}

/** The stored «waiting for you» mark at each visit of a step, in order. */
const gateMarks = (run: NotificationScenarioResult, nodeId: string) =>
  run.pauses.filter((pause) => pause.nodeId === nodeId).map((pause) => pause.gateWaiting);

/** A message sent right before a step the person decides ends by saying the run waits for them. */
const WAITING_FOR_YOU = /🙋 waiting for you: [^\n]+$/u;

const ALL_DONE = "📝 2/2\n✓ 1. Add the export endpoint\n✓ 2. Add the export button";
const unitTwoPlan = (overrides: Answer) => [
  { preparation_outcome: "ready", visual_mode: "disabled", approval_required: false },
  { preparation_outcome: "ready", ...overrides },
];

describe("Software Development Flow notifications", () => {
  test("interactive: plan to approve, a unit to approve, a unit with report and approval in one message, the result to approve, the finish", async () => {
    const run = await runScenario({
      mockInputs: answers("interactive", {
        "prepare-plan-unit-implementation": [
          { preparation_outcome: "ready", visual_mode: "disabled", approval_required: true },
          { preparation_outcome: "ready", visual_mode: "html_report", approval_required: true },
        ],
      }),
    });
    expect(ids(run)).toEqual([
      "notify-plan-approval",
      "notify-unit-approval",
      "notify-unit-approval-report",
      "notify-final-approval",
      "notify-workflow-complete",
    ]);
    expectClean(run);
    const [plan, unitOne, unitTwo, finalApproval, finished] = run.notifications.map((m) => m.text);
    expect(plan).toContain("🎯 Goal: Users can download their data as a spreadsheet");
    expect(plan).toContain(
      "Approve it and the work goes ahead on this plan, or reject it with feedback",
    );
    expect(plan).toContain("○ 2. Add the export button");
    expect(unitOne).toContain(
      "👤 *Unit 1 “Add the export endpoint” is ready for your review* — The endpoint returns the data as a spreadsheet",
    );
    expect(unitOne).not.toContain("Report:");
    expect(unitTwo).toContain("Unit 2 “Add the export button” is ready for your review");
    expect(unitTwo).toContain(`Report: ${REPORT}`);
    expect(finalApproval).toContain("Users can export their data from the settings page");
    expect(finalApproval).toContain("Limitations: Exports larger than 10,000 rows");
    expect(finalApproval).toContain(`Final report: ${FINAL}`);
    expect(finalApproval).toContain("📝 2/2");
    expect(finalApproval).not.toContain("✓ 1. Add the export endpoint");
    expect(finished).toMatch(/^\[[^\n]+\]\([^\n]+\)\n+🏁 \*Development finished\*/u);
    expect(finished).toContain(settledExport.handoff_summary);
    expect(finished).toContain(`Final report: ${FINAL}`);
    expect(finished).toContain(ALL_DONE);
    // Every decision here is the person's.
    expect(gateMarks(run, "confirm-requirements")).toEqual([true]);
    expect(gateMarks(run, "approve-plan")).toEqual([true]);
    expect(gateMarks(run, "review-plan-unit-with-user")).toEqual([true, true]);
    expect(gateMarks(run, "report-and-accept-feature")).toEqual([true]);
    for (const message of [plan, unitOne, unitTwo, finalApproval]) {
      expect(message).toMatch(WAITING_FOR_YOU);
    }
  });

  test("autonomous: the reviewed plan and goal, a unit report without approval, then the local commit outcome", async () => {
    const handoff = "The export changes were committed locally and await maintainer review.";
    const run = await runScenario({
      mockInputs: answers("autonomous", {
        "activate-reviewed-plan": { current_step_index: 1, vcs_commits_authorized: true },
        "reconcile-completion": { ...settledExport, handoff_summary: handoff },
        "prepare-plan-unit-implementation": unitTwoPlan({
          visual_mode: "html_report",
          approval_required: true,
        }),
      }),
    });
    expect(ids(run)).toEqual([
      "notify-implementation-started",
      "notify-report-ready",
      "notify-workflow-complete",
    ]);
    expectClean(run);
    expect(run.route).not.toContain("review-plan-unit-with-user");
    const [started, report, finished] = run.notifications.map((m) => m.text);
    expect(started).toContain("▶️ *Plan review passed. Checking where to start.*");
    expect(started).toContain("🎯 Goal: Users can download their data as a spreadsheet");
    expect(started).toContain("○ 2. Add the export button");
    expect(report).toContain(
      `🖼 *Unit 2 “Add the export button” passed review* — The endpoint returns the data as a spreadsheet\n\nReport: ${REPORT}`,
    );
    expect(finished).toContain(handoff);
    expect(finished).toContain(ALL_DONE);
    expect(run.pauses.filter((pause) => pause.gateWaiting)).toEqual([]);
  });

  test("a corrected report and the actual local outcome supersede an earlier release request and commit authority", async () => {
    const withdrawn = "Publish the export update now";
    const corrected = "https://7ae19dc3.static.moira.example/";
    const handoff =
      "The working tree was already clean, so no commit was needed and release is no longer authorized.";
    const run = await runScenario({
      mockInputs: answers("autonomous", {
        "activate-reviewed-plan": { current_step_index: 1, vcs_commits_authorized: true },
        "create-final-report": {
          final_report_url: FINAL,
          outcome_summary: "Users can export their data from the settings page",
          limitations_summary: withdrawn,
        },
        "reconcile-completion": {
          ...settledExport,
          handoff_summary: handoff,
          corrected_report_url: corrected,
        },
      }),
    });
    const finished = text(run, "notify-workflow-complete");
    expect(finished).toContain(handoff);
    expect(finished).toContain(`Final report: ${corrected}`);
    expect(finished).not.toContain(FINAL);
    expect(finished).not.toContain(withdrawn);
    expect(finished).not.toContain("The work is committed locally.");
    expectClean(run);
  });

  const registryBlock = {
    reason: "The package registry is unreachable",
    change: "The registry is now reachable",
    choices:
      "Choose: fix it and let the agent try again, or end the whole run — the work done so far stays.",
  };
  test.each([
    {
      ...registryBlock,
      stage: "health",
      source: "assess-project-health",
      outcome: "health_outcome",
      title: "🚧 *Blocked before planning*",
    },
    {
      ...registryBlock,
      stage: "runtime",
      source: "validate-runtime",
      outcome: "validation_outcome",
      title: "🚧 *Unit 1 “Add the export endpoint” is blocked*",
    },
    {
      ...registryBlock,
      stage: "expensive",
      source: "validate-expensive",
      outcome: "validation_outcome",
      title: "🚧 *Unit 1 “Add the export endpoint” is blocked*",
    },
    {
      ...registryBlock,
      stage: "feature",
      source: "validate-feature-wide",
      outcome: "validation_outcome",
      title: "🚧 *The final checks are blocked*",
    },
    {
      stage: "finalization",
      source: "finalize-feature",
      outcome: "finalization_outcome",
      title: "🚧 *Finishing is blocked*",
      reason: "The repository is locked by another process",
      change: "The other process released the repository lock",
      choices:
        "Choose: fix it and let the agent try again, finish without the final local commit (the verified work stays), or end the whole run.",
    },
  ])(
    "$stage blocker asks the person only in interactive mode and announces an autonomous retry after the decision",
    async ({ stage, source, outcome, title, reason, change, choices }) => {
      const question = `notify-${stage}-blocker`;
      const retry = `notify-${stage}-retry`;
      const waitStep =
        stage === "finalization"
          ? "resolve-finalization-blocker"
          : `wait-for-${stage}-state-change`;
      const validation = outcome === "validation_outcome";
      const blocked = {
        "activate-reviewed-plan": { current_step_index: 1, vcs_commits_authorized: true },
        [source]: [
          {
            [outcome]: "external_blocker",
            blocker_summary: reason,
            ...(validation ? { observation: "Registry connection refused in export setup" } : {}),
          },
          {
            [outcome]: "pass",
            ...(validation
              ? { observation: "The export check passed with the restored package" }
              : {}),
          },
        ],
        [waitStep]: { blocker_decision: "retry", retry_summary: change },
      };
      const interactive = await runScenario({ mockInputs: answers("interactive", blocked) });
      expect(ids(interactive).filter((id) => id === question || id === retry)).toEqual([question]);
      const message = text(interactive, question);
      expect(message).toContain(`${title} — ${reason}`);
      expect(message).toContain(choices);
      expect(message).toMatch(WAITING_FOR_YOU);
      expect(gateMarks(interactive, waitStep)).toEqual([true]);
      const interactiveRoute = dialogue(interactive);
      expect(interactiveRoute[interactiveRoute.indexOf(waitStep) + 1]).toBe(source);
      expectClean(interactive);

      const autonomous = await runScenario({ mockInputs: answers("autonomous", blocked) });
      expect(ids(autonomous).filter((id) => id !== "notify-implementation-started")).toEqual([
        retry,
        "notify-workflow-complete",
      ]);
      expect(gateMarks(autonomous, waitStep)).toEqual([false]);
      const autonomousRoute = dialogue(autonomous);
      const decision = autonomousRoute.indexOf(waitStep);
      expect(autonomousRoute.slice(decision, decision + 3)).toEqual([waitStep, retry, source]);
      expect(text(autonomous, retry)).toContain(change);
      expect(text(autonomous, retry)).not.toContain("waiting for you");
      expectClean(autonomous);
    },
  );

  test("finalization blocked: the choices include finishing without the final commit, and that finish says what is left", async () => {
    const handoff = "The maintainer will decide when to commit the remaining export changes.";
    const run = await runScenario({
      mockInputs: answers("interactive", {
        "activate-reviewed-plan": { current_step_index: 1, vcs_commits_authorized: true },
        "prepare-plan-unit-implementation": unitTwoPlan({
          visual_mode: "disabled",
          approval_required: false,
        }),
        "finalize-feature": {
          finalization_outcome: "external_blocker",
          blocker_summary: "The repository is locked by another process",
        },
        "resolve-finalization-blocker": { blocker_decision: "finish_without_finalization" },
        "reconcile-partial": {
          ...checkedExport,
          local_closure: "incomplete",
          next_owner: "Maintainer",
          handoff_summary: handoff,
        },
      }),
    });
    expect(ids(run).slice(-2)).toEqual([
      "notify-finalization-blocker",
      "notify-workflow-finished-without-finalization",
    ]);
    expect(text(run, "notify-final-approval")).toContain(
      "Choose whether to accept the result and continue to local closure or request a revised plan with feedback.",
    );
    expect(text(run, "notify-finalization-blocker")).toContain(
      "🚧 *Finishing is blocked* — The repository is locked by another process\n\nChoose: fix it and let the agent try again, finish without the final local commit",
    );
    const closed = text(run, "notify-workflow-finished-without-finalization");
    expect(closed).toContain(
      "⚠️ *Finished without the final local commit* — The repository is locked by another process",
    );
    expect(closed).toContain(handoff);
    expect(closed).not.toContain("committing the remaining changes is left to you");
    expect(closed).toContain(ALL_DONE);
    expect(gateMarks(run, "resolve-finalization-blocker")).toEqual([true]);
    expectClean(run);
  });

  test("a person who ends the run at a blocker is told it stopped, why, and what is left", async () => {
    const run = await runScenario({
      mockInputs: answers("interactive", {
        "validate-runtime": {
          validation_outcome: "external_blocker",
          observation: "Database connection failed before the browser could load the export",
          blocker_summary: "The staging database is down",
        },
        "wait-for-runtime-state-change": { blocker_decision: "end_workflow" },
      }),
    });
    expect(ids(run).slice(-2)).toEqual(["notify-runtime-blocker", "notify-workflow-stopped"]);
    const stopped = text(run, "notify-workflow-stopped");
    expect(stopped).toContain("⛔ *Stopped* — you ended the run. The staging database is down");
    expect(stopped).toContain("nothing after this point was done");
    // The run has ended: the unit it stopped in is not shown as still in progress.
    expect(stopped).toContain("📝 0/2\n○ 1. Add the export endpoint\n○ 2. Add the export button");
    expectClean(run);
  });

  test.each([
    [
      "the health check, before any plan",
      {
        "assess-project-health": {
          health_outcome: "external_blocker",
          blocker_summary: "The package registry is unreachable",
        },
        "wait-for-health-state-change": { blocker_decision: "end_workflow" },
      },
      "The package registry is unreachable",
      null,
    ],
    [
      "the final checks, with every unit done",
      {
        "validate-feature-wide": {
          validation_outcome: "external_blocker",
          observation: "Database connection failed during the combined export check",
          blocker_summary: "The staging database is down",
        },
        "wait-for-feature-state-change": { blocker_decision: "end_workflow" },
      },
      "The staging database is down",
      ALL_DONE,
    ],
    [
      "finalization, with every unit done",
      {
        "activate-reviewed-plan": { current_step_index: 1, vcs_commits_authorized: true },
        "finalize-feature": {
          finalization_outcome: "external_blocker",
          blocker_summary: "The repository is locked by another process",
        },
        "resolve-finalization-blocker": { blocker_decision: "end_workflow" },
      },
      "The repository is locked by another process",
      ALL_DONE,
    ],
  ] as const)("a stop at %s says only what is true", async (_where, stop, reason, list) => {
    const run = await runScenario({
      mockInputs: answers("interactive", stop as unknown as Record<string, NotificationMockInput>),
    });
    const stopped = text(run, "notify-workflow-stopped");
    expect(stopped).toContain(`you ended the run. ${reason}`);
    expect(stopped).toContain(
      "The work done so far stays in the repository; nothing after this point was done.",
    );
    // The list closes the message when a plan exists, and is absent before one.
    expect(stopped.match(/📝[^]*$/)?.[0] ?? null).toBe(list);
    expectClean(run);
  });

  test("both modes announce the reviewed goal after a plan change, asking only for interactive closure", async () => {
    const revisedGoal = "Users can queue large exports and keep working";
    const closure = "Large exports need a background job before this unit can continue";
    const replan = {
      "review-architecture": [
        {
          review_outcome: "replan",
          blocker_summary: "The export needs a background job the plan lacks",
        },
        { review_outcome: "pass" },
        { review_outcome: "pass" },
      ],
      "approve-current-unit-closure": { closure_decision: "approved", closure_summary: closure },
      "revise-plan-for-replan": ({ variables }: NotificationMockContext) => {
        expect(variables).toMatchObject({ previous_plan_revision: 1, plan_revision: 2 });
        return {
          plan_units: [{ title: "Queue an export job" }, UNITS[1]],
          goal_summary: "Run exports in the background",
        };
      },
      "review-plan": [reviewedPlan(GOAL), reviewedPlan(revisedGoal)],
    };
    const interactive = await runScenario({
      mockInputs: answers("interactive", replan),
    });
    expect(text(interactive, "notify-unit-closure")).toContain(
      "🔀 *Unit 1 “Add the export endpoint” needs a plan change* — The export needs a background job the plan lacks\n\nChoose: approve closing this unit and revising the plan, or end the whole run",
    );
    expect(ids(interactive)).toEqual([
      "notify-plan-approval",
      "notify-unit-closure",
      "notify-plan-approval",
      "notify-final-approval",
      "notify-workflow-complete",
    ]);
    expect(gateMarks(interactive, "approve-current-unit-closure")).toEqual([true]);
    expect(text(interactive, "notify-unit-closure")).toMatch(WAITING_FOR_YOU);
    expectClean(interactive);

    const autonomous = await runScenario({
      mockInputs: answers("autonomous", replan),
    });
    expect(ids(autonomous)).toEqual([
      "notify-implementation-started",
      "notify-unit-closure-agent",
      "notify-implementation-started",
      "notify-workflow-complete",
    ]);
    const route = dialogue(autonomous);
    const decision = route.indexOf("approve-current-unit-closure");
    expect(route.slice(decision, decision + 3)).toEqual([
      "approve-current-unit-closure",
      "notify-unit-closure-agent",
      "revise-plan-for-replan",
    ]);
    const message = text(autonomous, "notify-unit-closure-agent");
    expect(message).toContain("Unit 1 “Add the export endpoint”");
    expect(message).toContain(closure);
    expect(gateMarks(autonomous, "approve-current-unit-closure")).toEqual([false]);
    expect(message).not.toContain("waiting for you");
    expectClean(autonomous);

    for (const { notifications } of [interactive, autonomous]) {
      expect(notifications[0].text).toContain(`🎯 Goal: ${GOAL}`);
      expect(notifications[0].text).not.toContain("replaces the previous plan");
      const revised = notifications[2].text;
      expect(revised).toContain("replaces the previous plan");
      expect(revised).toContain("1. Queue an export job");
      expect(revised).toContain(`🎯 Goal: ${revisedGoal}`);
      expect(revised).not.toContain(GOAL);
      expect(revised).not.toContain("Run exports in the background");
    }
  });

  test("a replan that changes the units is put again with the new titles, keeping the closed unit done", async () => {
    const revised = [
      { title: "Add the export endpoint" },
      { title: "Add the export job" },
      { title: "Add the export button" },
    ];
    const run = await runScenario({
      mockInputs: answers("interactive", {
        "prepare-plan-unit-implementation": {
          preparation_outcome: "ready",
          visual_mode: "disabled",
          approval_required: true,
        },
        "review-architecture": [
          { review_outcome: "pass" },
          { review_outcome: "replan", blocker_summary: "Large exports need a background job" },
          { review_outcome: "pass" },
          { review_outcome: "pass" },
        ],
        "approve-current-unit-closure": {
          closure_decision: "approved",
          closure_summary: "Close this unit to add the missing background job",
        },
        "revise-plan-for-replan": { plan_units: revised, goal_summary: GOAL },
        "activate-reviewed-plan": [
          { current_step_index: 1, vcs_commits_authorized: false },
          { current_step_index: 2, vcs_commits_authorized: false },
        ],
      }),
    });
    const plans = run.notifications.filter((m) => m.nodeId === "notify-plan-approval");
    expect(plans).toHaveLength(2);
    expect(plans[1].text).toContain(
      "📝 1/3\n✓ 1. Add the export endpoint\n▶ 2. Add the export job\n○ 3. Add the export button",
    );
    // After the revised plan is activated, the closed unit still counts as done.
    const approvals = run.notifications.filter((m) => m.nodeId === "notify-unit-approval");
    expect(approvals.map((m) => /📝 [^\n]+/u.exec(m.text)![0])).toEqual([
      "📝 0/2: Add the export endpoint",
      "📝 1/3: Add the export job",
      "📝 2/3: Add the export button",
    ]);
    expect(text(run, "notify-workflow-complete")).toContain(
      "📝 3/3\n✓ 1. Add the export endpoint\n✓ 2. Add the export job\n✓ 3. Add the export button",
    );
    expectClean(run);
  });

  test("on an HTTP instance the report links it serves are accepted and sent", async () => {
    // A self-hosted or dev instance without TLS serves artifacts over http.
    const unitReport = "http://3f1c.static.moira-localhost.localtest.me:8100/";
    const finalReport = "http://9af2.static.moira-localhost.localtest.me:8100/";
    const run = await runScenario({
      mockInputs: answers("autonomous", {
        "prepare-plan-unit-implementation": {
          preparation_outcome: "ready",
          visual_mode: "html_report",
          approval_required: false,
        },
        "create-and-upload-step-report": { report_url: unitReport },
        "create-final-report": {
          final_report_url: finalReport,
          outcome_summary: "Users can export their data from the settings page",
          limitations_summary: "None",
        },
      }),
    });
    expect(text(run, "notify-report-ready")).toContain(`Report: ${unitReport}`);
    expect(text(run, "notify-workflow-complete")).toContain(`Final report: ${finalReport}`);
  });

  test("a goal revised with the requirements is the goal the plan message shows", async () => {
    const run = await runScenario({
      mockInputs: answers("interactive", {
        "confirm-requirements": [
          { requirements_approval: "no", user_feedback: "requirements-feedback.md#visit-1" },
          { requirements_approval: "yes" },
        ],
        "revise-requirements": { goal_summary: "Users can export only their own projects" },
        "review-plan": ({ variables }) => reviewedPlan(String(variables.goal_summary)),
      }),
    });
    expect(text(run, "notify-plan-approval")).toContain(
      "🎯 Goal: Users can export only their own projects",
    );
  });

  test("accepts intake without the optional note and keeps the persisted task title independent", async () => {
    const mocks = answers("autonomous");
    const { execution_note: _note, ...intake } = mocks["capture-task-and-context"] as Answer;
    const run = await runScenario({
      mockInputs: { ...mocks, "capture-task-and-context": intake },
    });
    expectClean(run);
  });

  // A public summary or progress line cannot replace the required evidence for the next step.
  test.each([
    ["capture-task-and-context", "goal_summary", {}],
    ["create-plan", "plan_units", {}],
    ["review-plan", "goal_summary", {}],
    ["validate-cheap", "observation", {}],
    ["validate-runtime", "observation", {}],
    ["validate-expensive", "observation", {}],
    ["validate-feature-wide", "observation", {}],
    ["review-unit-completeness", "unit_result_summary", {}],
    ["create-final-report", "final_report_url", {}],
    ["create-final-report", "outcome_summary", {}],
    [
      "validate-runtime",
      "blocker_summary",
      {
        validation_outcome: "external_blocker",
        observation: "Database connection failed",
        blocker_summary: "Down",
      },
    ],
  ] as const)("%s refuses an answer without %s", async (nodeId, field, base) => {
    const all = answers("interactive", Object.keys(base).length ? { [nodeId]: base } : {});
    const valid = all[nodeId];
    if (typeof valid === "function" || Array.isArray(valid)) throw new Error("Expected one answer");
    const answer = { ...valid };
    delete answer[field];
    await expect(runScenario({ mockInputs: { ...all, [nodeId]: answer } })).rejects.toThrow(
      new RegExp(`The answer for ${nodeId} \\(visit 1\\) was rejected`, "u"),
    );
  });

  test("the flow validates without a notification content warning", async () => {
    const result = await new GraphValidator().validateUnified(workflow);
    expect(result.valid).toBe(true);
    expect(result.issues.filter((issue) => issue.message.startsWith("Notification "))).toEqual([]);
  });
});
