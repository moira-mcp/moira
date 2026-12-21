/**
 * Unified Database Schema
 * All tables: Better Auth + Workflows + Settings
 */

import {
  sqliteTable,
  text,
  integer,
  real,
  primaryKey,
  uniqueIndex,
  index,
  check,
  blob,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { storedTimestampMs } from "./timestamp-sql.js";

// ===== Better Auth Tables =====

export const user = sqliteTable(
  "user",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull().unique(),
    name: text("name"),
    // Handle: unique user identifier for URLs and workflow references (e.g., @john-doe)
    // Format: alphanumeric + hyphen, 4-40 chars, globally unique
    // Derived from email prefix on registration, with collision resolution via random suffix
    handle: text("handle").notNull().unique(),
    emailVerified: integer("emailVerified", { mode: "boolean" }).default(false),
    image: text("image"),
    isAdmin: integer("isAdmin", { mode: "boolean" }).default(false),
    // Independent account-admission decision. null means pending approval.
    approvedAt: text("approvedAt"),
    blocked: integer("blocked", { mode: "boolean" }).default(false),
    blockedAt: text("blockedAt"),
    blockedReason: text("blockedReason"),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Required to break circular type inference for self-referential FK
    blockedBy: text("blockedBy").references((): any => user.id),
    passwordResetRequired: integer("passwordResetRequired", { mode: "boolean" }).default(false),
    passwordResetRequestedAt: text("passwordResetRequestedAt"),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Required to break circular type inference for self-referential FK
    passwordResetRequestedBy: text("passwordResetRequestedBy").references((): any => user.id),
    // Legal consent fields - stored for GDPR compliance proof
    acceptedTermsAt: text("acceptedTermsAt"), // ISO timestamp when Terms of Service accepted
    acceptedNotRussianResidentAt: text("acceptedNotRussianResidentAt"), // ISO timestamp when non-RU resident confirmed
    // Per-user artifact quota overrides (null = use global setting)
    artifactQuotaMb: integer("artifactQuotaMb"), // Max total storage in MB (overrides artifacts.default_quota_mb)
    artifactMaxFiles: integer("artifactMaxFiles"), // Max artifact count (overrides artifacts.default_max_files)
    artifactMaxFileSizeMb: real("artifactMaxFileSizeMb"), // Per-file MiB override; null inherits global
    createdAt: text("createdAt").notNull(),
    updatedAt: text("updatedAt").notNull(),
  },
  (table) => ({
    registrationEpochIdx: index("user_registration_epoch_idx").on(
      storedTimestampMs(table.createdAt),
    ),
  }),
);

export const publicationLink = sqliteTable("publicationLink", {
  id: text("id").primaryKey(),
  campaign: text("campaign").notNull(),
  source: text("source").notNull(),
  publication: text("publication").notNull(),
  language: text("language", { enum: ["en", "ru"] }).notNull(),
});

export const publicationVisit = sqliteTable(
  "publicationVisit",
  {
    id: integer("id").primaryKey(),
    publicationId: text("publicationId")
      .notNull()
      .references(() => publicationLink.id),
    acceptedAt: integer("acceptedAt").notNull(),
    tokenDigest: text("tokenDigest"),
  },
  (table) => ({
    token: uniqueIndex("publication_visit_token_idx")
      .on(table.tokenDigest)
      .where(sql`${table.tokenDigest} IS NOT NULL`),
    expiry: index("publication_visit_expiry_idx")
      .on(table.acceptedAt)
      .where(sql`${table.tokenDigest} IS NOT NULL`),
    period: index("publication_visit_period_idx").on(table.publicationId, table.acceptedAt),
  }),
);

export const publicationRegistration = sqliteTable("publicationRegistration", {
  userId: text("userId")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  publicationId: text("publicationId")
    .notNull()
    .references(() => publicationLink.id),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: text("expiresAt").notNull(),
    token: text("token").notNull().unique(),
    createdAt: text("createdAt").notNull(),
    updatedAt: text("updatedAt").notNull(),
    // Observed provider renewal; initial and unobserved historical sessions remain null.
    refreshedAt: text("refreshedAt"),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    country: text("country"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => ({
    userExpiryActivityIdx: index("session_user_expiry_activity_idx").on(
      table.userId,
      storedTimestampMs(table.expiresAt),
      storedTimestampMs(table.refreshedAt),
    ),
    activityExpiryIdx: index("session_activity_expiry_idx").on(
      storedTimestampMs(table.refreshedAt),
      storedTimestampMs(table.expiresAt),
    ),
  }),
);

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("accountId").notNull(),
  providerId: text("providerId").notNull(),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("accessToken"),
  refreshToken: text("refreshToken"),
  idToken: text("idToken"),
  accessTokenExpiresAt: text("accessTokenExpiresAt"),
  refreshTokenExpiresAt: text("refreshTokenExpiresAt"),
  scope: text("scope"),
  password: text("password"),
  createdAt: text("createdAt").notNull(),
  updatedAt: text("updatedAt").notNull(),
});

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: text("expiresAt").notNull(),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
});

export const oauthClient = sqliteTable("oauthClient", {
  id: text("id").primaryKey(),
  clientId: text("clientId").notNull().unique(),
  clientSecret: text("clientSecret"),
  clientDiscoveryId: text("clientDiscoveryId"),
  disabled: integer("disabled", { mode: "boolean" }),
  skipConsent: integer("skipConsent", { mode: "boolean" }),
  enableEndSession: integer("enableEndSession", { mode: "boolean" }),
  subjectType: text("subjectType"),
  scopes: text("scopes"),
  clientCredentialsScopes: text("clientCredentialsScopes"),
  userId: text("userId").references(() => user.id, { onDelete: "cascade" }),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
  name: text("name"),
  uri: text("uri"),
  icon: text("icon"),
  contacts: text("contacts"),
  tos: text("tos"),
  policy: text("policy"),
  softwareId: text("softwareId"),
  softwareVersion: text("softwareVersion"),
  softwareStatement: text("softwareStatement"),
  redirectUris: text("redirectUris").notNull(),
  postLogoutRedirectUris: text("postLogoutRedirectUris"),
  backchannelLogoutUri: text("backchannelLogoutUri"),
  backchannelLogoutSessionRequired: integer("backchannelLogoutSessionRequired", {
    mode: "boolean",
  }),
  tokenEndpointAuthMethod: text("tokenEndpointAuthMethod"),
  applicationType: text("applicationType"),
  jwks: text("jwks"),
  jwksUri: text("jwksUri"),
  grantTypes: text("grantTypes"),
  responseTypes: text("responseTypes"),
  requirePKCE: integer("requirePKCE", { mode: "boolean" }),
  dpopBoundAccessTokens: integer("dpopBoundAccessTokens", { mode: "boolean" }),
  referenceId: text("referenceId"),
  metadata: text("metadata"),
  legacyAuthMethod: integer("legacyAuthMethod", { mode: "boolean" }).notNull().default(false),
});

export const oauthResource = sqliteTable("oauthResource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("accessTokenTtl"),
  refreshTokenTtl: integer("refreshTokenTtl"),
  signingAlgorithm: text("signingAlgorithm"),
  signingKeyId: text("signingKeyId"),
  allowedScopes: text("allowedScopes"),
  customClaims: text("customClaims"),
  dpopBoundAccessTokensRequired: integer("dpopBoundAccessTokensRequired", { mode: "boolean" }),
  disabled: integer("disabled", { mode: "boolean" }),
  createdAt: text("createdAt"),
  updatedAt: text("updatedAt"),
  policyVersion: integer("policyVersion"),
  metadata: text("metadata"),
});

export const oauthClientResource = sqliteTable("oauthClientResource", {
  id: text("id").primaryKey(),
  clientId: text("clientId")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  resourceId: text("resourceId")
    .notNull()
    .references(() => oauthResource.identifier, { onDelete: "cascade" }),
  metadata: text("metadata"),
  createdAt: text("createdAt"),
});

export const oauthRefreshToken = sqliteTable("oauthRefreshToken", {
  id: text("id").primaryKey(),
  token: text("token").notNull().unique(),
  clientId: text("clientId")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  sessionId: text("sessionId").references(() => session.id, { onDelete: "set null" }),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  referenceId: text("referenceId"),
  authorizationCodeId: text("authorizationCodeId"),
  resources: text("resources"),
  requestedUserInfoClaims: text("requestedUserInfoClaims"),
  expiresAt: text("expiresAt").notNull(),
  createdAt: text("createdAt").notNull(),
  revoked: text("revoked"),
  rotatedAt: text("rotatedAt"),
  rotationReplayResponse: text("rotationReplayResponse"),
  rotationReplayExpiresAt: text("rotationReplayExpiresAt"),
  authTime: text("authTime"),
  confirmation: text("confirmation"),
  scopes: text("scopes").notNull(),
  toolsVersion: text("toolsVersion"),
});

export const oauthAccessToken = sqliteTable("oauthAccessToken", {
  id: text("id").primaryKey(),
  accessToken: text("token").notNull().unique(),
  clientId: text("clientId")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  sessionId: text("sessionId").references(() => session.id, { onDelete: "set null" }),
  userId: text("userId").references(() => user.id, { onDelete: "cascade" }),
  referenceId: text("referenceId"),
  authorizationCodeId: text("authorizationCodeId"),
  resources: text("resources"),
  requestedUserInfoClaims: text("requestedUserInfoClaims"),
  refreshId: text("refreshId").references(() => oauthRefreshToken.id, { onDelete: "cascade" }),
  accessTokenExpiresAt: text("expiresAt").notNull(),
  createdAt: text("createdAt").notNull(),
  revoked: text("revoked"),
  confirmation: text("confirmation"),
  scopes: text("scopes").notNull(),
  toolsVersion: text("toolsVersion"),
});

export const oauthConsent = sqliteTable("oauthConsent", {
  id: text("id").primaryKey(),
  clientId: text("clientId")
    .notNull()
    .references(() => oauthClient.clientId, { onDelete: "cascade" }),
  userId: text("userId").references(() => user.id, { onDelete: "cascade" }),
  referenceId: text("referenceId"),
  resources: text("resources"),
  requestedUserInfoClaims: text("requestedUserInfoClaims"),
  scopes: text("scopes").notNull(),
  createdAt: text("createdAt").notNull(),
  updatedAt: text("updatedAt").notNull(),
});

export const oauthClientAssertion = sqliteTable("oauthClientAssertion", {
  id: text("id").primaryKey(),
  expiresAt: text("expiresAt").notNull(),
});

// ===== Codespace Provider Connections =====

/**
 * Provider-neutral connection metadata. Provider credentials deliberately live
 * in codespaceCredentialVault rather than Better Auth accounts or settings.
 */
export const codespaceConnection = sqliteTable(
  "codespaceConnection",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    externalAccountId: text("externalAccountId").notNull(),
    externalLogin: text("externalLogin").notNull(),
    status: text("status").notNull(),
    // When the installation and repository grants were last read from the provider.
    grantsRefreshedAt: integer("grantsRefreshedAt", { mode: "timestamp_ms" }),
    // Monotonic compare-and-swap version for the complete installation/repository snapshot.
    grantsVersion: integer("grantsVersion").notNull().default(0),
    credentialGeneration: integer("credentialGeneration").notNull().default(1),
    // Authorization epoch changes on explicit grant replacement/revocation, not OAuth refresh.
    authorityGeneration: integer("authorityGeneration").notNull().default(1),
    refreshLeaseId: text("refreshLeaseId"),
    refreshLeaseExpiresAt: integer("refreshLeaseExpiresAt", { mode: "timestamp_ms" }),
    lastErrorCode: text("lastErrorCode"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    userProviderIdx: uniqueIndex("codespace_connection_user_provider_idx").on(
      table.userId,
      table.provider,
    ),
    userIdx: index("codespace_connection_user_idx").on(table.userId),
  }),
);

/** Versioned authenticated ciphertext for one provider connection. */
export const codespaceCredentialVault = sqliteTable("codespaceCredentialVault", {
  connectionId: text("connectionId")
    .primaryKey()
    .references(() => codespaceConnection.id, { onDelete: "cascade" }),
  envelopeVersion: integer("envelopeVersion").notNull(),
  keyVersion: text("keyVersion").notNull(),
  iv: text("iv").notNull(),
  authTag: text("authTag").notNull(),
  ciphertext: text("ciphertext").notNull(),
  generation: integer("generation").notNull(),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Exact encrypted credentials retained only while provider revocation is
 * pending. A separate row prevents credential replacement from destroying the
 * capability needed to retry a failed remote revoke.
 */
export const codespaceCredentialRevocation = sqliteTable(
  "codespaceCredentialRevocation",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    credentialKind: text("credentialKind").notNull().default("parent"),
    state: text("state").notNull().default("dispose_pending"),
    requestId: text("requestId"),
    scopeMetadata: text("scopeMetadata"),
    envelopeVersion: integer("envelopeVersion").notNull(),
    keyVersion: text("keyVersion").notNull(),
    iv: text("iv").notNull(),
    authTag: text("authTag").notNull(),
    ciphertext: text("ciphertext").notNull(),
    generation: integer("generation").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    userProviderIdx: index("codespace_credential_revocation_user_provider_idx").on(
      table.userId,
      table.provider,
    ),
    scopedRequestIdx: uniqueIndex("codespace_scoped_credential_request_idx")
      .on(table.userId, table.provider, table.requestId)
      .where(sql`${table.credentialKind} = 'scoped'`),
  }),
);

/** Browser-only, single-use GitHub authorization state stored as a digest. */
export const codespaceAuthorizationState = sqliteTable(
  "codespaceAuthorizationState",
  {
    stateHash: text("stateHash").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionTokenHash: text("sessionTokenHash").notNull(),
    provider: text("provider").notNull(),
    redirectPath: text("redirectPath").notNull(),
    intent: text("intent").notNull().default("connect"),
    expectedConnectionId: text("expectedConnectionId"),
    expectedGeneration: integer("expectedGeneration"),
    expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
    consumedAt: integer("consumedAt", { mode: "timestamp_ms" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    userExpiresIdx: index("codespace_authorization_state_user_expires_idx").on(
      table.userId,
      table.expiresAt,
    ),
  }),
);

/** GitHub App installation selected for a connection. */
export const codespaceConnectionInstallation = sqliteTable(
  "codespaceConnectionInstallation",
  {
    connectionId: text("connectionId")
      .notNull()
      .references(() => codespaceConnection.id, { onDelete: "cascade" }),
    externalInstallationId: text("externalInstallationId").notNull(),
    repositorySelection: text("repositorySelection").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.connectionId, table.externalInstallationId] }),
  }),
);

/** Repository grants observed through the selected GitHub App installation. */
export const codespaceConnectionRepository = sqliteTable(
  "codespaceConnectionRepository",
  {
    connectionId: text("connectionId")
      .notNull()
      .references(() => codespaceConnection.id, { onDelete: "cascade" }),
    externalInstallationId: text("externalInstallationId").notNull(),
    externalRepositoryId: text("externalRepositoryId").notNull(),
    fullName: text("fullName").notNull(),
    private: integer("private", { mode: "boolean" }).notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.connectionId, table.externalRepositoryId] }),
    connectionIdx: index("codespace_connection_repository_connection_idx").on(table.connectionId),
  }),
);

/** Immutable Local route; physical state and results belong to the assigned owner. */
export const localResourceIdentity = sqliteTable(
  "localResourceIdentity",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id),
    connectionId: text("connectionId")
      .notNull()
      .references(() => codespaceConnection.id),
    authorizationGeneration: integer("authorizationGeneration").notNull(),
    repositoryId: text("repositoryId").notNull(),
    repositoryFullName: text("repositoryFullName").notNull(),
    requestedRef: text("requestedRef").notNull(),
    operationMarker: text("operationMarker").notNull(),
    routeGeneration: integer("routeGeneration").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    retiredAt: integer("retiredAt", { mode: "timestamp_ms" }),
    retiredGeneration: integer("retiredGeneration"),
    retiredRequestId: text("retiredRequestId"),
  },
  (table) => ({
    markerIdx: uniqueIndex("local_resource_operation_marker_idx").on(table.operationMarker),
    ownerIdx: index("local_resource_owner_idx").on(table.userId),
    retirement: check(
      "local_resource_retirement",
      sql`(${table.retiredAt} IS NULL AND ${table.retiredGeneration} IS NULL AND ${table.retiredRequestId} IS NULL) OR (${table.retiredAt} IS NOT NULL AND ${table.retiredGeneration} IS NOT NULL AND ${table.retiredGeneration}>0)`,
    ),
  }),
);

/** Minimal GitHub identity, controller assignment and persistent billable ownership. */
export const githubResourceIdentity = sqliteTable("githubResourceIdentity", {
  id: text("id").primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => user.id),
  connectionId: text("connectionId")
    .notNull()
    .references(() => codespaceConnection.id),
  authorizationGeneration: integer("authorizationGeneration").notNull(),
  repositoryId: text("repositoryId").notNull(),
  repositoryFullName: text("repositoryFullName").notNull(),
  requestedRef: text("requestedRef").notNull(),
  devcontainerPath: text("devcontainerPath"),
  operationMarker: text("operationMarker").notNull().unique(),
  providerResourceName: text("providerResourceName").unique(),
  externalOwnerId: text("externalOwnerId").notNull(),
  billableOwnerId: text("billableOwnerId").notNull(),
  deviceId: text("deviceId"),
  deviceGeneration: integer("deviceGeneration"),
  deviceConnectionId: text("deviceConnectionId"),
  generation: integer("generation").notNull(),
  retirement: text("retirement").notNull(),
  revokedAt: integer("revokedAt"),
  createdAt: integer("createdAt").notNull(),
});
/** Digest-only boot renewal authority for one controller-proved root/release. */
export const githubWorkspaceRenewal = sqliteTable("githubWorkspaceRenewal", {
  resourceId: text("resourceId")
    .primaryKey()
    .references(() => githubResourceIdentity.id),
  userId: text("userId")
    .notNull()
    .references(() => user.id),
  credentialDigest: text("credentialDigest").notNull().unique(),
  resourceGeneration: integer("resourceGeneration").notNull(),
  authorizationGeneration: integer("authorizationGeneration").notNull(),
  root: text("root").notNull(),
  rootDevice: text("rootDevice").notNull(),
  rootInode: text("rootInode").notNull(),
  release: text("release").notNull(),
  enrollmentRequestId: text("enrollmentRequestId").notNull(),
  enrollmentDigest: text("enrollmentDigest").notNull(),
  currentRequestId: text("currentRequestId"),
  currentEnvironmentIdentity: text("currentEnvironmentIdentity"),
});

/** The one current outbound workspace credential; clear credentials never enter SQL. */
export const workspaceAgentCredential = sqliteTable("workspaceAgentCredential", {
  resourceId: text("resourceId").primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  credentialDigest: text("credentialDigest").notNull().unique(),
  resourceGeneration: integer("resourceGeneration").notNull(),
  authorizationGeneration: integer("authorizationGeneration").notNull(),
  environmentIdentity: text("environmentIdentity").notNull(),
  expiresAt: integer("expiresAt", { mode: "timestamp_ms" }),
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
});

/** Paired device identity and revocable routing authority; operational policy is owner-held. */
export const codespaceLocalDevice = sqliteTable(
  "codespaceLocalDevice",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    connectionId: text("connectionId")
      .notNull()
      .references(() => codespaceConnection.id),
    label: text("label").notNull(),
    generation: integer("generation").notNull().default(1),
    status: text("status").notNull(),
    credentialDigest: text("credentialDigest").notNull().unique(),
    lastSeenAt: integer("lastSeenAt"),
    createdAt: integer("createdAt").notNull(),
    updatedAt: integer("updatedAt").notNull(),
  },
  (table) => ({
    ownerIdx: index("codespace_local_device_owner_idx").on(table.userId, table.status),
  }),
);
export const codespaceLocalPairing = sqliteTable(
  "codespaceLocalPairing",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenDigest: text("tokenDigest").notNull().unique(),
    deviceId: text("deviceId").references(() => codespaceLocalDevice.id),
    revision: integer("revision").notNull().default(1),
    confirmedAt: integer("confirmedAt"),
    expiresAt: integer("expiresAt").notNull(),
    createdAt: integer("createdAt").notNull(),
  },
  (table) => ({
    ownerExpiryIdx: index("codespace_local_pairing_owner_expiry_idx").on(
      table.userId,
      table.expiresAt,
    ),
  }),
);
/** A private GitHub repository create can be unknown before any VM exists. */
export const codespaceRepositoryRequest = sqliteTable(
  "codespaceRepositoryRequest",
  {
    requestId: text("requestId").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    deviceId: text("deviceId")
      .notNull()
      .references(() => codespaceLocalDevice.id),
    deviceGeneration: integer("deviceGeneration").notNull(),
    localConnectionId: text("localConnectionId").notNull(),
    githubConnectionId: text("githubConnectionId").notNull(),
    githubUserId: text("githubUserId").notNull(),
    owner: text("owner").notNull(),
    credentialGeneration: integer("credentialGeneration").notNull(),
    repositoryName: text("repositoryName").notNull(),
    installationId: text("installationId").notNull(),
    fingerprint: text("fingerprint").notNull(),
    delegation: text("delegation").notNull(),
    marker: text("marker").notNull(),
    admissionRequestId: text("admissionRequestId").notNull().unique(),
    state: text("state").notNull(),
    repositoryId: text("repositoryId"),
    fullName: text("fullName"),
    installationVerified: integer("installationVerified").notNull().default(0),
    reservationHeld: integer("reservationHeld").notNull().default(1),
    claimId: text("claimId"),
    claimExpiresAt: integer("claimExpiresAt"),
    errorCode: text("errorCode"),
    createdAt: integer("createdAt").notNull(),
    updatedAt: integer("updatedAt").notNull(),
  },
  (table) => ({
    deviceCapacityIdx: index("codespace_repository_request_device_capacity_idx").on(
      table.deviceId,
      table.reservationHeld,
    ),
    ownerNameIdx: index("codespace_repository_request_owner_name_idx").on(
      table.userId,
      table.githubUserId,
      table.repositoryName,
    ),
  }),
);
export const codespaceLocalResourceBinding = sqliteTable(
  "codespaceLocalResourceBinding",
  {
    resourceId: text("resourceId")
      .primaryKey()
      .references(() => localResourceIdentity.id, { onDelete: "cascade" }),
    userId: text("userId")
      .notNull()
      .references(() => user.id),
    deviceId: text("deviceId")
      .notNull()
      .references(() => codespaceLocalDevice.id),
    deviceGeneration: integer("deviceGeneration").notNull(),
    repositoryId: text("repositoryId").notNull(),
    profileId: text("profileId").notNull(),
    revokedAt: integer("revokedAt"),
  },
  (table) => ({
    deviceIdx: index("codespace_local_binding_device_idx").on(
      table.deviceId,
      table.deviceGeneration,
    ),
  }),
);

// ===== MCP Moira Workflow Tables =====

export const workflow = sqliteTable(
  "workflow",
  {
    // UUID primary key - auto-generated, never user-controlled
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Slug: user-facing identifier for URLs and references (e.g., my-workflow)
    // Format: alphanumeric + hyphen, 4-80 chars, unique per user
    // Global reference: handle/slug (e.g., john-doe/my-workflow)
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"), // Extracted from graph.metadata.description for SQL search
    version: text("version").notNull(),
    graph: text("graph").notNull(), // JSON
    visibility: text("visibility").default("private"), // 'private' | 'public'
    deleted: integer("deleted", { mode: "boolean" }).default(false),
    deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
    deletedBy: text("deletedBy").references(() => user.id),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    // Definition revision: advanced by every write of `graph` (repository save and
    // reconciliation apply). Clients save against it with `expectedRevision`.
    revision: integer("revision").notNull().default(0),
    // Validation cache columns (Issue #463)
    // null = unknown (not yet validated), true = valid, false = invalid
    isValid: integer("isValid", { mode: "boolean" }),
    // JSON array of validation error messages (empty array or null if valid)
    validationErrors: text("validationErrors"),
    // Timestamp when validation was last performed
    validatedAt: integer("validatedAt", { mode: "timestamp_ms" }),
  },
  (table) => ({
    // Unique constraint: each user can only have one workflow with a given slug
    userSlugIdx: uniqueIndex("workflow_user_slug_idx").on(table.userId, table.slug),
  }),
);

/** Last upstream state observed for a bundled workflow. */
export const managedWorkflowBaseline = sqliteTable(
  "managedWorkflowBaseline",
  {
    ownerId: text("ownerId").notNull(),
    slug: text("slug").notNull(),
    state: text("state").notNull(),
    sourceVersion: text("sourceVersion"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.ownerId, table.slug] }),
  }),
);

/** Durable, MCP-visible evidence for an unresolved bundled-workflow merge. */
export const workflowReconciliationConflict = sqliteTable(
  "workflowReconciliationConflict",
  {
    ownerId: text("ownerId").notNull(),
    slug: text("slug").notNull(),
    currentWorkflowId: text("currentWorkflowId"),
    currentWorkflowSlug: text("currentWorkflowSlug"),
    previousManagedSlug: text("previousManagedSlug"),
    classification: text("classification").notNull(),
    previousState: text("previousState"),
    currentState: text("currentState").notNull(),
    incomingState: text("incomingState").notNull(),
    instruction: text("instruction").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.ownerId, table.slug] }),
  }),
);

/** Bounded evidence for the last accepted resolution of a managed workflow. */
export const workflowReconciliationResolution = sqliteTable(
  "workflowReconciliationResolution",
  {
    ownerId: text("ownerId").notNull(),
    slug: text("slug").notNull(),
    incomingDigest: text("incomingDigest").notNull(),
    resultDigest: text("resultDigest").notNull(),
    selection: text("selection").notNull(),
    merged: integer("merged", { mode: "boolean" }).notNull(),
    rationale: text("rationale").notNull(),
    residualDelta: text("residualDelta").notNull(),
    actorId: text("actorId"),
    source: text("source").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.ownerId, table.slug] }),
  }),
);

export const workflowExecution = sqliteTable(
  "workflowExecution",
  {
    executionId: text("executionId").primaryKey(),
    workflowId: text("workflowId")
      .notNull()
      .references(() => workflow.id, { onDelete: "cascade" }),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    state: text("state").notNull(), // 'running' | 'completed' (simplified from 4 to 2 statuses, Issue #386)
    currentNodeId: text("currentNodeId"),
    waitingForInputNodeId: text("waitingForInputNodeId"),
    context: text("context").notNull(), // JSON
    error: text("error"), // DEPRECATED: kept for migration, use errors array instead
    errors: text("errors"), // JSON array of ExecutionError (Issue #386)
    note: text("note"), // Arbitrary execution note (max 500 chars), independent of task identity
    taskIdentity: text("taskIdentity"), // JSON ExecutionTaskIdentity; null before a task is named
    tags: text("tags").notNull().default("[]"), // JSON array of execution tags
    tagsChangeId: text("tagsChangeId"), // Distinguishes edits that restore an earlier set
    parentExecutionId: text("parentExecutionId"), // Links to parent execution for continuation
    revision: integer("revision").notNull().default(0), // Workflow-step generation
    reminders: text("reminders").notNull().default("[]"), // JSON ExecutionReminder[]
    visits: text("visits").notNull().default("[]"), // JSON ExecutionVisit[]: the append-only route log
    // Paused on a step the workflow marks as waiting for a person (`humanGate`); set by the engine
    gateWaiting: integer("gateWaiting", { mode: "boolean" }).notNull().default(false),
    // JSON ExecutionAwaitingUser: the agent's open question (`session await-user`), null when none
    awaitingUser: text("awaitingUser"),
    workflowVersion: text("workflowVersion"), // metadata.version of the definition the run started on
    // Epoch ms of meaningful visit, completion or title activity; see execution-activity.ts
    lastActivityAt: integer("lastActivityAt"),
    // How many journal entries are refusals (countRefusals over `errors`)
    refusalCount: integer("refusalCount").notNull().default(0),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }),
    completedAt: integer("completedAt", { mode: "timestamp_ms" }),
    stopReason: text("stopReason"),
  },
  (table) => ({
    userStateActivityIdx: index("workflow_execution_user_state_activity_idx").on(
      table.userId,
      table.state,
      table.lastActivityAt,
    ),
    parentIdx: index("workflow_execution_parent_idx").on(table.parentExecutionId),
    userCreatedIdx: index("execution_user_created_idx").on(table.userId, table.createdAt),
    workflowCreatedIdx: index("execution_workflow_created_idx").on(
      table.workflowId,
      table.createdAt,
    ),
    stateCreatedIdx: index("execution_state_created_idx").on(table.state, table.createdAt),
    createdIdx: index("execution_created_idx").on(table.createdAt),
  }),
);

/**
 * The change feed of execution rows (see execution-change.ts): every write of a run records one event
 * here in its own transaction; readers follow `seq`. No foreign key — a `deleted` event outlives its
 * run. Kept for a fixed 24 hours.
 */
export const executionChange = sqliteTable(
  "executionChange",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    executionId: text("executionId").notNull(),
    userId: text("userId").notNull(),
    kind: text("kind").notNull(), // created | activity | status | lock | meta | deleted
    at: integer("at").notNull(), // epoch ms
  },
  (table) => ({
    userSeqIdx: index("execution_change_user_seq_idx").on(table.userId, table.seq),
    atIdx: index("execution_change_at_idx").on(table.at),
  }),
);

/**
 * Notifications that a run waits for its person. A row is written in the same transaction that puts
 * the run into the wait, keyed by the wait (`gate:<visit seq>` or `agent:<question id>`) and kind, so
 * a repeated or rolled-back transition never sends twice or for nothing. The MCP server's sender is
 * the only process that delivers them and records the result here.
 */
export const executionNotification = sqliteTable(
  "executionNotification",
  {
    id: text("id").primaryKey(),
    executionId: text("executionId")
      .notNull()
      .references(() => workflowExecution.executionId, { onDelete: "cascade" }),
    userId: text("userId").notNull(),
    waitKey: text("waitKey").notNull(), // gate:<visit seq> | agent:<question id>
    kind: text("kind").notNull(), // first | remind
    state: text("state").notNull(), // pending | sent | superseded
    notBefore: integer("notBefore").notNull(), // epoch ms; the sender holds the row until then
    createdAt: integer("createdAt").notNull(),
    sentAt: integer("sentAt"),
    deliveryStatus: text("deliveryStatus"), // delivered | partial | no_configured_channels | all_failed
    deliveredChannels: text("deliveredChannels"), // JSON string[] of channel ids that took it
  },
  (table) => ({
    waitIdx: uniqueIndex("execution_notification_wait_idx").on(
      table.executionId,
      table.waitKey,
      table.kind,
    ),
    pendingIdx: index("execution_notification_pending_idx").on(table.state, table.notBefore),
  }),
);

/** Durable replay and ownership state for state-changing MCP workflow operations. */
export const executionMutationAttempt = sqliteTable(
  "executionMutationAttempt",
  {
    attemptId: text("attemptId").primaryKey(),
    operation: text("operation").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    executionId: text("executionId").references(() => workflowExecution.executionId, {
      onDelete: "cascade",
    }),
    reservedExecutionId: text("reservedExecutionId"),
    executionRevision: integer("executionRevision"),
    nodeId: text("nodeId"),
    workflowId: text("workflowId").notNull(),
    workflowVersion: text("workflowVersion").notNull(),
    workflowDigest: text("workflowDigest").notNull(),
    // Step attempts only: digest of the paused run's continuation surface. Nullable because start
    // attempts have none, and because a step attempt written before this column existed has none —
    // a null never matches a computed digest, so such an attempt is treated as stale.
    continuationDigest: text("continuationDigest"),
    // The fact map that digest is computed from, so a mismatch can name which facts differ.
    continuationFacts: text("continuationFacts"),
    requestPayload: text("requestPayload"),
    inputFingerprint: text("inputFingerprint"),
    state: text("state").notNull(),
    ownerId: text("ownerId"),
    fence: integer("fence").notNull().default(0),
    heartbeatAt: integer("heartbeatAt", { mode: "timestamp_ms" }),
    leaseExpiresAt: integer("leaseExpiresAt", { mode: "timestamp_ms" }),
    response: text("response"),
    nextAttemptId: text("nextAttemptId"),
    expiresAt: integer("expiresAt", { mode: "timestamp_ms" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
    completedAt: integer("completedAt", { mode: "timestamp_ms" }),
  },
  (table) => ({
    executionStateIdx: index("attempt_execution_state_idx").on(
      table.executionId,
      table.state,
      table.createdAt,
    ),
    userOperationStateIdx: index("attempt_user_operation_state_idx").on(
      table.userId,
      table.operation,
      table.state,
      table.createdAt,
    ),
    leaseIdx: index("attempt_state_lease_idx").on(table.state, table.leaseExpiresAt),
    cleanupIdx: index("attempt_operation_completed_idx").on(table.operation, table.completedAt),
    reservedExecutionIdx: uniqueIndex("attempt_reserved_execution_idx").on(
      table.reservedExecutionId,
    ),
    currentStepIdx: uniqueIndex("attempt_current_step_idx")
      .on(table.executionId)
      .where(
        sql`${table.operation} = 'step' AND ${table.state} IN ('presented', 'executing', 'outcome_unknown')`,
      ),
  }),
);

// ===== Universal Settings System =====

export const settingDefinition = sqliteTable("settingDefinition", {
  key: text("key").primaryKey(), // telegram.bot_token, codespaces.idle_timeout_minutes, etc
  type: text("type").notNull(), // 'string' | 'number' | 'boolean' | 'json' | 'encrypted'
  category: text("category").notNull(), // 'telegram' | 'profile' | 'ui' | 'system'
  label: text("label").notNull(), // Display name for UI
  description: text("description"), // Help text
  defaultValue: text("defaultValue"), // Default if not set
  required: integer("required", { mode: "boolean" }).default(false),
  validation: text("validation"), // JSON Schema for value validation
  adminOnly: integer("adminOnly", { mode: "boolean" }).default(false), // Admin-editable only
  protected: integer("protected", { mode: "boolean" }).default(false), // Cannot be deleted via UI/API
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
});

export const userSettingValue = sqliteTable(
  "userSettingValue",
  {
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    settingKey: text("settingKey")
      .notNull()
      .references(() => settingDefinition.key, { onDelete: "cascade" }),
    value: text("value").notNull(), // Stored as text, typed on read based on definition
    encrypted: integer("encrypted", { mode: "boolean" }).default(false), // Flag for encrypted values
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.settingKey] }),
  }),
);

// ===== Email Log Table =====

export const emailLog = sqliteTable("emailLog", {
  id: text("id").primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // 'verification' | 'password_reset' | 'notification'
  to: text("to").notNull(),
  subject: text("subject").notNull(),
  messageId: text("messageId").notNull(),
  status: text("status").notNull(), // 'sent' | 'failed'
  error: text("error"),
  createdAt: text("createdAt").notNull(),
});

// ===== Audit Log Table =====

export const auditLog = sqliteTable(
  "auditLog",
  {
    id: text("id").primaryKey(),
    userId: text("userId").references(() => user.id, { onDelete: "cascade" }),
    action: text("action").notNull(), // 'auth:login', 'workflow:create', 'execution:start', etc
    resource: text("resource"), // 'workflow', 'execution', 'user', etc
    resourceId: text("resourceId"), // ID of the affected resource
    source: text("source"), // 'mcp' | 'web' | 'api' | 'system' - where the action originated
    ip: text("ip"),
    country: text("country"),
    userAgent: text("userAgent"),
    metadata: text("metadata"), // JSON for additional context
    changes: text("changes"), // JSON array: [{field, oldValue, newValue}]
    // Optional durable idempotency key. Null keeps ordinary audit events append-only.
    dedupeKey: text("dedupeKey"),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    dedupeKeyIdx: uniqueIndex("audit_log_dedupe_key_idx").on(table.dedupeKey),
    userCreatedIdx: index("audit_user_created_idx").on(table.userId, table.createdAt),
    resourceActionCreatedIdx: index("audit_resource_action_created_idx").on(
      table.resourceId,
      table.action,
      table.createdAt,
    ),
    createdIdx: index("audit_created_idx").on(table.createdAt),
  }),
);

/** Receipt and redacted discovery metadata for attachments sent by the server. */
export const cloudDelivery = sqliteTable(
  "cloudDelivery",
  {
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    requestId: text("requestId").notNull(),
    inputDigest: text("inputDigest").notNull(),
    createdAt: integer("createdAt").notNull(),
    description: text("description").notNull(),
    receipt: text("receipt").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.requestId] })],
);

// ===== Workflow File Tokens =====
// Temporary tokens for file upload/download
// Used by web-backend and mcp-server for file transfers

export const workflowTokens = sqliteTable("workflow_tokens", {
  token: text("token").primaryKey(),
  workflowId: text("workflow_id"), // null for upload (workflow doesn't exist yet)
  executionId: text("execution_id").references(() => workflowExecution.executionId, {
    onDelete: "cascade",
  }),
  nodeId: text("node_id"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // 'upload' | 'download' | 'materialize'
  workflowVersion: text("workflow_version"),
  executionRevision: integer("execution_revision"),
  optionsJson: text("options_json"),
  materializeTar: blob("materialize_tar", { mode: "buffer" }),
  claimId: text("claim_id"),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  used: integer("used", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

// ===== Notes System Tables =====
// User notes for persistent storage between workflow executions
// Versioned content with size tracking and quota enforcement

export const note = sqliteTable(
  "note",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    key: text("key").notNull(), // Unique key per user (alphanumeric, underscore, hyphen)
    tags: text("tags"), // JSON array of strings
    size: integer("size").notNull().default(0), // Current version size in bytes
    currentVersion: integer("currentVersion").notNull().default(1), // Latest version number
    deleted: integer("deleted", { mode: "boolean" }).default(false),
    deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
    deletedBy: text("deletedBy").references(() => user.id),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    // Unique constraint: each user can only have one note with a given key
    userKeyIdx: uniqueIndex("note_user_key_idx").on(table.userId, table.key),
  }),
);

// ===== Playbooks =====
// Named, reusable behaviour text an author references from workflow nodes. Content lives in the
// shared revision store; this table holds only the playbook's identity and its access metadata.

export const playbook = sqliteTable(
  "playbook",
  {
    id: text("id").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Machine name a workflow node references. Stable and unique per owner.
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    visibility: text("visibility").notNull().default("private"), // 'private' | 'public'
    // Latest revision number in the shared revision store.
    currentRevision: integer("currentRevision").notNull().default(1),
    size: integer("size").notNull().default(0), // Current content size in bytes
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    // One playbook per owner and machine name, so a node's reference resolves to exactly one.
    ownerSlugIdx: uniqueIndex("playbook_owner_slug_idx").on(table.userId, table.slug),
  }),
);

/**
 * Last upstream state observed for a bundled playbook.
 *
 * The three-way reconciliation of the bundled playbook catalog compares this state, the stored
 * playbook and the catalog file; without it a local edit and an upstream change could not be told
 * apart.
 */
export const managedPlaybookBaseline = sqliteTable(
  "managedPlaybookBaseline",
  {
    ownerId: text("ownerId").notNull(),
    slug: text("slug").notNull(),
    state: text("state").notNull(), // JSON ManagedResourceState of the playbook
    sourceVersion: text("sourceVersion"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.ownerId, table.slug] }),
  }),
);

// ===== Shared Revision Store =====
// One history for every versioned entity in the product. Notes, global settings and playbooks all
// keep their content revisions here instead of each owning a private history table.
//
// The reference to the owning row is deliberately untyped and carries no foreign key: the store
// serves entities that live in different tables, and a per-entity constraint would reintroduce the
// coupling this table removes. Owners delete their own history when the entity is removed.

/** Immutable complete payloads shared only by revisions of the same entity. */
export const revisionPayload = sqliteTable(
  "revisionPayload",
  {
    id: text("id").primaryKey(),
    entityType: text("entityType").notNull(),
    entityId: text("entityId").notNull(),
    digest: text("digest").notNull(),
    codec: text("codec").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
    decodedSize: integer("decodedSize").notNull(),
    preview: blob("preview", { mode: "buffer" }).notNull(),
  },
  (table) => ({
    contentIdx: uniqueIndex("revision_payload_content_idx").on(
      table.entityType,
      table.entityId,
      table.digest,
    ),
  }),
);

export const entityRevision = sqliteTable(
  "entityRevision",
  {
    id: text("id").primaryKey(),
    // Kind of the owning entity, e.g. "note", "global-setting", "playbook".
    entityType: text("entityType").notNull(),
    // Identity of the owning row inside that kind.
    entityId: text("entityId").notNull(),
    // Revision number, starting at 1 and increasing by one per append.
    revision: integer("revision").notNull(),
    // Null records a revision in which the entity had no content at all, which is different from
    // an empty string: a global setting with no value falls back to its default, an empty one
    // does not.
    content: text("content"),
    payloadId: text("payloadId").references(() => revisionPayload.id),
    size: integer("size").notNull(), // Content size in bytes
    // Who wrote the revision; null when the writer is the system or the account is gone.
    authorId: text("authorId").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    // Each entity holds one row per revision number.
    entityRevisionIdx: uniqueIndex("entity_revision_idx").on(
      table.entityType,
      table.entityId,
      table.revision,
    ),
    payloadIdx: index("entity_revision_payload_idx").on(table.payloadId),
  }),
);

// ===== Global Settings Table (Admin Only) =====
// System-wide settings not tied to any user
// Only admins can view and modify
// Metadata stored in table for dynamic UI generation

/**
 * Values of settings declared by extension manifests.
 *
 * A separate table on purpose. `userSettingValue.settingKey` is a foreign key into
 * `settingDefinition`, and an extension's definition never enters the database — it lives in the
 * manifest and disappears with the bundle. There is deliberately no foreign key here: removing an
 * extension must leave the values an administrator entered, so that reinstalling it restores a
 * working state instead of an empty form.
 */
export const extensionSettingValue = sqliteTable(
  "extensionSettingValue",
  {
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    settingKey: text("settingKey").notNull(),
    value: text("value").notNull(),
    encrypted: integer("encrypted", { mode: "boolean" }).notNull().default(false),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.settingKey] }),
  }),
);

export const globalSetting = sqliteTable("globalSetting", {
  key: text("key").primaryKey(),
  value: text("value"), // Nullable - set default in migration
  type: text("type").notNull(), // 'string' | 'text' | 'number' | 'boolean'
  label: text("label").notNull(), // Display label for UI
  description: text("description"), // Help text for UI
  category: text("category").notNull().default("general"), // Grouping for UI
  sortOrder: integer("sortOrder").notNull().default(0), // Display order within category
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
  updatedBy: text("updatedBy").references(() => user.id), // Admin who last modified
});

// ===== Static Artifacts System Tables =====
// User-uploaded HTML artifacts for public hosting
// UUID-based URLs for security, with branding injection and XSS isolation

export const artifact = sqliteTable("artifact", {
  id: text("id").primaryKey(), // Internal UUID
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  uuid: text("uuid").notNull().unique(), // Public URL identifier
  name: text("name").notNull(), // User-provided display name
  content: text("content").notNull(), // HTML content
  size: integer("size").notNull(), // Size in bytes
  mimeType: text("mimeType").notNull().default("text/html"), // MIME type
  executionId: text("executionId").references(() => workflowExecution.executionId, {
    onDelete: "set null",
  }), // Optional link to workflow execution for history
  expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(), // TTL expiration
  deleted: integer("deleted", { mode: "boolean" }).default(false),
  deletedAt: integer("deletedAt", { mode: "timestamp_ms" }),
  deletedBy: text("deletedBy").references(() => user.id),
  // Abuse handling: viewer reports
  reportCount: integer("reportCount").notNull().default(0), // Number of abuse reports received
  lastReportedAt: integer("lastReportedAt", { mode: "timestamp_ms" }), // Most recent report time
  // Abuse handling: admin takedown (separate from user soft-delete)
  takenDown: integer("takenDown", { mode: "boolean" }).notNull().default(false),
  takenDownAt: integer("takenDownAt", { mode: "timestamp_ms" }),
  takenDownBy: text("takenDownBy").references(() => user.id),
  takenDownReason: text("takenDownReason"),
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
});

// One-time tokens for artifact upload via HTTP API
export const artifactToken = sqliteTable("artifactToken", {
  token: text("token").primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // 'upload' only for now
  expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
  used: integer("used", { mode: "boolean" }).default(false),
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
});

// ===== Workflow Sharing Tables =====
// One-time invite links for sharing private workflows with specific users
// Two-table design: invites (one-time tokens) and access (granted permissions)

/**
 * Workflow Invites - One-time shareable links
 * Token is cryptographically random, URL-safe, 32 chars
 * Expires after 7 days, single use (usedBy populated on use)
 */
export const workflowInvite = sqliteTable(
  "workflowInvite",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflowId")
      .notNull()
      .references(() => workflow.id, { onDelete: "cascade" }),
    createdBy: text("createdBy")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(), // URL-safe random token, globally unique
    expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("usedAt", { mode: "timestamp_ms" }), // null = not used
    usedBy: text("usedBy").references(() => user.id, { onDelete: "set null" }), // Who used the invite
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    // Index on workflowId for efficient list queries
    workflowIdIdx: index("workflow_invite_workflowId_idx").on(table.workflowId),
  }),
);

/**
 * Access Grant - an explicit permission for one subject on one resource.
 *
 * Generalizes what used to be workflow-only sharing: the same row shape now grants access to a
 * workflow, an execution, a note, an artifact or a playbook, so a new shareable entity does not
 * bring another table and another set of rules with it.
 *
 * Exactly one of `userId` and `groupId` is set. Group grants are part of the model; no product
 * path creates them yet, and an empty group table changes no decision.
 */
export const accessGrant = sqliteTable(
  "accessGrant",
  {
    id: text("id").primaryKey(),
    // Kind of the resource, matching the authorization policy's resource types.
    resourceType: text("resourceType").notNull(),
    resourceId: text("resourceId").notNull(),
    userId: text("userId").references(() => user.id, { onDelete: "cascade" }),
    groupId: text("groupId").references(() => principalGroup.id, { onDelete: "cascade" }),
    // "use" reads and acts; "edit" additionally changes the resource.
    level: text("level").notNull().default("use"),
    grantedBy: text("grantedBy")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    inviteId: text("inviteId").references(() => workflowInvite.id, { onDelete: "set null" }),
    grantedAt: integer("grantedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    // One grant per subject and resource. The two indexes are partial on purpose: SQLite treats
    // NULLs as distinct in a unique index, so a single index over both subject columns would let
    // the same user be granted the same resource twice.
    userResourceIdx: uniqueIndex("access_grant_user_resource_idx")
      .on(table.resourceType, table.resourceId, table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
    groupResourceIdx: uniqueIndex("access_grant_group_resource_idx")
      .on(table.resourceType, table.resourceId, table.groupId)
      .where(sql`${table.groupId} IS NOT NULL`),
    subjectIdx: index("access_grant_subject_idx").on(table.userId, table.resourceType),
  }),
);

/**
 * A named set of users, addressable by a grant.
 *
 * Modelled now so that access decisions have a place for team membership from the start. No
 * user-facing path creates groups or memberships in this version.
 */
export const principalGroup = sqliteTable("principalGroup", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  createdBy: text("createdBy")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
});

export const principalGroupMember = sqliteTable(
  "principalGroupMember",
  {
    groupId: text("groupId")
      .notNull()
      .references(() => principalGroup.id, { onDelete: "cascade" }),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // "member" belongs to the group; "manager" may change its membership.
    role: text("role").notNull().default("member"),
    addedAt: integer("addedAt", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.groupId, table.userId] }),
  }),
);

// ===== API Token Tables =====

export const apiToken = sqliteTable(
  "apiToken",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    tokenPrefix: text("tokenPrefix").notNull(),
    tokenHash: text("tokenHash").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scopes: text("scopes"),
    toolsVersion: text("toolsVersion"),
    expiresAt: text("expiresAt"),
    lastUsedAt: text("lastUsedAt"),
    createdAt: text("createdAt").notNull(),
    revokedAt: text("revokedAt"),
  },
  (table) => ({
    tokenHashIdx: uniqueIndex("apiToken_tokenHash_idx").on(table.tokenHash),
    userIdIdx: index("apiToken_userId_idx").on(table.userId),
    expiresAtIdx: index("apiToken_expiresAt_idx").on(table.expiresAt),
  }),
);

// ===== Execution Lock Tables =====

/**
 * Execution Lock - PIN-based lock for workflow execution gates
 * Simple block/unblock gate with a hashed PIN and internal delivery states
 */
export const executionLock = sqliteTable(
  "executionLock",
  {
    id: text("id").primaryKey(),
    executionId: text("executionId")
      .notNull()
      .references(() => workflowExecution.executionId, { onDelete: "cascade" }),
    nodeId: text("nodeId").notNull(),
    reason: text("reason").notNull(),
    lockedBy: text("lockedBy")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    pin: text("pin").notNull(),
    status: text("status").notNull().default("active"), // pending_delivery | active | unlocked | delivery_failed
    createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
    unlockedAt: integer("unlockedAt", { mode: "timestamp_ms" }),
  },
  (table) => ({
    executionIdx: index("execution_lock_execution_idx").on(table.executionId),
    statusIdx: index("execution_lock_status_idx").on(table.status),
  }),
);
