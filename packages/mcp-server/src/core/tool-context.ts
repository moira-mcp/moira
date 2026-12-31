import type { ToolLogger } from "./tool-failure.js";
import { getStaticArtifactsDomain } from "@mcp-moira/shared/urls";
import { type WorkflowRuntime, type IDataRepository } from "@mcp-moira/workflow-engine";
import type { WorkspaceSemanticServices } from "../tools/workspace-tools.js";
import type { MCPEngineClass } from "./mcp-engine.js";

export interface McpAdapters {
  staticDomain: string;
  workspace?: () => Promise<WorkspaceSemanticServices>;
  registerWebhook?: true | ((token: string, url: string, secret: string) => Promise<void>);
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
  toolLogger: ToolLogger;
  adapters: McpAdapters;
  engine: MCPEngineClass;
  workflow: WorkflowRuntime<IDataRepository>;
}

export function installedAdapters(): McpAdapters {
  return {
    get staticDomain() {
      return getStaticArtifactsDomain();
    },
    registerWebhook: true,
    async workspace() {
      const { getWorkspaceSemanticServices } = await import("@mcp-moira/web-backend/services");
      return getWorkspaceSemanticServices();
    },
  };
}
