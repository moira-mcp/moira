/**
 * Unit tests for LockService
 * Tests PIN generation, validation, audit trail
 */

import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "path";

import * as schema from "../../../packages/shared/src/database/schema.js";
import {
  LockService,
  LockNotFoundError,
  LockNotActiveError,
  AuditAction,
  isHashedPin,
} from "@mcp-moira/shared";
import { LockRepository } from "../../../packages/shared/src/database/repositories/lock-repository.js";
import { AuditRepository } from "../../../packages/shared/src/database/repositories/audit-repository.js";

const MIGRATIONS_PATH = path.join(process.cwd(), "packages/web-backend/drizzle");

const TEST_USER_ID = "test-lock-user-001";
const TEST_EXECUTION_ID = "test-execution-001";
const TEST_NODE_ID = "gate-node-1";

describe("LockService", () => {
  let db: BetterSQLite3Database<typeof schema>;
  let sqlite: Database.Database;
  let lockRepo: LockRepository;
  let auditRepo: AuditRepository;
  let lockService: LockService;

  beforeEach(() => {
    sqlite = new Database(":memory:");
    db = drizzle(sqlite, { schema });
    sqlite.exec("PRAGMA foreign_keys = OFF");
    migrate(db, { migrationsFolder: MIGRATIONS_PATH });

    // Create test user
    const now = new Date().toISOString();
    db.insert(schema.user)
      .values({
        id: TEST_USER_ID,
        name: "Test Lock User",
        email: "lock-test@example.com",
        emailVerified: true,
        handle: "lock-tester",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    lockRepo = new LockRepository(db);
    auditRepo = new AuditRepository(db);
    lockService = new LockService(lockRepo, auditRepo);
  });

  afterEach(() => {
    sqlite.close();
  });

  describe("createLock", () => {
    it("should create a lock and return a 6-digit PIN", async () => {
      const result = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Approval required",
        lockedBy: TEST_USER_ID,
      });

      expect(result.lockId).toBeDefined();
      expect(result.pin).toMatch(/^\d{6}$/);
    });

    it("should store lock in repository", async () => {
      const result = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Gate check",
        lockedBy: TEST_USER_ID,
      });

      const lock = await lockService.getLock(result.lockId);
      expect(lock).not.toBeNull();
      expect(lock!.executionId).toBe(TEST_EXECUTION_ID);
      expect(lock!.nodeId).toBe(TEST_NODE_ID);
      expect(lock!.status).toBe("active");
    });

    it("should log LOCK_CREATE audit event", async () => {
      await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Audit test",
        lockedBy: TEST_USER_ID,
      });

      const audits = db.select().from(schema.auditLog).all();
      expect(audits.length).toBe(1);
      expect(audits[0].action).toBe(AuditAction.LOCK_CREATE);
      expect(audits[0].resource).toBe("execution");
      expect(audits[0].resourceId).toBe(TEST_EXECUTION_ID);
    });
  });

  describe("createLockWithDelivery", () => {
    const DELIVERED_PIN = "654321";

    beforeEach(() => {
      lockService = new LockService(lockRepo, auditRepo, () => DELIVERED_PIN);
    });

    const gate = {
      executionId: TEST_EXECUTION_ID,
      nodeId: TEST_NODE_ID,
      reason: "Release",
      lockedBy: TEST_USER_ID,
    };

    it("keeps the owner's hold when it arrives during delivery of the gate PIN", async () => {
      const owner = new LockService(lockRepo, auditRepo, () => "123456");
      let gateId = "";
      let holdId = "";
      const delivery = lockService.createLockWithDelivery(gate, async ({ lockId }) => {
        gateId = lockId;
        expect(sqlite.inTransaction).toBe(false);
        const hold = await owner.createLock({ ...gate, reason: "Stop for review" });
        holdId = hold.lockId;
      });

      await expect(delivery).rejects.toThrow(/active lock/i);
      expect(await lockService.validatePin(gateId, DELIVERED_PIN)).toEqual({
        valid: false,
        lockStatus: "delivery_failed",
      });
      expect(await lockService.listLocks(TEST_EXECUTION_ID)).toMatchObject([
        { id: holdId, status: "active" },
      ]);
      await owner.ownerUnlock(holdId, TEST_USER_ID);
      expect(await lockService.getActiveLock(TEST_EXECUTION_ID)).toBeNull();
    });

    it.each(["manual", "delivered"])("admits only one of two competing %s locks", async (kind) => {
      const create = () =>
        kind === "manual"
          ? lockService.createLock(gate)
          : lockService.createLockWithDelivery(gate, async () => {});
      const results = await Promise.allSettled([create(), create()]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(await lockService.listLocks(TEST_EXECUTION_ID)).toMatchObject([{ status: "active" }]);
    });

    it("avoids sending another code for an already locked execution", async () => {
      const hold = await lockService.createLock(gate);
      const received: string[] = [];
      await expect(
        lockService.createLockWithDelivery(gate, async ({ lockId }) => {
          received.push(lockId);
        }),
      ).rejects.toThrow(/active lock/i);
      expect(received).toEqual([]);
      expect((await lockService.getActiveLock(TEST_EXECUTION_ID))?.id).toBe(hold.lockId);
    });

    it("activates only after trusted delivery and returns no plaintext PIN", async () => {
      let deliveredSecret: { lockId: string; pin: string } | undefined;
      const result = await lockService.createLockWithDelivery(
        {
          executionId: TEST_EXECUTION_ID,
          nodeId: TEST_NODE_ID,
          reason: "Trusted delivery",
          lockedBy: TEST_USER_ID,
        },
        async (secret) => {
          deliveredSecret = secret;
          expect(await lockService.getActiveLock(TEST_EXECUTION_ID)).toBeNull();
        },
      );

      expect(result).toEqual({ lockId: deliveredSecret!.lockId });
      expect(result).not.toHaveProperty("pin");
      expect(deliveredSecret!.pin).toBe(DELIVERED_PIN);

      const active = await lockService.getActiveLock(TEST_EXECUTION_ID);
      expect(active?.id).toBe(result.lockId);
      expect(active?.pin).not.toBe(DELIVERED_PIN);
      expect(isHashedPin(active!.pin)).toBe(true);
      await expect(lockService.validatePin(result.lockId, DELIVERED_PIN)).resolves.toEqual({
        valid: true,
        lockStatus: "unlocked",
      });
    });

    it("invalidates only the failed delivery attempt and hides it from active history", async () => {
      let failedLockId = "";
      await expect(
        lockService.createLockWithDelivery(
          {
            executionId: TEST_EXECUTION_ID,
            nodeId: TEST_NODE_ID,
            reason: "Delivery failure",
            lockedBy: TEST_USER_ID,
          },
          async ({ lockId }) => {
            failedLockId = lockId;
            throw new Error("sender failed");
          },
        ),
      ).rejects.toThrow("sender failed");

      expect(await lockService.getActiveLock(TEST_EXECUTION_ID)).toBeNull();
      expect(await lockService.listLocks(TEST_EXECUTION_ID)).toEqual([]);
      expect((await lockService.getLock(failedLockId))?.status).toBe("delivery_failed");
    });

    it("leaves an earlier lock and its external context reference unchanged", async () => {
      const earlier = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: "earlier-node",
        reason: "Earlier human lock",
        lockedBy: TEST_USER_ID,
      });
      await lockService.validatePin(earlier.lockId, earlier.pin);
      const contextReference = { _lockId: earlier.lockId };
      let failedLockId = "";

      await expect(
        lockService.createLockWithDelivery(
          {
            executionId: TEST_EXECUTION_ID,
            nodeId: TEST_NODE_ID,
            reason: "Later failed attempt",
            lockedBy: TEST_USER_ID,
          },
          async ({ lockId }) => {
            failedLockId = lockId;
            throw new Error("sender failed");
          },
        ),
      ).rejects.toThrow("sender failed");

      expect(contextReference._lockId).toBe(earlier.lockId);
      expect((await lockService.getLock(earlier.lockId))?.status).toBe("unlocked");
      expect((await lockService.getLock(failedLockId))?.status).toBe("delivery_failed");
      expect(await lockService.listLocks(TEST_EXECUTION_ID)).toEqual([
        expect.objectContaining({ id: earlier.lockId, status: "unlocked" }),
      ]);
    });
  });

  describe("validatePin", () => {
    it("should unlock with correct PIN", async () => {
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Unlock test",
        lockedBy: TEST_USER_ID,
      });

      const result = await lockService.validatePin(lockId, pin);
      expect(result.valid).toBe(true);
      expect(result.lockStatus).toBe("unlocked");

      const lock = await lockService.getLock(lockId);
      expect(lock!.status).toBe("unlocked");
      expect(lock!.unlockedAt).toBeInstanceOf(Date);
    });

    it("records only one decision when two callers validate the same PIN at once", async () => {
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Review",
        lockedBy: TEST_USER_ID,
      });

      const decisions = await Promise.all([
        lockService.validatePin(lockId, pin),
        lockService.validatePin(lockId, pin),
      ]);

      expect(decisions.filter(({ valid }) => valid)).toHaveLength(1);
      expect(decisions).toContainEqual({ valid: false, lockStatus: "unlocked" });
      expect(await auditRepo.list({ action: AuditAction.LOCK_UNLOCK })).toHaveLength(1);
    });

    it("should return active status with wrong PIN", async () => {
      const { lockId } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Wrong PIN test",
        lockedBy: TEST_USER_ID,
      });

      const result = await lockService.validatePin(lockId, "000000");
      expect(result.valid).toBe(false);
      expect(result.lockStatus).toBe("active");
    });

    it("should throw LockNotFoundError for unknown lock", async () => {
      await expect(lockService.validatePin("nonexistent", "123456")).rejects.toThrow(
        LockNotFoundError,
      );
    });

    it("should return invalid for already-unlocked lock", async () => {
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Double unlock test",
        lockedBy: TEST_USER_ID,
      });

      await lockService.validatePin(lockId, pin); // unlock

      const result = await lockService.validatePin(lockId, pin);
      expect(result.valid).toBe(false);
      expect(result.lockStatus).toBe("unlocked");
    });

    it("should log audit events for unlock and failed attempts", async () => {
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Audit trail test",
        lockedBy: TEST_USER_ID,
      });

      await lockService.validatePin(lockId, "000000"); // fail
      await lockService.validatePin(lockId, pin); // unlock

      const audits = db
        .select()
        .from(schema.auditLog)
        .all()
        .map((a) => a.action);

      expect(audits).toContain(AuditAction.LOCK_CREATE);
      expect(audits).toContain(AuditAction.LOCK_ATTEMPT_FAIL);
      expect(audits).toContain(AuditAction.LOCK_UNLOCK);
    });
  });

  describe("getActiveLock", () => {
    it("should return active lock for execution", async () => {
      const { lockId } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Active lock test",
        lockedBy: TEST_USER_ID,
      });

      const active = await lockService.getActiveLock(TEST_EXECUTION_ID);
      expect(active).not.toBeNull();
      expect(active!.id).toBe(lockId);
    });

    it("should return null when no active lock exists", async () => {
      const active = await lockService.getActiveLock("nonexistent-execution");
      expect(active).toBeNull();
    });

    it("should return null after lock is unlocked", async () => {
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Unlock then check",
        lockedBy: TEST_USER_ID,
      });

      await lockService.validatePin(lockId, pin);

      const active = await lockService.getActiveLock(TEST_EXECUTION_ID);
      expect(active).toBeNull();
    });
  });

  describe("listLocks", () => {
    it("should return all locks for an execution", async () => {
      // Create and unlock one lock, then create another
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: "node-1",
        reason: "First lock",
        lockedBy: TEST_USER_ID,
      });
      await lockService.validatePin(lockId, pin);

      await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: "node-2",
        reason: "Second lock",
        lockedBy: TEST_USER_ID,
      });

      const locks = await lockService.listLocks(TEST_EXECUTION_ID);
      expect(locks.length).toBe(2);
    });
  });

  describe("PIN storage", () => {
    it("should store PIN hashed, not in plain text", async () => {
      const { lockId, pin } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "PIN storage test",
        lockedBy: TEST_USER_ID,
      });

      const lock = await lockService.getLock(lockId);
      // Stored value is the scrypt hash, never the plaintext PIN.
      expect(lock!.pin).not.toBe(pin);
      expect(isHashedPin(lock!.pin)).toBe(true);

      // The correct PIN still unlocks (verified against the hash).
      const result = await lockService.validatePin(lockId, pin);
      expect(result.valid).toBe(true);
    });

    it("should generate unique PINs for different locks", async () => {
      const pins = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const { pin } = await lockService.createLock({
          executionId: `exec-${i}`,
          nodeId: TEST_NODE_ID,
          reason: `Lock ${i}`,
          lockedBy: TEST_USER_ID,
        });
        pins.add(pin);
      }
      // With 6 digits and 10 samples, collisions are extremely unlikely
      expect(pins.size).toBeGreaterThanOrEqual(8);
    });
  });

  describe("unlockByApproval", () => {
    it("records one decision when Telegram approval races with an owner unlock", async () => {
      const { lockId } = await lockService.createLock({
        executionId: TEST_EXECUTION_ID,
        nodeId: TEST_NODE_ID,
        reason: "Needs approval",
        lockedBy: TEST_USER_ID,
      });
      const decisions = await Promise.allSettled([
        lockService.unlockByApproval(lockId),
        lockService.ownerUnlock(lockId, TEST_USER_ID),
      ]);
      expect(decisions.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(decisions).toContainEqual({
        status: "rejected",
        reason: expect.any(LockNotActiveError),
      });
      expect(await auditRepo.list({ action: AuditAction.LOCK_UNLOCK })).toHaveLength(1);
    });

    it("refuses an unknown request and a request still awaiting delivery", async () => {
      await expect(lockService.unlockByApproval("nonexistent")).rejects.toThrow(LockNotFoundError);
      await lockService.createLockWithDelivery(
        {
          executionId: TEST_EXECUTION_ID,
          nodeId: TEST_NODE_ID,
          reason: "Needs approval",
          lockedBy: TEST_USER_ID,
        },
        async ({ lockId }) => {
          await expect(lockService.unlockByApproval(lockId)).rejects.toThrow(LockNotActiveError);
        },
      );
      expect(await auditRepo.list({ action: AuditAction.LOCK_UNLOCK })).toHaveLength(0);
    });
  });
});
