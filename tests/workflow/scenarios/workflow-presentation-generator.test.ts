/** Behavioral contracts for moira/workflow-presentation-generator. */
import { randomUUID } from "node:crypto";
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";

const workflow = () => catalogGraph("workflow-presentation-generator");
const sentinel = "No active revision request.";
const eq = (path: string, right: string) => ({
  operator: "eq",
  left: { contextPath: path },
  right,
});
const ownerCase = (nodeId: string, outcome: string, owner: string) => ({
  when: {
    operator: "and",
    conditions: [
      eq(`${nodeId}.${outcome}`, nodeId === "interactive-acceptance" ? "rework" : "repair"),
      eq(
        `${nodeId}.${nodeId === "interactive-acceptance" ? "rework_owner" : "repair_owner"}`,
        owner,
      ),
    ],
  },
  output: owner,
});
const completion = {
  completion_outcome: "ready",
  result_status: "complete",
  presentation_summary: "The local self-contained presentation faithfully explains the workflow.",
  limitation_summary: "No material limitations remain beyond those stated in the presentation.",
  revision_request: sentinel,
};

function inputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    intake: {
      intake_outcome: "ready",
      operating_mode: "autonomous",
      source_type: "id",
      workflow_source: "moira/verified-research",
      target_audience: "Product stakeholders and workflow maintainers",
      presentation_use: "Explain value, behavior, and technical topology.",
      output_language: "English",
      presentation_scope: ["Local-only", "Do not expose private literals"],
    },
    "initialize-contract": { contract_outcome: "ready" },
    "prepare-source": { source_outcome: "ready", revision_request: sentinel },
    "develop-content": { content_outcome: "ready", revision_request: sentinel },
    "generate-html": { html_outcome: "ready", revision_request: sentinel },
    "complete-presentation": completion,
    "validate-presentation": { validation_outcome: "pass", revision_request: sentinel },
    "presentation-review": { review_outcome: "pass" },
    ...overrides,
  };
}

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "token" },
      () => "https://moira.example",
    ),
  );
}

function run(scenario: TestScenario) {
  return runScenario(workflow(), scenario, { engineSetup: configureMaterialize });
}

describe("workflow-presentation-generator", () => {
  test("validates the executable presentation graph", async () => {
    const graph = workflow();
    expect(graph.metadata.version).toBe("2.2.1");
    expect(await new GraphValidator().validateWorkflow(graph)).toMatchObject({
      valid: true,
      errors: [],
    });
    const intake = graph.nodes.find((node) => node.id === "intake") as any;
    expect(intake.directive).toContain("moira/verified-research");
    expect(intake.directive).toContain("never removed moira/research");
    expect(graph.nodes.some((node) => node.type === "telegram-notification")).toBe(false);
    function routingAfter(id: string) {
      const source = graph.nodes.find((node) => node.id === id);
      if (source?.type !== "agent-directive") throw new Error(`Missing directive: ${id}`);
      const target = graph.nodes.find((node) => node.id === source.connections.success);
      if (target?.type !== "condition") throw new Error(`Missing routing condition after ${id}`);
      return target.id;
    }
    const reentry = routingAfter("corrected-contract-review");
    const mode = routingAfter("presentation-review");
    const finalStatus = routingAfter("interactive-acceptance");
    expect(
      graph.nodes
        .filter((node) => node.type === "condition")
        .map((node) => node.id)
        .sort(),
    ).toEqual([reentry, mode, finalStatus].sort());
    const expectedRoutes: Array<{
      id: string;
      cases: unknown[];
      connections: Record<string, string>;
    }> = [
      {
        id: "intake",
        cases: [{ when: eq("intake.intake_outcome", "blocked"), output: "blocked" }],
        connections: { blocked: "finalize-intake-blocked", success: "materialize-workspace" },
      },
      {
        id: "initialize-contract",
        cases: [{ when: eq("initialize-contract.contract_outcome", "blocked"), output: "blocked" }],
        connections: { blocked: "finalize-blocked", success: "prepare-source" },
      },
      ...(
        [
          ["prepare-source", "source_outcome", "develop-content"],
          ["develop-content", "content_outcome", "generate-html"],
          ["generate-html", "html_outcome", "complete-presentation"],
          ["complete-presentation", "completion_outcome", "validate-presentation"],
        ] as const
      ).map(([id, field, next]) => ({
        id,
        cases: [
          { when: eq(`${id}.${field}`, "replan"), output: "replan" },
          { when: eq(`${id}.${field}`, "blocked"), output: "blocked" },
        ],
        connections: { replan: "reassess-contract", blocked: "finalize-blocked", success: next },
      })),
      ...(
        [
          ["validate-presentation", "validation_outcome", "presentation-review"],
          ["presentation-review", "review_outcome", mode],
        ] as const
      ).map(([id, field, next]) => ({
        id,
        cases: [
          ...(["source", "content", "html", "validation", "completion"] as const).map((owner) =>
            ownerCase(id, field, owner),
          ),
          { when: eq(`${id}.${field}`, "replan"), output: "replan" },
          { when: eq(`${id}.${field}`, "blocked"), output: "blocked" },
        ],
        connections: {
          source: "prepare-source",
          content: "develop-content",
          html: "generate-html",
          validation: "validate-presentation",
          completion: "complete-presentation",
          replan: "reassess-contract",
          blocked: "finalize-blocked",
          success: next,
        },
      })),
      {
        id: "reassess-contract",
        cases: [
          { when: eq("reassess-contract.reassessment_outcome", "blocked"), output: "blocked" },
        ],
        connections: { blocked: "finalize-blocked", success: "corrected-contract-review" },
      },
      {
        id: "corrected-contract-review",
        cases: [
          {
            when: eq("corrected-contract-review.contract_review_outcome", "replan"),
            output: "replan",
          },
          {
            when: eq("corrected-contract-review.contract_review_outcome", "blocked"),
            output: "blocked",
          },
        ],
        connections: {
          replan: "reassess-contract",
          blocked: "finalize-blocked",
          success: reentry,
        },
      },
      {
        id: "interactive-acceptance",
        cases: [
          { when: eq("interactive-acceptance.user_decision", "abort"), output: "abort" },
          ...(["source", "content", "html", "validation", "completion", "contract"] as const).map(
            (owner) => ownerCase("interactive-acceptance", "user_decision", owner),
          ),
        ],
        connections: {
          abort: "finalize-aborted",
          source: "prepare-source",
          content: "develop-content",
          html: "generate-html",
          validation: "validate-presentation",
          completion: "complete-presentation",
          contract: "reassess-contract",
          success: finalStatus,
        },
      },
      {
        id: reentry,
        cases: [
          ...(["source", "content", "html", "validation"] as const).map((owner) => ({
            when: eq("reentry_owner", owner),
            output: owner,
          })),
        ],
        connections: {
          source: "prepare-source",
          content: "develop-content",
          html: "generate-html",
          validation: "validate-presentation",
          default: "complete-presentation",
        },
      },
    ];
    for (const expected of expectedRoutes) {
      const actual = graph.nodes.find((node) => node.id === expected.id) as any;
      expect(actual).toBeDefined();
      expect(actual.cases).toEqual(expected.cases);
      expect(actual.connections).toEqual(expected.connections);
    }
  });

  test.each([
    [
      "ready intake without complete source contract",
      "intake",
      { intake_outcome: "ready", operating_mode: "autonomous", source_type: "id" },
    ],
    ["source ready without clearing revision", "prepare-source", { source_outcome: "ready" }],
    ["validation repair without owner", "validate-presentation", { validation_outcome: "repair" }],
    [
      "completion without summaries",
      "complete-presentation",
      { completion_outcome: "ready", result_status: "complete", revision_request: sentinel },
    ],
  ])("rejects contradictory input: %s", async (_name, target, invalid) => {
    const result = await run({
      name: String(_name),
      mockInputs: inputs({ [String(target)]: invalid as MockInput }),
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(`Input validation failed for node '${String(target)}'`);
  });

  test("rejects interactive rework and process revision without an active cause", async () => {
    const rework = await run({
      name: "rework without request",
      mockInputs: inputs({
        intake: {
          intake_outcome: "ready",
          operating_mode: "interactive",
          source_type: "id",
          workflow_source: "moira/verified-research",
          target_audience: "Maintainers",
          presentation_use: "Review behavior",
          output_language: "English",
          presentation_scope: ["Local-only"],
        },
        "interactive-acceptance": { user_decision: "rework", rework_owner: "html" },
      }),
      expect: { status: "failed" },
    });
    expect(rework.error).toContain("Input validation failed for node 'interactive-acceptance'");

    const teleport = await run({
      name: "neutral teleport cause",
      mockInputs: inputs({ "revise-process": { revision_request: sentinel } }),
      teleportAfter: { afterNode: "prepare-source", teleportTo: "revise-process" },
      expect: { status: "failed" },
    });
    expect(teleport.error).toContain("Input validation failed for node 'revise-process'");
  });

  test("acceptance and finalization refer to the HTML of this execution", async () => {
    const suite = loadCases("tests/workflow/cases/workflow-presentation-generator.yaml");
    const example = suite.cases.find((item) => item.id === "interactive-content-rework")!;
    const executionId = randomUUID();
    const result = await runCase(workflow(), example, true, executionId);
    if (!result.passed) throw new Error(result.error);
    const presentation = `./moira-ws/workflow-presentation-generator-${executionId}/presentation.html`;
    const directives = result
      .frames!.filter((frame) =>
        ["interactive-acceptance", "finalize-complete"].includes(frame.nodeId ?? ""),
      )
      .map((frame) => frame.directive);
    expect(directives).toEqual([
      expect.stringContaining(presentation),
      expect.stringContaining(presentation),
      expect.stringContaining(presentation),
    ]);
  });
});
