import { captureServiceLogPolicy } from "@mcp-moira/shared/logging/context";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createLogger,
  formatBuildDescription,
  getBuildInfo,
  getMcpServerVersion,
  formatWorkflowReconciliationNotice,
} from "@mcp-moira/shared";
import {
  type WorkflowRuntime,
  type WorkflowServices,
  type IDataRepository,
  type DatabaseRepository,
  databaseRegistrations,
} from "@mcp-moira/workflow-engine";
import { requiredService, ServiceContainer, type Registrations } from "@mcp-moira/shared/services";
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

interface DirectServices<R extends IDataRepository> extends WorkflowServices<R> {
  toolLogger: ToolContext["toolLogger"];
  adapters: McpAdapters;
  engine: MCPEngineClass;
  tools: ToolContext & { workflow: WorkflowRuntime<R> };
}

export interface MoiraServices extends DirectServices<DatabaseRepository> {
  mcp: ReturnType<typeof serve>;
}

/** Direct executor tests can use a partial repository. The public SDK requires one coherent catalog. */
export function toolRegistrations<R extends IDataRepository>(
  registrations: Registrations<WorkflowServices<R>>,
): Registrations<DirectServices<R>> {
  return {
    ...registrations,
    adapters: () => requiredService("adapters"),
    engine: ({ runtime }) => new MCPEngineClass(runtime),
    toolLogger: () => createLogger({ component: "MCPTools" }),
    tools: ({ engine, runtime, adapters, toolLogger }) => ({
      engine,
      workflow: runtime,
      adapters,
      toolLogger,
    }),
  };
}

export function createMoiraContainer(registrations = databaseRegistrations) {
  return new ServiceContainer<MoiraServices>({
    ...toolRegistrations(registrations),
    mcp: ({ tools }, onClose) => {
      const app = serve(tools);
      onClose(app.close, "drain");
      return app;
    },
  });
}

/** Existing embedders supply their own workflow runtime and retain ownership of its database. */
export function createMcpApplication(workflow: WorkflowRuntime, adapters: McpAdapters) {
  const container = createMoiraContainer()
    .register("runtime", workflow)
    .register("adapters", adapters);
  const app = container.resolve("mcp");
  return {
    ...app,
    close: () => container.close(),
  };
}

function serve(tools: ToolContext) {
  const { workflow, adapters } = tools;
  requireStaticDomain(adapters);
  const withLogs = captureServiceLogPolicy();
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
        registerTools(
          server,
          context,
          notice,
          (definition, params) => whileOpen(() => invokeToolDefinition(definition, params, tools)),
          tools.toolLogger,
          // Scope both the invocation and its failure handler. HTTP already owns its context.
          (call) =>
            withLogs(() =>
              requestContext.getStore() === identity ? call() : runWithMCPContext(principal, call),
            ),
        );
        return server;
      });
    },
    async close() {
      closed = true;
      await Promise.allSettled(pending);
    },
  };
}
