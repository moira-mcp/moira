/** Behavioral contracts for moira/marketing-campaign. */
import { findCatalogEntryBySlug } from "@mcp-moira/shared";
import {
  GraphExecutionEngine,
  GraphValidator,
  MaterializeHandler,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import {
  runScenario,
  type MockInput,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const entry = findCatalogEntryBySlug("marketing-campaign")!;
const workflow = (): WorkflowGraph => structuredClone(entry.graph) as unknown as WorkflowGraph;
const sentinel = "No active revision request.";
const eq = (path: string, right: string) => ({
  operator: "eq",
  left: { contextPath: path },
  right,
});
const ownerCase = (nodeId: string, verdictField: string, ownerField: string, owner: string) => ({
  when: {
    operator: "and",
    conditions: [
      eq(`${nodeId}.${verdictField}`, nodeId === "interactive-acceptance" ? "rework" : "repair"),
      eq(`${nodeId}.${ownerField}`, owner),
    ],
  },
  output: owner,
});
const completion = {
  completion_outcome: "ready",
  result_status: "complete",
  campaign_summary: "A channel-ready campaign package supports the stated objective.",
  limitation_summary: "Evidence and applicability limits remain explicit.",
  revision_request: sentinel,
};

function inputs(overrides: Record<string, MockInput> = {}): Record<string, MockInput> {
  return {
    intake: {
      intake_outcome: "ready",
      operating_mode: "autonomous",
      campaign_goal: "Launch the authorized offer to the stated audience.",
      campaign_use: "Generate qualified demo requests.",
      campaign_scope: ["Landing page", "Email"],
    },
    "initialize-contract": { contract_outcome: "ready" },
    "frame-strategy": { strategy_outcome: "ready", revision_request: sentinel },
    "build-evidence": { evidence_status: "ready", revision_request: sentinel },
    "create-package": { package_outcome: "ready", revision_request: sentinel },
    "complete-package": completion,
    "validate-package": { validation_outcome: "pass" },
    "semantic-review": { review_outcome: "pass" },
    "corrected-contract-review": { contract_review_outcome: "pass", revision_request: sentinel },
    "finalize-complete": ({ executionId }) => ({
      artifact_path: `./moira-ws/marketing-campaign-${executionId}/final-report.md`,
      terminal_status: "complete",
    }),
    "revise-process": { revision_request: "The campaign criterion cannot distinguish states." },
    ...overrides,
  };
}

function configureMaterialize(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, any> }).nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "token" },
      () => "https://moira.example",
    ),
  );
}

async function run(scenario: TestScenario): Promise<ScenarioResult> {
  return runScenario(workflow(), scenario, { engineSetup: configureMaterialize });
}

describe("marketing-campaign", () => {
  test("validates the executable graph and provider-neutral notification boundary", async () => {
    const graph = workflow();
    expect(graph.metadata.version).toBe("2.2.1");
    expect(await new GraphValidator().validateWorkflow(graph)).toMatchObject({
      valid: true,
      errors: [],
    });
    expect(graph.nodes.some((node) => node.type === "telegram-notification")).toBe(false);
  });

  test("routes each validated answer directly and keeps the post-review re-entry gate", () => {
    const graph = workflow();
    const conditions = graph.nodes.filter((node) => node.type === "condition");
    function decisionAfter(id: string) {
      const source = graph.nodes.find((node) => node.id === id);
      if (source?.type !== "agent-directive") throw new Error(`Missing directive: ${id}`);
      const decision = conditions.find((node) => node.id === source.connections.success);
      if (!decision) throw new Error(`Missing decision after ${id}`);
      return decision.id;
    }
    const reentry = decisionAfter("corrected-contract-review");
    const mode = decisionAfter("semantic-review");
    const finalStatus = decisionAfter("interactive-acceptance");
    expect(conditions).toHaveLength(3);
    const expectedRoutes: Array<{
      id: string;
      cases: unknown[];
      connections: Record<string, string>;
    }> = [
      {
        id: "intake",
        cases: [{ when: eq("intake.intake_outcome", "blocked"), output: "blocked" }],
        connections: { success: "materialize-workspace", blocked: "finalize-intake-blocked" },
      },
      {
        id: "initialize-contract",
        cases: [{ when: eq("initialize-contract.contract_outcome", "blocked"), output: "blocked" }],
        connections: { success: "frame-strategy", blocked: "finalize-blocked" },
      },
      ...(
        [
          ["frame-strategy", "strategy_outcome", "build-evidence"],
          ["build-evidence", "evidence_status", "create-package"],
          ["create-package", "package_outcome", "complete-package"],
          ["complete-package", "completion_outcome", "validate-package"],
        ] as const
      ).map(([id, field, next]) => ({
        id,
        cases: [
          { when: eq(`${id}.${field}`, "replan"), output: "replan" },
          { when: eq(`${id}.${field}`, "blocked"), output: "blocked" },
        ],
        connections: { success: next, replan: "reassess-contract", blocked: "finalize-blocked" },
      })),
      ...(
        [
          ["validate-package", "validation_outcome", "semantic-review", "validation"],
          ["semantic-review", "review_outcome", mode, "semantic"],
        ] as const
      ).map(([id, field, next, source]) => ({
        id,
        cases: [
          ...(["package", "evidence", "strategy"] as const).map((owner) =>
            ownerCase(id, field, "repair_owner", owner),
          ),
          { when: eq(`${id}.${field}`, "replan"), output: "replan" },
          { when: eq(`${id}.${field}`, "blocked"), output: "blocked" },
        ],
        connections: {
          success: next,
          package: `repair-package-${source}`,
          evidence: `repair-evidence-${source}`,
          strategy: `repair-strategy-${source}`,
          replan: "reassess-contract",
          blocked: "finalize-blocked",
        },
      })),
      ...(["package", "evidence", "strategy"] as const).flatMap((owner) =>
        (["validation", "semantic"] as const).map((source) => {
          const id = `repair-${owner}-${source}`;
          return {
            id,
            cases: [
              { when: eq(`${id}.repair_outcome`, "reassess"), output: "reassess" },
              { when: eq(`${id}.repair_outcome`, "blocked"), output: "blocked" },
            ],
            connections: {
              success: {
                package: "complete-package",
                evidence: "create-package",
                strategy: "build-evidence",
              }[owner],
              reassess: "reassess-contract",
              blocked: "finalize-blocked",
            },
          };
        }),
      ),
      {
        id: "reassess-contract",
        cases: [
          { when: eq("reassess-contract.reassessment_outcome", "blocked"), output: "blocked" },
        ],
        connections: { success: "corrected-contract-review", blocked: "finalize-blocked" },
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
          success: reentry,
          replan: "reassess-contract",
          blocked: "finalize-blocked",
        },
      },
      {
        id: reentry,
        cases: (["strategy", "evidence", "package"] as const).map((owner) => ({
          when: eq("reentry_owner", owner),
          output: owner,
        })),
        connections: {
          strategy: "frame-strategy",
          evidence: "build-evidence",
          package: "create-package",
          default: "complete-package",
        },
      },
      {
        id: mode,
        cases: [{ when: eq("operating_mode", "interactive"), output: "true" }],
        connections: { true: "interactive-acceptance", default: finalStatus },
      },
      {
        id: finalStatus,
        cases: [{ when: eq("result_status", "complete"), output: "true" }],
        connections: { true: "finalize-complete", default: "finalize-limited" },
      },
      {
        id: "interactive-acceptance",
        cases: [
          { when: eq("interactive-acceptance.user_decision", "abort"), output: "abort" },
          ...(["strategy", "evidence", "package", "contract"] as const).map((owner) =>
            ownerCase("interactive-acceptance", "user_decision", "rework_owner", owner),
          ),
        ],
        connections: {
          success: finalStatus,
          abort: "finalize-aborted",
          strategy: "frame-strategy",
          evidence: "build-evidence",
          package: "create-package",
          contract: "reassess-contract",
        },
      },
    ];
    for (const expected of expectedRoutes) {
      const node = graph.nodes.find((item) => item.id === expected.id) as any;
      expect(node).toBeDefined();
      expect(node.cases).toEqual(expected.cases);
      expect(node.connections).toEqual(expected.connections);
    }
  });

  test.each([
    ["strategy replan without active cause", "frame-strategy", { strategy_outcome: "replan" }, {}],
    ["evidence success without reset", "build-evidence", { evidence_status: "ready" }, {}],
    ["semantic repair without owner", "semantic-review", { review_outcome: "repair" }, {}],
    [
      "interactive rework without active request",
      "interactive-acceptance",
      { user_decision: "rework", rework_owner: "evidence" },
      {
        intake: {
          intake_outcome: "ready",
          operating_mode: "interactive",
          campaign_goal: "Goal",
          campaign_use: "Use",
          campaign_scope: ["Email"],
        },
      },
    ],
  ])("rejects contradictory response: %s", async (_name, target, invalid, setup) => {
    const result = await run({
      name: String(_name),
      mockInputs: inputs({ ...(setup as Record<string, MockInput>), [String(target)]: invalid }),
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(`Input validation failed for node '${String(target)}'`);
  });

  test("rejects the neutral sentinel as a teleport cause", async () => {
    const result = await run({
      name: "teleport sentinel",
      mockInputs: inputs({ "revise-process": { revision_request: sentinel } }),
      teleportAfter: { afterNode: "frame-strategy", teleportTo: "revise-process" },
      expect: { status: "failed" },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'revise-process'");
  });

  test.each([
    ["strategy", "frame-strategy"],
    ["evidence", "build-evidence"],
    ["package", "create-package"],
    ["completion", "complete-package"],
  ] as const)(
    "re-enters %s only after independent corrected-contract review",
    async (owner, target) => {
      const result = await run({
        name: `${owner} corrected-contract re-entry`,
        mockInputs: inputs({
          "reassess-contract": {
            reassessment_outcome: "corrected",
            changed_knowledge: `The accepted supplement changed ${owner} knowledge.`,
            reentry_owner: owner,
          },
        }),
        teleportAfter: { afterNode: "frame-strategy", teleportTo: "revise-process" },
        expect: {
          status: "completed",
          reaches: ["end"],
          contextContains: { reentry_owner: owner },
        },
      });
      expect(result.passed).toBe(true);
      const prompts = result.visits.filter(({ waited }) => waited).map(({ nodeId }) => nodeId);
      const restart = prompts.indexOf("reassess-contract");
      expect(prompts.slice(restart, restart + 3)).toEqual([
        "reassess-contract",
        "corrected-contract-review",
        target,
      ]);
      expect(result.finalContext["corrected-contract-review"]).toMatchObject({
        contract_review_outcome: "pass",
      });
    },
  );
});
