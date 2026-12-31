/**
 * Core interfaces for Graph Workflow Engine
 * Clean dependency injection architecture with minimal contracts
 */

import {
  WorkflowExecution,
  ExecutionContext,
  type ProgressContentTemplate,
  type ProgressFactTone,
} from "../types/base-types.js";
import type { ExecutionError } from "@mcp-moira/shared/execution-error";
import { NodeExecutionResult } from "../types/node-execution.js";
import { GraphNode, VariableRegistry } from "../types/graph-nodes.js";
import { AgentMessageQueue } from "../services/agent-message-queue.js";
import type { IGraphExecutionEngine } from "./graph-execution-engine.js";

// Re-export GraphNode for tools
export type { GraphNode } from "../types/graph-nodes.js";
import { GraphValidationResult } from "../validation/graph-validator.js";

/**
 * A progress block's binding to the list the run works through — any array a flow already keeps
 * in its variables, or just its counters. Paths are variable paths (`tasks`, `plan.units`,
 * `node-id.field`); `title` is resolved inside one item. `done` defaults to `current − indexBase`,
 * `total` to the items' length. Nothing here names a plan or a checklist: the block says what it
 * counts, the run supplies the values.
 */
export interface ProgressListBinding {
  /** Path of the array of items. */
  items?: string;
  /** Path inside one item giving its title; a string item is its own title. */
  title?: string;
  /** Path of the index of the item in progress, counted from `indexBase`. */
  current?: string;
  /** Path of the count of finished items. */
  done?: string;
  /** Path of the total count. */
  total?: string;
  /** Base of `current`: 1 (default) or 0. */
  indexBase?: 0 | 1;
}

export interface WorkflowProgressNode {
  id: string;
  label: string;
  connections?: { default?: string };
  content?: ProgressContentTemplate;
  list?: ProgressListBinding;
}

export interface WorkflowProgressFact {
  label: string;
  value: string;
  tone?: ProgressFactTone;
}

export interface WorkflowProgress {
  title?: string;
  goal?: string;
  facts?: WorkflowProgressFact[];
  nodes: WorkflowProgressNode[];
}

// Re-export message types for external use
export { AgentMessageType } from "../services/agent-message-queue.js";
export type {
  AgentMessage,
  DirectiveMessage,
  NotificationMessage,
} from "../services/agent-message-queue.js";

// Define WorkflowGraph here to avoid circular imports
export interface WorkflowGraph {
  /** Server-assigned identifier. Absent in workflow definition files; assigned on save. */
  id?: string;
  metadata: {
    name: string;
    version: string;
    description: string;
    author?: string;
    tags?: string[];
    /** Definition schema version stamped by the migration; absent means the pre-routing shape (0). */
    schemaVersion?: number;
  };
  nodes: GraphNode[];
  // No startNodeId/endNodeIds - engine finds by node types automatically

  /**
   * Global variable registry (optional during transition; required after migration).
   * Single source of truth for workflow-global variables' type/description/default.
   * Bare-name references resolve against this; node-local values use `node-id.name`.
   */
  variableRegistry?: VariableRegistry;
  runtimePolicy?: {
    externalVariableWrites?: Record<string, { allowedNodeIds?: string[] }>;
  };
  /** Static user-facing projection over the executable workflow graph. */
  progress?: WorkflowProgress;

  /**
   * Per-workflow system reminder (optional)
   * A nonempty value takes priority when enabled by the runtime.
   * The installed server uses MOIRA_ENABLE_WORKFLOW_REMINDERS=true to opt in.
   */
  systemReminder?: string;
}

// Workflow loading result with validation status
export interface WorkflowLoadResult {
  workflow?: WorkflowGraph;
  validation: GraphValidationResult;
  filePath?: string;
}

// Workflow list item with validation status
export interface WorkflowListItem {
  id: string;
  metadata: WorkflowGraph["metadata"];
  filePath: string;
  validation: GraphValidationResult;
  workflow?: WorkflowGraph; // Only included if valid
  userId: string;
  visibility: "public" | "private";
  createdAt: number;
  updatedAt: number;
}

/** The result of this write, before a later request can advance the run again. */
export interface StepCommit {
  refusal?: ExecutionError;
  execution: WorkflowExecution;
  graph: WorkflowGraph;
}

export interface StepMutation {
  userId: string;
  attemptId?: string;
  expectedRevision?: number;
  createPresentation?: boolean;
  onAttemptOutcome?: (outcome: "original" | "safe_replay", commit?: StepCommit) => void;
}

// Main execution interface - simplified for graph traversal
export interface IGraphExecutor {
  /**
   * Start a new workflow execution
   * @param note Optional note for execution identification (max 500 chars)
   * @param parentExecutionId Optional parent execution ID for continuation
   */
  startWorkflow(
    graph: WorkflowGraph,
    initialData: Record<string, unknown> | undefined,
    userId: string,
    note?: string,
    parentExecutionId?: string,
  ): Promise<string>;

  /**
   * Execute current node and advance to next
   * Returns formatted text string when agent-directive node needs user input
   * @param teleportTo Optional teleport node ID to jump execution to
   */
  executeStep(
    executionId: string,
    userInput?: unknown,
    teleportTo?: string,
    mutation?: StepMutation,
  ): Promise<string>;

  /**
   * Re-present the persisted waiting node without advancing or saving the execution.
   * Returns null before handler execution when the current node does not support safe
   * re-presentation. Used by read-only session inspection for nodes whose empty input is meaningful.
   */
  presentCurrentStep(executionId: string): Promise<string | null>;

  /**
   * Get current execution state
   */
  getExecutionState(executionId: string): Promise<WorkflowExecution | null>;

  /**
   * Cancel running execution
   */
  cancelExecution(executionId: string): Promise<void>;
}

// Node handler interface - clean and focused
export interface INodeHandler {
  /**
   * Get supported node type
   */
  getNodeType(): string;

  /**
   * Execute a node with given context, message queue, repository, engine, and input
   */
  execute(
    node: GraphNode,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    repository: unknown, // IDataRepository - avoiding circular import
    engine: IGraphExecutionEngine,
    input?: unknown,
    variableRegistry?: VariableRegistry,
    /**
     * The run as of this node, including what the current cycle changed before it (see
     * `liveExecution`); absent outside a top-level executor cycle, such as an inline subgraph.
     */
    liveRun?: () => WorkflowExecution,
  ): Promise<NodeExecutionResult>;

  /**
   * Check if node can be executed (optional validation)
   */
  canExecute?(node: GraphNode, context: ExecutionContext): boolean;
}

// Graph storage interface for persistence
export interface IGraphStorage {
  saveExecution(execution: WorkflowExecution): Promise<void>;
  getExecution(executionId: string): Promise<WorkflowExecution | null>;
  deleteExecution(executionId: string): Promise<void>;
  listExecutions(): Promise<WorkflowExecution[]>;

  saveWorkflow(graph: WorkflowGraph, userId: string): Promise<void>;
  getWorkflow(workflowId: string, userId: string): Promise<WorkflowGraph | null>;
  listWorkflows(userId: string): Promise<WorkflowGraph[]>;
  deleteWorkflow(workflowId: string, userId: string): Promise<void>;

  // New methods with validation support
  getWorkflowWithValidation(workflowId: string, userId: string): Promise<WorkflowLoadResult>;
  listWorkflowsWithValidation(userId: string): Promise<WorkflowListItem[]>;
}

// Agent command response - ONLY for agent-directive nodes
export interface AgentDirective {
  processId: string; // executionId for MCP compatibility
  directive: string; // ALWAYS present - what agent should do
  completionCondition: string; // ALWAYS present - when agent is done
  inputSchema?: Record<string, unknown>; // Expected input structure
  error?: string; // Error message for failed workflows
}

// Context management interface
export interface IContextManager {
  getValue(path: string): unknown;
  setValue(path: string, value: unknown): void;
  hasValue(path: string): boolean;
  getAll(): Record<string, unknown>;
  clear(): void;
}

export type {
  IGraphExecutionEngine,
  GraphExecutionResult,
} from "../interfaces/graph-execution-engine.js";
