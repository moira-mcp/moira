/**
 * What a person receives from a Quick Task run, in both operating modes: the plan when it is ready
 * (to approve, or already started), the result when it waits for them, and the finish with the
 * plan's final state — headed by the flow and the task explicitly persisted at intake, linked to the run,
 * with nothing internal in the text and no question in an autonomous run.
 */

import { describe, expect, test } from "@jest/globals";
import { GraphValidator, runPageUrl } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import {
  internalValues,
  runNotificationScenario,
  type NotificationMockContext,
  type NotificationScenario,
  type NotificationScenarioResult,
} from "../../helpers/notification-scenario.js";

const workflow = catalogGraph("quick-task");
const taskTitle = "Prepare the dark_mode guide";
const note = "The settings review is scheduled for Thursday";
const runScenario = (scenario: NotificationScenario) =>
  runNotificationScenario(workflow, {
    ...scenario,
    note,
    taskTitle: { atNode: "get-task", title: taskTitle },
  });
const firstPlan = [{ title: "Draft the guide" }, { title: "Check the examples" }];
const revisedPlan = [...firstPlan, { title: "Check the links" }];
const ws = ({ executionId }: NotificationMockContext) => `./moira-ws/quick-task-${executionId}`;

function answers(mode: "interactive" | "autonomous", extra: Record<string, unknown> = {}) {
  return {
    "get-task": (ctx: NotificationMockContext) => ({
      task_file: `${ws(ctx)}/task.md`,
      execution_file: `${ws(ctx)}/execution.md`,
      operating_mode: mode,
      progress_scope_outcome: `Prepare a private dark_mode guide, ${mode}. No publication.`,
      execution_note: note,
    }),
    "create-plan": (ctx: NotificationMockContext) => ({
      current_plan_file: `${ws(ctx)}/plans/001/plan.md`,
      plan_steps: firstPlan,
      progress_plan_outcome: "Two-unit plan",
    }),
    "plan-review": (ctx: NotificationMockContext) => ({
      review_file: `${ws(ctx)}/plans/00${ctx.visit}/review.md`,
      issues_count: 0,
      progress_plan_outcome: "Plan reviewed clean",
    }),
    "execute-step": { progress_execution_outcome: "Unit done and verified" },
    "final-review": (ctx: NotificationMockContext) => ({
      review_file: `${ws(ctx)}/result-reviews/00${ctx.visit}/review.md`,
      issues_count: 0,
      progress_review_outcome: "Result reviewed clean",
      result_ref: `${ws(ctx)}/answer-${ctx.visit}.md`,
      result_summary:
        ctx.visit === 1
          ? "The guide explains the dark_mode setting"
          : "The corrected guide covers the system preference",
    }),
    "present-autonomous-result": { progress_result_outcome: "Result presented" },
    ...extra,
  };
}

/** The stored «waiting for you» mark at each visit of a step, in order. */
const gateMarks = (run: NotificationScenarioResult, nodeId: string) =>
  run.pauses.filter((pause) => pause.nodeId === nodeId).map((pause) => pause.gateWaiting);

const heading = (executionId: string) =>
  `[Quick Task · Prepare the dark_mode guide](${runPageUrl({ executionId })})`;

describe("Quick Task notifications", () => {
  test("interactive: plan to approve (again after a rejection), result to review (again after rework), finish", async () => {
    const run = await runScenario({
      mockInputs: answers("interactive", {
        "present-plan": (ctx: NotificationMockContext) => ({
          approval: ctx.visit === 1 ? "no" : "yes",
          decision_file: `${ws(ctx)}/plans/00${ctx.visit}/decision.md`,
          progress_plan_outcome: ctx.visit === 1 ? "Plan rejected" : "Plan approved",
        }),
        "revise-plan": (ctx: NotificationMockContext) => ({
          current_plan_file: `${ws(ctx)}/plans/002/plan.md`,
          plan_steps: revisedPlan,
          progress_scope_outcome: ctx.variables.progress_scope_outcome,
          progress_plan_outcome: "Three-unit plan",
        }),
        "present-to-user": (ctx: NotificationMockContext) => ({
          decision: ctx.visit === 1 ? "rework" : "accept",
          decision_file: `${ws(ctx)}/result-reviews/00${ctx.visit}/decision.md`,
          progress_result_outcome: ctx.visit === 1 ? "Rework requested" : "Accepted",
        }),
        rework: { rework_outcome: "corrected", progress_result_outcome: "Reworked" },
      }),
    });
    expect(run.notifications.map((message) => message.nodeId)).toEqual([
      "notify-plan-approval",
      "notify-plan-approval",
      "notify-result-ready",
      "notify-result-ready",
      "notify-finished",
    ]);
    const [plan, revised, result, corrected, finished] = run.notifications.map(
      (message) => message.text,
    );
    expect(run.taskIdentity?.title).toBe(taskTitle);
    expect(run.note).toBe(note);
    for (const { text } of run.notifications) {
      expect(text.startsWith(heading(run.executionId))).toBe(true);
      expect(internalValues(text, workflow)).toEqual([]);
    }
    // The plan to approve, with the choices in words; after a rejection, the revised plan.
    expect(plan).toContain("approve it and the work goes ahead, or reject it with feedback");
    expect(plan).toContain("📝 0/2\n▶ 1. Draft the guide\n○ 2. Check the examples");
    expect(revised).toContain(
      "📝 0/3\n▶ 1. Draft the guide\n○ 2. Check the examples\n○ 3. Check the links",
    );
    // The result waits for the reader: one line, the choices, and where the run stands.
    expect(result).toContain("The guide explains the dark\\_mode setting");
    expect(result).toContain(
      "Accept it to finish, or ask for rework and say what to change.\n\n📝 3/3\n\n",
    );
    // Both decisions are the person's: the run stands on them marked «waiting for you», and the
    // message that asks for them ends by saying so.
    expect(gateMarks(run, "present-plan")).toEqual([true, true]);
    expect(gateMarks(run, "present-to-user")).toEqual([true, true]);
    for (const text of [plan, revised, result, corrected]) {
      expect(text).toMatch(/🙋 waiting for you: [^\n]+$/u);
    }
    for (const text of [corrected, finished]) {
      expect(text).toContain("The corrected guide covers the system preference");
      expect(text).not.toContain("The guide explains the dark\\_mode setting");
    }
    // The finish: the result and every unit done.
    expect(finished).toContain("Accepted");
    expect(run.variables.result_ref).toMatch(/answer-2\.md$/u);
    expect(finished).toContain(
      "📝 3/3\n✓ 1. Draft the guide\n✓ 2. Check the examples\n✓ 3. Check the links",
    );
  });

  test("autonomous: work started with the plan, then the finish — nothing asks for a decision", async () => {
    const run = await runScenario({ mockInputs: answers("autonomous") });
    expect(run.notifications.map((message) => message.nodeId)).toEqual([
      "notify-work-started",
      "notify-finished",
    ]);
    // The autonomous route goes around both decisions, so the run never waits for the person.
    expect(run.pauses.filter((pause) => pause.gateWaiting)).toEqual([]);
    expect(gateMarks(run, "present-plan")).toEqual([]);
    const [started, finished] = run.notifications.map((message) => message.text);
    for (const text of [started, finished]) {
      expect(text.startsWith(heading(run.executionId))).toBe(true);
      expect(internalValues(text, workflow)).toEqual([]);
      expect(text).not.toMatch(
        /\b(?:approve|reject|accept|rework)\b|your review|waiting for you|\?/iu,
      );
    }
    expect(started).toContain("Plan reviewed — the work goes ahead");
    expect(finished).toContain("Delivered");
    expect(run.variables).not.toHaveProperty("present-to-user");
    expect(started).toContain("📝 0/2\n▶ 1. Draft the guide\n○ 2. Check the examples");
    expect(finished).toContain("📝 2/2\n✓ 1. Draft the guide\n✓ 2. Check the examples");
  });

  test("autonomous replan mid-run: the revised plan is announced with the finished unit kept", async () => {
    const run = await runScenario({
      mockInputs: answers("autonomous", {
        "teleport-replan": { progress_plan_outcome: "The plan no longer fits" },
        "revise-plan": (ctx: NotificationMockContext) => ({
          current_plan_file: `${ws(ctx)}/plans/002/plan.md`,
          plan_steps: revisedPlan,
          progress_scope_outcome: ctx.variables.progress_scope_outcome,
          progress_plan_outcome: "Three-unit plan",
        }),
      }),
      teleportAt: { node: "execute-step", visit: 2, teleportTo: "teleport-replan" },
    });
    expect(run.notifications.map((message) => message.nodeId)).toEqual([
      "notify-work-started",
      "notify-work-started",
      "notify-finished",
    ]);
    const replanned = run.notifications[1].text;
    // The wording holds for a plan revised mid-run, and the list keeps the unit already done.
    expect(replanned).toContain("Plan reviewed — the work goes ahead");
    expect(replanned).toContain(
      "📝 1/3\n✓ 1. Draft the guide\n▶ 2. Check the examples\n○ 3. Check the links",
    );
    expect(replanned).not.toMatch(/\b(?:approve|reject|accept|rework)\b|\?/iu);
  });

  test("the flow validates without a notification content warning", async () => {
    const result = await new GraphValidator().validateUnified(workflow);
    expect(result.valid).toBe(true);
    expect(result.issues.filter((issue) => issue.message.startsWith("Notification "))).toEqual([]);
  });
});
