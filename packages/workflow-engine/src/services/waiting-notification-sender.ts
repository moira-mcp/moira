/**
 * The one sender of «waiting for you» notifications.
 *
 * Execution writers queue a row in the transaction that puts a run into a person's wait (a step
 * marked `humanGate`, or the agent's question). This sender — run by the MCP server only, on a timer
 * like the attempt maintenance — delivers due rows through the person's communication channels and
 * records the outcome in the row. It drops a row whose wait is no longer current, keeps agent
 * questions at least `questionPauseMs` apart, and, when it sends a gate's notification, queues the
 * gate's single reminder due after its `remindAfter` — dropped like any row if the wait ends first.
 * (A gate with `notify: off` sends its own first message; the queue holds only its reminder, queued
 * by the writer.) Time comes from the injected clock, so tests drive it.
 */

import { startPeriodicTask } from "./periodic-task.js";
import { createLogger } from "@mcp-moira/shared/logging/logger";
import { personWaitKeys } from "@mcp-moira/shared/database/execution-notification";
import type {
  ExecutionNotificationRepository,
  ExecutionNotificationRow,
} from "@mcp-moira/shared/database/repositories/execution-notification-repository";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type { WorkflowGraph } from "../interfaces/core-interfaces.js";
import type { WorkflowExecution } from "../types/base-types.js";
import type { AgentDirectiveNode } from "../types/graph-nodes.js";
import { humanGateRemindAfterMs } from "../utils/human-gate.js";
import { notificationHeading, runPageUrl } from "../utils/notification-text.js";
import {
  projectExecutionRun,
  resolveExecutionTaskTitle,
} from "../utils/execution-run-projection.js";
import type { UserCommunicationService } from "./user-communication.js";
import { getActiveUserCommunicationService } from "./user-communication-provider.js";

export interface WaitingNotificationSenderOptions {
  now?: () => number;
  intervalMs?: number;
  /** Minimum time between two notifications about the agent's questions on one run. */
  questionPauseMs?: number;
  communication?: UserCommunicationService;
  runUrl?: typeof runPageUrl;
}

const BATCH_SIZE = 50;
/** A row whose handling failed is set aside this long before the next try. */
const FAILED_ROW_RETRY_MS = 5 * 60_000;
const MAX_BATCHES_PER_TICK = 20;

/** Ten minutes: a second question sooner than this waits for its turn. */
export const AGENT_QUESTION_NOTIFICATION_PAUSE_MS = 10 * 60_000;

export class WaitingNotificationSender {
  private readonly logger = createLogger({ component: "WaitingNotificationSender" });
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly questionPauseMs: number;
  private readonly communication: UserCommunicationService;
  private running = false;
  private readonly runUrl: typeof runPageUrl;

  constructor(
    private readonly repository: IDataRepository,
    private readonly queue: ExecutionNotificationRepository,
    options: WaitingNotificationSenderOptions = {},
  ) {
    this.runUrl = options.runUrl ?? runPageUrl;
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? 5_000;
    this.questionPauseMs = options.questionPauseMs ?? AGENT_QUESTION_NOTIFICATION_PAUSE_MS;
    this.communication = options.communication ?? getActiveUserCommunicationService();
  }

  start(): () => Promise<void> {
    const controller = new AbortController();
    const stop = startPeriodicTask(
      this.intervalMs,
      () => this.tick(controller.signal),
      (error) => this.logger.error("Waiting notification delivery failed", error),
    );
    return () => {
      controller.abort();
      return stop();
    };
  }

  /** One pass: deliver what is due. Overlapping passes are skipped. */
  async tick(stop?: AbortSignal): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Drain what is due in batches, so a backlog cannot starve a fresh row; each row leaves the
      // pending set once handled (sent, dropped, or held to a later time).
      for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
        const due = this.queue.due(this.now(), BATCH_SIZE);
        for (const row of due) {
          if (stop?.aborted) return;
          try {
            await this.deliver(row);
          } catch (error) {
            // One row that cannot be handled must not stop everyone else's notifications: it is
            // set aside and tried again later.
            this.logger.error("Waiting notification could not be handled", {
              executionId: row.executionId,
              waitKey: row.waitKey,
              error: error instanceof Error ? error.message : String(error),
            });
            await this.queue.hold(row.id, this.now() + FAILED_ROW_RETRY_MS);
          }
        }
        if (due.length < BATCH_SIZE) break;
      }
    } finally {
      this.running = false;
    }
  }

  private async deliver(row: ExecutionNotificationRow): Promise<void> {
    if (!this.queue.holdsWait(row.executionId, row.waitKey)) {
      await this.queue.markSuperseded(row.id);
      return;
    }
    if (row.waitKey.startsWith("agent:") && row.kind === "first") {
      const previous = this.queue.lastAgentQuestionSentAt(row.executionId, row.id);
      if (previous !== null && this.now() < previous + this.questionPauseMs) {
        await this.queue.hold(row.id, previous + this.questionPauseMs);
        return;
      }
    }
    const loaded = await this.load(row.executionId);
    if (!loaded) {
      await this.queue.markSuperseded(row.id);
      return;
    }
    const text = waitingNotificationText(loaded.graph, loaded.execution, row, this.runUrl);
    if (text === null) {
      await this.queue.markSuperseded(row.id);
      return;
    }
    // Loading yields to other writers. The stored wait must still hold immediately before delivery.
    if (!this.queue.holdsWait(row.executionId, row.waitKey)) {
      await this.queue.markSuperseded(row.id);
      return;
    }
    let status = "all_failed";
    let channels: string[] = [];
    try {
      const result = await this.communication.deliver(
        { userId: loaded.execution.userId, text, format: "plain", purpose: "notification" },
        this.repository,
        async () => {
          const current = await this.repository.getExecution(row.executionId);
          if (
            !current ||
            current.userId !== loaded.execution.userId ||
            current.workflowId !== loaded.execution.workflowId ||
            !this.queue.holdsWait(row.executionId, row.waitKey)
          ) {
            await this.queue.markSuperseded(row.id);
            return null;
          }
          const currentText = waitingNotificationText(loaded.graph, current, row, this.runUrl);
          if (currentText === null) {
            await this.queue.markSuperseded(row.id);
            return null;
          }
          return { text: currentText, format: "plain", purpose: "notification" };
        },
      );
      status = result.status;
      channels = result.channels
        .filter((channel) => channel.status === "delivered")
        .map((channel) => channel.channelId);
    } catch (error) {
      this.logger.warn("Waiting notification could not be delivered", {
        executionId: row.executionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const sent = await this.queue.markSent(row.id, this.now(), status, channels);
    // A gate with `remindAfter` gets its single reminder queued now, due after the pause; if the wait
    // ends first, the reminder is dropped when it comes due.
    if (sent && row.kind === "first" && row.waitKey.startsWith("gate:")) {
      const gate = gatedNode(loaded.graph, loaded.execution);
      const remindAfter = gate ? humanGateRemindAfterMs(gate.humanGate) : null;
      if (remindAfter !== null) {
        await this.queue.enqueueReminder(row, this.now() + remindAfter, this.now());
      }
    }
  }

  private async load(
    executionId: string,
  ): Promise<{ execution: WorkflowExecution; graph: WorkflowGraph } | null> {
    const execution = await this.repository.getExecution(executionId);
    if (!execution) return null;
    const graph = await this.repository.getWorkflowGraph(execution.workflowId, execution.userId);
    const current = await this.repository.getExecution(executionId);
    return graph &&
      current &&
      current.userId === execution.userId &&
      current.workflowId === execution.workflowId
      ? { execution: current, graph }
      : null;
  }
}

function gatedNode(
  graph: WorkflowGraph,
  execution: WorkflowExecution,
): (AgentDirectiveNode & { humanGate: NonNullable<AgentDirectiveNode["humanGate"]> }) | null {
  const node = graph.nodes.find((candidate) => candidate.id === execution.currentNodeId);
  if (!node || node.type !== "agent-directive") return null;
  const directive = node as AgentDirectiveNode;
  return directive.humanGate
    ? (directive as AgentDirectiveNode & {
        humanGate: NonNullable<AgentDirectiveNode["humanGate"]>;
      })
    : null;
}

/**
 * The notification text: the run's heading (flow · task, then the run link on its own line, as in
 * plain `user-notification` messages) and what the person is asked. Null when the run no longer
 * holds what the row is about.
 */
export function waitingNotificationText(
  graph: WorkflowGraph,
  execution: WorkflowExecution,
  row: Pick<ExecutionNotificationRow, "waitKey" | "kind">,
  resolveRunUrl = runPageUrl,
): string | null {
  if (
    !personWaitKeys({
      state: execution.status,
      currentNodeId: execution.currentNodeId,
      gateWaiting: Boolean(execution.gateWaiting),
      awaitingUser: execution.awaitingUser ? JSON.stringify(execution.awaitingUser) : null,
      visits: JSON.stringify(execution.visits ?? []),
    }).includes(row.waitKey)
  )
    return null;
  const heading = notificationHeading(
    graph.metadata.name,
    resolveExecutionTaskTitle(graph, execution, resolveRunUrl),
    resolveRunUrl({ executionId: execution.executionId }),
    "plain",
  );
  const reminder = row.kind === "remind" ? "Reminder — " : "";
  if (row.waitKey.startsWith("agent:")) {
    const question = execution.awaitingUser;
    if (!question) return null;
    const lines = [`🙋 ${reminder}The agent is asking you: ${question.question}`];
    for (const option of question.options ?? []) lines.push(`• ${option}`);
    lines.push("Answer the agent in the chat.");
    return `${heading}\n\n${lines.join("\n")}`;
  }
  const gate = gatedNode(graph, execution);
  if (!gate) return null;
  let label = gate.humanGate.label?.trim();
  if (!label) {
    const progress = graph.progress
      ? projectExecutionRun(graph, execution, { resolveRunUrl })
      : null;
    label =
      progress?.waitingForUser?.source === "gate"
        ? progress.waitingForUser.label
        : graph.metadata.name;
  }
  return `${heading}\n\n🙋 ${reminder}Waiting for your decision: ${label}\nAnswer the agent in the chat.`;
}
