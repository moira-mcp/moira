import { expect } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  diagnoseContinuation,
  type GraphExecutionEngine,
  InMemoryRepository,
  recoverContinuation,
  UniversalGraphExecutor,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";

/** An already open question must not acquire an automatic reminder on save or recovery. */
export async function resumeEarlierQuestion(
  current: WorkflowGraph,
  options: {
    fixture: string;
    nodeId: string;
    /** A newly marked question may wait for a person without scheduling a message. */
    gateWaitingAfterUpdate?: boolean;
    answers: (Record<string, unknown> | undefined)[];
    engineSetup?: (engine: GraphExecutionEngine) => void;
    variables?: Record<string, unknown>;
    response: Record<string, unknown>;
  },
) {
  const earlier = JSON.parse(
    readFileSync(`tests/fixtures/task-identity-earlier/${options.fixture}.json.fixture`, "utf8"),
  ) as WorkflowGraph;
  const userId = "question-owner";
  const repository = new InMemoryRepository();
  const executor = new UniversalGraphExecutor(repository);
  options.engineSetup?.((executor as unknown as { graphEngine: GraphExecutionEngine }).graphEngine);
  await repository.saveWorkflow(earlier, userId);
  const executionId = await executor.startWorkflow(earlier, undefined, userId);
  const present = (id: string) =>
    executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
  const step = async (input?: Record<string, unknown>) => {
    const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
    return executor.executeStep(executionId, input, undefined, { userId, attemptId });
  };
  await present(executionId);
  for (const answer of options.answers) await step(answer);
  const read = async () => (await repository.getExecution(executionId))!;
  const paused = await read();
  const { nodeId, response } = options;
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
  expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
    continuable: false,
    causes: expect.arrayContaining([
      expect.objectContaining({ kind: "continuation_changed", blocks: true }),
    ]),
  });
  await expect(step(response)).rejects.toThrow("ATTEMPT_STALE");
  const recovered = await recoverContinuation(
    repository,
    confirmed,
    nodeId,
    options.variables ?? {},
    present,
  );
  if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
  expect(await read()).toMatchObject(wait);
  const next = await step(response);
  const resumed = await read();
  expect(resumed.visits?.filter((visit) => visit.nodeId === nodeId)).toMatchObject([
    { seq: paused.visits!.at(-1)!.seq, exitKey: expect.any(String) },
  ]);
  return { question: recovered.result.presentation, next, resumed, read, step };
}
