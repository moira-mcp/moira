/**
 * Data Repository Interface - Unified data access layer
 * Interface for workflows, executions, and user settings
 * User operations through Better Auth directly (not in repository)
 */

import { WorkflowGraph } from "./core-interfaces.js";
import {
  WorkflowExecution,
  type ExecutionAwaitingUser,
  type ExecutionVisit,
  type ReminderMutation,
  type ReminderMutationResult,
} from "../types/base-types.js";
import type {
  ExecutionFilter,
  ExecutionListResult,
  WorkflowFilter,
  WorkflowListResult,
  ExecutionError,
  ExecutionTaskTitleMutationResult,
} from "@mcp-moira/shared";
import type { ExecutionTagsMutationResult } from "@mcp-moira/shared/execution-tags";
import type {
  CompleteExecutionAttemptInput,
  ClaimStartExecutionAttemptInput,
  ExecutionAttempt,
  ExecutionAttemptClaimResult,
  PreparedStartExecutionAttempt,
  PresentedExecutionAttempt,
  ReconciledExecutionAttemptCounts,
  RecoverExecutionToNodeInput,
  RecoverExecutionToNodeResult,
  StartPreconditionCompletionResult,
} from "../types/execution-attempt.js";

/**
 * Setting definition metadata
 */
export interface SettingDefinition {
  key: string;
  type: "string" | "number" | "boolean" | "json" | "encrypted";
  category: string;
  label: string;
  description?: string | null;
  defaultValue?: string | null;
  required: boolean;
  validation?: string | null;
  adminOnly: boolean;
  protected: boolean; // Cannot be deleted via UI/API
  createdAt: number;
  updatedAt: number;
  /**
   * Where the definition came from. Absent means the ordinary case — a row in the database.
   * `extension` marks a definition read from an installed extension's manifest: it is never stored,
   * disappears with the bundle, and its value lives in the extension value store.
   */
  source?: "database" | "extension";
  /** Extension that declared this setting; set only when `source` is `extension`. */
  extensionName?: string;
}

/**
 * Validation status for cached validation
 */
export type ValidationStatus = "valid" | "invalid" | "unknown";

/**
 * Cached validation info
 */
export interface ValidationCache {
  status: ValidationStatus;
  errors: string[];
  validatedAt: number | null;
}

/**
 * Workflow information for lists/API
 * Clean naming without file-based terminology
 * Includes cached validation status.
 */
export interface WorkflowInfo {
  id: string;
  slug: string;
  userId: string;
  ownerHandle: string;
  visibility: "public" | "private";
  accessType: "owner" | "shared" | "public";
  metadata: WorkflowGraph["metadata"];
  storagePath: string;
  size: number;
  createdAt: number;
  updatedAt: number;
  /** Definition revision; advanced by every stored write of the graph. */
  revision: number;
  workflow: WorkflowGraph;
  // Cached validation info
  validation: ValidationCache;
}

/**
 * Data repository interface for workflows and executions
 * THE ONLY data access interface for workflow engine
 */
export interface IDataRepository {
  // === Workflow Operations ===

  /**
   * List all workflows accessible by user (own + public)
   * Used by: Web Backend API, MCP list_workflows
   */
  listWorkflows(userId: string): Promise<WorkflowInfo[]>;

  /**
   * List workflows with filtering, sorting, and pagination
   * Used by: MCP list tool, Web Backend API
   */
  listWorkflowsWithFilters(filter: WorkflowFilter): Promise<WorkflowListResult>;

  /**
   * Get specific workflow graph for execution
   * Returns ONLY the graph, not metadata
   * Used by: Executor to load workflow for execution
   */
  getWorkflowGraph(workflowId: string, userId: string): Promise<WorkflowGraph | null>;

  /**
   * Get workflow graph by slug (for user's own workflow)
   * Used by: MCP start tool for slug-based workflow start
   */
  getWorkflowGraphBySlug(slug: string, userId: string): Promise<WorkflowGraph | null>;

  /**
   * Resolve workflow identifier (UUID, slug, or handle/slug reference)
   * Returns the workflow graph if found and accessible
   * Used by: MCP tools that accept flexible workflow identifiers
   */
  resolveWorkflow(
    identifier: string,
    userId: string,
  ): Promise<{ workflow: WorkflowGraph; workflowId: string; slug: string } | null>;

  /**
   * Get workflow with full metadata
   * Used by: Web Backend API for workflow details
   */
  getWorkflow(workflowId: string, userId: string): Promise<WorkflowInfo | null>;

  /**
   * Save workflow (create or update)
   */
  saveWorkflow(
    graph: WorkflowGraph,
    userId: string,
    visibility?: "public" | "private",
  ): Promise<void>;

  /**
   * Delete workflow (only if owner) - hard delete
   */
  deleteWorkflow(workflowId: string, userId: string): Promise<void>;

  /**
   * Soft delete workflow (marks as deleted, can be restored)
   */
  softDeleteWorkflow(workflowId: string, userId: string): Promise<boolean>;

  /**
   * Restore soft-deleted workflow
   */
  restoreWorkflow(workflowId: string, userId: string): Promise<boolean>;

  /**
   * List all soft-deleted workflows for user
   */
  listDeletedWorkflows(userId: string): Promise<WorkflowInfo[]>;

  /**
   * List ALL soft-deleted workflows (admin) with name, deletedAt, deletedBy
   */
  listAllDeletedWorkflows(): Promise<
    Array<{
      id: string;
      name: string;
      deletedAt: number | null;
      deletedBy: string | null;
    }>
  >;

  /**
   * List ALL soft-deleted workflows (admin) with server-side search, sort, pagination
   */
  listAllDeletedWorkflowsPaginated(filter: {
    search?: string;
    fromDate?: number;
    toDate?: number;
    sort?: "name" | "deletedAt";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
  }): Promise<{
    items: Array<{
      id: string;
      name: string;
      deletedAt: number | null;
      deletedBy: string | null;
    }>;
    total: number;
  }>;

  // === Execution Operations ===

  /**
   * Save execution state
   */
  saveExecution(execution: WorkflowExecution): Promise<void>;

  /**
   * Get execution by ID
   */
  getExecution(executionId: string): Promise<WorkflowExecution | null>;
  getExecutionManagementHeaders(
    executionIds: string[],
  ): Promise<import("@mcp-moira/shared/execution-management").ExecutionManagementHeader[]>;
  getExecutingExecutionIds(executionIds: string[]): Promise<string[]>;

  /**
   * List all executions (for admin/debugging)
   */
  listExecutions(): Promise<WorkflowExecution[]>;

  /**
   * List executions for specific user
   */
  listUserExecutions(userId: string): Promise<WorkflowExecution[]>;

  /**
   * List executions with filters, sorting, and pagination
   */
  listExecutionsWithFilters(filter: ExecutionFilter): Promise<ExecutionListResult>;

  /**
   * The completed executions of one user's runs of a workflow that started on the given
   * definition version — the sample duration statistics are computed from. Scoped to the owner:
   * a public workflow is run by many users and one user's runs are not another's statistics.
   */
  listExecutionsByWorkflowVersion(
    workflowId: string,
    workflowVersion: string,
    userId: string,
  ): Promise<WorkflowExecution[]>;

  /**
   * Cheap summary of that sample for cache validation: how many completed runs it holds, when the
   * latest of them completed, and how many of the user's completed runs of the workflow carry no
   * version stamp at all.
   */
  summarizeExecutionsByWorkflowVersion(
    workflowId: string,
    workflowVersion: string,
    userId: string,
  ): Promise<{ count: number; lastCompletedAt: number | null; unstamped: number }>;

  /**
   * The workflows one user runs most: each one's run count and the start of its latest run, most
   * runs first and then the most recent, at most `limit` of them.
   */
  countRunsByWorkflow(
    userId: string,
    limit: number,
  ): Promise<Array<{ workflowId: string; runs: number; lastRunAt: number }>>;

  /**
   * Delete execution
   */
  deleteExecution(executionId: string): Promise<void>;

  /**
   * Update execution note
   * Used by: session(action: "update-note") and magic variable execution_note
   */
  updateExecutionNote(executionId: string, note: string): Promise<void>;

  /** Confirm the live definition for this run without consuming its presented step. */
  acknowledgeGuidance(
    executionId: string,
    userId: string,
    guidanceVersion: string,
  ): Promise<boolean>;

  /** Owner-only independent task naming, guarded by step and identity revisions. */
  updateExecutionTaskTitle(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedTaskIdentityRevision: string,
    taskTitle: string,
  ): Promise<ExecutionTaskTitleMutationResult>;

  /** Replace the owner's tags, including on finished runs, without advancing the step. */
  updateExecutionTags(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedTagsRevision: string,
    tags: string[],
  ): Promise<ExecutionTagsMutationResult>;

  /**
   * Raise, replace or clear (null) the agent's open question on a running run it owns. Raising binds
   * the question to the node the run stands on. The step generation is not advanced, so the agent's
   * presented Step attempt stays valid.
   * Used by: session(action: "await-user")
   */
  setExecutionAwaitingUser(
    executionId: string,
    userId: string,
    question: Omit<ExecutionAwaitingUser, "nodeId"> | null,
  ): Promise<WorkflowExecution>;

  /**
   * Append error to execution's errors array
   * Used by: workflow engine to log errors without failing execution
   * @returns true if error was appended, false if execution not found
   */
  appendError(executionId: string, error: ExecutionError): Promise<boolean>;
  cancelExecution(
    executionId: string,
    error: ExecutionError,
  ): Promise<{ changed: boolean; execution: WorkflowExecution | null }>;
  /** Stop an owned active run; an exact retry replays without another mutation. */
  stopExecution(
    executionId: string,
    userId: string,
    expectedRevision: number,
    reason: string,
  ): Promise<{ changed: boolean; revision: number }>;

  /**
   * Find active (running/waiting) child executions for a parent execution
   * Returns executionIds of children that are still running
   */
  findActiveChildExecutions(parentExecutionId: string): Promise<string[]>;

  setExecutionParent(
    executionId: string,
    parentExecutionId: string | null,
    userId: string,
    expectedRevision: number,
    expectedParentRevision: string,
  ): Promise<WorkflowExecution>;

  mutateExecutionReminder(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedRemindersRevision: string,
    mutation: ReminderMutation,
  ): Promise<ReminderMutationResult>;

  /**
   * Merge variables/node states into the execution context under both revision guards. An
   * optional `visit` is appended to the execution's route log in the same write, so a runtime
   * adjustment is recorded exactly when its value lands.
   */
  updateExecutionContext(
    executionId: string,
    context: { variables?: Record<string, unknown>; nodeStates?: Record<string, unknown> },
    expectedRevision: number,
    expectedContextRevision: string,
    visit?: Omit<ExecutionVisit, "seq">,
  ): Promise<boolean>;

  prepareStartExecutionAttempt(attempt: PreparedStartExecutionAttempt): Promise<void>;
  claimStartExecutionAttempt(
    input: ClaimStartExecutionAttemptInput,
  ): Promise<ExecutionAttemptClaimResult>;
  completeStartAttemptPrecondition(
    attemptId: string,
    userId: string,
    response: string,
    now: number,
  ): Promise<StartPreconditionCompletionResult>;
  getBlockingStartExecutionAttempt(
    executionId: string,
    userId: string,
  ): Promise<ExecutionAttempt | null>;
  cancelExecutionWithStartAttempt(
    executionId: string,
    userId: string,
    expectedRevision: number,
    error: ExecutionError,
  ): Promise<boolean>;

  createPresentedExecutionAttempt(attempt: PresentedExecutionAttempt): Promise<void>;
  ensureCurrentPresentedExecutionAttempt(
    attempt: PresentedExecutionAttempt,
  ): Promise<ExecutionAttempt>;

  /**
   * Move a paused execution to a node it can resume from and retire its presented attempt, in one
   * guarded transaction. Refuses when the execution changed under the caller, and when an attempt
   * is being executed or its outcome is unknown.
   */
  recoverExecutionToNode(input: RecoverExecutionToNodeInput): Promise<RecoverExecutionToNodeResult>;
  getExecutionAttempt(attemptId: string): Promise<ExecutionAttempt | null>;
  updatePresentedExecutionAttemptResponse(
    attemptId: string,
    userId: string,
    response: string,
    now: number,
  ): Promise<boolean>;
  getCurrentExecutionAttempt(executionId: string, userId: string): Promise<ExecutionAttempt | null>;
  claimExecutionAttempt(input: {
    attemptId: string;
    userId: string;
    executionId: string;
    executionRevision: number;
    nodeId: string;
    workflowId: string;
    /** Version read for this submission. A direct claim otherwise uses the presented version. */
    expectedWorkflowVersion?: string;
    expectedWorkflowRevision?: number;
    /** Replace an open presentation only as part of a successful internal claim. */
    replacement?: PresentedExecutionAttempt;
    continuationDigest: string;
    inputFingerprint: string;
    ownerId: string;
    now: number;
    leaseMs: number;
    /** Context used to render the approved question, only for a lock step. */
    gate?: { context: WorkflowExecution["globalContext"]; lockId?: string };
    /** Engine proof permits retry only for this exact unknown attempt and execution snapshot. */
    retryUnknown?: { workflowDigest: string; fence: number; expectedExecution: WorkflowExecution };
  }): Promise<ExecutionAttemptClaimResult>;
  heartbeatExecutionAttempt(
    attemptId: string,
    ownerId: string,
    fence: number,
    now: number,
    leaseMs: number,
  ): Promise<boolean>;
  completeExecutionAttempt(input: CompleteExecutionAttemptInput): Promise<boolean>;
  markExecutionAttemptOutcomeUnknown(
    attemptId: string,
    ownerId: string,
    fence: number,
    now: number,
  ): Promise<boolean>;
  reconcileExpiredExecutionAttempts(now: number): Promise<ReconciledExecutionAttemptCounts>;
  cleanupExecutionAttempts(now: number): Promise<number>;

  // === Settings Operations ===

  /**
   * Get typed setting value for user
   * Automatically decrypts if type = encrypted
   * Returns defaultValue if not set, null if definition doesn't exist
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getSetting<T = any>(userId: string, key: string): Promise<T | null>;

  /**
   * Get raw setting value without decryption (for masking in API responses)
   */
  getRawSettingValue(userId: string, key: string): Promise<string | null>;

  /**
   * Set setting value for user
   * Automatically encrypts if type = encrypted
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setSetting(userId: string, key: string, value: any): Promise<void>;

  /**
   * Delete user setting value (reset to default)
   */
  deleteUserSettingValue(userId: string, key: string): Promise<void>;

  /**
   * Get all user settings (optionally filtered by category)
   * Returns decrypted values - for INTERNAL use only
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getSettings(userId: string, category?: string): Promise<Record<string, any>>;

  /**
   * Get all user settings for API/MCP responses
   * Masks encrypted values with "[encrypted]" - safe for client exposure
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getSettingsForApi(userId: string, category?: string): Promise<Record<string, any>>;

  /**
   * Get setting definition by key
   */
  getSettingDefinition(key: string): Promise<SettingDefinition | null>;

  /**
   * List all setting definitions (optionally by category)
   */
  getSettingDefinitions(category?: string): Promise<SettingDefinition[]>;

  /**
   * Create setting definition (admin only)
   */
  createSettingDefinition(
    definition: Omit<SettingDefinition, "createdAt" | "updatedAt">,
  ): Promise<void>;

  /**
   * Delete setting definition (admin only, cascades to user values)
   */
  deleteSettingDefinition(key: string): Promise<void>;
}
