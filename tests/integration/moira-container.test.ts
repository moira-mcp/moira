import { expect, jest, test } from "@jest/globals";
import { getRequestContext, runWithContext } from "@mcp-moira/shared/logging/context";
import { sql } from "drizzle-orm";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpTextService } from "@mcp-moira/shared/services";
import { AuditAction, AuthorizationService } from "@mcp-moira/shared";
import { AuditRepository } from "@mcp-moira/shared/database/repositories/audit-repository";
import {
  createMoiraContainer,
  createMcpApplication,
} from "../../packages/mcp-server/src/application.js";
import { createTestMoira, runtimeDatabase, userId } from "../fixtures/runtime.js";

function actor(db: Database.Database) {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO user (id,email,handle,createdAt,updatedAt) VALUES (?,?,?,?,?)").run(
    userId,
    "member@example.test",
    userId,
    now,
    now,
  );
}

test.each(["temporary", "memory"])(
  "a single audit registration follows %s calls through MCP and stop",
  async (storage) => {
    const journalDb = new Database(":memory:");
    const journal = new AuditRepository(runtimeDatabase(journalDb));
    actor(journalDb);
    const container = createTestMoira();
    if (storage === "temporary")
      container.registerFactory("db", (_, close) => {
        const temp = new Database("");
        close(() => {
          temp.close();
        });
        return runtimeDatabase(temp);
      });
    const client = new Client({ name: "audit", version: "1.0.0" });
    try {
      container.register("audit", journal);
      const mcp = container.resolve("mcp");
      const runtime = container.resolve("runtime");
      const sqlite = container.resolve("services").sqlite;
      actor(sqlite);
      await container.resolve("note").list(userId);
      expect(await journal.list({ userId, action: AuditAction.NOTE_LIST })).toHaveLength(1);
      const server = await mcp.createServer({ userId, agent: "codex" });
      const [reader, writer] = InMemoryTransport.createLinkedPair();
      await server.connect(writer);
      await client.connect(reader);
      const call = async (action: string, params: Record<string, unknown>, name = "execution") => {
        const response = await client.callTool({
          name,
          arguments: { action, ...params },
        });
        const text = (response.content as Array<{ text: string }>).map((c) => c.text).join("\n");
        if (response.isError) throw new Error(text);
        return text;
      };
      const id = "d3df2d8a-d57e-4dae-9dd9-41b8d67b144d";
      const graph: import("@mcp-moira/workflow-engine").WorkflowGraph = {
        id,
        metadata: { name: "Registration", description: "Review", version: "1.0.0" },
        nodes: [
          { type: "start", id: "start", connections: { default: "task" } },
          {
            type: "agent-directive",
            id: "task",
            directive: "Decide",
            completionCondition: "Decision",
            connections: { success: "end" },
          },
          { type: "end", id: "end" },
        ],
      };
      const created = JSON.parse(await call("create", { workflow: graph }, "workflow"));
      const workflowId = created.workflowId;
      expect(
        await journal.countByActionAndResourceId(AuditAction.WORKFLOW_CREATE, workflowId),
      ).toBe(1);
      const prepared = await call("prepare", { workflowId, parentExecutionId: "none" });
      const startAttemptId = prepared.match(/Start attempt ID:\s*([a-f0-9-]+)/i)?.[1];
      if (!startAttemptId) throw new Error(prepared);
      const started = await call("execute", { startAttemptId });
      expect(await call("execute", { startAttemptId })).toBe(started);
      const executionId = started.match(/Process ID:\s*([a-f0-9-]+)/i)?.[1];
      if (!executionId) throw new Error(started);
      expect(await call("current_step", { executionId })).toContain("Decide");
      const run = await runtime.repository.getExecution(executionId);
      await call("stop-execution", {
        executionId,
        expectedRevision: run!.revision,
        reason: "Finish the review",
      });
      for (const action of [
        AuditAction.EXECUTION_START,
        AuditAction.MCP_SESSION_INFO,
        AuditAction.EXECUTION_CANCEL,
      ]) {
        expect(await journal.countByActionAndResourceId(action, executionId)).toBe(1);
      }
      const prepareAgain = async () => {
        const result = await call("prepare", { workflowId, parentExecutionId: "none" });
        const attempt = result.match(/Start attempt ID:\s*([a-f0-9-]+)/i)?.[1];
        if (!attempt) throw new Error(result);
        return attempt;
      };
      const last = await call("execute", { startAttemptId: await prepareAgain() });
      const processId = last.match(/Process ID:\s*([a-f0-9-]+)/i)?.[1];
      const attemptId = last.match(/Step attempt ID:\s*([a-f0-9-]+)/i)?.[1];
      if (!processId || !attemptId) throw new Error(last);
      await call("step", { processId, attemptId, input: {} });
      expect(
        await journal.countByActionAndResourceId(AuditAction.EXECUTION_COMPLETE, processId),
      ).toBe(1);
      const pending = await prepareAgain();
      const log = journal.log.bind(journal);
      jest.spyOn(journal, "log").mockImplementation(async (entry) => {
        if (entry.action === AuditAction.EXECUTION_START) throw new Error("audit unavailable");
        return log(entry);
      });
      const failed = await client.callTool({
        name: "execution",
        arguments: { action: "execute", startAttemptId: pending },
      });
      expect(JSON.stringify(failed.content)).toContain("ATTEMPT_OUTCOME_UNKNOWN");
      expect((await runtime.repository.getExecutionAttempt(pending))?.state).toBe(
        "outcome_unknown",
      );
      expect(sqlite.prepare("SELECT action FROM auditLog").all()).toEqual([]);
    } finally {
      await client.close();
      await container.close();
      journalDb.close();
    }
  },
);

test("a failing registered journal rolls back extension settings in the calling transaction", async () => {
  const sqlite = new Database(":memory:");
  const journal = new AuditRepository(runtimeDatabase(sqlite));
  const container = createTestMoira()
    .register("db", runtimeDatabase(sqlite))
    .register("audit", journal);
  try {
    actor(container.resolve("services").sqlite);
    const repo = container.resolve("extensionSettings");
    const key = "sample.label";
    const entry = { action: "settings:set", resource: "settings", resourceId: key };
    await repo.setValueWithAudit(userId, key, "first", false, entry);
    expect(await journal.countByActionAndResourceId(entry.action, key)).toBe(1);
    const failure = jest.spyOn(journal, "logInTransaction").mockImplementation(() => {
      throw new Error("journal unavailable");
    });
    await expect(repo.setValueWithAudit(userId, key, "second", false, entry)).rejects.toThrow(
      "journal unavailable",
    );
    await expect(repo.deleteValueWithAudit(userId, key, entry)).rejects.toThrow(
      "journal unavailable",
    );
    expect(await repo.getValue(userId, key)).toBe("first");
    expect(failure).toHaveBeenCalledTimes(2);
  } finally {
    await container.close();
    sqlite.close();
  }
});

test("a fork keeps providers, isolates lifetimes and cannot mutate a running client", async () => {
  const first = createTestMoira();
  const client = jest.fn(() => null);
  first.register("telegram", client);
  const app = first.resolve("mcp");
  const sqlite = first.resolve("services").sqlite;
  expect(first.resolve("runtime").bindings.telegram).toBe(client);
  expect(first.resolve("mcp")).toBe(app);
  expect(() => first.register("telegram", () => null)).toThrow(/sealed/);
  const second = first.fork();
  const external = new Database(":memory:");
  try {
    second.register("db", runtimeDatabase(external));
    const other = second.resolve("mcp");
    expect(second.resolve("telegram")).not.toBe(client);
    await Promise.all([first.close(), first.close()]);
    expect(sqlite.open).toBe(false);
    await expect(app.createServer({ userId })).rejects.toThrow(/closed/);
    actor(external);
    const server = await other.createServer({ userId });
    await server.close();
    await second.close();
    expect(external.open).toBe(true);
  } finally {
    await first.close();
    await second.close();
    external.close();
  }
});

test("missing instance inputs and circular factories fail before opening a server", () => {
  expect(() => createMoiraContainer().resolve("mcp")).toThrow(/Missing Moira dependency/);
  const container = createTestMoira().registerFactory("baseUrl", (s) => s.baseUrl);
  expect(() => container.resolve("baseUrl")).toThrow(/Circular dependency.*baseUrl/);
});

test("shutdown drains an active request before closing its lazily resolved service", async () => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const events: string[] = [];
  const container = createTestMoira().registerFactory("mcpText", ({ globals }, onClose) => {
    const text = new McpTextService(globals);
    jest.spyOn(text, "getSystemPromptWithOverride").mockImplementation(async () => {
      enter();
      await waiting;
      events.push("answered");
      return "local";
    });
    onClose(() => {
      events.push("disposed");
    });
    return text;
  });
  const app = container.resolve("mcp");
  const request = app.createServer({ userId });
  await Promise.race([entered, request]);
  const closing = container.close();
  release();
  const server = await request;
  await closing;
  await server.close();
  expect(events).toEqual(["answered", "disposed"]);
});

test("a transactional audit cannot silently land on a different connection", async () => {
  const a = createTestMoira();
  const b = a.fork();
  try {
    const audit = a.resolve("audit");
    b.register("audit", audit);
    actor(b.resolve("services").sqlite);
    const store = b.resolve("extensionSettings");
    const key = "example.label";
    const entry = { action: "settings:set", resource: "settings", resourceId: key };
    await expect(store.setValueWithAudit(userId, key, "split", false, entry)).rejects.toThrow(
      /writer's connection/,
    );
    expect(await store.getValue(userId, key)).toBeNull();
    expect(await audit.countByActionAndResourceId(entry.action, key)).toBe(0);
    expect(b.resolve("services").sqlite.prepare("SELECT action FROM auditLog").all()).toEqual([]);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test("a registered refusal reaches workflow reads and preparation through the SDK", async () => {
  const owner = createTestMoira().register("baseUrl", "https://owner.test/public/");
  const consumer = owner.fork();
  const client = new Client({ name: "access", version: "1.0.0" });
  try {
    const services = owner.resolve("services");
    actor(services.sqlite);
    const { id } = await services.workflow.save({
      userId,
      graph: {
        metadata: { name: "Visible to the owner", description: "Owner only", version: "1.0.0" },
        nodes: [
          { id: "start", type: "start", connections: { default: "end" } },
          { id: "end", type: "end" },
        ],
      },
    });
    expect(await services.workflow.get(id, userId)).not.toBeNull();
    const { invite, inviteUrl } = await owner
      .resolve("workflowSharing")
      .createInvite({ userId, workflowId: id });
    expect(inviteUrl).toBe(`https://owner.test/public/invites/${invite.token}`);
    expect(owner.resolve("bindings").baseUrl()).toBe("https://owner.test/public");
    const access = new AuthorizationService(services.db);
    const deny = jest.spyOn(access, "can").mockResolvedValue(false);
    jest
      .spyOn(access, "canMany")
      .mockImplementation(async (_actor, _action, rows) => rows.map(() => false));
    jest.spyOn(access, "workflowListAccess").mockReturnValue({
      owned: sql`0`,
      published: sql`0`,
      shared: sql`0`,
    });
    consumer.register("db", services.db).register("authorization", access);
    const server = await consumer.resolve("mcp").createServer({ userId });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    expect(await consumer.resolve("workflow").get(id, userId)).toBeNull();
    const page = { userId, limit: 1, offset: 0 };
    const repo = consumer.resolve("workflows");
    expect(await repo.list(userId)).toEqual([]);
    expect(await repo.listSummaries(page)).toMatchObject({ workflows: [], total: 0 });
    const visible = await owner.resolve("workflows").listSummaries(page);
    expect(visible).toMatchObject({ total: 1, workflows: [{ id }] });
    const list = await client.callTool({
      name: "workflow",
      arguments: { action: "list", limit: 1 },
    });
    expect(list.content).toMatchObject([{ type: "text", text: expect.any(String) }]);
    expect(JSON.parse((list.content as Array<{ text: string }>)[0].text)).toMatchObject({
      workflows: [],
      total: 0,
      returnedCount: 0,
      hasMore: false,
      nextOffset: null,
    });
    deny.mockClear();
    const result = await client.callTool({
      name: "execution",
      arguments: { action: "prepare", workflowId: id, parentExecutionId: "none" },
    });
    expect(deny).toHaveBeenCalled();
    expect(await services.workflow.get(id, userId)).not.toBeNull();
    expect(result.content).toMatchObject([
      { type: "text", text: expect.stringContaining(`Workflow '${id}' not found`) },
    ]);
    expect(JSON.stringify(result.content)).not.toContain("Start attempt ID:");
    expect(
      services.sqlite.prepare("SELECT count(*) AS attempts FROM executionMutationAttempt").get(),
    ).toEqual({ attempts: 0 });
  } finally {
    await client.close();
    await consumer.close();
    await owner.close();
  }
});

test("a borrowed runtime survives its MCP client and drains a direct operation", async () => {
  const owner = createTestMoira();
  const runtime = owner.resolve("runtime");
  const services = runtime.bindings.services;
  const cleanup = jest.spyOn(services.tokens, "stopCleanup");
  const app = createMcpApplication(runtime, { staticDomain: "standalone.test" });
  await app.close();
  expect(cleanup).not.toHaveBeenCalled();
  actor(services.sqlite);
  const ownedMcp = owner.resolve("mcp");
  const pending = owner.run(({ note }) => note.list(userId));
  const closing = owner.close();
  await expect(ownedMcp.createServer({ userId })).rejects.toThrow(/closed/);
  await expect(owner.run(({ note }) => note.list(userId))).rejects.toThrow(/closed/);
  await expect(pending).resolves.toMatchObject({ total: 0 });
  await closing;
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(services.sqlite.open).toBe(false);
});
test("an embedded failure stays with its MCP request even when another caller drives the SDK", async () => {
  const seen: unknown[] = [];
  const failure = new Error("ENOENT");
  let requestId: string | undefined;
  const record = (_message: string, error?: unknown) =>
    seen.push({
      user: getRequestContext()?.userId,
      requestId: getRequestContext()?.requestId,
      error,
    });
  const c = createTestMoira()
    .register("toolLogger", { error: record, warn: record })
    .register("adapters", {
      staticDomain: "test.invalid",
      workspace: async () => {
        requestId = getRequestContext()?.requestId;
        throw failure;
      },
    });
  const client = new Client({ name: "embedded", version: "1" }, {});
  const server = await c.resolve("mcp").createServer({ userId });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    await runWithContext({ userId: "other", requestId: "caller" }, async () => {
      const result = await client.callTool({
        name: "codespace",
        arguments: { action: "list", provider: "local-sandboxes" },
      });
      expect(result).toMatchObject({
        isError: true,
        content: [{ text: "Error: Internal server error" }],
      });
      expect(getRequestContext()?.requestId).toBe("caller");
    });
    expect(requestId).toEqual(expect.any(String));
    expect(requestId).not.toBe("caller");
    expect(seen).toEqual([{ user: userId, requestId, error: failure }]);
  } finally {
    await client.close();
    await server.close();
    await c.close();
  }
});
