import { captureServiceLogPolicy } from "@mcp-moira/shared/logging/context";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  formatBuildDescription,
  getBuildInfo,
  getMcpServerVersion,
  formatWorkflowReconciliationNotice,
} from "@mcp-moira/shared";
import type { WorkflowRuntime } from "@mcp-moira/workflow-engine";
import { MCPEngineClass } from "./core/mcp-engine.js";
import {
  requestContext,
  runWithMCPContext,
  type MCPRequestContext,
} from "./core/request-context.js";
import { requireStaticDomain, type McpAdapters, type ToolContext } from "./core/tool-context.js";
import { buildReconciliationAwareInstructions } from "./reconciliation-aware-server.js";
import { registerTools } from "./tools/register-tools.js";
import { invokeToolDefinition } from "./tools/tool-bindings.js";

/** One application, many authenticated requests. The caller owns transports and storage. */
export function createMcpApplication(workflow: WorkflowRuntime, adapters: McpAdapters) {
  requireStaticDomain(adapters);
  const withLogs = captureServiceLogPolicy();
  const tools: ToolContext = { adapters, workflow, engine: new MCPEngineClass(workflow) };
  const { services } = workflow.bindings;
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  const notice = () => (closed ? null : formatWorkflowReconciliationNotice(services.sqlite));

  async function whileOpen<T>(operation: () => Promise<T>): Promise<T> {
    if (closed) throw new Error("MCP application closed");
    const work = withLogs(() => Promise.resolve().then(operation));
    pending.add(work);
    try {
      return await work;
    } finally {
      pending.delete(work);
    }
  }

  return {
    /** Pass the trusted identity from the transport, never an argument from a tool. */
    createServer(identity: MCPRequestContext) {
      const principal = { ...identity };
      const context = { agent: principal.agent, model: principal.model };
      return whileOpen(async () => {
        const prompt = await services.mcpText.getSystemPromptWithOverride(context);
        const server = new McpServer(
          {
            name: "mcp-moira",
            version: getMcpServerVersion(),
            title: "MCP Moira Workflow Engine",
            description: formatBuildDescription(getBuildInfo()),
          },
          {
            capabilities: { tools: {} },
            instructions: buildReconciliationAwareInstructions(prompt, notice),
          },
        );
        registerTools(server, context, notice, (definition, params) =>
          whileOpen(() => {
            const invoke = () => invokeToolDefinition(definition, params, tools);
            // HTTP already scoped this exact request and attached operation/audit metadata.
            return requestContext.getStore() === identity
              ? invoke()
              : runWithMCPContext(principal, invoke);
          }),
        );
        return server;
      });
    },
    async close() {
      closed = true;
      await Promise.allSettled(pending);
      await services.tokens.stopCleanup();
    },
  };
}
