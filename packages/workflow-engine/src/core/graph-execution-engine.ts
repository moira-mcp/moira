import type { ExecutionBindings } from "../core/workflow-runtime.js";
/**
 * Graph Execution Engine - Core engine for executing workflow graphs until pause
 * Separated from UniversalGraphExecutor for clear responsibility division
 */

import {
  ExecutionContext,
  GraphNode,
  getNextNodeId,
  getNodeOutputScope,
  inlineGlobalInputs,
} from "../types/index.js";
import { NodeExecutionResult } from "../types/node-execution.js";
import { INodeHandler, WorkflowGraph } from "../interfaces/core-interfaces.js";
import { IDataRepository } from "../interfaces/data-repository.js";
import { AgentMessageQueue } from "../services/agent-message-queue.js";
import { missingExpressionVariables } from "../services/continuation-diagnosis.js";
import { createLogger, type WorkflowLogger } from "@mcp-moira/shared/logging/logger";
import {
  AppError,
  isOperationalError,
  ConfigurationError,
  InternalError,
  ValidationError,
} from "@mcp-moira/shared/errors";
import { sanitizeInput } from "@mcp-moira/shared/logging/sanitize-input";
import type { ExecutionError, ExecutionErrorType } from "@mcp-moira/shared/execution-error";
import { StartNodeHandler } from "../handlers/start-handler.js";
import { EndNodeHandler } from "../handlers/end-handler.js";
import { AgentDirectiveHandler } from "../handlers/agent-directive-handler.js";
import { ConditionHandler } from "../handlers/condition-handler.js";
import { TelegramNotificationHandler } from "../handlers/telegram-notification-handler.js";
import { UserNotificationHandler } from "../handlers/user-notification-handler.js";
import { inlineWait, SubgraphNodeHandler } from "../handlers/subgraph-handler.js";
import { ExpressionHandler } from "../handlers/expression-handler.js";
import { ReadNoteHandler } from "../handlers/read-note-handler.js";
import { WriteNoteHandler } from "../handlers/write-note-handler.js";
import { UpsertNoteHandler } from "../handlers/upsert-note-handler.js";
import { LockHandler } from "../handlers/lock-handler.js";
import { TeleportHandler } from "../handlers/teleport-handler.js";
import { MaterializeHandler } from "../handlers/materialize-handler.js";
import { ExtensionNodeHandler } from "../handlers/extension-node-handler.js";
import { getActiveExtensionRunnerClient } from "../extensions/extension-registry-provider.js";
import { ExtensionRegistry } from "../extensions/extension-registry.js";
import { IExtensionRunnerClient } from "../extensions/extension-runner-client.js";
import { isExtensionNode } from "../types/graph-nodes.js";
import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import { SchemaValidator } from "../utils/schema-validator.js";
import {
  diffVariables,
  snapshotVariables,
  type CycleOrigin,
  type EngineVisit,
} from "../utils/execution-visits.js";
import { notificationLiveRun } from "../services/notification-frame.js";

import {
  IGraphExecutionEngine,
  GraphExecutionResult,
} from "../interfaces/graph-execution-engine.js";
import { workflowStepDurationSeconds } from "@mcp-moira/shared/metrics";

/** Closed handler set and per-run observations for local, bounded execution. */
interface IsolatedExecution {
  handlers: readonly INodeHandler[];
  enter(nodeId: string): void;
  record(visit: EngineVisit): void;
  failure(reason: string, invalidInput: boolean): void;
}

/** Handlers that only need graph state and the caller's template policy. */
export function graphHandlers(templates?: GraphTemplateProcessor): INodeHandler[] {
  return [
    new StartNodeHandler(),
    new EndNodeHandler(),
    new AgentDirectiveHandler(templates),
    new ConditionHandler(),
    new ExpressionHandler(),
    new TeleportHandler(templates),
  ];
}

export class GraphExecutionEngine implements IGraphExecutionEngine {
  private nodeHandlers: Map<string, INodeHandler> = new Map();
  /** Custom node types known to this instance; null when no extensions are configured. */
  private extensionRegistry: ExtensionRegistry | null = null;
  private extensionHandler: ExtensionNodeHandler | null = null;
  private repository: IDataRepository;
  private logger: WorkflowLogger;
  private readonly bindings?: ExecutionBindings;
  private readonly isolated?: IsolatedExecution;

  constructor(
    repository: IDataRepository,
    options: {
      extensionRegistry?: ExtensionRegistry;
      extensionRunnerClient?: IExtensionRunnerClient;
      bindings?: ExecutionBindings;
      isolated?: IsolatedExecution;
    } = {},
  ) {
    this.repository = repository;
    this.bindings = options.bindings;
    this.logger = createLogger({ component: "GraphExecutionEngine" });
    if (options.isolated) {
      this.isolated = options.isolated;
      this.registerHandlers(options.isolated.handlers);
      return;
    }
    // Without a registry no custom node types can be resolved.
    this.extensionRegistry = options.bindings
      ? options.bindings.registry
      : (options.extensionRegistry ?? null);
    this.extensionHandler = this.extensionRegistry
      ? // The client falls back to the process default for the same reason the registry does, and
        // it is done here because this is the single place the extension handler is constructed:
        // an engine built without it would refuse exactly the nodes validation accepted.
        new ExtensionNodeHandler(
          this.extensionRegistry,
          options.bindings
            ? options.bindings.runner
            : (options.extensionRunnerClient ?? getActiveExtensionRunnerClient()),
          options.bindings?.templates,
        )
      : null;
    this.logger.info("Graph Execution Engine initialized - factory pattern");
    try {
      this.initializeAllHandlers();
      this.logger.info("All handlers initialized successfully");
    } catch (error) {
      this.logger.error("CRITICAL: Handler initialization failed", error);
      throw error;
    }
  }

  private registerHandlers(handlers: readonly INodeHandler[]) {
    for (const handler of handlers) this.nodeHandlers.set(handler.getNodeType(), handler);
  }

  private initializeAllHandlers(): void {
    const env = this.bindings;
    const templates = env?.templates;
    this.registerHandlers([
      ...graphHandlers(templates),
      new TelegramNotificationHandler(env?.attachments, env),
      new UserNotificationHandler(env?.communication, env?.attachments, env),
      new SubgraphNodeHandler(),
      new ReadNoteHandler(env?.services.note, templates),
      new WriteNoteHandler(env?.services.note, templates),
      new UpsertNoteHandler(env?.services.note, templates),
      new LockHandler(env),
      new MaterializeHandler(env?.services.tokens, env?.baseUrl, templates),
    ]);

    this.logger.info("All handlers initialized inside engine", {
      handlerCount: this.nodeHandlers.size,
    });
  }

  /**
   * Built-in types come from the handler map. A namespaced type is also served by the extension
   * handler while a configured registry is unreachable, so that state can follow the node's normal
   * error route instead of being misreported as an absent installation.
   */
  private resolveHandler(node: GraphNode): INodeHandler | undefined {
    const builtin = this.nodeHandlers.get(node.type);
    if (builtin) return builtin;
    if (
      isExtensionNode(node) &&
      this.extensionHandler &&
      (this.extensionRegistry?.has(node.type) || this.extensionRegistry?.origin === "unreachable")
    ) {
      return this.extensionHandler;
    }
    return undefined;
  }

  /**
   * A node type that looks like an extension type is a different situation from a typo, and the
   * message must say so — otherwise an installation without the extension reads as a broken graph.
   */
  private describeMissingHandler(node: GraphNode): string {
    if (this.isolated) return `Unsupported node type in simulation: ${node.type}`;
    if (isExtensionNode(node)) {
      return `Node type '${node.type}' belongs to an extension that is not currently installed`;
    }
    return `No handler for node type: ${node.type}`;
  }

  /**
   * Present a waiting node in isolation. This deliberately does not use executeGraph():
   * a preparation failure may select the node's error output, and a read-only presentation must
   * never follow that connection or execute a successor.
   */
  async presentPausedNode(
    graph: WorkflowGraph,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    nodeId: string,
  ): Promise<void> {
    if (this.isolated) throw new ConfigurationError("Live presentation unavailable in simulation");
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) {
      throw new ConfigurationError(`Node '${nodeId}' not found in workflow`, {
        executionId: context.executionId,
        workflowId: context.workflowId,
        nodeId,
      });
    }
    if (node.type === "subgraph") {
      const child = inlineWait(context, nodeId);
      if (child?.kind === "waiting") {
        return this.presentPausedNode(
          child.graph,
          { ...child.context, userId: context.userId },
          messageQueue,
          child.node.id,
        );
      }
      if (child?.kind === "unsafe") {
        messageQueue.addNotification(
          nodeId,
          `Child node '${child.nodeId}' cannot be presented safely. Verify the original operation's outcome before continuing.`,
          "presentation_missing",
        );
        return;
      }
    }
    if (node.type === "lock" || node.type === "subgraph") {
      if (node.type === "lock") {
        const lock = await LockHandler.getExistingLock(
          {
            ...context,
            _templateFragmentVars: GraphTemplateProcessor.computeFragmentVars(
              graph.variableRegistry,
            ),
          },
          node,
          this.bindings,
        );
        if (lock) {
          LockHandler.presentExistingLock(nodeId, lock, messageQueue);
        } else {
          messageQueue.addNotification(
            nodeId,
            "No matching approval request is available. This read sent nothing. Resolve any delivery problem before using this attempt without teleportTo to request approval.",
            "presentation_missing",
          );
        }
        return;
      }
      const effect = "A step may start the child workflow or submit an answer to its current step.";
      messageQueue.addNotification(
        nodeId,
        `No saved presentation for ${node.type} node '${nodeId}'. This read did not run it. ` +
          `${effect} Inspect execution_context first. Use this attempt only for an intended step. Never guess a missing answer.`,
        "presentation_missing",
      );
      return;
    }
    if (
      node.type !== "materialize" &&
      node.type !== "agent-directive" &&
      node.type !== "teleport"
    ) {
      throw new ConfigurationError(`Node '${nodeId}' does not support safe re-presentation`, {
        executionId: context.executionId,
        workflowId: context.workflowId,
        nodeId,
        nodeType: node.type,
      });
    }

    const handler = this.nodeHandlers.get(node.type);
    if (!handler) {
      throw new ConfigurationError(`No handler for node type: ${node.type}`, {
        executionId: context.executionId,
        workflowId: context.workflowId,
        nodeId,
      });
    }

    const presentationContext: ExecutionContext = {
      ...context,
      variables: { ...context.variables },
      nodeStates: { ...context.nodeStates },
      _templateFragmentVars: GraphTemplateProcessor.computeFragmentVars(graph.variableRegistry),
    };
    const result = await handler.execute(
      inlineGlobalInputs(node, graph.variableRegistry),
      presentationContext,
      messageQueue,
      this.repository,
      this,
      undefined,
      graph.variableRegistry,
    );

    if (result.action !== "pause") {
      const preparationError =
        typeof result.data?.error === "string" ? `: ${result.data.error}` : "";
      throw new ValidationError(
        `${node.type === "materialize" ? "Materialize" : node.type} node '${nodeId}' could not be presented${preparationError}`,
        {
          executionId: context.executionId,
          workflowId: context.workflowId,
          nodeId,
          resultAction: result.action,
          outputPath: result.outputPath,
        },
      );
    }
  }

  /**
   * Execute workflow graph until pause, completion, or error (stateless)
   */
  async executeGraph(
    graph: WorkflowGraph,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    startNodeId: string,
    userInput?: unknown,
    origin?: CycleOrigin,
  ): Promise<GraphExecutionResult> {
    this.logger.debug("Starting stateless graph execution", {
      executionId: context.executionId.slice(0, 8),
      startNodeId,
      hasUserInput: !!userInput,
    });

    let currentNodeId = startNodeId;
    let userInputConsumed = false; // Track if userInput has been consumed
    const updatedContext = { ...context }; // Copy context to avoid mutations
    const visitedNodes: string[] = []; // Track visited nodes for testing
    const visits: EngineVisit[] = []; // Route log entries of this cycle
    const nodeIds = new Set(graph.nodes.map((node) => node.id));

    const boundary = this.bindings?.executionBoundary;
    const reached = (phase: "before" | "after") =>
      boundary?.({
        phase,
        executionId: context.executionId,
        workflowId: context.workflowId,
        nodeId: currentNodeId,
        variables: updatedContext.variables,
      });
    const stopped = (nextNodeId: string): GraphExecutionResult => ({
      action: "boundary",
      context: updatedContext,
      nextNodeId,
      visitedNodes,
      visits,
    });

    while (currentNodeId) {
      this.isolated?.enter(currentNodeId);
      const currentNode = graph.nodes.find((n) => n.id === currentNodeId);
      if (!currentNode) {
        throw new ConfigurationError(`Node '${currentNodeId}' not found in workflow`, {
          executionId: context.executionId,
          workflowId: context.workflowId,
          nodeId: currentNodeId,
        });
      }

      // Resuming an open wait is not a second arrival at the same visit.
      if (boundary && (visits.length > 0 || userInput === undefined) && reached("before"))
        return stopped(currentNodeId);

      // Track visited node
      visitedNodes.push(currentNodeId);
      const variablesBefore = snapshotVariables(updatedContext.variables);
      const enteredAt = Date.now();
      const recordVisit = (
        exitKey: string | null,
        waited: boolean,
        answeredInline = false,
      ): void => {
        const visit: EngineVisit = {
          nodeId: currentNode.id,
          exitKey,
          ...(answeredInline ? { answeredInline: true } : {}),
          changes: diffVariables(variablesBefore, updatedContext.variables, nodeIds),
          waited,
          enteredAt,
          leftAt: exitKey === null ? undefined : Math.max(enteredAt, Date.now()),
        };
        visits.push(visit);
        this.isolated?.record(visit);
      };

      this.logger.debug("Executing node", {
        executionId: context.executionId.slice(0, 8),
        nodeId: currentNode.id,
        nodeType: currentNode.type,
        userInputConsumed,
        hasUserInput: !!userInput,
      });

      // Execute node
      const handler = this.resolveHandler(currentNode);
      if (!handler) {
        throw new ConfigurationError(this.describeMissingHandler(currentNode), {
          executionId: context.executionId,
          workflowId: context.workflowId,
          nodeId: currentNode.id,
          nodeType: currentNode.type,
        });
      }

      // Only the initial wait can resume an approval. A fresh arrival, including
      // a loop, must ignore old references and values written by preceding nodes.
      if (currentNode.type === "lock" && visits.length > 0) delete updatedContext.variables._lockId;

      // Pass userInput ONLY to first node that receives it (startNodeId), then mark as consumed
      // This prevents userInput from being re-used when workflow loops back to the same node
      const nodeInput =
        !userInputConsumed && currentNode.id === startNodeId ? userInput : undefined;

      this.logger.info("CALLING NODE HANDLER", {
        nodeId: currentNode.id,
        nodeType: currentNode.type,
        hasNodeInput: !!nodeInput,
        nodeInputType: typeof nodeInput,
        nodeInputKeys: nodeInput && typeof nodeInput === "object" ? Object.keys(nodeInput) : null,
        nodeInputData: nodeInput,
        userInputConsumed,
        executionId: context.executionId.slice(0, 8),
      });

      // Mark userInput as consumed after passing it to the first node
      if (nodeInput !== undefined) {
        userInputConsumed = true;
      }

      // Measure node execution duration
      const startTime = process.hrtime.bigint();
      let nodeResult: NodeExecutionResult;

      // For agent-facing nodes, inline declared global inputs from the registry so the agent sees
      // and is validated against a plain combined schema (it never sees the global/local split).
      // The result is still routed by the ORIGINAL node's declaration below.
      const executableNode =
        currentNode.type === "agent-directive" || currentNode.type === "teleport"
          ? inlineGlobalInputs(currentNode, graph.variableRegistry)
          : currentNode;

      // Tell the template processor which registry variables are author-authored
      // template fragments (their default carries live {{...}}) so it expands those while
      // neutralizing runtime data values (the injection vectors).
      updatedContext._templateFragmentVars = GraphTemplateProcessor.computeFragmentVars(
        graph.variableRegistry,
      );

      try {
        nodeResult = await handler.execute(
          executableNode,
          updatedContext,
          messageQueue,
          this.repository,
          this,
          nodeInput,
          graph.variableRegistry,
          origin
            ? notificationLiveRun(origin, visits, updatedContext.variables, currentNode.id)
            : undefined,
        );
      } catch (handlerError) {
        // Handler threw exception - this is the boundary for handler errors
        // Log errors to the persistent errors array and pause for retry.
        const errorMessage =
          handlerError instanceof Error ? handlerError.message : String(handlerError);

        // Determine error type for error log
        let errorType: ExecutionErrorType = "handler";
        if (handlerError instanceof ValidationError) {
          errorType = "validation";
        } else if (!isOperationalError(handlerError)) {
          // Programmer error - ERROR level, rethrow to upper boundary
          // These are NOT logged to errors array - they indicate bugs that need fixing
          this.logger.error("Handler execution failed (programmer error)", {
            executionId: context.executionId,
            workflowId: context.workflowId,
            userId: context.userId,
            nodeId: currentNode.id,
            nodeType: currentNode.type,
            error: errorMessage,
          });
          throw handlerError;
        }

        // Create execution error with sanitized input
        const { inputData: sanitizedInput } = sanitizeInput(nodeInput);

        // For validation errors with context, include the detailed error list in the message.
        // This ensures Error History in UI shows useful information instead of just "Input validation failed"
        let persistedMessage = errorMessage;
        if (
          errorType === "validation" &&
          handlerError instanceof ValidationError &&
          handlerError.context?.validationContext
        ) {
          const validationContext = handlerError.context.validationContext as {
            errors: string[];
          };
          if (validationContext.errors && validationContext.errors.length > 0) {
            // Join errors with newlines for readable display in UI
            persistedMessage = validationContext.errors.join("\n");
          }
        }

        const executionError: ExecutionError = {
          timestamp: Date.now(),
          nodeId: currentNode.id,
          errorType,
          message: persistedMessage,
          input: sanitizedInput,
        };

        // Append error to execution's persistent error log
        await this.repository.appendError(context.executionId, executionError);
        this.isolated?.failure(
          persistedMessage,
          handlerError instanceof ValidationError &&
            Boolean(handlerError.context?.validationContext),
        );

        // Log with appropriate level
        if (errorType === "validation") {
          this.logger.warn("Validation error - logged and allowing retry", {
            executionId: context.executionId,
            workflowId: context.workflowId,
            nodeId: currentNode.id,
            error: errorMessage,
          });
        } else {
          this.logger.warn("Handler error - logged and allowing retry", {
            executionId: context.executionId,
            workflowId: context.workflowId,
            userId: context.userId,
            nodeId: currentNode.id,
            nodeType: currentNode.type,
            errorCode: handlerError instanceof AppError ? handlerError.code : "UNKNOWN",
            error: errorMessage,
          });
        }

        // Add error message to queue so agent sees it and can retry
        // Include schema and input context when formatting validation errors.
        let agentErrorMessage: string;

        if (
          errorType === "validation" &&
          handlerError instanceof ValidationError &&
          handlerError.context?.validationContext
        ) {
          // Rich validation error with context - use comprehensive agent-friendly format
          const validationContext = handlerError.context.validationContext as {
            schema?: Record<string, unknown>;
            input: unknown;
            errors: string[];
          };
          agentErrorMessage = SchemaValidator.formatValidationErrorForAgent(
            validationContext.schema,
            validationContext.input,
            validationContext.errors,
          );
        } else {
          // Fallback for other errors (handler errors, validation without context)
          const errorTypeLabel = errorType === "validation" ? "VALIDATION ERROR" : "ERROR";
          agentErrorMessage = `${errorTypeLabel}:\n${errorMessage}\n\nPlease retry with correct input.`;
        }

        const missingState =
          currentNode.type === "agent-directive" &&
          handlerError instanceof ValidationError &&
          typeof handlerError.context?.expressionIndex === "number"
            ? missingExpressionVariables(
                currentNode,
                updatedContext.variables,
                graph.variableRegistry,
                handlerError.context.expressionIndex as number,
              )
            : [];
        const unresolvedRoot =
          handlerError instanceof ValidationError
            ? handlerError.context?.expressionUnresolvedRoot
            : undefined;
        const blockedByMissingState =
          typeof unresolvedRoot === "string" && missingState.includes(unresolvedRoot);
        if (blockedByMissingState) {
          agentErrorMessage =
            `STEP_BLOCKED: This step's expression needs saved execution variables that its answer ` +
            `cannot supply: ${missingState.join(", ")}. Do not retry the same answer. ` +
            `Call execution({ action: "diagnose", executionId: "${context.executionId}" }), ` +
            `then execution({ action: "recover", executionId: "${context.executionId}", ` +
            `nodeId: "${currentNode.id}", variableValues: { ... } }) with the missing values.`;
        }

        messageQueue.addMessage(
          currentNode.id,
          agentErrorMessage,
          blockedByMissingState
            ? "Recover the missing execution state before answering this step"
            : "Resolve the error and provide valid input",
          undefined,
        );

        // Return pause instead of error - execution stays running
        recordVisit(null, true);
        return {
          action: "pause",
          context: updatedContext,
          nextNodeId: currentNode.id,
          visitedNodes,
          visits,
          ...(visits.length === 1 ? { refusal: executionError } : {}),
        };
      }

      if (nodeResult.action === "boundary") {
        recordVisit(null, false, nodeResult.answeredInline);
        return stopped(currentNodeId);
      }

      const endTime = process.hrtime.bigint();
      const durationSeconds = Number(endTime - startTime) / 1e9;

      // Record step duration metric
      if (!this.isolated) {
        workflowStepDurationSeconds.observe(
          { workflow_id: graph.id, node_type: currentNode.type },
          durationSeconds,
        );
      }

      this.logger.info("NODE HANDLER RETURNED", {
        nodeId: currentNode.id,
        action: nodeResult.action,
        outputPath: nodeResult.outputPath,
        hasData: !!nodeResult.data,
        dataKeys:
          nodeResult.data && typeof nodeResult.data === "object"
            ? Object.keys(nodeResult.data)
            : null,
        executionId: context.executionId.slice(0, 8),
      });

      this.logger.debug("Node handler returned", {
        nodeId: currentNode.id,
        action: nodeResult.action,
        outputPath: nodeResult.outputPath,
      });

      // Merge node data into context, routed by the node's explicit output-scope declaration.
      //
      // Explicit-scope model:
      //  - Every node result is written into its node-local scope (context.variables[nodeId]);
      //    local outputs are referenced as `node-id.name`.
      //  - A result key declared in the node's `globalInputs` is ALSO written to the top level
      //    (global scope, readable by bare name). The name must be a declared registry global
      //    (enforced by flow validation); there is no implicit name-match promotion.
      //  - A result key that is neither a declared global write nor a described local output is
      //    rejected — there is no undeclared runtime bucket.
      //  - The start node is the global-seeding entry point: it seeds registry defaults and writes
      //    its own initialData / input values to the global scope.
      if (nodeResult.data !== undefined && nodeResult.data !== null) {
        // A node result is only key-routed when it is a plain object. A scalar/array result
        // (e.g. an agent-directive whose inputSchema is `{ type: "string" }`) has no named
        // outputs to map into global/local scopes — it is stored verbatim in the node-local
        // scope under the node id and carries no global contract.
        const isPlainObjectResult =
          typeof nodeResult.data === "object" && !Array.isArray(nodeResult.data);

        if (!isPlainObjectResult) {
          updatedContext.variables[currentNode.id] = nodeResult.data;
        } else {
          // Node-local scope (always holds the full result).
          updatedContext.variables[currentNode.id] = {
            ...((updatedContext.variables[currentNode.id] as Record<string, unknown>) || {}),
            ...nodeResult.data,
          };

          const registry = graph.variableRegistry;

          if (currentNode.type === "start") {
            if (registry) {
              // Seed declared global defaults first; explicit values below take precedence.
              for (const [name, def] of Object.entries(registry)) {
                if (def.default !== undefined && !(name in updatedContext.variables)) {
                  updatedContext.variables[name] = def.default;
                }
              }
            }
            // The start node writes all its values to the global scope (it is the seeding node).
            Object.assign(updatedContext.variables, nodeResult.data);
          } else if (currentNode.type === "agent-directive" || currentNode.type === "teleport") {
            // Agent-produced results are routed by the node's explicit output-scope declaration.
            const scope = getNodeOutputScope(currentNode);
            for (const [key, value] of Object.entries(nodeResult.data)) {
              if (scope.globalInputs.has(key)) {
                // Declared global write → top-level (bare-name) scope.
                updatedContext.variables[key] = value;
              } else if (!scope.localOutputs.has(key)) {
                // Neither a declared global write nor a described local output → reject.
                throw new ValidationError(
                  `Node '${currentNode.id}' produced undeclared output key '${key}'. Declare it in the node's inputSchema.globalInputs (global) or inputSchema.properties (node-local).`,
                  {
                    executionId: context.executionId,
                    workflowId: context.workflowId,
                    nodeId: currentNode.id,
                  },
                );
              }
              // local outputs are already in the node-local scope above.
            }
          } else if (currentNode.type === "expression") {
            // Expression assignments (e.g. `current_step_index = current_step_index + 1`) operate
            // on global variables by bare name, so they are written to the global (top-level) scope.
            Object.assign(updatedContext.variables, nodeResult.data);
          }
          // Other node types (condition/telegram/note/lock) write their handler-produced
          // bookkeeping data into the node-local scope only (done above); no global contract.
        }
      }

      // Expressions on a routing node (condition, agent-directive) assign declared globals by
      // bare name, exactly like a standalone expression node; the handler reports them apart
      // from the node's own data so the scope rules above do not reject them as undeclared.
      if (nodeResult.assignments && Object.keys(nodeResult.assignments).length > 0) {
        Object.assign(updatedContext.variables, nodeResult.assignments);
      }

      // Handle node action
      const actionResult = await this.handleNodeAction(
        updatedContext,
        currentNode,
        nodeResult,
        messageQueue,
        nodeInput,
      );
      if (actionResult) {
        // A pause (input wait, or an error the agent must retry) leaves the visit open; a
        // completion closes it without an exit.
        recordVisit(null, actionResult.action === "pause", nodeResult.answeredInline);
        // An end node can still return control to an outer graph. A real root
        // completion has no later handler to suppress and remains a completion.
        if (actionResult.action === "complete" && reached("after") && context._subgraphDepth)
          return stopped(currentNodeId);
        // Add visitedNodes to result before returning
        const { refusal, ...result } = actionResult;
        return {
          ...result,
          visitedNodes,
          visits,
          ...(visits.length === 1 && refusal ? { refusal } : {}),
        };
      }

      // Continue case - find next node
      if (nodeResult.action === "continue") {
        const nextNodeId = getNextNodeId(currentNode, nodeResult.outputPath!);
        if (!nextNodeId) {
          throw new ConfigurationError(
            `No connection found for output '${nodeResult.outputPath}' from node '${currentNode.id}'`,
            {
              executionId: context.executionId,
              workflowId: context.workflowId,
              nodeId: currentNode.id,
              nodeType: currentNode.type,
              outputPath: nodeResult.outputPath,
            },
          );
        }
        recordVisit(nodeResult.outputPath!, false);
        if (boundary && reached("after")) return stopped(nextNodeId);
        currentNodeId = nextNodeId;
      }
    }

    // Should not reach here in normal flow
    throw new InternalError("Execution ended without completion or pause", {
      executionId: context.executionId,
      workflowId: context.workflowId,
    });
  }

  /**
   * Handle node execution result actions (stateless)
   */
  private async handleNodeAction(
    context: ExecutionContext,
    currentNode: GraphNode,
    nodeResult: NodeExecutionResult,
    messageQueue: AgentMessageQueue,
    nodeInput: unknown,
  ): Promise<GraphExecutionResult | null> {
    switch (nodeResult.action) {
      case "pause":
        this.logger.info("Node requested pause", {
          nodeId: currentNode.id,
        });

        return {
          action: "pause",
          context,
          nextNodeId: currentNode.id,
          refusal: nodeResult.refusal,
        };

      case "continue":
        // Let main loop handle next node logic
        return null;

      case "complete":
        this.logger.info("Workflow completed", {
          executionId: context.executionId.slice(0, 8),
          finalNode: currentNode.id,
        });

        return { action: "complete", context };

      case "error": {
        // Handler returned error via result (not thrown)
        // Log to the errors array and return pause for retry.

        // Create execution error with sanitized input
        const { inputData: sanitizedInput } = sanitizeInput(nodeInput);
        const executionError: ExecutionError = {
          timestamp: Date.now(),
          nodeId: currentNode.id,
          errorType: "handler",
          message: nodeResult.error || "Unknown error",
          input: sanitizedInput,
        };

        // Append error to execution's persistent error log
        await this.repository.appendError(context.executionId, executionError);
        this.isolated?.failure(executionError.message, false);

        this.logger.warn("Handler returned error - logged and allowing retry", {
          executionId: context.executionId,
          workflowId: context.workflowId,
          nodeId: currentNode.id,
          error: nodeResult.error,
        });

        // Add error message to queue so agent sees it and can retry
        messageQueue.addMessage(
          currentNode.id,
          `ERROR:\n${nodeResult.error}\n\nPlease retry with correct input.`,
          "Resolve the error and provide valid input",
          undefined,
        );

        // Return pause instead of error - execution stays running
        return { action: "pause", context, nextNodeId: currentNode.id, refusal: executionError };
      }

      default: {
        throw new InternalError(`Unknown node action: ${nodeResult.action}`, {
          action: nodeResult.action,
          nodeId: currentNode.id,
        });
      }
    }
  }
}
