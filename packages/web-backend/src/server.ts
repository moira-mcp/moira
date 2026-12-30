/**
 * MCP Moira Backend API Server
 * Express server for workflow visualization with MCP engine integration
 */

// Load environment variables from .env file

import express from "express";
import helmet from "helmet";
import { fileURLToPath } from "url";
import path from "path";
import { toNodeHandler } from "better-auth/node";
import type { Server } from "http";
import type { AddressInfo } from "net";

import {
  requestLogger,
  geoipLogger,
  requestContextMiddleware,
  createLogger,
  Service,
  Component,
  setGlobalService,
  closeDatabase,
  getBaseUrl,
  getMcpUrl,
  getAuthUrl,
  getAppPrefix,
  getWebBackendPort,
  getNodeEnv,
  getBuildInfo,
  metricsMiddleware,
  createMetricsServer,
  getMetricsPort,
  applyTrustProxy,
  clientIpHeaderMiddleware,
} from "@mcp-moira/shared";

// Set global service for this process (MUST be first thing after imports)
setGlobalService(Service.WEB_BACKEND);
import { setupCorsMiddleware } from "./middleware/cors-middleware.js";
import { setupErrorMiddleware } from "./middleware/error-middleware.js";
import { requireAuth, optionalAuth, isSessionStillValid } from "./middleware/auth-middleware.js";
import {
  getExecutionChangeHub,
  openExecutionChangeStream,
  streamRecheckMs,
} from "./services/execution-change-stream.js";
import type { AuthenticatedRequest } from "./types/express-types.js";
import { requireAdmin } from "./middleware/admin-middleware.js";
import {
  requireCapability,
  requireSelectedCapability,
} from "./middleware/capability-middleware.js";
import {
  selectAdminRouteCapability,
  selectAnalyticsSurfaceCapability,
} from "./middleware/admin-route-capability.js";
import { apiLimiter, authLimiter } from "./middleware/rate-limit-middleware.js";
import {
  initializeExtensionsForProcess,
  getExtensionRunnerUrl,
  HttpExtensionRunnerClient,
} from "@mcp-moira/workflow-engine";
import { requestBodyLogger } from "./middleware/request-body-logger.js";
import { inputContextMiddleware } from "./middleware/input-context-middleware.js";
import { workflowRoutes } from "./routes/workflows.js";
import { workflowTokenRoutes } from "./routes/workflow-tokens.js";
import { publicationConsentRoutes } from "./routes/publication-consent.js";
import { webWorkflow, closeWebWorkflow } from "./services/web-workflow.js";
import { initializeCommunicationFileOwner } from "./services/communication-file-owner.js";
import { createExecutionMaterializeRoutes } from "./routes/execution-materialize.js";
import { createExecutionProgressImageRoutes } from "./routes/execution-progress-image.js";
import { createExecutionRoutes } from "./routes/executions.js";
import { healthRoutes } from "./routes/health.js";
import { featuresRoutes } from "./routes/features.js";
import { createSettingsRoutes } from "./routes/settings.js";
import { nodeTypesRoutes } from "./routes/node-types.js";
import { adminRoutes } from "./routes/admin.js";
import { userInfoRoutes } from "./routes/auth-info.js";
import oauthConsentRoutes from "./routes/oauth-consent.js";
import notificationsRoutes from "./routes/notifications.js";
import { createTelegramWebhookRoutes } from "./routes/telegram-webhook.js";
import { createStatsRoutes } from "./routes/stats.js";
import { userProfileRoutes } from "./routes/user-profile.js";
import userOAuthSessionsRoutes from "./routes/user-oauth-sessions.js";
import adminUserSecurityRoutes from "./routes/admin-user-security.js";
import { adminAnalyticsRoutes } from "./routes/admin-analytics.js";
import clientLogsRoutes from "./routes/client-logs.js";
import { monitoringTestRoutes } from "./routes/monitoring-test.js";
import { notesRoutes } from "./routes/notes.js";
import { playbooksRoutes } from "./routes/playbooks.js";
import { artifactsRoutes } from "./routes/artifacts.js";
import { artifactTokenRoutes } from "./routes/artifact-tokens.js";
import { createArtifactSessionAdmission } from "./middleware/artifact-body.js";
import { staticArtifactsRoutes } from "./routes/static-artifacts.js";
import { workflowSharingRoutes } from "./routes/workflow-sharing.js";
import { inviteAcceptRoutes } from "./routes/invite-accept.js";
import { tokenRoutes } from "./routes/tokens.js";
import { adminTokenRoutes } from "./routes/admin-tokens.js";
import { createCodespaceConnectionRoutes } from "./routes/codespace-connections.js";
import { createCodespaceManagementRoutes } from "./routes/codespace-management.js";
import { startWorkspaceRouter, stopWorkspaceRouter } from "./services/workspace-services.js";
import {
  createLocalDeviceManagementRoutes,
  createLocalDeviceRoutes,
} from "./routes/local-devices.js";
import { createAdminCodespaceRoutes } from "./routes/admin-codespaces.js";
import { createLocalGitIdentityRoutes } from "./routes/local-git-identity.js";
import { getLocalGitIdentityService } from "./services/local-git-identity-factory.js";
import { createScopedCredentialRouter } from "./routes/scoped-credentials.js";
import { createGitHubControllerRoutes } from "./routes/github-controller.js";
import { getScopedCredentialService } from "./services/scoped-credential-factory.js";
import { auth } from "./auth.js";
import { getLocalDeviceService } from "./services/codespace-services.js";
import { ExecutionChangeRepository, getSqliteInstance } from "@mcp-moira/shared";

// ES module compatibility
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Create logger for server
const logger = createLogger({ component: "Server" });

const requireAdminRouteCapability = requireSelectedCapability(selectAdminRouteCapability);

const requireAnalyticsSurfaceCapability = requireSelectedCapability(
  selectAnalyticsSurfaceCapability,
);

/**
 * MCP Moira API Server
 */
class MoiraApiServer {
  private app: express.Application;
  private server: Server | undefined;
  private metricsServer: Server | undefined;
  private readonly scopedCredentials = getScopedCredentialService();

  constructor() {
    try {
      this.app = express();

      this.setupMiddlewareBeforeAuth();
      this.setupOAuthEndpoints();
      this.setupAuthRoutes();
      this.setupMiddlewareAfterAuth();
      this.setupRoutes();
      this.setupErrorHandling();
    } catch (error) {
      logger.error("Server construction failed:", error);
      throw error;
    }
  }

  /**
   * Get workflow directories from configuration
   */
  private getWorkflowDirectories(): string[] {
    return ["../../workflows/production"];
  }

  /**
   * Setup middleware that must run BEFORE Better Auth routes
   */
  private setupMiddlewareBeforeAuth(): void {
    // Derive req.ip only through the proxies TRUST_PROXY names (the in-container nginx by default)
    applyTrustProxy(this.app);

    // Publication choices need no request tracing, GeoIP or general-purpose body logging.
    this.app.use("/api/public/publications", publicationConsentRoutes);

    // Private broker credentials bypass global request/body logging and error context.
    this.app.use(
      "/api/codespaces/github/credentials",
      createScopedCredentialRouter(this.scopedCredentials),
      (_req, res) =>
        res.status(404).json({
          error: { code: "ENDPOINT_NOT_FOUND", message: "Unknown private credential endpoint" },
        }),
    );
    this.app.use("/api/codespaces/github/resources", createGitHubControllerRoutes(), (_req, res) =>
      res.status(404).json({
        error: { code: "ENDPOINT_NOT_FOUND", message: "Unknown private controller endpoint" },
      }),
    );

    // Prometheus metrics middleware FIRST (before any logging)
    this.app.use(metricsMiddleware());

    // Better Auth hooks see only headers: hand them req.ip under a server-written header
    this.app.use(clientIpHeaderMiddleware());

    // Request context middleware - creates AsyncLocalStorage context for request tracing
    // Must be early to capture requestId for all logs
    // Note: service is taken from global variable (set at startup)
    this.app.use(
      requestContextMiddleware({
        getUserId: (req) => (req as unknown as { user?: { id?: string } }).user?.id,
      }),
    );

    // Centralized HTTP request logging with standardized component
    const httpLogger = createLogger({ component: Component.HTTP });
    this.app.use(requestLogger({ logger: httpLogger }));

    // GeoIP logging for request origins
    this.app.use(geoipLogger({ logger: httpLogger }));

    // Security headers
    this.app.use(
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            imgSrc: ["'self'", "data:", "https:"],
            scriptSrc: ["'self'"],
          },
        },
      }),
    );

    // CORS configuration for frontend communication
    this.app.use(setupCorsMiddleware());

    // Cookie parser for session management
  }

  /**
   * Setup middleware that must run AFTER Better Auth routes
   */
  private setupMiddlewareAfterAuth(): void {
    // Device secrets and native byte payloads never pass through global body logging/context.
    this.app.use(
      "/api/local-devices",
      apiLimiter,
      createLocalGitIdentityRoutes(
        getLocalDeviceService(),
        getLocalGitIdentityService(),
        getBaseUrl(),
      ),
      createLocalDeviceRoutes(getLocalDeviceService(), getBaseUrl()),
      (_req, res) =>
        res.status(404).json({
          success: false,
          error: { code: "ENDPOINT_NOT_FOUND", message: "Unknown local-device endpoint" },
        }),
    );
    // Authenticate browser Local policy controls before reading their incremental JSON body.
    this.app.use(
      "/api/integrations/local",
      apiLimiter,
      requireAuth,
      createLocalDeviceManagementRoutes(getLocalDeviceService(), getBaseUrl(), requireAuth),
      (_req, res) =>
        res.status(404).json({
          success: false,
          error: { code: "ENDPOINT_NOT_FOUND", message: "Unknown local-device endpoint" },
        }),
    );
    // Artifact principals and their effective body budgets are established before parsing/logging.
    this.app.use("/api/public/artifacts", apiLimiter, artifactTokenRoutes);
    this.app.use(
      "/api/artifacts",
      apiLimiter,
      createArtifactSessionAdmission(
        {
          getMaxFileSize: (userId) =>
            webWorkflow().bindings.services.artifact.getMaxFileSize(userId),
        },
        requireAuth,
      ),
      artifactsRoutes,
    );

    // Ordinary web APIs retain their separate bounded body policy.
    this.app.use(
      express.json({
        limit: "10mb",
        strict: true,
      }),
    );

    // URL encoding (AFTER Better Auth)
    this.app.use(
      express.urlencoded({
        extended: true,
        limit: "10mb",
      }),
    );

    // Request body logging for debugging and audit (AFTER body parsers)
    // Logs POST/PUT/PATCH bodies except sensitive endpoints
    this.app.use(requestBodyLogger());

    // Input context middleware for error diagnostics
    // Stores sanitized request body in AsyncLocalStorage context
    // Enables automatic inclusion in error logs
    this.app.use(inputContextMiddleware());
  }

  /**
   * Setup Better Auth routes BEFORE body parsers
   */
  private setupAuthRoutes(): void {
    // CRITICAL: toNodeHandler must be BEFORE express.json/urlencoded
    // Better Auth parses body itself

    // Wrap toNodeHandler to catch parsing errors and add logging
    const authHandler = toNodeHandler(auth);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wrappedAuthHandler = async (req: any, res: any) => {
      // Logging for auth requests
      const url = req.url || req.originalUrl || "";
      logger.info("Auth request received", {
        method: req.method,
        path: url.split("?")[0],
      });

      try {
        await authHandler(req, res);

        // Log response status after handler completes
        logger.info("Auth request completed", {
          method: req.method,
          path: url.split("?")[0],
          statusCode: res.statusCode,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (error: any) {
        // Get error message safely
        const errorMessage = error instanceof Error ? error.message : String(error);

        // Handle JSON parsing errors
        if (errorMessage?.includes("JSON") || errorMessage?.includes("parse")) {
          logger.error("Invalid JSON in auth request", { error: errorMessage });
          if (!res.headersSent) {
            res.status(400).json({ error: "Invalid JSON in request body" });
          }
          return;
        }
        // Log unexpected errors
        logger.error("Auth request error", {
          method: req.method,
          path: url.split("?")[0],
          error: errorMessage,
        });
        // Re-throw other errors
        throw error;
      }
    };

    // Auth admission uses the dedicated limiter defined by createRateLimiters.
    // Auth audit logging handled via Better Auth hooks in auth config
    this.app.all("/api/auth/*authPath", authLimiter, wrappedAuthHandler);
  }

  /**
   * Setup OAuth 2.1 discovery endpoints
   * Must be called before body parsers
   */
  private setupOAuthEndpoints(): void {
    // Web UI base path, configurable via APP_BASE_PATH (default "/"). In root
    // mode the SPA authorize page lives at /oauth/authorize; in /app mode it
    // lives at /app/oauth/authorize and the backend redirects the bare path to it.
    const appPrefix = getAppPrefix();

    // GET /oauth/authorize is the frontend SPA authorization page.
    // - Root mode (appPrefix === ""): nginx serves the SPA at /oauth/authorize; a
    //   backend redirect would loop onto itself, so we register no handler.
    // - /app mode: the SPA page is at /app/oauth/authorize, so redirect the bare
    //   path there (RFC clients hit the bare authorization_endpoint).
    if (appPrefix !== "") {
      this.app.get("/oauth/authorize", (req, res) => {
        const queryString = req.url.split("?")[1] || "";
        res.redirect(`${appPrefix}/oauth/authorize${queryString ? "?" + queryString : ""}`);
      });
    }

    // OAuth Protected Resource Metadata (RFC9728)
    this.app.get(
      ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"],
      (_req, res) => {
        res.json({
          resource: getMcpUrl(),
          authorization_servers: [getAuthUrl()],
          scopes_supported: ["openid", "profile", "email", "offline_access"],
          bearer_methods_supported: ["header"],
        });
      },
    );

    // The provider owns the issuer, endpoints and algorithms advertised at both discovery URLs.
    this.app.get(
      [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-authorization-server/api/auth",
      ],
      async (_req, res) => {
        const metadata = await auth.handler(
          new Request(getAuthUrl() + "/.well-known/oauth-authorization-server"),
        );
        res
          .status(metadata.status)
          .set(Object.fromEntries(metadata.headers))
          .send(await metadata.text());
      },
    );
  }

  /**
   * Setup API routes
   */
  private setupRoutes(): void {
    // Public health check (no auth required for Docker healthcheck)
    this.app.use("/api/health", healthRoutes);

    const buildInfo = getBuildInfo();
    this.app.get("/api/version", apiLimiter, (_req, res) => {
      res.set("Cache-Control", "no-store").json({
        success: true,
        data: buildInfo,
        timestamp: new Date().toISOString(),
      });
    });

    // Public deployment-mode + feature flags (read pre-auth by login/register UI)
    this.app.use("/api/features", apiLimiter, featuresRoutes);

    // Client-side logging endpoint (public for frontend error reporting)
    this.app.use("/api/logs/client", apiLimiter, clientLogsRoutes);

    // Public workflow token routes (token = authorization, no session required)
    this.app.use("/api/public/workflows", apiLimiter, workflowTokenRoutes);
    initializeCommunicationFileOwner(webWorkflow);
    this.app.use(
      "/api/public/executions",
      apiLimiter,
      createExecutionMaterializeRoutes(() => {
        const { bindings, repository, materialize } = webWorkflow();
        return {
          tokens: bindings.services.tokens,
          repository,
          materialize,
          fileOwner: bindings.fileOwner,
        };
      }),
    );
    this.app.use(
      "/api/public/execution-progress-image",
      apiLimiter,
      createExecutionProgressImageRoutes(() => webWorkflow().progressImages),
    );

    // Public static artifact serving (separate domain in production)
    // Serves HTML with branding injection, security headers
    this.app.use("/static", apiLimiter, staticArtifactsRoutes);

    // Telegram webhook (public — Telegram sends updates directly, no auth)
    this.app.use("/api/telegram/webhook", apiLimiter, createTelegramWebhookRoutes(webWorkflow));

    // Protected API routes (require authentication + rate limiting)
    // Each route declares its admission level. `/me` is the sole session-only
    // status endpoint available while an account is pending approval.
    this.app.use("/api/user", userInfoRoutes, userProfileRoutes, userOAuthSessionsRoutes);
    // Workflow sharing routes MUST be before main workflow routes (more specific patterns first)
    this.app.use("/api/workflows", apiLimiter, requireAuth, workflowSharingRoutes, workflowRoutes);
    this.app.use("/api/invites", apiLimiter, optionalAuth, inviteAcceptRoutes); // Auth optional for GET, checked inside for POST
    // Limit stream admission before authentication: each open or reconnect consumes one API request.
    // The stream also limits simultaneous authenticated connections per user.
    this.app.get("/api/executions/overview/stream", apiLimiter, requireAuth, (req, res) => {
      openExecutionChangeStream(req, res, (req as AuthenticatedRequest).userId, {
        hub: getExecutionChangeHub(),
        feed: new ExecutionChangeRepository(getSqliteInstance()),
        sessionStillValid: (request) => isSessionStillValid(request.headers),
        recheckMs: streamRecheckMs(),
      });
    });
    this.app.use("/api/executions", apiLimiter, requireAuth, createExecutionRoutes(webWorkflow));
    this.app.use("/api/settings", apiLimiter, requireAuth, createSettingsRoutes(webWorkflow));
    this.app.use(
      "/api/integrations/github/codespaces",
      apiLimiter,
      requireAuth,
      createCodespaceManagementRoutes(),
    );
    this.app.use("/api/integrations", apiLimiter, requireAuth, createCodespaceConnectionRoutes());
    this.app.use("/api/node-types", apiLimiter, requireAuth, nodeTypesRoutes);
    this.app.use("/api/oauth/consent", apiLimiter, requireAuth, oauthConsentRoutes);
    this.app.use("/api/notifications", apiLimiter, requireAuth, notificationsRoutes);
    this.app.use("/api/stats", apiLimiter, requireAuth, createStatsRoutes(webWorkflow));
    this.app.use("/api/notes", apiLimiter, requireAuth, notesRoutes);
    this.app.use("/api/playbooks", apiLimiter, requireAuth, playbooksRoutes);
    this.app.use("/api/tokens", apiLimiter, tokenRoutes); // requireVerifiedAuth inside routes
    // Authenticate and authorize the administrator namespace once. Specific
    // routers are mounted before the catch-all admin router so their handlers
    // and capability policies take precedence without repeating role checks.
    this.app.use("/api/admin", apiLimiter, requireAuth, requireAdmin);
    this.app.use("/api/admin/tokens", adminTokenRoutes);
    this.app.use("/api/admin/analytics", requireAnalyticsSurfaceCapability, adminAnalyticsRoutes);
    this.app.use(
      "/api/admin/monitoring-test",
      requireCapability("operationsDevelopment"),
      monitoringTestRoutes,
    );
    this.app.use("/api/admin/codespaces", createAdminCodespaceRoutes());
    this.app.use("/api/admin", adminUserSecurityRoutes);
    this.app.use("/api/admin", requireAdminRouteCapability, adminRoutes);

    // Discovery entry points; each resource router owns its detailed operations.
    this.app.get("/api", (req, res) => {
      res.json({
        name: "MCP Moira Web UI API",
        version: buildInfo.version,
        description: "HTTP API entry points; protected resources require account admission",
        endpoints: {
          health: "GET /api/health",
          version: "GET /api/version",
          config: "GET /api/health/config",
          features: "GET /api/features",
          currentUser: "GET /api/user/me",
          workflows: "GET /api/workflows",
          executions: "GET /api/executions",
          nodeTypes: "GET /api/node-types",
          notes: "GET /api/notes",
          playbooks: "GET /api/playbooks",
          artifacts: "GET /api/artifacts",
        },
        timestamp: new Date().toISOString(),
      });
    });

    // Catch-all for unknown API routes
    this.app.use("/api/*apiPath", (req, res) => {
      res.status(404).json({
        success: false,
        error: {
          code: "ENDPOINT_NOT_FOUND",
          message: `API endpoint not found: ${req.method} ${req.path}`,
          timestamp: new Date().toISOString(),
        },
      });
    });
  }

  /**
   * Setup error handling middleware
   */
  private setupErrorHandling(): void {
    this.app.use(setupErrorMiddleware());
  }

  /**
   * Start the server
   */
  async start(): Promise<void> {
    try {
      // Get port (triggers config singleton initialization with validation & logging)
      const port = getWebBackendPort();

      // Start internal metrics server on separate port
      const metricsPort = getMetricsPort();
      this.metricsServer = createMetricsServer(metricsPort, "web-backend");

      // The overview's live updates: this process's watcher of the change feed and its trimming.
      getExecutionChangeHub().start();
      await this.scopedCredentials.recover();

      // Establish this process's extension state. The API server and the MCP server run as
      // separate processes, so each needs its own registry and its own runner client: without them
      // this process would report custom node types as unresolvable while the other reports them as
      // installed — the disagreement custom types were made to avoid. Publishing the snapshot stays
      // with the MCP server so that one writer owns the file.
      const extensionRunnerUrl = getExtensionRunnerUrl();
      const extensionState = await initializeExtensionsForProcess({
        runnerUrl: extensionRunnerUrl,
        createClient: (baseUrl) => new HttpExtensionRunnerClient({ baseUrl }),
        publishSnapshot: false,
      });
      if (extensionRunnerUrl) {
        logger.info("Extension registry state for API process", {
          runnerUrl: extensionRunnerUrl,
          synced: extensionState.synced,
          registered: extensionState.registered,
          reason: extensionState.reason,
        });
      }

      const retention = webWorkflow().bindings.services.executionRetention;
      retention.start();
      this.server = this.app.listen(port, () => {
        logger.info("MCP Moira API Server Started", {
          type: "server-startup",
          host: "localhost",
          port: port,
          environment: getNodeEnv(),
          workflowDirectories: this.getWorkflowDirectories(),
          urls: {
            server: `http://localhost:${port}`,
            api: `http://localhost:${port}/api`,
            health: `http://localhost:${port}/api/health`,
          },
        });
      });
      // Authenticated owner management and workspace streams have no whole-body work clock.
      // Header admission and the ordinary APIs' own bounded parsers remain separate.
      this.server.requestTimeout = 0;
      await startWorkspaceRouter(this.server);

      // Graceful shutdown handling
      this.server.once("close", () => retention.stop());
      this.setupGracefulShutdown();

      // Handle unhandled rejections to prevent process crash
      process.on("unhandledRejection", (reason, _promise) => {
        logger.error("Unhandled rejection - continuing", reason, {
          type: "unhandled-rejection",
        });
        // DO NOT exit - continue running
      });

      process.on("uncaughtException", (error) => {
        logger.error("Uncaught exception - FATAL", error, {
          type: "uncaught-exception",
        });
        // Uncaught exceptions are fatal - must exit
        process.exit(1);
      });
    } catch (error) {
      logger.error("Failed to start server", {
        type: "server-startup-error",
        error: error instanceof Error ? error.message : "Unknown error",
        stack: error instanceof Error ? error.stack : undefined,
      });
      process.exit(1);
    }
  }

  /**
   * Setup graceful shutdown
   */
  private setupGracefulShutdown(): void {
    const shutdown = async (signal: string) => {
      logger.info("Shutting down server gracefully", {
        type: "server-shutdown",
        signal,
        uptime: process.uptime(),
      });

      void stopWorkspaceRouter().catch((error) =>
        logger.error("Workspace router shutdown failed", error),
      );

      // Close metrics server
      if (this.metricsServer) {
        this.metricsServer.close();
        logger.info("Metrics server closed", { type: "metrics-server-shutdown" });
      }

      if (this.server) {
        this.server.close(async (error?: Error) => {
          if (error) {
            logger.error("Error during server shutdown", {
              type: "server-shutdown-error",
              error: error.message || "Unknown error",
            });
            process.exit(1);
          }

          // Close database connection
          try {
            await closeWebWorkflow();
            closeDatabase();
            logger.info("Database closed successfully", {
              type: "database-shutdown-complete",
            });
          } catch (dbError) {
            logger.error("Error closing database", {
              type: "database-shutdown-error",
              error: dbError instanceof Error ? dbError.message : "Unknown error",
            });
          }

          logger.info("Server closed successfully", {
            type: "server-shutdown-complete",
          });
          process.exit(0);
        });
      } else {
        // Close database even if server wasn't started
        try {
          await closeWebWorkflow();
          closeDatabase();
          logger.info("Database closed successfully", {
            type: "database-shutdown-complete",
          });
        } catch (dbError) {
          logger.error("Error closing database", {
            type: "database-shutdown-error",
            error: dbError instanceof Error ? dbError.message : "Unknown error",
          });
        }
        process.exit(0);
      }
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  }

  /**
   * Get server configuration
   */
  getConfig() {
    return {
      environment: getNodeEnv(),
      backend: {
        port: 4201,
        host: "localhost",
        workflowDirectories: this.getWorkflowDirectories(),
      },
      runtime: {
        actualPort:
          typeof this.server?.address() === "object"
            ? (this.server?.address() as AddressInfo)?.port
            : 5000,
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage(),
      },
    };
  }
}

// Start server if this file is run directly
async function main() {
  try {
    const server = new MoiraApiServer();
    await server.start();
  } catch (error) {
    logger.error("Failed to start server:", error);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(logger.error);
}

export { MoiraApiServer };
