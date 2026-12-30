import type Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { fileURLToPath } from "node:url";
import type { ToolContext } from "../../packages/mcp-server/src/core/tool-context.js";
import { MCPEngineClass } from "../../packages/mcp-server/src/core/mcp-engine.js";
import { getDatabase, MCP_TEXT_KEYS } from "@mcp-moira/shared";
import * as schema from "../../packages/shared/src/database/schema.js";
import {
  createWorkflowRuntime,
  CommunicationChannelRegistry,
  type WorkflowRuntimeOptions,
} from "@mcp-moira/workflow-engine";

/** Borrow the integration database seen by the web and SQL fixtures. No installed adapters. */
export function integrationTools(options: Partial<WorkflowRuntimeOptions> = {}) {
  const workflow = createWorkflowRuntime(integrationOptions(options));
  return { workflow, engine: new MCPEngineClass(workflow), adapters: testAdapters() };
}

export function memoryTools(options: Partial<WorkflowRuntimeOptions> = {}) {
  const workflow = createWorkflowRuntime(integrationOptions(options), "memory");
  return { workflow, engine: new MCPEngineClass(workflow), adapters: testAdapters() };
}

/** Bind a direct tool once when a suite uses it repeatedly. */
export function bindTool<P, R>(tools: ToolContext, call: (params: P, tools: ToolContext) => R) {
  return (params: P) => call(params, tools);
}

function testAdapters() {
  return { staticDomain: "static.integration.test" };
}

function integrationOptions(options: Partial<WorkflowRuntimeOptions>) {
  return {
    baseUrl: "https://integration.test",
    appPrefix: "",
    ...options,
    db: options.db ?? getDatabase(),
  };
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

export function makeInstance(
  sqlite: Database.Database,
  name: string,
  messages?: string[],
  extra: Partial<
    Pick<WorkflowRuntimeOptions, "runner" | "registry" | "telegram" | "encryption" | "fileOwner">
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
  const channels = new CommunicationChannelRegistry();
  if (messages)
    channels.register({
      id: "capture",
      provider: "capture",
      capabilities: { text: true, image: false, document: false, trusted: false },
      metadata: { title: "Capture", origin: "extension", settingKeys: [] },
      isConfigured: async () => true,
      deliver: async ({ text }) => {
        messages.push(text);
      },
    });
  return createWorkflowRuntime({
    db,
    baseUrl: "https://" + name + ".test",
    appPrefix: "/run",
    channels,
    ...extra,
  });
}
