/**
 * Contract and behavioral scenarios for moira/test-suite-audit.
 *
 * The flow builds complete feature-first evidence before recommendations, requires exact authority
 * before mutation, verifies each logical mutation class, and keeps every delivery outcome distinct.
 */

import {
  GraphExecutionEngine,
  GraphTemplateProcessor,
  GraphValidator,
  MaterializeHandler,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";

const reportUrl = "https://audit.static.moira-mcp.com/";
const scopeBasis = "Audit billing tests in src and tests. Preserve unrelated local edits.";

function node(workflow: WorkflowGraph, id: string): any {
  const found = workflow.nodes.find((candidate) => candidate.id === id);
  expect(found).toBeDefined();
  return found;
}

function useMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "test-suite-audit-token" },
      () => "https://moira.example",
    ),
  );
}

function cleanInputs({
  batches,
  delivery = "local",
}: {
  batches: number;
  delivery?: "local" | "publish";
}): Record<string, MockInput> {
  return {
    "resolve-scope": { scope_basis: scopeBasis },
    "materialize-workspace": {},
    "discover-corpus": { batch_total: batches, batch_cursor: 0 },
    "review-taxonomy": { issues_count: 0 },
    "confirm-scope-taxonomy": { decision: "accept" },
    "map-batch": {},
    "review-mapping": { issues_count: 0 },
    "analyze-suite": {},
    "review-analysis": { issues_count: 0 },
    "present-recommendations": { decision: "analysis_only" },
    "write-final-report": {},
    "review-final-report": { issues_count: 0 },
    "delivery-decision": { delivery },
  };
}

function run(workflow: WorkflowGraph, value: TestScenario) {
  return runScenario(workflow, value, { engineSetup: useMaterializeGrant });
}

describe("test-suite-audit", () => {
  const workflow = catalogGraph("test-suite-audit");
  const earlier = { fixture: "test-suite-audit-4.2.1", engineSetup: useMaterializeGrant };
  const earlierInventory = [{}, undefined];
  const earlierRecommendations = [
    ...earlierInventory,
    { batch_total: 0, batch_cursor: 0 },
    { issues_count: 0 },
    { decision: "accept" },
    {},
    { issues_count: 0 },
  ];

  test("a 4.2.1 inventory pause can resume without a scope_basis from the old first step", async () => {
    const { question, resumed } = await resumeEarlierQuestion(workflow, {
      ...earlier,
      nodeId: "discover-corpus",
      answers: earlierInventory,
      response: { batch_total: 1, batch_cursor: 0 },
    });
    expect(question).toContain("authorized original");
    expect(question).not.toContain(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER);
    expect(resumed.currentNodeId).toBe("review-taxonomy");
  });

  test.each([
    {
      nodeId: "repair-changes",
      beforeReview: [],
      instruction: "confirmed absence of audit changes",
      repair_reach: "scope_changing",
    },
    {
      nodeId: "repair-final-report",
      beforeReview: [{ issues_count: 0 }, { verification_state: "pass" }, {}],
      instruction: "return analysis for independent reassessment",
      repair_reach: "analysis",
    },
  ])(
    "a 4.2.1 pause at $nodeId takes a clean return through review before switching to analysis only",
    async ({ nodeId, beforeReview, instruction, repair_reach }) => {
      const { question, resumed, step, read } = await resumeEarlierQuestion(workflow, {
        ...earlier,
        nodeId,
        answers: [
          ...earlierRecommendations,
          { decision: "apply" },
          { baseline_state: "ready", change_class_total: 1, change_class_cursor: 0 },
          {},
          { check_state: "pass" },
          ...beforeReview,
          { issues_count: 1 },
        ],
        response: { repair_reach },
      });
      expect(question).toContain("separate decision");
      expect(question).toContain(instruction);
      expect(resumed.currentNodeId).toBe("review-analysis");
      const choice = await step({ issues_count: 0 });
      expect(choice).toContain("separate decision");
      await step({ decision: "analysis_only" });
      const report = await read();
      expect(report.currentNodeId).toBe("write-final-report");
      expect(report.globalContext.variables).toMatchObject({
        outcome: "analysis_only",
        change_class_cursor: 0,
        change_class_total: 0,
      });
      const baselines = report.visits?.filter((visit) => visit.nodeId === "establish-baseline");
      expect(baselines).toHaveLength(1);
    },
  );

  test("a 4.2.1 notification pause honors a later withdrawal without repeating upload", async () => {
    const { question, resumed } = await resumeEarlierQuestion(workflow, {
      ...earlier,
      nodeId: "notify-user",
      answers: [
        ...earlierRecommendations,
        { decision: "analysis_only" },
        {},
        { issues_count: 0 },
        { delivery: "publish_notify" },
        { upload_state: "uploaded", report_url: reportUrl },
      ],
      response: { notification_state: "declined", disclose_url: false },
    });
    expect(question).toContain("original receipt");
    expect(question).not.toContain(reportUrl);
    expect(resumed.status).toBe("completed");
    expect(resumed.visits?.filter((visit) => visit.nodeId === "upload-report")).toHaveLength(1);
    expect(resumed.globalContext.variables.report_url).toBe(reportUrl);
    expect(resumed.globalContext.variables["end-withheld"]).toEqual({
      outcome: "analysis_only",
      report_path: "final-report.md",
      notification_state: "declined",
    });
  });

  test("validates the executable audit graph", async () => {
    const validation = await new GraphValidator().validateUnified(workflow);
    expect(validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  test("materializes one registry standard into an execution-bound workspace", async () => {
    expect(workflow.variableRegistry!.workspace_path).toMatchObject({
      const: "./moira-ws/test-suite-audit-{{executionId}}",
      default: "./moira-ws/test-suite-audit-{{executionId}}",
    });
    expect(workflow.variableRegistry!.report_path).toMatchObject({
      const: "final-report.md",
      default: "final-report.md",
    });
    expect(String(workflow.variableRegistry!.audit_standard.default)).toContain(
      "## Mutation, verification and recovery",
    );
    expect(node(workflow, "materialize-workspace")).toMatchObject({
      basePath: "./moira-ws/test-suite-audit-{{executionId}}",
      files: expect.arrayContaining([{ path: "audit-standard.md", from: "audit_standard" }]),
    });
    expect(node(workflow, "discover-corpus").directive).toContain("never rewrite it");
    const executionId = "00000000-0000-4000-8000-000000000123";
    const rendered = await new GraphTemplateProcessor().processDirectiveAsync(
      node(workflow, "discover-corpus").directive,
      {
        variables: Object.fromEntries(
          Object.entries(workflow.variableRegistry!).map(([key, definition]) => [
            key,
            definition.default,
          ]),
        ),
        nodeStates: {},
        executionId,
        workflowId: workflow.id ?? "test-suite-audit",
        userId: "workflow-test-user",
        _templateFragmentVars: GraphTemplateProcessor.computeFragmentVars(
          workflow.variableRegistry,
        ),
      },
    );
    expect(rendered).toContain(`./moira-ws/test-suite-audit-${executionId}/audit-standard.md`);
    expect(rendered).not.toContain("{{executionId}}");
  });

  test("rejects correction without feedback before its owner", async () => {
    const result = await run(workflow, {
      name: "missing correction feedback",
      mockInputs: {
        ...cleanInputs({ batches: 0 }),
        "confirm-scope-taxonomy": { decision: "correct", correction_target: "scope" },
      },
      expect: { status: "completed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'confirm-scope-taxonomy'");
    expect(result.visitedNodes).not.toContain("apply-user-correction");
  });

  test.each([
    ["failed", "not_requested"],
    ["declined", "declined"],
  ])("rejects an invented URL when upload is %s", async (upload_state, notification_state) => {
    const result = await run(workflow, {
      name: "invented upload URL",
      mockInputs: {
        ...cleanInputs({ batches: 0, delivery: "publish" }),
        "upload-report": {
          upload_state,
          report_url: "https://invented.example/report",
          notification_state,
        },
      },
      expect: { status: "completed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'upload-report'");
  });

  test("scope and taxonomy corrections take observably different routes", async () => {
    const scope = await run(workflow, {
      name: "scope correction regenerates",
      mockInputs: {
        ...cleanInputs({ batches: 0 }),
        "discover-corpus": [
          { batch_total: 2, batch_cursor: 0 },
          { batch_total: 0, batch_cursor: 0 },
        ],
        "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
        "confirm-scope-taxonomy": [
          { decision: "correct", correction_target: "scope", feedback: "Exclude generated tests." },
          { decision: "accept" },
        ],
        "apply-user-correction": { batch_cursor: 0, batch_total: 0 },
      },
      expect: { status: "completed" },
    });
    expect(scope.passed).toBe(true);
    expect(scope.inputSubmissionCounts["discover-corpus"]).toBe(2);

    const taxonomy = await run(workflow, {
      name: "taxonomy correction re-reviews",
      mockInputs: {
        ...cleanInputs({ batches: 1 }),
        "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
        "confirm-scope-taxonomy": [
          {
            decision: "correct",
            correction_target: "taxonomy",
            feedback: "Split billing behavior.",
          },
          { decision: "accept" },
        ],
        "apply-user-correction": { batch_cursor: 0, batch_total: 2 },
      },
      expect: { status: "completed" },
    });
    expect(taxonomy.passed).toBe(true);
    expect(taxonomy.inputSubmissionCounts["discover-corpus"]).toBe(1);
    expect(taxonomy.inputSubmissionCounts["review-taxonomy"]).toBe(2);
    expect(taxonomy.inputSubmissionCounts["review-mapping"]).toBe(2);
  });

  const suite = loadCases("tests/workflow/cases/test-suite-audit.yaml");

  async function requests(id: string, nodeId: string) {
    const example = suite.cases.find((item) => item.id === id);
    if (!example) throw new Error(`Missing audit case: ${id}`);
    const result = await runCase(workflow, example, true);
    if (!result.passed) throw new Error(`${id}: ${result.error}`);
    return result.frames!.filter((frame) => frame.nodeId === nodeId && frame.status === "waiting");
  }

  test("scope revision clears the inventory before a new inventory is requested", async () => {
    const inventory = await requests(
      "a-revised-boundary-retires-the-original-inventory-before-delivery",
      "discover-corpus",
    );
    expect(inventory[0].directive).toContain(scopeBasis);
    expect(inventory[1].variables).toMatchObject({
      batch_total: 0,
      batch_cursor: 0,
      outcome: "pending",
    });
  });

  test("the new decision reaches only the reopened recommendation", async () => {
    const decisionChange = "The owner withdrew approval for edits and requested analysis only.";
    const recommendations = await requests(
      "a-later-decision-withdraws-apply-before-a-baseline-is-created",
      "present-recommendations",
    );
    expect(recommendations.map((frame) => frame.directive)).toEqual([
      expect.not.stringContaining(decisionChange),
      expect.stringContaining(decisionChange),
    ]);
  });
});
