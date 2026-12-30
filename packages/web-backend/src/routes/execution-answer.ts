import type { Request, Response } from "express";
import { projectExecutionRun, type WorkflowRuntime } from "@mcp-moira/workflow-engine";
import {
  AuditAction,
  ConflictError,
  countRefusals,
  getAuthorizationService,
  latestRefusal,
  logAuditEventDirect,
  RESOURCE_TYPES,
} from "@mcp-moira/shared";
import type { AuthenticatedRequest } from "../types/express-types.js";
import { asyncHandler, createApiError } from "../middleware/error-middleware.js";

/**
 * Whether this user may reach the execution at all: its owner acts, an operator of the installation
 * inspects. Used only by the routes that already served both, so that the decision is one policy
 * question instead of an `isAdmin` branch beside every check.
 */
export async function mayReachExecution(
  userId: string,
  execution: { executionId: string; userId: string },
  authorization = getAuthorizationService(),
): Promise<boolean> {
  return authorization.canAny(userId, ["view", "use", "administer"], {
    type: RESOURCE_TYPES.execution,
    id: execution.executionId,
    ownerId: execution.userId,
  });
}

/**
 * POST /api/executions/:id/answer
 * Answer the step a running execution is waiting for, from the run page: the body carries the
 * step's input and the execution revision the answer was written against. The execution's owner
 * or an administrator may answer; the execution must be running, unlocked, waiting on its current
 * node and at the expected revision. The answer runs as an ordinary engine step, so the input is
 * validated against the step's schema and the route continues; the accepted answer is recorded as
 * an adjustment visit with the acting user. An agent still holding the previous step attempt is
 * told it is stale and reads `execution current_step`.
 */
export function executionAnswer(getRuntime: () => WorkflowRuntime) {
  return asyncHandler(async (req: Request, res: Response) => {
    const { repository, executor, bindings } = getRuntime();
    const { id: executionId } = req.params;
    const authenticatedRequest = req as AuthenticatedRequest;
    const userId = authenticatedRequest.userId;
    const isAdmin = authenticatedRequest.userInfo?.isAdmin ?? false;
    const { input, expectedRevision } = req.body ?? {};
    if (!Number.isInteger(expectedRevision))
      throw createApiError.validationFailed("integer expectedRevision is required", {
        executionId,
      });
    if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input))
      throw createApiError.validationFailed("input must be an object", { executionId });

    const execution = await repository.getExecution(executionId);
    if (!execution) throw createApiError.notFound(`Execution '${executionId}' not found`);
    if (!(await mayReachExecution(userId, execution, bindings.services.authorization)))
      throw createApiError.forbidden("Access denied - not your execution", { executionId });
    if (execution.status !== "running")
      throw createApiError.badRequest(
        `Cannot answer - execution is ${execution.status}. Only running executions accept an answer.`,
        { executionId, status: execution.status },
      );
    if (!execution.currentNodeId || execution.waitingForInputNodeId !== execution.currentNodeId)
      throw createApiError.badRequest("The execution is not waiting for input", {
        executionId,
      });
    if (execution.revision !== expectedRevision)
      throw new ConflictError("The execution has advanced; reload and answer again", {
        executionId,
        expectedRevision,
        currentRevision: execution.revision,
      });
    const activeLock = await bindings.services.lock.getActiveLock(executionId);
    if (activeLock)
      throw createApiError.badRequest(
        `Execution is locked (reason: "${activeLock.reason}"); unlock it before answering`,
        { executionId, lockId: activeLock.id },
      );
    const agentAttempt = await repository.getCurrentExecutionAttempt(executionId, execution.userId);
    if (agentAttempt && agentAttempt.state !== "presented")
      throw new ConflictError(
        "An agent step is in progress on this execution; wait for it to finish before answering",
        { executionId, attemptId: agentAttempt.attemptId, state: agentAttempt.state },
      );

    const nodeId = execution.currentNodeId;
    // A degradation entry says the step ran without something it names; it is not a refusal, so it
    // must not make an accepted answer look rejected.
    const errorsBefore = countRefusals(execution.errors);
    // The next step is presented as an agent step would present it, so the agent's outstanding
    // attempt is stale and `execution current_step` hands out the attempt for the new node.
    await executor.executeStep(executionId, input, undefined, {
      userId: execution.userId,
      answeredBy: { role: "user", userId },
      createPresentation: true,
    });
    const after = (await repository.getExecution(executionId))!;
    const rejected =
      after.currentNodeId === nodeId &&
      after.waitingForInputNodeId === nodeId &&
      countRefusals(after.errors) > errorsBefore;
    await logAuditEventDirect(repository, {
      userId,
      action: rejected ? AuditAction.EXECUTION_STEP_FAIL : AuditAction.EXECUTION_STEP,
      resource: "execution",
      resourceId: executionId,
      source: "api",
      metadata: {
        action: "answer-wait",
        nodeId,
        revision: after.revision,
        ...(isAdmin && execution.userId !== userId ? { onBehalfOf: execution.userId } : {}),
      },
    });
    if (rejected) {
      const last = latestRefusal(after.errors)!;
      throw createApiError.validationFailed(last.message, { executionId, nodeId });
    }
    const graph = await repository.getWorkflowGraph(after.workflowId, after.userId);
    res.json({
      success: true,
      data: {
        executionId,
        revision: after.revision,
        status: after.status,
        currentNodeId: after.currentNodeId,
        waitingForInputNodeId: after.waitingForInputNodeId,
        progress: graph
          ? projectExecutionRun(graph, after, { resolveRunUrl: bindings.runUrl })
          : null,
      },
      timestamp: new Date().toISOString(),
    });
  });
}
