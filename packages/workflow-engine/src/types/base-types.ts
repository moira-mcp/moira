/**
 * Base types for Node-Graph Workflow Architecture
 * Foundation types for graph-based execution
 */

import type {
  ExecutionError,
  LegacyExecutionStatus,
  ExecutionTaskIdentity,
} from "@mcp-moira/shared";

// Execution context and state management
export interface ExecutionContext {
  variables: Record<string, unknown>;
  nodeStates: Record<string, unknown>;
  executionId: string;
  workflowId: string;
  userId: string; // User who owns this execution

  /** Version whose guidance the agent last confirmed for this run. The start version stays fixed. */
  _guidanceVersion?: string;

  // Names of registry variables whose author-authored `default` contains template syntax
  // (legitimate template fragments that may carry live {{...}} meant to expand, e.g.
  // a *_prompt/*_directive default referencing {{topic}}). Used by the template processor
  // to decide which substituted values may be re-scanned vs. neutralized as untrusted data.
  // When absent, the processor falls back to a name-convention heuristic.
  _templateFragmentVars?: ReadonlySet<string>;

  // Subgraph execution tracking
  _subgraphDepth?: number; // Current nesting level (0 = root)
  _parentExecutionId?: string; // Parent workflow execution ID
  _rootExecutionId?: string; // Top-level run carrying an inline subgraph child (its run page)
  _subgraphChain?: string[]; // Workflow ID chain for debugging

  // Step delegation state tracking
  _subgraphState?: {
    isInSubgraph: boolean;
    childExecutionId: string;
    childWorkflowId: string;
    parentNodeId: string;
    outputMapping: Record<string, string>;
  };
}

// Node execution hooks for extensibility
export interface NodeHooks {
  beforeExecute?: (context: ExecutionContext) => void;
  afterExecute?: (context: ExecutionContext, result: NodeExecutionResult) => void;
  onError?: (context: ExecutionContext, error: Error) => void;
}

// Core node execution result
export interface NodeExecutionResult {
  nodeId: string;
  outputPath: string; // Which output connection to follow
  success: boolean;
  data?: unknown;
  error?: string;
  executionTime?: number;
}

// Base interface for all node types
export interface BaseNode {
  type: string;
  id: string;
  /** The progress block this node belongs to; the block is active while the node is current. */
  progressNodeId?: string;
  /** Template-enabled label used only while this exact primary node is current. */
  progressActiveLabel?: string;
  /** Template-enabled presentation merged into the node's block while the node is current. */
  progressActiveContent?: ProgressContentTemplate;
  metadata?: {
    displayName?: string;
    description?: string;
    icon?: string;
    color?: string;
    tags?: string[];
    estimatedDuration?: number;
  };
  hooks?: NodeHooks;
  timeout?: number;
  connections?: Record<string, string>; // outputPath -> nextNodeId
  /** Human labels for connections, keyed like `connections`; used by the aggregated process view. */
  connectionLabels?: Record<string, ConnectionLabel>;
}

/** A connection label: plain text, or text plus an explanation of the return it represents. */
export type ConnectionLabel = string | { label: string; cycle?: { cause: string; exit: string } };

export interface ProgressContentTemplate {
  summary?: string;
  details?: string[];
  outcome?: string;
  next?: string;
}

export type ProgressFactTone = "neutral" | "positive" | "warning" | "critical";

// Workflow execution instance
export interface WorkflowExecution {
  executionId: string;
  workflowId: string;
  userId: string; // User who owns this execution
  currentNodeId: string | null;
  waitingForInputNodeId?: string | null; // Which node is waiting for agent input
  globalContext: ExecutionContext;
  status: LegacyExecutionStatus; // The execution boundary admits the shared compatibility status union.
  note?: string | null; // Arbitrary execution note, independent of the task name (max 500 chars)
  /** Independently guarded runtime task name; unrelated to note or context. */
  taskIdentity?: ExecutionTaskIdentity | null;
  /** Project labels for this run, independent of the definition's tags and step revision. */
  tags?: string[];
  /** A fresh ID on each change distinguishes a restored set from its earlier revision. */
  tagsChangeId?: string | null;
  /** Required explanation of an explicit stop; null for ordinary completion. */
  stopReason?: string | null;
  parentExecutionId?: string | null; // Links to parent execution for continuation
  revision: number; // Workflow-step generation; metadata targets use independent revisions
  /** `metadata.version` of the definition the run started on; absent for runs recorded before it was stamped. */
  workflowVersion?: string | null;
  reminders?: ExecutionReminder[]; // Durable caller follow-ups returned at completion
  visits?: ExecutionVisit[]; // Append-only route log written by the executor on every node transition
  /**
   * The run is paused on a step its workflow marks as waiting for a person (`humanGate`), and the
   * gate's condition held when the run entered it. Set by the engine where it sets the waiting node.
   */
  gateWaiting?: boolean;
  /**
   * Epoch ms of the run's last event of work (visits, completion or task identity change), and
   * how many journal entries are refusals — derived by `executionActivity` and stored by every writer
   * that changes the facts they come from. Read-only for callers.
   */
  lastActivityAt?: number | null;
  refusalCount?: number;
  /**
   * The agent's open question to the person (`session await-user`), or null. It is cleared by the
   * agent's own next action and when the run leaves the node the question was asked on — never by a
   * person's edits — so it names what the person is asked while the agent stands there.
   */
  awaitingUser?: ExecutionAwaitingUser | null;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  error?: string; // DEPRECATED: kept for migration, use errors array instead
  errors?: ExecutionError[]; // Persistent error log
}

/** An agent's open question to the person, raised with `session await-user`. */
export interface ExecutionAwaitingUser {
  /** Fresh for every raise; a replaced question gets a new id. */
  id: string;
  /** The node the run stood on when the question was raised; leaving it clears the question. */
  nodeId: string;
  /** What the agent needs from the person, 1–500 characters. */
  question: string;
  /** The choices, when the question is a choice (at most four). */
  options?: string[];
  /** Epoch ms of the raise. */
  since: number;
}

/** Who produced a runtime adjustment: the agent through MCP, or a person through the web UI. */
export type ExecutionVisitActorRole = "agent" | "user";

/**
 * One entry of an execution's route log: the node that ran, the connection it left through
 * (`null` while it waits or at completion; `"teleport"` when a jump left it), the variables it
 * changed, whether it paused for input, and — for a runtime adjustment — the actor.
 */
export interface ExecutionVisit {
  seq: number;
  nodeId: string;
  exitKey: string | null;
  changes: Record<string, unknown>;
  waited?: boolean;
  adjusted?: boolean;
  actor?: { role: ExecutionVisitActorRole; userId: string };
  /** Epoch ms when the node was entered (for a waiting node: when its directive was presented). */
  enteredAt?: number;
  /** Epoch ms when the node was left through `exitKey`; absent while the visit is open. */
  leftAt?: number;
}

export interface ExecutionReminder {
  id: string;
  text: string;
  status: "active" | "cancelled";
  idempotencyKey?: string;
  createdAt: number;
  updatedAt: number;
}

export type ReminderMutation =
  | { action: "add"; text: string; idempotencyKey?: string }
  | { action: "update"; reminderId: string; text: string }
  | { action: "cancel"; reminderId: string };

export interface ReminderMutationResult {
  reminder: ExecutionReminder;
  revision: number;
  remindersRevision: string;
  changed: boolean;
}

// WorkflowGraph is owned by interfaces/core-interfaces.ts to avoid circular imports.
