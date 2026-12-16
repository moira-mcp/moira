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
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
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

function cleanInputs(
  options: {
    batches?: number;
    decision?: "analysis_only" | "apply" | "abort";
    changeClasses?: number;
    delivery?: "local" | "publish" | "publish_notify";
  } = {},
): Record<string, MockInput> {
  const batches = options.batches ?? 1;
  const decision = options.decision ?? "analysis_only";
  const changeClasses = options.changeClasses ?? 1;
  const delivery = options.delivery ?? "local";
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
    "present-recommendations": { decision },
    "establish-baseline": {
      baseline_state: "ready",
      change_class_total: changeClasses,
      change_class_cursor: 0,
    },
    "apply-change-class": {},
    "targeted-check-class": { check_state: "pass" },
    "review-changes": { issues_count: 0 },
    "broad-verification": { verification_state: "pass" },
    "write-final-report": {},
    "review-final-report": { issues_count: 0 },
    "delivery-decision": { delivery },
    "upload-report": {
      upload_state: "uploaded",
      report_url: reportUrl,
      notification_state: "not_requested",
    },
    "notify-user": { notification_state: "sent", disclose_url: true },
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

  test("combined discriminating scenarios cover every executable node and branch", async () => {
    const decisionChange = "The owner withdrew approval for edits and requested analysis only.";
    const inventory: { directive?: string; state: Record<string, unknown> }[] = [];
    const recommendations: (string | undefined)[] = [];
    const scenarios: TestScenario[] = [
      {
        name: "analysis zero local",
        mockInputs: cleanInputs({ batches: 0 }),
        expect: {
          status: "completed",
          avoids: ["map-batch", "apply-change-class", "upload-report", "notify-user"],
          contextContains: {
            "end-report": {
              outcome: "analysis_only",
              report_path: "final-report.md",
              report_url: "",
              notification_state: "not_requested",
            },
          },
        },
      },
      {
        name: "a revised boundary retires the original inventory before delivery",
        teleportAfter: { afterNode: "delivery-decision", teleportTo: "revise-scope" },
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "revise-scope": { change: "The owner excluded generated invoice tests." },
          "discover-corpus": ({ visitCount, directive, variables }) => {
            inventory.push({ directive, state: { ...variables } });
            return { batch_total: visitCount === 0 ? 1 : 0, batch_cursor: 0 };
          },
        },
        expect: {
          status: "completed",
          reaches: ["retire-scope", "end-report"],
          contextContains: { batch_total: 0, outcome: "analysis_only" },
        },
      },
      {
        name: "a later decision withdraws apply before a baseline is created",
        teleportAfter: { afterNode: "establish-baseline", teleportTo: "revise-decision" },
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "revise-decision": { change: decisionChange },
          "present-recommendations": ({ visitCount, directive }) => {
            recommendations.push(directive);
            return { decision: visitCount === 0 ? "apply" : "analysis_only" };
          },
        },
        expect: {
          status: "completed",
          reaches: ["retire-decision", "end-report"],
          avoids: ["apply-change-class"],
          contextContains: { outcome: "analysis_only" },
        },
      },
      {
        name: "user scope correction regenerates derived evidence",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "discover-corpus": [
            { batch_total: 1, batch_cursor: 0 },
            { batch_total: 0, batch_cursor: 0 },
          ],
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [
            {
              decision: "correct",
              correction_target: "scope",
              feedback: "Exclude generated fixtures from the authorized corpus.",
            },
            { decision: "accept" },
          ],
          "apply-user-correction": { batch_cursor: 0, batch_total: 0 },
        },
        expect: { status: "completed" },
      },
      {
        name: "apply batches classes publish notify",
        mockInputs: cleanInputs({
          batches: 2,
          decision: "apply",
          changeClasses: 2,
          delivery: "publish_notify",
        }),
        expect: {
          status: "completed",
          contextContains: {
            batch_cursor: 2,
            change_class_cursor: 2,
            "end-report": {
              outcome: "changes_applied",
              report_path: "final-report.md",
              report_url: reportUrl,
              notification_state: "sent",
            },
          },
        },
      },
      {
        name: "publication withdrawn before upload leaves no receipt or notification",
        mockInputs: {
          ...cleanInputs({ delivery: "publish_notify" }),
          "upload-report": {
            upload_state: "declined",
            report_url: "",
            notification_state: "declined",
          },
        },
        expect: {
          status: "completed",
          avoids: ["notify-user", "end-report"],
          contextContains: {
            report_url: "",
            "end-withheld": {
              outcome: "analysis_only",
              report_path: "final-report.md",
              notification_state: "declined",
            },
          },
        },
      },
      {
        name: "withdrawal after sending excludes the URL but preserves the delivery result",
        mockInputs: {
          ...cleanInputs({ delivery: "publish_notify" }),
          "notify-user": { notification_state: "sent", disclose_url: false },
        },
        expect: {
          status: "completed",
          reaches: ["notify-user"],
          contextContains: {
            report_url: reportUrl,
            "end-withheld": {
              outcome: "analysis_only",
              report_path: "final-report.md",
              notification_state: "sent",
            },
          },
        },
      },
      ...(["declined", "partial"] as const).map((notification_state) => ({
        name: `notification ${notification_state} with permission to share the public URL`,
        mockInputs: {
          ...cleanInputs({ delivery: "publish_notify" }),
          "notify-user": { notification_state, disclose_url: true },
        },
        expect: {
          status: "completed" as const,
          contextContains: {
            "end-report": {
              outcome: "analysis_only",
              report_path: "final-report.md",
              report_url: reportUrl,
              notification_state,
            },
          },
        },
      })),
      {
        name: "taxonomy repair no changes",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply", changeClasses: 0 }),
          "review-taxonomy": [{ issues_count: 2 }, { issues_count: 0 }],
          "repair-taxonomy": { repair_reach: "taxonomy", batch_total: 0, batch_cursor: 0 },
        },
        expect: {
          status: "completed",
          avoids: ["apply-change-class"],
          contextContains: { outcome: "no_changes" },
        },
      },
      {
        name: "taxonomy repair discovers stale scope",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "discover-corpus": [
            { batch_total: 0, batch_cursor: 0 },
            { batch_total: 0, batch_cursor: 0 },
          ],
          "review-taxonomy": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-taxonomy": { repair_reach: "scope", batch_total: 0, batch_cursor: 0 },
        },
        expect: { status: "completed" },
      },
      {
        name: "user taxonomy correction re-enters taxonomy review",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [
            {
              decision: "correct",
              correction_target: "taxonomy",
              feedback: "Separate authentication behavior from generic infrastructure.",
            },
            { decision: "accept" },
          ],
          "apply-user-correction": { batch_cursor: 0, batch_total: 1 },
        },
        expect: { status: "completed" },
      },
      {
        name: "irreducible taxonomy limited upload failure",
        mockInputs: {
          ...cleanInputs({ batches: 0, delivery: "publish" }),
          "review-taxonomy": { issues_count: 1 },
          "repair-taxonomy": { repair_reach: "irreducible", batch_total: 0, batch_cursor: 0 },
          "irreducible-decision": { decision: "limited_report" },
          "upload-report": {
            upload_state: "failed",
            report_url: "",
            notification_state: "not_requested",
          },
        },
        expect: {
          status: "completed",
          avoids: ["notify-user"],
          contextContains: {
            outcome: "limited_analysis",
            report_url: "",
            notification_state: "upload_failed",
          },
        },
      },
      {
        name: "irreducible mapping abort",
        mockInputs: {
          ...cleanInputs(),
          "review-mapping": { issues_count: 1 },
          "repair-mapping": { repair_reach: "irreducible" },
          "irreducible-decision": { decision: "abort" },
        },
        expect: {
          status: "completed",
          avoids: ["write-final-report"],
          contextContains: { "end-abort": { outcome: "aborted" } },
        },
      },
      {
        name: "mapping contained",
        mockInputs: {
          ...cleanInputs(),
          "review-mapping": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-mapping": { repair_reach: "mapping" },
        },
        expect: { status: "completed" },
      },
      {
        name: "mapping taxonomy",
        mockInputs: {
          ...cleanInputs(),
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [{ decision: "accept" }, { decision: "accept" }],
          "map-batch": [{}, {}],
          "review-mapping": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-mapping": { repair_reach: "taxonomy" },
        },
        expect: { status: "completed" },
      },
      {
        name: "mapping scope",
        mockInputs: {
          ...cleanInputs(),
          "discover-corpus": [
            { batch_total: 1, batch_cursor: 0 },
            { batch_total: 0, batch_cursor: 0 },
          ],
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [{ decision: "accept" }, { decision: "accept" }],
          "review-mapping": { issues_count: 1 },
          "repair-mapping": { repair_reach: "scope" },
        },
        expect: { status: "completed" },
      },
      {
        name: "analysis repair reaches and revise",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [
            { decision: "accept" },
            { decision: "accept" },
            { decision: "accept" },
          ],
          "discover-corpus": [
            { batch_total: 0, batch_cursor: 0 },
            { batch_total: 0, batch_cursor: 0 },
          ],
          "analyze-suite": [{}, {}, {}, {}],
          "review-analysis": [
            { issues_count: 1 },
            { issues_count: 1 },
            { issues_count: 1 },
            { issues_count: 0 },
            { issues_count: 0 },
          ],
          "repair-analysis": [
            { repair_reach: "analysis" },
            { repair_reach: "taxonomy" },
            { repair_reach: "scope" },
          ],
          "present-recommendations": [
            { decision: "revise", feedback: "Narrow the recommendation." },
            { decision: "analysis_only" },
          ],
          "revise-recommendations": { repair_reach: "analysis" },
        },
        expect: { status: "completed", maxSteps: 180 },
      },
      {
        name: "recommendation taxonomy revision abort",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [{ decision: "accept" }, { decision: "accept" }],
          "review-analysis": [{ issues_count: 0 }, { issues_count: 0 }],
          "present-recommendations": [
            { decision: "revise", feedback: "Correct taxonomy." },
            { decision: "abort" },
          ],
          "revise-recommendations": { repair_reach: "taxonomy" },
        },
        expect: { status: "completed" },
      },
      {
        name: "recommendation scope revision regenerates corpus",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "discover-corpus": [
            { batch_total: 0, batch_cursor: 0 },
            { batch_total: 0, batch_cursor: 0 },
          ],
          "review-taxonomy": [{ issues_count: 0 }, { issues_count: 0 }],
          "confirm-scope-taxonomy": [{ decision: "accept" }, { decision: "accept" }],
          "review-analysis": [{ issues_count: 0 }, { issues_count: 0 }],
          "present-recommendations": [
            { decision: "revise", feedback: "Remove generated fixtures from scope." },
            { decision: "analysis_only" },
          ],
          "revise-recommendations": { repair_reach: "scope" },
        },
        expect: { status: "completed" },
      },
      ...(["limited_report", "abort"] as const).map((decision) => ({
        name: `baseline ${decision}`,
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "establish-baseline": {
            baseline_state: "limited",
            change_class_total: 0,
            change_class_cursor: 0,
          },
          "baseline-limited-decision": { decision },
        },
        expect: { status: "completed" as const },
      })),
      {
        name: "class failure repair",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "targeted-check-class": [{ check_state: "fail" }, { check_state: "pass" }],
          "class-failure-decision": { decision: "repair" },
          "repair-class-failure": {},
        },
        expect: { status: "completed" },
      },
      {
        name: "class failure revert",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "targeted-check-class": { check_state: "fail" },
          "class-failure-decision": { decision: "revert" },
          "revert-changes": { restoration_state: "restored" },
        },
        expect: { status: "completed" },
      },
      {
        name: "changed review contained",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "review-changes": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-changes": { repair_reach: "contained" },
        },
        expect: { status: "completed" },
      },
      {
        name: "changed review scope changing",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "review-changes": { issues_count: 1 },
          "repair-changes": { repair_reach: "scope_changing" },
          "review-analysis": [{ issues_count: 0 }, { issues_count: 0 }],
          "present-recommendations": [{ decision: "apply" }, { decision: "analysis_only" }],
        },
        expect: {
          status: "completed",
          avoids: ["broad-verification"],
          contextContains: {
            outcome: "analysis_only",
            change_class_cursor: 0,
            change_class_total: 0,
          },
        },
      },
      {
        name: "new evidence at the next recommendation decision blocks a clean return",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "review-changes": { issues_count: 1 },
          "repair-changes": { repair_reach: "scope_changing" },
          "present-recommendations": [{ decision: "apply" }, { decision: "blocked" }],
        },
        expect: {
          status: "completed",
          avoids: ["write-final-report", "revert-changes", "delivery-decision"],
          contextContains: { "end-blocked": { outcome: "recovery_blocked" } },
        },
      },
      ...(["abort", "blocked"] as const).flatMap((repair_reach) =>
        (["changes", "final-report"] as const).map((owner) => ({
          name: `${owner} repair ends with ${repair_reach} after a decision on remaining edits`,
          mockInputs: {
            ...cleanInputs({ decision: "apply", delivery: "publish_notify" }),
            [`review-${owner}`]: { issues_count: 1 },
            [`repair-${owner}`]: { repair_reach },
          },
          expect: {
            status: "completed" as const,
            reaches: [`repair-${owner}`],
            avoids: [
              "delivery-decision",
              "upload-report",
              "notify-user",
              "revert-changes",
              ...(owner === "changes" ? ["broad-verification", "write-final-report"] : []),
            ],
            contextContains:
              repair_reach === "abort"
                ? { "end-abort": { outcome: "aborted" } }
                : { "end-blocked": { outcome: "recovery_blocked" } },
          },
        })),
      ),
      {
        name: "broad repair",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "broad-verification": [{ verification_state: "fail" }, { verification_state: "pass" }],
          "failure-decision": { decision: "repair" },
          "repair-failure": {},
        },
        expect: { status: "completed" },
      },
      {
        name: "broad revert blocked",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "broad-verification": { verification_state: "fail" },
          "failure-decision": { decision: "revert" },
          "revert-changes": { restoration_state: "blocked" },
        },
        expect: { status: "completed" },
      },
      {
        name: "final report repair publish",
        mockInputs: {
          ...cleanInputs({ batches: 0, delivery: "publish" }),
          "review-final-report": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-final-report": { repair_reach: "report" },
        },
        expect: {
          status: "completed",
          avoids: ["notify-user"],
          contextContains: { report_url: reportUrl, notification_state: "not_requested" },
        },
      },
      ...(["scope", "taxonomy"] as const).map((repair_reach) => ({
        name: `final review sends ${repair_reach} through its source and independent review`,
        mockInputs: {
          ...cleanInputs(),
          "review-final-report": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-final-report": { repair_reach },
          "review-mapping": [{ issues_count: 0 }, { issues_count: 1 }, { issues_count: 0 }],
          "repair-mapping": { repair_reach: "mapping" },
        },
        expect: {
          status: "completed" as const,
          reaches: [`reset-for-${repair_reach}`, "repair-mapping", "end-report"],
          contextContains: { outcome: "analysis_only", batch_cursor: 1 },
        },
      })),
      {
        name: "final analysis repair",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "review-analysis": [{ issues_count: 0 }, { issues_count: 0 }],
          "present-recommendations": [{ decision: "analysis_only" }, { decision: "analysis_only" }],
          "review-final-report": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-final-report": { repair_reach: "analysis" },
        },
        expect: { status: "completed" },
      },
      {
        name: "final applied work repair",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "review-final-report": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-final-report": { repair_reach: "work_applied" },
          "repair-final-applied-work": {},
        },
        expect: { status: "completed" },
      },
      {
        name: "final reverted work repair notify failure",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply", delivery: "publish_notify" }),
          "broad-verification": { verification_state: "fail" },
          "failure-decision": { decision: "revert" },
          "revert-changes": { restoration_state: "restored" },
          "review-final-report": [{ issues_count: 1 }, { issues_count: 0 }],
          "repair-final-report": { repair_reach: "work_reverted" },
          "repair-final-reverted-work": { restoration_state: "restored" },
          "notify-user": { notification_state: "failed", disclose_url: true },
        },
        expect: {
          status: "completed",
          contextContains: {
            outcome: "changes_reverted",
            notification_state: "failed",
            report_url: reportUrl,
          },
        },
      },
      {
        name: "final reverted repair remains restoration blocked",
        mockInputs: {
          ...cleanInputs({ batches: 0, decision: "apply" }),
          "broad-verification": { verification_state: "fail" },
          "failure-decision": { decision: "revert" },
          "revert-changes": { restoration_state: "restored" },
          "review-final-report": { issues_count: 1 },
          "repair-final-report": { repair_reach: "work_reverted" },
          "repair-final-reverted-work": { restoration_state: "blocked" },
        },
        expect: { status: "completed" },
      },
      {
        name: "impossible nonmutating work blocks",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "review-final-report": { issues_count: 1 },
          "repair-final-report": { repair_reach: "work_applied" },
        },
        expect: { status: "completed" },
      },
      {
        name: "impossible nonmutating revert repair blocks",
        mockInputs: {
          ...cleanInputs({ batches: 0 }),
          "review-final-report": { issues_count: 1 },
          "repair-final-report": { repair_reach: "work_reverted" },
        },
        expect: { status: "completed" },
      },
    ];

    const results = [];
    for (const value of scenarios) results.push(await run(workflow, value));
    const failed = results.filter((result) => !result.passed);
    if (failed.length)
      console.error(
        failed.map((result) => ({
          scenario: result.scenario,
          error: result.error,
          expectations: result.failedExpectations,
          last: result.visitedNodes.slice(-12),
        })),
      );
    expect(failed).toEqual([]);
    expect(inventory[0].directive).toContain(scopeBasis);
    expect(inventory[1].state).toMatchObject({
      batch_total: 0,
      batch_cursor: 0,
      outcome: "pending",
    });
    expect(recommendations).toEqual([
      expect.not.stringContaining(decisionChange),
      expect.stringContaining(decisionChange),
    ]);
    const coverage = calculateCoverage(workflow, results, { includeGapAnalysis: true });
    if (coverage.nodeCoverage !== 100 || coverage.branchCoverage !== 100)
      console.error({
        nodeCoverage: coverage.nodeCoverage,
        branchCoverage: coverage.branchCoverage,
        unvisitedNodes: coverage.unvisitedNodes,
        uncoveredBranches: coverage.uncoveredBranches,
      });
    expect(coverage.unvisitedNodes).toEqual([]);
    expect(coverage.uncoveredBranches).toEqual([]);
    expect(coverage.nodeCoverage).toBe(100);
    expect(coverage.branchCoverage).toBe(100);
  });
});
