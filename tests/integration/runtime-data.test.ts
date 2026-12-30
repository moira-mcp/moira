import { expect, jest, test } from "@jest/globals";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { resolve } from "node:path";
import {
  AuditAction,
  createApplicationServices,
  MCP_TEXT_KEYS,
  TokenManager,
} from "@mcp-moira/shared";
import { acquireSqliteWriter } from "@mcp-moira/shared/database/sqlite-write";
import {
  createSettingsEncryption,
  generateEncryptionKey,
} from "@mcp-moira/shared/settings-encryption";
import {
  DatabaseRepository,
  GraphValidator,
  type WorkflowGraph,
  ExtensionRegistry,
  getActiveExtensionRegistry,
  setActiveExtensionRegistry,
  EXTENSION_API_VERSION,
} from "@mcp-moira/workflow-engine";
import * as schema from "../../packages/shared/src/database/schema.js";

const userId = "runtime-user";
const key = MCP_TEXT_KEYS.systemPrompt;

function data(
  sqlite: Database.Database,
  admin: boolean,
  registry: ExtensionRegistry | null = null,
) {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve("packages/web-backend/drizzle") });
  const now = new Date().toISOString();
  db.insert(schema.user)
    .values({
      id: userId,
      email: "runtime@example.test",
      handle: "runtime-user",
      isAdmin: admin,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO globalSetting (key, value, type, label, category, sortOrder, updatedAt) VALUES (?, '', 'text', 'Prompt', 'mcp', 0, ?)",
    )
    .run(key, Date.now());
  const secret = generateEncryptionKey();
  const services = createApplicationServices(db, {
    encryption: createSettingsEncryption(() => secret),
    baseUrl: "https://example.test",
    validator: new GraphValidator(undefined, { extensionRegistry: registry }),
  });
  return { services, repo: new DatabaseRepository(services, registry) };
}

test("same local IDs keep separate rights, audited settings, attempts and file grants", async () => {
  const first = new Database(":memory:");
  const second = new Database(":memory:");
  try {
    const a = data(first, true);
    const b = data(second, false);
    const resource = { type: "execution" as const, id: "run", ownerId: "other" };
    expect(await a.services.authorization.can(userId, "administer", resource)).toBe(true);
    expect(await b.services.authorization.can(userId, "administer", resource)).toBe(false);
    await a.services.globalSettings.setValue(key, "First", userId);
    expect(await a.services.mcpText.getSystemPrompt()).toBe("First");
    expect(await b.services.mcpText.getSystemPrompt()).not.toBe("First");
    expect(await a.services.globalSettings.getHistory(key)).toHaveLength(1);
    expect(await b.services.globalSettings.getHistory(key)).toHaveLength(0);
    const action = AuditAction.ADMIN_GLOBAL_SETTINGS_UPDATE;
    expect(await a.repo.countAuditByActionAndResourceId(action, key)).toBe(1);
    expect(await b.repo.countAuditByActionAndResourceId(action, key)).toBe(0);
    const createdAt = Date.now();
    await a.repo.prepareStartExecutionAttempt({
      attemptId: "start-a",
      userId,
      reservedExecutionId: "run",
      workflowId: "example",
      workflowVersion: "1.0.0",
      workflowDigest: "version",
      requestPayload: "{}",
      inputFingerprint: "input",
      createdAt,
      expiresAt: createdAt + 60000,
    });
    expect(await a.repo.getExecutionAttempt("start-a")).toMatchObject({ state: "presented" });
    expect(await b.repo.getExecutionAttempt("start-a")).toBeNull();
    const token = await TokenManager.write(a.services.tokens, () =>
      a.services.tokens.createUploadToken(userId),
    );
    expect(a.services.tokens.validateToken(token, "upload")?.userId).toBe(userId);
    expect(b.services.tokens.validateToken(token, "upload")).toBeNull();
    first.close();
    const next = await TokenManager.write(b.services.tokens, () =>
      b.services.tokens.createUploadToken(userId),
    );
    expect(b.services.tokens.validateToken(next, "upload")?.userId).toBe(userId);
  } finally {
    if (first.open) first.close();
    second.close();
  }
});

test("scheduled token cleanup belongs to the instance that started it", async () => {
  const first = new Database(":memory:");
  const second = new Database(":memory:");
  try {
    const a = data(first, true).services.tokens;
    const b = data(second, false).services.tokens;
    jest.useFakeTimers();
    const expiredA = a.createUploadToken(userId, 1000);
    const expiredB = b.createUploadToken(userId, 1000);
    const lease = await acquireSqliteWriter(first);
    a.startCleanup();
    let stopped = false;
    try {
      await jest.advanceTimersByTimeAsync(300000);
      const stopping = a.stopCleanup().then(() => {
        stopped = true;
      });
      try {
        const token = await TokenManager.write(b, () => b.createUploadToken(userId));
        expect(b.validateToken(token, "upload")?.userId).toBe(userId);
        expect(stopped).toBe(false);
      } finally {
        lease.rollback();
        await stopping;
      }
      expect(a.getTokenData(expiredA)).toBeUndefined();
      expect(b.getTokenData(expiredB)?.userId).toBe(userId);
      const retained = a.createUploadToken(userId, 1000);
      await jest.advanceTimersByTimeAsync(300000);
      expect(a.getTokenData(retained)?.userId).toBe(userId);
    } finally {
      await a.stopCleanup();
    }
  } finally {
    jest.useRealTimers();
    first.close();
    second.close();
  }
});

test("a pending token write waits for its own database while another instance writes", async () => {
  const first = new Database(":memory:");
  const second = new Database(":memory:");
  try {
    const a = data(first, true).services.tokens;
    const b = data(second, true).services.tokens;
    const lease = await acquireSqliteWriter(first);
    const pending = TokenManager.write(a, () => a.createUploadToken(userId));
    try {
      const token = await TokenManager.write(b, () => b.createUploadToken(userId));
      expect(b.validateToken(token, "upload")?.userId).toBe(userId);
      expect(first.prepare("SELECT count(*) AS n FROM workflow_tokens").get()).toEqual({ n: 0 });
    } finally {
      lease.rollback();
    }
    expect(a.validateToken(await pending, "upload")?.userId).toBe(userId);
  } finally {
    first.close();
    second.close();
  }
});

test("explicit settings protection covers built-in and extension values without a host key", async () => {
  const sqlite = new Database(":memory:");
  try {
    const registry = new ExtensionRegistry();
    registry.register({
      apiVersion: EXTENSION_API_VERSION,
      name: "instance",
      version: "1.0.0",
      entrypoint: "index.js",
      nodes: [
        {
          type: "instance.send",
          title: "Send",
          configSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
      settings: [{ key: "instance.token", type: "encrypted", label: "Token" }],
    });
    const { repo, services } = data(sqlite, true, registry);
    await repo.createSettingDefinition({
      key: "owner.private",
      type: "encrypted",
      category: "owner",
      label: "Private",
      required: false,
      adminOnly: false,
      protected: false,
    });
    const other = createApplicationServices(services.db, {
      baseUrl: "https://isolated.test",
      validator: new GraphValidator(undefined, { extensionRegistry: registry }),
    });
    const disabled = new DatabaseRepository(other, registry);
    for (const name of ["owner.private", "instance.token"]) {
      await repo.setSetting(userId, name, "sample-value");
      expect(await repo.getRawSettingValue(userId, name)).not.toBe("sample-value");
      expect(await repo.getSetting(userId, name)).toBe("sample-value");
      expect((await repo.getSettingsForBrowser(userId))[name]).toBe("●●●●●●●●alue");
      await expect(disabled.getSetting(userId, name)).rejects.toThrow(/key/i);
      await expect(disabled.setSetting(userId, name, "replacement")).rejects.toThrow(/key/i);
      expect((await disabled.getSettingsForBrowser(userId))[name]).toBe("●●●●●●●●");
    }
    expect(() =>
      createApplicationServices(services.db, { baseUrl: "", validator: new GraphValidator() }),
    ).toThrow(/base URL/);
  } finally {
    sqlite.close();
  }
});

test("rollback honors late activation while explicit registries remain independent", async () => {
  const previous = getActiveExtensionRegistry();
  const sqlite = new Database(":memory:");
  try {
    setActiveExtensionRegistry(null);
    const { services } = data(sqlite, true);
    const installed = createApplicationServices(services.db, {
      baseUrl: "https://example.test",
      validator: new GraphValidator(),
    });
    const beforeActivation = installed.workflow;
    const graph: WorkflowGraph = {
      metadata: { name: "Historical", version: "1.0.0", description: "Extension removed" },
      nodes: [
        { id: "start", type: "start", connections: { default: "send" } },
        { id: "send", type: "instance.send", config: {}, connections: { success: "end" } },
        { id: "end", type: "end" },
      ] as WorkflowGraph["nodes"],
    };
    const old = await services.workflow.save({ graph, userId });
    expect(old.validation?.status).toBe("valid");
    const next = await services.workflow.save({
      graph: {
        ...graph,
        id: old.id,
        nodes: [
          { id: "start", type: "start", connections: { default: "end" } },
          { id: "end", type: "end" },
        ],
      },
      userId,
      isUpdate: true,
      expectedRevision: old.revision,
    });
    expect(next.validation?.status).toBe("valid");
    setActiveExtensionRegistry(new ExtensionRegistry());
    expect((await services.workflowMutation.validate(graph)).status).toBe("valid");
    await expect(
      beforeActivation.rollback(old.id, userId, old.historyRevision, next.revision),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await services.workflow.history(old.id, userId)).toHaveLength(2);
  } finally {
    setActiveExtensionRegistry(previous);
    sqlite.close();
  }
});
