import { transactionAudit, type AuditStore } from "./audit-repository.js";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { withSqliteWrite } from "../sqlite-write.js";
import { migrateWorkflowGraph } from "@mcp-moira/workflow-engine/migration";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../schema.js";
import { recomputeGateWaiting, storedGraphNodes } from "../gate-waiting.js";
import { recordExecutionsDeleted } from "../execution-change.js";
import { recordWorkflowRevision } from "../workflow-history.js";
import { RevisionRepository, REVISION_ENTITY_TYPES } from "./revision-repository.js";
import type { ManagedResourceState } from "../../services/managed-resource-reconciler.js";
import { AuditAction } from "../../audit/actions.js";
import { workflowReconciliationInstruction } from "../../workflow-reconciliation-instruction.js";

export interface ManagedWorkflowContent {
  graph: Record<string, unknown>;
  visibility: "public" | "private";
}

export type ManagedWorkflowState = ManagedResourceState<ManagedWorkflowContent>;

export interface ManagedWorkflowBaselineRecord {
  owner: string;
  slug: string;
  state: ManagedWorkflowState;
  sourceVersion: string | null;
}

export interface WorkflowReconciliationConflictRecord {
  owner: string;
  slug: string;
  currentWorkflowId: string | null;
  currentWorkflowSlug: string | null;
  previousManagedSlug: string | null;
  classification: string;
  previous: ManagedWorkflowState | null;
  current: ManagedWorkflowState;
  incoming: ManagedWorkflowState;
  instruction: string;
  revision: string;
  candidateRefs: { previous: string | null; current: string; incoming: string };
  recoveryLocation: string;
}

export type WorkflowReconciliationSelection = "current" | "incoming" | "previous";

export interface WorkflowReconciliationResolutionRecord {
  owner: string;
  slug: string;
  incomingDigest: string;
  resultDigest: string;
  selection: WorkflowReconciliationSelection;
  merged: boolean;
  rationale: string;
  residualDelta: string[];
  actorId: string | null;
  source: string;
  createdAt: number;
}

export interface PersistedWorkflowRow {
  id: string;
  owner: string;
  slug: string;
  graph: Record<string, unknown>;
  visibility: "public" | "private";
  deleted: boolean;
}

export interface WorkflowApplyOperation {
  owner: string;
  slug: string;
  workflowId?: string;
  state: ManagedWorkflowState;
  validation?: { isValid: boolean; errors: string[] };
}

export interface WorkflowStatePrecondition {
  owner: string;
  slug: string;
  lookupSlugs: string[];
  workflowId?: string;
  expected: ManagedWorkflowState;
}

export interface WorkflowConflictPrecondition {
  owner: string;
  slug: string;
  revision: string;
}

export interface ManagedWorkflowBaselinePrecondition {
  owner: string;
  slug: string;
  lookupSlugs: string[];
  expected: ManagedWorkflowBaselineRecord | null;
}

export interface BaselineApplyOperation {
  owner: string;
  slug: string;
  previousSlug?: string;
  state: ManagedWorkflowState;
  sourceVersion: string | null;
}

export interface ConflictApplyOperation {
  owner: string;
  slug: string;
  previousSlug?: string;
  currentWorkflowId?: string;
  currentWorkflowSlug?: string;
  classification: string;
  previous: ManagedWorkflowState | null;
  current: ManagedWorkflowState;
  incoming: ManagedWorkflowState;
  instruction: string;
}

export interface WorkflowReconciliationApplyPlan {
  preconditions: WorkflowStatePrecondition[];
  conflictPreconditions: WorkflowConflictPrecondition[];
  baselinePreconditions: ManagedWorkflowBaselinePrecondition[];
  workflows: WorkflowApplyOperation[];
  baselines: BaselineApplyOperation[];
  conflicts: ConflictApplyOperation[];
  clearConflicts: Array<{ owner: string; slug: string; previousSlug?: string }>;
  resolutionAudits?: Array<{
    owner: string;
    slug: string;
    actorId?: string;
    source: string;
    selection: "current" | "incoming" | "previous";
    merged: boolean;
  }>;
  resolutions?: WorkflowReconciliationResolutionRecord[];
}

export const WORKFLOW_RECONCILIATION_STALE_ERROR_CODE = "MANAGED_WORKFLOW_RECONCILIATION_STALE";

export class WorkflowReconciliationStaleError extends Error {
  readonly code = WORKFLOW_RECONCILIATION_STALE_ERROR_CODE;

  constructor(
    public readonly owner: string,
    public readonly slug: string,
  ) {
    super(
      `${WORKFLOW_RECONCILIATION_STALE_ERROR_CODE}: ${owner}/${slug} changed after reconciliation evidence was captured; rerun catalog reconciliation before resolving it`,
    );
    this.name = "WorkflowReconciliationStaleError";
  }
}

const candidateRef = (owner: string, slug: string, candidate: string): string =>
  `database:workflow-reconciliation:${encodeURIComponent(owner)}/${encodeURIComponent(slug)}#${candidate}`;

const recoveryLocation = (owner: string, slug: string): string =>
  `database:workflow-reconciliation:${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`;

export function parseManagedWorkflowState(value: unknown, context: string): ManagedWorkflowState {
  try {
    const parsed = (typeof value === "string" ? JSON.parse(value) : value) as ManagedWorkflowState;
    if (
      !parsed ||
      (parsed.lifecycle !== "absent" &&
        parsed.lifecycle !== "deleted" &&
        parsed.lifecycle !== "present") ||
      (parsed.lifecycle !== "absent" &&
        (!parsed.content ||
          parsed.content.graph === null ||
          Array.isArray(parsed.content.graph) ||
          typeof parsed.content.graph !== "object" ||
          (parsed.content.visibility !== "public" && parsed.content.visibility !== "private")))
    ) {
      throw new Error("invalid state shape");
    }
    if (parsed.lifecycle === "absent") return parsed;
    return {
      ...parsed,
      content: {
        ...parsed.content,
        graph: migrateWorkflowGraph(parsed.content.graph as Record<string, unknown>).graph,
      },
    };
  } catch (error) {
    throw new Error(
      `Malformed ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function canonicalizeManagedWorkflowValue(value: unknown, depth = 0): unknown {
  if (Array.isArray(value))
    return value.map((item) => canonicalizeManagedWorkflowValue(item, depth + 1));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (
      depth === 0 &&
      ["id", "slug", "owner", "visibility", "previousSlugs", "createdAt", "updatedAt"].includes(key)
    ) {
      continue;
    }
    result[key] = canonicalizeManagedWorkflowValue(record[key], depth + 1);
  }
  return result;
}

/** Canonical exact identity used by equality, stale checks and staged artifacts. */
export function managedWorkflowStateDigest(state: ManagedWorkflowState): string {
  const canonical =
    state.lifecycle === "absent"
      ? state
      : {
          lifecycle: state.lifecycle,
          content: {
            visibility: state.content.visibility,
            graph: canonicalizeManagedWorkflowValue(state.content.graph),
          },
        };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function managedWorkflowStatesEqual(
  left: ManagedWorkflowState,
  right: ManagedWorkflowState,
): boolean {
  if (left.lifecycle !== right.lifecycle) return false;
  if (left.lifecycle === "absent" || right.lifecycle === "absent") return true;
  return (
    left.content.visibility === right.content.visibility &&
    JSON.stringify(canonicalizeManagedWorkflowValue(left.content.graph)) ===
      JSON.stringify(canonicalizeManagedWorkflowValue(right.content.graph))
  );
}

interface PersistedConflictRow {
  ownerId: string;
  slug: string;
  currentWorkflowId: string | null;
  currentWorkflowSlug: string | null;
  previousManagedSlug: string | null;
  classification: string;
  previousState: string | null;
  currentState: string;
  incomingState: string;
  instruction: string;
}

export function workflowReconciliationConflictRevision(input: {
  owner: string;
  slug: string;
  currentWorkflowId?: string | null;
  currentWorkflowSlug?: string | null;
  previousManagedSlug?: string | null;
  classification: string;
  previous: ManagedWorkflowState | null;
  current: ManagedWorkflowState;
  incoming: ManagedWorkflowState;
  instruction: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.owner,
        input.slug,
        input.currentWorkflowId ?? null,
        input.currentWorkflowSlug ?? null,
        input.previousManagedSlug ?? null,
        input.classification,
        input.previous,
        input.current,
        input.incoming,
        input.instruction,
      ]),
    )
    .digest("hex");
}

function toConflictRecord(row: PersistedConflictRow): WorkflowReconciliationConflictRecord {
  const previous =
    row.previousState === null
      ? null
      : parseManagedWorkflowState(
          row.previousState,
          `workflow reconciliation previous candidate ${row.ownerId}/${row.slug}`,
        );
  const current = parseManagedWorkflowState(
    row.currentState,
    `workflow reconciliation current candidate ${row.ownerId}/${row.slug}`,
  );
  const incoming = parseManagedWorkflowState(
    row.incomingState,
    `workflow reconciliation incoming candidate ${row.ownerId}/${row.slug}`,
  );
  return {
    owner: row.ownerId,
    slug: row.slug,
    currentWorkflowId: row.currentWorkflowId,
    currentWorkflowSlug: row.currentWorkflowSlug,
    previousManagedSlug: row.previousManagedSlug,
    classification: row.classification,
    previous,
    current,
    incoming,
    instruction: row.instruction,
    revision: workflowReconciliationConflictRevision({
      owner: row.ownerId,
      slug: row.slug,
      currentWorkflowId: row.currentWorkflowId,
      currentWorkflowSlug: row.currentWorkflowSlug,
      previousManagedSlug: row.previousManagedSlug,
      classification: row.classification,
      previous,
      current,
      incoming,
      instruction: row.instruction,
    }),
    candidateRefs: {
      previous: row.previousState === null ? null : candidateRef(row.ownerId, row.slug, "previous"),
      current: candidateRef(row.ownerId, row.slug, "current"),
      incoming: candidateRef(row.ownerId, row.slug, "incoming"),
    },
    recoveryLocation: recoveryLocation(row.ownerId, row.slug),
  };
}

/** Synchronous persistence boundary used by the catalog executor. */
/** A paused run and the continuation its presented attempt is bound to. */
export interface PausedRunBinding {
  executionId: string;
  nodeId: string;
  continuationDigest: string | null;
}

export class WorkflowReconciliationRepository {
  constructor(
    private sqlite: Database.Database,
    private readonly journal: Pick<AuditStore, "logInTransaction"> = transactionAudit,
  ) {}

  listBaselines(): ManagedWorkflowBaselineRecord[] {
    const rows = this.sqlite
      .prepare("SELECT ownerId, slug, state, sourceVersion FROM managedWorkflowBaseline")
      .all() as Array<{
      ownerId: string;
      slug: string;
      state: string;
      sourceVersion: string | null;
    }>;
    return rows.map((row) => ({
      owner: row.ownerId,
      slug: row.slug,
      state: parseManagedWorkflowState(
        row.state,
        `managed workflow baseline ${row.ownerId}/${row.slug}`,
      ),
      sourceVersion: row.sourceVersion,
    }));
  }

  findWorkflow(owner: string, slugs: string[]): PersistedWorkflowRow | null {
    if (slugs.length === 0) return null;
    const placeholders = slugs.map(() => "?").join(", ");
    const rows = this.sqlite
      .prepare(
        `SELECT id, userId, slug, graph, visibility, deleted
         FROM workflow WHERE userId = ? AND slug IN (${placeholders})`,
      )
      .all(owner, ...slugs) as Array<{
      id: string;
      userId: string;
      slug: string;
      graph: string;
      visibility: string;
      deleted: number;
    }>;
    if (rows.length > 1) {
      throw new Error(
        `${owner}/${slugs[0]} matches more than one current catalog identity: ${rows
          .map((row) => row.slug)
          .join(", ")}`,
      );
    }
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      owner: row.userId,
      slug: row.slug,
      graph: migrateWorkflowGraph(JSON.parse(row.graph) as Record<string, unknown>).graph,
      visibility: row.visibility === "public" ? "public" : "private",
      deleted: Boolean(row.deleted),
    };
  }

  /**
   * Paused runs of one workflow, with what each one's presented attempt is bound to. Used before a
   * catalog update is applied, to say which of them the incoming definition would invalidate.
   *
   * A run qualifies when it is running, waiting on the node it is currently at, and holding a
   * presented attempt — the exact state a deploy can break. Attempts written before the continuation
   * binding existed carry no digest; they are returned with `null`, because they are already
   * unusable and an operator is better served by seeing them than by their silent omission.
   */
  listPausedRuns(workflowId: string): PausedRunBinding[] {
    return this.sqlite
      .prepare(
        `SELECT e.executionId AS executionId, e.waitingForInputNodeId AS nodeId,
                a.continuationDigest AS continuationDigest
         FROM workflowExecution e
         JOIN executionMutationAttempt a ON a.executionId = e.executionId
         WHERE e.workflowId = ? AND e.state = 'running'
           AND e.waitingForInputNodeId IS NOT NULL
           AND e.waitingForInputNodeId = e.currentNodeId
           AND a.operation = 'step' AND a.state = 'presented'`,
      )
      .all(workflowId) as PausedRunBinding[];
  }

  listConflicts(): WorkflowReconciliationConflictRecord[] {
    const rows = this.sqlite
      .prepare(
        `SELECT ownerId, slug, currentWorkflowId, currentWorkflowSlug, previousManagedSlug, classification,
                previousState, currentState, incomingState, instruction
         FROM workflowReconciliationConflict ORDER BY ownerId, slug`,
      )
      .all() as PersistedConflictRow[];
    return rows.map(toConflictRecord);
  }

  findConflict(owner: string, slug: string): WorkflowReconciliationConflictRecord | null {
    const row = this.sqlite
      .prepare(
        `SELECT ownerId, slug, currentWorkflowId, currentWorkflowSlug, previousManagedSlug, classification,
                previousState, currentState, incomingState, instruction
         FROM workflowReconciliationConflict WHERE ownerId = ? AND slug = ?`,
      )
      .get(owner, slug) as PersistedConflictRow | undefined;
    return row ? toConflictRecord(row) : null;
  }

  findResolution(owner: string, slug: string): WorkflowReconciliationResolutionRecord | null {
    const row = this.sqlite
      .prepare(
        `SELECT ownerId, slug, incomingDigest, resultDigest, selection, merged, rationale,
                residualDelta, actorId, source, createdAt
         FROM workflowReconciliationResolution WHERE ownerId = ? AND slug = ?`,
      )
      .get(owner, slug) as
      | {
          ownerId: string;
          slug: string;
          incomingDigest: string;
          resultDigest: string;
          selection: WorkflowReconciliationSelection;
          merged: number;
          rationale: string;
          residualDelta: string;
          actorId: string | null;
          source: string;
          createdAt: number;
        }
      | undefined;
    if (!row) return null;
    return {
      owner: row.ownerId,
      slug: row.slug,
      incomingDigest: row.incomingDigest,
      resultDigest: row.resultDigest,
      selection: row.selection,
      merged: Boolean(row.merged),
      rationale: row.rationale,
      residualDelta: JSON.parse(row.residualDelta) as string[],
      actorId: row.actorId,
      source: row.source,
      createdAt: row.createdAt,
    };
  }

  listConflictSummaries(): WorkflowReconciliationConflictSummary[] {
    const rows = this.sqlite
      .prepare(
        `SELECT ownerId, slug, classification, previousState IS NOT NULL AS hasPrevious, instruction
         FROM workflowReconciliationConflict ORDER BY ownerId, slug`,
      )
      .all() as Array<{
      ownerId: string;
      slug: string;
      classification: string;
      hasPrevious: number;
      instruction: string;
    }>;
    return rows.map((row) => ({
      owner: row.ownerId,
      slug: row.slug,
      classification: row.classification,
      instruction: row.instruction,
      candidateRefs: {
        previous: row.hasPrevious ? candidateRef(row.ownerId, row.slug, "previous") : null,
        current: candidateRef(row.ownerId, row.slug, "current"),
        incoming: candidateRef(row.ownerId, row.slug, "incoming"),
      },
      recoveryLocation: recoveryLocation(row.ownerId, row.slug),
    }));
  }

  apply(plan: WorkflowReconciliationApplyPlan): Promise<void> {
    return withSqliteWrite(() => {
      this.assertConflictPreconditions(plan.conflictPreconditions);
      this.assertBaselinePreconditions(plan.baselinePreconditions);
      this.assertPreconditions(plan.preconditions);
      const now = Date.now();
      for (const operation of plan.workflows) {
        const actorId =
          plan.resolutionAudits?.find(
            (resolution) =>
              resolution.owner === operation.owner && resolution.slug === operation.slug,
          )?.actorId ?? null;
        this.applyWorkflow(operation, now, actorId);
      }
      for (const baseline of plan.baselines) {
        if (baseline.previousSlug && baseline.previousSlug !== baseline.slug) {
          this.sqlite
            .prepare("DELETE FROM managedWorkflowBaseline WHERE ownerId = ? AND slug = ?")
            .run(baseline.owner, baseline.previousSlug);
        }
        this.sqlite
          .prepare(
            `INSERT INTO managedWorkflowBaseline (ownerId, slug, state, sourceVersion, updatedAt)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(ownerId, slug) DO UPDATE SET
               state = excluded.state,
               sourceVersion = excluded.sourceVersion,
               updatedAt = excluded.updatedAt`,
          )
          .run(
            baseline.owner,
            baseline.slug,
            JSON.stringify(baseline.state),
            baseline.sourceVersion,
            now,
          );
      }
      for (const target of plan.clearConflicts) {
        this.sqlite
          .prepare("DELETE FROM workflowReconciliationConflict WHERE ownerId = ? AND slug = ?")
          .run(target.owner, target.slug);
        if (target.previousSlug && target.previousSlug !== target.slug) {
          this.sqlite
            .prepare("DELETE FROM workflowReconciliationConflict WHERE ownerId = ? AND slug = ?")
            .run(target.owner, target.previousSlug);
        }
      }
      for (const conflict of plan.conflicts) {
        if (conflict.previousSlug && conflict.previousSlug !== conflict.slug) {
          this.sqlite
            .prepare("DELETE FROM workflowReconciliationConflict WHERE ownerId = ? AND slug = ?")
            .run(conflict.owner, conflict.previousSlug);
        }
        this.sqlite
          .prepare(
            `INSERT INTO workflowReconciliationConflict
              (ownerId, slug, currentWorkflowId, currentWorkflowSlug, previousManagedSlug,
               classification, previousState, currentState, incomingState, instruction, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(ownerId, slug) DO UPDATE SET
               currentWorkflowId = excluded.currentWorkflowId,
               currentWorkflowSlug = excluded.currentWorkflowSlug,
               previousManagedSlug = excluded.previousManagedSlug,
               classification = excluded.classification,
               previousState = excluded.previousState,
               currentState = excluded.currentState,
               incomingState = excluded.incomingState,
               instruction = excluded.instruction,
               updatedAt = excluded.updatedAt`,
          )
          .run(
            conflict.owner,
            conflict.slug,
            conflict.currentWorkflowId ?? null,
            conflict.currentWorkflowSlug ?? null,
            conflict.previousSlug ?? null,
            conflict.classification,
            conflict.previous === null ? null : JSON.stringify(conflict.previous),
            JSON.stringify(conflict.current),
            JSON.stringify(conflict.incoming),
            conflict.instruction,
            now,
            now,
          );
      }
      for (const resolution of plan.resolutionAudits ?? []) {
        this.journal.logInTransaction(drizzle(this.sqlite, { schema }), {
          userId: resolution.actorId ?? undefined,
          action: AuditAction.WORKFLOW_RECONCILIATION_RESOLVE,
          resource: "workflow-reconciliation",
          resourceId: `${resolution.owner}/${resolution.slug}`,
          source: resolution.source,
          metadata: JSON.stringify({ selection: resolution.selection, merged: resolution.merged }),
        });
      }
      for (const resolution of plan.resolutions ?? []) {
        this.sqlite
          .prepare(
            `INSERT INTO workflowReconciliationResolution
              (ownerId, slug, incomingDigest, resultDigest, selection, merged, rationale,
               residualDelta, actorId, source, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(ownerId, slug) DO UPDATE SET
               incomingDigest = excluded.incomingDigest,
               resultDigest = excluded.resultDigest,
               selection = excluded.selection,
               merged = excluded.merged,
               rationale = excluded.rationale,
               residualDelta = excluded.residualDelta,
               actorId = excluded.actorId,
               source = excluded.source,
               createdAt = excluded.createdAt`,
          )
          .run(
            resolution.owner,
            resolution.slug,
            resolution.incomingDigest,
            resolution.resultDigest,
            resolution.selection,
            resolution.merged ? 1 : 0,
            resolution.rationale,
            JSON.stringify(resolution.residualDelta),
            resolution.actorId,
            resolution.source,
            resolution.createdAt,
          );
      }
    }, this.sqlite);
  }

  private assertConflictPreconditions(preconditions: WorkflowConflictPrecondition[]): void {
    for (const precondition of preconditions) {
      const row = this.sqlite
        .prepare(
          `SELECT ownerId, slug, currentWorkflowId, currentWorkflowSlug, previousManagedSlug, classification,
                  previousState, currentState, incomingState, instruction
           FROM workflowReconciliationConflict WHERE ownerId = ? AND slug = ?`,
        )
        .get(precondition.owner, precondition.slug) as PersistedConflictRow | undefined;
      if (!row || toConflictRecord(row).revision !== precondition.revision) {
        throw new WorkflowReconciliationStaleError(precondition.owner, precondition.slug);
      }
    }
  }

  private assertBaselinePreconditions(preconditions: ManagedWorkflowBaselinePrecondition[]): void {
    for (const precondition of preconditions) {
      const placeholders = precondition.lookupSlugs.map(() => "?").join(", ");
      const rows = this.sqlite
        .prepare(
          `SELECT ownerId, slug, state, sourceVersion
           FROM managedWorkflowBaseline WHERE ownerId = ? AND slug IN (${placeholders})`,
        )
        .all(precondition.owner, ...precondition.lookupSlugs) as Array<{
        ownerId: string;
        slug: string;
        state: string;
        sourceVersion: string | null;
      }>;
      const row = rows.length === 1 ? rows[0] : undefined;
      let matches = precondition.expected === null ? rows.length === 0 : row !== undefined;
      if (matches && row && precondition.expected) {
        try {
          matches =
            row.slug === precondition.expected.slug &&
            row.sourceVersion === precondition.expected.sourceVersion &&
            managedWorkflowStatesEqual(
              parseManagedWorkflowState(
                row.state,
                `managed workflow baseline precondition ${precondition.owner}/${precondition.slug}`,
              ),
              precondition.expected.state,
            );
        } catch {
          matches = false;
        }
      }
      if (!matches) {
        throw new WorkflowReconciliationStaleError(precondition.owner, precondition.slug);
      }
    }
  }

  private assertPreconditions(preconditions: WorkflowStatePrecondition[]): void {
    for (const precondition of preconditions) {
      const placeholders = precondition.lookupSlugs.map(() => "?").join(", ");
      const rows = this.sqlite
        .prepare(
          `SELECT id, userId, slug, graph, visibility, deleted
           FROM workflow WHERE userId = ? AND slug IN (${placeholders})`,
        )
        .all(precondition.owner, ...precondition.lookupSlugs) as Array<{
        id: string;
        userId: string;
        slug: string;
        graph: string;
        visibility: string;
        deleted: number;
      }>;
      const row = rows.length === 1 ? rows[0] : undefined;
      const actual: ManagedWorkflowState = row
        ? {
            lifecycle: row.deleted ? "deleted" : "present",
            content: {
              // Compared in the current schema shape, like every other read of a stored graph.
              graph: migrateWorkflowGraph(JSON.parse(row.graph) as Record<string, unknown>).graph,
              visibility: row.visibility === "public" ? "public" : "private",
            },
          }
        : { lifecycle: "absent" };
      if (
        rows.length > 1 ||
        (precondition.workflowId !== undefined && row?.id !== precondition.workflowId) ||
        !managedWorkflowStatesEqual(actual, precondition.expected)
      ) {
        throw new WorkflowReconciliationStaleError(precondition.owner, precondition.slug);
      }
    }
  }

  /** The definition about to be replaced, read before the UPDATE overwrites it. */
  private previousGraph(workflowId: string): Pick<WorkflowGraph, "nodes"> | null {
    return storedGraphNodes(drizzle(this.sqlite, { schema }), workflowId);
  }

  /** Paused runs whose gate the replaced definition changed are re-decided inside the apply transaction. */
  private recomputeGateWaiting(
    workflowId: string,
    previous: Pick<WorkflowGraph, "nodes"> | null,
    graph: Record<string, unknown>,
  ): void {
    recomputeGateWaiting(
      drizzle(this.sqlite, { schema }),
      workflowId,
      previous,
      graph as unknown as Pick<WorkflowGraph, "nodes">,
    );
  }

  private applyWorkflow(
    operation: WorkflowApplyOperation,
    now: number,
    authorId: string | null,
  ): void {
    const db = drizzle(this.sqlite, { schema });
    const previousDefinition = operation.workflowId
      ? (this.sqlite
          .prepare("SELECT graph FROM workflow WHERE id=? AND userId=?")
          .get(operation.workflowId, operation.owner) as { graph: string } | undefined)
      : undefined;
    if (operation.state.lifecycle === "absent") {
      if (operation.workflowId) {
        // The workflow's runs go with it (cascade): record them as deleted first, in this transaction.
        recordExecutionsDeleted(drizzle(this.sqlite, { schema }), {
          workflowId: operation.workflowId,
        });
        const result = this.sqlite
          .prepare("DELETE FROM workflow WHERE id = ? AND userId = ?")
          .run(operation.workflowId, operation.owner);
        if (result.changes !== 1) {
          throw new Error(`Workflow ${operation.owner}/${operation.slug} changed during apply`);
        }
        new RevisionRepository(db).deleteHistorySync({
          entityType: REVISION_ENTITY_TYPES.workflow,
          entityId: operation.workflowId,
        });
      }
      return;
    }
    if (operation.state.lifecycle === "deleted") {
      if (operation.workflowId) {
        const graph = operation.state.content.graph;
        const previous = this.previousGraph(operation.workflowId);
        const storedGraph = JSON.stringify({ ...graph, id: operation.workflowId });
        const metadata = (graph.metadata ?? {}) as Record<string, unknown>;
        const result = this.sqlite
          .prepare(
            `UPDATE workflow SET slug = ?, name = ?, description = ?, version = ?, graph = ?,
             visibility = ?, deleted = 1, deletedAt = ?, deletedBy = ?, updatedAt = ?,
             revision = revision + 1
             WHERE id = ? AND userId = ?`,
          )
          .run(
            operation.slug,
            String(metadata.name ?? operation.slug),
            metadata.description == null ? null : String(metadata.description),
            String(metadata.version ?? "0.0.0"),
            storedGraph,
            operation.state.content.visibility,
            now,
            operation.owner,
            now,
            operation.workflowId,
            operation.owner,
          );
        if (result.changes !== 1) {
          throw new Error(`Workflow ${operation.owner}/${operation.slug} changed during apply`);
        }
        recordWorkflowRevision(db, {
          id: operation.workflowId,
          graph: storedGraph,
          previousGraph: previousDefinition?.graph,
          authorId,
        });
        this.recomputeGateWaiting(operation.workflowId, previous, graph);
      }
      return;
    }

    const graph = operation.state.content.graph;
    const workflowId = operation.workflowId ?? randomUUID();
    const storedGraph = JSON.stringify({ ...graph, id: workflowId });
    const metadata = (graph.metadata ?? {}) as Record<string, unknown>;
    const validation = operation.validation ?? { isValid: true, errors: [] };
    if (operation.workflowId) {
      const previous = this.previousGraph(operation.workflowId);
      const result = this.sqlite
        .prepare(
          `UPDATE workflow SET slug = ?, name = ?, description = ?, version = ?, graph = ?,
             visibility = ?, deleted = 0, deletedAt = NULL, deletedBy = NULL,
             isValid = ?, validationErrors = ?, validatedAt = ?, updatedAt = ?,
             revision = revision + 1
           WHERE id = ? AND userId = ?`,
        )
        .run(
          operation.slug,
          String(metadata.name ?? operation.slug),
          metadata.description == null ? null : String(metadata.description),
          String(metadata.version ?? "0.0.0"),
          storedGraph,
          operation.state.content.visibility,
          validation.isValid ? 1 : 0,
          JSON.stringify(validation.errors),
          now,
          now,
          workflowId,
          operation.owner,
        );
      if (result.changes !== 1) {
        throw new Error(`Workflow ${operation.owner}/${operation.slug} changed during apply`);
      }
      recordWorkflowRevision(db, {
        id: workflowId,
        graph: storedGraph,
        previousGraph: previousDefinition?.graph,
        authorId,
      });
      this.recomputeGateWaiting(workflowId, previous, graph);
      return;
    }
    this.sqlite
      .prepare(
        `INSERT INTO workflow
          (id, userId, slug, name, description, version, graph, visibility, deleted,
           createdAt, updatedAt, revision, isValid, validationErrors, validatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        workflowId,
        operation.owner,
        operation.slug,
        String(metadata.name ?? operation.slug),
        metadata.description == null ? null : String(metadata.description),
        String(metadata.version ?? "0.0.0"),
        storedGraph,
        operation.state.content.visibility,
        now,
        now,
        validation.isValid ? 1 : 0,
        JSON.stringify(validation.errors),
        now,
      );
    recordWorkflowRevision(db, { id: workflowId, graph: storedGraph, authorId });
  }
}

export const WORKFLOW_RECONCILIATION_ERROR_CODE = "MANAGED_WORKFLOW_RECONCILIATION_REQUIRED";

export interface WorkflowReconciliationStatus {
  status: "ok" | "error";
  code: typeof WORKFLOW_RECONCILIATION_ERROR_CODE;
  conflicts: WorkflowReconciliationConflictRecord[];
}

export type WorkflowReconciliationConflictSummary = Omit<
  WorkflowReconciliationConflictRecord,
  | "previous"
  | "current"
  | "incoming"
  | "currentWorkflowId"
  | "currentWorkflowSlug"
  | "previousManagedSlug"
  | "revision"
>;

export interface WorkflowReconciliationStatusSummary {
  status: "ok" | "error";
  code: typeof WORKFLOW_RECONCILIATION_ERROR_CODE;
  conflicts: WorkflowReconciliationConflictSummary[];
}

// Historical instructions are part of the inspected revision. Refresh the
// guidance only for display, leaving stored evidence and bundle inputs intact.
function withCurrentInstruction<T extends WorkflowReconciliationConflictSummary>(conflict: T) {
  return { ...conflict, instruction: workflowReconciliationInstruction(conflict) };
}

export function getWorkflowReconciliationStatus(
  sqlite: Database.Database,
): WorkflowReconciliationStatus {
  const conflicts = new WorkflowReconciliationRepository(sqlite)
    .listConflicts()
    .map(withCurrentInstruction);
  return {
    status: conflicts.length === 0 ? "ok" : "error",
    code: WORKFLOW_RECONCILIATION_ERROR_CODE,
    conflicts,
  };
}

export function getWorkflowReconciliationStatusSummary(
  sqlite: Database.Database,
): WorkflowReconciliationStatusSummary {
  const conflicts = new WorkflowReconciliationRepository(sqlite)
    .listConflictSummaries()
    .map(withCurrentInstruction);
  return {
    status: conflicts.length === 0 ? "ok" : "error",
    code: WORKFLOW_RECONCILIATION_ERROR_CODE,
    conflicts,
  };
}
