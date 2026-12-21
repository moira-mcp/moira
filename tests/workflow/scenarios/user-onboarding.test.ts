/**
 * Contract and behavioral scenarios for moira/user-onboarding.
 *
 * The flow teaches the execution model, resolves an exact qualified target from the complete
 * authorized public catalog, and either defers without mutation or starts one linked child.
 */

import { findCatalogEntryBySlug } from "@mcp-moira/shared";
import { GraphValidator, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import {
  runScenario,
  type ScenarioResult,
  type TestScenario,
} from "../../helpers/scenario-runner.js";

const catalogEntry = findCatalogEntryBySlug("user-onboarding")!;
const childId = "11111111-1111-4111-8111-111111111111";

function loadWorkflow(): WorkflowGraph {
  return structuredClone(catalogEntry.graph) as unknown as WorkflowGraph;
}

async function expectRejectedWelcome(input: Record<string, unknown>): Promise<void> {
  const result = await runScenario(loadWorkflow(), {
    name: "invalid onboarding selection",
    description: "The real response boundary must reject an invalid selection contract",
    mockInputs: { welcome: input },
    expect: { status: "completed" },
  });
  expect(result.status).toBe("failed");
  expect(result.error).toContain("Input validation failed for node 'welcome'");
  expect(result.visits.slice(-2)).toMatchObject([
    { nodeId: "welcome", waited: true, exitKey: null },
    { nodeId: "welcome", waited: true, exitKey: null },
  ]);
}

describe("user-onboarding", () => {
  let workflow: WorkflowGraph;

  beforeAll(() => {
    workflow = loadWorkflow();
  });

  test("validates the onboarding graph", async () => {
    const validation = await new GraphValidator().validateUnified(workflow);
    expect(validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  test("binds create-own to the workflow authoring flow at the response boundary", async () => {
    await expectRejectedWelcome({
      user_intent: "create_own",
      selected_workflow: "moira/quick-task",
      selection_valid: true,
    });
  });

  test.each([
    "-usr/slug",
    "user/-slug",
    "us--er/slug",
    "user/sl--ug",
    `${"a".repeat(41)}/slug`,
    `user/${"b".repeat(81)}`,
  ])("rejects invalid qualified identity %s", async (selected_workflow) => {
    await expectRejectedWelcome({
      user_intent: "try_existing",
      selected_workflow,
      selection_valid: false,
    });
  });

  test("supports direct starts, defers without a child and retries absent selections", async () => {
    const scenarios: TestScenario[] = [
      {
        name: "existing workflow starts as a linked child",
        mockInputs: {
          welcome: {
            user_intent: "try_existing",
            selected_workflow: "moira/data-analysis",
            selection_valid: true,
          },
          "launch-workflow": { handoff_decision: "start" },
          "start-chosen-workflow": { child_execution_id: childId },
        },
        expect: {
          status: "completed",
          contextContains: {
            user_intent: "try_existing",
            selected_workflow: "moira/data-analysis",
            handoff_decision: "start",
            child_execution_id: childId,
          },
        },
      },
      {
        name: "existing workflow is deferred without handoff",
        mockInputs: {
          welcome: {
            user_intent: "try_existing",
            selected_workflow: "moira/verified-research",
            selection_valid: true,
          },
          "launch-workflow": { handoff_decision: "defer" },
        },
        expect: {
          status: "completed",
          avoids: ["start-chosen-workflow", "suggest-creation"],
          contextContains: { handoff_decision: "defer" },
        },
      },
      {
        name: "workflow authoring starts as a linked child",
        mockInputs: {
          welcome: {
            user_intent: "create_own",
            selected_workflow: "moira/workflow-management-flow",
            selection_valid: true,
          },
          "suggest-creation": { handoff_decision: "start" },
          "start-chosen-workflow": { child_execution_id: childId },
        },
        expect: { status: "completed", contextContains: { child_execution_id: childId } },
      },
      {
        name: "workflow authoring is deferred",
        mockInputs: {
          welcome: {
            user_intent: "create_own",
            selected_workflow: "moira/workflow-management-flow",
            selection_valid: true,
          },
          "suggest-creation": { handoff_decision: "defer" },
        },
        expect: { status: "completed", avoids: ["start-chosen-workflow"] },
      },
      {
        name: "absent qualified target returns to the catalog selection owner",
        mockInputs: {
          welcome: [
            {
              user_intent: "try_existing",
              selected_workflow: "moira/not-in-catalog",
              selection_valid: false,
            },
            {
              user_intent: "try_existing",
              selected_workflow: "moira/test-planning",
              selection_valid: true,
            },
          ],
          "launch-workflow": { handoff_decision: "defer" },
        },
        expect: {
          status: "completed",
          contextContains: { selected_workflow: "moira/test-planning", handoff_decision: "defer" },
        },
      },
    ];

    const results: ScenarioResult[] = [];
    for (const scenario of scenarios) {
      results.push(await runScenario(workflow, scenario));
    }

    expect(results.filter((result) => !result.passed)).toEqual([]);
    expect(
      results.map(({ visits }) => visits.filter((visit) => visit.waited).map((v) => v.nodeId)),
    ).toEqual([
      ["welcome", "launch-workflow", "start-chosen-workflow"],
      ["welcome", "launch-workflow"],
      ["welcome", "suggest-creation", "start-chosen-workflow"],
      ["welcome", "suggest-creation"],
      ["welcome", "welcome", "launch-workflow"],
    ]);
    expect(results[1].finalContext.child_execution_id).toBeUndefined();
    expect(results[3].finalContext.child_execution_id).toBeUndefined();
    expect(results[4].finalContext.child_execution_id).toBeUndefined();
  });
});
