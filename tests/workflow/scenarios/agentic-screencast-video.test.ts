import { executionFixture } from "../../fixtures/execution.js";
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import { type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

import { upgradeReplies } from "../../helpers/resume-earlier-question.js";
const slug = "agentic-screencast-video";
describe("Agentic Screencast Video", () => {
  test.each(["approve-draft", "approve-film"])(
    "a 3.0.1 wait at %s survives the upgrade only for its open visit",
    async (nodeId) => {
      const earlier = JSON.parse(
        readFileSync(
          new URL(
            "../../fixtures/task-identity-earlier/agentic-screencast-video-3.0.1.json.fixture",
            import.meta.url,
          ),
          "utf8",
        ),
      ) as WorkflowGraph;
      const current = catalogGraph(slug);
      const userId = "film-owner";
      const { repository, executor, diagnose, recover } = executionFixture();
      await repository.saveWorkflow(earlier, userId);
      const executionId = await executor.startWorkflow(earlier, undefined, userId);
      const present = (id: string) =>
        executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
      const step = async (answer: Record<string, unknown>) => {
        const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
        await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
      };
      await present(executionId);
      const { before, after } = upgradeReplies(
        "agentic-screencast-video-3.0.1",
        nodeId,
        nodeId === "approve-draft"
          ? "approve-draft-returns-stage-to-stage"
          : "approve-film-returns-sound-to-authorize-sound",
        executionId,
      );
      const submit = async (answer: (typeof before)[number]) => {
        expect((await repository.getExecution(executionId))!.waitingForInputNodeId).toBe(answer.at);
        await step(answer.input);
      };
      for (const answer of before) await submit(answer);
      const repeat = after.findIndex((a, i) => i > 0 && a.at === nodeId);
      expect(repeat).toBeGreaterThan(0);
      const approval = after[repeat].input;
      expect(approval).toEqual({ choice: "approve" });
      const wait = { executionId, currentNodeId: nodeId, gateWaiting: true };
      expect(await repository.getExecution(executionId)).toMatchObject(wait);
      const attempt = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
      await repository.saveWorkflow(current, userId);
      await repository.acknowledgeGuidance(executionId, userId, current.metadata.version);
      const confirmed = (await repository.getExecution(executionId))!;
      expect(confirmed).toMatchObject(wait);
      expect(await diagnose(confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({ kind: "continuation_changed", blocks: true }),
        ]),
      });
      await expect(
        executor.executeStep(executionId, approval, undefined, {
          userId,
          attemptId: attempt.attemptId,
        }),
      ).rejects.toThrow("ATTEMPT_STALE");
      const recovery = await recover(confirmed, nodeId, {});
      expect(recovery).toMatchObject({ outcome: "recovered" });
      expect(await repository.getExecution(executionId)).toMatchObject(wait);
      for (const answer of after.slice(0, repeat)) await submit(answer);
      expect(await repository.getExecution(executionId)).toMatchObject({
        ...wait,
        gateWaiting: false,
      });
    },
  );
});
