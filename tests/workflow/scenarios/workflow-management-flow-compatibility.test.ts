/**
 * An update can change a paused directive or file list even after guidance is refreshed.
 * Start on the complete earlier definition and continue the same run with an ordinary step.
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
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const USER_ID = "wmf-compatibility-user";
const current = catalogGraph("workflow-management-flow");
const internalNodes = new Set(
  current.nodes
    .filter((node) => node.type === "condition" || node.type === "expression")
    .map((node) => node.id),
);

function earlierDefinition(version: string): WorkflowGraph {
  return JSON.parse(
    readFileSync(
      `tests/fixtures/task-identity-earlier/workflow-management-flow-${version}.json.fixture`,
      "utf8",
    ),
  ) as WorkflowGraph;
}
const beforeDelivery = earlierDefinition("6.19.3");
const beforeFeedback = earlierDefinition("8.4.0");

/** The first step's answer: what the run is for, in which mode, and where it works. */
const WORKSPACE = {
  action_type: "create",
  operating_mode: "interactive",
  workspace_path: "./moira-ws/wmf",
  execution_note: "Release list",
  progress_source_outcome: "A new workflow, interactive",
};

const ANSWERS: Record<string, Record<string, unknown>> = {
  "gather-workflow-requirements": {
    complexity_tier: "standard",
    progress_requirements_outcome: "Collect release items for approval",
  },
  "prepare-edit-workflow": {
    workflow_artifact_path: "./moira-ws/wmf/workflow.json",
    local_workflow_path: "",
    progress_source_outcome: "Selected the current server workflow",
  },
  "gather-edit-requirements": {
    recorded_tier: "complex",
    complexity_tier: "complex",
    progress_requirements_outcome: "Retain the subworkflow and add a sign-off",
  },
  "approve-structure": { structure_approved: "yes" },
  "present-edit-plan": { plan_approval: "yes" },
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

async function startAtBootstrap(
  before: WorkflowGraph,
  action: "create" | "edit" = "create",
  requestBasis?: string,
) {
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
  const bootstrap = await step(await present(executionId), {
    ...WORKSPACE,
    ...(requestBasis && { request_basis: requestBasis }),
    ...(action === "edit"
      ? {
          action_type: "edit",
          workflow_identity: "release-list",
          offline_mode: false,
          progress_source_outcome: "Resolve the release list to edit",
        }
      : {}),
  });
  expect((await repository.getExecution(executionId))!.currentNodeId).toBe(
    "materialize-workspace-bootstrap",
  );
  return { repository, executionId, present, step, bootstrap };
}

async function refreshGuidance(repository: InMemoryRepository, executionId: string) {
  const paused = (await repository.getExecution(executionId))!;
  const graph = (await repository.getWorkflowGraph(paused.workflowId, USER_ID))!;
  const node = graph.nodes.find((candidate) => candidate.id === "materialize-workspace-bootstrap");
  if (node?.type !== "materialize") throw new Error("Expected workspace bootstrap");
  const files = await renderMaterializeFiles(node, graph.variableRegistry, paused.globalContext);
  await repository.acknowledgeGuidance(executionId, USER_ID, graph.metadata.version);
  return { files, confirmed: (await repository.getExecution(executionId))! };
}

const createPath = [
  "gather-workflow-requirements",
  "design-workflow-structure",
  "review-workflow-design",
  "approve-structure",
  "create-workflow-json",
  "review-workflow-quality",
  "user-final-review",
];
const editPath = [
  "prepare-edit-workflow",
  "gather-edit-requirements",
  "audit-complete-workflow",
  "create-edit-plan",
  "review-workflow-design",
  "present-edit-plan",
  "apply-workflow-changes",
  "review-workflow-quality",
];

async function startEarlierEditAtRequirements() {
  const run = await startAtBootstrap(earlierDefinition("7.3.1"), "edit");
  const prepare = await run.step(run.bootstrap);
  const requirements = await run.step(prepare, {
    ...ANSWERS["prepare-edit-workflow"],
    escalation_reason: "",
  });
  return { ...run, requirements };
}

const earlierAnswer = {
  recorded_tier: "standard",
  complexity_tier: "standard",
  progress_requirements_outcome: "Add release sign-off",
};
const declineAudit = {
  full_antipattern_audit: "no",
  decision_summary: "The owner declined the optional audit for this release list.",
};

describe("Workflow Management Flow runs paused on 8.4.0", () => {
  const request = "Collect release items for approval. Keep delivery on hold.";
  const refusal = {
    work_approved: "no",
    final_feedback: "Collect titles only. Keep the result private.",
    lowering_request: "Use the simple level for titles only.",
    complexity_tier: "simple",
    escalation_reason: "",
    progress_delivery_outcome: "Scope changed, delivery on hold",
  };

  test("the original bootstrap continues after refreshing the guides and templates", async () => {
    const { repository, executionId, step, bootstrap } = await startAtBootstrap(
      beforeFeedback,
      "create",
      request,
    );
    await repository.saveWorkflow(current, USER_ID);
    await expect(step(bootstrap)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
    const { files, confirmed } = await refreshGuidance(repository, executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
      continuable: true,
      causes: [],
    });
    expect(files).toContainEqual({
      path: "reference/templates/approval-gate.json",
      content: current.variableRegistry!.workflow_template_approval_gate.default,
    });
    await step(bootstrap);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "8.4.0",
      currentNodeId: "gather-workflow-requirements",
    });
  });

  test.each([
    {
      nodeId: "user-final-review",
      changed: "node.connections",
      prior: [ANSWERS["review-workflow-quality"]],
      answer: refusal,
      next: "resolve-final-feedback",
      reference: refusal.final_feedback,
      preserved: { complexity_tier: "simple" },
    },
    {
      nodeId: "revise-create-requirements",
      changed: "node.directive",
      // A refusal recorded on 8.4.0 already took the old route. Do not ask for it twice.
      prior: [ANSWERS["review-workflow-quality"], refusal],
      answer: {
        planned_changes: [{ title: "Collect titles" }],
        progress_requirements_outcome: "Titles only, private",
        progress_design_outcome: "No separate design",
        progress_build_outcome: "New build pending",
        progress_review_outcome: "Light review pending",
        progress_delivery_outcome: "On hold",
      },
      next: "create-workflow-json",
      reference: `${WORKSPACE.workspace_path}/workflow-requirements.md`,
      preserved: { "user-final-review": refusal, complexity_tier: "simple" },
    },
    {
      nodeId: "fix-quality-issues",
      changed: "node.inputSchema",
      prior: [{ quality_review_outcome: "repair", progress_review_outcome: "Check the refusal" }],
      answer: {
        repair_outcome: "not_reproduced",
        root_cause_class: "Review used a previous edition",
        changed_knowledge: "The current approval step blocks delivery on refusal.",
        progress_review_outcome: "Counterevidence awaits independent review",
        progress_delivery_outcome: "On hold",
      },
      next: "review-workflow-quality",
      reference: `${WORKSPACE.workspace_path}/workflow-quality-review.md`,
      preserved: { complexity_tier: "standard", progress_build_outcome: "Built" },
    },
  ])("recovers $nodeId and continues to $next on the same run", async (scenario) => {
    const { nodeId, changed, prior, answer, next, reference, preserved } = scenario;
    const { repository, executionId, step, bootstrap, present } = await startAtBootstrap(
      beforeFeedback,
      "create",
      request,
    );
    let pause = await step(bootstrap);
    for (const previous of createPath.slice(0, createPath.indexOf("review-workflow-quality"))) {
      pause = await step(pause, ANSWERS[previous]);
    }
    for (const input of prior) pause = await step(pause, input);
    expect((await repository.getExecution(executionId))!.currentNodeId).toBe(nodeId);

    await repository.saveWorkflow(current, USER_ID);
    const { confirmed } = await refreshGuidance(repository, executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining([changed]),
        }),
      ]),
    });
    await expect(step(pause, answer)).rejects.toThrow("ATTEMPT_STALE");
    const recovered = await recoverContinuation(repository, confirmed, nodeId, {}, present);
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    const handoff = await step(recovered.result.presentation, answer);
    expect(handoff).toContain(reference);
    const moved = (await repository.getExecution(executionId))!;
    expect(moved).toMatchObject({
      executionId,
      workflowVersion: "8.4.0",
      currentNodeId: next,
      globalContext: {
        variables: {
          ...preserved,
          workflow_artifact_path: ANSWERS["create-workflow-json"].workflow_artifact_path,
          "get-action-type": { request_basis: request },
          [nodeId]: answer,
        },
      },
    });
  });
});

describe("Workflow Management Flow runs started before the authoring rules changed", () => {
  test.each([
    { choice: "settled at intake", predecided: true, revisit: false, waiting: false },
    { choice: "still open", predecided: false, revisit: false, waiting: true },
    { choice: "revised after planning", predecided: false, revisit: true, waiting: false },
  ])(
    "updating at the 7.3.1 audit question keeps the same wait and visit ($choice)",
    async ({ predecided, revisit, waiting }) => {
      const { repository, executionId, present, step, requirements } =
        await startEarlierEditAtRequirements();
      const nodeId = "ask-full-antipattern-audit";
      let question = await step(requirements, { ...earlierAnswer, audit_predecided: predecided });
      if (revisit) {
        const plan = await step(question, declineAudit);
        const review = await step(plan, ANSWERS["create-edit-plan"]);
        const reassess = await step(review, { design_review_outcome: "replan" });
        question = await step(reassess, {
          revision_base: "audit",
          additional_edit_scope: "none",
          planned_changes: [{ title: "Add the sign-off step" }],
          progress_requirements_outcome: "The owner now wants a full audit before planning",
          progress_design_outcome: "Replan after the audit",
          progress_build_outcome: "Pending",
          progress_review_outcome: "Pending",
          progress_delivery_outcome: "Pending",
        });
      }
      const paused = (await repository.getExecution(executionId))!;
      const open = {
        executionId,
        workflowVersion: "7.3.1",
        currentNodeId: nodeId,
        waitingForInputNodeId: nodeId,
        gateWaiting: waiting,
      };
      expect(paused).toMatchObject(open);
      expect(paused.globalContext.variables).toMatchObject({
        "gather-edit-requirements": { audit_predecided: predecided },
      });
      expect(paused.globalContext.variables).not.toHaveProperty("audit_predecided");
      expect(paused.visits?.filter((v) => v.nodeId === "notify-audit-question")).toHaveLength(
        predecided ? 0 : 1,
      );

      // Saving the definition re-evaluates the gate before the agent can refresh or recover.
      // A false-to-true change here would schedule a reminder in the database repository.
      await repository.saveWorkflow(current, USER_ID);
      expect(await repository.getExecution(executionId)).toMatchObject(open);
      const { confirmed } = await refreshGuidance(repository, executionId);
      const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
      expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({
            kind: "continuation_changed",
            blocks: true,
            changed: expect.arrayContaining(["node.directive"]),
          }),
        ]),
      });
      const answer = revisit
        ? { full_antipattern_audit: "yes", decision_summary: "The owner requested a full audit." }
        : declineAudit;
      await expect(step(question, answer)).rejects.toThrow("ATTEMPT_STALE");
      const recovered = await recoverContinuation(repository, confirmed, nodeId, {}, present);
      if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
      expect(await repository.getExecution(executionId)).toMatchObject(open);
      await step(recovered.result.presentation, answer);
      const moved = (await repository.getExecution(executionId))!;
      const next = revisit ? "audit-complete-workflow" : "create-edit-plan";
      expect(moved).toMatchObject({ executionId, currentNodeId: next });
      // The reminder for a genuine wait is keyed by the sequence of its open visit.
      expect(
        moved.visits?.slice(paused.visits!.length - 1).filter((v) => !internalNodes.has(v.nodeId)),
      ).toMatchObject([
        { nodeId, seq: paused.visits!.at(-1)!.seq, exitKey: revisit ? "audit" : "success" },
        { nodeId: next },
      ]);
    },
  );

  test("a 7.3.1 edit needs its original request to recover and honors a settled audit choice", async () => {
    const { repository, executionId, present, step, requirements } =
      await startEarlierEditAtRequirements();
    const nodeId = "gather-edit-requirements";
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe(nodeId);
    const intake = paused.globalContext.variables["get-action-type"];
    if (!intake || typeof intake !== "object") throw new Error("Missing original edit intake");

    await repository.saveWorkflow(current, USER_ID);
    await expect(step(requirements, earlierAnswer)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
    const { confirmed } = await refreshGuidance(repository, executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({
          kind: "continuation_changed",
          blocks: true,
          changed: expect.arrayContaining(["node.inputSchema"]),
        }),
      ]),
    });
    await expect(step(requirements, earlierAnswer)).rejects.toThrow("ATTEMPT_STALE");
    expect(await recoverContinuation(repository, confirmed, nodeId, {}, present)).toMatchObject({
      outcome: "refused",
      refusal: { kind: "missing_variables", references: ["get-action-type.request_basis"] },
    });

    // Recovery replaces a whole node-local value. Keep the saved identity and source permissions.
    const request = "Add sign-off to the release list. Skip the optional full audit.";
    const recovered = await recoverContinuation(
      repository,
      confirmed,
      nodeId,
      { "get-action-type": { ...intake, request_basis: request } },
      present,
    );
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    expect(recovered.result.presentation).toContain(request);
    const decision = await step(recovered.result.presentation, {
      ...earlierAnswer,
      audit_predecided: true,
    });
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "7.3.1",
      currentNodeId: "ask-full-antipattern-audit",
      gateWaiting: false,
      globalContext: {
        variables: {
          "get-action-type": { workflow_identity: "release-list", offline_mode: false },
          audit_predecided: true,
        },
      },
    });
    await step(decision, declineAudit);
    const moved = (await repository.getExecution(executionId))!;
    expect(
      moved.visits
        ?.slice(paused.visits!.length - 1)
        .map((visit) => visit.nodeId)
        .filter((id) => !internalNodes.has(id)),
    ).toEqual([nodeId, "ask-full-antipattern-audit", "create-edit-plan"]);
  });

  test.each([
    ["create", "design-workflow-structure", "waiting"],
    ["create", "create-workflow-json", "engine"],
    ["create", "review-workflow-design", "review"],
    ["create", "review-workflow-quality", "review"],
    ["edit", "audit-complete-workflow", "evidence"],
    ["edit", "create-edit-plan", "handoffs"],
    ["edit", "apply-workflow-changes", "validation"],
  ] as const)(
    "the 6.19.3 %s run paused at %s receives the current %s guide on direct recovery",
    async (action, nodeId, topic) => {
      const { repository, executionId, present, step, bootstrap } = await startAtBootstrap(
        beforeDelivery,
        action,
      );
      const path = action === "create" ? createPath : editPath;
      const index = path.indexOf(nodeId);
      let presentation = await step(bootstrap);
      for (const previous of path.slice(0, index)) {
        presentation = await step(presentation, ANSWERS[previous]);
      }
      const paused = (await repository.getExecution(executionId))!;
      expect(paused.currentNodeId).toBe(nodeId);
      await repository.saveWorkflow(current, USER_ID);
      const { files, confirmed } = await refreshGuidance(repository, executionId);
      const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
      expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({
            kind: "continuation_changed",
            blocks: true,
            changed: expect.arrayContaining(["node.directive"]),
          }),
        ]),
      });

      const recovered = await recoverContinuation(repository, confirmed, nodeId, {}, present);
      if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
      presentation = recovered.result.presentation;
      expect(presentation).not.toContain(`Step attempt ID: ${attempt!.attemptId}`);
      expect((await repository.getExecution(executionId))!.currentNodeId).toBe(nodeId);
      expect(presentation).toContain(`${WORKSPACE.workspace_path}/reference/`);
      expect(presentation).toContain(`${topic}.md`);
      expect(files).toContainEqual({
        path: `reference/${topic}.md`,
        content: current.variableRegistry![`workflow_reference_${topic}`].default,
      });
      await step(presentation, ANSWERS[nodeId]);
      const moved = (await repository.getExecution(executionId))!;
      expect(moved).toMatchObject({ executionId, currentNodeId: path[index + 1] });
      expect(moved.visits?.filter((visit) => visit.nodeId === nodeId).at(-1)).toMatchObject({
        exitKey: nodeId.startsWith("review-") ? "pass" : "success",
      });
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
    const { repository, executionId, step, bootstrap } = await startAtBootstrap(
      before,
      "create",
      "Collect release items for approval",
    );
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
  test("the changed file list blocks the original bootstrap even after a guidance refresh", async () => {
    const { repository, executionId, step, bootstrap, present } =
      await startAtBootstrap(beforeDelivery);
    await repository.saveWorkflow(current, USER_ID);
    await expect(step(bootstrap)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
    const { files, confirmed } = await refreshGuidance(repository, executionId);
    const guide = files.find((file) => file.path === "reference/authority.md")!.content;
    expect(guide).toBe(current.variableRegistry!.workflow_reference_authority.default);
    expect(guide).not.toBe(beforeDelivery.variableRegistry!.workflow_reference_authority.default);
    expect(files).toContainEqual({
      path: "reference/reporting.md",
      content: current.variableRegistry!.workflow_reference_reporting.default,
    });
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed: ["node.files"] }],
    });
    await expect(step(bootstrap)).rejects.toThrow("ATTEMPT_STALE");
    const recovered = await recoverContinuation(
      repository,
      confirmed,
      "materialize-workspace-bootstrap",
      {},
      present,
    );
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    await step(recovered.result.presentation);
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
    const upload = await step(approval, {
      work_approved: "yes",
      progress_delivery_outcome: "Approved",
    });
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

    const { files, confirmed } = await refreshGuidance(repository, executionId);
    const earlierDecline = {
      workflow_name: "Release list",
      workflow_version: "1.0.0",
      decision_summary: "The owner wants only the workspace file",
      upload_confirmed: false,
      progress_delivery_outcome: "Kept only in the workspace",
    };
    await expect(step(upload, earlierDecline)).rejects.toThrow("ATTEMPT_STALE");
    const recovered = await recoverContinuation(repository, confirmed, "ask-upload", {}, present);
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    for (const topic of ["authority", "delivery"]) {
      const path = `reference/${topic}.md`;
      expect(recovered.result.presentation).toContain(`${WORKSPACE.workspace_path}/${path}`);
      expect(files).toContainEqual({
        path,
        content: current.variableRegistry![`workflow_reference_${topic}`].default,
      });
    }
    await step(recovered.result.presentation, {
      ...earlierDecline,
      delivery_ref: "./moira-ws/wmf/delivery.md",
      upload_method: "none",
      upload_success: "declined",
      sync_authorized: false,
      repository_result: "not_requested",
    });
    const finished = (await repository.getExecution(executionId))!;
    expect(finished).toMatchObject({ executionId, workflowVersion: "6.19.3", status: "completed" });
    expect(finished.globalContext.variables).toMatchObject({
      workflow_reference_authority:
        beforeDelivery.variableRegistry!.workflow_reference_authority.default,
      upload_success: "declined",
      repository_result: "not_requested",
    });
    expect(
      finished.visits
        ?.slice(paused.visits!.length - 1)
        .map((visit) => visit.nodeId)
        .filter((id) => !internalNodes.has(id)),
    ).toEqual(["ask-upload", "notify-finished", "end"]);
  });
});
