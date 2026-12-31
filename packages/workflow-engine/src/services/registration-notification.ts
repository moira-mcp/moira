import type { FeatureResolver } from "@mcp-moira/shared/services";
import { createLogger } from "@mcp-moira/shared/logging/logger";
import { getAccountAccessDenial } from "@mcp-moira/shared/auth/account-admission";
import type { UserRepository } from "@mcp-moira/shared/database/repositories/user-repository";
import type { SuccessfulRegistration } from "@mcp-moira/shared/auth";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type { UserCommunicationService } from "./user-communication.js";

export const REGISTRATION_NOTIFICATION_SETTING = "system.notify_admins_on_registration";

export interface RegistrationNotificationDependencies {
  features: FeatureResolver;
  getEnabled(): Promise<boolean | null>;
  getRecipients(): ReturnType<UserRepository["getAdminNotificationRecipients"]>;
  createRepository(): IDataRepository;
  communication: Pick<UserCommunicationService, "deliverChannel">;
  getBaseUrl(): string;
  getAppPrefix(): string;
  logger: Pick<ReturnType<typeof createLogger>, "info" | "warn">;
}

/** A confirmed creation is attempted once per admitted administrator; provider failure never escapes. */
export async function notifyAdminsOfRegistration(
  registration: SuccessfulRegistration,
  dependencies: RegistrationNotificationDependencies,
): Promise<void> {
  let logger: RegistrationNotificationDependencies["logger"] | undefined;
  try {
    logger = dependencies.logger;
    if ((await dependencies.getEnabled()) !== true) return;
    const recipients = await dependencies.getRecipients();
    const repository = dependencies.createRepository();
    const url = `${dependencies.getBaseUrl()}${dependencies.getAppPrefix()}/admin/users/${encodeURIComponent(registration.id)}`;
    const clean = (text: string) => text.replace(/[\r\n\t]/g, " ");
    const details = `\nEmail: ${clean(registration.email)}\nRegistered: ${new Date(registration.createdAt).toISOString()}\nAccount: ${url}`;
    const heading = "New account registered\nName: ";
    const message = (textLimit?: number) => ({
      text:
        heading +
        (textLimit === undefined
          ? clean(registration.name ?? "—")
          : clean(registration.name ?? "—").slice(
              0,
              Math.max(0, textLimit - heading.length - details.length),
            )) +
        details,
      format: "plain" as const,
      purpose: "notification" as const,
    });
    for (const recipient of recipients) {
      if (
        !recipient.isAdmin ||
        getAccountAccessDenial(
          { ...recipient, userId: recipient.id },
          { requireEmailVerified: true },
          dependencies.features,
        )
      )
        continue;
      try {
        const result = await dependencies.communication.deliverChannel(
          "telegram",
          { userId: recipient.id, ...message() },
          repository,
          async (textLimit) => message(textLimit),
        );
        logger.info("Registration notification completed", {
          recipientId: recipient.id,
          status: result?.status ?? "no_configured_channels",
          deliveredChannels: result?.deliveredChannels ?? 0,
        });
      } catch {
        logger.warn("Registration notification failed", {
          recipientId: recipient.id,
          status: "failed",
        });
      }
    }
  } catch {
    logger?.warn("Registration notification unavailable", { status: "failed" });
  }
}
