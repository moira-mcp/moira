import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { randomUUID } from "node:crypto";
import {
  callMCPTool,
  callMCPToolRaw,
  createAuthenticatedMCPClient,
  createTestUserViaApi,
  requireMCPResponseId,
  startWorkflowExecutionState,
} from "../utils/mcp-auth.js";
import { getTestBaseUrl } from "../utils/test-config.js";

describe("Execution metadata through a fresh MCP client", () => {
  let client: Client;
  let other: Client;
  let cleanup: () => Promise<void>;
  let cleanupOther: () => Promise<void>;
  let workflowId: string;

  beforeAll(async () => {
    const owner = await createAuthenticatedMCPClient();
    const otherEmail = `task-identity-other-${randomUUID()}@example.test`;
    const otherPassword = "Task-Identity-Other1!";
    await createTestUserViaApi(getTestBaseUrl(), otherEmail, otherPassword, "Other task owner");
    const stranger = await createAuthenticatedMCPClient({
      email: otherEmail,
      password: otherPassword,
    });
    client = owner.client;
    other = stranger.client;
    cleanup = owner.cleanup;
    cleanupOther = stranger.cleanup;
    const ownerUser = await callMCPTool(client, "execution", { action: "user" });
    const strangerUser = await callMCPTool(other, "execution", { action: "user" });
    expect(strangerUser.email).toBe(otherEmail);
    expect(strangerUser.email).not.toBe(ownerUser.email);
    const created = await callMCPTool(client, "workflow", {
      action: "create",
      workflow: {
        metadata: {
          name: "Identity source without progress",
          version: "1.0.0",
          description: "An ordinary waiting execution with no authored process view",
        },
        nodes: [
          { type: "start", id: "start", connections: { default: "work" } },
          {
            type: "agent-directive",
            id: "work",
            directive: "Report the result",
            completionCondition: "Result reported",
            inputSchema: {
              type: "object",
              properties: { result: { type: "string" } },
              required: ["result"],
            },
            connections: { success: "end" },
          },
          { type: "end", id: "end" },
        ],
      },
    });
    expect(created).toHaveProperty("success", true);
    workflowId = created.workflowId;
  });

  afterAll(async () => {
    await cleanupOther?.();
    await cleanup?.();
  });

  test("publishes the guarded rename action in the accepted session catalog", async () => {
    const session = (await client.listTools()).tools.find((tool) => tool.name === "execution");
    expect(session).toBeDefined();
    const branches = (
      session!.inputSchema as unknown as {
        anyOf: Array<{ properties: Record<string, { const?: string }> }>;
      }
    ).anyOf;
    const properties = branches.find(
      (branch) => branch.properties.action.const === "update-task-title",
    )!.properties;
    expect(properties).toHaveProperty("taskTitle");
    expect(properties).toHaveProperty("expectedTaskIdentityRevision");
  });

  test("renames independently of notes, returns graphless identity and preserves the presented step", async () => {
    const running = await startWorkflowExecutionState(client, workflowId, {
      note: "Arbitrary diagnostic note",
    });
    const context = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    expect(context.taskTitle).toBe("Identity source without progress");
    const renamed = await callMCPTool(client, "execution", {
      action: "update-task-title",
      executionId: running.processId,
      taskTitle: "  Implement task naming  ",
      expectedRevision: context.revision,
      expectedTaskIdentityRevision: context.metadataRevisions.taskIdentity,
    });
    expect(renamed).toMatchObject({
      changed: true,
      revision: context.revision,
      taskIdentity: { title: "Implement task naming" },
    });
    const beforeNoop = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    const noop = await callMCPTool(client, "execution", {
      action: "update-task-title",
      executionId: running.processId,
      taskTitle: "Implement task naming",
      expectedRevision: context.revision,
      expectedTaskIdentityRevision: renamed.taskIdentityRevision,
    });
    expect(noop).toMatchObject({ changed: false, taskIdentity: renamed.taskIdentity });
    const afterNoop = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    expect(afterNoop.metadataRevisions).toEqual(beforeNoop.metadataRevisions);
    expect(afterNoop.updatedAt).toBe(beforeNoop.updatedAt);
    await callMCPTool(client, "execution", {
      action: "update-note",
      executionId: running.processId,
      note: "A different arbitrary note",
    });
    const progress = await callMCPTool(client, "execution", {
      action: "progress",
      executionId: running.processId,
    });
    expect(progress).toMatchObject({
      source: "metadata",
      taskTitle: "Implement task naming",
      taskIdentityRevision: renamed.taskIdentityRevision,
      executionRevision: context.revision,
    });
    expect(progress).not.toHaveProperty("process");
    expect(progress).not.toHaveProperty("nodes");
    const afterNote = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    expect(afterNote.note).toBe("A different arbitrary note");
    expect(afterNote.taskIdentity).toEqual(renamed.taskIdentity);
    const unrelated = await callMCPToolRaw(client, "execution", {
      action: "step",
      processId: running.processId,
      attemptId: randomUUID(),
      input: { result: "done" },
    });
    expect(unrelated).toContain("ATTEMPT_INVALID_OR_EXPIRED");
    const stillWaiting = await callMCPTool<string>(client, "execution", {
      action: "current_step",
      executionId: running.processId,
    });
    expect(requireMCPResponseId(stillWaiting, "Step attempt")).toBe(running.attemptId);
    const result = await callMCPToolRaw(client, "execution", {
      action: "step",
      processId: running.processId,
      attemptId: running.attemptId,
      input: { result: "done" },
    });
    expect(result).toContain("Process ID:");
    const completed = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    expect(completed.status).toBe("completed");
    expect(completed.taskIdentity).toEqual(renamed.taskIdentity);
  });

  test("refuses another user's rename without changing the owned execution", async () => {
    const running = await startWorkflowExecutionState(client, workflowId);
    const context = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    const refused = await callMCPToolRaw(other, "execution", {
      action: "update-task-title",
      executionId: running.processId,
      taskTitle: "Unauthorized title",
      expectedRevision: context.revision,
      expectedTaskIdentityRevision: context.metadataRevisions.taskIdentity,
    });
    expect(refused).toContain("Execution must belong to the authenticated user");
    const unchanged = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    expect(unchanged.taskIdentity).toBeNull();
    expect(unchanged.metadataRevisions).toEqual(context.metadataRevisions);
  });

  test("refuses a rename after the execution completes", async () => {
    const running = await startWorkflowExecutionState(client, workflowId);
    await callMCPToolRaw(client, "execution", {
      action: "step",
      processId: running.processId,
      attemptId: running.attemptId,
      input: { result: "done" },
    });
    const context = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    const refused = await callMCPToolRaw(client, "execution", {
      action: "update-task-title",
      executionId: running.processId,
      taskTitle: "Late title",
      expectedRevision: context.revision,
      expectedTaskIdentityRevision: context.metadataRevisions.taskIdentity,
    });
    expect(refused).toMatch(/running|active|terminal|finished/i);
    const unchanged = await callMCPTool(client, "execution", {
      action: "execution_context",
      executionId: running.processId,
    });
    expect(unchanged.status).toBe("completed");
    expect(unchanged.taskIdentity).toBeNull();
  });

  async function prepareTags(tags: string[], note: string) {
    const prepared = await callMCPToolRaw(client, "execution", {
      action: "prepare",
      workflowId,
      parentExecutionId: "none",
      note,
      tags,
    });
    return { action: "execute", startAttemptId: requireMCPResponseId(prepared, "Start attempt") };
  }

  test("editing tags preserves both receipts and the presented step", async () => {
    const start = await prepareTags(["  alpha  ", "alpha", "beta"], "Independent note");
    const receipt = await callMCPToolRaw(client, "execution", start);
    const executionId = requireMCPResponseId(receipt, "Process");
    const step = {
      action: "step",
      processId: executionId,
      attemptId: requireMCPResponseId(receipt, "Step attempt"),
      input: { result: "done" },
    };
    const context = { action: "execution_context", executionId };
    const before = await callMCPTool(client, "execution", { ...context, metadataOnly: true });
    expect(before.tags).toEqual(["alpha", "beta"]);
    const edit = {
      action: "update-tags",
      executionId,
      expectedRevision: before.revision,
      expectedTagsRevision: before.metadataRevisions.tags,
      tags: ["alpha", "review"],
    };
    expect(await callMCPToolRaw(other, "execution", edit)).toMatch(/must belong|access denied/i);
    const changed = await callMCPTool(client, "execution", edit);
    expect(changed).toMatchObject({ changed: true, tags: edit.tags, revision: before.revision });
    expect(await callMCPToolRaw(client, "execution", start)).toBe(receipt);
    const done = await callMCPToolRaw(client, "execution", step);
    expect(await callMCPToolRaw(client, "execution", step)).toBe(done);
    const after = await callMCPTool(client, "execution", context);
    expect(after).toMatchObject({
      status: "completed",
      tags: edit.tags,
      metadataRevisions: { tags: changed.tagsRevision },
      note: "Independent note",
    });
    expect(
      await callMCPTool(client, "execution", {
        ...edit,
        expectedRevision: after.revision,
        expectedTagsRevision: changed.tagsRevision,
        tags: [],
      }),
    ).toMatchObject({ changed: true, tags: [] });
  });

  test("exact project and team tags intersect before paging, even when every note names the project", async () => {
    const project = `Project ${randomUUID()}`;
    const team = 'R&D, "50%_готово"';
    const note = `Report on ${project}`;
    const runs: string[] = [];
    try {
      for (const tags of [
        [team, project],
        [project],
        [project + "-next", team],
        [project.toLowerCase(), team],
      ]) {
        const response = await callMCPToolRaw(client, "execution", await prepareTags(tags, note));
        runs.push(requireMCPResponseId(response, "Process"));
      }
      const filter = {
        action: "executions",
        workflowId,
        tags: [project, team],
        search: note,
        limit: 1,
      };
      expect(await callMCPTool(client, "execution", filter)).toMatchObject({
        total: 1,
        executions: [{ executionId: runs[0], tags: [team, project] }],
      });
      expect(await callMCPTool(client, "execution", { ...filter, offset: 1 })).toEqual({
        total: 1,
        executions: [],
      });
      expect(await callMCPTool(other, "execution", filter)).toEqual({ total: 0, executions: [] });
      expect(await callMCPTool(client, "execution", { ...filter, tags: [project] })).toMatchObject({
        total: 2,
      });
      expect(await callMCPTool(client, "execution", { ...filter, tags: [] })).toMatchObject({
        total: 4,
      });
      expect(await callMCPTool(client, "execution", { ...filter, status: ["completed"] })).toEqual({
        total: 0,
        executions: [],
      });
    } finally {
      for (const executionId of runs) {
        const header = await callMCPTool(client, "execution", {
          action: "execution_context",
          executionId,
          metadataOnly: true,
        });
        expect(
          await callMCPTool(client, "execution", {
            action: "stop-execution",
            executionId,
            expectedRevision: header.revision,
            reason: "Test complete",
          }),
        ).toMatchObject({ stopped: true });
      }
    }
  });
});
