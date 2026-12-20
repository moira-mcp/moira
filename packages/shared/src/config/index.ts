/**
 * Centralized Configuration Module
 *
 * ALL environment variables must be accessed through this module.
 * Direct process.env access is forbidden by ESLint rule.
 */

// URL configuration
export {
  getHost,
  getProtocol,
  getBaseUrl,
  getMcpUrl,
  getApiUrl,
  getAuthUrl,
  isProduction,
  validateHostFormat,
  getStaticArtifactsDomain,
  setStaticArtifactsDomain,
  getArtifactUrl,
  resolveArtifactUuidFromHost,
  getContactEmail,
  setContactEmail,
  setHost,
} from "./urls.js";

export { getBrowserOriginAllowlist, isBrowserOriginAllowed } from "./origins.js";

export {
  type BuildInfo,
  formatBuildDescription,
  getBuildInfo,
  getMcpServerVersion,
  setMcpServerVersion,
} from "./build-info.js";

// Environment variables
export {
  // Database
  getDbPath,
  // Workflow catalog
  getWorkflowsDirs,
  // Authentication
  getBetterAuthSecret,
  getGitHubClientId,
  getGitHubClientSecret,
  getCodespaceGitHubAppClientId,
  getCodespaceGitHubAppClientSecret,
  getCodespaceGitHubAppCallbackUrl,
  getCodespaceGitHubAppInstallUrl,
  getCodespaceCredentialVaultKey,
  getCodespaceCredentialVaultKeyVersion,
  getCodespaceResourcePolicy,
  // Telegram
  getTelegramEncryptionKey,
  getTelegramApiTimeout,
  getOverviewStreamRecheckMs,
  // Email
  getBrevoApiKey,
  getSmtpConfig,
  getEmailDeliveryStatus,
  getEmailFrom,
  getEmailFromName,
  isTestRecipientSuppressionEnabled,
  // Server Ports
  getWebBackendPort,
  getMcpPort,
  getMetricsPort,
  // Logging
  getLogLevelEnv,
  getAppPrefix,
  hasPublicationConsentLanding,
  isLogSqlEnabled,
  // Development/Testing
  getNodeEnv,
  isRateLimitDisabled,
  getRateLimitWhitelist,
  getTrustProxy,
  isTestEnvironment,
  // CORS / trusted origins
  getExtraTrustedOrigins,
  getCorsAllowedOrigins,
  // Deployment Mode
  getDeploymentMode,
  isSelfHost,
  isSaas,
  // Load Testing
  getLoadTestSecret,
  isLoadTestAuthEnabled,
  // System Prompt
  getSystemPrompt,
  // Validation (deprecated - happens automatically)
  validateEnvConfig,
} from "./env.js";

export type {
  DeploymentMode,
  EmailDeliveryState,
  EmailDeliveryStatus,
  EmailProviderName,
  SmtpConfig,
} from "./env.js";
export {
  DEPLOYMENT_MODES,
  DEFAULT_DEPLOYMENT_MODE,
  evaluateUnsetModeSafeguard,
  evaluateEmailStartupRequirement,
  UNSET_MODE_PUBLIC_HOST_MESSAGE,
} from "./env.js";

// Self-host first-start secret bootstrap
export {
  getSecretsFilePath,
  loadPersistedSecrets,
  bootstrapSelfHostSecrets,
  type GeneratedSecret,
} from "./secrets-bootstrap.js";

// Proxy trust for client-address resolution (TRUST_PROXY)
export { parseTrustProxy, DEFAULT_TRUST_PROXY, type TrustProxySetting } from "./trust-proxy.js";
