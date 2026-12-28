import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  diagnoseContinuation,
  type GraphExecutionEngine,
  InMemoryRepository,
  MaterializeHandler,
  recoverContinuation,
  UniversalGraphExecutor,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const workflow = catalogGraph("product-orchestrator");

function useMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "product-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

const ready = { intake_outcome: "ready", operating_mode: "autonomous" };
const request = {
  direction: "continue",
  requirements_ref: "requirements/001.md",
  goal_summary: "Identify the pickup branch before confirming a booking.",
  code_scope: "development",
  delivery_request: "requested",
};
const confirmation = { title: "Branch confirmation", kind: "development" };
const frame = {
  direction: request.direction,
  goal_summary: request.goal_summary,
  code_scope: request.code_scope,
  delivery_request: request.delivery_request,
  program_parts: [confirmation],
  progress_program_outcome: request.goal_summary,
};
const develop = {
  route: "child",
  workflow: "moira/software-development-flow",
  assignment_ref: "pickup-selector",
};
const linked = {
  binding: "linked",
  expected_id: "engineer",
  child_id: "engineer",
  actual_workflow: develop.workflow,
};
const development = {
  stage: "development",
  candidate_ref: "selector-v2",
  for_requirements: request.requirements_ref,
  for_assignment: develop.assignment_ref,
  observed_id: linked.child_id,
  engineering: "passed",
  local_closure: "settled",
  finding: "The completed developer report confirms the selected branch.",
};
const accepted = {
  verdict: "accept",
  reviewed_assignment: develop.assignment_ref,
  review_ref: "assessment-2",
  reviewed_ref: development.candidate_ref,
  reviewed_requirements: request.requirements_ref,
  basis_summary: "The confirmation names the branch selected in this booking.",
  choice: "routine",
};
const decision = {
  decision_ref: "decision-2",
  reason: accepted.basis_summary,
  next_owner: "booking owner",
};
const verified = {
  ...decision,
  state: "current",
  technical_status: "passed",
  verified_ref: development.candidate_ref,
  verified_requirements: request.requirements_ref,
};

describe("product-orchestrator", () => {
  test("a 2.0.0 final pause without a plan must recover the program before delivery", async () => {
    const earlier = JSON.parse(
      readFileSync(
        "tests/fixtures/task-identity-earlier/product-orchestrator-2.0.0.json.fixture",
        "utf8",
      ),
    ) as WorkflowGraph;
    const userId = "product-owner";
    const repository = new InMemoryRepository();
    const executor = new UniversalGraphExecutor(repository);
    useMaterializeGrant((executor as unknown as { graphEngine: GraphExecutionEngine }).graphEngine);
    await repository.saveWorkflow(earlier, userId);
    const executionId = await executor.startWorkflow(earlier, undefined, userId);
    const present = (id: string) =>
      executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
    await present(executionId);
    const { basis_summary: basis, ...review } = accepted;
    for (const answer of [
      ready,
      undefined,
      request,
      develop,
      linked,
      development,
      { ...review, basis },
    ]) {
      const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
      await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
    }
    const paused = (await repository.getExecution(executionId))!;
    const wait = {
      executionId,
      workflowVersion: "2.0.0",
      currentNodeId: "verify-outcome",
      gateWaiting: false,
    };
    expect(paused).toMatchObject(wait);
    expect(paused.globalContext.variables).not.toHaveProperty("program_parts");
    const attempt = (await repository.getCurrentExecutionAttempt(executionId, userId))!;

    await repository.saveWorkflow(workflow, userId);
    expect(await repository.getExecution(executionId)).toMatchObject(wait);
    await repository.acknowledgeGuidance(executionId, userId, workflow.metadata.version);
    const confirmed = (await repository.getExecution(executionId))!;
    expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({ kind: "continuation_changed", blocks: true }),
      ]),
    });
    await expect(
      executor.executeStep(executionId, verified, undefined, {
        userId,
        attemptId: attempt.attemptId,
      }),
    ).rejects.toThrow("ATTEMPT_STALE");
    expect(
      await recoverContinuation(repository, confirmed, "verify-outcome", {}, present),
    ).toMatchObject({
      outcome: "refused",
      refusal: {
        kind: "missing_variables",
        references: expect.arrayContaining(["part_total", "accepted_parts"]),
      },
    });

    // The assignment is known, but no independent position was closed in this run.
    const recovered = await recoverContinuation(
      repository,
      confirmed,
      "revise-product",
      {
        program_parts: [],
        accepted_parts: 0,
        selection_basis: "",
      },
      present,
    );
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    const model = "requirements/001.md#pickup";
    for (const answer of [
      { revision_reason: "Restore the single booking assignment." },
      {
        requirements_ref: request.requirements_ref,
        direction: "review",
        model_ref: model,
        progress_program_outcome: request.goal_summary,
      },
      {
        verdict: "accept",
        reviewed_ref: model,
        finding: "The restored booking preserves the choice through confirmation.",
      },
      frame,
    ]) {
      const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
      await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
    }
    const resumed = (await repository.getExecution(executionId))!;
    expect(resumed).toMatchObject({
      executionId,
      currentNodeId: "choose-work",
      globalContext: {
        variables: {
          part_title: confirmation.title,
          accepted_parts: 0,
          release_state: "held",
          "link-work": { child_id: linked.child_id },
        },
      },
    });
    expect(
      resumed.visits
        ?.filter((visit) => visit.nodeId.startsWith("notify-"))
        .map((visit) => visit.nodeId),
    ).toEqual(["notify-program"]);
  });
});
