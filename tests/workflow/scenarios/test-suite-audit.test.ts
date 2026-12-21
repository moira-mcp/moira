/**
 * Contract and behavioral scenarios for moira/test-suite-audit.
 *
 * The flow builds complete feature-first evidence before recommendations, requires exact authority
 * before mutation, verifies each logical mutation class, and keeps every delivery outcome distinct.
 */

import {
  GraphExecutionEngine,
  GraphTemplateProcessor,
  MaterializeHandler,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { resumeEarlierQuestion } from "../../helpers/resume-earlier-question.js";

const reportUrl = "https://audit.static.moira-mcp.com/";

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

  test("materializes one registry standard into an execution-bound workspace", () => {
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
    expect(workflow.nodes.find((node) => node.id === "materialize-workspace")).toMatchObject({
      basePath: "./moira-ws/test-suite-audit-{{executionId}}",
      files: expect.arrayContaining([{ path: "audit-standard.md", from: "audit_standard" }]),
    });
  });
});
