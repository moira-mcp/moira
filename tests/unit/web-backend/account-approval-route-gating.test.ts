import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "node:path";
import * as schema from "../../../packages/shared/src/database/schema.js";
import { AdminAnalyticsRepository } from "../../../packages/shared/src/database/repositories/admin-analytics-repository.js";
import { ExecutionRepository } from "../../../packages/shared/src/database/repositories/execution-repository.js";
import { parseUserIdSelection } from "../../../packages/shared/src/database/admin-analytics-query.js";
import { clampPagination } from "../../../packages/shared/src/database/list-query-builder.js";
import { executionStatusFilter } from "../../../packages/shared/src/types/execution-error.js";
import {
  executeDrizzleWrite,
  withDrizzleWrite,
} from "../../../packages/shared/src/database/drizzle-write.js";
import { readExecutionManagement } from "../../../packages/workflow-engine/src/utils/execution-management.js";

let sqlite: Database.Database;
let db: BetterSQLite3Database<typeof schema>;

const deployment = { accountApprovalEnabled: false, adminAnalyticsEnabled: false };
const approvalState: { approvedAt: string | null } = { approvedAt: null };
const auditEvents: Array<{ action: string; adminId: string; userId: string }> = [];
let reconciliationState: Record<string, unknown> = {
  status: "ok",
  code: "MANAGED_WORKFLOW_RECONCILIATION_REQUIRED",
  conflicts: [],
};
const isEnabled = jest.fn(
  (feature: string, _context?: { userId?: string }) =>
    (feature === "accountApproval" && deployment.accountApprovalEnabled) ||
    (feature === "adminAnalytics" && deployment.adminAnalyticsEnabled),
);
let broadReadsAllowed = false;
let workflowsFixture: Array<{ id: string }> = [];
let executionsFixture: Array<{
  executionId: string;
  workflowId: string;
  status: string;
  createdAt: number;
}> = [];
const listWorkflows = jest.fn(async () => {
  if (!broadReadsAllowed) throw new Error("broad workflow read entered");
  return workflowsFixture;
});
const listExecutions = jest.fn(async () => {
  if (!broadReadsAllowed) throw new Error("broad execution read entered");
  return executionsFixture;
});
const getSettingDefinitions = jest.fn(async () => [{ key: "first" }, { key: "second" }]);
const approveAccount = jest.fn(async (adminId: string, userId: string) => {
  const approvedAt = "2026-08-21T12:00:00.000Z";
  approvalState.approvedAt = approvedAt;
  auditEvents.push({ action: "account.approved", adminId, userId });
  return { status: "approved", approvedAt };
});

// Execution headings belong to the execution routes, not these account/status/statistics
// handlers. Keep their database dependencies outside this fixture and fail if a tested
// handler unexpectedly starts resolving headings.
const executionTaskTitles = jest.fn(async (): Promise<Map<string, string>> => {
  throw new Error("execution heading resolution entered the account approval fixture");
});
const withExecutionTaskTitles = jest.fn(async () => {
  throw new Error("execution inventory resolution entered the account approval fixture");
});
jest.unstable_mockModule(
  "../../../packages/web-backend/src/utils/execution-task-titles.js",
  () => ({ executionTaskTitles, withExecutionTaskTitles }),
);

jest.unstable_mockModule("../../../packages/web-backend/src/services/web-workflow.js", () => ({
  webWorkflow: () => ({
    repository: {
      listWorkflows,
      listExecutions,
      getSettingDefinitions,
      getExecutingExecutionIds: async () => [],
    },
    bindings: {
      registry: null,
      services: {
        lock: { getActiveExecutionIds: async () => new Set<string>() },
        user: { approveAccount },
      },
    },
  }),
}));
jest.unstable_mockModule("@mcp-moira/workflow-engine", () => ({
  readExecutionManagement,
  TrustedExtensionChannelApprovalService: class {
    async isApproved() {
      return false;
    }
    async setApproved() {}
  },
}));

jest.unstable_mockModule("@mcp-moira/shared", () => ({
  executeDrizzleWrite,
  withDrizzleWrite,
  AdminAnalyticsRepository,
  ExecutionRepository,
  parseUserIdSelection,
  clampPagination,
  executionStatusFilter,
  getDatabase: () => db,
  workflow: schema.workflow,
  workflowExecution: schema.workflowExecution,
  AuthorizationError: class extends Error {},
  AuditAction: {},
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }),
  MCP_AGENT_CATEGORY: "agent",
  MCP_MODEL_CATEGORY: "model",
  MCP_TEXT_KEYS: {},
  getArtifactService: jest.fn(),
  getArtifactUrl: jest.fn(),
  getBaseUrl: jest.fn(),
  getDbPath: () => "/definitely-not-present/moira.db",
  getFeatureResolver: () => ({ isEnabled }),
  getGlobalSettingsService: jest.fn(),
  getLockService: () => ({ getActiveExecutionIds: async () => new Set<string>() }),
  getLoadTestSecret: jest.fn(),
  getMcpTextService: jest.fn(),
  getRateLimitWhitelist: () => [],
  getSqliteInstance: () => sqlite,
  getUserService: () => ({ approveAccount }),
  getWorkflowReconciliationStatusSummary: jest.fn(() => reconciliationState),
  isEmailConfigured: jest.fn(),
  isRateLimitDisabled: () => true,
  isTestEnvironment: () => true,
  isCodespaceReadinessDegraded: (view: { state: string }) => view.state === "misconfigured",
  logAuditEvent: jest.fn(),
}));

jest.unstable_mockModule(
  "../../../packages/web-backend/src/middleware/admin-middleware.js",
  () => ({
    requireAdmin: (req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { userId: string }).userId = "saas-admin";
      next();
    },
  }),
);

jest.unstable_mockModule(
  "../../../packages/web-backend/src/middleware/error-middleware.js",
  () => ({
    asyncHandler:
      (handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
      (req: Request, res: Response, next: NextFunction) => {
        void handler(req, res, next).catch(next);
      },
    createApiError: {
      forbidden: (message: string) => Object.assign(new Error(message), { statusCode: 403 }),
      notFound: (message: string) => Object.assign(new Error(message), { statusCode: 404 }),
      badRequest: (message: string) => Object.assign(new Error(message), { statusCode: 400 }),
      validationFailed: (message: string) => Object.assign(new Error(message), { statusCode: 400 }),
    },
  }),
);

jest.unstable_mockModule("../../../packages/web-backend/src/auth.js", () => ({
  auth: { api: {} },
}));

const unrelatedAccountService = () => {
  throw new Error("account block/delete services entered the approval fixture");
};
jest.unstable_mockModule(
  "../../../packages/web-backend/src/services/scoped-credential-factory.js",
  () => ({ getScopedCredentialService: jest.fn(unrelatedAccountService) }),
);

// Admin system status composes the shared codespace readiness decision; this test only
// exercises approval gating, so the disabled (healthy) readiness view is enough.
jest.unstable_mockModule(
  "../../../packages/web-backend/src/services/codespace-services.js",
  () => ({
    getCodespaceConnectionService: jest.fn(unrelatedAccountService),
    getCodespaceObservabilityService: () => ({
      readiness: async () => ({
        state: "disabled",
        reason: "NOT_CONFIGURED",
        provider: "github-codespaces",
        configuration: "absent",
        resources_enabled: false,
        checked_at: 0,
      }),
    }),
  }),
);

async function mountProductionAdminRoutes(app: express.Application): Promise<void> {
  const { adminRoutes } = await import("../../../packages/web-backend/src/routes/admin.js");
  const { requireAdmin } =
    await import("../../../packages/web-backend/src/middleware/admin-middleware.js");
  const { requireSelectedCapability } =
    await import("../../../packages/web-backend/src/middleware/capability-middleware.js");
  const { selectAdminRouteCapability } =
    await import("../../../packages/web-backend/src/middleware/admin-route-capability.js");

  app.use(
    "/api/admin",
    requireAdmin,
    requireSelectedCapability(selectAdminRouteCapability),
    adminRoutes,
  );
}

describe("account approval route capability", () => {
  beforeEach(() => {
    sqlite = new Database(":memory:");
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: path.join(process.cwd(), "packages/web-backend/drizzle") });
    deployment.accountApprovalEnabled = false;
    deployment.adminAnalyticsEnabled = false;
    broadReadsAllowed = false;
    workflowsFixture = [];
    executionsFixture = [];
    approvalState.approvedAt = null;
    auditEvents.length = 0;
    reconciliationState = {
      status: "ok",
      code: "MANAGED_WORKFLOW_RECONCILIATION_REQUIRED",
      conflicts: [],
    };
    isEnabled.mockClear();
    listWorkflows.mockClear();
    listExecutions.mockClear();
    getSettingDefinitions.mockClear();
    approveAccount.mockClear();
    executionTaskTitles.mockClear();
    withExecutionTaskTitles.mockClear();
  });

  afterEach(() => {
    expect(executionTaskTitles).not.toHaveBeenCalled();
    expect(withExecutionTaskTitles).not.toHaveBeenCalled();
  });
  afterEach(() => {
    sqlite.close();
  });

  it("returns 403 in SaaS before the mutation service can change storage or audit state", async () => {
    const app = express();
    app.use(express.json());
    await mountProductionAdminRoutes(app);
    app.use(
      (
        error: Error & { statusCode?: number },
        _req: Request,
        res: Response,
        _next: NextFunction,
      ) => {
        res.status(error.statusCode ?? 500).json({ error: error.message });
      },
    );

    const response = await request(app).post("/api/admin/users/saas-user/approve");

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: "Account approval is not enabled for this deployment" });
    expect(isEnabled).toHaveBeenCalledWith("accountApproval", { userId: "saas-admin" });
    expect(approveAccount).not.toHaveBeenCalled();
    expect(approvalState).toEqual({ approvedAt: null });
    expect(auditEvents).toEqual([]);
  });

  it("allows the self-host capability and exposes the approval transition", async () => {
    deployment.accountApprovalEnabled = true;
    const app = express();
    app.use(express.json());
    await mountProductionAdminRoutes(app);

    const response = await request(app).post("/api/admin/users/self-host-user/approve");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: {
        id: "self-host-user",
        approvedAt: "2026-08-21T12:00:00.000Z",
        approved: true,
        alreadyApproved: false,
      },
    });
    expect(isEnabled).toHaveBeenCalledWith("accountApproval", { userId: "saas-admin" });
    expect(approvalState).toEqual({ approvedAt: "2026-08-21T12:00:00.000Z" });
    expect(auditEvents).toEqual([
      { action: "account.approved", adminId: "saas-admin", userId: "self-host-user" },
    ]);
  });

  it("returns graph-free reconciliation references and degraded admin health", async () => {
    reconciliationState = {
      status: "error",
      code: "MANAGED_WORKFLOW_RECONCILIATION_REQUIRED",
      conflicts: [
        {
          owner: "system-admin",
          slug: "managed-flow",
          classification: "conflict",
          instruction: "Run Workflow Management Flow (WMF)",
          candidateRefs: {
            previous: "database:workflow-reconciliation:system-admin/managed-flow#previous",
            current: "database:workflow-reconciliation:system-admin/managed-flow#current",
            incoming: "database:workflow-reconciliation:system-admin/managed-flow#incoming",
          },
          recoveryLocation: "database:workflow-reconciliation:system-admin/managed-flow",
        },
      ],
    };
    const app = express();
    await mountProductionAdminRoutes(app);

    const response = await request(app).get("/api/admin/system-status");

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      totalDefinitions: 2,
      systemHealth: {
        backendStatus: "degraded",
        databaseSize: 0,
        workflowReconciliation: reconciliationState,
        codespaces: expect.objectContaining({ state: "disabled" }),
      },
    });
    expect(JSON.stringify(response.body.data.systemHealth.workflowReconciliation)).not.toContain(
      '"graph"',
    );
  });

  it("serves computed statistics through the enabled production route selector", async () => {
    deployment.adminAnalyticsEnabled = true;
    workflowsFixture = [{ id: "workflow-1" }, { id: "workflow-2" }];
    executionsFixture = [
      {
        executionId: "execution-old",
        workflowId: "workflow-1",
        status: "completed",
        createdAt: 100,
      },
      {
        executionId: "execution-new",
        workflowId: "workflow-2",
        status: "running",
        createdAt: 300,
      },
      {
        executionId: "execution-middle",
        workflowId: "workflow-1",
        status: "failed",
        createdAt: 200,
      },
    ];
    db.insert(schema.user)
      .values({
        id: "owner",
        email: "owner@example.test",
        handle: "owner",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      })
      .run();
    for (const item of workflowsFixture) {
      db.insert(schema.workflow)
        .values({
          id: item.id,
          userId: "owner",
          slug: item.id,
          name: item.id,
          version: "1.0.0",
          graph: "{}",
          createdAt: new Date(1),
          updatedAt: new Date(1),
        })
        .run();
    }
    for (const item of executionsFixture) {
      db.insert(schema.workflowExecution)
        .values({
          executionId: item.executionId,
          workflowId: item.workflowId,
          userId: "owner",
          state: item.status,
          context: "{}",
          createdAt: new Date(item.createdAt),
          updatedAt: new Date(item.createdAt),
        })
        .run();
    }
    const app = express();
    await mountProductionAdminRoutes(app);

    const response = await request(app).get("/api/admin/stats");

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      totalWorkflows: 2,
      totalExecutions: 3,
      totalDefinitions: 2,
      systemHealth: {
        backendStatus: "healthy",
        databaseSize: 0,
        workflowReconciliation: reconciliationState,
        codespaces: expect.objectContaining({ state: "disabled" }),
      },
      activeExecutions: 1,
      recentActivity: [
        {
          id: "execution-new",
          workflowId: "workflow-2",
          status: "running",
          displayStatus: "waiting-agent",
          stopReason: null,
          timestamp: 300,
          action: "Workflow execution running",
        },
        {
          id: "execution-middle",
          workflowId: "workflow-1",
          status: "failed",
          displayStatus: "completed",
          stopReason: null,
          timestamp: 200,
          action: "Workflow execution failed",
        },
        {
          id: "execution-old",
          workflowId: "workflow-1",
          status: "completed",
          displayStatus: "completed",
          stopReason: null,
          timestamp: 100,
          action: "Workflow execution completed",
        },
      ],
    });
  });
});
