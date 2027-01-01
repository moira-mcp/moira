import { afterAll, afterEach, beforeAll, expect, jest, test } from "@jest/globals";
import { memoryContainer } from "../../fixtures/runtime.js";
import { getDatabase, closeDatabase } from "@mcp-moira/shared";
import {
  CommunicationChannelOwnerUnavailableError,
  InMemoryRepository,
} from "@mcp-moira/workflow-engine";
import { runWithMCPContext } from "../../../packages/mcp-server/src/core/request-context.js";
import { getSessionInfo } from "../../../packages/mcp-server/src/tools/get-session-info.js";
import { invokeToolDefinition } from "../../../packages/mcp-server/src/tools/tool-bindings.js";
import { TOOL_DEFINITIONS } from "../../../packages/mcp-server/src/tools/tool-definitions.js";
import { reviewProcess } from "../../fixtures/review-process.js";
import { communicationDeviceId } from "../../fixtures/communication-owner.js";

const originalDbPath = process.env.DB_PATH;
beforeAll(() => {
  closeDatabase();
  process.env.DB_PATH = ":memory:";
});
afterAll(() => {
  closeDatabase();
  if (originalDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = originalDbPath;
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function setup(failure: Error) {
  const graph = reviewProcess();
  const run = {
    executionId: "image-test",
    userId: "test-user",
    workflowId: graph.id!,
    currentNodeId: "do",
    waitingForInputNodeId: "do",
    status: "running" as const,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    globalContext: {
      variables: {},
      nodeStates: {},
      workflowId: graph.id!,
      executionId: "image-test",
      userId: "test-user",
    },
  };
  const repository = new InMemoryRepository();
  await repository.saveWorkflow(graph, run.userId);
  await repository.saveExecution(run);
  const tools = memoryContainer(getDatabase()).register("repository", repository).resolve("tools");
  jest.spyOn(tools.workflow.progressImages, "mint").mockRejectedValue(failure);
  return { run, tools };
}

test("progress mint preserves the unavailable owner code through the real MCP binding", async () => {
  const { run, tools } = await setup(new CommunicationChannelOwnerUnavailableError());
  const input = {
    action: "progress-image-token" as const,
    executionId: run.executionId,
    device_id: communicationDeviceId,
  };
  const definition = TOOL_DEFINITIONS.find((tool) => tool.name === "execution")!;
  const result = await runWithMCPContext({ userId: run.userId }, () =>
    invokeToolDefinition(definition, input, tools),
  );
  expect(result).toMatchObject({
    isError: true,
    structuredContent: {
      success: false,
      code: "COMMUNICATION_OWNER_UNAVAILABLE",
      error: expect.stringContaining("Connect the paired controller"),
    },
    content: [{ type: "text", text: expect.stringContaining("COMMUNICATION_OWNER_UNAVAILABLE") }],
  });
});

test("an unexpected owner failure does not become a confirmed owner-unavailable refusal", async () => {
  const { run, tools } = await setup(
    Object.assign(new Error("private diagnostic /secret/owner"), {
      code: "COMMUNICATION_OWNER_UNAVAILABLE",
    }),
  );
  const result = await runWithMCPContext({ userId: run.userId }, () =>
    getSessionInfo(
      {
        action: "progress-image-token",
        executionId: run.executionId,
        device_id: communicationDeviceId,
      },
      tools,
    ),
  );
  expect(result).toEqual({ success: false, error: "Progress image could not be created" });
});
