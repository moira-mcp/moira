import {
  createInstalledWorkflowRuntime,
  isCurrentInstallation,
  type WorkflowRuntime,
} from "@mcp-moira/workflow-engine";

// Routes load before extension activation. Bind once on first request for this installation.
let runtime: WorkflowRuntime | undefined;
export function webWorkflow(): WorkflowRuntime {
  if (!runtime || !isCurrentInstallation(runtime)) runtime = createInstalledWorkflowRuntime();
  return runtime;
}
