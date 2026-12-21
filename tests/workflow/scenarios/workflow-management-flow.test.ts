/** Authored routing and process projection contracts for workflow-management-flow. */

import { blockStatuses, deriveProcess } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases, runCase } from "../../helpers/simulation-cases.js";

const workflow = catalogGraph("workflow-management-flow");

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
    expect(sharedBy("teleport-revise-process", "reassess-design-contract")).toHaveLength(1);
    // Both reviews share final approval and escalation. The light repair shares escalation.
    const reviews = ["review-workflow-minimum", "review-workflow-quality"];
    expect(sharedBy(...reviews)).toHaveLength(2);
    expect(sharedBy(...reviews, "fix-light-review-findings")).toHaveLength(1);
    expect(
      sharedBy(
        "ask-upload",
        "save-workflow-to-target",
        "reconcile-upload",
        "handle-upload-error",
        "notify-upload-not-saving",
        "notify-upload-skipped",
      ),
    ).toHaveLength(1);
    expect(
      sharedBy("gather-workflow-requirements", "approve-structure", "revise-create-requirements"),
    ).toHaveLength(1);
    expect(
      sharedBy("gather-edit-requirements", "present-edit-plan", "revise-edit-requirements"),
    ).toHaveLength(1);
  });

  test("only interactive gates and the edit requirements owner accept a lowering request", () => {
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
      "present-edit-plan",
      "user-final-review",
    ]);
  });

  test("the process view skips design for simple work and restores it after escalation", async () => {
    const { cases } = loadCases("tests/workflow/cases/workflow-management-flow.yaml");
    const statusesOf = async (id: string) => {
      const result = await runCase(
        workflow,
        cases.find((item) => item.id === id)!,
      );
      expect(result.error).toBeUndefined();
      // These completed paths contain neither jumps nor rejections. Count each
      // submitted answer once, without its preceding open wait.
      const visits = result.visits
        .filter((visit) => !visit.waited)
        .map((visit, seq) => ({ ...visit, seq }));
      return blockStatuses(
        deriveProcess(workflow)!,
        new Map(workflow.nodes.map((node) => [node.id, node.type])),
        { status: "completed", currentNodeId: "end", waitingForInputNodeId: null },
        visits,
      );
    };
    const simple = await statusesOf("simple-create");
    expect(simple.get("design")?.status).toBe("skipped");
    expect(simple.get("review")?.status).toBe("done");
    const simpleEdit = await statusesOf("simple-edit");
    expect(simpleEdit.get("design")?.status).toBe("skipped");
    expect(simpleEdit.get("build")?.status).toBe("done");
    expect(simpleEdit.get("review")?.status).toBe("done");
    const raised = await statusesOf("raise-create");
    expect(raised.get("design")?.status).not.toBe("skipped");
    expect(raised.get("design")?.visits).toBeGreaterThan(0);
  });
});
