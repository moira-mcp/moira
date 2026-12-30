import type { ExecutionBindings } from "../core/workflow-runtime.js";
/**
 * Lock Handler - PIN-based execution gate
 * Creates an execution lock, sends PIN via Telegram, and pauses workflow
 * until the lock is unlocked
 */

import {
  GraphNode,
  LockNode,
  ExecutionContext,
  WorkflowExecution,
  isLockNode,
} from "../types/index.js";
import { NodeExecutionResult, NodeResultBuilder } from "../types/node-execution.js";
import { INodeHandler } from "../interfaces/core-interfaces.js";
import { IDataRepository } from "../interfaces/data-repository.js";
import { IGraphExecutionEngine } from "../interfaces/graph-execution-engine.js";
import { AgentMessageQueue } from "../services/agent-message-queue.js";
import { createTrustedExecutionLock } from "../services/trusted-lock-delivery.js";
import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import { createLogger, type WorkflowLogger } from "@mcp-moira/shared/logging/logger";
import { InternalError } from "@mcp-moira/shared/errors";
import { getLockService } from "@mcp-moira/shared/services";

interface ExistingLock {
  lockId: string;
  status: "active" | "unlocked" | "changed";
  reason: string;
}

/**
 * Handler for lock nodes
 * Creates a lock, sends PIN via Telegram, and pauses until unlocked
 */
export class LockHandler implements INodeHandler {
  private static readonly templateProcessor = new GraphTemplateProcessor();
  static readonly changedRequest =
    "The approval request has changed. Do not reuse the previous decision or PIN. Restore the original question and its values, or ask the workflow owner for a distinct approval step.";
  private logger: WorkflowLogger;

  constructor(private readonly bindings?: ExecutionBindings) {
    this.logger = createLogger({ component: "LockHandler" });
  }

  getNodeType(): string {
    return "lock";
  }

  async execute(
    node: GraphNode,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    repository: IDataRepository,
    _engine: IGraphExecutionEngine,
    input?: unknown,
    _variableRegistry?: unknown,
    liveRun?: () => WorkflowExecution,
  ): Promise<NodeExecutionResult> {
    if (!isLockNode(node)) {
      throw new InternalError("LockHandler can only execute lock nodes", {
        nodeType: node.type,
      });
    }

    // Check if we already have a lock for this execution+node (resuming after pause)
    const existingLock = await LockHandler.getExistingLock(context, node, this.bindings);

    if (existingLock) {
      const result = await this.handleExistingLock(node, existingLock, messageQueue, input);
      // The approval belongs to this visit. A later loop through this gate needs a new request.
      if (result.action === "continue") delete context.variables._lockId;
      return result;
    }

    // First visit: create lock and send PIN via Telegram
    return this.createLockAndNotify(node, context, messageQueue, repository, liveRun);
  }

  canExecute(node: GraphNode, _context: ExecutionContext): boolean {
    return isLockNode(node);
  }

  /** A manual lock can share the current node ID without belonging to its gate. */
  static ownsLock(
    context: ExecutionContext,
    nodeId: string,
    lock: { id: string; executionId: string; lockedBy: string; nodeId: string },
  ): boolean {
    return (
      lock.id === context.variables._lockId &&
      lock.executionId === context.executionId &&
      lock.lockedBy === context.userId &&
      lock.nodeId === nodeId
    );
  }

  static async activeRequest(context: ExecutionContext, bindings?: ExecutionBindings) {
    const gateId = context.variables._lockId;
    return (bindings?.services.lock ?? getLockService()).getActiveLock(
      context.executionId,
      typeof gateId === "string" ? gateId : undefined,
    );
  }

  static async hasConflictingLock(
    context: ExecutionContext,
    nodeId: string,
    bindings?: ExecutionBindings,
  ): Promise<boolean> {
    const active = await LockHandler.activeRequest(context, bindings);
    return active !== null && !LockHandler.ownsLock(context, nodeId, active);
  }

  private static renderQuestion(
    node: LockNode,
    context: ExecutionContext,
    bindings?: ExecutionBindings,
  ): string {
    // Only the request reference is internal. A recovery may supply inputs under
    // any other name, including the gate's own node ID.
    const variables = { ...context.variables };
    if (Object.hasOwn(variables, "_lockId"))
      Object.defineProperty(variables, "_lockId", { enumerable: false });
    return (bindings?.templates ?? LockHandler.templateProcessor).processDirective(node.reason, {
      ...context,
      variables,
    });
  }

  /** Only this gate can reuse the approval already issued for its run. */
  static async getExistingLock(
    context: ExecutionContext,
    node: LockNode,
    bindings?: ExecutionBindings,
  ): Promise<ExistingLock | null> {
    const lockId = context.variables._lockId;
    if (typeof lockId !== "string" || !lockId) return null;

    const lock = await (bindings?.services.lock ?? getLockService()).getLock(lockId);
    if (
      !lock ||
      !LockHandler.ownsLock(context, node.id, lock) ||
      (lock.status !== "active" && lock.status !== "unlocked")
    ) {
      return null;
    }
    const reason = LockHandler.renderQuestion(node, context, bindings);
    return {
      lockId: lock.id,
      reason: lock.reason,
      status: reason === lock.reason ? lock.status : "changed",
    };
  }

  static presentExistingLock(
    nodeId: string,
    lock: ExistingLock,
    messageQueue: AgentMessageQueue,
  ): void {
    if (lock.status === "changed") {
      messageQueue.addNotification(nodeId, LockHandler.changedRequest, "lock_changed");
      return;
    }
    if (lock.status === "unlocked") {
      messageQueue.addNotification(
        nodeId,
        `Execution unlocked. Approved request: ${lock.reason}\nCall step with this response's Process ID and Step attempt ID and input {} to continue.`,
        "lock_unlocked",
      );
      return;
    }
    messageQueue.addNotification(
      nodeId,
      `Execution locked. Pending request: ${lock.reason}\nCall step with this response's Process ID and Step attempt ID, using input { pin: "YOUR_PIN" }. The user can also approve with the button on this request if available.`,
      "lock_active",
    );
  }

  /**
   * Handle an existing lock — check its status and route accordingly
   */
  private async handleExistingLock(
    lockNode: LockNode,
    existingLock: ExistingLock,
    messageQueue: AgentMessageQueue,
    input?: unknown,
  ): Promise<NodeExecutionResult> {
    if (existingLock.status === "changed") {
      LockHandler.presentExistingLock(lockNode.id, existingLock, messageQueue);
      return NodeResultBuilder.pause(lockNode.id);
    }
    if (existingLock.status === "active") {
      if (!input || typeof input !== "object" || !("pin" in input)) {
        LockHandler.presentExistingLock(lockNode.id, existingLock, messageQueue);
        return NodeResultBuilder.pause(lockNode.id);
      }
      const result = await (this.bindings?.services.lock ?? getLockService()).validatePin(
        existingLock.lockId,
        String(input.pin),
      );
      if (!result.valid && result.lockStatus !== "unlocked") {
        messageQueue.addNotification(
          lockNode.id,
          `Invalid PIN. Call step with this response's Process ID and Step attempt ID, using input { pin: "YOUR_PIN" }.`,
          "pin_invalid",
        );
        return NodeResultBuilder.pause(lockNode.id);
      }
    }

    return NodeResultBuilder.continue(lockNode.id, "unlocked", {
      lockResolution: "unlocked",
      lockId: existingLock.lockId,
      lockStatus: "unlocked",
      reason: existingLock.reason,
      message: "Execution unlocked.",
    });
  }

  /**
   * Create a new lock, send PIN via Telegram, and pause workflow
   */
  private async createLockAndNotify(
    lockNode: LockNode,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    repository: IDataRepository,
    liveRun?: () => WorkflowExecution,
  ): Promise<NodeExecutionResult> {
    const userId = context.userId || "system";

    const reason = LockHandler.renderQuestion(lockNode, context, this.bindings);

    const lockResult = await createTrustedExecutionLock(
      repository,
      {
        executionId: context.executionId,
        workflowId: context.workflowId,
        nodeId: lockNode.id,
        reason,
        userId,
        liveRun,
        rootExecutionId: context._rootExecutionId,
      },
      this.bindings?.locks,
    );

    this.logger.info("Lock created for workflow execution", {
      lockId: lockResult.lockId,
      executionId: context.executionId,
      nodeId: lockNode.id,
    });

    // Publish the context reference only after trusted delivery and activation succeed.
    context.variables["_lockId"] = lockResult.lockId;

    // Add notification to message queue for agent
    messageQueue.addNotification(
      lockNode.id,
      `Execution locked: ${reason}. PIN sent via Telegram. Call step with this response's Process ID and Step attempt ID, using input { pin: "YOUR_PIN" }. The user can also approve with the button on this request if available.`,
      "lock_created",
    );

    // The request already holds the pending status. Publishing a node result
    // before approval would change the inputs to the very question just sent.
    return NodeResultBuilder.pause(lockNode.id);
  }
}
