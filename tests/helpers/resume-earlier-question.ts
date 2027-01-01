import { executionFixture } from "../fixtures/execution.js";
import { expect } from "@jest/globals";
import { readFileSync } from "node:fs";
import { type WorkflowGraph } from "@mcp-moira/workflow-engine";

import { acceptedReplies, caseReplies } from "./case-replies.js";
import { loadCases } from "./simulation-cases.js";

/** Archived answers stop at the saved question. Only subsequent answers use the current schema. */
export function upgradeReplies(
  fixture: string,
  nodeId: string,
  caseId: string,
  executionId: string,
) {
  const archive = loadCases(`tests/fixtures/task-identity-earlier/${fixture}.yaml`);
  const before = archive.cases.find((c) => c.id === "identity-" + nodeId);
  if (!before || before.expect.at !== nodeId)
    throw new Error("Missing historical pause at " + nodeId);
  const { actions } = caseReplies(archive.workflow, caseId, executionId);
  const index = actions.findIndex((a) => a.at === nodeId);
  if (index < 0) throw new Error(`Missing ${nodeId} in ${caseId}`);
  return { before: acceptedReplies(before, executionId), after: actions.slice(index) };
}

/** An already open question must not acquire an automatic reminder on save or recovery. */
export async function resumeEarlierQuestion(
  current: WorkflowGraph,
  options: {
    fixture: string;
    nodeId: string;
    /** A newly marked question may wait for a person without scheduling a message. */
    gateWaitingAfterUpdate?: boolean;
    caseId: string;
    variables?: Record<string, unknown>;
  },
) {
  const earlier = JSON.parse(
    readFileSync(
      new URL(`../fixtures/task-identity-earlier/${options.fixture}.json.fixture`, import.meta.url),
      "utf8",
    ),
  ) as WorkflowGraph;
  const userId = "question-owner";
  const { repository, executor, diagnose, recover } = executionFixture();
  await repository.saveWorkflow(earlier, userId);
  const executionId = await executor.startWorkflow(earlier, undefined, userId);
  const present = (id: string) =>
    executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
  const step = async (input?: Record<string, unknown>) => {
    const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
    return executor.executeStep(executionId, input, undefined, { userId, attemptId });
  };
  await present(executionId);

  const read = async () => (await repository.getExecution(executionId))!;
  const { nodeId } = options;
  const { before, after } = upgradeReplies(options.fixture, nodeId, options.caseId, executionId);
  for (const answer of before) {
    expect((await read()).waitingForInputNodeId).toBe(answer.at);
    await step(answer.input);
  }
  const paused = await read();
  const response = after[0].input;
  async function advance() {
    const reply = after.shift();
    if (!reply) throw new Error("No more replies in " + options.caseId);
    expect((await read()).waitingForInputNodeId).toBe(reply.at);
    return step(reply.input);
  }
  const wait = {
    executionId,
    workflowVersion: earlier.metadata.version,
    currentNodeId: nodeId,
    waitingForInputNodeId: nodeId,
    gateWaiting: options.gateWaitingAfterUpdate ?? false,
  };
  expect(paused).toMatchObject({ ...wait, gateWaiting: false });
  const attempt = await repository.getCurrentExecutionAttempt(executionId, userId);
  await repository.saveWorkflow(current, userId);
  expect(await read()).toMatchObject(wait);
  await expect(step(response)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");
  await repository.acknowledgeGuidance(executionId, userId, current.metadata.version);
  const confirmed = await read();
  expect(await diagnose(confirmed, attempt)).toMatchObject({
    continuable: false,
    causes: expect.arrayContaining([
      expect.objectContaining({ kind: "continuation_changed", blocks: true }),
    ]),
  });
  await expect(step(response)).rejects.toThrow("ATTEMPT_STALE");
  const recovered = await recover(confirmed, nodeId, options.variables ?? {});
  if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
  expect(await read()).toMatchObject(wait);
  const next = await advance();
  const resumed = await read();
  expect(resumed.visits?.filter((visit) => visit.nodeId === nodeId)).toMatchObject([
    { seq: paused.visits!.at(-1)!.seq, exitKey: expect.any(String) },
  ]);
  return { question: recovered.result.presentation, next, resumed, read, advance };
}
