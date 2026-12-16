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

/** Drive the initial guidance step before answering the task or inspecting its form. */
export async function quickTaskAtIntake(
  client: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"],
  workflowId = "moira/quick-task",
) {
  const run = await startWorkflowExecutionState(client, workflowId, {
    skipNotificationCheck: true,
  });
  await advanceWorkflowExecution(client, run, {});
  return { ...run, workspace: `./moira-ws/quick-task-${run.processId}` };
}

/** Drive a Quick Task through one rejected plan review into the second review: a real loop. */
export async function quickTaskWithRepairLoop(
  client: Awaited<ReturnType<typeof createAuthenticatedMCPClient>>["client"],
): Promise<RunningWorkflowExecution> {
  const run = await quickTaskAtIntake(client);
  const { workspace } = run;
  await advanceWorkflowExecution(client, run, {
    task_file: `${workspace}/task.md`,
    execution_file: `${workspace}/execution.md`,
    operating_mode: "autonomous",
    progress_scope_outcome: "Task contract captured",
    execution_note: "Show the repair loop",
  });
  await advanceWorkflowExecution(client, run, {
    current_plan_file: `${workspace}/plans/001/plan.md`,
    plan_steps: [{ title: "Parse" }, { title: "Build" }, { title: "Verify" }],
    progress_plan_outcome: "Three-unit plan ready for review",
  });
  await advanceWorkflowExecution(client, run, {
    review_file: `${workspace}/plans/001/review.md`,
    issues_count: 1,
    progress_plan_outcome: "Plan review found a blocking issue",
  });
  await advanceWorkflowExecution(client, run, {
    current_plan_file: `${workspace}/plans/002/plan.md`,
    plan_steps: [{ title: "Parse" }, { title: "Build" }, { title: "Verify" }],
    progress_plan_outcome: "Corrected plan replaced the rejected revision",
  });
  return run;
}
