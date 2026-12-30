/**
 * Better Auth configuration for MCP Moira
 */

import { betterAuth } from "better-auth";
import { parseCookies } from "better-auth/cookies";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, APIError, getSessionFromCtx, isAPIError } from "better-auth/api";
import { oauthProvider } from "@better-auth/oauth-provider";
import { createAuthEndpoint } from "better-auth/api";
import { oauthTokenDigest } from "./oauth-token.js";
import { normalizeOAuthRequest } from "./oauth-request.js";
import { timingSafeEqual } from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import geoip from "geoip-lite";
import type { ServiceLogger } from "../logging/logger.js";
import { createLogger } from "../logging/logger.js";
import { getAuthConnection, withAuthTransaction, getDatabase } from "../database/connection.js";
import { withSqliteWrite } from "../database/sqlite-write.js";
import { getAuthKysely } from "./sqlite-dialect.js";
import { getEmailDeliveryStatus, sendEmail } from "../email/index.js";
import { AuditRepository } from "../database/repositories/audit-repository.js";
import { PublicationRepository } from "../database/repositories/publication-repository.js";
import { logAuditEventDirect } from "../logging/audit-logger.js";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { AuditAction } from "../audit/actions.js";
import {
  user,
  session,
  oauthAccessToken,
  oauthRefreshToken,
  oauthClient,
} from "../database/schema.js";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { getBaseUrl, getAuthUrl, getMcpUrl, isProduction } from "../config/urls.js";
import { CLIENT_IP_HEADER, clientIpFromHeaders } from "../http/client-ip.js";
import {
  getAppPrefix,
  getBetterAuthSecret,
  getGitHubClientId,
  getGitHubClientSecret,
  getGoogleClientId,
  getGoogleClientSecret,
  getLoadTestSecret,
  isLoadTestAuthEnabled,
  getExtraTrustedOrigins,
} from "../config/env.js";
import { getFeatureResolver } from "../services/index.js";
import { ACCOUNT_APPROVAL_REQUIRED_CODE, getAccountAccessDenial } from "./account-admission.js";
import { generateHandleFromEmail, generateRandomHandleSuffix } from "../validation/slug-handle.js";
import { storedTimestampMs } from "../database/timestamp-sql.js";

const logger = createLogger({ component: "BetterAuth" });

export function publicationCookieName(): string {
  return isProduction() ? "__Host-moira-publication" : "moira-publication";
}

export interface SuccessfulRegistration {
  id: string;
  name: string | null;
  email: string;
  createdAt: number;
}

export interface AuthRegistrationOptions {
  onSuccessfulRegistration?: (registration: SuccessfulRegistration) => void | Promise<void>;
}

interface RegistrationCapture {
  candidateId?: string;
  mailFailed: boolean;
  consumed: boolean;
  result?: {
    path: string;
    userId?: string;
    sessionId?: string;
    returnedUserId?: string;
    refused: boolean;
    redirect?: string;
  };
}

// Auth hooks receive cloned contexts; the envelope belongs to one HTTP handler invocation.
const registrationCapture = new AsyncLocalStorage<RegistrationCapture>();

function registrationPath(path: string): boolean {
  return (
    path === "/sign-up/email" || path === "/sign-in/social" || /^\/callback\/[^/]+$/.test(path)
  );
}

function registrationResultObserver(): BetterAuthPlugin {
  return {
    id: "moira-registration-result",
    hooks: {
      after: [
        {
          matcher: (ctx) => !!registrationCapture.getStore() && registrationPath(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            const capture = registrationCapture.getStore();
            if (!capture || capture.consumed) return;
            const returned = ctx.context.returned;
            const session = ctx.context.newSession;
            const resultUser =
              returned && typeof returned === "object" && "user" in returned
                ? (returned as { user?: { id?: unknown } }).user
                : undefined;
            capture.result = {
              path: ctx.path,
              userId: session?.user.id,
              sessionId: session?.session.id,
              returnedUserId: typeof resultUser?.id === "string" ? resultUser.id : undefined,
              refused: isAPIError(returned) && returned.statusCode >= 400,
              redirect:
                isAPIError(returned) && returned.statusCode === 302
                  ? (new Headers(returned.headers).get("location") ?? undefined)
                  : undefined,
            };
          }),
        },
      ],
    },
  };
}

async function confirmedRegistration(
  capture: RegistrationCapture,
  response: Response,
  request: Request,
): Promise<SuccessfulRegistration | null> {
  const result = capture.result;
  if (
    capture.mailFailed ||
    !capture.candidateId ||
    !result ||
    result.refused ||
    result.userId !== capture.candidateId ||
    !result.sessionId ||
    (!response.ok && response.status !== 302)
  )
    return null;

  if (result.redirect) {
    const location = response.headers.get("location");
    if (!location || location !== result.redirect) return null;
    const redirect = new URL(location, request.url);
    if (redirect.searchParams.has("error") || redirect.searchParams.has("error_description"))
      return null;
  } else {
    if (!response.ok || result.path.startsWith("/callback/")) return null;
    const body = (await response.clone().json()) as { user?: { id?: unknown } };
    if (result.returnedUserId !== capture.candidateId || body?.user?.id !== capture.candidateId)
      return null;
  }

  const [account] = await getDatabase()
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      createdAt: storedTimestampMs(user.createdAt),
    })
    .from(user)
    .where(eq(user.id, capture.candidateId))
    .limit(1);
  if (!account || account.createdAt === null) return null;
  return { ...account, createdAt: account.createdAt };
}

function assertRealEmailDelivery(): void {
  const status = getEmailDeliveryStatus();
  if (status.state !== "real") {
    logger.warn("Real email delivery is unavailable", {
      state: status.state,
      provider: status.provider,
      reason: status.reason,
    });
    throw new APIError("BAD_REQUEST", {
      message: "Email delivery is unavailable. Contact your administrator for account recovery.",
      code: "EMAIL_DELIVERY_UNAVAILABLE",
    });
  }
}

// Load testing domain - users with this domain can bypass email verification
// when X-Load-Test header matches LOAD_TEST_SECRET
const LOAD_TEST_DOMAIN = "load-testing-noverify.local";

// These configured Better Auth endpoints establish identity or are authorized
// by a one-time token, not by an existing browser session. An incidental pending
// cookie must not turn signup, login, email verification, or password recovery
// into an approval-gated capability. All unlisted paths remain denied by default.
const PUBLIC_ACCOUNT_LIFECYCLE_PATHS = new Set([
  "/sign-up/email",
  "/sign-in/email",
  "/sign-in/social",
  "/request-password-reset",
  "/reset-password",
  "/verify-email",
  "/send-verification-email",
  "/get-session",
  "/sign-out",
  // Target ownership remains enforced by Better Auth's authoritative session middleware.
  "/revoke-session",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/oauth2/register",
  "/ok",
  "/error",
]);

const EMAIL_DELIVERY_PATHS = new Set(["/request-password-reset", "/send-verification-email"]);

function isPublicAccountLifecyclePath(path: string): boolean {
  return (
    PUBLIC_ACCOUNT_LIFECYCLE_PATHS.has(path) ||
    /^\/callback\/[^/]+$/.test(path) ||
    /^\/reset-password\/[^/]+$/.test(path)
  );
}

/** Enforce persisted owner state before an MCP OAuth credential is consumed or disclosed. */
async function assertMcpOAuthAccountAccess(userId: string): Promise<void> {
  const [userData] = await getDatabase()
    .select({
      approvedAt: user.approvedAt,
      blocked: user.blocked,
      blockedReason: user.blockedReason,
      emailVerified: user.emailVerified,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  const denial = getAccountAccessDenial(
    {
      userId,
      approvedAt: userData?.approvedAt,
      blocked: !!userData?.blocked,
      emailVerified: !!userData?.emailVerified,
    },
    { requireEmailVerified: true },
  );
  if (denial === "blocked") {
    const reason = userData?.blockedReason ? `: ${userData.blockedReason}` : "";
    throw new APIError("FORBIDDEN", {
      message: `Account is blocked${reason}`,
      code: "ACCOUNT_BLOCKED",
    });
  }
  if (denial === "approval") {
    throw new APIError("FORBIDDEN", {
      message: "Account is awaiting administrator approval",
      code: ACCOUNT_APPROVAL_REQUIRED_CODE,
    });
  }
  if (denial === "email-verification") {
    throw new APIError("FORBIDDEN", {
      message: "Email verification required before authorizing applications",
      code: "EMAIL_NOT_VERIFIED",
    });
  }
}

interface McpTokenRefreshHookContext {
  path: string;
  method: string;
  body?: unknown;
  context: { returned?: unknown };
}

async function getReturnedOAuthAccessToken(returned: unknown): Promise<string | null> {
  let body = returned;
  if (returned instanceof Response) {
    if (!returned.ok) return null;
    body = await returned.clone().json();
  }
  if (!body || typeof body !== "object") return null;
  const accessToken = (body as { access_token?: unknown }).access_token;
  return typeof accessToken === "string" && accessToken.length > 0 ? accessToken : null;
}

/** Preserve catalog acceptance when Better Auth rotates an OAuth credential on refresh. */
async function inheritMcpCatalogRevisionOnRefresh(ctx: McpTokenRefreshHookContext): Promise<void> {
  if (ctx.path !== "/oauth2/token" || ctx.method !== "POST") return;
  const body =
    ctx.body && typeof ctx.body === "object"
      ? (ctx.body as { grant_type?: unknown; refresh_token?: unknown })
      : undefined;
  if (body?.grant_type !== "refresh_token" || typeof body.refresh_token !== "string") return;

  const successorAccessToken = await getReturnedOAuthAccessToken(ctx.context.returned);
  if (!successorAccessToken) return;

  const db = getDatabase();
  const [predecessor] = await db
    .select({
      userId: oauthRefreshToken.userId,
      clientId: oauthRefreshToken.clientId,
      toolsVersion: oauthRefreshToken.toolsVersion,
    })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, oauthTokenDigest(body.refresh_token)))
    .limit(1);
  if (!predecessor) {
    throw new APIError("INTERNAL_SERVER_ERROR", {
      message: "OAuth refresh predecessor disappeared before catalog state was inherited",
    });
  }

  const updated = await withSqliteWrite(() =>
    db
      .update(oauthAccessToken)
      .set({ toolsVersion: predecessor.toolsVersion })
      .where(
        and(
          eq(oauthAccessToken.accessToken, oauthTokenDigest(successorAccessToken)),
          eq(oauthAccessToken.userId, predecessor.userId),
          eq(oauthAccessToken.clientId, predecessor.clientId),
        ),
      )
      .returning({ id: oauthAccessToken.id })
      .all(),
  );
  if (updated.length !== 1) {
    throw new APIError("INTERNAL_SERVER_ERROR", {
      message: "OAuth refresh successor was not uniquely available for catalog state inheritance",
    });
  }
}

/**
 * Check if request is valid load test request
 * @param email - User email from request
 * @param headers - Request headers
 * @returns true if valid load test request
 */
function isValidLoadTestRequest(
  email: string | undefined,
  headers: Headers | null | undefined,
): boolean {
  if (!email || !isLoadTestAuthEnabled()) {
    return false;
  }

  // Must use load test domain
  if (!email.endsWith(`@${LOAD_TEST_DOMAIN}`)) {
    return false;
  }

  // Must have valid X-Load-Test header
  const loadTestHeader = headers?.get("x-load-test");
  const loadTestSecret = getLoadTestSecret();

  if (!loadTestHeader || !loadTestSecret) {
    return false;
  }

  // Constant-time comparison to prevent timing attacks
  try {
    return timingSafeEqual(Buffer.from(loadTestHeader), Buffer.from(loadTestSecret));
  } catch {
    // timingSafeEqual throws if lengths differ
    return false;
  }
}

/** Login and consent stay on the public SPA. Moira uses revocable, database-backed opaque tokens. */
export function buildMcpPluginOptions() {
  const prefix = getAppPrefix();
  const resource = getMcpUrl();
  return {
    loginPage: `${prefix}/oauth/authorize`,
    consentPage: `${prefix}/oauth/consent`,
    disableJwtPlugin: true,
    allowDynamicClientRegistration: true,
    clientRegistrationDefaultApplicationType: "infer" as const,
    allowUnauthenticatedClientRegistration: true,
    scopes: ["openid", "profile", "email", "offline_access"],
    clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access"],
    resources: [resource],
    clientRegistrationDefaultResources: [resource],
    grantTypes: ["authorization_code", "refresh_token"] as (
      "authorization_code" | "refresh_token"
    )[],
    refreshTokenReuseInterval: 0,
    refreshTokenExpiresIn: 7 * 24 * 60 * 60,
  };
}

export async function findMcpOAuthCredential(bearer: string) {
  const db = getDatabase();
  const [row] = await db
    .select({
      id: oauthAccessToken.id,
      toolsVersion: oauthAccessToken.toolsVersion,
      userId: oauthAccessToken.userId,
      clientId: oauthAccessToken.clientId,
      clientName: oauthClient.name,
      email: user.email,
      scopes: oauthAccessToken.scopes,
      resources: oauthAccessToken.resources,
      accessTokenExpiresAt: oauthAccessToken.accessTokenExpiresAt,
    })
    .from(oauthAccessToken)
    .innerJoin(user, eq(oauthAccessToken.userId, user.id))
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
    .leftJoin(session, eq(session.id, oauthAccessToken.sessionId))
    .where(
      and(
        eq(oauthAccessToken.accessToken, oauthTokenDigest(bearer)),
        isNull(oauthAccessToken.revoked),
        isNull(oauthAccessToken.confirmation),
        or(isNull(oauthClient.disabled), eq(oauthClient.disabled, false)),
        sql`julianday(${oauthAccessToken.accessTokenExpiresAt}) > julianday('now')`,
        or(
          isNull(oauthAccessToken.sessionId),
          sql`julianday(${session.expiresAt}) > julianday('now')`,
        ),
      ),
    )
    .limit(1);
  if (
    !row?.userId ||
    !row.resources ||
    !(JSON.parse(row.resources) as string[]).includes(getMcpUrl())
  )
    return null;
  return { ...row, userId: row.userId };
}

/** Wrap the native provider write only for this consent request. */
function auditConsentWrites(
  adapter: DBAdapter,
  headers?: Headers,
): Pick<DBAdapter, "create" | "update"> {
  async function record(model: string, result: unknown, action: AuditAction) {
    if (model !== "oauthConsent" || !result || typeof result !== "object") return;
    const consent = result as { id: string; userId: string; clientId: string; scopes: string[] };
    const ip = clientIpFromHeaders(headers);
    const geo = ip ? geoip.lookup(ip) : null;
    await logAuditEventDirect(new AuditRepository(getDatabase()), {
      action,
      resource: "oauth_consent",
      resourceId: consent.id,
      userId: consent.userId,
      metadata: { clientId: consent.clientId, scopes: consent.scopes.join(" ") },
      ip,
      country: geo?.country,
      userAgent: headers?.get("user-agent") ?? undefined,
    });
  }
  return {
    create: async <T extends Record<string, unknown>, R = T>(
      input: Parameters<typeof adapter.create<T, R>>[0],
    ) => {
      const row = await adapter.create<T, R>(input);
      await record(input.model, row, AuditAction.OAUTH_CONSENT_GRANT);
      return row;
    },
    update: async <T>(input: Parameters<DBAdapter["update"]>[0]) => {
      const row = await adapter.update<T>(input);
      await record(input.model, row, AuditAction.OAUTH_CONSENT_UPDATE);
      return row;
    },
  };
}

/** The legacy MCP resource API reads the same opaque rows issued and revoked by the provider. */
function mcpResourceSession(): BetterAuthPlugin {
  return {
    id: "moira-mcp-resource-session",
    endpoints: {
      getMcpSession: createAuthEndpoint(
        "/mcp/get-session",
        { method: "GET", requireHeaders: true },
        async (ctx) => {
          const bearer = /^Bearer ([^\s]+)$/i.exec(ctx.headers.get("authorization") ?? "")?.[1];
          if (!bearer)
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_TOKEN",
              message: "OAuth bearer required",
            });
          const row = await findMcpOAuthCredential(bearer);
          if (!row)
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_TOKEN",
              message: "Invalid or expired OAuth credential",
            });
          await assertMcpOAuthAccountAccess(row.userId);
          return ctx.json({
            id: row.id,
            userId: row.userId,
            email: row.email,
            clientId: row.clientId,
            accessToken: bearer,
            accessTokenExpiresAt: row.accessTokenExpiresAt,
            scopes: (JSON.parse(row.scopes) as string[]).join(" "),
          });
        },
      ),
    },
  };
}

// Base configuration (shared between services)
// Note: baseURL must include basePath for correct URL generation in emails
const buildBaseConfig = () => ({
  secret: getBetterAuthSecret(),

  baseURL: getAuthUrl(),

  // Additional user fields
  user: {
    additionalFields: {
      // Handle: unique user identifier for URLs and workflow references
      // Format: alphanumeric + hyphen, 4-40 chars, globally unique
      // Auto-generated from email prefix on registration
      handle: {
        type: "string" as const,
        required: false, // Set to false because Better Auth validates before databaseHooks runs
        input: false, // Not user-provided during sign-up - generated in databaseHooks.user.create.before
      },
      // Legal consent fields (GDPR compliance)
      acceptedTermsAt: {
        type: "string" as const,
        required: false, // Will be validated in hooks, not by Better Auth
        input: true, // Allow setting during sign-up
      },
      acceptedNotRussianResidentAt: {
        type: "string" as const,
        required: false,
        input: true,
      },
      approvedAt: {
        type: "string" as const,
        required: false,
        input: false,
      },
    },
  },

  advanced: {
    useSecureCookies: isProduction(),
    // Session addresses come from the header web-backend writes from the trusted-proxy req.ip
    ipAddress: {
      ipAddressHeaders: [CLIENT_IP_HEADER],
    },
  },

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false, // Session created immediately; emailVerified check in app middleware
    autoSignIn: true,
    minPasswordLength: 6,
    maxPasswordLength: 128,
    sendResetPassword: async ({
      user,
      url,
    }: {
      user: { id: string; email?: string };
      url: string;
    }) => {
      assertRealEmailDelivery();
      if (!user.email) {
        throw new APIError("BAD_REQUEST", {
          message: "Email address is required for password reset delivery",
          code: "EMAIL_REQUIRED",
        });
      }
      await sendEmail(user.id, "password_reset", {
        to: user.email,
        subject: "Reset your password - MCP Moira",
        text: `Click the link to reset your password: ${url}\n\nThis link will expire in 1 hour.\n\nIf you didn't request this, please ignore this email.`,
        html: `
          <h2>Reset Your Password</h2>
          <p>Click the button below to reset your password:</p>
          <p><a href="${url}" style="display:inline-block;padding:12px 24px;background:#3b82f6;color:white;text-decoration:none;border-radius:6px;">Reset Password</a></p>
          <p>Or copy this link: ${url}</p>
          <p><small>This link will expire in 1 hour. If you didn't request this, please ignore this email.</small></p>
        `,
      });
    },
  },

  emailVerification: {
    // saas sends a verification email on sign-up; self-host does not (no mail
    // server is assumed). Evaluated at config build — mode is fixed per process.
    sendOnSignUp: getFeatureResolver().isEnabled("verificationEmailOnSignup"),
    autoSignInAfterVerification: true, // Auto sign-in when user clicks verification link
    sendVerificationEmail: async ({
      user,
      url,
    }: {
      user: { id: string; email?: string };
      url: string;
    }) => {
      try {
        assertRealEmailDelivery();
        if (!user.email) {
          throw new APIError("BAD_REQUEST", {
            message: "Email address is required for verification delivery",
            code: "EMAIL_REQUIRED",
          });
        }
        // Fix callbackURL to go to /app instead of / (landing page)
        // Better Auth uses callbackURL=/ by default when not specified by client
        let fixedUrl = url;
        if (url.includes("callbackURL=%2F") || url.includes("callbackURL=/")) {
          fixedUrl = url
            .replace(/callbackURL=%2F(&|$)/, "callbackURL=%2Fapp$1")
            .replace(/callbackURL=\/(&|$)/, "callbackURL=/app$1");
        }
        await sendEmail(user.id, "verification", {
          to: user.email,
          subject: "Verify your email - MCP Moira",
          text: `Click the link to verify your email: ${fixedUrl}\n\nIf you didn't create an account, please ignore this email.`,
          html: `
          <h2>Verify Your Email</h2>
          <p>Click the button below to verify your email address:</p>
          <p><a href="${fixedUrl}" style="display:inline-block;padding:12px 24px;background:#10b981;color:white;text-decoration:none;border-radius:6px;">Verify Email</a></p>
          <p>Or copy this link: ${fixedUrl}</p>
          <p><small>If you didn't create an account, please ignore this email.</small></p>
        `,
        });
      } catch (error) {
        const capture = registrationCapture.getStore();
        if (capture && !capture.consumed) capture.mailFailed = true;
        throw error;
      }
    },
  },

  // Social providers for OAuth. Gated by the socialLogin feature (off in
  // self-host, on in saas) AND by env-var presence — both must hold.
  socialProviders: {
    github: {
      clientId: getGitHubClientId() || "",
      clientSecret: getGitHubClientSecret() || "",
      enabled: getFeatureResolver().isEnabled("socialLogin") && !!getGitHubClientId(),
    },
    google: {
      clientId: getGoogleClientId() || "",
      clientSecret: getGoogleClientSecret() || "",
      enabled: getFeatureResolver().isEnabled("socialLogin") && !!getGoogleClientId(),
    },
  },

  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60, // 1 hour
    additionalFields: {
      refreshedAt: {
        type: "string" as const,
        required: false,
        input: false,
        returned: false,
      },
    },
  },

  trustedOrigins: [getBaseUrl(), ...getExtraTrustedOrigins()],

  rateLimit: {
    enabled: false,
    customRules: {
      "/sign-up/email": false as const,
      "/sign-in/email": false as const,
      "/get-session": false as const,
      "*": false as const,
    },
  },

  plugins: [oauthProvider(buildMcpPluginOptions()), mcpResourceSession()],

  databaseHooks: {
    user: {
      create: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        before: async (userData: any) => {
          // Auto-generate handle from email
          const email = userData.email as string;
          const baseHandle = generateHandleFromEmail(email);

          // Check for collision and add suffix if needed
          const db = getDatabase();
          let handle = baseHandle;
          let attempts = 0;
          const maxAttempts = 10;

          while (attempts < maxAttempts) {
            const [existing] = await db
              .select({ id: user.id })
              .from(user)
              .where(eq(user.handle, handle))
              .limit(1);

            if (!existing) {
              break; // Handle is unique
            }

            // Collision detected - add random suffix
            handle = `${baseHandle}-${generateRandomHandleSuffix()}`;
            attempts++;
          }

          if (attempts >= maxAttempts) {
            logger.error("Failed to generate unique handle after max attempts", { email });
            throw new APIError("INTERNAL_SERVER_ERROR", {
              message: "Failed to generate unique handle. Please try again.",
            });
          }

          logger.info("Generated handle for new user", { email, handle });
          return { data: { ...userData, handle } };
        },
        after: async (createdUser: { id: string }) => {
          const capture = registrationCapture.getStore();
          if (capture && !capture.consumed) capture.candidateId = createdUser.id;
        },
      },
    },
    session: {
      update: {
        before: async (data: { updatedAt?: Date; expiresAt?: Date }) => {
          // Better Auth renewal updates expiry and time together. Creating a session
          // and updating additional fields do not establish a renewal observation.
          if (data.updatedAt instanceof Date && data.expiresAt instanceof Date) {
            return { data: { ...data, refreshedAt: data.updatedAt.toISOString() } };
          }
          return { data };
        },
      },
      create: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        before: async (session: any, ctx: any) => {
          // Check if user is blocked
          const db = getDatabase();
          const [userData] = await db
            .select()
            .from(user)
            .where(eq(user.id, session.userId))
            .limit(1);

          const denial = getAccountAccessDenial({
            userId: session.userId,
            blocked: !!userData?.blocked,
            approvedAt: userData?.approvedAt,
            emailVerified: !!userData?.emailVerified,
          });

          if (denial === "blocked") {
            // Log blocked login attempt
            const auditRepo = new AuditRepository(db);
            const ip = clientIpFromHeaders(ctx.headers);
            const geo = ip ? geoip.lookup(ip) : null;
            const country = geo?.country || undefined;
            const userAgent = ctx.headers?.get("user-agent") || undefined;

            await auditRepo.log({
              userId: session.userId,
              action: AuditAction.AUTH_SIGN_IN,
              resource: "user",
              resourceId: session.userId,
              ip,
              country,
              userAgent,
              metadata: JSON.stringify({
                blocked: true,
                reason: userData.blockedReason || "No reason provided",
              }),
            });

            logger.warn("Blocked user attempted login", {
              userId: session.userId,
              email: userData.email,
            });
            const reason = userData.blockedReason ? `: ${userData.blockedReason}` : "";
            throw new APIError("FORBIDDEN", {
              message: `Account is blocked${reason}`,
            });
          }

          // Extract IP and perform GeoIP lookup
          const ip = clientIpFromHeaders(ctx.headers);
          const geo = ip ? geoip.lookup(ip) : null;
          const country = geo?.country || null;

          // Add country to session data
          return {
            data: {
              ...session,
              country,
            },
          };
        },
      },
    },
    oauthAccessToken: {
      create: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        before: async (token: any, ctx: any) => {
          // Check if user is blocked
          const db = getDatabase();
          const [userData] = await db.select().from(user).where(eq(user.id, token.userId)).limit(1);

          const denial = getAccountAccessDenial(
            {
              userId: token.userId,
              blocked: !!userData?.blocked,
              approvedAt: userData?.approvedAt,
              emailVerified: !!userData?.emailVerified,
            },
            { requireEmailVerified: true },
          );

          if (denial === "blocked") {
            // Log blocked OAuth token creation attempt
            const auditRepo = new AuditRepository(db);
            const ip = clientIpFromHeaders(ctx.headers);
            const geo = ip ? geoip.lookup(ip) : null;
            const country = geo?.country || undefined;
            const userAgent = ctx.headers?.get("user-agent") || undefined;

            await auditRepo.log({
              userId: token.userId,
              action: AuditAction.AUTH_SIGN_IN,
              resource: "oauthAccessToken",
              resourceId: token.userId,
              ip,
              country,
              userAgent,
              metadata: JSON.stringify({
                blocked: true,
                reason: userData.blockedReason || "No reason provided",
                clientId: token.clientId,
              }),
            });

            logger.warn("Blocked user attempted OAuth authorization", {
              userId: token.userId,
              email: userData.email,
              clientId: token.clientId,
            });
            const reason = userData.blockedReason ? `: ${userData.blockedReason}` : "";
            throw new APIError("FORBIDDEN", {
              message: `Account is blocked${reason}`,
            });
          }

          if (denial === "approval") {
            logger.warn("Pending user attempted OAuth token creation", {
              userId: token.userId,
              clientId: token.clientId,
            });
            throw new APIError("FORBIDDEN", {
              message: "Account is awaiting administrator approval",
              code: ACCOUNT_APPROVAL_REQUIRED_CODE,
            });
          }

          // Check email verification - required for OAuth access (saas only).
          // In self-host the email-verification gate is off so an MCP client can
          // authorize without a configured mail server.
          if (denial === "email-verification") {
            logger.warn("Unverified user attempted OAuth authorization", {
              userId: token.userId,
              email: userData?.email,
              clientId: token.clientId,
            });
            throw new APIError("FORBIDDEN", {
              message: "Email verification required before authorizing applications",
            });
          }

          return { data: token };
        },
      },
    },
  },

  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const requestBody =
        ctx.body && typeof ctx.body === "object"
          ? (ctx.body as Record<string, unknown>)
          : undefined;
      const requestEmail = typeof requestBody?.email === "string" ? requestBody.email : undefined;
      if (EMAIL_DELIVERY_PATHS.has(ctx.path)) {
        assertRealEmailDelivery();
      }

      // Registration is deployment-configurable. Self-host enables it together
      // with the independent account-approval gate.
      if (
        ctx.path === "/sign-up/email" &&
        !getFeatureResolver().isEnabled("openRegistration") &&
        !isValidLoadTestRequest(requestEmail, ctx.headers)
      ) {
        throw new APIError("FORBIDDEN", {
          message: "Open registration is disabled. Contact your administrator for an account.",
          code: "REGISTRATION_DISABLED",
        });
      }

      // Better Auth endpoints bypass the Express product middleware. Apply the
      // same persisted account-state boundary to every authenticated endpoint.
      // Public and token-authorized identity lifecycle operations remain
      // independent from an incidental browser session.
      if (!isPublicAccountLifecyclePath(ctx.path)) {
        const session = await getSessionFromCtx(ctx);
        if (session?.user.id) {
          const [userData] = await getDatabase()
            .select({ approvedAt: user.approvedAt, blocked: user.blocked })
            .from(user)
            .where(eq(user.id, session.user.id))
            .limit(1);
          const denial = getAccountAccessDenial({
            userId: session.user.id,
            approvedAt: userData?.approvedAt,
            blocked: !!userData?.blocked,
            emailVerified: true,
          });
          if (denial === "blocked") {
            throw new APIError("FORBIDDEN", {
              message: "Account is blocked",
              code: "ACCOUNT_BLOCKED",
            });
          }
          if (denial === "approval") {
            throw new APIError("FORBIDDEN", {
              message: "Account is awaiting administrator approval",
              code: ACCOUNT_APPROVAL_REQUIRED_CODE,
            });
          }
        }
      }

      if (ctx.path === "/oauth2/userinfo") {
        const bearer = /^Bearer ([^\s]+)$/i.exec(ctx.headers?.get("authorization") ?? "")?.[1];
        if (bearer) {
          const [owner] = await getDatabase()
            .select({ userId: oauthAccessToken.userId })
            .from(oauthAccessToken)
            .where(eq(oauthAccessToken.accessToken, oauthTokenDigest(bearer)))
            .limit(1);
          if (owner?.userId) await assertMcpOAuthAccountAccess(owner.userId);
        }
      }

      // Observe durable writes on this request's adapter. The provider owns consent validation
      // and can either insert or update a grant after validating the signed OAuth query.
      if (ctx.path === "/oauth2/consent" || ctx.path === "/oauth2/update-consent") {
        return {
          context: { context: { adapter: auditConsentWrites(ctx.context.adapter, ctx.headers) } },
        };
      }
      // The MCP plugin writes tokens through its adapter and bypasses
      // databaseHooks.oauthAccessToken. Resolve the owner from the refresh token
      // or authorization code before the plugin consumes either credential.
      if (ctx.path === "/oauth2/token" && ctx.method === "POST") {
        const body = ctx.body as
          { grant_type?: string; refresh_token?: string; code?: string } | undefined;
        let userId: string | undefined;

        if (body?.grant_type === "refresh_token" && body.refresh_token) {
          const [tokenData] = await getDatabase()
            .select({ userId: oauthRefreshToken.userId })
            .from(oauthRefreshToken)
            .where(eq(oauthRefreshToken.token, oauthTokenDigest(body.refresh_token)))
            .limit(1);
          if (!tokenData) {
            throw new APIError("UNAUTHORIZED", {
              message: "OAuth credential has been revoked or is invalid",
              code: "INVALID_TOKEN",
            });
          }
          userId = tokenData.userId;
        } else if (body?.code) {
          const verificationValue = await ctx.context.internalAdapter.findVerificationValue(
            oauthTokenDigest(body.code),
          );
          if (verificationValue) {
            try {
              userId = (JSON.parse(verificationValue.value) as { userId?: string }).userId;
            } catch {
              // The plugin will return its normal invalid-code response.
            }
          }
        }

        if (userId) await assertMcpOAuthAccountAccess(userId);
      }

      // Validate legal consent on sign-up (saas only). In self-host registration
      // does not require terms/residency consent.
      if (ctx.path === "/sign-up/email" && getFeatureResolver().isEnabled("legalConsents")) {
        const { acceptedTermsAt, acceptedNotRussianResidentAt } = requestBody ?? {};

        if (!acceptedTermsAt) {
          throw new APIError("BAD_REQUEST", {
            message: "You must accept the Terms of Service and Privacy Policy to register.",
            code: "TERMS_NOT_ACCEPTED",
          });
        }

        if (!acceptedNotRussianResidentAt) {
          throw new APIError("BAD_REQUEST", {
            message: "You must confirm that you are not a resident of the Russian Federation.",
            code: "RESIDENCY_NOT_CONFIRMED",
          });
        }
      }

      // Handle re-registration of unverified user
      // Instead of "User already exists" error, redirect to resend verification form.
      // Only relevant when the email-verification gate is on (saas); in self-host
      // there is no verification step, so this resend flow is skipped.
      if (
        ctx.path === "/sign-up/email" &&
        requestEmail &&
        getFeatureResolver().isEnabled("emailVerificationGate")
      ) {
        const db = getDatabase();
        const existingUser = await db
          .select({
            id: user.id,
            emailVerified: user.emailVerified,
          })
          .from(user)
          .where(eq(user.email, requestEmail))
          .limit(1);

        if (existingUser.length > 0 && !existingUser[0].emailVerified) {
          // User exists but email not verified - throw special error for frontend
          throw new APIError("BAD_REQUEST", {
            message:
              "Email not verified. Please check your inbox or request a new verification email.",
            code: "EMAIL_NOT_VERIFIED_RESEND",
            cause: { userId: existingUser[0].id, email: requestEmail },
          });
        }
      }
      // Password hashing can yield to unrelated requests. Complete it before SQLite
      // acquires the writer; the native endpoint still validates and commits the account.
      const password = requestBody?.password;
      if (ctx.path === "/sign-up/email" && typeof password === "string") {
        const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
        if (password.length >= minPasswordLength && password.length <= maxPasswordLength) {
          const nativeHash = ctx.context.password.hash;
          const digest = await nativeHash(password);
          return {
            context: {
              context: {
                password: {
                  hash: (value: string) =>
                    value === password ? Promise.resolve(digest) : nativeHash(value),
                },
              },
            },
          };
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/revoke-session") {
        // Session middleware can expire or renew the request cookie before its target
        // handler. A delayed targeted cleanup must not replace another tab's cookie.
        ctx.responseHeaders?.delete("set-cookie");
        ctx.context.responseHeaders?.delete("set-cookie");
      }
      await inheritMcpCatalogRevisionOnRefresh(ctx);
      try {
        const newSession = ctx.context.newSession;
        const auditRepo = new AuditRepository(getDatabase());
        const db = getDatabase();

        // Extract request metadata for audit logging
        const ip = clientIpFromHeaders(ctx.headers);
        const geo = ip ? geoip.lookup(ip) : null;
        const country = geo?.country || undefined;
        const userAgent = ctx.headers?.get("user-agent") || undefined;

        // Auto-verify load test users after sign-up
        // This allows them to immediately use authenticated endpoints
        if (ctx.path === "/sign-up/email" && newSession) {
          const email = newSession.user.email;
          const isLoadTest = isValidLoadTestRequest(email, ctx.headers);

          if (isLoadTest) {
            // Load-test identities are an explicit test-only exception to both
            // verification and approval so existing load suites remain usable.
            await withSqliteWrite(() =>
              db
                .update(user)
                .set({ emailVerified: true, approvedAt: new Date().toISOString() })
                .where(eq(user.id, newSession.user.id))
                .run(),
            );

            logger.info("Load test user auto-verified", {
              userId: newSession.user.id,
              email,
            });
          }
        }

        // Sign-up events
        if (ctx.path.startsWith("/sign-up") && newSession) {
          const email = newSession.user.email;
          const isLoadTest = isValidLoadTestRequest(email, ctx.headers);

          const metadata = JSON.stringify({
            email: newSession.user.email,
            name: newSession.user.name,
            provider: ctx.path.includes("/email") ? "email" : "oauth",
            loadTest: isLoadTest || undefined,
          });
          await auditRepo.log({
            userId: newSession.user.id,
            action: AuditAction.AUTH_SIGN_UP,
            resource: "user",
            resourceId: newSession.user.id,
            ip,
            country,
            userAgent,
            metadata,
          });
          logger.info("Audit: User sign-up", {
            userId: newSession.user.id,
            email: newSession.user.email,
            loadTest: isLoadTest,
          });
        }

        // Sign-in events (email + OAuth)
        if (ctx.path.startsWith("/sign-in") && newSession) {
          const metadata = JSON.stringify({
            provider: ctx.path.includes("/email")
              ? "email"
              : ctx.path.includes("/social")
                ? "oauth"
                : "unknown",
          });
          await auditRepo.log({
            userId: newSession.user.id,
            action: AuditAction.AUTH_SIGN_IN,
            resource: "session",
            resourceId: newSession.session.id,
            ip,
            country,
            userAgent,
            metadata,
          });
          logger.info("Audit: User sign-in", {
            userId: newSession.user.id,
            sessionId: newSession.session.id,
          });
        }

        // Sign-out events
        const revokedCurrentSession =
          ctx.path === "/revoke-session" &&
          (ctx.context.returned as { status?: boolean } | undefined)?.status === true &&
          (ctx.body as { token?: string } | undefined)?.token ===
            ctx.context.session?.session.token;
        if (ctx.path === "/sign-out" || revokedCurrentSession) {
          const session = ctx.context.session;
          if (session) {
            await auditRepo.log({
              userId: session.user.id,
              action: AuditAction.AUTH_SIGN_OUT,
              resource: "session",
              resourceId: session.session.id,
              ip,
              country,
              userAgent,
              metadata: undefined,
            });
            logger.info("Audit: User sign-out", {
              userId: session.user.id,
              sessionId: session.session.id,
            });
          }
        }
      } catch (error) {
        logger.error("Auth audit logging failed", error);
      }
    }),
  },
});

/**
 * Create Better Auth instance with service-specific error logging
 */
export function createAuth(logger: ServiceLogger, registration: AuthRegistrationOptions = {}) {
  const baseConfig = buildBaseConfig();
  const connection = getAuthConnection();
  const ownership: BetterAuthPlugin = {
    id: "moira-auth-transaction-owner",
    init(ctx) {
      const transaction = ctx.adapter.transaction.bind(ctx.adapter);
      ctx.adapter.transaction = (cb) =>
        transaction((tx) => withAuthTransaction(connection, () => cb(tx)));
    },
  };
  const config: BetterAuthOptions = {
    ...baseConfig,
    plugins: [ownership, ...baseConfig.plugins, registrationResultObserver()],
    database: {
      db: getAuthKysely(connection.sqlite),
      type: "sqlite",
      transaction: true,
    },
    logger: {
      disabled: false,
      level: "error",
      log: (level, message, ...args) => {
        const metadata = args.length > 0 ? args[0] : undefined;
        switch (level) {
          case "error":
            logger.error(message, undefined, metadata);
            break;
          case "warn":
            logger.warn(message, metadata);
            break;
          case "info":
            logger.info(message, metadata);
            break;
          case "debug":
            logger.debug(message, metadata);
            break;
          default:
            logger.info(message, metadata);
        }
      },
    },
    onAPIError: {
      throw: false,
      onError: (error, ctx) => {
        const req = (ctx as unknown as { request?: { url?: string; method?: string } }).request;
        logger.error("Better Auth API error", error, {
          path: req?.url,
          method: req?.method,
          status: (error as { status?: number }).status,
        });
      },
    },
  };

  const auth = betterAuth(config);
  const originalHandler = auth.handler;
  auth.handler = (request: Request) =>
    registrationCapture.run({ mailFailed: false, consumed: false }, async () => {
      const capture = registrationCapture.getStore()!;
      try {
        const response = await originalHandler(await normalizeOAuthRequest(request));
        if (capture.candidateId) {
          try {
            const account = await confirmedRegistration(capture, response, request);
            capture.consumed = true;
            if (account && getFeatureResolver().isEnabled("adminAnalytics")) {
              const token = parseCookies(request.headers.get("cookie") ?? "").get(
                publicationCookieName(),
              );
              if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) {
                try {
                  await new PublicationRepository(getDatabase()).attribute(token, account.id);
                } catch {
                  logger.warn("Publication attribution could not be saved");
                }
              }
            }
            if (account && registration.onSuccessfulRegistration) {
              try {
                void Promise.resolve(registration.onSuccessfulRegistration(account)).catch(() => {
                  logger.warn("Registration notification callback failed", { userId: account.id });
                });
              } catch {
                logger.warn("Registration notification callback failed", { userId: account.id });
              }
            }
          } catch {
            logger.warn("Registration result could not be confirmed");
          }
        }
        return response;
      } finally {
        capture.consumed = true;
      }
    });
  return auth;
}
