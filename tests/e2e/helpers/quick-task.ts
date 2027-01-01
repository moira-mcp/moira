/**
 * A real Quick Task run for the specs that need a run with something to read: a recorded route,
 * a block that ran more than once, and a return transition on the diagram. It is driven through
 * the MCP tools exactly as an agent would drive it, so the projection the page renders is the
 * projection the product produces — not a fixture written to match the assertions.
 */

import {
  advanceWorkflowExecution,
  createAuthenticatedMCPClient,
  startWorkflowExecutionState,
  type RunningWorkflowExecution,
} from "../../utils/mcp-auth.js";

import { caseReplies } from "../../helpers/case-replies.js";

/** Drive the initial guidance step before answering the task or inspecting its form. */
export async function quickTaskAtIntake(
  client: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"],
  workflowId = "moira/quick-task",
) {
  const run = await startWorkflowExecutionState(client, workflowId, {
    skipNotificationCheck: true,
  });
  await advanceWorkflowExecution(
    client,
    run,
    caseReplies("quick-task", "inspect-plan-repair", run.processId).input("materialize-workspace"),
  );
  return { ...run, workspace: `./moira-ws/quick-task-${run.processId}` };
}

/** Drive a Quick Task through one rejected plan review into the second review: a real loop. */
export async function quickTaskWithRepairLoop(
  client: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"],
): Promise<RunningWorkflowExecution> {
  const run = await startWorkflowExecutionState(client, "moira/quick-task", {
    skipNotificationCheck: true,
  });
  for (const { input } of caseReplies("quick-task", "inspect-plan-repair", run.processId).actions)
    await advanceWorkflowExecution(client, run, input);
  return run;
}
