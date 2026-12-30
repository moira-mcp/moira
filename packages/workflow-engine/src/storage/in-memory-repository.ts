/**
 * In-Memory Repository Implementation
 * For testing purposes - no persistence
 */

import { createHash, randomUUID } from "node:crypto";
import { IDataRepository, WorkflowInfo, SettingDefinition } from "../interfaces/data-repository.js";
import {
  extensionSettingDefinition,
  mergeSettingDefinitions,
  prepareExtensionSettingValue,
} from "../extensions/extension-settings.js";
import { WorkflowGraph } from "../interfaces/core-interfaces.js";
import {
  WorkflowExecution,
  type ExecutionAwaitingUser,
  type ExecutionVisit,
  type ReminderMutation,
  type ReminderMutationResult,
} from "../types/base-types.js";
import {
  ConflictError,
  ValidationError,
  NotFoundError,
  AuthorizationError,
} from "@mcp-moira/shared/errors";
import { applyExecutionReminderMutation } from "@mcp-moira/shared/services/execution-reminder-domain";
import { canonicalJson } from "@mcp-moira/shared/canonical-json";
import { createLogger } from "@mcp-moira/shared/logging/logger";
import {
  mapLegacyStatus,
  mapLegacyStatusArray,
  type ExecutionError,
} from "@mcp-moira/shared/execution-error";
import { metadataRevision } from "@mcp-moira/shared/metadata-revision";
import {
  presentedStepAttempt,
  stepAttemptBindingMatches,
  stepAttemptContinuationMatches,
} from "@mcp-moira/shared/step-attempt-binding";
import {
  normalizeExecutionTaskTitle,
  type ExecutionTaskTitleMutationResult,
} from "@mcp-moira/shared/execution-task-identity";
import {
  normalizeExecutionTags,
  prepareExecutionTagsUpdate,
  type ExecutionTagsMutationResult,
} from "@mcp-moira/shared/execution-tags";
import { executionStopCapability } from "@mcp-moira/shared/execution-management";
import {
  installedSettingsEncryption,
  type SettingsEncryption,
} from "@mcp-moira/shared/settings-encryption";
import type { ExtensionRegistry } from "../extensions/extension-registry.js";
import { humanGateChanged, humanGateWaiting } from "../utils/human-gate.js";
import { awaitingUserAfterMove } from "../utils/awaiting-user.js";
import type {
  ExecutionFilter,
  ExecutionListResult,
} from "@mcp-moira/shared/database/repositories/execution-repository";
import type {
  WorkflowFilter,
  WorkflowListResult,
} from "@mcp-moira/shared/database/repositories/workflow-repository";
import type {
  CompleteExecutionAttemptInput,
  RecoverExecutionToNodeInput,
  RecoverExecutionToNodeResult,
  ClaimStartExecutionAttemptInput,
  ExecutionAttempt,
  ExecutionAttemptClaimResult,
  PreparedStartExecutionAttempt,
  PresentedExecutionAttempt,
  ReconciledExecutionAttemptCounts,
  StartPreconditionCompletionResult,
} from "../types/execution-attempt.js";
import { executionActivity } from "@mcp-moira/shared/database/execution-activity";

function isLockedExecution(execution: WorkflowExecution): boolean {
  return execution.status === "locked" && execution.stopReason == null;
}

/** A step may have loaded an older snapshot of these independently edited fields. */
function currentMetadata(execution: WorkflowExecution) {
  return {
    taskIdentity: structuredClone(execution.taskIdentity ?? null),
    tags: [...(execution.tags ?? [])],
    tagsChangeId: execution.tagsChangeId ?? null,
  };
}

function newExecutionRecord(execution: WorkflowExecution): WorkflowExecution {
  return {
    ...structuredClone(execution),
    tags: normalizeExecutionTags(execution.tags ?? []),
    tagsChangeId: execution.tagsChangeId ?? null,
  };
}

function listEntry(execution: WorkflowExecution): WorkflowExecution {
  return { ...execution, ...currentMetadata(execution), ...executionActivity(execution) };
}

export class InMemoryRepository implements IDataRepository {
  private workflows = new Map<
    string,
    {
      graph: WorkflowGraph;
      userId: string;
      visibility: "public" | "private";
      createdAt: number;
      updatedAt: number;
      revision: number;
    }
  >();
  private executions = new Map<string, WorkflowExecution>();
  private executionAttempts = new Map<string, ExecutionAttempt>();
  private settingDefinitions = new Map<string, SettingDefinition>();
  private settingValues = new Map<string, Map<string, { value: string; encrypted: boolean }>>();
  private logger = createLogger({ component: "InMemoryRepository" });

  // Omitted dependencies follow the installation. Explicit null disables extensions.
  constructor(
    private readonly registry?: ExtensionRegistry | null,
    private readonly encryption: SettingsEncryption = installedSettingsEncryption,
  ) {
    this.logger.info("InMemoryRepository initialized");
  }

  // === Workflow Operations ===

  async listWorkflows(userId: string): Promise<WorkflowInfo[]> {
    const result: WorkflowInfo[] = [];

    for (const [id, data] of this.workflows.entries()) {
      if (data.userId === userId || data.visibility === "public") {
        result.push({
          id,
          slug: id, // In-memory uses ID as slug
          userId: data.userId,
          ownerHandle: "test-user", // In-memory doesn't track handles
          visibility: data.visibility,
          accessType: data.userId === userId ? "owner" : "public",
          metadata: data.graph.metadata,
          storagePath: `memory:workflow:${id}`,
          size: JSON.stringify(data.graph).length,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
          revision: data.revision,
          workflow: data.graph,
          // In-memory uses unknown validation status (not cached)
          validation: { status: "unknown", errors: [], validatedAt: null },
        });
      }
    }

    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listWorkflowsWithFilters(filter: WorkflowFilter): Promise<WorkflowListResult> {
    const {
      userId,
      search,
      slugs,
      visibility,
      sort = "createdAt",
      sortOrder = "desc",
      limit = 20,
      offset = 0,
    } = filter;

    // Start with all workflows
    let workflows: WorkflowInfo[] = [];

    for (const [id, data] of this.workflows.entries()) {
      // Visibility filter
      if (visibility === "public") {
        if (data.visibility !== "public") continue;
      } else if (visibility === "private") {
        if (data.userId !== userId || data.visibility !== "private") continue;
      } else {
        // 'all' or undefined - user's own + public
        if (data.userId !== userId && data.visibility !== "public") continue;
      }

      workflows.push({
        id,
        slug: id, // In-memory uses ID as slug
        userId: data.userId,
        ownerHandle: "test-user", // In-memory doesn't track handles
        visibility: data.visibility,
        accessType: data.userId === userId ? "owner" : "public",
        metadata: data.graph.metadata,
        storagePath: `memory:workflow:${id}`,
        size: JSON.stringify(data.graph).length,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        revision: data.revision,
        workflow: data.graph,
        // In-memory uses unknown validation status (not cached)
        validation: { status: "unknown", errors: [], validatedAt: null },
      });
    }

    // Exact slugs (in-memory uses the ID as the slug)
    if (slugs) {
      workflows = workflows.filter((w) => slugs.includes(w.slug));
    }

    // Search filter
    if (search) {
      const searchLower = search.toLowerCase();
      workflows = workflows.filter(
        (w) =>
          w.metadata.name.toLowerCase().includes(searchLower) ||
          (w.metadata.description && w.metadata.description.toLowerCase().includes(searchLower)),
      );
    }

    // Get total count before pagination
    const total = workflows.length;

    // Sort
    workflows.sort((a, b) => {
      if (sort === "name") {
        const cmp = a.metadata.name.localeCompare(b.metadata.name);
        return sortOrder === "asc" ? cmp : -cmp;
      } else {
        // createdAt
        return sortOrder === "asc" ? a.createdAt - b.createdAt : b.createdAt - a.createdAt;
      }
    });

    // Apply pagination
    const effectiveLimit = Math.min(Math.max(1, limit), 100);
    const effectiveOffset = Math.max(0, offset);
    workflows = workflows.slice(effectiveOffset, effectiveOffset + effectiveLimit);

    return { workflows, total };
  }

  async getWorkflowGraph(workflowId: string, userId: string): Promise<WorkflowGraph | null> {
    const data = this.workflows.get(workflowId);

    if (!data) {
      return null;
    }

    if (data.userId !== userId && data.visibility !== "public") {
      return null;
    }

    return data.graph;
  }

  async getWorkflowGraphBySlug(slug: string, userId: string): Promise<WorkflowGraph | null> {
    // In-memory repository uses ID as slug, so just call getWorkflowGraph
    return this.getWorkflowGraph(slug, userId);
  }

  async resolveWorkflow(
    identifier: string,
    userId: string,
  ): Promise<{ workflow: WorkflowGraph; workflowId: string; slug: string } | null> {
    // In-memory repository uses ID as slug
    // Try to get by ID (which also serves as slug in memory)
    const workflow = await this.getWorkflowGraph(identifier, userId);
    if (workflow) {
      return { workflow, workflowId: identifier, slug: identifier };
    }

    // Handle/slug format - extract slug part
    if (identifier.includes("/")) {
      const slug = identifier.split("/")[1];
      const resolved = await this.getWorkflowGraph(slug, userId);
      if (resolved) {
        return { workflow: resolved, workflowId: slug, slug };
      }
    }

    return null;
  }

  async getWorkflow(workflowId: string, userId: string): Promise<WorkflowInfo | null> {
    const data = this.workflows.get(workflowId);

    if (!data) {
      return null;
    }

    if (data.userId !== userId && data.visibility !== "public") {
      return null;
    }

    return {
      id: workflowId,
      slug: workflowId, // In-memory uses ID as slug
      userId: data.userId,
      ownerHandle: "test-user", // In-memory doesn't track handles
      visibility: data.visibility,
      accessType: data.userId === userId ? "owner" : "public",
      metadata: data.graph.metadata,
      storagePath: `memory:workflow:${workflowId}`,
      size: JSON.stringify(data.graph).length,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
      revision: data.revision,
      workflow: data.graph,
      // In-memory uses unknown validation status (not cached)
      validation: { status: "unknown", errors: [], validatedAt: null },
    };
  }

  async saveWorkflow(
    graph: WorkflowGraph,
    userId: string,
    visibility: "public" | "private" = "private",
  ): Promise<void> {
    const now = Date.now();
    // id is server-assigned; generate one for a new (id-less) graph.
    const workflowId = graph.id ?? randomUUID();
    const storedGraph = graph.id ? graph : { ...graph, id: workflowId };
    const existing = this.workflows.get(workflowId);

    this.workflows.set(workflowId, {
      graph: storedGraph,
      userId,
      visibility,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      revision: existing ? existing.revision + 1 : 0,
    });
    // A new definition can mark, unmark or change the gate of the step a paused run stands on; only
    // those runs are re-decided, the rest keep the decision taken on arrival.
    if (existing) {
      for (const execution of this.executions.values()) {
        if (execution.workflowId !== workflowId) continue;
        if (!humanGateChanged(existing.graph, storedGraph, execution.currentNodeId)) continue;
        execution.gateWaiting = humanGateWaiting(storedGraph, execution);
      }
    }

    this.logger.debug("Workflow saved in memory", {
      workflowId,
      userId: userId.slice(0, 8),
    });
  }

  async deleteWorkflow(workflowId: string, userId: string): Promise<void> {
    const data = this.workflows.get(workflowId);

    if (!data) {
      throw new Error(`Workflow not found: ${workflowId}`);
    }

    if (data.userId !== userId) {
      throw new Error(`Access denied: workflow ${workflowId}`);
    }

    this.workflows.delete(workflowId);

    this.logger.debug("Workflow deleted from memory", {
      workflowId,
      userId: userId.slice(0, 8),
    });
  }

  async softDeleteWorkflow(workflowId: string, userId: string): Promise<boolean> {
    // In-memory doesn't support soft delete - just hard delete
    await this.deleteWorkflow(workflowId, userId);
    return true;
  }

  async restoreWorkflow(_workflowId: string, _userId: string): Promise<boolean> {
    // In-memory doesn't support restore
    return false;
  }

  async listDeletedWorkflows(_userId: string): Promise<WorkflowInfo[]> {
    // In-memory doesn't support deleted list
    return [];
  }

  async listAllDeletedWorkflows(): Promise<
    Array<{ id: string; name: string; deletedAt: number | null; deletedBy: string | null }>
  > {
    // In-memory doesn't support deleted list
    return [];
  }

  async listAllDeletedWorkflowsPaginated(_filter: {
    search?: string;
    fromDate?: number;
    toDate?: number;
    sort?: "name" | "deletedAt";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
  }): Promise<{
    items: Array<{ id: string; name: string; deletedAt: number | null; deletedBy: string | null }>;
    total: number;
  }> {
    return { items: [], total: 0 };
  }

  // === Execution Operations ===

  async saveExecution(execution: WorkflowExecution): Promise<void> {
    const current = this.executions.get(execution.executionId);
    if (current) {
      if (current.revision !== execution.revision) {
        throw new ConflictError("Execution state changed; reload before writing", {
          executionId: execution.executionId,
          expectedRevision: execution.revision,
          currentRevision: current.revision,
        });
      }
      execution.revision += 1;
      // The agent's question is not the saver's to write (as in the database's save).
      execution.awaitingUser = awaitingUserAfterMove(current.awaitingUser, execution);
      Object.assign(execution, currentMetadata(current));
    }
    this.executions.set(
      execution.executionId,
      current ? structuredClone(execution) : newExecutionRecord(execution),
    );

    this.logger.debug("Execution saved in memory", {
      executionId: execution.executionId.slice(0, 8),
    });
  }

  async getExecution(executionId: string): Promise<WorkflowExecution | null> {
    const execution = this.executions.get(executionId);
    if (!execution) return null;
    // The database stores these two on every write; derived on read here, from the same function.
    const copy = structuredClone(execution);
    return { ...copy, ...executionActivity(copy) };
  }

  async getExecutionManagementHeaders(
    executionIds: string[],
  ): Promise<import("@mcp-moira/shared/execution-management").ExecutionManagementHeader[]> {
    return [...new Set(executionIds)].flatMap((id) => {
      const row = this.executions.get(id);
      if (!row) return [];
      return [
        {
          executionId: id,
          workflowId: row.workflowId,
          userId: row.userId,
          status: row.status,
          currentNodeId: row.currentNodeId,
          parentExecutionId: row.parentExecutionId ?? null,
          ...currentMetadata(row),
          revision: row.revision,
          stopReason: row.stopReason ?? null,
          hasExecutingAttempt: [...this.executionAttempts.values()].some(
            (attempt) =>
              attempt.executionId === id &&
              attempt.userId === row.userId &&
              attempt.state === "executing",
          ),
          hasActiveLock: row.status === "locked",
          gateWaiting: Boolean(row.gateWaiting),
          awaitingUser: row.awaitingUser != null,
          createdAt: row.createdAt ?? null,
          lastActivityAt: executionActivity(row).lastActivityAt,
        },
      ];
    });
  }

  async getExecutingExecutionIds(executionIds: string[]): Promise<string[]> {
    const requested = new Set(executionIds);
    return [
      ...new Set(
        [...this.executionAttempts.values()]
          .filter(
            (attempt) =>
              attempt.executionId !== null &&
              requested.has(attempt.executionId) &&
              attempt.state === "executing" &&
              this.executions.get(attempt.executionId)?.userId === attempt.userId,
          )
          .map((attempt) => attempt.executionId!),
      ),
    ];
  }

  async listExecutions(): Promise<WorkflowExecution[]> {
    return Array.from(this.executions.values(), listEntry);
  }

  async listUserExecutions(userId: string): Promise<WorkflowExecution[]> {
    return Array.from(this.executions.values())
      .filter((e) => e.userId === userId)
      .map(listEntry);
  }

  async listExecutionsByWorkflowVersion(
    workflowId: string,
    workflowVersion: string,
    userId: string,
  ): Promise<WorkflowExecution[]> {
    return Array.from(this.executions.values())
      .filter(
        (e) =>
          e.workflowId === workflowId &&
          e.userId === userId &&
          e.status === "completed" &&
          !e.stopReason &&
          e.workflowVersion === workflowVersion,
      )
      .map(listEntry);
  }

  async summarizeExecutionsByWorkflowVersion(
    workflowId: string,
    workflowVersion: string,
    userId: string,
  ): Promise<{ count: number; lastCompletedAt: number | null; unstamped: number }> {
    const completed = Array.from(this.executions.values()).filter(
      (e) =>
        e.workflowId === workflowId &&
        e.userId === userId &&
        e.status === "completed" &&
        !e.stopReason,
    );
    const stamped = completed.filter((e) => e.workflowVersion === workflowVersion);
    const completedAt = (e: WorkflowExecution) => e.completedAt ?? e.updatedAt;
    return {
      count: stamped.length,
      lastCompletedAt: stamped.length ? Math.max(...stamped.map(completedAt)) : null,
      unstamped: completed.filter((e) => !e.workflowVersion).length,
    };
  }

  async countRunsByWorkflow(
    userId: string,
    limit: number,
  ): Promise<Array<{ workflowId: string; runs: number; lastRunAt: number }>> {
    const byWorkflow = new Map<string, { workflowId: string; runs: number; lastRunAt: number }>();
    for (const e of this.executions.values()) {
      if (e.userId !== userId) continue;
      const entry = byWorkflow.get(e.workflowId) ?? {
        workflowId: e.workflowId,
        runs: 0,
        lastRunAt: 0,
      };
      entry.runs += 1;
      entry.lastRunAt = Math.max(entry.lastRunAt, e.createdAt);
      byWorkflow.set(e.workflowId, entry);
    }
    return Array.from(byWorkflow.values())
      .sort((a, b) => b.runs - a.runs || b.lastRunAt - a.lastRunAt)
      .slice(0, limit);
  }

  async listExecutionsWithFilters(filter: ExecutionFilter): Promise<ExecutionListResult> {
    const {
      userId,
      status,
      workflowId,
      search,
      sort = "createdAt",
      sortOrder = "desc",
      limit = 20,
      offset = 0,
    } = filter;

    // Start with all executions
    let executions = Array.from(this.executions.values());

    // Apply filters
    if (userId) {
      executions = executions.filter((e) => e.userId === userId);
    }

    if (status?.length || filter.locked) {
      const { dbStatuses } = mapLegacyStatusArray(status?.length ? status : ["running"]);
      executions = executions.filter((e) => {
        if (filter.includeStopped !== undefined && e.stopReason != null)
          return filter.includeStopped;
        // In memory a locked run carries the derived status directly.
        const state = e.status === "locked" ? "running" : mapLegacyStatus(e.status);
        if (!state || !dbStatuses.includes(state)) return false;
        return state !== "running" || !filter.locked || isLockedExecution(e);
      });
    } else if (filter.includeStopped !== undefined)
      executions = executions.filter(
        (execution) => (execution.stopReason != null) === filter.includeStopped,
      );

    if (workflowId) {
      executions = executions.filter((e) => e.workflowId === workflowId);
    }

    if (filter.tags !== undefined) {
      const tags = normalizeExecutionTags(filter.tags);
      executions = executions.filter((e) => tags.every((tag) => e.tags?.includes(tag)));
    }

    if (search) {
      const searchLower = search.toLowerCase();
      executions = executions.filter((e) =>
        [e.executionId, e.workflowId, e.note].some((field) =>
          field?.toLowerCase().includes(searchLower),
        ),
      );
    }

    // Get total count before pagination
    const total = executions.length;

    // SQLite orders NULL below any timestamp, with execution ID ascending for ties.
    executions.sort((a, b) => {
      const left = a[sort] ?? -Infinity;
      const right = b[sort] ?? -Infinity;
      if (left !== right) return sortOrder === "asc" ? left - right : right - left;
      if (a.executionId === b.executionId) return 0;
      return a.executionId < b.executionId ? -1 : 1;
    });

    // Apply pagination
    const effectiveLimit = Math.min(Math.max(1, limit), 100);
    const effectiveOffset = Math.max(0, offset);
    executions = executions.slice(effectiveOffset, effectiveOffset + effectiveLimit);

    return {
      executions: executions.map(listEntry),
      lockedExecutionIds: new Set(executions.filter(isLockedExecution).map((e) => e.executionId)),
      total,
    };
  }

  async deleteExecution(executionId: string): Promise<void> {
    this.executions.delete(executionId);

    this.logger.debug("Execution deleted from memory", {
      executionId: executionId.slice(0, 8),
    });
  }

  async updateExecutionNote(executionId: string, note: string): Promise<void> {
    const execution = this.executions.get(executionId);
    if (execution) {
      execution.note = note;
      execution.updatedAt = Date.now();
    }
  }

  async acknowledgeGuidance(
    executionId: string,
    userId: string,
    guidanceVersion: string,
  ): Promise<boolean> {
    const run = this.executions.get(executionId);
    if (!run || run.userId !== userId) throw new NotFoundError("Execution not found");
    if (!["running", "waiting"].includes(run.status) || run.stopReason != null)
      throw new ConflictError("Execution is already finished");
    const definition = this.workflows.get(run.workflowId);
    if (definition?.graph.metadata.version !== guidanceVersion)
      throw new ConflictError("Read current_step and refresh guidance for the current version.");
    if ((run.globalContext._guidanceVersion ?? run.workflowVersion) === guidanceVersion)
      return false;
    for (const attempt of this.executionAttempts.values()) {
      if (
        attempt.executionId === executionId &&
        (attempt.state === "executing" || attempt.state === "outcome_unknown")
      )
        throw new ConflictError("Resolve the outstanding operation before updating guidance.");
    }
    run.globalContext = { ...run.globalContext, _guidanceVersion: guidanceVersion };
    return true;
  }

  async updateExecutionTaskTitle(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedTaskIdentityRevision: string,
    taskTitle: string,
  ): Promise<ExecutionTaskTitleMutationResult> {
    const title = normalizeExecutionTaskTitle(taskTitle);
    const execution = this.executions.get(executionId);
    if (!execution || execution.userId !== userId)
      throw new ValidationError("Execution must belong to the authenticated user");
    if (execution.stopReason != null || !["running", "waiting"].includes(execution.status))
      throw new ValidationError("Only active executions accept task title changes");
    if (execution.revision !== expectedRevision)
      throw new ConflictError("Execution state changed; reload before changing task title");
    if (metadataRevision(execution.taskIdentity ?? null) !== expectedTaskIdentityRevision)
      throw new ConflictError("Execution task identity changed; reload before changing task title");
    const changed = execution.taskIdentity?.title !== title;
    if (changed) {
      execution.taskIdentity = { title, changedAt: Date.now(), changeId: randomUUID() };
      execution.updatedAt = execution.taskIdentity.changedAt;
      Object.assign(execution, executionActivity(execution));
    }
    const taskIdentity = structuredClone(execution.taskIdentity!);
    return {
      executionId,
      taskIdentity,
      revision: execution.revision,
      taskIdentityRevision: metadataRevision(taskIdentity),
      changed,
    };
  }

  async updateExecutionTags(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedTagsRevision: string,
    tags: string[],
  ): Promise<ExecutionTagsMutationResult> {
    const execution = this.executions.get(executionId);
    if (!execution) throw new ValidationError("Execution must belong to the authenticated user");
    const { result, tagsChangeId } = prepareExecutionTagsUpdate(
      execution,
      userId,
      expectedRevision,
      expectedTagsRevision,
      tags,
    );
    if (result.changed) {
      execution.tags = [...result.tags];
      execution.tagsChangeId = tagsChangeId;
      execution.updatedAt = Date.now();
    }
    return result;
  }

  async setExecutionAwaitingUser(
    executionId: string,
    userId: string,
    question: Omit<ExecutionAwaitingUser, "nodeId"> | null,
  ): Promise<WorkflowExecution> {
    const execution = this.executions.get(executionId);
    if (!execution || execution.userId !== userId) {
      throw new ValidationError("Execution must belong to the authenticated user");
    }
    if (execution.status === "completed" || execution.status === "failed") {
      throw new ValidationError("Execution is already finished");
    }
    if (question && !execution.currentNodeId) {
      throw new ValidationError("Execution is not standing on a step");
    }
    execution.awaitingUser = question
      ? { ...structuredClone(question), nodeId: execution.currentNodeId! }
      : null;
    execution.updatedAt = Date.now();
    return structuredClone(execution);
  }

  async appendError(executionId: string, error: ExecutionError): Promise<boolean> {
    const execution = this.executions.get(executionId);
    if (!execution) {
      return false;
    }

    // Initialize errors array if not present
    if (!execution.errors) {
      execution.errors = [];
    }

    // Append error
    execution.errors.push(error);
    execution.updatedAt = Date.now();
    this.logger.debug("Error appended to execution", {
      executionId: executionId.slice(0, 8),
      errorType: error.errorType,
      nodeId: error.nodeId,
      errorCount: execution.errors.length,
    });

    return true;
  }

  async cancelExecution(
    executionId: string,
    error: ExecutionError,
  ): Promise<{ changed: boolean; execution: WorkflowExecution | null }> {
    const execution = this.executions.get(executionId);
    if (!execution) return { changed: false, execution: null };
    if (execution.status === "completed") {
      return { changed: false, execution: structuredClone(execution) };
    }

    execution.errors ??= [];
    execution.errors.push(error);
    execution.status = "completed";
    execution.gateWaiting = false;
    execution.awaitingUser = null;
    execution.updatedAt = Date.now();
    execution.completedAt = execution.updatedAt;
    return { changed: true, execution: structuredClone(execution) };
  }

  async findActiveChildExecutions(parentExecutionId: string): Promise<string[]> {
    const result: string[] = [];
    for (const execution of this.executions.values()) {
      if (
        execution.parentExecutionId === parentExecutionId &&
        (execution.status === "running" || execution.status === "waiting")
      ) {
        result.push(execution.executionId);
      }
    }
    return result;
  }

  async stopExecution(
    executionId: string,
    userId: string,
    expectedRevision: number,
    reason: string,
  ): Promise<{ changed: boolean; revision: number }> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw new ValidationError("expectedRevision must be a non-negative safe integer");
    reason = reason.trim();
    if (!reason || reason.length > 500)
      throw new ValidationError("Stop reason must contain 1–500 characters");
    const execution = this.executions.get(executionId);
    if (!execution) throw new NotFoundError("Execution not found");
    if (execution.userId !== userId)
      throw new AuthorizationError("Execution must belong to the authenticated user");
    if (
      execution.status === "completed" &&
      execution.stopReason === reason &&
      execution.revision === expectedRevision + 1
    )
      return { changed: false, revision: execution.revision };
    const attempts = [...this.executionAttempts.values()].filter(
      (attempt) => attempt.executionId === executionId && attempt.userId === userId,
    );
    const hasExecutingAttempt = attempts.some((attempt) => attempt.state === "executing");
    const context = {
      currentRevision: execution.revision,
      stopCapability: executionStopCapability({ ...execution, hasExecutingAttempt }, userId),
    };
    if (execution.revision !== expectedRevision)
      throw new ConflictError("Execution state changed; reload execution_context before stopping", {
        ...context,
        stopRefusal: "stale",
      });
    if (execution.stopReason != null || !["running", "waiting"].includes(execution.status))
      throw new ConflictError("Execution is already finished", {
        ...context,
        stopRefusal: "terminal",
      });
    if (hasExecutingAttempt)
      throw new ConflictError(
        "An agent operation is executing; wait for it to finish before stopping",
        { ...context, stopRefusal: "in-flight" },
      );
    const now = Date.now();
    Object.assign(execution, {
      status: "completed",
      stopReason: reason,
      revision: expectedRevision + 1,
      waitingForInputNodeId: null,
      gateWaiting: false,
      awaitingUser: null,
      completedAt: now,
      updatedAt: now,
      lastActivityAt: now,
    });
    for (const attempt of attempts) {
      if (!["presented", "outcome_unknown"].includes(attempt.state)) continue;
      Object.assign(attempt, {
        state: "superseded",
        response: null,
        ownerId: null,
        heartbeatAt: null,
        leaseExpiresAt: null,
        fence: attempt.fence + 1,
        completedAt: now,
        updatedAt: now,
      });
    }
    return { changed: true, revision: execution.revision };
  }

  async setExecutionParent(
    executionId: string,
    parentExecutionId: string | null,
    userId: string,
    expectedRevision: number,
    expectedParentRevision: string,
  ): Promise<WorkflowExecution> {
    const child = this.executions.get(executionId);
    if (!child) throw new ValidationError("Execution must exist");
    if (child.userId !== userId)
      throw new ValidationError("Execution must belong to the authenticated user");
    if (child.status !== "running") throw new ValidationError("Execution must be running");
    if ((child.parentExecutionId ?? null) === parentExecutionId) return structuredClone(child);
    if (metadataRevision(child.parentExecutionId ?? null) !== expectedParentRevision) {
      throw new ConflictError("Execution parent changed; reload before changing parent", {
        executionId,
        expectedParentRevision,
      });
    }
    if (child.revision !== expectedRevision) {
      throw new ConflictError("Execution state changed; reload before changing parent", {
        executionId,
        expectedRevision,
        currentRevision: child.revision,
      });
    }
    if (parentExecutionId) {
      const parent = this.executions.get(parentExecutionId);
      if (!parent) throw new ValidationError("Parent execution must exist");
      if (parent.userId !== userId)
        throw new ValidationError("Parent execution must belong to the authenticated user");
      if (parent.status !== "running")
        throw new ValidationError("Parent execution must be running");
      if (executionId === parentExecutionId)
        throw new ValidationError("An execution cannot be its own parent");
      const visited = new Set<string>();
      let cursor: WorkflowExecution | undefined = parent;
      while (cursor) {
        if (cursor.executionId === executionId)
          throw new ValidationError("Parent change would create an execution cycle");
        if (visited.has(cursor.executionId))
          throw new ValidationError("Existing execution ancestry contains a cycle");
        visited.add(cursor.executionId);
        cursor = cursor.parentExecutionId
          ? this.executions.get(cursor.parentExecutionId)
          : undefined;
      }
    }
    const updated = structuredClone(child);
    updated.parentExecutionId = parentExecutionId;
    updated.updatedAt = Date.now();
    this.executions.set(executionId, updated);
    return structuredClone(updated);
  }

  async mutateExecutionReminder(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedRemindersRevision: string,
    mutation: ReminderMutation,
  ): Promise<ReminderMutationResult> {
    const execution = this.executions.get(executionId);
    if (!execution) throw new ValidationError("Execution must exist");
    if (execution.userId !== userId)
      throw new ValidationError("Execution must belong to the authenticated user");
    if (execution.status !== "running")
      throw new ValidationError("Only running executions accept reminder mutations");
    const applied = applyExecutionReminderMutation(execution.reminders ?? [], mutation);
    if (!applied.changed)
      return {
        reminder: applied.reminder,
        revision: execution.revision,
        remindersRevision: metadataRevision(execution.reminders ?? []),
        changed: false,
      };
    if (metadataRevision(execution.reminders ?? []) !== expectedRemindersRevision)
      throw new ConflictError("Execution reminders changed; reload before changing reminders");
    if (execution.revision !== expectedRevision)
      throw new ConflictError("Execution state changed; reload before changing reminders");
    const updated = structuredClone(execution);
    updated.reminders = applied.reminders;
    updated.updatedAt = Date.now();
    this.executions.set(executionId, updated);
    return {
      reminder: applied.reminder,
      revision: updated.revision,
      remindersRevision: metadataRevision(updated.reminders ?? []),
      changed: true,
    };
  }

  async updateExecutionContext(
    executionId: string,
    context: { variables?: Record<string, unknown>; nodeStates?: Record<string, unknown> },
    expectedRevision: number,
    expectedContextRevision: string,
    visit?: Omit<ExecutionVisit, "seq">,
  ): Promise<boolean> {
    const execution = this.executions.get(executionId);
    if (!execution) {
      return false;
    }
    if (execution.revision !== expectedRevision) {
      throw new ConflictError("Execution state changed; reload before updating context", {
        executionId,
        expectedRevision,
        currentRevision: execution.revision,
      });
    }
    if (metadataRevision(execution.globalContext) !== expectedContextRevision) {
      throw new ConflictError("Execution context changed; reload before updating context", {
        executionId,
        expectedContextRevision,
      });
    }

    if (context.variables) {
      execution.globalContext.variables = {
        ...execution.globalContext.variables,
        ...context.variables,
      };
    }
    if (context.nodeStates) {
      execution.globalContext.nodeStates = {
        ...execution.globalContext.nodeStates,
        ...context.nodeStates,
      };
    }
    if (visit) {
      const visits = (execution.visits ??= []);
      visits.push({ seq: visits.length, ...structuredClone(visit) });
    }
    if (visit?.actor?.role === "agent") execution.awaitingUser = null;
    execution.updatedAt = Date.now();
    return true;
  }

  async createPresentedExecutionAttempt(attempt: PresentedExecutionAttempt): Promise<void> {
    if (this.executionAttempts.has(attempt.attemptId)) throw new ConflictError("Attempt exists");
    this.executionAttempts.set(attempt.attemptId, presentedStepAttempt(attempt));
  }

  private supersedePresented(next: ExecutionAttempt): void {
    if (this.executionAttempts.has(next.attemptId)) throw new ConflictError("Attempt exists");
    const current = [...this.executionAttempts.values()]
      .filter(
        (attempt) =>
          attempt.executionId === next.executionId &&
          attempt.userId === next.userId &&
          attempt.operation === "step" &&
          ["presented", "executing", "outcome_unknown"].includes(attempt.state),
      )
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    if (current && current.state !== "presented") {
      throw new ConflictError(
        "An agent step is in progress on this execution; wait for it to finish before answering",
        { executionId: next.executionId, attemptId: current.attemptId, state: current.state },
      );
    }
    if (current && !stepAttemptContinuationMatches(current, next))
      throw new ConflictError(
        "CURRENT_PRESENTATION_STALE: read current_step before answering the changed workflow.",
      );
    if (current) {
      Object.assign(current, {
        state: "superseded",
        nextAttemptId: next.attemptId,
        completedAt: next.createdAt,
        updatedAt: next.createdAt,
      });
    }
    this.executionAttempts.set(next.attemptId, next);
  }

  async ensureCurrentPresentedExecutionAttempt(
    candidate: PresentedExecutionAttempt,
  ): Promise<ExecutionAttempt> {
    const current = [...this.executionAttempts.values()]
      .filter(
        (attempt) =>
          attempt.executionId === candidate.executionId &&
          attempt.userId === candidate.userId &&
          attempt.operation === "step" &&
          ["presented", "executing", "outcome_unknown"].includes(attempt.state),
      )
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    if (!current) {
      const created: ExecutionAttempt = {
        ...structuredClone(candidate),
        operation: "step",
        reservedExecutionId: null,
        requestPayload: null,
        inputFingerprint: null,
        state: "presented",
        ownerId: null,
        fence: 0,
        heartbeatAt: null,
        leaseExpiresAt: null,
        nextAttemptId: null,
        expiresAt: null,
        updatedAt: candidate.createdAt,
        completedAt: null,
      };
      this.executionAttempts.set(candidate.attemptId, created);
      return structuredClone(created);
    }
    const revisionOnlyStale =
      current.state === "presented" && stepAttemptContinuationMatches(current, candidate);
    if (!revisionOnlyStale || current.executionRevision === candidate.executionRevision) {
      return structuredClone(current);
    }
    const stored = this.executionAttempts.get(current.attemptId)!;
    stored.executionRevision = candidate.executionRevision;
    stored.updatedAt = candidate.createdAt;
    return structuredClone(stored);
  }

  async prepareStartExecutionAttempt(attempt: PreparedStartExecutionAttempt): Promise<void> {
    for (const [attemptId, existing] of this.executionAttempts) {
      if (
        existing.operation === "start" &&
        existing.userId === attempt.userId &&
        existing.state === "presented" &&
        (existing.expiresAt ?? 0) <= attempt.createdAt
      ) {
        this.executionAttempts.delete(attemptId);
      }
    }
    const live = [...this.executionAttempts.values()]
      .filter(
        (existing) =>
          existing.operation === "start" &&
          existing.userId === attempt.userId &&
          existing.state === "presented",
      )
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt || left.attemptId.localeCompare(right.attemptId),
      );
    for (const existing of live.slice(0, Math.max(0, live.length - 99))) {
      this.executionAttempts.delete(existing.attemptId);
    }
    if (this.executionAttempts.has(attempt.attemptId)) throw new ConflictError("Attempt exists");
    this.executionAttempts.set(attempt.attemptId, {
      ...structuredClone(attempt),
      operation: "start",
      executionId: null,
      executionRevision: null,
      nodeId: null,
      continuationDigest: null,
      continuationFacts: null,
      state: "presented",
      ownerId: null,
      fence: 0,
      heartbeatAt: null,
      leaseExpiresAt: null,
      response: null,
      nextAttemptId: null,
      updatedAt: attempt.createdAt,
      completedAt: null,
    });
  }

  async claimStartExecutionAttempt(
    input: ClaimStartExecutionAttemptInput,
  ): Promise<ExecutionAttemptClaimResult> {
    const attempt = this.executionAttempts.get(input.attemptId);
    if (!attempt || attempt.operation !== "start" || attempt.userId !== input.userId)
      return { kind: "invalid" };
    if (attempt.state === "completed" && attempt.response !== null)
      return { kind: "completed", attempt: structuredClone(attempt), response: attempt.response };
    if (attempt.state === "outcome_unknown")
      return { kind: "outcome_unknown", attempt: structuredClone(attempt) };
    if (attempt.state === "executing")
      return { kind: "processing", attempt: structuredClone(attempt) };
    if ((attempt.expiresAt ?? 0) <= input.now) {
      this.executionAttempts.delete(input.attemptId);
      return { kind: "invalid" };
    }
    if (
      attempt.reservedExecutionId !== input.execution.executionId ||
      attempt.workflowId !== input.workflowId ||
      attempt.workflowVersion !== input.workflowVersion ||
      attempt.workflowDigest !== input.workflowDigest ||
      attempt.inputFingerprint === null
    )
      return { kind: "stale" };
    const storedWorkflow = this.workflows.get(attempt.workflowId);
    if (
      !storedWorkflow ||
      (storedWorkflow.userId !== input.userId && storedWorkflow.visibility !== "public") ||
      storedWorkflow.graph.metadata.version !== attempt.workflowVersion ||
      createHash("sha256").update(canonicalJson(storedWorkflow.graph)).digest("hex") !==
        attempt.workflowDigest
    )
      return { kind: "stale" };
    if (input.execution.parentExecutionId) {
      const parent = this.executions.get(input.execution.parentExecutionId);
      if (!parent || parent.userId !== input.userId || parent.status !== "running")
        return { kind: "stale" };
    }
    if (this.executions.has(input.execution.executionId)) return { kind: "stale" };

    const execution = newExecutionRecord(input.execution);
    const fence = attempt.fence + 1;
    Object.assign(attempt, {
      executionId: input.execution.executionId,
      executionRevision: input.execution.revision,
      nodeId: input.execution.currentNodeId,
      state: "executing",
      ownerId: input.ownerId,
      fence,
      heartbeatAt: input.now,
      leaseExpiresAt: input.now + input.leaseMs,
      updatedAt: input.now,
    });
    this.executions.set(execution.executionId, execution);
    return { kind: "claimed", attempt: structuredClone(attempt), fence };
  }

  async completeStartAttemptPrecondition(
    attemptId: string,
    userId: string,
    response: string,
    now: number,
  ): Promise<StartPreconditionCompletionResult> {
    const attempt = this.executionAttempts.get(attemptId);
    if (!attempt || attempt.operation !== "start" || attempt.userId !== userId)
      return { kind: "invalid" };
    if (attempt.state === "completed" && attempt.response !== null)
      return { kind: "replay", response: attempt.response };
    if (attempt.state === "executing")
      return { kind: "processing", attempt: structuredClone(attempt) };
    if (attempt.state === "outcome_unknown")
      return { kind: "outcome_unknown", attempt: structuredClone(attempt) };
    if ((attempt.expiresAt ?? 0) <= now) {
      this.executionAttempts.delete(attemptId);
      return { kind: "invalid" };
    }
    Object.assign(attempt, { state: "completed", response, completedAt: now, updatedAt: now });
    return { kind: "completed", response };
  }

  async getBlockingStartExecutionAttempt(
    executionId: string,
    userId: string,
  ): Promise<ExecutionAttempt | null> {
    const attempt = [...this.executionAttempts.values()].find(
      (candidate) =>
        candidate.operation === "start" &&
        candidate.state === "outcome_unknown" &&
        candidate.executionId === executionId &&
        candidate.userId === userId,
    );
    return attempt ? structuredClone(attempt) : null;
  }

  async cancelExecutionWithStartAttempt(
    executionId: string,
    userId: string,
    expectedRevision: number,
    error: ExecutionError,
  ): Promise<boolean> {
    const execution = this.executions.get(executionId);
    const blockingAttempt = [...this.executionAttempts.values()].find(
      (attempt) =>
        attempt.operation === "start" &&
        attempt.state === "outcome_unknown" &&
        attempt.executionId === executionId &&
        attempt.userId === userId,
    );
    if (
      !execution ||
      !blockingAttempt ||
      execution.userId !== userId ||
      execution.status !== "running" ||
      execution.revision !== expectedRevision
    )
      return false;
    const updated = structuredClone(execution);
    updated.status = "completed";
    updated.gateWaiting = false;
    updated.awaitingUser = null;
    updated.error = error.message;
    updated.errors = [...(updated.errors ?? []), error];
    updated.completedAt = error.timestamp;
    updated.updatedAt = error.timestamp;
    this.executions.set(executionId, updated);
    for (const [attemptId, attempt] of this.executionAttempts) {
      if (
        attempt.operation === "start" &&
        attempt.state === "outcome_unknown" &&
        attempt.executionId === executionId &&
        attempt.userId === userId
      )
        this.executionAttempts.delete(attemptId);
    }
    return true;
  }

  async getExecutionAttempt(attemptId: string): Promise<ExecutionAttempt | null> {
    const attempt = this.executionAttempts.get(attemptId);
    return attempt ? structuredClone(attempt) : null;
  }

  async updatePresentedExecutionAttemptResponse(
    attemptId: string,
    userId: string,
    response: string,
    now: number,
  ): Promise<boolean> {
    const attempt = this.executionAttempts.get(attemptId);
    if (!attempt || attempt.userId !== userId || attempt.state !== "presented") return false;
    attempt.response = response;
    attempt.updatedAt = now;
    return true;
  }

  async getCurrentExecutionAttempt(
    executionId: string,
    userId: string,
  ): Promise<ExecutionAttempt | null> {
    const attempts = [...this.executionAttempts.values()]
      .filter(
        (attempt) =>
          attempt.executionId === executionId &&
          attempt.userId === userId &&
          attempt.operation === "step" &&
          ["presented", "executing", "outcome_unknown"].includes(attempt.state),
      )
      .sort((left, right) => right.createdAt - left.createdAt);
    return attempts[0] ? structuredClone(attempts[0]) : null;
  }

  async claimExecutionAttempt(
    input: Parameters<IDataRepository["claimExecutionAttempt"]>[0],
  ): Promise<ExecutionAttemptClaimResult> {
    const attempt = input.replacement
      ? presentedStepAttempt(input.replacement)
      : this.executionAttempts.get(input.attemptId);
    if (
      !attempt ||
      attempt.attemptId !== input.attemptId ||
      attempt.operation !== "step" ||
      attempt.userId !== input.userId
    )
      return { kind: "invalid" };
    if (attempt.executionId !== input.executionId) return { kind: "stale" };
    if (attempt.state === "superseded") return { kind: "stale" };
    if (attempt.inputFingerprint && attempt.inputFingerprint !== input.inputFingerprint)
      return { kind: "conflict" };
    if (attempt.state === "completed" && attempt.response !== null)
      return { kind: "completed", attempt: structuredClone(attempt), response: attempt.response };
    if (attempt.state === "outcome_unknown") {
      if (
        attempt.executionRevision !== input.executionRevision ||
        attempt.nodeId !== input.nodeId ||
        attempt.workflowId !== input.workflowId
      )
        return { kind: "stale" };
    } else if (!stepAttemptBindingMatches(attempt, input)) return { kind: "stale" };
    const retry = input.retryUnknown;
    const retrying = attempt.state === "outcome_unknown" && retry !== undefined;
    if (attempt.state === "outcome_unknown" && !retrying)
      return { kind: "outcome_unknown", attempt: structuredClone(attempt) };
    if (attempt.state === "executing")
      return { kind: "processing", attempt: structuredClone(attempt) };
    const execution = this.executions.get(input.executionId);
    if (
      !execution ||
      execution.userId !== input.userId ||
      this.workflows.get(input.workflowId)?.graph.metadata.version !==
        (input.expectedWorkflowVersion ?? attempt.workflowVersion) ||
      (input.expectedWorkflowRevision !== undefined &&
        this.workflows.get(input.workflowId)?.revision !== input.expectedWorkflowRevision) ||
      !["running", "waiting"].includes(execution.status) ||
      execution.revision !== input.executionRevision ||
      execution.currentNodeId !== input.nodeId ||
      (input.gate && canonicalJson(execution.globalContext) !== canonicalJson(input.gate.context))
    )
      return { kind: "stale" };
    if (retrying) {
      if (
        execution.status !== retry.expectedExecution.status ||
        (execution.waitingForInputNodeId ?? null) !==
          (retry.expectedExecution.waitingForInputNodeId ?? null) ||
        canonicalJson(execution.globalContext) !==
          canonicalJson(retry.expectedExecution.globalContext)
      )
        return { kind: "stale" };
      const workflow = this.workflows.get(input.workflowId);
      if (
        !workflow ||
        workflow.updatedAt >= attempt.createdAt ||
        createHash("sha256").update(canonicalJson(workflow.graph)).digest("hex") !==
          retry.workflowDigest ||
        attempt.workflowDigest !== retry.workflowDigest ||
        attempt.fence !== retry.fence ||
        attempt.inputFingerprint === null ||
        attempt.ownerId !== null ||
        attempt.leaseExpiresAt !== null
      )
        return { kind: "outcome_unknown", attempt: structuredClone(attempt) };
    }
    if (input.replacement) this.supersedePresented(attempt);
    attempt.state = "executing";
    attempt.inputFingerprint = input.inputFingerprint;
    attempt.ownerId = input.ownerId;
    attempt.fence += 1;
    attempt.heartbeatAt = input.now;
    attempt.leaseExpiresAt = input.now + input.leaseMs;
    attempt.updatedAt = input.now;
    return { kind: "claimed", attempt: structuredClone(attempt), fence: attempt.fence };
  }

  async heartbeatExecutionAttempt(
    attemptId: string,
    ownerId: string,
    fence: number,
    now: number,
    leaseMs: number,
  ): Promise<boolean> {
    const attempt = this.executionAttempts.get(attemptId);
    if (
      !attempt ||
      attempt.state !== "executing" ||
      attempt.ownerId !== ownerId ||
      attempt.fence !== fence
    )
      return false;
    attempt.heartbeatAt = now;
    attempt.leaseExpiresAt = now + leaseMs;
    attempt.updatedAt = now;
    return true;
  }

  async recoverExecutionToNode(
    input: RecoverExecutionToNodeInput,
  ): Promise<RecoverExecutionToNodeResult> {
    const current = await this.getCurrentExecutionAttempt(
      input.execution.executionId,
      input.execution.userId,
    );
    if (current && current.state !== "presented") return "attempt_in_progress";
    if (
      this.workflows.get(input.nextAttempt.workflowId)?.graph.metadata.version !==
        input.nextAttempt.workflowVersion ||
      (input.expectedWorkflowRevision !== undefined &&
        this.workflows.get(input.nextAttempt.workflowId)?.revision !==
          input.expectedWorkflowRevision)
    )
      return "execution_changed";

    const stored = this.executions.get(input.execution.executionId);
    if (!stored || stored.revision !== input.expectedExecution.revision) return "execution_changed";
    if (
      stored.status !== input.expectedExecution.status ||
      stored.currentNodeId !== input.expectedExecution.currentNodeId ||
      (stored.waitingForInputNodeId ?? null) !==
        (input.expectedExecution.waitingForInputNodeId ?? null) ||
      canonicalJson(stored.globalContext) !== canonicalJson(input.expectedExecution.globalContext)
    ) {
      return "execution_changed";
    }

    this.executions.set(input.execution.executionId, {
      ...structuredClone(input.execution),
      ...currentMetadata(stored),
      revision: stored.revision + 1,
      awaitingUser: null,
      updatedAt: Date.now(),
    });
    if (current) {
      const attempt = this.executionAttempts.get(current.attemptId);
      if (attempt) {
        attempt.state = "superseded";
        attempt.nextAttemptId = input.nextAttempt.attemptId;
        attempt.completedAt = Date.now();
        attempt.updatedAt = Date.now();
      }
    }
    await this.createPresentedExecutionAttempt(input.nextAttempt);
    return "recovered";
  }

  async completeExecutionAttempt(input: CompleteExecutionAttemptInput): Promise<boolean> {
    const attempt = this.executionAttempts.get(input.attemptId);
    const current = this.executions.get(input.execution.executionId);
    const expected = input.expectedExecution;
    const noteChanged = input.execution.note !== expected.note;
    if (
      !attempt ||
      !current ||
      attempt.state !== "executing" ||
      attempt.ownerId !== input.ownerId ||
      attempt.fence !== input.fence ||
      attempt.inputFingerprint !== input.inputFingerprint ||
      current.revision !== input.execution.revision ||
      current.status !== expected.status ||
      current.currentNodeId !== expected.currentNodeId ||
      current.waitingForInputNodeId !== expected.waitingForInputNodeId ||
      JSON.stringify(current.globalContext) !== JSON.stringify(expected.globalContext) ||
      (noteChanged && current.note !== expected.note)
    )
      return false;
    if (input.nextAttempt && this.executionAttempts.has(input.nextAttempt.attemptId)) {
      throw new ConflictError("Next execution attempt already exists");
    }
    const nextRevision = input.execution.revision + 1;
    const updatedExecution = structuredClone(input.execution);
    updatedExecution.revision = nextRevision;
    updatedExecution.errors = structuredClone(current.errors);
    updatedExecution.reminders = structuredClone(current.reminders);
    updatedExecution.parentExecutionId = current.parentExecutionId;
    Object.assign(updatedExecution, currentMetadata(current));
    updatedExecution.awaitingUser = input.answeredByUser
      ? awaitingUserAfterMove(current.awaitingUser, updatedExecution)
      : null;
    if (!noteChanged) updatedExecution.note = current.note;
    const now = Date.now();
    const completedAttempt: ExecutionAttempt = {
      ...structuredClone(attempt),
      state: "completed",
      response: input.response,
      nextAttemptId: input.nextAttempt?.attemptId ?? null,
      ownerId: null,
      heartbeatAt: null,
      leaseExpiresAt: null,
      updatedAt: now,
      completedAt: now,
    };
    const presentedAttempt = input.nextAttempt
      ? presentedStepAttempt({ ...input.nextAttempt, executionRevision: nextRevision })
      : undefined;

    this.executions.set(input.execution.executionId, updatedExecution);
    this.executionAttempts.set(input.attemptId, completedAttempt);
    for (const prior of this.executionAttempts.values()) {
      if (
        prior.executionId === input.execution.executionId &&
        prior.userId === input.execution.userId &&
        prior.state === "superseded" &&
        prior.nextAttemptId === input.attemptId
      )
        prior.nextAttemptId = input.nextAttempt?.attemptId ?? null;
    }
    if (presentedAttempt) this.executionAttempts.set(presentedAttempt.attemptId, presentedAttempt);
    input.execution.revision = nextRevision;
    return true;
  }

  async markExecutionAttemptOutcomeUnknown(
    attemptId: string,
    ownerId: string,
    fence: number,
    now: number,
  ): Promise<boolean> {
    const attempt = this.executionAttempts.get(attemptId);
    if (
      !attempt ||
      attempt.state !== "executing" ||
      attempt.ownerId !== ownerId ||
      attempt.fence !== fence
    )
      return false;
    Object.assign(attempt, {
      state: "outcome_unknown",
      response: null,
      ownerId: null,
      heartbeatAt: null,
      leaseExpiresAt: null,
      updatedAt: now,
    });
    return true;
  }

  async reconcileExpiredExecutionAttempts(now: number): Promise<ReconciledExecutionAttemptCounts> {
    const counts: ReconciledExecutionAttemptCounts = { start: 0, step: 0 };
    for (const attempt of this.executionAttempts.values()) {
      if (
        attempt.state === "executing" &&
        attempt.leaseExpiresAt !== null &&
        attempt.leaseExpiresAt < now
      ) {
        attempt.state = "outcome_unknown";
        attempt.response = null;
        attempt.ownerId = null;
        attempt.heartbeatAt = null;
        attempt.leaseExpiresAt = null;
        attempt.updatedAt = now;
        counts[attempt.operation] += 1;
      }
    }
    return counts;
  }

  async cleanupExecutionAttempts(now: number): Promise<number> {
    const cutoff = now - 7 * 24 * 60 * 60 * 1000;
    const completed = [...this.executionAttempts.values()].filter(
      (attempt) => attempt.operation === "step" && attempt.state === "completed",
    );
    const removable = new Set(
      completed.filter((attempt) => (attempt.completedAt ?? 0) < cutoff).map((a) => a.attemptId),
    );
    const byExecution = new Map<string, ExecutionAttempt[]>();
    for (const attempt of completed) {
      const id = attempt.executionId!;
      const list = byExecution.get(id) ?? [];
      list.push(attempt);
      byExecution.set(id, list);
    }
    for (const attempts of byExecution.values()) {
      attempts
        .sort((left, right) => (right.completedAt ?? 0) - (left.completedAt ?? 0))
        .slice(1_000)
        .forEach((attempt) => removable.add(attempt.attemptId));
    }
    for (const attempt of this.executionAttempts.values()) {
      if (
        attempt.operation === "start" &&
        attempt.state === "presented" &&
        (attempt.expiresAt ?? 0) <= now
      )
        removable.add(attempt.attemptId);
    }
    const startsByUser = new Map<string, ExecutionAttempt[]>();
    for (const attempt of this.executionAttempts.values()) {
      if (attempt.operation !== "start" || attempt.state !== "completed") continue;
      if ((attempt.completedAt ?? 0) < cutoff) removable.add(attempt.attemptId);
      const list = startsByUser.get(attempt.userId) ?? [];
      list.push(attempt);
      startsByUser.set(attempt.userId, list);
    }
    for (const attempts of startsByUser.values()) {
      attempts
        .sort((left, right) => (right.completedAt ?? 0) - (left.completedAt ?? 0))
        .slice(1_000)
        .forEach((attempt) => removable.add(attempt.attemptId));
    }
    removable.forEach((id) => this.executionAttempts.delete(id));
    return removable.size;
  }

  // === Settings Operations ===

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getSetting<T = any>(userId: string, key: string): Promise<T | null> {
    const definition =
      extensionSettingDefinition(key, this.registry) ?? this.settingDefinitions.get(key);
    if (!definition) {
      return null;
    }

    const userValues = this.settingValues.get(userId);
    const userValue = userValues?.get(key);

    let rawValue: string;

    if (!userValue) {
      if (definition.defaultValue === null || definition.defaultValue === undefined) {
        return null;
      }
      rawValue = definition.defaultValue;
    } else {
      rawValue = userValue.value;

      if (userValue.encrypted && definition.type === "encrypted") {
        rawValue = this.encryption.decryptValue(rawValue);
      }
    }

    return this.convertToType<T>(rawValue, definition.type);
  }

  async getRawSettingValue(userId: string, key: string): Promise<string | null> {
    const userValues = this.settingValues.get(userId);
    const userValue = userValues?.get(key);
    return userValue ? userValue.value : null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async setSetting(userId: string, key: string, value: any): Promise<void> {
    const declared = extensionSettingDefinition(key, this.registry);
    const definition = declared ?? this.settingDefinitions.get(key);
    if (!definition) {
      throw new Error(`Setting definition not found: ${key}`);
    }

    if (declared) {
      const prepared = prepareExtensionSettingValue(declared, value);
      if (prepared.problem) {
        throw new ValidationError(
          `Value for setting '${key}' does not satisfy type '${declared.type}' and the schema declared by extension '${declared.extensionName}': ${prepared.problem}`,
          { key, extensionName: declared.extensionName },
        );
      }
      value = prepared.value;
    }

    let stringValue: string;
    // Match the production repository's storage boundary: structural values are serialized before
    // type conversion reads them back. Limiting this to manifest-declared JSON would make ordinary
    // stored JSON definitions become "[object Object]" only in the in-memory implementation.
    if (typeof value === "object" && value !== null) {
      stringValue = JSON.stringify(value);
    } else {
      stringValue = String(value);
    }

    const shouldEncrypt = definition.type === "encrypted";

    if (shouldEncrypt) {
      stringValue = this.encryption.encryptValue(stringValue);
    }

    if (!this.settingValues.has(userId)) {
      this.settingValues.set(userId, new Map());
    }

    this.settingValues.get(userId)!.set(key, {
      value: stringValue,
      encrypted: shouldEncrypt,
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getSettings(userId: string, category?: string): Promise<Record<string, any>> {
    const definitions = await this.getSettingDefinitions(category);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: Record<string, any> = {};

    for (const def of definitions) {
      const hasStoredValue = this.settingValues.get(userId)?.has(def.key) ?? false;
      const hasDefault = def.defaultValue !== null && def.defaultValue !== undefined;
      if (hasStoredValue || hasDefault) {
        result[def.key] = await this.getSetting(userId, def.key);
      }
    }

    return result;
  }

  /**
   * Get settings for API/MCP responses - masks encrypted values
   * Safe for client exposure
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getSettingsForApi(userId: string, category?: string): Promise<Record<string, any>> {
    const definitions = await this.getSettingDefinitions(category);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: Record<string, any> = {};

    for (const def of definitions) {
      if (def.type === "encrypted") {
        // Check if value exists without decrypting
        const rawValue = await this.getRawSettingValue(userId, def.key);
        if (rawValue !== null) {
          result[def.key] = "[encrypted]";
        }
      } else {
        const hasStoredValue = this.settingValues.get(userId)?.has(def.key) ?? false;
        const hasDefault = def.defaultValue !== null && def.defaultValue !== undefined;
        if (hasStoredValue || hasDefault) {
          result[def.key] = await this.getSetting(userId, def.key);
        }
      }
    }

    return result;
  }

  async getSettingDefinition(key: string): Promise<SettingDefinition | null> {
    // Settings declared by installed extensions are visible here for the same reason they are in
    // the database repository: two implementations of the same interface that disagree about which
    // settings exist would make a test green while the product refuses the very same key. The
    // declaration wins over a stored row of the same key, as it does there.
    return (
      extensionSettingDefinition(key, this.registry) ?? this.settingDefinitions.get(key) ?? null
    );
  }

  async getSettingDefinitions(category?: string): Promise<SettingDefinition[]> {
    const all = mergeSettingDefinitions(
      Array.from(this.settingDefinitions.values()),
      this.registry,
    );
    return category ? all.filter((d) => d.category === category) : all;
  }

  async createSettingDefinition(
    definition: Omit<SettingDefinition, "createdAt" | "updatedAt">,
  ): Promise<void> {
    const now = Date.now();

    this.settingDefinitions.set(definition.key, {
      ...definition,
      createdAt: now,
      updatedAt: now,
    });
  }

  async deleteSettingDefinition(key: string): Promise<void> {
    this.settingDefinitions.delete(key);

    // Delete all user values for this setting
    for (const userValues of this.settingValues.values()) {
      userValues.delete(key);
    }
  }

  async deleteUserSettingValue(userId: string, key: string): Promise<void> {
    const userValues = this.settingValues.get(userId);
    if (userValues) {
      userValues.delete(key);
    }
  }

  private convertToType<T>(value: string, type: string): T {
    switch (type) {
      case "number":
        return Number(value) as T;
      case "boolean":
        return (value === "true" || value === "1") as T;
      case "json":
        return JSON.parse(value) as T;
      case "string":
      case "encrypted":
      default:
        return value as T;
    }
  }

  // === Test Helper Methods ===

  clear(): void {
    this.workflows.clear();
    this.executions.clear();
    this.executionAttempts.clear();
    this.settingDefinitions.clear();
    this.settingValues.clear();
    this.logger.debug("Memory cleared");
  }

  addSettingDefinition(definition: SettingDefinition): void {
    this.settingDefinitions.set(definition.key, definition);
  }

  getWorkflowCount(): number {
    return this.workflows.size;
  }

  getExecutionCount(): number {
    return this.executions.size;
  }
}
