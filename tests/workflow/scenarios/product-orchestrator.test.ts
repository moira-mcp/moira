import { describe, expect, test } from "@jest/globals";
import { type GraphExecutionEngine, MaterializeHandler } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { runScenario, type MockInput, type TestScenario } from "../../helpers/scenario-runner.js";

const workflow = catalogGraph("product-orchestrator");
function useMaterializeGrant(engine: GraphExecutionEngine): void {
  const handlers = (engine as unknown as { nodeHandlers: Map<string, MaterializeHandler> })
    .nodeHandlers;
  handlers.set(
    "materialize",
    new MaterializeHandler(
      { createMaterializeToken: () => "product-scenario-token" },
      () => "https://moira.example",
    ),
  );
}

const ready = { intake_outcome: "ready", operating_mode: "autonomous" };
const frame = {
  direction: "continue",
  requirements_ref: "requirements/001.md",
  goal_summary: "Identify the pickup branch before confirming a booking.",
  code_scope: "final",
  delivery_request: "requested",
};
const develop = {
  route: "child",
  workflow: "moira/software-development-flow",
  assignment_ref: "pickup-selector",
};
const linked = {
  binding: "linked",
  expected_id: "engineer",
  child_id: "engineer",
  actual_workflow: develop.workflow,
};
const whole = {
  stage: "whole",
  candidate_ref: "selector-v2",
  for_requirements: frame.requirements_ref,
  for_assignment: develop.assignment_ref,
  observed_id: linked.child_id,
  plan: 1,
  unit: 2,
  attempt: "final-request",
};
const accepted = {
  verdict: "accept",
  review_ref: "assessment-2",
  reviewed_ref: whole.candidate_ref,
  reviewed_requirements: frame.requirements_ref,
  basis: "The confirmation names the branch selected in this booking.",
  choice: "routine",
};
const closed = {
  outcome: "closed",
  actual_child: linked.child_id,
  closed_ref: whole.candidate_ref,
  closed_requirements: frame.requirements_ref,
  engineering: "passed",
  local_closure: "settled",
  finding: "Engineering delivered the reviewed selector.",
};
const decision = {
  decision_ref: "decision-2",
  reason: accepted.basis,
  next_owner: "booking owner",
};
const verified = {
  ...decision,
  state: "current",
  technical_status: "passed",
  verified_ref: whole.candidate_ref,
  verified_requirements: frame.requirements_ref,
};
const held = {
  ...decision,
  reason: "The current selection has not been verified.",
  technical_status: "blocked",
  product_status: "blocked",
};
const limited = {
  ...decision,
  reason: "The pilot lacks evidence from readers.",
  technical_status: "passed",
  product_status: "limited",
};
const sampleFrame = { ...frame, code_scope: "sample_and_final" };
const sample = {
  ...whole,
  stage: "sample",
  candidate_ref: "preview",
  unit: 1,
  attempt: "sample-request",
};
const preview = { ...accepted, review_ref: "assessment-1", reviewed_ref: sample.candidate_ref };
const confirm = {
  confirmed_ref: sample.candidate_ref,
  confirmed_child: linked.child_id,
  confirmed_assignment: develop.assignment_ref,
  sample_plan: sample.plan,
};
const sampled = {
  "frame-product": sampleFrame,
  "collect-result": [sample, whole],
  "review-product": [preview, accepted],
  "accept-sample": confirm,
};

async function run(
  name: string,
  changes: Record<string, MockInput> = {},
  options: Partial<TestScenario> = {},
) {
  const result = await runScenario(
    workflow,
    {
      name,
      mockInputs: {
        intake: ready,
        "materialize-workspace": {},
        "frame-product": frame,
        "choose-work": develop,
        "link-work": linked,
        "collect-result": whole,
        "review-product": accepted,
        "close-development": closed,
        "verify-outcome": verified,
        "hold-work": held,
        ...changes,
      },
      expect: { status: "completed", reaches: ["end"] },
      ...options,
    },
    { engineSetup: useMaterializeGrant },
  );
  expect([result.passed, result.error, result.failedExpectations ?? []]).toEqual([
    true,
    undefined,
    [],
  ]);
  return result;
}

describe("product-orchestrator", () => {
  test("a small product fix goes straight to one developer and only qualifies for a separate authority check", async () => {
    const r = await run("one developer", { "collect-result": { ...whole, unit: 1 } });
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.visitedNodes).not.toContain("accept-sample");
    expect(r.finalContext.end).toEqual({
      ...decision,
      requirements_ref: frame.requirements_ref,
      technical_status: "passed",
      product_status: "accepted",
      release_state: "eligible_for_caller_check",
    });
  });
  test("withdrawing delivery after closure preserves the accepted result and ends without permission", async () => {
    const revoked = {
      ...verified,
      state: "delivery_withdrawn",
      decision_ref: "amended",
      reason: "Only the merge request was withdrawn.",
    };
    const r = await run("late withdrawal", { ...sampled, "verify-outcome": revoked });
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({
      decision_ref: revoked.decision_ref,
      technical_status: "passed",
      product_status: "accepted",
      release_state: "held",
    });
    expect(r.visitedNodes).not.toContain("allow-check");
  });
  test("a lost verification source can be reported without inventing success or a reference", async () => {
    const r = await run("no verification source", {
      "verify-outcome": {
        ...decision,
        state: "hold",
        technical_status: "blocked",
        reason: "The accepted artifact is no longer accessible.",
      },
    });
    expect(r.finalContext.end).toMatchObject({
      technical_status: "blocked",
      product_status: "blocked",
      release_state: "held",
    });
  });
  test("a rejected sample goes back to the same developer before expansion", async () => {
    const bad = { ...sample, candidate_ref: "stale-preview", attempt: "first-request" };
    const r = await run("preview repair", {
      ...sampled,
      "collect-result": [bad, sample, whole],
      "review-product": [
        {
          verdict: "repair",
          reviewed_ref: bad.candidate_ref,
          reviewed_requirements: frame.requirements_ref,
          review_ref: "first-review",
          basis: "The previous branch is still visible.",
        },
        preview,
        accepted,
      ],
      "return-work": {
        route: "developer",
        returning_id: linked.child_id,
        disposition: "The active developer corrected the stale label.",
      },
    });
    expect(
      r.visits
        .filter(
          (v) =>
            v.exitKey != null &&
            ["link-work", "return-work", "accept-sample", "close-development"].includes(v.nodeId),
        )
        .map((v) => v.nodeId),
    ).toEqual(["link-work", "return-work", "accept-sample", "close-development"]);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });
  test.each(["retain", "continue"])(
    "late revision with sample disposition %s",
    async (direction) => {
      const edition = "requirements/002.md";
      const revised = {
        ...sampleFrame,
        requirements_ref: edition,
        delivery_request: "none",
        direction,
        ...(direction === "retain"
          ? { retained_ref: sample.candidate_ref, carry_basis: "Only delivery was withdrawn." }
          : {}),
      };
      const r = await run(
        "revision during development",
        {
          ...sampled,
          "frame-product": [sampleFrame, revised],
          "revise-product": {
            revision_reason:
              direction === "retain"
                ? "No release requested."
                : "The branch selection rule changed.",
          },
          "collect-result": [sample, { ...whole, for_requirements: edition }],
          "review-product": [preview, { ...accepted, reviewed_requirements: edition }],
          "close-development": { ...closed, closed_requirements: edition },
          "verify-outcome": { ...verified, verified_requirements: edition },
        },
        {
          teleportAfter: {
            afterNode: "accept-sample",
            visitNumber: 2,
            teleportTo: "revise-product",
          },
        },
      );
      expect(r.finalContext.end).toMatchObject({
        requirements_ref: edition,
        product_status: direction === "retain" ? "accepted" : "blocked",
        release_state: "held",
      });
      expect(r.inputSubmissionCounts["review-product"]).toBe(direction === "retain" ? 2 : 1);
    },
  );
  test("a new request during closure must be judged before a second close", async () => {
    const former = { ...whole, candidate_ref: "selector-v1", attempt: "earlier-request" };
    const r = await run("reopened review", {
      "collect-result": [former, whole],
      "review-product": [
        { ...accepted, reviewed_ref: former.candidate_ref, review_ref: "former-review" },
        accepted,
      ],
      "close-development": [
        {
          outcome: "renewed",
          actual_child: linked.child_id,
          finding: "Engineering returned for review after a documentation correction.",
        },
        closed,
      ],
    });
    expect(r.inputSubmissionCounts["review-product"]).toBe(2);
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ release_state: "eligible_for_caller_check" });
  });
  test("autonomy cannot settle a reserved decision or lift a product limitation", async () => {
    const r = await run("limited pilot", {
      "review-product": { ...accepted, verdict: "limited", choice: "reserved" },
      "verify-outcome": { ...verified, state: "hold", reason: limited.reason },
      "confirm-use": {
        answer: "approve",
        response: "Close engineering only.",
        confirmed_ref: whole.candidate_ref,
      },
    });
    expect(r.inputSubmissionCounts["confirm-use"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ ...limited, release_state: "held" });
    expect(r.visitedNodes).not.toContain("release-check");
  });
  test("a late limitation preserves verified engineering without reopening the child", async () => {
    const r = await run("readers were coached", {
      "verify-outcome": {
        ...verified,
        state: "hold",
        reason: "The readers were told which branch to choose.",
      },
    });
    expect(r.visitedNodes).not.toContain("release-check");
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.inputSubmissionCounts["mark-limited"]).toBeUndefined();
    expect(r.finalContext.end).toMatchObject({
      ...limited,
      reason: "The readers were told which branch to choose.",
      release_state: "held",
    });
  });
  const constrained = { ...accepted, verdict: "limited", basis: limited.reason };
  const reassessed = {
    ...verified,
    state: "restored",
    new_review_ref: "independent-observation",
    delivery_current: true,
    decision_ref: "whole-after-observation",
    reason: "Readers chose the intended branch without hints.",
  };
  test.each([
    [true, "eligible_for_caller_check"],
    [false, "held"],
  ] as const)(
    "reassessment preserves the developer and respects current delivery (%s)",
    async (delivery_current, release_state) => {
      const r = await run("new evidence before final decision", {
        "review-product": constrained,
        "verify-outcome": { ...reassessed, delivery_current },
      });
      expect(r.inputSubmissionCounts["link-work"]).toBe(1);
      expect(r.inputSubmissionCounts["close-development"]).toBe(1);
      expect(r.finalContext.end).toMatchObject({
        technical_status: "passed",
        product_status: "accepted",
        decision_ref: reassessed.decision_ref,
        release_state,
      });
    },
  );
  test("incomplete closure keeps verified engineering but bars release", async () => {
    const r = await run("missing local checkpoint", {
      "close-development": { ...closed, local_closure: "incomplete" },
      "verify-outcome": {
        ...verified,
        state: "hold",
        reason: "The local checkpoint is outstanding.",
      },
    });
    expect(r.finalContext.end).toMatchObject({
      technical_status: "passed",
      product_status: "limited",
      release_state: "held",
    });
  });
  test("an aborted development cannot be reported as technical success", async () => {
    const r = await run(
      "stop",
      {
        "close-development": { ...closed, engineering: "stopped", local_closure: "aborted" },
        "report-stopped": [{ ...held, technical_status: "passed" }, held],
      },
      { allowValidationErrorsAt: ["report-stopped"] },
    );
    expect(r.inputSubmissionCounts["report-stopped"]).toBe(2);
    expect(r.finalContext.end).toMatchObject({ ...held, release_state: "held" });
  });

  test("a specialist finding can inform a non-code decision without starting engineering", async () => {
    const direct = { route: "direct", assignment_ref: "whole-plan" };
    const data = { workflow: "moira/quick-task", assignment_ref: "lookup", route: "child" };
    const r = await run("plan only", {
      intake: [
        { intake_outcome: "clarify", question: "Who confirms the finding?" },
        { ...ready, operating_mode: "interactive" },
      ],
      "clarify-intake": { answer: "I will confirm each use." },
      "frame-product": { ...frame, code_scope: "none", delivery_request: "none" },
      "choose-work": [data, direct],
      "link-work": {
        ...linked,
        child_id: "analyst",
        expected_id: "analyst",
        actual_workflow: data.workflow,
      },
      "collect-result": [
        {
          stage: "support",
          observed_id: "analyst",
          candidate_ref: "finding",
          for_assignment: data.assignment_ref,
          for_requirements: frame.requirements_ref,
        },
        {
          stage: "direct",
          candidate_ref: "plan",
          for_assignment: direct.assignment_ref,
          for_requirements: frame.requirements_ref,
        },
      ],
      "review-product": [
        { ...accepted, reviewed_ref: "finding", review_ref: "source-review" },
        { ...accepted, reviewed_ref: "plan", review_ref: "plan-review" },
      ],
      "confirm-use": ["finding", "plan"].map((confirmed_ref) => ({
        answer: "approve",
        confirmed_ref,
        response: "Use the reviewed result.",
      })),
      "verify-outcome": { ...verified, verified_ref: "plan", technical_status: "not_applicable" },
    });
    expect(r.inputSubmissionCounts["confirm-use"]).toBe(2);
    expect(r.visitedNodes).not.toContain("close-development");
    expect(r.finalContext.end).toMatchObject({
      technical_status: "not_applicable",
      product_status: "accepted",
      release_state: "held",
    });
  });
  const blockers: [string, Record<string, MockInput>, string][] = [
    [
      "mandatory workflow unavailable",
      { "choose-work": { route: "stop", cause: "The required specialist is unavailable." } },
      "link-work",
    ],
    [
      "missing owner",
      {
        "choose-work": { route: "ask", question: "Which locations are in scope?" },
        "ask-owner": { answer: "stop", response: "Scope was withdrawn." },
      },
      "link-work",
    ],
    ["only the earlier limited decision", { "review-product": constrained }, "release-check"],
    [
      "old review presented as new",
      {
        "review-product": constrained,
        "verify-outcome": { ...reassessed, new_review_ref: constrained.review_ref },
      },
      "release-check",
    ],
    [
      "new observation but incomplete closure",
      {
        "close-development": { ...closed, local_closure: "incomplete" },
        "verify-outcome": reassessed,
      },
      "release-check",
    ],
    ["another child", { "link-work": { ...linked, child_id: "different" } }, "collect-result"],
    [
      "unsupported result",
      { "collect-result": { stage: "stop", cause: "The child returned no verifiable output." } },
      "review-product",
    ],
    [
      "previous assignment",
      { "collect-result": { ...whole, for_assignment: "obsolete-brief" } },
      "review-product",
    ],
    ["sample missing", { "frame-product": sampleFrame }, "review-product"],
    [
      "sample of a prior plan",
      { ...sampled, "collect-result": [sample, { ...whole, plan: 2 }] },
      "close-development",
    ],
    [
      "sample accepted on behalf of another assignment",
      { ...sampled, "accept-sample": { ...confirm, confirmed_assignment: "other" } },
      "close-development",
    ],
    [
      "review for stale bytes",
      { "review-product": { ...accepted, reviewed_ref: "selector-v1" } },
      "close-development",
    ],
    [
      "disputed final",
      {
        "review-product": { ...accepted, choice: "reserved" },
        "confirm-use": { answer: "revise", response: "Selection rules have changed." },
        "return-work": { route: "change", disposition: "The affected work is on hold." },
        "frame-product": [
          frame,
          { ...frame, direction: "stop", obstacle: "No remaining authorized scope." },
        ],
      },
      "close-development",
    ],
    [
      "changed during closure",
      { "close-development": { ...closed, closed_ref: "another-edition" } },
      "verify-outcome",
    ],
    [
      "withdrawal for different bytes",
      {
        "verify-outcome": { ...verified, state: "delivery_withdrawn", verified_ref: "selector-v1" },
      },
      "release-check",
    ],
    [
      "late limitation for another candidate",
      { "verify-outcome": { ...verified, state: "hold", verified_ref: "selector-v1" } },
      "mark-limited",
    ],
    [
      "stale final decision",
      { "verify-outcome": { ...verified, verified_requirements: "requirements/000.md" } },
      "release-check",
    ],
  ];
  test.each(blockers)("%s holds delivery", async (name, changes, unexpected) => {
    const r = await run(name, changes);
    expect(r.visitedNodes).not.toContain(unexpected);
    expect(r.finalContext.end).toMatchObject({ product_status: "blocked", release_state: "held" });
  });
});
