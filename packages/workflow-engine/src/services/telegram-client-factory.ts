import { randomBytes } from "node:crypto";
import type { ExecutionBindings } from "../core/workflow-runtime.js";
/**
 * TelegramClient Factory for clean dependency management
 * Eliminates constructor pollution while enabling test mocking
 */

import { TelegramClient } from "./telegram-client.js";

type TelegramClientFactory = (botToken?: string, chatId?: string) => TelegramClient | null;

// Default factory creates client from provided parameters
let clientFactory: TelegramClientFactory = (botToken?: string, chatId?: string) => {
  if (!botToken) return null;
  return new TelegramClient({ botToken, defaultChatId: chatId });
};

/**
 * Get TelegramClient instance using current factory
 * Accepts botToken and chatId from settings repository
 */
export function getTelegramClient(botToken?: string, chatId?: string): TelegramClient | null {
  return clientFactory(botToken, chatId);
}

/**
 * Override client factory for testing
 * Allows test injection without constructor pollution
 */
export function setTestClientFactory(factory: TelegramClientFactory) {
  clientFactory = factory;
}

/**
 * Reset to default parameter-based factory
 * Useful for test cleanup
 */
export function resetClientFactory() {
  clientFactory = (botToken?: string, chatId?: string) => {
    if (!botToken) return null;
    return new TelegramClient({ botToken, defaultChatId: chatId });
  };
}

/** Configure only the selected transport. A messaging-only client cannot change a webhook secret. */
export async function configureTelegramWebhook(
  bindings: ExecutionBindings,
  userId: string,
  token: string,
  register?: (token: string, url: string, secret: string) => Promise<void>,
) {
  const client = register ? null : bindings.telegram(token);
  const setWebhook = client?.setWebhook?.bind(client);
  if (!register && !setWebhook) return;
  const url = bindings.baseUrl() + "/api/telegram/webhook";
  const secret = randomBytes(32).toString("hex");
  await bindings.services.settings.set(userId, "telegram.webhook_secret", secret);
  if (register) await register(token, url, secret);
  else if (setWebhook) await setWebhook(url, ["callback_query"], secret);
}
