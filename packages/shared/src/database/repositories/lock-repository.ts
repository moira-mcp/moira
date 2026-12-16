/**
 * Lock Repository - Domain repository for execution locks
 * Drizzle ORM queries for lock CRUD operations
 */

import { withDrizzleWrite } from "../drizzle-write.js";
import { eq, and, ne } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { ConflictError } from "../../errors/index.js";
import { executionLock, workflowExecution } from "../schema.js";
import { recordExecutionChange } from "../execution-change.js";
import type * as schema from "../schema.js";

export type PublicLockStatus = "active" | "unlocked";
export type LockStatus = "pending_delivery" | PublicLockStatus | "delivery_failed";

export interface LockRecord {
  id: string;
  executionId: string;
  nodeId: string;
  reason: string;
  lockedBy: string;
  pin: string;
  status: LockStatus;
  createdAt: Date;
  unlockedAt: Date | null;
}

export interface CreateLockInput {
  id: string;
  executionId: string;
  nodeId: string;
  reason: string;
  lockedBy: string;
  pin: string;
  status?: LockStatus;
  createdAt: Date;
}

function activeFor(executionId: string) {
  return and(eq(executionLock.executionId, executionId), eq(executionLock.status, "active"));
}

export class LockRepository {
  constructor(private db: BetterSQLite3Database<typeof schema>) {}

  private assertNoOtherActiveLock(
    tx: BetterSQLite3Database<typeof schema>,
    request: { id: string; executionId: string },
  ): void {
    const other = tx
      .select({ id: executionLock.id })
      .from(executionLock)
      .where(and(activeFor(request.executionId), ne(executionLock.id, request.id)))
      .get();
    if (other) {
      throw new ConflictError("Execution already has an active lock", {
        executionId: request.executionId,
        existingLockId: other.id,
      });
    }
  }

  async create(input: CreateLockInput): Promise<void> {
    await withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          this.assertNoOtherActiveLock(tx, input);
          tx.insert(executionLock)
            .values({
              id: input.id,
              executionId: input.executionId,
              nodeId: input.nodeId,
              reason: input.reason,
              lockedBy: input.lockedBy,
              pin: input.pin,
              status: input.status ?? "active",
              createdAt: input.createdAt,
            })
            .run();
          this.recordLockChange(tx, input.executionId);
        },
        { behavior: "immediate" },
      ),
    );
  }

  /**
   * Record a `lock` event for the run: every write of a lock's status changes whether the run is
   * shown as locked. Each status write is its own small transaction — lock delivery waits on the
   * network between creation and activation, so the lock never shares the run's writes.
   */
  private recordLockChange(tx: BetterSQLite3Database<typeof schema>, executionId: string): void {
    const run = tx
      .select({ userId: workflowExecution.userId })
      .from(workflowExecution)
      .where(eq(workflowExecution.executionId, executionId))
      .get();
    if (run) recordExecutionChange(tx, { executionId, userId: run.userId, kind: "lock" });
  }

  async getById(lockId: string): Promise<LockRecord | null> {
    const rows = await this.db
      .select()
      .from(executionLock)
      .where(eq(executionLock.id, lockId))
      .limit(1);

    return rows.length > 0 ? (rows[0] as LockRecord) : null;
  }

  async getActiveByExecution(
    executionId: string,
    gateLockId?: string,
  ): Promise<(LockRecord & { status: "active" }) | null> {
    const query = this.db.select().from(executionLock).where(activeFor(executionId)).limit(1);
    // Legacy runs can have overlapping locks. Sort the gate last so it cannot hide a hold.
    const lock = (gateLockId ? query.orderBy(eq(executionLock.id, gateLockId)) : query).get();
    return lock ? { ...lock, status: "active" } : null;
  }

  /** Each delivery or decision can complete only once, even after a competing read. */
  async updateStatus(
    lockId: string,
    status: "active" | "delivery_failed" | "unlocked",
  ): Promise<LockRecord | null> {
    const expected = status === "unlocked" ? "active" : "pending_delivery";
    return withDrizzleWrite(this.db, () =>
      this.db.transaction(
        (tx) => {
          const changed = tx
            .update(executionLock)
            .set({ status, unlockedAt: status === "unlocked" ? new Date() : null })
            .where(and(eq(executionLock.id, lockId), eq(executionLock.status, expected)))
            .returning()
            .get();
          if (!changed) return null;
          // Delivery releases the writer. Roll back activation if a hold won in the meantime.
          if (status === "active") this.assertNoOtherActiveLock(tx, changed);
          this.recordLockChange(tx, changed.executionId);
          return changed as LockRecord;
        },
        { behavior: "immediate" },
      ),
    );
  }

  async listByExecution(executionId: string): Promise<LockRecord[]> {
    const rows = await this.db
      .select()
      .from(executionLock)
      .where(eq(executionLock.executionId, executionId));

    return rows as LockRecord[];
  }

  async getActiveExecutionIds(): Promise<Set<string>> {
    const rows = await this.db
      .select({ executionId: executionLock.executionId })
      .from(executionLock)
      .where(eq(executionLock.status, "active"));

    return new Set(rows.map((r) => r.executionId));
  }
}
