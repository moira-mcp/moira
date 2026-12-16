/**
 * quick-task scenario tests
 *
 * Exercises the filesystem-first Plan → Approve → Execute → Review → Accept contract.
 */

import {
  GraphValidator,
  MaterializeHandler,
  type GraphExecutionEngine,
} from "@mcp-moira/workflow-engine";
import {
  runScenario,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";
import { calculateCoverage, formatCoverageReport } from "../../helpers/coverage-calculator.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "quick-task-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

function taskFiles(executionId: string) {
  const workspace = `./moira-ws/quick-task-${executionId}`;
  const plan = (n: number) => `${workspace}/plans/${String(n).padStart(3, "0")}`;
  const review = (n: number) => `${workspace}/result-reviews/${String(n).padStart(3, "0")}`;
  return {
    taskFile: `${workspace}/task.md`,
    executionFile: `${workspace}/execution.md`,
    planFile: (n: number) => `${plan(n)}/plan.md`,
    planReviewFile: (n: number) => `${plan(n)}/review.md`,
    planDecisionFile: (n: number) => `${plan(n)}/decision.md`,
    resultRef: (n: number) => `${workspace}/answer-${n}.md`,
    resultReviewFile: (n: number) => `${review(n)}/review.md`,
    resultDecisionFile: (n: number) => `${review(n)}/decision.md`,
  };
}

const {
  taskFile,
  executionFile,
  planFile,
  planReviewFile,
  planDecisionFile,
  resultRef,
  resultReviewFile,
  resultDecisionFile,
} = taskFiles("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const progressOutcome = {
  scope: "Task contract captured with interactive mode and bounded authority",
  plan: "Current plan contains verified bounded work units",
  execution: "Current approved unit completed with durable evidence",
  review: "Independent result review is clean with zero blocking findings",
  result: "Reviewed result presented and accepted",
};

const units = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ title: `Unit ${index + 1}` }));

function successfulInputs(stepCount = 1) {
  return {
    "get-task": {
      task_file: taskFile,
      execution_note: "Ship the quick task",
      execution_file: executionFile,
      operating_mode: "interactive",
      progress_scope_outcome: progressOutcome.scope,
    },
    "create-plan": {
      current_plan_file: planFile(1),
      plan_steps: units(stepCount),
      progress_plan_outcome: `${stepCount}-unit current plan ready for review`,
    },
    "plan-review": {
      review_file: planReviewFile(1),
      issues_count: 0,
      progress_plan_outcome: `${stepCount}-unit current plan independently reviewed clean`,
    },
    "present-plan": {
      approval: "yes",
      decision_file: planDecisionFile(1),
      progress_plan_outcome: `${stepCount}-unit current plan approved`,
    },
    "execute-step": Array.from({ length: stepCount }, () => ({
      progress_execution_outcome: progressOutcome.execution,
    })),
    "final-review": {
      review_file: resultReviewFile(1),
      result_ref: resultRef(1),
      result_summary: "The requested change works",
      issues_count: 0,
      progress_review_outcome: progressOutcome.review,
    },
    "present-to-user": {
      decision: "accept",
      decision_file: resultDecisionFile(1),
      progress_result_outcome: progressOutcome.result,
    },
  };
}

function changedCriterion(): TestScenario {
  const initialScope = "Report monthly totals interactively for the supplied period only";
  const revisedScope = "Report weekly totals interactively for the supplied period only";
  const original = { title: "Report the monthly totals" };
  const revised = [original, { title: "Verify and report weekly totals" }];
  const repaired = [original, { title: "Verify weekly totals including partial weeks" }];
  // Both plan writers must refuse an otherwise valid revision that rewrites completed work.
  const overwritten = { title: "Weekly totals already verified" };
  let files: ReturnType<typeof taskFiles>;
  return {
    name: "a correction followed by a changed criterion preserves the completed unit and both decisions",
    allowValidationErrorsAt: ["revise-plan", "repair-plan"],
    mockInputs: {
      "get-task": ({ executionId, directive }) => {
        files = taskFiles(executionId);
        expect(directive).toContain(`./moira-ws/quick-task-${executionId}`);
        return {
          task_file: files.taskFile,
          execution_file: files.executionFile,
          operating_mode: "interactive",
          progress_scope_outcome: initialScope,
        };
      },
      "create-plan": () => ({
        current_plan_file: files.planFile(1),
        plan_steps: [original],
        progress_plan_outcome: "One unit to reconcile the monthly totals",
      }),
      "revise-plan": ({ directive, visitCount, variables }) => {
        expect(directive).toContain(files.planFile(1));
        expect(directive).toContain(files.resultReviewFile(2));
        expect(variables).toMatchObject({
          "present-to-user": { decision: "rework", decision_file: files.resultDecisionFile(2) },
          current_plan_file: files.planFile(1),
          progress_scope_outcome: initialScope,
          current_step: 1,
        });
        const revision = {
          current_plan_file: files.planFile(2),
          plan_steps: revised,
          progress_plan_outcome: "Weekly totals replace the monthly breakdown",
        };
        // The former revision answer omits the current scope. Refuse it independently
        // of the next attempt, which supplies the scope but rewrites the completed unit.
        if (visitCount === 0) return revision;
        return {
          ...revision,
          plan_steps: visitCount === 1 ? [overwritten, revised[1]] : revised,
          progress_scope_outcome: revisedScope,
        };
      },
      "plan-review": ({ directive, visitCount, variables }) => {
        expect(directive).toContain(files.planFile(visitCount + 1));
        expect(directive).toContain(files.taskFile);
        expect(directive).toContain(files.executionFile);
        expect(variables.progress_scope_outcome).toBe(
          visitCount === 0 ? initialScope : revisedScope,
        );
        expect(variables["present-to-user"]).toEqual(
          visitCount === 0
            ? undefined
            : expect.objectContaining({ decision_file: files.resultDecisionFile(2) }),
        );
        return {
          review_file: files.planReviewFile(visitCount + 1),
          issues_count: visitCount === 1 ? 1 : 0,
          progress_plan_outcome: [
            "Monthly breakdown independently reviewed",
            "Weekly breakdown omits partial weeks",
            "Independent review confirms coverage of partial weeks",
          ][visitCount],
        };
      },
      "repair-plan": ({ directive, visitCount, variables }) => {
        expect(directive).toContain(files.planReviewFile(2));
        expect(directive).toContain(files.planFile(2));
        expect(variables["present-to-user"]).toMatchObject({
          decision_file: files.resultDecisionFile(2),
        });
        return {
          current_plan_file: files.planFile(3),
          plan_steps: visitCount === 0 ? [overwritten, repaired[1]] : repaired,
          progress_plan_outcome: "Include partial weeks in the verified report",
        };
      },
      "present-plan": ({ directive, visitCount }) => {
        const revision = [1, 3][visitCount];
        expect(directive).toContain(files.planReviewFile(revision));
        return {
          approval: "yes",
          decision_file: files.planDecisionFile(revision),
          progress_plan_outcome: ["Monthly totals approved", "Weekly totals approved"][visitCount],
        };
      },
      "execute-step": ({ variables, visitCount, directive }) => {
        expect(variables.current_step).toBe(visitCount);
        expect(variables.current_plan_file).toBe(files.planFile([1, 3][visitCount]));
        expect(directive).toContain(files.planFile([1, 3][visitCount]));
        expect(directive).toContain(
          ["zero-based position 0", "Recheck remaining work against the revised plan"][visitCount],
        );
        expect(directive).not.toContain("Monthly totals reconciled");
        return {
          progress_execution_outcome:
            visitCount === 0 ? "Monthly totals reconciled" : "All weeks reconciled",
        };
      },
      "final-review": ({ directive, visitCount, variables }) => {
        expect(directive).toContain(files.taskFile);
        expect(directive).toContain(files.planFile(visitCount < 2 ? 1 : 3));
        expect(directive).toContain(files.executionFile);
        // A correction carries the exact preceding review. A different plan starts fresh
        // even though the engine retains the earlier decision and review in history.
        const linkedReviews = [1, 2, 3]
          .map(files.resultReviewFile)
          .filter((path) => directive?.includes(path));
        expect(linkedReviews).toEqual(
          [[], [files.resultReviewFile(1)], [], [files.resultReviewFile(3)]][visitCount],
        );
        expect(variables["present-to-user"]).toEqual(
          visitCount === 0
            ? undefined
            : expect.objectContaining({
                decision_file: files.resultDecisionFile(visitCount === 1 ? 1 : 2),
              }),
        );
        return {
          review_file: files.resultReviewFile(visitCount + 1),
          result_ref: files.resultRef(visitCount + 1),
          result_summary: visitCount < 2 ? "Monthly totals" : "Weekly totals",
          issues_count: visitCount === 2 ? 1 : 0,
          progress_review_outcome:
            visitCount === 2 ? "The last week has an incorrect label" : progressOutcome.review,
        };
      },
      "fix-issues": ({ directive, variables }) => {
        expect(variables["present-to-user"]).toMatchObject({
          decision_file: files.resultDecisionFile(2),
        });
        expect(directive).toContain(files.resultRef(3));
        expect(directive).toContain(files.resultReviewFile(3));
        return { progress_review_outcome: "Verified the corrected label for the final week" };
      },
      "present-to-user": ({ directive, visitCount }) => {
        const revision = [1, 2, 4][visitCount];
        expect(directive).toContain(files.resultReviewFile(revision));
        expect(directive).toContain(files.resultRef(revision));
        return {
          decision: revision === 4 ? "accept" : "rework",
          decision_file: files.resultDecisionFile(revision),
          progress_result_outcome: [
            "A label needs correction",
            "The requested breakdown changed",
            "Weekly report accepted",
          ][visitCount],
        };
      },
      rework: ({ directive, visitCount }) => {
        expect(directive).toContain(files.resultDecisionFile(visitCount + 1));
        expect(directive).toContain(files.resultReviewFile(visitCount + 1));
        expect(directive).toContain(files.resultRef(visitCount + 1));
        return {
          rework_outcome: ["corrected", "replan"][visitCount],
          progress_result_outcome:
            visitCount === 0 ? "Label corrected" : "Weekly breakdown requires a new plan",
        };
      },
    },
    expect: {
      status: "completed",
      avoids: ["teleport-replan", "present-autonomous-result"],
      contextContains: {
        plan_steps: repaired,
        current_step: 2,
        total_steps: 2,
        progress_scope_outcome: revisedScope,
        operating_mode: "interactive",
      },
    },
  };
}

describe("quick-task scenarios", () => {
  const workflow = catalogGraph("quick-task");

  it("is structurally and semantically valid", async () => {
    const validator = new GraphValidator();
    const validation = await validator.validateWorkflow({
      id: `moira/${(workflow as { slug?: string }).slug || "quick-task"}`,
      ...workflow,
    });

    expect(validation.valid).toBe(true);
    expect(validation.errors).toHaveLength(0);
  });

  it("covers clean execution, plan repair and revision, result repair, and user rework", async () => {
    const scenarios: TestScenario[] = [
      {
        name: "autonomous run skips the plan approval and still delivers the result",
        mockInputs: {
          ...successfulInputs(1),
          "get-task": {
            task_file: taskFile,
            execution_note: "Ship the quick task",
            execution_file: executionFile,
            operating_mode: "autonomous",
            progress_scope_outcome: "Task contract captured with autonomous mode",
          },
          "present-autonomous-result": ({ directive }) => {
            expect(directive).toContain(resultRef(1));
            expect(directive).toContain(resultReviewFile(1));
            return { progress_result_outcome: "Delivered the independently reviewed answer" };
          },
        },
        expect: {
          status: "completed",
          reaches: [
            "route-operating-mode-plan-approval",
            "execute-step",
            "final-review",
            "route-operating-mode-result-presentation",
            "present-autonomous-result",
            "end",
          ],
          avoids: ["present-plan", "revise-plan", "present-to-user", "rework"],
          contextContains: { operating_mode: "autonomous", result_ref: resultRef(1) },
        },
      },
      {
        name: "clean two-unit filesystem-backed execution",
        mockInputs: successfulInputs(2),
        expect: {
          status: "completed",
          reaches: [
            "get-task",
            "create-plan",
            "plan-review",
            "present-plan",
            "execute-step",
            "close-completed-step",
            "final-review",
            "route-operating-mode-result-presentation",
            "present-to-user",
            "end",
          ],
          avoids: ["repair-plan", "revise-plan", "fix-issues", "rework"],
          contextContains: {
            current_plan_file: planFile(1),
            plan_steps: units(2),
            current_step: 2,
          },
        },
      },
      {
        name: "all review and user-feedback branches use immutable file references",
        mockInputs: {
          "get-task": {
            task_file: taskFile,
            execution_note: "Ship the quick task",
            execution_file: executionFile,
            operating_mode: "interactive",
            progress_scope_outcome: progressOutcome.scope,
          },
          "create-plan": {
            current_plan_file: planFile(1),
            plan_steps: units(2),
            progress_plan_outcome: "Initial two-unit plan ready for review",
          },
          "plan-review": [
            {
              review_file: planReviewFile(1),
              issues_count: 1,
              progress_plan_outcome: "Initial plan review found one blocking issue",
            },
            {
              review_file: planReviewFile(2),
              issues_count: 0,
              progress_plan_outcome: "Corrected two-unit plan independently reviewed clean",
            },
            {
              review_file: planReviewFile(3),
              issues_count: 0,
              progress_plan_outcome: "Revised two-unit plan independently reviewed clean",
            },
          ],
          "repair-plan": {
            current_plan_file: planFile(2),
            plan_steps: units(2),
            progress_plan_outcome: "Corrected two-unit plan replaced the rejected revision",
          },
          "present-plan": [
            {
              approval: "no",
              decision_file: planDecisionFile(2),
              progress_plan_outcome: "Corrected two-unit plan rejected with exact feedback",
            },
            {
              approval: "yes",
              decision_file: planDecisionFile(3),
              progress_plan_outcome: "Revised two-unit plan approved",
            },
          ],
          "revise-plan": {
            current_plan_file: planFile(3),
            plan_steps: units(2),
            progress_scope_outcome: progressOutcome.scope,
            progress_plan_outcome: "Revised two-unit plan incorporated exact user feedback",
          },
          "execute-step": [
            { progress_execution_outcome: "First approved unit completed and verified" },
            { progress_execution_outcome: "Second approved unit completed and verified" },
          ],
          "final-review": ({ directive, visitCount, variables }) => {
            expect(directive).toContain(planFile(3));
            expect(variables["present-to-user"]).toEqual(
              visitCount < 2
                ? undefined
                : expect.objectContaining({ decision_file: resultDecisionFile(2) }),
            );
            return {
              review_file: resultReviewFile(visitCount + 1),
              result_ref: resultRef(visitCount + 1),
              result_summary: "The requested change works",
              issues_count: visitCount === 0 ? 1 : 0,
              progress_review_outcome: [
                "Independent result review found one blocking defect",
                "Corrected result independently reviewed clean",
                "Reworked result independently reviewed clean",
              ][visitCount],
            };
          },
          "fix-issues": {
            progress_review_outcome: "Confirmed result defect corrected and verified",
          },
          "present-to-user": [
            {
              decision: "rework",
              decision_file: resultDecisionFile(2),
              progress_result_outcome: "Reviewed result presented; exact rework requested",
            },
            {
              decision: "accept",
              decision_file: resultDecisionFile(3),
              progress_result_outcome: "Reworked reviewed result presented and accepted",
            },
          ],
          rework: {
            rework_outcome: "corrected",
            progress_result_outcome: "Requested result rework completed and verified",
          },
        },
        expect: {
          status: "completed",
          reaches: [
            "repair-plan",
            "revise-plan",
            "execute-step",
            "fix-issues",
            "rework",
            "final-review",
            "present-to-user",
            "end",
          ],
          contextContains: {
            current_plan_file: planFile(3),
            plan_steps: units(2),
            current_step: 2,
          },
        },
      },
      {
        // The plan is found to be wrong after the first unit is executed: the jump publishes a new
        // plan iteration, that iteration goes back through review and approval, and execution
        // resumes at the preserved cursor instead of restarting.
        name: "mid-execution replan re-enters review and resumes at the preserved cursor",
        mockInputs: {
          "get-task": {
            task_file: taskFile,
            execution_note: "Ship the quick task",
            execution_file: executionFile,
            operating_mode: "interactive",
            progress_scope_outcome: progressOutcome.scope,
          },
          "create-plan": {
            current_plan_file: planFile(1),
            plan_steps: units(2),
            progress_plan_outcome: "Initial two-unit plan ready for review",
          },
          "plan-review": [
            {
              review_file: planReviewFile(1),
              issues_count: 0,
              progress_plan_outcome: "Initial two-unit plan independently reviewed clean",
            },
            {
              review_file: planReviewFile(2),
              issues_count: 0,
              progress_plan_outcome: "Replacement two-unit plan independently reviewed clean",
            },
          ],
          "present-plan": [
            {
              approval: "yes",
              decision_file: planDecisionFile(1),
              progress_plan_outcome: "Initial two-unit plan approved",
            },
            {
              approval: "yes",
              decision_file: planDecisionFile(2),
              progress_plan_outcome: "Replacement two-unit plan approved",
            },
          ],
          "teleport-replan": {
            progress_plan_outcome:
              "Approved plan no longer fits; first completed unit remains valid",
          },
          "revise-plan": {
            current_plan_file: planFile(2),
            plan_steps: units(2),
            progress_scope_outcome: progressOutcome.scope,
            progress_plan_outcome:
              "Replacement two-unit plan preserves the completed prefix and revises the remainder",
          },
          "execute-step": [
            { progress_execution_outcome: "First approved unit completed and verified" },
            { progress_execution_outcome: "Replacement remaining unit completed and verified" },
          ],
          "final-review": {
            review_file: resultReviewFile(1),
            result_ref: resultRef(1),
            result_summary: "The requested change works",
            issues_count: 0,
            progress_review_outcome: progressOutcome.review,
          },
          "present-to-user": {
            decision: "accept",
            decision_file: resultDecisionFile(1),
            progress_result_outcome: progressOutcome.result,
          },
        },
        teleportAfter: { afterNode: "execute-step", visitNumber: 2, teleportTo: "teleport-replan" },
        expect: {
          status: "completed",
          reaches: ["teleport-replan", "revise-plan", "plan-review", "present-plan", "end"],
          avoids: ["repair-plan", "fix-issues", "rework"],
          contextContains: {
            current_plan_file: planFile(2),
            plan_steps: units(2),
            current_step: 2,
          },
        },
      },
      changedCriterion(),
    ];

    const results: ScenarioResult[] = [];
    for (const scenario of scenarios) {
      results.push(await runScenario(workflow, scenario, { engineSetup: configureMaterialize }));
    }

    const failed = results.filter((result) => !result.passed);
    if (failed.length > 0) {
      console.error(
        failed
          .map(
            (result) =>
              `${result.scenario}: ${result.error || result.failedExpectations?.join(", ")}`,
          )
          .join("\n"),
      );
    }
    expect(failed).toHaveLength(0);

    const [autonomous, , corrected, replanRun, changed] = results;
    expect(autonomous.finalContext).not.toHaveProperty("present-to-user");
    expect(corrected.finalContext).toMatchObject({
      operating_mode: "interactive",
      result_ref: resultRef(3),
      "final-review": { review_file: resultReviewFile(3), issues_count: 0 },
      "present-to-user": { decision: "accept", decision_file: resultDecisionFile(3) },
    });

    expect(changed.inputSubmissionCounts["revise-plan"]).toBe(3);
    expect(changed.inputSubmissionCounts["repair-plan"]).toBe(2);
    const answers = changed.visits
      .filter(({ nodeId, exitKey }) => exitKey !== null && changed.inputSubmissionCounts[nodeId])
      .map(({ nodeId }) => nodeId);
    expect(answers.slice(answers.indexOf("rework"))).toEqual([
      "rework",
      "final-review",
      "present-to-user",
      "rework",
      "revise-plan",
      "plan-review",
      "repair-plan",
      "plan-review",
      "present-plan",
      "execute-step",
      "final-review",
      "fix-issues",
      "final-review",
      "present-to-user",
    ]);

    // The replan run closed exactly two units in total: the unit finished before the jump was not
    // executed again after the plan was republished.
    expect(replanRun.visitedNodes.filter((id) => id === "close-completed-step")).toHaveLength(2);
    expect(replanRun.inputSubmissionCounts["revise-plan"]).toBe(1);

    const coverage = calculateCoverage(workflow, results, { includeGapAnalysis: true });
    console.log(formatCoverageReport(coverage));
    expect(coverage.nodeCoverage).toBe(100);
    expect(coverage.branchCoverage).toBe(100);
  });
});
