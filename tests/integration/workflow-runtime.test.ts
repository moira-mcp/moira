import { expect, jest, test } from "@jest/globals";
import Database from "better-sqlite3";
import {
  createTestMoira,
  makeInstance,
  memoryTools,
  runtimeDatabase,
  userId,
} from "../fixtures/runtime.js";
import {
  createSettingsEncryption,
  generateEncryptionKey,
} from "@mcp-moira/shared/settings-encryption";
import {
  type WorkflowGraph,
  type WorkflowRuntime,
  CommunicationChannelRegistry,
  TelegramCommunicationAdapter,
  ExtensionRegistry,
  EXTENSION_API_VERSION,
} from "@mcp-moira/workflow-engine";

const executionId = "same-run";
const graph: WorkflowGraph = {
  metadata: { name: "Instance", version: "1.0.0", description: "Isolated workflow" },
  variableRegistry: {
    content: {
      type: "string",
      description: "Body",
      default: "Guide for {{note:example}} at {{runUrl}}",
    },
  },
  nodes: [
    { type: "start", id: "start", connections: { default: "request" } },
    {
      type: "agent-directive",
      id: "request",
      directive: "Start {{note:example}} at {{runUrl}}",
      completionCondition: "Answer",
      connections: { success: "notify" },
    },
    {
      type: "user-notification",
      id: "notify",
      message: "Action {{runUrl}}",
      connections: { default: "files" },
    },
    {
      type: "materialize",
      id: "files",
      basePath: "./guide",
      files: [{ path: "README.md", from: "content" }],
      connections: { success: "end" },
    },
    { type: "end", id: "end" },
  ],
};

async function start(runtime: WorkflowRuntime, name: string, definition = graph) {
  const { bindings, executor, repository } = runtime;
  await bindings.services.note.save(userId, { key: "example", value: name, tags: [] });
  const { id } = await bindings.services.workflow.save({ graph: definition, userId });
  await repository.saveExecution(
    executor.createWorkflowExecution(
      { ...definition, id },
      undefined,
      userId,
      undefined,
      undefined,
      executionId,
    ),
  );
  return executor.executeStep(executionId, undefined, undefined, {
    userId,
    createPresentation: true,
  });
}

test("overlapping executions render their own notes, deliver once and reissue only their own grant", async () => {
  const first = new Database(":memory:");
  const second = new Database(":memory:");
  try {
    const messages: string[] = [];
    const a = makeInstance(first, "first", messages);
    const b = makeInstance(second, "second");
    const [one, two] = await Promise.all([start(a, "first"), start(b, "second")]);
    expect(one).toContain("Start first at https://first.test/run/executions/same-run");
    expect(two).toContain("Start second at https://second.test/run/executions/same-run");
    expect(one).toContain("Only first");
    expect(two).toContain("Only second");
    const attempt = await a.repository.getCurrentExecutionAttempt(executionId, userId);
    const before = await a.repository.getExecution(executionId);
    const diagnosis = await a.diagnose(before!, attempt);
    expect(diagnosis.causes).not.toContainEqual(
      expect.objectContaining({ kind: "unresolved_references" }),
    );
    const send = () =>
      a.executor.executeStep(executionId, {}, undefined, { userId, attemptId: attempt!.attemptId });
    const response = await send();
    expect(response).toContain("https://first.test/api/public/executions/materialize/");
    expect(await send()).toBe(response);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("https://first.test/run/executions/same-run");
    const refreshed = await a.executor.presentCurrentStep(executionId);
    const grant = refreshed?.match(/materialize\/([0-9a-f-]+)/)?.[1];
    expect(grant).toBeTruthy();
    expect(a.bindings.services.tokens.validateToken(grant!, "materialize")?.executionId).toBe(
      executionId,
    );
    expect(b.bindings.services.tokens.validateToken(grant!, "materialize")).toBeNull();
    expect(await a.materialize(grant!)).toMatchObject({
      authorized: true,
      files: [
        {
          path: "README.md",
          content: "Guide for first at https://first.test/run/executions/same-run",
        },
      ],
    });
    expect(await b.materialize(grant!)).toMatchObject({ authorized: false });
    expect((await b.repository.getExecution(executionId))?.currentNodeId).toBe("request");
    const other = await b.repository.getCurrentExecutionAttempt(executionId, userId);
    const reply = await b.executor.executeStep(executionId, {}, undefined, {
      userId,
      attemptId: other!.attemptId,
    });
    expect(reply).toContain("https://second.test/api/public/executions/materialize/");
    expect(messages).toHaveLength(1);
  } finally {
    first.close();
    second.close();
  }
});

test("memory tools use only the declared registry and settings provider for each instance", async () => {
  const sqlite = new Database(":memory:");
  try {
    const db = runtimeDatabase(sqlite);
    function instance(label: string) {
      const registry = new ExtensionRegistry();
      registry.register({
        apiVersion: EXTENSION_API_VERSION,
        name: "sample",
        version: "1.0.0",
        entrypoint: "index.js",
        nodes: [
          {
            type: "sample.send",
            title: "Send",
            configSchema: { type: "object" },
            outputSchema: { type: "object" },
          },
        ],
        settings: [
          { key: "sample.label", label: "Label", type: "string", defaultValue: label },
          { key: "sample.token", label: "Token", type: "encrypted" },
        ],
      });
      const key = generateEncryptionKey();
      return memoryTools({ db, registry, encryption: createSettingsEncryption(() => key) })
        .workflow;
    }
    const a = instance("left");
    const b = instance("right");
    expect(await a.repository.getSetting(userId, "sample.label")).toBe("left");
    expect(await b.repository.getSetting(userId, "sample.label")).toBe("right");
    await a.repository.setSetting(userId, "sample.token", "test-only");
    const stored = await a.repository.getRawSettingValue(userId, "sample.token");
    expect(a.bindings.services.encryption.decryptValue(stored!)).toBe("test-only");
    expect(await a.repository.getSetting(userId, "sample.token")).toBe("test-only");
    expect(await b.repository.getSetting(userId, "sample.token")).toBeNull();
    expect(await a.repository.getSettingsForApi(userId, "extension:sample")).toMatchObject({
      "sample.token": "[encrypted]",
      "sample.label": "left",
    });
  } finally {
    sqlite.close();
  }
});

test("a nested directive and a custom node share the instance templates and runner", async () => {
  const sqlite = new Database(":memory:");
  try {
    const registry = new ExtensionRegistry();
    registry.register({
      apiVersion: EXTENSION_API_VERSION,
      name: "sample",
      version: "1.0.0",
      entrypoint: "index.js",
      nodes: [
        {
          type: "sample.lookup",
          title: "Lookup",
          configSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
    });
    const calls: unknown[] = [];
    const a = makeInstance(sqlite, "custom", undefined, {
      registry,
      runner: {
        async invoke({ config }) {
          calls.push(config);
          return { output: {} };
        },
      },
    });
    const { id } = await a.bindings.services.workflow.save({ graph, userId });
    const parent: WorkflowGraph = {
      metadata: { name: "Parent", version: "1.0.0", description: "Extension and child" },
      nodes: [
        { id: "start", type: "start", connections: { default: "check" } },
        {
          id: "check",
          type: "sample.lookup",
          config: { url: "{{runUrl}}" },
          connections: { success: "child" },
        },
        {
          id: "child",
          type: "subgraph",
          graphId: id,
          inputMapping: {},
          outputMapping: {},
          connections: { success: "end" },
        },
        { id: "end", type: "end" },
      ] as WorkflowGraph["nodes"],
    };
    expect((await a.bindings.validator.validateWorkflow(parent)).errors).toEqual([]);
    const response = await start(a, "child-value", parent);
    expect(calls).toEqual([{ url: "https://custom.test/run/executions/same-run" }]);
    expect(response).toContain("Start child-value at https://custom.test/run/executions/same-run");
    expect(await a.executor.presentCurrentStep(executionId)).toContain("Start child-value");
    expect(calls).toHaveLength(1);
  } finally {
    sqlite.close();
  }
});

async function configureTelegram(a: WorkflowRuntime) {
  for (const [key, type] of [
    ["telegram.bot_token", "encrypted"],
    ["telegram.chat_id", "string"],
  ] as const) {
    if (!(await a.repository.getSettingDefinition(key)))
      await a.repository.createSettingDefinition({
        key,
        type,
        category: "telegram",
        label: key,
        required: false,
        adminOnly: false,
        protected: false,
      });
    await a.repository.setSetting(userId, key, key.endsWith("chat_id") ? "1234" : "test-provider");
  }
}

test("registered Telegram delivery uses the instance client once across replay", async () => {
  const unavailable = jest.fn(() => null);
  const channels = new CommunicationChannelRegistry([
    new TelegramCommunicationAdapter(unavailable),
  ]);
  const secret = generateEncryptionKey();
  const container = createTestMoira()
    .register(
      "encryption",
      createSettingsEncryption(() => secret),
    )
    .register("channels", channels);
  const sent: Array<{ chatId: string; text: string }> = [];
  container.register("telegram", (token, chatId) => {
    expect([token, chatId]).toEqual(["test-provider", "1234"]);
    return {
      getDefaultChatId: () => chatId,
      async sendMessage(message) {
        sent.push({ chatId: String(message.chatId), text: message.text });
        return { ok: true };
      },
    };
  });
  try {
    const runtime = container.resolve("runtime");
    runtime.bindings.services.sqlite
      .prepare(
        "INSERT INTO user (id,email,handle,createdAt,updatedAt) VALUES (?,?,?,datetime('now'),datetime('now'))",
      )
      .run(userId, "instance@example.test", userId);
    await configureTelegram(runtime);
    await start(runtime, "instance");
    const attempt = await runtime.repository.getCurrentExecutionAttempt(executionId, userId);
    const send = () =>
      runtime.executor.executeStep(executionId, {}, undefined, {
        userId,
        attemptId: attempt!.attemptId,
      });
    const response = await send();
    expect(await send()).toBe(response);
    expect(sent).toEqual([
      {
        chatId: "1234",
        text: expect.stringContaining("Action https://integration.test/executions/same-run"),
      },
    ]);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    await container.close();
  }
});

test("the lock stays in its own store and its trusted provider is not called on re-presentation", async () => {
  const sqlite = new Database(":memory:");
  const other = new Database(":memory:");
  try {
    const messages: string[] = [];
    const secret = generateEncryptionKey();
    const a = makeInstance(sqlite, "approval", undefined, {
      encryption: createSettingsEncryption(() => secret),
      telegram: () => ({
        getDefaultChatId: () => "1234",
        async sendMessage({ text }) {
          messages.push(text);
          return { ok: true };
        },
      }),
    });
    const b = makeInstance(other, "neighbor");
    await configureTelegram(a);
    const gate: WorkflowGraph = {
      metadata: { name: "Approval", version: "1.0.0", description: "Lock" },
      nodes: [
        { id: "start", type: "start", connections: { default: "gate" } },
        {
          id: "gate",
          type: "lock",
          reason: "Approve {{runUrl}}",
          connections: { unlocked: "end" },
        },
        { id: "end", type: "end" },
      ],
    };
    await start(a, "a", gate);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("https://approval.test/run/executions/same-run");
    expect(await a.bindings.services.lock.getActiveLock(executionId)).toMatchObject({
      reason: "Approve https://approval.test/run/executions/same-run",
    });
    expect(await b.bindings.services.lock.getActiveLock(executionId)).toBeNull();
    await a.executor.presentCurrentStep(executionId);
    expect(messages).toHaveLength(1);
  } finally {
    sqlite.close();
    other.close();
  }
});

test.each(["user-notification", "telegram-notification"] as const)(
  "%s sends text when there is no adapter for an optional image",
  async (type) => {
    const sqlite = new Database(":memory:");
    try {
      const messages: string[] = [];
      const secret = generateEncryptionKey();
      const runtime = makeInstance(sqlite, "offline", messages, {
        encryption: createSettingsEncryption(() => secret),
        telegram: () => ({
          getDefaultChatId: () => "1234",
          async sendMessage({ text }) {
            messages.push(text);
            return { ok: true };
          },
        }),
      });
      await configureTelegram(runtime);
      const notification: WorkflowGraph = {
        metadata: { name: "Notice", version: "1.0.0", description: "Optional image" },
        progress: { nodes: [{ id: "show", label: "Show" }] },
        nodes: [
          {
            id: "start",
            type: "start",
            progressNodeId: "show",
            connections: { default: "notice" },
          },
          {
            id: "notice",
            type,
            progressNodeId: "show",
            message: "Text is usable",
            attachProgressImage: true,
            connections: { default: "end" },
          },
          { id: "end", type: "end", progressNodeId: "show" },
        ],
      };
      const result = await start(runtime, "notice", notification);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Text is usable");
      expect(result).not.toContain("unconfirmed");
    } finally {
      sqlite.close();
    }
  },
);

test("a mandatory attachment with no delivery service is unavailable without a pending operation", async () => {
  const sqlite = new Database(":memory:");
  try {
    const messages: string[] = [];
    const runtime = makeInstance(sqlite, "offline", messages);
    const flow: WorkflowGraph = {
      metadata: graph.metadata,
      nodes: [
        { type: "start", id: "start", connections: { default: "send" } },
        {
          type: "user-notification",
          id: "send",
          message: "Report",
          attachment: {
            data: "b2s=",
            encoding: "base64",
            filename: "report.txt",
            mimeType: "text/plain",
            kind: "document",
          },
          connections: { default: "end", error: "failed" },
        },
        { type: "end", id: "end" },
        {
          type: "agent-directive",
          id: "failed",
          directive: "Attachment unavailable",
          completionCondition: "Reviewed",
          connections: { success: "end" },
        },
      ],
    };
    const result = await start(runtime, "upload", flow);
    expect(result).toContain("Attachment unavailable");
    expect(result).not.toContain("Collect the original operation");
    expect(messages).toEqual([]);
  } finally {
    sqlite.close();
  }
});
