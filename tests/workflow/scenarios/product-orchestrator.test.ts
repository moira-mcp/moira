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
  code_scope: "development",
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
  stage: "development",
  candidate_ref: "selector-v2",
  for_requirements: frame.requirements_ref,
  for_assignment: develop.assignment_ref,
  observed_id: linked.child_id,
  engineering: "passed",
  local_closure: "settled",
  finding: "The completed developer report confirms the selected branch.",
};
const accepted = {
  verdict: "accept",
  reviewed_assignment: develop.assignment_ref,
  review_ref: "assessment-2",
  reviewed_ref: whole.candidate_ref,
  reviewed_requirements: frame.requirements_ref,
  basis: "The confirmation names the branch selected in this booking.",
  choice: "routine",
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
const firstTask = { ...develop, assignment_ref: "choose-branch" };
const firstChild = { ...linked, expected_id: "picker", child_id: "picker" };
const part = {
  ...whole,
  candidate_ref: "picker-v1",
  for_assignment: firstTask.assignment_ref,
  observed_id: firstChild.child_id,
  finding: "The picker retains the selected branch.",
};
const usePart = {
  ...accepted,
  verdict: "accept_part",
  review_ref: "picker-review",
  reviewed_ref: part.candidate_ref,
  reviewed_assignment: firstTask.assignment_ref,
  basis: "Selection works. The confirmation screen still needs the chosen branch.",
};
const twoParts = {
  "choose-work": [firstTask, develop],
  "link-work": [firstChild, linked],
  "collect-result": [part, whole],
  "review-product": [usePart, accepted],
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
    const r = await run("one developer");
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.inputSubmissionCounts["review-product"]).toBe(1);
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
    const r = await run("late withdrawal", { "verify-outcome": revoked });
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
  test("the owner can commission a bounded prototype before the implementation", async () => {
    const r = await run("prototype decision", {
      ...twoParts,
      "choose-work": [
        {
          route: "propose",
          question: "Show just the branch picker before implementing the confirmation?",
        },
        firstTask,
        develop,
      ],
      "ask-owner": { answer: "decided", response: "Show only the picker first." },
      "review-product": [{ ...usePart, choice: "reserved" }, accepted],
      "confirm-use": {
        answer: "approve",
        confirmed_ref: part.candidate_ref,
        response: "Use this picker for the confirmation.",
      },
    });
    expect(r.visitedNodes.indexOf("ask-owner")).toBeGreaterThan(-1);
    expect(r.visitedNodes.indexOf("link-work")).toBeGreaterThan(
      r.visitedNodes.indexOf("ask-owner"),
    );
    expect(r.visitedNodes.indexOf("confirm-use")).toBeGreaterThan(
      r.visitedNodes.indexOf("link-work"),
    );
    expect(r.visitedNodes.lastIndexOf("link-work")).toBeGreaterThan(
      r.visitedNodes.indexOf("confirm-use"),
    );
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("only the whole can qualify for delivery after two finished parts", async () => {
    const r = await run("selection then confirmation", twoParts);
    expect(
      r.visitedNodes
        .filter((n) => ["link-work", "review-product", "verify-outcome"].includes(n))
        .filter((n, i, a) => n !== a[i - 1]),
    ).toEqual(["link-work", "review-product", "link-work", "review-product", "verify-outcome"]);
    expect(r.inputSubmissionCounts["verify-outcome"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ release_state: "eligible_for_caller_check" });
  });

  test("declining a prototype keeps the original task and awaits the answer before assignment", async () => {
    const r = await run("no preview", {
      "choose-work": [
        { route: "propose", question: "Try a throwaway branch picker first?" },
        develop,
      ],
      "ask-owner": { answer: "decided", response: "Skip the preview and implement the selector." },
    });
    expect(r.visitedNodes.indexOf("ask-owner")).toBeGreaterThan(-1);
    expect(r.visitedNodes.indexOf("link-work")).toBeGreaterThan(
      r.visitedNodes.indexOf("ask-owner"),
    );
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("missing evidence goes back to review without reassigning the developer", async () => {
    const r = await run("observe existing selection", {
      "review-product": [
        {
          verdict: "evidence",
          reviewed_ref: whole.candidate_ref,
          reviewed_requirements: frame.requirements_ref,
          reviewed_assignment: develop.assignment_ref,
          review_ref: "missing",
          basis: "No unaided attempt was observed.",
        },
        accepted,
      ],
      "return-work": {
        route: "evidence",
        disposition: "A new reader used the existing selector without prompts.",
      },
    });
    expect(r.inputSubmissionCounts["review-product"]).toBe(2);
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.inputSubmissionCounts["collect-result"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("a broken join found on final inspection needs a focused correction and a fresh whole decision", async () => {
    const r = await run("branch reset at confirmation", {
      ...twoParts,
      "review-product": [
        { ...usePart, verdict: "accept", basis: "The picker shows the branch." },
        accepted,
      ],
      "verify-outcome": [
        {
          state: "repair",
          verified_ref: part.candidate_ref,
          verified_requirements: frame.requirements_ref,
          finding: "The confirmation lost the selected branch.",
        },
        verified,
      ],
      "return-work": { route: "assign", disposition: "Fix only the handoff to confirmation." },
    });
    expect(r.inputSubmissionCounts["link-work"]).toBe(2);
    expect(r.inputSubmissionCounts["review-product"]).toBe(2);
    expect(r.inputSubmissionCounts["verify-outcome"]).toBe(2);
    expect(r.finalContext.end).toMatchObject({
      product_status: "accepted",
      decision_ref: verified.decision_ref,
    });
  });

  test("a late scope change invalidates a decision prepared before revision", async () => {
    const revised = { ...frame, requirements_ref: "requirements/002.md" };
    const r = await run(
      "revisit after review",
      {
        "frame-product": [frame, revised],
        "revise-product": { revision_reason: "The owner added a second pickup location." },
        "collect-result": [whole, { ...whole, for_requirements: revised.requirements_ref }],
        "review-product": [
          accepted,
          {
            ...accepted,
            reviewed_requirements: revised.requirements_ref,
            review_ref: "new-review",
          },
        ],
      },
      { teleportAfter: { afterNode: "verify-outcome", teleportTo: "revise-product" } },
    );
    expect(r.inputSubmissionCounts["revise-product"]).toBe(1);
    expect(r.inputSubmissionCounts["review-product"]).toBe(2);
    expect(r.finalContext.end).toMatchObject({
      requirements_ref: revised.requirements_ref,
      product_status: "blocked",
      release_state: "held",
    });
  });

  test("an intermediate sample is rejected until a completed result is supplied", async () => {
    const r = await run(
      "old development presentation",
      {
        "collect-result": [
          {
            stage: "sample",
            candidate_ref: "mock",
            for_requirements: frame.requirements_ref,
            for_assignment: develop.assignment_ref,
            observed_id: linked.child_id,
            plan: 1,
            unit: 1,
            attempt: "preview",
          },
          whole,
        ],
      },
      { allowValidationErrorsAt: ["collect-result"] },
    );
    expect(r.inputSubmissionCounts["collect-result"]).toBe(2);
    expect(r.inputSubmissionCounts["review-product"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("a changed premise keeps earlier work from authorizing a different request", async () => {
    const changed = { ...frame, requirements_ref: "requirements/002.md", delivery_request: "none" };
    const r = await run("different scope", {
      "frame-product": [frame, changed],
      "collect-result": [
        { stage: "change", cause: "Branch selection now excludes closed branches." },
        whole,
      ],
    });
    expect(r.inputSubmissionCounts["frame-product"]).toBe(2);
    expect(r.visitedNodes).not.toContain("review-product");
    expect(r.finalContext.end).toMatchObject({
      requirements_ref: changed.requirements_ref,
      release_state: "held",
    });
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
      expect(r.inputSubmissionCounts["collect-result"]).toBe(1);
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
      "collect-result": { ...whole, local_closure: "incomplete" },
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
        "collect-result": { ...whole, engineering: "stopped", local_closure: "aborted" },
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
          finding: "The branch list is available.",
          observed_id: "analyst",
          candidate_ref: "finding",
          for_assignment: data.assignment_ref,
          for_requirements: frame.requirements_ref,
        },
        {
          stage: "direct",
          finding: "The plan lists all active branches.",
          candidate_ref: "plan",
          for_assignment: direct.assignment_ref,
          for_requirements: frame.requirements_ref,
        },
      ],
      "review-product": [
        {
          ...accepted,
          verdict: "accept_part",
          reviewed_assignment: data.assignment_ref,
          reviewed_ref: "finding",
          review_ref: "source-review",
        },
        {
          ...accepted,
          reviewed_assignment: direct.assignment_ref,
          reviewed_ref: "plan",
          review_ref: "plan-review",
        },
      ],
      "confirm-use": ["finding", "plan"].map((confirmed_ref) => ({
        answer: "approve",
        confirmed_ref,
        response: "Use the reviewed result.",
      })),
      "verify-outcome": { ...verified, verified_ref: "plan", technical_status: "not_applicable" },
    });
    expect(r.inputSubmissionCounts["confirm-use"]).toBe(2);
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({
      technical_status: "not_applicable",
      product_status: "accepted",
      release_state: "held",
    });
  });
  test("a reported repeat without progress holds delivery before another binding", async () => {
    const r = await run("no new basis after pause", {
      "review-product": { ...accepted, verdict: "accept_part" },
      "choose-work": [
        develop,
        { route: "stop", cause: "The same failed approach was already tried before the pause." },
      ],
    });
    expect(r.inputSubmissionCounts["choose-work"]).toBe(2);
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.visitedNodes).not.toContain("verify-outcome");
    expect(r.finalContext.end).toMatchObject({ product_status: "blocked", release_state: "held" });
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
        "collect-result": { ...whole, local_closure: "incomplete" },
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
    [
      "another result owner",
      { "collect-result": { ...whole, observed_id: "picker" } },
      "review-product",
    ],
    [
      "decision on another assignment",
      { "review-product": { ...accepted, reviewed_assignment: "other" } },
      "verify-outcome",
    ],
    [
      "review for stale bytes",
      { "review-product": { ...accepted, reviewed_ref: "selector-v1" } },
      "verify-outcome",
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
