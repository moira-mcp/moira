import type { WorkflowGraph } from "@mcp-moira/workflow-engine/types";

/** Both states are explicit so an editor defect cannot construct its own expected result. */
export function choiceProcess(withChoice = true): WorkflowGraph & { id: string } {
  return {
    id: "edit-choice",
    metadata: { name: "Check a result", version: "1.0.0", description: "Exercise choice editing" },
    progress: {
      nodes: [{ id: "review", label: "Review", content: { summary: "Check the result" } }],
    },
    nodes: [
      {
        type: "start",
        id: "start",
        progressNodeId: "review",
        connections: { default: "check-result" },
      },
      {
        id: "check-result",
        type: "agent-directive",
        progressNodeId: "review",
        directive: "Compare the result",
        completionCondition: "Checked",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: withChoice
            ? {
                matches: {
                  type: "string",
                  enum: ["yes", "no"],
                  description: "Does the result match?",
                },
              }
            : {},
          required: withChoice ? ["matches"] : [],
        },
        connections: withChoice ? { success: "report", no: "explain-gap" } : { success: "report" },
        ...(withChoice
          ? {
              cases: [
                {
                  when: {
                    operator: "eq" as const,
                    left: { contextPath: "check-result.matches" },
                    right: "no",
                  },
                  output: "no",
                },
              ],
              connectionLabels: { success: "yes — it matches", no: "no — something is missing" },
            }
          : {}),
      },
      { type: "end", id: "report", progressNodeId: "review" },
      { type: "end", id: "explain-gap", progressNodeId: "review" },
    ],
  };
}
