/**
 * The steps where the standard flows wait for a person's decision, held as a list confirmed by
 * reading each directive. A step marked or unmarked by accident, a changed `notify`, a lost `when`
 * or reminder, all show up here as a difference from that list. The list says where the flows
 * wait; whether each `when` is right is shown by the flows' scenario runs, which read the stored
 * mark in both modes.
 */

import { describe, expect, test } from "@jest/globals";
import { readWorkflowCatalog } from "@mcp-moira/shared";
import {
  ConditionBuilder,
  GraphValidator,
  isAgentDirectiveNode,
  type AgentDirectiveNode,
  type HumanGate,
  type StructuredCondition,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { systemCatalogGraph } from "../helpers/catalog-graphs.js";

/** Interactive-only: the step waits for the person unless the run is autonomous. */
const INTERACTIVE: StructuredCondition = {
  operator: "neq",
  left: { contextPath: "operating_mode" },
  right: "autonomous",
};

const { and, or, equals, not, exists } = ConditionBuilder;

// An explicit false reopens the choice. Only a run without the current decision
// falls back to the evidence used to calculate a 7.3.1 wait.
const OPEN_AUDIT_CHOICE = and(
  INTERACTIVE,
  or(
    equals({ contextPath: "audit_predecided" }, false),
    and(
      not(exists("audit_predecided")),
      {
        operator: "neq",
        left: { contextPath: "gather-edit-requirements.audit_predecided" },
        right: true,
      },
      not(exists("ask-full-antipattern-audit.full_antipattern_audit")),
      { operator: "neq", left: { contextPath: "revision_base" }, right: "audit" },
    ),
  ),
);

type Gate = [nodeId: string, notify: "auto" | "off", when: StructuredCondition | "always"];

/**
 * Every gate, with how the person is told first and when the step waits for them. Each has a
 * one-day reminder. `auto` is kept for a step no flow message precedes; every other step is
 * announced by the flow's own message, which carries what the person decides on.
 */
const APPROVED: Record<string, Gate[]> = {
  "quick-task": [
    ["present-plan", "off", "always"],
    ["present-to-user", "off", "always"],
  ],
  "robust-task": [
    ["approve-plan", "off", "always"],
    ["ask-retry-decision", "off", INTERACTIVE],
    ["ask-plan-review-limit", "off", INTERACTIVE],
    ["ask-final-review-limit", "off", INTERACTIVE],
  ],
  "software-development-flow": [
    ["confirm-requirements", "auto", "always"],
    ["approve-plan", "off", "always"],
    ["review-plan-unit-with-user", "off", "always"],
    ["report-and-accept-feature", "off", "always"],
    ["resolve-finalization-blocker", "off", INTERACTIVE],
    ["wait-for-health-state-change", "off", INTERACTIVE],
    ["wait-for-runtime-state-change", "off", INTERACTIVE],
    ["wait-for-expensive-state-change", "off", INTERACTIVE],
    ["wait-for-feature-state-change", "off", INTERACTIVE],
  ],
  "workflow-management-flow": [
    ["approve-structure", "off", "always"],
    ["present-edit-plan", "off", "always"],
    ["user-final-review", "off", "always"],
    ["ask-full-antipattern-audit", "off", OPEN_AUDIT_CHOICE],
    [
      "ask-upload",
      "off",
      and(INTERACTIVE, {
        operator: "neq",
        left: { contextPath: "user-final-review.delivery_predecided" },
        right: true,
      }),
    ],
    ["handle-upload-error", "off", INTERACTIVE],
  ],
  // The checklist runs its items without asking anyone.
  "todo-list": [],
};

function gatesOf(workflow: WorkflowGraph): Gate[] {
  return workflow.nodes.flatMap((node) => {
    if (!isAgentDirectiveNode(node) || !node.humanGate) return [];
    const gate: HumanGate = node.humanGate;
    expect([node.id, gate.remindAfter]).toEqual([node.id, "1d"]);
    expect([node.id, (gate.label ?? "").trim().length > 0]).toEqual([node.id, true]);
    return [[node.id, gate.notify ?? "auto", gate.when ?? "always"] as Gate];
  });
}

describe("the standard flows' human gates", () => {
  test.each(Object.keys(APPROVED))("%s marks exactly the approved steps", (slug) => {
    const byId = (gates: Gate[]) => [...gates].sort(([a], [b]) => a.localeCompare(b));
    expect(byId(gatesOf(systemCatalogGraph(slug)))).toEqual(byId(APPROVED[slug]));
  });

  test("SDF checks existing closure authority before raising an unanswered question", () => {
    const closure = systemCatalogGraph("software-development-flow").nodes.find(
      (node) => node.id === "approve-current-unit-closure",
    ) as AgentDirectiveNode;
    expect(closure.humanGate).toBeUndefined();
    expect(closure.directive).toContain("Apply a prior decision only if the same attempt");
    expect(closure.directive).toContain("Use execution action await-user once");
  });

  test("the audit asks about repairs only after its own work and a check of contact authority", () => {
    // Marked, the step would read «waiting for you» through the whole audit; its directive has the
    // agent check authority before raising a wait at the end of the audit.
    const audit = systemCatalogGraph("workflow-management-flow").nodes.find(
      (node) => node.id === "audit-complete-workflow",
    ) as AgentDirectiveNode;
    expect(audit.humanGate).toBeUndefined();
    expect(audit.directive).toContain(
      '{{workspace_path}}/reference/waiting.md → Authorized waiting and program notices. Use execution({ action: "await-user", executionId, question, options }) only as authorized.',
    );
  });

  test("no bundled flow tells the person twice about one wait", async () => {
    const validator = new GraphValidator();
    const doubled: string[] = [];
    for (const entry of readWorkflowCatalog()) {
      const result = await validator.validateUnified(entry.graph as unknown as WorkflowGraph);
      for (const issue of result.issues) {
        if (issue.message.includes("gate-notified-twice"))
          doubled.push(`${entry.slug}: ${issue.nodeId}`);
      }
    }
    expect(doubled).toEqual([]);
  });
});
