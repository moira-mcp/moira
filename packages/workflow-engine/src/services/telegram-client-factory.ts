import { randomBytes } from "node:crypto";
import type { ExecutionBindings } from "../core/workflow-runtime.js";
import { TelegramClient } from "./telegram-client.js";

/** Installed adapter. Embedded applications select their own provider at registration. */
export function getTelegramClient(botToken?: string, chatId?: string): TelegramClient | null {
  return botToken ? new TelegramClient({ botToken, defaultChatId: chatId }) : null;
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
