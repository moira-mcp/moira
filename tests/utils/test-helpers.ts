import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@mcp-moira/workflow-engine";

export const TEST_WORKFLOWS_PATH = fileURLToPath(new URL("../workflows/", import.meta.url));
export const TEST_USER_ID = "test-user-123";

export class TestUtils {
  static createTestContext(
    variables: Record<string, unknown> = {},
    userId = "test-user-123",
  ): ExecutionContext {
    return {
      variables,
      nodeStates: {},
      executionId: "test-execution-id",
      workflowId: "test-workflow",
      userId,
    };
  }

  static createSimpleWorkflow(id = "test-workflow") {
    return {
      id,
      metadata: {
        name: "Test Workflow",
        version: "1.0.0",
        description: "Test workflow for unit testing",
      },
      nodes: [
        {
          type: "start",
          id: "start",
          connections: { default: "test-action" },
        },
        {
          type: "agent-directive",
          id: "test-action",
          directive: "Perform test action",
          completionCondition: "Action completed",
          connections: { success: "end" },
        },
        {
          type: "end",
          id: "end",
        },
      ],
    };
  }
}
