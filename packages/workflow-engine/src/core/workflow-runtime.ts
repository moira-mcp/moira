import { diagnoseContinuation } from "../services/continuation-diagnosis.js";
import { recoverContinuation } from "../services/continuation-recovery.js";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type { WorkflowExecution } from "../types/base-types.js";
import type { ExecutionAttempt } from "../types/execution-attempt.js";
import { ValidationError } from "@mcp-moira/shared/errors";
import { getBaseUrl } from "@mcp-moira/shared/urls";
import { getAppPrefix } from "@mcp-moira/shared/config/env";
import {
  getActiveExtensionRegistry,
  getActiveExtensionRunnerClient,
} from "../extensions/extension-registry-provider.js";
import { getTelegramClient } from "../services/telegram-client-factory.js";
import {
  getActiveCommunicationChannelRegistry,
  configuredCommunicationFileOwner,
  configuredCloudDelivery,
} from "../services/user-communication-provider.js";
import {
  createApplicationServices,
  getApplicationServices,
  type ApplicationServices,
} from "@mcp-moira/shared/services";
import { AuditRepository } from "@mcp-moira/shared/database/repositories/audit-repository";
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
) => Pick<TelegramClient, "sendMessage" | "getDefaultChatId"> | null;

export interface WorkflowRuntimeOptions {
  db: Parameters<typeof createApplicationServices>[0];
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

/** No installed adapter is consulted when an optional integration is absent. */
function bindExecution(options: WorkflowRuntimeOptions, installed?: ApplicationServices) {
  const {
    db,
    appPrefix,
    registry = null,
    runner = null,
    encryption,
    delivery,
    fileOwner,
  } = options;
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const validator = new GraphValidator(undefined, { extensionRegistry: registry });
  const services = installed ?? createApplicationServices(db, { baseUrl, validator, encryption });
  const channels = options.channels ?? new CommunicationChannelRegistry();
  const communication = new UserCommunicationService(channels);
  const telegram = options.telegram ?? (() => null);
  const runUrl = runUrlFor(baseUrl + appPrefix);
  const template = (encode?: (text: string) => string) =>
    new GraphTemplateProcessor(services.note, services.playbook, encode, runUrl);
  const templates = template();
  const locks = { lockService: services.lock, clientFactory: telegram, runUrl };
  return {
    services,
    baseUrl: () => baseUrl,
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
    locks,
  };
}

export type ExecutionBindings = ReturnType<typeof bindExecution>;

/** The caller owns the database and external adapters. Nothing is scheduled on construction. */
export function createWorkflowRuntime(
  options: WorkflowRuntimeOptions,
  storage: "memory",
): WorkflowRuntime<InMemoryRepository>;
export function createWorkflowRuntime(options: WorkflowRuntimeOptions): WorkflowRuntime;
export function createWorkflowRuntime(options: WorkflowRuntimeOptions, storage?: "memory") {
  const bindings = bindExecution(options);
  if (storage === "memory") {
    const repository = new InMemoryRepository(bindings.registry, bindings.services.encryption);
    return assembleWorkflowRuntime(bindings, repository);
  }
  return databaseRuntime(bindings);
}

/** Only for installed entry points caching a runtime between requests. */
export function isCurrentInstallation({ bindings }: Pick<WorkflowRuntime, "bindings">): boolean {
  return (
    bindings.services === getApplicationServices() &&
    bindings.registry === getActiveExtensionRegistry() &&
    bindings.runner === getActiveExtensionRunnerClient() &&
    bindings.fileOwner === configuredCommunicationFileOwner() &&
    bindings.delivery === configuredCloudDelivery()
  );
}

/** Call at the application edge after extension and channel activation. */
export function createInstalledWorkflowRuntime(): WorkflowRuntime;
export function createInstalledWorkflowRuntime(
  existing: InstalledExecutor,
): ReturnType<typeof compose<IDataRepository>>;
export function createInstalledWorkflowRuntime(existing?: InstalledExecutor) {
  const services = getApplicationServices();
  const bindings = bindExecution(
    {
      db: services.db,
      baseUrl: getBaseUrl(),
      appPrefix: getAppPrefix(),
      registry: getActiveExtensionRegistry(),
      runner: getActiveExtensionRunnerClient(),
      channels: getActiveCommunicationChannelRegistry(),
      telegram: getTelegramClient,
      delivery: configuredCloudDelivery(),
      fileOwner: configuredCommunicationFileOwner(),
    },
    services,
  );
  return existing
    ? compose(bindings, existing.repository, existing.executor)
    : databaseRuntime(bindings);
}

interface InstalledExecutor {
  repository: IDataRepository;
  executor: UniversalGraphExecutor;
}

function databaseRuntime(bindings: ExecutionBindings) {
  return assembleWorkflowRuntime(
    bindings,
    new DatabaseRepository(bindings.services, bindings.registry),
  );
}

function assembleWorkflowRuntime<R extends IDataRepository>(
  bindings: ExecutionBindings,
  repository: R,
) {
  return compose(bindings, repository, new UniversalGraphExecutor(repository, { bindings }));
}

function compose<R extends IDataRepository>(
  bindings: ExecutionBindings,
  repository: R,
  executor: UniversalGraphExecutor,
) {
  const { services, communication, baseUrl, runUrl } = bindings;
  const audit = new AuditRepository(services.db);
  const stop = new ExecutionStopService(
    repository,
    executionStopEffects((context) => logAuditEventDirect(audit, context)),
  );
  const materialize = (token: string) =>
    resolveMaterializeDelivery(token, services.tokens, repository, bindings.templates);
  const statistics = new ProgressStatisticsService(repository, runUrl);
  const progressImages = new ProgressImageService(
    repository,
    services.tokens,
    baseUrl,
    bindings.fileOwner ?? null,
    statistics,
    runUrl,
  );
  const waiting = new WaitingNotificationSender(
    repository,
    new ExecutionNotificationRepository(services.db),
    { communication, runUrl },
  );
  const diagnose = (execution: WorkflowExecution, attempt: ExecutionAttempt | null) =>
    diagnoseContinuation(repository, execution, attempt, undefined, bindings);
  const recover = (execution: WorkflowExecution, nodeId: string, values: Record<string, unknown>) =>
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
        if (response === null) throw new ValidationError("Recovered step could not be presented");
        return response;
      },
      bindings,
    );
  return {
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
  };
}

export type WorkflowRuntime<R extends IDataRepository = DatabaseRepository> = ReturnType<
  typeof compose<R>
>;
