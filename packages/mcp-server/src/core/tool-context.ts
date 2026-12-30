import { getStaticArtifactsDomain } from "@mcp-moira/shared/urls";
import { createInstalledWorkflowRuntime, TelegramClient } from "@mcp-moira/workflow-engine";
import type { WorkspaceSemanticServices } from "../tools/workspace-tools.js";
import { MCPEngine, MCPEngineClass } from "./mcp-engine.js";

export interface McpAdapters {
  staticDomain: string;
  workspace?: () => Promise<WorkspaceSemanticServices>;
  registerWebhook?: (token: string, url: string, secret: string) => Promise<void>;
}

/** Resolve once per operation, before writing any artifact. Never fall back to host configuration. */
export function requireStaticDomain(adapters: McpAdapters): string {
  const domain = adapters?.staticDomain;
  if (typeof domain !== "string" || !domain.trim()) {
    throw new Error("MCP staticDomain is required");
  }
  return domain;
}

export interface ToolContext {
  adapters: McpAdapters;
  engine: MCPEngineClass;
  workflow: ReturnType<typeof createInstalledWorkflowRuntime>;
}

export function installedAdapters(): McpAdapters {
  return {
    get staticDomain() {
      return getStaticArtifactsDomain();
    },
    async workspace() {
      const { getWorkspaceSemanticServices } = await import("@mcp-moira/web-backend/services");
      return getWorkspaceSemanticServices();
    },
    async registerWebhook(botToken, url, secret) {
      await new TelegramClient({ botToken }).setWebhook(url, ["callback_query"], secret);
    },
  };
}

// Only for direct callers outside the registered server, including repository-backed tests.
export function installedTools(): ToolContext {
  let workflow: ToolContext["workflow"] | undefined;
  const adapters = installedAdapters();
  let engine: MCPEngineClass | undefined;
  return {
    adapters,
    get engine() {
      return (engine ??= MCPEngine.getInstance());
    },
    get workflow() {
      const engine = this.engine;
      return (workflow ??= engine.workflow ?? createInstalledWorkflowRuntime(engine));
    },
  };
}
