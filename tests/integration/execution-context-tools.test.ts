/**
 * Execution Context Tools Integration Tests
 * Tests persisted execution-context retrieval used by session inspection
 */

import { describe, test, expect, beforeAll, afterEach } from "@jest/globals";
import { DatabaseRepository } from "@mcp-moira/workflow-engine";
import type { WorkflowGraph, WorkflowExecution } from "@mcp-moira/workflow-engine";
import { randomUUID } from "node:crypto";

import { requestContext } from "../../packages/mcp-server/src/core/request-context.js";
import { MCPEngine } from "../../packages/mcp-server/src/core/mcp-engine.js";
import { invokeToolDefinition } from "../../packages/mcp-server/src/tools/tool-bindings.js";
import { getToolDefinition } from "../../packages/mcp-server/src/tools/tool-definitions.js";

const TEST_USER_ID = "test-user-exec-context";

describe("Execution Context Tools", () => {
  afterEach(() => MCPEngine.resetInstance());

  let repository: DatabaseRepository;
  let testWorkflowId: string;
  let testExecutionId: string;

  beforeAll(async () => {
    repository = new DatabaseRepository();

    // Create test user
    const { getDatabase, user, getWorkflowService } = await import("@mcp-moira/shared");
    const db = getDatabase();
    const now = new Date().toISOString();

    try {
      await db.insert(user).values({
        id: TEST_USER_ID,
        email: `${TEST_USER_ID}@test.com`,
        name: "Exec Context Test User",
        handle: TEST_USER_ID,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      // User might already exist
    }

    // Create test workflow
    const testWorkflow: WorkflowGraph = {
      id: "test-workflow-exec-context",
      metadata: {
        name: "Test Execution Context Workflow",
        version: "1.0.0",
        description: "Workflow for testing execution context tools",
      },
      nodes: [
        { type: "start", id: "start", connections: { default: "task" } },
        {
          type: "agent-directive",
          id: "task",
          directive: "Test task with input: {{testVar}}",
          completionCondition: "Task completed",
          inputSchema: {
            type: "object",
            properties: { result: { type: "string" } },
            required: ["result"],
          },
          connections: { success: "end" },
        },
        { type: "end", id: "end", finalOutput: ["result"] },
      ],
    };

    // Use WorkflowService to get the generated UUID
    const workflowService = getWorkflowService();
    const saveResult = await workflowService.save({
      graph: testWorkflow,
      userId: TEST_USER_ID,
      visibility: "private",
    });
    testWorkflowId = saveResult.id;

    // Generate UUID for execution
    testExecutionId = randomUUID();

    // Create test execution in running state (Issue #386: "waiting" merged into "running")
    const testExecution: WorkflowExecution = {
      revision: 0,
      executionId: testExecutionId,
      workflowId: testWorkflowId,
      userId: TEST_USER_ID,
      currentNodeId: "task",
      waitingForInputNodeId: "task",
      globalContext: {
        variables: { testVar: "initial value", anotherVar: 123 },
        nodeStates: { task: { visited: true } },
        executionId: testExecutionId,
        workflowId: testWorkflowId,
        userId: TEST_USER_ID,
      },
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await repository.saveExecution(testExecution);
  });

  test("get_execution_context returns full execution state", async () => {
    const execution = await repository.getExecution(testExecutionId);

    expect(execution).toBeDefined();
    expect(execution!.executionId).toBe(testExecutionId);
    expect(execution!.status).toBe("running");
    expect(execution!.currentNodeId).toBe("task");
    expect(execution!.globalContext.variables.testVar).toBe("initial value");
    expect(execution!.globalContext.variables.anotherVar).toBe(123);
  });

  async function call(action: string, executionId: string, options = {}, userId = TEST_USER_ID) {
    const result = await requestContext.run({ userId }, () =>
      invokeToolDefinition(getToolDefinition("execution"), { action, executionId, ...options }),
    );
    const part = result.content[0];
    if (part?.type !== "text") throw new Error("Expected an execution response");
    return part.text;
  }

  test("management reads protect the same mutations without returning the working context", async () => {
    const run = (await repository.getExecution(testExecutionId))!;
    const id = randomUUID();
    await repository.saveExecution({
      ...run,
      executionId: id,
      globalContext: { ...run.globalContext, executionId: id },
      note: "private background",
    });
    const read = async () =>
      JSON.parse(await call("execution_context", id, { metadataOnly: true }));
    const before = await read();
    expect(before).toMatchObject({
      executionId: id,
      currentNodeId: "task",
      parentExecutionId: null,
      taskIdentity: null,
      stopCapability: { available: true },
    });
    expect(before).not.toHaveProperty("context");
    expect(before).not.toHaveProperty("errors");
    expect(before).not.toHaveProperty("note");
    expect(before).not.toHaveProperty("metadataRevisions.context");
    const rename = {
      expectedRevision: before.revision,
      expectedTaskIdentityRevision: before.metadataRevisions.taskIdentity,
      taskTitle: "Review the draft",
    };
    expect(JSON.parse(await call("update-task-title", id, rename))).toMatchObject({
      changed: true,
    });
    expect(await call("update-task-title", id, { ...rename, taskTitle: "Stale" })).toContain(
      "task identity changed",
    );
    const link = {
      expectedRevision: before.revision,
      expectedParentRevision: before.metadataRevisions.parent,
      parentExecutionId: testExecutionId,
    };
    expect(JSON.parse(await call("set-parent", id, link))).toMatchObject({
      parentExecutionId: testExecutionId,
    });
    const current = await read();
    expect(current.taskIdentity.title).toBe(rename.taskTitle);
    expect(current.parentExecutionId).toBe(testExecutionId);
    const full = JSON.parse(await call("execution_context", id));
    expect(full.context).toMatchObject({
      variables: { testVar: "initial value" },
      nodeStates: { task: { visited: true } },
    });
    expect(full.metadataRevisions).toMatchObject(current.metadataRevisions);
    expect(
      JSON.parse(
        await call("stop-execution", id, {
          expectedRevision: current.revision,
          reason: "Review withdrawn",
        }),
      ),
    ).toMatchObject({ stopped: true });
    expect((await read()).stopCapability.available).toBe(false);
  });

  test("compact reads still verify the caller's access", async () => {
    const response = await call(
      "execution_context",
      testExecutionId,
      { metadataOnly: true },
      randomUUID(),
    );
    expect(response).toContain("Access denied");
    expect(response).not.toContain("initial value");
  });

  test("execution in non-waiting state can still be retrieved", async () => {
    // Create completed execution with a new UUID
    const completedExecutionId = randomUUID();
    const completedExecution: WorkflowExecution = {
      revision: 0,
      executionId: completedExecutionId,
      workflowId: testWorkflowId,
      userId: TEST_USER_ID,
      currentNodeId: "end",
      waitingForInputNodeId: null,
      globalContext: {
        variables: { result: "done" },
        nodeStates: {},
        executionId: completedExecutionId,
        workflowId: testWorkflowId,
        userId: TEST_USER_ID,
      },
      status: "completed",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: Date.now(),
    };

    await repository.saveExecution(completedExecution);

    const retrieved = await repository.getExecution(completedExecutionId);
    expect(retrieved).toBeDefined();
    expect(retrieved!.status).toBe("completed");
  });
});
