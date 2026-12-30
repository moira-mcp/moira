import { ServiceContainer } from "@mcp-moira/shared/services";
import {
  installedWorkflowRegistrations,
  isCurrentInstallation,
  type WorkflowRuntime,
  type WorkflowServices,
} from "@mcp-moira/workflow-engine";

// Resolve after boot. Existing requests retain the services they started with.
let container: ServiceContainer<WorkflowServices> | undefined;
export function webWorkflow(): WorkflowRuntime {
  if (!container || !isCurrentInstallation(container.resolve("runtime"))) {
    container = new ServiceContainer(installedWorkflowRegistrations);
  }
  return container.resolve("runtime");
}

export async function closeWebWorkflow() {
  const current = container;
  container = undefined;
  if (!current) return;
  const tokens = current.resolve("tokens");
  await current.close();
  await tokens.stopCleanup();
}
