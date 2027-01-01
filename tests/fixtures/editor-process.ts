import type { AgentDirectiveNode, WorkflowGraph } from "@mcp-moira/workflow-engine/types";

// Editor operations need references in text, conditions and links, a shared return
// target, and both internal and crossing edges. Keep these stable across catalog edits.
export function editorProcess(): WorkflowGraph & { id: string } {
  const blocks = ["scope", "plan", "plan-review", "plan-approval", "execute", "verify", "deliver"];
  const step = (
    id: string,
    progressNodeId: string,
    success: string,
    directive = id,
  ): AgentDirectiveNode => ({
    id,
    type: "agent-directive",
    progressNodeId,
    directive,
    completionCondition: "Checked",
    connections: { success },
  });
  const repeat = { label: "revise", cycle: { cause: "Needs changes", exit: "Approved" } };
  const when = { operator: "eq" as const, left: { contextPath: "plan-review.issues" }, right: 0 };
  return {
    id: "editor-example",
    metadata: { name: "Edit a plan", description: "Prepare and check a draft", version: "1.0.0" },
    variableRegistry: {
      current_plan_file: { type: "string", description: "File" },
      total_steps: { type: "number", description: "Steps" },
    },
    progress: {
      nodes: blocks.map((id, i) => ({
        id,
        label: id,
        content: { summary: "Work in " + id },
        ...(blocks[i + 1] ? { connections: { default: blocks[i + 1] } } : {}),
      })),
    },
    nodes: [
      {
        id: "start",
        type: "start",
        progressNodeId: "scope",
        connections: { default: "materialize-workspace" },
      },
      step("materialize-workspace", "scope", "get-task"),
      { ...step("get-task", "scope", "create-plan"), connectionLabels: { success: "Ready" } },
      { ...step("create-plan", "plan", "plan-review"), connectionLabels: { success: "Drafted" } },
      {
        ...step(
          "plan-review",
          "plan-review",
          "repair-plan",
          "Compare {{plan-review.file}} with {{plan-review.issues}}",
        ),
        cases: [{ when, output: "route-operating-mode-plan-approval" }],
        connections: {
          success: "repair-plan",
          "route-operating-mode-plan-approval": "route-operating-mode-plan-approval",
        },
        connectionLabels: { "route-operating-mode-plan-approval": "Reviewed" },
      },
      {
        ...step("repair-plan", "plan-review", "plan-review", "Fix {{plan-review.file}}"),
        connectionLabels: { success: repeat },
      },
      {
        ...step("present-plan", "plan-approval", "revise-plan", "Check {{plan-review.file}}"),
        cases: [
          {
            when: { ...when, left: { contextPath: "present-plan.accepted" }, right: true },
            output: "approved",
          },
        ],
        connections: { success: "revise-plan", approved: "check-steps-remaining" },
        connectionLabels: { approved: "Approved" },
      },
      {
        ...step("revise-plan", "plan-approval", "plan-review"),
        connectionLabels: { success: repeat },
      },
      {
        id: "check-steps-remaining",
        type: "condition",
        progressNodeId: "execute",
        cases: [{ when: { ...when, left: { contextPath: "total_steps" } }, output: "done" }],
        connections: { done: "final-review", default: "execute-step" },
        connectionLabels: { done: "Ready" },
      },
      step("execute-step", "execute", "close-completed-step"),
      {
        id: "close-completed-step",
        type: "expression",
        progressNodeId: "execute",
        expressions: ["total_steps = total_steps - 1"],
        connectionLabels: { default: repeat },
        connections: { default: "check-steps-remaining" },
      },
      {
        ...step("final-review", "verify", "present-to-user"),
        connectionLabels: { success: "Verified" },
      },
      {
        ...step("present-to-user", "deliver", "rework"),
        connections: { success: "rework", end: "end" },
      },
      {
        ...step("rework", "deliver", "end", "Revise {{present-to-user.decision}}"),
        connections: { success: "end", replan: "revise-plan" },
        connectionLabels: { replan: repeat },
      },
      { id: "end", type: "end", progressNodeId: "deliver" },
      {
        id: "route-operating-mode-plan-approval",
        type: "condition",
        progressNodeId: "plan-approval",
        cases: [{ when: { ...when, left: { contextPath: "total_steps" } }, output: "skip" }],
        connections: { default: "notify-plan-approval", skip: "check-steps-remaining" },
        connectionLabels: { skip: "No review needed" },
      },
      {
        id: "teleport-replan",
        type: "teleport",
        directive: "Revise the plan",
        completionCondition: "Revision requested",
        hint: "Return to planning",
        progressNodeId: "plan-approval",
        connections: { success: "revise-plan" },
      },
      {
        id: "notify-plan-approval",
        type: "user-notification",
        message: "Ready",
        progressNodeId: "plan-approval",
        connections: { default: "present-plan" },
      },
    ],
  };
}
