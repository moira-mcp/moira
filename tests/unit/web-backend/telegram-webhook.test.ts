import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { Request, Response } from "express";
import path from "node:path";
import {
  AuditAction,
  auditLog,
  closeDatabase,
  executionLock,
  getDatabase,
  getLockService,
  getSqliteInstance,
  user,
} from "@mcp-moira/shared";
import {
  createTrustedExecutionLock,
  DatabaseRepository,
  TelegramClient,
  type SendMessageParams,
} from "@mcp-moira/workflow-engine";
import { generateEncryptionKey } from "@mcp-moira/shared/settings-encryption";
import { seedSettingDefinitions } from "../../../scripts/seed-settings-definitions.js";
import { webWorkflow } from "../../../packages/web-backend/src/services/web-workflow.js";
import { createTelegramWebhookRoutes } from "../../../packages/web-backend/src/routes/telegram-webhook.js";

const router = createTelegramWebhookRoutes(webWorkflow);
const USER = "test-webhook-user";
const EXECUTION = "abcd1234-5678-4012-8456-789012345678";
const SECRET = "b".repeat(64);
const CHAT = 424242;

// Dispatch through the real Express router without opening a socket.
function press(
  data: string,
  { secret = SECRET, sender = CHAT, chat = CHAT, type = "private" } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req: Partial<Request> = {
      method: "POST",
      url: "/",
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: {
        callback_query: {
          id: "query",
          data,
          from: { id: sender },
          message: { chat: { id: chat, type } },
        },
      },
    };
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json() {
        resolve(this.statusCode);
      },
    };
    router(req as Request, res as Response, reject);
  });
}

describe("Telegram approval webhook", () => {
  const previousPath = process.env.DB_PATH;
  const previousKey = process.env.TELEGRAM_ENCRYPTION_KEY;
  let repository: DatabaseRepository;

  beforeAll(async () => {
    process.env.DB_PATH = ":memory:";
    process.env.TELEGRAM_ENCRYPTION_KEY = generateEncryptionKey();
    const db = getDatabase();
    const sqlite = getSqliteInstance();
    if (!sqlite.memory) throw new Error("Webhook fixture needs a private database");
    sqlite.exec("PRAGMA foreign_keys = OFF");
    migrate(db, { migrationsFolder: path.join(process.cwd(), "packages/web-backend/drizzle") });
    const now = new Date().toISOString();
    db.insert(user)
      .values({
        id: USER,
        name: "Test Webhook User",
        email: "webhook-test@example.com",
        emailVerified: true,
        handle: "webhook-tester",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    repository = new DatabaseRepository();
    await seedSettingDefinitions();
    await repository.setSetting(USER, "telegram.bot_token", "123:fixture-token");
  });

  beforeEach(async () => {
    jest.spyOn(TelegramClient.prototype, "answerCallbackQuery").mockResolvedValue({ ok: true });
    await repository.setSetting(USER, "telegram.chat_id", String(CHAT));
    await repository.setSetting(USER, "telegram.webhook_secret", SECRET);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    getDatabase().delete(executionLock).run();
    getDatabase().delete(auditLog).run();
  });

  afterAll(() => {
    closeDatabase();
    if (previousKey === undefined) delete process.env.TELEGRAM_ENCRYPTION_KEY;
    else process.env.TELEGRAM_ENCRYPTION_KEY = previousKey;
    if (previousPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousPath;
  });

  async function deliver(reason: string) {
    const messages: SendMessageParams[] = [];
    const { lockId } = await createTrustedExecutionLock(
      repository,
      {
        userId: USER,
        executionId: EXECUTION,
        workflowId: "workflow",
        nodeId: "gate-node-webhook-test",
        reason,
      },
      {
        clientFactory: () => ({
          sendMessage: async (params) => {
            messages.push(params);
            return { ok: true };
          },
        }),
      },
    );
    expect(messages).toHaveLength(1);
    const message = messages[0];
    expect(message.text).toContain(reason);
    const pin = message.text.match(/PIN: (\d{6})/)![1];
    return { lockId, pin, button: message.replyMarkup?.inline_keyboard[0][0].callback_data };
  }

  function unlocks() {
    return getDatabase()
      .select()
      .from(auditLog)
      .all()
      .filter((row) => row.action === AuditAction.LOCK_UNLOCK);
  }

  it("rejects an earlier message for the same step and approves the current message only once", async () => {
    const locks = getLockService();
    const first = await deliver("Review the notes");
    await press(first.button!);
    expect((await locks.getLock(first.lockId))?.status).toBe("unlocked");

    const second = await deliver("Publish the release");
    await press(first.button!);
    expect((await locks.getActiveLock(EXECUTION))?.id).toBe(second.lockId);
    await press(second.button!);
    const approved = await locks.getLock(second.lockId);
    expect(approved?.status).toBe("unlocked");
    await press(second.button!);
    expect(await locks.getLock(second.lockId)).toEqual(approved);
    const decisions = unlocks();
    expect(decisions).toHaveLength(2);
    expect(decisions.map((row) => JSON.parse(row.metadata!))).toContainEqual({
      lockId: second.lockId,
      method: "telegram_approval",
    });
  });

  it("rejects a button edited to refer to a different request", async () => {
    const first = await deliver("Review");
    await press(first.button!);
    const second = await deliver("Publish");
    const forged = first.button!.replace(first.lockId, second.lockId);
    expect(await press(forged)).toBe(403);
    expect((await getLockService().getActiveLock(EXECUTION))?.id).toBe(second.lockId);
  });

  it("keeps a legacy message usable only through its original PIN", async () => {
    const { lockId, pin } = await deliver("Review");
    await press("a:abcd1234:gate-node-we");
    expect((await getLockService().getLock(lockId))?.status).toBe("active");
    expect((await getLockService().validatePin(lockId, pin)).valid).toBe(true);
  });

  it.each([
    ["wrong webhook secret", { secret: "wrong" }],
    ["another sender", { sender: 123 }],
    ["another chat", { chat: 123 }],
  ] as const)("rejects a genuine button from %s", async (_label, source) => {
    const { lockId, button } = await deliver("Review");
    expect(await press(button!, source)).toBe(403);
    expect((await getLockService().getLock(lockId))?.status).toBe("active");
    expect(unlocks()).toHaveLength(0);
  });

  it("accepts a group button only in the configured group", async () => {
    await repository.setSetting(USER, "telegram.chat_id", "-123");
    const { lockId, button } = await deliver("Review");
    expect(await press(button!, { chat: -456, type: "group" })).toBe(403);
    expect((await getLockService().getLock(lockId))?.status).toBe("active");
    await press(button!, { chat: -123, type: "group" });
    expect((await getLockService().getLock(lockId))?.status).toBe("unlocked");
  });

  it("does not skip origin validation when the secret is removed", async () => {
    const { lockId, button } = await deliver("Review");
    await repository.deleteUserSettingValue(USER, "telegram.webhook_secret");
    expect(await press(button!)).toBe(403);
    expect((await getLockService().getLock(lockId))?.status).toBe("active");
  });

  it("delivers only the PIN when no webhook secret is available", async () => {
    await repository.deleteUserSettingValue(USER, "telegram.webhook_secret");
    const { lockId, button, pin } = await deliver("Review");
    expect(button).toBeUndefined();
    expect((await getLockService().validatePin(lockId, pin)).valid).toBe(true);
  });
});
