import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { fileURLToPath } from "node:url";
import {
  installedAdapters,
  type ToolContext,
} from "../../packages/mcp-server/src/core/tool-context.js";
import {
  createMoiraContainer,
  toolRegistrations,
} from "../../packages/mcp-server/src/application.js";
import { ServiceContainer } from "@mcp-moira/shared/services";
import { getDatabase, MCP_TEXT_KEYS } from "@mcp-moira/shared";
import * as schema from "../../packages/shared/src/database/schema.js";
import {
  createWorkflowRuntime,
  CommunicationChannelRegistry,
  type WorkflowRuntimeOptions,
  type WorkflowRuntime,
  memoryRegistrations,
  installedWorkflowRegistrations,
  isCurrentInstallation,
} from "@mcp-moira/workflow-engine";

/** The ordinary registration set with only local, per-instance inputs. */
export function createTestMoira() {
  return createMoiraContainer()
    .registerFactory("db", (_, onClose) => {
      const sqlite = new Database(":memory:");
      onClose(() => {
        sqlite.close();
      });
      return runtimeDatabase(sqlite);
    })
    .registerFactory("adapters", () => ({ staticDomain: "static.integration.test" }))
    .registerFactory("baseUrl", () => "https://integration.test");
}

/** Integration suites that exercise the installed server's extension and transport settings. */
export function testInstallation() {
  let current: ReturnType<typeof createMoiraContainer> | undefined;
  return () => {
    if (!current || !isCurrentInstallation(current.resolve("runtime"))) {
      current = createMoiraContainer(installedWorkflowRegistrations).registerFactory(
        "adapters",
        installedAdapters,
      );
    }
    return current.resolve("tools");
  };
}

/** Deliberately borrow the integration database used by the web handler or SQL probe. */
export function integrationTools(options: Partial<WorkflowRuntimeOptions> = {}) {
  const container = createTestMoira().register("db", options.db ?? getDatabase());
  for (const key of Object.keys(options) as Array<keyof WorkflowRuntimeOptions>) {
    const value = options[key];
    if (value !== undefined) container.register(key, value);
  }
  return container.resolve("tools");
}

/** Only for pre-seeded, direct execution checks. It does not expose a public server. */
export function memoryContainer(db: WorkflowRuntimeOptions["db"]) {
  return new ServiceContainer(toolRegistrations(memoryRegistrations))
    .register("db", db)
    .register("adapters", { staticDomain: "static.integration.test" })
    .register("baseUrl", "https://integration.test");
}

export function memoryTools(
  options: Partial<WorkflowRuntimeOptions> & Pick<WorkflowRuntimeOptions, "db">,
) {
  const container = memoryContainer(options.db);
  for (const key of Object.keys(options) as Array<keyof WorkflowRuntimeOptions>) {
    const value = options[key];
    if (value !== undefined) container.register(key, value);
  }
  return container.resolve("tools");
}

/** Bind a direct tool once when a suite uses it repeatedly. */
export function bindTool<P, R>(tools: ToolContext, call: (params: P, tools: ToolContext) => R) {
  return (params: P) => call(params, tools);
}

export const userId = "same-owner";

export function runtimeDatabase(sqlite: Database.Database) {
  const db = drizzle(sqlite, { schema });
  migrate(db, {
    migrationsFolder: fileURLToPath(
      new URL("../../packages/web-backend/drizzle/", import.meta.url),
    ),
  });
  return db;
}

/** Observe the real notification pipeline at the local transport boundary. */
export function captureChannel(deliver: (text: string) => void | Promise<void>) {
  return new CommunicationChannelRegistry([
    {
      id: "capture",
      provider: "capture",
      capabilities: { text: true, image: false, document: false, trusted: false },
      metadata: { title: "Capture", origin: "extension", settingKeys: [] },
      isConfigured: async () => true,
      deliver: async ({ text }) => {
        await deliver(text);
      },
    },
  ]);
}

export function makeInstance(
  sqlite: Database.Database,
  name: string,
  messages?: string[],
  extra: Partial<
    Pick<
      WorkflowRuntimeOptions,
      "runner" | "registry" | "telegram" | "encryption" | "fileOwner" | "workflowRemindersEnabled"
    >
  > = {},
) {
  const db = runtimeDatabase(sqlite);
  const now = new Date().toISOString();
  db.insert(schema.user)
    .values({
      id: userId,
      email: "owner@example.test",
      handle: userId,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO globalSetting (key,value,type,label,category,sortOrder,updatedAt) VALUES (?,?,'text','Reminder','mcp',0,?)",
    )
    .run(MCP_TEXT_KEYS.systemReminder, "Only " + name, Date.now());
  const channels = messages
    ? captureChannel((text) => {
        messages.push(text);
      })
    : new CommunicationChannelRegistry();
  return createWorkflowRuntime({
    db,
    baseUrl: "https://" + name + ".test",
    appPrefix: "/run",
    channels,
    ...extra,
  });
}

export async function configureTelegram(a: WorkflowRuntime) {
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
