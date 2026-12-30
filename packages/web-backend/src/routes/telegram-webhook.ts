/**
 * Telegram Webhook Route
 * Handles callback_query updates from Telegram inline keyboard buttons.
 * Public route (no auth) — Telegram sends updates directly.
 * Validated via X-Telegram-Bot-Api-Secret-Token header.
 */

import { Router, Request, Response } from "express";
import { asyncHandler } from "../middleware/error-middleware.js";
import {
  type WorkflowRuntime,
  parseApproveCallback,
  verifyApproveCallback,
  TELEGRAM_WEBHOOK_SECRET_KEY,
} from "@mcp-moira/workflow-engine";
import { createLogger, Component, LockNotFoundError, LockNotActiveError } from "@mcp-moira/shared";
import { timingSafeEqual } from "node:crypto";

const logger = createLogger({ component: Component.Execution });

function matchesSecret(expected: string | null, received: unknown): expected is string {
  if (!expected?.trim() || typeof received !== "string") return false;
  const secret = Buffer.from(expected);
  const header = Buffer.from(received);
  return secret.length === header.length && timingSafeEqual(secret, header);
}

// A private approval belongs to the configured person. In a configured group the
// people who can read the PIN in that chat share the same approval authority.
function fromRecipient(
  query: { from?: { id: number }; message?: { chat?: { type: string; id: number } } },
  chatId: string,
): boolean {
  const chat = query.message?.chat;
  const sender = query.from?.id;
  if (
    !chat ||
    !sender ||
    !Number.isSafeInteger(sender) ||
    sender < 1 ||
    !Number.isSafeInteger(chat.id) ||
    String(chat.id) !== chatId
  )
    return false;
  if (chat.type === "private") return sender === chat.id;
  return chat.id < 0 && (chat.type === "group" || chat.type === "supergroup");
}

export function createTelegramWebhookRoutes(getRuntime: () => WorkflowRuntime) {
  const router = Router();
  router.post(
    "/",
    asyncHandler(async (req: Request, res: Response) => {
      const query = req.body?.callback_query;
      const approval = parseApproveCallback(query?.data);
      if (!approval) {
        res.json({ ok: true });
        return;
      }

      const { bindings } = getRuntime();
      const locks = bindings.services.lock;
      const lock = await locks.getLock(approval.lockId);
      if (!lock) {
        res.json({ ok: true, error: "lock_not_found" });
        return;
      }

      const settings = bindings.services.settings;
      const [secret, chatId, botToken] = await Promise.all([
        settings.get<string>(lock.lockedBy, TELEGRAM_WEBHOOK_SECRET_KEY),
        settings.get<string>(lock.lockedBy, "telegram.chat_id"),
        settings.get<string>(lock.lockedBy, "telegram.bot_token"),
      ]);
      if (
        !matchesSecret(secret, req.headers["x-telegram-bot-api-secret-token"]) ||
        !botToken?.trim() ||
        !chatId ||
        !fromRecipient(query, chatId) ||
        !verifyApproveCallback(approval, chatId, secret)
      ) {
        res.status(403).json({ ok: false, error: "invalid_secret" });
        return;
      }

      try {
        await locks.unlockByApproval(lock.id);
      } catch (error) {
        if (error instanceof LockNotFoundError || error instanceof LockNotActiveError) {
          res.json({
            ok: true,
            error: error instanceof LockNotFoundError ? "lock_not_found" : "lock_not_active",
          });
          return;
        }
        throw error;
      }

      if (query.id) {
        try {
          await bindings.telegram(botToken)?.answerCallbackQuery?.(query.id, "✅ Lock approved");
        } catch {
          logger.warn("Failed to answer Telegram callback query", { lockId: lock.id });
        }
      }
      res.json({ ok: true });
    }),
  );

  return router;
}
