import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ReconciliationNoticeProvider } from "../reconciliation-aware-server.js";
import { logToolFailure, toolFailure, type ToolLogger } from "../core/tool-failure.js";
import { PUBLIC_TOOL_INPUT_SCHEMAS } from "./public-tool-contract.js";
import type { McpPromptContext } from "@mcp-moira/shared";
import type { invokeToolDefinition } from "./tool-bindings.js";
import {
  TOOL_DEFINITIONS,
  getClaudeCodeToolSchema,
  getToolJsonSchema,
  resolveToolDescription,
} from "./tool-definitions.js";

type Invocation = ReturnType<typeof invokeToolDefinition>;

export function registerTools(
  mcpServer: McpServer,
  context: McpPromptContext | undefined,
  getReconciliationNotice: ReconciliationNoticeProvider,
  invoke: (definition: Parameters<typeof invokeToolDefinition>[0], params: unknown) => Invocation,
  logger: ToolLogger,
  inRequest: (call: () => Invocation) => Invocation = (call) => call(),
): void {
  for (const definition of TOOL_DEFINITIONS) {
    mcpServer.registerTool(
      definition.name,
      {
        description: resolveToolDescription(definition, context),
        inputSchema: PUBLIC_TOOL_INPUT_SCHEMAS[definition.name],
        ...(definition._meta ? { _meta: definition._meta } : {}),
      },
      (params: unknown) =>
        inRequest(async () => {
          let result: Awaited<Invocation>;
          try {
            result = await invoke(definition, params);
          } catch (error) {
            result = toolFailure(logger, definition.name, error);
          }
          // A failed advisory read must never replace an already completed action.
          let notice;
          try {
            notice = getReconciliationNotice();
          } catch (error) {
            logToolFailure(logger, definition.name, error, "MCP reconciliation notice unavailable");
          }
          return notice
            ? { ...result, content: [{ type: "text" as const, text: notice }, ...result.content] }
            : result;
        }),
    );
  }

  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const userAgent = extra.requestInfo?.headers["user-agent"];
    const claudeCode = typeof userAgent === "string" && /^claude-code\//i.test(userAgent);
    return {
      tools: TOOL_DEFINITIONS.map((definition) => {
        const schema = getToolJsonSchema(definition);
        return {
          name: definition.name,
          description: resolveToolDescription(definition, context),
          inputSchema: claudeCode ? getClaudeCodeToolSchema(schema) : schema,
          ...(definition._meta ? { _meta: definition._meta } : {}),
        };
      }),
    };
  });
}
