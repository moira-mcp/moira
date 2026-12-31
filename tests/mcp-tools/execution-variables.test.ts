import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import { withoutMoment } from "../utils/progress-moment.js";
import {
  callMCPTool,
  callMCPToolRaw,
  createAuthenticatedMCPClient,
  createTestUserViaApi,
  startWorkflowExecution,
} from "../utils/mcp-auth.js";
import { signInUser } from "../utils/mcp-auth.js";
import { getAdminCredentials, getTestBaseUrl, getTestFetchUrl } from "../utils/test-config.js";
import { randomUUID } from "node:crypto";

describe("runtime execution variables", () => {
  let client: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"];
  let cleanup: () => Promise<void>;
  let executionId: string;
  let cookie: string;
  let foreignClient: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"];
  let foreignCleanup: () => Promise<void>;
  let foreignCookie: string;

  beforeAll(async () => {
    const authenticated = await createAuthenticatedMCPClient();
    client = authenticated.client;
    cleanup = authenticated.cleanup;
    const credentials = getAdminCredentials();
    const creation = await callMCPToolRaw(client, "workflow", {
      action: "create",
      overwrite: true,
      workflow: {
        metadata: {
          name: "Runtime Variable Test",
          version: "1.0.0",
          description: "Runtime variable policy",
        },
        variableRegistry: {
          editable_value: {
            type: "string",
            description: "Editable value",
            enum: ["old", "new"],
            default: "old",
          },
          denied_value: { type: "string", description: "Denied value", default: "old" },
          unset_value: { type: "number", description: "Unset number" },
          object_value: {
            type: "object",
            description: "Nested object",
            properties: {
              count: { type: "number" },
              sibling: { type: "string" },
            },
            required: ["count", "sibling"],
            additionalProperties: false,
            default: { count: 1, sibling: "keep" },
          },
        },
        runtimePolicy: {
          externalVariableWrites: {
            editable_value: { allowedNodeIds: ["task"] },
            denied_value: { allowedNodeIds: ["other"] },
            object_value: { allowedNodeIds: ["task"] },
          },
        },
        progress: {
          title: "Runtime progress",
          nodes: [
            {
              id: "first",
              label: "First",
              content: { summary: "Wait for the first step" },
              connections: { default: "second" },
            },
            {
              id: "second",
              label: "Second",
              content: { summary: "Do the other step" },
              connections: { default: "first" },
            },
          ],
        },
        nodes: [
          { id: "start", type: "start", progressNodeId: "first", connections: { default: "task" } },
          {
            id: "task",
            type: "agent-directive",
            progressNodeId: "first",
            directive: "Wait",
            completionCondition: "Done",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            connections: { success: "other" },
            connectionLabels: { success: "task done" },
          },
          {
            id: "other",
            type: "agent-directive",
            progressNodeId: "second",
            directive: "Other",
            completionCondition: "Done",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            connections: { success: "end" },
          },
          { id: "end", type: "end", progressNodeId: "second" },
        ],
      },
    });
    if (creation.includes("Error:")) throw new Error(`Workflow creation failed: ${creation}`);
    const edited = await callMCPTool<any>(client, "workflow", {
      action: "edit",
      workflowId: "runtime-variable-test",
      changes: {
        progress: {
          title: "Edited runtime progress",
          nodes: [
            {
              id: "first",
              label: "First",
              content: { summary: "Wait for the first step" },
              connections: { default: "second" },
            },
            {
              id: "second",
              label: "Second",
              content: { summary: "Do the other step" },
              connections: { default: "first" },
            },
          ],
        },
      },
    });
    expect(edited).toMatchObject({ success: true, validation: { valid: true } });
    const started = await startWorkflowExecution(client, "runtime-variable-test", {
      skipTelegramCheck: true,
    });
    const id = started.match(/Process ID: ([a-f0-9-]+)/)?.[1];
    if (!id) throw new Error(`Process ID missing: ${started}`);
    executionId = id;

    const foreignEmail = `runtime-variable-foreign-${randomUUID()}@example.com`;
    const foreignPassword = "TestPass123!";
    const foreignUser = await createTestUserViaApi(
      getTestFetchUrl(),
      foreignEmail,
      foreignPassword,
      "Runtime Variable Foreign User",
      true,
    );
    // User creation/verification obtains its own admin session. Refresh the long-lived cookie after
    // that helper completes so this suite never keeps an older session across admin setup calls.
    cookie = await signInUser(getTestFetchUrl(), credentials.email, credentials.password);
    const featuresResponse = await fetch(`${getTestFetchUrl()}/api/features`);
    expect(featuresResponse.status).toBe(200);
    const features = (await featuresResponse.json()) as {
      data: { features: { accountApproval: boolean } };
    };
    if (features.data.features.accountApproval) {
      const approval = await fetch(
        `${getTestFetchUrl()}/api/admin/users/${foreignUser.userId}/approve`,
        {
          method: "POST",
          headers: { Cookie: `better-auth.session_token=${cookie}` },
        },
      );
      expect(approval.status).toBe(200);
    }
    const foreignAuthenticated = await createAuthenticatedMCPClient({
      email: foreignEmail,
      password: foreignPassword,
    });
    foreignClient = foreignAuthenticated.client;
    foreignCleanup = foreignAuthenticated.cleanup;
    foreignCookie = await signInUser(getTestFetchUrl(), foreignEmail, foreignPassword);
  });

  afterAll(async () => {
    await foreignCleanup();
    await cleanup();
  });

  test("filters effective editability and schema-valid mutation without exposing denied globals", async () => {
    const queried = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["editable_value", "denied_value", "unset_value", "missing"],
      types: ["string", "number"],
    });
    expect(queried.unknownNames).toEqual(["missing"]);
    expect(queried.variables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "editable_value",
          editable: true,
          value: "old",
          writePhase: "current",
          externalWritePolicy: { allowedNodeIds: ["task"] },
        }),
        expect.objectContaining({
          name: "denied_value",
          editable: false,
          denialReason: "phase_denied",
        }),
        expect.objectContaining({ name: "unset_value", hasValue: false }),
      ]),
    );
    const currentPhase = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["editable_value", "denied_value"],
      writePhase: "current",
    });
    expect(currentPhase.variables).toEqual([
      expect.objectContaining({ name: "editable_value", writePhase: "current" }),
    ]);
    expect(currentPhase.appliedFilters).toMatchObject({ writePhase: "current" });
    const otherPhase = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["editable_value", "denied_value", "unset_value"],
      writePhase: "other",
    });
    expect(otherPhase.variables).toEqual([
      expect.objectContaining({ name: "denied_value", writePhase: "other" }),
    ]);
    const falseRuntimeFilters = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["editable_value", "denied_value", "unset_value"],
      editable: false,
      hasValue: false,
    });
    expect(falseRuntimeFilters.variables).toEqual([
      expect.objectContaining({ name: "unset_value", editable: false, hasValue: false }),
    ]);
    expect(falseRuntimeFilters.appliedFilters).toMatchObject({ editable: false, hasValue: false });
    const changed = await callMCPTool<any>(client, "execution", {
      action: "set-variable",
      executionId,
      variableName: "editable_value",
      variableValue: "new",
      expectedRevision: queried.revision,
      expectedContextRevision: queried.contextRevision,
    });
    expect(changed).toMatchObject({ name: "editable_value", value: "new" });
    expect(changed.revision).toBe(queried.revision);
    expect(changed.contextRevision).not.toBe(queried.contextRevision);
    const denied = await callMCPToolRaw(client, "execution", {
      action: "set-variable",
      executionId,
      variableName: "denied_value",
      variableValue: "new",
      expectedRevision: changed.revision,
      expectedContextRevision: changed.contextRevision,
    });
    expect(denied).toContain("not externally editable");
    const invalid = await callMCPToolRaw(client, "execution", {
      action: "set-variable",
      executionId,
      variableName: "editable_value",
      variableValue: "invalid",
      expectedRevision: changed.revision,
      expectedContextRevision: changed.contextRevision,
    });
    expect(invalid).toContain("Invalid declared variable");
    const httpQuery = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/variables?names=editable_value,denied_value,unset_value,missing&types=string&editable=true&hasValue=true&writePhase=current`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    const httpData = (await httpQuery.json()) as {
      data: {
        variables: Array<{ name: string }>;
        unknownNames: string[];
        revision: number;
        contextRevision: string;
      };
    };
    expect(httpData.data).toMatchObject({ unknownNames: ["missing"] });
    expect(httpData.data.variables).toEqual([expect.objectContaining({ name: "editable_value" })]);
    const unfilteredHttpQuery = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/variables`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    const unfilteredHttpData = (await unfilteredHttpQuery.json()) as {
      data: { variables: Array<{ name: string }> };
    };
    expect(unfilteredHttpData.data.variables.map((variable) => variable.name)).toEqual([
      "denied_value",
      "editable_value",
      "object_value",
      "unset_value",
    ]);
    const httpSet = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/variables/editable_value`,
      {
        method: "PUT",
        headers: {
          Cookie: `better-auth.session_token=${cookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          value: "old",
          expectedRevision: httpData.data.revision,
          expectedContextRevision: httpData.data.contextRevision,
        }),
      },
    );
    expect(httpSet.status).toBe(200);
    const httpSetData = (await httpSet.json()) as {
      data: { revision: number; contextRevision: string };
    };
    expect(httpSetData.data.revision).toBe(httpData.data.revision);
    const stale = await callMCPToolRaw(client, "execution", {
      action: "set-variable",
      executionId,
      variableName: "editable_value",
      variableValue: "new",
      expectedRevision: httpData.data.revision,
      expectedContextRevision: httpData.data.contextRevision,
    });
    expect(stale).toContain("stale");

    const contextBeforePath = await callMCPTool<any>(client, "execution", {
      action: "execution_context",
      executionId,
    });
    const pathSet = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/context`, {
      method: "PUT",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        variablePath: ["object_value", "count"],
        value: 2,
        expectedRevision: httpSetData.data.revision,
        expectedContextRevision: httpSetData.data.contextRevision,
      }),
    });
    expect(pathSet.status).toBe(200);
    expect(((await pathSet.clone().json()) as { data: { revision: number } }).data.revision).toBe(
      httpSetData.data.revision,
    );
    const afterPath = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["object_value"],
    });
    expect(afterPath.variables).toEqual([
      expect.objectContaining({ value: { count: 2, sibling: "keep" } }),
    ]);

    const deniedPath = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/context`, {
      method: "PUT",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        variablePath: ["denied_value"],
        value: "new",
        expectedRevision: afterPath.revision,
        expectedContextRevision: afterPath.contextRevision,
      }),
    });
    expect(deniedPath.status).toBe(400);
    const invalidPath = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/context`, {
      method: "PUT",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        variablePath: ["object_value", "count"],
        value: "not-a-number",
        expectedRevision: afterPath.revision,
        expectedContextRevision: afterPath.contextRevision,
      }),
    });
    expect(invalidPath.status).toBe(400);
    const stalePath = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/context`, {
      method: "PUT",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        variablePath: ["object_value", "count"],
        value: 3,
        expectedRevision: httpSetData.data.revision,
        expectedContextRevision: httpSetData.data.contextRevision,
      }),
    });
    expect(stalePath.status).toBe(409);
    const afterPathRejections = await callMCPTool<any>(client, "execution", {
      action: "execution_context",
      executionId,
    });
    expect(afterPathRejections.revision).toBe(afterPath.revision);
    expect(afterPathRejections.context.variables.object_value).toEqual({
      count: 2,
      sibling: "keep",
    });
    expect(afterPathRejections.context.nodeStates).toEqual(contextBeforePath.context.nodeStates);
    const legacy = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/context`, {
      method: "PUT",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nodeStates: { task: "fake" },
        expectedRevision: httpData.data.revision,
        expectedContextRevision: afterPath.contextRevision,
      }),
    });
    expect(legacy.status).toBe(400);

    const foreignQuery = await callMCPToolRaw(foreignClient, "execution", {
      action: "variables",
      executionId,
    });
    expect(foreignQuery).toContain("execution belongs to another user");
    const foreignSet = await callMCPToolRaw(foreignClient, "execution", {
      action: "set-variable",
      executionId,
      variableName: "editable_value",
      variableValue: "new",
      expectedRevision: afterPath.revision,
      expectedContextRevision: afterPath.contextRevision,
    });
    expect(foreignSet).toContain("execution belongs to another user");
    const foreignHttpQuery = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/variables`,
      { headers: { Cookie: `better-auth.session_token=${foreignCookie}` } },
    );
    expect(foreignHttpQuery.status).toBe(401);
    const foreignHttpSet = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/variables/editable_value`,
      {
        method: "PUT",
        headers: {
          Cookie: `better-auth.session_token=${foreignCookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          value: "new",
          expectedRevision: afterPath.revision,
          expectedContextRevision: afterPath.contextRevision,
        }),
      },
    );
    expect(foreignHttpSet.status).toBe(401);
    const foreignLegacyPath = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/context`,
      {
        method: "PUT",
        headers: {
          Cookie: `better-auth.session_token=${foreignCookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          variablePath: ["object_value", "count"],
          value: 3,
          expectedRevision: afterPath.revision,
          expectedContextRevision: afterPath.contextRevision,
        }),
      },
    );
    expect(foreignLegacyPath.status).toBe(401);
    const afterForeignAttempts = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["editable_value", "object_value"],
    });
    expect(afterForeignAttempts.revision).toBe(afterPath.revision);
    expect(afterForeignAttempts.variables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "editable_value", value: "old" }),
        expect.objectContaining({ name: "object_value", value: { count: 2, sibling: "keep" } }),
      ]),
    );

    const foreignOwnedWorkflow = await callMCPTool<any>(foreignClient, "workflow", {
      action: "create",
      workflow: {
        metadata: {
          name: `Foreign Owned Runtime Policy ${randomUUID()}`,
          version: "1.0.0",
          description: "Proves administrator inspection grants no mutation authority",
        },
        variableRegistry: {
          settings: {
            type: "object",
            description: "Foreign settings",
            properties: { count: { type: "number" } },
            required: ["count"],
            additionalProperties: false,
            default: { count: 1 },
          },
        },
        runtimePolicy: {
          externalVariableWrites: { settings: { allowedNodeIds: ["task"] } },
        },
        progress: {
          nodes: [{ id: "work", label: "Foreign work", content: { summary: "Foreign work" } }],
        },
        nodes: [
          { id: "start", type: "start", progressNodeId: "work", connections: { default: "task" } },
          {
            id: "task",
            type: "agent-directive",
            progressNodeId: "work",
            directive: "Wait",
            completionCondition: "Done",
            connections: { success: "end" },
          },
          { id: "end", type: "end", progressNodeId: "work" },
        ],
      },
    });
    const foreignStarted = await startWorkflowExecution(
      foreignClient,
      foreignOwnedWorkflow.workflowId,
      { skipTelegramCheck: true },
    );
    const foreignExecutionId = foreignStarted.match(/Process ID: ([a-f0-9-]+)/)?.[1];
    expect(foreignExecutionId).toBeDefined();
    const foreignOwnedBefore = await callMCPTool<any>(foreignClient, "execution", {
      action: "variables",
      executionId: foreignExecutionId,
      names: ["settings"],
    });
    const adminRead = await fetch(`${getTestBaseUrl()}/api/executions/${foreignExecutionId}`, {
      headers: { Cookie: `better-auth.session_token=${cookie}` },
    });
    expect(adminRead.status).toBe(200);
    const adminProgress = await fetch(
      `${getTestBaseUrl()}/api/executions/${foreignExecutionId}/progress`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    expect(adminProgress.status).toBe(200);
    expect(await adminProgress.json()).toMatchObject({
      data: { activeNodeId: "work", nodes: [{ id: "work", state: "current" }] },
    });
    const adminMutation = await fetch(
      `${getTestBaseUrl()}/api/executions/${foreignExecutionId}/context`,
      {
        method: "PUT",
        headers: {
          Cookie: `better-auth.session_token=${cookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          variablePath: ["settings", "count"],
          value: 2,
          expectedRevision: foreignOwnedBefore.revision,
        }),
      },
    );
    expect(adminMutation.status).toBe(401);
    const foreignOwnedAfter = await callMCPTool<any>(foreignClient, "execution", {
      action: "variables",
      executionId: foreignExecutionId,
      names: ["settings"],
    });
    expect(foreignOwnedAfter.revision).toBe(foreignOwnedBefore.revision);
    expect(foreignOwnedAfter.variables).toEqual([
      expect.objectContaining({ name: "settings", value: { count: 1 } }),
    ]);
    const definition = await callMCPTool<any>(client, "workflow", {
      action: "list-variables",
      workflowId: "runtime-variable-test",
      variableNames: ["editable_value", "missing"],
      variableTypes: ["string"],
      hasDefault: true,
      externallyWritable: true,
    });
    expect(definition.variables).toEqual([
      expect.objectContaining({ name: "editable_value", externallyWritable: true }),
    ]);
    expect(definition.unknownNames).toEqual(["missing"]);
    expect(definition.appliedFilters).toMatchObject({ hasDefault: true, externallyWritable: true });
    const falseDefinition = await callMCPTool<any>(client, "workflow", {
      action: "list-variables",
      workflowId: "runtime-variable-test",
      variableNames: ["editable_value", "denied_value", "unset_value"],
      hasDefault: false,
      externallyWritable: false,
    });
    expect(falseDefinition.variables).toEqual([
      expect.objectContaining({ name: "unset_value", externallyWritable: false }),
    ]);
    expect(falseDefinition.appliedFilters).toMatchObject({
      hasDefault: false,
      externallyWritable: false,
    });
    const definitionHttp = await fetch(
      `${getTestBaseUrl()}/api/workflows/runtime-variable-test/variables?names=editable_value,missing&types=string&hasDefault=true&externallyWritable=true`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    const definitionHttpData = (await definitionHttp.json()) as {
      data: {
        variables: Array<{ name: string; externalWritePolicy: unknown }>;
        unknownNames: string[];
        appliedFilters: Record<string, unknown>;
      };
    };
    expect(definitionHttpData.data.variables).toEqual([
      expect.objectContaining({
        name: "editable_value",
        externalWritePolicy: { allowedNodeIds: ["task"] },
      }),
    ]);
    expect(definitionHttpData.data.unknownNames).toEqual(["missing"]);
    expect(definitionHttpData.data.appliedFilters).toEqual({
      names: ["editable_value", "missing"],
      search: "",
      types: ["string"],
      hasDefault: true,
      externallyWritable: true,
    });
    const falseDefinitionHttp = await fetch(
      `${getTestBaseUrl()}/api/workflows/runtime-variable-test/variables?names=editable_value,denied_value,unset_value&hasDefault=false&externallyWritable=false`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    const falseDefinitionHttpData = (await falseDefinitionHttp.json()) as {
      data: { variables: Array<{ name: string }>; appliedFilters: Record<string, unknown> };
    };
    expect(falseDefinitionHttpData.data.variables).toEqual([
      expect.objectContaining({ name: "unset_value" }),
    ]);
    expect(falseDefinitionHttpData.data.appliedFilters).toEqual({
      names: ["editable_value", "denied_value", "unset_value"],
      search: "",
      types: [],
      hasDefault: false,
      externallyWritable: false,
    });
    const auditResponse = await fetch(
      `${getTestBaseUrl()}/api/admin/audit-log?action=execution%3Aupdate_context&resourceId=${executionId}&limit=20`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    const auditData = (await auditResponse.json()) as {
      data: { entries: Array<{ metadata?: string; changes?: string | null }> };
    };
    const metadata = JSON.stringify(auditData.data.entries.map((entry) => entry.metadata));
    expect(metadata).toContain("variableName");
    expect(metadata).not.toContain('"old"');
    expect(metadata).not.toContain('"new"');
    const pathAudit = auditData.data.entries.find((entry) =>
      entry.metadata?.includes("set-variable-path"),
    );
    expect(pathAudit?.metadata).toContain("object_value.count");
    expect(pathAudit?.changes ?? null).toBeNull();
  });

  test("validator rejects external-write policies for undeclared variables and non-agent nodes", async () => {
    const result = await callMCPTool<any>(client, "workflow", {
      action: "validate",
      workflow: {
        metadata: { name: "Invalid Policy", version: "1.0.0", description: "Invalid" },
        variableRegistry: {},
        runtimePolicy: { externalVariableWrites: { missing: { allowedNodeIds: ["start"] } } },
        nodes: [
          { id: "start", type: "start", connections: { default: "end" } },
          { id: "end", type: "end" },
        ],
      },
    });
    expect(result.valid).toBe(false);
    const messages = result.errors.map((error: { message: string }) => error.message).join(" ");
    expect(messages).toContain("undeclared variable");
    expect(messages).toContain("agent-directive");
  });

  test("projects owner-scoped progress consistently through session and HTTP", async () => {
    const sessionProgress = await callMCPTool<any>(client, "execution", {
      action: "progress",
      executionId,
    });
    expect(sessionProgress).toMatchObject({
      title: "Edited runtime progress",
      activeNodeId: "first",
      workflowVersion: "1.0.0",
      routeRecorded: true,
      source: "trace",
    });
    expect(sessionProgress.nodes).toEqual([
      expect.objectContaining({
        id: "first",
        state: "current",
        status: "waiting",
        focusNodeId: "task",
        currentNodeId: "task",
      }),
      expect.objectContaining({
        id: "second",
        state: "pending",
        status: "pending",
        focusNodeId: "other",
      }),
    ]);
    // The route the server recorded through start and step: the start node exited, the task
    // waits; the earlier set-variable calls appear as adjustments by the agent on that wait.
    type RouteEntry = {
      nodeId: string;
      exitKey: string | null;
      adjusted?: boolean;
      actor?: { role: string; userId: string };
      changed: string[];
    };
    const route = sessionProgress.route as RouteEntry[];
    expect(
      route.filter((entry) => !entry.adjusted).map((entry) => `${entry.nodeId}:${entry.exitKey}`),
    ).toEqual(["start:default", "task:null"]);
    const adjustments = route.filter((entry) => entry.adjusted);
    expect(adjustments.length).toBeGreaterThan(0);
    for (const entry of adjustments) {
      expect(entry).toMatchObject({ nodeId: "task", exitKey: null });
      expect(["agent", "user"]).toContain(entry.actor?.role);
      expect(entry.changed.length).toBeGreaterThan(0);
    }
    // Both adjustment paths ran above: the MCP set-variable action (agent) and the HTTP route (user).
    expect(new Set(adjustments.map((entry) => entry.actor?.role))).toEqual(
      new Set(["agent", "user"]),
    );
    const editable = sessionProgress.variables.find(
      (variable: { name: string }) => variable.name === "editable_value",
    );
    expect(editable).toMatchObject({ adjusted: true });
    expect(editable.history.at(-1)).toMatchObject({ nodeId: "task", adjusted: true });

    // The run carries the version it started on, and both surfaces attach the typical durations
    // of that version — with this run left out of its own sample.
    expect(sessionProgress.executionWorkflowVersion).toBe("1.0.0");
    expect(sessionProgress.statistics).toMatchObject({
      workflowVersion: "1.0.0",
      sampledRuns: 0,
      blocks: expect.arrayContaining([expect.objectContaining({ blockId: "first" })]),
    });
    expect(typeof sessionProgress.projectedAt).toBe("number");
    for (const node of sessionProgress.nodes) {
      // The block the run waits on has a timed open pass; blocks not reached have none.
      expect(node.timing).toMatchObject(
        node.id === "first"
          ? { recorded: true, passes: [expect.objectContaining({ nodeId: "task", open: true })] }
          : { recorded: false, passes: [], totalMs: null, currentMs: null },
      );
      expect(node.list).toBeNull();
    }

    const httpResponse = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/progress`, {
      headers: { Cookie: `better-auth.session_token=${cookie}` },
    });
    expect(httpResponse.status).toBe(200);
    const httpBody = (await httpResponse.json()) as { data: Record<string, unknown> };
    // Open passes are measured to the moment of projection, so the two projections differ only
    // there; everything recorded is identical.
    expect(withoutMoment(httpBody.data)).toEqual(withoutMoment(sessionProgress));

    const statisticsResponse = await fetch(
      `${getTestBaseUrl()}/api/workflows/runtime-variable-test/statistics?version=1.0.0`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    expect(statisticsResponse.status).toBe(200);
    const statisticsBody = (await statisticsResponse.json()) as { data: Record<string, unknown> };
    // Only completed runs are sampled, so this waiting run is in neither sample; the workflow
    // route answers for the caller's own runs of that version.
    expect(statisticsBody.data).toMatchObject({
      workflowVersion: "1.0.0",
      sampledRuns: 0,
      versionNotRecorded: 0,
    });

    const denied = await fetch(`${getTestBaseUrl()}/api/executions/${executionId}/progress`, {
      headers: { Cookie: `better-auth.session_token=${foreignCookie}` },
    });
    expect(denied.status).toBe(401);
    const deniedMcp = await callMCPToolRaw(foreignClient, "execution", {
      action: "progress",
      executionId,
    });
    expect(deniedMcp).toMatch(/access denied/i);

    await expect(
      callMCPToolRaw(client, "workflow", {
        action: "create",
        workflow: {
          metadata: {
            name: `Invalid Dynamic Progress ${randomUUID()}`,
            version: "1.0.0",
            description: "Must be rejected instead of narrowed",
          },
          progress: {
            nodes: [
              {
                id: "work",
                label: "Work",
                content: { summary: "Work" },
                condition: { operator: "always" },
              },
            ],
          },
          nodes: [
            { id: "start", type: "start", connections: { default: "work" } },
            {
              id: "work",
              type: "agent-directive",
              progressNodeId: "work",
              directive: "Work",
              completionCondition: "Done",
              connections: { success: "end" },
            },
            { id: "end", type: "end" },
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: 400,
      message: expect.stringContaining(
        '"error":{"code":-32602,"message":"Invalid tool action parameters"}',
      ),
    });

    const invalidEditProgressDefinitions = [
      {
        title: "Must not persist progress state",
        currentNodeId: "first",
        nodes: [
          { id: "first", label: "First", content: { summary: "First" } },
          { id: "second", label: "Second", content: { summary: "Second" } },
        ],
      },
      {
        title: "Must not persist status",
        nodes: [
          { id: "first", label: "First", content: { summary: "First" }, status: "completed" },
          { id: "second", label: "Second", content: { summary: "Second" } },
        ],
      },
      {
        title: "Must not persist type",
        nodes: [
          { id: "first", label: "First", content: { summary: "First" }, type: "condition" },
          { id: "second", label: "Second", content: { summary: "Second" } },
        ],
      },
      {
        title: "Must not persist connection",
        nodes: [
          { id: "first", label: "First", content: { summary: "First" } },
          {
            id: "second",
            label: "Second",
            content: { summary: "Second" },
            connections: { default: "first", error: "first" },
          },
        ],
      },
    ];
    for (const progress of invalidEditProgressDefinitions) {
      await expect(
        callMCPToolRaw(client, "workflow", {
          action: "edit",
          workflowId: "runtime-variable-test",
          changes: { progress },
        }),
      ).rejects.toMatchObject({
        code: 400,
        message: expect.stringContaining(
          '"error":{"code":-32602,"message":"Invalid tool action parameters"}',
        ),
      });
    }
    expect(
      await callMCPTool<any>(client, "execution", { action: "progress", executionId }),
    ).toMatchObject({ title: "Edited runtime progress", activeNodeId: "first" });

    const noProgressWorkflowName = `No Progress ${randomUUID()}`;
    const noProgressWorkflow = await callMCPTool<any>(client, "workflow", {
      action: "create",
      workflow: {
        metadata: {
          name: noProgressWorkflowName,
          version: "1.0.0",
          description: "Completed execution without authored progress",
        },
        nodes: [
          { id: "start", type: "start", connections: { default: "end" } },
          { id: "end", type: "end" },
        ],
      },
    });
    const noProgressStarted = await startWorkflowExecution(client, noProgressWorkflow.workflowId, {
      skipTelegramCheck: true,
    });
    const noProgressExecutionId = noProgressStarted.match(/Process ID: ([a-f0-9-]+)/)?.[1];
    expect(noProgressExecutionId).toBeDefined();
    const noProgressContext = await callMCPTool<any>(client, "execution", {
      action: "execution_context",
      executionId: noProgressExecutionId,
    });
    const noProgressMetadata = await callMCPTool<Record<string, unknown>>(client, "execution", {
      action: "progress",
      executionId: noProgressExecutionId,
    });
    expect(noProgressMetadata).toMatchObject({
      source: "metadata",
      executionId: noProgressExecutionId,
      workflowId: noProgressWorkflow.workflowId,
      workflowName: noProgressWorkflowName,
      workflowVersion: "1.0.0",
      executionWorkflowVersion: "1.0.0",
      executionRevision: noProgressContext.revision,
      executionStatus: "completed",
      taskTitle: noProgressWorkflowName,
      taskIdentity: null,
      taskIdentityRevision: noProgressContext.metadataRevisions.taskIdentity,
    });
    for (const field of ["process", "nodes", "route", "variables", "statistics"]) {
      expect(noProgressMetadata).not.toHaveProperty(field);
    }
    const noProgressHttp = await fetch(
      `${getTestBaseUrl()}/api/executions/${noProgressExecutionId}/progress`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    expect(noProgressHttp.status).toBe(200);
    const noProgressHttpBody = (await noProgressHttp.json()) as {
      data: Record<string, unknown>;
    };
    expect(noProgressHttpBody.data).toEqual(noProgressMetadata);

    const imageGrant = await callMCPTool<{ downloadUrl: string }>(client, "execution", {
      action: "progress-image-token",
      executionId,
      theme: "dark",
      viewportWidth: 720,
    });
    const imageUrl = new URL(new URL(imageGrant.downloadUrl).pathname, getTestBaseUrl());
    const image = await fetch(imageUrl);
    expect(image.status).toBe(200);
    expect(
      Buffer.from(await image.arrayBuffer())
        .subarray(0, 8)
        .toString("hex"),
    ).toBe("89504e470d0a1a0a");
    expect((await fetch(imageUrl)).status).toBe(401);

    const httpMint = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/progress-image-token`,
      {
        method: "POST",
        headers: {
          Cookie: `better-auth.session_token=${cookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ theme: "light", viewportWidth: 600 }),
      },
    );
    expect(httpMint.status).toBe(200);
    const { data: httpGrant } = (await httpMint.json()) as { data: { downloadUrl: string } };
    const foreignHttpMint = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/progress-image-token`,
      {
        method: "POST",
        headers: { Cookie: `better-auth.session_token=${foreignCookie}` },
      },
    );
    expect(foreignHttpMint.status).toBe(401);
    const invalidHttpMint = await fetch(
      `${getTestBaseUrl()}/api/executions/${executionId}/progress-image-token`,
      {
        method: "POST",
        headers: {
          Cookie: `better-auth.session_token=${cookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ theme: "sepia", viewportWidth: 12 }),
      },
    );
    expect(invalidHttpMint.status).toBe(400);
    const currentEditable = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId,
      names: ["editable_value"],
    });
    const currentContext = await callMCPTool<any>(client, "execution", {
      action: "execution_context",
      executionId,
    });
    await callMCPTool<any>(client, "execution", {
      action: "set-variable",
      executionId,
      variableName: "editable_value",
      variableValue: currentEditable.variables[0].value === "old" ? "new" : "old",
      expectedRevision: currentContext.revision,
      expectedContextRevision: currentEditable.contextRevision,
    });
    const changedContext = await callMCPTool<any>(client, "execution", {
      action: "execution_context",
      executionId,
    });
    expect(changedContext.context.variables.editable_value).not.toBe(
      currentContext.context.variables.editable_value,
    );
    expect(changedContext.metadataRevisions.context).not.toBe(
      currentContext.metadataRevisions.context,
    );
    const staleImage = await fetch(
      new URL(new URL(httpGrant.downloadUrl).pathname, getTestBaseUrl()),
    );
    expect(staleImage.status).toBe(401);
    expect(
      await callMCPToolRaw(foreignClient, "execution", {
        action: "progress-image-token",
        executionId,
      }),
    ).toMatch(/access denied/i);
  });

  test("HTTP definition authoring persists valid policy and reports invalid policy", async () => {
    const authoredId = `runtime-variable-http-${randomUUID()}`;
    const invalidId = `runtime-variable-http-invalid-${randomUUID()}`;
    const workflow = {
      metadata: {
        name: "HTTP Runtime Policy",
        version: "1.0.0",
        description: "HTTP-authored runtime policy",
      },
      variableRegistry: {
        choice: { type: "string", description: "Choice", enum: ["a", "b"] },
      },
      runtimePolicy: {
        externalVariableWrites: { choice: { allowedNodeIds: ["task"] } },
      },
      nodes: [
        { id: "start", type: "start", connections: { default: "task" } },
        {
          id: "task",
          type: "agent-directive",
          directive: "Choose",
          completionCondition: "Chosen",
          connections: { success: "end" },
        },
        { id: "end", type: "end" },
      ],
    };
    const authored = await fetch(`${getTestBaseUrl()}/api/workflows`, {
      method: "POST",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: authoredId,
        slug: authoredId,
        overwrite: true,
        workflow,
      }),
    });
    expect(authored.status).toBe(200);
    const authoredData = (await authored.json()) as { data: { validation: { valid: boolean } } };
    expect(authoredData.data.validation.valid).toBe(true);
    const reloaded = await fetch(
      `${getTestBaseUrl()}/api/workflows/${authoredId}/variables?names=choice&externallyWritable=true`,
      { headers: { Cookie: `better-auth.session_token=${cookie}` } },
    );
    const reloadedData = (await reloaded.json()) as {
      data: { variables: Array<{ name: string; externalWritePolicy: unknown }> };
    };
    expect(reloadedData.data.variables).toEqual([
      expect.objectContaining({
        name: "choice",
        externalWritePolicy: { allowedNodeIds: ["task"] },
      }),
    ]);

    const invalidAuthored = await fetch(`${getTestBaseUrl()}/api/workflows`, {
      method: "POST",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: invalidId,
        slug: invalidId,
        overwrite: true,
        workflow: {
          ...workflow,
          metadata: { ...workflow.metadata, name: "Invalid HTTP Runtime Policy" },
          runtimePolicy: {
            externalVariableWrites: { missing: { allowedNodeIds: ["start"] } },
          },
        },
      }),
    });
    expect(invalidAuthored.status).toBe(200);
    const invalidData = (await invalidAuthored.json()) as {
      data: { validation: { valid: boolean; errors: string[] } };
    };
    expect(invalidData.data.validation.valid).toBe(false);
    expect(invalidData.data.validation.errors.join(" ")).toContain("undeclared variable");
  });

  test("bundled SDF exposes every variable read-only without changing its development boundary", async () => {
    const started = await startWorkflowExecution(client, "moira/software-development-flow", {
      skipTelegramCheck: true,
    });
    const sdfExecutionId = started.match(/Process ID: ([a-f0-9-]+)/)?.[1];
    expect(sdfExecutionId).toBeDefined();
    const variables = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId: sdfExecutionId,
      names: [
        "visual_validation_preference",
        "vcs_commits_authorized",
        "progress_checkpoint_outcome",
        "current_step_index",
      ],
    });
    expect(variables.unknownNames).toEqual(["vcs_commits_authorized"]);
    expect(variables.variables).toHaveLength(3);
    expect(variables.variables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "visual_validation_preference",
          editable: false,
          denialReason: "policy_denied",
        }),
        expect.objectContaining({
          name: "progress_checkpoint_outcome",
          value: "Pending",
          editable: false,
          denialReason: "policy_denied",
        }),
        expect.objectContaining({
          name: "current_step_index",
          editable: false,
          denialReason: "policy_denied",
        }),
      ]),
    );
    const editable = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId: sdfExecutionId,
      editable: true,
    });
    expect(editable.variables).toEqual([]);
    const denied = await callMCPToolRaw(client, "execution", {
      action: "set-variable",
      executionId: sdfExecutionId,
      variableName: "visual_validation_preference",
      variableValue: "html_report",
      expectedRevision: variables.revision,
      expectedContextRevision: variables.contextRevision,
    });
    expect(denied).toContain("not externally editable");
    const after = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId: sdfExecutionId,
      names: ["visual_validation_preference"],
    });
    expect(after.revision).toBe(variables.revision);
    expect(after.variables).toEqual([
      expect.objectContaining({
        name: "visual_validation_preference",
        hasValue: false,
        editable: false,
      }),
    ]);

    const reminderState = await callMCPTool<any>(client, "execution", {
      action: "reminders",
      executionId: sdfExecutionId,
      reminderStatus: "active",
    });
    const reminderText = "Open the authorized release pull request after SDF completion";
    const addedReminder = await callMCPTool<any>(client, "execution", {
      action: "add-reminder",
      executionId: sdfExecutionId,
      reminderText,
      idempotencyKey: "sdf-authorized-release-pr",
      expectedRevision: reminderState.revision,
      expectedRemindersRevision: reminderState.remindersRevision,
    });
    expect(addedReminder).toMatchObject({
      changed: true,
      reminder: { text: reminderText, status: "active" },
    });
    const activeReminders = await callMCPTool<any>(client, "execution", {
      action: "reminders",
      executionId: sdfExecutionId,
      reminderStatus: "active",
    });
    expect(activeReminders.reminders).toEqual([
      expect.objectContaining({ text: reminderText, status: "active" }),
    ]);
    const authorityAfterReminder = await callMCPTool<any>(client, "execution", {
      action: "variables",
      executionId: sdfExecutionId,
      names: ["vcs_commits_authorized", "progress_checkpoint_outcome"],
    });
    expect(authorityAfterReminder.revision).toBe(addedReminder.revision);
    expect(authorityAfterReminder.unknownNames).toEqual(["vcs_commits_authorized"]);
    expect(authorityAfterReminder.variables).toEqual([
      expect.objectContaining({
        name: "progress_checkpoint_outcome",
        value: "Pending",
        editable: false,
      }),
    ]);
    const currentStep = await callMCPToolRaw(client, "execution", {
      action: "current_step",
      executionId: sdfExecutionId,
    });
    expect(currentStep).not.toContain(reminderText);

    // The reminders revision read before the add is now stale. The rejection changes nothing and
    // tells the agent to re-read and retry on its own instead of waiting for the user.
    const followUpText = "Push the branch after SDF completion";
    const staleAdd = await callMCPToolRaw(client, "execution", {
      action: "add-reminder",
      executionId: sdfExecutionId,
      reminderText: followUpText,
      idempotencyKey: "sdf-authorized-push",
      expectedRevision: reminderState.revision,
      expectedRemindersRevision: reminderState.remindersRevision,
    });
    expect(staleAdd).toContain("reload before changing reminders");
    expect(staleAdd).toContain("Re-read that state for its current revisions");
    expect(staleAdd).not.toContain("WAIT for user guidance");
    const reread = await callMCPTool<any>(client, "execution", {
      action: "reminders",
      executionId: sdfExecutionId,
    });
    const retried = await callMCPTool<any>(client, "execution", {
      action: "add-reminder",
      executionId: sdfExecutionId,
      reminderText: followUpText,
      idempotencyKey: "sdf-authorized-push",
      expectedRevision: reread.revision,
      expectedRemindersRevision: reread.remindersRevision,
    });
    expect(retried).toMatchObject({ changed: true, reminder: { text: followUpText } });
  });
});
