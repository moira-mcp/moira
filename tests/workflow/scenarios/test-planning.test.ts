/**
 * Contract and behavioral scenarios for moira/test-planning.
 *
 * The flow writes one canonical structured contract and one Markdown projection, validates
 * structural records at the real agent-response boundary, and can deliver only after an
 * independent zero-finding review.
 */

import { findCatalogEntryBySlug } from "@mcp-moira/shared";
import { GraphValidator, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { runScenario, type ScenarioResult } from "../../helpers/scenario-runner.js";

type PlanRisk = {
  id: string;
  statement: string;
  impact: string;
  likelihood: string;
};

type PlanCase = {
  id: string;
  title: string;
  category: string;
  priority: "P0" | "P1" | "P2" | "P3";
  priority_rationale: string;
  preconditions: string[];
  steps: string[];
  expected_result: string;
  acceptance_criterion_ids: string[];
  risk_ids: string[];
};

type PlanContract = { risks: PlanRisk[]; cases: PlanCase[] };

const catalogEntry = findCatalogEntryBySlug("test-planning")!;

function loadWorkflow(): WorkflowGraph {
  return structuredClone(catalogEntry.graph) as unknown as WorkflowGraph;
}

function node(workflow: WorkflowGraph, id: string): any {
  const found = workflow.nodes.find((candidate) => candidate.id === id);
  expect(found).toBeDefined();
  return found;
}

function validContract(title = "Successful checkout charges once"): PlanContract {
  return {
    risks: [
      {
        id: "R-1",
        statement: "A retry can create a duplicate charge",
        impact: "High: customer is charged twice",
        likelihood: "Medium under a timeout and retry",
      },
    ],
    cases: [
      {
        id: "TC-1",
        title,
        category: "Integration and data integrity",
        priority: "P0",
        priority_rationale: "Duplicate charging is release-blocking",
        preconditions: ["A payable cart and deterministic payment test double exist"],
        steps: ["Submit checkout", "Simulate a timeout", "Retry the same idempotency key"],
        expected_result: "Exactly one charge and one order exist for the idempotency key",
        acceptance_criterion_ids: ["AC-1"],
        risk_ids: ["R-1"],
      },
    ],
  };
}

function validPlanInput(contract = validContract()): Record<string, unknown> {
  return {
    workspace_path: "./moira-ws/test-planning-checkout_20260820",
    plan_contract: contract,
  };
}

async function runInvalidPlan(input: Record<string, unknown>): Promise<ScenarioResult> {
  return runScenario(loadWorkflow(), {
    name: "malformed producer response",
    description: "The actual engine must reject malformed producer data before review",
    mockInputs: { plan: input },
    expect: { status: "completed" },
  });
}

describe("test-planning", () => {
  let workflow: WorkflowGraph;

  beforeAll(() => {
    workflow = loadWorkflow();
  });

  test("validates clean and repair routing", async () => {
    const validation = await new GraphValidator().validateUnified(workflow);
    expect(validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    const afterReview = node(workflow, "review").connections.success;
    expect(node(workflow, afterReview)).toMatchObject({
      type: "condition",
      cases: [
        {
          when: { operator: "eq", left: { contextPath: "issues_count" }, right: 0 },
          output: "true",
        },
      ],
      connections: { true: "present", default: "repair" },
    });
    expect(node(workflow, "repair").connections).toEqual({ success: "review" });
    expect(node(workflow, "end").finalOutput).toEqual(["workspace_path", "result_summary"]);
  });

  test("rejects a risk without likelihood at the actual producer response boundary", async () => {
    const contract = validContract() as unknown as {
      risks: Array<Record<string, unknown>>;
      cases: PlanCase[];
    };
    delete contract.risks[0].likelihood;
    const result = await runInvalidPlan(validPlanInput(contract as unknown as PlanContract));

    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'plan'");
    expect(result.visitedNodes).not.toContain("review");
  });

  test.each([
    "id",
    "title",
    "category",
    "priority",
    "priority_rationale",
    "preconditions",
    "steps",
    "expected_result",
    "acceptance_criterion_ids",
    "risk_ids",
  ])("rejects a case missing required field %s", async (field) => {
    const contract = validContract() as unknown as {
      risks: PlanRisk[];
      cases: Array<Record<string, unknown>>;
    };
    delete contract.cases[0][field];
    const result = await runInvalidPlan(validPlanInput(contract as unknown as PlanContract));

    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'plan'");
    expect(result.visitedNodes).not.toContain("review");
  });

  test("rejects a case with no acceptance-criterion or risk link", async () => {
    const contract = validContract();
    contract.cases[0].acceptance_criterion_ids = [];
    contract.cases[0].risk_ids = [];
    const result = await runInvalidPlan(validPlanInput(contract));

    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'plan'");
    expect(result.visitedNodes).not.toContain("review");
  });

  test.each([
    "./moira-ws/test-planning-../../tmp",
    "./moira-ws/test-planning-.",
    "./moira-ws/test-planning-a//b",
    "./moira-ws/test-planning-a/other",
  ])("rejects unsafe or nested workspace %s", async (workspacePath) => {
    const result = await runInvalidPlan({
      ...validPlanInput(),
      workspace_path: workspacePath,
    });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed for node 'plan'");
    expect(result.visitedNodes).not.toContain("review");
  });
});
