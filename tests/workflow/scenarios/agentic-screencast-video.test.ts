import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  diagnoseContinuation,
  InMemoryRepository,
  MaterializeHandler,
  recoverContinuation,
  UniversalGraphExecutor,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const slug = "agentic-screencast-video";
const commission = {
  work_parts: [],
  readiness: "ready",
  workspace_path: "./moira-ws/film/",
  operating_mode: "autonomous",
  goal: "Explain why the tide turns",
  scope: "story",
  owner_draft: false,
  owner_final: false,
  allow_paid: false,
  allow_commit: false,
  allow_delivery: false,
  progress_story_outcome: "Pending",
  progress_draft_outcome: "Pending",
  progress_result_outcome: "Pending",
};
const interactive = { ...commission, operating_mode: "interactive" };
const narrative = {
  work_parts: [{ title: "The turn" }],
  story: "ready",
  scope: "story",
  progress_story_outcome: "The explanation follows the source",
  progress_draft_outcome: "Pending",
  progress_result_outcome: "Pending",
};
const accepted = {
  stage: {
    draft: "ready",
    progress_draft_outcome: "Preview ready",
    progress_result_outcome: "Pending",
  },
  "read-draft": {
    verdict: "pass",
    audienceEvidence: "The draft shows the water reverse against the same marker",
    progress_draft_outcome: "Causal link understood",
  },
  "approve-draft": { choice: "approve" },
  "authorize-sound": { audio: "recorded", allow_paid: false },
  produce: { result: "ready", progress_result_outcome: "Decoded the full export" },
  watch: {
    verdict: "pass",
    audienceEvidence: "The marker stays in view during the turn",
    progress_result_outcome: "Final cut reviewed",
  },
};

describe("Agentic Screencast Video", () => {
  test.each(["approve-draft", "approve-film"])(
    "a 3.0.1 wait at %s survives the upgrade only for its open visit",
    async (nodeId) => {
      const earlier = JSON.parse(
        readFileSync(
          "tests/fixtures/task-identity-earlier/agentic-screencast-video-3.0.1.json.fixture",
          "utf8",
        ),
      ) as WorkflowGraph;
      const current = catalogGraph(slug);
      const userId = "film-owner";
      const repository = new InMemoryRepository();
      const executor = new UniversalGraphExecutor(repository);
      const { graphEngine } = executor as unknown as {
        graphEngine: { nodeHandlers: Map<string, MaterializeHandler> };
      };
      graphEngine.nodeHandlers.set(
        "materialize",
        new MaterializeHandler(
          { createMaterializeToken: () => "scenario-token" },
          () => "https://moira.example",
        ),
      );
      await repository.saveWorkflow(earlier, userId);
      const executionId = await executor.startWorkflow(earlier, undefined, userId);
      const present = (id: string) =>
        executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
      const step = async (answer: Record<string, unknown>) => {
        const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
        await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
      };
      await present(executionId);
      const { work_parts: _parts, ...oldRequest } = interactive;
      const { work_parts: _queue, ...oldStory } = narrative;
      const draft = nodeId === "approve-draft";
      for (const answer of [
        oldRequest,
        {},
        oldStory,
        accepted.stage,
        { verdict: "pass", progress_draft_outcome: "Reviewed draft" },
        ...(draft
          ? []
          : [
              accepted["approve-draft"],
              accepted["authorize-sound"],
              accepted.produce,
              { verdict: "pass", progress_result_outcome: "Reviewed export" },
            ]),
      ])
        await step(answer);
      const wait = { executionId, currentNodeId: nodeId, gateWaiting: true };
      expect(await repository.getExecution(executionId)).toMatchObject(wait);
      const attempt = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
      await repository.saveWorkflow(current, userId);
      await repository.acknowledgeGuidance(executionId, userId, current.metadata.version);
      const confirmed = (await repository.getExecution(executionId))!;
      expect(confirmed).toMatchObject(wait);
      expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({ kind: "continuation_changed", blocks: true }),
        ]),
      });
      await expect(
        executor.executeStep(executionId, { choice: "approve" }, undefined, {
          userId,
          attemptId: attempt.attemptId,
        }),
      ).rejects.toThrow("ATTEMPT_STALE");
      const recovery = await recoverContinuation(repository, confirmed, nodeId, {}, present);
      expect(recovery).toMatchObject({ outcome: "recovered" });
      expect(await repository.getExecution(executionId)).toMatchObject(wait);
      await step({ choice: draft ? "stage" : "sound" });
      for (const answer of draft
        ? [accepted.stage, accepted["read-draft"]]
        : [accepted["authorize-sound"], accepted.produce, accepted.watch])
        await step(answer);
      expect(await repository.getExecution(executionId)).toMatchObject({
        ...wait,
        gateWaiting: false,
      });
    },
  );
});
