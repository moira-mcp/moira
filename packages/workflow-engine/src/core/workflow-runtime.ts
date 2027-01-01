import {
  REGISTRATION_NOTIFICATION_SETTING,
  type RegistrationNotificationDependencies,
} from "../services/registration-notification.js";
import { createLogger } from "@mcp-moira/shared/logging/logger";
import { diagnoseContinuation } from "../services/continuation-diagnosis.js";
import { recoverContinuation } from "../services/continuation-recovery.js";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type { WorkflowExecution } from "../types/base-types.js";
import type { ExecutionAttempt } from "../types/execution-attempt.js";
import { ValidationError } from "@mcp-moira/shared/errors";
import { getBaseUrl } from "@mcp-moira/shared/urls";
import { areWorkflowRemindersEnabled, getAppPrefix } from "@mcp-moira/shared/config/env";
import {
  getActiveExtensionRegistry,
  getActiveExtensionRunnerClient,
} from "../extensions/extension-registry-provider.js";
import { getDatabase } from "@mcp-moira/shared/database/connection";
import { installedSettingsEncryption } from "@mcp-moira/shared/settings-encryption";
import { ExtensionCommunicationChannelAdapter } from "../extensions/extension-communication-channel.js";
import { TelegramCommunicationAdapter } from "../services/telegram-communication-adapter.js";
import { getTelegramClient } from "../services/telegram-client-factory.js";
import {
  getActiveCommunicationChannelRegistry,
  configuredCommunicationFileOwner,
  configuredCloudDelivery,
} from "../services/user-communication-provider.js";
import {
  applicationRegistrations,
  applicationBaseUrl,
  applicationView,
  ServiceContainer,
  type Registrations,
  type FeatureResolver,
  getFeatureResolver,
  requiredService,
  TokenManager,
  type ApplicationServices,
  type ApplicationDependencies,
} from "@mcp-moira/shared/services";
import { logAuditEventDirect } from "@mcp-moira/shared/logging/audit-logger";
import { ExecutionNotificationRepository } from "@mcp-moira/shared/database/repositories/execution-notification-repository";
import { GraphValidator } from "../validation/graph-validator.js";
import type { ExtensionRegistry } from "../extensions/extension-registry.js";
import type { IExtensionRunnerClient } from "../extensions/extension-runner-client.js";
import type { TelegramClient } from "../services/telegram-client.js";
import {
  CommunicationChannelRegistry,
  UserCommunicationService,
} from "../services/user-communication.js";
import {
  type CommunicationFileOwner,
  type CloudDelivery,
} from "../services/user-communication-provider.js";
import { InMemoryRepository } from "../storage/in-memory-repository.js";
import { DatabaseRepository } from "../storage/database-repository.js";
import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import { runUrlFor } from "../utils/notification-text.js";
import { resolveMaterializeDelivery } from "../materialize/materialize-delivery.js";
import { ExecutionStopService, executionStopEffects } from "../services/execution-stop-service.js";
import { ProgressStatisticsService } from "../services/progress-statistics-service.js";
import { ProgressImageService } from "../services/progress-image-service.js";
import { WaitingNotificationSender } from "../services/waiting-notification-sender.js";
import { UniversalGraphExecutor } from "./universal-graph-executor.js";

export type TelegramFactory = (
  token?: string,
  chatId?: string,
) =>
  | (Pick<TelegramClient, "sendMessage" | "getDefaultChatId"> &
      Partial<Pick<TelegramClient, "setWebhook" | "answerCallbackQuery">>)
  | null;

/** Trusted embedded hosts may end a local run between node effects.
 * Return true to stop. This is not an input supplied by a workflow or an MCP client.
 */
export type ExecutionBoundary = (visit: {
  phase: "before" | "after";
  executionId: string;
  workflowId: string;
  nodeId: string;
  variables: Readonly<Record<string, unknown>>;
}) => boolean;

export interface WorkflowRuntimeOptions {
  executionBoundary?: ExecutionBoundary;
  workflowRemindersEnabled?: () => boolean;
  db: ApplicationServices["db"];
  baseUrl: string;
  appPrefix: string;
  encryption?: ApplicationServices["encryption"];
  registry?: ExtensionRegistry | null;
  runner?: IExtensionRunnerClient | null;
  channels?: CommunicationChannelRegistry;
  telegram?: TelegramFactory;
  delivery?: CloudDelivery;
  fileOwner?: CommunicationFileOwner;
}

export interface ExecutionBindings {
  executionBoundary?: ExecutionBoundary;
  workflowRemindersEnabled: () => boolean;
  services: ApplicationServices;
  baseUrl: () => string;
  registry: ExtensionRegistry | null;
  runner: IExtensionRunnerClient | null;
  validator: GraphValidator;
  channels: CommunicationChannelRegistry;
  communication: UserCommunicationService;
  telegram: TelegramFactory;
  delivery?: CloudDelivery;
  fileOwner?: CommunicationFileOwner;
  attachments: CloudDelivery | null;
  runUrl: ReturnType<typeof runUrlFor>;
  template: (encode?: (text: string) => string) => GraphTemplateProcessor;
  templates: GraphTemplateProcessor;
  locks: {
    lockService: ApplicationServices["lock"];
    clientFactory: TelegramFactory;
    runUrl: ReturnType<typeof runUrlFor>;
  };
}

export interface WorkflowRuntime<R extends IDataRepository = DatabaseRepository> {
  audit: ApplicationServices["audit"];
  bindings: ExecutionBindings;
  repository: R;
  executor: UniversalGraphExecutor;
  stop: ExecutionStopService;
  materialize: (token: string) => ReturnType<typeof resolveMaterializeDelivery>;
  statistics: ProgressStatisticsService;
  progressImages: ProgressImageService;
  waiting: WaitingNotificationSender;
  diagnose: (
    execution: WorkflowExecution,
    attempt: ExecutionAttempt | null,
    snapshot?: Parameters<typeof diagnoseContinuation>[3],
  ) => ReturnType<typeof diagnoseContinuation>;
  recover: (
    execution: WorkflowExecution,
    nodeId: string,
    values: Record<string, unknown>,
  ) => ReturnType<typeof recoverContinuation>;
}

export interface WorkflowServices<R extends IDataRepository = DatabaseRepository>
  extends ApplicationDependencies, WorkflowRuntime<R> {
  executionBoundary: ExecutionBoundary | undefined;
  workflowRemindersEnabled: () => boolean;
  validator: GraphValidator;
  services: ApplicationServices;
  appPrefix: string;
  registry: ExtensionRegistry | null;
  runner: IExtensionRunnerClient | null;
  channels: CommunicationChannelRegistry;
  telegram: TelegramFactory;
  delivery: CloudDelivery | undefined;
  fileOwner: CommunicationFileOwner | undefined;
  communication: UserCommunicationService;
  runUrl: ExecutionBindings["runUrl"];
  template: ExecutionBindings["template"];
  templates: GraphTemplateProcessor;
  features: FeatureResolver;
  registrationNotifications: RegistrationNotificationDependencies;
  runtime: WorkflowRuntime<R>;
}

export function workflowRegistrations<R extends IDataRepository>(
  repository: Registrations<WorkflowServices<R>>["repository"],
): Registrations<WorkflowServices<R>> {
  return {
    ...applicationRegistrations,
    executionBoundary: () => undefined,
    workflowRemindersEnabled: () => () => false,
    appPrefix: () => "",
    registry: () => null,
    runner: () => null,
    channels: ({ telegram }) =>
      new CommunicationChannelRegistry([new TelegramCommunicationAdapter(telegram)]),
    telegram: () => () => null,
    delivery: () => undefined,
    fileOwner: () => undefined,
    validator: ({ registry }) => new GraphValidator(undefined, { extensionRegistry: registry }),
    services: applicationView,
    communication: ({ channels, telegram }) => {
      // Keep extension channels live without borrowing another instance's Telegram transport.
      const builtin = new TelegramCommunicationAdapter(telegram);
      return new UserCommunicationService(channels, (channel) =>
        channel instanceof TelegramCommunicationAdapter ? builtin : channel,
      );
    },
    runUrl: ({ baseUrl, appPrefix }) => runUrlFor(applicationBaseUrl(baseUrl) + appPrefix),
    template:
      ({ note, playbook, runUrl }) =>
      (encode) =>
        new GraphTemplateProcessor(note, playbook, encode, runUrl),
    templates: ({ template }) => template(),
    bindings: ({
      executionBoundary,
      workflowRemindersEnabled,
      services,
      baseUrl,
      registry,
      runner,
      validator,
      channels,
      communication,
      telegram,
      delivery,
      fileOwner,
      runUrl,
      template,
      templates,
      lock,
    }) => {
      if (!validator) throw new TypeError("An instance needs its own base URL and validator");
      const url = applicationBaseUrl(baseUrl);
      return {
        services,
        executionBoundary,
        workflowRemindersEnabled,
        baseUrl: () => url,
        registry,
        runner,
        validator,
        channels,
        communication,
        telegram,
        delivery,
        fileOwner,
        attachments: delivery ?? null,
        runUrl,
        template,
        templates,
        locks: { lockService: lock, clientFactory: telegram, runUrl },
      };
    },
    repository,
    executor: ({ repository, bindings }) => new UniversalGraphExecutor(repository, { bindings }),
    stop: ({ repository, audit }) =>
      new ExecutionStopService(
        repository,
        executionStopEffects((context) => logAuditEventDirect(audit, context)),
      ),
    materialize:
      ({ tokens, repository, templates }) =>
      (token) =>
        resolveMaterializeDelivery(token, tokens, repository, templates),
    statistics: ({ repository, runUrl }) => new ProgressStatisticsService(repository, runUrl),
    progressImages: ({ repository, tokens, bindings, statistics, runUrl, fileOwner }) =>
      new ProgressImageService(
        repository,
        tokens,
        bindings.baseUrl,
        fileOwner ?? null,
        statistics,
        runUrl,
      ),
    waiting: ({ repository, db, communication, runUrl }) =>
      new WaitingNotificationSender(repository, new ExecutionNotificationRepository(db), {
        communication,
        runUrl,
      }),
    diagnose:
      ({ repository, bindings }) =>
      (execution, attempt, snapshot) =>
        diagnoseContinuation(repository, execution, attempt, snapshot, bindings),
    recover:
      ({ repository, bindings, executor, diagnose }) =>
      (execution, nodeId, values) =>
        recoverContinuation(
          repository,
          execution,
          nodeId,
          values,
          async (id, presentationOnly) => {
            if (!presentationOnly)
              return executor.executeStep(id, undefined, undefined, {
                userId: execution.userId,
                createPresentation: true,
              });
            const response = await executor.presentCurrentStep(id);
            if (response === null)
              throw new ValidationError("Recovered step could not be presented");
            return response;
          },
          bindings,
          diagnose,
        ),
    features: () => requiredService("features"),
    registrationNotifications: ({
      features,
      globalSettings,
      users,
      repository,
      communication,
      baseUrl,
      appPrefix,
    }) => ({
      features,
      getEnabled: () => globalSettings.getValue<boolean>(REGISTRATION_NOTIFICATION_SETTING),
      getRecipients: () => users.getAdminNotificationRecipients(),
      createRepository: () => repository,
      communication,
      getBaseUrl: () => baseUrl,
      getAppPrefix: () => appPrefix,
      logger: createLogger({ component: "RegistrationNotification" }),
    }),
    runtime: ({
      audit,
      bindings,
      repository,
      executor,
      stop,
      materialize,
      statistics,
      progressImages,
      waiting,
      diagnose,
      recover,
    }) => ({
      audit,
      bindings,
      repository,
      executor,
      stop,
      materialize,
      statistics,
      progressImages,
      waiting,
      diagnose,
      recover,
    }),
  };
}

export const databaseRegistrations = workflowRegistrations<DatabaseRepository>(
  ({ services, registry }) => new DatabaseRepository(services, registry),
);
export const memoryRegistrations = workflowRegistrations<InMemoryRepository>(
  ({ registry, encryption }) => new InMemoryRepository(registry, encryption),
);

/** The caller owns the database and external adapters. Nothing is scheduled on construction. */
export function createWorkflowRuntime(
  options: WorkflowRuntimeOptions,
  storage: "memory",
): WorkflowRuntime<InMemoryRepository>;
export function createWorkflowRuntime(options: WorkflowRuntimeOptions): WorkflowRuntime;
export function createWorkflowRuntime(options: WorkflowRuntimeOptions, storage?: "memory") {
  return storage === "memory"
    ? buildRuntime(memoryRegistrations, options)
    : buildRuntime(databaseRegistrations, options);
}

function buildRuntime<R extends IDataRepository>(
  registrations: Registrations<WorkflowServices<R>>,
  options: WorkflowRuntimeOptions,
) {
  const container = new ServiceContainer<WorkflowServices<R>>(registrations);
  for (const key of Object.keys(options) as Array<keyof WorkflowRuntimeOptions>) {
    const value = options[key];
    if (value !== undefined) container.register(key, value);
  }
  return container.resolve("runtime");
}

/** Only for installed entry points caching a runtime between requests. */
export function isCurrentInstallation({ bindings }: Pick<WorkflowRuntime, "bindings">): boolean {
  return (
    bindings.services.db === getDatabase() &&
    bindings.registry === getActiveExtensionRegistry() &&
    bindings.runner === getActiveExtensionRunnerClient() &&
    bindings.fileOwner === configuredCommunicationFileOwner() &&
    bindings.delivery === configuredCloudDelivery()
  );
}

/** Installation inputs are chosen only by server and command entry points. */
export const installedWorkflowRegistrations: Registrations<WorkflowServices> = {
  ...databaseRegistrations,
  workflowRemindersEnabled: () => areWorkflowRemindersEnabled,
  db: getDatabase,
  features: getFeatureResolver,
  encryption: () => installedSettingsEncryption,
  tokens: ({ services }) => TokenManager.getInstance(services.sqlite),
  baseUrl: getBaseUrl,
  appPrefix: getAppPrefix,
  registry: getActiveExtensionRegistry,
  runner: getActiveExtensionRunnerClient,
  channels: ({ telegram, registry, runner }) => {
    const source = getActiveCommunicationChannelRegistry();
    const cache = new WeakMap<object, ExtensionCommunicationChannelAdapter>();
    return new CommunicationChannelRegistry([new TelegramCommunicationAdapter(telegram)], () => {
      const custom = source
        .list()
        .filter(
          (channel) =>
            !(
              channel instanceof TelegramCommunicationAdapter ||
              channel instanceof ExtensionCommunicationChannelAdapter
            ),
        );
      if (registry && runner) {
        for (const definition of registry.communicationChannels()) {
          let channel = cache.get(definition);
          if (!channel) {
            channel = new ExtensionCommunicationChannelAdapter(definition, runner);
            cache.set(definition, channel);
          }
          custom.push(channel);
        }
      }
      return custom;
    });
  },
  telegram: () => getTelegramClient,
  fileOwner: configuredCommunicationFileOwner,
  delivery: configuredCloudDelivery,
};
