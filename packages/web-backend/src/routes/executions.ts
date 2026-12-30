/**
 * Execution Management Routes
 * REST API endpoints for workflow execution viewing and context editing
 */

import { Router, Request, Response } from "express";
import { executionAnswer, mayReachExecution } from "./execution-answer.js";
import type { WorkflowRuntime } from "@mcp-moira/workflow-engine";
import { z } from "zod";
import { asyncHandler, createApiError } from "../middleware/error-middleware.js";
import {
  adjustmentVisit,
  projectExecutionProgress,
  prepareExecutionVariablePathWrite,
  prepareExecutionVariableWrite,
  queryExecutionVariables,
  readExecutionManagement,
} from "@mcp-moira/workflow-engine";
import { AuthenticatedRequest } from "../types/express-types.js";
import {
  ExecutionNotificationRepository,
  isExecutionParentReference,
  logAuditEventDirect,
  AuditAction,
  metadataRevision,
  RESOURCE_TYPES,
  ExecutionOverviewRepository,
  ExecutionChangeRepository,
  ExecutionRepository,
  WorkflowRepository,
  withReadSnapshot,
  type OverviewSort,
  type OverviewStatusFilter,
} from "@mcp-moira/shared";
import { executionTagsRevision, normalizeExecutionTags } from "@mcp-moira/shared/execution-tags";
import { overviewPage, overviewRows } from "../services/execution-overview.js";
import { changeCursor, changesAfter } from "../services/execution-change-stream.js";
import { parseExecutionStatusQuery } from "../utils/execution-status-query.js";
import { executionTaskTitles, withExecutionTaskTitles } from "../utils/execution-task-titles.js";
import {
  executionResponseFields,
  resolveOverviewQuery,
  OVERVIEW_IDLE_MS,
  type OverviewPeriod,
  type OverviewIdle,
} from "@mcp-moira/shared/execution-management";

/**
 * Whether this user may act on the execution **as its owner would**.
 *
 * Used by every route that reads or writes the run's own working state. An operator of the
 * installation does not qualify: operating Moira is not acting inside somebody's run.
 */
async function mayActOnExecution(
  runtime: WorkflowRuntime,
  userId: string,
  execution: { executionId: string; userId: string },
): Promise<boolean> {
  return runtime.bindings.services.authorization.can(userId, "use", {
    type: RESOURCE_TYPES.execution,
    id: execution.executionId,
    ownerId: execution.userId,
  });
}

export function createExecutionRoutes(getRuntime: () => WorkflowRuntime) {
  const router = Router();

  /** The optional route cursor of a projection request: a non-negative integer, or nothing. */
  function parseCursor(raw: unknown): number | undefined {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0)
      throw createApiError.validationFailed("at must be a non-negative integer visit number");
    return value;
  }

  router.post(
    "/:id/progress-image-token",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const authenticatedRequest = req as AuthenticatedRequest;
      const execution = await repository.getExecution(req.params.id);
      if (!execution) throw createApiError.notFound("Execution not found");
      if (!(await mayActOnExecution(runtime, authenticatedRequest.userId, execution)))
        throw createApiError.unauthorized("Access denied");
      if (req.body?.theme !== undefined && !["light", "dark"].includes(req.body.theme))
        throw createApiError.validationFailed("theme must be light or dark");
      if (
        req.body?.viewportWidth !== undefined &&
        (!Number.isInteger(req.body.viewportWidth) ||
          req.body.viewportWidth < 480 ||
          req.body.viewportWidth > 4096)
      )
        throw createApiError.validationFailed("viewportWidth must be an integer from 480 to 4096");
      if (req.body?.view !== undefined && !["cards", "process"].includes(req.body.view))
        throw createApiError.validationFailed("view must be cards or process");
      for (const field of ["hide", "collapse"] as const) {
        const value = req.body?.[field];
        if (value === undefined) continue;
        if (
          !Array.isArray(value) ||
          value.length > 100 ||
          value.some((id) => typeof id !== "string" || !id.trim() || id.length > 200)
        )
          throw createApiError.validationFailed(`${field} must be an array of block or node ids`);
      }
      const deviceId = z.string().uuid().optional().safeParse(req.body?.deviceId);
      if (!deviceId.success)
        throw createApiError.validationFailed("deviceId must be a device UUID");
      const grant = await runtime.progressImages.mint(
        execution.executionId,
        execution.userId,
        {
          theme: req.body?.theme,
          viewportWidth: req.body?.viewportWidth,
          view: req.body?.view,
          hide: req.body?.hide,
          collapse: req.body?.collapse,
        },
        deviceId.data,
      );
      res.json({ success: true, data: grant, timestamp: new Date().toISOString() });
    }),
  );

  router.get(
    "/:id/progress",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const authenticatedRequest = req as AuthenticatedRequest;
      const execution = await repository.getExecution(req.params.id);
      if (!execution) throw createApiError.notFound("Execution not found");
      if (
        !(await mayReachExecution(
          authenticatedRequest.userId,
          execution,
          runtime.bindings.services.authorization,
        ))
      ) {
        throw createApiError.unauthorized("Access denied");
      }
      const graph = await repository.getWorkflowGraph(execution.workflowId, execution.userId);
      if (!graph) throw createApiError.notFound("Workflow not found");
      const progress = projectExecutionProgress(graph, execution, {
        resolveRunUrl: runtime.bindings.runUrl,
        at: parseCursor(req.query.at),
      });
      if (progress.source === "metadata") {
        res.json({ success: true, data: progress, timestamp: new Date().toISOString() });
        return;
      }
      // Typical durations of the version this run started on over its owner's completed runs,
      // without the run itself.
      const statistics = progress.executionWorkflowVersion
        ? await runtime.statistics.forVersion(
            execution.workflowId,
            graph,
            progress.executionWorkflowVersion,
            { userId: execution.userId, excludeExecutionId: execution.executionId },
          )
        : null;
      res.json({
        success: true,
        data: { ...progress, statistics },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  router.post("/:id/answer", executionAnswer(getRuntime));

  /** Repeated tag parameters preserve commas inside a tag. Reject array syntax instead of ignoring it. */
  function executionTagFilter(query: Request["query"]): string[] | undefined {
    if (Object.keys(query).some((key) => key === "tags" || /^tags?\[/.test(key))) {
      throw createApiError.badRequest("Repeat the tag parameter for each selected tag");
    }
    if (query.tag === undefined) return undefined;
    return normalizeExecutionTags(typeof query.tag === "string" ? [query.tag] : query.tag);
  }

  /**
   * GET /api/executions
   * List user's executions with filters, sorting, and pagination (admins see all)
   * Query params: status, tag (repeatable), workflowId, search, sort, sortOrder, limit, offset, mine
   */
  router.get(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const userId = (req as AuthenticatedRequest).userId;
      const userInfo = (req as AuthenticatedRequest).userInfo;
      const isAdmin = userInfo?.isAdmin || false;

      const statusFilter = parseExecutionStatusQuery(req.query.status);
      const tags = executionTagFilter(req.query);
      const workflowId = req.query.workflowId as string | undefined;
      const search = req.query.search as string | undefined;
      const sort = (req.query.sort as "createdAt" | "updatedAt") || "createdAt";
      const sortOrder = (req.query.sortOrder as "asc" | "desc") || "desc";
      const limit = Math.min(Math.max(1, parseInt(req.query.limit as string) || 20), 100);
      const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
      // `mine=true` narrows an admin's list to their own runs, as every other user's list already is.
      const mine = req.query.mine === "true";

      // Get executions with filters
      const result = await withExecutionTaskTitles(runtime.bindings, (db) =>
        new ExecutionRepository(db).listSummaries(
          {
            userId: isAdmin && !mine ? undefined : userId, // Admins see all unless `mine`, users see only their own
            ...statusFilter,
            tags,
            workflowId,
            search,
            sort,
            sortOrder,
            limit,
            offset,
            actorId: userId,
          },
          runtime.bindings.services.authorization,
        ),
      );

      res.json({
        success: true,
        data: {
          executions: result.executions,
          total: result.total,
          limit,
          offset,
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  const OVERVIEW_STATUSES: OverviewStatusFilter[] = [
    "active",
    "waiting-user",
    "waiting-agent",
    "locked",
    "completed",
    "stopped",
    "all",
  ];
  const OVERVIEW_SORTS: OverviewSort[] = ["activity", "idle", "created"];
  const OVERVIEW_MAX_LIMIT = 100;

  /** An epoch-ms or ISO date query value, or undefined; anything else is a 400. */
  function overviewInstant(value: unknown, name: string): number | undefined {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string") throw createApiError.badRequest(`Invalid ${name}`);
    const parsed = /^-?\d+$/.test(value) ? Number(value) : Date.parse(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw createApiError.badRequest(`Invalid ${name}`);
    return parsed;
  }

  /**
   * GET /api/executions/overview
   * The signed-in user's runs as trees of root and child runs, one card each. Query: status
   * (active | waiting-user | waiting-agent | locked | completed | all; default active), refusals
   * (true: only runs with refusals), workflowId, search, idle (1h | 1d | 3d | 7d | 30d: no activity
   * for longer), activeFrom / activeTo (latest activity within), sort (activity | idle | created),
   * limit (1–100, default 50), offset; or ids (comma-separated, up to 100) for single rows. Only the
   * user's own runs are returned, for administrators too.
   */
  router.get(
    "/overview",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const userId = (req as AuthenticatedRequest).userId;
      const snapshot = <T>(read: (deps: Parameters<typeof overviewPage>[1]) => Promise<T>) =>
        withReadSnapshot(
          (db, sqlite) =>
            read({
              runUrl: runtime.bindings.runUrl,
              overview: new ExecutionOverviewRepository(sqlite),
              executions: new ExecutionRepository(db),
              workflows: new WorkflowRepository(db, runtime.bindings.services.authorization),
              notifications: new ExecutionNotificationRepository(db),
            }),
          runtime.bindings.services.sqlite,
        );

      if (typeof req.query.ids === "string") {
        const ids = req.query.ids
          .split(",")
          .map((id) => id.trim())
          .filter((id) => id.length > 0);
        if (ids.length > OVERVIEW_MAX_LIMIT) {
          throw createApiError.badRequest(`At most ${OVERVIEW_MAX_LIMIT} ids`);
        }
        const runs = await snapshot((deps) => overviewRows(userId, ids, deps));
        res.json({ success: true, data: { runs }, timestamp: new Date().toISOString() });
        return;
      }
      if (req.query.ids !== undefined) throw createApiError.badRequest("Invalid ids");

      const status = (req.query.status ?? "active") as OverviewStatusFilter;
      if (!OVERVIEW_STATUSES.includes(status)) throw createApiError.badRequest("Invalid status");
      const sort = (req.query.sort ?? "activity") as OverviewSort;
      if (!OVERVIEW_SORTS.includes(sort)) throw createApiError.badRequest("Invalid sort");
      const idle = req.query.idle as string | undefined;
      if (idle !== undefined && idle !== "" && !Object.hasOwn(OVERVIEW_IDLE_MS, idle)) {
        throw createApiError.badRequest("Invalid idle");
      }
      const period = req.query.period as OverviewPeriod | undefined;
      if (period !== undefined && !["7d", "30d", "all"].includes(period))
        throw createApiError.badRequest("Invalid period");
      for (const name of ["limit", "offset", "search", "workflowId", "idle", "period"] as const)
        if (req.query[name] !== undefined && typeof req.query[name] !== "string")
          throw createApiError.badRequest(`Invalid ${name}`);
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > OVERVIEW_MAX_LIMIT) {
        throw createApiError.badRequest("Invalid limit");
      }
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw createApiError.badRequest("Invalid offset");
      const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
      if (search.length > 200) throw createApiError.badRequest("Search is too long");
      const now = Date.now();
      let query;
      try {
        query = resolveOverviewQuery(
          {
            userId,
            status,
            refusalsOnly: req.query.refusals === "true" || req.query.refusals === "1",
            workflowId: typeof req.query.workflowId === "string" ? req.query.workflowId : undefined,
            search: search || undefined,
            period,
            idle: idle ? (idle as OverviewIdle) : undefined,
            activeFrom: overviewInstant(req.query.activeFrom, "activeFrom"),
            activeTo: overviewInstant(req.query.activeTo, "activeTo"),
            sort,
            limit,
            offset,
          },
          now,
        );
      } catch (error) {
        if (error instanceof RangeError) throw createApiError.badRequest(error.message);
        throw error;
      }
      const data = await snapshot((deps) => overviewPage(query, deps));
      res.json({ success: true, data, timestamp: new Date().toISOString() });
    }),
  );

  /**
   * GET /api/executions/overview/changes?after=<seq>
   * The signed-in user's run changes after a cursor, for a page that cannot hold the live stream:
   * `{ reset: false, events: [{ seq, executionId, kind }], lastSeq }`, or `{ reset: true, lastSeq }`
   * when the events after the cursor cannot be replayed. Without `after`: no events, only the position
   * to poll from.
   */
  router.get(
    "/overview/changes",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const userId = (req as AuthenticatedRequest).userId;
      const raw = req.query.after;
      const cursor = changeCursor(req);
      if (raw !== undefined && raw !== "" && cursor === undefined)
        throw createApiError.badRequest("Invalid after");
      const data = changesAfter(
        new ExecutionChangeRepository(runtime.bindings.services.sqlite),
        userId,
        cursor,
      );
      res.json({ success: true, data, timestamp: new Date().toISOString() });
    }),
  );

  /**
   * GET /api/executions/:id
   * Get execution detail with full context
   */
  router.get(
    "/:id",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId } = req.params;
      const authenticatedRequest = req as AuthenticatedRequest;
      const userId = authenticatedRequest.userId;

      const execution = await repository.getExecution(executionId);

      if (!execution) {
        throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
      }

      // Permission check: the owner reads their own execution, an operator inspects any.
      if (!(await mayReachExecution(userId, execution, runtime.bindings.services.authorization))) {
        throw createApiError.unauthorized("Access denied - not your execution", { executionId });
      }

      // Issue #421: Resolve workflow name
      const db = runtime.bindings.services.db;
      const names = await runtime.bindings.services.workflows.getManyForTaskTitles(
        [execution.workflowId],
        execution.userId,
      );
      const workflowName = names.get(execution.workflowId)?.name ?? null;
      const taskTitles = await executionTaskTitles(runtime.bindings, [execution]);

      // Lock enrichment for detail endpoint
      const lockService = runtime.bindings.services.lock;
      const activeLock = await lockService.getActiveLock(executionId);
      const management = await readExecutionManagement(
        repository,
        [execution],
        userId,
        new Set(activeLock ? [executionId] : []),
      );
      // The latest notification about the wait the run stands in, if it waits for its person.
      const waitingNotification = new ExecutionNotificationRepository(db).latestForCurrentWait(
        executionId,
      );

      res.json({
        success: true,
        data: {
          execution: {
            executionId: execution.executionId,
            workflowId: execution.workflowId,
            workflowName: workflowName,
            userId: execution.userId,
            ...executionResponseFields(execution.status, management.get(executionId)!),
            currentNodeId: execution.currentNodeId,
            waitingForInputNodeId: execution.waitingForInputNodeId,
            note: execution.note,
            taskTitle: taskTitles.get(executionId) ?? workflowName ?? "Workflow unavailable",
            taskIdentity: execution.taskIdentity ?? null,
            tags: execution.tags ?? [],
            canActOnExecution: await mayActOnExecution(runtime, userId, execution),
            canEditTags: execution.userId === userId,
            stopReason: execution.stopReason ?? null,
            parentExecutionId: execution.parentExecutionId ?? null,
            metadataRevisions: {
              parent: metadataRevision(execution.parentExecutionId ?? null),
              context: metadataRevision(execution.globalContext),
              reminders: metadataRevision(execution.reminders ?? []),
              taskIdentity: metadataRevision(execution.taskIdentity ?? null),
              tags: executionTagsRevision(execution.tags, execution.tagsChangeId),
            },
            reminders: execution.reminders ?? [],
            context: execution.globalContext,
            createdAt: execution.createdAt,
            updatedAt: execution.updatedAt,
            completedAt: execution.completedAt,
            error: execution.error, // deprecated, use errors array
            // Issue #386: Include full errors array for detail view
            errors: execution.errors ?? [],
            activeLock: activeLock
              ? {
                  id: activeLock.id,
                  nodeId: activeLock.nodeId,
                  reason: activeLock.reason,
                  status: activeLock.status,
                  createdAt: activeLock.createdAt,
                }
              : null,
            waitingNotification: waitingNotification
              ? {
                  kind: waitingNotification.kind,
                  state: waitingNotification.state,
                  createdAt: waitingNotification.createdAt,
                  sentAt: waitingNotification.sentAt,
                  deliveryStatus: waitingNotification.deliveryStatus,
                  deliveredChannels: waitingNotification.deliveredChannels,
                }
              : null,
          },
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  router.post(
    "/:id/stop",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const body = req.body as unknown;
      if (
        body === null ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "expectedRevision" && key !== "reason")
      )
        throw createApiError.validationFailed("expectedRevision and reason are required");
      const { expectedRevision, reason } = body as { expectedRevision: number; reason: string };
      const result = await runtime.stop.stop(
        req.params.id,
        (req as AuthenticatedRequest).userId,
        { expectedRevision, reason },
        "api",
      );
      res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    }),
  );

  router.put(
    "/:id/task-title",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { taskTitle, expectedRevision, expectedTaskIdentityRevision } = req.body ?? {};
      if (
        typeof taskTitle !== "string" ||
        !Number.isInteger(expectedRevision) ||
        expectedRevision < 0 ||
        typeof expectedTaskIdentityRevision !== "string" ||
        !/^[a-f0-9]{64}$/.test(expectedTaskIdentityRevision)
      ) {
        throw createApiError.validationFailed(
          "taskTitle, non-negative integer expectedRevision and expectedTaskIdentityRevision are required",
        );
      }
      const userId = (req as AuthenticatedRequest).userId;
      const result = await repository.updateExecutionTaskTitle(
        req.params.id,
        userId,
        expectedRevision,
        expectedTaskIdentityRevision,
        taskTitle,
      );
      res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    }),
  );

  const executionTagsRequest = z.strictObject({
    tags: z.array(z.string()),
    expectedRevision: z.number().int().nonnegative(),
    expectedTagsRevision: z.string().regex(/^[a-f0-9]{64}$/),
  });

  router.put(
    "/:id/tags",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const body = executionTagsRequest.safeParse(req.body);
      if (!body.success) {
        throw createApiError.validationFailed(
          "Provide tags, a non-negative integer expectedRevision and expectedTagsRevision",
        );
      }
      const userId = (req as AuthenticatedRequest).userId;
      const [execution] = await repository.getExecutionManagementHeaders([req.params.id]);
      if (!execution) throw createApiError.notFound("Execution not found");
      if (execution.userId !== userId) {
        throw createApiError.forbidden("Only the execution owner can edit tags");
      }
      const { tags, expectedRevision, expectedTagsRevision } = body.data;
      const result = await repository.updateExecutionTags(
        execution.executionId,
        userId,
        expectedRevision,
        expectedTagsRevision,
        tags,
      );
      res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    }),
  );

  router.get(
    "/:id/reminders",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const execution = await repository.getExecution(req.params.id);
      const userId = (req as AuthenticatedRequest).userId;
      if (!execution) throw createApiError.notFound("Execution not found");
      if (!(await mayActOnExecution(runtime, userId, execution)))
        throw createApiError.unauthorized("Access denied");
      const status = req.query.status as "active" | "cancelled" | undefined;
      const search = String(req.query.search ?? "").toLowerCase();
      const reminders = (execution.reminders ?? []).filter(
        (item) =>
          (!status || item.status === status) &&
          (!search || item.text.toLowerCase().includes(search)),
      );
      res.json({
        success: true,
        data: {
          reminders,
          revision: execution.revision,
          remindersRevision: metadataRevision(execution.reminders ?? []),
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  router.post(
    "/:id/reminders",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const userId = (req as AuthenticatedRequest).userId;
      const { text, idempotencyKey, expectedRevision, expectedRemindersRevision } = req.body;
      if (!Number.isInteger(expectedRevision))
        throw createApiError.validationFailed("integer expectedRevision is required");
      if (typeof expectedRemindersRevision !== "string")
        throw createApiError.validationFailed("expectedRemindersRevision is required");
      const result = await repository.mutateExecutionReminder(
        req.params.id,
        userId,
        expectedRevision,
        expectedRemindersRevision,
        { action: "add", text: typeof text === "string" ? text : "", idempotencyKey },
      );
      res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    }),
  );

  router.patch(
    "/:id/reminders/:reminderId",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const userId = (req as AuthenticatedRequest).userId;
      const { text, expectedRevision, expectedRemindersRevision } = req.body;
      if (!Number.isInteger(expectedRevision))
        throw createApiError.validationFailed("integer expectedRevision is required");
      if (typeof expectedRemindersRevision !== "string")
        throw createApiError.validationFailed("expectedRemindersRevision is required");
      const result = await repository.mutateExecutionReminder(
        req.params.id,
        userId,
        expectedRevision,
        expectedRemindersRevision,
        {
          action: "update",
          reminderId: req.params.reminderId,
          text: typeof text === "string" ? text : "",
        },
      );
      res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    }),
  );

  router.delete(
    "/:id/reminders/:reminderId",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const userId = (req as AuthenticatedRequest).userId;
      const expectedRevision = Number(req.body.expectedRevision);
      if (!Number.isInteger(expectedRevision))
        throw createApiError.validationFailed("integer expectedRevision is required");
      const expectedRemindersRevision = req.body.expectedRemindersRevision;
      if (typeof expectedRemindersRevision !== "string")
        throw createApiError.validationFailed("expectedRemindersRevision is required");
      const result = await repository.mutateExecutionReminder(
        req.params.id,
        userId,
        expectedRevision,
        expectedRemindersRevision,
        { action: "cancel", reminderId: req.params.reminderId },
      );
      res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    }),
  );

  router.get(
    "/:id/variables",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const userId = (req as AuthenticatedRequest).userId;
      const execution = await repository.getExecution(req.params.id);
      if (!execution || !(await mayActOnExecution(runtime, userId, execution)))
        throw createApiError.unauthorized("Access denied");
      const graph = await repository.getWorkflowGraph(execution.workflowId, userId);
      if (!graph) throw createApiError.notFound("Workflow not found");
      const result = queryExecutionVariables(execution, graph, {
        names: String(req.query.names ?? "")
          .split(",")
          .filter(Boolean),
        search: String(req.query.search ?? ""),
        types: String(req.query.types ?? "")
          .split(",")
          .filter(Boolean),
        editable: req.query.editable === undefined ? undefined : req.query.editable === "true",
        hasValue: req.query.hasValue === undefined ? undefined : req.query.hasValue === "true",
        writePhase:
          req.query.writePhase === "current" || req.query.writePhase === "other"
            ? req.query.writePhase
            : undefined,
      });
      res.json({
        success: true,
        data: result,
      });
    }),
  );

  router.put(
    "/:id/variables/:name",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const userId = (req as AuthenticatedRequest).userId;
      const execution = await repository.getExecution(req.params.id);
      if (!execution || !(await mayActOnExecution(runtime, userId, execution)))
        throw createApiError.unauthorized("Access denied");
      const graph = await repository.getWorkflowGraph(execution.workflowId, userId);
      if (!graph) throw createApiError.notFound("Workflow not found");
      if (!Number.isInteger(req.body.expectedRevision))
        throw createApiError.validationFailed("integer expectedRevision is required");
      if (typeof req.body.expectedContextRevision !== "string")
        throw createApiError.validationFailed("expectedContextRevision is required");
      const updated = prepareExecutionVariableWrite(
        execution,
        graph,
        req.params.name,
        req.body.value,
        req.body.expectedRevision,
        req.body.expectedContextRevision,
      );
      await repository.updateExecutionContext(
        req.params.id,
        { variables: { [req.params.name]: updated.globalContext.variables[req.params.name] } },
        req.body.expectedRevision,
        req.body.expectedContextRevision,
        adjustmentVisit(
          execution,
          { [req.params.name]: updated.globalContext.variables[req.params.name] },
          { role: "user", userId },
        ),
      );
      await logAuditEventDirect(runtime.audit, {
        userId,
        action: AuditAction.EXECUTION_UPDATE_CONTEXT,
        resource: "execution",
        resourceId: req.params.id,
        source: "api",
        metadata: {
          action: "set-variable",
          variableName: req.params.name,
          revision: updated.revision,
        },
      });
      res.json({
        success: true,
        data: {
          name: req.params.name,
          value: req.body.value,
          revision: updated.revision,
          contextRevision: metadataRevision(updated.globalContext),
        },
      });
    }),
  );

  /**
   * POST /api/executions/:id/parent
   * Attach a same-owner running parent once, using optimistic concurrency.
   */
  router.post(
    "/:id/parent",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId } = req.params;
      const userId = (req as AuthenticatedRequest).userId;
      const { parentExecutionId, expectedRevision, expectedParentRevision } = req.body;
      if (
        typeof parentExecutionId !== "string" ||
        !Number.isInteger(expectedRevision) ||
        typeof expectedParentRevision !== "string"
      ) {
        throw createApiError.validationFailed(
          "parentExecutionId, integer expectedRevision, and expectedParentRevision are required",
          { executionId },
        );
      }
      if (!isExecutionParentReference(parentExecutionId)) {
        throw createApiError.validationFailed('parentExecutionId must be a UUID or "none"', {
          executionId,
        });
      }
      const updated = await repository.setExecutionParent(
        executionId,
        parentExecutionId === "none" ? null : parentExecutionId,
        userId,
        expectedRevision,
        expectedParentRevision,
      );
      res.json({
        success: true,
        data: {
          executionId,
          parentExecutionId: updated.parentExecutionId ?? null,
          revision: updated.revision,
          parentRevision: metadataRevision(updated.parentExecutionId ?? null),
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  /**
   * PUT /api/executions/:id/context
   * Update execution context variables (only for waiting status)
   * Size validation handled by repository layer (max 10MB)
   */
  router.put(
    "/:id/context",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId } = req.params;
      const userId = (req as AuthenticatedRequest).userId;
      const { variables, nodeStates, variablePath, expectedRevision, expectedContextRevision } =
        req.body;

      // Get execution
      const execution = await repository.getExecution(executionId);

      if (!execution) {
        throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
      }

      // Parent linkage and execution policy grant no authority. This owner route never elevates an
      // administrator into another user's workflow execution.
      if (execution.userId !== userId) {
        throw createApiError.unauthorized("Access denied - not your execution", { executionId });
      }

      // Only allow editing for "running" status executions (Issue #386: "waiting" merged into "running")
      if (execution.status !== "running") {
        throw createApiError.badRequest(
          `Cannot edit context - execution is ${execution.status}. Only running executions can be edited.`,
          { executionId, status: execution.status },
        );
      }
      if (!Number.isInteger(expectedRevision)) {
        throw createApiError.validationFailed("integer expectedRevision is required", {
          executionId,
        });
      }
      if (typeof expectedContextRevision !== "string") {
        throw createApiError.validationFailed("expectedContextRevision is required", {
          executionId,
        });
      }

      // Per-path update: set a value at any nesting path inside variables without overwriting
      // the rest of the object. Body: { variablePath: (string|number)[], value }.
      if (variablePath !== undefined) {
        if (!Array.isArray(variablePath) || variablePath.length === 0) {
          throw createApiError.validationFailed(
            "variablePath must be a non-empty array of path segments",
            { executionId },
          );
        }
        const graph = await repository.getWorkflowGraph(execution.workflowId, userId);
        if (!graph) throw createApiError.notFound("Workflow not found");
        const updated = prepareExecutionVariablePathWrite(
          execution,
          graph,
          variablePath,
          req.body.value,
          expectedRevision,
          expectedContextRevision,
        );
        await repository.updateExecutionContext(
          executionId,
          {
            variables: {
              [String(variablePath[0])]: updated.globalContext.variables[String(variablePath[0])],
            },
          },
          expectedRevision,
          expectedContextRevision,
          adjustmentVisit(
            execution,
            {
              [String(variablePath[0])]: updated.globalContext.variables[String(variablePath[0])],
            },
            { role: "user", userId },
          ),
        );
        const variablePathText = variablePath
          .map((segment, index) =>
            typeof segment === "number" ? `[${segment}]` : index === 0 ? segment : `.${segment}`,
          )
          .join("");
        await logAuditEventDirect(runtime.audit, {
          userId,
          action: AuditAction.EXECUTION_UPDATE_CONTEXT,
          resource: "execution",
          resourceId: executionId,
          source: "api",
          metadata: {
            action: "set-variable-path",
            variablePath: variablePathText,
            revision: updated.revision,
          },
        });
        res.json({
          success: true,
          data: {
            executionId,
            updated: true,
            revision: updated.revision,
            contextRevision: metadataRevision(updated.globalContext),
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Validate input
      if (!variables && !nodeStates) {
        throw createApiError.validationFailed(
          "At least one of variables or nodeStates must be provided",
          { executionId },
        );
      }

      throw createApiError.badRequest(
        "Arbitrary variables/nodeStates mutation is disabled; use the policy-governed variable API",
      );
    }),
  );

  /**
   * GET /api/executions/:id/locks
   * List locks for user's own execution (all locks: active + historical)
   */
  router.get(
    "/:id/locks",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId } = req.params;
      const userId = (req as AuthenticatedRequest).userId;
      const execution = await repository.getExecution(executionId);

      if (!execution) {
        throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
      }

      // Permission check: the owner reads locks on their own execution, an operator inspects any.
      if (!(await mayReachExecution(userId, execution, runtime.bindings.services.authorization))) {
        throw createApiError.unauthorized("Access denied - not your execution", { executionId });
      }

      const lockService = runtime.bindings.services.lock;
      const locks = await lockService.listLocks(executionId);

      res.json({
        success: true,
        data: {
          locks: locks.map((lock) => ({
            id: lock.id,
            nodeId: lock.nodeId,
            reason: lock.reason,
            lockedBy: lock.lockedBy,
            status: lock.status,
            // The PIN is stored hashed and shown only once at creation; it is never
            // returned here. Lost-PIN recovery is via owner/admin unlock (no PIN).
            createdAt: lock.createdAt,
            unlockedAt: lock.unlockedAt,
          })),
          total: locks.length,
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  /**
   * POST /api/executions/:id/locks/:lockId/validate-pin
   * Submit PIN to validate and unlock a lock on user's own execution
   */
  router.post(
    "/:id/locks/:lockId/validate-pin",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId, lockId } = req.params;
      const userId = (req as AuthenticatedRequest).userId;
      const { pin } = req.body;

      if (!pin || typeof pin !== "string") {
        throw createApiError.validationFailed("PIN is required", { executionId, lockId });
      }

      const execution = await repository.getExecution(executionId);

      if (!execution) {
        throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
      }

      // Permission check: the owner validates on their own execution, an operator inspects any.
      if (!(await mayReachExecution(userId, execution, runtime.bindings.services.authorization))) {
        throw createApiError.unauthorized("Access denied - not your execution", { executionId });
      }

      const lockService = runtime.bindings.services.lock;
      const lock = await lockService.getLock(lockId);

      if (!lock) {
        throw createApiError.notFound(`Lock '${lockId}' not found`, { executionId, lockId });
      }

      // Verify lock belongs to this execution
      if (lock.executionId !== executionId) {
        throw createApiError.badRequest("Lock does not belong to this execution", {
          executionId,
          lockId,
        });
      }

      const result = await lockService.validatePin(lockId, pin);

      res.json({
        success: true,
        data: {
          valid: result.valid,
          lockStatus: result.lockStatus,
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  /**
   * POST /api/executions/:id/locks/:lockId/unlock
   * Owner unlock - execution owner can unlock without PIN via web UI
   */
  router.post(
    "/:id/locks/:lockId/unlock",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId, lockId } = req.params;
      const userId = (req as AuthenticatedRequest).userId;

      const execution = await repository.getExecution(executionId);

      if (!execution) {
        throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
      }

      // Only the execution owner can unlock (not admin — admin has their own endpoint)
      if (execution.userId !== userId) {
        throw createApiError.unauthorized("Access denied - not your execution", { executionId });
      }

      const lockService = runtime.bindings.services.lock;
      const lock = await lockService.getLock(lockId);

      if (!lock) {
        throw createApiError.notFound(`Lock '${lockId}' not found`, { executionId, lockId });
      }

      if (lock.executionId !== executionId) {
        throw createApiError.badRequest("Lock does not belong to this execution", {
          executionId,
          lockId,
        });
      }

      if (lock.status !== "active") {
        throw createApiError.badRequest(`Lock is already '${lock.status}', cannot unlock`, {
          executionId,
          lockId,
        });
      }

      await lockService.ownerUnlock(lockId, userId);

      res.json({
        success: true,
        data: { lockId, status: "unlocked", ownerUnlock: true },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  /**
   * POST /api/executions/:id/lock
   * Create a lock on user's own running execution via web UI
   */
  router.post(
    "/:id/lock",
    asyncHandler(async (req: Request, res: Response) => {
      const runtime = getRuntime();
      const repository = runtime.repository;
      const { id: executionId } = req.params;
      const userId = (req as AuthenticatedRequest).userId;
      const { reason } = req.body as { reason?: string };

      if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
        throw createApiError.badRequest("reason is required", { executionId });
      }

      const execution = await repository.getExecution(executionId);

      if (!execution) {
        throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
      }

      if (execution.userId !== userId) {
        throw createApiError.unauthorized("Access denied - not your execution", { executionId });
      }

      if (execution.status !== "running") {
        throw createApiError.badRequest(
          `Cannot lock execution with status '${execution.status}'. Only running executions can be locked.`,
          { executionId, status: execution.status },
        );
      }

      const lockService = runtime.bindings.services.lock;
      const existingLock = await lockService.getActiveLock(executionId);
      if (existingLock) {
        throw createApiError.badRequest("Execution already has an active lock", {
          executionId,
          existingLockId: existingLock.id,
        });
      }

      const nodeId = execution.currentNodeId ?? "web-lock";
      const result = await lockService.createLock({
        executionId,
        nodeId,
        reason: reason.trim(),
        lockedBy: userId,
      });

      res.json({
        success: true,
        data: { lockId: result.lockId, pin: result.pin, locked: true },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  return router;
}
