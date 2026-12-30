import { webWorkflow } from "../services/web-workflow.js";
/**
 * Health Check and Configuration Routes
 * System status, health monitoring, and configuration endpoints
 */

import { Router, Request, Response } from "express";

import { ApiResponse, HealthCheckResponse, ServerConfigResponse } from "../types/index.js";

import { asyncHandler } from "../middleware/error-middleware.js";
import { WorkflowValidationService } from "../services/validation-service.js";
import {
  getBuildInfo,
  getWebBackendPort,
  getNodeEnv,
  getSqliteInstance,
  getWorkflowReconciliationStatusSummary,
  projectPublicCodespaceReadiness,
} from "@mcp-moira/shared";
import { getCodespaceObservabilityService } from "../services/codespace-services.js";

const router = Router();

/**
 * GET /api/health - System health check
 */
router.get(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    // Check all system components
    const checks = await Promise.allSettled([
      checkDatabase(),
      checkValidationSystem(),
      checkMcpEngine(),
    ]);

    const databaseOk = checks[0].status === "fulfilled" && checks[0].value;
    const validationOk = checks[1].status === "fulfilled" && checks[1].value;
    const mcpEngineOk = checks[2].status === "fulfilled" && checks[2].value;

    const allHealthy = databaseOk && validationOk; // Skip mcpEngine check for Web UI
    const reconciliation = getWorkflowReconciliationStatusSummary(getSqliteInstance());
    // Public liveness surface: the cached decision with only the readiness state,
    // never operator detail; a stalled connector cannot hang this endpoint.
    const codespaces = projectPublicCodespaceReadiness(
      await getCodespaceObservabilityService().snapshot(),
    );
    const codespacesOk = !codespaces.degraded;
    const degraded = allHealthy && (reconciliation.status === "error" || !codespacesOk);

    const healthResponse: HealthCheckResponse = {
      status: !allHealthy ? "error" : degraded ? "degraded" : "ok",
      services: {
        fileSystem: databaseOk,
        validation: validationOk,
        mcpEngine: mcpEngineOk,
        workflowReconciliation: reconciliation.status === "ok",
        codespaces: codespacesOk,
      },
      reconciliation,
      codespaces,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      version: getBuildInfo().version,
    };

    const apiResponse: ApiResponse<HealthCheckResponse> = {
      success: allHealthy,
      data: healthResponse,
      timestamp: new Date().toISOString(),
    };

    // Set appropriate HTTP status
    // Reconciliation conflicts are operable/degraded in self-host, so the
    // container remains reachable for WMF recovery.
    const statusCode = allHealthy ? 200 : 503;
    res.status(statusCode).json(apiResponse);
  }),
);

/**
 * GET /api/config - Server configuration
 */
router.get(
  "/config",
  asyncHandler(async (req: Request, res: Response) => {
    const configResponse: ServerConfigResponse = {
      workflowDirectories: ["database"],
      defaultFolders: [],
      serverPort: getWebBackendPort(),
      environment: (getNodeEnv() as "development" | "production") || "development",
      features: {
        caching: false,
        fileWatching: false,
        authentication: true,
      },
    };

    const apiResponse: ApiResponse<ServerConfigResponse> = {
      success: true,
      data: configResponse,
      timestamp: new Date().toISOString(),
    };

    res.json(apiResponse);
  }),
);

/**
 * GET /api/status - Detailed system status
 */
router.get(
  "/status",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const userId = (req as any).userId || "system-admin";
    const validationService = new WorkflowValidationService(webWorkflow().bindings);

    const [workflows, validationStatus] = await Promise.all([
      repository.listWorkflows(userId),
      validationService.getValidationSystemStatus(),
    ]);

    const statusResponse = {
      server: {
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        nodeVersion: process.version,
        platform: process.platform,
      },
      workflows: {
        totalWorkflows: workflows.length,
      },
      validation: validationStatus,
      reconciliation: getWorkflowReconciliationStatusSummary(getSqliteInstance()),
      features: {
        caching: false,
        fileWatching: false,
        authentication: true,
      },
    };

    const apiResponse: ApiResponse = {
      success: true,
      data: statusResponse,
      timestamp: new Date().toISOString(),
    };

    res.json(apiResponse);
  }),
);

/**
 * Health check helper functions
 */

async function checkDatabase(): Promise<boolean> {
  const repository = webWorkflow().repository;
  try {
    await repository.listWorkflows("system-admin");
    return true;
  } catch {
    return false;
  }
}

async function checkValidationSystem(): Promise<boolean> {
  try {
    const validationService = new WorkflowValidationService(webWorkflow().bindings);
    const status = validationService.getValidationSystemStatus();
    return status.available;
  } catch {
    return false;
  }
}

async function checkMcpEngine(): Promise<boolean> {
  try {
    // Check if MCP engine is available
    try {
      const { GraphValidator } = await import("@mcp-moira/workflow-engine");
      const _validator = new GraphValidator();
      return true;
    } catch {
      return false;
    }
  } catch {
    // MCP engine not accessible (might be in different location)
    return false;
  }
}

export { router as healthRoutes };
