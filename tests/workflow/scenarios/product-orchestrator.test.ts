import { executionFixture, executionContainer } from "../../fixtures/execution.js";
import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import { renderMaterializeFiles, type WorkflowGraph } from "@mcp-moira/workflow-engine";
import { difference } from "../../helpers/case-observations.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { runCase, loadCases, type SimulationCase } from "../../helpers/simulation-cases.js";

const workflow = catalogGraph("product-orchestrator");

const suite = loadCases("tests/workflow/cases/product-orchestrator.yaml");
function example(id: string) {
  const scenario = suite.cases.find((c) => c.id === id);
  if (!scenario) throw new Error("Missing program scenario " + id);
  return scenario;
}

function repliesFor(scenario: SimulationCase) {
  return scenario.steps.flatMap((step) => {
    if (!("input" in step)) return [];
    if (!step.input || Array.isArray(step.input) || typeof step.input !== "object")
      throw new Error("Expected object answers for " + scenario.id);
    return [{ at: step.at, input: step.input, reject: step.reject }];
  });
}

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
  async function answer(nodeId: string, input: Record<string, unknown>, originalId?: string) {
    expect((await read()).currentNodeId).toBe(nodeId);
    const attemptId = originalId ?? (await attempt()).attemptId;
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

  return { read, answer, resume, repository, attempt, diagnose, recover, userId };
}

describe("Product Orchestrator runs without a program", () => {
  const earlier = JSON.parse(
    readFileSync(
      "tests/fixtures/task-identity-earlier/product-orchestrator-2.0.0.json.fixture",
      "utf8",
    ),
  ) as WorkflowGraph;
  const history = loadCases("tests/fixtures/task-identity-earlier/product-orchestrator-2.0.0.yaml");
  test.each(["collect-result", "confirm-use", "verify-outcome"])(
    "recover a 2.0.0 pause at %s before delivery",
    async (nodeId) => {
      const source = history.cases.find((c) => c.id === nodeId)!;
      const simulated = await runCase(earlier, source);
      expect(simulated.error).toBeUndefined();
      expect(simulated.passed).toBe(true);
      const {
        read,
        answer,
        repository,
        userId,
        attempt: currentAttempt,
        diagnose,
        recover,
      } = await startRun(earlier);
      const replies = repliesFor(source);
      const oldAnswer = replies.pop()!;
      expect(oldAnswer.at).toBe(nodeId);
      for (const entry of replies) await answer(entry.at, entry.input);
      const paused = await read();
      const { executionId } = paused;
      const wait = {
        executionId,
        workflowVersion: "2.0.0",
        currentNodeId: nodeId,
        gateWaiting: nodeId === "confirm-use",
      };
      expect(paused).toMatchObject(wait);
      expect(paused.globalContext.variables).not.toHaveProperty("program_parts");

      const attempt = await currentAttempt();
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

      await expect(answer(nodeId, oldAnswer.input, attempt.attemptId)).rejects.toThrow(
        "ATTEMPT_STALE",
      );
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

      const restore = example("restore-booking");
      const start = restore.steps.findIndex((s) => "at" in s && s.at === "revise-product");
      if (start < 0) throw new Error("Missing recovery replies");
      for (const entry of repliesFor({ ...restore, steps: restore.steps.slice(start) }))
        await answer(entry.at, entry.input);
      const resumed = await read();
      expect(resumed).toMatchObject({
        executionId,
        currentNodeId: restore.expect.at,
        globalContext: {
          variables: { ...restore.expect.variables, "link-work": { child_id: "engineer" } },
        },
      });
      expect(
        resumed.visits?.filter((v) => v.nodeId.startsWith("notify-")).map((v) => v.nodeId),
      ).toEqual(["notify-program"]);
    },
  );
});

describe("Product Orchestrator runs paused on 5.0.0", () => {
  const earlier = JSON.parse(
    readFileSync(
      "tests/fixtures/task-identity-earlier/product-orchestrator-5.0.0.json.fixture",
      "utf8",
    ),
  ) as WorkflowGraph;

  test.each([
    { node: "choose-work", changed: true },
    { node: "collect-result", changed: true },
    { node: "review-product", changed: false },
    { node: "review-release", changed: false },
    { node: "verify-outcome", changed: true },
  ])("refreshes guidance and continues at $node", async ({ node, changed }) => {
    const id = node === "review-release" ? "updated-staff-release" : "updated-assignment";

    const scenario = example(id);
    const replies = repliesFor(scenario);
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
    await expect(answer(node, previousInput, original.attemptId)).rejects.toThrow(
      "GUIDANCE_UPDATE_REQUIRED",
    );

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
      await expect(answer(node, previousInput, original.attemptId)).rejects.toThrow(
        "ATTEMPT_STALE",
      );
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

// These cases share their inputs with simulation. Recreate the executor on each
// presentation to check the stored attempt, the gate and the observable journal.
const persisted = [
  ...suite.cases.filter((c) =>
    ["release-resumption", "resumption"].includes(suite.locations.get(c.id)?.group ?? ""),
  ),
  ...["recycled-review", "fresh-evidence", "stop", "missing-output"].map(example),
];
test.each(persisted)("resumes $id without repeating actions", async (scenario) => {
  const { answer, read, resume } = await startRun(workflow);
  const counts = new Map<string, number>();
  const expectedEvents: string[] = [];
  const gates: string[] = [];
  const expectedGates: string[] = [];
  const effects = new Set(
    workflow.nodes
      .filter(
        (n) =>
          n.type === "user-notification" ||
          n.type === "agent-directive" ||
          n.type === "materialize",
      )
      .map((n) => n.id),
  );
  async function inspect(node: string) {
    const presentation = await resume(node);
    const state = await read();
    const visit = (counts.get(node) ?? 0) + 1;
    counts.set(node, visit);
    for (const check of scenario.checks ?? []) {
      if (!("at" in check) || check.at !== node || (check.visit ?? 1) !== visit) continue;
      for (const part of check.directive ?? []) expect(presentation).toContain(part);
      if (check.variables) expect(state.globalContext.variables).toMatchObject(check.variables);
      // Include the position of each write relative to the pending request.
      // A correct final count cannot prove that a receipt preceded the credit.
      if (check.variables && Object.hasOwn(check.variables, "accepted_parts")) {
        const counts = state.visits
          ?.slice(1)
          .flatMap((v) =>
            Object.hasOwn(v.changes, "accepted_parts") ? [v.changes.accepted_parts] : [],
          );
        const credited = check.variables.accepted_parts as number;
        expect(counts).toEqual(Array.from({ length: credited }, (_, i) => i + 1));
      }
    }
  }
  for (const step of scenario.steps) {
    if ("notify" in step) {
      expectedEvents.push(step.notify);
      if (step.notify === "notify-use") expectedGates.push("confirm-use");
      continue;
    }
    if (!("input" in step)) throw new Error("Expected reply in " + scenario.id);
    const before = await read();
    await inspect(step.at);
    if (before.gateWaiting) gates.push(step.at);
    const response = await answer(step.at, step.input as Record<string, unknown>);
    if (step.reject) {
      expect(response).toContain("VALIDATION ERROR");
      if (step.reject.rule === "xPreservePlanPrefix")
        expect(response).toContain("protected plan prefix");
      expect((await read()).globalContext.variables).toEqual(before.globalContext.variables);
      continue;
    }
    expectedEvents.push(step.at);
  }
  const result = await read();
  if (scenario.expect.status === "waiting") {
    expectedEvents.push(scenario.expect.at);
    await inspect(scenario.expect.at);
    expect(result.currentNodeId).toBe(scenario.expect.at);
  } else {
    expect(result.status).toBe("completed");
    expect(result.globalContext.variables.end).toMatchObject({
      product_status:
        scenario.expect.variables?.product_status ??
        (scenario.expect.variables?.end as Record<string, unknown>)?.product_status,
      release_state:
        scenario.expect.variables?.release_state ??
        (scenario.expect.variables?.end as Record<string, unknown>)?.release_state,
    });
  }
  expect(gates).toEqual(expectedGates);
  expect(
    difference(
      "saved",
      result.globalContext.variables,
      scenario.expect.variables ?? {},
      result.executionId,
    ),
  ).toBeUndefined();
  expect(result.visits?.map((v) => v.nodeId).filter((id) => effects.has(id))).toEqual(
    expectedEvents,
  );
});
