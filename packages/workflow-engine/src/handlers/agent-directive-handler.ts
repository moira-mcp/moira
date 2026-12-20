/**
 * Agent Directive Handler - Message queue based communication
 * Uses AgentMessageQueue for decoupled communication
 */

import {
  GraphNode,
  AgentDirectiveNode,
  ExecutionContext,
  isAgentDirectiveNode,
  type VariableRegistry,
} from "../types/index.js";
import { routeNode } from "../services/node-routing.js";
import { NodeExecutionResult, NodeResultBuilder } from "../types/node-execution.js";
import { AgentMessageQueue } from "../services/agent-message-queue.js";
import { INodeHandler } from "../interfaces/core-interfaces.js";
import { IDataRepository } from "../interfaces/data-repository.js";
import { IGraphExecutionEngine } from "../interfaces/graph-execution-engine.js";
import { recordUnresolvedPlaybooks } from "../templates/playbook-degradation.js";
import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import { SchemaValidator } from "../utils/schema-validator.js";
import { createLogger } from "@mcp-moira/shared/logging/logger";
import { InternalError, ValidationError } from "@mcp-moira/shared/errors";

/**
 * Default schema for nodes without inputSchema
 * Accepts only: null or empty object {}
 * Rejects any object with properties - prevents garbage data
 */
const EMPTY_INPUT_SCHEMA = {
  type: ["object", "null"],
  additionalProperties: false,
  maxProperties: 0,
};

export class AgentDirectiveHandler implements INodeHandler {
  private logger = createLogger({ component: "AgentDirectiveHandler" });
  constructor(private readonly templateProcessor = new GraphTemplateProcessor()) {}

  getNodeType(): string {
    return "agent-directive";
  }

  async execute(
    node: GraphNode,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    repository: IDataRepository,
    engine: IGraphExecutionEngine,
    input?: unknown,
    variableRegistry?: VariableRegistry,
  ): Promise<NodeExecutionResult> {
    if (!isAgentDirectiveNode(node)) {
      throw new InternalError("AgentDirectiveHandler can only execute agent-directive nodes", {
        nodeType: node.type,
      });
    }

    const agentNode = node as AgentDirectiveNode;
    // No context casting needed - using direct parameters
    const timer = this.logger.startTimer();

    this.logger.info("Executing agent directive node", {
      nodeId: agentNode.id,
      executionId: context.executionId,
      hasInput: !!input,
    });

    // Agent sees and interacts with child workflow steps directly

    // First call (no input) - show directive to agent
    if (input === undefined || input === null) {
      // Process templates in directive ({{userName}}, {{context.variables}}, {{note:KEY}}, etc.)
      // Using async version to support note references
      const directiveResult = await this.templateProcessor.processDirectiveAsyncWithReport(
        agentNode.directive,
        context,
      );
      const processedDirective = directiveResult.text;

      const completionResult = await this.templateProcessor.processDirectiveAsyncWithReport(
        agentNode.completionCondition,
        context,
      );
      const processedCompletion = completionResult.text;

      await recordUnresolvedPlaybooks(
        [...directiveResult.unresolvedPlaybooks, ...completionResult.unresolvedPlaybooks],
        agentNode.id,
        context.executionId,
        repository,
      );

      this.logger.debug("Adding processed directive to message queue", {
        nodeId: agentNode.id,
        originalDirective: agentNode.directive.substring(0, 50) + "...",
        processedDirective: processedDirective.substring(0, 50) + "...",
        templatesProcessed: processedDirective !== agentNode.directive,
      });

      // Add processed message to queue (direct access)
      messageQueue.addMessage(
        agentNode.id,
        processedDirective,
        processedCompletion,
        agentNode.inputSchema,
      );

      // Request pause to send messages to agent
      return NodeResultBuilder.pause(agentNode.id);
    }

    const result = this.processAnswer(agentNode, context, input, variableRegistry);
    this.logger.info("Agent response processed successfully - continuing workflow", {
      nodeId: agentNode.id,
      executionTime: timer.elapsed(),
      nextPath: result.outputPath,
    });
    return result;
  }

  /** Pure validation and routing, shared with conservative interrupted-step admission. */
  processAnswer(
    agentNode: AgentDirectiveNode,
    context: ExecutionContext,
    input: unknown,
    variableRegistry?: VariableRegistry,
  ): NodeExecutionResult {
    // Validate agent response using schema (or empty schema if not defined)
    this.validateAgentResponseOrThrow(agentNode, input, {
      ...context.variables,
      executionId: context.executionId,
      workflowId: context.workflowId,
    });

    // Route on the validated answer: expressions first, then cases, else `success`. The node
    // decides on a view of the context that already contains its answer, both by bare name and
    // under its own id, so a case can read `review_outcome` or `review-plan.review_outcome`.
    const answer =
      input !== null && typeof input === "object" && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const localBefore = (context.variables[agentNode.id] as Record<string, unknown>) ?? {};
    const routing = routeNode(
      agentNode,
      "success",
      {
        ...context,
        variables: {
          ...context.variables,
          ...answer,
          [agentNode.id]: { ...localBefore, ...answer },
        },
      },
      variableRegistry,
      `agent-directive node '${agentNode.id}'`,
    );
    if (routing.failure) {
      throw new ValidationError(
        `Expression evaluation failed at index ${routing.failure.index}: ${routing.failure.message}`,
        {
          nodeId: agentNode.id,
          expressionIndex: routing.failure.index,
          ...(routing.failure.unresolvedRoot
            ? { expressionUnresolvedRoot: routing.failure.unresolvedRoot }
            : {}),
        },
      );
    }

    return NodeResultBuilder.continue(
      agentNode.id,
      routing.output,
      input as Record<string, unknown>,
      routing.assignments,
    );
  }

  /**
   * Validate agent response - throw exception on failure
   *
   * Validation behavior:
   * - If inputSchema is NOT defined: use EMPTY_INPUT_SCHEMA (accepts only null or {})
   * - If inputSchema IS defined: validate strictly with JSON Schema
   *
   * This prevents garbage data from being saved to context when workflow
   * nodes don't specify what data they expect.
   *
   * ValidationError includes rich context (schema, input, errors)
   * for comprehensive error formatting in graph-execution-engine.
   */
  private validateAgentResponseOrThrow(
    node: AgentDirectiveNode,
    input: unknown,
    contextVariables: Record<string, unknown>,
  ): void {
    // Node's inputSchema is already globalInputs-inlined by the engine; enforce strict.
    const schema = node.inputSchema
      ? SchemaValidator.enforceStrictSchema(node.inputSchema as Record<string, unknown>)
      : EMPTY_INPUT_SCHEMA;

    const result = SchemaValidator.validate(input, schema, contextVariables);

    if (result.isValid) {
      return; // Success - no exception
    }

    // Validation failed - include rich context for agent-friendly formatting
    // The graph-execution-engine will use this context to format comprehensive error message
    const errors = result.errors || ["Unknown validation error"];

    throw new ValidationError("Input validation failed", {
      nodeId: node.id,
      // Rich context for formatValidationErrorForAgent()
      validationContext: {
        schema: node.inputSchema, // undefined if using default empty schema
        input: input,
        errors: errors,
        hasInputSchema: !!node.inputSchema,
      },
    });
  }

  /**
   * Handle validation failure - add retry message and pause
   */

  /**
   * Generate automatic response for agent directive in subgraph context
   */
  private generateAutoResponse(
    node: AgentDirectiveNode,
    context: ExecutionContext,
  ): Record<string, unknown> {
    const autoResponse: Record<string, unknown> = {};

    // If inputSchema exists, generate response based on schema
    if (node.inputSchema && typeof node.inputSchema === "object" && node.inputSchema.properties) {
      const properties = node.inputSchema.properties as Record<string, Record<string, unknown>>;

      for (const [key, schema] of Object.entries(properties)) {
        // Try to get value from context first
        const contextValue = context.variables[key];
        if (contextValue !== undefined) {
          autoResponse[key] = contextValue;
          continue;
        }

        // Generate default value based on type
        switch (schema.type) {
          case "string": {
            autoResponse[key] = `auto-generated-${key}`;
            break;
          }
          case "number": {
            autoResponse[key] = 1;
            break;
          }
          case "boolean": {
            autoResponse[key] = true;
            break;
          }
          case "object": {
            autoResponse[key] = {};
            break;
          }
          case "array": {
            autoResponse[key] = [];
            break;
          }
          default: {
            autoResponse[key] = `auto-${key}`;
          }
        }
      }
    }

    // No inputSchema - create simple response
    else {
      autoResponse.response = "auto-generated-response";
    }

    return autoResponse;
  }

  /**
   * Process validated response and continue workflow
   */
  private processValidatedResponse(
    node: AgentDirectiveNode,
    context: ExecutionContext,
    responseData: Record<string, unknown>,
  ): NodeExecutionResult {
    this.logger.info("Auto-completed agent directive in subgraph context", {
      nodeId: node.id,
      executionId: context.executionId,
      subgraphDepth: context._subgraphDepth,
      responseKeys: Object.keys(responseData),
    });

    // Return continue with success path and auto-generated data
    return NodeResultBuilder.continue(node.id, "success", responseData);
  }

  canExecute(node: GraphNode, _context: ExecutionContext): boolean {
    return isAgentDirectiveNode(node);
  }
}
