import { randomUUID } from "node:crypto";
import { withoutServiceLogs } from "@mcp-moira/shared/logging/context";
import { IsolatedValidation } from "../utils/schema-validator.js";
import { GraphExecutionEngine } from "./graph-execution-engine.js";
import type { INodeHandler, WorkflowGraph } from "../interfaces/core-interfaces.js";
import { AgentDirectiveHandler } from "../handlers/agent-directive-handler.js";
import { ConditionHandler } from "../handlers/condition-handler.js";
import { EndNodeHandler } from "../handlers/end-handler.js";
import { ExpressionHandler } from "../handlers/expression-handler.js";
import { completeMaterialize, EMPTY_COMPLETION_SCHEMA } from "../handlers/materialize-handler.js";
import { StartNodeHandler } from "../handlers/start-handler.js";
import { TeleportHandler, teleportTarget } from "../handlers/teleport-handler.js";
import {
  renderMaterializeBasePath,
  renderMaterializeFiles,
} from "../materialize/materialize-service.js";
import { AgentMessageQueue, AgentMessageType } from "../services/agent-message-queue.js";
import { InMemoryRepository } from "../storage/in-memory-repository.js";
import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import {
  isMaterializeNode,
  isStartNode,
  isUserNotificationNode,
  type ExecutionContext,
} from "../types/index.js";
import { NodeResultBuilder } from "../types/node-execution.js";
import type { EngineVisit } from "../utils/execution-visits.js";
import { textEscaper } from "../utils/notification-text.js";

export interface SimulationFrame {
  status: "waiting" | "completed" | "rejected" | "stopped";
  nodeId?: string;
  visits: EngineVisit[];
  directive?: string;
  completionCondition?: string;
  schema?: Record<string, unknown>;
  notifications: { nodeId: string; text: string }[];
  variables: Record<string, unknown>;
  reason?: string;
  rejection?: IsolatedValidation["rejection"];
}

/** Use the normal expansion passes, but never resolve a host, note or playbook. */
class LocalTemplates extends GraphTemplateProcessor {
  private readonly marker = randomUUID();

  constructor(encode?: (text: string) => string) {
    super(undefined, undefined, encode, () => "{{runUrl}}");
  }

  protected override missingValue(reference: string): string {
    return `${this.marker}:${reference};`;
  }

  // A later conditional can discard an unresolved slot. Check the surviving text before
  // restoring literal braces from escaped examples and runtime data.
  protected override unescapeTemplates(text: string): string {
    const missing = new RegExp(`${this.marker}:([^;]+);`, "u").exec(text);
    if (missing) throw new Error(`Missing template variable '${missing[1]}'`);
    const token = text.indexOf("{{");
    if (token !== -1)
      throw new Error(`Unsupported or unresolved template: ${text.slice(token, token + 80)}`);
    return super.unescapeTemplates(text);
  }

  override async processDirectiveAsyncWithReport(directive: string, context: ExecutionContext) {
    const text = await this.processDirectiveAsyncInternal(directive, context, [], "reject");
    return { text, unresolvedPlaybooks: [] };
  }
}

function localHandlers(): INodeHandler[] {
  const templates = new LocalTemplates();
  return [
    new StartNodeHandler(),
    new EndNodeHandler(),
    new ConditionHandler(),
    new ExpressionHandler(),
    new AgentDirectiveHandler(templates),
    new TeleportHandler(templates),
    {
      getNodeType: () => "materialize",
      async execute(node, context, queue, _repository, _engine, input, registry) {
        if (!isMaterializeNode(node)) throw new Error("Expected a materialize node");
        if (input !== undefined) return completeMaterialize(node.id, input);
        const base = await renderMaterializeBasePath(node, registry, context, templates);
        const files = await renderMaterializeFiles(node, registry, context, templates);
        queue.addMessage(
          node.id,
          `Simulated materialization into ${JSON.stringify(base)} (in memory only).\n` +
            files.map((file) => `- ${JSON.stringify(file.path)}`).join("\n"),
          "Complete with null or {}.",
          EMPTY_COMPLETION_SCHEMA,
        );
        return NodeResultBuilder.pause(node.id);
      },
    },
    {
      getNodeType: () => "user-notification",
      async execute(node, context, queue) {
        if (!isUserNotificationNode(node)) throw new Error("Expected a user-notification node");
        if (node.attachment || node.attachProgressImage) {
          throw new Error("Notification attachments are unsupported in simulation");
        }
        const body = new LocalTemplates(textEscaper(node.format)).processDirective(
          node.message,
          context,
        );
        queue.addNotification(node.id, body, "simulated");
        return NodeResultBuilder.continue(node.id, "default");
      },
    },
  ];
}

/** A single run of an authored graph. Each call returns only that cycle's observations. */
export class GraphSimulation {
  private readonly graph: WorkflowGraph;
  private readonly repository = withoutServiceLogs(() => new InMemoryRepository());
  private readonly validation = new IsolatedValidation();
  private readonly handlers = withoutServiceLogs(localHandlers);
  private readonly maxVisits: number;
  private context: ExecutionContext;
  private started = false;
  private waiting?: string;
  private visits = 0;

  constructor(graph: WorkflowGraph, options: { maxVisits?: number; executionId?: string } = {}) {
    this.graph = structuredClone(graph);
    this.maxVisits = options.maxVisits ?? 1000;
    if (!Number.isSafeInteger(this.maxVisits) || this.maxVisits < 1) {
      throw new RangeError("maxVisits must be a positive integer");
    }
    this.context = {
      variables: {},
      nodeStates: {},
      // Paired simulations can render the same synthetic ID in both revisions.
      executionId: options.executionId ?? randomUUID(),
      userId: "simulation",
      workflowId: graph.id ?? "simulation",
    };
  }

  async start(initial?: Record<string, unknown>): Promise<SimulationFrame> {
    if (this.started) throw new Error("Simulation already started");
    this.started = true;
    return this.cycle(this.graph.nodes.find(isStartNode)?.id, initial);
  }

  async advance(action: { input: unknown } | { teleportTo: string }): Promise<SimulationFrame> {
    const current = this.waiting;
    if (!current) throw new Error("Simulation is not waiting for an answer");
    this.waiting = undefined;
    if ("teleportTo" in action) {
      if ("input" in action) throw new Error("Answer a teleport on a separate step");
      return this.cycle(current, undefined, action.teleportTo);
    }
    return this.cycle(current, action.input);
  }

  private cycle(nodeId: string | undefined, input: unknown, teleportTo?: string) {
    return withoutServiceLogs(() =>
      this.validation.run(() => this.execute(nodeId, input, teleportTo)),
    );
  }

  private async execute(
    nodeId: string | undefined,
    input: unknown,
    teleportTo?: string,
  ): Promise<SimulationFrame> {
    const queue = new AgentMessageQueue();
    const frame: SimulationFrame = {
      status: "stopped",
      nodeId,
      visits: [],
      notifications: [],
      variables: this.context.variables,
    };
    const engine = new GraphExecutionEngine(this.repository, {
      isolated: {
        handlers: this.handlers,
        enter: (id) => {
          frame.nodeId = id;
          if (this.visits >= this.maxVisits)
            throw new Error(`Visit limit of ${this.maxVisits} reached`);
        },
        record: (visit) => {
          this.visits++;
          frame.visits.push(visit);
        },
        failure: (reason, invalidInput) => {
          if (
            invalidInput &&
            this.validation.rejection &&
            this.visits > 0 &&
            frame.visits.length === 0
          ) {
            frame.status = "rejected";
            frame.rejection = this.validation.rejection;
          }
          frame.reason = reason;
        },
      },
    });

    try {
      if (!nodeId) throw new Error("No start node found");
      const target = teleportTo === undefined ? nodeId : teleportTarget(this.graph, teleportTo).id;
      const result = await engine.executeGraph(
        this.graph,
        this.context,
        queue,
        target,
        structuredClone(input),
      );
      this.context = result.context;
      if (!frame.reason) frame.status = result.action === "complete" ? "completed" : "waiting";
      if (frame.status === "waiting" || frame.status === "rejected")
        this.waiting = result.nextNodeId;
    } catch (error) {
      frame.reason = error instanceof Error ? error.message : String(error);
    }
    if (frame.reason && frame.nodeId) frame.reason = `${frame.nodeId}: ${frame.reason}`;
    for (const message of queue.flush(this.context.executionId).messages) {
      if (message.type === AgentMessageType.NOTIFICATION) {
        frame.notifications.push({ nodeId: message.nodeId, text: message.notificationText });
      } else {
        frame.directive = message.directive;
        frame.completionCondition = message.completionCondition;
        frame.schema = message.inputSchema;
      }
    }
    return structuredClone(frame);
  }
}
