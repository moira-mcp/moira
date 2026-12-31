import type Database from "better-sqlite3";
import { withSqliteWrite, type SqliteWriteResult } from "../sqlite-write.js";
import { createHash } from "node:crypto";
import { canonicalJson } from "../../utils/canonical-json.js";
import {
  ConflictError,
  ValidationError,
  NotFoundError,
  AuthorizationError,
} from "../../errors/index.js";
import { executionStopCapability } from "../../types/execution-management.js";
import type {
  IDataRepository,
  ClaimStartExecutionAttemptInput,
  CompleteExecutionAttemptInput,
  ExecutionAttempt,
  WorkflowExecution,
  ExecutionAttemptClaimResult,
  PreparedStartExecutionAttempt,
  PresentedExecutionAttempt,
  ReconciledExecutionAttemptCounts,
  RecoverExecutionToNodeInput,
  RecoverExecutionToNodeResult,
  StartPreconditionCompletionResult,
} from "@mcp-moira/workflow-engine";
import type { ExecutionError } from "../../types/execution-error.js";
import {
  presentedStepAttempt,
  stepAttemptBindingMatches,
  stepAttemptContinuationMatches,
} from "../../types/step-attempt-binding.js";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
  executionRowFields,
  initialExecutionTags,
  STORED_TASK_ACTIVITY_SQL,
} from "../execution-row.js";
import { enqueueWaitingNotification } from "../execution-notification.js";
import { recordExecutionChange, trackExecutionChange } from "../execution-change.js";
import { executionActivity, parseStoredVisits } from "../execution-activity.js";

import * as schema from "../schema.js";

// Both admission paths must observe holds committed before the write. Only the
// request belonging to this exact waiting gate can remain active during admission.
const NO_OTHER_HOLD = `NOT EXISTS (
  SELECT 1 FROM executionLock l WHERE l.executionId = workflowExecution.executionId
    AND l.status = 'active'
    AND (l.id IS NOT ? OR l.nodeId IS NOT ? OR l.lockedBy IS NOT workflowExecution.userId)
)`;

type AttemptRow = {
  attemptId: string;
  operation: "step" | "start";
  userId: string;
  executionId: string | null;
  reservedExecutionId: string | null;
  executionRevision: number | null;
  nodeId: string | null;
  workflowId: string;
  workflowVersion: string;
  workflowDigest: string;
  continuationDigest: string | null;
  continuationFacts: string | null;
  requestPayload: string | null;
  inputFingerprint: string | null;
  state: "presented" | "executing" | "completed" | "outcome_unknown" | "superseded";
  ownerId: string | null;
  fence: number;
  heartbeatAt: number | null;
  leaseExpiresAt: number | null;
  response: string | null;
  nextAttemptId: string | null;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
};

const STEP_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STEP_RECEIPT_LIMIT = 1_000;
const START_PREPARATION_LIMIT = 100;
const START_RECEIPT_LIMIT = 1_000;

function asAttempt(row: AttemptRow): ExecutionAttempt {
  return { ...row };
}

export class ExecutionAttemptRepository {
  constructor(private readonly sqlite: Database.Database) {}

  write<T>(
    operation: (repository: ExecutionAttemptRepository) => SqliteWriteResult<T>,
  ): Promise<T> {
    return withSqliteWrite<T>(() => operation(this), this.sqlite);
  }

  /** Run a write of one existing row and record its change in the feed (same transaction). */
  private tracked<T extends { changes: number }>(executionId: string, write: () => T): T {
    return trackExecutionChange(
      drizzle(this.sqlite, { schema }),
      executionId,
      write,
      (written) => written.changes > 0,
    );
  }

  /** Queue the person's notification if the run just written waits for them (same transaction). */
  private enqueueNotification(executionId: string): void {
    enqueueWaitingNotification(drizzle(this.sqlite, { schema }), executionId);
  }

  prepareStart(attempt: PreparedStartExecutionAttempt): void {
    this.sqlite
      .transaction(() => {
        this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt
             WHERE operation = 'start' AND state = 'presented' AND userId = ? AND expiresAt <= ?`,
          )
          .run(attempt.userId, attempt.createdAt);
        const live = this.sqlite
          .prepare(
            `SELECT count(*) AS count FROM executionMutationAttempt
             WHERE operation = 'start' AND state = 'presented' AND userId = ?`,
          )
          .get(attempt.userId) as { count: number };
        const overflow = live.count - START_PREPARATION_LIMIT + 1;
        if (overflow > 0) {
          this.sqlite
            .prepare(
              `DELETE FROM executionMutationAttempt WHERE attemptId IN (
                 SELECT attemptId FROM executionMutationAttempt
                 WHERE operation = 'start' AND state = 'presented' AND userId = ?
                 ORDER BY createdAt ASC, attemptId ASC LIMIT ?
               )`,
            )
            .run(attempt.userId, overflow);
        }
        this.sqlite
          .prepare(
            `INSERT INTO executionMutationAttempt (
              attemptId, operation, userId, reservedExecutionId, workflowId, workflowVersion,
              workflowDigest, requestPayload, inputFingerprint, state, expiresAt, createdAt,
              updatedAt
            ) VALUES (?, 'start', ?, ?, ?, ?, ?, ?, ?, 'presented', ?, ?, ?)`,
          )
          .run(
            attempt.attemptId,
            attempt.userId,
            attempt.reservedExecutionId,
            attempt.workflowId,
            attempt.workflowVersion,
            attempt.workflowDigest,
            attempt.requestPayload,
            attempt.inputFingerprint,
            attempt.expiresAt,
            attempt.createdAt,
            attempt.createdAt,
          );
      })
      .immediate();
  }

  claimStart(input: ClaimStartExecutionAttemptInput): ExecutionAttemptClaimResult {
    return this.sqlite
      .transaction((): ExecutionAttemptClaimResult => {
        const row = this.sqlite
          .prepare("SELECT * FROM executionMutationAttempt WHERE attemptId = ?")
          .get(input.attemptId) as AttemptRow | undefined;
        if (!row || row.operation !== "start" || row.userId !== input.userId)
          return { kind: "invalid" };
        if (row.state === "completed" && row.response !== null)
          return { kind: "completed", attempt: asAttempt(row), response: row.response };
        if (row.state === "outcome_unknown")
          return { kind: "outcome_unknown", attempt: asAttempt(row) };
        if (row.state === "executing") return { kind: "processing", attempt: asAttempt(row) };
        if (row.expiresAt === null || row.expiresAt <= input.now) {
          this.sqlite
            .prepare("DELETE FROM executionMutationAttempt WHERE attemptId = ?")
            .run(row.attemptId);
          return { kind: "invalid" };
        }
        if (
          row.reservedExecutionId !== input.execution.executionId ||
          row.workflowId !== input.workflowId ||
          row.workflowVersion !== input.workflowVersion ||
          row.workflowDigest !== input.workflowDigest ||
          row.inputFingerprint === null
        )
          return { kind: "stale" };

        const storedWorkflow = this.sqlite
          .prepare(`SELECT graph, version, userId, visibility, deleted FROM workflow WHERE id = ?`)
          .get(row.workflowId) as
          | {
              graph: string;
              version: string;
              userId: string;
              visibility: string;
              deleted: number | null;
            }
          | undefined;
        if (
          !storedWorkflow ||
          storedWorkflow.deleted === 1 ||
          (storedWorkflow.userId !== input.userId && storedWorkflow.visibility !== "public") ||
          storedWorkflow.version !== row.workflowVersion
        )
          return { kind: "stale" };
        try {
          const digest = createHash("sha256")
            .update(canonicalJson(JSON.parse(storedWorkflow.graph)))
            .digest("hex");
          if (digest !== row.workflowDigest) return { kind: "stale" };
        } catch {
          return { kind: "stale" };
        }

        if (input.execution.parentExecutionId) {
          const parent = this.sqlite
            .prepare(`SELECT userId, state FROM workflowExecution WHERE executionId = ?`)
            .get(input.execution.parentExecutionId) as
            { userId: string; state: string } | undefined;
          if (!parent || parent.userId !== input.userId || parent.state !== "running")
            return { kind: "stale" };
        }
        if (
          this.sqlite
            .prepare("SELECT 1 FROM workflowExecution WHERE executionId = ?")
            .get(input.execution.executionId)
        )
          return { kind: "stale" };

        const execution = executionRowFields(input.execution);
        const { tags, tagsChangeId } = initialExecutionTags(input.execution);
        this.sqlite
          .prepare(
            `INSERT INTO workflowExecution (
              executionId, workflowId, userId, state, currentNodeId, waitingForInputNodeId,
              context, error, errors, note, taskIdentity, parentExecutionId, revision, reminders, visits,
              gateWaiting, lastActivityAt, refusalCount, workflowVersion, createdAt, updatedAt,
              completedAt, tags, tagsChangeId
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.execution.executionId,
            input.execution.workflowId,
            input.execution.userId,
            execution.state,
            execution.currentNodeId,
            execution.waitingForInputNodeId,
            execution.context,
            execution.error,
            execution.errors,
            execution.note,
            execution.taskIdentity,
            execution.parentExecutionId,
            input.execution.revision,
            execution.reminders,
            execution.visits,
            execution.gateWaiting,
            execution.lastActivityAt,
            execution.refusalCount,
            input.execution.workflowVersion ?? null,
            input.execution.createdAt,
            execution.updatedAt,
            execution.completedAt,
            tags,
            tagsChangeId,
          );
        recordExecutionChange(drizzle(this.sqlite, { schema }), {
          executionId: input.execution.executionId,
          userId: input.execution.userId,
          kind: "created",
        });
        this.enqueueNotification(input.execution.executionId);
        const fence = row.fence + 1;
        const changed = this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt
             SET executionId = ?, executionRevision = ?, nodeId = ?, state = 'executing',
                 ownerId = ?, fence = ?, heartbeatAt = ?, leaseExpiresAt = ?, updatedAt = ?
             WHERE attemptId = ? AND state = 'presented' AND fence = ?`,
          )
          .run(
            input.execution.executionId,
            input.execution.revision,
            input.execution.currentNodeId,
            input.ownerId,
            fence,
            input.now,
            input.now + input.leaseMs,
            input.now,
            input.attemptId,
            row.fence,
          );
        if (changed.changes !== 1) throw new Error("Start attempt ownership changed during claim");
        return {
          kind: "claimed",
          fence,
          attempt: asAttempt({
            ...row,
            executionId: input.execution.executionId,
            executionRevision: input.execution.revision,
            nodeId: input.execution.currentNodeId,
            state: "executing",
            ownerId: input.ownerId,
            fence,
            heartbeatAt: input.now,
            leaseExpiresAt: input.now + input.leaseMs,
            updatedAt: input.now,
          }),
        };
      })
      .immediate();
  }

  completeStartPrecondition(
    attemptId: string,
    userId: string,
    response: string,
    now: number,
  ): StartPreconditionCompletionResult {
    return this.sqlite
      .transaction((): StartPreconditionCompletionResult => {
        const row = this.sqlite
          .prepare("SELECT * FROM executionMutationAttempt WHERE attemptId = ?")
          .get(attemptId) as AttemptRow | undefined;
        if (!row || row.operation !== "start" || row.userId !== userId) return { kind: "invalid" };
        if (row.state === "completed" && row.response !== null)
          return { kind: "replay", response: row.response };
        if (row.state === "executing") return { kind: "processing", attempt: asAttempt(row) };
        if (row.state === "outcome_unknown")
          return { kind: "outcome_unknown", attempt: asAttempt(row) };
        if (row.expiresAt === null || row.expiresAt <= now) {
          this.sqlite
            .prepare("DELETE FROM executionMutationAttempt WHERE attemptId = ?")
            .run(attemptId);
          return { kind: "invalid" };
        }
        const changed = this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt SET state = 'completed', response = ?,
             completedAt = ?, updatedAt = ? WHERE attemptId = ? AND state = 'presented'`,
          )
          .run(response, now, now, attemptId);
        return changed.changes === 1 ? { kind: "completed", response } : { kind: "invalid" };
      })
      .immediate();
  }

  getBlockingStart(executionId: string, userId: string): ExecutionAttempt | null {
    const row = this.sqlite
      .prepare(
        `SELECT * FROM executionMutationAttempt WHERE operation = 'start' AND state = 'outcome_unknown'
         AND executionId = ? AND userId = ? LIMIT 1`,
      )
      .get(executionId, userId) as AttemptRow | undefined;
    return row ? asAttempt(row) : null;
  }

  cancelWithStartAttempt(
    executionId: string,
    userId: string,
    expectedRevision: number,
    error: ExecutionError,
  ): boolean {
    return this.sqlite
      .transaction(() => {
        const row = this.sqlite
          .prepare(
            `SELECT errors, visits, currentNodeId FROM workflowExecution
             WHERE executionId = ? AND userId = ? AND state = 'running' AND revision = ?
               AND EXISTS (
                 SELECT 1 FROM executionMutationAttempt
                 WHERE operation = 'start' AND state = 'outcome_unknown'
                   AND executionId = ? AND userId = ?
               )`,
          )
          .get(executionId, userId, expectedRevision, executionId, userId) as
          { errors: string | null; visits: string; currentNodeId: string | null } | undefined;
        if (!row) return false;
        const errors = row.errors ? (JSON.parse(row.errors) as ExecutionError[]) : [];
        errors.push(error);
        const activity = executionActivity({
          visits: parseStoredVisits(row.visits),
          completedAt: error.timestamp,
          errors,
        });
        const changed = this.tracked(executionId, () =>
          this.sqlite
            .prepare(
              `UPDATE workflowExecution SET state = 'completed', gateWaiting = 0, awaitingUser = NULL,
             error = ?, errors = ?, lastActivityAt = ${STORED_TASK_ACTIVITY_SQL}, refusalCount = ?,
             completedAt = ?, updatedAt = ?
             WHERE executionId = ? AND userId = ? AND state = 'running' AND revision = ?`,
            )
            .run(
              error.message,
              JSON.stringify(errors),
              activity.lastActivityAt,
              activity.lastActivityAt,
              activity.refusalCount,
              error.timestamp,
              error.timestamp,
              executionId,
              userId,
              expectedRevision,
            ),
        );
        if (changed.changes !== 1) return false;
        this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt
             WHERE operation = 'start' AND state = 'outcome_unknown'
               AND executionId = ? AND userId = ?`,
          )
          .run(executionId, userId);
        return true;
      })
      .immediate();
  }

  /** Acknowledging guidance changes run metadata only. Keep the step and its binding intact. */
  acknowledgeGuidance(executionId: string, userId: string, guidanceVersion: string): boolean {
    return this.sqlite
      .transaction(() => {
        const row = this.sqlite
          .prepare(
            `SELECT e.state, e.stopReason, e.workflowVersion, e.context, w.version
             FROM workflowExecution e JOIN workflow w ON w.id = e.workflowId
             WHERE e.executionId = ? AND e.userId = ? AND coalesce(w.deleted, 0) = 0`,
          )
          .get(executionId, userId) as
          | {
              state: string;
              stopReason: string | null;
              workflowVersion: string | null;
              context: string;
              version: string;
            }
          | undefined;
        if (!row) throw new NotFoundError("Execution not found");
        if (!["running", "waiting"].includes(row.state) || row.stopReason !== null)
          throw new ConflictError("Execution is already finished");
        if (row.version !== guidanceVersion)
          throw new ConflictError(
            "Read current_step and refresh guidance for the current version.",
          );
        const context: WorkflowExecution["globalContext"] = JSON.parse(row.context);
        if ((context._guidanceVersion ?? row.workflowVersion) === guidanceVersion) return false;
        // A handler that already owns the step must still be able to commit its context.
        const busy = this.sqlite
          .prepare(
            `SELECT 1 FROM executionMutationAttempt
             WHERE executionId = ? AND state IN ('executing', 'outcome_unknown') LIMIT 1`,
          )
          .get(executionId);
        if (busy)
          throw new ConflictError("Resolve the outstanding operation before updating guidance.");
        context._guidanceVersion = guidanceVersion;
        this.tracked(executionId, () =>
          this.sqlite
            .prepare(
              "UPDATE workflowExecution SET context = ? WHERE executionId = ? AND userId = ?",
            )
            .run(JSON.stringify(context), executionId, userId),
        );
        return true;
      })
      .immediate();
  }

  /** Stop and fence the run and its pending attempts in one ownership-guarded transaction. */
  stopExecution(
    executionId: string,
    userId: string,
    expectedRevision: number,
    reason: string,
  ): { changed: boolean; revision: number } {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw new ValidationError("expectedRevision must be a non-negative safe integer");
    reason = reason.trim();
    if (!reason || reason.length > 500)
      throw new ValidationError("Stop reason must contain 1–500 characters");
    return this.sqlite
      .transaction(() => {
        const row = this.sqlite
          .prepare(
            "SELECT userId, state, revision, stopReason FROM workflowExecution WHERE executionId = ?",
          )
          .get(executionId) as
          | { userId: string; state: string; revision: number; stopReason: string | null }
          | undefined;
        if (!row) throw new NotFoundError("Execution not found");
        if (row.userId !== userId)
          throw new AuthorizationError("Execution must belong to the authenticated user");
        if (
          row.state === "completed" &&
          row.stopReason === reason &&
          row.revision === expectedRevision + 1
        )
          return { changed: false, revision: row.revision };
        const hasExecutingAttempt = Boolean(
          this.sqlite
            .prepare(
              "SELECT 1 FROM executionMutationAttempt WHERE executionId = ? AND userId = ? AND state = 'executing'",
            )
            .get(executionId, userId),
        );
        const context = {
          currentRevision: row.revision,
          stopCapability: executionStopCapability(
            {
              status: row.state,
              revision: row.revision,
              stopReason: row.stopReason,
              userId: row.userId,
              hasExecutingAttempt,
            },
            userId,
          ),
        };
        if (row.revision !== expectedRevision)
          throw new ConflictError(
            "Execution state changed; reload execution_context before stopping",
            { ...context, stopRefusal: "stale" },
          );
        if (row.stopReason !== null || !["running", "waiting"].includes(row.state))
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
        this.tracked(executionId, () =>
          this.sqlite
            .prepare(
              `UPDATE workflowExecution SET state = 'completed', stopReason = ?, revision = revision + 1,
         waitingForInputNodeId = NULL, gateWaiting = 0, awaitingUser = NULL,
         completedAt = ?, updatedAt = ?, lastActivityAt = ${STORED_TASK_ACTIVITY_SQL}
         WHERE executionId = ? AND userId = ? AND revision = ? AND state IN ('running', 'waiting')`,
            )
            .run(reason, now, now, now, now, executionId, userId, expectedRevision),
        );
        this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt SET state = 'superseded', response = NULL,
         ownerId = NULL, heartbeatAt = NULL, leaseExpiresAt = NULL, fence = fence + 1,
         completedAt = ?, updatedAt = ? WHERE executionId = ? AND userId = ?
         AND state IN ('presented', 'outcome_unknown')`,
          )
          .run(now, now, executionId, userId);
        this.sqlite
          .prepare(
            `UPDATE executionNotification SET state = 'superseded'
           WHERE executionId = ? AND userId = ? AND state = 'pending'`,
          )
          .run(executionId, userId);
        return { changed: true, revision: expectedRevision + 1 };
      })
      .immediate();
  }

  createPresented(attempt: PresentedExecutionAttempt): void {
    this.sqlite
      .prepare(
        `INSERT INTO executionMutationAttempt (
          attemptId, operation, userId, executionId, executionRevision, nodeId,
          workflowId, workflowVersion, workflowDigest, continuationDigest, continuationFacts,
          state, response, createdAt, updatedAt
        ) VALUES (?, 'step', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'presented', ?, ?, ?)`,
      )
      .run(
        attempt.attemptId,
        attempt.userId,
        attempt.executionId,
        attempt.executionRevision,
        attempt.nodeId,
        attempt.workflowId,
        attempt.workflowVersion,
        attempt.workflowDigest,
        attempt.continuationDigest,
        attempt.continuationFacts,
        attempt.response,
        attempt.createdAt,
        attempt.createdAt,
      );
  }

  private definitionIsCurrent(workflowId: string, version: string, revision?: number): boolean {
    // Editors can change a question without bumping the published version.
    const row = this.sqlite
      .prepare(
        "SELECT revision FROM workflow WHERE id = ? AND version = ? AND coalesce(deleted, 0) = 0",
      )
      .get(workflowId, version) as { revision: number } | undefined;
    return row !== undefined && (revision === undefined || row.revision === revision);
  }

  /**
   * Replace the execution's current presentation with `next`: the presented attempt (if any) is
   * marked `superseded` and linked to the new one, which is created in its place. Refuses while
   * an agent is executing the current attempt or its outcome is unknown.
   */
  private supersedePresented(next: PresentedExecutionAttempt): void {
    const current = this.getCurrent(next.executionId, next.userId);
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
      this.sqlite
        .prepare(
          `UPDATE executionMutationAttempt SET state = 'superseded', nextAttemptId = ?,
               completedAt = ?, updatedAt = ? WHERE attemptId = ? AND state = 'presented'`,
        )
        .run(next.attemptId, next.createdAt, next.createdAt, current.attemptId);
    }
    this.createPresented(next);
  }

  ensureCurrentPresented(candidate: PresentedExecutionAttempt): ExecutionAttempt {
    return this.sqlite
      .transaction(() => {
        const current = this.getCurrent(candidate.executionId, candidate.userId);
        if (!current) {
          this.createPresented(candidate);
          const created = this.get(candidate.attemptId);
          if (!created) throw new Error("Created execution attempt was not persisted");
          return created;
        }
        const revisionOnlyStale =
          current.state === "presented" && stepAttemptContinuationMatches(current, candidate);
        if (!revisionOnlyStale || current.executionRevision === candidate.executionRevision) {
          return current;
        }
        const changed = this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt SET executionRevision = ?, updatedAt = ?
             WHERE attemptId = ? AND state = 'presented' AND executionRevision IS ?`,
          )
          .run(
            candidate.executionRevision,
            candidate.createdAt,
            current.attemptId,
            current.executionRevision,
          );
        if (changed.changes !== 1) {
          const authoritative = this.getCurrent(candidate.executionId, candidate.userId);
          if (!authoritative) throw new Error("Current execution attempt disappeared");
          return authoritative;
        }
        return {
          ...current,
          executionRevision: candidate.executionRevision,
          updatedAt: candidate.createdAt,
        };
      })
      .immediate();
  }

  get(attemptId: string): ExecutionAttempt | null {
    const row = this.sqlite
      .prepare("SELECT * FROM executionMutationAttempt WHERE attemptId = ?")
      .get(attemptId) as AttemptRow | undefined;
    return row ? asAttempt(row) : null;
  }

  updatePresentedResponse(
    attemptId: string,
    userId: string,
    response: string,
    now: number,
  ): boolean {
    return (
      this.sqlite
        .prepare(
          `UPDATE executionMutationAttempt SET response = ?, updatedAt = ?
           WHERE attemptId = ? AND userId = ? AND state = 'presented'`,
        )
        .run(response, now, attemptId, userId).changes === 1
    );
  }

  getCurrent(executionId: string, userId: string): ExecutionAttempt | null {
    const row = this.sqlite
      .prepare(
        `SELECT * FROM executionMutationAttempt
         WHERE executionId = ? AND userId = ? AND operation = 'step'
           AND state IN ('presented', 'executing', 'outcome_unknown')
         ORDER BY createdAt DESC LIMIT 1`,
      )
      .get(executionId, userId) as AttemptRow | undefined;
    return row ? asAttempt(row) : null;
  }

  claim(
    input: Parameters<IDataRepository["claimExecutionAttempt"]>[0],
  ): ExecutionAttemptClaimResult {
    return this.sqlite
      .transaction((): ExecutionAttemptClaimResult => {
        const row = input.replacement
          ? presentedStepAttempt(input.replacement)
          : (this.sqlite
              .prepare("SELECT * FROM executionMutationAttempt WHERE attemptId = ?")
              .get(input.attemptId) as AttemptRow | undefined);
        if (
          !row ||
          row.attemptId !== input.attemptId ||
          row.operation !== "step" ||
          row.userId !== input.userId
        )
          return { kind: "invalid" };
        if (row.executionId !== input.executionId) return { kind: "stale" };
        if (row.state === "superseded") return { kind: "stale" };
        if (row.inputFingerprint !== null && row.inputFingerprint !== input.inputFingerprint) {
          return { kind: "conflict" };
        }
        if (row.state === "completed" && row.response !== null) {
          return { kind: "completed", attempt: asAttempt(row), response: row.response };
        }
        if (row.state === "outcome_unknown") {
          if (
            row.executionRevision !== input.executionRevision ||
            row.nodeId !== input.nodeId ||
            row.workflowId !== input.workflowId
          )
            return { kind: "stale" };
        } else if (!stepAttemptBindingMatches(row, input)) return { kind: "stale" };
        const retry = input.retryUnknown;
        const retrying = row.state === "outcome_unknown" && retry !== undefined;
        if (row.state === "outcome_unknown" && !retrying)
          return { kind: "outcome_unknown", attempt: asAttempt(row) };
        if (row.state === "executing") return { kind: "processing", attempt: asAttempt(row) };

        const execution = this.sqlite
          .prepare(
            `SELECT 1 FROM workflowExecution WHERE executionId = ? AND userId = ?
           AND state IN ('running', 'waiting') AND revision = ? AND currentNodeId = ?
           AND ${NO_OTHER_HOLD}${input.gate ? " AND context = ?" : ""}`,
          )
          .get(
            input.executionId,
            input.userId,
            input.executionRevision,
            input.nodeId,
            input.gate?.lockId ?? null,
            input.nodeId,
            ...(input.gate ? [JSON.stringify(input.gate.context)] : []),
          );
        // Validate the definition read by the executor at admission. An earlier presentation
        // can still be compatible after a version change and acknowledgement.
        if (
          !execution ||
          !this.definitionIsCurrent(
            input.workflowId,
            input.expectedWorkflowVersion ?? row.workflowVersion,
            input.expectedWorkflowRevision,
          )
        )
          return { kind: "stale" };
        if (retrying) {
          const expected = executionRowFields(retry.expectedExecution);
          const snapshot = this.sqlite
            .prepare(
              `SELECT 1 FROM workflowExecution
            WHERE executionId = ? AND userId = ? AND state = ? AND waitingForInputNodeId IS ? AND context = ?`,
            )
            .get(
              input.executionId,
              input.userId,
              expected.state,
              expected.waitingForInputNodeId,
              expected.context,
            );
          if (!snapshot) return { kind: "stale" };
          const workflow = this.sqlite
            .prepare(
              "SELECT graph, updatedAt FROM workflow WHERE id = ? AND coalesce(deleted, 0) = 0",
            )
            .get(input.workflowId) as { graph: string; updatedAt: number } | undefined;
          if (
            !workflow ||
            workflow.updatedAt >= row.createdAt ||
            row.workflowDigest !== retry.workflowDigest ||
            row.fence !== retry.fence ||
            row.inputFingerprint === null ||
            row.ownerId !== null ||
            row.leaseExpiresAt !== null
          )
            return { kind: "outcome_unknown", attempt: asAttempt(row) };
          try {
            if (
              createHash("sha256")
                .update(canonicalJson(JSON.parse(workflow.graph)))
                .digest("hex") !== retry.workflowDigest
            )
              return { kind: "outcome_unknown", attempt: asAttempt(row) };
          } catch {
            return { kind: "outcome_unknown", attempt: asAttempt(row) };
          }
        }
        if (input.replacement) this.supersedePresented(input.replacement);
        const fence = row.fence + 1;
        const result = this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt
           SET state = 'executing', inputFingerprint = ?, ownerId = ?, fence = ?,
               heartbeatAt = ?, leaseExpiresAt = ?, updatedAt = ?
           WHERE attemptId = ? AND state = ? AND fence = ?`,
          )
          .run(
            input.inputFingerprint,
            input.ownerId,
            fence,
            input.now,
            input.now + input.leaseMs,
            input.now,
            input.attemptId,
            retrying ? "outcome_unknown" : "presented",
            row.fence,
          );
        if (result.changes !== 1) return { kind: "processing", attempt: asAttempt(row) };
        return {
          kind: "claimed",
          fence,
          attempt: asAttempt({
            ...row,
            state: "executing",
            inputFingerprint: input.inputFingerprint,
            ownerId: input.ownerId,
            fence,
            heartbeatAt: input.now,
            leaseExpiresAt: input.now + input.leaseMs,
            updatedAt: input.now,
          }),
        };
      })
      .immediate();
  }

  heartbeat(
    attemptId: string,
    ownerId: string,
    fence: number,
    now: number,
    leaseMs: number,
  ): boolean {
    return (
      this.sqlite
        .prepare(
          `UPDATE executionMutationAttempt SET heartbeatAt = ?, leaseExpiresAt = ?, updatedAt = ?
           WHERE attemptId = ? AND state = 'executing' AND ownerId = ? AND fence = ?`,
        )
        .run(now, now + leaseMs, now, attemptId, ownerId, fence).changes === 1
    );
  }

  /**
   * Move a paused execution to a node it can resume from and retire the attempt it was holding.
   * One transaction, guarded on the execution exactly as a step completion is: the caller's read of
   * the execution must still be what is stored, or the move is refused rather than applied to a
   * state the caller never saw. An attempt that is being executed, or whose outcome is unknown, is
   * refused too — recovery must not race a caller that may still commit.
   *
   * The retired attempt is marked superseded and linked to the fresh one installed for the target in
   * the same transaction, so the run always holds an attempt. Rendering that attempt's text happens
   * afterwards through the ordinary presentation path; if it never happens, the run is still usable
   * from the attempt written here.
   */
  recoverToNode(input: RecoverExecutionToNodeInput): RecoverExecutionToNodeResult {
    return this.sqlite
      .transaction((): RecoverExecutionToNodeResult => {
        const current = this.getCurrent(input.execution.executionId, input.execution.userId);
        if (current && current.state !== "presented") return "attempt_in_progress";
        if (
          !this.definitionIsCurrent(
            input.nextAttempt.workflowId,
            input.nextAttempt.workflowVersion,
            input.expectedWorkflowRevision,
          )
        )
          return "execution_changed";

        const execution = executionRowFields(input.execution);
        const expected = executionRowFields(input.expectedExecution);
        const now = Date.now();
        const update = this.tracked(input.execution.executionId, () =>
          this.sqlite
            .prepare(
              `UPDATE workflowExecution SET state = ?, currentNodeId = ?, waitingForInputNodeId = ?,
               context = ?, visits = ?, gateWaiting = ?, awaitingUser = NULL, updatedAt = ?,
               lastActivityAt = ${STORED_TASK_ACTIVITY_SQL}, revision = revision + 1
             WHERE executionId = ? AND revision = ? AND state = ?
               AND currentNodeId IS ? AND waitingForInputNodeId IS ? AND context = ? AND ${NO_OTHER_HOLD}`,
            )
            .run(
              execution.state,
              execution.currentNodeId,
              execution.waitingForInputNodeId,
              execution.context,
              execution.visits,
              execution.gateWaiting,
              now,
              execution.lastActivityAt,
              execution.lastActivityAt,
              input.execution.executionId,
              input.expectedExecution.revision,
              expected.state,
              expected.currentNodeId,
              expected.waitingForInputNodeId,
              expected.context,
              input.gateLockId ?? null,
              execution.currentNodeId,
            ),
        );
        if (update.changes !== 1) return "execution_changed";
        this.enqueueNotification(input.execution.executionId);

        if (current) {
          this.sqlite
            .prepare(
              `UPDATE executionMutationAttempt SET state = 'superseded', nextAttemptId = ?,
                 completedAt = ?, updatedAt = ? WHERE attemptId = ? AND state = 'presented'`,
            )
            .run(input.nextAttempt.attemptId, now, now, current.attemptId);
        }
        this.createPresented(input.nextAttempt);
        return "recovered";
      })
      .immediate();
  }

  complete(input: CompleteExecutionAttemptInput): boolean {
    const nextRevision = input.execution.revision + 1;
    const completedTransaction = this.sqlite
      .transaction(() => {
        const current = this.sqlite
          .prepare(
            `SELECT executionRevision FROM executionMutationAttempt
           WHERE attemptId = ? AND state = 'executing' AND ownerId = ? AND fence = ?`,
          )
          .get(input.attemptId, input.ownerId, input.fence) as
          { executionRevision: number } | undefined;
        if (!current) return false;

        const execution = executionRowFields(input.execution);
        const expectedExecution = executionRowFields(input.expectedExecution);
        const noteChanged = input.execution.note !== input.expectedExecution.note;
        const update = this.tracked(input.execution.executionId, () =>
          this.sqlite
            .prepare(
              `UPDATE workflowExecution SET state = ?, stopReason = ?, currentNodeId = ?, waitingForInputNodeId = ?,
             context = ?, visits = ?, note = CASE WHEN ? = 1 THEN ? ELSE note END,
             gateWaiting = ?, awaitingUser = CASE
               WHEN ? = 0 OR ? IN ('completed', 'failed') THEN NULL
               WHEN json_valid(awaitingUser) = 0 THEN NULL
               WHEN json_extract(awaitingUser, '$.nodeId') IS ? THEN awaitingUser
               ELSE NULL END, updatedAt = ?, completedAt = ?,
             lastActivityAt = ${STORED_TASK_ACTIVITY_SQL}, revision = revision + 1
           WHERE executionId = ? AND revision = ? AND state = ?
             AND currentNodeId IS ? AND waitingForInputNodeId IS ? AND context = ?
             AND (? = 0 OR note IS ?)`,
            )
            .run(
              execution.state,
              execution.stopReason,
              execution.currentNodeId,
              execution.waitingForInputNodeId,
              execution.context,
              execution.visits,
              noteChanged ? 1 : 0,
              execution.note,
              execution.gateWaiting,
              input.answeredByUser ? 1 : 0,
              execution.state,
              execution.currentNodeId,
              execution.updatedAt,
              execution.completedAt,
              execution.lastActivityAt,
              execution.lastActivityAt,
              input.execution.executionId,
              input.execution.revision,
              expectedExecution.state,
              expectedExecution.currentNodeId,
              expectedExecution.waitingForInputNodeId,
              expectedExecution.context,
              noteChanged ? 1 : 0,
              expectedExecution.note,
            ),
        );
        if (update.changes !== 1) return false;
        this.enqueueNotification(input.execution.executionId);
        const now = Date.now();
        const completed = this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt SET state = 'completed', response = ?, nextAttemptId = ?,
             ownerId = NULL, heartbeatAt = NULL, leaseExpiresAt = NULL, completedAt = ?, updatedAt = ?
           WHERE attemptId = ? AND state = 'executing' AND ownerId = ? AND fence = ?
             AND inputFingerprint = ?`,
          )
          .run(
            input.response,
            input.nextAttempt?.attemptId ?? null,
            now,
            now,
            input.attemptId,
            input.ownerId,
            input.fence,
            input.inputFingerprint,
          );
        if (completed.changes !== 1) throw new Error("Attempt ownership changed during completion");
        // An internal claim used by a person's answer replaces the agent's presentation before
        // dispatch. Link that superseded presentation directly to the final next step as before.
        this.sqlite
          .prepare(
            `UPDATE executionMutationAttempt SET nextAttemptId = ? WHERE executionId = ?
           AND userId = ? AND state = 'superseded' AND nextAttemptId = ?`,
          )
          .run(
            input.nextAttempt?.attemptId ?? null,
            input.execution.executionId,
            input.execution.userId,
            input.attemptId,
          );
        if (input.nextAttempt) {
          const next = { ...input.nextAttempt, executionRevision: nextRevision };
          this.createPresented(next);
        }
        return true;
      })
      .immediate();
    if (completedTransaction) input.execution.revision = nextRevision;
    return completedTransaction;
  }

  markOutcomeUnknown(attemptId: string, ownerId: string, fence: number, now: number): boolean {
    return (
      this.sqlite
        .prepare(
          `UPDATE executionMutationAttempt SET state = 'outcome_unknown', response = NULL,
             ownerId = NULL, heartbeatAt = NULL, leaseExpiresAt = NULL, updatedAt = ?
           WHERE attemptId = ? AND state = 'executing' AND ownerId = ? AND fence = ?`,
        )
        .run(now, attemptId, ownerId, fence).changes === 1
    );
  }

  reconcileExpired(now: number): ReconciledExecutionAttemptCounts {
    const rows = this.sqlite
      .prepare(
        `UPDATE executionMutationAttempt SET state = 'outcome_unknown', response = NULL,
           ownerId = NULL, heartbeatAt = NULL, leaseExpiresAt = NULL, updatedAt = ?
         WHERE state = 'executing' AND leaseExpiresAt < ?
         RETURNING operation`,
      )
      .all(now, now) as Array<{ operation: "start" | "step" }>;
    return rows.reduce<ReconciledExecutionAttemptCounts>(
      (counts, row) => ({ ...counts, [row.operation]: counts[row.operation] + 1 }),
      { start: 0, step: 0 },
    );
  }

  cleanup(now: number): number {
    return this.sqlite
      .transaction(() => {
        let removed = this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt
           WHERE operation = 'step' AND state IN ('completed', 'superseded') AND completedAt < ?`,
          )
          .run(now - STEP_RECEIPT_TTL_MS).changes;
        removed += this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt WHERE attemptId IN (
             SELECT attemptId FROM (
               SELECT attemptId, row_number() OVER (
                 PARTITION BY executionId ORDER BY completedAt DESC, attemptId DESC
               ) AS position
               FROM executionMutationAttempt
               WHERE operation = 'step' AND state IN ('completed', 'superseded')
             ) WHERE position > ?
           )`,
          )
          .run(STEP_RECEIPT_LIMIT).changes;
        removed += this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt
             WHERE operation = 'start' AND state = 'presented' AND expiresAt <= ?`,
          )
          .run(now).changes;
        removed += this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt
             WHERE operation = 'start' AND state = 'completed' AND completedAt < ?`,
          )
          .run(now - STEP_RECEIPT_TTL_MS).changes;
        removed += this.sqlite
          .prepare(
            `DELETE FROM executionMutationAttempt WHERE attemptId IN (
             SELECT attemptId FROM (
               SELECT attemptId, row_number() OVER (
                 PARTITION BY userId ORDER BY completedAt DESC, attemptId DESC
               ) AS position
               FROM executionMutationAttempt
               WHERE operation = 'start' AND state = 'completed'
             ) WHERE position > ?
           )`,
          )
          .run(START_RECEIPT_LIMIT).changes;
        return removed;
      })
      .immediate();
  }
}
