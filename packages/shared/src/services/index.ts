/**
 * Services export index for shared package
 */

import { getDatabase, getSqliteInstance } from "../database/connection.js";
import { withSqliteWrite } from "../database/sqlite-write.js";
import { upgradeStoredWorkflowDefinitions } from "./workflow-definition-upgrade.js";
import { WorkflowRepository } from "../database/repositories/workflow-repository.js";
import { ExecutionRepository } from "../database/repositories/execution-repository.js";
import { SettingsRepository } from "../database/repositories/settings-repository.js";
import { GlobalSettingsRepository } from "../database/repositories/global-settings-repository.js";
import { AuditRepository } from "../database/repositories/audit-repository.js";
import { UserRepository } from "../database/repositories/user-repository.js";
import { AccountApprovalRepository } from "../database/repositories/account-approval-repository.js";
import { NoteRepository } from "../database/repositories/note-repository.js";
import { RevisionRepository } from "../database/repositories/revision-repository.js";
import { AuthorizationService } from "../authorization/authorization-service.js";
import { PlaybookRepository } from "../database/repositories/playbook-repository.js";
import { PlaybookService } from "./playbook-service.js";
import { ArtifactRepository } from "../database/repositories/artifact-repository.js";
import { WorkflowSharingRepository } from "../database/repositories/workflow-sharing-repository.js";
import { LockRepository } from "../database/repositories/lock-repository.js";
import { WorkflowService } from "./workflow-service.js";
import { NoteService } from "./note-service.js";
import { ArtifactService } from "./artifact-service.js";
import { ExecutionService } from "./execution-service.js";
import { SettingsService } from "./settings-service.js";
import { GlobalSettingsService } from "./global-settings-service.js";
import { UserService } from "./user-service.js";
import { McpTextService } from "./mcp-text-service.js";
import { WorkflowSharingService } from "./workflow-sharing-service.js";
import { WorkflowMutationService } from "./workflow-mutation-service.js";
import { LockService } from "./lock-service.js";
import {
  createSettingsEncryption,
  installedSettingsEncryption,
  type SettingsEncryption,
} from "../utils/settings-encryption.js";
import { getBaseUrl } from "../config/urls.js";
import { ModeFeatureResolver, type FeatureResolver } from "../config/feature-resolver.js";
import { ExecutionRetentionService } from "./execution-retention-service.js";

import { TokenManager } from "./token-manager.js";
export { TokenManager };
export type { WorkflowToken } from "./token-manager.js";
export {
  WorkflowService,
  type SaveWorkflowOptions,
  type SaveWorkflowResult,
} from "./workflow-service.js";
export { ExecutionService } from "./execution-service.js";
export { applyExecutionReminderMutation } from "./execution-reminder-domain.js";
export { SettingsService } from "./settings-service.js";
export { GlobalSettingsService, MAX_GLOBAL_SETTING_REVISIONS } from "./global-settings-service.js";
export { PlaybookService } from "./playbook-service.js";
export {
  PLAYBOOK_REFERENCE_PATTERN,
  collectPlaybookReferences,
  collectDefinitionReferences,
  unresolvedPlaybookReferences,
  type PlaybookReference,
  type PlaybookReferenceResolver,
} from "./playbook-references.js";
export { compareRevisionContent } from "./revision-diff.js";
export type { RevisionDiffPart } from "./revision-diff.js";
export { UserService } from "./user-service.js";
export {
  NoteService,
  NoteNotFoundError,
  InvalidNoteKeyError,
  InvalidTagError,
  TooManyTagsError,
  NoteSizeExceededError,
  QuotaExceededError,
  NoteVersionNotFoundError,
  validateNoteKey,
  validateTag,
  validateTags,
  NOTE_KEY_MIN_LENGTH,
  NOTE_KEY_MAX_LENGTH,
  MAX_TAGS_PER_NOTE,
  MAX_TAG_LENGTH,
  MIN_TAG_LENGTH,
  type SaveNoteOptions,
  type BatchSaveResult,
} from "./note-service.js";
export {
  McpTextService,
  MCP_TEXT_KEYS,
  MCP_CATEGORY,
  MCP_AGENT_CATEGORY,
  MCP_MODEL_CATEGORY,
  type McpPromptContext,
} from "./mcp-text-service.js";
export {
  ArtifactService,
  ArtifactNotFoundError,
  ArtifactSizeExceededError,
  ArtifactQuotaExceededError,
  ArtifactAccessDeniedError,
  InvalidArtifactContentError,
  InvalidArtifactTokenError,
  validateHtmlContent,
  validateArtifactName,
  MAX_ARTIFACT_SIZE,
  MAX_USER_TOTAL_SIZE as MAX_ARTIFACT_TOTAL_SIZE,
  MAX_ARTIFACTS_PER_USER,
  DEFAULT_TTL_MS as DEFAULT_ARTIFACT_TTL_MS,
  DEFAULT_TOKEN_TTL_MS as DEFAULT_ARTIFACT_TOKEN_TTL_MS,
  type Artifact,
  type ArtifactInfo,
  type ArtifactListResult,
  type ArtifactStats,
  type PublicArtifact,
  type CreateArtifactOptions,
  type UpdateArtifactOptions,
  type QuotaOverrides as ArtifactQuotaOverrides,
} from "./artifact-service.js";
export {
  WorkflowSharingService,
  InviteNotFoundError,
  InviteExpiredError,
  InviteAlreadyUsedError,
  SelfInviteError,
  AccessAlreadyExistsError,
  AccessNotFoundError,
  type ServiceCreateInviteOptions,
  type ServiceAcceptInviteOptions,
  type RevokeAccessOptions,
  type RevokeInviteOptions,
  type ListAccessOptions,
  type ListInvitesOptions,
  type ServiceCreateInviteResult,
  type ServiceAcceptInviteResult,
} from "./workflow-sharing-service.js";

export {
  WorkflowMutationService,
  type MutationSaveOptions,
  type MutationSaveResult,
  type MigrationBatchResult,
} from "./workflow-mutation-service.js";

// Workflow query functions (pure, no DB dependency)
export {
  getWorkflowStructure,
  getNode,
  searchNodes,
  validateWorkflow,
  validateWorkflowUnified,
  getWorkflowVariables,
  queryWorkflowVariables,
  getWorkflowVariableValues,
  getWorkflowVariable,
  setWorkflowVariable,
  deleteWorkflowVariable,
  buildFlowGraph,
  // New shared functions for CLI/MCP parity
  listNodesCompact,
  analyzeVariableUsage,
  searchWorkflow,
  type WorkflowStructure,
  type GraphConnection,
  type NodeSearchResult,
  type ValidationResult,
  type WorkflowValidationIssue,
  type ValidationWarning,
  type VariableInfo,
  type WorkflowVariableFilters,
  type WorkflowVariableQueryEntry,
  type WorkflowVariableQueryResult,
  // New types for CLI/MCP parity
  type CompactNode,
  type ListNodesOptions,
  type VariableSource,
  type VariableUsage,
  type VariableAnalysis,
  type SearchResult,
  type SearchOptions,
} from "./workflow-query-service.js";

export {
  SYSTEM_OWNER_IDS,
  getCatalogDir,
  isSystemOwner,
  readCatalogEntry,
  readWorkflowCatalog,
  readWorkflowCatalogs,
  catalogByOwnerSlug,
  ownerSlugKey,
  findCatalogEntryBySlug,
  findSystemCatalogEntry,
  systemOwnerForVisibility,
  type SystemOwnerId,
  type WorkflowVisibility,
  type CatalogEntry,
} from "./workflow-catalog.js";

export { upgradeStoredWorkflowDefinitions } from "./workflow-definition-upgrade.js";
export type { StoredDefinitionUpgradeResult } from "./workflow-definition-upgrade.js";

export {
  installCatalogEntry,
  installCatalogEntries,
  planCatalogEntries,
  CatalogReconciliationError,
  CatalogPreflightError,
  formatWorkflowReconciliationNotice,
  resolveWorkflowReconciliation,
  createWorkflowReconciliationStagedArtifact,
  createWorkflowReconciliationStagedArtifactFromConflicts,
  applyWorkflowReconciliationStagedArtifact,
  workflowCatalogDigest,
  workflowReconciliationConflictSetDigest,
  workflowReconciliationStagedArtifactDigest,
  type EntryOutcome,
  type CatalogLoadResult,
  type CatalogLoadDeps,
  type CatalogApplyPlanResult,
  type WorkflowReconciliationDecisionInput,
  type WorkflowReconciliationStagedArtifact,
} from "./workflow-catalog-loader.js";

export {
  managedStateEquals,
  reconcileManagedResource,
  type ManagedResourceState,
  type ReconciliationClassification,
  type ReconciliationDecision,
} from "./managed-resource-reconciler.js";
export {
  installPlaybookCatalog,
  readPlaybookCatalogEntry,
  readPlaybookCatalogs,
  type ManagedPlaybookContent,
  type PlaybookCatalogEntry,
  type PlaybookCatalogInstallResult,
  type PlaybookInstallOutcome,
} from "./playbook-catalog.js";

export {
  publishWorkflowReconciliationBundle,
  loadWorkflowReconciliationBundle,
  readWorkflowReconciliationBundleConflicts,
  readWorkflowReconciliationBundleCandidate,
  chooseWorkflowReconciliationBundleDecision,
  buildWorkflowReconciliationArtifactFromBundle,
  finalizeWorkflowReconciliationBundle,
  markWorkflowReconciliationBundleApplied,
  readWorkflowReconciliationBundleApplied,
  isWorkflowReconciliationBundleApplied,
  applyWorkflowReconciliationBundle,
  cleanupRetiredWorkflowReconciliationBundles,
  workflowReconciliationAgentInstructions,
  withWorkflowReconciliationBundleLock,
  type WorkflowReconciliationBundleManifest,
  type WorkflowReconciliationBundleChoice,
  type WorkflowReconciliationInstructionKind,
  WorkflowReconciliationBundleError,
  type WorkflowReconciliationBundleErrorKind,
  type WorkflowReconciliationAppliedMarker,
} from "./workflow-reconciliation-bundle.js";

export {
  LockService,
  LockNotFoundError,
  LockNotActiveError,
  type CreateLockOptions,
  type CreateLockResult,
  type DeliveredLockResult,
  type LockDeliverySecret,
  type ValidatePinResult,
} from "./lock-service.js";

export {
  ModeFeatureResolver,
  type FeatureResolver,
  type Feature,
  type FeatureContext,
} from "../config/feature-resolver.js";

export { ExecutionRetentionService } from "./execution-retention-service.js";

let featureResolverInstance: FeatureResolver | null = null;
/**
 * Get the FeatureResolver singleton.
 *
 * Defaults to {@link ModeFeatureResolver} (driven by DEPLOYMENT_MODE). A cloud
 * build can override it via {@link setFeatureResolver} before first use.
 */
export function getFeatureResolver(): FeatureResolver {
  if (!featureResolverInstance) {
    featureResolverInstance = new ModeFeatureResolver();
  }
  return featureResolverInstance;
}

/**
 * Override the FeatureResolver implementation (e.g. a cloud per-plan resolver).
 */
export function setFeatureResolver(resolver: FeatureResolver): void {
  featureResolverInstance = resolver;
}

/**
 * Reset the FeatureResolver singleton (test isolation).
 */
export function resetFeatureResolver(): void {
  featureResolverInstance = null;
}

type Database = ReturnType<typeof getDatabase>;
type Validator = NonNullable<ConstructorParameters<typeof WorkflowMutationService>[2]>;

/** Borrow a single root connection. Transactions cannot own an application lifetime. */
export function createApplicationServices(
  db: Database,
  options: {
    baseUrl: string;
    validator: Validator;
    /** Omit to disable access to encrypted settings in this instance. */
    encryption?: SettingsEncryption;
  },
) {
  const { baseUrl, validator } = options;
  if (!baseUrl?.trim() || !validator)
    throw new TypeError("An instance needs its own base URL and validator");
  return assemble(
    db,
    () => baseUrl,
    () => validator,
    (sqlite) => new TokenManager(sqlite),
    options.encryption ?? createSettingsEncryption(() => undefined),
  );
}

function assemble(
  db: Database,
  baseUrl: () => string,
  validator: () => Validator | undefined,
  createTokens: (sqlite: ReturnType<typeof getSqliteInstance>) => TokenManager,
  encryption: SettingsEncryption,
) {
  if (!("$client" in db))
    throw new TypeError("Application services need a root Drizzle connection");
  const sqlite = db.$client as ReturnType<typeof getSqliteInstance>;
  const audit = new AuditRepository(db);
  const users = new UserRepository(db);
  const workflows = new WorkflowRepository(db);
  const executions = new ExecutionRepository(db);
  const globals = new GlobalSettingsRepository(db);
  const authorization = new AuthorizationService(db);
  const playbook = new PlaybookService(new PlaybookRepository(db), audit, authorization, users);
  const globalSettings = new GlobalSettingsService(globals, audit, new RevisionRepository(db));
  let mutation: WorkflowMutationService | undefined;
  let workflow: WorkflowService | undefined;
  let tokens: TokenManager | undefined;
  let sharing: WorkflowSharingService | undefined;
  return {
    db,
    sqlite,
    encryption,
    authorization,
    playbook,
    globalSettings,
    get tokens() {
      return (tokens ??= createTokens(sqlite));
    },
    // The server activates extensions before its first validation, after loading route modules.
    get workflowMutation() {
      return (mutation ??= new WorkflowMutationService(workflows, audit, validator(), playbook));
    },
    get workflow() {
      if (!workflow) {
        const service = new WorkflowService(workflows, audit, users);
        service.setMutationService(this.workflowMutation);
        workflow = service;
      }
      return workflow;
    },
    get workflowSharing() {
      return (sharing ??= new WorkflowSharingService(
        new WorkflowSharingRepository(db),
        workflows,
        audit,
        authorization,
        baseUrl(),
      ));
    },
    execution: new ExecutionService(executions, audit, authorization),
    executionRetention: new ExecutionRetentionService(executions, globalSettings),
    settings: new SettingsService(new SettingsRepository(db, encryption), audit),
    user: new UserService(users, audit, new AccountApprovalRepository(sqlite)),
    mcpText: new McpTextService(globals),
    note: new NoteService(new NoteRepository(db), audit, globalSettings),
    artifact: new ArtifactService(new ArtifactRepository(db), audit, undefined, globalSettings, {
      getUserQuota: (userId) => users.getArtifactQuota(userId),
    }),
    lock: new LockService(new LockRepository(db), audit),
  };
}

export type ApplicationServices = ReturnType<typeof createApplicationServices>;

// Installed application entrypoints retain lazy initialization. A new connection owns new services.
const installed = new WeakMap<Database, ApplicationServices>();
export function getApplicationServices(): ApplicationServices {
  const db = getDatabase();
  let services = installed.get(db);
  if (!services) {
    services = assemble(
      db,
      getBaseUrl,
      () => undefined,
      (sqlite) => TokenManager.getInstance(sqlite),
      installedSettingsEncryption,
    );
    installed.set(db, services);
  }
  return services;
}

export function getPlaybookService(): PlaybookService {
  return getApplicationServices().playbook;
}

export function getAuthorizationService(): AuthorizationService {
  return getApplicationServices().authorization;
}

export function getExecutionRetentionService(): ExecutionRetentionService {
  return getApplicationServices().executionRetention;
}

export function getWorkflowService(): WorkflowService {
  return getApplicationServices().workflow;
}

export function getExecutionService(): ExecutionService {
  return getApplicationServices().execution;
}

export function getSettingsService(): SettingsService {
  return getApplicationServices().settings;
}

export function getGlobalSettingsService(): GlobalSettingsService {
  return getApplicationServices().globalSettings;
}

export function getUserService(): UserService {
  return getApplicationServices().user;
}

export function getMcpTextService(): McpTextService {
  return getApplicationServices().mcpText;
}

export function getNoteService(): NoteService {
  return getApplicationServices().note;
}

export function getArtifactService(): ArtifactService {
  return getApplicationServices().artifact;
}

export function getWorkflowSharingService(): WorkflowSharingService {
  return getApplicationServices().workflowSharing;
}

export function getWorkflowMutationService(): WorkflowMutationService {
  return getApplicationServices().workflowMutation;
}

export function getLockService(): LockService {
  return getApplicationServices().lock;
}

export async function initializeWorkflowValidationCache(): Promise<void> {
  const { sqlite, workflowMutation } = getApplicationServices();
  await withSqliteWrite(() => upgradeStoredWorkflowDefinitions(sqlite), sqlite);
  await workflowMutation.initialize();
}
