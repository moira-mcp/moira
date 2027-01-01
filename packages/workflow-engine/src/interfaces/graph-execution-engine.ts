/**
 * GraphExecutionEngine interface - separated to avoid circular dependencies
 */

import type { ExecutionError } from "@mcp-moira/shared/execution-error";
import { WorkflowGraph, ExecutionContext } from "../types/index.js";
import { AgentMessageQueue } from "../services/agent-message-queue.js";
import type { CycleOrigin, EngineVisit } from "../utils/execution-visits.js";

export interface IGraphExecutionEngine {
  executeGraph(
    graph: WorkflowGraph,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    startNodeId: string,
    userInput?: unknown,
    /** The run this cycle continues; handlers then read the live run (see `liveExecution`). */
    origin?: CycleOrigin,
  ): Promise<GraphExecutionResult>;

  /**
   * Present a directive, teleport or materialize node without traversing its connections.
   * A lock or subgraph can only be described here. Its effects require an explicit step.
   */
  presentPausedNode(
    graph: WorkflowGraph,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    nodeId: string,
  ): Promise<void>;
}

export interface GraphExecutionResult {
  action: "pause" | "complete" | "boundary";
  context: ExecutionContext;
  nextNodeId?: string;
  visitedNodes?: string[]; // All nodes visited during this execution cycle
  visits?: EngineVisit[]; // Route log entries of this cycle, in order
  /** Only a refusal at the entry visit rejects this answer. Later nodes may fail independently. */
  refusal?: ExecutionError;
}
