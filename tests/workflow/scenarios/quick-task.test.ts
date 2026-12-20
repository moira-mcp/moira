import { randomUUID } from "node:crypto";
import { GraphValidator } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";

const suite = loadCases("tests/workflow/cases/quick-task.yaml");
const workflow = catalogGraph(suite.workflow);

// The catalog suite checks every answer, refusal, notice, outcome and exit.
// Keep the intermediate documents and state visible to each participant here.
async function trace(id: string) {
  const example = suite.cases.find((c) => c.id === id);
  if (!example) throw new Error(`Missing Quick Task example: ${id}`);
  const executionId = randomUUID();
  const run = await runCase(workflow, example, true, executionId);
  if (!run.passed) throw new Error(`${id}: ${run.error}`);
  const frames = run.frames!;
  const workspace = `./moira-ws/quick-task-${executionId}`;
  const plan = (n: number) => `${workspace}/plans/${String(n).padStart(3, "0")}`;
  const review = (n: number) => `${workspace}/result-reviews/${String(n).padStart(3, "0")}`;
  const decisionFile = (n: number) => `${review(n)}/decision.md`;
  return {
    frames,
    requests: (node: string) => frames.filter((f) => f.status === "waiting" && f.nodeId === node),
    workspace,
    planFile: (n: number) => `${plan(n)}/plan.md`,
    planReviewFile: (n: number) => `${plan(n)}/review.md`,
    resultRef: (n: number) => `${workspace}/answer-${n}.md`,
    resultReviewFile: (n: number) => `${review(n)}/review.md`,
    decisionFile,
    decision: (n: number) => expect.objectContaining({ decision_file: decisionFile(n) }),
  };
}

describe("quick-task scenarios", () => {
  it("is structurally and semantically valid", async () => {
    const validation = await new GraphValidator().validateWorkflow(workflow);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toHaveLength(0);
  });

  it("autonomous delivery points to the reviewed edition and its verdict", async () => {
    const { requests, resultRef, resultReviewFile } = await trace(
      "autonomous-run-skips-the-plan-approval-and-still-delivers-the-result",
    );
    const [presentation] = requests("present-autonomous-result");
    expect(presentation.directive).toContain(resultRef(1));
    expect(presentation.directive).toContain(resultReviewFile(1));
  });

  it("the latest decision follows the reviewed edition through repairs and owner feedback", async () => {
    const { frames, requests, planFile, resultReviewFile, resultRef, decision, decisionFile } =
      await trace("all-review-and-user-feedback-branches-use-immutable-file-references");
    const reviews = requests("final-review");
    expect(reviews.map((f) => f.directive)).toEqual([
      expect.stringContaining(planFile(3)),
      expect.stringContaining(planFile(3)),
      expect.stringContaining(planFile(3)),
    ]);
    expect(reviews.map((f) => f.variables["present-to-user"])).toEqual([
      undefined,
      undefined,
      decision(2),
    ]);
    expect(frames.at(-1)!.variables).toMatchObject({
      operating_mode: "interactive",
      result_ref: resultRef(3),
      "final-review": { review_file: resultReviewFile(3), issues_count: 0 },
      "present-to-user": { decision: "accept", decision_file: decisionFile(3) },
    });
  });

  it("a jump before the second unit retains the first closure and resumes only the remainder", async () => {
    const { requests, frames, planFile } = await trace(
      "mid-execution-replan-re-enters-review-and-resumes-at-the-preserved-cursor",
    );
    expect(requests("revise-plan")).toHaveLength(1);
    expect(requests("execute-step").map((f) => f.variables)).toMatchObject([
      { current_step: 0, current_plan_file: planFile(1) },
      { current_step: 1, current_plan_file: planFile(1) },
      { current_step: 1, current_plan_file: planFile(2) },
    ]);
    // Observe every cursor write after initialization, including resets or double advances.
    const positions = frames
      .slice(1)
      .flatMap((frame) =>
        frame.visits.flatMap(({ changes }) =>
          Object.hasOwn(changes, "current_step") ? [changes.current_step] : [],
        ),
      );
    expect(positions).toEqual([1, 2]);
  });

  it("rejected revisions keep the completed prefix and the last decision through a scope change", async () => {
    const {
      frames,
      requests,
      workspace,
      planFile,
      planReviewFile,
      resultReviewFile,
      resultRef,
      decision,
      decisionFile,
    } = await trace(
      "a-correction-followed-by-a-changed-criterion-preserves-the-completed-unit-and-both-decisions",
    );
    const initialScope = "Report monthly totals interactively for the supplied period only";
    const revisedScope = "Report weekly totals interactively for the supplied period only";
    expect(requests("get-task")[0].directive).toContain(workspace);

    const revision = frames.filter((f) => f.nodeId === "revise-plan");
    expect(revision.map((f) => f.status)).toEqual(["waiting", "rejected", "rejected"]);
    expect(revision[0].directive).toContain(planFile(1));
    expect(revision[0].directive).toContain(resultReviewFile(2));
    expect(revision[0].variables).toMatchObject({
      "present-to-user": { decision: "rework", decision_file: decisionFile(2) },
      current_plan_file: planFile(1),
      progress_scope_outcome: initialScope,
      current_step: 1,
      plan_steps: [{ title: "Report the monthly totals" }],
    });
    expect(revision[1].variables).toEqual(revision[0].variables);
    expect(revision[2].variables).toEqual(revision[0].variables);

    const planReviews = requests("plan-review");
    expect(planReviews.map((f) => f.variables.progress_scope_outcome)).toEqual([
      initialScope,
      revisedScope,
      revisedScope,
    ]);
    expect(planReviews.map((f) => f.variables["present-to-user"])).toEqual([
      undefined,
      decision(2),
      decision(2),
    ]);
    for (const [index, frame] of planReviews.entries()) {
      expect(frame.directive).toContain(planFile(index + 1));
      expect(frame.directive).toContain(`${workspace}/task.md`);
      expect(frame.directive).toContain(`${workspace}/execution.md`);
    }

    const repair = frames.filter((f) => f.nodeId === "repair-plan");
    expect(repair.map((f) => f.status)).toEqual(["waiting", "rejected"]);
    expect(repair[0].directive).toContain(planReviewFile(2));
    expect(repair[0].directive).toContain(planFile(2));
    expect(repair[0].variables["present-to-user"]).toEqual(decision(2));
    expect(repair[1].variables).toEqual(repair[0].variables);
    expect(requests("present-plan").map((f) => f.directive)).toEqual([
      expect.stringContaining(planReviewFile(1)),
      expect.stringContaining(planReviewFile(3)),
    ]);

    const work = requests("execute-step");
    expect(work.map((f) => f.variables)).toMatchObject([
      { current_step: 0, current_plan_file: planFile(1) },
      { current_step: 1, current_plan_file: planFile(3) },
    ]);
    expect(work[0].directive).toContain(planFile(1));
    expect(work[0].directive).toContain("zero-based position 0");
    expect(work[1].directive).toContain(planFile(3));
    expect(work[1].directive).toContain("Recheck remaining work against the revised plan");
    for (const frame of work) expect(frame.directive).not.toContain("Monthly totals reconciled");

    // A corrected result links to its exact predecessor. A revised plan
    // starts fresh even though the previous decision remains on record.
    const reviews = requests("final-review");
    expect(reviews.map((f) => f.variables["present-to-user"])).toEqual([
      undefined,
      decision(1),
      decision(2),
      decision(2),
    ]);
    const paths = [1, 2, 3, 4].map(resultReviewFile);
    expect(reviews.map((f) => paths.filter((path) => f.directive?.includes(path)))).toEqual([
      [],
      [resultReviewFile(1)],
      [],
      [resultReviewFile(3)],
    ]);
    for (const [index, frame] of reviews.entries()) {
      expect(frame.directive).toContain(`${workspace}/task.md`);
      expect(frame.directive).toContain(planFile(index < 2 ? 1 : 3));
      expect(frame.directive).toContain(`${workspace}/execution.md`);
    }
    const [fix] = requests("fix-issues");
    expect(fix.variables["present-to-user"]).toEqual(decision(2));
    expect(fix.directive).toContain(resultRef(3));
    expect(fix.directive).toContain(resultReviewFile(3));

    const presentations = requests("present-to-user");
    expect(presentations).toHaveLength(3);
    for (const [index, edition] of [1, 2, 4].entries()) {
      expect(presentations[index].directive).toContain(resultReviewFile(edition));
      expect(presentations[index].directive).toContain(resultRef(edition));
    }
    const rework = requests("rework");
    expect(rework).toHaveLength(2);
    for (const [index, frame] of rework.entries()) {
      expect(frame.directive).toContain(resultReviewFile(index + 1));
      expect(frame.directive).toContain(resultRef(index + 1));
      expect(frame.directive).toContain(decisionFile(index + 1));
    }
  });
});
