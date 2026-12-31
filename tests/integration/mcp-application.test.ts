import { createStatsRoutes } from "../../packages/web-backend/src/routes/stats.js";
import { AuthorizationService, ExecutionRepository, metadataRevision } from "@mcp-moira/shared";
import { sql } from "drizzle-orm";
import { installedAdapters } from "../../packages/mcp-server/src/core/tool-context.js";
import { createExecutionRoutes } from "../../packages/web-backend/src/routes/executions.js";
import { registerExecutionManagementFunctions } from "@mcp-moira/shared/database/connection";
import { afterEach, expect, jest, test } from "@jest/globals";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MCP_TEXT_KEYS } from "@mcp-moira/shared";
import { type WorkflowGraph, type CommunicationFileOwner } from "@mcp-moira/workflow-engine";
import { createMcpApplication } from "../../packages/mcp-server/src/application.js";
import {
  TOOL_DEFINITIONS,
  getToolJsonSchema,
} from "../../packages/mcp-server/src/tools/tool-definitions.js";
import { executionAnswer } from "../../packages/web-backend/src/routes/execution-answer.js";
import { setupErrorMiddleware } from "../../packages/web-backend/src/middleware/error-middleware.js";
import { decodeReference } from "@mcp-moira/shared/workspace-references";
import { communicationOwnerFixture } from "../fixtures/communication-owner.js";
import type { WorkspaceSemanticServices } from "../../packages/mcp-server/src/tools/workspace-tools.js";
import { createTestMoira, makeInstance, userId } from "../fixtures/runtime.js";

const other = "operator";
const executionId = "e143680d-d2cf-42eb-b7c8-f3d2ae0163dd";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

class Adapters {
  constructor(
    private readonly name: string,
    readonly workspace?: () => Promise<WorkspaceSemanticServices>,
  ) {}
  get staticDomain() {
    return this.name + ".static.test";
  }
}

function instance(
  name: string,
  workspace?: WorkspaceSemanticServices,
  {
    fileOwner,
    workflowRemindersEnabled,
  }: { fileOwner?: CommunicationFileOwner; workflowRemindersEnabled?: () => boolean } = {},
) {
  const sqlite = new Database(":memory:");
  const messages: string[] = [];
  const runtime = makeInstance(sqlite, name, messages, { fileOwner, workflowRemindersEnabled });
  const adapters = new Adapters(name, workspace ? async () => workspace : undefined);
  const app = createMcpApplication(runtime, adapters);
  const {
    repository,
    bindings: { services },
  } = runtime;
  const clients: Client[] = [];
  cleanups.push(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await app.close();
    sqlite.close();
  });
  const now = new Date().toISOString();
  sqlite
    .prepare("INSERT INTO user (id,email,handle,isAdmin,createdAt,updatedAt) VALUES (?,?,?,1,?,?)")
    .run(other, other + "@example.test", other, now, now);
  const prompt = (agent: string, value: string) =>
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO globalSetting (key,value,type,label,category,sortOrder,updatedAt) VALUES (?,?,'text','Prompt','mcp',0,?)",
      )
      .run(MCP_TEXT_KEYS.agentSystemPrompt(agent), value, Date.now());
  prompt("codex", "Only " + name);
  async function connect(actor = userId, agent = "codex", application = app) {
    const server = await application.createServer({ userId: actor, agent });
    const client = new Client({ name: "fixture", version: "1.0.0" });
    clients.push(client);
    const [reader, writer] = InMemoryTransport.createLinkedPair();
    await server.connect(writer);
    await client.connect(reader);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return (result.content as Array<{ text: string }>).map((c) => c.text).join("\n");
    };
    return {
      client,
      call,
      execution: (action: string, args: Record<string, unknown> = {}) =>
        call("execution", { action, ...args }),
    };
  }
  function answer(actor: string, expectedRevision: number, input: Record<string, unknown> = {}) {
    const web = express();
    web.use(express.json());
    web.post(
      "/:id/answer",
      (req, _res, next) => {
        Object.assign(req, { userId: actor });
        next();
      },
      executionAnswer(() => runtime),
    );
    web.use(setupErrorMiddleware());
    return request(web)
      .post("/" + executionId + "/answer")
      .send({ expectedRevision, input });
  }
  return {
    app,
    adapters,
    sqlite,
    services,
    runtime,
    repository,
    connect,
    prompt,
    answer,
    messages,
  };
}

type Instance = ReturnType<typeof instance>;
const graph: WorkflowGraph = {
  metadata: { name: "Local approval", version: "1.0.0", description: "Two stages" },
  nodes: [
    { type: "start", id: "start", connections: { default: "first" } },
    {
      type: "agent-directive",
      id: "first",
      directive: "Decide at {{runUrl}}",
      completionCondition: "Ready",
      connections: { success: "second" },
    },
    {
      type: "agent-directive",
      id: "second",
      directive: "Confirm at {{runUrl}}",
      completionCondition: "Confirmed",
      connections: { success: "notify" },
    },
    {
      type: "user-notification",
      id: "notify",
      message: "Confirmed {{runUrl}}",
      connections: { default: "end" },
    },
    { type: "end", id: "end" },
  ],
};
async function pause(env: Instance, definition = graph) {
  const { id } = await env.services.workflow.save({ graph: structuredClone(definition), userId });
  const stored = (await env.repository.getWorkflowGraph(id, userId))!;
  const { executor } = env.runtime;
  await env.repository.saveExecution(
    executor.createWorkflowExecution(stored, undefined, userId, undefined, undefined, executionId),
  );
  await executor.executeStep(executionId, undefined, undefined, {
    userId,
    createPresentation: true,
  });
  const saved = (await env.repository.getExecution(executionId))!;
  const attempt = (await env.repository.getCurrentExecutionAttempt(executionId, userId))!;
  return { saved, stored, attempt };
}

test("the actual registry keeps overlapping principals, live access and per-session prompts separate", async () => {
  const a = instance("one");
  const b = instance("two");
  a.prompt("assistant", "Operator prompt");
  const key = "mcp.systemReminder";
  a.sqlite
    .prepare(
      "INSERT OR REPLACE INTO settingDefinition (key,type,category,label,adminOnly,createdAt,updatedAt) VALUES (?,'string','mcp','Private',1,?,?)",
    )
    .run(key, Date.now(), Date.now());
  await a.repository.setSetting(other, key, "private reminder");
  const [owner, admin, peer] = await Promise.all([
    a.connect(),
    a.connect(other, "assistant"),
    b.connect(),
  ]);
  const listed = await owner.client.listTools();
  expect(listed.tools.map((t) => [t.name, t.inputSchema])).toEqual(
    TOOL_DEFINITIONS.map((t) => [t.name, getToolJsonSchema(t)]),
  );
  expect([owner, admin, peer].map((x) => x.client.getInstructions())).toEqual([
    "Only one",
    "Operator prompt",
    "Only two",
  ]);
  const input = { action: "get", key };
  const [self, operator, denied, allowed] = await Promise.all([
    owner.execution("user"),
    admin.execution("user"),
    owner.call("settings", input),
    admin.call("settings", input),
  ]);
  expect(self).toContain("owner@example.test");
  expect(operator).toContain("operator@example.test");
  expect(denied).toContain("admin-only");
  expect(allowed).toContain("private reminder");
  a.sqlite.prepare("UPDATE user SET isAdmin=0 WHERE id=?").run(other);
  expect(await admin.call("settings", input)).toContain("admin-only");
  a.prompt("codex", "Updated");
  expect((await a.connect()).client.getInstructions()).toBe("Updated");
  expect(await peer.call("help", { topic: "artifacts" })).toContain("two.static.test");
  expect(await peer.call("help", { topic: "quickstart" })).toContain("https://two.test/mcp");
  expect(await peer.call("codespace", { action: "list", provider: "local-sandboxes" })).toContain(
    "WORKSPACE_UNAVAILABLE",
  );
  await a.app.close();
  await expect(a.connect()).rejects.toThrow("closed");
  expect(
    await owner.client.callTool({ name: "execution", arguments: { action: "user" } }),
  ).toMatchObject({ isError: true });
  expect(await peer.execution("user")).toContain("owner@example.test");
});

test("public prepare, execute and materialize bind the grant and note to their own store", async () => {
  const owner = instance("owner"),
    peer = instance("peer");
  const [one, two] = await Promise.all([owner.connect(), peer.connect()]);
  const input = { action: "save", key: "binding", value: "one" };
  await Promise.all([one.call("notes", input), two.call("notes", { ...input, value: "two" })]);
  expect(await two.call("notes", { action: "get", key: "binding" })).toContain("two");
  const { id } = await owner.services.workflow.save({
    userId,
    graph: {
      metadata: { name: "Read a guide", version: "1.0.0", description: "Read this note" },
      variableRegistry: {
        body: {
          type: "string",
          description: "Guide",
          default: "Guide {{note:binding}} {{runUrl}}",
        },
      },
      nodes: [
        { type: "start", id: "start", connections: { default: "files" } },
        {
          type: "materialize",
          id: "files",
          basePath: "./guide",
          files: [{ path: "guide.md", from: "body" }],
          connections: { success: "end" },
        },
        { type: "end", id: "end" },
      ],
    },
  });
  const prepared = await one.execution("prepare", { workflowId: id, parentExecutionId: "none" });
  expect(prepared).toContain("Start attempt ID:");
  const startAttemptId = prepared.match(/Start attempt ID:\s*([a-f0-9-]+)/i)![1];
  const response = await one.execution("execute", { startAttemptId });
  expect(response).toContain("https://owner.test/");
  const processId = response.match(/Process ID:\s*([a-f0-9-]+)/i)![1];
  expect(await one.execution("materialize", { executionId: processId })).toContain(
    "Guide one https://owner.test/run/executions/" + processId,
  );
  expect(await two.execution("materialize", { executionId: processId })).not.toContain("Guide one");
  const deny = jest.fn<typeof owner.runtime.materialize>(
    async () => ({ authorized: false, reason: "authorization_lost" }) as const,
  );
  const restricted = createTestMoira()
    .register("db", owner.services.db)
    .register("materialize", deny);
  cleanups.push(() => restricted.close());
  const blocked = await owner.connect(userId, "codex", restricted.resolve("mcp"));
  const refusal = await blocked.execution("materialize", { executionId: processId });
  expect(deny).toHaveBeenCalledWith(
    owner.services.tokens.getCurrentMaterializeGrant(processId, userId)!.token,
  );
  expect(refusal).not.toContain("Guide one");
  expect(refusal).toContain("No materialize delivery is available");
  await two.call("communication", { action: "send", message: "Only peer" });
  expect(peer.messages).toEqual(["Only peer"]);
  expect(owner.messages).toHaveLength(0);
});

test("web headings, progress and detail stay with their selected instance", async () => {
  for (const name of ["north", "south"]) {
    const env = instance(name);
    registerExecutionManagementFunctions(env.sqlite);
    const definition = structuredClone(graph);
    definition.progress = { title: "Review {{runUrl}}", nodes: [{ id: "work", label: "Work" }] };
    for (const node of definition.nodes) node.progressNodeId = "work";
    await pause(env, definition);
    const web = express();
    web.use((req, _res, next) => {
      Object.assign(req, { userId });
      next();
    });
    let selected = env.runtime;
    web.use(createExecutionRoutes(() => selected));
    web.use(setupErrorMiddleware());
    const expected = "https://" + name + ".test/run/executions/" + executionId;
    for (const path of [
      "/",
      "/" + executionId,
      "/" + executionId + "/progress",
      "/overview?ids=" + executionId,
    ]) {
      const result = await request(web).get(path).expect(200);
      expect(JSON.stringify(result.body.data)).toContain(expected);
    }
    const policy = new AuthorizationService(env.services.db);
    jest
      .spyOn(policy, "can")
      .mockImplementation(async (_id, _action, resource) => resource.type !== "workflow");
    jest
      .spyOn(policy, "canMany")
      .mockImplementation(async (_id, _action, resources) =>
        resources.map((r) => r.type !== "workflow"),
      );
    jest
      .spyOn(policy, "workflowListAccess")
      .mockReturnValue({ owned: sql`0`, published: sql`0`, shared: sql`0` });
    const restricted = createTestMoira()
      .register("db", env.services.db)
      .register("authorization", policy);
    cleanups.push(() => restricted.close());
    selected = restricted.resolve("runtime");
    const client = await env.connect(userId, "codex", restricted.resolve("mcp"));
    expect(JSON.parse(await client.call("workflow", { action: "list" }))).toMatchObject({
      workflows: [],
      total: 0,
    });
    for (const path of ["/", "/" + executionId, "/overview?ids=" + executionId]) {
      const result = await request(web).get(path).expect(200);
      const body = JSON.stringify(result.body.data);
      expect(body).toContain(executionId);
      expect(body).not.toContain("Local approval");
      expect(body).not.toContain("Review https://");
    }
    selected = env.runtime;
    expect(
      JSON.stringify(
        (
          await request(web)
            .get("/overview?ids=" + executionId)
            .expect(200)
        ).body.data,
      ),
    ).toContain(expected);
  }
});

test("revocation and deletion hide the definition without losing the run or its title", async () => {
  const env = instance("revocation");
  registerExecutionManagementFunctions(env.sqlite);
  const definition = structuredClone(graph);
  definition.metadata.name = "Confidential inventory";
  definition.metadata.description = "Restricted explanation";
  definition.progress = {
    title: "Independent heading",
    nodes: [{ id: "work", label: "Restricted step" }],
  };
  for (const node of definition.nodes) node.progressNodeId = "work";
  const { id } = await env.services.workflow.save({
    userId: other,
    graph: definition,
    visibility: "public",
  });
  const { execution } = await env.connect();
  const prepared = await execution("prepare", { workflowId: id, parentExecutionId: "none" });
  const startAttemptId = prepared.match(/Start attempt ID:\s*([a-f0-9-]+)/i)?.[1];
  if (!startAttemptId) throw new Error(prepared);
  const started = await execution("execute", { startAttemptId });
  const run = started.match(/Process ID:\s*([a-f0-9-]+)/i)?.[1];
  if (!run) throw new Error(started);
  // A run survives a catalog withdrawal. Keep access by invitation until the explicit revocation.
  await env.services.workflow.updateVisibility(id, other, "private");
  const sharing = env.services.workflowSharing;
  const { invite } = await sharing.createInvite({ workflowId: id, userId: other });
  await sharing.acceptInvite({ token: invite.token, userId });
  const web = express();
  web.use((req, _res, next) => {
    Object.assign(req, { userId });
    next();
  });
  web.use(
    "/home",
    createStatsRoutes(() => env.runtime),
  );
  web.use(
    "/runs",
    createExecutionRoutes(() => env.runtime),
  );
  web.use(setupErrorMiddleware());
  const home = async () => (await request(web).get("/home/summary").expect(200)).body.data;
  const search = async () =>
    (
      await request(web)
        .get("/runs/overview")
        .query({ search: "Confidential inventory", limit: 1, offset: 0, period: "all" })
        .expect(200)
    ).body.data;
  expect(await home()).toMatchObject({
    activeRuns: [{ executionId: run, stepName: "Restricted step" }],
    topFlows: [{ name: definition.metadata.name, description: definition.metadata.description }],
  });
  expect(await search()).toMatchObject({ total: 1, runs: [{ executionId: run }] });
  await sharing.revokeAccess({ workflowId: id, userId: other, targetUserId: userId });
  const restricted = await home();
  expect(restricted).toMatchObject({
    activeRuns: [{ executionId: run, stepName: null, workflowName: null }],
    topFlows: [],
  });
  expect(JSON.stringify(restricted)).not.toMatch(
    /Confidential inventory|Restricted (step|explanation)/,
  );
  expect(await search()).toMatchObject({ total: 0, runs: [] });
  expect(await env.services.workflow.get(id, other)).not.toBeNull();

  const list = async (offset = 0) =>
    (await request(web).get("/runs/").query({ limit: 1, offset }).expect(200)).body.data;
  const runs = new ExecutionRepository(env.services.db);
  const saved = await runs.get(run);
  if (!saved) throw new Error("Missing run");
  const taskTitle = "My independent task";
  await runs.updateExecutionTaskTitle(
    run,
    userId,
    saved.revision,
    metadataRevision(saved.taskIdentity ?? null),
    taskTitle,
  );
  const page = (workflowName: string | null) => ({
    total: 1,
    executions: [{ executionId: run, taskTitle, workflowName }],
  });
  expect(await list()).toMatchObject(page(null));
  await env.services.workflow.updateVisibility(id, other, "public");
  expect(await list()).toMatchObject(page(definition.metadata.name));
  expect(await env.repository.softDeleteWorkflow(id, other)).toBe(true);
  expect(await list()).toMatchObject(page(null));
  expect(await list(1)).toMatchObject({ total: 1, executions: [] });
  expect(await home()).toMatchObject({
    activeRuns: [{ executionId: run, workflowName: null }],
    topFlows: [],
  });
  expect(await search()).toMatchObject({ total: 0, runs: [] });
  expect(await runs.listSummaries({ actorId: other }, env.services.authorization)).toMatchObject({
    total: 1,
    executions: [{ executionId: run, workflowName: definition.metadata.name }],
  });
  expect(await env.repository.restoreWorkflow(id, other)).toBe(true);
  expect(await list()).toMatchObject(page(definition.metadata.name));
  expect(await search()).toMatchObject({ total: 1, runs: [{ executionId: run }] });
});

test("a messaging client alone does not authorize webhook registration through MCP", async () => {
  const env = instance("denied-hook");
  for (const key of ["telegram.bot_token", "telegram.webhook_secret"]) {
    env.sqlite
      .prepare(
        "INSERT OR REPLACE INTO settingDefinition (key,type,category,label,adminOnly,createdAt,updatedAt) VALUES (?,'string','telegram','Probe',0,?,?)",
      )
      .run(key, Date.now(), Date.now());
  }
  const setWebhook = jest.fn(async () => ({ ok: true }));
  const restricted = createTestMoira()
    .register("db", env.services.db)
    .register("telegram", () => ({
      getDefaultChatId: () => undefined,
      sendMessage: async () => ({ ok: true }),
      setWebhook,
    }));
  cleanups.push(() => restricted.close());
  const client = await env.connect(userId, "codex", restricted.resolve("mcp"));
  await client.call("settings", { action: "set", key: "telegram.bot_token", value: "test-token" });
  expect(await env.repository.getSetting(userId, "telegram.bot_token")).toBe("test-token");
  expect(await env.repository.getRawSettingValue(userId, "telegram.webhook_secret")).toBeNull();
  expect(setWebhook).not.toHaveBeenCalled();
  await env.repository.setSetting(userId, "telegram.webhook_secret", "prior");
  const offline = createTestMoira()
    .register("db", env.services.db)
    .register("adapters", { ...installedAdapters(), staticDomain: "offline.test" })
    .register("telegram", () => null);
  cleanups.push(() => offline.close());
  const next = await env.connect(userId, "codex", offline.resolve("mcp"));
  await next.call("settings", { action: "set", key: "telegram.bot_token", value: "next-token" });
  expect(await env.repository.getSetting(userId, "telegram.bot_token")).toBe("next-token");
  expect(await env.repository.getSetting(userId, "telegram.webhook_secret")).toBe("prior");
});

test("web and MCP share one execution and one receipt without affecting another installation", async () => {
  let enabled = true;
  const a = instance("one"),
    b = instance("two", undefined, { workflowRemindersEnabled: () => enabled });
  const definition = { ...graph, systemReminder: "Graph reminder" };
  const [left, right] = await Promise.all([pause(a, definition), pause(b, definition)]);
  enabled = false;
  const [one, two] = await Promise.all([a.connect(), b.connect()]);
  const current = { executionId };
  const first = await one.execution("current_step", current);
  const second = await two.execution("current_step", current);
  expect(first).toContain("https://one.test/run/");
  expect(first).toContain("Only one");
  expect(first).not.toContain("Graph reminder");
  expect(second).toContain("https://two.test/run/");
  expect(second).toContain("Graph reminder");
  a.sqlite.prepare("UPDATE user SET isAdmin=0 WHERE id=?").run(other);
  await a.answer(other, left.saved.revision).expect(403);
  await a.services.lock.createLock({
    executionId,
    nodeId: "first",
    reason: "Waiting",
    lockedBy: userId,
  });
  const locked = await a.answer(userId, left.saved.revision);
  expect(locked.text).toMatch(/locked/i);
  await Promise.all([
    b.answer(userId, right.saved.revision).expect(200),
    two.call("notes", { action: "save", key: "concurrent", value: "MCP" }),
  ]);
  const sources = b.sqlite
    .prepare("SELECT action,source FROM auditLog WHERE action IN ('execution:step','note:create')")
    .all();
  expect(sources).toEqual(
    expect.arrayContaining([
      { action: "execution:step", source: "api" },
      { action: "note:create", source: "mcp" },
    ]),
  );
  expect(await a.repository.getExecution(executionId)).toEqual(left.saved);
  expect(await a.repository.getCurrentExecutionAttempt(executionId, userId)).toEqual(left.attempt);
  const step = (attemptId: string) =>
    two.execution("step", { processId: executionId, attemptId, input: {} });
  expect(await step(right.attempt.attemptId)).toContain("ATTEMPT_STALE");
  const text = await two.execution("current_step", current);
  expect(text).toContain("Confirm at https://two.test/");
  expect(text).toContain("Only two");
  expect(text).not.toContain("Graph reminder");
  const next = text.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
  expect(next).not.toBe(right.attempt.attemptId);
  const receipt = await step(next);
  expect(b.messages).toHaveLength(1);
  expect(await step(next)).toBe(receipt);
  expect(b.messages).toHaveLength(1);
  expect(a.messages).toHaveLength(0);
  expect((await b.repository.getExecution(executionId))?.status).toBe("completed");
});

test("a web answer cannot consume the next step when MCP advances during admission", async () => {
  const env = instance("admission");
  const { saved, attempt } = await pause(env);
  const { execution } = await env.connect();
  const read = env.repository.getCurrentExecutionAttempt.bind(env.repository);
  jest
    .spyOn(env.repository, "getCurrentExecutionAttempt")
    .mockImplementationOnce(async (...args) => {
      const result = await execution("step", {
        processId: executionId,
        attemptId: attempt.attemptId,
        input: {},
      });
      expect(result).toContain("Confirm at");
      return read(...args);
    });
  await env.answer(userId, saved.revision).expect(409);
  expect(await execution("current_step", { executionId })).toContain("Confirm at");
  expect(env.messages).toHaveLength(0);
  expect(
    env.sqlite
      .prepare("SELECT action FROM auditLog WHERE source='api' AND action='execution:step'")
      .get(),
  ).toBeUndefined();
});

test("a later MCP step cannot turn a rejected web answer into a success", async () => {
  const env = instance("refusal");
  const { saved } = await pause(env);
  const { execution } = await env.connect();
  const complete = env.repository.completeExecutionAttempt.bind(env.repository);
  jest.spyOn(env.repository, "completeExecutionAttempt").mockImplementationOnce(async (input) => {
    const result = await complete(input);
    const current = await execution("current_step", { executionId });
    const next = current.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
    expect(
      await execution("step", { processId: executionId, attemptId: next, input: {} }),
    ).toContain("Confirm at");
    return result;
  });
  await env.answer(userId, saved.revision, { unexpected: 1 }).expect(400);
  expect(await execution("current_step", { executionId })).toContain("Confirm at");
  expect(
    env.sqlite
      .prepare("SELECT action FROM auditLog WHERE source='api' AND action LIKE 'execution:step%'")
      .all(),
  ).toEqual([{ action: "execution:step_fail" }]);
});

test("a rejected inline answer reaches web and MCP audit even without a parent journal entry", async () => {
  const env = instance("nested");
  const { id } = await env.services.workflow.save({ graph: structuredClone(graph), userId });
  const { saved, attempt } = await pause(env, {
    metadata: { name: "Parent", version: "1.0.0", description: "Inline approval" },
    nodes: [
      { type: "start", id: "start", connections: { default: "child" } },
      {
        type: "subgraph",
        id: "child",
        graphId: id,
        inputMapping: {},
        outputMapping: {},
        connections: { success: "end" },
      },
      { type: "end", id: "end" },
    ],
  });
  const { execution } = await env.connect();
  const invalid = { unexpected: 1 };
  const step = { processId: executionId, attemptId: attempt.attemptId, input: invalid };
  const receipt = await execution("step", step);
  expect(receipt).toContain("VALIDATION ERROR");
  expect(await execution("step", step)).toBe(receipt);
  const paused = (await env.repository.getExecution(executionId))!;
  expect(paused.revision).toBeGreaterThan(saved.revision);
  await env.answer(userId, paused.revision, invalid).expect(400);
  expect(
    env.sqlite
      .prepare(
        "SELECT action FROM auditLog WHERE resource='execution' AND action IN ('execution:step_attempt','execution:step_fail') ORDER BY rowid",
      )
      .all(),
  ).toEqual([{ action: "execution:step_attempt" }, { action: "execution:step_fail" }]);
  const retry = (await env.repository.getExecution(executionId))!;
  expect(retry.visits?.some((v) => v.adjusted)).toBe(false);
  await env.answer(userId, retry.revision).expect(200);
  const presented = await execution("current_step", { executionId });
  expect(presented).toContain("Confirm at");
  const accepted = (await env.repository.getExecution(executionId))!;
  expect(accepted.visits?.filter((v) => v.adjusted)).toEqual([
    expect.objectContaining({ nodeId: "child", actor: { role: "user", userId }, changes: {} }),
  ]);
  const next = presented.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
  await execution("step", { processId: executionId, attemptId: next, input: {} });
  const done = (await env.repository.getExecution(executionId))!;
  expect(done.status).toBe("completed");
  expect(done.visits?.filter((v) => v.adjusted)).toEqual(
    accepted.visits?.filter((v) => v.adjusted),
  );
});

test("a stored wait without a visit log records its first web answer exactly once", async () => {
  const env = instance("older");
  const { saved } = await pause(env);
  env.sqlite
    .prepare("UPDATE workflowExecution SET visits='[]' WHERE executionId=?")
    .run(executionId);
  await env.answer(userId, saved.revision).expect(200);
  const after = await env.repository.getExecution(executionId);
  expect(after?.visits?.map((v) => [v.nodeId, v.exitKey, v.actor?.userId])).toEqual([
    ["first", "success", undefined],
    ["first", null, userId],
    ["second", null, undefined],
  ]);
});

test("trimming a full error journal cannot turn a refused answer into success", async () => {
  const env = instance("bounded");
  const { saved } = await pause(env);
  // Seed the retained tail of a journal above the SQLite repository's one MiB cutoff.
  const errors = Array.from({ length: 100 }, (_, timestamp) => ({
    timestamp,
    nodeId: "first",
    errorType: "validation",
    message: "x".repeat(11000),
  }));
  env.sqlite
    .prepare("UPDATE workflowExecution SET errors=? WHERE executionId=?")
    .run(JSON.stringify(errors), executionId);
  await env.answer(userId, saved.revision, { unexpected: 1 }).expect(400);
  const result = await env.repository.getExecution(executionId);
  expect(result?.errors).toHaveLength(100);
  expect(result?.errors?.at(-1)?.message).toContain("unexpected");
});

test("embedded links require an explicit domain before any upload", async () => {
  const env = instance("links");
  // JavaScript clients also enter through the exported factory.
  expect(() => Reflect.apply(createMcpApplication, null, [env.runtime, {}])).toThrow(
    /staticDomain/,
  );
  expect(() => createMcpApplication(env.runtime, { staticDomain: " " })).toThrow(/staticDomain/);
  const { call } = await env.connect();
  const upload = { action: "upload", name: "preview", content: "<p>Preview</p>" };
  const domain = jest.spyOn(env.adapters, "staticDomain", "get").mockReturnValue("");
  await call("artifacts", upload);
  expect((await env.services.artifact.list(userId, { limit: 10, offset: 0 })).total).toBe(0);
  domain.mockRestore();
  expect(await call("artifacts", upload)).toContain(".links.static.test/");
  expect(await call("artifacts", { action: "list" })).toContain(".links.static.test/");
});

function approvalWithSchemas(): WorkflowGraph {
  const answer = { $id: "https://example.org/approval", type: "object", properties: {} };
  return {
    ...graph,
    variableRegistry: {
      colour: { $id: "https://example.org/colour", type: "string", description: "Colour" },
    },
    nodes: [
      {
        type: "start",
        id: "start",
        initialData: { variables: { colour: { value: "red", description: "Colour" } } },
        connections: { default: "first" },
      },
      ...graph.nodes
        .slice(1)
        .map((node) => (node.type === "agent-directive" ? { ...node, inputSchema: answer } : node)),
      {
        type: "teleport",
        id: "revisit",
        hint: "Revisit",
        directive: "Reconsider approval",
        completionCondition: "Done",
        inputSchema: answer,
        connections: { success: "second" },
      },
    ],
  };
}

test("stored steps, registry values and jumps can reuse schema names across MCP and web", async () => {
  const definition = approvalWithSchemas();
  const a = instance("alpha"),
    b = instance("beta");
  const left = await pause(a, definition);
  const right = await pause(b, definition);
  const one = await a.connect();
  const two = await b.connect();
  expect(
    await one.execution("step", {
      processId: executionId,
      attemptId: left.attempt.attemptId,
      input: {},
    }),
  ).toContain("Confirm at https://alpha.test/");
  await b.answer(userId, right.saved.revision).expect(200);
  const current = await two.execution("current_step", { executionId });
  expect(current).toContain("Confirm at https://beta.test/");
  const jump = await two.execution("step", {
    processId: executionId,
    attemptId: current.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1],
    teleportTo: "revisit",
  });
  expect(jump).toContain("Reconsider approval");
  expect(
    await two.execution("step", {
      processId: executionId,
      attemptId: jump.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1],
      input: {},
    }),
  ).toContain("Confirm at https://beta.test/");
});

test("recovery through the registered tool presents a usable replacement attempt", async () => {
  const env = instance("repair");
  const { stored, attempt } = await pause(env, approvalWithSchemas());
  await env.repository.saveWorkflow(
    {
      ...stored,
      nodes: stored.nodes.map((n) => (n.id === "first" ? { ...n, directive: "Revised" } : n)),
    },
    userId,
  );
  const { execution } = await env.connect();
  expect(await execution("diagnose", { executionId })).toContain("continuation_changed");
  const paused = (await env.repository.getExecution(executionId))!;
  const diagnosis = await env.runtime.diagnose(paused, attempt);
  const diagnose = jest
    .fn<typeof env.runtime.diagnose>()
    .mockResolvedValue({ ...diagnosis, causes: [] });
  const variant = createTestMoira().register("db", env.services.db).register("diagnose", diagnose);
  cleanups.push(() => variant.close());
  const otherClient = await env.connect(userId, "codex", variant.resolve("mcp"));
  expect(JSON.parse(await otherClient.execution("diagnose", { executionId }))).toMatchObject({
    causes: [],
  });
  expect(
    await otherClient.execution("recover", {
      executionId,
      nodeId: "second",
      variableValues: { colour: "blue" },
    }),
  ).toContain("can continue without repair");
  expect(diagnose.mock.calls.at(-1)?.[2]?.nodes).toContainEqual(
    expect.objectContaining({ id: "first", directive: "Revised" }),
  );
  expect((await env.repository.getCurrentExecutionAttempt(executionId, userId))?.attemptId).toBe(
    attempt.attemptId,
  );
  const recover = (colour: unknown) =>
    execution("recover", { executionId, nodeId: "second", variableValues: { colour } });
  expect(await recover(4)).toContain("Invalid declared variable");
  const result = await recover("blue");
  expect(result).toContain("Confirm at https://repair.test/");
  const current = await execution("current_step", { executionId });
  const next = current.match(/Step attempt ID:\s*([a-f0-9-]+)/i)![1];
  expect(next).not.toBe(attempt.attemptId);
  await execution("step", { processId: executionId, attemptId: next, input: {} });
  expect(env.messages).toHaveLength(1);
});

test("an embedded MCP tool runs without an installed server or authentication secrets", () => {
  const script = `
    import { createMcpApplication } from "@mcp-moira/mcp-server/application";
    import { withoutServiceLogs } from "@mcp-moira/shared/logging/context";
    import { makeInstance,userId } from "./tests/fixtures/runtime.ts";
    import Sqlite from "better-sqlite3";
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    async function connect(name) {
      const db=new Sqlite(":memory:");
      const app=createMcpApplication(makeInstance(db,name),{staticDomain:"static.example.test"});
      const server=await app.createServer({userId});
      const client=new Client({name,version:"1"});
      const [a,b]=InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      return async () => {
        const call=args=>client.callTool({name:"execution",arguments:args});
        const result=await call({action:"user"});
        const refused=await call({action:"step",processId:name+"-process",attemptId:"missing",input:{example:true}});
        const audit=db.prepare("SELECT userId,source FROM auditLog WHERE action='mcp:session_info'").get();
        await client.close();
        await app.close();
        db.close();
        return {text:result.content[0].text,refused:refused.isError,audit};
      };
    }
    const quiet=await withoutServiceLogs(()=>connect("quiet"));
    const regular=await connect("ordinary");
    const results=await Promise.all([quiet(),regular()]);
    console.log("RESULT="+JSON.stringify(results));
  `;
  const output = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    { env: { PATH: process.env.PATH }, encoding: "utf8", stdio: "pipe" },
  );
  expect(output).toContain("ordinary-process");
  expect(output).not.toContain("quiet-process");
  const result = JSON.parse(output.split("RESULT=")[1]);
  const expected = {
    text: expect.stringContaining("owner@example.test"),
    refused: true,
    audit: { userId, source: "mcp" },
  };
  expect(result).toEqual([expected, expected]);
});

test("workspace dispatch returns a receipt reference only after admission", async () => {
  const resourceId = "00000000-0000-4000-8000-000000000001";
  const owner = { kind: "github" as const, resourceId };
  const reads: unknown[] = [];
  const resolved = {
    owner,
    resourceId,
    workspace: {
      async json(_user: string, _id: string, request: { body?: unknown }) {
        reads.push(request.body);
        return { state: "completed" };
      },
    },
  };
  const workspace: WorkspaceSemanticServices = {
    async resolveWorkspaceResource() {
      return resolved;
    },
    async resolveWorkspace() {
      return resolved;
    },
    async resolveOwner() {
      return resolved;
    },
    async invoke() {
      throw new Error("Unexpected cloud action");
    },
  };
  const input = {
    action: "deliver_publication",
    kind: "document",
    publication: "owner-file://workspace/" + resourceId + "/" + "a".repeat(43),
  };
  const missing = await instance("missing", workspace).connect();
  const refusal = JSON.parse(await missing.call("communication", input));
  expect(refusal.error.code).toBe("COMMUNICATION_OWNER_UNAVAILABLE");
  expect(refusal).not.toHaveProperty("operation");
  let lost = false;
  const files = communicationOwnerFixture(() => {
    if (lost) throw new Error("reply lost");
  });
  const client = await instance("connected", workspace, { fileOwner: files.owner }).connect();
  expect(JSON.parse(await client.call("communication", input))).toMatchObject({
    state: "completed",
  });
  lost = true;
  const { operation } = JSON.parse(await client.call("communication", input));
  expect(decodeReference(operation, "operation")).toMatchObject({
    owner,
    requestId: files.submitted[1].requestId,
  });
  await client.call("communication", { action: "collect", reference: operation });
  expect(reads).toEqual([{ action: "operation_get", request: { reference: operation } }]);
  expect(files.submitted).toHaveLength(2);
});
