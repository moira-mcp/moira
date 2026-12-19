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
import { calculateCoverage } from "../../helpers/coverage-calculator.js";
import { runNotificationScenario } from "../../helpers/notification-scenario.js";
import {
  runScenario,
  type TestScenario,
  type ScenarioResult,
} from "../../helpers/scenario-runner.js";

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
  "inspect-file": { inspection: "reported", progress_result_outcome: "An audio track is present" },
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

const paid = { audio: "paid", allow_paid: false };
const deliverOnly = { allow_commit: false, allow_delivery: true };
const both = { allow_commit: true, allow_delivery: true };
const effects = ["commit", "deliver"];
const inspection = {
  ...commission,
  scope: "inspect",
  goal: "Check for audio",
  allow_paid: true,
  allow_commit: true,
  allow_delivery: true,
};
const cases: TestScenario[] = [
  scenario(
    "check an existing export even when all permissions are available",
    { commission: inspection },
    ["guide", "inspect-file", "end"],
    ["narrative", "stage", "authorize-sound", "produce", "watch", ...effects, "handoff"],
  ),
  scenario(
    "a new direct demonstration needs one reading before production",
    {
      commission: { ...commission, scope: "direct", goal: "Show how to turn a page" },
      "authorize-sound": { audio: "silent", allow_paid: false },
    },
    ["stage", "read-draft", "produce", "watch", "handoff", "end"],
    ["narrative", "approve-draft", "approve-film", "paid", ...effects],
  ),
  scenario(
    "an edit without an accepted baseline must be read before recording",
    { commission: { ...commission, scope: "edit", goal: "Change the explanation" } },
    ["stage", "read-draft", "authorize-sound", "produce", "watch", "end"],
    ["narrative", "paid", ...effects],
  ),
  scenario(
    "a caption move preserves the existing sound and may be committed locally",
    {
      commission: { ...commission, scope: "edit", goal: "Move the caption", allow_commit: true },
      stage: { ...accepted.stage, draft: "reuse" },
      "commit-policy": { allow_commit: true, allow_delivery: false },
    },
    ["stage", "watch", "commit", "handoff", "end"],
    ["narrative", "read-draft", "paid", "deliver"],
  ),
  scenario(
    "a permitted handoff with local speech needs no commit",
    {
      commission: { ...commission, allow_delivery: true },
      "authorize-sound": { audio: "local", allow_paid: false },
      "commit-policy": deliverOnly,
    },
    ["read-draft", "watch", "deliver", "end"],
    ["paid", "commit"],
  ),
  scenario(
    "approval of a draft does not pay for narration",
    { commission: interactive, "authorize-sound": paid },
    ["approve-draft", "paid", "limit", "end-limited"],
    ["produce", "watch", "handoff", ...effects],
  ),
  scenario(
    "paid narration and both optional actions are authorized",
    {
      commission: { ...commission, allow_paid: true, ...both },
      "authorize-sound": { ...paid, allow_paid: true },
      "commit-policy": both,
    },
    ["read-draft", "paid", "produce", "watch", "commit", "deliver", "end"],
    ["approve-draft", "approve-film"],
  ),
  scenario(
    "modified files cannot be sent after a commit",
    {
      commission: { ...commission, ...both },
      "commit-policy": both,
      commit: { file: "changed" },
    },
    ["commit", "limit", "end-limited"],
    ["deliver", "handoff"],
  ),
  scenario(
    "an unconfirmed send keeps the accepted export and reports a limited result",
    {
      "commit-policy": deliverOnly,
      handoff: {
        outcome: "limited",
        progress_result_outcome: "Local file accepted, delivery unconfirmed",
      },
    },
    ["deliver", "handoff", "end-limited"],
    ["end", "limit"],
  ),
  scenario(
    "a paid repair stops when the original permission no longer applies",
    {
      commission: { ...commission, allow_paid: true },
      "authorize-sound": [{ ...paid, allow_paid: true }, paid],
      watch: { verdict: "sound", progress_result_outcome: "Mistranscribed figure" },
    },
    ["watch", "paid", "limit", "end-limited"],
    ["handoff", ...effects],
  ),
  scenario(
    "a new permission at the audio step authorizes synthesis",
    { "authorize-sound": { ...paid, allow_paid: true } },
    ["paid", "produce", "watch", "handoff", "end"],
    effects,
  ),
  scenario(
    "revoking both permissions keeps the accepted result local",
    { commission: { ...commission, ...both } },
    ["watch", "handoff", "end"],
    effects,
  ),
  scenario(
    "the owner reserves only the draft in autonomous mode",
    { commission: { ...commission, owner_draft: true } },
    ["approve-draft", "watch", "end"],
    ["approve-film"],
  ),
  scenario(
    "the owner reserves only the final cut in autonomous mode",
    { commission: { ...commission, owner_final: true } },
    ["watch", "approve-film", "end"],
    ["approve-draft"],
  ),
  {
    ...scenario(
      "a revised brief revokes the old spending and handoff decisions",
      {
        commission: [
          { ...commission, allow_paid: true, allow_delivery: true },
          { ...commission, goal: "Explain a different tide" },
        ],
        "authorize-sound": paid,
      },
      ["revise-film", "paid", "end-limited"],
      ["produce", ...effects],
    ),
    teleportAfter: { afterNode: "read-draft", teleportTo: "revise-film" },
  },
];

const blocked = [
  ["commission", "readiness", "blocked", "guide"],
  ["narrative", "story", "blocked", "stage"],
  ["study-part", "result", "blocked", "compose-part"],
  ["compose-part", "result", "blocked", "author-part"],
  ["author-part", "result", "blocked", "check-part"],
  ["check-part", "result", "blocked", "integrate-parts"],
  ["integrate-parts", "result", "blocked", "stage"],
  ["stage", "draft", "blocked", "read-draft"],
  ["read-draft", "verdict", "blocked", "approve-draft"],
  ["approve-draft", "choice", "stop", "authorize-sound"],
  ["authorize-sound", "audio", "blocked", "produce"],
  ["produce", "result", "blocked", "watch"],
  ["watch", "verdict", "blocked", "approve-film"],
  ["approve-film", "choice", "stop", "commit-policy"],
  ["inspect-file", "inspection", "blocked", "end"],
] as const;

for (const [node, field, value, next] of blocked) {
  const request = node === "inspect-file" ? inspection : interactive;
  cases.push(
    scenario(
      `${node} cannot proceed after ${value}`,
      {
        commission: request,
        [node]: {
          ...(node === "narrative" ? narrative : accepted[node]),
          [field]: value,
          ...(node === "narrative" ? { work_parts: [] } : {}),
        },
      },
      [node, "limit", "end-limited"],
      [next, "handoff", ...effects],
    ),
  );
}

const repairs = [
  ["study-part", "result", "deepen", "study-part"],
  ["study-part", "result", "replan", "narrative"],
  ["compose-part", "result", "research", "study-part"],
  ["compose-part", "result", "replan", "narrative"],
  ["author-part", "result", "research", "study-part"],
  ["author-part", "result", "replan", "narrative"],
  ["check-part", "result", "repair", "compose-part"],
  ["check-part", "result", "research", "study-part"],
  ["check-part", "result", "replan", "narrative"],
  ["integrate-parts", "result", "replan", "narrative"],
  ["stage", "draft", "story", "narrative"],
  ["read-draft", "verdict", "story", "narrative"],
  ["read-draft", "verdict", "stage", "stage"],
  ["approve-draft", "choice", "story", "narrative"],
  ["approve-draft", "choice", "stage", "stage"],
  ["authorize-sound", "audio", "story", "narrative"],
  ["authorize-sound", "audio", "stage", "stage"],
  ...(["produce", "watch", "approve-film"] as const).flatMap((node) => {
    const field = { produce: "result", watch: "verdict", "approve-film": "choice" }[node];
    return [
      [node, field, "story", "narrative"],
      [node, field, "stage", "stage"],
      [node, field, "sound", "authorize-sound"],
    ] as const;
  }),
] as const;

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

  test("the bundled graph enforces scope, review, repair and permission boundaries", async () => {
    const graph = catalogGraph(slug);
    const results: ScenarioResult[] = [];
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
      results.push(result);
      return result;
    }
    for (const item of cases) await run(item);
    await run(
      scenario(
        "a required commit failed without changing the file",
        {
          commission: { ...commission, ...both },
          "commit-policy": both,
          commit: { file: "blocked" },
        },
        ["commit", "limit", "end-limited"],
        ["deliver", "handoff"],
      ),
    );
    const repair = { ...accepted["integrate-parts"], result: "repair" };
    const join = await run({
      ...scenario(
        "a lost transition reopens only its affected passage before checking the whole",
        {
          narrative: { ...narrative, work_parts: [{ title: "Cause" }, { title: "Effect" }] },
          "integrate-parts": [
            repair,
            { ...repair, work_parts: [{ title: "Cause" }] },
            accepted["integrate-parts"],
          ],
        },
        ["reopen-parts", "read-draft", "end"],
        effects,
      ),
      allowValidationErrorsAt: ["integrate-parts"],
    });
    expect(join.inputSubmissionCounts["integrate-parts"]).toBe(3);
    expect(join.inputSubmissionCounts.narrative).toBe(1);
    expect(join.inputSubmissionCounts["author-part"]).toBe(3);
    expect(join.finalContext.work_parts).toEqual([{ title: "Cause" }]);
    expect(join.finalContext.part_count).toBe(1);
    expect(join.finalContext.part_title).toBe("Cause");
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
    const split = await run({
      ...scenario(
        "a question or local repair keeps the same passage until acceptance",
        {
          narrative: [
            { ...narrative, work_parts: [] },
            { ...narrative, work_parts: [{ title: "Cause" }, { title: "Effect" }] },
          ],
          "study-part": [{ result: "deepen" }, { result: "grounded" }, { result: "grounded" }],
          "check-part": [{ result: "repair" }, { result: "accepted" }, { result: "accepted" }],
        },
        ["integrate-parts", "read-draft", "end"],
      ),
      allowValidationErrorsAt: ["narrative"],
    });
    expect(split.inputSubmissionCounts.narrative).toBe(2);
    expect(split.finalContext.part_number).toBe(3);
    expect(split.finalContext.part_title).toBe("Effect");
    const finished = split.visits
      .filter((visit) => visit.exitKey !== null)
      .map((visit) => visit.nodeId);
    expect(
      finished.filter((id) =>
        ["open-part", "compose-part", "check-part", "integrate-parts"].includes(id),
      ),
    ).toEqual([
      "open-part",
      "compose-part",
      "check-part",
      "compose-part",
      "check-part",
      "open-part",
      "compose-part",
      "check-part",
      "integrate-parts",
    ]);
    const changed = await run({
      ...scenario(
        "an inspection after a changed brief has no previous work left in progress",
        { commission: [commission, inspection] },
        ["inspect-file", "end"],
        ["stage", "produce"],
      ),
      teleportAfter: { afterNode: "author-part", teleportTo: "revise-film" },
    });
    expect(changed.finalContext.work_parts).toEqual([]);
    expect(changed.finalContext.part_count).toBe(0);
    for (const scope of ["direct", "edit"]) {
      // A new claim in a short cut requires the full story review before any paid recording.
      const revised = await run({
        ...scenario(
          `a meaning change cannot retain ${scope} scope`,
          {
            commission: { ...commission, scope },
            stage: [{ ...accepted.stage, draft: "story" }, accepted.stage],
            narrative: [{ ...accepted.narrative, scope }, accepted.narrative],
            "authorize-sound": { ...paid, allow_paid: true },
          },
          ["narrative", "read-draft", "paid", "watch", "end"],
        ),
        allowValidationErrorsAt: ["narrative"],
      });
      expect(revised.inputSubmissionCounts.narrative).toBe(2);
      expect(revised.finalContext.scope).toBe("story");
      expect(revised.visitedNodes.indexOf("read-draft")).toBeLessThan(
        revised.visitedNodes.indexOf("paid"),
      );
    }
    for (const [node, field, cause, target] of repairs) {
      const approve = accepted[node];
      const repaired = await run(
        scenario(
          `${node} returns ${cause} to ${target}`,
          {
            commission: interactive,
            [node]: [{ ...approve, [field]: cause }, approve],
          },
          ["read-draft", "approve-film", "handoff", "end"],
        ),
      );
      // A repeated review or approval must follow the actual repair, before the next effect.
      const route = repaired.visits.filter((v) => v.exitKey !== null).map((v) => v.nodeId);
      const refusal = route.indexOf(node);
      expect(refusal).toBeGreaterThanOrEqual(0);
      expect(route[refusal + 1]).toBe(target);
      expect(route.indexOf(node, refusal + 1)).toBeGreaterThan(refusal);
      expect(route.indexOf("watch", refusal + 1)).toBeGreaterThan(refusal);
    }
    const coverage = calculateCoverage(graph, results);
    expect(coverage.unvisitedNodes).toEqual([]);
    expect(coverage.uncoveredBranches).toEqual([]);
  });
});
