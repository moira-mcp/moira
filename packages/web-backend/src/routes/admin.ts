import { webWorkflow } from "../services/web-workflow.js";
/**
 * Admin API Routes
 * Admin-only endpoints for system management
 */

import { executeDrizzleWrite, withDrizzleWrite } from "@mcp-moira/shared";
import { Router, Request, Response } from "express";
import {
  TrustedExtensionChannelApprovalService,
  readExecutionManagement,
} from "@mcp-moira/workflow-engine";
import { asyncHandler, createApiError } from "../middleware/error-middleware.js";
import { apiLimiter } from "../middleware/rate-limit-middleware.js";
import type { AuthenticatedRequest } from "../types/express-types.js";
import { auth } from "../auth.js";
import {
  isEmailConfigured,
  logAuditEvent,
  AuditAction,
  getBaseUrl,
  getDbPath,
  getArtifactUrl,
  getFeatureResolver,
  AdminAnalyticsRepository,
  ExecutionRepository,
  parseUserIdSelection,
  MCP_TEXT_KEYS,
  MCP_AGENT_CATEGORY,
  MCP_MODEL_CATEGORY,
  getSqliteInstance,
  getWorkflowReconciliationStatusSummary,
  clampPagination,
} from "@mcp-moira/shared";
import * as sharedEmail from "@mcp-moira/shared";
import { isCodespaceReadinessDegraded } from "@mcp-moira/shared";
import { getCodespaceObservabilityService } from "../services/codespace-services.js";
import { getCodespaceConnectionService } from "../services/codespace-services.js";
import { getScopedCredentialService } from "../services/scoped-credential-factory.js";
import { sendConditionalRead } from "../utils/conditional-read.js";
import { parseExecutionStatusQuery } from "../utils/execution-status-query.js";
import { executionTaskTitles, withExecutionTaskTitles } from "../utils/execution-task-titles.js";
import {
  executionDisplayStatus,
  executionResponseFields,
} from "@mcp-moira/shared/execution-management";
import { artifactFileSizeMbToBytes } from "@mcp-moira/shared/artifact-size-policy";

const router = Router();

function optionalListInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "" || !Number.isSafeInteger(Number(value))) {
    throw createApiError.validationFailed(`${name} must be an integer`);
  }
  return Number(value);
}

/**
 * GET /api/admin/settings/definitions - List all setting definitions (including adminOnly)
 * Query params: category (optional)
 */
router.get(
  "/settings/definitions",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { category } = req.query;

    const definitions = await repository.getSettingDefinitions(category as string);

    res.json({
      success: true,
      data: definitions,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/settings/definitions - Create setting definition
 */
router.post(
  "/settings/definitions",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const definition = req.body;

    // Validate required fields
    if (!definition.key || !definition.type || !definition.category || !definition.label) {
      throw createApiError.validationFailed("Missing required fields: key, type, category, label");
    }

    // Create definition via repository
    await repository.createSettingDefinition({
      key: definition.key,
      type: definition.type,
      category: definition.category,
      label: definition.label,
      description: definition.description || null,
      defaultValue: definition.defaultValue || null,
      required: definition.required || false,
      validation: definition.validation || null,
      adminOnly: definition.adminOnly || false,
      protected: definition.protected || false,
    });

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_SETTINGS_CREATE_DEFINITION,
      resource: "settingDefinition",
      resourceId: definition.key,
      metadata: { key: definition.key, type: definition.type },
    });

    res.json({
      success: true,
      data: { key: definition.key, created: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PUT /api/admin/settings/definitions/:key - Update setting definition
 */
router.put(
  "/settings/definitions/:key",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { key } = req.params;
    const updates = req.body;

    // Get existing definition
    const existing = await repository.getSettingDefinition(key);
    if (!existing) {
      throw createApiError.notFound(`Setting definition not found: ${key}`, { key });
    }

    // Delete and recreate with updates (no update method in repository)
    await repository.deleteSettingDefinition(key);
    await repository.createSettingDefinition({
      key,
      type: updates.type || existing.type,
      category: updates.category || existing.category,
      label: updates.label || existing.label,
      description: updates.description !== undefined ? updates.description : existing.description,
      defaultValue:
        updates.defaultValue !== undefined ? updates.defaultValue : existing.defaultValue,
      required: updates.required !== undefined ? updates.required : existing.required,
      validation: updates.validation !== undefined ? updates.validation : existing.validation,
      adminOnly: updates.adminOnly !== undefined ? updates.adminOnly : existing.adminOnly,
      protected: updates.protected !== undefined ? updates.protected : existing.protected,
    });

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_SETTINGS_UPDATE_DEFINITION,
      resource: "settingDefinition",
      resourceId: key,
      metadata: { key },
    });

    res.json({
      success: true,
      data: { key, updated: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/admin/settings/definitions/:key - Delete setting definition
 */
router.delete(
  "/settings/definitions/:key",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { key } = req.params;

    // Delete definition (cascades to user values)
    // Repository will throw error if definition is protected
    await repository.deleteSettingDefinition(key);

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_SETTINGS_DELETE_DEFINITION,
      resource: "settingDefinition",
      resourceId: key,
      metadata: { key },
    });

    res.json({
      success: true,
      data: { key, deleted: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/settings/definitions/export - Export all setting definitions (schema)
 */
router.get(
  "/settings/definitions/export",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const definitions = await repository.getSettingDefinitions();

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_SETTINGS_EXPORT_SCHEMA,
      resource: "settingDefinition",
      resourceId: "all",
      metadata: { count: definitions.length },
    });

    const exportData = {
      version: "1.0",
      exportedAt: new Date().toISOString(),
      definitions: definitions.map((def) => ({
        key: def.key,
        type: def.type,
        category: def.category,
        label: def.label,
        description: def.description,
        defaultValue: def.defaultValue,
        required: def.required,
        validation: def.validation,
        adminOnly: def.adminOnly,
        protected: def.protected,
      })),
    };

    res.json({
      success: true,
      data: exportData,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/users - List all users
 * Query params: search, limit, offset
 */
router.get(
  "/users",
  asyncHandler(async (req: Request, res: Response) => {
    const projection = req.query.projection;
    if (projection !== undefined && projection !== "lookup")
      throw createApiError.validationFailed("Invalid user list projection");
    const search = req.query.search as string | undefined;
    const sort = req.query.sort as string | undefined;
    const sortOrder = req.query.sortOrder as "asc" | "desc" | undefined;
    const limit = parseInt(req.query.limit as string) || undefined;
    const offset = parseInt(req.query.offset as string) || undefined;

    const { getDatabase, UserRepository } = await import("@mcp-moira/shared");
    const db = getDatabase();
    const userRepo = new UserRepository(db);

    const filter = {
      ids: req.query.ids === undefined ? undefined : parseUserIdSelection(req.query.ids),
      search,
      sort: sort as "email" | "name" | "createdAt" | undefined,
      sortOrder,
      limit,
      offset,
    };

    if (projection === "lookup") {
      const result = await userRepo.listAdminLookup(filter);
      sendConditionalRead(
        req,
        res,
        {
          users: result.users,
          total: result.total,
          limit: Math.min(Math.max(1, limit ?? 20), 100),
          offset: Math.max(0, offset ?? 0),
        },
        { scope: (req as AuthenticatedRequest).userId },
      );
      return;
    }

    const result = await userRepo.listAdmin(filter);

    const activity = new AdminAnalyticsRepository(db).userActivities(
      result.users.map((item) => item.id),
    );
    res.json({
      success: true,
      data: {
        users: result.users.map((item) => ({ ...item, ...activity.get(item.id) })),
        total: result.total,
        limit: limit ?? 20,
        offset: offset ?? 0,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/users/:id - Get user details
 */
router.get(
  "/users/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;

    const { user, session, emailLog, getDatabase } = await import("@mcp-moira/shared");
    const { eq, desc } = await import("drizzle-orm");
    const db = getDatabase();

    // Get user
    const [userData] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!userData) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Get sessions
    const sessions = await db
      .select({
        id: session.id,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        ipAddress: session.ipAddress,
        userAgent: session.userAgent,
      })
      .from(session)
      .where(eq(session.userId, id));

    // Get email history
    const emails = await db
      .select()
      .from(emailLog)
      .where(eq(emailLog.userId, id))
      .orderBy(desc(emailLog.createdAt))
      .limit(50);

    // Get workflow count
    const { workflow: ownWorkflow } = await import("@mcp-moira/shared");
    const { count, and } = await import("drizzle-orm");
    const [ownCount] = await db
      .select({ count: count() })
      .from(ownWorkflow)
      .where(and(eq(ownWorkflow.userId, id), eq(ownWorkflow.deleted, false)));

    // Get blockedBy admin name if user is blocked
    let blockedByName: string | null = null;
    if (userData.blockedBy) {
      const [blockedByUser] = await db
        .select({
          name: user.name,
          email: user.email,
        })
        .from(user)
        .where(eq(user.id, userData.blockedBy))
        .limit(1);
      blockedByName = blockedByUser?.name || blockedByUser?.email || null;
    }

    res.json({
      success: true,
      data: {
        user: {
          id: userData.id,
          email: userData.email,
          name: userData.name,
          isAdmin: userData.isAdmin,
          emailVerified: userData.emailVerified,
          approvedAt: userData.approvedAt,
          blocked: userData.blocked,
          blockedAt: userData.blockedAt,
          blockedReason: userData.blockedReason,
          blockedBy: userData.blockedBy,
          blockedByName,
          passwordResetRequired: userData.passwordResetRequired,
          passwordResetRequestedAt: userData.passwordResetRequestedAt,
          passwordResetRequestedBy: userData.passwordResetRequestedBy,
          createdAt: userData.createdAt,
          updatedAt: userData.updatedAt,
        },
        stats: {
          workflowsCount: ownCount?.count ?? 0,
          sessionsCount: sessions.length,
          emailsCount: emails.length,
        },
        sessions,
        emails,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/approve - Approve a pending account.
 * The service performs the conditional transition and audit insert in one
 * transaction, making retries and overlapping requests idempotent.
 */
router.post(
  "/users/:id/approve",
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const currentUserId = (req as AuthenticatedRequest).userId;
    if (!getFeatureResolver().isEnabled("accountApproval", { userId: currentUserId })) {
      throw createApiError.forbidden("Account approval is not enabled for this deployment");
    }
    const result = await webWorkflow().bindings.services.user.approveAccount(currentUserId, id);

    if (result.status === "not-found") {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    res.json({
      success: true,
      data: {
        id,
        approvedAt: result.approvedAt,
        approved: true,
        alreadyApproved: result.status === "already-approved",
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/block - Block user and revoke all sessions
 */
router.post(
  "/users/:id/block",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const { reason } = req.body ?? {};

    // Prevent admin from blocking themselves
    const currentUserId = (req as AuthenticatedRequest).userId;
    if (id === currentUserId) {
      throw createApiError.badRequest("Cannot block your own account");
    }

    const { user, session, oauthAccessToken, oauthRefreshToken, oauthConsent, getDatabase } =
      await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Check user exists
    const [existing] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!existing) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Block user
    await executeDrizzleWrite(
      db,
      db
        .update(user)
        .set({
          blocked: true,
          blockedAt: new Date().toISOString(),
          blockedReason: reason || null,
          blockedBy: currentUserId,
        })
        .where(eq(user.id, id)),
    );

    // Revoke all sessions, OAuth tokens, and OAuth consents
    const deletedSessions = await executeDrizzleWrite(
      db,
      db.delete(session).where(eq(session.userId, id)).returning(),
    );
    const deletedOAuthTokens = await withDrizzleWrite(db, () =>
      db.transaction((tx) => {
        const deleted = tx
          .delete(oauthAccessToken)
          .where(eq(oauthAccessToken.userId, id))
          .returning({ id: oauthAccessToken.id })
          .all();
        tx.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, id)).run();
        return deleted;
      }),
    );
    const deletedOAuthConsents = await executeDrizzleWrite(
      db,
      db.delete(oauthConsent).where(eq(oauthConsent.userId, id)).returning(),
    );

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_BLOCK_USER,
      resource: "user",
      resourceId: id,
      metadata: {
        reason,
        revokedSessions: deletedSessions.length,
        revokedOAuthTokens: deletedOAuthTokens.length,
        revokedOAuthConsents: deletedOAuthConsents.length,
      },
    });

    try {
      await getScopedCredentialService().disposeUser(id);
    } catch {
      res.status(503).json({
        success: false,
        error: {
          code: "SCOPED_CREDENTIAL_DISPOSAL_PENDING",
          message: "The account is blocked. GitHub credential retirement is still pending.",
        },
        data: { id, blocked: true, credentialRetirementPending: true },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    res.json({
      success: true,
      data: {
        id,
        blocked: true,
        revokedSessions: deletedSessions.length,
        revokedOAuthTokens: deletedOAuthTokens.length,
        revokedOAuthConsents: deletedOAuthConsents.length,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/unblock - Unblock user
 */
router.post(
  "/users/:id/unblock",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;

    const { user, getDatabase } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Check user exists
    const [existing] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!existing) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Unblock user
    await executeDrizzleWrite(
      db,
      db
        .update(user)
        .set({
          blocked: false,
          blockedAt: null,
          blockedReason: null,
          blockedBy: null,
        })
        .where(eq(user.id, id)),
    );

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_UNBLOCK_USER,
      resource: "user",
      resourceId: id,
    });

    res.json({
      success: true,
      data: { id, unblocked: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/verify-email - Directly verify user's email (no email sent)
 */
router.post(
  "/users/:id/verify-email",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;

    const { user, getDatabase } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Get user
    const [userData] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!userData) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Set emailVerified to true
    await executeDrizzleWrite(
      db,
      db
        .update(user)
        .set({
          emailVerified: true,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(user.id, id)),
    );

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_VERIFY_EMAIL,
      resource: "user",
      resourceId: id,
    });

    res.json({
      success: true,
      data: { id, emailVerified: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/send-verification - Send verification email
 */
router.post(
  "/users/:id/send-verification",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;

    if (!isEmailConfigured()) {
      throw createApiError.badRequest("Email delivery is unavailable", {
        code: "EMAIL_DELIVERY_UNAVAILABLE",
        delivery: sharedEmail.getEmailDeliveryStatus(),
      });
    }

    const { user, getDatabase } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Get user
    const [userData] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!userData) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Reuse Better Auth's signed verification token and configured email
    // delivery. A hand-written verification row is not compatible with its
    // JWT-based /verify-email endpoint.
    await auth.api.sendVerificationEmail({
      body: { email: userData.email, callbackURL: `${getBaseUrl()}/app` },
      headers: new Headers(),
    });

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_SEND_VERIFICATION,
      resource: "user",
      resourceId: id,
    });

    const suppressed = sharedEmail.shouldSuppressTestRecipient(userData.email);

    res.json({
      success: true,
      data: {
        id,
        emailSent: !suppressed,
        delivery: suppressed
          ? {
              state: "test",
              provider: "test",
              available: false,
              reason: "Recipient was routed to the explicitly enabled test sink",
            }
          : sharedEmail.getEmailDeliveryStatus(),
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/send-reset - Send password reset email
 */
router.post(
  "/users/:id/send-reset",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;

    if (!isEmailConfigured()) {
      throw createApiError.badRequest("Email delivery is unavailable", {
        code: "EMAIL_DELIVERY_UNAVAILABLE",
        delivery: sharedEmail.getEmailDeliveryStatus(),
      });
    }

    const { user, getDatabase } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Get user
    const [userData] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!userData) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Reuse Better Auth's reset-password record shape and configured delivery.
    // The token is stored under reset-password:<token>, exactly as its callback
    // and password mutation endpoints consume it.
    await auth.api.requestPasswordReset({
      body: { email: userData.email, redirectTo: `${getBaseUrl()}/reset-password` },
      headers: new Headers(),
    });

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_SEND_RESET,
      resource: "user",
      resourceId: id,
    });

    const suppressed = sharedEmail.shouldSuppressTestRecipient(userData.email);

    res.json({
      success: true,
      data: {
        id,
        emailSent: !suppressed,
        delivery: suppressed
          ? {
              state: "test",
              provider: "test",
              available: false,
              reason: "Recipient was routed to the explicitly enabled test sink",
            }
          : sharedEmail.getEmailDeliveryStatus(),
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/emails - List all emails
 */
router.get(
  "/emails",
  asyncHandler(async (req: Request, res: Response) => {
    const { userId, type, status } = req.query;

    const { emailLog, user, getDatabase } = await import("@mcp-moira/shared");
    const { eq, desc, and } = await import("drizzle-orm");
    const db = getDatabase();

    // Build query conditions
    const conditions = [];
    if (userId && typeof userId === "string") {
      conditions.push(eq(emailLog.userId, userId));
    }
    if (type && typeof type === "string") {
      conditions.push(eq(emailLog.type, type));
    }
    if (status && typeof status === "string") {
      conditions.push(eq(emailLog.status, status));
    }

    // Get emails with user info
    let query = db
      .select({
        id: emailLog.id,
        userId: emailLog.userId,
        type: emailLog.type,
        to: emailLog.to,
        subject: emailLog.subject,
        messageId: emailLog.messageId,
        status: emailLog.status,
        error: emailLog.error,
        createdAt: emailLog.createdAt,
      })
      .from(emailLog);

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    const emails = await query.orderBy(desc(emailLog.createdAt)).limit(100);

    // Get user emails for enrichment
    const users = await db
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
      })
      .from(user);

    const userMap = new Map(users.map((u) => [u.id, { email: u.email, name: u.name }]));

    const enrichedEmails = emails.map((e) => ({
      ...e,
      userEmail: userMap.get(e.userId)?.email || null,
      userName: userMap.get(e.userId)?.name || null,
    }));

    res.json({
      success: true,
      data: enrichedEmails,
      timestamp: new Date().toISOString(),
    });
  }),
);

async function getAdminSystemStatus() {
  const repository = webWorkflow().repository;
  const fs = await import("fs/promises");
  const definitions = await repository.getSettingDefinitions();
  const workflowReconciliation = getWorkflowReconciliationStatusSummary(getSqliteInstance());
  const dbPath = getDbPath();
  let databaseSize = 0;
  try {
    const stats = await fs.stat(dbPath);
    databaseSize = stats.size;
  } catch {
    // A missing database file is reported as zero bytes, matching the existing contract.
  }

  const codespaces = await getCodespaceObservabilityService().readiness();
  const codespacesDegraded = isCodespaceReadinessDegraded(codespaces);

  return {
    totalDefinitions: definitions.length,
    systemHealth: {
      backendStatus:
        workflowReconciliation.status === "ok" && !codespacesDegraded ? "healthy" : "degraded",
      databaseSize,
      workflowReconciliation,
      codespaces,
    },
  };
}

/**
 * GET /api/admin/system-status - Deployment-neutral system status
 */
router.get(
  "/system-status",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({
      success: true,
      data: await getAdminSystemStatus(),
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/stats - Installation-wide workflow and execution statistics
 *
 * The server mount protects this handler with adminAnalytics before the
 * repository reads below can run.
 */
router.get(
  "/stats",
  asyncHandler(async (_req: Request, res: Response) => {
    const { getDatabase, workflow, workflowExecution } = await import("@mcp-moira/shared");
    const { count, eq, desc, sql, and, isNull } = await import("drizzle-orm");
    const db = getDatabase();
    const [workflows] = await db
      .select({ count: count() })
      .from(workflow)
      .where(sql`coalesce(${workflow.deleted},0)=0`);
    const [executions] = await db.select({ count: count() }).from(workflowExecution);
    const [active] = await db
      .select({ count: count() })
      .from(workflowExecution)
      .where(and(eq(workflowExecution.state, "running"), isNull(workflowExecution.stopReason)));
    const recent = await db
      .select({
        id: workflowExecution.executionId,
        workflowId: workflowExecution.workflowId,
        status: workflowExecution.state,
        stopReason: workflowExecution.stopReason,
        timestamp: workflowExecution.createdAt,
      })
      .from(workflowExecution)
      .orderBy(desc(workflowExecution.createdAt))
      .limit(10);
    const management = new Map(
      (
        await new ExecutionRepository(db).getManyManagementHeaders(recent.map((item) => item.id))
      ).map((header) => [header.executionId, header]),
    );
    res.json({
      success: true,
      data: {
        totalWorkflows: workflows.count,
        totalExecutions: executions.count,
        ...(await getAdminSystemStatus()),
        activeExecutions: active.count,
        recentActivity: recent.map((item) => ({
          ...item,
          displayStatus: executionDisplayStatus(
            management.get(item.id) ?? {
              status: item.status,
              stopReason: item.stopReason,
              hasActiveLock: false,
              gateWaiting: false,
              awaitingUser: false,
            },
          ),
          stopReason: management.get(item.id)?.stopReason ?? item.stopReason,
          timestamp: item.timestamp?.getTime() ?? null,
          action: `Workflow execution ${item.status}`,
        })),
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PUT /api/admin/users/:id - Update user
 */
router.put(
  "/users/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const { name, isAdmin, passwordResetRequired } = req.body;

    const { user, getDatabase } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Check user exists
    const existing = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (existing.length === 0) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Prevent admin from removing their own admin status
    const currentUserId = (req as AuthenticatedRequest).userId;
    if (id === currentUserId && isAdmin === false) {
      throw createApiError.badRequest("Cannot remove your own admin status");
    }

    // Update user
    const updates: {
      name?: string;
      isAdmin?: boolean;
      passwordResetRequired?: boolean;
      passwordResetRequestedAt?: string | null;
      passwordResetRequestedBy?: string | null;
    } = {};
    if (name !== undefined) updates.name = name;
    if (isAdmin !== undefined) updates.isAdmin = isAdmin;
    if (passwordResetRequired !== undefined) {
      updates.passwordResetRequired = passwordResetRequired;
      // Clear related fields when resetting the flag
      if (passwordResetRequired === false) {
        updates.passwordResetRequestedAt = null;
        updates.passwordResetRequestedBy = null;
      }
    }

    await executeDrizzleWrite(db, db.update(user).set(updates).where(eq(user.id, id)));

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_UPDATE_USER,
      resource: "user",
      resourceId: id,
      metadata: { fields: Object.keys(updates) },
    });

    res.json({
      success: true,
      data: { id, updated: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/admin/users/:id - Delete user
 */
router.delete(
  "/users/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;

    // Prevent admin from deleting themselves
    const currentUserId = (req as AuthenticatedRequest).userId;
    if (id === currentUserId) {
      throw createApiError.badRequest("Cannot delete your own account");
    }

    const {
      user,
      session,
      oauthAccessToken,
      oauthRefreshToken,
      oauthConsent,
      getDatabase,
      deleteUserAccount,
      AccountCredentialRetirementRequiredError,
      AccountResourceRetirementRequiredError,
      CodespaceConnectionRepository,
      CODESPACE_PROVIDER_GITHUB,
    } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Get user email for audit
    const [userData] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!userData) throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    const userEmail = userData?.email || "unknown";

    // Fence the account before retiring capabilities. Failed retirement must never restore access
    // or cascade away the original encrypted custody needed to finish provider revocation.
    await executeDrizzleWrite(
      db,
      db
        .update(user)
        .set({ blocked: true, blockedAt: new Date().toISOString(), blockedBy: currentUserId })
        .where(eq(user.id, id)),
    );
    await executeDrizzleWrite(db, db.delete(session).where(eq(session.userId, id)));
    await executeDrizzleWrite(
      db,
      db.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, id)),
    );
    await executeDrizzleWrite(
      db,
      db.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, id)),
    );
    await executeDrizzleWrite(db, db.delete(oauthConsent).where(eq(oauthConsent.userId, id)));
    const retirementPending = (resourcePending = false) => {
      res.status(409).json({
        success: false,
        error: {
          code: resourcePending
            ? "ACCOUNT_RESOURCE_RETIREMENT_PENDING"
            : "ACCOUNT_CREDENTIAL_RETIREMENT_PENDING",
          message: resourcePending
            ? "The account remains blocked. Delete its managed workspaces before deleting the account."
            : "The account remains blocked. Deletion requires completed GitHub credential retirement.",
        },
        data: {
          id,
          blocked: true,
          deleted: false,
          ...(resourcePending
            ? { resourceRetirementPending: true }
            : { credentialRetirementPending: true }),
        },
        timestamp: new Date().toISOString(),
      });
    };
    try {
      await getScopedCredentialService().disposeUser(id);
      const connections = new CodespaceConnectionRepository(getSqliteInstance());
      const parent = connections.getConnection(id, CODESPACE_PROVIDER_GITHUB);
      if (
        (parent && parent.status !== "disconnected") ||
        connections.getCredential(id, CODESPACE_PROVIDER_GITHUB) ||
        connections.getPendingRevocations(id, CODESPACE_PROVIDER_GITHUB).length > 0
      )
        await getCodespaceConnectionService().disconnect(id, { securityOnly: true });
    } catch (error) {
      retirementPending(error instanceof AccountResourceRetirementRequiredError);
      return;
    }
    try {
      // The shared deletion guard also refuses unresolved issuance and parent custody.
      await withDrizzleWrite(db, () => deleteUserAccount(db, id));
    } catch (error) {
      if (
        !(error instanceof AccountCredentialRetirementRequiredError) &&
        !(error instanceof AccountResourceRetirementRequiredError)
      )
        throw error;
      retirementPending(error instanceof AccountResourceRetirementRequiredError);
      return;
    }

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_DELETE_USER,
      resource: "user",
      resourceId: id,
      metadata: { email: userEmail },
    });

    res.json({
      success: true,
      data: { id, deleted: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/workflows - List ALL workflows across all users
 * Query params: search, userId, visibility, isValid, fromDate, toDate, sort, sortOrder, limit, offset
 */
router.get(
  "/workflows",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const search = req.query.search as string | undefined;
    const userId = req.query.userId as string | undefined;
    const visibility = req.query.visibility as "public" | "private" | "all" | undefined;
    const sort = req.query.sort as "createdAt" | "updatedAt" | "name" | undefined;
    const sortOrder = req.query.sortOrder as "asc" | "desc" | undefined;
    const limit = parseInt(req.query.limit as string) || undefined;
    const offset = parseInt(req.query.offset as string) || undefined;
    const fromDate = optionalListInteger(req.query.fromDate, "fromDate");
    const toDate = optionalListInteger(req.query.toDate, "toDate");

    // Parse isValid: "true" → true, "false" → false, "unknown" → null, undefined → skip
    let isValid: boolean | null | undefined;
    const isValidParam = req.query.isValid as string | undefined;
    if (isValidParam === "true") isValid = true;
    else if (isValidParam === "false") isValid = false;
    else if (isValidParam === "unknown") isValid = null;

    const result = await repository.listAllWorkflowsPaginated({
      search,
      userId,
      visibility,
      isValid,
      fromDate,
      toDate,
      sort,
      sortOrder,
      limit,
      offset,
    });

    res.json({
      success: true,
      data: {
        workflows: result.workflows,
        total: result.total,
        limit: limit ?? 20,
        offset: offset ?? 0,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/workflows/deleted - List deleted workflows
 * Query params: search, fromDate, toDate (inclusive milliseconds), sort, sortOrder, limit, offset
 */
router.get(
  "/workflows/deleted",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const search = req.query.search as string | undefined;
    const sort = req.query.sort as string | undefined;
    const sortOrder = req.query.sortOrder as "asc" | "desc" | undefined;
    const page = clampPagination(
      { defaultLimit: 20, maxLimit: 100 },
      {
        limit: optionalListInteger(req.query.limit, "limit"),
        offset: optionalListInteger(req.query.offset, "offset"),
      },
    );
    const fromDate = optionalListInteger(req.query.fromDate, "fromDate");
    const toDate = optionalListInteger(req.query.toDate, "toDate");

    const { items, total } = await repository.listAllDeletedWorkflowsPaginated({
      search,
      fromDate,
      toDate,
      sort: sort as "name" | "deletedAt" | undefined,
      sortOrder,
      ...page,
    });

    // Enrich deletedBy userId with email
    const { user, getDatabase } = await import("@mcp-moira/shared");
    const { inArray } = await import("drizzle-orm");
    const db = getDatabase();
    const deletingUserIds = [
      ...new Set(items.flatMap((item) => (item.deletedBy ? [item.deletedBy] : []))),
    ];
    const users =
      deletingUserIds.length === 0
        ? []
        : await db
            .select({ id: user.id, email: user.email })
            .from(user)
            .where(inArray(user.id, deletingUserIds));
    const userMap = new Map(users.map((u) => [u.id, u.email]));

    const enriched = items.map((wf) => ({
      ...wf,
      deletedBy: wf.deletedBy ? userMap.get(wf.deletedBy) || wf.deletedBy : null,
    }));

    res.json({
      success: true,
      data: { workflows: enriched, total, ...page },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/workflows/:id/restore - Restore deleted workflow
 */
router.post(
  "/workflows/:id/restore",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const currentUserId = (req as AuthenticatedRequest).userId;

    await repository.restoreWorkflow(id, currentUserId);

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.WORKFLOW_RESTORE,
      resource: "workflow",
      resourceId: id,
    });

    res.json({
      success: true,
      data: { workflowId: id, restored: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/admin/workflows/:id/hard-delete - Permanently delete workflow
 */
router.delete(
  "/workflows/:id/hard-delete",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const currentUserId = (req as AuthenticatedRequest).userId;

    // Hard delete = permanent deletion
    await repository.deleteWorkflow(id, currentUserId);

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.WORKFLOW_HARD_DELETE,
      resource: "workflow",
      resourceId: id,
    });

    res.json({
      success: true,
      data: { workflowId: id, deleted: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/executions/:id/context - Get execution context
 */
router.get(
  "/executions/:id/context",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;

    const execution = await repository.getExecution(id);
    if (!execution) {
      throw createApiError.notFound(`Execution not found: ${id}`, { executionId: id });
    }

    const taskTitles = await executionTaskTitles(webWorkflow().bindings, [execution]);
    const management = await readExecutionManagement(
      repository,
      [execution],
      (req as AuthenticatedRequest).userId,
      await webWorkflow().bindings.services.lock.getActiveExecutionIds(),
    );

    res.json({
      success: true,
      data: {
        executionId: execution.executionId,
        workflowId: execution.workflowId,
        taskTitle: taskTitles.get(execution.executionId),
        taskIdentity: execution.taskIdentity ?? null,
        note: execution.note ?? null,
        userId: execution.userId,
        ...executionResponseFields(execution.status, management.get(execution.executionId)!),
        currentNodeId: execution.currentNodeId,
        waitingForInputNodeId: execution.waitingForInputNodeId,
        context: {
          variables: execution.globalContext.variables,
          nodeStates: execution.globalContext.nodeStates,
        },
        createdAt: execution.createdAt,
        updatedAt: execution.updatedAt,
        completedAt: execution.completedAt,
        error: execution.error,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/database/vacuum - Vacuum database
 */
router.post(
  "/database/vacuum",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    // Vacuum via repository (uses underlying SQLite instance)
    await repository.vacuum();

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_VACUUM_DB,
      resource: "database",
      resourceId: "moira",
    });

    res.json({
      success: true,
      data: { message: "Database vacuumed successfully" },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/database/backup - Download database backup
 * Returns binary SQLite file with Content-Disposition for auto-download
 */
router.post(
  "/database/backup",
  apiLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const fs = await import("fs");
    const path = await import("path");
    const dbPath = getDbPath();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupFilename = `moira-backup-${timestamp}.db`;
    const tempBackupPath = path.join(path.dirname(dbPath), `.backup-temp-${Date.now()}.db`);

    try {
      // SQLite's online backup reads the committed database, including its WAL.
      await repository.backup(tempBackupPath);

      // Audit logging
      const currentUserId = (req as AuthenticatedRequest).userId;
      await logAuditEvent(repository, req, {
        userId: currentUserId,
        action: AuditAction.ADMIN_BACKUP_DB,
        resource: "database",
        resourceId: "moira",
        metadata: { filename: backupFilename },
      });

      // Get file stats for Content-Length
      const stats = fs.statSync(tempBackupPath);

      // Set headers for file download
      res.setHeader("Content-Type", "application/x-sqlite3");
      res.setHeader("Content-Disposition", `attachment; filename="${backupFilename}"`);
      res.setHeader("Content-Length", stats.size);

      // Stream file to response
      const fileStream = fs.createReadStream(tempBackupPath);
      fileStream.pipe(res);

      // Cleanup temp file after streaming completes
      fileStream.on("end", () => {
        fs.unlink(tempBackupPath, () => {
          // Ignore cleanup errors
        });
      });

      fileStream.on("error", () => {
        fs.unlink(tempBackupPath, () => {
          // Ignore cleanup errors
        });
      });
    } catch (error) {
      // Cleanup on error
      const fs2 = await import("fs");
      fs2.unlink(tempBackupPath, () => {});
      throw error;
    }
  }),
);

/** Installation-wide extension channel trust approvals. The router is admin-protected. */
router.get(
  "/communication/trusted-channels",
  asyncHandler(async (_req: Request, res: Response) => {
    const approvals = new TrustedExtensionChannelApprovalService(
      webWorkflow().bindings.services.globalSettings,
    );
    const channels = webWorkflow().bindings.registry?.communicationChannels() ?? [];
    const data = await Promise.all(
      channels.map(async ({ extensionName, extensionVersion, declaration }) => ({
        channelId: declaration.id,
        extensionName,
        extensionVersion,
        declared: declaration.capabilities.trustedDelivery === true,
        approved: await approvals.isApproved(declaration.id),
      })),
    );
    res.json({ success: true, data, timestamp: new Date().toISOString() });
  }),
);

router.put(
  "/communication/trusted-channels/:channelId",
  asyncHandler(async (req: Request, res: Response) => {
    const { approved } = req.body;
    if (typeof approved !== "boolean") {
      throw createApiError.validationFailed("approved must be a boolean");
    }
    const channelId = req.params.channelId;
    const approvals = new TrustedExtensionChannelApprovalService(
      webWorkflow().bindings.services.globalSettings,
    );
    try {
      await approvals.setApproved(channelId, approved, (req as AuthenticatedRequest).userId);
    } catch (error) {
      if (error instanceof Error && error.message.includes("identity is invalid")) {
        throw createApiError.validationFailed(error.message);
      }
      throw error;
    }
    res.json({
      success: true,
      data: { channelId, approved },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/global-settings - List all global settings
 */
router.get(
  "/global-settings",
  asyncHandler(async (_req: Request, res: Response) => {
    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    const settings = await globalSettingsService.getAll();

    // Group by category for UI
    const grouped = settings.reduce(
      (acc, setting) => {
        if (!acc[setting.category]) {
          acc[setting.category] = [];
        }
        acc[setting.category].push(setting);
        return acc;
      },
      {} as Record<string, typeof settings>,
    );

    res.json({
      success: true,
      data: {
        settings,
        grouped,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PUT /api/admin/global-settings/:key - Update global setting value
 */
router.put(
  "/global-settings/:key",
  asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params;
    const { value } = req.body;

    const currentUserId = (req as AuthenticatedRequest).userId;

    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    // Check setting exists
    const existing = await globalSettingsService.get(key);
    if (!existing) {
      throw createApiError.notFound(`Global setting not found: ${key}`, { key });
    }

    // Update value (audit logging is automatic in service)
    await globalSettingsService.setValue(key, value, currentUserId);

    res.json({
      success: true,
      data: { key, updated: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/admin/global-settings/:key - Reset global setting to default (set value to null)
 * Used to deactivate agent/model prompt overrides
 */
router.delete(
  "/global-settings/:key",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { key } = req.params;

    const currentUserId = (req as AuthenticatedRequest).userId;

    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    // Check setting exists
    const existing = await globalSettingsService.get(key);
    if (!existing) {
      throw createApiError.notFound(`Global setting not found: ${key}`, { key });
    }

    // Reset to null (deactivates override)
    await globalSettingsService.setValue(key, null, currentUserId);

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_GLOBAL_SETTINGS_RESET,
      resource: "globalSetting",
      resourceId: key,
      metadata: { previousValue: existing.value ? "(had value)" : "(was null)" },
    });

    res.json({
      success: true,
      data: { key, reset: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/global-settings/:key/history - Value history of one setting, newest first
 *
 * The history itself lives in the shared revision store, which notes and playbooks use too; these
 * routes only expose it, so the screen can offer the same reading, comparison and restore for a
 * setting as it does for the other two.
 */
router.get(
  "/global-settings/:key/history",
  asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params;
    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    const existing = await globalSettingsService.get(key);
    if (!existing) {
      throw createApiError.notFound(`Global setting not found: ${key}`, { key });
    }

    res.json({
      success: true,
      data: { key, revisions: await globalSettingsService.getHistory(key) },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/global-settings/:key/revision/:revision - One past value
 *
 * A revision that recorded no value at all answers with `value: null`, which is a different answer
 * from a revision that is unknown or has fallen out of the retained tail; the latter is a 404.
 */
router.get(
  "/global-settings/:key/revision/:revision",
  asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params;
    const revision = Number(req.params.revision);
    if (!Number.isInteger(revision)) {
      throw createApiError.validationFailed("revision must be a revision number");
    }

    const globalSettingsService = webWorkflow().bindings.services.globalSettings;
    const found = await globalSettingsService.getRevisionValue(key, revision);
    if (!found) {
      throw createApiError.notFound(`Global setting revision not found: ${key}@${revision}`, {
        key,
        revision,
      });
    }

    res.json({
      success: true,
      data: { key, revision, value: found.value },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/global-settings/:key/compare - The difference between two past values
 */
router.get(
  "/global-settings/:key/compare",
  asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params;
    const from = Number(req.query.from);
    const to = Number(req.query.to);
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      throw createApiError.validationFailed("from and to must be revision numbers");
    }

    const globalSettingsService = webWorkflow().bindings.services.globalSettings;
    const comparison = await globalSettingsService.compareRevisions(key, from, to);
    if (!comparison) {
      throw createApiError.notFound(`Global setting revisions not found: ${key}`, { key });
    }

    res.json({ success: true, data: comparison, timestamp: new Date().toISOString() });
  }),
);

/**
 * POST /api/admin/global-settings/:key/restore - Put a past value back in force
 *
 * Restoring writes a new revision carrying the older value rather than rewinding the history.
 */
router.post(
  "/global-settings/:key/restore",
  asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params;
    const revision = Number(req.body?.revision);
    if (!Number.isInteger(revision)) {
      throw createApiError.validationFailed("revision must be a revision number");
    }

    const currentUserId = (req as AuthenticatedRequest).userId;
    const globalSettingsService = webWorkflow().bindings.services.globalSettings;
    const restored = await globalSettingsService.restoreRevision(key, revision, currentUserId);
    if (!restored) {
      throw createApiError.notFound(`Global setting revision not found: ${key}@${revision}`, {
        key,
        revision,
      });
    }

    res.json({
      success: true,
      data: { key, revision, restored: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/global-settings/get-scope-value - Get raw value at specific scope (no fallback)
 * Returns the raw value stored at a specific scope level (default, agent, or model)
 * Used by MCP Prompts Editor to load values for editing
 *
 * Body: { promptType: string, vendor: "default"|"claude"|"chatgpt"|"gemini"|"cursor", model?: string }
 * promptType: "systemPrompt" | "systemReminder"
 */
router.post(
  "/global-settings/get-scope-value",
  asyncHandler(async (req: Request, res: Response) => {
    const { promptType, vendor, model } = req.body;

    if (!promptType) {
      throw createApiError.validationFailed("promptType is required");
    }
    if (!vendor) {
      throw createApiError.validationFailed("vendor is required");
    }

    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    // Parse promptType to get the type and optional toolName
    let settingKey: string;
    const isDefault = vendor === "default";

    if (promptType === "systemPrompt") {
      if (isDefault) {
        settingKey = MCP_TEXT_KEYS.systemPrompt;
      } else if (model) {
        settingKey = MCP_TEXT_KEYS.modelSystemPrompt(vendor, model);
      } else {
        settingKey = MCP_TEXT_KEYS.agentSystemPrompt(vendor);
      }
    } else if (promptType === "systemReminder") {
      if (isDefault) {
        settingKey = MCP_TEXT_KEYS.systemReminder;
      } else if (model) {
        settingKey = MCP_TEXT_KEYS.modelSystemReminder(vendor, model);
      } else {
        settingKey = MCP_TEXT_KEYS.agentSystemReminder(vendor);
      }
    } else {
      throw createApiError.validationFailed(
        "Invalid promptType. Must be systemPrompt or systemReminder",
      );
    }

    // Get raw value (may not exist for override keys)
    const setting = await globalSettingsService.get(settingKey);

    res.json({
      success: true,
      data: {
        key: settingKey,
        value: setting?.value ?? null,
        exists: !!setting,
        scope: isDefault ? "default" : model ? "model" : "agent",
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/global-settings/set-scope-value - Set value at specific scope
 * Sets the raw value at a specific scope level (default, agent, or model)
 * Used by MCP Prompts Editor to save values
 *
 * Body: { promptType: string, vendor: "default"|"claude"|"chatgpt"|"gemini"|"cursor", model?: string, value: string|null }
 */
router.post(
  "/global-settings/set-scope-value",
  asyncHandler(async (req: Request, res: Response) => {
    const { promptType, vendor, model, value } = req.body;

    if (!promptType) {
      throw createApiError.validationFailed("promptType is required");
    }
    if (!vendor) {
      throw createApiError.validationFailed("vendor is required");
    }

    // Validate vendor is one of the allowed values
    const VALID_VENDORS = ["default", "claude", "chatgpt", "gemini", "cursor"] as const;
    if (!VALID_VENDORS.includes(vendor)) {
      throw createApiError.validationFailed(
        `Invalid vendor: ${vendor}. Must be one of: ${VALID_VENDORS.join(", ")}`,
      );
    }

    // Validate promptType format
    const VALID_PROMPT_TYPES = ["systemPrompt", "systemReminder"] as const;
    if (!VALID_PROMPT_TYPES.includes(promptType as (typeof VALID_PROMPT_TYPES)[number])) {
      throw createApiError.validationFailed(
        `Invalid promptType: ${promptType}. Must be systemPrompt or systemReminder`,
      );
    }

    const currentUserId = (req as AuthenticatedRequest).userId;

    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    // Parse promptType to get the setting key
    let settingKey: string;
    const isDefault = vendor === "default";

    if (promptType === "systemPrompt") {
      if (isDefault) {
        settingKey = MCP_TEXT_KEYS.systemPrompt;
      } else if (model) {
        settingKey = MCP_TEXT_KEYS.modelSystemPrompt(vendor, model);
      } else {
        settingKey = MCP_TEXT_KEYS.agentSystemPrompt(vendor);
      }
    } else if (promptType === "systemReminder") {
      if (isDefault) {
        settingKey = MCP_TEXT_KEYS.systemReminder;
      } else if (model) {
        settingKey = MCP_TEXT_KEYS.modelSystemReminder(vendor, model);
      } else {
        settingKey = MCP_TEXT_KEYS.agentSystemReminder(vendor);
      }
    } else {
      throw createApiError.validationFailed(
        "Invalid promptType. Must be systemPrompt or systemReminder",
      );
    }

    // Check if setting exists
    const existing = await globalSettingsService.get(settingKey);

    if (!existing) {
      // For default scope, setting must exist (created by seed script)
      if (isDefault) {
        throw createApiError.notFound(`Setting not found: ${settingKey}`, { key: settingKey });
      }

      // For agent/model overrides, create the setting dynamically if it doesn't exist
      // and value is non-null (null means "no override" - no need to create)
      if (value !== null && value !== undefined && value !== "") {
        const category = model ? MCP_MODEL_CATEGORY : MCP_AGENT_CATEGORY;

        // Generate label based on prompt type and scope
        const vendorLabel = vendor.charAt(0).toUpperCase() + vendor.slice(1);
        const modelLabel = model || "";
        let label: string;

        if (promptType === "systemPrompt") {
          label = model ? `${modelLabel} - System Prompt` : `${vendorLabel} - System Prompt`;
        } else if (promptType === "systemReminder") {
          label = model ? `${modelLabel} - System Reminder` : `${vendorLabel} - System Reminder`;
        } else {
          throw createApiError.validationFailed(
            "Invalid promptType. Must be systemPrompt or systemReminder",
          );
        }

        // Create the override setting
        await globalSettingsService.create(
          {
            key: settingKey,
            type: "text",
            label,
            description: `Override for ${promptType}. Leave empty to use parent level.`,
            category,
            sortOrder: 0,
          },
          currentUserId,
        );

        // Now set the value
        await globalSettingsService.setValue(settingKey, value, currentUserId);
      }
      // If value is null/empty and setting doesn't exist, nothing to do (no override)

      res.json({
        success: true,
        data: {
          key: settingKey,
          updated: value !== null && value !== undefined && value !== "",
          scope: model ? "model" : "agent",
          created: value !== null && value !== undefined && value !== "",
        },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Setting exists - update or reset value
    await globalSettingsService.setValue(settingKey, value, currentUserId);

    res.json({
      success: true,
      data: {
        key: settingKey,
        updated: true,
        scope: isDefault ? "default" : model ? "model" : "agent",
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/global-settings/preview-prompt - Preview effective prompt for agent/model
 * Returns the resolved prompt after applying override hierarchy (model → agent → default)
 * Useful for admin testing prompt overrides before publishing
 *
 * Body: { agent?: string, model?: string, type: "systemPrompt" | "systemReminder" }
 */
router.post(
  "/global-settings/preview-prompt",
  asyncHandler(async (req: Request, res: Response) => {
    const { agent, model, type } = req.body;

    if (!type) {
      throw createApiError.validationFailed("type is required (systemPrompt or systemReminder)");
    }

    if (type !== "systemPrompt" && type !== "systemReminder") {
      throw createApiError.validationFailed("Invalid type. Must be systemPrompt or systemReminder");
    }

    const mcpTextService = webWorkflow().bindings.services.mcpText;
    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    const context = { agent: agent || null, model: model || null };
    let value: string | null = null;
    let resolvedFrom: "model" | "agent" | "default" = "default";
    let resolvedKey: string = "";

    // Helper to check if a key has a non-null value
    const hasValue = async (key: string): Promise<boolean> => {
      const setting = await globalSettingsService.get(key);
      return setting !== null && setting.value !== null;
    };

    if (type === "systemPrompt") {
      value = await mcpTextService.getSystemPromptWithOverride(context);

      // Determine which level the value came from
      if (model && agent) {
        const modelKey = MCP_TEXT_KEYS.modelSystemPrompt(agent, model);
        if (await hasValue(modelKey)) {
          resolvedFrom = "model";
          resolvedKey = modelKey;
        } else {
          const agentKey = MCP_TEXT_KEYS.agentSystemPrompt(agent);
          if (await hasValue(agentKey)) {
            resolvedFrom = "agent";
            resolvedKey = agentKey;
          } else {
            resolvedKey = MCP_TEXT_KEYS.systemPrompt;
          }
        }
      } else if (agent) {
        const agentKey = MCP_TEXT_KEYS.agentSystemPrompt(agent);
        if (await hasValue(agentKey)) {
          resolvedFrom = "agent";
          resolvedKey = agentKey;
        } else {
          resolvedKey = MCP_TEXT_KEYS.systemPrompt;
        }
      } else {
        resolvedKey = MCP_TEXT_KEYS.systemPrompt;
      }
    } else if (type === "systemReminder") {
      value = await mcpTextService.getSystemReminderWithOverride(context);

      // Determine which level the value came from (similar logic)
      if (model && agent) {
        const modelKey = MCP_TEXT_KEYS.modelSystemReminder(agent, model);
        if (await hasValue(modelKey)) {
          resolvedFrom = "model";
          resolvedKey = modelKey;
        } else {
          const agentKey = MCP_TEXT_KEYS.agentSystemReminder(agent);
          if (await hasValue(agentKey)) {
            resolvedFrom = "agent";
            resolvedKey = agentKey;
          } else {
            resolvedKey = MCP_TEXT_KEYS.systemReminder;
          }
        }
      } else if (agent) {
        const agentKey = MCP_TEXT_KEYS.agentSystemReminder(agent);
        if (await hasValue(agentKey)) {
          resolvedFrom = "agent";
          resolvedKey = agentKey;
        } else {
          resolvedKey = MCP_TEXT_KEYS.systemReminder;
        }
      } else {
        resolvedKey = MCP_TEXT_KEYS.systemReminder;
      }
    } else {
      throw createApiError.validationFailed("Invalid type. Must be systemPrompt or systemReminder");
    }

    res.json({
      success: true,
      data: {
        value,
        resolvedFrom,
        resolvedKey,
        context: {
          agent: agent || null,
          model: model || null,
          type,
        },
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/global-settings/export - Export all global settings values
 */
router.get(
  "/global-settings/export",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const globalSettingsService = webWorkflow().bindings.services.globalSettings;

    const settings = await globalSettingsService.getAll();

    // Audit logging
    const currentUserId = (req as AuthenticatedRequest).userId;
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_GLOBAL_SETTINGS_EXPORT,
      resource: "globalSetting",
      resourceId: "all",
      metadata: { count: settings.length },
    });

    const exportData = {
      version: "1.0",
      exportedAt: new Date().toISOString(),
      settings: settings.map((s) => ({
        key: s.key,
        value: s.value,
        type: s.type,
        label: s.label,
        description: s.description,
        category: s.category,
      })),
    };

    res.json({
      success: true,
      data: exportData,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/executions - List all executions with user info
 * Query params: userId, status, search, limit, offset
 */
router.get(
  "/executions",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.query.userId as string | undefined;
    const statusFilter = parseExecutionStatusQuery(req.query.status);
    const search = req.query.search as string | undefined;
    const limit = Math.min(Math.max(1, parseInt(req.query.limit as string) || 20), 100);
    const offset = Math.max(0, parseInt(req.query.offset as string) || 0);

    const result = await withExecutionTaskTitles(webWorkflow().bindings, (db) =>
      new ExecutionRepository(db).listSummaries({
        userId: userId || undefined,
        ...statusFilter,
        search,
        sort: "createdAt",
        sortOrder: "desc",
        limit,
        offset,
        actorId: (req as AuthenticatedRequest).userId,
      }),
    );
    const totalCount = result.total;

    res.json({
      success: true,
      data: {
        executions: result.executions,
        total: totalCount,
        limit,
        offset,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/executions/:id - Get execution details (admin can view any execution)
 */
router.get(
  "/executions/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id: executionId } = req.params;

    const execution = await repository.getExecution(executionId);

    if (!execution) {
      throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
    }

    // Get user info for enrichment
    const { user, workflow: workflowTable, getDatabase } = await import("@mcp-moira/shared");
    const db = getDatabase();
    const users = await db
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
      })
      .from(user);

    const userMap = new Map(users.map((u) => [u.id, { email: u.email, name: u.name }]));
    const userInfo = userMap.get(execution.userId);

    // Issue #421: Resolve workflow name
    const allWorkflows = await db
      .select({ id: workflowTable.id, name: workflowTable.name })
      .from(workflowTable);
    const workflowNameMap = new Map(allWorkflows.map((w) => [w.id, w.name]));
    const taskTitles = await executionTaskTitles(webWorkflow().bindings, [execution]);

    // Get active lock info
    const lockService = webWorkflow().bindings.services.lock;
    const activeLock = await lockService.getActiveLock(executionId);
    const management = await readExecutionManagement(
      repository,
      [execution],
      (req as AuthenticatedRequest).userId,
      new Set(activeLock ? [executionId] : []),
    );

    res.json({
      success: true,
      data: {
        executionId: execution.executionId,
        workflowId: execution.workflowId,
        workflowName: workflowNameMap.get(execution.workflowId) || null,
        taskTitle: taskTitles.get(execution.executionId),
        taskIdentity: execution.taskIdentity ?? null,
        note: execution.note ?? null,
        userId: execution.userId,
        userEmail: userInfo?.email || null,
        userName: userInfo?.name || null,
        ...executionResponseFields(execution.status, management.get(executionId)!),
        currentNodeId: execution.currentNodeId,
        waitingForInputNodeId: execution.waitingForInputNodeId,
        context: execution.globalContext,
        createdAt: execution.createdAt,
        updatedAt: execution.updatedAt,
        completedAt: execution.completedAt,
        error: execution.error,
        errors: execution.errors, // Issue #386: Full error log
        activeLock: activeLock
          ? {
              id: activeLock.id,
              nodeId: activeLock.nodeId,
              reason: activeLock.reason,
              status: activeLock.status,
              createdAt: activeLock.createdAt,
            }
          : null,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/audit-log - List audit log entries with filters and pagination
 */
router.get(
  "/audit-log",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const {
      userId,
      action,
      resource,
      resourceId,
      source,
      limit = "50",
      offset = "0",
      fromDate,
      toDate,
      sortBy,
      sortOrder,
    } = req.query;

    // Build filter
    const filter: {
      userId?: string;
      action?: string | string[];
      resource?: string;
      resourceId?: string;
      source?: string;
      fromDate?: number;
      toDate?: number;
      sortBy?: "createdAt" | "action" | "resource" | "source";
      sortOrder?: "asc" | "desc";
      limit: number;
      offset: number;
    } = {
      limit: parseInt(limit as string, 10),
      offset: parseInt(offset as string, 10),
    };

    if (userId && typeof userId === "string") {
      filter.userId = userId;
    }
    if (action && typeof action === "string") {
      // Support comma-separated multiple actions: ?action=create,update,delete
      const actions = action.split(",").filter(Boolean);
      filter.action = actions.length === 1 ? actions[0] : actions;
    }
    if (resource && typeof resource === "string") {
      filter.resource = resource;
    }
    if (resourceId && typeof resourceId === "string") {
      filter.resourceId = resourceId;
    }
    if (source && typeof source === "string") {
      filter.source = source;
    }
    if (fromDate && typeof fromDate === "string") {
      const parsed = parseInt(fromDate, 10);
      if (!isNaN(parsed)) filter.fromDate = parsed;
    }
    if (toDate && typeof toDate === "string") {
      const parsed = parseInt(toDate, 10);
      if (!isNaN(parsed)) filter.toDate = parsed;
    }
    if (
      sortBy &&
      typeof sortBy === "string" &&
      ["createdAt", "action", "resource", "source"].includes(sortBy)
    ) {
      filter.sortBy = sortBy as "createdAt" | "action" | "resource" | "source";
    }
    if (sortOrder && typeof sortOrder === "string" && ["asc", "desc"].includes(sortOrder)) {
      filter.sortOrder = sortOrder as "asc" | "desc";
    }

    // Query audit log through repository with total count
    const { entries, total } = await repository.getAuditLogsWithTotal(filter);

    // Get user info for enrichment
    const { user, getDatabase } = await import("@mcp-moira/shared");
    const db = getDatabase();
    const users = await db
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
      })
      .from(user);

    const userMap = new Map(users.map((u) => [u.id, { email: u.email, name: u.name }]));

    // Enrich entries with user info
    const enrichedEntries = entries.map((entry) => {
      const userInfo = entry.userId ? userMap.get(entry.userId) : null;
      return {
        ...entry,
        userEmail: userInfo?.email || null,
        userName: userInfo?.name || null,
      };
    });

    res.json({
      success: true,
      data: {
        entries: enrichedEntries,
        total,
        limit: filter.limit,
        offset: filter.offset,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/audit/actions - Get all available audit action types
 * Returns the complete list of AuditAction enum values for UI filtering
 */
router.get(
  "/audit/actions",
  asyncHandler(async (req: Request, res: Response) => {
    // Get all enum values from AuditAction
    const actions = Object.values(AuditAction);

    // Group actions by category for better UI organization
    const grouped: Record<string, string[]> = {};
    for (const action of actions) {
      const category = action.split(":")[0];
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(action);
    }

    res.json({
      success: true,
      data: {
        actions,
        grouped,
        totalCount: actions.length,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/admin/sessions/all - Logout all users (delete all sessions except current)
 */
router.delete(
  "/sessions/all",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const currentUserId = (req as AuthenticatedRequest).userId;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const currentSessionToken = (req as any).session?.token;

    const { session, getDatabase } = await import("@mcp-moira/shared");
    const { ne } = await import("drizzle-orm");
    const db = getDatabase();

    // Delete all sessions except the current admin's session
    let deletedSessions;
    if (currentSessionToken) {
      deletedSessions = await executeDrizzleWrite(
        db,
        db.delete(session).where(ne(session.token, currentSessionToken)).returning(),
      );
    } else {
      // If no token found, delete all sessions
      deletedSessions = await executeDrizzleWrite(db, db.delete(session).returning());
    }

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_LOGOUT_ALL_USERS,
      resource: "session",
      resourceId: "all",
      metadata: {
        deletedCount: deletedSessions.length,
        preservedCurrentSession: !!currentSessionToken,
      },
    });

    res.json({
      success: true,
      data: {
        deletedSessions: deletedSessions.length,
        message: `Logged out ${deletedSessions.length} sessions`,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

// ===== Artifact Admin Endpoints =====

/**
 * GET /api/admin/artifacts - List all artifacts with filters
 * Query params: userId, limit, offset, includeExpired, includeDeleted
 */
router.get(
  "/artifacts",
  asyncHandler(async (req: Request, res: Response) => {
    const { userId, limit = "50", offset = "0", includeExpired, includeDeleted } = req.query;

    const currentUserId = (req as AuthenticatedRequest).userId;

    const artifactService = webWorkflow().bindings.services.artifact;

    const result = await artifactService.adminList(currentUserId, {
      userId: userId as string | undefined,
      limit: parseInt(limit as string, 10),
      offset: parseInt(offset as string, 10),
      includeExpired: includeExpired === "true",
      includeDeleted: includeDeleted === "true",
    });

    // Enrich with user info
    const { user, getDatabase } = await import("@mcp-moira/shared");
    const db = getDatabase();
    const users = await db
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
        handle: user.handle,
      })
      .from(user);

    const userMap = new Map(
      users.map((u) => [u.id, { email: u.email, name: u.name, handle: u.handle }]),
    );

    const enrichedArtifacts = result.artifacts.map((a) => {
      const userInfo = userMap.get(a.userId);
      return {
        ...a,
        url: getArtifactUrl(a.uuid),
        userEmail: userInfo?.email || null,
        userName: userInfo?.name || null,
        userHandle: userInfo?.handle || null,
      };
    });

    res.json({
      success: true,
      data: {
        artifacts: enrichedArtifacts,
        total: result.total,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/artifacts/stats - Get system-wide artifact statistics
 */
router.get(
  "/artifacts/stats",
  asyncHandler(async (req: Request, res: Response) => {
    const currentUserId = (req as AuthenticatedRequest).userId;

    const artifactService = webWorkflow().bindings.services.artifact;
    const stats = await artifactService.adminGetSystemStats(currentUserId);

    res.json({
      success: true,
      data: stats,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/admin/artifacts/:uuid - Admin delete any artifact
 */
router.delete(
  "/artifacts/:uuid",
  asyncHandler(async (req: Request, res: Response) => {
    const { uuid } = req.params;

    const currentUserId = (req as AuthenticatedRequest).userId;

    const artifactService = webWorkflow().bindings.services.artifact;

    await artifactService.adminDelete(currentUserId, uuid);

    res.json({
      success: true,
      data: { uuid, deleted: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/artifacts/reported - List reported artifacts for abuse review
 * Query: limit?, offset?, includeTakenDown? (default true)
 */
router.get(
  "/artifacts/reported",
  asyncHandler(async (req: Request, res: Response) => {
    const currentUserId = (req as AuthenticatedRequest).userId;
    const { limit, offset, includeTakenDown } = req.query;

    const artifactService = webWorkflow().bindings.services.artifact;
    const result = await artifactService.adminListReported(currentUserId, {
      ...clampPagination(
        { defaultLimit: 50, maxLimit: 100 },
        {
          limit: optionalListInteger(limit, "limit"),
          offset: optionalListInteger(offset, "offset"),
        },
      ),
      includeTakenDown: includeTakenDown === undefined ? true : includeTakenDown === "true",
    });

    res.json({
      success: true,
      data: result,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/artifacts/:uuid/takedown - Take down an artifact (abuse)
 * Body: { reason: string }
 */
router.post(
  "/artifacts/:uuid/takedown",
  asyncHandler(async (req: Request, res: Response) => {
    const { uuid } = req.params;
    const { reason } = req.body ?? {};

    if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
      throw createApiError.validationFailed("Missing required field: reason");
    }

    const currentUserId = (req as AuthenticatedRequest).userId;

    const artifactService = webWorkflow().bindings.services.artifact;
    await artifactService.adminTakedown(currentUserId, uuid, reason.trim());

    res.json({
      success: true,
      data: { uuid, takenDown: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/admin/users/:id/artifacts/takedown - Take down ALL of a user's artifacts
 * Body: { reason: string }
 */
router.post(
  "/users/:id/artifacts/takedown",
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { reason } = req.body ?? {};

    if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
      throw createApiError.validationFailed("Missing required field: reason");
    }

    const currentUserId = (req as AuthenticatedRequest).userId;

    const artifactService = webWorkflow().bindings.services.artifact;
    const count = await artifactService.adminTakedownAllForUser(currentUserId, id, reason.trim());

    res.json({
      success: true,
      data: { userId: id, takenDownCount: count },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PUT /api/admin/users/:id/artifact-quota - Set per-user artifact quota overrides
 * Optional body fields: quotaMb, maxFiles, maxFileSizeMb; null resets inheritance.
 * Pass null to reset to global default
 */
router.put(
  "/users/:id/artifact-quota",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const { quotaMb, maxFiles, maxFileSizeMb } = req.body;

    const currentUserId = (req as AuthenticatedRequest).userId;

    // Validate input
    if (quotaMb !== undefined && quotaMb !== null && (typeof quotaMb !== "number" || quotaMb < 0)) {
      throw createApiError.validationFailed("quotaMb must be a positive number or null");
    }
    if (
      maxFiles !== undefined &&
      maxFiles !== null &&
      (typeof maxFiles !== "number" || maxFiles < 0)
    ) {
      throw createApiError.validationFailed("maxFiles must be a positive number or null");
    }
    if (
      maxFileSizeMb !== undefined &&
      maxFileSizeMb !== null &&
      (typeof maxFileSizeMb !== "number" || artifactFileSizeMbToBytes(maxFileSizeMb) === null)
    ) {
      throw createApiError.validationFailed(
        "maxFileSizeMb must be positive MiB with a safe whole-byte content and JSON limit, or null",
      );
    }

    const { user, getDatabase, UserRepository } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Check user exists
    const [existing] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!existing) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Get previous values for audit
    const userRepo = new UserRepository(db);
    const previousQuota = await userRepo.getArtifactQuota(id);

    // Update quota
    const updated = await userRepo.updateArtifactQuota(
      id,
      quotaMb !== undefined ? quotaMb : previousQuota.artifactQuotaMb,
      maxFiles !== undefined ? maxFiles : previousQuota.artifactMaxFiles,
      maxFileSizeMb !== undefined ? maxFileSizeMb : previousQuota.artifactMaxFileSizeMb,
    );

    if (!updated) {
      throw createApiError.internal("Failed to update quota");
    }

    // Audit logging
    await logAuditEvent(repository, req, {
      userId: currentUserId,
      action: AuditAction.ADMIN_ARTIFACT_QUOTA_UPDATE,
      resource: "user",
      resourceId: id,
      metadata: {
        previousQuotaMb: previousQuota.artifactQuotaMb,
        previousMaxFiles: previousQuota.artifactMaxFiles,
        previousMaxFileSizeMb: previousQuota.artifactMaxFileSizeMb,
        newQuotaMb: quotaMb !== undefined ? quotaMb : previousQuota.artifactQuotaMb,
        newMaxFiles: maxFiles !== undefined ? maxFiles : previousQuota.artifactMaxFiles,
        newMaxFileSizeMb:
          maxFileSizeMb !== undefined ? maxFileSizeMb : previousQuota.artifactMaxFileSizeMb,
      },
    });

    res.json({
      success: true,
      data: {
        userId: id,
        quotaMb: quotaMb !== undefined ? quotaMb : previousQuota.artifactQuotaMb,
        maxFiles: maxFiles !== undefined ? maxFiles : previousQuota.artifactMaxFiles,
        maxFileSizeMb:
          maxFileSizeMb !== undefined ? maxFileSizeMb : previousQuota.artifactMaxFileSizeMb,
        maxFileSizeBytes: await webWorkflow().bindings.services.artifact.getMaxFileSize(id),
        updated: true,
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/users/:id/artifact-quota - Get user's artifact quota
 */
router.get(
  "/users/:id/artifact-quota",
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;

    const {
      user,
      getDatabase,
      UserRepository,
      getArtifactService: getArtSvc,
    } = await import("@mcp-moira/shared");
    const { eq } = await import("drizzle-orm");
    const db = getDatabase();

    // Check user exists
    const [existing] = await db.select().from(user).where(eq(user.id, id)).limit(1);
    if (!existing) {
      throw createApiError.notFound(`User not found: ${id}`, { userId: id });
    }

    // Get per-user overrides
    const userRepo = new UserRepository(db);
    const quota = await userRepo.getArtifactQuota(id);

    // Get current usage
    const artifactService = getArtSvc();
    const stats = await artifactService.getStats(id);

    res.json({
      success: true,
      data: {
        userId: id,
        overrides: {
          quotaMb: quota.artifactQuotaMb,
          maxFiles: quota.artifactMaxFiles,
          maxFileSizeMb: quota.artifactMaxFileSizeMb,
        },
        effective: {
          storageLimit: stats.storageLimit,
          countLimit: stats.countLimit,
          maxFileSizeBytes: stats.maxFileSizeBytes,
        },
        usage: {
          totalSize: stats.totalSize,
          totalArtifacts: stats.totalArtifacts,
          storageUsedPercent: stats.storageUsedPercent,
          countUsedPercent: stats.countUsedPercent,
        },
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/admin/executions/:id/locks - List all locks for an execution
 */
router.get(
  "/executions/:id/locks",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id: executionId } = req.params;

    const execution = await repository.getExecution(executionId);
    if (!execution) {
      throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
    }

    const lockService = webWorkflow().bindings.services.lock;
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
 * POST /api/admin/executions/:id/locks/:lockId/unlock - Admin override unlock
 */
router.post(
  "/executions/:id/locks/:lockId/unlock",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const { id: executionId, lockId } = req.params;

    const execution = await repository.getExecution(executionId);
    if (!execution) {
      throw createApiError.notFound(`Execution '${executionId}' not found`, { executionId });
    }

    const lockService = webWorkflow().bindings.services.lock;
    const lock = await lockService.getLock(lockId);

    if (!lock) {
      throw createApiError.notFound(`Lock '${lockId}' not found`, { lockId });
    }

    if (lock.executionId !== executionId) {
      throw createApiError.badRequest("Lock does not belong to this execution");
    }

    if (lock.status !== "active") {
      throw createApiError.badRequest(`Lock is already '${lock.status}', cannot unlock`);
    }

    const adminUserId = (req as AuthenticatedRequest).userId;
    await lockService.adminUnlock(lockId, adminUserId);

    res.json({
      success: true,
      data: { lockId, status: "unlocked", adminOverride: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

export { router as adminRoutes };
