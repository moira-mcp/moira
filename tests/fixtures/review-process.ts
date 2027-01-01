import type { WorkflowGraph } from "@mcp-moira/workflow-engine/types";

/** A small synthetic process: two blocks, one forward edge, one explained return. */
export function reviewProcess(): WorkflowGraph {
  return {
    id: "review-example",
    metadata: { name: "Synthetic", version: "1.0.0", description: "Check completed work" },
    variableRegistry: {
      progress_work_outcome: { type: "string", description: "Work outcome" },
    },
    progress: {
      nodes: [
        {
          id: "work",
          label: "Work",
          content: { summary: "Do the work", outcome: "{{progress_work_outcome}}" },
        },
        { id: "check", label: "Check", content: { summary: "Check the work" } },
      ],
    },
    nodes: [
      { id: "start", type: "start", progressNodeId: "work", connections: { default: "do" } },
      {
        id: "do",
        type: "agent-directive",
        progressNodeId: "work",
        directive: "Do",
        completionCondition: "Done",
        inputSchema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          globalInputs: ["progress_work_outcome"],
        },
        connections: { success: "verify" },
        connectionLabels: { success: "work done" },
      },
      {
        id: "verify",
        type: "condition",
        progressNodeId: "check",
        cases: [
          { when: { operator: "eq", left: { contextPath: "do.ok" }, right: true }, output: "true" },
        ],
        connections: { true: "end", default: "do" },
        connectionLabels: {
          default: {
            label: "check failed",
            cycle: { cause: "The check found a problem", exit: "The check passes" },
          },
        },
      },
      { id: "end", type: "end", progressNodeId: "check" },
    ],
  };
}
