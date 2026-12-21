import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { randomUUID } from "node:crypto";
import {
  advanceWorkflowExecution,
  callMCPTool,
  createAuthenticatedMCPClient,
  createTestUserViaApi,
  formatSessionCookie,
  signInUser,
  startWorkflowExecutionState,
} from "../utils/mcp-auth.js";
import { getAdminCredentials, getTestBaseUrl } from "../utils/test-config.js";

const baseUrl = getTestBaseUrl();

interface ExecutionDetail {
  revision: number;
  updatedAt: number;
  taskTitle: string;
  taskIdentity: { title: string; changedAt: number; changeId: string } | null;
  tags: string[];
  canActOnExecution: boolean;
  canEditTags: boolean;
  metadataRevisions: { taskIdentity: string; tags: string };
}

describe("execution metadata HTTP boundary and mutation audit", () => {
  let client: Client;
  let cleanup: () => Promise<void>;
  let cookie: string;
  let otherCookie: string;
  let workflowId: string;
  const other = {
    email: `title-http-other-${randomUUID()}@example.test`,
    password: "Title-Http-Other1!",
  };

  beforeAll(async () => {
    const credentials = getAdminCredentials();
    cookie = formatSessionCookie(
      baseUrl,
      await signInUser(baseUrl, credentials.email, credentials.password),
    );
    const authenticated = await createAuthenticatedMCPClient(credentials);
    client = authenticated.client;
    cleanup = authenticated.cleanup;
    await createTestUserViaApi(baseUrl, other.email, other.password, "Other task owner");
    otherCookie = formatSessionCookie(
      baseUrl,
      await signInUser(baseUrl, other.email, other.password),
    );
    workflowId = await createWorkflow(client);
  });

  async function createWorkflow(owner: Client): Promise<string> {
    const created = await callMCPTool(owner, "workflow", {
      action: "create",
      workflow: {
        metadata: {
          name: "HTTP task naming",
          version: "1.0.0",
          description: "An ordinary waiting execution for transport boundary checks",
        },
        nodes: [
          { type: "start", id: "start", connections: { default: "work" } },
          {
            type: "agent-directive",
            id: "work",
            directive: "Perform the task",
            completionCondition: "Task performed",
            connections: { success: "end" },
          },
          { type: "end", id: "end" },
        ],
      },
    });
    expect(created).toHaveProperty("success", true);
    return created.workflowId;
  }

  afterAll(async () => {
    await cleanup?.();
  });

  async function detail(executionId: string, sessionCookie = cookie): Promise<ExecutionDetail> {
    const response = await fetch(`${baseUrl}/api/executions/${executionId}`, {
      headers: { Cookie: sessionCookie },
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: { execution: ExecutionDetail } }).data.execution;
  }

  function putMetadata(
    executionId: string,
    field: "task-title" | "tags",
    body: unknown,
    sessionCookie = cookie,
  ): Promise<Response> {
    return fetch(`${baseUrl}/api/executions/${executionId}/${field}`, {
      method: "PUT",
      headers: { Cookie: sessionCookie, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("a finished run accepts its owner's tags only with current step and tag revisions", async () => {
    const run = await startWorkflowExecutionState(client, workflowId);
    const before = await detail(run.processId);
    await advanceWorkflowExecution(client, run, {});
    const finished = await detail(run.processId);
    expect(finished).toMatchObject({ displayStatus: "completed", canEditTags: true, tags: [] });
    const request = {
      tags: ["Project"],
      expectedRevision: finished.revision,
      expectedTagsRevision: finished.metadataRevisions.tags,
    };
    const write = (body: unknown) => putMetadata(run.processId, "tags", body);
    expect((await write({ ...request, expectedTagsRevision: undefined })).status).toBe(400);
    expect((await write({ ...request, tags: [" "] })).status).toBe(400);
    expect((await write({ ...request, expectedRevision: before.revision })).status).toBe(409);
    const saved = await write(request);
    expect(saved.status).toBe(200);
    const { data } = (await saved.json()) as { data: { tagsRevision: string } };
    expect((await write({ ...request, tags: ["Lost edit"] })).status).toBe(409);
    expect(await detail(run.processId)).toMatchObject({
      revision: finished.revision,
      tags: request.tags,
      metadataRevisions: { tags: data.tagsRevision },
    });
    const clear = await write({ ...request, expectedTagsRevision: data.tagsRevision, tags: [] });
    expect(clear.status).toBe(200);
    expect((await detail(run.processId)).tags).toEqual([]);
  });

  test("an administrator can inspect another owner's tags without gaining write access", async () => {
    const owner = await createAuthenticatedMCPClient(other);
    try {
      const id = await createWorkflow(owner.client);
      const run = await startWorkflowExecutionState(owner.client, id);
      await advanceWorkflowExecution(owner.client, run, {});
      const before = await detail(run.processId, otherCookie);
      expect(before).toMatchObject({ canActOnExecution: true, canEditTags: true });
      const request = {
        tags: ["Owner tag"],
        expectedRevision: before.revision,
        expectedTagsRevision: before.metadataRevisions.tags,
      };
      expect((await putMetadata(run.processId, "tags", request, otherCookie)).status).toBe(200);
      const inspected = await detail(run.processId);
      expect(inspected).toMatchObject({
        tags: request.tags,
        canActOnExecution: false,
        canEditTags: false,
      });
      const denied = await putMetadata(run.processId, "tags", {
        tags: [],
        expectedRevision: inspected.revision,
        expectedTagsRevision: inspected.metadataRevisions.tags,
      });
      expect(denied.status).toBe(403);
      expect((await detail(run.processId, otherCookie)).tags).toEqual(request.tags);
    } finally {
      await owner.cleanup();
    }
  });

  test("repeated tag parameters preserve punctuation and restrict rows and totals to visible matches", async () => {
    const run = await startWorkflowExecutionState(client, workflowId);
    const before = await detail(run.processId);
    const tags = [`Project ${randomUUID()}`, 'QA, R&D + "50%_готово"'];
    const write = await putMetadata(run.processId, "tags", {
      tags,
      expectedRevision: before.revision,
      expectedTagsRevision: before.metadataRevisions.tags,
    });
    await advanceWorkflowExecution(client, run, {});
    expect(write.status).toBe(200);
    const list = async (selected: string[], sessionCookie = cookie) => {
      const query = new URLSearchParams();
      for (const tag of selected) query.append("tag", tag);
      const response = await fetch(`${baseUrl}/api/executions?${query}`, {
        headers: { Cookie: sessionCookie },
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: unknown }).data;
    };
    expect(await list(tags)).toMatchObject({
      total: 1,
      executions: [{ executionId: run.processId, tags }],
    });
    expect(await list(tags, otherCookie)).toMatchObject({ total: 0, executions: [] });
    expect(await list([tags[0], "QA"])).toMatchObject({ total: 0, executions: [] });
    expect(await list([tags[0].toLowerCase(), tags[1]])).toMatchObject({
      total: 0,
      executions: [],
    });
    for (const invalid of ["tag=QA&tag=", "tag[bad]=QA"]) {
      const response = await fetch(`${baseUrl}/api/executions?${invalid}`, {
        headers: { Cookie: cookie },
      });
      expect(response.status).toBe(400);
    }
  });

  test("rejects malformed guards, foreign writes and stale identical titles without changing state", async () => {
    const { processId } = await startWorkflowExecutionState(client, workflowId);
    const before = await detail(processId);
    for (const body of [
      { taskTitle: "Named task" },
      {
        taskTitle: "Named task",
        expectedRevision: 0.5,
        expectedTaskIdentityRevision: before.metadataRevisions.taskIdentity,
      },
      {
        taskTitle: ["Named task"],
        expectedRevision: before.revision,
        expectedTaskIdentityRevision: before.metadataRevisions.taskIdentity,
      },
    ]) {
      expect((await putMetadata(processId, "task-title", body)).status).toBe(400);
    }
    const request = {
      taskTitle: "Named task",
      expectedRevision: before.revision,
      expectedTaskIdentityRevision: before.metadataRevisions.taskIdentity,
    };
    const foreign = await putMetadata(processId, "task-title", request, otherCookie);
    expect(foreign.status).toBe(400);
    expect(await foreign.text()).toContain("Execution must belong to the authenticated user");
    expect((await detail(processId)).taskIdentity).toBeNull();
    expect((await putMetadata(processId, "task-title", request)).status).toBe(200);
    const named = await detail(processId);
    expect(named.taskTitle).toBe("Named task");
    expect((await putMetadata(processId, "task-title", request)).status).toBe(409);
    expect(await detail(processId)).toMatchObject({
      taskIdentity: named.taskIdentity,
      metadataRevisions: named.metadataRevisions,
      updatedAt: named.updatedAt,
    });
    const progress = await fetch(`${baseUrl}/api/executions/${processId}/progress`, {
      headers: { Cookie: cookie },
    });
    expect(progress.status).toBe(200);
    const projected = ((await progress.json()) as { data: Record<string, unknown> }).data;
    expect(projected).toMatchObject({ source: "metadata", taskTitle: "Named task" });
    expect(projected).not.toHaveProperty("process");
  });

  test.each(["HTTP", "MCP"] as const)(
    "%s records one audit entry for a rename and none for its normalized no-op",
    async (transport) => {
      const { processId } = await startWorkflowExecutionState(client, workflowId);
      const before = await detail(processId);
      const request = {
        taskTitle: "Audit task name",
        expectedRevision: before.revision,
        expectedTaskIdentityRevision: before.metadataRevisions.taskIdentity,
      };
      if (transport === "HTTP") {
        expect((await putMetadata(processId, "task-title", request)).status).toBe(200);
      } else {
        const result = await callMCPTool(client, "execution", {
          action: "update-task-title",
          executionId: processId,
          ...request,
        });
        expect(result.changed).toBe(true);
      }
      const named = await detail(processId);
      const repeated = {
        ...request,
        taskTitle: " Audit task name ",
        expectedTaskIdentityRevision: named.metadataRevisions.taskIdentity,
      };
      if (transport === "HTTP") {
        const response = await putMetadata(processId, "task-title", repeated);
        expect(response.status).toBe(200);
        expect(((await response.json()) as { data: { changed: boolean } }).data.changed).toBe(
          false,
        );
      } else {
        const result = await callMCPTool(client, "execution", {
          action: "update-task-title",
          executionId: processId,
          ...repeated,
        });
        expect(result.changed).toBe(false);
      }
      const audit = await fetch(
        `${baseUrl}/api/admin/audit-log?resource=execution&resourceId=${processId}&action=execution:update_context`,
        { headers: { Cookie: cookie } },
      );
      expect(audit.status).toBe(200);
      const entries = ((await audit.json()) as { data: { total: number; entries: unknown[] } })
        .data;
      expect(entries.total).toBe(1);
      expect(entries.entries).toHaveLength(1);
      expect((await detail(processId)).updatedAt).toBe(named.updatedAt);
    },
  );
});
