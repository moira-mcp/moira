import type { ExecutionBindings } from "../core/workflow-runtime.js";
import { createLogger, type WorkflowLogger } from "@mcp-moira/shared/logging/logger";
import { InternalError } from "@mcp-moira/shared/errors";
import { metadataRevision } from "@mcp-moira/shared/metadata-revision";
import type { INodeHandler } from "../interfaces/core-interfaces.js";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type { IGraphExecutionEngine } from "../interfaces/graph-execution-engine.js";
import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import type {
  ExecutionContext,
  GraphNode,
  UserNotificationNode,
  WorkflowExecution,
} from "../types/index.js";
import { isUserNotificationNode } from "../types/index.js";
import { NodeResultBuilder, type NodeExecutionResult } from "../types/node-execution.js";
import type { AgentMessageQueue } from "../services/agent-message-queue.js";
import {
  getActiveUserCommunicationService,
  getActiveCloudDelivery,
  type CloudDelivery,
  type CloudDeliveryInput,
} from "../services/user-communication-provider.js";
import { deliverNotificationAttachment } from "../services/notification-attachment.js";
import type {
  UserCommunicationService,
  UserCommunicationStatus,
} from "../services/user-communication.js";
import { withInFlightPause } from "../utils/execution-visits.js";
import { textEscaper } from "../utils/notification-text.js";
import {
  frameNotification,
  resolveNotificationFrame,
  prepareNotificationFrame,
  notificationDeliveryRequestId,
} from "../services/notification-frame.js";

/** A graph-only observation may have a body but no delivery outcome. */
export function userNotificationResult(
  node: UserNotificationNode,
  status?: UserCommunicationStatus,
  details: Record<string, unknown> = {},
) {
  if (!status) return NodeResultBuilder.continue(node.id, "default", {});
  if (status === "all_failed")
    return NodeResultBuilder.continue(node.id, node.connections.error ? "error" : "default", {
      userNotificationStatus: status,
      reason: "delivery_failed",
      ...details,
    });
  return NodeResultBuilder.continue(node.id, "default", {
    userNotificationStatus: status,
    ...details,
  });
}

export class UserNotificationHandler implements INodeHandler {
  private readonly templateProcessor: GraphTemplateProcessor;
  private readonly valueTemplateProcessors = new Map<string, GraphTemplateProcessor>();
  private readonly logger: WorkflowLogger = createLogger({ component: "UserNotificationHandler" });

  constructor(
    private readonly communication: UserCommunicationService = getActiveUserCommunicationService(),
    private readonly attachmentDelivery?: Pick<CloudDelivery, "deliver"> | null,
    private readonly bindings?: Pick<ExecutionBindings, "template" | "templates" | "runUrl">,
  ) {
    this.templateProcessor = bindings?.templates ?? new GraphTemplateProcessor();
  }

  getNodeType(): string {
    return "user-notification";
  }

  canExecute(node: GraphNode): boolean {
    return isUserNotificationNode(node);
  }

  async execute(
    node: GraphNode,
    context: ExecutionContext,
    messageQueue: AgentMessageQueue,
    repository: IDataRepository,
    _engine: IGraphExecutionEngine,
    _input?: unknown,
    _variableRegistry?: unknown,
    liveRun?: () => WorkflowExecution,
  ): Promise<NodeExecutionResult> {
    if (!isUserNotificationNode(node))
      throw new InternalError("UserNotificationHandler can only execute user-notification nodes");
    const timer = this.logger.startTimer();
    if (!context.userId) return this.failure(node, messageQueue, "missing_user", timer.elapsed());
    let attachmentStatus: string | undefined;
    let operation: string | undefined;

    try {
      const body = this.messageProcessor(node.format).processDirective(node.message, context);
      const frame = await resolveNotificationFrame(
        repository,
        context,
        node.id,
        liveRun,
        this.bindings?.runUrl,
      );
      const prepare = async (textLimit?: number) => {
        const prepared = await prepareNotificationFrame(
          repository,
          context,
          node.id,
          frame,
          async () => null,
        );
        return {
          text: frameNotification(prepared.frame, body, {
            format: node.format,
            planList: node.planList,
            limit: textLimit,
          }),
          format: node.format,
          silent: node.silent,
          purpose: "notification" as const,
          frame: prepared.frame,
        };
      };
      const prepared = await prepare();
      if (node.attachment || node.attachProgressImage) {
        try {
          const originalRequestId = await notificationDeliveryRequestId(
            repository,
            node.id,
            liveRun,
          );
          const current = prepared.frame;
          let source: CloudDeliveryInput["source"];
          if (node.attachment)
            source = {
              type: "inline",
              data: this.templateProcessor.processDirective(node.attachment.data, context),
              fileName: node.attachment.filename,
              mimeType: node.attachment.mimeType,
            };
          else {
            if (!current.graph?.progress || !current.run) throw new Error("progress_unavailable");
            source = {
              type: "progress",
              descriptor: {
                kind: "steps",
                graph: current.graph as unknown as Record<string, unknown>,
                run: withInFlightPause(current.graph, current.run, node.id) as unknown as Record<
                  string,
                  unknown
                >,
                renderContext: { runUrl: current.url },
              },
            };
          }
          const delivery = await deliverNotificationAttachment(
            this.attachmentDelivery === undefined
              ? getActiveCloudDelivery()
              : this.attachmentDelivery,
            context.userId,
            {
              action: "deliver",
              requestId: originalRequestId,
              source,
              kind: node.attachment?.kind ?? "image",
              text: prepared.text,
              format: node.format,
              silent: node.silent,
              workflowFrame: current.run
                ? {
                    executionId: context.executionId,
                    workflowId: context.workflowId,
                    revision: current.run.revision,
                    taskIdentityRevision: metadataRevision(current.run.taskIdentity ?? null),
                  }
                : undefined,
            },
          );
          operation = delivery.operation;
          attachmentStatus = delivery.status;
          if (
            delivery.status !== "refused" &&
            !(node.attachProgressImage && delivery.status === "no_configured_channels")
          ) {
            const channels = new Set(delivery.stages.map((stage) => stage.channelId));
            const delivered = new Set(
              delivery.stages
                .filter((stage) => stage.status === "delivered")
                .map((stage) => stage.channelId),
            );
            if (delivery.status === "unconfirmed")
              messageQueue.addNotification(
                node.id,
                "Attachment delivery is unconfirmed. Collect the original operation.",
                "delivery_unconfirmed",
              );
            else if (delivery.status === "no_configured_channels")
              messageQueue.addNotification(
                node.id,
                "User notifications are not configured. Configure a communication channel in Settings.",
                "configuration_error",
              );
            return NodeResultBuilder.continue(
              node.id,
              delivery.status === "unconfirmed" && node.connections.error ? "error" : "default",
              {
                userNotificationStatus: delivery.status,
                configuredChannels: channels.size,
                deliveredChannels: delivered.size,
                channels: delivery.stages,
                operation,
                attachmentStatus:
                  delivery.status === "no_configured_channels" ? "not_delivered" : delivery.status,
                notificationTimestamp: Date.now(),
                executionTime: timer.elapsed(),
              },
            );
          }
        } catch {
          attachmentStatus = "unavailable";
        }
        if (node.attachment) {
          const failure = this.failure(
            node,
            messageQueue,
            "attachment_unavailable",
            timer.elapsed(),
          );
          return {
            ...failure,
            data: {
              ...failure.data,
              attachmentStatus,
              ...(operation ? { operation } : {}),
            },
          };
        }
        messageQueue.addNotification(
          node.id,
          "The optional progress image was omitted; the text notification is still delivered independently.",
          "attachment_unavailable",
        );
      }
      const result = await this.communication.deliver(
        {
          userId: context.userId,
          ...prepared,
        },
        repository,
        prepare,
      );
      if (result.status === "no_configured_channels") {
        messageQueue.addNotification(
          node.id,
          "User notifications are not configured. Configure a communication channel in Settings.",
          "configuration_error",
        );
      } else if (result.status === "all_failed") {
        const failure = this.failure(
          node,
          messageQueue,
          "delivery_failed",
          timer.elapsed(),
          result.channels,
        );
        return {
          ...failure,
          data: {
            ...failure.data,
            ...(attachmentStatus ? { attachmentStatus } : {}),
            ...(operation ? { operation } : {}),
          },
        };
      }
      return userNotificationResult(node, result.status, {
        configuredChannels: result.configuredChannels,
        deliveredChannels: result.deliveredChannels,
        channels: result.channels,
        notificationTimestamp: Date.now(),
        ...(attachmentStatus ? { attachmentStatus, ...(operation ? { operation } : {}) } : {}),
        executionTime: timer.elapsed(),
      });
    } catch {
      const failure = this.failure(node, messageQueue, "delivery_failed", timer.elapsed());
      return {
        ...failure,
        data: {
          ...failure.data,
          ...(attachmentStatus ? { attachmentStatus } : {}),
          ...(operation ? { operation } : {}),
        },
      };
    }
  }

  private failure(
    node: UserNotificationNode,
    messageQueue: AgentMessageQueue,
    reason: string,
    executionTime: number,
    channels: unknown[] = [],
  ): NodeExecutionResult {
    messageQueue.addNotification(node.id, "User notification could not be delivered.", reason);
    return userNotificationResult(node, "all_failed", {
      reason,
      channels,
      executionTime,
    });
  }

  /** Interpolated values are written for the message's format; the author's markup is not. */
  private messageProcessor(format: UserNotificationNode["format"]): GraphTemplateProcessor {
    if (!format || format === "plain") return this.templateProcessor;
    let processor = this.valueTemplateProcessors.get(format);
    if (!processor) {
      processor =
        this.bindings?.template(textEscaper(format)) ??
        new GraphTemplateProcessor(undefined, undefined, textEscaper(format));
      this.valueTemplateProcessors.set(format, processor);
    }
    return processor;
  }
}
