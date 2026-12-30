/**
 * Execution Repository - Domain repository for workflow executions
 * Drizzle ORM queries for execution operations
 */

import { withDrizzleWrite } from "../drizzle-write.js";
import {
  eq,
  ne,
  and,
  or,
  like,
  inArray,
  isNotNull,
  isNull,
  sql,
  desc,
  getTableColumns,
} from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { randomUUID } from "node:crypto";
import { workflowExecution, workflow, user, auditLog, executionLock } from "../schema.js";
import {
  type AuthorizationService,
  visibleRunDefinition,
} from "../../authorization/authorization-service.js";
import type { ExecutionSummary } from "../../types/admin-analytics.js";
import type { ExecutionAwaitingUser, WorkflowExecution } from "@mcp-moira/workflow-engine";
import type * as schema from "../schema.js";
import {
  mapLegacyStatusArray,
  type ExecutionError,
  type LegacyExecutionStatus,
} from "../../types/execution-error.js";
import { executeListQuery, type ListQueryConfig } from "../list-query-builder.js";
import { ConflictError, ValidationError } from "../../errors/index.js";
import { metadataRevision } from "../../utils/metadata-revision.js";
import {
  awaitingUserAfterWrite,
  executionRowFields,
  initialExecutionTags,
  activityAfterTaskIdentityWrite,
} from "../execution-row.js";
import {
  normalizeExecutionTags,
  parseExecutionTags,
  prepareExecutionTagsUpdate,
  type ExecutionTagsMutationResult,
} from "../../types/execution-tags.js";
import {
  normalizeExecutionTaskTitle,
  parseExecutionTaskIdentity,
  type ExecutionTaskTitleMutationResult,
} from "../../types/execution-task-identity.js";
import { executionActivity, parseStoredErrors, parseStoredVisits } from "../execution-activity.js";
import {
  executionManagementFields,
  executionResponseFields,
  type ExecutionManagementHeader,
} from "../../types/execution-management.js";
import { storedJsonValue } from "../sql-json.js";

import { enqueueWaitingNotification } from "../execution-notification.js";
import {
  recordExecutionChange,
  recordExecutionsDeleted,
  trackExecutionChange,
} from "../execution-change.js";
import { hasAllExecutionTags, refusalCount } from "../execution-summary-sql.js";

type ExecutionRow = typeof workflowExecution.$inferSelect;

type ExecutionSummarySort = "createdAt" | "updatedAt";
type ExecutionSort = ExecutionSummarySort | "completedAt";

const EXECUTION_SUMMARY_CONFIG: ListQueryConfig<ExecutionSummarySort> = {
  table: workflowExecution,
  sortableColumns: {
    createdAt: workflowExecution.createdAt,
    updatedAt: workflowExecution.updatedAt,
  },
  defaultSort: { field: "createdAt", order: "desc" },
  tieBreaker: workflowExecution.executionId,
  defaultLimit: 20,
  maxLimit: 100,
};

// Only internal reads can order by completion. The HTTP list forwards its sort key to listSummaries.
const EXECUTION_LIST_CONFIG: ListQueryConfig<ExecutionSort> = {
  ...EXECUTION_SUMMARY_CONFIG,
  sortableColumns: {
    ...EXECUTION_SUMMARY_CONFIG.sortableColumns,
    completedAt: workflowExecution.completedAt,
  },
};

// Drizzle strips column qualifiers in a single-table projection. Keep the outer
// table explicit so the subquery cannot match the lock's own execution ID.
const hasActiveLock = sql<number>`EXISTS (SELECT 1 FROM ${executionLock} l
  WHERE l.executionId = ${workflowExecution}.executionId AND l.status = 'active')`;
const activeState = inArray(workflowExecution.state, ["running", "waiting"]);
const lockedExecution = sql<number>`(${activeState} AND ${workflowExecution.stopReason} IS NULL AND ${hasActiveLock})`;

/**
 * Filter options for listing executions with pagination
 */
export interface ExecutionFilter {
  userId?: string;
  status?: ("running" | "waiting" | "completed" | "failed")[];
  /** Narrow the active branch to locked runs. Leave unset when running is also requested. */
  locked?: boolean;
  workflowId?: string;
  tags?: string[];
  search?: string; // Search in the execution ID, workflow ID and note.
  sort?: ExecutionSort;
  sortOrder?: "asc" | "desc";
  limit?: number;
  offset?: number;
  /** Explicit management status selection; omitted preserves legacy raw-status callers. */
  includeStopped?: boolean;
}

/**
 * Result of paginated execution list
 */
export interface ExecutionListResult {
  executions: WorkflowExecution[];
  /** Derived from the same page as executions, without changing the stored status. */
  lockedExecutionIds: ReadonlySet<string>;
  total: number;
}

/** Variables and write histories required by a current progress projection. Null means all variables. */
export interface ExecutionProgressRead {
  executionId: string;
  visits?: boolean;
  variables: string[] | null;
  historyRoots: string[];
  arrayWindows?: Array<{
    name: string;
    start: number;
    size: number;
  }>;
}

export class ExecutionRepository {
  constructor(private db: BetterSQLite3Database<typeof schema>) {}

  async save(execution: WorkflowExecution): Promise<void> {
    // Convert timestamps to Date objects for Drizzle
    const createdAt = execution.createdAt ? new Date(execution.createdAt) : null;
    const updatedAt = execution.updatedAt ? new Date(execution.updatedAt) : null;
    const completedAt = execution.completedAt == null ? null : new Date(execution.completedAt);

    const existing = await this.db
      .select()
      .from(workflowExecution)
      .where(eq(workflowExecution.executionId, execution.executionId))
      .limit(1);

    const row = executionRowFields(execution);

    if (existing.length > 0) {
      // Update (note can be updated via execution_note magic variable)
      const expectedRevision = execution.revision;
      // One synchronous transaction: the write and the person's notification it may cause commit
      // together, so a write refused by the revision guard queues nothing.
      const changes = await withDrizzleWrite(this.db, () =>
        this.db.transaction(
          (tx) => {
            const result = trackExecutionChange(
              tx,
              execution.executionId,
              () =>
                tx
                  .update(workflowExecution)
                  .set({
                    state: row.state,
                    currentNodeId: row.currentNodeId,
                    waitingForInputNodeId: row.waitingForInputNodeId,
                    context: row.context,
                    error: row.error,
                    errors: row.errors,
                    note: row.note,
                    stopReason: row.stopReason,
                    updatedAt,
                    completedAt,
                    revision: expectedRevision + 1,
                    reminders: row.reminders,
                    visits: row.visits,
                    gateWaiting: row.gateWaiting === 1,
                    lastActivityAt: activityAfterTaskIdentityWrite(row.lastActivityAt),
                    refusalCount: row.refusalCount,
                    // The agent's question is not the saver's to write: it stays while the run stays on its
                    // node and is cleared when the run leaves it or finishes (see awaitingUserAfterMove).
                    awaitingUser: awaitingUserAfterWrite(row.state, row.currentNodeId),
                  })
                  .where(
                    and(
                      eq(workflowExecution.executionId, execution.executionId),
                      eq(workflowExecution.revision, expectedRevision),
                    ),
                  )
                  .run(),
              (written) => written.changes > 0,
            );
            if (result.changes > 0) enqueueWaitingNotification(tx, execution.executionId);
            return result.changes;
          },
          { behavior: "immediate" },
        ),
      );
      if (changes === 0) {
        const current = await this.get(execution.executionId);
        throw new ConflictError("Execution state changed; reload before writing", {
          executionId: execution.executionId,
          expectedRevision,
          currentRevision: current?.revision,
        });
      }
      execution.revision = expectedRevision + 1;
    } else {
      // Insert
      await withDrizzleWrite(this.db, () =>
        this.db.transaction(
          (tx) => {
            tx.insert(workflowExecution)
              .values({
                executionId: execution.executionId,
                workflowId: execution.workflowId,
                userId: execution.userId,
                state: row.state,
                currentNodeId: row.currentNodeId,
                waitingForInputNodeId: row.waitingForInputNodeId,
                context: row.context,
                error: row.error,
                errors: row.errors,
                note: row.note,
                taskIdentity: row.taskIdentity,
                ...initialExecutionTags(execution),
                stopReason: row.stopReason,
                parentExecutionId: row.parentExecutionId,
                revision: execution.revision,
                reminders: row.reminders,
                visits: row.visits,
                gateWaiting: row.gateWaiting === 1,
                lastActivityAt: row.lastActivityAt,
                refusalCount: row.refusalCount,
                workflowVersion: execution.workflowVersion ?? null,
                createdAt,
                updatedAt,
                completedAt,
              })
              .run();
            recordExecutionChange(tx, {
              executionId: execution.executionId,
              userId: execution.userId,
              kind: "created",
            });
            enqueueWaitingNotification(tx, execution.executionId);
          },
          { behavior: "immediate" },
        ),
      );
    }
  }

  async get(executionId: string): Promise<WorkflowExecution | null> {
    const [row] = await this.db
      .select()
      .from(workflowExecution)
      .where(eq(workflowExecution.executionId, executionId))
      .limit(1);

    if (!row) {
      return null;
    }

    return this.rowToExecution(row);
  }

  /** The runs with these ids, in one query; unknown ids are left out. */
  async getMany(executionIds: string[]): Promise<WorkflowExecution[]> {
    if (executionIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(workflowExecution)
      .where(inArray(workflowExecution.executionId, executionIds));
    return rows.map((row) => this.rowToExecution(row));
  }

  /** Definition identities for a bounded set, before selecting definition-dependent progress inputs. */
  async getManyWorkflowReferences(
    executionIds: string[],
  ): Promise<Array<{ executionId: string; workflowId: string }>> {
    if (!executionIds.length) return [];
    return this.db
      .select({
        executionId: workflowExecution.executionId,
        workflowId: workflowExecution.workflowId,
      })
      .from(workflowExecution)
      .where(inArray(workflowExecution.executionId, executionIds));
  }

  /** Management metadata in one batch without context, visits or attempt responses. */
  async getManyManagementHeaders(executionIds: string[]): Promise<ExecutionManagementHeader[]> {
    if (!executionIds.length) return [];
    const rows = await this.db
      .select({
        executionId: workflowExecution.executionId,
        workflowId: workflowExecution.workflowId,
        userId: workflowExecution.userId,
        status: workflowExecution.state,
        currentNodeId: workflowExecution.currentNodeId,
        parentExecutionId: workflowExecution.parentExecutionId,
        taskIdentity: workflowExecution.taskIdentity,
        tags: workflowExecution.tags,
        tagsChangeId: workflowExecution.tagsChangeId,
        revision: workflowExecution.revision,
        stopReason: workflowExecution.stopReason,
        // Drizzle strips column qualifiers in a single-table projection. Keep the
        // outer table explicit so these predicates cannot match the inner row itself.
        hasExecutingAttempt: sql<number>`EXISTS (SELECT 1 FROM executionMutationAttempt a
        WHERE a.executionId = ${workflowExecution}.executionId AND a.userId = ${workflowExecution}.userId AND a.state = 'executing')`,
        hasActiveLock,
        gateWaiting: workflowExecution.gateWaiting,
        awaitingUser: sql<number>`${workflowExecution.awaitingUser} IS NOT NULL`,
        createdAt: workflowExecution.createdAt,
        lastActivityAt: workflowExecution.lastActivityAt,
      })
      .from(workflowExecution)
      .where(inArray(workflowExecution.executionId, [...new Set(executionIds)]));
    return rows.map((row) => ({
      ...row,
      taskIdentity: parseExecutionTaskIdentity(row.taskIdentity),
      tags: parseExecutionTags(row.tags),
      hasExecutingAttempt: Boolean(row.hasExecutingAttempt),
      hasActiveLock: Boolean(row.hasActiveLock),
      awaitingUser: Boolean(row.awaitingUser),
      createdAt: row.createdAt?.getTime() ?? null,
    }));
  }

  async getExecutingIds(executionIds: string[]): Promise<string[]> {
    if (!executionIds.length) return [];
    const rows = await this.db
      .select({ executionId: workflowExecution.executionId })
      .from(workflowExecution)
      .where(
        and(
          inArray(workflowExecution.executionId, [...new Set(executionIds)]),
          sql`EXISTS (SELECT 1 FROM executionMutationAttempt a WHERE a.executionId=${workflowExecution.executionId}
          AND a.userId=${workflowExecution.userId} AND a.state='executing')`,
        ),
      );
    return rows.map((row) => row.executionId);
  }

  /**
   * Current progress inputs, without journals, reminders, node states or unrelated variables.
   * With no read specification this returns only scalar headers. Full engine/detail reads use
   * get/getMany; the narrowed values here are never saved back as an execution.
   */
  async getManyForProgress(
    executionIds: string[],
    reads?: ExecutionProgressRead[],
    purpose: "progress" | "title" = "progress",
  ): Promise<WorkflowExecution[]> {
    if (!executionIds.length) return [];
    const historyGroups: string[][] = [];
    const historyGroupIds = new Map<string, number>();
    const readById = new Map(reads?.map((read) => [read.executionId, read]));
    const specifications = JSON.stringify(
      Object.fromEntries(
        (reads ?? []).map((read) => {
          const key = JSON.stringify(read.historyRoots);
          let historyGroup = historyGroupIds.get(key);
          if (historyGroup === undefined) {
            historyGroup = historyGroups.length;
            historyGroupIds.set(key, historyGroup);
            historyGroups.push(read.historyRoots);
          }
          return [read.executionId, { ...read, historyGroup }];
        }),
      ),
    );
    const spec = sql`requested.value`;
    const contextJson = sql`stored_context.value`;
    const historyArray = (names: string[]) =>
      sql`json_array(${sql.join(
        names.map((name) => {
          const path = `$.changes.${JSON.stringify(name)}`;
          return sql`json_array(CASE WHEN json_type(v.value, ${path}) IS NOT NULL THEN 1 ELSE 0 END, ${storedJsonValue(sql`json_type(v.value, ${path})`, sql`json_extract(v.value, ${path})`)})`;
        }),
        sql`, `,
      )})`;
    const historyValues =
      historyGroups.length <= 1
        ? historyArray(historyGroups[0] ?? [])
        : sql`CASE json_extract(${spec}, '$.historyGroup') ${sql.join(
            historyGroups.map((names, index) => sql`WHEN ${index} THEN ${historyArray(names)}`),
            sql` `,
          )} ELSE json('[]') END`;
    const variables = reads
      ? sql`COALESCE((SELECT json_group_object(key,
          ${storedJsonValue(sql`type`, sql`value`)})
        FROM jsonb_each(${contextJson}, '$.variables')
        WHERE (json_type(${spec}, '$.variables') = 'null'
          OR key IN (SELECT value FROM json_each(${spec}, '$.variables')))
          AND NOT (type = 'array' AND key IN (SELECT json_extract(value, '$.name') FROM json_each(${spec}, '$.arrayWindows')))), '{}')`
      : sql`'{}'`;
    const compactVisits = reads
      ? sql`COALESCE((SELECT json_group_array(json_array(
          json(json_extract(v.value, '$.seq', '$.nodeId', '$.exitKey', '$.enteredAt', '$.leftAt')),
          (CASE WHEN json_extract(v.value, '$.waited') THEN 1 ELSE 0 END)
            + (CASE WHEN json_extract(v.value, '$.adjusted') THEN 2 ELSE 0 END),
          ${historyValues}))
        FROM jsonb_each(jsonb(CASE WHEN json_valid(${workflowExecution.visits})
          AND json_type(${workflowExecution.visits}) = 'array'
          THEN ${workflowExecution.visits} ELSE '[]' END)) v), '[]')`
      : sql`'[]'`;
    const arrayWindows = reads
      ? sql<string>`(
      WITH arrays AS MATERIALIZED (
        SELECT json_extract(w.value, '$.name') AS name,
          jsonb_extract(${contextJson}, '$.variables.' || json_quote(json_extract(w.value, '$.name'))) AS items,
          json_extract(w.value, '$.start') AS start,
          json_extract(w.value, '$.size') AS size
        FROM json_each(${spec}, '$.arrayWindows') w
      )
      SELECT json_group_array(json_object('name', name, 'length', json_array_length(items), 'start', start,
        'items', json((SELECT json_group_array(${storedJsonValue(sql`type`, sql`value`)})
          FROM json_each(items) WHERE key >= start AND key < start + size)))) FROM arrays
          WHERE json_type(CASE WHEN typeof(items) = 'blob' THEN items ELSE NULL END) = 'array'
    )`
      : sql<string>`'[]'`;
    const rows = await this.db
      .select({
        executionId: workflowExecution.executionId,
        workflowId: workflowExecution.workflowId,
        userId: workflowExecution.userId,
        state: workflowExecution.state,
        currentNodeId: workflowExecution.currentNodeId,
        waitingForInputNodeId: workflowExecution.waitingForInputNodeId,
        note: purpose === "title" ? sql<null>`NULL` : workflowExecution.note,
        taskIdentity: workflowExecution.taskIdentity,
        stopReason: workflowExecution.stopReason,
        parentExecutionId: workflowExecution.parentExecutionId,
        revision: workflowExecution.revision,
        gateWaiting: workflowExecution.gateWaiting,
        lastActivityAt: workflowExecution.lastActivityAt,
        refusalCount: workflowExecution.refusalCount,
        awaitingUser: purpose === "title" ? sql<null>`NULL` : workflowExecution.awaitingUser,
        workflowVersion: workflowExecution.workflowVersion,
        createdAt: workflowExecution.createdAt,
        updatedAt: workflowExecution.updatedAt,
        completedAt: workflowExecution.completedAt,
        context: sql<string>`json_object('variables', json(${variables}), 'nodeStates', json('{}'),
        'executionId', ${workflowExecution.executionId}, 'workflowId', ${workflowExecution.workflowId},
        'userId', ${workflowExecution.userId})`,
        visits:
          sql`CASE WHEN json_extract(${spec}, '$.visits') = 0 THEN '[]' ELSE ${compactVisits} END`.mapWith(
            String,
          ),
        arrayWindows,
        error: sql<null>`NULL`,
        errors: sql<null>`NULL`,
        reminders: sql<string>`'[]'`,
      })
      .from(workflowExecution)
      .leftJoin(
        sql`json_each(${specifications}) AS requested`,
        sql`requested.key = ${workflowExecution.executionId}`,
      )
      .leftJoin(
        sql`jsonb_each(jsonb_array(jsonb(${reads ? sql`CASE WHEN json_valid(${workflowExecution.context}) THEN ${workflowExecution.context} ELSE '{}' END` : sql`'{}'`}))) AS stored_context`,
        sql`1`,
      )
      .where(inArray(workflowExecution.executionId, executionIds));
    return rows.map((row) => {
      const execution = this.rowToExecution({ ...row, visits: "[]" });
      for (const window of JSON.parse(row.arrayWindows) as Array<{
        name: string;
        length: number;
        start: number;
        items: unknown[];
      }>) {
        const items = new Array<unknown>(window.length);
        window.items.forEach((item, index) => {
          items[window.start + index] = item;
        });
        Object.defineProperty(execution.globalContext.variables, window.name, {
          value: items,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      const tuples = JSON.parse(row.visits) as Array<
        [
          [number, string, string | null, number | null, number | null],
          number,
          Array<[number, unknown]>,
        ]
      >;
      const historyRoots = readById.get(row.executionId)?.historyRoots ?? [];
      execution.visits = tuples.map(
        ([[seq, nodeId, exitKey, enteredAt, leftAt], flags, values]) => ({
          seq,
          nodeId,
          exitKey,
          changes: Object.fromEntries(
            values.flatMap(([present, value], index) =>
              present ? [[historyRoots[index], value]] : [],
            ),
          ),
          ...(enteredAt !== null ? { enteredAt } : {}),
          ...(leftAt !== null ? { leftAt } : {}),
          ...(flags & 1 ? { waited: true } : {}),
          ...(flags & 2 ? { adjusted: true } : {}),
        }),
      );
      return execution;
    });
  }

  /**
   * Convert database row to WorkflowExecution object
   * Centralizes the mapping logic for reuse
   */
  private rowToExecution(
    row: ExecutionRow | Omit<ExecutionRow, "tags" | "tagsChangeId">,
  ): WorkflowExecution {
    // Parse errors array from JSON (null/empty string → undefined)
    let errors: ExecutionError[] | undefined;
    if (row.errors) {
      try {
        errors = JSON.parse(row.errors) as ExecutionError[];
      } catch {
        errors = undefined;
      }
    }
    let reminders: WorkflowExecution["reminders"] = [];
    try {
      reminders = JSON.parse(row.reminders) as WorkflowExecution["reminders"];
      if (!Array.isArray(reminders)) reminders = [];
    } catch {
      reminders = [];
    }

    let visits: WorkflowExecution["visits"] = [];
    try {
      visits = JSON.parse(row.visits) as WorkflowExecution["visits"];
      if (!Array.isArray(visits)) visits = [];
    } catch {
      visits = [];
    }

    let awaitingUser: ExecutionAwaitingUser | null = null;
    if (row.awaitingUser) {
      try {
        awaitingUser = JSON.parse(row.awaitingUser) as ExecutionAwaitingUser;
      } catch {
        awaitingUser = null;
      }
    }

    // Parse context JSON defensively: a single malformed row must not crash listing
    // of all executions (e.g. analytics that map over every execution).
    let globalContext: WorkflowExecution["globalContext"];
    try {
      globalContext = JSON.parse(row.context);
    } catch {
      globalContext = {
        variables: {},
        nodeStates: {},
        executionId: row.executionId,
        workflowId: row.workflowId,
        userId: row.userId,
      };
    }

    // Drizzle returns Date objects for timestamp_ms - convert to number (ms)
    return {
      executionId: row.executionId,
      workflowId: row.workflowId,
      userId: row.userId,
      currentNodeId: row.currentNodeId,
      waitingForInputNodeId: row.waitingForInputNodeId ?? undefined,
      globalContext,
      status: row.state as LegacyExecutionStatus,
      note: row.note ?? undefined,
      taskIdentity: parseExecutionTaskIdentity(row.taskIdentity),
      ...("tags" in row
        ? { tags: parseExecutionTags(row.tags), tagsChangeId: row.tagsChangeId }
        : {}),
      stopReason: row.stopReason ?? null,
      parentExecutionId: row.parentExecutionId ?? undefined,
      revision: row.revision,
      reminders,
      visits,
      gateWaiting: row.gateWaiting,
      lastActivityAt: row.lastActivityAt ?? null,
      refusalCount: row.refusalCount,
      awaitingUser,
      workflowVersion: row.workflowVersion ?? null,
      createdAt: row.createdAt ? (row.createdAt as Date).getTime() : Date.now(),
      updatedAt: row.updatedAt ? (row.updatedAt as Date).getTime() : Date.now(),
      completedAt: row.completedAt ? (row.completedAt as Date).getTime() : undefined,
      error: row.error ?? undefined,
      errors,
    };
  }

  async list(): Promise<WorkflowExecution[]> {
    const rows = await this.db
      .select()
      .from(workflowExecution)
      .orderBy(workflowExecution.createdAt);

    return rows.map((row) => this.rowToExecution(row));
  }

  /** One user's completed runs of a workflow that started on the given definition version. */
  async listByWorkflowVersion(
    workflowId: string,
    workflowVersion: string,
    userId: string,
  ): Promise<WorkflowExecution[]> {
    const rows = await this.db
      .select()
      .from(workflowExecution)
      .where(
        and(
          eq(workflowExecution.workflowId, workflowId),
          eq(workflowExecution.userId, userId),
          eq(workflowExecution.state, "completed"),
          isNull(workflowExecution.stopReason),
          eq(workflowExecution.workflowVersion, workflowVersion),
        ),
      )
      .orderBy(workflowExecution.createdAt);
    return rows.map((row) => this.rowToExecution(row));
  }

  /**
   * Cache signature of that sample: how many completed runs, when the latest completed, and how
   * many of the user's completed runs of the workflow carry no version stamp.
   */
  async summarizeByWorkflowVersion(
    workflowId: string,
    workflowVersion: string,
    userId: string,
  ): Promise<{ count: number; lastCompletedAt: number | null; unstamped: number }> {
    const owned = and(
      eq(workflowExecution.workflowId, workflowId),
      eq(workflowExecution.userId, userId),
      eq(workflowExecution.state, "completed"),
      isNull(workflowExecution.stopReason),
    );
    const [stamped] = await this.db
      .select({
        count: sql<number>`count(*)`,
        last: sql<number | null>`max(coalesce(completedAt, updatedAt))`,
      })
      .from(workflowExecution)
      .where(and(owned, eq(workflowExecution.workflowVersion, workflowVersion)));
    const [unstamped] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(workflowExecution)
      .where(and(owned, isNull(workflowExecution.workflowVersion)));
    return {
      count: Number(stamped?.count ?? 0),
      lastCompletedAt:
        stamped?.last === null || stamped?.last === undefined ? null : Number(stamped.last),
      unstamped: Number(unstamped?.count ?? 0),
    };
  }

  /**
   * The workflows one user runs most: how many runs each has and when the latest started, most
   * runs first and then the most recent. Counted in SQL, so no execution is loaded.
   */
  async countRunsByWorkflow(
    userId: string,
    limit: number,
  ): Promise<Array<{ workflowId: string; runs: number; lastRunAt: number }>> {
    const runs = sql<number>`count(*)`;
    const lastRunAt = sql<number>`max(${workflowExecution.createdAt})`;
    const rows = await this.db
      .select({ workflowId: workflowExecution.workflowId, runs, lastRunAt })
      .from(workflowExecution)
      .where(eq(workflowExecution.userId, userId))
      .groupBy(workflowExecution.workflowId)
      .orderBy(desc(runs), desc(lastRunAt))
      .limit(limit);
    return rows.map((row) => ({
      workflowId: row.workflowId,
      runs: Number(row.runs),
      lastRunAt: Number(row.lastRunAt),
    }));
  }

  /** Current run counts for a bounded set of workflows, with complete group count and no contexts. */
  async runningCountsByWorkflow(
    userId: string,
    limit = 200,
  ): Promise<{
    workflows: Array<{ workflowId: string; executionCount: number }>;
    totalWorkflows: number;
  }> {
    const where = and(
      eq(workflowExecution.userId, userId),
      inArray(workflowExecution.state, ["running", "waiting"]),
      isNull(workflowExecution.stopReason),
    );
    const [total] = await this.db
      .select({ count: sql<number>`count(DISTINCT ${workflowExecution.workflowId})` })
      .from(workflowExecution)
      .where(where);
    const workflows = await this.db
      .select({ workflowId: workflowExecution.workflowId, executionCount: sql<number>`count(*)` })
      .from(workflowExecution)
      .where(where)
      .groupBy(workflowExecution.workflowId)
      .orderBy(desc(sql`count(*)`), workflowExecution.workflowId)
      .limit(Math.min(Math.max(1, limit), 200));
    return { workflows, totalWorkflows: total?.count ?? 0 };
  }

  async listByUser(userId: string): Promise<WorkflowExecution[]> {
    const rows = await this.db
      .select()
      .from(workflowExecution)
      .where(eq(workflowExecution.userId, userId))
      .orderBy(workflowExecution.createdAt);

    return rows.map((row) => this.rowToExecution(row));
  }

  /**
   * List executions with filters, sorting, and pagination
   * Returns both the filtered results and total count for pagination
   *
   * Status filter mapping (backward compatibility):
   * - Legacy 'waiting' → maps to 'running' (both mean active execution)
   * - Legacy 'failed' → maps to 'completed' (failed = completed with errors)
   * This allows old clients to use legacy status values in queries.
   */
  private listConditions(filter: ExecutionFilter) {
    const { userId, status, workflowId, search } = filter;

    // Build WHERE conditions
    const conditions = [];

    if (userId) {
      conditions.push(eq(workflowExecution.userId, userId));
    }

    if (status?.length || filter.locked) {
      const { dbStatuses } = mapLegacyStatusArray(status?.length ? status : ["running"]);
      const active = filter.locked ? lockedExecution : activeState;
      const state = or(
        dbStatuses.includes("running") ? active : undefined,
        dbStatuses.includes("completed")
          ? inArray(workflowExecution.state, ["completed", "failed"])
          : undefined,
      );
      conditions.push(
        filter.includeStopped === undefined
          ? state
          : or(
              and(state, isNull(workflowExecution.stopReason)),
              filter.includeStopped ? isNotNull(workflowExecution.stopReason) : undefined,
            ),
      );
    } else if (filter.includeStopped !== undefined)
      conditions.push(
        filter.includeStopped
          ? isNotNull(workflowExecution.stopReason)
          : isNull(workflowExecution.stopReason),
      );

    if (workflowId) {
      conditions.push(eq(workflowExecution.workflowId, workflowId));
    }

    if (filter.tags !== undefined) {
      const tags = normalizeExecutionTags(filter.tags);
      if (tags.length) conditions.push(hasAllExecutionTags(sql`${workflowExecution.tags}`, tags));
    }

    if (search) {
      conditions.push(
        or(
          like(workflowExecution.executionId, `%${search}%`),
          like(workflowExecution.workflowId, `%${search}%`),
          like(workflowExecution.note, `%${search}%`),
        ),
      );
    }

    return conditions;
  }

  async listWithFilters(filter: ExecutionFilter): Promise<ExecutionListResult> {
    const { rows, total } = await executeListQuery(
      this.db,
      EXECUTION_LIST_CONFIG,
      filter,
      this.listConditions(filter),
      { ...getTableColumns(workflowExecution), locked: lockedExecution },
    );

    const executions = rows.map((row) => this.rowToExecution(row));
    const lockedExecutionIds = new Set<string>(
      rows.filter((row) => row.locked).map((row) => row.executionId),
    );
    return { executions, lockedExecutionIds, total };
  }

  /**
   * Bounded management inventory without loading execution context or journals.
   * `locked` narrows the active branch before count/pagination; selected completed
   * statuses remain included. A running+locked request does not need this flag.
   */
  async listSummaries(
    filter: ExecutionFilter & { actorId?: string; sort?: ExecutionSummarySort },
    authorization?: Pick<AuthorizationService, "workflowListAccess">,
  ): Promise<{ executions: ExecutionSummary[]; total: number }> {
    const { rows, total } = await executeListQuery(
      this.db,
      EXECUTION_SUMMARY_CONFIG,
      filter,
      this.listConditions(filter),
      { executionId: workflowExecution.executionId },
    );
    if (!rows.length) return { executions: [], total };

    // Enrich only the selected page, joining scalar names rather than reading
    // the installation's complete workflow/user inventories.
    const scope =
      filter.userId && authorization
        ? authorization.workflowListAccess(filter.userId, this.db)
        : undefined;
    const summaries = await this.db
      .select({
        executionId: workflowExecution.executionId,
        workflowId: workflowExecution.workflowId,
        workflowName: workflow.name,
        userId: workflowExecution.userId,
        userEmail: user.email,
        userName: user.name,
        state: workflowExecution.state,
        currentNodeId: workflowExecution.currentNodeId,
        waitingForInputNodeId: workflowExecution.waitingForInputNodeId,
        revision: workflowExecution.revision,
        gateWaiting: workflowExecution.gateWaiting,
        awaitingUser: sql<number>`${workflowExecution.awaitingUser} IS NOT NULL`,
        hasExecutingAttempt: sql<number>`EXISTS (SELECT 1 FROM executionMutationAttempt a
          WHERE a.executionId=${workflowExecution.executionId} AND a.userId=${workflowExecution.userId} AND a.state='executing')`,
        note: workflowExecution.note,
        tags: workflowExecution.tags,
        taskIdentity: workflowExecution.taskIdentity,
        stopReason: workflowExecution.stopReason,
        createdAt: workflowExecution.createdAt,
        updatedAt: workflowExecution.updatedAt,
        completedAt: workflowExecution.completedAt,
        error: workflowExecution.error,
        locked: lockedExecution,
        errorCount: refusalCount(sql`${workflowExecution.errors}`),
        lastStepAt: sql<number | null>`(
          SELECT max(${auditLog.createdAt}) FROM ${auditLog}
          WHERE ${auditLog.resourceId} = ${workflowExecution.executionId}
            AND ${auditLog.resource} = 'execution' AND ${auditLog.action} = 'execution:step'
        )`,
      })
      .from(workflowExecution)
      .leftJoin(
        workflow,
        and(eq(workflow.id, workflowExecution.workflowId), scope && visibleRunDefinition(scope)),
      )
      .leftJoin(user, eq(user.id, workflowExecution.userId))
      .where(
        inArray(
          workflowExecution.executionId,
          rows.map((row) => String(row.executionId)),
        ),
      );
    const byId = new Map(
      summaries.map(
        ({
          state,
          locked: activeLock,
          gateWaiting,
          awaitingUser,
          hasExecutingAttempt,
          ...summary
        }) => {
          const locked = Boolean(activeLock);
          const management = executionManagementFields(
            {
              status: state,
              revision: summary.revision,
              stopReason: summary.stopReason,
              userId: summary.userId,
              hasActiveLock: locked,
              hasExecutingAttempt: Boolean(hasExecutingAttempt),
              gateWaiting: Boolean(gateWaiting),
              awaitingUser: Boolean(awaitingUser),
            },
            filter.actorId ?? filter.userId ?? "",
          );
          const execution: ExecutionSummary = {
            ...summary,
            tags: parseExecutionTags(summary.tags),
            taskIdentity: parseExecutionTaskIdentity(summary.taskIdentity),
            ...executionResponseFields(state as LegacyExecutionStatus, management),
            hasActiveLock: locked,
            createdAt: summary.createdAt?.getTime() ?? null,
            updatedAt: summary.updatedAt?.getTime() ?? null,
            completedAt: summary.completedAt?.getTime() ?? null,
            errorCount: Number(summary.errorCount),
            lastStepAt: summary.lastStepAt === null ? null : Number(summary.lastStepAt),
          };
          return [execution.executionId, execution] as const;
        },
      ),
    );
    return {
      executions: rows.flatMap((row) => {
        const summary = byId.get(String(row.executionId));
        return summary ? [summary] : [];
      }),
      total,
    };
  }

  async delete(executionId: string): Promise<void> {
    await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          recordExecutionsDeleted(tx, { executionIds: [executionId] });
          tx.delete(workflowExecution).where(eq(workflowExecution.executionId, executionId)).run();
        },
        { behavior: "immediate" },
      ),
    );
  }

  /**
   * Delete completed executions older than the cutoff (retention cleanup).
   *
   * Only `completed` executions are eligible — running executions are never
   * deleted. A completed parent is preserved while it still has any running
   * child (so child-continuation links are not broken). Age is measured by
   * `completedAt` when present, else `updatedAt`.
   *
   * @param cutoff delete executions whose completion time is strictly before this Date
   * @returns number of executions deleted
   */
  async deleteCompletedOlderThan(cutoff: Date): Promise<number> {
    // Parents that still have a running child must be kept.
    const activeParents = await this.db
      .select({ parentExecutionId: workflowExecution.parentExecutionId })
      .from(workflowExecution)
      .where(
        and(eq(workflowExecution.state, "running"), isNotNull(workflowExecution.parentExecutionId)),
      );
    const protectedParentIds = activeParents
      .map((r) => r.parentExecutionId)
      .filter((id): id is string => !!id);

    // Eligible: completed AND aged out (by completedAt, falling back to updatedAt).
    const eligible = await this.db
      .select({
        executionId: workflowExecution.executionId,
        completedAt: workflowExecution.completedAt,
        updatedAt: workflowExecution.updatedAt,
      })
      .from(workflowExecution)
      .where(eq(workflowExecution.state, "completed"));

    const toDelete = eligible
      .filter((row) => {
        const ts = (row.completedAt as Date | null) ?? (row.updatedAt as Date | null);
        return ts != null && ts.getTime() < cutoff.getTime();
      })
      .map((row) => row.executionId)
      .filter((id) => !protectedParentIds.includes(id));

    if (toDelete.length === 0) return 0;

    await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          recordExecutionsDeleted(tx, { executionIds: toDelete });
          tx.delete(workflowExecution)
            .where(inArray(workflowExecution.executionId, toDelete))
            .run();
        },
        { behavior: "immediate" },
      ),
    );
    return toDelete.length;
  }

  /**
   * Update execution note
   * Used by session(action: "update-note") and magic variable execution_note
   */
  async updateNote(executionId: string, note: string): Promise<void> {
    await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) =>
          trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({ note, updatedAt: new Date() })
                .where(eq(workflowExecution.executionId, executionId))
                .run(),
            (written) => written.changes > 0,
          ),
        { behavior: "immediate" },
      ),
    );
  }

  /** Owner metadata remains editable after completion and never consumes a presented step. */
  async updateExecutionTags(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedTagsRevision: string,
    tags: string[],
  ): Promise<ExecutionTagsMutationResult> {
    return withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const row = tx
            .select({
              executionId: workflowExecution.executionId,
              userId: workflowExecution.userId,
              revision: workflowExecution.revision,
              tags: workflowExecution.tags,
              tagsChangeId: workflowExecution.tagsChangeId,
            })
            .from(workflowExecution)
            .where(eq(workflowExecution.executionId, executionId))
            .get();
          if (!row) throw new ValidationError("Execution must belong to the authenticated user");
          const { result, tagsChangeId } = prepareExecutionTagsUpdate(
            { ...row, tags: parseExecutionTags(row.tags) },
            userId,
            expectedRevision,
            expectedTagsRevision,
            tags,
          );
          if (!result.changed) return result;

          // The immediate transaction holds the writer across both revision checks and this write.
          const now = Date.now();
          const written = tx
            .update(workflowExecution)
            .set({ tags: JSON.stringify(result.tags), tagsChangeId, updatedAt: new Date(now) })
            .where(eq(workflowExecution.executionId, executionId))
            .run();
          if (written.changes !== 1) throw new ConflictError("Execution tags could not be saved");
          recordExecutionChange(tx, { executionId, userId, kind: "meta" }, now);
          return result;
        },
        { behavior: "immediate" },
      ),
    );
  }

  /** Rename independent metadata without consuming the workflow's presented step. */
  async updateExecutionTaskTitle(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedTaskIdentityRevision: string,
    taskTitle: string,
  ): Promise<ExecutionTaskTitleMutationResult> {
    const title = normalizeExecutionTaskTitle(taskTitle);
    return withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const row = tx
            .select()
            .from(workflowExecution)
            .where(eq(workflowExecution.executionId, executionId))
            .get();
          if (!row || row.userId !== userId)
            throw new ValidationError("Execution must belong to the authenticated user");
          if (row.stopReason !== null || !["running", "waiting"].includes(row.state))
            throw new ValidationError("Only active executions accept task title changes");
          if (row.revision !== expectedRevision)
            throw new ConflictError("Execution state changed; reload before changing task title");
          const current = parseExecutionTaskIdentity(row.taskIdentity);
          if (metadataRevision(current) !== expectedTaskIdentityRevision)
            throw new ConflictError(
              "Execution task identity changed; reload before changing task title",
            );
          if (current?.title === title)
            return {
              executionId,
              taskIdentity: current,
              revision: row.revision,
              taskIdentityRevision: metadataRevision(current),
              changed: false,
            };
          const now = Date.now();
          const taskIdentity = { title, changedAt: now, changeId: randomUUID() };
          const lastActivityAt = executionActivity({
            visits: parseStoredVisits(row.visits),
            completedAt: row.completedAt?.getTime() ?? null,
            taskIdentity,
          }).lastActivityAt;
          const written = trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({
                  taskIdentity: JSON.stringify(taskIdentity),
                  lastActivityAt,
                  updatedAt: new Date(now),
                })
                .where(
                  and(
                    eq(workflowExecution.executionId, executionId),
                    eq(workflowExecution.userId, userId),
                    eq(workflowExecution.revision, expectedRevision),
                    inArray(workflowExecution.state, ["running", "waiting"]),
                    isNull(workflowExecution.stopReason),
                    row.taskIdentity === null
                      ? isNull(workflowExecution.taskIdentity)
                      : eq(workflowExecution.taskIdentity, row.taskIdentity),
                  ),
                )
                .run(),
            (written) => written.changes === 1,
            now,
          );
          if (written.changes !== 1)
            throw new ConflictError(
              "Execution task identity changed; reload before changing task title",
            );
          return {
            executionId,
            taskIdentity,
            revision: row.revision,
            taskIdentityRevision: metadataRevision(taskIdentity),
            changed: true,
          };
        },
        { behavior: "immediate" },
      ),
    );
  }

  /**
   * Raise, replace or clear the agent's open question on a running run. Raising binds the question
   * to the node the run stands on, in the same statement, so a run that moved meanwhile is refused
   * instead of getting a question about a step it has left. The step-generation `revision` is not
   * touched: the agent's presented Step attempt stays valid.
   */
  async setAwaitingUser(
    executionId: string,
    userId: string,
    question: Omit<ExecutionAwaitingUser, "nodeId"> | null,
  ): Promise<WorkflowExecution> {
    const execution = await this.get(executionId);
    if (!execution || execution.userId !== userId) {
      throw new ValidationError("Execution must belong to the authenticated user");
    }
    if (execution.status === "completed" || execution.status === "failed") {
      throw new ValidationError("Execution is already finished");
    }
    if (question && !execution.currentNodeId) {
      throw new ValidationError("Execution is not standing on a step");
    }
    const awaitingUser = question
      ? JSON.stringify({ ...question, nodeId: execution.currentNodeId })
      : null;
    // The raise and the person's notification commit together.
    const changes = await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const result = trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({ awaitingUser, updatedAt: new Date() })
                .where(
                  and(
                    eq(workflowExecution.executionId, executionId),
                    eq(workflowExecution.userId, userId),
                    ne(workflowExecution.state, "completed"),
                    execution.currentNodeId === null
                      ? isNull(workflowExecution.currentNodeId)
                      : eq(workflowExecution.currentNodeId, execution.currentNodeId),
                  ),
                )
                .run(),
            (written) => written.changes > 0,
          );
          if (result.changes > 0 && question) enqueueWaitingNotification(tx, executionId);
          return result.changes;
        },
        { behavior: "immediate" },
      ),
    );
    if (changes === 0) {
      throw new ConflictError("Execution moved while the question was being recorded; retry", {
        executionId,
      });
    }
    return (await this.get(executionId))!;
  }

  async setParent(
    executionId: string,
    parentExecutionId: string | null,
    userId: string,
    expectedRevision: number,
    expectedParentRevision: string,
  ): Promise<WorkflowExecution> {
    const child = await this.get(executionId);
    if (!child) throw new ValidationError("Execution must exist");
    if (child.userId !== userId)
      throw new ValidationError("Execution must belong to the authenticated user");
    if (child.status !== "running") throw new ValidationError("Execution must be running");
    if ((child.parentExecutionId ?? null) === parentExecutionId) return child;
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
      const parent = await this.get(parentExecutionId);
      if (!parent) throw new ValidationError("Parent execution must exist");
      if (parent.userId !== userId)
        throw new ValidationError("Parent execution must belong to the authenticated user");
      if (parent.status !== "running")
        throw new ValidationError("Parent execution must be running");
      if (child.executionId === parent.executionId)
        throw new ValidationError("An execution cannot be its own parent");
      const visited = new Set<string>();
      let cursor: WorkflowExecution | null = parent;
      while (cursor) {
        if (cursor.executionId === child.executionId)
          throw new ValidationError("Parent change would create an execution cycle");
        if (visited.has(cursor.executionId))
          throw new ValidationError("Existing execution ancestry contains a cycle");
        visited.add(cursor.executionId);
        cursor = cursor.parentExecutionId ? await this.get(cursor.parentExecutionId) : null;
      }
    }
    const parentGuard = parentExecutionId
      ? sql`EXISTS (
          SELECT 1 FROM workflowExecution AS requested_parent
          WHERE requested_parent.executionId = ${parentExecutionId}
            AND requested_parent.userId = ${userId}
            AND requested_parent.state = 'running'
        ) AND NOT EXISTS (
          WITH RECURSIVE ancestors(executionId, parentExecutionId) AS (
            SELECT executionId, parentExecutionId
            FROM workflowExecution
            WHERE executionId = ${parentExecutionId}
            UNION
            SELECT candidate.executionId, candidate.parentExecutionId
            FROM workflowExecution AS candidate
            JOIN ancestors ON candidate.executionId = ancestors.parentExecutionId
          )
          SELECT 1 FROM ancestors WHERE executionId = ${executionId}
        )`
      : sql`1 = 1`;
    const result = await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) =>
          trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({ parentExecutionId, updatedAt: new Date() })
                .where(
                  and(
                    eq(workflowExecution.executionId, executionId),
                    eq(workflowExecution.revision, expectedRevision),
                    eq(workflowExecution.state, "running"),
                    child.parentExecutionId
                      ? eq(workflowExecution.parentExecutionId, child.parentExecutionId)
                      : isNull(workflowExecution.parentExecutionId),
                    parentGuard,
                  ),
                )
                .run(),
            (written) => written.changes > 0,
          ),
        { behavior: "immediate" },
      ),
    );
    if (result.changes === 0) {
      const current = await this.get(executionId);
      throw new ConflictError("Execution state changed; reload before changing parent", {
        executionId,
        expectedRevision,
        currentRevision: current?.revision,
      });
    }
    const updated = await this.get(executionId);
    if (!updated) throw new ValidationError("Execution disappeared after parent change");
    return updated;
  }

  async updateReminders(
    executionId: string,
    userId: string,
    expectedRevision: number,
    expectedReminders: WorkflowExecution["reminders"],
    reminders: WorkflowExecution["reminders"],
  ): Promise<boolean> {
    const result = await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) =>
          trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({ reminders: JSON.stringify(reminders ?? []), updatedAt: new Date() })
                .where(
                  and(
                    eq(workflowExecution.executionId, executionId),
                    eq(workflowExecution.userId, userId),
                    eq(workflowExecution.state, "running"),
                    eq(workflowExecution.revision, expectedRevision),
                    eq(workflowExecution.reminders, JSON.stringify(expectedReminders ?? [])),
                  ),
                )
                .run(),
            (written) => written.changes > 0,
          ),
        { behavior: "immediate" },
      ),
    );
    return result.changes === 1;
  }

  /**
   * Update only the context (variables and node states) of an execution
   * Used for ExecutionInspector to modify running executions
   */
  async updateContext(
    executionId: string,
    context: { variables?: Record<string, unknown>; nodeStates?: Record<string, unknown> },
    expectedRevision: number,
    expectedContextRevision: string,
    visit?: Omit<NonNullable<WorkflowExecution["visits"]>[number], "seq">,
  ): Promise<boolean> {
    // Read, check and write in one IMMEDIATE transaction: the context, the adjustment visit and the
    // activity derived from the visits are stored together from the row as it is.
    return withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const row = tx
            .select()
            .from(workflowExecution)
            .where(eq(workflowExecution.executionId, executionId))
            .get();
          if (!row) return false;
          const execution = this.rowToExecution(row);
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

          // Merge new context with existing
          const updatedContext = {
            ...execution.globalContext,
            ...(context.variables && {
              variables: { ...execution.globalContext.variables, ...context.variables },
            }),
            ...(context.nodeStates && {
              nodeStates: { ...execution.globalContext.nodeStates, ...context.nodeStates },
            }),
          };

          // Size validation: max 10MB for execution context
          const contextJson = JSON.stringify(updatedContext);
          const sizeBytes = Buffer.byteLength(contextJson, "utf8");
          const maxSize = 10 * 1024 * 1024; // 10MB
          if (sizeBytes > maxSize) {
            const sizeMB = (sizeBytes / 1024 / 1024).toFixed(2);
            const maxMB = (maxSize / 1024 / 1024).toFixed(0);
            throw new Error(`Execution context size ${sizeMB}MB exceeds maximum ${maxMB}MB limit`);
          }

          // The route log gains the adjustment in the same write as the context it changed.
          const nextVisits = visit
            ? [...(execution.visits ?? []), { seq: (execution.visits ?? []).length, ...visit }]
            : undefined;
          const result = trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({
                  context: contextJson,
                  ...(nextVisits !== undefined
                    ? {
                        visits: JSON.stringify(nextVisits),
                        lastActivityAt: executionActivity({
                          visits: nextVisits,
                          completedAt: execution.completedAt ?? null,
                          taskIdentity: execution.taskIdentity,
                        }).lastActivityAt,
                      }
                    : {}),
                  // A variable the agent sets is the agent acting: its open question is answered. A
                  // person's edit is not an answer and leaves the question open.
                  ...(visit?.actor?.role === "agent" ? { awaitingUser: null } : {}),
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(workflowExecution.executionId, executionId),
                    eq(workflowExecution.revision, expectedRevision),
                  ),
                )
                .run(),
            (written) => written.changes > 0,
          );
          if (result.changes === 0) {
            throw new ConflictError("Execution state changed; reload before updating context", {
              executionId,
              expectedRevision,
            });
          }
          return true;
        },
        { behavior: "immediate" },
      ),
    );
  }

  /**
   * Append an error to execution's errors array atomically
   *
   * This is the primary method for logging errors during workflow execution.
   * Uses read-modify-write pattern with proper JSON handling.
   *
   * @param executionId - The execution to append error to
   * @param error - ExecutionError object to append
   * @returns true if error was appended, false if execution not found
   */
  async appendError(executionId: string, error: ExecutionError): Promise<boolean> {
    // Read, append and write in one IMMEDIATE transaction, so the journal and the refusal count
    // derived from it are stored together and no concurrent append is lost.
    return withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const row = tx
            .select({ errors: workflowExecution.errors })
            .from(workflowExecution)
            .where(eq(workflowExecution.executionId, executionId))
            .get();
          if (!row) return false;
          let errors: ExecutionError[] = parseStoredErrors(row.errors);
          errors.push(error);
          if (Buffer.byteLength(JSON.stringify(errors), "utf8") > 1024 * 1024) {
            errors = errors.slice(-100);
          }
          trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({
                  errors: JSON.stringify(errors),
                  refusalCount: executionActivity({ errors }).refusalCount,
                  updatedAt: new Date(),
                })
                .where(eq(workflowExecution.executionId, executionId))
                .run(),
            (written) => written.changes > 0,
          );
          return true;
        },
        { behavior: "immediate" },
      ),
    );
  }

  async cancelExecution(
    executionId: string,
    error: ExecutionError,
  ): Promise<{ changed: boolean; execution: WorkflowExecution | null }> {
    const now = new Date();
    const changed = await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const row = tx
            .select({ errors: workflowExecution.errors, visits: workflowExecution.visits })
            .from(workflowExecution)
            .where(
              and(
                eq(workflowExecution.executionId, executionId),
                ne(workflowExecution.state, "completed"),
              ),
            )
            .get();
          if (!row) return false;
          const errors = [...parseStoredErrors(row.errors), error];
          const activity = executionActivity({
            visits: parseStoredVisits(row.visits),
            completedAt: now.getTime(),
            errors,
          });
          const result = trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({
                  state: "completed",
                  gateWaiting: false,
                  awaitingUser: null,
                  errors: JSON.stringify(errors),
                  lastActivityAt: activityAfterTaskIdentityWrite(activity.lastActivityAt),
                  refusalCount: activity.refusalCount,
                  updatedAt: now,
                  completedAt: now,
                })
                .where(
                  and(
                    eq(workflowExecution.executionId, executionId),
                    ne(workflowExecution.state, "completed"),
                  ),
                )
                .run(),
            (written) => written.changes > 0,
          );
          return result.changes > 0;
        },
        { behavior: "immediate" },
      ),
    );

    return {
      changed,
      execution: await this.get(executionId),
    };
  }

  /**
   * Get errors array for an execution
   *
   * @param executionId - The execution to get errors for
   * @returns Array of errors, empty if none, null if execution not found
   */
  async getErrors(executionId: string): Promise<ExecutionError[] | null> {
    const [row] = await this.db
      .select({ errors: workflowExecution.errors })
      .from(workflowExecution)
      .where(eq(workflowExecution.executionId, executionId))
      .limit(1);

    if (!row) {
      return null;
    }

    if (!row.errors) {
      return [];
    }

    try {
      return JSON.parse(row.errors) as ExecutionError[];
    } catch {
      return [];
    }
  }

  /**
   * Clear all errors for an execution
   *
   * @param executionId - The execution to clear errors for
   * @returns true if cleared, false if execution not found
   */
  async clearErrors(executionId: string): Promise<boolean> {
    const result = await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) =>
          trackExecutionChange(
            tx,
            executionId,
            () =>
              tx
                .update(workflowExecution)
                .set({ errors: null, refusalCount: 0, updatedAt: new Date() })
                .where(eq(workflowExecution.executionId, executionId))
                .run(),
            (written) => written.changes > 0,
          ),
        { behavior: "immediate" },
      ),
    );

    return result.changes > 0;
  }

  /**
   * Find active (running/waiting) child executions for a parent execution
   * Returns executionIds of children that are still running
   */
  async findActiveChildExecutions(parentExecutionId: string): Promise<string[]> {
    const rows = await this.db
      .select({ executionId: workflowExecution.executionId })
      .from(workflowExecution)
      .where(
        and(
          eq(workflowExecution.parentExecutionId, parentExecutionId),
          inArray(workflowExecution.state, ["running", "waiting"]),
        ),
      );

    return rows.map((row) => row.executionId);
  }
}
