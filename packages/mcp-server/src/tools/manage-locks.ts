/**
 * MCP Tool: Manage Locks
 * View and manage execution locks with action-based routing.
 * Actions: status, list, unlock, lock (create)
 */

import { installedTools, type ToolContext } from "../core/tool-context.js";
import { z } from "zod";
import { manageLocksSchema } from "./tool-schemas.js";
export { manageLocksSchema };
import { ToolResult } from "./interfaces/tool-interface.js";
import { getUserContext } from "../core/request-context.js";
import {
  logAuditEventDirect,
  AuditAction,
  createLogger,
  normalizeError,
  isOperationalError,
  RESOURCE_TYPES,
} from "@mcp-moira/shared";
import { createTrustedExecutionLock, LockHandler } from "@mcp-moira/workflow-engine";

const logger = createLogger({ component: "ManageLocks" });

type ManageLocksParams = z.infer<typeof manageLocksSchema>;

interface LockInfo {
  lockId: string;
  executionId: string;
  nodeId: string;
  reason: string;
  status: "active" | "unlocked";
  createdAt: string;
  unlockedAt: string | null;
}

type LockData =
  | { locked: boolean; lock?: LockInfo }
  | { locks: LockInfo[]; total: number }
  | { unlocked: boolean; lockId: string }
  | { lockId: string; locked: true };

export async function manageLocks(
  params: ManageLocksParams,
  tools: ToolContext = installedTools(),
): Promise<ToolResult<LockData>> {
  try {
    const { userId } = getUserContext();
    const lockService = tools.workflow.bindings.services.lock;
    const repository = tools.workflow.repository;
    const { action, executionId } = params;

    if (!executionId) {
      return {
        success: false,
        error: "executionId is required",
      };
    }

    // Verify execution exists and belongs to user
    const execution = await repository.getExecution(executionId);
    if (!execution) {
      return {
        success: false,
        error: `Execution '${executionId}' not found`,
      };
    }
    const mayUse = await tools.workflow.bindings.services.authorization.can(userId, "use", {
      type: RESOURCE_TYPES.execution,
      id: execution.executionId,
      ownerId: execution.userId,
    });
    if (!mayUse) {
      return {
        success: false,
        error: `Access denied: execution belongs to another user`,
      };
    }

    switch (action) {
      case "status": {
        const activeLock = await LockHandler.activeRequest(
          execution.globalContext,
          tools.workflow.bindings,
        );

        await logAuditEventDirect(tools.workflow.audit, {
          userId,
          action: AuditAction.MCP_SESSION_INFO,
          resource: "lock",
          resourceId: executionId,
          source: "mcp",
          metadata: { action: "lock_status", hasLock: !!activeLock },
        });

        if (!activeLock) {
          return {
            success: true,
            data: { locked: false },
          };
        }

        return {
          success: true,
          data: {
            locked: true,
            lock: {
              lockId: activeLock.id,
              executionId: activeLock.executionId,
              nodeId: activeLock.nodeId,
              reason: activeLock.reason,
              status: activeLock.status,
              createdAt: activeLock.createdAt.toISOString(),
              unlockedAt: activeLock.unlockedAt?.toISOString() ?? null,
            },
          },
        };
      }

      case "list": {
        const locks = await lockService.listLocks(executionId);

        await logAuditEventDirect(tools.workflow.audit, {
          userId,
          action: AuditAction.MCP_SESSION_INFO,
          resource: "lock",
          resourceId: executionId,
          source: "mcp",
          metadata: { action: "lock_list", count: locks.length },
        });

        return {
          success: true,
          data: {
            locks: locks.map((lock) => ({
              lockId: lock.id,
              executionId: lock.executionId,
              nodeId: lock.nodeId,
              reason: lock.reason,
              status: lock.status,
              createdAt: lock.createdAt.toISOString(),
              unlockedAt: lock.unlockedAt?.toISOString() ?? null,
            })),
            total: locks.length,
          },
        };
      }

      case "unlock": {
        if (!params.pin) {
          return {
            success: false,
            error: "PIN is required for unlock action",
          };
        }

        const activeLock = await LockHandler.activeRequest(
          execution.globalContext,
          tools.workflow.bindings,
        );
        if (!activeLock) {
          return {
            success: false,
            error: `No active lock found for execution '${executionId}'`,
          };
        }

        const result = await lockService.validatePin(activeLock.id, params.pin);
        if (!result.valid) {
          return {
            success: false,
            error: "Invalid PIN",
          };
        }

        return {
          success: true,
          data: {
            unlocked: true,
            lockId: activeLock.id,
          },
        };
      }

      case "lock": {
        if (!params.reason) {
          return {
            success: false,
            error: "reason is required for lock action",
          };
        }

        if (execution.status !== "running") {
          return {
            success: false,
            error: `Cannot lock execution with status '${execution.status}'. Only running executions can be locked.`,
          };
        }

        // Check if already locked
        const existingLock = await LockHandler.activeRequest(
          execution.globalContext,
          tools.workflow.bindings,
        );
        if (existingLock) {
          return {
            success: false,
            error: `Execution already has an active lock (lockId: ${existingLock.id})`,
          };
        }

        const nodeId = execution.currentNodeId ?? "agent-lock";

        const lockResult = await createTrustedExecutionLock(
          repository,
          {
            executionId,
            workflowId: execution.workflowId,
            nodeId,
            reason: params.reason,
            userId,
          },
          tools.workflow.bindings.locks,
        );

        return {
          success: true,
          data: {
            lockId: lockResult.lockId,
            locked: true,
          },
        };
      }

      default: {
        return {
          success: false,
          error: `Unknown action: ${action}`,
        };
      }
    }
  } catch (error) {
    const appError = normalizeError(error);
    const logLevel = isOperationalError(appError) ? "warn" : "error";
    logger[logLevel]("Lock management failed", appError, {
      code: appError.code,
      isOperational: appError.isOperational,
    });
    return {
      success: false,
      error: appError.message,
    };
  }
}
