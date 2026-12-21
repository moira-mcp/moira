import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  diagnoseContinuation,
  type GraphExecutionEngine,
  InMemoryRepository,
  MaterializeHandler,
  recoverContinuation,
  UniversalGraphExecutor,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { runNotificationScenario } from "../../helpers/notification-scenario.js";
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
const request = {
  direction: "continue",
  requirements_ref: "requirements/001.md",
  goal_summary: "Identify the pickup branch before confirming a booking.",
  code_scope: "development",
  delivery_request: "requested",
};
const confirmation = { title: "Branch confirmation", kind: "development" };
const frame = {
  ...request,
  program_parts: [confirmation],
  progress_program_outcome: request.goal_summary,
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
const development = {
  stage: "development",
  candidate_ref: "selector-v2",
  for_requirements: frame.requirements_ref,
  for_assignment: develop.assignment_ref,
  observed_id: linked.child_id,
  engineering: "passed",
  local_closure: "settled",
  finding: "The completed developer report confirms the selected branch.",
};
const whole = { ...development, for_part: 1 };
const accepted = {
  verdict: "accept",
  reviewed_assignment: develop.assignment_ref,
  review_ref: "assessment-2",
  reviewed_ref: whole.candidate_ref,
  reviewed_requirements: frame.requirements_ref,
  basis_summary: "The confirmation names the branch selected in this booking.",
  choice: "routine",
};
const decision = {
  decision_ref: "decision-2",
  reason: accepted.basis_summary,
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
  basis_summary: "Selection works. The confirmation screen still needs the chosen branch.",
};
const picker = { title: "Branch picker", kind: "development" };
const twoParts = {
  "frame-product": {
    ...frame,
    program_parts: [picker, confirmation],
    progress_program_outcome: "Choose the branch, then confirm the booking.",
  },
  "choose-work": [firstTask, develop],
  "link-work": [firstChild, linked],
  "collect-result": [part, { ...whole, for_part: 2 }],
  "review-product": [usePart, accepted],
};
const research = { title: "Available branches", kind: "other" };
const lookup = { workflow: "moira/verified-research", assignment_ref: "lookup", route: "child" };
const analyst = {
  ...linked,
  child_id: "analyst",
  expected_id: "analyst",
  actual_workflow: lookup.workflow,
};
const finding = {
  stage: "support",
  for_part: 1,
  finding: "The branch list is available.",
  observed_id: analyst.child_id,
  candidate_ref: "finding",
  for_assignment: lookup.assignment_ref,
  for_requirements: frame.requirements_ref,
};
const useFinding = {
  ...accepted,
  verdict: "accept_part",
  reviewed_assignment: lookup.assignment_ref,
  reviewed_ref: finding.candidate_ref,
  review_ref: "source-review",
  basis_summary: "The register lists the open branches.",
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
  test("a 2.0.0 final pause without a plan must recover the program before delivery", async () => {
    const earlier = JSON.parse(
      readFileSync(
        "tests/fixtures/task-identity-earlier/product-orchestrator-2.0.0.json.fixture",
        "utf8",
      ),
    ) as WorkflowGraph;
    const userId = "product-owner";
    const repository = new InMemoryRepository();
    const executor = new UniversalGraphExecutor(repository);
    useMaterializeGrant((executor as unknown as { graphEngine: GraphExecutionEngine }).graphEngine);
    await repository.saveWorkflow(earlier, userId);
    const executionId = await executor.startWorkflow(earlier, undefined, userId);
    const present = (id: string) =>
      executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
    await present(executionId);
    const { basis_summary: basis, ...review } = accepted;
    for (const answer of [
      ready,
      undefined,
      request,
      develop,
      linked,
      development,
      { ...review, basis },
    ]) {
      const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
      await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
    }
    const paused = (await repository.getExecution(executionId))!;
    const wait = {
      executionId,
      workflowVersion: "2.0.0",
      currentNodeId: "verify-outcome",
      gateWaiting: false,
    };
    expect(paused).toMatchObject(wait);
    expect(paused.globalContext.variables).not.toHaveProperty("program_parts");
    const attempt = (await repository.getCurrentExecutionAttempt(executionId, userId))!;

    await repository.saveWorkflow(workflow, userId);
    expect(await repository.getExecution(executionId)).toMatchObject(wait);
    await repository.acknowledgeGuidance(executionId, userId, workflow.metadata.version);
    const confirmed = (await repository.getExecution(executionId))!;
    expect(await diagnoseContinuation(repository, confirmed, attempt)).toMatchObject({
      continuable: false,
      causes: expect.arrayContaining([
        expect.objectContaining({ kind: "continuation_changed", blocks: true }),
      ]),
    });
    await expect(
      executor.executeStep(executionId, verified, undefined, {
        userId,
        attemptId: attempt.attemptId,
      }),
    ).rejects.toThrow("ATTEMPT_STALE");
    expect(
      await recoverContinuation(repository, confirmed, "verify-outcome", {}, present),
    ).toMatchObject({
      outcome: "refused",
      refusal: {
        kind: "missing_variables",
        references: expect.arrayContaining(["part_total", "accepted_parts"]),
      },
    });

    // The assignment is known, but no independent position was closed in this run.
    const recovered = await recoverContinuation(
      repository,
      confirmed,
      "revise-product",
      {
        program_parts: [],
        accepted_parts: 0,
        selection_basis: "",
      },
      present,
    );
    if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
    for (const answer of [{ revision_reason: "Restore the single booking assignment." }, frame]) {
      const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
      await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
    }
    const resumed = (await repository.getExecution(executionId))!;
    expect(resumed).toMatchObject({
      executionId,
      currentNodeId: "choose-work",
      globalContext: {
        variables: {
          part_title: confirmation.title,
          accepted_parts: 0,
          release_state: "held",
          "link-work": { child_id: linked.child_id },
        },
      },
    });
    expect(
      resumed.visits
        ?.filter((visit) => visit.nodeId.startsWith("notify-"))
        .map((visit) => visit.nodeId),
    ).toEqual(["notify-program"]);
  });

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
    expect(r.finalContext.accepted_parts).toBe(1);
    expect(r.visits.map(({ changes }) => changes.release_state)).not.toContain(
      "eligible_for_caller_check",
    );
  });
  test("a lost verification source can be reported without inventing success or a reference", async () => {
    const reason = "The accepted artifact is no longer accessible.";
    const r = await run("no verification source", {
      "verify-outcome": {
        ...decision,
        state: "hold",
        technical_status: "blocked",
        reason,
      },
      "hold-work": ({ directive }) => {
        expect(directive).toContain(reason);
        expect(directive).not.toContain(accepted.basis_summary);
        return held;
      },
    });
    expect(r.finalContext.end).toMatchObject({
      technical_status: "blocked",
      product_status: "blocked",
      release_state: "held",
    });
  });
  test("the owner can commission a bounded prototype before the implementation", async () => {
    const response = "Show only the picker first.";
    const r = await run("prototype decision", {
      ...twoParts,
      "frame-product": ({ directive, visitCount }) => {
        expect(directive?.includes(response)).toBe(visitCount === 1);
        return visitCount === 0 ? frame : twoParts["frame-product"];
      },
      "choose-work": [
        {
          route: "propose",
          question_summary: "Show just the branch picker before implementing the confirmation?",
        },
        firstTask,
        develop,
      ],
      "ask-owner": { answer: "revise", response },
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
    const r = await runNotificationScenario(workflow, {
      mockInputs: { intake: ready, ...twoParts, "verify-outcome": verified },
    });
    expect(
      r.route.filter((n) => ["link-work", "review-product", "verify-outcome"].includes(n)),
    ).toEqual(["link-work", "review-product", "link-work", "review-product", "verify-outcome"]);
    expect(r.variables.end).toMatchObject({ release_state: "eligible_for_caller_check" });
    expect(r.notifications.map((n) => n.nodeId)).toEqual([
      "notify-program",
      "notify-next",
      "notify-finished",
    ]);
    expect(r.notifications[2].text).toContain("До выпуска нужна отдельная проверка полномочий");
    expect(r.notifications[2].text).toContain("✓ 2. Branch confirmation");
  });

  const beta = { title: "Pilot for staff", kind: "release" };
  const staged = {
    ...frame,
    delivery_request: "staged",
    program_parts: [picker, beta, confirmation],
  };
  const pilot = {
    state: "ready",
    requirements: frame.requirements_ref,
    for_part: 2,
    decision_ref: "pilot-decision",
    candidate: part.candidate_ref,
    target: "staff",
    summary: "The picker is ready for staff.",
  };
  const receipt = {
    state: "delivered",
    decision_ref: pilot.decision_ref,
    candidate: pilot.candidate,
    target: pilot.target,
    receipt_ref: "staff-receipt",
    summary: "Staff can use the picker.",
  };
  const pilotInputs = {
    "frame-product": staged,
    "choose-work": firstTask,
    "link-work": firstChild,
    "collect-result": part,
    "review-product": usePart,
    "review-release": pilot,
  };

  test("two deliveries in one run preserve the pilot and do not authorize a third dispatch", async () => {
    const rollout = { title: "Public booking", kind: "release" };
    const r = await runNotificationScenario(workflow, {
      mockInputs: {
        intake: ready,
        ...twoParts,
        "frame-product": { ...staged, program_parts: [...staged.program_parts, rollout] },
        "choose-work": [firstTask, develop, develop],
        "link-work": [firstChild, linked, linked],
        "collect-result": [part, { ...whole, for_part: 3 }, { ...whole, for_part: 0 }],
        "review-product": [usePart, { ...accepted, verdict: "accept_part" }, accepted],
        "review-release": [
          pilot,
          {
            ...pilot,
            for_part: 4,
            decision_ref: "public-decision",
            candidate: whole.candidate_ref,
            target: "public",
            summary: "The booking is ready for all readers.",
          },
        ],
        "deliver-release": [
          receipt,
          {
            ...receipt,
            decision_ref: "public-decision",
            candidate: whole.candidate_ref,
            target: "public",
            receipt_ref: "public-receipt",
            summary: "Readers can book.",
          },
        ],
        "verify-outcome": verified,
      },
    });
    expect(
      r.route.filter((n) => ["deliver-release", "collect-result", "verify-outcome"].includes(n)),
    ).toEqual([
      "collect-result",
      "deliver-release",
      "collect-result",
      "deliver-release",
      "collect-result",
      "verify-outcome",
    ]);
    expect(r.notifications.filter((n) => n.text.includes(receipt.summary))).toHaveLength(1);
    expect(r.variables.accepted_parts).toBe(4);
    expect(r.variables.end).toMatchObject({ product_status: "accepted", release_state: "held" });
  });

  test("withdrawal before dispatch removes the pending pilot without accepting or repeating it", async () => {
    const remaining = {
      ...twoParts["frame-product"],
      delivery_request: "none",
      requirements_ref: "requirements/002.md",
    };
    const r = await run("withdraw the pilot", {
      ...twoParts,
      "frame-product": [staged, remaining],
      "review-release": pilot,
      "deliver-release": { state: "revise", summary: "The owner cancelled the staff pilot." },
      "collect-result": [
        part,
        { ...whole, for_part: 2, for_requirements: remaining.requirements_ref },
      ],
      "review-product": [
        usePart,
        { ...accepted, reviewed_requirements: remaining.requirements_ref },
      ],
      "verify-outcome": { ...verified, verified_requirements: remaining.requirements_ref },
    });
    expect(r.inputSubmissionCounts["deliver-release"]).toBe(1);
    expect(r.inputSubmissionCounts["link-work"]).toBe(2);
    expect(r.finalContext.program_parts).toEqual([picker, confirmation]);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted", release_state: "held" });
  });

  test("feedback after the last delivery keeps the receipt and revises the open work", async () => {
    const updated = { ...staged, requirements_ref: "requirements/002.md" };
    const r = await run("staff need a clearer confirmation", {
      ...twoParts,
      "frame-product": ({ visitCount, directive }) => {
        if (!visitCount) return { ...staged, program_parts: [picker, beta] };
        expect(directive).toContain(receipt.receipt_ref);
        return updated;
      },
      "review-release": pilot,
      "deliver-release": { ...receipt, state: "feedback", summary: "Staff need branch names." },
      "collect-result": [
        part,
        { ...whole, for_part: 3, for_requirements: updated.requirements_ref },
      ],
      "review-product": [usePart, { ...accepted, reviewed_requirements: updated.requirements_ref }],
      "verify-outcome": { ...verified, verified_requirements: updated.requirements_ref },
    });
    expect(r.inputSubmissionCounts["deliver-release"]).toBe(1);
    expect(r.finalContext.accepted_parts).toBe(3);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted", release_state: "held" });
  });

  test.each([
    ["no request", { "frame-product": { ...staged, delivery_request: "none" } }],
    ["final only", { "frame-product": { ...staged, delivery_request: "requested" } }],
    ["wrong position", { "review-release": { ...pilot, for_part: 3 } }],
    ["superseded plan", { "review-release": { ...pilot, requirements: "old" } }],
    ["unresolved scope", { "review-release": { state: "stop", summary: "Missing authority." } }],
  ] as const)("%s cannot reach staged delivery", async (name, override) => {
    const r = await run(name, { ...pilotInputs, ...override });
    expect(r.visitedNodes).not.toContain("deliver-release");
    expect(r.finalContext.accepted_parts).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "blocked", release_state: "held" });
  });

  test.each([
    { ...receipt, target: "public" },
    { ...receipt, candidate: "another build" },
    { ...receipt, decision_ref: "earlier decision" },
    { state: "stop", summary: "The pilot is only partly available." },
  ])("an unverified receipt cannot advance: %j", async (result) => {
    const r = await run("unverified delivery", { ...pilotInputs, "deliver-release": result });
    expect(r.inputSubmissionCounts["choose-work"]).toBe(1);
    expect(r.finalContext.accepted_parts).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "blocked", release_state: "held" });
  });

  test("declining a preview preserves accepted research and leaves implementation open", async () => {
    const preview = { title: "Picker preview", kind: "other" };
    const revised = {
      ...frame,
      requirements_ref: "requirements/002.md",
      program_parts: [research, confirmation],
      progress_program_outcome: "Proceed directly to implementation.",
    };
    const question = "Show a disposable picker before development?";
    const reason = "The developer cannot access the booking service.";
    const r = await runNotificationScenario(workflow, {
      mockInputs: {
        intake: ready,
        "frame-product": [{ ...frame, program_parts: [research, preview, confirmation] }, revised],
        "choose-work": [lookup, { route: "propose", question_summary: question }, develop],
        "ask-owner": { answer: "revise", response: "Skip the preview and keep development." },
        "link-work": [analyst, linked],
        "collect-result": [finding, { stage: "stop", cause: reason }],
        "review-product": useFinding,
        "hold-work": { ...held, reason },
      },
    });
    expect(r.pauses.filter((pause) => pause.gateWaiting).map((pause) => pause.nodeId)).toEqual([
      "ask-owner",
    ]);
    expect(
      r.route.filter((node) => ["link-work", "ask-owner", "verify-outcome"].includes(node)),
    ).toEqual(["link-work", "ask-owner", "link-work"]);
    expect(r.variables).toMatchObject({
      program_parts: revised.program_parts,
      accepted_parts: 1,
      part_number: 2,
      part_title: confirmation.title,
      part_kind: confirmation.kind,
      end: { requirements_ref: revised.requirements_ref, release_state: "held" },
    });
    expect(r.notifications.map((n) => n.nodeId)).toEqual([
      "notify-program",
      "notify-next",
      "notify-choice",
      "notify-program",
      "notify-finished",
    ]);
    const [plan, next, choice, update, blocked] = r.notifications.map((n) => n.text);
    expect(plan).toContain("▶ 1. Available branches");
    expect(next).toContain(research.title);
    expect(next).toContain("1/3: Picker preview");
    expect(choice).toContain(question);
    expect(update).toContain(revised.progress_program_outcome);
    expect(update).toContain("✓ 1. Available branches");
    expect(update).toContain("▶ 2. Branch confirmation");
    expect(update).not.toContain(preview.title);
    expect(blocked).toContain(reason);
    expect(blocked).toContain("○ 2. Branch confirmation");
    expect(blocked).toContain("Выпуск удержан");
  });

  test("declining a prototype keeps the original task and awaits the answer before assignment", async () => {
    const r = await run("no preview", {
      "choose-work": [
        { route: "propose", question_summary: "Try a throwaway branch picker first?" },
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

  test("help with a development assignment leaves its position open for the developer", async () => {
    const r = await run("supporting evidence", {
      "choose-work": ({ variables, visitCount }) => {
        expect(variables).toMatchObject({
          accepted_parts: 0,
          part_number: 1,
          part_kind: "development",
          part_title: confirmation.title,
        });
        return visitCount === 0 ? { ...lookup, route: "assist" } : develop;
      },
      "link-work": [analyst, linked],
      "collect-result": [finding, whole],
      "review-product": [useFinding, accepted],
    });
    expect(r.inputSubmissionCounts["choose-work"]).toBe(2);
    expect(r.visitedNodes).not.toContain("notify-next");
    expect(r.finalContext.accepted_parts).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("reframing cannot replace the accepted picker with an unreviewed result", async () => {
    const cause = "The branch register now lists weekend closures.";
    const revised = {
      ...twoParts["frame-product"],
      requirements_ref: "requirements/002.md",
      progress_program_outcome: "Also confirm opening hours.",
    };
    const r = await run(
      "protect accepted work",
      {
        ...twoParts,
        "frame-product": ({ directive, visitCount }) => {
          expect(directive?.includes(cause)).toBe(visitCount > 0);
          expect(directive).not.toContain(usePart.basis_summary);
          return [
            twoParts["frame-product"],
            { ...revised, program_parts: [research, confirmation] },
            revised,
          ][visitCount];
        },
        "choose-work": [firstTask, { route: "change", cause }, develop],
        "collect-result": [
          part,
          { ...whole, for_part: 2, for_requirements: revised.requirements_ref },
        ],
        "review-product": [
          usePart,
          { ...accepted, reviewed_requirements: revised.requirements_ref },
        ],
        "verify-outcome": { ...verified, verified_requirements: revised.requirements_ref },
      },
      { allowValidationErrorsAt: ["frame-product"] },
    );
    expect(r.inputSubmissionCounts["frame-product"]).toBe(3);
    expect(r.finalContext.program_parts).toEqual([picker, confirmation]);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("missing evidence goes back to review without reassigning the developer", async () => {
    const gap = "No unaided attempt was observed.";
    const disposition = "A new reader used the existing selector without prompts.";
    const r = await run("observe existing selection", {
      "review-product": ({ directive, visitCount }) => {
        expect(directive?.includes(disposition)).toBe(visitCount === 1);
        return visitCount === 0
          ? {
              verdict: "evidence",
              reviewed_ref: whole.candidate_ref,
              reviewed_requirements: frame.requirements_ref,
              reviewed_assignment: develop.assignment_ref,
              review_ref: "missing",
              basis_summary: gap,
            }
          : accepted;
      },
      "return-work": ({ directive }) => {
        expect(directive).toContain(gap);
        return { route: "evidence", disposition };
      },
    });
    expect(r.inputSubmissionCounts["review-product"]).toBe(2);
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.inputSubmissionCounts["collect-result"]).toBe(1);
    expect(r.finalContext.end).toMatchObject({ product_status: "accepted" });
  });

  test("a broken join found on final inspection needs a focused correction and a fresh whole decision", async () => {
    const previous = "The picker shows the branch.";
    const defect = "The confirmation lost the selected branch.";
    const disposition = "Fix only the handoff to confirmation.";
    const r = await run("branch reset at confirmation", {
      "choose-work": ({ directive, visitCount }) => {
        expect(directive?.includes(disposition)).toBe(visitCount === 1);
        expect(directive).not.toContain(previous);
        return visitCount === 0 ? firstTask : develop;
      },
      "link-work": [firstChild, linked],
      "collect-result": [part, whole],
      "review-product": [{ ...usePart, verdict: "accept", basis_summary: previous }, accepted],
      "verify-outcome": [
        {
          state: "repair",
          verified_ref: part.candidate_ref,
          verified_requirements: frame.requirements_ref,
          finding: defect,
        },
        verified,
      ],
      "return-work": ({ directive }) => {
        expect(directive).toContain(defect);
        expect(directive).toContain(usePart.review_ref);
        expect(directive).not.toContain(previous);
        return { route: "assign", disposition };
      },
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
    const revision_reason = "The owner added a second pickup location.";
    const cause = "The second location requires a separate collection window.";
    const revised = { ...frame, requirements_ref: "requirements/003.md" };
    const r = await run(
      "revisit after review",
      {
        "frame-product": ({ directive, visitCount }) => {
          expect(directive?.includes(revision_reason)).toBe(visitCount === 1);
          expect(directive?.includes(cause)).toBe(visitCount === 2);
          expect(directive).not.toContain(accepted.basis_summary);
          return [frame, { ...frame, requirements_ref: "requirements/002.md" }, revised][
            visitCount
          ];
        },
        "revise-product": { revision_reason },
        "choose-work": [develop, { route: "change", cause }, develop],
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
    expect(r.inputSubmissionCounts["frame-product"]).toBe(3);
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
    const cause = "Branch selection now excludes closed branches.";
    const changed = { ...frame, requirements_ref: "requirements/002.md", delivery_request: "none" };
    const r = await run("different scope", {
      "frame-product": ({ directive, visitCount }) => {
        expect(directive?.includes(cause)).toBe(visitCount === 1);
        return visitCount === 0 ? frame : changed;
      },
      "collect-result": [{ stage: "change", cause }, whole],
      "hold-work": ({ directive }) => {
        expect(directive).toContain(whole.for_requirements);
        expect(directive).toContain(changed.requirements_ref);
        expect(directive).not.toContain(cause);
        return held;
      },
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
    expect(r.finalContext.accepted_parts).toBe(0);
    expect(r.visits.map(({ changes }) => changes.product_status)).not.toContain("accepted");
  });
  test("a late limitation preserves verified engineering without reopening the child", async () => {
    const r = await run("readers were coached", {
      "verify-outcome": {
        ...verified,
        state: "hold",
        reason: "The readers were told which branch to choose.",
      },
    });
    expect(r.finalContext.accepted_parts).toBe(0);
    expect(r.visits.map(({ changes }) => changes.product_status)).not.toContain("accepted");
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.visitedNodes).not.toContain("hold-work");
    expect(r.finalContext.end).toMatchObject({
      ...limited,
      reason: "The readers were told which branch to choose.",
      release_state: "held",
    });
  });
  const constrained = { ...accepted, verdict: "limited", basis_summary: limited.reason };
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
    const r = await run("plan only", {
      intake: [
        { intake_outcome: "clarify", question_summary: "Who confirms the finding?" },
        { ...ready, operating_mode: "interactive" },
      ],
      "clarify-intake": { answer: "I will confirm each use." },
      "frame-product": {
        ...frame,
        code_scope: "none",
        delivery_request: "none",
        program_parts: [research, { title: "Booking plan", kind: "other" }],
      },
      "choose-work": [lookup, direct],
      "link-work": analyst,
      "collect-result": [
        finding,
        {
          stage: "direct",
          for_part: 2,
          finding: "The plan lists all active branches.",
          candidate_ref: "plan",
          for_assignment: direct.assignment_ref,
          for_requirements: frame.requirements_ref,
        },
      ],
      "review-product": [
        useFinding,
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
    const cause = "The same failed approach was already tried before the pause.";
    const r = await run("no new basis after pause", {
      "review-product": { ...accepted, verdict: "accept_part" },
      "choose-work": ({ directive, visitCount }) => {
        expect(directive?.includes(accepted.basis_summary)).toBe(visitCount === 1);
        return visitCount === 0 ? develop : { route: "stop", cause };
      },
      "hold-work": ({ directive }) => {
        expect(directive).toContain(cause);
        expect(directive).not.toContain(accepted.basis_summary);
        return held;
      },
    });
    expect(r.inputSubmissionCounts["choose-work"]).toBe(2);
    expect(r.inputSubmissionCounts["link-work"]).toBe(1);
    expect(r.visitedNodes).not.toContain("verify-outcome");
    expect(r.finalContext.end).toMatchObject({ product_status: "blocked", release_state: "held" });
  });

  const objection = "Selection rules have changed.";
  const obstacle = "No remaining authorized scope.";
  const noOutput = "The child returned no verifiable output.";
  const blockers: [string, Record<string, MockInput>, string][] = [
    [
      "premature whole approval with another required part",
      {
        "frame-product": twoParts["frame-product"],
        "choose-work": firstTask,
        "link-work": firstChild,
        "collect-result": part,
        "review-product": { ...usePart, verdict: "accept" },
      },
      "verify-outcome",
    ],
    [
      "correct assignment for a different position",
      {
        "collect-result": { ...whole, for_part: 2 },
      },
      "review-product",
    ],
    [
      "mandatory workflow unavailable",
      { "choose-work": { route: "stop", cause: "The required specialist is unavailable." } },
      "link-work",
    ],
    [
      "missing owner",
      {
        "choose-work": { route: "ask", question_summary: "Which locations are in scope?" },
        "ask-owner": { answer: "stop", response: "Scope was withdrawn." },
      },
      "link-work",
    ],
    ["only the earlier limited decision", { "review-product": constrained }, "return-work"],
    [
      "old review presented as new",
      {
        "review-product": constrained,
        "verify-outcome": { ...reassessed, new_review_ref: constrained.review_ref },
      },
      "return-work",
    ],
    [
      "new observation but incomplete closure",
      {
        "collect-result": { ...whole, local_closure: "incomplete" },
        "verify-outcome": reassessed,
      },
      "return-work",
    ],
    ["another child", { "link-work": { ...linked, child_id: "different" } }, "collect-result"],
    [
      "unsupported result",
      {
        "collect-result": { stage: "stop", cause: noOutput },
        "hold-work": ({ directive }) => {
          expect(directive).toContain(noOutput);
          return held;
        },
      },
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
        "confirm-use": { answer: "revise", response: objection },
        "return-work": ({ directive }) => {
          expect(directive).toContain(objection);
          expect(directive).not.toContain(accepted.basis_summary);
          return { route: "change", disposition: "The affected work is on hold." };
        },
        "frame-product": [
          frame,
          {
            ...request,
            direction: "stop",
            obstacle,
            progress_program_outcome: "The selection rules are disputed.",
          },
        ],
        "hold-work": ({ directive }) => {
          expect(directive).toContain(obstacle);
          expect(directive).not.toContain(objection);
          return held;
        },
      },
      "verify-outcome",
    ],
    [
      "withdrawal for different bytes",
      {
        "verify-outcome": { ...verified, state: "delivery_withdrawn", verified_ref: "selector-v1" },
      },
      "return-work",
    ],
    [
      "late limitation for another candidate",
      { "verify-outcome": { ...verified, state: "hold", verified_ref: "selector-v1" } },
      "return-work",
    ],
    [
      "stale final decision",
      { "verify-outcome": { ...verified, verified_requirements: "requirements/000.md" } },
      "return-work",
    ],
  ];
  test.each(blockers)("%s holds delivery", async (name, changes, unexpected) => {
    const r = await run(name, changes);
    expect(r.visitedNodes).not.toContain(unexpected);
    expect(r.inputSubmissionCounts["hold-work"]).toBe(1);
    expect(r.finalContext.accepted_parts).toBe(0);
    const statuses = r.visits.map(({ changes }) => changes.product_status);
    expect(statuses).not.toContain("accepted");
    expect(statuses).not.toContain("limited");
    expect(r.visits.map(({ changes }) => changes.release_state)).not.toContain(
      "eligible_for_caller_check",
    );
    expect(r.finalContext.end).toMatchObject({ product_status: "blocked", release_state: "held" });
  });
});
