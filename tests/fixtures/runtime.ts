import type Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { resolve } from "node:path";
import { MCP_TEXT_KEYS } from "@mcp-moira/shared";
import * as schema from "../../packages/shared/src/database/schema.js";
import {
  createWorkflowRuntime,
  CommunicationChannelRegistry,
  type WorkflowRuntimeOptions,
} from "@mcp-moira/workflow-engine";

export const userId = "same-owner";
export function makeInstance(
  sqlite: Database.Database,
  name: string,
  messages?: string[],
  extra: Partial<
    Pick<WorkflowRuntimeOptions, "runner" | "registry" | "telegram" | "encryption" | "fileOwner">
  > = {},
) {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve("packages/web-backend/drizzle") });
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
