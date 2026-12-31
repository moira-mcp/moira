import { fileURLToPath } from "node:url";
import { executionFixture } from "../../fixtures/execution.js";
/** Authored routing and process projection contracts for workflow-management-flow. */

import { appendEngineVisits, planListLines, projectExecutionRun } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";

const workflow = catalogGraph("workflow-management-flow");
const { cases } = loadCases(
  fileURLToPath(new URL("../cases/workflow-management-flow.yaml", import.meta.url)),
);

/** Project the actual pause before its answer replaces any list or outcome. */
async function progressOf(id: string) {
  const example = cases.find((item) => item.id === id)!;
  const { executor } = executionFixture();
  const run = executor.createWorkflowExecution(workflow, example.given, "simulation");
  const result = await runCase(workflow, example, true, run.executionId);
  expect(result.error).toBeUndefined();

  return (nodeId: string, visit = 1) => {
    // These examples follow ordinary transitions. Fold each resumed wait into its open visit.
    const execution = structuredClone(run);
    for (const frame of result.frames!) {
      appendEngineVisits(execution, frame.visits);
      if (frame.nodeId !== nodeId || --visit !== 0) continue;
      execution.currentNodeId = nodeId;
      execution.status = frame.status === "completed" ? "completed" : "running";
      execution.waitingForInputNodeId = frame.status === "waiting" ? nodeId : null;
      execution.globalContext.variables = frame.variables;
      const view = projectExecutionRun(workflow, execution)!;
      return {
        blocks: Object.fromEntries(view.nodes.map((block) => [block.id, block])),
        list: planListLines(view),
      };
    }
    throw new Error(`${id} did not reach the requested visit to ${nodeId}`);
  };
}

describe("workflow-management-flow", () => {
  test("reuses the same decisions across reviews, revisions and delivery outcomes", () => {
    // A clone of a shared gate can behave identically on every current example.
    // Check that the sources still converge, regardless of gate names or exit labels.
    const sharedBy = (...sources: string[]) => {
      const targets = sources.map((id) => {
        const node = workflow.nodes.find((candidate) => candidate.id === id);
        return new Set(Object.values(node?.connections ?? {}));
      });
      return workflow.nodes.filter(({ id }) => targets.every((set) => set.has(id)));
    };
    expect(
      sharedBy(
        "teleport-revise-process",
        "reassess-design-contract",
        "revise-create-requirements",
        "revise-edit-requirements",
        "refine-structure",
        "revise-edit-plan",
      ),
    ).toHaveLength(1);
    // Both reviews share final approval and escalation. The light repair shares escalation.
    const reviews = ["review-workflow-minimum", "review-workflow-quality"];
    expect(sharedBy(...reviews)).toHaveLength(2);
    expect(sharedBy(...reviews, "fix-light-review-findings")).toHaveLength(1);
    expect(
      sharedBy(
        "select-server-operation",
        "reuse-server-save",
        "save-workflow-to-target",
        "reconcile-upload",
        "handle-upload-error",
        "notify-upload-not-saving",
        "notify-upload-skipped",
      ),
    ).toHaveLength(1);
    expect(
      sharedBy("ask-upload", "resolve-project-target", "begin-project-sync", "reuse-project-sync"),
    ).toHaveLength(1);
    expect(
      sharedBy(
        "gather-workflow-requirements",
        "approve-structure",
        "route-action-after-reassessment",
      ),
    ).toHaveLength(1);
    expect(
      sharedBy("gather-edit-requirements", "present-edit-plan", "route-action-after-reassessment"),
    ).toHaveLength(1);
  });

  test.each([
    ["autonomous-workspace-only", "notify-upload-not-saving", "declined", "not_requested"],
    [
      "autonomous-edit-selects-the-audit-scope-itself-and-skips-both-approval-gates",
      "notify-upload-not-saving",
      "declined",
      "authorized",
    ],
    ["missing-autonomous-target", "notify-upload-saving", "pending", "not_requested"],
    [
      "after-losing-the-reply-reconciliation-returns-unknown-without-a-second-save",
      "notify-upload-saving",
      "pending",
      "authorized",
    ],
  ])(
    "%s resolves both permissions before announcing delivery",
    async (id, notice, server, project) => {
      const result = await runCase(
        workflow,
        cases.find((item) => item.id === id)!,
      );
      expect(result.error).toBeUndefined();
      const decision = result.visits.findIndex((visit) => visit.nodeId === "ask-upload");
      const announcement = result.visits.findIndex((visit) => visit.nodeId === notice);
      expect(decision).toBeGreaterThanOrEqual(0);
      expect(announcement).toBeGreaterThan(decision);
      const state: Record<string, unknown> = {};
      for (const visit of result.visits.slice(decision, announcement)) {
        Object.assign(state, visit.changes);
      }
      expect(state).toMatchObject({ upload_success: server, repository_result: project });
    },
  );

  test("only approval gates and requirements owners accept a lowering request", () => {
    const lowering = workflow.nodes
      .filter(
        (node) =>
          (node as { inputSchema?: { properties?: Record<string, unknown> } }).inputSchema
            ?.properties?.lowering_request !== undefined,
      )
      .map((node) => node.id)
      .sort();
    expect(lowering).toEqual([
      "approve-structure",
      "gather-edit-requirements",
      "gather-workflow-requirements",
      "present-edit-plan",
      "user-final-review",
    ]);
  });

  test("the process view skips design for simple work and restores it after escalation", async () => {
    for (const id of ["simple-create", "simple-edit"]) {
      const at = await progressOf(id);
      const { blocks } = at("end");
      expect(blocks.design.status).toBe("skipped");
      expect(blocks.build.status).toBe("done");
      expect(blocks.review.status).toBe("done");
    }
    const raised = await progressOf("raise-create");
    expect(raised("design-workflow-structure").list).toEqual([]);
    const { design } = raised("end").blocks;
    expect(design.status).not.toBe("skipped");
    expect(design.visits).toBeGreaterThan(0);
  });

  const completedEdit = ["📝 2/2", "✓ 1. Check the release date", "✓ 2. Add the release notes"];

  test("a withdrawal invalidates the outcomes before requirements replace the build list", async () => {
    const at = await progressOf("withdraw-at-final-review");
    const { blocks, list } = at("revise-edit-requirements");
    expect(list).toEqual(completedEdit);
    expect(blocks.build.content.outcome).toBe("Rebuild from the revised scope");
    expect(blocks.review.content.outcome).toBe("The next edition needs independent review");
    expect(blocks.delivery.content.outcome).toBe("Await acceptance of the revised checklist");
    expect(at("create-edit-plan", 2).list).toEqual(["📝 0/1", "○ 1. Check the release date"]);
  });

  test("expansion clears the finished list before impact assessment and replanning", async () => {
    const at = await progressOf("feedback-expand-edit");
    const { blocks, list } = at("audit-complete-workflow", 2);
    expect(list).toEqual([]);
    expect(blocks.requirements.content.outcome).toBe("Each release item now needs its own process");
    expect(blocks.design.content.outcome).toBe("Pending");
    expect(blocks.build.content.outcome).toBe("Pending");
    expect(blocks.review.content.outcome).toBe("Pending");
    expect(blocks.delivery.content.outcome).toBe("Pending");
    expect(at("create-edit-plan", 2).list).toEqual([]);
    expect(at("review-workflow-design", 2).list).toEqual([
      "📝 0/3",
      "○ 1. Check the release date",
      "○ 2. Add the release notes",
      "○ 3. Combine the item checks",
    ]);
  });

  test("a replacement source loses the old verdict before verification and regains it after", async () => {
    const at = await progressOf("plan-replaces-source");
    expect(at("prepare-edit-workflow", 2).blocks.source.content.outcome).toBe(
      "Verify the replacement checklist before editing",
    );
    expect(at("gather-edit-requirements", 2).blocks.source.content.outcome).toBe(
      "source: prepare-edit-workflow result accepted",
    );
  });
});
