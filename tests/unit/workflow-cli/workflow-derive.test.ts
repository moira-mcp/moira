import { describe, expect, test } from "@jest/globals";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { renderWorkflowDerivation } from "../../../packages/workflow-cli/src/workflow-derive.js";
import { reviewProcess } from "../../fixtures/review-process.js";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";

function bundled(slug: string): WorkflowGraph {
  return systemCatalogGraph(slug, "public");
}

describe("moira-workflow derive", () => {
  test("prints the annotated Quick Task as blocks with transitions, returns and no diagnostics", () => {
    const output = renderWorkflowDerivation(bundled("quick-task"));
    expect(output.split("\n")[0]).toMatch(
      /^PROCESS Quick Task v[\d.]+: 7 blocks, 13 transitions, 6 returns, 0 diagnostics$/,
    );
    expect(output).toContain("BLOCK 3. plan-review — Independent plan review");
    expect(output).toContain("RETURN → plan-review (Independent plan review): recheck the plan");
    expect(output).toContain("ends when: An independent review finds no remaining blockers.");
    expect(output).toContain("NEXT → execute (Execute plan steps): user approved the plan");
    expect(output).toContain(
      "NEXT → execute (Execute plan steps): autonomous work after clean review",
    );
    expect(output).toMatch(
      /RETURN → verify \(Final review\): result rechecked\s+cause: .+\s+ends when: .+\s+edges: rework\.success/,
    );
    expect(output).toMatch(
      /RETURN → plan-approval \(Plan approval\): plan no longer fits\s+cause: .+\s+ends when: .+\s+edges: rework\.replan/,
    );
    expect(output).toContain("edges: repair-plan.success");
    expect(output.trim().endsWith("DIAGNOSTICS: none")).toBe(true);
  });

  test("prints every diagnostic of a flow whose annotation is incomplete", () => {
    const workflow = reviewProcess();
    delete workflow.nodes.find((node) => node.id === "start")!.progressNodeId;
    for (const node of workflow.nodes) {
      if (node.progressNodeId === "check") node.progressNodeId = "work";
    }
    const output = renderWorkflowDerivation(workflow);
    expect(output).toContain("DIAGNOSTICS");
    expect(output).toMatch(/unowned-node node=start: Node 'start' must declare progressNodeId/);
    expect(output).toMatch(/empty-block block=/);
  });

  test("says when a workflow has no block view", () => {
    const workflow = reviewProcess();
    delete workflow.progress;
    expect(renderWorkflowDerivation(workflow)).toMatch(/no progress definition/);
  });

  test("is deterministic for the same workflow", () => {
    expect(renderWorkflowDerivation(reviewProcess())).toBe(
      renderWorkflowDerivation(reviewProcess()),
    );
  });
});
