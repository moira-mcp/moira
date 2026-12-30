/**
 * Token Manager Service
 * Database-backed token management for workflow file upload/download
 * Shared between mcp-server and web-backend processes
 */

import { randomUUID } from "crypto";
import { withSqliteWrite, type SqliteWriteResult } from "../database/sqlite-write.js";
import { getSqliteInstance } from "../database/connection.js";
import { createLogger } from "../logging/logger.js";
import { DatabaseError, ValidationError } from "../errors/index.js";
import { z } from "zod";
import {
  communicationOwnerScopeSchema,
  type CommunicationOwnerScope,
} from "../communication-owner-protocol.js";
import { WORKSPACE_REQUEST_ID_PATTERN } from "../codespaces/workspace-request-id.mjs";
import { metadataRevision } from "../utils/metadata-revision.js";

const materializeArchiveSchema = z
  .object({
    owner: communicationOwnerScopeSchema.refine(
      (scope): scope is Extract<CommunicationOwnerScope, { kind?: "controller" }> =>
        scope.kind === "controller",
    ),
    requestId: z.string().regex(WORKSPACE_REQUEST_ID_PATTERN),
  })
  .strict();
const materializeOptionsSchema = z
  .object({
    contextRevision: z.string().min(1).optional(),
    archive: z.union([materializeArchiveSchema, z.literal("cloud")]).optional(),
  })
  .strict();

function materializeOptions(value: string | null) {
  const parsed = materializeOptionsSchema.safeParse(value === null ? {} : JSON.parse(value));
  if (!parsed.success) throw new ValidationError("Invalid materialize grant options");
  return parsed.data;
}

const logger = createLogger({ component: "TokenManager" });

export interface WorkflowToken {
  token: string;
  workflowId: string | null; // null for upload (workflow doesn't exist yet)
  userId: string; // User who created the token
  executionId: string | null;
  nodeId: string | null;
  type: "upload" | "download" | "materialize" | "progress-image";
  workflowVersion: string | null;
  executionRevision: number | null;
  optionsJson: string | null;
  claimId?: string | null;
  claimedAt?: number | null;
  expiresAt: number;
  used: boolean;
  createdAt: number;
}

interface TokenRow {
  token: string;
  workflowId: string | null;
  executionId: string | null;
  nodeId: string | null;
  userId: string;
  type: string;
  expiresAt: number;
  used: number;
  createdAt: number;
  workflowVersion: string | null;
  executionRevision: number | null;
  optionsJson: string | null;
  claimId: string | null;
  claimedAt: number | null;
}

const TOKEN_SELECT_COLUMNS = `
      SELECT token, workflow_id as workflowId, execution_id as executionId, node_id as nodeId,
             user_id as userId, type, workflow_version as workflowVersion,
             execution_revision as executionRevision, options_json as optionsJson,
             claim_id as claimId, claimed_at as claimedAt,
             expires_at as expiresAt, used, created_at as createdAt
      FROM workflow_tokens`;

function toWorkflowToken(row: TokenRow): WorkflowToken {
  return {
    token: row.token,
    workflowId: row.workflowId,
    executionId: row.executionId,
    nodeId: row.nodeId,
    userId: row.userId,
    type: row.type as WorkflowToken["type"],
    expiresAt: row.expiresAt,
    used: row.used === 1,
    createdAt: row.createdAt,
    workflowVersion: row.workflowVersion,
    executionRevision: row.executionRevision,
    optionsJson: row.optionsJson,
    claimId: row.claimId,
    claimedAt: row.claimedAt,
  };
}

export class TokenManager {
  static readonly MATERIALIZE_TTL_MS = 5 * 60 * 1000;
  static readonly PROGRESS_IMAGE_TTL_MS = 5 * 60 * 1000;
  private static readonly installed = new WeakMap<
    ReturnType<typeof getSqliteInstance>,
    TokenManager
  >();
  private timer?: ReturnType<typeof setInterval>;
  private cleaning?: Promise<void>;

  constructor(private readonly sqlite: ReturnType<typeof getSqliteInstance>) {}

  /** Compatibility entry for the installed server. Explicit instances never call this. */
  static getInstance(sqlite = getSqliteInstance()): TokenManager {
    let tokens = this.installed.get(sqlite);
    if (!tokens) {
      tokens = new TokenManager(sqlite);
      this.installed.set(sqlite, tokens);
      tokens.startCleanup();
    }
    return tokens;
  }

  /** SQLite-backed grants wait for the writer; an injected independent store owns its own storage. */
  static async write<T>(store: object, operation: () => SqliteWriteResult<T>): Promise<T> {
    return store instanceof TokenManager
      ? withSqliteWrite<T>(operation, store.sqlite)
      : operation();
  }

  /**
   * Start periodic cleanup of expired tokens
   */
  startCleanup(): void {
    if (this.timer) return;
    // Clean up expired tokens every 5 minutes
    this.timer = setInterval(
      () => {
        if (this.cleaning) return;
        if (!this.sqlite.open) return void this.stopCleanup();
        this.cleaning = withSqliteWrite(() => this.cleanupExpiredTokens(), this.sqlite)
          .catch((error) => {
            logger.error("Could not clean up expired workflow tokens", error);
          })
          .finally(() => {
            this.cleaning = undefined;
          });
      },
      5 * 60 * 1000,
    );
    this.timer.unref?.();
  }

  async stopCleanup(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.cleaning;
  }

  /**
   * Remove expired tokens from database
   */
  private cleanupExpiredTokens(): void {
    const db = this.sqlite;
    const now = Date.now();

    db.prepare("DELETE FROM workflow_tokens WHERE expires_at < ?").run(now);
  }

  createUploadToken(userId: string, ttlMs: number = 3600000): string {
    const db = this.sqlite;
    const token = randomUUID();
    const now = Date.now();

    db.prepare(
      `
      INSERT INTO workflow_tokens (token, workflow_id, user_id, type, expires_at, used, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(token, null, userId, "upload", now + ttlMs, 0, now);

    return token;
  }

  createDownloadToken(workflowId: string, userId: string, ttlMs: number = 3600000): string {
    const db = this.sqlite;
    const token = randomUUID();
    const now = Date.now();

    db.prepare(
      `
      INSERT INTO workflow_tokens (token, workflow_id, user_id, type, expires_at, used, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(token, workflowId, userId, "download", now + ttlMs, 0, now);

    return token;
  }

  createMaterializeToken(
    executionId: string,
    nodeId: string,
    userId: string,
    contextRevision?: string,
  ): string {
    try {
      const db = this.sqlite;
      const token = randomUUID();
      const now = Date.now();
      db.prepare(
        `INSERT INTO workflow_tokens
         (token, workflow_id, execution_id, node_id, user_id, type, options_json, expires_at, used,
          created_at)
         VALUES (?, NULL, ?, ?, ?, 'materialize', ?, ?, 0, ?)`,
      ).run(
        token,
        executionId,
        nodeId,
        userId,
        contextRevision ? JSON.stringify({ contextRevision }) : null,
        now + TokenManager.MATERIALIZE_TTL_MS,
        now,
      );
      return token;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError(
        "Failed to create materialize grant",
        { executionId, nodeId },
        error instanceof Error ? error : undefined,
      );
    }
  }

  /**
   * Resolve the materialize grant of the execution's current presentation.
   *
   * A materialize node mints a fresh grant every time it is presented, so an execution can hold
   * several live grants. The newest unexpired one belongs to the presentation the agent is acting
   * on; older rows belong to superseded presentations and must never be served. Scoping the lookup
   * by user means an execution the caller does not own is indistinguishable from one that does not
   * exist.
   */
  getCurrentMaterializeGrant(executionId: string, userId: string): WorkflowToken | null {
    const db = this.sqlite;
    const row = db
      .prepare(
        `${TOKEN_SELECT_COLUMNS}
      WHERE type = 'materialize' AND execution_id = ? AND user_id = ?
        AND used = 0 AND expires_at > ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `,
      )
      .get(executionId, userId, Date.now()) as TokenRow | undefined;

    return row ? toWorkflowToken(row) : null;
  }

  createProgressImageToken(
    executionId: string,
    workflowId: string,
    userId: string,
    workflowVersion: string,
    executionRevision: number,
    optionsJson: string,
    ttlMs: number = TokenManager.PROGRESS_IMAGE_TTL_MS,
  ): string {
    const db = this.sqlite;
    const token = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO workflow_tokens
       (token, workflow_id, execution_id, user_id, type, workflow_version,
        execution_revision, options_json, expires_at, used, created_at)
       VALUES (?, ?, ?, ?, 'progress-image', ?, ?, ?, ?, 0, ?)`,
    ).run(
      token,
      workflowId,
      executionId,
      userId,
      workflowVersion,
      executionRevision,
      optionsJson,
      now + ttlMs,
      now,
    );
    return token;
  }

  validateToken(
    token: string,
    expectedType: "upload" | "download" | "materialize" | "progress-image",
  ): WorkflowToken | null {
    const db = this.sqlite;
    const now = Date.now();

    logger.debug("Validating token", {
      expectedType,
    });

    const row = db
      .prepare(
        `${TOKEN_SELECT_COLUMNS}
      WHERE token = ? AND type = ? AND used = 0 AND expires_at > ?
    `,
      )
      .get(token, expectedType, now) as TokenRow | undefined;

    logger.debug("Token validation result", { valid: !!row });

    if (!row) {
      return null;
    }

    return toWorkflowToken(row);
  }

  reserveProgressImageToken(token: string, claimId: string): boolean {
    const db = this.sqlite;
    const result = db
      .prepare(
        `UPDATE workflow_tokens SET claim_id = ?, claimed_at = ?
         WHERE token = ? AND type = 'progress-image' AND used = 0 AND claim_id IS NULL AND expires_at > ?
           AND EXISTS (
             SELECT 1 FROM workflowExecution AS execution
             JOIN workflow ON workflow.id = execution.workflowId
             WHERE execution.executionId = workflow_tokens.execution_id
               AND execution.userId = workflow_tokens.user_id
               AND execution.workflowId = workflow_tokens.workflow_id
               AND execution.revision = workflow_tokens.execution_revision
               AND workflow.version = workflow_tokens.workflow_version
               AND json_extract(execution.taskIdentity, '$.changeId') IS json_extract(workflow_tokens.options_json, '$.taskIdentity.changeId')
               AND json_extract(execution.taskIdentity, '$.title') IS json_extract(workflow_tokens.options_json, '$.taskIdentity.title')
               AND json_extract(execution.taskIdentity, '$.changedAt') IS json_extract(workflow_tokens.options_json, '$.taskIdentity.changedAt')
           )`,
      )
      .run(claimId, Date.now(), token, Date.now());
    return result.changes === 1;
  }

  completeProgressImageToken(token: string, claimId: string): boolean {
    const result = this.sqlite
      .prepare(
        `UPDATE workflow_tokens SET used = 1, claim_id = NULL, claimed_at = NULL
         WHERE token = ? AND type = 'progress-image' AND used = 0 AND claim_id = ?`,
      )
      .run(token, claimId);
    return result.changes === 1;
  }

  releaseProgressImageToken(token: string, claimId: string): boolean {
    const result = this.sqlite
      .prepare(
        `UPDATE workflow_tokens SET claim_id = NULL, claimed_at = NULL
         WHERE token = ? AND type = 'progress-image' AND used = 0 AND claim_id = ?`,
      )
      .run(token, claimId);
    return result.changes === 1;
  }

  claimProgressImageToken(token: string): boolean {
    const claimId = randomUUID();
    return (
      this.reserveProgressImageToken(token, claimId) &&
      this.completeProgressImageToken(token, claimId)
    );
  }

  authorizeMaterializeToken(
    token: string,
    executionId: string,
    nodeId: string,
    userId: string,
    expectedContextRevision?: string,
  ): boolean {
    const db = this.sqlite;
    const row = db
      .prepare(
        `SELECT execution.context, workflow_tokens.options_json AS optionsJson
         FROM workflow_tokens JOIN workflowExecution AS execution
           ON execution.executionId = workflow_tokens.execution_id
          AND execution.userId = workflow_tokens.user_id
         WHERE workflow_tokens.token = ? AND workflow_tokens.type = 'materialize'
           AND workflow_tokens.execution_id = ? AND workflow_tokens.node_id = ?
           AND workflow_tokens.user_id = ? AND workflow_tokens.used = 0 AND workflow_tokens.expires_at > ?
           AND execution.state = 'running'
           AND execution.currentNodeId = workflow_tokens.node_id
           AND execution.waitingForInputNodeId = workflow_tokens.node_id`,
      )
      .get(token, executionId, nodeId, userId, Date.now()) as
      { context: string; optionsJson: string | null } | undefined;
    if (!row) return false;
    try {
      const current = metadataRevision(JSON.parse(row.context));
      const options = materializeOptions(row.optionsJson);
      return (
        (!options.contextRevision || options.contextRevision === current) &&
        (!expectedContextRevision || expectedContextRevision === current)
      );
    } catch {
      return false;
    }
  }

  getMaterializeArchive(token: string) {
    const row = this.sqlite
      .prepare(
        `SELECT options_json AS optionsJson, materialize_tar AS bytes FROM workflow_tokens
                WHERE token = ? AND type = 'materialize' AND used = 0 AND expires_at > ?`,
      )
      .get(token, Date.now()) as { optionsJson: string | null; bytes: Buffer | null } | undefined;
    if (!row) return null;
    const archive = materializeOptions(row.optionsJson).archive;
    if (archive !== "cloud") return archive ?? null;
    if (!row.bytes) throw new DatabaseError("Materialize grant has no stored archive");
    return { bytes: row.bytes };
  }

  /** All concurrent downloads and retries observe the first committed snapshot or legacy owner. */
  freezeMaterializeArchive(
    token: string,
    executionId: string,
    nodeId: string,
    userId: string,
    contextRevision: string,
    bytes: Buffer,
  ) {
    const db = this.sqlite;
    return db
      .transaction(() => {
        if (!this.authorizeMaterializeToken(token, executionId, nodeId, userId, contextRevision))
          return null;
        const existing = this.getMaterializeArchive(token);
        if (existing) return existing;
        const result = db
          .prepare(
            `UPDATE workflow_tokens SET options_json = ?, materialize_tar = ?
         WHERE token = ? AND type = 'materialize' AND used = 0 AND expires_at > ?`,
          )
          .run(JSON.stringify({ contextRevision, archive: "cloud" }), bytes, token, Date.now());
        return result.changes === 1 ? { bytes } : null;
      })
      .immediate();
  }

  markTokenAsUsed(token: string): void {
    const db = this.sqlite;

    db.prepare("UPDATE workflow_tokens SET used = 1 WHERE token = ?").run(token);
  }

  deleteToken(token: string): void {
    const db = this.sqlite;

    db.prepare("DELETE FROM workflow_tokens WHERE token = ?").run(token);
  }

  // For testing
  getTokenData(token: string): WorkflowToken | undefined {
    const db = this.sqlite;

    interface TokenDataRow {
      token: string;
      workflowId: string | null;
      executionId: string | null;
      nodeId: string | null;
      userId: string;
      type: string;
      expiresAt: number;
      used: number;
      createdAt: number;
      workflowVersion: string | null;
      executionRevision: number | null;
      optionsJson: string | null;
      claimId: string | null;
      claimedAt: number | null;
    }
    const row = db
      .prepare(
        `
      SELECT token, workflow_id as workflowId, execution_id as executionId, node_id as nodeId,
             user_id as userId, type, workflow_version as workflowVersion,
             execution_revision as executionRevision, options_json as optionsJson,
             claim_id as claimId, claimed_at as claimedAt,
             expires_at as expiresAt, used, created_at as createdAt
      FROM workflow_tokens
      WHERE token = ?
    `,
      )
      .get(token) as TokenDataRow | undefined;

    if (!row) {
      return undefined;
    }

    return {
      token: row.token,
      workflowId: row.workflowId,
      executionId: row.executionId,
      nodeId: row.nodeId,
      userId: row.userId,
      type: row.type as WorkflowToken["type"],
      expiresAt: row.expiresAt,
      used: row.used === 1,
      createdAt: row.createdAt,
      workflowVersion: row.workflowVersion,
      executionRevision: row.executionRevision,
      optionsJson: row.optionsJson,
      claimId: row.claimId,
      claimedAt: row.claimedAt,
    };
  }

  clear(): void {
    const db = this.sqlite;
    db.prepare("DELETE FROM workflow_tokens").run();
  }
}
