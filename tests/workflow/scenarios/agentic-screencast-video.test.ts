import { describe, expect, test } from "@jest/globals";
import { MaterializeHandler } from "@mcp-moira/workflow-engine";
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
const accepted = {
  commission,
  guide: {},
  narrative: {
    story: "ready",
    scope: "story",
    progress_story_outcome: "The explanation follows the source",
    progress_draft_outcome: "Pending",
    progress_result_outcome: "Pending",
  },
  stage: {
    draft: "ready",
    progress_draft_outcome: "Preview ready",
    progress_result_outcome: "Pending",
  },
  "read-draft": { verdict: "pass", progress_draft_outcome: "Causal link understood" },
  "approve-draft": { choice: "approve" },
  "authorize-sound": { audio: "recorded", allow_paid: false },
  produce: { result: "ready", progress_result_outcome: "Decoded the full export" },
  watch: { verdict: "pass", progress_result_outcome: "Final cut reviewed" },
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
    "one silent gesture needs no extra draft review",
    {
      commission: { ...commission, scope: "direct", goal: "Show how to turn a page" },
      "authorize-sound": { audio: "silent", allow_paid: false },
    },
    ["stage", "produce", "watch", "handoff", "end"],
    ["narrative", "read-draft", "approve-draft", "approve-film", "paid", ...effects],
  ),
  scenario(
    "a caption move preserves the existing sound and may be committed locally",
    {
      commission: { ...commission, scope: "edit", goal: "Move the caption", allow_commit: true },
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
        [node]: { ...accepted[node], [field]: value },
      },
      [node, "limit", "end-limited"],
      [next, "handoff", ...effects],
    ),
  );
}

const repairs = [
  ["stage", "draft", "story", "narrative"],
  ["read-draft", "verdict", "story", "narrative"],
  ["read-draft", "verdict", "stage", "stage"],
  ["approve-draft", "choice", "story", "narrative"],
  ["approve-draft", "choice", "stage", "stage"],
  ["authorize-sound", "audio", "story", "narrative"],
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
  test("interactive decisions are real waits on the draft and the reviewed export", async () => {
    const result = await runNotificationScenario(catalogGraph(slug), {
      mockInputs: { ...accepted, commission: interactive },
    });
    expect(result.pauses.filter((p) => p.gateWaiting).map((p) => p.nodeId)).toEqual([
      "approve-draft",
      "approve-film",
    ]);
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
