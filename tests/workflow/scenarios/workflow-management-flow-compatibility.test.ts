/**
 * An update can change a paused directive or file list even after guidance is refreshed.
 * Start on the complete earlier definition and continue the same run with an ordinary step.
 */
import { executionFixture } from "../../fixtures/execution.js";
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  InMemoryRepository,
  renderMaterializeFiles,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases } from "../../helpers/simulation-cases.js";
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
      new URL(
        `../../fixtures/task-identity-earlier/workflow-management-flow-${version}.json.fixture`,
        import.meta.url,
      ),
      "utf8",
    ),
  ) as WorkflowGraph;
}
const beforeDelivery = earlierDefinition("6.19.3");
const beforeFeedback = earlierDefinition("8.4.0");
const workspace = "./moira-ws/wmf";
const currentCases = loadCases("tests/workflow/cases/workflow-management-flow.yaml");

function routeFor(id: string, version?: string) {
  const suite = version
    ? loadCases(
        "tests/fixtures/task-identity-earlier/workflow-management-flow-" + version + ".yaml",
      )
    : currentCases;
  const scenario = suite.cases.find((c) => c.id === (version ? "identity-" : "resume-") + id);
  if (!scenario) throw new Error("Missing continuation: " + id);
  const inputs = scenario.steps.flatMap((s) => {
    if (!("input" in s)) return [];
    if (!s.input || Array.isArray(s.input) || typeof s.input !== "object")
      throw new Error("Expected object at " + s.at);
    return [{ at: s.at, input: s.input }];
  });
  return { inputs, wait: scenario.expect.at };
}
function answerFor(id: string, node: string) {
  const answer = routeFor(id)
    .inputs.reverse()
    .find((a) => a.at === node);
  if (!answer) throw new Error("Missing reply at " + node + " in " + id);
  return answer.input;
}

async function pauseAt(before: WorkflowGraph, boundary = "materialize-workspace-bootstrap") {
  const inputs =
    before.metadata.version === current.metadata.version
      ? routeFor("progress").inputs.slice(0, 1)
      : routeFor(boundary, before.metadata.version).inputs;
  const { repository, executor, diagnose, recover } = executionFixture();
  await repository.saveWorkflow(before, USER_ID);
  const executionId = await executor.startWorkflow(before, undefined, USER_ID, "Release list");
  const present = (id: string) =>
    executor.executeStep(id, undefined, undefined, { userId: USER_ID, createPresentation: true });
  const step = (presentation: string, input?: Record<string, unknown>) => {
    const attemptId = presentation.match(/Step attempt ID:\s*([a-f0-9-]+)/i)?.[1];
    if (!attemptId) throw new Error("Missing step attempt in the presentation");
    return executor.executeStep(executionId, input, undefined, { userId: USER_ID, attemptId });
  };
  let pause = await present(executionId);
  for (const { at, input } of inputs) {
    expect((await repository.getExecution(executionId))!.currentNodeId).toBe(at);
    pause = await step(pause, input);
  }
  return { repository, executionId, diagnose, recover, step, bootstrap: pause };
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
describe("Workflow Management Flow runs paused on 8.4.0", () => {
  const request = "Collect release items for approval. Keep delivery on hold.";
  const refusal = answerFor("scope", "user-final-review");
  test("the original bootstrap continues after refreshing the guides and templates", async () => {
    const { repository, executionId, diagnose, step, bootstrap } = await pauseAt(beforeFeedback);
    await repository.saveWorkflow(current, USER_ID);
    await expect(step(bootstrap)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
    const { files, confirmed } = await refreshGuidance(repository, executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnose(confirmed, attempt)).toMatchObject({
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
      source: "scope",
      next: "resolve-final-feedback",
      reference: refusal.final_feedback,
      preserved: { complexity_tier: "simple" },
    },
    {
      nodeId: "revise-create-requirements",
      changed: "node.directive",
      source: "titles",
      next: "create-workflow-json",
      reference: `${workspace}/workflow-requirements.md`,
      preserved: { "user-final-review": refusal, complexity_tier: "simple" },
    },
    {
      nodeId: "fix-quality-issues",
      changed: "node.inputSchema",
      source: "challenge",
      next: "review-workflow-quality",
      reference: `${workspace}/workflow-quality-review.md`,
      preserved: { complexity_tier: "standard", progress_build_outcome: "Built" },
    },
  ])("recovers $nodeId and continues to $next on the same run", async (scenario) => {
    const { nodeId, changed, source, next, reference, preserved } = scenario;
    const answer = answerFor(source, nodeId);
    const {
      repository,
      executionId,
      diagnose,
      recover,
      step,
      bootstrap: pause,
    } = await pauseAt(beforeFeedback, nodeId);
    expect((await repository.getExecution(executionId))!.currentNodeId).toBe(nodeId);
    await repository.saveWorkflow(current, USER_ID);
    const { confirmed } = await refreshGuidance(repository, executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnose(confirmed, attempt)).toMatchObject({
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
    const recovered = await recover(confirmed, nodeId, {});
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
          workflow_artifact_path: workspace + "/workflow.json",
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
      const source = revisit ? "revisited" : predecided ? "settled" : "open";
      const {
        repository,
        executionId,
        diagnose,
        recover,
        step,
        bootstrap: question,
      } = await pauseAt(earlierDefinition("7.3.1"), source);
      const nodeId = "ask-full-antipattern-audit";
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
      expect(await diagnose(confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({
            kind: "continuation_changed",
            blocks: true,
            changed: expect.arrayContaining(["node.directive"]),
          }),
        ]),
      });
      const answer = answerFor(source, nodeId);
      await expect(step(question, answer)).rejects.toThrow("ATTEMPT_STALE");
      const recovered = await recover(confirmed, nodeId, {});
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
    const nodeId = "gather-edit-requirements";
    const {
      repository,
      executionId,
      diagnose,
      recover,
      step,
      bootstrap: requirements,
    } = await pauseAt(earlierDefinition("7.3.1"), nodeId);
    const earlierAnswer = {
      recorded_tier: "standard",
      complexity_tier: "standard",
      progress_requirements_outcome: "Add release sign-off",
    };
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe(nodeId);
    const intake = paused.globalContext.variables["get-action-type"];
    if (!intake || typeof intake !== "object") throw new Error("Missing original edit intake");
    await repository.saveWorkflow(current, USER_ID);
    await expect(step(requirements, earlierAnswer)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
    const { confirmed } = await refreshGuidance(repository, executionId);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    expect(await diagnose(confirmed, attempt)).toMatchObject({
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
    expect(await recover(confirmed, nodeId, {})).toMatchObject({
      outcome: "refused",
      refusal: { kind: "missing_variables", references: ["get-action-type.request_basis"] },
    });
    // Recovery replaces a whole node-local value. Keep the saved identity and source permissions.
    const request = "Add sign-off to the release list. Skip the optional full audit.";
    const recovered = await recover(confirmed, nodeId, {
      "get-action-type": { ...intake, request_basis: request },
    });
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    expect(recovered.result.presentation).toContain(request);
    const decision = await step(recovered.result.presentation, answerFor("request", nodeId));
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
    await step(decision, answerFor("request", "ask-full-antipattern-audit"));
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
      const { repository, executionId, diagnose, recover, step, bootstrap } = await pauseAt(
        beforeDelivery,
        nodeId,
      );
      let presentation = bootstrap;
      const { inputs: route, wait } = routeFor(action);
      const index = route.findIndex((r) => r.at === nodeId);
      if (index < 0) throw new Error("Missing upgrade reply at " + nodeId);
      const paused = (await repository.getExecution(executionId))!;
      expect(paused.currentNodeId).toBe(nodeId);
      await repository.saveWorkflow(current, USER_ID);
      const { files, confirmed } = await refreshGuidance(repository, executionId);
      const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
      expect(await diagnose(confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({
            kind: "continuation_changed",
            blocks: true,
            changed: expect.arrayContaining(["node.directive"]),
          }),
        ]),
      });
      const recovered = await recover(confirmed, nodeId, {});
      if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
      presentation = recovered.result.presentation;
      expect(presentation).not.toContain(`Step attempt ID: ${attempt!.attemptId}`);
      expect((await repository.getExecution(executionId))!.currentNodeId).toBe(nodeId);
      expect(presentation).toContain(`${workspace}/reference/`);
      expect(presentation).toContain(`${topic}.md`);
      expect(files).toContainEqual({
        path: `reference/${topic}.md`,
        content: current.variableRegistry![`workflow_reference_${topic}`].default,
      });
      await step(presentation, route[index].input);
      const moved = (await repository.getExecution(executionId))!;
      expect(moved).toMatchObject({
        executionId,
        currentNodeId: route[index + 1]?.at ?? wait,
      });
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
    const { repository, executionId, diagnose, step, bootstrap } = await pauseAt(before);
    const paused = (await repository.getExecution(executionId))!;
    await repository.saveWorkflow(current, USER_ID);
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    const diagnosis = await diagnose(paused, attempt);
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
    const { repository, executionId, diagnose, recover, step, bootstrap } =
      await pauseAt(beforeDelivery);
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
    expect(await diagnose(confirmed, attempt)).toMatchObject({
      continuable: false,
      causes: [{ kind: "continuation_changed", blocks: true, changed: ["node.files"] }],
    });
    await expect(step(bootstrap)).rejects.toThrow("ATTEMPT_STALE");
    const recovered = await recover(confirmed, "materialize-workspace-bootstrap", {});
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    await step(recovered.result.presentation);
    expect(await repository.getExecution(executionId)).toMatchObject({
      executionId,
      workflowVersion: "6.19.3",
      currentNodeId: "gather-workflow-requirements",
    });
  });
  test("a changed upload decision is diagnosed, recovered and declined on the same run", async () => {
    const {
      repository,
      executionId,
      diagnose,
      recover,
      step,
      bootstrap: upload,
    } = await pauseAt(beforeDelivery, "ask-upload");
    const paused = (await repository.getExecution(executionId))!;
    expect(paused.currentNodeId).toBe("ask-upload");
    const attempt = await repository.getCurrentExecutionAttempt(executionId, USER_ID);
    await repository.saveWorkflow(current, USER_ID);
    expect(await diagnose(paused, attempt)).toMatchObject({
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
    const recovered = await recover(confirmed, "ask-upload", {});
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    for (const topic of ["authority", "delivery"]) {
      const path = `reference/${topic}.md`;
      expect(recovered.result.presentation).toContain(`${workspace}/${path}`);
      expect(files).toContainEqual({
        path,
        content: current.variableRegistry![`workflow_reference_${topic}`].default,
      });
    }
    await step(recovered.result.presentation, answerFor("decline", "ask-upload"));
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
