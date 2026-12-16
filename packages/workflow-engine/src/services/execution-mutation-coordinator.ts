import { createHash, randomUUID } from "node:crypto";
import { ConflictError, ValidationError } from "@mcp-moira/shared/errors";
import { createLogger } from "@mcp-moira/shared/logging/logger";
import { executionMutationAttemptsTotal } from "@mcp-moira/shared/metrics";
import type { WorkflowGraph } from "../interfaces/core-interfaces.js";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type {
  ExecutionAttempt,
  PreparedStartExecutionAttempt,
  StartAttemptRequestPayload,
  PresentedExecutionAttempt,
  WorkflowExecution,
} from "../types/index.js";
import { canonicalJson } from "@mcp-moira/shared/canonical-json";
import { continuationFacts, continuationSurfaceDigest } from "./continuation-surface.js";

export const EXECUTION_ATTEMPT_LEASE_MS = 30_000;
export const EXECUTION_ATTEMPT_HEARTBEAT_MS = 5_000;
export const EXECUTION_ATTEMPT_WAIT_MS = 10_000;
export const START_ATTEMPT_TTL_MS = 15 * 60_000;
const WAIT_POLL_MS = 50;
const ATTEMPT_CONFLICT =
  "ATTEMPT_CONFLICT: this request differs from the original submission for this attempt.";
const STEP_RETRY_GUIDANCE =
  "Retry only with the complete original step request. Keep processId and attemptId unchanged. Preserve the original values of input and teleportTo, leaving omitted fields absent. If the request is incomplete, inspect the execution without guessing or resubmitting.";

export type StepAttemptOutcome =
  | { kind: "claimed"; ownerId: string; fence: number; inputFingerprint: string }
  | { kind: "replay"; response: string };

export type StartAttemptOutcome =
  | { kind: "claimed"; ownerId: string; fence: number; inputFingerprint: string }
  | { kind: "replay"; response: string }
  | { kind: "outcome_unknown"; response: string };
type ReceiptWaitOutcome =
  { kind: "replay"; response: string } | { kind: "outcome_unknown"; response: string };
export interface StartPreconditionOutcome {
  response: string;
  outcome: "original" | "safe_replay" | "outcome_unknown";
}

export interface ExecutionAttemptLease {
  assertOwned(): Promise<void>;
  stop(): void;
}

export function workflowGraphDigest(graph: WorkflowGraph): string {
  return createHash("sha256").update(canonicalJson(graph)).digest("hex");
}

export function stepMutationFingerprint(input: unknown, teleportTo?: string): string {
  return createHash("sha256")
    .update(canonicalJson({ input, teleportTo: teleportTo ?? null }))
    .digest("hex");
}

/** An unstamped run has no baseline from which to infer a guidance change. */
export function guidanceUpdateNotice(
  execution: WorkflowExecution,
  graph: WorkflowGraph,
): string | null {
  const previous = execution.globalContext._guidanceVersion ?? execution.workflowVersion;
  const active = graph.metadata.version;
  if (!previous || previous === active) return null;
  return (
    `GUIDANCE_UPDATE_REQUIRED: Workflow version changed from ${previous} to ${active}. ` +
    "Continuation is blocked. Update all guidance downloaded for this run. " +
    "Use a fresh materialize link from current_step if available. Otherwise locate the guides with " +
    `workflow({ action: "list-nodes", workflowId: ${JSON.stringify(execution.workflowId)}, typeFilter: "materialize" }). ` +
    "Use get-node for the file list and get-variable with each guide's from value as variableName. " +
    "Preserve local edits and completed work. Never overwrite working files with starter templates. " +
    "Read the parts needed for the current step. Only after a successful refresh, call " +
    `execution({ action: "acknowledge-guidance", executionId: ${JSON.stringify(execution.executionId)}, guidanceVersion: ${JSON.stringify(active)} }). ` +
    "Reconnect your MCP client if this action is missing. Then read current_step before continuing."
  );
}

export class ExecutionMutationCoordinator {
  readonly ownerId: string = randomUUID();
  private readonly logger = createLogger({ component: "ExecutionMutationCoordinator" });

  constructor(
    private readonly repository: IDataRepository,
    private readonly now: () => number = Date.now,
    private readonly waitMs = EXECUTION_ATTEMPT_WAIT_MS,
    private readonly waitPollMs = WAIT_POLL_MS,
  ) {}

  newPresentedAttempt(
    execution: WorkflowExecution,
    graph: WorkflowGraph,
    response: string | null,
    attemptId: string = randomUUID(),
  ): PresentedExecutionAttempt {
    if (!execution.currentNodeId)
      throw new Error("Cannot present an attempt without a current node");
    return {
      attemptId,
      userId: execution.userId,
      executionId: execution.executionId,
      executionRevision: execution.revision,
      nodeId: execution.currentNodeId,
      workflowId: execution.workflowId,
      workflowVersion: graph.metadata.version,
      workflowDigest: workflowGraphDigest(graph),
      continuationDigest: continuationSurfaceDigest(graph, execution.currentNodeId),
      continuationFacts: canonicalJson(continuationFacts(graph, execution.currentNodeId)),
      response,
      createdAt: this.now(),
    };
  }

  async prepareStart(
    userId: string,
    graph: WorkflowGraph,
    payload: StartAttemptRequestPayload,
  ): Promise<PreparedStartExecutionAttempt> {
    if (!graph.id) throw new ValidationError("Cannot prepare an unsaved workflow");
    const now = this.now();
    const requestPayload = canonicalJson(payload);
    const attempt: PreparedStartExecutionAttempt = {
      attemptId: randomUUID(),
      userId,
      reservedExecutionId: randomUUID(),
      workflowId: graph.id,
      workflowVersion: graph.metadata.version,
      workflowDigest: workflowGraphDigest(graph),
      requestPayload,
      inputFingerprint: createHash("sha256").update(requestPayload).digest("hex"),
      expiresAt: now + START_ATTEMPT_TTL_MS,
      createdAt: now,
    };
    await this.repository.prepareStartExecutionAttempt(attempt);
    return attempt;
  }

  async claimStart(
    attempt: ExecutionAttempt,
    execution: WorkflowExecution,
    graph: WorkflowGraph,
  ): Promise<StartAttemptOutcome> {
    if (attempt.inputFingerprint === null)
      throw new ValidationError("ATTEMPT_INVALID_OR_EXPIRED: the attempt is unavailable.");
    const claim = await this.repository.claimStartExecutionAttempt({
      attemptId: attempt.attemptId,
      userId: attempt.userId,
      workflowId: graph.id!,
      workflowVersion: graph.metadata.version,
      workflowDigest: workflowGraphDigest(graph),
      ownerId: this.ownerId,
      now: this.now(),
      leaseMs: EXECUTION_ATTEMPT_LEASE_MS,
      execution,
    });
    switch (claim.kind) {
      case "claimed":
        return {
          kind: "claimed",
          ownerId: this.ownerId,
          fence: claim.fence,
          inputFingerprint: attempt.inputFingerprint,
        };
      case "completed":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "safe_replay" });
        return { kind: "replay", response: claim.response };
      case "processing":
        return this.waitForReceipt(attempt.attemptId, attempt.inputFingerprint, "start");
      case "outcome_unknown":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "outcome_unknown" });
        return { kind: "outcome_unknown", response: currentAttemptGuidance(claim.attempt) };
      case "conflict":
      case "stale":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "stale_rejection" });
        throw new ConflictError(
          "ATTEMPT_STALE: start preconditions changed. Prepare a new start attempt.",
          { attemptOutcome: "stale_rejection", attemptMetricRecorded: true },
        );
      case "invalid":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "stale_rejection" });
        throw new ValidationError("ATTEMPT_INVALID_OR_EXPIRED: the attempt is unavailable.", {
          attemptOutcome: "stale_rejection",
          attemptMetricRecorded: true,
        });
    }
  }

  async completeStartPrecondition(
    attemptId: string,
    userId: string,
    response: string,
  ): Promise<StartPreconditionOutcome> {
    const result = await this.repository.completeStartAttemptPrecondition(
      attemptId,
      userId,
      response,
      this.now(),
    );
    switch (result.kind) {
      case "completed":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "original" });
        return { response: result.response, outcome: "original" };
      case "replay":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "safe_replay" });
        return { response: result.response, outcome: "safe_replay" };
      case "processing": {
        const waited = await this.waitForReceipt(
          attemptId,
          result.attempt.inputFingerprint!,
          "start",
        );
        return {
          response: waited.response,
          outcome: waited.kind === "replay" ? "safe_replay" : "outcome_unknown",
        };
      }
      case "outcome_unknown":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "outcome_unknown" });
        return {
          response: currentAttemptGuidance(result.attempt),
          outcome: "outcome_unknown",
        };
      case "invalid":
        executionMutationAttemptsTotal.inc({ operation: "start", outcome: "stale_rejection" });
        throw new ValidationError("ATTEMPT_INVALID_OR_EXPIRED: the attempt is unavailable.", {
          attemptOutcome: "stale_rejection",
        });
    }
  }

  async replayCompletedStep(
    attemptId: string,
    authenticatedUserId: string,
    executionId: string,
    input: unknown,
    teleportTo?: string,
  ): Promise<string | null> {
    const attempt = await this.repository.getExecutionAttempt(attemptId);
    if (!attempt || attempt.operation !== "step" || attempt.userId !== authenticatedUserId) {
      executionMutationAttemptsTotal.inc({ operation: "step", outcome: "stale_rejection" });
      throw new ValidationError("ATTEMPT_INVALID_OR_EXPIRED: the attempt is unavailable.", {
        attemptOutcome: "stale_rejection",
      });
    }
    if (attempt.executionId !== executionId) {
      executionMutationAttemptsTotal.inc({ operation: "step", outcome: "stale_rejection" });
      throw new ConflictError("ATTEMPT_STALE: the attempt belongs to another workflow state.", {
        attemptOutcome: "stale_rejection",
      });
    }
    const fingerprint = stepMutationFingerprint(input, teleportTo);
    if (attempt.inputFingerprint && attempt.inputFingerprint !== fingerprint) {
      executionMutationAttemptsTotal.inc({ operation: "step", outcome: "conflicting_replay" });
      throw new ConflictError(ATTEMPT_CONFLICT, {
        attemptOutcome: "conflicting_replay",
      });
    }
    if (attempt.state !== "completed") return null;
    if (attempt.response === null) {
      throw new ValidationError("ATTEMPT_INVALID_OR_EXPIRED: the replay receipt is unavailable.", {
        attemptOutcome: "stale_rejection",
      });
    }
    executionMutationAttemptsTotal.inc({ operation: "step", outcome: "safe_replay" });
    return attempt.response;
  }

  async claimStep(
    attemptId: string,
    execution: WorkflowExecution,
    graph: WorkflowGraph,
    input: unknown,
    teleportTo?: string,
    authenticatedUserId = execution.userId,
    canRetryUnknown?: () => Promise<boolean>,
    replacement?: PresentedExecutionAttempt,
    expectedWorkflowRevision?: number,
  ): Promise<StepAttemptOutcome> {
    if (!execution.currentNodeId) throw new ValidationError("Execution has no current step");
    const inputFingerprint = stepMutationFingerprint(input, teleportTo);
    const gate = graph.nodes.find((node) => node.id === execution.currentNodeId)?.type === "lock";
    const lockId = execution.globalContext.variables._lockId;
    const claimInput = {
      ...(gate && {
        gate: {
          context: execution.globalContext,
          lockId: !replacement && !teleportTo && typeof lockId === "string" ? lockId : undefined,
        },
      }),
      attemptId,
      userId: authenticatedUserId,
      executionId: execution.executionId,
      executionRevision: execution.revision,
      nodeId: execution.currentNodeId,
      workflowId: execution.workflowId,
      expectedWorkflowVersion: graph.metadata.version,
      expectedWorkflowRevision,
      replacement,
      continuationDigest: continuationSurfaceDigest(graph, execution.currentNodeId),
      inputFingerprint,
      ownerId: this.ownerId,
      now: this.now(),
      leaseMs: EXECUTION_ATTEMPT_LEASE_MS,
    };
    let claim = await this.repository.claimExecutionAttempt(claimInput);
    if (
      claim.kind === "outcome_unknown" &&
      claim.attempt.inputFingerprint !== null &&
      claim.attempt.inputFingerprint === inputFingerprint &&
      claim.attempt.workflowDigest === workflowGraphDigest(graph) &&
      canRetryUnknown &&
      (await canRetryUnknown())
    ) {
      claim = await this.repository.claimExecutionAttempt({
        ...claimInput,
        now: this.now(),
        retryUnknown: {
          workflowDigest: workflowGraphDigest(graph),
          fence: claim.attempt.fence,
          expectedExecution: execution,
        },
      });
    }
    switch (claim.kind) {
      case "claimed":
        return { kind: "claimed", ownerId: this.ownerId, fence: claim.fence, inputFingerprint };
      case "completed":
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: "safe_replay" });
        return { kind: "replay", response: claim.response };
      case "processing":
        return await this.waitForStepReceipt(attemptId, inputFingerprint);
      case "outcome_unknown":
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: "outcome_unknown" });
        throw new ConflictError(
          "ATTEMPT_OUTCOME_UNKNOWN: safe repetition could not be established. The execution and original attempt are preserved; inspect the execution before deciding how to proceed.",
          { attemptOutcome: "outcome_unknown" },
        );
      case "conflict":
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: "conflicting_replay" });
        throw new ConflictError(ATTEMPT_CONFLICT, { attemptOutcome: "conflicting_replay" });
      case "stale":
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: "stale_rejection" });
        throw new ConflictError(
          "ATTEMPT_STALE: the workflow or execution changed before the step could start. Read execution action current_step before submitting an answer.",
          { attemptOutcome: "stale_rejection" },
        );
      case "invalid":
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: "stale_rejection" });
        throw new ValidationError(
          "ATTEMPT_INVALID_OR_EXPIRED: the attempt is unavailable. Read execution action current_step and use its current attempt.",
          { attemptOutcome: "stale_rejection" },
        );
    }
  }

  async openLease(
    attemptId: string,
    fence: number,
    ownerId = this.ownerId,
  ): Promise<ExecutionAttemptLease> {
    let stopped = false;
    let ownershipLost = false;
    const renew = async (): Promise<boolean> => {
      if (stopped || ownershipLost) return false;
      const owned = await this.repository.heartbeatExecutionAttempt(
        attemptId,
        ownerId,
        fence,
        this.now(),
        EXECUTION_ATTEMPT_LEASE_MS,
      );
      if (!owned) ownershipLost = true;
      return owned;
    };
    const assertOwned = async (): Promise<void> => {
      if (!(await renew())) {
        throw new ConflictError(
          "ATTEMPT_OUTCOME_UNKNOWN: attempt ownership changed before workflow effects; the mutation will not be repeated automatically.",
          { attemptOutcome: "outcome_unknown" },
        );
      }
    };

    await assertOwned();
    const timer = setInterval(() => {
      void renew().catch((error) => this.logger.error("Workflow mutation heartbeat failed", error));
    }, EXECUTION_ATTEMPT_HEARTBEAT_MS);
    timer.unref?.();
    return {
      assertOwned,
      stop: () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  private async waitForReceipt(
    attemptId: string,
    inputFingerprint: string,
    operation: "step" | "start" = "step",
  ): Promise<ReceiptWaitOutcome> {
    const deadline = this.now() + this.waitMs;
    while (this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.waitPollMs));
      const attempt = await this.repository.getExecutionAttempt(attemptId);
      if (!attempt) {
        throw new ValidationError("ATTEMPT_INVALID_OR_EXPIRED: the attempt is unavailable.", {
          attemptOutcome: "stale_rejection",
        });
      }
      if (attempt.inputFingerprint !== inputFingerprint) {
        throw new ConflictError(ATTEMPT_CONFLICT, {
          attemptOutcome: "conflicting_replay",
        });
      }
      if (attempt.state === "completed" && attempt.response !== null) {
        executionMutationAttemptsTotal.inc({ operation, outcome: "safe_replay" });
        return { kind: "replay", response: attempt.response };
      }
      if (attempt.state === "outcome_unknown") {
        executionMutationAttemptsTotal.inc({ operation, outcome: "outcome_unknown" });
        if (operation === "start")
          return { kind: "outcome_unknown", response: currentAttemptGuidance(attempt) };
        throw new ConflictError("ATTEMPT_OUTCOME_UNKNOWN: inspect the execution before recovery.", {
          attemptOutcome: "outcome_unknown",
        });
      }
    }
    executionMutationAttemptsTotal.inc({ operation, outcome: "processing" });
    throw new ConflictError(
      "ATTEMPT_PROCESSING: this attempt is still processing. Retry only the complete original request unchanged.",
      {
        attemptOutcome: "processing",
        ...(operation === "start" && { attemptMetricRecorded: true }),
      },
    );
  }

  private async waitForStepReceipt(
    attemptId: string,
    inputFingerprint: string,
  ): Promise<StepAttemptOutcome> {
    const outcome = await this.waitForReceipt(attemptId, inputFingerprint, "step");
    if (outcome.kind === "outcome_unknown") {
      throw new ConflictError("ATTEMPT_OUTCOME_UNKNOWN: inspect the execution before recovery.", {
        attemptOutcome: "outcome_unknown",
      });
    }
    return outcome;
  }
}

export function presentedAttemptResponse(attemptId: string, response: string): string {
  const [firstLine, ...rest] = response.split("\n");
  return `${firstLine}\nStep attempt ID: ${attemptId}${rest.length ? `\n${rest.join("\n")}` : ""}`;
}

export const AGENT_LANGUAGE_REMINDER =
  "Write all free-form text you author in the user's requested or preferred language, even when directives use another language. Preserve schema keys, identifiers, enum values, code, commands and exact quotations.";

/** Current presentation guidance does not rewrite the original durable receipt. */
export function withAgentLanguageReminder(response: string): string {
  const suffix = `\n\n${AGENT_LANGUAGE_REMINDER}`;
  return response.endsWith(suffix) ? response : response + suffix;
}

export function currentAttemptGuidance(attempt: ExecutionAttempt): string {
  if (attempt.state === "outcome_unknown") {
    if (attempt.operation === "step")
      return withAgentLanguageReminder(
        `Process ID: ${attempt.executionId}\nStep attempt ID: ${attempt.attemptId}\n\nATTEMPT_OUTCOME_UNKNOWN: the previous step has no confirmed result. ${STEP_RETRY_GUIDANCE} Try at most once. If the engine cannot prove the transition safe, it preserves the execution and refuses. Do not retry after a refusal.`,
      );
    return withAgentLanguageReminder(
      `Process ID: ${attempt.executionId}\n\nATTEMPT_OUTCOME_UNKNOWN: a previous mutation may have produced effects. It will not be repeated automatically. Inspect the execution and cancel it if recovery is required.`,
    );
  }
  if (attempt.state === "executing") {
    return withAgentLanguageReminder(
      `Process ID: ${attempt.executionId}\nStep attempt ID: ${attempt.attemptId}\n\nATTEMPT_PROCESSING: this attempt is still processing. ${STEP_RETRY_GUIDANCE}`,
    );
  }
  return withAgentLanguageReminder(
    attempt.response ?? `Process ID: ${attempt.executionId}\nStep attempt ID: ${attempt.attemptId}`,
  );
}
