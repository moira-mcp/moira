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
import { runNotificationScenario } from "../../helpers/notification-scenario.js";
import { runScenario, type TestScenario } from "../../helpers/scenario-runner.js";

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
  commission,
  guide: {},
  narrative: { ...narrative, onePartReason: "One change of direction answers the whole question" },
  "study-part": { result: "grounded" },
  "compose-part": { result: "ready" },
  "author-part": { result: "written" },
  "check-part": { result: "accepted" },
  "integrate-parts": { result: "integrated", progress_story_outcome: "The turn is explained" },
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
  "approve-film": { choice: "approve" },
  "commit-policy": { allow_commit: false, allow_delivery: false },
  commit: { file: "unchanged" },
  deliver: {},
  handoff: { outcome: "complete", progress_result_outcome: "Accepted local copy" },
  limit: { progress_result_outcome: "Work stopped with an explicit limitation" },
};

function scenario(
  name: string,
  inputs: TestScenario["mockInputs"],
  reaches: string[],
  avoids: string[] = [],
): TestScenario {
  return {
    name,
    mockInputs: { ...accepted, ...inputs },
    expect: { status: "completed", reaches, avoids },
  };
}

const effects = ["commit", "deliver"];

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

  test("interactive approval first checks existing decisions without sending an automatic notice", async () => {
    const result = await runNotificationScenario(catalogGraph(slug), {
      mockInputs: { ...accepted, commission: interactive },
    });
    expect(result.pauses.filter((p) => p.gateWaiting)).toEqual([]);
    expect(
      result.route.filter((node) =>
        ["read-draft", "approve-draft", "watch", "approve-film"].includes(node),
      ),
    ).toEqual(["read-draft", "approve-draft", "watch", "approve-film"]);
  });

  test("stop reasons, review evidence and active passage survive the appropriate retries", async () => {
    const graph = catalogGraph(slug);
    async function run(item: TestScenario) {
      const result = await runScenario(graph, item, {
        engineSetup(engine) {
          const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
            .nodeHandlers;
          handlers.set(
            "materialize",
            new MaterializeHandler(
              { createMaterializeToken: () => "scenario-token" },
              () => "https://moira.example",
            ),
          );
        },
      });
      expect({
        name: item.name,
        passed: result.passed,
        error: result.error,
        failed: result.failedExpectations,
      }).toEqual({ name: item.name, passed: true });
      return result;
    }
    const reason = "The parent owns production and requested only one capture";
    const limits: string[] = [];
    const captureLimit = ({ directive }: { directive?: string }) => {
      limits.push(directive ?? "");
      return accepted.limit;
    };
    await run(
      scenario(
        "a tool-only assignment returns to the caller with the reason intact",
        {
          commission: { ...commission, readiness: "blocked", progress_result_outcome: reason },
          limit: captureLimit,
        },
        ["limit", "end-limited"],
        ["guide", "stage", "produce", ...effects],
      ),
    );
    await run(
      scenario(
        "a later stop does not reuse an old intake summary",
        {
          narrative: {
            ...narrative,
            story: "blocked",
            work_parts: [],
            progress_result_outcome: reason,
          },
          limit: captureLimit,
        },
        ["narrative", "limit", "end-limited"],
        ["produce", ...effects],
      ),
    );
    expect(limits).toHaveLength(2);
    expect(limits[0]).toContain(reason);
    expect(limits[1]).toBeTruthy();
    expect(limits[1]).not.toContain(reason);
    const unsupported = await run({
      ...scenario(
        "one passage needs a reason and both acceptances need audience evidence",
        {
          narrative: [narrative, { ...narrative, onePartReason: " " }, accepted.narrative],
          "read-draft": [
            { verdict: "pass", progress_draft_outcome: "Text matches" },
            accepted["read-draft"],
          ],
          watch: [
            { verdict: "pass", audienceEvidence: " ", progress_result_outcome: "Ready" },
            accepted.watch,
          ],
        },
        ["read-draft", "watch", "handoff", "end"],
        effects,
      ),
      allowValidationErrorsAt: ["narrative", "read-draft", "watch"],
    });
    expect(unsupported.inputSubmissionCounts.narrative).toBe(3);
    expect(unsupported.inputSubmissionCounts["read-draft"]).toBe(2);
    expect(unsupported.inputSubmissionCounts.watch).toBe(2);
    const composed: unknown[] = [];
    const split = await run({
      ...scenario(
        "a question or local repair keeps the same passage until acceptance",
        {
          narrative: [
            { ...narrative, work_parts: [] },
            { ...narrative, work_parts: [{ title: "Cause" }, { title: "Effect" }] },
          ],
          "study-part": [{ result: "deepen" }, { result: "grounded" }, { result: "grounded" }],
          "compose-part": ({ variables }) => {
            composed.push(variables.part_title);
            return accepted["compose-part"];
          },
          "check-part": [{ result: "repair" }, { result: "accepted" }, { result: "accepted" }],
        },
        ["integrate-parts", "read-draft", "end"],
      ),
      allowValidationErrorsAt: ["narrative"],
    });
    expect(split.inputSubmissionCounts.narrative).toBe(2);
    expect(split.finalContext.part_number).toBe(3);
    expect(split.finalContext.part_title).toBe("Effect");
    expect(composed).toEqual(["Cause", "Cause", "Effect"]);
    const finished = split.visits
      .filter((visit) => visit.exitKey !== null)
      .map((visit) => visit.nodeId);
    expect(
      finished.filter((id) =>
        ["study-part", "compose-part", "check-part", "integrate-parts"].includes(id),
      ),
    ).toEqual([
      "study-part",
      "study-part",
      "compose-part",
      "check-part",
      "compose-part",
      "check-part",
      "study-part",
      "compose-part",
      "check-part",
      "integrate-parts",
    ]);
  });
});
