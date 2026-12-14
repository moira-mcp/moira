/**
 * Runs already in progress when the Workflow Management Flow's authoring rules changed. The change
 * rewrote seven directives — the design and edit-plan rules on progress and `humanGate`, the two
 * producers' authoring command, the two reviews' blocking findings, and the full audit's instruction
 * to raise `session await-user` when it asks — so a run paused on one
 * of them, on the earlier wording, no longer matches the flow. Each such run must still reach its
 * next step on the same execution: `diagnose` names the changed directive as blocking, `recover`
 * puts the run back on the step under the current wording, and an ordinary step moves it on.
 *
 * The wording tests isolate one changed phrase at a time. The delivery tests start from the
 * complete 6.19.3 definition and reach their pauses by answering the original steps in order.
 */

import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  diagnoseContinuation,
  InMemoryRepository,
  MaterializeHandler,
  recoverContinuation,
  renderMaterializeFiles,
  UniversalGraphExecutor,
  UserCommunicationService,
  UserNotificationHandler,
  type AgentDirectiveNode,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const USER_ID = "wmf-compatibility-user";
const current = catalogGraph("workflow-management-flow");
const beforeDelivery = JSON.parse(
  readFileSync(
    "tests/fixtures/task-identity-earlier/workflow-management-flow-6.19.3.json.fixture",
    "utf8",
  ),
) as WorkflowGraph;

/** Per changed step: a sentence as it reads now, and as it read before the change. */
const EARLIER: Record<string, Array<[now: string, before: string]>> = {
  "design-workflow-structure": [
    [
      "Specify progress by default for a workflow of more than one stage",
      "Specify progress only when it materially helps",
    ],
  ],
  "create-edit-plan": [
    [
      ", and marks every affected step that waits for a person's decision with `humanGate` as `reference/progress.md` requires.",
      ".",
    ],
  ],
  "create-workflow-json": [
    [
      " Author each `humanGate` required for the current assignment with the CLI `update <node> --human-gate '<json>'`.",
      "",
    ],
  ],
  "apply-workflow-changes": [
    [
      " Author or remove each `humanGate` required for the current assignment with the CLI `update <node> --human-gate '<json>'` (`none` removes it).",
      "",
    ],
  ],
  "review-workflow-design": [
    ["The three blocking findings of that reference's review section", "Findings"],
  ],
  "review-workflow-quality": [
    ["The three blocking findings of that reference's review section", "Findings"],
  ],
  "audit-complete-workflow": [
    [
      "; this step is mostly your own audit and is not marked as waiting for a person, so when you ask, raise the question with",
      ". When you ask, use",
    ],
  ],
};

/** The first step's answer: what the run is for, in which mode, and where it works. */
const WORKSPACE = {
  action_type: "create",
  operating_mode: "interactive",
  workspace_path: "./moira-ws/wmf",
  execution_note: "Release list",
  progress_source_outcome: "A new workflow, interactive",
};

/**
 * What the changed steps read from the run, supplied on recovery as the run would have them by
 * then; recovery refuses a step whose references it cannot resolve.
 */
const RUN_VALUES: Record<string, unknown> = {
  workspace_path: "./moira-ws/wmf",
  workflow_artifact_path: "./moira-ws/wmf/workflow.json",
  escalation_reason: "",
  complexity_tier: "standard",
  action_type: "create",
  planned_changes: [{ title: "Collect the release items" }],
  // The reviews quote the root cause a preceding repair reported, when there was one.
  "fix-create-design": { root_cause_class: "", changed_knowledge: "" },
  "fix-edit-plan": { root_cause_class: "", changed_knowledge: "" },
  "fix-quality-issues": { root_cause_class: "", changed_knowledge: "" },
};

/** A valid answer at each step, as an agent would give it. */
const ANSWERS: Record<string, Record<string, unknown>> = {
  "design-workflow-structure": {
    planned_changes: [{ title: "Collect the release items" }],
    progress_design_outcome: "Design ready",
  },
  "create-edit-plan": {
    planned_changes: [{ title: "Add the sign-off step" }],
    progress_design_outcome: "Edit plan ready",
  },
  "create-workflow-json": {
    workflow_artifact_path: "./moira-ws/wmf/workflow.json",
    progress_build_outcome: "Built",
  },
  "apply-workflow-changes": { progress_build_outcome: "Changes applied" },
  "review-workflow-design": { design_review_outcome: "pass" },
  "review-workflow-quality": {
    quality_review_outcome: "pass",
    progress_review_outcome: "No findings",
  },
  "audit-complete-workflow": { additional_edit_scope: "none" },
};

/**
 * An executor over the in-memory repository. Materialize grants live in the token store, which a
 * workflow scenario has no database for; the bootstrap step only needs to pass.
 */
function executorFor(repository: InMemoryRepository): UniversalGraphExecutor {
  const executor = new UniversalGraphExecutor(repository);
  const engine = (
    executor as unknown as {
      graphEngine: { nodeHandlers: Map<string, MaterializeHandler | UserNotificationHandler> };
    }
  ).graphEngine;
  engine.nodeHandlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "compatibility-token" },
      () => "https://moira.example",
    ),
  );
  engine.nodeHandlers.set(
    "user-notification",
    new UserNotificationHandler(new UserCommunicationService([])),
  );
  return executor;
}

async function startAtBootstrap(before: WorkflowGraph) {
  const repository = new InMemoryRepository();
  const executor = executorFor(repository);
  await repository.saveWorkflow(before, USER_ID);
  const executionId = await executor.startWorkflow(before, undefined, USER_ID, "Release list");
  const present = (id: string) =>
    executor.executeStep(id, undefined, undefined, { userId: USER_ID, createPresentation: true });
  const step = (presentation: string, input?: Record<string, unknown>) => {
    const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)?.[1];
    if (!attemptId) throw new Error("Missing step attempt in the presentation");
    return executor.executeStep(executionId, input, undefined, { userId: USER_ID, attemptId });
  };
  const bootstrap = await step(await present(executionId), WORKSPACE);
  expect((await repository.getExecution(executionId))!.currentNodeId).toBe(
    "materialize-workspace-bootstrap",
  );
  return { repository, executionId, present, step, bootstrap };
}

function withDirective(
  graph: WorkflowGraph,
  nodeId: string,
  rewrite: (text: string) => string,
): WorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.id === nodeId
        ? { ...node, directive: rewrite((node as AgentDirectiveNode).directive) }
        : node,
    ),
  };
}

function earlier(nodeId: string): WorkflowGraph {
  return withDirective(current, nodeId, (text) =>
    EARLIER[nodeId].reduce((result, [now, before]) => {
      expect(result).toContain(now);
      return result.replace(now, before);
    }, text),
  );
}

describe("Workflow Management Flow runs started before the authoring rules changed", () => {
  test.each(Object.keys(EARLIER))(
    "a run paused on %s under the earlier wording is diagnosed, recovered and continues",
    async (nodeId) => {
      const repository = new InMemoryRepository();
      const executor = executorFor(repository);
      const present = (id: string) =>
        executor.executeStep(id, undefined, undefined, {
          userId: USER_ID,
          createPresentation: true,
        });

      // A run on the earlier flow, standing on the changed step with a presented attempt. It is
      // placed there the supported way: the first step is reworded, and the run recovered onto it.
      const before = earlier(nodeId);
      await repository.saveWorkflow(before, USER_ID);
      const executionId = await executor.startWorkflow(before, undefined, USER_ID, "Release list");
      await present(executionId);
      await repository.saveWorkflow(
        withDirective(before, "get-action-type", (text) => `${text} `),
        USER_ID,
      );
      const placed = await recoverContinuation(
        repository,
        (await repository.getExecution(executionId))!,
        nodeId,
        RUN_VALUES,
        present,
      );
      expect(placed).toEqual(expect.objectContaining({ outcome: "recovered" }));

      // The flow is updated to the current wording (the reworded first step stays as it was).
      await repository.saveWorkflow(
        withDirective(current, "get-action-type", (text) => `${text} `),
        USER_ID,
      );
      const paused = (await repository.getExecution(executionId))!;
      const diagnosis = await diagnoseContinuation(
        repository,
        paused,
        await repository.getCurrentExecutionAttempt(executionId, USER_ID),
      );
      expect(diagnosis.continuable).toBe(false);
      expect(
        diagnosis.causes.filter((cause) => cause.blocks).map((cause) => JSON.stringify(cause)),
      ).toEqual([expect.stringContaining("node.directive")]);

      const recovered = await recoverContinuation(repository, paused, nodeId, RUN_VALUES, present);
      expect(recovered.outcome).toBe("recovered");
      if (recovered.outcome !== "recovered") return;
      expect(recovered.result.presentation).toContain(EARLIER[nodeId][0][0]);

      // The next call is an ordinary step on the attempt recovery presented.
      const attemptId = recovered.result.presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
      await executor.executeStep(executionId, ANSWERS[nodeId], undefined, {
        userId: USER_ID,
        attemptId,
      });
      const moved = (await repository.getExecution(executionId))!;
      expect(moved.currentNodeId).not.toBe(nodeId);
      expect(moved.visits?.filter((visit) => visit.nodeId === nodeId).at(-1)?.exitKey).not.toBe(
        null,
      );
    },
  );

  test("a run paused on the workspace bootstrap is untouched by the new progress reference", async () => {
    // The reference is a registry value a run copies when it starts, and the bootstrap step does
    // not declare it as an input: its wording is not part of what the paused step is bound to.
    const before: WorkflowGraph = {
      ...current,
      variableRegistry: {
        ...current.variableRegistry,
        workflow_reference_progress: {
          ...current.variableRegistry!.workflow_reference_progress,
          default: "# Moira workflow progress reference (earlier wording)",
        },
      },
    };
    const { repository, executionId, step, bootstrap } = await startAtBootstrap(before);
    const paused = (await repository.getExecution(executionId))!;

    await repository.saveWorkflow(current, USER_ID);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    const diagnosis = await diagnoseContinuation(repository, paused, attempt);
    expect({ continuable: diagnosis.continuable, causes: diagnosis.causes }).toEqual({
      continuable: true,
      causes: [],
    });
    // And the attempt it was presented before the update still moves it on.
    await step(bootstrap);
    expect((await repository.getExecution(executionId))!.currentNodeId).toBe(
      "gather-workflow-requirements",
    );
  });
});

describe("Workflow Management Flow runs paused on 6.19.3", () => {
  test("the original bootstrap attempt renders the current authority guide and continues", async () => {
    const { repository, executionId, step, bootstrap } = await startAtBootstrap(beforeDelivery);
    const paused = (await repository.getExecution(executionId))!;
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    await repository.saveWorkflow(current, USER_ID);
    expect(await diagnoseContinuation(repository, paused, attempt)).toMatchObject({
      continuable: true,
      causes: [],
    });

    const graph = (await repository.getWorkflowGraph(paused.workflowId, USER_ID))!;
    const node = graph.nodes.find((candidate) => candidate.id === paused.currentNodeId);
    if (node?.type !== "materialize") throw new Error("Expected workspace bootstrap");
    const files = await renderMaterializeFiles(node, graph.variableRegistry, paused.globalContext);
    const guide = files.find((file) => file.path === "reference/authority.md")!.content;
    expect(guide).toBe(current.variableRegistry!.workflow_reference_authority.default);
    expect(guide).not.toBe(beforeDelivery.variableRegistry!.workflow_reference_authority.default);

    await step(bootstrap);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "6.19.3",
      currentNodeId: "gather-workflow-requirements",
    });
  });

  test("a changed upload decision is diagnosed, recovered and declined on the same run", async () => {
    const { repository, executionId, present, step, bootstrap } =
      await startAtBootstrap(beforeDelivery);
    const requirements = await step(bootstrap);
    const build = await step(requirements, {
      complexity_tier: "simple",
      planned_changes: [{ title: "Collect the release items" }],
      progress_requirements_outcome: "One release list",
    });
    const review = await step(build, ANSWERS["create-workflow-json"]);
    const approval = await step(review, {
      light_review_outcome: "pass",
      light_repair_pending: "",
      progress_review_outcome: "Release list checked",
    });
    await step(approval, { work_approved: "yes", progress_delivery_outcome: "Approved" });
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("ask-upload");
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    await repository.saveWorkflow(current, USER_ID);
    expect(await diagnoseContinuation(repository, paused, attempt)).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
        }),
      ]),
    });

    // Refresh the saved reference explicitly. Recovery cannot replace a caller's local file.
    const authority = current.variableRegistry!.workflow_reference_authority.default;
    const recovered = await recoverContinuation(
      repository,
      paused,
      "ask-upload",
      { workflow_reference_authority: authority },
      present,
    );
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    expect(recovered.result.presentation).toContain("sync_authorized");
    await step(recovered.result.presentation, {
      workflow_name: "Release list",
      workflow_version: "1.0.0",
      decision_summary: "The owner wants only the workspace file",
      delivery_ref: "./moira-ws/wmf/delivery.md",
      upload_confirmed: false,
      upload_method: "none",
      upload_success: "declined",
      sync_authorized: false,
      repository_result: "not_requested",
      progress_delivery_outcome: "Kept only in the workspace",
    });
    const finished = (await repository.getExecution(executionId))!;
    expect(finished).toMatchObject({ executionId, workflowVersion: "6.19.3", status: "completed" });
    expect(finished.globalContext.variables).toMatchObject({
      workflow_reference_authority: authority,
      upload_success: "declined",
      repository_result: "not_requested",
    });
    expect(finished.visits?.slice(paused.visits!.length - 1).map((visit) => visit.nodeId)).toEqual([
      "ask-upload",
      "route-local-sync",
      "notify-finished",
      "end",
    ]);
  });
});
