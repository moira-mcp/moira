/**
 * Get Session Info MCP Tool
 * Consolidated tool for session-related information with action-based routing
 * Replaces: get_current_user, list_active_executions, get_execution_context, get_current_step
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getSessionInfoHandlerSchema, getSessionInfoSchema } from "./tool-schemas.js";
export { getSessionInfoSchema };
import { ToolResult } from "./interfaces/tool-interface.js";
import {
  executionManagementFields,
  type ExecutionManagementFields,
  type ExecutionManagementHeader,
} from "@mcp-moira/shared/execution-management";
import { getUserContext } from "../core/request-context.js";
import {
  getDatabase,
  ExecutionError,
  mapLegacyStatusArray,
  LegacyExecutionStatus,
  ExecutionStatusResponse,
  logAuditEventDirect,
  AuditAction,
  createLogger,
  normalizeError,
  isOperationalError,
  getLockService,
  isExecutionParentReference,
  ValidationError,
  activeExecutionsGauge,
  workflowExecutionsTotal,
  metadataRevision,
  getAuthorizationService,
  RESOURCE_TYPES,
  countRefusals,
  type ExecutionTaskIdentity,
} from "@mcp-moira/shared";
import {
  DatabaseRepository,
  LockHandler,
  adjustmentVisit,
  diagnoseContinuation,
  recoverContinuation,
  projectExecutionProgress,
  resolveExecutionTaskTitle,
  type WorkflowGraph,
  prepareExecutionVariableWrite,
  queryExecutionVariables,
  ExecutionStopService,
  readExecutionManagement,
  CommunicationChannelOwnerUnavailableError,
} from "@mcp-moira/workflow-engine";
import { MCPEngine } from "../core/mcp-engine.js";
import { ERRORS, formatDomainError, formatError } from "../messages/index.js";

const logger = createLogger({ component: "GetSessionInfo" });

/**
 * Whether this agent may act on the execution.
 *
 * The decision belongs to the central authorization policy, not to each action in this tool.
 */
async function mayUseExecution(
  userId: string,
  execution: { executionId: string; userId: string },
): Promise<boolean> {
  return getAuthorizationService().can(userId, "use", {
    type: RESOURCE_TYPES.execution,
    id: execution.executionId,
    ownerId: execution.userId,
  });
}

type GetSessionInfoParams = z.infer<typeof getSessionInfoHandlerSchema>;

interface UserInfo {
  email: string;
  name: string | null;
}

interface ExecutionItem extends ExecutionManagementFields {
  executionId: string;
  workflowId: string;
  workflowSlug: string;
  workflowOwnerHandle: string;
  status: ExecutionStatusResponse | "waiting" | "failed";
  currentNodeId: string | null;
  note?: string | null;
  taskTitle: string;
  taskIdentity: ExecutionTaskIdentity | null;
  stopReason: string | null;
  parentExecutionId?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** Number of errors in errors array (for list view badge) */
  errorCount?: number;
  blockingAttempt?: { operation: "start"; state: "outcome_unknown" };
}

interface ExecutionsResponse {
  executions: ExecutionItem[];
  total: number;
}

interface ExecutionContextData extends ExecutionManagementFields {
  executionId: string;
  workflowId: string;
  workflowSlug: string;
  workflowOwnerHandle: string;
  status: ExecutionStatusResponse | "waiting" | "failed";
  currentNodeId: string | null;
  waitingForInputNodeId: string | null;
  note?: string | null;
  taskTitle: string;
  taskIdentity: ExecutionTaskIdentity | null;
  stopReason: string | null;
  parentExecutionId?: string | null;
  /** The agent's open question to the person (`await-user`), or null. */
  awaitingUser: import("@mcp-moira/workflow-engine").ExecutionAwaitingUser | null;
  revision: number | null;
  metadataRevisions: {
    parent: string;
    context: string;
    reminders: string;
    taskIdentity: string;
  };
  context: {
    variables: Record<string, unknown>;
    nodeStates: Record<string, unknown>;
  };
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** @deprecated Use errors array instead */
  error?: string;
  /** Persistent error log (Issue #386) */
  errors?: ExecutionError[];
  activeLock?: {
    lockId: string;
    reason?: string;
    lockedAt: string;
  };
  blockingAttempt?: { operation: "start"; state: "outcome_unknown" };
}

type ExecutionContextMetadata = ExecutionManagementFields &
  Pick<
    ExecutionManagementHeader,
    "executionId" | "workflowId" | "currentNodeId" | "parentExecutionId" | "taskIdentity"
  > & {
    metadataRevisions: Pick<ExecutionContextData["metadataRevisions"], "parent" | "taskIdentity">;
  };

interface NoteUpdateResult {
  executionId: string;
  note: string;
  message: string;
}

interface AwaitUserResult {
  executionId: string;
  awaitingUser: import("@mcp-moira/workflow-engine").ExecutionAwaitingUser | null;
  message: string;
}

interface ParentUpdateResult {
  executionId: string;
  parentExecutionId: string | null;
  revision: number;
  parentRevision: string;
}

type SessionInfoData =
  | UserInfo
  | ExecutionsResponse
  | ExecutionContextData
  | ExecutionContextMetadata
  | NoteUpdateResult
  | AwaitUserResult
  | ParentUpdateResult
  | { executionId: string; guidanceVersion: string; changed: boolean }
  | import("@mcp-moira/shared").ExecutionTaskTitleMutationResult
  | { executionId: string; cancelled: true; revision: number }
  | import("@mcp-moira/shared/execution-management").ExecutionStopResult
  | {
      reminders: import("@mcp-moira/workflow-engine").ExecutionReminder[];
      revision: number;
      remindersRevision: string;
    }
  | import("@mcp-moira/workflow-engine").ReminderMutationResult
  | {
      variables: Array<Record<string, unknown>>;
      unknownNames: string[];
      revision: number;
      contextRevision: string;
    }
  | { name: string; value: unknown; revision: number; contextRevision: string }
  | import("@mcp-moira/workflow-engine").ContinuationDiagnosis
  | import("@mcp-moira/workflow-engine").ContinuationRecoveryResult
  | (import("@mcp-moira/workflow-engine").ExecutionProgress & {
      statistics?: import("@mcp-moira/workflow-engine").WorkflowVersionStatistics | null;
    })
  | import("@mcp-moira/workflow-engine").ExecutionProgressMetadata
  | import("@mcp-moira/workflow-engine").ProgressImageGrant
  | import("./deliver-materialize.js").MaterializeDeliveryData
  | string;

/**
 * Say why recovery was refused. A guidance update carries its own instructions.
 */
function describeRecoveryRefusal(
  refusal: import("@mcp-moira/workflow-engine").ContinuationRecoveryRefusal,
): string {
  switch (refusal.kind) {
    case "guidance_update_required":
      return refusal.message;
    case "approval_changed":
      return `RECOVERY_REFUSED: ${refusal.message} Nothing was changed.`;
    case "active_lock_conflict":
      return "RECOVERY_REFUSED: the previous lock is still active. Nothing was changed. Use the unlock action with the user's PIN or the current approval button if available. Retry recovery only after the previous lock is resolved.";
    case "execution_terminal":
      return `RECOVERY_REFUSED: this run is already over (status '${refusal.status}'), so there is nothing to repair. Nothing was changed. Recovery repairs a run that is trying to continue and cannot; a finished or cancelled run stays finished. Start a new run instead.`;
    case "run_not_broken":
      return "RECOVERY_REFUSED: this run can continue without repair. Nothing was changed.";
    case "workflow_unavailable":
      return `RECOVERY_REFUSED: workflow ${refusal.workflowId} is no longer available, so there is no node to resume from. Nothing was changed.`;
    case "unknown_node":
      return `RECOVERY_REFUSED: node '${refusal.nodeId}' is not in the current workflow. Nothing was changed. Nodes available now: ${refusal.availableNodeIds.join(", ")}.`;
    case "child_not_resumable":
      return `RECOVERY_REFUSED: child node '${refusal.nodeId}' cannot be presented safely. Nothing was changed. Verify the original operation's outcome before continuing.`;
    case "node_not_resumable":
      return `RECOVERY_REFUSED: node '${refusal.nodeId}' is a '${refusal.nodeType}' node, which a run never waits on, so resuming there would run the workflow forward instead of repairing it. Nothing was changed. Resume at one of: ${refusal.resumableNodeIds.join(", ")}.`;
    case "missing_variables":
      if (refusal.inSubgraph) {
        return `RECOVERY_REFUSED: the open child step in subgraph '${refusal.nodeId}' has unresolved references: ${refusal.references.join(", ")}. Nothing was changed. Parent variable values cannot replace the child's saved state. Check the saved child instructions and their data source before continuing.`;
      }
      return `RECOVERY_REFUSED: node '${refusal.nodeId}' still needs values for unresolved references or expressions. Nothing was changed. Supply these in variableValues: ${refusal.references.join(", ")}.`;
    case "invalid_variable_values":
      return `RECOVERY_REFUSED: ${refusal.message}. Nothing was changed. Read the declared schema with execution({ action: "variables", executionId: "<Process ID>" }) and supply a matching value.`;
    case "attempt_in_progress":
      return "RECOVERY_REFUSED: an agent step is in progress on this execution, or its outcome is unknown. Nothing was changed.";
    case "execution_changed":
      return "RECOVERY_REFUSED: the execution changed while this recovery was being prepared. Nothing was changed.";
  }
}

export async function getSessionInfo(
  params: GetSessionInfoParams,
): Promise<ToolResult<SessionInfoData>> {
  try {
    const { action, executionId } = params;
    const { userId } = getUserContext();

    switch (action) {
      case "user": {
        const db = getDatabase();
        const user = await db.query.user.findFirst({
          where: (user, { eq }) => eq(user.id, userId),
          columns: {
            id: true,
            email: true,
            name: true,
          },
        });

        if (!user) {
          return {
            success: false,
            error: ERRORS.user_not_found(userId),
          };
        }

        // Audit log for session info read
        const auditRepo = new DatabaseRepository();
        await logAuditEventDirect(auditRepo, {
          userId,
          action: AuditAction.MCP_SESSION_INFO,
          resource: "session",
          resourceId: userId,
          source: "mcp",
          metadata: { action: "user" },
        });

        return {
          success: true,
          data: {
            email: user.email,
            name: user.name,
          },
        };
      }

      case "executions": {
        const repository = MCPEngine.getInstance().repository;

        // Default to active status if not specified
        // Issue #386: 2-status model - "running" is the only active status now
        // Old clients may send "failed" or "waiting" - map to new status values
        const rawStatusFilter = params.status ?? ["running"];
        const { dbStatuses, hasLockedFilter } = mapLegacyStatusArray(
          rawStatusFilter as LegacyExecutionStatus[],
        );

        // If filtering by "locked", ensure "running" is included (locked = running + lock)
        const statusFilter =
          hasLockedFilter && !dbStatuses.includes("running")
            ? [...dbStatuses, "running" as const]
            : dbStatuses;

        const result = await repository.listExecutionsWithFilters({
          userId,
          status: statusFilter,
          includeStopped: statusFilter.includes("completed") ? undefined : false,
          workflowId: params.workflowId,
          search: params.search,
          sort: params.sort ?? "updatedAt", // Default: last updated first
          sortOrder: params.sortOrder ?? "desc",
          limit: params.limit ?? 20,
          offset: params.offset ?? 0,
        });

        // Get active lock execution IDs for lock status enrichment
        const lockService = getLockService();
        const lockedExecutionIds = await lockService.getActiveExecutionIds();
        const management = await readExecutionManagement(
          repository,
          result.executions,
          userId,
          lockedExecutionIds,
        );

        // Batch fetch workflow info for all unique workflow IDs
        const uniqueWorkflowIds = [...new Set(result.executions.map((e) => e.workflowId))];
        const workflowInfoMap = new Map<
          string,
          { slug: string; ownerHandle: string; workflow: WorkflowGraph }
        >();

        // Fetch workflow info in parallel
        await Promise.all(
          uniqueWorkflowIds.map(async (wfId) => {
            const workflowInfo = await repository.getWorkflow(wfId, userId);
            if (workflowInfo) {
              workflowInfoMap.set(wfId, {
                slug: workflowInfo.slug,
                ownerHandle: workflowInfo.ownerHandle,
                workflow: workflowInfo.workflow,
              });
            }
          }),
        );

        let executionsList: ExecutionItem[] = await Promise.all(
          result.executions.map(async (exec) => {
            const wfInfo = workflowInfoMap.get(exec.workflowId);
            const isLocked = exec.status === "running" && lockedExecutionIds.has(exec.executionId);
            const blockingAttempt = await repository.getBlockingStartExecutionAttempt(
              exec.executionId,
              userId,
            );
            return {
              executionId: exec.executionId,
              workflowId: exec.workflowId,
              workflowSlug: wfInfo?.slug ?? exec.workflowId, // Fallback to ID if workflow not found
              workflowOwnerHandle: wfInfo?.ownerHandle ?? "unknown",
              status: isLocked ? "locked" : exec.status,
              ...management.get(exec.executionId)!,
              currentNodeId: exec.currentNodeId,
              note: exec.note,
              taskTitle: wfInfo
                ? resolveExecutionTaskTitle(wfInfo.workflow, exec)
                : (exec.taskIdentity?.title ?? "Workflow unavailable"),
              taskIdentity: exec.taskIdentity ?? null,
              stopReason: exec.stopReason ?? null,
              parentExecutionId: exec.parentExecutionId,
              createdAt: new Date(exec.createdAt).toISOString(),
              updatedAt: new Date(exec.updatedAt).toISOString(),
              completedAt: exec.completedAt ? new Date(exec.completedAt).toISOString() : undefined,
              // Issue #386: Include error count for list view. A degradation entry is not a
              // refusal, so a run that continued without a playbook reports no errors here —
              // the same answer the web list gives for the same run.
              errorCount: countRefusals(exec.errors),
              ...(blockingAttempt
                ? {
                    blockingAttempt: {
                      operation: "start" as const,
                      state: "outcome_unknown" as const,
                    },
                  }
                : {}),
            };
          }),
        );

        // If filtering by "locked", keep only locked executions
        let totalCount = result.total;
        if (hasLockedFilter && dbStatuses.length === 0) {
          // Only "locked" was requested — filter to locked only
          executionsList = executionsList.filter((e) => e.status === "locked");
          totalCount = executionsList.length;
        } else if (hasLockedFilter) {
          // "locked" + other statuses — keep all (locked are already enriched)
        }

        // Audit log for executions list
        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.MCP_SESSION_INFO,
          resource: "execution",
          resourceId: "list",
          source: "mcp",
          metadata: {
            action: "executions",
            resultCount: executionsList.length,
          },
        });

        return {
          success: true,
          data: {
            executions: executionsList,
            total: totalCount,
          },
        };
      }

      case "execution_context": {
        if (!executionId) {
          return {
            success: false,
            error: ERRORS.execution_id_required("execution_context"),
          };
        }

        const repository = MCPEngine.getInstance().repository;
        const { metadataOnly, execution } =
          params.metadataOnly === true
            ? {
                metadataOnly: true as const,
                execution: (await repository.getExecutionManagementHeaders([executionId]))[0],
              }
            : {
                metadataOnly: false as const,
                execution: await repository.getExecution(executionId),
              };

        if (!execution) {
          return {
            success: false,
            error: ERRORS.execution_not_found(executionId),
          };
        }

        if (!(await mayUseExecution(userId, execution))) {
          return {
            success: false,
            error: ERRORS.execution_access_denied,
          };
        }

        const auditRead = () =>
          logAuditEventDirect(repository as DatabaseRepository, {
            userId,
            action: AuditAction.MCP_SESSION_INFO,
            resource: "execution",
            resourceId: executionId,
            source: "mcp",
            metadata: {
              action: "execution_context",
              ...(metadataOnly ? { metadataOnly } : { variablesFilter: params.variables }),
            },
          });
        const metadataRevisions = {
          parent: metadataRevision(execution.parentExecutionId ?? null),
          taskIdentity: metadataRevision(execution.taskIdentity ?? null),
        };
        if (metadataOnly) {
          const data: ExecutionContextMetadata = {
            executionId: execution.executionId,
            workflowId: execution.workflowId,
            currentNodeId: execution.currentNodeId,
            parentExecutionId: execution.parentExecutionId,
            taskIdentity: execution.taskIdentity,
            metadataRevisions,
            ...executionManagementFields(execution, userId),
          };
          await auditRead();
          return { success: true, data };
        }

        // Filter variables if specified
        let filteredVariables = execution.globalContext.variables;
        if (params.variables && params.variables.length > 0) {
          filteredVariables = {};
          for (const varName of params.variables) {
            if (varName in execution.globalContext.variables) {
              filteredVariables[varName] = execution.globalContext.variables[varName];
            }
          }
        }

        // Fetch workflow info for slug and owner handle
        const workflowInfo = await repository.getWorkflow(execution.workflowId, userId);

        // Check if execution is locked
        const activeLockCtx = await LockHandler.activeRequest(execution.globalContext);
        const isLockedCtx = execution.status === "running" && activeLockCtx !== null;
        const management = await readExecutionManagement(
          repository,
          [execution],
          userId,
          new Set(activeLockCtx ? [execution.executionId] : []),
        );
        const blockingAttempt = await repository.getBlockingStartExecutionAttempt(
          execution.executionId,
          userId,
        );

        const contextData: ExecutionContextData = {
          executionId: execution.executionId,
          workflowId: execution.workflowId,
          workflowSlug: workflowInfo?.slug ?? execution.workflowId,
          workflowOwnerHandle: workflowInfo?.ownerHandle ?? "unknown",
          status: isLockedCtx ? "locked" : execution.status,
          ...management.get(execution.executionId)!,
          currentNodeId: execution.currentNodeId,
          waitingForInputNodeId: execution.waitingForInputNodeId || null,
          note: execution.note,
          taskTitle: workflowInfo
            ? resolveExecutionTaskTitle(workflowInfo.workflow, execution)
            : (execution.taskIdentity?.title ?? "Workflow unavailable"),
          taskIdentity: execution.taskIdentity ?? null,
          stopReason: execution.stopReason ?? null,
          parentExecutionId: execution.parentExecutionId,
          awaitingUser: execution.awaitingUser ?? null,
          metadataRevisions: {
            parent: metadataRevisions.parent,
            context: metadataRevision(execution.globalContext),
            reminders: metadataRevision(execution.reminders ?? []),
            taskIdentity: metadataRevisions.taskIdentity,
          },
          context: {
            variables: filteredVariables,
            nodeStates: execution.globalContext.nodeStates,
          },
          createdAt: new Date(execution.createdAt).toISOString(),
          updatedAt: new Date(execution.updatedAt).toISOString(),
          completedAt: execution.completedAt
            ? new Date(execution.completedAt).toISOString()
            : undefined,
          error: execution.error,
          // Issue #386: Include errors array
          errors: execution.errors ?? [],
          ...(activeLockCtx
            ? {
                activeLock: {
                  lockId: activeLockCtx.id,
                  reason: activeLockCtx.reason ?? undefined,
                  lockedAt: new Date(activeLockCtx.createdAt).toISOString(),
                },
              }
            : {}),
          ...(blockingAttempt
            ? { blockingAttempt: { operation: "start", state: "outcome_unknown" } }
            : {}),
        };

        await auditRead();

        return {
          success: true,
          data: contextData,
        };
      }

      case "current_step": {
        if (!executionId) {
          return {
            success: false,
            error: ERRORS.execution_id_required("current_step"),
          };
        }

        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);

        if (!execution) {
          return {
            success: false,
            error: ERRORS.execution_not_found(executionId),
          };
        }

        if (!(await mayUseExecution(userId, execution))) {
          return {
            success: false,
            error: ERRORS.access_denied_to_execution,
          };
        }

        // Issue #386: 2-status model - "running" means active and can accept input
        if (execution.status !== "running") {
          return {
            success: false,
            error: ERRORS.execution_not_waiting(execution.status),
          };
        }

        const formattedText = await MCPEngine.getInstance().getCurrentStep(executionId);
        const current = (await repository.getExecution(executionId)) ?? execution;
        const attempt = await repository.getCurrentExecutionAttempt(executionId, userId);
        const diagnosis = await diagnoseContinuation(repository, current, attempt);
        const missingState =
          attempt?.state === "presented"
            ? diagnosis.causes.find((cause) => cause.kind === "missing_expression_variables")
            : undefined;
        const presentation =
          missingState && !formattedText.includes("STEP_BLOCKED:")
            ? `${formattedText}\n\nRECOVERY REQUIRED: This step cannot advance because its expression needs saved ` +
              `variables the answer cannot provide: ${missingState.variables.join(", ")}. ` +
              `Call execution({ action: "diagnose", executionId: "${executionId}" }), then ` +
              `execution({ action: "recover", executionId: "${executionId}", ` +
              `nodeId: "${missingState.nodeId}", variableValues: { ... } }) with those values.`
            : formattedText;

        // Audit log for current step read
        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.MCP_SESSION_INFO,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: { action: "current_step" },
        });

        return {
          success: true,
          data: presentation,
        };
      }

      case "acknowledge-guidance": {
        const { guidanceVersion } = params;
        if (!executionId || !guidanceVersion?.trim()) {
          return {
            success: false,
            code: "VALIDATION_ERROR",
            error: "executionId and guidanceVersion are required for acknowledge-guidance",
          };
        }
        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution || execution.userId !== userId) {
          return { success: false, code: "FORBIDDEN", error: ERRORS.execution_access_denied };
        }
        if (!(await repository.getWorkflowGraph(execution.workflowId, userId))) {
          return {
            success: false,
            code: "NOT_FOUND",
            error: ERRORS.workflow_not_found_or_denied(execution.workflowId),
          };
        }
        const changed = await repository.acknowledgeGuidance(executionId, userId, guidanceVersion);
        return { success: true, data: { executionId, guidanceVersion, changed } };
      }

      case "diagnose": {
        if (!executionId) {
          return { success: false, error: ERRORS.execution_id_required("diagnose") };
        }

        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution) {
          return { success: false, error: ERRORS.execution_not_found(executionId) };
        }
        if (execution.userId !== userId) {
          return { success: false, error: ERRORS.access_denied_to_execution };
        }

        const attempt = await repository.getCurrentExecutionAttempt(executionId, userId);
        const diagnosis = await diagnoseContinuation(repository, execution, attempt);

        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.MCP_SESSION_INFO,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: { action: "diagnose" },
        });

        return { success: true, data: diagnosis };
      }

      case "recover": {
        if (!executionId || !params.nodeId) {
          return {
            success: false,
            error: formatError(
              "executionId and nodeId are required for recover",
              undefined,
              "recovery_refused",
            ),
          };
        }

        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution) {
          return { success: false, error: ERRORS.execution_not_found(executionId) };
        }
        if (execution.userId !== userId) {
          return { success: false, error: ERRORS.access_denied_to_execution };
        }

        const engine = MCPEngine.getInstance();
        const recovery = await recoverContinuation(
          repository,
          execution,
          params.nodeId,
          (params.variableValues ?? {}) as Record<string, unknown>,
          async (id, presentationOnly) => {
            if (presentationOnly) {
              const presentation = await engine.executor.presentCurrentStep(id);
              if (presentation === null)
                throw new ValidationError("Recovered step could not be presented");
              return presentation;
            }
            return engine.executor.executeStep(id, undefined, undefined, {
              userId,
              createPresentation: true,
            });
          },
        );

        if (recovery.outcome === "refused") {
          // A refused privileged mutation is recorded too. It changed nothing, which is exactly why
          // the attempt is worth having in the trail: repeated refusals on one execution are what a
          // reader looking for misuse of this action would go looking for, and a trail that holds
          // only the successes cannot show them.
          await logAuditEventDirect(repository as DatabaseRepository, {
            userId,
            action: AuditAction.EXECUTION_RECOVER,
            resource: "execution",
            resourceId: executionId,
            source: "mcp",
            metadata: {
              outcome: "refused",
              reason: recovery.refusal.kind,
              nodeId: params.nodeId,
            },
          });
          const message = describeRecoveryRefusal(recovery.refusal);
          if (
            recovery.refusal.kind === "guidance_update_required" ||
            recovery.refusal.kind === "active_lock_conflict" ||
            recovery.refusal.kind === "approval_changed" ||
            recovery.refusal.kind === "child_not_resumable" ||
            (recovery.refusal.kind === "missing_variables" && recovery.refusal.inSubgraph)
          ) {
            return { success: false, code: "RECOVERY_REFUSED", error: message };
          }
          return { success: false, error: formatError(message, undefined, "recovery_refused") };
        }

        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.EXECUTION_RECOVER,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: {
            outcome: "recovered",
            nodeId: recovery.result.nodeId,
            appliedVariables: recovery.result.appliedVariables,
          },
        });

        return { success: true, data: recovery.result };
      }

      case "stop-execution": {
        const reason = params.reason?.trim();
        if (
          !executionId ||
          params.expectedRevision === undefined ||
          !reason ||
          reason.length > 500
        ) {
          return {
            success: false,
            error:
              "executionId, expectedRevision and reason (1–500 characters) are required for stop-execution",
          };
        }
        const repository = MCPEngine.getInstance().repository;
        const result = await new ExecutionStopService(repository).stop(
          executionId,
          userId,
          { expectedRevision: params.expectedRevision, reason },
          "mcp",
        );
        return {
          success: true,
          data: result,
        };
      }

      case "cancel-execution": {
        if (!executionId || params.expectedRevision === undefined) {
          return {
            success: false,
            error: "executionId and expectedRevision are required for cancel-execution",
          };
        }
        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution || !(await mayUseExecution(userId, execution))) {
          return { success: false, error: ERRORS.execution_not_found(executionId) };
        }
        const blockingAttempt = await repository.getBlockingStartExecutionAttempt(
          executionId,
          userId,
        );
        if (!blockingAttempt) {
          return { success: false, error: "Execution has no blocking start attempt" };
        }
        const timestamp = Date.now();
        const cancelled = await repository.cancelExecutionWithStartAttempt(
          executionId,
          userId,
          params.expectedRevision,
          {
            timestamp,
            nodeId: execution.currentNodeId ?? "start",
            errorType: "system",
            message: "Cancelled during recovery from an unknown start outcome",
          },
        );
        if (!cancelled) {
          return {
            success: false,
            error: "Execution state changed; reload execution_context before cancelling",
          };
        }
        activeExecutionsGauge.dec();
        workflowExecutionsTotal.inc({ status: "cancelled", workflow_id: execution.workflowId });
        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.EXECUTION_CANCEL,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: { reason: "start_outcome_unknown" },
        });
        return {
          success: true,
          data: { executionId, cancelled: true, revision: params.expectedRevision },
        };
      }

      case "update-task-title": {
        if (
          !executionId ||
          params.taskTitle === undefined ||
          params.expectedRevision === undefined ||
          !params.expectedTaskIdentityRevision
        ) {
          return {
            success: false,
            error:
              "executionId, taskTitle, expectedRevision and expectedTaskIdentityRevision are required for update-task-title",
          };
        }
        const repository = MCPEngine.getInstance().repository;
        const result = await repository.updateExecutionTaskTitle(
          executionId,
          userId,
          params.expectedRevision,
          params.expectedTaskIdentityRevision,
          params.taskTitle,
        );
        return { success: true, data: result };
      }

      case "update-note": {
        if (!executionId) {
          return {
            success: false,
            error: ERRORS.execution_id_required("update-note"),
          };
        }

        if (params.note === undefined) {
          return {
            success: false,
            error: "Note is required for update-note action",
          };
        }

        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);

        if (!execution) {
          return {
            success: false,
            error: ERRORS.execution_not_found(executionId),
          };
        }

        if (!(await mayUseExecution(userId, execution))) {
          return {
            success: false,
            error: ERRORS.execution_access_denied,
          };
        }

        // Update the note
        await repository.updateExecutionNote(executionId, params.note);

        // Audit log for note update
        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.EXECUTION_UPDATE_CONTEXT,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: { action: "update-note" },
        });

        return {
          success: true,
          data: {
            executionId,
            note: params.note,
            message: "Note updated successfully",
          },
        };
      }

      case "set-parent": {
        if (
          !executionId ||
          !params.parentExecutionId ||
          params.expectedRevision === undefined ||
          !params.expectedParentRevision
        ) {
          return {
            success: false,
            error:
              "executionId, parentExecutionId, expectedRevision, and expectedParentRevision are required for set-parent",
          };
        }
        if (!isExecutionParentReference(params.parentExecutionId)) {
          return { success: false, error: 'parentExecutionId must be a UUID or "none"' };
        }
        const repository = MCPEngine.getInstance().repository;
        const updated = await repository.setExecutionParent(
          executionId,
          params.parentExecutionId === "none" ? null : params.parentExecutionId,
          userId,
          params.expectedRevision,
          params.expectedParentRevision,
        );
        return {
          success: true,
          data: {
            executionId,
            parentExecutionId: updated.parentExecutionId ?? null,
            revision: updated.revision,
            parentRevision: metadataRevision(updated.parentExecutionId ?? null),
          },
        };
      }

      case "reminders": {
        if (!executionId)
          return { success: false, error: ERRORS.execution_id_required("reminders") };
        const execution = await MCPEngine.getInstance().repository.getExecution(executionId);
        if (!execution) return { success: false, error: ERRORS.execution_not_found(executionId) };
        if (!(await mayUseExecution(userId, execution)))
          return { success: false, error: ERRORS.execution_access_denied };
        const search = params.search?.toLowerCase();
        const reminders = (execution.reminders ?? []).filter(
          (item) =>
            (!params.reminderStatus || item.status === params.reminderStatus) &&
            (!search || item.text.toLowerCase().includes(search)),
        );
        return {
          success: true,
          data: {
            reminders,
            revision: execution.revision,
            remindersRevision: metadataRevision(execution.reminders ?? []),
          },
        };
      }

      case "add-reminder":
      case "update-reminder":
      case "remove-reminder": {
        if (
          !executionId ||
          params.expectedRevision === undefined ||
          !params.expectedRemindersRevision
        )
          return {
            success: false,
            error: "executionId, expectedRevision, and expectedRemindersRevision are required",
          };
        const mutation =
          action === "add-reminder"
            ? {
                action: "add" as const,
                text: params.reminderText ?? "",
                idempotencyKey: params.idempotencyKey,
              }
            : action === "update-reminder"
              ? {
                  action: "update" as const,
                  reminderId: params.reminderId ?? "",
                  text: params.reminderText ?? "",
                }
              : { action: "cancel" as const, reminderId: params.reminderId ?? "" };
        const result = await MCPEngine.getInstance().repository.mutateExecutionReminder(
          executionId,
          userId,
          params.expectedRevision,
          params.expectedRemindersRevision,
          mutation,
        );
        return { success: true, data: result };
      }

      case "variables": {
        if (!executionId)
          return { success: false, error: ERRORS.execution_id_required("variables") };
        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution || !(await mayUseExecution(userId, execution)))
          return { success: false, error: ERRORS.execution_access_denied };
        const graph = await repository.getWorkflowGraph(execution.workflowId, userId);
        if (!graph) return { success: false, error: "Workflow not found" };
        const result = queryExecutionVariables(execution, graph, params);
        return {
          success: true,
          data: result,
        };
      }

      case "progress": {
        if (!executionId)
          return { success: false, error: ERRORS.execution_id_required("progress") };
        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution || !(await mayUseExecution(userId, execution)))
          return { success: false, error: ERRORS.execution_access_denied };
        const graph = await repository.getWorkflowGraph(execution.workflowId, userId);
        if (!graph) return { success: false, error: "Workflow not found" };
        const progress = projectExecutionProgress(graph, execution, { at: params.at });
        if (progress.source === "metadata") return { success: true, data: progress };
        const { ProgressStatisticsService } = await import("@mcp-moira/workflow-engine");
        const statistics = progress.executionWorkflowVersion
          ? await new ProgressStatisticsService(repository).forVersion(
              execution.workflowId,
              graph,
              progress.executionWorkflowVersion,
              { userId: execution.userId, excludeExecutionId: execution.executionId },
            )
          : null;
        return { success: true, data: { ...progress, statistics } };
      }

      case "materialize": {
        if (!executionId)
          return { success: false, error: ERRORS.execution_id_required("materialize") };
        const { deliverMaterializeToContext } = await import("./deliver-materialize.js");
        return deliverMaterializeToContext(executionId, userId);
      }

      case "progress-image-token": {
        if (!executionId)
          return { success: false, error: ERRORS.execution_id_required("progress-image-token") };
        const repository = MCPEngine.getInstance().repository;
        const imageExecution = await repository.getExecution(executionId);
        if (!imageExecution || !(await mayUseExecution(userId, imageExecution))) {
          return { success: false, error: ERRORS.execution_access_denied };
        }
        const { ProgressImageService } = await import("@mcp-moira/workflow-engine");
        try {
          const data = await new ProgressImageService(repository).mint(
            executionId,
            userId,
            {
              theme: params.theme,
              viewportWidth: params.viewportWidth,
              view: params.view,
              hide: params.hide,
              collapse: params.collapse,
            },
            params.device_id,
          );
          return { success: true, data };
        } catch (error) {
          if (error instanceof ValidationError) return { success: false, error: error.message };
          if (error instanceof CommunicationChannelOwnerUnavailableError)
            return { success: false, code: error.code, error: error.message };
          return { success: false, error: "Progress image could not be created" };
        }
      }

      case "set-variable": {
        if (
          !executionId ||
          !params.variableName ||
          params.expectedRevision === undefined ||
          !params.expectedContextRevision
        )
          return {
            success: false,
            error:
              "executionId, variableName, expectedRevision, and expectedContextRevision are required",
          };
        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution || !(await mayUseExecution(userId, execution)))
          return { success: false, error: ERRORS.execution_access_denied };
        const graph = await repository.getWorkflowGraph(execution.workflowId, userId);
        if (!graph) return { success: false, error: "Workflow not found" };
        const updated = prepareExecutionVariableWrite(
          execution,
          graph,
          params.variableName,
          params.variableValue,
          params.expectedRevision,
          params.expectedContextRevision,
        );
        await repository.updateExecutionContext(
          executionId,
          {
            variables: {
              [params.variableName]: updated.globalContext.variables[params.variableName],
            },
          },
          params.expectedRevision,
          params.expectedContextRevision,
          adjustmentVisit(
            execution,
            { [params.variableName]: updated.globalContext.variables[params.variableName] },
            { role: "agent", userId },
          ),
        );
        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.EXECUTION_UPDATE_CONTEXT,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: {
            action: "set-variable",
            variableName: params.variableName,
            revision: updated.revision,
          },
        });
        return {
          success: true,
          data: {
            name: params.variableName,
            value: params.variableValue,
            revision: updated.revision,
            contextRevision: metadataRevision(updated.globalContext),
          },
        };
      }

      case "await-user": {
        if (!executionId) {
          return { success: false, error: ERRORS.execution_id_required("await-user") };
        }
        const resolving = params.resolve === true;
        if (resolving && (params.question !== undefined || params.options !== undefined)) {
          return {
            success: false,
            error: "await-user with resolve: true clears the question; omit question and options",
          };
        }
        if (!resolving && params.question === undefined) {
          return {
            success: false,
            error: "question is required for await-user (or pass resolve: true to clear it)",
          };
        }
        const repository = MCPEngine.getInstance().repository;
        const execution = await repository.getExecution(executionId);
        if (!execution || !(await mayUseExecution(userId, execution))) {
          return { success: false, error: ERRORS.execution_not_found(executionId) };
        }
        if (execution.status === "completed" || execution.status === "failed") {
          return {
            success: false,
            error: "The execution is already finished; there is no one to wait for",
          };
        }
        const updated = await repository.setExecutionAwaitingUser(
          executionId,
          execution.userId,
          resolving
            ? null
            : {
                id: randomUUID(),
                question: params.question!,
                ...(params.options ? { options: params.options } : {}),
                since: Date.now(),
              },
        );
        await logAuditEventDirect(repository as DatabaseRepository, {
          userId,
          action: AuditAction.EXECUTION_UPDATE_CONTEXT,
          resource: "execution",
          resourceId: executionId,
          source: "mcp",
          metadata: { action: "await-user", resolved: resolving },
        });
        return {
          success: true,
          data: {
            executionId,
            awaitingUser: updated.awaitingUser ?? null,
            message: resolving
              ? "The question is cleared; the run no longer waits for the person"
              : "The run now shows that it waits for the person. Ask the question in the chat too: the person answers you there, and your next step clears it",
          },
        };
      }

      default:
        return {
          success: false,
          error: ERRORS.unknown_action(action),
        };
    }
  } catch (error) {
    // Normalize to AppError for consistent handling
    const appError = normalizeError(error);

    // LOG ONCE at boundary - use appropriate level based on error type
    // Operational errors (user errors) = WARN, Programmer errors = ERROR
    const logLevel = isOperationalError(appError) ? "warn" : "error";
    logger[logLevel]("Failed to get session info", appError, {
      action: params.action,
      code: appError.code,
      isOperational: appError.isOperational,
    });

    if (
      appError.context?.guidanceUpdateRequired === true ||
      params.action === "acknowledge-guidance"
    ) {
      return {
        success: false,
        code: appError.code,
        error: isOperationalError(appError)
          ? appError.message
          : "Unable to confirm the guidance update",
      };
    }

    // Use domain error formatting which handles slug/handle errors with proper codes
    return {
      success: false,
      error: formatDomainError(error),
    };
  }
}
