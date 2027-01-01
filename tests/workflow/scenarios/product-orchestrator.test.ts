import { executionFixture, executionContainer } from "../../fixtures/execution.js";
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import { renderMaterializeFiles, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

import { loadCases } from "../../helpers/simulation-cases.js";

const workflow = catalogGraph("product-orchestrator");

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
  direction: request.direction,
  goal_summary: request.goal_summary,
  code_scope: request.code_scope,
  delivery_request: request.delivery_request,
  program_ref: "program/001.md",
  program_parts: [confirmation],
  progress_program_outcome: request.goal_summary,
};
const develop = {
  route: "child",
  assignment_ref: "pickup-selector",
};
const earlierDevelop = { ...develop, workflow: "moira/software-development-flow" };
const development = {
  stage: "development",
  candidate_ref: "selector-v2",
  engineering: "passed",
  local_closure: "settled",
  finding: "The completed developer report confirms the selected branch.",
};
const accepted = {
  verdict: "accept",
  review_ref: "assessment-2",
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
};

const programReview = {
  verdict: "announce",
  review_ref: "program-review/001.md",
  finding: "The program covers branch selection through confirmation and assigns each handoff.",
};
const model = "requirements/001.md#pickup";
const design = {
  requirements_ref: request.requirements_ref,
  direction: "review",
  model_ref: model,
  progress_program_outcome: request.goal_summary,
};
const modelReview = {
  verdict: "accept",
  finding: "The chosen branch stays visible through confirmation.",
};

describe("product-orchestrator", () => {
  test.each(["collect-result", "confirm-use", "verify-outcome"] as const)(
    "a 2.0.0 pause at %s without a plan must recover the program before delivery",
    async (nodeId) => {
      const earlier = JSON.parse(
        readFileSync(
          "tests/fixtures/task-identity-earlier/product-orchestrator-2.0.0.json.fixture",
          "utf8",
        ),
      ) as WorkflowGraph;
      const userId = "product-owner";
      const { repository, executor, diagnose, recover } = executionFixture();
      await repository.saveWorkflow(earlier, userId);
      const executionId = await executor.startWorkflow(earlier, undefined, userId);
      const present = (id: string) =>
        executor.executeStep(id, undefined, undefined, { userId, createPresentation: true });
      await present(executionId);
      const { basis_summary: basis, ...review } = accepted;
      // Only the historical fixture requires a manually recorded child identity.
      const oldLink = {
        binding: "linked",
        expected_id: "engineer",
        child_id: "engineer",
        actual_workflow: earlierDevelop.workflow,
      };
      const oldResult = {
        observed_id: oldLink.child_id,
        ...development,
        for_assignment: develop.assignment_ref,
        for_requirements: request.requirements_ref,
      };
      const oldReview = {
        ...review,
        reviewed_assignment: develop.assignment_ref,
        reviewed_ref: development.candidate_ref,
        basis,
        reviewed_requirements: request.requirements_ref,
        choice: nodeId === "confirm-use" ? "reserved" : "routine",
      };
      const oldAnswer = {
        "collect-result": oldResult,
        "confirm-use": {
          answer: "approve",
          response: "Use the selected branch.",
          confirmed_ref: development.candidate_ref,
        },
        "verify-outcome": {
          ...verified,
          verified_ref: development.candidate_ref,
          verified_requirements: request.requirements_ref,
        },
      }[nodeId];
      for (const answer of [
        ready,
        undefined,
        request,
        earlierDevelop,
        oldLink,
        ...(nodeId === "collect-result" ? [] : [oldResult, oldReview]),
      ]) {
        const { attemptId } = (await repository.getCurrentExecutionAttempt(executionId, userId))!;
        await executor.executeStep(executionId, answer, undefined, { userId, attemptId });
      }
      const paused = (await repository.getExecution(executionId))!;
      const wait = {
        executionId,
        workflowVersion: "2.0.0",
        currentNodeId: nodeId,
        gateWaiting: nodeId === "confirm-use",
      };
      expect(paused).toMatchObject(wait);
      expect(paused.globalContext.variables).not.toHaveProperty("program_parts");
      const attempt = (await repository.getCurrentExecutionAttempt(executionId, userId))!;

      await repository.saveWorkflow(workflow, userId);
      expect(await repository.getExecution(executionId)).toMatchObject(wait);
      await repository.acknowledgeGuidance(executionId, userId, workflow.metadata.version);
      const confirmed = (await repository.getExecution(executionId))!;
      expect(await diagnose(confirmed, attempt)).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({ kind: "continuation_changed", blocks: true }),
        ]),
      });
      await expect(
        executor.executeStep(executionId, oldAnswer, undefined, {
          userId,
          attemptId: attempt.attemptId,
        }),
      ).rejects.toThrow("ATTEMPT_STALE");
      expect(await recover(confirmed, "verify-outcome", {})).toMatchObject({
        outcome: "refused",
        refusal: {
          kind: "missing_variables",
          references: expect.arrayContaining(["part_total", "accepted_parts"]),
        },
      });

      // The assignment is known, but no independent position was closed in this run.
      const recovered = await recover(confirmed, "revise-product", {
        program_parts: [],
        accepted_parts: 0,
        selection_basis: "",
      });
      if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
      for (const answer of [
        { revision_reason: "Restore the single booking assignment." },
        design,
        modelReview,
        frame,
        programReview,
      ]) {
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
            "link-work": { child_id: oldLink.child_id },
          },
        },
      });
      expect(
        resumed.visits
          ?.filter((visit) => visit.nodeId.startsWith("notify-"))
          .map((visit) => visit.nodeId),
      ).toEqual(["notify-program"]);
    },
  );
});

// Keep the stored attempt across executor changes, as when the caller loses a reply.
async function startRun(graph: WorkflowGraph) {
  const userId = "product-owner";
  const { repository, executor: initial, diagnose, recover } = executionFixture();
  let executor = initial;
  await repository.saveWorkflow(graph, userId);
  const executionId = await executor.startWorkflow(graph, undefined, userId);
  await executor.executeStep(executionId, undefined, undefined, {
    userId,
    createPresentation: true,
  });
  const read = async () => (await repository.getExecution(executionId))!;
  const attempt = async () => (await repository.getCurrentExecutionAttempt(executionId, userId))!;
  async function answer(nodeId: string, input: Record<string, unknown>) {
    expect((await read()).currentNodeId).toBe(nodeId);
    const { attemptId } = await attempt();
    return executor.executeStep(executionId, input, undefined, { userId, attemptId });
  }
  async function resume(nodeId: string) {
    const paused = await read();
    expect(paused.currentNodeId).toBe(nodeId);
    const original = await attempt();
    executor = executionContainer().register("repository", repository).resolve("runtime").executor;
    const presentation = await executor.presentCurrentStep(executionId);
    expect(presentation).toContain(original.attemptId);
    expect((await attempt()).attemptId).toBe(original.attemptId);
    expect((await read()).visits).toEqual(paused.visits);
    return presentation;
  }
  async function finish(product_status: string, release_state: string, report = "report-outcome") {
    await resume(report);
    await answer(
      report,
      report === "report-outcome"
        ? {}
        : { ...decision, technical_status: "blocked", product_status },
    );
    const result = await read();
    expect(result).toMatchObject({
      status: "completed",
      globalContext: { variables: { end: { product_status, release_state } } },
    });
    expect(
      result.visits
        ?.map((v) => v.nodeId)
        .filter((id) =>
          ["report-outcome", "hold-work", "report-stopped", "notify-finished"].includes(id),
        ),
    ).toEqual([report, "notify-finished"]);
  }
  return { read, answer, resume, finish, repository, attempt, diagnose, recover, userId };
}

async function openDesign(graph = workflow) {
  const run = await startRun(graph);
  const { answer } = run;
  await answer("intake", ready);
  await answer("materialize-workspace", {});
  await answer("capture-requirements", {});
  await answer("design-product", design);
  return run;
}

async function openProgram(plan = frame, graph = workflow) {
  const run = await openDesign(graph);
  await run.answer("review-product-design", modelReview);
  await run.answer("frame-product", plan);
  return run;
}

describe("persisted product decisions", () => {
  test("a changed model needs a new review before the program can be announced", async () => {
    const { answer, resume, read } = await openProgram();
    const finding = "Bookings can change branches after selection.";
    await answer("review-program", { ...programReview, verdict: "redesign", finding });
    expect(await resume("design-product")).toContain(finding);
    await answer("design-product", { ...design, model_ref: "requirements/002.md#pickup" });
    await resume("review-product-design");
    await answer("review-product-design", {
      ...modelReview,
      finding: "Confirmation follows the latest branch change.",
    });
    await answer("frame-product", { ...frame, program_ref: "program/002.md" });
    await resume("review-program");
    expect((await read()).visits?.filter((v) => v.nodeId.startsWith("notify-"))).toEqual([]);
  });

  test.each(["evidence", "assign"])(
    "after verification requests %s, approval applies only to the unchanged result",
    async (route) => {
      const { answer, resume, read, finish } = await openProgram();
      await answer("review-program", programReview);
      await answer("choose-work", develop);
      await answer("collect-result", development);
      await answer("review-product", { ...accepted, choice: "reserved" });
      await answer("confirm-use", { answer: "approve", response: "Use selector-v2 only." });
      const finding = "The proof omits a branch change before confirmation.";
      await answer("verify-outcome", { state: "repair", finding });
      expect(await resume("return-work")).toContain(finding);
      const same = route === "evidence";
      await answer("return-work", {
        route,
        disposition: same
          ? "The new recording shows selector-v2 handles the change."
          : "The recording confirms stale text. Fix branch changes.",
      });
      if (!same) {
        await answer("choose-work", develop);
        await answer("collect-result", { ...development, candidate_ref: "selector-v3" });
      }
      await answer("review-product", {
        ...accepted,
        choice: "confirmed",
        review_ref: "assessment-3",
      });
      if (same) {
        await answer("verify-outcome", verified);
        await finish("accepted", "eligible_for_caller_check");
      } else {
        await finish("blocked", "held", "hold-work");
      }
      expect((await read()).visits?.filter((v) => v.nodeId === "confirm-use")).toHaveLength(1);
    },
  );

  test.each([
    ["current", "accept", "accepted", "eligible_for_caller_check"],
    ["delivery_withdrawn", "accept", "accepted", "held"],
    ["hold", "limited", "limited", "held"],
  ])(
    "resuming %s reuses the approval and reports the verified outcome once",
    async (state, verdict, status, release) => {
      const { answer, resume, read, finish } = await openProgram();
      await answer("review-program", programReview);
      await answer("choose-work", develop);
      await answer("collect-result", development);
      const review = { ...accepted, verdict, choice: "reserved" };
      await answer("review-product", review);
      await resume("confirm-use");
      expect((await read()).gateWaiting).toBe(true);
      await answer("confirm-use", {
        answer: "approve",
        response: "Use the reviewed selector within the stated limits.",
      });
      await resume("verify-outcome");
      await answer("verify-outcome", { ...verified, state });
      await finish(status, release);
      expect(
        (await read()).visits?.filter((v) => v.nodeId.startsWith("notify-")).map((v) => v.nodeId),
      ).toEqual(["notify-program", "notify-use", "notify-finished"]);
    },
  );

  test("only remaining work is reassigned before reviewing both results together", async () => {
    const { answer, resume, read, finish } = await openProgram({
      ...frame,
      program_parts: [{ title: "Branch picker", kind: "development" }, confirmation],
    });
    await answer("review-program", programReview);
    await answer("choose-work", { ...develop, assignment_ref: "picker" });
    await answer("collect-result", {
      ...development,
      candidate_ref: "picker-v1",
    });
    await answer("review-product", {
      ...accepted,
      verdict: "accept_part",
      review_ref: "picker-review",
    });
    await answer("choose-work", develop);
    await resume("collect-result");
    const cause = "Only confirmation after a branch change remains.";
    await answer("collect-result", { stage: "remaining", cause });
    expect(await resume("choose-work")).toContain(cause);
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 1,
      part_number: 2,
      part_title: confirmation.title,
    });
    await answer("choose-work", { ...develop, assignment_ref: "remaining-confirmation" });
    await resume("collect-result");
    await answer("collect-result", development);
    await answer("review-product", { ...accepted, verdict: "accept_part" });
    await resume("choose-work");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 2,
      part_kind: "whole",
      part_number: 0,
    });
    const assignment_ref = "joined-booking";
    const candidate_ref = "booking-v3";
    const integration_ref = "picker-v1-and-selector-v2";
    await answer("choose-work", { route: "combined", assignment_ref });
    await answer("collect-result", {
      stage: "combined",
      candidate_ref,
      integration_ref,
      engineering: "passed",
      local_closure: "settled",
      finding: "The picker and confirmation retain the same branch.",
    });
    await answer("review-product", { ...accepted, review_ref: "joined-review" });
    await answer("verify-outcome", verified);
    await finish("accepted", "eligible_for_caller_check");
    expect(
      (await read()).visits
        ?.map((v) => v.nodeId)
        .filter((id) => ["choose-work", "notify-program", "accept-position"].includes(id)),
    ).toEqual([
      "notify-program",
      "choose-work",
      "accept-position",
      "choose-work",
      "choose-work",
      "accept-position",
      "choose-work",
    ]);
  });

  test.each([
    ["assessment-2", "blocked", "held", "hold-work"],
    ["fresh-review", "accepted", "eligible_for_caller_check", "report-outcome"],
  ])("restoration needs a fresh assessment (%s)", async (review, status, release, report) => {
    const { answer, finish } = await openProgram();
    await answer("review-program", programReview);
    await answer("choose-work", develop);
    await answer("collect-result", development);
    await answer("review-product", { ...accepted, verdict: "limited" });
    await answer("verify-outcome", {
      ...verified,
      state: "restored",
      new_review_ref: review,
      delivery_current: true,
    });
    await finish(status, release, report);
  });

  test.each(["report-stopped", "hold-work"])(
    "%s cannot silently start a replacement",
    async (report) => {
      const { answer, finish } = await openProgram();
      await answer("review-program", programReview);
      await answer("choose-work", develop);
      await answer(
        "collect-result",
        report === "report-stopped"
          ? { ...development, engineering: "stopped", local_closure: "aborted" }
          : { stage: "stop", cause: "The stopped execution has unresolved effects." },
      );
      await finish("blocked", "held", report);
    },
  );
});

const pilot = { title: "Release branch confirmation to staff", kind: "development_release" };
const staged = { ...frame, delivery_request: "staged", program_parts: [pilot] };
const partReview = { ...accepted, verdict: "accept_part" };
const releaseReview = {
  state: "ready",
  summary: "The reviewed branch confirmation is approved for staff.",
  decision_ref: "staff-approval",
  candidate: development.candidate_ref,
  target: "staff pilot",
};
const receipt = {
  state: "delivered",
  summary: "Staff received the approved confirmation.",
  receipt_ref: "staff-receipt",
};

describe("Product Orchestrator runs paused on 5.0.0", () => {
  const earlier = JSON.parse(
    readFileSync(
      "tests/fixtures/task-identity-earlier/product-orchestrator-5.0.0.json.fixture",
      "utf8",
    ),
  ) as WorkflowGraph;

  const cases = loadCases("tests/workflow/cases/product-orchestrator.yaml").cases;

  test.each([
    { node: "choose-work", changed: true },
    { node: "collect-result", changed: true },
    { node: "review-product", changed: false },
    { node: "review-release", changed: false },
    { node: "verify-outcome", changed: true },
  ])("refreshes guidance and continues at $node", async ({ node, changed }) => {
    const id = node === "review-release" ? "updated-staff-release" : "updated-assignment";
    const scenario = cases.find((c) => c.id === id);
    if (!scenario) throw new Error("Missing upgrade scenario " + id);
    const replies = scenario.steps.flatMap((step) => {
      if ("notify" in step) return [];
      if (
        !("input" in step) ||
        !step.input ||
        Array.isArray(step.input) ||
        typeof step.input !== "object"
      )
        throw new Error("Expected object answers for " + id);
      return [{ at: step.at, input: step.input, reject: step.reject }];
    });
    // The one answer refused on 6.0.0 is precisely the assignment accepted by 5.0.0.
    const obsolete = replies.filter((r) => r.reject);
    expect(obsolete).toHaveLength(1);
    const [legacy] = obsolete;
    expect(legacy.at).toBe("choose-work");
    const current = replies.filter((r) => !r.reject);
    const assignment = current.find((r) => r.at === legacy.at)!;
    expect(legacy.input).toEqual({
      ...assignment.input,
      workflow: "moira/software-development-flow",
    });
    const index = current.findIndex((r) => r.at === node);
    if (index < 0) throw new Error("Missing upgrade point " + node);
    const { input } = current[index];
    const next = current[index + 1]?.at ?? scenario.expect.at;
    const { read, answer, repository, attempt, diagnose, recover, userId } =
      await startRun(earlier);
    for (const reply of current.slice(0, index)) {
      await answer(reply.at, reply === assignment ? legacy.input : reply.input);
    }

    const paused = await read();
    const { executionId } = paused;
    const original = await attempt();
    expect(paused).toMatchObject({ currentNodeId: node, workflowVersion: "5.0.0" });
    await repository.saveWorkflow(workflow, userId);
    const previousInput = node === "choose-work" ? legacy.input : input;
    await expect(answer(node, previousInput)).rejects.toThrow("GUIDANCE_UPDATE_REQUIRED");

    const graph = (await repository.getWorkflowGraph(paused.workflowId, userId))!;
    const workspace = graph.nodes.find((candidate) => candidate.id === "materialize-workspace");
    if (workspace?.type !== "materialize") throw new Error("Expected product workspace");
    const files = await renderMaterializeFiles(
      workspace,
      graph.variableRegistry,
      paused.globalContext,
    );
    for (const name of ["handoff", "development"]) {
      const key = `guide_${name}`;
      const content = files.find((file) => file.path === `${name}.md`)!.content;
      expect(content).toBe(workflow.variableRegistry![key].default);
      expect(content).not.toBe(earlier.variableRegistry![key].default);
    }
    await repository.acknowledgeGuidance(executionId, userId, graph.metadata.version);
    const confirmed = await read();
    const diagnosis = await diagnose(confirmed, original);
    if (changed) {
      expect(diagnosis).toMatchObject({
        continuable: false,
        causes: expect.arrayContaining([
          expect.objectContaining({ kind: "continuation_changed", blocks: true }),
        ]),
      });
      await expect(answer(node, previousInput)).rejects.toThrow("ATTEMPT_STALE");
      const recovered = await recover(confirmed, node, {});
      if (recovered.outcome !== "recovered") throw new Error(JSON.stringify(recovered.refusal));
      expect((await attempt()).attemptId).not.toBe(original.attemptId);
    } else {
      expect(diagnosis).toMatchObject({ continuable: true, causes: [] });
      expect((await attempt()).attemptId).toBe(original.attemptId);
    }
    if (node === "choose-work") {
      expect(await answer(node, legacy.input)).toContain("VALIDATION ERROR");
    }
    expect((await read()).globalContext.variables).toEqual(paused.globalContext.variables);
    await answer(node, input);
    const resumed = await read();
    expect(resumed).toMatchObject({
      executionId,
      workflowVersion: "5.0.0",
      currentNodeId: next,
    });
    expect(resumed.globalContext.variables["choose-work"]).toEqual(
      node === "choose-work" ? assignment.input : legacy.input,
    );
  });
});

async function openPilot(plan = staged) {
  const run = await openProgram(plan);
  await run.answer("review-program", programReview);
  await run.answer("choose-work", develop);
  await run.answer("collect-result", development);
  return run;
}

describe("staged product delivery", () => {
  test("final-only authority cannot start a staged position", async () => {
    const { answer, finish, read } = await openProgram({
      ...staged,
      delivery_request: "requested",
    });
    await answer("review-program", programReview);
    await finish("blocked", "held", "hold-work");
    expect((await read()).visits?.filter((v) => v.nodeId === "choose-work")).toEqual([]);
  });

  test("accepting assistance leaves the implementation and its release open", async () => {
    const { answer, read, resume } = await openProgram(staged);
    await answer("review-program", programReview);
    await answer("choose-work", {
      route: "assist",
      assignment_ref: "check-branch-names",
    });
    await answer("collect-result", {
      stage: "support",
      candidate_ref: "names",
      finding: "The branch names are distinct.",
    });
    await answer("review-product", {
      ...partReview,
      basis_summary: "The names can be used in the confirmation.",
    });
    await resume("choose-work");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 0,
      part_number: 1,
    });
    await answer("choose-work", develop);
    await answer("collect-result", development);
    await answer("review-product", { ...partReview, review_ref: "build-review" });
    await resume("review-release");
  });

  test("a change before dispatch reopens the position without repeating the announcement", async () => {
    const { answer, resume, read } = await openPilot();
    await answer("review-product", partReview);
    await answer("review-release", releaseReview);
    const summary = "The staff build now includes an unreviewed change.";
    await answer("deliver-release", { state: "revise", summary });
    expect(await resume("design-product")).toContain(summary);
    await answer("design-product", design);
    await answer("frame-product", staged);
    await answer("review-program", { ...programReview, verdict: "delivered" });
    await resume("choose-work");
    const reopened = await read();
    expect(reopened.globalContext.variables).toMatchObject({ accepted_parts: 0, part_number: 1 });
    expect(reopened.visits?.filter((v) => v.nodeId === "notify-program")).toHaveLength(1);
    expect(reopened.visits?.filter((v) => v.nodeId === "accept-position")).toEqual([]);
  });

  test("the first development position advances once after consent and a receipt", async () => {
    const next = { title: "Add branch opening times", kind: "development" };
    const { answer, resume, read } = await openPilot({ ...staged, program_parts: [pilot, next] });
    await answer("review-product", { ...partReview, choice: "reserved" });
    await resume("confirm-use");
    await answer("confirm-use", { answer: "approve", response: "Use this build for staff." });
    expect(await resume("review-release")).toContain(development.candidate_ref);
    await answer("review-release", releaseReview);
    const delivery = await resume("deliver-release");
    expect(delivery).toContain(releaseReview.decision_ref);
    expect(delivery).toContain(releaseReview.target);
    expect(
      await answer("deliver-release", { state: "delivered", summary: receipt.summary }),
    ).toContain("VALIDATION ERROR");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 0,
      part_number: 1,
    });
    await answer("deliver-release", receipt);
    await resume("choose-work");
    const advanced = await read();
    expect(advanced.globalContext.variables).toMatchObject({
      accepted_parts: 1,
      part_number: 2,
      part_title: next.title,
      "deliver-release": { receipt_ref: receipt.receipt_ref },
    });
    expect(
      advanced.visits
        ?.map((v) => v.nodeId)
        .filter((id) =>
          [
            "notify-use",
            "review-release",
            "deliver-release",
            "accept-position",
            "notify-next",
          ].includes(id),
        ),
    ).toEqual([
      "notify-use",
      "review-release",
      "deliver-release",
      "accept-position",
      "notify-next",
    ]);
  });

  test("a separate shipment still follows an ordinary accepted position", async () => {
    const { answer, resume, read } = await openPilot({
      ...staged,
      program_parts: [confirmation, { title: "Ship to staff", kind: "release" }],
    });
    await answer("review-product", partReview);
    await resume("review-release");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 1,
      part_number: 2,
    });
    await answer("review-release", releaseReview);
    await answer("deliver-release", receipt);
    await resume("choose-work");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 2,
      part_number: 0,
      part_kind: "whole",
    });
  });

  test("a middle and final publication each close one position before whole review", async () => {
    const draft = { title: "Write pickup instructions", kind: "other" };
    const staff = { title: "Publish the staff guide", kind: "other_release" };
    const publicGuide = { title: "Publish the customer guide", kind: "other_release" };
    const { answer, resume, read, finish } = await openProgram({
      ...staged,
      code_scope: "none",
      program_parts: [draft, staff, publicGuide],
    });
    await answer("review-program", programReview);
    async function reviewGuide(name: string) {
      await answer("choose-work", { route: "direct", assignment_ref: name });
      await answer("collect-result", {
        stage: "direct",
        candidate_ref: `${name}-v1`,
        finding: "The instructions identify the selected branch.",
      });
      await answer("review-product", { ...partReview, review_ref: `${name}-review` });
    }
    await reviewGuide("draft");
    await reviewGuide("staff");
    await answer("review-release", {
      ...releaseReview,
      candidate: "staff-v1",
      summary: "The staff guide is ready.",
    });
    await answer("deliver-release", { ...receipt, summary: "Staff received the guide." });
    await resume("choose-work");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 2,
      part_number: 3,
      part_title: publicGuide.title,
    });
    await reviewGuide("customers");
    await answer("review-release", {
      state: "ready",
      candidate: "customers-v1",
      decision_ref: "public-approval",
      target: "help center",
      summary: "The customer guide is approved for publication.",
    });
    await answer("deliver-release", {
      state: "delivered",
      receipt_ref: "public-receipt",
      summary: "The guide is available to customers.",
    });
    await resume("choose-work");
    expect((await read()).globalContext.variables).toMatchObject({
      accepted_parts: 3,
      part_number: 0,
      part_kind: "whole",
    });
    await answer("choose-work", { route: "direct", assignment_ref: "compare-guides" });
    await answer("collect-result", {
      stage: "direct",
      candidate_ref: "both-guides",
      finding: "Both audiences follow the same steps.",
    });
    await answer("review-product", { ...accepted, review_ref: "guide-comparison" });
    await answer("verify-outcome", { ...verified, technical_status: "not_applicable" });
    await finish("accepted", "held");
    expect(
      (await read()).visits
        ?.map((v) => v.nodeId)
        .filter((id) => ["accept-position", "deliver-release", "verify-outcome"].includes(id)),
    ).toEqual([
      "accept-position",
      "deliver-release",
      "accept-position",
      "deliver-release",
      "accept-position",
      "verify-outcome",
    ]);
  });

  test.each(["accept", "limited"])(
    "a final %s cannot bypass the staged release",
    async (verdict) => {
      const { answer, finish, read } = await openPilot();
      await answer("review-product", { ...accepted, verdict });
      await finish("blocked", "held", "hold-work");
      expect((await read()).globalContext.variables.accepted_parts).toBe(0);
    },
  );

  test.each(["confirm-use", "review-release", "deliver-release"])(
    "a refusal at %s leaves the position open and prevents delivery credit",
    async (node) => {
      const { answer, resume, finish, read } = await openPilot();
      await answer("review-product", { ...partReview, choice: "reserved" });
      if (node === "confirm-use") {
        await answer(node, { answer: "stop", response: "Do not use this build." });
      } else {
        await answer("confirm-use", { answer: "approve", response: "Use the reviewed build." });
        if (node === "deliver-release") await answer("review-release", releaseReview);
        await resume(node);
        await answer(node, { state: "stop", summary: "The owner withdrew pilot access." });
      }
      await finish("blocked", "held", "hold-work");
      const stopped = await read();
      expect(stopped.globalContext.variables.accepted_parts).toBe(0);
      expect(stopped.visits?.filter((v) => v.nodeId === "deliver-release")).toHaveLength(
        node === "deliver-release" ? 1 : 0,
      );
    },
  );

  test("feedback preserves the delivered prefix and revises only the next assignment", async () => {
    const previous = { title: "Add opening times", kind: "development" };
    const { answer, resume, read } = await openPilot({
      ...staged,
      program_parts: [pilot, previous],
    });
    await answer("review-product", partReview);
    await answer("review-release", releaseReview);
    await answer("deliver-release", {
      ...receipt,
      state: "feedback",
      summary: "Staff need directions before opening times.",
    });
    expect(await resume("design-product")).toContain(receipt.receipt_ref);
    const directions = { title: "Add directions", kind: "development" };
    const rewritten = [{ ...pilot, title: "Release to customers" }, directions];
    expect(await answer("design-product", { ...design, program_parts: rewritten })).toContain(
      "protected plan prefix",
    );
    await answer("design-product", design);
    const revised = {
      ...staged,
      program_ref: "program/002.md",
      program_parts: [pilot, directions],
    };
    expect(await answer("frame-product", { ...revised, program_parts: rewritten })).toContain(
      "protected plan prefix",
    );
    await answer("frame-product", revised);
    await answer("review-program", { ...programReview, review_ref: "program-review/002.md" });
    await resume("choose-work");
    const current = await read();
    expect(current.globalContext.variables).toMatchObject({
      accepted_parts: 1,
      part_number: 2,
      part_title: directions.title,
      program_parts: [pilot, directions],
      "deliver-release": { receipt_ref: receipt.receipt_ref },
    });
    expect(current.visits?.filter((v) => v.nodeId === "deliver-release")).toHaveLength(1);
    expect(current.visits?.filter((v) => v.nodeId === "accept-position")).toHaveLength(1);
  });
});
