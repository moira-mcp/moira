/**
 * Workflow Management Routes
 * REST API endpoints for workflow data and validation
 *
 * Architecture: Backend returns raw workflow data, frontend handles transformation
 * for visualization (WorkflowTransformer, LayoutEngine on client side)
 */

import { webWorkflow } from "../services/web-workflow.js";
import { Router, Request, Response } from "express";
import { z } from "zod";
import {
  ApiResponse,
  WorkflowListResponse,
  WorkflowDetailResponse,
  WorkflowValidationResponse,
  WorkflowListRequest,
  WorkflowDetailRequest,
  WorkflowValidationRequest,
  RawWorkflowResponse,
  AuthenticatedRequest,
} from "../types/index.js";

import {
  asyncHandler,
  createApiError,
  validateParams,
  paramValidators,
} from "../middleware/error-middleware.js";
import { WorkflowValidationService } from "../services/validation-service.js";
import { buildWorkflowProcessResponse } from "../services/workflow-process.js";
import { WorkflowGraph, GraphNode } from "@mcp-moira/workflow-engine";
import {
  ConflictError,
  WorkflowRevisionConflictError,
  queryWorkflowVariables,
  normalizeSlug,
  validateSlug,
} from "@mcp-moira/shared";

const router = Router();

// Explicit identity namespaces keep history operations disjoint from definition readers.
const historyWorkflowId = async (req: Request): Promise<string> => {
  const workflowService = webWorkflow().bindings.services.workflow;
  const userId = (req as AuthenticatedRequest).userId;
  if (req.params.id !== undefined) {
    if (!z.string().uuid().safeParse(req.params.id).success)
      throw createApiError.badRequest("A workflow UUID is required for by-id operations");
    return req.params.id;
  }
  if (req.params.handle !== undefined) {
    const { info } = await workflowService.getByReference(
      `${req.params.handle}/${req.params.slug}`,
      userId,
    );
    return info.id;
  }
  const graph = await workflowService.getBySlug(req.params.slug, userId);
  if (!graph?.id) throw createApiError.notFound("Workflow not found");
  return graph.id;
};

router.get(
  ["/by-id/:id/history", "/by-reference/:handle/:slug/history", "/by-slug/:slug/history"],
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const id = await historyWorkflowId(req);
    const revisions = await workflowService.history(id, (req as AuthenticatedRequest).userId);
    res.json({ success: true, data: { revisions }, timestamp: new Date().toISOString() });
  }),
);

router.get(
  [
    "/by-id/:id/revisions/:revision",
    "/by-reference/:handle/:slug/revisions/:revision",
    "/by-slug/:slug/revisions/:revision",
  ],
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const id = await historyWorkflowId(req);
    const stored = await workflowService.getRevision(
      id,
      (req as AuthenticatedRequest).userId,
      Number(req.params.revision),
    );
    if (!stored) throw createApiError.notFound("Workflow revision not found");
    res.json({ success: true, data: stored, timestamp: new Date().toISOString() });
  }),
);

router.get(
  ["/by-id/:id/compare", "/by-reference/:handle/:slug/compare", "/by-slug/:slug/compare"],
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const id = await historyWorkflowId(req);
    const comparison = await workflowService.compareRevisions(
      id,
      (req as AuthenticatedRequest).userId,
      Number(req.query.from),
      Number(req.query.to),
    );
    if (!comparison) throw createApiError.notFound("Workflow revisions not found");
    res.json({ success: true, data: comparison, timestamp: new Date().toISOString() });
  }),
);

router.post(
  ["/by-id/:id/rollback", "/by-reference/:handle/:slug/rollback", "/by-slug/:slug/rollback"],
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const id = await historyWorkflowId(req);
    const restored = await workflowService.rollback(
      id,
      (req as AuthenticatedRequest).userId,
      req.body?.revision,
      req.body?.expectedRevision,
    );
    res.json({ success: true, data: restored, timestamp: new Date().toISOString() });
  }),
);

/**
 * GET /api/workflows/:id/statistics?version=<semver> — typical block durations over the caller's
 * completed runs that started on that definition version (the current version when none is given).
 */
router.get(
  "/:id/statistics",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).userId;
    const { repository, statistics: service } = webWorkflow();
    const resolved = await repository.resolveWorkflow(req.params.id, userId);
    const info = resolved ? await repository.getWorkflow(resolved.workflowId, userId) : null;
    if (!info) throw createApiError.notFound("Workflow not found");
    const version =
      typeof req.query.version === "string" && req.query.version.trim()
        ? req.query.version.trim()
        : info.workflow.metadata.version;
    const statistics = await service.forVersion(resolved!.workflowId, info.workflow, version, {
      userId,
    });
    res.json({ success: true, data: statistics, timestamp: new Date().toISOString() });
  }),
);

/**
 * GET /api/workflows/:id/process — the derived block view of the saved workflow (blocks,
 * labelled transitions, returns, diagnostics). `process` is null for a workflow without `progress`.
 */
router.get(
  "/:id/process",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).userId;
    const repository = webWorkflow().repository;
    const resolved = await repository.resolveWorkflow(req.params.id, userId);
    const info = resolved ? await repository.getWorkflow(resolved.workflowId, userId) : null;
    if (!info) throw createApiError.notFound("Workflow not found");
    res.json(buildWorkflowProcessResponse(resolved!.workflowId, info.workflow));
  }),
);

router.get(
  "/:id/variables",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).userId;
    const repository = webWorkflow().repository;
    const resolved = await repository.resolveWorkflow(req.params.id, userId);
    const info = resolved ? await repository.getWorkflow(resolved.workflowId, userId) : null;
    if (!info) throw createApiError.notFound("Workflow not found");
    const names = String(req.query.names ?? "")
      .split(",")
      .filter(Boolean);
    const types = String(req.query.types ?? "")
      .split(",")
      .filter(Boolean);
    const search = String(req.query.search ?? "");
    const hasDefault =
      req.query.hasDefault === undefined ? undefined : req.query.hasDefault === "true";
    const externallyWritable =
      req.query.externallyWritable === undefined
        ? undefined
        : req.query.externallyWritable === "true";
    const result = queryWorkflowVariables(info.workflow, {
      names,
      types,
      search,
      hasDefault,
      externallyWritable,
    });
    res.json({
      success: true,
      data: result,
    });
  }),
);

/**
 * Helper to resolve workflow identifier (UUID, slug, or handle/slug) to actual UUID
 * Used for mutation operations that need the real workflow ID
 */
async function resolveWorkflowId(identifier: string, userId: string): Promise<string | null> {
  const workflowService = webWorkflow().bindings.services.workflow;
  // Check if this is a handle/slug reference (contains exactly one slash)
  if (identifier.includes("/") && identifier.split("/").length === 2) {
    // Use getByReference for handle/slug format
    const { workflow } = await workflowService.getByReference(identifier, userId);
    if (workflow) {
      return workflow.id ?? null;
    }
    return null;
  }

  // First try as UUID directly
  const workflow = await workflowService.get(identifier, userId);
  if (workflow) {
    return identifier;
  }

  // Try as slug for current user
  const workflowBySlug = await workflowService.getBySlug(identifier, userId);
  if (workflowBySlug) {
    return workflowBySlug.id ?? null;
  }

  return null;
}

/** Most exact slugs one list request may name. */
const MAX_LIST_SLUGS = 50;

/**
 * GET /api/workflows - List all workflows with filtering, sorting, and pagination
 */
router.get(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    const repository = webWorkflow().repository;
    const query: WorkflowListRequest = req.query as WorkflowListRequest;
    const userId = (req as AuthenticatedRequest).userId; // From requireAuth middleware

    // Parse query parameters
    const search = query.search as string | undefined;
    // Exact slugs, comma-separated, read by the same rule every workflow slug is written under;
    // anything that cannot be a slug is ignored (so a list of nothing but such values matches
    // nothing), and a caller asks for a bounded handful at a time.
    const slugs =
      typeof query.slugs === "string"
        ? query.slugs
            .split(",")
            .map(normalizeSlug)
            .filter((slug) => validateSlug(slug).valid)
            .slice(0, MAX_LIST_SLUGS)
        : undefined;
    const visibility = query.visibility as "public" | "private" | "all" | undefined;
    const access = (["mine", "shared", "catalog"] as const).find((scope) => scope === query.access);
    const validationStatus = (["valid", "invalid", "unknown"] as const).find(
      (status) => status === query.validationStatus,
    );
    const sort = (query.sort as "createdAt" | "name") || "createdAt";
    const sortOrder = (query.sortOrder as "asc" | "desc") || "desc";
    const limit = Math.min(Math.max(1, parseInt(query.limit as string) || 20), 100);
    const offset = Math.max(0, parseInt(query.offset as string) || 0);

    // Get workflows with filters from repository
    const result = await repository.listWorkflowSummaries({
      userId,
      search,
      slugs,
      visibility,
      access,
      validationStatus,
      sort,
      sortOrder,
      limit,
      offset,
    });

    // Use cached validation from repository (no runtime validation for performance)
    const convertedWorkflows = result.workflows.map((w) => ({
      id: w.id,
      slug: w.slug,
      ownerHandle: w.ownerHandle,
      ownerName: w.userId === "system-admin" ? "System" : w.userId.split("-")[0],
      visibility: w.visibility,
      accessType: w.accessType,
      filePath: w.storagePath,
      metadata: w.metadata,
      validation: {
        isValid: w.validation.status === "valid",
        status: w.validation.status,
        errors: w.validation.errors,
      },
      lastModified: w.updatedAt,
      fileSize: w.size,
    }));

    // The status filter is part of the query, so the page and the total already honour it.
    const filteredWorkflows = convertedWorkflows;

    // Calculate totals
    const totalWorkflows = result.total;
    const validWorkflows = filteredWorkflows.filter((w) => w.validation.isValid).length;

    const response: WorkflowListResponse = {
      workflows: filteredWorkflows,
      totalWorkflows,
      validWorkflows,
      invalidWorkflows: filteredWorkflows.length - validWorkflows,
      lastScan: Date.now(),
    };

    const apiResponse: ApiResponse<WorkflowListResponse> = {
      success: true,
      data: response,
      timestamp: new Date().toISOString(),
    };

    // Add custom headers
    res.set("X-Total-Count", totalWorkflows.toString());
    res.set("X-Valid-Count", validWorkflows.toString());
    res.set("X-Limit", limit.toString());
    res.set("X-Offset", offset.toString());

    res.json(apiResponse);
  }),
);

/**
 * GET /api/workflows/by-slug/:slug - Get workflow by slug (current user's workflow)
 * IMPORTANT: This route must be defined BEFORE /:id to avoid being shadowed
 */
router.get(
  "/by-slug/:slug",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { slug } = req.params;
    const userId = (req as AuthenticatedRequest).userId;

    // Get workflow by slug
    const workflow = await workflowService.getBySlug(slug, userId);
    if (!workflow) {
      throw createApiError.notFound(`Workflow not found: ${slug}`);
    }

    // Get full info for response
    const info = await workflowService.getFullInfo(workflow.id, userId);
    if (!info) {
      throw createApiError.notFound(`Workflow not found: ${slug}`);
    }

    const validationService = new WorkflowValidationService(webWorkflow().bindings);
    const validation = await validationService.validateWorkflow(workflow);

    const fileInfo = {
      id: info.id,
      slug: info.slug,
      ownerHandle: info.ownerHandle,
      ownerName: info.userId === "system-admin" ? "System" : info.userId.split("-")[0],
      visibility: info.visibility,
      accessType: info.accessType,
      filePath: info.storagePath,
      metadata: info.metadata,
      validation: validation,
      lastModified: info.updatedAt,
      revision: info.revision,
      fileSize: info.size,
    };

    const response: WorkflowDetailResponse = {
      workflow,
      validation,
      fileInfo,
    };

    res.json({
      success: true,
      data: response,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/workflows/by-reference/:handle/:slug - Get workflow by handle/slug reference
 * Supports public access to another user's public workflow
 * IMPORTANT: This route must be defined BEFORE /:handle/:slug to avoid being shadowed
 */
router.get(
  "/by-reference/:handle/:slug",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { handle, slug } = req.params;
    const userId = (req as AuthenticatedRequest).userId;
    const reference = `${handle}/${slug}`;

    // Get workflow by global reference
    const { workflow, info } = await workflowService.getByReference(reference, userId);

    const validationService = new WorkflowValidationService(webWorkflow().bindings);
    const validation = await validationService.validateWorkflow(workflow);

    const fileInfo = {
      id: info.id,
      slug: info.slug,
      ownerHandle: info.ownerHandle,
      ownerName: info.userId === "system-admin" ? "System" : info.userId.split("-")[0],
      visibility: info.visibility,
      accessType: info.accessType,
      filePath: info.storagePath,
      metadata: info.metadata,
      validation: validation,
      lastModified: info.updatedAt,
      revision: info.revision,
      fileSize: info.size,
    };

    const response: WorkflowDetailResponse = {
      workflow,
      validation,
      fileInfo,
    };

    res.json({
      success: true,
      data: response,
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * GET /api/workflows/:id - Get specific workflow
 *
 * Returns raw workflow data. Frontend handles transformation for visualization.
 * Supports optional pagination for large workflows.
 *
 * Accepts workflow identifier as:
 * - UUID (e.g., "550e8400-e29b-41d4-a716-446655440000")
 * - Slug (e.g., "quick-task") - resolved for current user
 */
router.get(
  "/:id",
  validateParams({
    id: paramValidators.workflowId,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const query: WorkflowDetailRequest = req.query as WorkflowDetailRequest;
    const userId = (req as AuthenticatedRequest).userId;

    // Extract pagination params from query
    const offset = query.offset !== undefined ? parseInt(String(query.offset), 10) : undefined;
    const limit = query.limit !== undefined ? parseInt(String(query.limit), 10) : undefined;

    const validationService = new WorkflowValidationService(webWorkflow().bindings);

    try {
      // Get workflow data - try by ID first, then by slug
      // This allows frontend to use slug-based URLs
      let workflowInfo = await repository.getWorkflow(id, userId);

      // If not found by ID, try resolving as slug for current user
      if (!workflowInfo || !workflowInfo.workflow) {
        const workflowBySlug = await workflowService.getBySlug(id, userId);
        if (workflowBySlug) {
          // Get full info using the resolved workflow ID
          workflowInfo = await workflowService.getFullInfo(workflowBySlug.id, userId);
        }
      }

      if (!workflowInfo || !workflowInfo.workflow) {
        throw createApiError.notFound(`Workflow not found: ${id}`);
      }

      const workflow = workflowInfo.workflow;

      // Apply pagination if requested
      const totalNodes = workflow.nodes.length;
      const hasPagination = offset !== undefined && limit !== undefined;
      const paginatedNodes = hasPagination
        ? workflow.nodes.slice(offset, offset + limit)
        : workflow.nodes;
      const hasMore = hasPagination ? offset + limit < totalNodes : false;

      // Create paginated workflow
      const paginatedWorkflow = hasPagination ? { ...workflow, nodes: paginatedNodes } : workflow;

      // Validate workflow if requested (use full workflow for validation, not paginated)
      let validation;
      if (query.includeValidation !== false) {
        validation = await validationService.validateWorkflow(workflow);
      } else {
        // Create basic validation status without full validation
        validation = {
          isValid: true,
          globalErrors: [],
          globalWarnings: [],
          nodeValidation: {},
          issues: [],
        };
      }

      const fileInfo = {
        id: workflowInfo.id,
        slug: workflowInfo.slug,
        ownerHandle: workflowInfo.ownerHandle,
        ownerName:
          workflowInfo.userId === "system-admin" ? "System" : workflowInfo.userId.split("-")[0],
        visibility: workflowInfo.visibility,
        accessType: workflowInfo.accessType,
        filePath: workflowInfo.storagePath,
        metadata: workflowInfo.metadata,
        validation: validation,
        lastModified: workflowInfo.updatedAt,
        revision: workflowInfo.revision,
        fileSize: workflowInfo.size,
      };

      // Response contains raw workflow - no visualization transformation
      // Frontend handles visualization via WorkflowTransformer + LayoutEngine
      const response: WorkflowDetailResponse & {
        totalNodes: number;
        hasMore?: boolean;
        offset?: number;
        limit?: number;
        returnedNodes?: number;
      } = {
        workflow: paginatedWorkflow,
        validation,
        fileInfo,
        totalNodes,
      };

      // Add pagination metadata
      if (hasPagination) {
        response.hasMore = hasMore;
        response.offset = offset;
        response.limit = limit;
        response.returnedNodes = paginatedNodes.length;
      }

      const apiResponse: ApiResponse<WorkflowDetailResponse> = {
        success: true,
        data: response,
        timestamp: new Date().toISOString(),
      };

      res.set("X-Validation-Status", validation.isValid ? "valid" : "invalid");
      res.set("X-Node-Count", totalNodes.toString());
      res.set("X-Total-Nodes", totalNodes.toString());
      if (hasPagination) {
        res.set("X-Returned-Nodes", paginatedNodes.length.toString());
        res.set("X-Has-More", hasMore.toString());
      }

      res.json(apiResponse);
    } catch (error) {
      if (error instanceof Error && error.message.includes("not found")) {
        throw createApiError.notFound(`Workflow not found: ${id}`);
      }
      throw error;
    }
  }),
);

/**
 * GET /api/workflows/:handle/:slug - Get workflow by handle/slug reference
 *
 * This is the canonical user-facing URL format for workflows.
 * Supports accessing public workflows from any user via their handle.
 *
 * @param handle - User handle (e.g., "admin", "john")
 * @param slug - Workflow slug (e.g., "quick-task")
 */
router.get(
  "/:handle/:slug",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { handle, slug } = req.params;
    const query: WorkflowDetailRequest = req.query as WorkflowDetailRequest;
    const userId = (req as AuthenticatedRequest).userId;

    // Validate handle and slug format
    if (!handle || !slug) {
      throw createApiError.badRequest("Both handle and slug are required");
    }

    // Construct reference in handle/slug format
    const reference = `${handle}/${slug}`;

    const validationService = new WorkflowValidationService(webWorkflow().bindings);

    try {
      // Use getByReference which handles handle resolution and access check
      const { workflow, info: workflowInfo } = await workflowService.getByReference(
        reference,
        userId,
      );

      // Extract pagination params from query
      const offset = query.offset !== undefined ? parseInt(String(query.offset), 10) : undefined;
      const limit = query.limit !== undefined ? parseInt(String(query.limit), 10) : undefined;

      // Apply pagination if requested
      const totalNodes = workflow.nodes.length;
      const hasPagination = offset !== undefined && limit !== undefined;
      const paginatedNodes = hasPagination
        ? workflow.nodes.slice(offset, offset + limit)
        : workflow.nodes;
      const hasMore = hasPagination ? offset + limit < totalNodes : false;

      // Create paginated workflow
      const paginatedWorkflow = hasPagination ? { ...workflow, nodes: paginatedNodes } : workflow;

      // Validate workflow if requested
      let validation;
      if (query.includeValidation !== false) {
        validation = await validationService.validateWorkflow(workflow);
      } else {
        validation = {
          isValid: true,
          globalErrors: [],
          globalWarnings: [],
          nodeValidation: {},
          issues: [],
        };
      }

      const fileInfo = {
        id: workflowInfo.id,
        slug: workflowInfo.slug,
        ownerHandle: workflowInfo.ownerHandle,
        ownerName:
          workflowInfo.userId === "system-admin" ? "System" : workflowInfo.userId.split("-")[0],
        visibility: workflowInfo.visibility,
        accessType: workflowInfo.accessType,
        filePath: workflowInfo.storagePath,
        metadata: workflowInfo.metadata,
        validation: validation,
        lastModified: workflowInfo.updatedAt,
        revision: workflowInfo.revision,
        fileSize: workflowInfo.size,
      };

      const response: WorkflowDetailResponse & {
        totalNodes: number;
        hasMore?: boolean;
        offset?: number;
        limit?: number;
        returnedNodes?: number;
      } = {
        workflow: paginatedWorkflow,
        validation,
        fileInfo,
        totalNodes,
      };

      if (hasPagination) {
        response.hasMore = hasMore;
        response.offset = offset;
        response.limit = limit;
        response.returnedNodes = paginatedNodes.length;
      }

      const apiResponse: ApiResponse<WorkflowDetailResponse> = {
        success: true,
        data: response,
        timestamp: new Date().toISOString(),
      };

      res.set("X-Validation-Status", validation.isValid ? "valid" : "invalid");
      res.set("X-Node-Count", totalNodes.toString());
      res.set("X-Total-Nodes", totalNodes.toString());
      if (hasPagination) {
        res.set("X-Returned-Nodes", paginatedNodes.length.toString());
        res.set("X-Has-More", hasMore.toString());
      }

      res.json(apiResponse);
    } catch (error) {
      // Handle specific error types from WorkflowService
      if (error instanceof Error) {
        if (error.message.includes("not found") || error.message.includes("Invalid")) {
          throw createApiError.notFound(`Workflow not found: ${reference}`);
        }
      }
      throw error;
    }
  }),
);

/**
 * GET /api/workflows/:id/raw - Get raw workflow JSON
 * Accepts UUID or slug as identifier
 */
router.get(
  "/:id/raw",
  validateParams({
    id: paramValidators.workflowId,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const userId = (req as AuthenticatedRequest).userId;

    try {
      // Try by ID first, then by slug
      let workflowInfo = await repository.getWorkflow(id, userId);
      if (!workflowInfo || !workflowInfo.workflow) {
        const workflowBySlug = await workflowService.getBySlug(id, userId);
        if (workflowBySlug) {
          workflowInfo = await workflowService.getFullInfo(workflowBySlug.id, userId);
        }
      }
      if (!workflowInfo || !workflowInfo.workflow) {
        throw createApiError.notFound(`Workflow not found: ${id}`);
      }

      const workflow = workflowInfo.workflow;
      const fileInfo = {
        path: workflowInfo.storagePath,
        size: workflowInfo.size,
        lastModified: workflowInfo.updatedAt,
      };

      const response: RawWorkflowResponse = {
        raw: JSON.stringify(workflow, null, 2),
        parsed: workflow,
        fileInfo,
      };

      const apiResponse: ApiResponse<RawWorkflowResponse> = {
        success: true,
        data: response,
        timestamp: new Date().toISOString(),
      };

      res.json(apiResponse);
    } catch (error) {
      if (error instanceof Error && error.message.includes("not found")) {
        throw createApiError.notFound(`Workflow not found: ${id}`);
      }
      throw error;
    }
  }),
);

/**
 * POST /api/workflows/:id/validate - Validate specific workflow
 * Accepts UUID or slug as identifier
 */
router.post(
  "/:id/validate",
  validateParams({
    id: paramValidators.workflowId,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const validationRequest: WorkflowValidationRequest = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    const validationService = new WorkflowValidationService(webWorkflow().bindings);

    let workflow: WorkflowGraph;

    try {
      if (validationRequest.workflowData) {
        // Validate provided workflow data
        workflow = validationRequest.workflowData;
      } else {
        // Validate workflow from repository - try by ID first, then by slug
        let workflowInfo = await repository.getWorkflow(id, userId);
        if (!workflowInfo || !workflowInfo.workflow) {
          const workflowBySlug = await workflowService.getBySlug(id, userId);
          if (workflowBySlug) {
            workflowInfo = await workflowService.getFullInfo(workflowBySlug.id, userId);
          }
        }
        if (!workflowInfo || !workflowInfo.workflow) {
          throw createApiError.notFound(`Workflow not found: ${id}`);
        }
        workflow = workflowInfo.workflow;
      }

      // Perform validation. An unsaved definition is a dry run of the author's save, so it is
      // judged as the save would judge it, including the caller's playbook references.
      const validation = validationRequest.workflowData
        ? await validationService.validateForAuthor(workflow, userId)
        : await validationService.validateWorkflow(workflow);
      const compatibility = await validationService.checkVisualizationCompatibility(workflow);

      // Create detailed validation response
      const nodeValidations: Record<
        string,
        { isValid: boolean; errors: string[]; warnings: string[]; suggestions: string[] }
      > = {};
      workflow.nodes.forEach((node: GraphNode) => {
        const nodeValidation = validation.nodeValidation[node.id] || {
          isValid: true,
          errors: [],
          warnings: [],
        };

        nodeValidations[node.id] = {
          ...nodeValidation,
          suggestions: compatibility.issues.filter((issue) => issue.includes(node.id)),
        };
      });

      const response: WorkflowValidationResponse = {
        validation,
        details: {
          isValid: validation.isValid && compatibility.isCompatible,
          errors: [...validation.globalErrors, ...compatibility.issues],
          warnings: [...validation.globalWarnings, ...compatibility.warnings],
        },
        nodeValidations,
      };

      const apiResponse: ApiResponse<WorkflowValidationResponse> = {
        success: true,
        data: response,
        timestamp: new Date().toISOString(),
      };

      res.set("X-Validation-Status", validation.isValid ? "valid" : "invalid");
      res.json(apiResponse);
    } catch (error) {
      if (error instanceof Error && error.message.includes("not found")) {
        throw createApiError.notFound(`Workflow not found: ${id}`);
      }

      if (error instanceof SyntaxError) {
        throw createApiError.validationFailed("Invalid JSON format in workflow", {
          parseError: error.message,
        });
      }

      throw error;
    }
  }),
);

// NOTE: Upload/download token endpoints moved to workflow-tokens.ts (public router)
// These endpoints are now at /api/public/workflows/upload/:token and /api/public/workflows/download/:token
// Token-based endpoints should not be behind auth middleware - token itself is the authorization

/**
 * POST /api/workflows - Create new workflow
 * Size validation handled by repository layer (max 5MB)
 * Audit logging handled by WorkflowService
 * Supports optional slug parameter for human-readable URL
 */
router.post(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { id, slug, workflow, overwrite, visibility } = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    if (!workflow) {
      throw createApiError.badRequest("Workflow object required");
    }

    if (!workflow.metadata) {
      throw createApiError.badRequest("Workflow metadata required (name, version, description)");
    }

    // Validate slug format if provided
    if (slug) {
      const slugValidation = validateSlug(slug);
      if (!slugValidation.valid) {
        throw createApiError.badRequest(`Invalid slug: ${slugValidation.error}`);
      }
    }

    const workflowId = id || workflow.id || `workflow-${Date.now()}`;
    const workflowVisibility = visibility || "private";

    // Check if exists
    const existing = await workflowService.get(workflowId, userId, true);
    if (existing && !overwrite) {
      throw createApiError.badRequest(
        `Workflow '${workflowId}' already exists. Use overwrite: true to replace.`,
      );
    }

    // Save workflow via service (handles validation caching automatically)
    // Issue #463: WorkflowService.save delegates to WorkflowMutationService
    // which validates and caches result, allowing invalid workflows to be saved
    const result = await workflowService.save({
      graph: { id: workflowId, ...workflow },
      userId,
      slug,
      visibility: workflowVisibility,
    });

    // Get validation result from mutation service (cached during save)
    const isValid = result.validation?.status === "valid";
    const validationErrors = result.validation?.errors || [];

    res.json({
      success: true,
      data: {
        workflowId: result.id,
        slug: result.slug,
        message: existing ? "Workflow updated" : "Workflow created",
        metadata: workflow.metadata,
        validation: {
          valid: isValid,
          status: result.validation?.status || "unknown",
          errors: validationErrors,
        },
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PUT /api/workflows/:id - Replace the definition of a workflow the caller owns.
 *
 * Body: `{ workflow, expectedRevision }` — the whole definition as the client holds it and the
 * revision it was read at (`fileInfo.revision` of the GET). Order of refusals: not found (404),
 * not the owner (403), invalid graph — including `{{playbook:…}}` references the caller cannot
 * resolve, as `manage edit` refuses them — (400 with the validation status and its `issues`;
 * nothing is saved), stale revision (409 `CONFLICT` with `currentRevision`). The revision is
 * checked by the write itself, so of two saves sent against the same revision exactly one lands.
 * The save advances the revision; the response carries the new revision and the re-derived
 * process view.
 */
router.put(
  "/:id",
  validateParams({
    id: paramValidators.workflowId,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { id } = req.params;
    const userId = (req as AuthenticatedRequest).userId;
    const { workflow: incoming, expectedRevision } = req.body ?? {};

    if (!Number.isInteger(expectedRevision)) {
      throw createApiError.validationFailed("integer expectedRevision is required", {
        field: "expectedRevision",
      });
    }
    if (
      !incoming ||
      typeof incoming !== "object" ||
      !incoming.metadata ||
      !Array.isArray(incoming.nodes)
    ) {
      throw createApiError.validationFailed("workflow object with metadata and nodes is required", {
        field: "workflow",
      });
    }

    // Resolve as UUID first, then as the caller's slug
    let info = await workflowService.getFullInfo(id, userId);
    if (!info) {
      const bySlug = await workflowService.getBySlug(id, userId);
      if (bySlug) info = await workflowService.getFullInfo(bySlug.id, userId);
    }
    if (!info) throw createApiError.notFound(`Workflow not found: ${id}`);
    if (info.accessType !== "owner") {
      throw createApiError.forbidden("Only the owner can edit a workflow");
    }
    const graph: WorkflowGraph = { ...(incoming as WorkflowGraph), id: info.id };
    const validationService = new WorkflowValidationService(webWorkflow().bindings);
    const validation = await validationService.validateForAuthor(graph, userId);
    if (!validation.isValid) {
      throw createApiError.validationFailed("The workflow definition is invalid", {
        validation,
      });
    }

    try {
      await workflowService.save({
        graph,
        userId,
        visibility: info.visibility,
        isUpdate: true,
        expectedRevision,
      });
    } catch (error) {
      if (error instanceof WorkflowRevisionConflictError) {
        throw new ConflictError("The workflow has changed; reload and apply the edits again", {
          workflowId: info.id,
          expectedRevision,
          currentRevision: error.currentRevision,
        });
      }
      throw error;
    }
    const saved = await workflowService.getFullInfo(info.id, userId);
    if (!saved) throw createApiError.notFound(`Workflow not found: ${id}`);

    res.json({
      success: true,
      data: {
        slug: saved.slug,
        revision: saved.revision,
        lastModified: saved.updatedAt,
        validation,
        ...buildWorkflowProcessResponse(saved.id, saved.workflow),
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/workflows/:id - Soft delete workflow
 * Accepts UUID or slug as identifier
 * Audit logging handled by WorkflowService
 */
router.delete(
  "/:id",
  validateParams({ id: paramValidators.workflowId }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { id } = req.params;
    const userId = (req as AuthenticatedRequest).userId;

    // Resolve identifier to actual workflow ID
    const workflowId = await resolveWorkflowId(id, userId);
    if (!workflowId) {
      throw createApiError.notFound(`Workflow not found: ${id}`);
    }

    // Soft delete workflow via service (handles audit automatically)
    const deleted = await workflowService.softDelete(workflowId, userId);

    if (!deleted) {
      throw createApiError.notFound(`Failed to delete workflow: ${id}`);
    }

    res.json({
      success: true,
      data: { workflowId, deleted: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/workflows/:id/copy - Copy workflow as template
 * Creates a private copy owned by current user
 * Accepts UUID or slug as identifier
 * Audit logging handled by WorkflowService
 */
router.post(
  "/:id/copy",
  validateParams({ id: paramValidators.workflowId }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const repository = webWorkflow().repository;
    const { id } = req.params;
    const { newName } = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    // Get source workflow - try by ID first, then by slug
    let workflowInfo = await repository.getWorkflow(id, userId);
    if (!workflowInfo || !workflowInfo.workflow) {
      const workflowBySlug = await workflowService.getBySlug(id, userId);
      if (workflowBySlug) {
        workflowInfo = await workflowService.getFullInfo(workflowBySlug.id, userId);
      }
    }
    if (!workflowInfo || !workflowInfo.workflow) {
      throw createApiError.notFound(`Workflow not found: ${id}`);
    }

    const sourceWorkflow = workflowInfo.workflow;

    // Create deep copy with modified name
    // WorkflowService.save will generate UUID and slug automatically
    const copiedWorkflow: WorkflowGraph = JSON.parse(JSON.stringify(sourceWorkflow));
    copiedWorkflow.id = "temp-for-copy"; // Will be replaced by server-generated UUID
    copiedWorkflow.metadata = {
      ...copiedWorkflow.metadata,
      name: newName || `${sourceWorkflow.metadata.name} (copy)`,
    };

    // Save as private workflow owned by current user
    // Service generates UUID and slug automatically
    // Issue #463: Now includes validation caching
    const saveResult = await workflowService.save({
      graph: copiedWorkflow,
      userId,
      visibility: "private",
      isUpdate: false,
    });

    // Get validation result from mutation service (cached during save)
    const isValid = saveResult.validation?.status === "valid";
    const validationErrors = saveResult.validation?.errors || [];

    res.json({
      success: true,
      data: {
        workflowId: saveResult.id,
        slug: saveResult.slug,
        sourceWorkflowId: workflowInfo.id,
        message: `Workflow copied as '${saveResult.slug}'`,
        metadata: copiedWorkflow.metadata,
        visibility: "private",
        validation: {
          valid: isValid,
          status: saveResult.validation?.status || "unknown",
          errors: validationErrors,
        },
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PATCH /api/workflows/:id/visibility - Update workflow visibility
 * Only owner can change visibility
 * Accepts UUID or slug as identifier
 * Audit logging handled by WorkflowService
 */
router.patch(
  "/:id/visibility",
  validateParams({ id: paramValidators.workflowId }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { id } = req.params;
    const { visibility } = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    // Validate visibility value
    if (!visibility || !["public", "private"].includes(visibility)) {
      throw createApiError.badRequest("Invalid visibility value. Must be 'public' or 'private'");
    }

    // Resolve identifier to actual workflow ID
    const workflowId = await resolveWorkflowId(id, userId);
    if (!workflowId) {
      throw createApiError.notFound(`Workflow not found: ${id}`);
    }

    // Update visibility via service (handles audit automatically)
    const updated = await workflowService.updateVisibility(workflowId, userId, visibility);

    if (!updated) {
      throw createApiError.notFound(`Workflow not found or access denied: ${id}`);
    }

    res.json({
      success: true,
      data: { workflowId, visibility },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PATCH /api/workflows/:handle/:slug/visibility - Update workflow visibility by handle/slug
 * Only owner can change visibility
 * This is the canonical URL format for user-facing operations
 */
router.patch(
  "/:handle/:slug/visibility",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { handle, slug } = req.params;
    const { visibility } = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    // Validate handle and slug
    if (!handle || !slug) {
      throw createApiError.badRequest("Both handle and slug are required");
    }

    // Validate visibility value
    if (!visibility || !["public", "private"].includes(visibility)) {
      throw createApiError.badRequest("Invalid visibility value. Must be 'public' or 'private'");
    }

    // Construct reference and resolve to workflow ID
    const reference = `${handle}/${slug}`;
    const workflowId = await resolveWorkflowId(reference, userId);
    if (!workflowId) {
      throw createApiError.notFound(`Workflow not found: ${reference}`);
    }

    // Update visibility via service (handles audit automatically)
    const updated = await workflowService.updateVisibility(workflowId, userId, visibility);

    if (!updated) {
      throw createApiError.notFound(`Workflow not found or access denied: ${reference}`);
    }

    res.json({
      success: true,
      data: { workflowId, visibility },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * DELETE /api/workflows/:handle/:slug - Delete workflow by handle/slug
 * Only owner can delete
 * This is the canonical URL format for user-facing operations
 */
router.delete(
  "/:handle/:slug",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { handle, slug } = req.params;
    const userId = (req as AuthenticatedRequest).userId;

    // Validate handle and slug
    if (!handle || !slug) {
      throw createApiError.badRequest("Both handle and slug are required");
    }

    // Construct reference and resolve to workflow ID
    const reference = `${handle}/${slug}`;
    const workflowId = await resolveWorkflowId(reference, userId);
    if (!workflowId) {
      throw createApiError.notFound(`Workflow not found: ${reference}`);
    }

    // Soft delete workflow via service (handles audit automatically)
    const deleted = await workflowService.softDelete(workflowId, userId);

    if (!deleted) {
      throw createApiError.notFound(`Failed to delete workflow: ${reference}`);
    }

    res.json({
      success: true,
      data: { workflowId, deleted: true },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * POST /api/workflows/:handle/:slug/copy - Copy workflow by handle/slug
 * Creates a private copy owned by current user
 * This is the canonical URL format for user-facing operations
 */
router.post(
  "/:handle/:slug/copy",
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { handle, slug } = req.params;
    const { newName } = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    // Validate handle and slug
    if (!handle || !slug) {
      throw createApiError.badRequest("Both handle and slug are required");
    }

    // Get source workflow using handle/slug reference
    const reference = `${handle}/${slug}`;
    const { workflow: sourceWorkflow } = await workflowService.getByReference(reference, userId);
    if (!sourceWorkflow) {
      throw createApiError.notFound(`Workflow not found: ${reference}`);
    }

    // Get source workflow info for the response
    const sourceInfo = await workflowService.getBySlug(slug, userId);
    const sourceWorkflowId = sourceInfo?.id || reference;

    // Create deep copy with modified name
    // WorkflowService.save will generate UUID and slug automatically
    const copiedWorkflow: WorkflowGraph = JSON.parse(JSON.stringify(sourceWorkflow));
    copiedWorkflow.id = "temp-for-copy"; // Will be replaced by server-generated UUID
    copiedWorkflow.metadata = {
      ...copiedWorkflow.metadata,
      name: newName || `${sourceWorkflow.metadata.name} (copy)`,
    };

    // Save as private workflow owned by current user
    // Service generates UUID and slug automatically
    const saveResult = await workflowService.save({
      graph: copiedWorkflow,
      userId,
      visibility: "private",
      isUpdate: false,
    });

    res.json({
      success: true,
      data: {
        workflowId: saveResult.id,
        slug: saveResult.slug,
        sourceWorkflowId,
        message: `Workflow copied as '${saveResult.slug}'`,
        metadata: copiedWorkflow.metadata,
        visibility: "private",
      },
      timestamp: new Date().toISOString(),
    });
  }),
);

/**
 * PATCH /api/workflows/:id/slug - Update workflow slug
 * Only owner can change slug
 * Accepts UUID or slug as identifier
 * Audit logging handled by WorkflowService
 */
router.patch(
  "/:id/slug",
  validateParams({ id: paramValidators.workflowId }),
  asyncHandler(async (req: Request, res: Response) => {
    const workflowService = webWorkflow().bindings.services.workflow;
    const { id } = req.params;
    const { slug } = req.body;
    const userId = (req as AuthenticatedRequest).userId;

    // Validate slug value
    if (!slug || typeof slug !== "string") {
      throw createApiError.badRequest("Slug is required and must be a string");
    }

    // Resolve identifier to actual workflow ID
    const workflowId = await resolveWorkflowId(id, userId);
    if (!workflowId) {
      throw createApiError.notFound(`Workflow not found: ${id}`);
    }

    // Update slug via service (handles validation and audit automatically)
    // Service throws InvalidSlugError or SlugConflictError on failure
    const success = await workflowService.updateSlug(workflowId, userId, slug);

    if (!success) {
      throw createApiError.notFound(`Workflow not found or access denied: ${id}`);
    }

    res.json({
      success: true,
      data: { workflowId, slug },
      timestamp: new Date().toISOString(),
    });
  }),
);

export { router as workflowRoutes };
