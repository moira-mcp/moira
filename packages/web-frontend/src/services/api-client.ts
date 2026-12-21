/* eslint-disable no-console */
/**
 * API Client Service
 * Type-safe HTTP client for backend communication
 *
 * Note: console.* used for browser debugging of API requests/responses
 */

import axios, { AxiosInstance, AxiosResponse, AxiosError, AxiosRequestConfig } from "axios";
import { z } from "zod";
import { isValidSemver } from "@mcp-moira/shared/utils/version-utils";
import { ConditionalReadStore, ReadRetiredError } from "./conditional-read-store";
import {
  getReadIdentity,
  getReadOwner,
  getReadCredentialVersion,
  getReadScopeVersion,
  observeReadBackend,
  observeReadCapabilities,
  retireReads,
} from "./read-scope";
import type { WorkflowVersionStatistics } from "@mcp-moira/workflow-engine/progress-visual";
import type { ProcessProjection } from "@mcp-moira/workflow-engine/process";
import type { ExecutionProgressResult } from "@mcp-moira/workflow-engine";
import type { ExecutionTagsMutationResult } from "@mcp-moira/shared/execution-tags";
import type { ExecutionStages } from "@mcp-moira/workflow-engine/progress-visual";
import type {
  OverviewStatus,
  OverviewStatusFilter,
  OverviewSort,
  OverviewIdle,
  OverviewPeriod,
  OverviewTimeFilter,
  ExecutionStopCapability,
  ExecutionManagementFields,
  ExecutionStopRequest,
  ExecutionStopResult,
  OverviewChildCounts,
} from "@mcp-moira/shared/execution-management";
export type {
  OverviewStatus,
  OverviewStatusFilter,
  OverviewSort,
  OverviewIdle,
  OverviewPeriod,
  OverviewTimeFilter,
  ExecutionStopCapability,
  ExecutionManagementFields,
} from "@mcp-moira/shared/execution-management";
import type {
  CodespaceConnectionView,
  CodespaceReadinessView,
  CodespaceProviderBillingView,
  AnalyticsQuery,
  PublicationInput,
  PublicationReport,
  AnalyticsOverview,
  AnalyticsUsers,
  AnalyticsRegistrations,
  AnalyticsAttention,
  AnalyticsTopWorkflows,
  AdminUserActivity,
  AdminUserLookup,
  AdminUserListFilter,
  AnalyticsSeriesWindow,
  ExecutionSummary as SharedExecutionSummary,
  ExecutionTaskIdentity,
  ExecutionTaskTitleMutationResult,
  LocalDeviceView,
  LocalDeviceSettingsValue,
  LocalPairingView,
  ControllerOperation,
} from "@mcp-moira/shared";

const workflowHistoryUuid = z.string().uuid();

const buildVersion = z.string().refine(isValidSemver);
const buildInfoSchema = z
  .object({
    version: buildVersion,
    release: buildVersion.nullable(),
    packageVersion: buildVersion.nullable(),
    commit: z
      .string()
      .regex(/^[a-f0-9]+$/)
      .nullable(),
    buildTime: z.iso.datetime().nullable(),
    dirty: z.boolean().nullable(),
  })
  .refine(({ commit, dirty }) => (commit === null) === (dirty === null))
  .refine(
    ({ release, version, dirty, buildTime }) =>
      release === null || (release === version && dirty === false && buildTime !== null),
  );

export type BuildInfo = Readonly<z.infer<typeof buildInfoSchema>>;

/** The latest notification about the wait a run stands in: what the run page shows under its banner. */
export interface WaitingNotificationMark {
  kind: "first" | "remind";
  state: "pending" | "sent" | "superseded";
  createdAt: number;
  sentAt: number | null;
  deliveryStatus: "delivered" | "partial" | "no_configured_channels" | "all_failed" | null;
  deliveredChannels: string[];
}

/** The latest notification about a run's wait, as the overview carries it. */
export interface OverviewNotificationMark {
  kind: "first" | "remind";
  state: string;
  sentAt: number | null;
  deliveryStatus: string | null;
  deliveredChannels: string[];
}

/** What the person is waited for: a step the flow marks as theirs, or the agent's question. */
export type OverviewWaitingForUser =
  | { source: "gate"; label: string; notification: OverviewNotificationMark | null }
  | {
      source: "agent";
      question: string;
      options: string[];
      since: number;
      notification: OverviewNotificationMark | null;
    };

/** One item of the active block's list, in the window the overview sends around the current one. */
export interface OverviewListItem {
  index: number;
  title: string;
  done: boolean;
  current: boolean;
  durationMs: number | null;
}

/** One run of the overview with its child runs (`GET /api/executions/overview`). */
export interface OverviewRun {
  executionId: string;
  workflowId: string;
  workflowName: string | null;
  workflowVersion: string | null;
  title: string;
  status: OverviewStatus;
  revision: number | null;
  stopCapability: ExecutionStopCapability;
  /** The agent's recorded reason for stopping this run before it reached its end. */
  stopReason: string | null;
  /** False for a run shown only because its tree matches (drawn muted). */
  matches: boolean;
  waitingForUser: OverviewWaitingForUser | null;
  refusalCount: number;
  note: string | null;
  current: { stepName: string | null; directiveShownAt: number | null } | null;
  stages: ExecutionStages | null;
  list: {
    title: string;
    done: number | null;
    total: number | null;
    items: OverviewListItem[];
  } | null;
  lastActivityAt: number | null;
  subtreeActivityAt: number | null;
  idleActivityAt: number | null;
  createdAt: number | null;
  completedAt: number | null;
  parentExecutionId: string | null;
  parent: { executionId: string; title: string } | null;
  children: OverviewChildCounts;
  childrenTotal: OverviewChildCounts;
  childRuns: OverviewRun[];
}

export interface OverviewQuery {
  status?: OverviewStatusFilter;
  refusals?: boolean;
  workflowId?: string;
  search?: string;
  idle?: OverviewIdle;
  period?: OverviewPeriod;
  activeFrom?: number;
  activeTo?: number;
  sort?: OverviewSort;
  limit?: number;
  offset?: number;
}

export interface OverviewPage {
  evaluatedAt: number;
  effectiveTime: OverviewTimeFilter;
  total: number;
  limit: number;
  offset: number;
  runs: OverviewRun[];
}

/** A change of one of the person's runs, as the change feed numbers it. */
export interface OverviewChange {
  seq: number;
  executionId: string;
  kind: "created" | "activity" | "status" | "lock" | "meta" | "deleted";
}

export type OverviewChanges =
  { reset: true; lastSeq: number } | { reset: false; events: OverviewChange[]; lastSeq: number };

export interface WorkflowProcessResponse {
  workflowId: string;
  version: string;
  process: ProcessProjection | null;
}

export interface WorkflowUpdateResponse {
  workflowId: string;
  slug: string;
  revision: number;
  lastModified: number;
  validation: unknown;
  version: string;
  process: ProcessProjection | null;
}
import {
  ApiResponse,
  ApiErrorCode,
  HealthCheckResponse,
  ServerConfigResponse,
  FeaturesResponse,
  WorkflowListResponse,
  WorkflowDetailResponse,
  WorkflowGraph,
  WorkflowValidationResponse,
  RawWorkflowResponse,
  WorkflowListRequest,
  WorkflowDetailRequest,
  WorkflowValidationRequest,
  AdminStatsResponse,
  AdminSystemStatusResponse,
  NodeTypeCatalog,
  CodespaceManagementView,
  CodespaceTargetsView,
  ManagedWorkspaceView,
  WorkspaceOperationView,
  WorkspaceDiscoveryProvider,
  WorkspaceDiscoveryView,
} from "../types";

/**
 * What a bulk settings save did: the values that were stored, and the keys that were not, each with
 * the reason. Both fields are always present, so a caller reads one shape either way.
 */
export interface BulkSettingsUpdateResult {
  saved: Record<string, unknown>;
  refused: Array<{ key: string; reason: string }>;
}

export interface ExecutionVariableAccess {
  variables: Array<{ name: string; editable: boolean }>;
  revision: number;
}

/** Scalar management facts shared by lists, home cards and detail consumers. */
export type ExecutionSummary = SharedExecutionSummary;

interface ExecutionDetailBase extends ExecutionManagementFields {
  executionId: string;
  workflowId: string;
  workflowName?: string | null;
  taskTitle?: string;
  taskIdentity?: ExecutionTaskIdentity | null;
  userId: string;
  status: string;
  currentNodeId: string | null;
  waitingForInputNodeId?: string | null;
  note?: string | null;
  createdAt?: number;
  updatedAt?: number;
  completedAt?: number;
  error?: string;
  errorCount?: number;
  userEmail?: string | null;
  userName?: string | null;
}

export interface ExecutionDetail extends ExecutionDetailBase {
  waitingForInputNodeId: string | null;
  tags?: string[];
  canActOnExecution?: boolean;
  canEditTags?: boolean;
  metadataRevisions?: {
    parent: string;
    context: string;
    reminders: string;
    taskIdentity?: string;
    tags?: string;
  };
  context: { variables: Record<string, unknown>; nodeStates: Record<string, unknown> };
  errors?: Array<{
    timestamp: number;
    nodeId: string;
    errorType: "validation" | "handler" | "system";
    message: string;
    input?: unknown;
  }>;
  waitingNotification?: WaitingNotificationMark | null;
}

// Public auth endpoints that should not trigger 401/403 interceptor redirects
// NOTE: Only auth-related endpoints should be here. Other endpoints (settings, user/me)
// should NOT be excluded - they need to trigger logout for blocked users.
// NOTE: Axios passes relative URL to interceptor (without baseURL prefix),
// so we need both '/api/...' and '/...' variants
const PUBLIC_AUTH_ENDPOINTS = [
  // Full paths (for external checks)
  "/api/auth/sign-in",
  "/api/auth/sign-up",
  "/api/auth/sign-out",
  "/api/auth/request-password-reset",
  "/api/auth/reset-password",
  "/api/auth/verify-email",
  "/api/auth/session",
  "/api/auth/get-session",
  // Relative paths (axios interceptor receives these)
  "/auth/sign-in",
  "/auth/sign-up",
  "/auth/sign-out",
  "/auth/request-password-reset",
  "/auth/reset-password",
  "/auth/verify-email",
  "/auth/session",
  "/auth/get-session",
];

// These account-level refusals come from the shared authentication middleware.
// Other 403 responses deny an operation without invalidating the browser session.
const AUTH_FORBIDDEN_CODES: ReadonlySet<string> = new Set([
  "ACCOUNT_BLOCKED",
  "ACCOUNT_APPROVAL_REQUIRED",
  "EMAIL_NOT_VERIFIED",
]);

// Auth error handler callback type
type AuthErrorHandler = (status: number, message: string) => void;

// Global auth error handler (set by useAuthErrorHandler hook)
let globalAuthErrorHandler: AuthErrorHandler | null = null;

/**
 * Set global auth error handler for 401/403 responses
 * Called by useAuthErrorHandler hook in AuthProvider
 */
export const setAuthErrorHandler = (handler: AuthErrorHandler | null): void => {
  globalAuthErrorHandler = handler;
};

/**
 * Check if request URL is a public auth endpoint
 */
const isPublicAuthEndpoint = (url?: string): boolean => {
  if (!url) return false;
  return PUBLIC_AUTH_ENDPOINTS.some((endpoint) => url.includes(endpoint));
};

/**
 * API Client Error for frontend error handling
 */
/** One revision as a history listing shows it: metadata plus a short preview. */
/** A run of the signed-in user, as the home page's work area lists it. */
export interface WorkRun extends ExecutionManagementFields {
  executionId: string;
  workflowId: string;
  workflowName: string | null;
  taskTitle?: string;
  taskIdentity?: ExecutionTaskIdentity | null;
  note?: string | null;
  status: string;
  hasActiveLock: boolean;
  errorCount: number;
  createdAt: number;
  updatedAt?: number;
  completedAt?: number;
}

/** A run in progress, with the step it is on. */
export interface ActiveWorkRun extends WorkRun {
  stepId: string | null;
  /** The step's authored display name; null when the node has none. */
  stepName: string | null;
  updatedAt: number;
}

/** One of the flows the user runs most. */
export interface TopFlow {
  id: string;
  ownerHandle: string | null;
  slug: string;
  name: string;
  description: string | null;
  runs: number;
  lastRunAt: number;
}

export interface WorkSummary {
  activeRuns: ActiveWorkRun[];
  recentRuns: WorkRun[];
  topFlows: TopFlow[];
}

export interface RevisionSummary {
  revision: number;
  size: number;
  preview: string;
  authorId: string | null;
  createdAt: number;
}

/** A playbook as a listing shows it, without its content. */
export interface PlaybookSummary {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  visibility: "private" | "public";
  ownerId: string;
  revision: number;
  size: number;
  preview: string;
  createdAt: number;
  updatedAt: number;
}

/** A playbook with the content of its current or a past revision. */
export interface Playbook extends PlaybookSummary {
  content: string;
}

/** How many running executions read a playbook, and through which workflows. */
export interface PlaybookUsage {
  name: string;
  executions: number;
  workflows: { workflowId: string; name: string; executions: number }[];
  /** False when more workflows stood on running executions than the walk inspected. */
  complete: boolean;
}

export class ApiClientError extends Error {
  public code: ApiErrorCode;
  public status?: number;
  public details?: Record<string, unknown>;

  constructor(
    message: string,
    code: ApiErrorCode = ApiErrorCode.INTERNAL_ERROR,
    status?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiClientError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * Type-safe API client for MCP Moira backend communication
 */
export class MoiraApiClient {
  private client: AxiosInstance;
  private baseURL: string;
  private reads = new ConditionalReadStore<unknown>();
  private latestUserInfoRequest = 0;
  private requestAuthority = new WeakMap<
    AxiosRequestConfig,
    { owner: string; credential: number; scope: number }
  >();
  constructor(baseURL: string = "") {
    this.baseURL = baseURL;

    this.client = axios.create({
      baseURL: `${baseURL}/api`,
      timeout: 30000,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache", // Ensure fresh data as per requirements
      },
    });

    this.setupInterceptors();
  }

  /**
   * Setup request/response interceptors
   */
  private setupInterceptors(): void {
    // Request interceptor
    this.client.interceptors.request.use(
      (config) => {
        this.requestAuthority.set(config, {
          owner: getReadOwner(),
          credential: getReadCredentialVersion(),
          scope: getReadScopeVersion(),
        });
        if (!["get", "head", "options"].includes(config.method ?? "get")) retireReads();
        if (process.env.NODE_ENV === "development") {
          console.log(`🌐 API Request: ${config.method?.toUpperCase()} ${config.url}`);
        }
        return config;
      },
      (error) => {
        console.error("🔴 API Request Error:", error);
        throw error;
      },
      { synchronous: true },
    );

    // Response interceptor
    this.client.interceptors.response.use(
      (response: AxiosResponse<ApiResponse>) => {
        if (!["get", "head", "options"].includes(response.config.method ?? "get")) retireReads();
        if (process.env.NODE_ENV === "development") {
          console.log(`✅ API Response: ${response.status} ${response.config.url}`);
        }

        // Check if response has API error structure
        if (response.data && !response.data.success && response.data.error) {
          // Handle both error structures: string or object with message
          const errorMessage =
            typeof response.data.error === "string"
              ? response.data.error
              : response.data.error.message;
          const errorCode =
            typeof response.data.error === "string"
              ? ApiErrorCode.INTERNAL_ERROR
              : (response.data.error.code as ApiErrorCode);
          const errorDetails =
            typeof response.data.error === "string" ? undefined : response.data.error.details;

          throw new ApiClientError(errorMessage, errorCode, response.status, errorDetails);
        }

        return response;
      },
      (error: AxiosError<ApiResponse>) => {
        if (!["get", "head", "options"].includes(error.config?.method ?? "get")) retireReads();
        console.error("🔴 API Response Error:", error.response?.status, error.message);

        // Handle network errors
        if (!error.response) {
          throw new ApiClientError(
            "Network error - backend server may be down",
            ApiErrorCode.INTERNAL_ERROR,
            0,
            { originalError: error.message },
          );
        }

        const status = error.response.status;
        const requestUrl = error.config?.url;
        const responseError = error.response.data?.error;
        const authForbidden =
          status === 403 &&
          typeof responseError === "object" &&
          responseError !== null &&
          AUTH_FORBIDDEN_CODES.has(responseError.code);

        // Handle 401/403 for non-public auth endpoints
        if (
          (status === 401 || authForbidden) &&
          !isPublicAuthEndpoint(requestUrl) &&
          this.isCurrentAuthority(error.config, true)
        ) {
          retireReads();
          // Extract error message for blocked users
          let errorMessage =
            status === 401
              ? "Your session has expired. Please log in again."
              : "Access denied. Your account may have been blocked.";

          // Try to get specific message from response
          if (error.response.data?.error) {
            const responseError = error.response.data.error;
            if (typeof responseError === "string") {
              errorMessage = responseError;
            } else if (responseError.message) {
              errorMessage = responseError.message;
            }
          }

          // Trigger global auth error handler (navigation + toast)
          if (globalAuthErrorHandler) {
            globalAuthErrorHandler(status, errorMessage);
          }
        }

        // Handle API error responses
        if (error.response.data?.error) {
          // Handle both error structures: string or object with message
          const errorMessage =
            typeof error.response.data.error === "string"
              ? error.response.data.error
              : error.response.data.error.message;
          const errorCode =
            typeof error.response.data.error === "string"
              ? ApiErrorCode.INTERNAL_ERROR
              : (error.response.data.error.code as ApiErrorCode);
          const errorDetails =
            typeof error.response.data.error === "string"
              ? undefined
              : error.response.data.error.details;

          throw new ApiClientError(errorMessage, errorCode, error.response.status, errorDetails);
        }

        // Handle HTTP errors without API error structure
        throw new ApiClientError(
          error.message || "API request failed",
          ApiErrorCode.INTERNAL_ERROR,
          error.response.status,
          { httpError: error.response.statusText },
        );
      },
    );
  }

  /** A late response may settle for its caller without affecting a newer signed-in owner. */
  private isCurrentAuthority(config?: AxiosRequestConfig, includeCapabilities = false): boolean {
    const captured = config && this.requestAuthority.get(config);
    return (
      !!captured &&
      captured.owner === getReadOwner() &&
      captured.credential === getReadCredentialVersion() &&
      (!includeCapabilities || captured.scope === getReadScopeVersion()) &&
      getReadIdentity() !== null
    );
  }

  /** Opt-in only: lists with stable projections validate every warm read; workflow scan stays 200. */
  private read<T>(url: string, config?: AxiosRequestConfig): Promise<{ data: T }> {
    const identity = getReadIdentity();
    if (!identity) return this.client.get<T>(url, config);
    const uri = new URL(this.client.getUri({ ...config, url }), "http://same-origin");
    uri.searchParams.sort();
    const key = JSON.stringify([identity, uri.toString()]);
    const path = url.split("?")[0];
    const conditional =
      ["/notes", "/node-types", "/playbooks"].includes(path) ||
      (path === "/admin/users" && uri.searchParams.get("projection") === "lookup");
    return this.reads
      .read(
        key,
        async (etag) => {
          const response = await this.client.get<T>(url, {
            ...config,
            headers: {
              ...config?.headers,
              "Cache-Control": etag ? undefined : "no-cache",
              ...(etag ? { "If-None-Match": etag } : {}),
            },
            validateStatus: (status) =>
              (status >= 200 && status < 300) || (conditional && status === 304),
          });
          if (response.status !== 304 && !(response.data as ApiResponse)?.success) {
            throw new ApiClientError(
              "Read did not return a successful representation",
              ApiErrorCode.INTERNAL_ERROR,
            );
          }
          return {
            value: response.data,
            etag: response.headers.etag,
            unchanged: response.status === 304,
          };
        },
        conditional,
      )
      .then((data) => ({ data: data as T }))
      .catch((error: unknown) => {
        // A local write retires the flight, not the requesting owner's operation. Re-enter
        // the shared boundary for a fresh source check; never borrow another authority.
        if (error instanceof ReadRetiredError && identity === getReadIdentity()) {
          return this.read<T>(url, config);
        }
        throw error;
      });
  }

  /**
   * Health check - verify backend connectivity
   */
  async healthCheck(): Promise<HealthCheckResponse> {
    try {
      const response = await this.client.get<ApiResponse<HealthCheckResponse>>("/health");
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Health check failed", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /** Check the running server on each visit, even if a previous request is still in flight. */
  getBuildInfo(): Promise<BuildInfo> {
    return this.wrapFailure("get build information", async () => {
      const response = await this.client.get<ApiResponse>("/version");
      const result = buildInfoSchema.safeParse(response.data?.data);
      if (response.data?.success !== true || !result.success) {
        throw new ApiClientError(
          "Invalid build information",
          ApiErrorCode.INVALID_FORMAT,
          response.status,
        );
      }
      return result.data;
    });
  }

  /**
   * Get server configuration
   */
  async getServerConfig(): Promise<ServerConfigResponse> {
    try {
      const response = await this.client.get<ApiResponse<ServerConfigResponse>>("/config");
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to get server configuration", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get deployment mode + feature flags. Public endpoint (no auth) consumed
   * pre-auth by the login/register UI.
   */
  async getFeatures(): Promise<FeaturesResponse> {
    try {
      const response = await this.client.get<ApiResponse<FeaturesResponse>>("/features");
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to get feature flags", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get list of all workflows with filtering, sorting, and pagination
   */
  async getWorkflows(request?: WorkflowListRequest): Promise<WorkflowListResponse> {
    try {
      const params = new URLSearchParams();

      if (request?.validationStatus) {
        params.append("validationStatus", request.validationStatus);
      }
      if (request?.search) {
        params.append("search", request.search);
      }
      if (request?.slugs && request.slugs.length > 0) {
        params.append("slugs", [...new Set(request.slugs)].sort().join(","));
      }
      if (request?.visibility) {
        params.append("visibility", request.visibility);
      }
      if (request?.access && request.access !== "all") {
        params.append("access", request.access);
      }
      if (request?.sort) {
        params.append("sort", request.sort);
      }
      if (request?.sortOrder) {
        params.append("sortOrder", request.sortOrder);
      }
      if (request?.limit !== undefined) {
        params.append("limit", request.limit.toString());
      }
      if (request?.offset !== undefined) {
        params.append("offset", request.offset.toString());
      }

      const queryString = params.toString();
      const url = queryString ? `/workflows?${queryString}` : "/workflows";

      const response = await this.read<ApiResponse<WorkflowListResponse>>(url);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to get workflow list", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get specific workflow for visualization
   *
   * Supports both:
   * - UUID identifiers (e.g., "550e8400-e29b-41d4-a716-446655440000")
   * - Handle/slug references (e.g., "admin/quick-task")
   */
  async getWorkflow(id: string, request?: WorkflowDetailRequest): Promise<WorkflowDetailResponse> {
    try {
      const params = new URLSearchParams();

      if (request?.includeValidation !== undefined) {
        params.append("includeValidation", request.includeValidation.toString());
      }

      if (request?.layoutOptions?.algorithm) {
        params.append("layoutOptions.algorithm", request.layoutOptions.algorithm);
      }

      if (request?.layoutOptions?.direction) {
        params.append("layoutOptions.direction", request.layoutOptions.direction);
      }

      const queryString = params.toString();

      // Check if this is a handle/slug reference (contains exactly one slash)
      // Handle/slug format: "admin/my-workflow-slug"
      const isHandleSlugRef = id.includes("/") && id.split("/").length === 2;

      let url: string;
      if (isHandleSlugRef) {
        // For handle/slug, construct path with both parts encoded separately
        const [handle, slug] = id.split("/");
        url = `/workflows/${encodeURIComponent(handle)}/${encodeURIComponent(slug)}`;
      } else {
        // For UUID or other identifiers, encode as single path segment
        url = `/workflows/${encodeURIComponent(id)}`;
      }

      if (queryString) {
        url += `?${queryString}`;
      }

      const response = await this.client.get<ApiResponse<WorkflowDetailResponse>>(url);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError(`Failed to get workflow: ${id}`, ApiErrorCode.WORKFLOW_NOT_FOUND);
    }
  }

  /**
   * Typical block durations over the caller's completed runs of one definition version (the
   * workflow's current version when none is given): what a pass and a whole run through each block
   * usually take, and how many passes a run usually makes.
   */
  async getWorkflowStatistics(
    id: string,
    version?: string,
  ): Promise<WorkflowVersionStatistics | null> {
    const response = await this.client.get<ApiResponse<WorkflowVersionStatistics>>(
      `/workflows/${encodeURIComponent(id)}/statistics`,
      { params: version ? { version } : undefined },
    );
    return response.data.data ?? null;
  }

  /** The derived process view of the saved workflow; `process` is null without `progress`. */
  async getWorkflowProcess(id: string): Promise<WorkflowProcessResponse> {
    const response = await this.client.get<WorkflowProcessResponse>(
      `/workflows/${encodeURIComponent(id)}/process`,
    );
    return response.data;
  }

  /**
   * Replace the definition of an owned workflow against the revision it was read at. A stale
   * revision (409), an invalid graph (400) and a refused authority (403) surface as an
   * ApiClientError carrying the server's message, status and details.
   */
  async updateWorkflow(
    id: string,
    workflow: WorkflowGraph,
    expectedRevision: number,
  ): Promise<WorkflowUpdateResponse> {
    try {
      const response = await this.client.put<ApiResponse<WorkflowUpdateResponse>>(
        `/workflows/${encodeURIComponent(id)}`,
        { workflow, expectedRevision },
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      if (axios.isAxiosError(error) && error.response) {
        const body = error.response.data as {
          error?: { code?: string; message?: string; details?: Record<string, unknown> };
        };
        throw new ApiClientError(
          body?.error?.message ?? error.message,
          (body?.error?.code as ApiErrorCode) ?? ApiErrorCode.INTERNAL_ERROR,
          error.response.status,
          body?.error?.details,
        );
      }
      throw new ApiClientError("Failed to save workflow", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get raw workflow JSON content
   */
  async getRawWorkflow(id: string): Promise<RawWorkflowResponse> {
    try {
      const response = await this.client.get<ApiResponse<RawWorkflowResponse>>(
        `/workflows/${encodeURIComponent(id)}/raw`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError(
        `Failed to get raw workflow: ${id}`,
        ApiErrorCode.WORKFLOW_NOT_FOUND,
      );
    }
  }

  /**
   * Which node types this installation knows, with their titles, origin and schemas.
   *
   * The visualization asks Moira instead of consulting a list compiled into this bundle: a type
   * contributed by an extension exists only in the installation's registry, and a built-in type
   * added after this bundle was built would otherwise be drawn as unknown.
   */
  async getNodeTypes(): Promise<NodeTypeCatalog> {
    const response = await this.read<ApiResponse<NodeTypeCatalog>>("/node-types");
    return response.data.data!;
  }

  /**
   * Validate specific workflow
   */
  async validateWorkflow(
    id: string,
    request?: WorkflowValidationRequest,
  ): Promise<WorkflowValidationResponse> {
    try {
      const response = await this.client.post<ApiResponse<WorkflowValidationResponse>>(
        `/workflows/${encodeURIComponent(id)}/validate`,
        request || {},
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError(
        `Failed to validate workflow: ${id}`,
        ApiErrorCode.VALIDATION_FAILED,
      );
    }
  }

  /**
   * Get user settings
   */
  async getUserSettings(): Promise<Record<string, unknown>> {
    try {
      const response = await this.client.get<ApiResponse<Record<string, unknown>>>("/settings");
      return response.data.data || {};
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to get user settings", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update user settings.
   *
   * The endpoint applies what the user may write and reports the rest: a key requiring the
   * administrator role is refused by name instead of cancelling the whole request, so the caller
   * must look at `refused` rather than assume everything landed.
   */
  async updateUserSettings(settings: Record<string, unknown>): Promise<BulkSettingsUpdateResult> {
    try {
      const response = await this.client.put<ApiResponse<BulkSettingsUpdateResult>>(
        "/settings",
        settings,
      );
      return response.data.data ?? { saved: {}, refused: [] };
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to update user settings", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  async getGitHubCodespaceConnection(): Promise<CodespaceConnectionView> {
    const response =
      await this.client.get<ApiResponse<CodespaceConnectionView>>("/integrations/github");
    return response.data.data!;
  }

  /** Device authority is volatile and never enters the conditional read store. */
  async getLocalDevices(): Promise<{ devices: LocalDeviceView[]; pairings: LocalPairingView[] }> {
    const response = await this.client.get<
      ApiResponse<{ devices: LocalDeviceView[]; pairings: LocalPairingView[] }>
    >("/integrations/local/devices");
    return response.data.data!;
  }

  async beginLocalEnrollment(): Promise<{
    pairingId: string;
    pairingToken: string;
    revision: number;
    expiresAt: number;
  }> {
    const response = await this.client.post<
      ApiResponse<{ pairingId: string; pairingToken: string; revision: number; expiresAt: number }>
    >("/integrations/local/pairings", {});
    return response.data.data!;
  }

  async confirmLocalEnrollment(
    pairingId: string,
    expectedRevision: number,
  ): Promise<LocalDeviceView> {
    const response = await this.client.post<ApiResponse<LocalDeviceView>>(
      `/integrations/local/pairings/${encodeURIComponent(pairingId)}/confirm`,
      { expectedRevision },
    );
    return response.data.data!;
  }

  async revokeLocalDevice(deviceId: string, expectedGeneration: number): Promise<LocalDeviceView> {
    const response = await this.client.delete<ApiResponse<LocalDeviceView>>(
      `/integrations/local/devices/${encodeURIComponent(deviceId)}`,
      { data: { expectedGeneration } },
    );
    return response.data.data!;
  }

  async updateLocalDeviceSettings(
    deviceId: string,
    expectedGeneration: number,
    expectedRevision: number,
    settings: LocalDeviceSettingsValue,
    requestId: string,
  ): Promise<LocalDeviceView> {
    const response = await this.client.put<ApiResponse<LocalDeviceView>>(
      `/integrations/local/devices/${encodeURIComponent(deviceId)}/settings`,
      { expectedGeneration, expectedRevision, settings, requestId },
    );
    return response.data.data!;
  }

  async getLocalDeviceSettingsOperation(
    deviceId: string,
    requestId: string,
  ): Promise<{
    state: "absent" | "accepted" | "completed" | "unconfirmed";
    requestId: string;
    result?: LocalDeviceView;
    outcome?: { ok: boolean };
  }> {
    const response = await this.client.get<
      ApiResponse<{
        state: "absent" | "accepted" | "completed" | "unconfirmed";
        requestId: string;
        result?: LocalDeviceView;
        outcome?: { ok: boolean };
      }>
    >(
      `/integrations/local/devices/${encodeURIComponent(deviceId)}/settings/operations/${encodeURIComponent(requestId)}`,
    );
    return response.data.data!;
  }

  async refreshGitHubCodespaceRepositories(): Promise<CodespaceConnectionView> {
    const response = await this.client.post<ApiResponse<CodespaceConnectionView>>(
      "/integrations/github/refresh",
    );
    return response.data.data!;
  }

  async getLocalControllerOperation(
    deviceId: string,
    requestId: string,
  ): Promise<ControllerOperation> {
    const response = await this.client.get<ApiResponse<ControllerOperation>>(
      `/integrations/local/devices/${encodeURIComponent(deviceId)}/operations/${encodeURIComponent(requestId)}`,
    );
    return response.data.data!;
  }

  async disconnectGitHubCodespace(): Promise<CodespaceConnectionView> {
    const response =
      await this.client.delete<ApiResponse<CodespaceConnectionView>>("/integrations/github");
    return response.data.data!;
  }

  async confirmGitHubExternalRevocation(): Promise<CodespaceConnectionView> {
    const response = await this.client.delete<ApiResponse<CodespaceConnectionView>>(
      "/integrations/github/external-revocation",
      { data: { confirmed: true } },
    );
    return response.data.data!;
  }

  async getCodespaceTargets(provider: WorkspaceDiscoveryProvider): Promise<CodespaceTargetsView> {
    const response = await this.client.get<ApiResponse<CodespaceTargetsView>>(
      "/integrations/github/codespaces/targets",
      { params: { provider } },
    );
    return response.data.data!;
  }

  async refreshCodespaceTargets(
    provider: WorkspaceDiscoveryProvider,
  ): Promise<CodespaceTargetsView> {
    const response = await this.client.post<ApiResponse<CodespaceTargetsView>>(
      "/integrations/github/codespaces/targets/refresh",
      { provider },
    );
    return response.data.data!;
  }

  async getCodespaces(
    provider: WorkspaceDiscoveryProvider,
    view: WorkspaceDiscoveryView = "actionable",
  ): Promise<CodespaceManagementView> {
    const response = await this.client.get<ApiResponse<CodespaceManagementView>>(
      "/integrations/github/codespaces",
      { params: { provider, view } },
    );
    return response.data.data!;
  }

  async refreshCodespaces(
    provider: WorkspaceDiscoveryProvider,
    view: WorkspaceDiscoveryView = "actionable",
  ): Promise<CodespaceManagementView> {
    const response = await this.client.post<ApiResponse<CodespaceManagementView>>(
      "/integrations/github/codespaces/refresh",
      { provider, view },
    );
    return response.data.data!;
  }

  async getCodespaceBilling(): Promise<CodespaceProviderBillingView> {
    const response = await this.client.get<ApiResponse<CodespaceProviderBillingView>>(
      "/integrations/github/codespaces/billing",
    );
    return response.data.data!;
  }

  private async workspacePurpose<T>(purpose: string, input: Record<string, unknown>): Promise<T> {
    const response = await this.client.post<ApiResponse<T>>(
      `/integrations/github/codespaces/operations/${purpose}`,
      input,
    );
    return response.data.data!;
  }

  createWorkspace(input: {
    target: string;
    branch: string;
    devcontainer_path?: string;
  }): Promise<WorkspaceOperationView> {
    return this.workspacePurpose("workspace_create", input);
  }

  observeWorkspace(workspace: string): Promise<ManagedWorkspaceView> {
    return this.workspacePurpose("workspace_observe", { workspace });
  }

  changeWorkspace(
    workspace: string,
    action: "start" | "stop" | "resume_setup",
  ): Promise<WorkspaceOperationView> {
    return this.workspacePurpose("workspace_lifecycle", { workspace, action });
  }

  deleteWorkspace(workspace: string): Promise<WorkspaceOperationView> {
    return this.workspacePurpose("workspace_delete", { workspace, confirm_delete: true });
  }

  getWorkspaceOperation(reference: string): Promise<WorkspaceOperationView> {
    return this.workspacePurpose("operation_get", { reference });
  }

  findWorkspaceOperations(
    owner: string,
    query?: string,
    cursor?: string,
  ): Promise<{ operations: WorkspaceOperationView[]; nextCursor?: string }> {
    return this.workspacePurpose("operation_find", {
      owner,
      ...(query ? { query } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  async getAdminCodespaces(): Promise<{
    readiness: CodespaceReadinessView;
  }> {
    const response =
      await this.client.get<ApiResponse<{ readiness: CodespaceReadinessView }>>(
        "/admin/codespaces",
      );
    return response.data.data!;
  }

  adoptWorkspace(workspace: string, controller: string): Promise<WorkspaceOperationView> {
    return this.workspacePurpose("workspace_adopt", { workspace, controller });
  }

  adoptExternalWorkspace(controller: string, name: string): Promise<WorkspaceOperationView> {
    return this.workspacePurpose("workspace_adopt_external", { controller, name });
  }

  /**
   * Get paginated user sessions
   */
  async getSessions(params?: {
    search?: string;
    sort?: "createdAt" | "expiresAt";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
  }): Promise<{
    sessions: Array<{
      id: string;
      ipAddress: string | null;
      userAgent: string | null;
      country: string | null;
      createdAt: string;
      expiresAt: string;
      isCurrent: boolean;
    }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    const searchParams = new URLSearchParams();
    if (params?.search) searchParams.set("search", params.search);
    if (params?.sort) searchParams.set("sort", params.sort);
    if (params?.sortOrder) searchParams.set("sortOrder", params.sortOrder);
    if (params?.limit !== undefined) searchParams.set("limit", params.limit.toString());
    if (params?.offset !== undefined) searchParams.set("offset", params.offset.toString());

    const query = searchParams.toString();
    const url = `/user/sessions${query ? `?${query}` : ""}`;
    const response = await this.client.get<
      ApiResponse<
        Array<{
          id: string;
          ipAddress: string | null;
          userAgent: string | null;
          country: string | null;
          createdAt: string;
          expiresAt: string;
          isCurrent: boolean;
        }>
      > & { total: number; limit: number; offset: number }
    >(url);

    return {
      sessions: response.data.data || [],
      total: response.data.total ?? 0,
      limit: response.data.limit ?? 20,
      offset: response.data.offset ?? 0,
    };
  }

  /**
   * Get paginated OAuth consents
   */
  async getOAuthConsents(params?: {
    search?: string;
    sort?: "createdAt";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
  }): Promise<{
    consents: Array<{
      id: string;
      clientId: string;
      clientName: string;
      clientIcon: string | null;
      scopes: string[];
      createdAt: string;
    }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    const searchParams = new URLSearchParams();
    if (params?.search) searchParams.set("search", params.search);
    if (params?.sort) searchParams.set("sort", params.sort);
    if (params?.sortOrder) searchParams.set("sortOrder", params.sortOrder);
    if (params?.limit !== undefined) searchParams.set("limit", params.limit.toString());
    if (params?.offset !== undefined) searchParams.set("offset", params.offset.toString());

    const query = searchParams.toString();
    const url = `/user/oauth-consents${query ? `?${query}` : ""}`;
    const response = await this.client.get<
      ApiResponse<
        Array<{
          id: string;
          clientId: string;
          clientName: string;
          clientIcon: string | null;
          scopes: string[];
          createdAt: string;
        }>
      > & { total: number; limit: number; offset: number }
    >(url);

    return {
      consents: response.data.data || [],
      total: response.data.total ?? 0,
      limit: response.data.limit ?? 20,
      offset: response.data.offset ?? 0,
    };
  }

  /**
   * Revoke a user session
   */
  async revokeSession(sessionId: string): Promise<void> {
    await this.client.delete(`/user/sessions/${sessionId}`);
  }

  /**
   * Revoke an OAuth consent
   */
  async revokeOAuthConsent(consentId: string): Promise<void> {
    await this.client.delete(`/user/oauth-consents/${consentId}`);
  }

  /**
   * Get user's API tokens
   */
  async getApiTokens(): Promise<{
    tokens: Array<{
      id: string;
      name: string;
      tokenPrefix: string;
      scopes: string[] | null;
      expiresAt: string | null;
      lastUsedAt: string | null;
      createdAt: string;
      revokedAt: string | null;
      isExpired: boolean;
      isRevoked: boolean;
    }>;
    total: number;
  }> {
    const response = await this.client.get<
      ApiResponse<{
        tokens: Array<{
          id: string;
          name: string;
          tokenPrefix: string;
          scopes: string[] | null;
          expiresAt: string | null;
          lastUsedAt: string | null;
          createdAt: string;
          revokedAt: string | null;
          isExpired: boolean;
          isRevoked: boolean;
        }>;
        total: number;
      }>
    >("/tokens");

    return {
      tokens: response.data.data?.tokens || [],
      total: response.data.data?.total ?? 0,
    };
  }

  /**
   * Create a new API token
   */
  async createApiToken(
    name: string,
    expiresIn: "30d" | "90d" | "365d" | "never" = "90d",
  ): Promise<{
    id: string;
    name: string;
    token: string;
    tokenPrefix: string;
    expiresAt: string | null;
    createdAt: string;
  }> {
    const response = await this.client.post<
      ApiResponse<{
        id: string;
        name: string;
        token: string;
        tokenPrefix: string;
        scopes: null;
        expiresAt: string | null;
        createdAt: string;
      }>
    >("/tokens", { name, expiresIn });

    return response.data.data!;
  }

  /**
   * Revoke an API token
   */
  async revokeApiToken(tokenId: string): Promise<void> {
    await this.client.delete(`/tokens/${tokenId}`);
  }

  /**
   * The home page's work area: runs in progress with their step, the latest runs, and the flows
   * the user runs most
   */
  async getStatsSummary(): Promise<WorkSummary> {
    try {
      const response = await this.client.get<ApiResponse<WorkSummary>>("/stats/summary");
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to get stats summary", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Check backend connectivity
   */
  async checkConnectivity(): Promise<boolean> {
    try {
      await this.healthCheck();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get client configuration
   */
  getConfig() {
    return {
      baseURL: this.baseURL,
      timeout: this.client.defaults.timeout,
      headers: this.client.defaults.headers,
    };
  }

  /**
   * Update base URL (for dynamic backend discovery)
   */
  updateBaseURL(newBaseURL: string): void {
    observeReadBackend(newBaseURL);
    this.baseURL = newBaseURL;
    this.client.defaults.baseURL = `${newBaseURL}/api`;
  }

  /**
   * Get current user info, including independent account-approval status.
   */
  async getUserInfo(): Promise<{
    id: string;
    email: string;
    handle: string | null;
    isAdmin: boolean;
    passwordResetRequired: boolean;
    blocked: boolean;
    emailVerified: boolean;
    approvedAt: string | null;
    accountApproved: boolean;
    accountApprovalRequired: boolean;
  }> {
    const request = ++this.latestUserInfoRequest;
    try {
      const response = await this.client.get<
        ApiResponse<{
          id: string;
          email: string;
          handle: string | null;
          isAdmin: boolean;
          passwordResetRequired: boolean;
          blocked: boolean;
          emailVerified: boolean;
          approvedAt: string | null;
          accountApproved: boolean;
          accountApprovalRequired: boolean;
        }>
      >("/user/me");
      if (
        response.data.data &&
        request === this.latestUserInfoRequest &&
        this.isCurrentAuthority(response.config)
      ) {
        const user = response.data.data;
        observeReadCapabilities(
          JSON.stringify([
            user.id,
            user.isAdmin,
            user.blocked,
            user.passwordResetRequired,
            user.emailVerified,
            user.accountApproved,
            user.accountApprovalRequired,
          ]),
          "user",
        );
      }
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get user info", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Change password when forced reset is required
   */
  async changeForcedPassword(currentPassword: string, newPassword: string): Promise<void> {
    try {
      await this.client.post("/user/change-password-forced", {
        currentPassword,
        newPassword,
      });
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }
      throw new ApiClientError("Failed to change password", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get all setting definitions (admin only)
   */
  async getSettingDefinitions(): Promise<
    Array<{
      key: string;
      type: string;
      category: string;
      label: string;
      description: string | null;
      defaultValue: string | null;
      required: boolean;
      validation: string | null;
      adminOnly: boolean;
    }>
  > {
    try {
      type SettingDefinitionsResponse = Array<{
        key: string;
        type: string;
        category: string;
        label: string;
        description: string | null;
        defaultValue: string | null;
        required: boolean;
        validation: string | null;
        adminOnly: boolean;
      }>;
      const response = await this.client.get<ApiResponse<SettingDefinitionsResponse>>(
        "/admin/settings/definitions",
      );
      return response.data.data || [];
    } catch (error) {
      throw new ApiClientError("Failed to get setting definitions", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Export setting definitions (schema) - admin only
   */
  async exportSettingDefinitions(): Promise<{
    version: string;
    exportedAt: string;
    definitions: Array<{
      key: string;
      type: string;
      category: string;
      label: string;
      description: string | null;
      defaultValue: string | null;
      required: boolean;
      validation: string | null;
      adminOnly: boolean;
      protected: boolean;
    }>;
  }> {
    try {
      const response = await this.client.get<
        ApiResponse<{
          version: string;
          exportedAt: string;
          definitions: Array<{
            key: string;
            type: string;
            category: string;
            label: string;
            description: string | null;
            defaultValue: string | null;
            required: boolean;
            validation: string | null;
            adminOnly: boolean;
            protected: boolean;
          }>;
        }>
      >("/admin/settings/definitions/export");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to export schema", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Export global settings values - admin only
   */
  async exportGlobalSettings(): Promise<{
    version: string;
    exportedAt: string;
    settings: Array<{
      key: string;
      value: string | null;
      type: string;
      label: string;
      description: string | null;
      category: string;
    }>;
  }> {
    try {
      const response = await this.client.get<
        ApiResponse<{
          version: string;
          exportedAt: string;
          settings: Array<{
            key: string;
            value: string | null;
            type: string;
            label: string;
            description: string | null;
            category: string;
          }>;
        }>
      >("/admin/global-settings/export");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to export global settings", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get admin system stats
   */
  async getAdminStats(): Promise<AdminStatsResponse> {
    try {
      const response = await this.client.get<ApiResponse<AdminStatsResponse>>("/admin/stats");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin stats", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get deployment-neutral admin health and configuration status
   */
  async getAdminSystemStatus(): Promise<AdminSystemStatusResponse> {
    try {
      const response =
        await this.client.get<ApiResponse<AdminSystemStatusResponse>>("/admin/system-status");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin system status", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  private adminUserParams(filters?: AdminUserListFilter): URLSearchParams {
    const params = new URLSearchParams();
    if (filters?.search) params.set("search", filters.search);
    if (filters?.ids !== undefined) params.set("ids", [...new Set(filters.ids)].sort().join(","));
    if (filters?.sort) params.set("sort", filters.sort);
    if (filters?.sortOrder) params.set("sortOrder", filters.sortOrder);
    if (filters?.limit) params.set("limit", String(filters.limit));
    if (filters?.offset) params.set("offset", String(filters.offset));
    return params;
  }

  /** Bounded identity/role choices; the management response remains a separate rich read. */
  async getAdminUserChoices(filters?: AdminUserListFilter): Promise<{
    users: AdminUserLookup[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const params = this.adminUserParams(filters);
    params.set("projection", "lookup");
    return this.wrapFailure("get admin user choices", async () => {
      const response = await this.read<
        ApiResponse<{
          users: AdminUserLookup[];
          total: number;
          limit: number;
          offset: number;
        }>
      >(`/admin/users?${params}`);
      return response.data.data!;
    });
  }

  async getAdminUsers(filters?: AdminUserListFilter): Promise<{
    users: Array<
      AdminUserActivity & {
        id: string;
        email: string;
        name: string | null;
        isAdmin: boolean;
        emailVerified: boolean;
        approvedAt: string | null;
        blocked: boolean;
        createdAt: string;
        workflowsCount: number;
      }
    >;
    total: number;
    limit: number;
    offset: number;
  }> {
    try {
      type AdminUsersResponse = {
        users: Array<
          AdminUserActivity & {
            id: string;
            email: string;
            name: string | null;
            isAdmin: boolean;
            emailVerified: boolean;
            approvedAt: string | null;
            blocked: boolean;
            createdAt: string;
            workflowsCount: number;
          }
        >;
        total: number;
        limit: number;
        offset: number;
      };
      const params = this.adminUserParams(filters);
      const queryString = params.toString();
      const url = queryString ? `/admin/users?${queryString}` : "/admin/users";
      const response = await this.client.get<ApiResponse<AdminUsersResponse>>(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin users", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update user (admin only)
   */
  async updateUser(userId: string, updates: { name?: string; isAdmin?: boolean }): Promise<void> {
    try {
      await this.client.put(`/admin/users/${userId}`, updates);
    } catch (error) {
      throw new ApiClientError("Failed to update user", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  async approveUser(userId: string): Promise<{ approvedAt: string; alreadyApproved: boolean }> {
    try {
      const response = await this.client.post<
        ApiResponse<{ approvedAt: string; alreadyApproved: boolean }>
      >(`/admin/users/${userId}/approve`);
      return response.data.data!;
    } catch {
      throw new ApiClientError("Failed to approve user", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Delete user (admin only)
   */
  async deleteUser(userId: string): Promise<void> {
    try {
      await this.client.delete(`/admin/users/${userId}`);
    } catch (error) {
      throw new ApiClientError("Failed to delete user", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Logout all users (admin only) - deletes all sessions except current admin session
   */
  async logoutAllUsers(): Promise<{ deletedSessions: number; message: string }> {
    try {
      const response =
        await this.client.delete<ApiResponse<{ deletedSessions: number; message: string }>>(
          "/admin/sessions/all",
        );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to logout all users", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get all workflows for admin panel (admin only)
   */
  async getAdminWorkflows(filters?: {
    search?: string;
    userId?: string;
    visibility?: "public" | "private" | "all";
    isValid?: "true" | "false" | "unknown";
    fromDate?: number;
    toDate?: number;
    sort?: "createdAt" | "updatedAt" | "name";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
  }): Promise<{
    workflows: Array<{
      id: string;
      slug: string;
      userId: string;
      ownerHandle: string;
      name: string;
      description: string | null;
      version: string;
      visibility: "public" | "private";
      nodeCount: number;
      validation: {
        status: "valid" | "invalid" | "unknown";
        errors: string[];
        validatedAt: number | null;
      };
      createdAt: number;
      updatedAt: number;
    }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    try {
      const params = new URLSearchParams();
      if (filters?.search) params.append("search", filters.search);
      if (filters?.userId) params.append("userId", filters.userId);
      if (filters?.visibility && filters.visibility !== "all")
        params.append("visibility", filters.visibility);
      if (filters?.isValid) params.append("isValid", filters.isValid);
      if (filters?.fromDate !== undefined) params.append("fromDate", filters.fromDate.toString());
      if (filters?.toDate !== undefined) params.append("toDate", filters.toDate.toString());
      if (filters?.sort) params.append("sort", filters.sort);
      if (filters?.sortOrder) params.append("sortOrder", filters.sortOrder);
      if (filters?.limit) params.append("limit", filters.limit.toString());
      if (filters?.offset) params.append("offset", filters.offset.toString());
      const queryString = params.toString();
      const url = queryString ? `/admin/workflows?${queryString}` : "/admin/workflows";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const response = await this.client.get<ApiResponse<any>>(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin workflows", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get deleted workflows (admin only)
   */
  async getDeletedWorkflows(filters?: {
    search?: string;
    fromDate?: number;
    toDate?: number;
    limit?: number;
    offset?: number;
  }): Promise<{
    workflows: Array<{
      id: string;
      name: string;
      deletedAt: number | null;
      deletedBy: string | null;
    }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    try {
      type DeletedWorkflowsResponse = {
        workflows: Array<{
          id: string;
          name: string;
          deletedAt: number | null;
          deletedBy: string | null;
        }>;
        total: number;
        limit: number;
        offset: number;
      };
      const params = new URLSearchParams();
      if (filters?.search) params.append("search", filters.search);
      if (filters?.fromDate !== undefined) params.append("fromDate", filters.fromDate.toString());
      if (filters?.toDate !== undefined) params.append("toDate", filters.toDate.toString());
      if (filters?.limit) params.append("limit", filters.limit.toString());
      if (filters?.offset) params.append("offset", filters.offset.toString());
      const queryString = params.toString();
      const url = queryString
        ? `/admin/workflows/deleted?${queryString}`
        : "/admin/workflows/deleted";
      const response = await this.client.get<ApiResponse<DeletedWorkflowsResponse>>(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get deleted workflows", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Restore deleted workflow (admin only)
   */
  async restoreWorkflow(workflowId: string): Promise<void> {
    try {
      await this.client.post(`/admin/workflows/${workflowId}/restore`);
    } catch (error) {
      throw new ApiClientError("Failed to restore workflow", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Permanently delete workflow (admin only)
   */
  async hardDeleteWorkflow(workflowId: string): Promise<void> {
    try {
      await this.client.delete(`/admin/workflows/${workflowId}/hard-delete`);
    } catch (error) {
      throw new ApiClientError(
        "Failed to permanently delete workflow",
        ApiErrorCode.INTERNAL_ERROR,
      );
    }
  }

  /**
   * Create setting definition (admin only)
   */
  async createSettingDefinition(definition: {
    key: string;
    type: string;
    category: string;
    label: string;
    description?: string | null;
    defaultValue?: string | null;
    required?: boolean;
    validation?: string | null;
    adminOnly?: boolean;
  }): Promise<void> {
    try {
      await this.client.post("/admin/settings/definitions", definition);
    } catch (error) {
      throw new ApiClientError("Failed to create setting definition", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update setting definition (admin only)
   */
  async updateSettingDefinition(
    key: string,
    updates: {
      type?: string;
      category?: string;
      label?: string;
      description?: string | null;
      defaultValue?: string | null;
      required?: boolean;
      validation?: string | null;
      adminOnly?: boolean;
    },
  ): Promise<void> {
    try {
      await this.client.put(`/admin/settings/definitions/${encodeURIComponent(key)}`, updates);
    } catch (error) {
      throw new ApiClientError("Failed to update setting definition", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Delete setting definition (admin only)
   */
  async deleteSettingDefinition(key: string): Promise<void> {
    try {
      await this.client.delete(`/admin/settings/definitions/${encodeURIComponent(key)}`);
    } catch (error) {
      throw new ApiClientError("Failed to delete setting definition", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Build workflow URL path, handling handle/slug references properly
   */
  private buildWorkflowPath(workflowId: string, suffix?: string): string {
    // Check if this is a handle/slug reference (contains exactly one slash)
    const isHandleSlugRef = workflowId.includes("/") && workflowId.split("/").length === 2;

    if (isHandleSlugRef) {
      // For handle/slug reference, encode parts separately to preserve the slash
      const [handle, slug] = workflowId.split("/");
      const basePath = `/workflows/${encodeURIComponent(handle)}/${encodeURIComponent(slug)}`;
      return suffix ? `${basePath}/${suffix}` : basePath;
    } else {
      // For UUID or bare slug, encode normally
      const basePath = `/workflows/${encodeURIComponent(workflowId)}`;
      return suffix ? `${basePath}/${suffix}` : basePath;
    }
  }

  /**
   * Delete workflow (soft delete)
   */
  async deleteWorkflow(workflowId: string): Promise<void> {
    try {
      await this.client.delete(this.buildWorkflowPath(workflowId));
    } catch (error) {
      throw new ApiClientError("Failed to delete workflow", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update workflow visibility
   */
  async updateWorkflowVisibility(
    workflowId: string,
    visibility: "public" | "private",
  ): Promise<{ workflowId: string; visibility: string }> {
    try {
      const response = await this.client.patch<{
        success: boolean;
        data: { workflowId: string; visibility: string };
      }>(this.buildWorkflowPath(workflowId, "visibility"), { visibility });
      return response.data.data;
    } catch (error) {
      throw new ApiClientError("Failed to update workflow visibility", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Copy workflow (use as template)
   * Creates a private copy of the workflow for the current user
   */
  async copyWorkflow(
    workflowId: string,
    newName?: string,
  ): Promise<{
    workflowId: string;
    sourceWorkflowId: string;
    metadata: { name: string; version: string; description: string };
    visibility: string;
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          workflowId: string;
          sourceWorkflowId: string;
          metadata: { name: string; version: string; description: string };
          visibility: string;
        }>
      >(this.buildWorkflowPath(workflowId, "copy"), { newName });
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to copy workflow", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Execution Management Methods
   */

  async getExecutions(params?: {
    status?: string[];
    tags?: string[];
    workflowId?: string;
    search?: string;
    sort?: "createdAt" | "updatedAt";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
    /** Only the caller's own runs, also for an admin. */
    mine?: boolean;
  }): Promise<{
    executions: ExecutionSummary[];
    total: number;
    limit: number;
    offset: number;
  }> {
    try {
      type ExecutionsResponse = {
        executions: ExecutionSummary[];
        total: number;
        limit: number;
        offset: number;
      };

      const queryParams = new URLSearchParams();
      if (params?.status?.length) {
        queryParams.append("status", params.status.join(","));
      }
      for (const tag of params?.tags ?? []) queryParams.append("tag", tag);
      if (params?.workflowId) {
        queryParams.append("workflowId", params.workflowId);
      }
      if (params?.search) {
        queryParams.append("search", params.search);
      }
      if (params?.sort) {
        queryParams.append("sort", params.sort);
      }
      if (params?.sortOrder) {
        queryParams.append("sortOrder", params.sortOrder);
      }
      if (params?.limit !== undefined) {
        queryParams.append("limit", params.limit.toString());
      }
      if (params?.offset !== undefined) {
        queryParams.append("offset", params.offset.toString());
      }
      if (params?.mine) {
        queryParams.append("mine", "true");
      }

      const queryString = queryParams.toString();
      const url = queryString ? `/executions?${queryString}` : "/executions";
      // A manual refresh must observe edits made since an earlier request started.
      const response = await this.client.get<ApiResponse<ExecutionsResponse>>(url);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to get executions", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /** A page of the person's own runs as trees, for the overview. */
  async getOverview(query: OverviewQuery): Promise<OverviewPage> {
    const params: Record<string, string> = {};
    if (query.status) params.status = query.status;
    if (query.refusals) params.refusals = "true";
    if (query.workflowId) params.workflowId = query.workflowId;
    if (query.search) params.search = query.search;
    if (query.idle) params.idle = query.idle;
    if (query.period) params.period = query.period;
    if (query.activeFrom !== undefined) params.activeFrom = String(query.activeFrom);
    if (query.activeTo !== undefined) params.activeTo = String(query.activeTo);
    if (query.sort) params.sort = query.sort;
    if (query.limit !== undefined) params.limit = String(query.limit);
    if (query.offset !== undefined) params.offset = String(query.offset);
    return this.wrapFailure("load the overview", async () => {
      const response = await this.read<ApiResponse<OverviewPage>>("/executions/overview", {
        params,
      });
      return response.data.data!;
    });
  }

  /** The overview rows of these runs (at most 100), without nesting; other people's are left out. */
  async getOverviewRows(executionIds: string[]): Promise<OverviewRun[]> {
    return this.wrapFailure("refresh the overview", async () => {
      const response = await this.read<ApiResponse<{ runs: OverviewRun[] }>>(
        "/executions/overview",
        { params: { ids: executionIds.join(",") } },
      );
      return response.data.data!.runs;
    });
  }

  /**
   * The person's run changes after a cursor, for a page that cannot hold the live stream; without a
   * cursor, only the position to poll from.
   */
  async getOverviewChanges(after: number | null): Promise<OverviewChanges> {
    return this.wrapFailure("check the overview for changes", async () => {
      const response = await this.read<ApiResponse<OverviewChanges>>(
        "/executions/overview/changes",
        { params: after === null ? {} : { after: String(after) } },
      );
      return response.data.data!;
    });
  }

  async getExecution(executionId: string): Promise<ExecutionDetail> {
    try {
      const response = await this.client.get<ApiResponse<{ execution: ExecutionDetail }>>(
        `/executions/${executionId}`,
      );
      return response.data.data!.execution;
    } catch (error) {
      throw new ApiClientError("Failed to get execution", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * The run projection of an execution; `at` (a visit sequence number) projects the run as it
   * stood at that visit. A definition without a process view returns task metadata alone.
   */
  async getExecutionProgress(
    executionId: string,
    at?: number | null,
  ): Promise<ExecutionProgressResult | null> {
    try {
      const response = await this.client.get<ApiResponse<ExecutionProgressResult>>(
        `/executions/${executionId}/progress`,
        { params: at === undefined || at === null ? undefined : { at } },
      );
      return response.data.data ?? null;
    } catch (error) {
      if (
        (axios.isAxiosError(error) && error.response?.status === 404) ||
        (error instanceof ApiClientError && error.status === 404)
      )
        return null;
      throw new ApiClientError("Failed to get execution progress", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Answer the step a running execution waits for, as its owner or an administrator. The server
   * validates the input against the step's schema and refuses a stale revision; the interceptor
   * turns a refusal into an ApiClientError carrying the server's message and HTTP status.
   */
  async answerExecutionStep(
    executionId: string,
    input: Record<string, unknown>,
    expectedRevision: number,
  ): Promise<{
    executionId: string;
    revision: number;
    status: string;
    currentNodeId: string | null;
    waitingForInputNodeId: string | null;
    progress: ExecutionProgressResult | null;
  }> {
    type AnswerResponse = {
      executionId: string;
      revision: number;
      status: string;
      currentNodeId: string | null;
      waitingForInputNodeId: string | null;
      progress: ExecutionProgressResult | null;
    };
    const response = await this.client.post<ApiResponse<AnswerResponse>>(
      `/executions/${executionId}/answer`,
      { input, expectedRevision },
    );
    return response.data.data!;
  }

  async getExecutionVariables(executionId: string): Promise<ExecutionVariableAccess> {
    const response = await this.client.get<ApiResponse<ExecutionVariableAccess>>(
      `/executions/${executionId}/variables`,
    );
    return response.data.data!;
  }

  /** Stop one owned execution against its current generation, preserving typed conflicts. */
  async stopExecution(
    executionId: string,
    request: ExecutionStopRequest,
  ): Promise<ExecutionStopResult> {
    return this.wrapFailure("stop the task", async () => {
      const response = await this.client.post<ApiResponse<ExecutionStopResult>>(
        `/executions/${encodeURIComponent(executionId)}/stop`,
        request,
      );
      return response.data.data!;
    });
  }

  /** Rename owned running task metadata independently of the workflow step and arbitrary note. */
  async updateExecutionTaskTitle(
    executionId: string,
    taskTitle: string,
    expectedRevision: number,
    expectedTaskIdentityRevision: string,
  ): Promise<ExecutionTaskTitleMutationResult> {
    return this.wrapFailure("rename the task", async () => {
      const response = await this.client.put<ApiResponse<ExecutionTaskTitleMutationResult>>(
        `/executions/${encodeURIComponent(executionId)}/task-title`,
        { taskTitle, expectedRevision, expectedTaskIdentityRevision },
      );
      return response.data.data!;
    });
  }

  async updateExecutionTags(
    executionId: string,
    request: { tags: string[]; expectedRevision: number; expectedTagsRevision: string },
  ): Promise<ExecutionTagsMutationResult> {
    return this.wrapFailure("update execution tags", async () => {
      const response = await this.client.put<ApiResponse<ExecutionTagsMutationResult>>(
        `/executions/${encodeURIComponent(executionId)}/tags`,
        request,
      );
      return response.data.data!;
    });
  }

  /**
   * Update one path inside an owner execution's policy-enabled declared variable without
   * overwriting siblings. The server enforces current waiting-node policy, complete top-level
   * registry schema, the expected step revision and the expected context revision (from the
   * execution detail's `metadataRevisions.context`). Path is relative to `variables`.
   */
  async updateExecutionContextPath(
    executionId: string,
    variablePath: Array<string | number>,
    value: unknown,
    expectedRevision: number,
    expectedContextRevision: string,
  ): Promise<boolean> {
    try {
      type UpdateContextResponse = { updated: boolean };
      const response = await this.client.put<ApiResponse<UpdateContextResponse>>(
        `/executions/${executionId}/context`,
        { variablePath, value, expectedRevision, expectedContextRevision },
      );
      return response.data.data!.updated;
    } catch (error) {
      throw new ApiClientError("Failed to update execution context", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Vacuum database (admin only)
   */
  async vacuumDatabase(): Promise<void> {
    try {
      await this.client.post("/admin/database/vacuum");
    } catch (error) {
      throw new ApiClientError("Failed to vacuum database", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Download database backup (admin only)
   * Returns blob for file download
   */
  async downloadDatabaseBackup(): Promise<Blob> {
    try {
      const response = await this.client.post(
        "/admin/database/backup",
        {},
        {
          responseType: "blob",
          timeout: 120000, // 2 minutes - backup can take time for large databases
        },
      );
      return response.data;
    } catch (error) {
      throw new ApiClientError("Failed to download database backup", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get all executions with user info (admin only)
   */
  async getAdminExecutions(filters?: {
    userId?: string;
    status?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ executions: ExecutionSummary[]; total: number; limit: number; offset: number }> {
    try {
      const params = new URLSearchParams();
      if (filters?.userId) params.append("userId", filters.userId);
      if (filters?.status) params.append("status", filters.status);
      if (filters?.search) params.append("search", filters.search);
      if (filters?.limit) params.append("limit", filters.limit.toString());
      if (filters?.offset) params.append("offset", filters.offset.toString());

      const queryString = params.toString();
      const url = queryString ? `/admin/executions?${queryString}` : "/admin/executions";

      const response = await this.client.get<
        ApiResponse<{
          executions: ExecutionSummary[];
          total: number;
          limit: number;
          offset: number;
        }>
      >(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin executions", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get all API tokens (admin only)
   */
  async getAdminTokens(filters?: {
    status?: string;
    search?: string;
    sort?: string;
    sortOrder?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    tokens: Array<{
      id: string;
      name: string;
      tokenPrefix: string;
      scopes: string[] | null;
      userId: string;
      userEmail: string;
      userName: string | null;
      expiresAt: string | null;
      lastUsedAt: string | null;
      createdAt: string;
      revokedAt: string | null;
      isExpired: boolean;
      isRevoked: boolean;
    }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    try {
      type AdminTokensResponse = {
        tokens: Array<{
          id: string;
          name: string;
          tokenPrefix: string;
          scopes: string[] | null;
          userId: string;
          userEmail: string;
          userName: string | null;
          expiresAt: string | null;
          lastUsedAt: string | null;
          createdAt: string;
          revokedAt: string | null;
          isExpired: boolean;
          isRevoked: boolean;
        }>;
        total: number;
        limit: number;
        offset: number;
      };

      const params = new URLSearchParams();
      if (filters?.status) params.append("status", filters.status);
      if (filters?.search) params.append("search", filters.search);
      if (filters?.sort) params.append("sort", filters.sort);
      if (filters?.sortOrder) params.append("sortOrder", filters.sortOrder);
      if (filters?.limit) params.append("limit", filters.limit.toString());
      if (filters?.offset) params.append("offset", filters.offset.toString());

      const queryString = params.toString();
      const url = queryString ? `/admin/tokens?${queryString}` : "/admin/tokens";

      const response = await this.client.get<ApiResponse<AdminTokensResponse>>(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin tokens", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Revoke any API token (admin only)
   */
  async revokeAdminToken(tokenId: string): Promise<void> {
    try {
      await this.client.delete(`/admin/tokens/${tokenId}`);
    } catch (error) {
      throw new ApiClientError("Failed to revoke token", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get execution details (admin only - can view any execution)
   */
  async getAdminExecution(executionId: string): Promise<ExecutionDetail> {
    try {
      const response = await this.client.get<ApiResponse<ExecutionDetail>>(
        `/admin/executions/${executionId}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get admin execution", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get audit log entries (admin only)
   */
  async getAuditLogs(filters?: {
    userId?: string;
    action?: string;
    resource?: string;
    resourceId?: string;
    source?: string;
    fromDate?: number;
    toDate?: number;
    sortBy?: string;
    sortOrder?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    entries: Array<{
      id: string;
      userId?: string;
      userEmail: string | null;
      userName: string | null;
      action: string;
      resource?: string;
      resourceId?: string;
      source?: string;
      ip?: string;
      country?: string;
      userAgent?: string;
      metadata?: string;
      changes?: string;
      createdAt: number;
    }>;
    total: number;
    limit: number;
    offset: number;
  }> {
    try {
      const params = new URLSearchParams();
      if (filters?.userId) params.set("userId", filters.userId);
      if (filters?.action) params.set("action", filters.action);
      if (filters?.resource) params.set("resource", filters.resource);
      if (filters?.resourceId) params.set("resourceId", filters.resourceId);
      if (filters?.source) params.set("source", filters.source);
      if (filters?.fromDate !== undefined) params.set("fromDate", filters.fromDate.toString());
      if (filters?.toDate !== undefined) params.set("toDate", filters.toDate.toString());
      if (filters?.sortBy) params.set("sortBy", filters.sortBy);
      if (filters?.sortOrder) params.set("sortOrder", filters.sortOrder);
      if (filters?.limit) params.set("limit", filters.limit.toString());
      if (filters?.offset) params.set("offset", filters.offset.toString());

      const url = `/admin/audit-log${params.toString() ? `?${params.toString()}` : ""}`;

      type AuditLogResponse = {
        entries: Array<{
          id: string;
          userId?: string;
          userEmail: string | null;
          userName: string | null;
          action: string;
          resource?: string;
          resourceId?: string;
          source?: string;
          ip?: string;
          country?: string;
          userAgent?: string;
          metadata?: string;
          changes?: string;
          createdAt: number;
        }>;
        total: number;
        limit: number;
        offset: number;
      };

      const response = await this.client.get<ApiResponse<AuditLogResponse>>(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get audit logs", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get all available audit action types (admin only)
   * Returns the complete list from AuditAction enum on server
   */
  async getAuditActions(): Promise<{
    actions: string[];
    grouped: Record<string, string[]>;
    totalCount: number;
  }> {
    try {
      type AuditActionsResponse = {
        actions: string[];
        grouped: Record<string, string[]>;
        totalCount: number;
      };

      const response =
        await this.client.get<ApiResponse<AuditActionsResponse>>("/admin/audit/actions");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get audit actions", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get all global settings (admin only)
   */
  async getGlobalSettings(): Promise<{
    settings: Array<{
      key: string;
      value: string | null;
      type: string;
      label: string;
      description: string | null;
      category: string;
      sortOrder: number;
      updatedAt: number;
      updatedBy: string | null;
    }>;
    grouped: Record<
      string,
      Array<{
        key: string;
        value: string | null;
        type: string;
        label: string;
        description: string | null;
        category: string;
        sortOrder: number;
        updatedAt: number;
        updatedBy: string | null;
      }>
    >;
  }> {
    try {
      type GlobalSettingsResponse = {
        settings: Array<{
          key: string;
          value: string | null;
          type: string;
          label: string;
          description: string | null;
          category: string;
          sortOrder: number;
          updatedAt: number;
          updatedBy: string | null;
        }>;
        grouped: Record<
          string,
          Array<{
            key: string;
            value: string | null;
            type: string;
            label: string;
            description: string | null;
            category: string;
            sortOrder: number;
            updatedAt: number;
            updatedBy: string | null;
          }>
        >;
      };

      const response =
        await this.client.get<ApiResponse<GlobalSettingsResponse>>("/admin/global-settings");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get global settings", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update global setting value (admin only)
   */
  async updateGlobalSetting(key: string, value: string | null): Promise<void> {
    try {
      await this.client.put(`/admin/global-settings/${encodeURIComponent(key)}`, { value });
    } catch (error) {
      throw new ApiClientError("Failed to update global setting", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get setting change history (admin only)
   * Fetches audit log entries for a specific setting key
   */
  async getSettingHistory(
    settingKey: string,
    limit = 20,
  ): Promise<
    Array<{
      id: string;
      userId?: string;
      userEmail: string | null;
      userName: string | null;
      action: string;
      changes?: string;
      createdAt: number;
    }>
  > {
    const result = await this.getAuditLogs({
      resource: "globalSetting",
      resourceId: settingKey,
      limit,
    });
    return result.entries;
  }

  /**
   * Reset global setting to default (set value to null) - admin only
   * Used for clearing agent/model prompt overrides
   */
  async resetGlobalSetting(key: string): Promise<{ reset: boolean }> {
    try {
      const response = await this.client.delete<ApiResponse<{ reset: boolean }>>(
        `/admin/global-settings/${encodeURIComponent(key)}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to reset global setting", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get raw value at specific scope (no fallback resolution) - admin only
   * Used by MCP Prompts Editor to load values for editing
   */
  async getMcpPromptScopeValue(params: {
    promptType: "systemPrompt" | "systemReminder";
    vendor: "default" | "claude" | "chatgpt" | "gemini" | "cursor";
    model?: string | null;
  }): Promise<{
    key: string;
    value: string | null;
    exists: boolean;
    scope: "default" | "agent" | "model";
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          key: string;
          value: string | null;
          exists: boolean;
          scope: "default" | "agent" | "model";
        }>
      >("/admin/global-settings/get-scope-value", params);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get MCP prompt scope value", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Set value at specific scope - admin only
   * Used by MCP Prompts Editor to save values
   */
  async setMcpPromptScopeValue(params: {
    promptType: "systemPrompt" | "systemReminder";
    vendor: "default" | "claude" | "chatgpt" | "gemini" | "cursor";
    model?: string | null;
    value: string | null;
  }): Promise<{
    key: string;
    updated: boolean;
    scope: "default" | "agent" | "model";
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          key: string;
          updated: boolean;
          scope: "default" | "agent" | "model";
        }>
      >("/admin/global-settings/set-scope-value", params);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to set MCP prompt scope value", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Preview effective prompt for given agent/model context (admin only)
   * Used to test prompt hierarchy resolution
   */
  async previewPrompt(params: {
    type: "systemPrompt" | "systemReminder";
    agent?: string;
    model?: string;
  }): Promise<{
    value: string | null;
    resolvedFrom: "default" | "agent" | "model";
    context: {
      agent?: string;
      model?: string;
      type: string;
    };
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          value: string | null;
          resolvedFrom: "default" | "agent" | "model";
          context: {
            agent?: string;
            model?: string;
            type: string;
          };
        }>
      >("/admin/global-settings/preview-prompt", params);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to preview prompt", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Trigger monitoring test error (admin only)
   * Returns 500 error for testing error rate metrics
   */
  async triggerMonitoringTestError(message?: string): Promise<void> {
    // This endpoint intentionally returns 500
    await this.client.post("/admin/monitoring-test/error", { message });
  }

  /**
   * Trigger monitoring test slow request (admin only)
   */
  async triggerMonitoringTestSlowRequest(
    delayMs: number = 3000,
  ): Promise<{ delayMs: number; message: string }> {
    const response = await this.client.post<ApiResponse<{ delayMs: number; message: string }>>(
      "/admin/monitoring-test/slow",
      { delayMs },
    );
    return response.data.data!;
  }

  /**
   * Trigger monitoring test log levels (admin only)
   */
  async triggerMonitoringTestLogLevels(
    levels?: string[],
  ): Promise<{ generatedLogs: string[]; message: string }> {
    const response = await this.client.post<
      ApiResponse<{ generatedLogs: string[]; message: string }>
    >("/admin/monitoring-test/log-levels", { levels });
    return response.data.data!;
  }

  /**
   * Trigger monitoring test workflow execution (admin only)
   */
  async triggerMonitoringTestWorkflow(
    workflowId: string,
  ): Promise<{ workflowId: string; message: string; suggestion: string }> {
    const response = await this.client.post<
      ApiResponse<{ workflowId: string; message: string; suggestion: string }>
    >("/admin/monitoring-test/workflow", { workflowId });
    return response.data.data!;
  }

  /**
   * Trigger monitoring test MCP tool call simulation (admin only)
   */
  async triggerMonitoringTestMcpCall(
    toolName?: string,
    status?: "success" | "error",
  ): Promise<{ toolName: string; status: string; executionTimeMs: number; message: string }> {
    const response = await this.client.post<
      ApiResponse<{ toolName: string; status: string; executionTimeMs: number; message: string }>
    >("/admin/monitoring-test/mcp-call", { toolName, status });
    return response.data.data!;
  }

  // ==================== Analytics API ====================

  private adminAnalyticsUrl(endpoint: string, query: AnalyticsQuery): string {
    const params = new URLSearchParams({
      range: query.range,
      limit: String(query.limit),
      offset: String(query.offset),
    });
    if (query.exclusions.mode === "custom") {
      params.set("excludeUserIds", [...new Set(query.exclusions.userIds)].sort().join(","));
    }
    return `/admin/analytics/${endpoint}?${params}`;
  }

  private async readAdminAnalytics<T>(endpoint: string, query: AnalyticsQuery): Promise<T> {
    const response = await this.client.get<ApiResponse<T>>(this.adminAnalyticsUrl(endpoint, query));
    return response.data.data!;
  }

  getAdminAnalyticsOverview(query: AnalyticsQuery): Promise<AnalyticsOverview> {
    return this.readAdminAnalytics("overview", query);
  }

  getAdminAnalyticsUsers(query: AnalyticsQuery): Promise<AnalyticsUsers> {
    return this.readAdminAnalytics("users", query);
  }

  getAdminAnalyticsRegistrations(query: AnalyticsQuery): Promise<AnalyticsRegistrations> {
    return this.readAdminAnalytics("registrations", query);
  }

  getAdminPublications(query: AnalyticsQuery): Promise<PublicationReport> {
    return this.readAdminAnalytics("publications", query);
  }

  async exportAdminPublications(
    query: AnalyticsQuery,
    search: string,
    language: "en" | "ru",
  ): Promise<Blob> {
    const response = await this.client.post<string>(
      this.adminAnalyticsUrl("publications/export", query),
      { search, language },
    );
    if (
      typeof response.data !== "string" ||
      !/^text\/csv(?:;|$)/i.test(String(response.headers["content-type"]))
    ) {
      throw new Error("Unexpected publication export format");
    }
    // XHR can strip the response's UTF-8 BOM when decoding text.
    return new Blob(["\uFEFF", response.data.replace(/^\uFEFF/, "")], {
      type: "text/csv;charset=utf-8",
    });
  }

  async createAdminPublication(
    input: PublicationInput,
  ): Promise<PublicationInput & { id: string }> {
    const response = await this.client.post<ApiResponse<PublicationInput & { id: string }>>(
      "/admin/analytics/publications",
      input,
    );
    return response.data.data!;
  }

  getAdminAnalyticsAttention(query: AnalyticsQuery): Promise<AnalyticsAttention> {
    return this.readAdminAnalytics("attention", query);
  }

  getAdminAnalyticsTopWorkflows(query: AnalyticsQuery): Promise<AnalyticsTopWorkflows> {
    return this.readAdminAnalytics("top-workflows", query);
  }

  /**
   * Get analytics overview (admin only)
   */
  async getAnalyticsOverview(range?: string): Promise<{
    totalUsers: number;
    totalWorkflows: number;
    totalExecutions: number;
    activeExecutions: number;
    completedExecutions: number;
    failedExecutions: number;
    stoppedExecutions: number;
    timeRange: string;
  }> {
    try {
      const params = range ? `?range=${range}` : "";
      type OverviewResponse = {
        totalUsers: number;
        totalWorkflows: number;
        totalExecutions: number;
        activeExecutions: number;
        completedExecutions: number;
        failedExecutions: number;
        stoppedExecutions: number;
        timeRange: string;
      };
      const response = await this.client.get<ApiResponse<OverviewResponse>>(
        `/admin/analytics/overview${params}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get analytics overview", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get execution statistics (admin only)
   */
  async getAnalyticsExecutions(range?: string): Promise<{
    total: number;
    completed: number;
    failed: number;
    stopped: number;
    active: number;
    successRate: number;
    avgDurationMs: number | null;
    byWorkflow: Array<{
      workflowId: string;
      workflowName: string;
      count: number;
      completed: number;
      failed: number;
      stopped: number;
    }>;
    overTime: Array<{
      date: string;
      count: number;
      completed: number;
      failed: number;
      stopped: number;
    }>;
    overTimeWindow: AnalyticsSeriesWindow;
    timeRange: string;
  }> {
    try {
      const params = range ? `?range=${range}` : "";
      type ExecutionsResponse = {
        total: number;
        completed: number;
        failed: number;
        stopped: number;
        active: number;
        successRate: number;
        avgDurationMs: number | null;
        byWorkflow: Array<{
          workflowId: string;
          workflowName: string;
          count: number;
          completed: number;
          failed: number;
          stopped: number;
        }>;
        overTime: Array<{
          date: string;
          count: number;
          completed: number;
          failed: number;
          stopped: number;
        }>;
        overTimeWindow: AnalyticsSeriesWindow;
        timeRange: string;
      };
      const response = await this.client.get<ApiResponse<ExecutionsResponse>>(
        `/admin/analytics/executions${params}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get execution analytics", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get top workflows by execution count (admin only)
   */
  async getAnalyticsTopWorkflows(
    range?: string,
    limit?: number,
  ): Promise<{
    workflows: Array<{
      workflowId: string;
      workflowName: string;
      executionCount: number;
      completedCount: number;
      failedCount: number;
      stoppedCount: number;
      successRate: number;
      avgDurationMs: number | null;
    }>;
    timeRange: string;
  }> {
    try {
      const params = new URLSearchParams();
      if (range) params.set("range", range);
      if (limit) params.set("limit", limit.toString());
      const queryString = params.toString() ? `?${params.toString()}` : "";

      type TopWorkflowsResponse = {
        workflows: Array<{
          workflowId: string;
          workflowName: string;
          executionCount: number;
          completedCount: number;
          failedCount: number;
          stoppedCount: number;
          successRate: number;
          avgDurationMs: number | null;
        }>;
        timeRange: string;
      };
      const response = await this.client.get<ApiResponse<TopWorkflowsResponse>>(
        `/admin/analytics/top-workflows${queryString}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError(
        "Failed to get top workflows analytics",
        ApiErrorCode.INTERNAL_ERROR,
      );
    }
  }

  /**
   * Get user activity statistics (admin only)
   */
  async getAnalyticsUsers(range?: string): Promise<{
    activeUsers: number;
    newUsers: number;
    topUsers: Array<{
      userId: string;
      userEmail: string;
      userName: string | null;
      executionCount: number;
      workflowCount: number;
    }>;
    timeRange: string;
  }> {
    try {
      const params = range ? `?range=${range}` : "";
      type UsersResponse = {
        activeUsers: number;
        newUsers: number;
        topUsers: Array<{
          userId: string;
          userEmail: string;
          userName: string | null;
          executionCount: number;
          workflowCount: number;
        }>;
        timeRange: string;
      };
      const response = await this.client.get<ApiResponse<UsersResponse>>(
        `/admin/analytics/users${params}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get user analytics", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get audit log summary (admin only)
   */
  async getAnalyticsAuditSummary(range?: string): Promise<{
    totalEntries: number;
    byAction: Array<{ action: string; count: number }>;
    byCategory: Array<{ category: string; count: number }>;
    timeRange: string;
  }> {
    try {
      const params = range ? `?range=${range}` : "";
      type AuditSummaryResponse = {
        totalEntries: number;
        byAction: Array<{ action: string; count: number }>;
        byCategory: Array<{ category: string; count: number }>;
        timeRange: string;
      };
      const response = await this.client.get<ApiResponse<AuditSummaryResponse>>(
        `/admin/analytics/audit-summary${params}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError(
        "Failed to get audit summary analytics",
        ApiErrorCode.INTERNAL_ERROR,
      );
    }
  }

  /**
   * Get workflow quality analytics (admin only)
   */
  async getWorkflowQualityAnalytics(
    workflowId: string,
    range?: string,
  ): Promise<{
    workflowId: string;
    workflowName: string;
    totalNodes: number;
    completionRate: number;
    totalExecutions: number;
    completedExecutions: number;
    stoppedExecutions: number;
    hotSteps: Array<{ nodeId: string; executionCount: number; nodeName: string }>;
    deadSteps: Array<{ nodeId: string; nodeName: string }>;
    problematicSteps: Array<{
      nodeId: string;
      failureCount: number;
      executionCount: number;
      failureRate: number;
      nodeName: string;
    }>;
    timeRange: string;
  }> {
    try {
      const params = range ? `?range=${range}` : "";
      type WorkflowQualityResponse = {
        workflowId: string;
        workflowName: string;
        totalNodes: number;
        completionRate: number;
        totalExecutions: number;
        completedExecutions: number;
        stoppedExecutions: number;
        hotSteps: Array<{ nodeId: string; executionCount: number; nodeName: string }>;
        deadSteps: Array<{ nodeId: string; nodeName: string }>;
        problematicSteps: Array<{
          nodeId: string;
          failureCount: number;
          executionCount: number;
          failureRate: number;
          nodeName: string;
        }>;
        timeRange: string;
      };
      const response = await this.client.get<ApiResponse<WorkflowQualityResponse>>(
        `/admin/analytics/workflow-quality/${workflowId}${params}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError(
        "Failed to get workflow quality analytics",
        ApiErrorCode.INTERNAL_ERROR,
      );
    }
  }

  /**
   * Get operational metrics (admin only)
   */
  async getOperationalMetrics(
    range?: string,
    granularity?: string,
    filters?: { action?: string; source?: string; resource?: string },
  ): Promise<{
    metrics: Array<{
      name: string;
      value: number;
      available: boolean;
      unit: string;
      timeSeries: Array<{ date: string; value: number }>;
      timeSeriesWindow?: AnalyticsSeriesWindow;
    }>;
    breakdowns: {
      byAction: Array<{ label: string; count: number }>;
      bySource: Array<{ label: string; count: number }>;
      byResource: Array<{ label: string; count: number }>;
    };
    activeFilters: {
      action: string | null;
      source: string | null;
      resource: string | null;
    };
    timeRange: string;
    granularity: string;
  }> {
    try {
      const params = new URLSearchParams();
      if (range) params.set("range", range);
      if (granularity) params.set("granularity", granularity);
      if (filters?.action) params.set("action", filters.action);
      if (filters?.source) params.set("source", filters.source);
      if (filters?.resource) params.set("resource", filters.resource);
      const qs = params.toString() ? `?${params.toString()}` : "";
      type OperationalResponse = {
        metrics: Array<{
          name: string;
          value: number;
          available: boolean;
          unit: string;
          timeSeries: Array<{ date: string; value: number }>;
          timeSeriesWindow?: AnalyticsSeriesWindow;
        }>;
        breakdowns: {
          byAction: Array<{ label: string; count: number }>;
          bySource: Array<{ label: string; count: number }>;
          byResource: Array<{ label: string; count: number }>;
        };
        activeFilters: {
          action: string | null;
          source: string | null;
          resource: string | null;
        };
        timeRange: string;
        granularity: string;
      };
      const response = await this.client.get<ApiResponse<OperationalResponse>>(
        `/admin/analytics/operational${qs}`,
      );
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get operational metrics", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get conversion funnel data (admin only)
   */
  async getConversionFunnel(range?: string): Promise<{
    funnel: Array<{ stage: string; label: string; count: number }>;
    registrationTrend: Array<{ date: string; value: number }>;
    registrationTrendWindow: AnalyticsSeriesWindow;
    timeRange: string;
  }> {
    try {
      const qs = range ? `?range=${range}` : "";
      const response = await this.client.get<
        ApiResponse<{
          funnel: Array<{ stage: string; label: string; count: number }>;
          registrationTrend: Array<{ date: string; value: number }>;
          registrationTrendWindow: AnalyticsSeriesWindow;
          timeRange: string;
        }>
      >(`/admin/analytics/conversion-funnel${qs}`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get conversion funnel", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get engagement metrics (admin only)
   */
  async getEngagementMetrics(range?: string): Promise<{
    returningUsersRate: number | null;
    returningUsersCount: number | null;
    totalActiveUsers: number;
    avgExecutionsPerUser: number;
    avgTimeToFirstWorkflowDays: number | null;
    activeUsersTrend: Array<{ date: string; value: number }>;
    activeUsersTrendWindow: AnalyticsSeriesWindow;
    timeRange: string;
  }> {
    try {
      const qs = range ? `?range=${range}` : "";
      const response = await this.client.get<
        ApiResponse<{
          returningUsersRate: number | null;
          returningUsersCount: number | null;
          totalActiveUsers: number;
          avgExecutionsPerUser: number;
          avgTimeToFirstWorkflowDays: number | null;
          activeUsersTrend: Array<{ date: string; value: number }>;
          activeUsersTrendWindow: AnalyticsSeriesWindow;
          timeRange: string;
        }>
      >(`/admin/analytics/engagement${qs}`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get engagement metrics", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  // ==================== Notes API ====================
  /**
   * List notes with optional filtering
   */
  async getNotes(params?: {
    tag?: string;
    keySearch?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    notes: Array<{
      id: string;
      key: string;
      tags: string[];
      size: number;
      currentVersion: number;
      preview: string;
      createdAt: number;
      updatedAt: number;
    }>;
    total: number;
    allTags: string[];
  }> {
    try {
      const queryParams = new URLSearchParams();
      if (params?.tag) queryParams.append("tag", params.tag);
      if (params?.keySearch) queryParams.append("keySearch", params.keySearch);
      if (params?.limit !== undefined) queryParams.append("limit", params.limit.toString());
      if (params?.offset !== undefined) queryParams.append("offset", params.offset.toString());

      const queryString = queryParams.toString();
      const url = queryString ? `/notes?${queryString}` : "/notes";
      const response = await this.read<
        ApiResponse<{
          notes: Array<{
            id: string;
            key: string;
            tags: string[];
            size: number;
            currentVersion: number;
            preview: string;
            createdAt: number;
            updatedAt: number;
          }>;
          total: number;
          allTags: string[];
        }>
      >(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get notes", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get note statistics (quota usage)
   */
  async getNoteStats(): Promise<{
    totalNotes: number;
    totalSize: number;
    limit: number;
    usedPercent: number;
  }> {
    try {
      const response = await this.client.get<
        ApiResponse<{
          totalNotes: number;
          totalSize: number;
          limit: number;
          usedPercent: number;
        }>
      >("/notes/stats");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get note stats", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get single note by key
   */
  async getNote(
    key: string,
    version?: number,
  ): Promise<{
    id: string;
    key: string;
    tags: string[];
    value: string;
    size: number;
    version: number;
    createdAt: number;
    updatedAt: number;
  }> {
    try {
      const queryParams = version !== undefined ? `?version=${version}` : "";
      const response = await this.client.get<
        ApiResponse<{
          id: string;
          key: string;
          tags: string[];
          value: string;
          size: number;
          version: number;
          createdAt: number;
          updatedAt: number;
        }>
      >(`/notes/${encodeURIComponent(key)}${queryParams}`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get note", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get note version history
   */
  async getNoteHistory(key: string): Promise<
    Array<{
      version: number;
      size: number;
      preview: string;
      createdAt: number;
    }>
  > {
    try {
      const response = await this.client.get<
        ApiResponse<
          Array<{
            version: number;
            size: number;
            preview: string;
            createdAt: number;
          }>
        >
      >(`/notes/${encodeURIComponent(key)}/history`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get note history", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Create a new note
   */
  async createNote(note: { key: string; value: string; tags?: string[] }): Promise<{
    id: string;
    key: string;
    version: number;
    created: boolean;
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          id: string;
          key: string;
          version: number;
          created: boolean;
        }>
      >("/notes", note);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to create note", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update an existing note
   */
  async updateNote(
    key: string,
    updates: { value: string; tags?: string[] },
  ): Promise<{
    id: string;
    key: string;
    version: number;
    updated: boolean;
  }> {
    try {
      const response = await this.client.put<
        ApiResponse<{
          id: string;
          key: string;
          version: number;
          updated: boolean;
        }>
      >(`/notes/${encodeURIComponent(key)}`, updates);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to update note", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Delete a note (soft delete)
   */
  async deleteNote(key: string): Promise<{
    key: string;
    deleted: boolean;
  }> {
    try {
      const response = await this.client.delete<
        ApiResponse<{
          key: string;
          deleted: boolean;
        }>
      >(`/notes/${encodeURIComponent(key)}`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to delete note", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Restore a deleted note
   */
  async restoreNote(key: string): Promise<{
    key: string;
    restored: boolean;
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          key: string;
          restored: boolean;
        }>
      >(`/notes/${encodeURIComponent(key)}/restore`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to restore note", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  // ==================== Artifacts API ====================

  /**
   * List user's artifacts with pagination
   */
  async getArtifacts(params?: { limit?: number; offset?: number }): Promise<{
    artifacts: Array<{
      uuid: string;
      url: string;
      name: string;
      size: number;
      mimeType: string;
      executionId: string | null;
      expiresAt: string;
      createdAt: string;
      updatedAt: string;
    }>;
    total: number;
  }> {
    try {
      const queryParams = new URLSearchParams();
      if (params?.limit !== undefined) queryParams.append("limit", params.limit.toString());
      if (params?.offset !== undefined) queryParams.append("offset", params.offset.toString());

      const queryString = queryParams.toString();
      const url = queryString ? `/artifacts?${queryString}` : "/artifacts";
      const response = await this.client.get<
        ApiResponse<{
          artifacts: Array<{
            uuid: string;
            url: string;
            name: string;
            size: number;
            mimeType: string;
            executionId: string | null;
            expiresAt: string;
            createdAt: string;
            updatedAt: string;
          }>;
          total: number;
        }>
      >(url);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get artifacts", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get artifact quota statistics
   */
  async getArtifactStats(): Promise<{
    totalArtifacts: number;
    totalSize: number;
    storageLimit: number;
    countLimit: number;
    storageUsedPercent: number;
    countUsedPercent: number;
  }> {
    try {
      const response = await this.client.get<
        ApiResponse<{
          totalArtifacts: number;
          totalSize: number;
          storageLimit: number;
          countLimit: number;
          storageUsedPercent: number;
          countUsedPercent: number;
        }>
      >("/artifacts/stats");
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get artifact stats", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get single artifact by UUID
   */
  async getArtifact(uuid: string): Promise<{
    uuid: string;
    url: string;
    name: string;
    size: number;
    mimeType: string;
    executionId: string | null;
    expiresAt: string;
    createdAt: string;
    updatedAt: string;
  }> {
    try {
      const response = await this.client.get<
        ApiResponse<{
          uuid: string;
          url: string;
          name: string;
          size: number;
          mimeType: string;
          executionId: string | null;
          expiresAt: string;
          createdAt: string;
          updatedAt: string;
        }>
      >(`/artifacts/${encodeURIComponent(uuid)}`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to get artifact", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Create a new artifact
   */
  async createArtifact(artifact: { name: string; content: string; executionId?: string }): Promise<{
    uuid: string;
    url: string;
    name: string;
    size: number;
    expiresAt: string;
  }> {
    try {
      const response = await this.client.post<
        ApiResponse<{
          uuid: string;
          url: string;
          name: string;
          size: number;
          expiresAt: string;
        }>
      >("/artifacts", artifact);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to create artifact", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Update an existing artifact
   */
  async updateArtifact(
    uuid: string,
    updates: { name?: string; content: string },
  ): Promise<{
    uuid: string;
    updated: boolean;
  }> {
    try {
      const response = await this.client.put<
        ApiResponse<{
          uuid: string;
          updated: boolean;
        }>
      >(`/artifacts/${encodeURIComponent(uuid)}`, updates);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to update artifact", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Delete an artifact
   */
  async deleteArtifact(uuid: string): Promise<{
    uuid: string;
    deleted: boolean;
  }> {
    try {
      const response = await this.client.delete<
        ApiResponse<{
          uuid: string;
          deleted: boolean;
        }>
      >(`/artifacts/${encodeURIComponent(uuid)}`);
      return response.data.data!;
    } catch (error) {
      throw new ApiClientError("Failed to delete artifact", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  // ==================== Workflow Sharing API ====================

  /** History uses explicit identity namespaces so operation names cannot shadow handle/slug reads. */
  private buildWorkflowHistoryPath(identifier: string, operation: string): string {
    const parts = identifier.split("/");
    if (parts.length === 2) {
      return `/workflows/by-reference/${parts.map(encodeURIComponent).join("/")}/${operation}`;
    }
    const namespace = workflowHistoryUuid.safeParse(identifier).success ? "by-id" : "by-slug";
    return `/workflows/${namespace}/${encodeURIComponent(identifier)}/${operation}`;
  }

  async getWorkflowHistory(workflowId: string): Promise<RevisionSummary[]> {
    return this.wrapFailure("get workflow history", async () => {
      const response = await this.client.get<ApiResponse<{ revisions: RevisionSummary[] }>>(
        this.buildWorkflowHistoryPath(workflowId, "history"),
      );
      return response.data.data!.revisions;
    });
  }

  async readWorkflowRevision(workflowId: string, revision: number): Promise<string | null> {
    return this.wrapFailure("read workflow revision", async () => {
      const response = await this.client.get<ApiResponse<{ content: string | null }>>(
        this.buildWorkflowHistoryPath(workflowId, `revisions/${revision}`),
      );
      return response.data.data!.content;
    });
  }

  async compareWorkflowRevisions(
    workflowId: string,
    from: number,
    to: number,
  ): Promise<{
    from: number;
    to: number;
    parts: Array<{ value: string; added?: boolean; removed?: boolean }>;
  }> {
    return this.wrapFailure("compare workflow revisions", async () => {
      const response = await this.client.get<
        ApiResponse<{
          from: number;
          to: number;
          parts: Array<{ value: string; added?: boolean; removed?: boolean }>;
        }>
      >(this.buildWorkflowHistoryPath(workflowId, "compare"), { params: { from, to } });
      return response.data.data!;
    });
  }

  async rollbackWorkflow(
    workflowId: string,
    revision: number,
    expectedRevision: number,
  ): Promise<{
    workflowId: string;
    revision: number;
    historyRevision: number;
    restoredFrom: number;
  }> {
    return this.wrapFailure("restore workflow revision", async () => {
      const response = await this.client.post<
        ApiResponse<{
          workflowId: string;
          revision: number;
          historyRevision: number;
          restoredFrom: number;
        }>
      >(this.buildWorkflowHistoryPath(workflowId, "rollback"), { revision, expectedRevision });
      return response.data.data!;
    });
  }

  /**
   * Create an invite link for a workflow
   * @param workflowId - Workflow UUID, slug, or handle/slug reference
   * @param ttlMs - Optional TTL in milliseconds (default: 7 days)
   */
  async createInvite(
    workflowId: string,
    ttlMs?: number,
  ): Promise<{
    invite: { id: string; token: string; expiresAt: number; remainingMs: number };
    inviteUrl: string;
  }> {
    try {
      type CreateInviteResponse = {
        invite: { id: string; token: string; expiresAt: number; remainingMs: number };
        inviteUrl: string;
      };
      const response = await this.client.post<ApiResponse<CreateInviteResponse>>(
        this.buildWorkflowPath(workflowId, "invites"),
        ttlMs ? { ttlMs } : {},
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to create invite", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * List invites for a workflow
   * @param workflowId - Workflow UUID, slug, or handle/slug reference
   * @param params - Optional filter and pagination params
   */
  async listInvites(
    workflowId: string,
    params?: { activeOnly?: boolean; limit?: number; offset?: number },
  ): Promise<{
    invites: Array<{
      id: string;
      token: string;
      createdAt: number;
      expiresAt: number;
      remainingMs: number;
      usedAt?: number | null;
      usedBy?: string | null;
      usedByHandle?: string | null;
    }>;
    total: number;
    hasMore: boolean;
  }> {
    try {
      type ListInvitesResponse = {
        invites: Array<{
          id: string;
          token: string;
          createdAt: number;
          expiresAt: number;
          remainingMs: number;
          usedAt?: number | null;
          usedBy?: string | null;
          usedByHandle?: string | null;
        }>;
        total: number;
        hasMore: boolean;
      };

      const queryParams = new URLSearchParams();
      if (params?.activeOnly !== undefined) {
        queryParams.append("activeOnly", params.activeOnly.toString());
      }
      if (params?.limit !== undefined) {
        queryParams.append("limit", params.limit.toString());
      }
      if (params?.offset !== undefined) {
        queryParams.append("offset", params.offset.toString());
      }

      const queryString = queryParams.toString();
      const path = this.buildWorkflowPath(workflowId, "invites");
      const url = queryString ? `${path}?${queryString}` : path;

      const response = await this.client.get<ApiResponse<ListInvitesResponse>>(url);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to list invites", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Revoke an invite
   * @param workflowId - Workflow UUID, slug, or handle/slug reference
   * @param inviteId - Invite UUID to revoke
   */
  async revokeInvite(workflowId: string, inviteId: string): Promise<{ revoked: boolean }> {
    try {
      const response = await this.client.delete<ApiResponse<{ revoked: boolean }>>(
        `${this.buildWorkflowPath(workflowId, "invites")}/${inviteId}`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to revoke invite", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * List users with shared access to a workflow
   * @param workflowId - Workflow UUID, slug, or handle/slug reference
   * @param params - Optional pagination params
   */
  async listAccess(
    workflowId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<{
    users: Array<{
      userId: string;
      handle: string | null;
      name: string | null;
      grantedAt: number;
      grantedBy: string;
      grantedByHandle: string | null;
    }>;
    total: number;
    hasMore: boolean;
  }> {
    try {
      type ListAccessResponse = {
        users: Array<{
          userId: string;
          handle: string | null;
          name: string | null;
          grantedAt: number;
          grantedBy: string;
          grantedByHandle: string | null;
        }>;
        total: number;
        hasMore: boolean;
      };

      const queryParams = new URLSearchParams();
      if (params?.limit !== undefined) {
        queryParams.append("limit", params.limit.toString());
      }
      if (params?.offset !== undefined) {
        queryParams.append("offset", params.offset.toString());
      }

      const queryString = queryParams.toString();
      const path = this.buildWorkflowPath(workflowId, "access");
      const url = queryString ? `${path}?${queryString}` : path;

      const response = await this.client.get<ApiResponse<ListAccessResponse>>(url);
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to list access", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Revoke a user's access to a workflow
   * @param workflowId - Workflow UUID, slug, or handle/slug reference
   * @param userId - User UUID whose access to revoke
   */
  async revokeAccess(workflowId: string, userId: string): Promise<{ revoked: boolean }> {
    try {
      const response = await this.client.delete<ApiResponse<{ revoked: boolean }>>(
        `${this.buildWorkflowPath(workflowId, "access")}/${userId}`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to revoke access", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Get public invite information (for landing page display)
   * Works without authentication
   * @param token - Invite token from URL
   */
  async getInviteInfo(token: string): Promise<{
    valid: boolean;
    expired: boolean;
    used: boolean;
    workflowName: string;
    createdByHandle: string | null;
    expiresAt: number;
    remainingMs: number;
  }> {
    try {
      type InviteInfoResponse = {
        valid: boolean;
        expired: boolean;
        used: boolean;
        workflowName: string;
        createdByHandle: string | null;
        expiresAt: number;
        remainingMs: number;
      };

      const response = await this.client.get<ApiResponse<InviteInfoResponse>>(
        `/invites/${encodeURIComponent(token)}`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to get invite info", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /**
   * Accept an invite and gain access to a workflow
   * Requires authentication
   * @param token - Invite token from URL
   */
  async acceptInvite(token: string): Promise<{
    accessId: string;
    workflowId: string;
    ownerHandle: string;
    slug: string;
    message: string;
  }> {
    try {
      type AcceptInviteResponse = {
        accessId: string;
        workflowId: string;
        ownerHandle: string;
        slug: string;
        message: string;
      };

      const response = await this.client.post<ApiResponse<AcceptInviteResponse>>(
        `/invites/${encodeURIComponent(token)}/accept`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to accept invite", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  // --- Admin Lock Management ---

  async getExecutionLocks(executionId: string): Promise<{
    locks: Array<{
      id: string;
      nodeId: string;
      reason: string;
      lockedBy: string;
      status: string;
      createdAt: string;
      unlockedAt: string | null;
    }>;
    total: number;
  }> {
    try {
      type LocksResponse = {
        locks: Array<{
          id: string;
          nodeId: string;
          reason: string;
          lockedBy: string;
          status: string;
          createdAt: string;
          unlockedAt: string | null;
        }>;
        total: number;
      };

      const response = await this.client.get<ApiResponse<LocksResponse>>(
        `/admin/executions/${encodeURIComponent(executionId)}/locks`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to get execution locks", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  async adminUnlockExecution(
    executionId: string,
    lockId: string,
  ): Promise<{ lockId: string; status: string; adminOverride: boolean }> {
    try {
      type UnlockResponse = { lockId: string; status: string; adminOverride: boolean };

      const response = await this.client.post<ApiResponse<UnlockResponse>>(
        `/admin/executions/${encodeURIComponent(executionId)}/locks/${encodeURIComponent(lockId)}/unlock`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to unlock execution", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  // --- User Lock Management ---

  async getUserExecutionLocks(executionId: string) {
    try {
      type LocksResponse = {
        locks: Array<{
          id: string;
          nodeId: string;
          reason: string;
          lockedBy: string;
          status: string;
          createdAt: string;
          unlockedAt: string | null;
        }>;
        total: number;
      };

      const response = await this.client.get<ApiResponse<LocksResponse>>(
        `/executions/${encodeURIComponent(executionId)}/locks`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to get execution locks", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  async ownerUnlockExecution(
    executionId: string,
    lockId: string,
  ): Promise<{ lockId: string; status: string; ownerUnlock: boolean }> {
    try {
      type UnlockResponse = { lockId: string; status: string; ownerUnlock: boolean };

      const response = await this.client.post<ApiResponse<UnlockResponse>>(
        `/executions/${encodeURIComponent(executionId)}/locks/${encodeURIComponent(lockId)}/unlock`,
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to unlock execution", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  async validateLockPin(
    executionId: string,
    lockId: string,
    pin: string,
  ): Promise<{ valid: boolean; lockStatus: string }> {
    try {
      type ValidateResponse = { valid: boolean; lockStatus: string };

      const response = await this.client.post<ApiResponse<ValidateResponse>>(
        `/executions/${encodeURIComponent(executionId)}/locks/${encodeURIComponent(lockId)}/validate-pin`,
        { pin },
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to validate PIN", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  async createLock(
    executionId: string,
    reason: string,
  ): Promise<{ lockId: string; pin: string; locked: boolean }> {
    try {
      type CreateLockResponse = { lockId: string; pin: string; locked: boolean };

      const response = await this.client.post<ApiResponse<CreateLockResponse>>(
        `/executions/${encodeURIComponent(executionId)}/lock`,
        { reason },
      );
      return response.data.data!;
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("Failed to lock execution", ApiErrorCode.INTERNAL_ERROR);
    }
  }

  // ===== Playbooks =====

  /** Wrap a transport failure the way every other method here does. */
  private async wrapFailure<T>(what: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError(`Failed to ${what}`, ApiErrorCode.INTERNAL_ERROR);
    }
  }

  /** Playbooks this account owns. */
  async getPlaybooks(params?: { search?: string; limit?: number; offset?: number }): Promise<{
    playbooks: PlaybookSummary[];
    total: number;
  }> {
    return this.wrapFailure("list playbooks", async () => {
      const response = await this.read<
        ApiResponse<{ playbooks: PlaybookSummary[]; total: number }>
      >("/playbooks", { params });
      return response.data.data!;
    });
  }

  /**
   * One playbook with its content; `revision` reads a past one and `owner` somebody else's
   * published one.
   */
  async getPlaybook(
    name: string,
    options: { revision?: number; owner?: string } = {},
  ): Promise<Playbook> {
    return this.wrapFailure("get playbook", async () => {
      const response = await this.client.get<ApiResponse<Playbook>>(
        `/playbooks/${encodeURIComponent(name)}`,
        { params: options },
      );
      return response.data.data!;
    });
  }

  async savePlaybook(
    name: string,
    body: { content: string; title?: string; description?: string },
  ): Promise<{ id: string; revision: number; created: boolean }> {
    return this.wrapFailure("save playbook", async () => {
      const response = await this.client.put<
        ApiResponse<{ id: string; revision: number; created: boolean }>
      >(`/playbooks/${encodeURIComponent(name)}`, body);
      return response.data.data!;
    });
  }

  async deletePlaybook(name: string): Promise<void> {
    await this.wrapFailure("delete playbook", () =>
      this.client.delete(`/playbooks/${encodeURIComponent(name)}`),
    );
  }

  async getPlaybookHistory(name: string, owner?: string): Promise<RevisionSummary[]> {
    return this.wrapFailure("get playbook history", async () => {
      const response = await this.client.get<ApiResponse<{ revisions: RevisionSummary[] }>>(
        `/playbooks/${encodeURIComponent(name)}/history`,
        { params: owner ? { owner } : undefined },
      );
      return response.data.data!.revisions;
    });
  }

  async restorePlaybookRevision(name: string, revision: number): Promise<void> {
    await this.wrapFailure("restore playbook revision", () =>
      this.client.post(`/playbooks/${encodeURIComponent(name)}/restore`, { revision }),
    );
  }

  async setPlaybookVisibility(name: string, visibility: "private" | "public"): Promise<void> {
    await this.wrapFailure("change playbook visibility", () =>
      this.client.put(`/playbooks/${encodeURIComponent(name)}/visibility`, { visibility }),
    );
  }

  /**
   * Running executions that read this playbook right now.
   *
   * Asked before a change is saved: content resolves at every step, so the edit reaches these runs
   * at their next step.
   */
  async getPlaybookUsage(name: string): Promise<PlaybookUsage> {
    return this.wrapFailure("read playbook usage", async () => {
      const response = await this.client.get<ApiResponse<PlaybookUsage>>(
        `/playbooks/${encodeURIComponent(name)}/usage`,
      );
      return response.data.data!;
    });
  }

  // ===== Global setting history =====

  async getGlobalSettingHistory(key: string): Promise<RevisionSummary[]> {
    return this.wrapFailure("get setting history", async () => {
      const response = await this.client.get<ApiResponse<{ revisions: RevisionSummary[] }>>(
        `/admin/global-settings/${encodeURIComponent(key)}/history`,
      );
      return response.data.data!.revisions;
    });
  }

  async getGlobalSettingRevision(key: string, revision: number): Promise<string | null> {
    return this.wrapFailure("get setting revision", async () => {
      const response = await this.client.get<ApiResponse<{ value: string | null }>>(
        `/admin/global-settings/${encodeURIComponent(key)}/revision/${revision}`,
      );
      return response.data.data!.value;
    });
  }

  async restoreGlobalSettingRevision(key: string, revision: number): Promise<void> {
    await this.wrapFailure("restore setting revision", () =>
      this.client.post(`/admin/global-settings/${encodeURIComponent(key)}/restore`, { revision }),
    );
  }
}

/**
 * Default API client instance configured for backend on port 5000
 */
export const apiClient = new MoiraApiClient(""); // Empty base URL = same origin, nginx proxies /api/ to backend

/**
 * API client factory for testing
 */
export const createApiClient = (baseURL?: string) => {
  return new MoiraApiClient(baseURL);
};

/**
 * Error handling utilities
 */
export const ApiErrorUtils = {
  /**
   * Check if error is API client error
   */
  isApiClientError: (error: unknown): error is ApiClientError => {
    return error instanceof ApiClientError;
  },

  /**
   * Get user-friendly error message
   */
  getUserFriendlyMessage: (error: unknown): string => {
    if (error instanceof ApiClientError) {
      switch (error.code) {
        case ApiErrorCode.WORKFLOW_NOT_FOUND:
          return "Workflow not found. Please check the workflow name and folder.";
        case ApiErrorCode.FOLDER_NOT_FOUND:
          return "Folder not found. Please check the folder name.";
        case ApiErrorCode.VALIDATION_FAILED:
          return "Workflow validation failed. Please check the workflow structure.";
        case ApiErrorCode.FILE_READ_ERROR:
          return "Unable to read workflow file. Please check file permissions.";
        case ApiErrorCode.INVALID_FORMAT:
          return "Invalid workflow format. Please check the JSON structure.";
        case ApiErrorCode.INTERNAL_ERROR:
          return "Server error occurred. Please try again or contact support.";
        default:
          return error.message;
      }
    }

    if (error instanceof Error) {
      return error.message;
    }

    return "An unexpected error occurred";
  },

  /**
   * Get error severity level
   */
  getErrorSeverity: (error: unknown): "low" | "medium" | "high" => {
    if (error instanceof ApiClientError) {
      switch (error.code) {
        case ApiErrorCode.WORKFLOW_NOT_FOUND:
        case ApiErrorCode.FOLDER_NOT_FOUND:
          return "low"; // User can fix by selecting different workflow
        case ApiErrorCode.VALIDATION_FAILED:
        case ApiErrorCode.INVALID_FORMAT:
          return "medium"; // Workflow issue, may need attention
        case ApiErrorCode.FILE_READ_ERROR:
        case ApiErrorCode.INTERNAL_ERROR:
          return "high"; // System issue, needs investigation
        default:
          return "medium";
      }
    }

    return "medium";
  },
};

export default apiClient;
