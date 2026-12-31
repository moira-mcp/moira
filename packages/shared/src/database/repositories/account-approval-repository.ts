import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../schema.js";
import { transactionAudit, type AuditStore } from "./audit-repository.js";
import type Database from "better-sqlite3";
import { AuditAction } from "../../audit/actions.js";
import { getAuditSource } from "../../logging/context.js";
import { withSqliteWrite } from "../sqlite-write.js";

export interface AccountApprovalTransitionResult {
  status: "approved" | "already-approved" | "not-found";
  approvedAt: string | null;
}

/**
 * Owns the atomic persistence boundary for account approval. Keeping the
 * conditional transition and audit insert in one repository transaction makes
 * duplicate concurrent approvals observable as one state change and one event.
 */
export class AccountApprovalRepository {
  constructor(
    private sqlite: Database.Database,
    private readonly journal: Pick<AuditStore, "logInTransaction"> = transactionAudit,
  ) {}

  approve(adminUserId: string, targetUserId: string): Promise<AccountApprovalTransitionResult> {
    return withSqliteWrite((): AccountApprovalTransitionResult => {
      const existing = this.sqlite
        .prepare("SELECT approvedAt FROM user WHERE id = ?")
        .get(targetUserId) as { approvedAt: string | null } | undefined;

      if (!existing) {
        return { status: "not-found", approvedAt: null };
      }

      if (existing.approvedAt) {
        return { status: "already-approved", approvedAt: existing.approvedAt };
      }

      const approvedAt = new Date().toISOString();
      const transition = this.sqlite
        .prepare(
          "UPDATE user SET approvedAt = ?, updatedAt = ? WHERE id = ? AND approvedAt IS NULL",
        )
        .run(approvedAt, approvedAt, targetUserId);

      if (transition.changes === 1) {
        this.journal.logInTransaction(drizzle(this.sqlite, { schema }), {
          userId: adminUserId,
          action: AuditAction.ADMIN_APPROVE_USER,
          resource: "user",
          resourceId: targetUserId,
          source: getAuditSource(),
          changes: JSON.stringify([{ field: "approvedAt", oldValue: null, newValue: approvedAt }]),
        });
        return { status: "approved", approvedAt };
      }

      const current = this.sqlite
        .prepare("SELECT approvedAt FROM user WHERE id = ?")
        .get(targetUserId) as { approvedAt: string | null } | undefined;
      return current
        ? { status: "already-approved", approvedAt: current.approvedAt }
        : { status: "not-found", approvedAt: null };
    }, this.sqlite);
  }
}
