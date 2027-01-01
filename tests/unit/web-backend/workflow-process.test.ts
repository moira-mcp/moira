import { describe, expect, test } from "@jest/globals";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { buildWorkflowProcessResponse } from "../../../packages/web-backend/src/services/workflow-process.js";
import { renderWorkflowDerivation } from "../../../packages/workflow-cli/src/workflow-derive.js";
import { formatProcessProjection } from "../../../packages/workflow-cli/src/workflow-derive.js";
import { reviewProcess } from "../../fixtures/review-process.js";
import { systemCatalogGraph } from "../../helpers/catalog-graphs.js";

function bundled(slug: string): WorkflowGraph {
  return systemCatalogGraph(slug, "public");
}

describe("GET /api/workflows/:id/process response", () => {
  test("serves the same derivation the CLI prints for the same workflow", () => {
    const workflow = bundled("software-development-flow");
    const response = buildWorkflowProcessResponse("wf-1", workflow);
    expect(response.workflowId).toBe("wf-1");
    expect(response.version).toBe(workflow.metadata.version);
    expect(response.process?.blocks).toHaveLength(14);
    expect(response.process?.diagnostics).toEqual([]);
    expect(formatProcessProjection(workflow, response.process!)).toBe(
      renderWorkflowDerivation(workflow),
    );
  });

  test("carries diagnostics for a workflow that violates the contract", () => {
    const workflow = reviewProcess();
    delete workflow.nodes.find((node) => node.id === "verify")!.progressNodeId;
    const response = buildWorkflowProcessResponse("wf-2", workflow);
    expect(response.process?.diagnostics.some((d) => d.code === "unowned-node")).toBe(true);
  });

  test("returns a null process for a workflow without progress", () => {
    const workflow = reviewProcess();
    delete workflow.progress;
    expect(buildWorkflowProcessResponse("wf-3", workflow).process).toBeNull();
  });
});
