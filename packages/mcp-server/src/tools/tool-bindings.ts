import type { ToolContext } from "../core/tool-context.js";
import type { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type {
  AnyToolDefinition,
  InternalToolDefinition,
  InternalToolName,
  ToolResponsePolicy,
} from "./tool-definitions.js";
import {
  renderToolReference,
  resolvePublicTool,
  getInternalToolDefinition,
} from "./tool-definitions.js";
import { WORKSPACE_TOOL_SCHEMAS, type WorkspaceToolName } from "./workspace-tool-contract.js";

export type ToolCallResult = CallToolResult;

interface ToolResultLike {
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

type ToolInvocationResult = CallToolResult | ToolResultLike;
type DefinitionFor<Name extends InternalToolName> = Extract<InternalToolDefinition, { name: Name }>;
type ToolParams<Name extends InternalToolName> = z.infer<DefinitionFor<Name>["schema"]>;
type ToolBindings = {
  [Name in InternalToolName]: (
    params: ToolParams<Name>,
    tools: ToolContext,
  ) => Promise<ToolInvocationResult>;
};

function isToolResultLike(result: ToolInvocationResult): result is ToolResultLike {
  return typeof (result as ToolResultLike).success === "boolean";
}

function renderToolResult(result: ToolResultLike, policy: ToolResponsePolicy): CallToolResult {
  if (!result.success) {
    if (result.code) {
      const error = result.error ?? "Unknown error";
      return {
        content: [{ type: "text", text: `Error: ${result.code}: ${error}` }],
        structuredContent: { success: false, code: result.code, error },
        isError: true,
      };
    }
    return { content: [{ type: "text", text: `Error: ${result.error ?? "Unknown error"}` }] };
  }
  const text =
    policy === "json"
      ? (JSON.stringify(result.data, null, 2) ?? "No result")
      : typeof result.data === "string"
        ? result.data
        : result.data === undefined
          ? "No result"
          : JSON.stringify(result.data, null, 2);
  return { content: [{ type: "text", text }] };
}

export const TOOL_BINDINGS = {
  list: async (params, tools) => (await import("./list-workflows.js")).listWorkflows(params, tools),
  reconciliation: async (params, tools) =>
    (await import("./manage-reconciliation.js")).manageReconciliation(params, tools),
  start: async (params, tools) =>
    (await import("./start-workflow.js")).startWorkflow(params, tools),
  step: async (params, tools) => {
    const result = await (await import("./execute-step.js")).executeStep(params, tools);
    if (!result.success) {
      return { content: [{ type: "text", text: result.error ?? "No result" }], isError: true };
    }
    return renderToolResult(result, "text");
  },
  manage: async (params, tools) =>
    (await import("./manage-workflow.js")).manageWorkflow(params, tools),
  help: async (params, tools) =>
    (await import("./get-help.js")).getHelp(params, () => renderToolReference("en"), tools),
  settings: async (params, tools) =>
    (await import("./manage-settings.js")).manageSettings(params, tools),
  token: async (params, tools) => {
    const result = await (
      await import("./create-workflow-token.js")
    ).createWorkflowToken(params, tools);
    if (!result.success) return renderToolResult(result, "formatted-text");
    const { formatUploadToken, formatDownloadToken } = await import("../messages/index.js");
    const text =
      params.action === "upload"
        ? formatUploadToken(result.data as Parameters<typeof formatUploadToken>[0])
        : formatDownloadToken(result.data as Parameters<typeof formatDownloadToken>[0]);
    return { content: [{ type: "text", text }] };
  },
  session: async (params, tools) => {
    const result = await (await import("./get-session-info.js")).getSessionInfo(params, tools);
    if (params.action !== "materialize" || !result.success) {
      return renderToolResult(result, "json-or-text");
    }
    const { formatMaterializeDelivery } = await import("../messages/index.js");
    const { files } = result.data as { files: Array<{ path: string; content: string }> };
    return { content: formatMaterializeDelivery(files) };
  },
  notes: async (params, tools) => (await import("./manage-notes.js")).manageNotes(params, tools),
  playbooks: async (params, tools) =>
    (await import("./manage-playbooks.js")).managePlaybooks(params, tools),
  artifacts: async (params, tools) =>
    (await import("./manage-artifacts.js")).manageArtifacts(params, tools),
  lock: async (params, tools) => (await import("./manage-locks.js")).manageLocks(params, tools),

  ...(Object.fromEntries(
    (Object.keys(WORKSPACE_TOOL_SCHEMAS) as WorkspaceToolName[]).map((name) => [
      name,
      async (params: unknown, tools: ToolContext) =>
        (await import("./workspace-tools.js")).executeWorkspaceTool(name, params, tools),
    ]),
  ) as {
    [Name in WorkspaceToolName]: (
      params: z.infer<(typeof WORKSPACE_TOOL_SCHEMAS)[Name]>,
      tools: ToolContext,
    ) => Promise<CallToolResult>;
  }),
} satisfies ToolBindings;

export async function invokeToolDefinition(
  definition: AnyToolDefinition,
  params: unknown,
  tools: ToolContext,
  bindings: typeof TOOL_BINDINGS = TOOL_BINDINGS,
): Promise<CallToolResult> {
  const resolved = resolvePublicTool(definition.name, params);
  const original = getInternalToolDefinition(resolved.purpose);
  // The public branch already validated the complete input. Re-parsing the former broad
  // published schema would strip authored graph extension fields before their owner sees them.
  const parsed = resolved.params;
  const invoke = bindings[original.name] as (
    validated: unknown,
    tools: ToolContext,
  ) => Promise<ToolInvocationResult>;
  const result = await invoke(parsed, tools);
  return isToolResultLike(result) ? renderToolResult(result, original.responsePolicy) : result;
}
