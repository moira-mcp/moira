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
import { ServiceContainer, type Registrations } from "./container.js";
export { ServiceContainer, type Registrations } from "./container.js";
import { ExecutionAttemptRepository } from "../database/repositories/execution-attempt-repository.js";
import { ExtensionSettingsRepository } from "../database/repositories/extension-settings-repository.js";
import { AuditRepository, type AuditStore } from "../database/repositories/audit-repository.js";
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

export interface ApplicationServices extends ApplicationDependencies {
  readonly sqlite: ReturnType<typeof getSqliteInstance>;
}

function sqliteOf(db: Database) {
  if (!("$client" in db))
    throw new TypeError("Application services need a root Drizzle connection");
  return db.$client as ReturnType<typeof getSqliteInstance>;
}

export function applicationBaseUrl(baseUrl: string): string {
  const url = baseUrl.trim().replace(/\/+$/, "");
  if (!url) throw new TypeError("An instance needs its own base URL and validator");
  return url;
}

export interface ApplicationDependencies {
  db: Database;
  baseUrl: string;
  validator: Validator | undefined;
  encryption: SettingsEncryption;
  audit: AuditStore;
  users: UserRepository;
  workflows: WorkflowRepository;
  executions: ExecutionRepository;
  attempts: ExecutionAttemptRepository;
  settingsRepository: SettingsRepository;
  extensionSettings: ExtensionSettingsRepository;
  globals: GlobalSettingsRepository;
  authorization: AuthorizationService;
  playbook: PlaybookService;
  globalSettings: GlobalSettingsService;
  tokens: TokenManager;
  workflowMutation: WorkflowMutationService;
  workflow: WorkflowService;
  workflowSharing: WorkflowSharingService;
  execution: ExecutionService;
  executionRetention: ExecutionRetentionService;
  settings: SettingsService;
  user: UserService;
  mcpText: McpTextService;
  note: NoteService;
  artifact: ArtifactService;
  lock: LockService;
}

export function requiredService(name: string): never {
  throw new Error("Missing Moira dependency: " + name);
}

/** The same registrations are used by embedded and installed applications. */
export const applicationRegistrations: Registrations<ApplicationDependencies> = {
  db: () => requiredService("db"),
  baseUrl: () => requiredService("baseUrl"),
  validator: () => requiredService("validator"),
  encryption: () => createSettingsEncryption(() => undefined),
  audit: ({ db }) => new AuditRepository(db),
  users: ({ db }) => new UserRepository(db),
  workflows: ({ db, authorization }) => new WorkflowRepository(db, authorization),
  executions: ({ db }) => new ExecutionRepository(db),
  attempts: ({ db }) => new ExecutionAttemptRepository(sqliteOf(db)),
  settingsRepository: ({ db, encryption }) => new SettingsRepository(db, encryption),
  extensionSettings: ({ db, encryption, audit }) =>
    new ExtensionSettingsRepository(db, encryption, audit),
  globals: ({ db }) => new GlobalSettingsRepository(db),
  authorization: ({ db }) => new AuthorizationService(db),
  playbook: ({ db, audit, authorization, users }) =>
    new PlaybookService(new PlaybookRepository(db), audit, authorization, users),
  globalSettings: ({ db, globals, audit }) =>
    new GlobalSettingsService(globals, audit, new RevisionRepository(db)),
  tokens: ({ db }, onClose) => {
    const store = new TokenManager(sqliteOf(db));
    onClose(() => store.stopCleanup());
    return store;
  },
  workflowMutation: ({ workflows, audit, validator, playbook }) =>
    new WorkflowMutationService(workflows, audit, validator, playbook),
  workflow: ({ workflows, audit, users, workflowMutation }) => {
    const service = new WorkflowService(workflows, audit, users);
    service.setMutationService(workflowMutation);
    return service;
  },
  workflowSharing: ({ db, workflows, audit, authorization, baseUrl }) =>
    new WorkflowSharingService(
      new WorkflowSharingRepository(db),
      workflows,
      audit,
      authorization,
      applicationBaseUrl(baseUrl),
    ),
  execution: ({ executions, audit, authorization }) =>
    new ExecutionService(executions, audit, authorization),
  executionRetention: ({ executions, globalSettings }) =>
    new ExecutionRetentionService(executions, globalSettings),
  settings: ({ settingsRepository, audit }) => new SettingsService(settingsRepository, audit),
  user: ({ users, audit, db }) =>
    new UserService(users, audit, new AccountApprovalRepository(sqliteOf(db), audit)),
  mcpText: ({ globals }) => new McpTextService(globals),
  note: ({ db, audit, globalSettings }) =>
    new NoteService(new NoteRepository(db), audit, globalSettings),
  artifact: ({ db, audit, globalSettings, users }) =>
    new ArtifactService(new ArtifactRepository(db), audit, undefined, globalSettings, {
      getUserQuota: (userId) => users.getArtifactQuota(userId),
    }),
  lock: ({ db, audit }) => new LockService(new LockRepository(db), audit),
};

/** Keep lazy services scoped to the application surface, even in a larger composition. */
export function applicationView(services: Readonly<ApplicationDependencies>): ApplicationServices {
  const view = Object.create(null);
  for (const key of Object.keys(applicationRegistrations) as (keyof ApplicationDependencies)[]) {
    Object.defineProperty(view, key, { enumerable: true, get: () => services[key] });
  }
  // Reject a transaction handle before lending the services to callers.
  view.sqlite = sqliteOf(services.db);
  return Object.freeze(view);
}

export function createApplicationServices(
  db: Database,
  options: {
    baseUrl: string;
    validator: Validator;
    encryption?: SettingsEncryption;
  },
): ApplicationServices {
  if (!options.baseUrl?.trim() || !options.validator)
    throw new TypeError("An instance needs its own base URL and validator");
  const container = new ServiceContainer<
    ApplicationDependencies & { services: ApplicationServices }
  >({
    ...applicationRegistrations,
    services: applicationView,
  });
  container
    .register("db", db)
    .register("baseUrl", options.baseUrl)
    .register("validator", options.validator);
  if (options.encryption) container.register("encryption", options.encryption);
  return container.resolve("services");
}

const installed = new WeakMap<Database, ApplicationServices>();
export function getApplicationServices(): ApplicationServices {
  const db = getDatabase();
  let services = installed.get(db);
  if (!services) {
    const container = new ServiceContainer<
      ApplicationDependencies & { services: ApplicationServices }
    >({
      ...applicationRegistrations,
      baseUrl: getBaseUrl,
      validator: () => undefined,
      tokens: ({ db }) => TokenManager.getInstance(sqliteOf(db)),
      services: applicationView,
    });
    container.register("db", db).register("encryption", installedSettingsEncryption);
    services = container.resolve("services");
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
