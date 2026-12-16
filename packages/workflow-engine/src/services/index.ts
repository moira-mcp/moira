/**
 * Services exports
 * Supporting services for workflow engine
 */

export {
  buildNodeTypeCatalog,
  builtinNodeTypeDescriptors,
  extensionNodeTypeDescriptors,
  type NodeTypeCatalog,
  type NodeTypeDescriptor,
  type NodeTypeOrigin,
  type NodeTypeSchemaScope,
} from "./node-type-catalog.js";
export { TelegramClient } from "./telegram-client.js";
export * from "./user-communication.js";
export * from "./telegram-communication-adapter.js";
export * from "./user-communication-provider.js";
export * from "./registration-notification.js";
export * from "./progress-image-service.js";
export {
  AgentMessageQueue,
  AgentMessageType,
  type DirectiveMessage,
  type NotificationMessage,
  type AgentMessage,
} from "./agent-message-queue.js";
export {
  diagnoseContinuation,
  missingExpressionVariables,
  unresolvedReferences,
  type ContinuationCause,
  type ContinuationDiagnosis,
} from "./continuation-diagnosis.js";
export * from "./continuation-recovery.js";
export * from "./continuation-surface.js";
export * from "./execution-mutation-coordinator.js";
export * from "./execution-attempt-maintenance.js";
export * from "./execution-stop-service.js";
