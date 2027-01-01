/**
 * The route of a real run: bundled flows driven through the stateful executor, their visit log
 * and the run projection asserted on what the engine actually recorded.
 */

import { executionFixture } from "../../fixtures/execution.js";
import { describe, expect, test } from "@jest/globals";
import { metadataRevision } from "@mcp-moira/shared";
import {
  adjustmentVisit,
  projectExecutionRun,
  renderExecutionProgressImage,
  TELEPORT_EXIT_KEY,
  type WorkflowExecution,
} from "@mcp-moira/workflow-engine";
import { loadCases, runCase, substitute } from "../../helpers/simulation-cases.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";

const USER = "route-user";

async function runner(slug: string) {
  const workflow = catalogGraph(slug);
  const { repository, executor } = executionFixture(() => "route-test-token");
  await repository.saveWorkflow(workflow, USER, "public");
  const executionId = await executor.startWorkflow(workflow, undefined, USER);
  const execution = async (): Promise<WorkflowExecution> =>
    (await repository.getExecution(executionId))!;
  const project = async () => projectExecutionRun(workflow, await execution())!;

  return { repository, executor, executionId, execution, project, workflow };
}

// Stop only at the persisted boundaries inspected by the projection or actor tests.
async function replay(slug: string, exampleId: string) {
  const example = loadCases(`tests/workflow/cases/${slug}.yaml`).cases.find(
    (c) => c.id === exampleId,
  );
  if (!example) throw new Error("Missing case " + exampleId);
  const run = await runner(slug);
  const actions = example.steps.filter((s) => "at" in s);
  await run.executor.executeStep(run.executionId);
  async function advance(until?: string, actor?: { role: "user"; userId: string }) {
    do {
      const action = actions.shift();
      if (!action) throw new Error(exampleId + ": missing action at " + until);
      expect((await run.execution()).waitingForInputNodeId).toBe(action.at);
      const input =
        "input" in action ? substitute(action.input, "${executionId}", run.executionId) : undefined;
      await run.executor.executeStep(
        run.executionId,
        input,
        "teleportTo" in action ? action.teleportTo : undefined,
        actor ? { userId: USER, answeredBy: actor } : undefined,
      );
      if ("reject" in action && action.reject)
        expect((await run.execution()).waitingForInputNodeId).toBe(action.at);
    } while (actions.length && (!until || actions[0].at !== until));
    expect(actions[0]?.at).toBe(until);
  }
  // Each simulation frame ends at a pause. The repository folds a resumed
  // pause into its open visit, including a refused answer on the same visit.
  async function expectedRoute() {
    const result = await runCase(run.workflow, example!, true, run.executionId);
    expect(result.error).toBeUndefined();
    return result.visits.filter((v, i) => v.exitKey !== null || i === result.visits.length - 1);
  }
  return { ...run, advance, expectedRoute };
}
describe("recorded route of real runs", () => {
  test("Quick Task to the third of five units after one plan repair", async () => {
    const run = await replay("quick-task", "third-unit-after-repair");
    const { workflow } = run;
    await run.advance("get-task");
    await run.advance("get-task");
    expect((await run.execution()).visits!.map((visit) => [visit.nodeId, visit.exitKey])).toEqual([
      ["start", "default"],
      ["materialize-workspace", "success"],
      ["get-task", null],
    ]);
    await run.advance();

    const execution = await run.execution();
    expect(execution.currentNodeId).toBe("execute-step");
    const expected = await run.expectedRoute();
    const route = (v: { nodeId: string; exitKey: string | null }) => [v.nodeId, v.exitKey];
    expect(execution.visits!.map(route)).toEqual(expected.map(route));
    expect(execution.visits!.at(-1)).toMatchObject({ waited: true, changes: {} });
    expect(execution.visits!.find((visit) => visit.nodeId === "execute-step")!.changes).toEqual({
      "execute-step.progress_execution_outcome": "Unit 1 done",
      progress_execution_outcome: "Unit 1 done",
    });
    // An expression writes its global by name and into its node-local scope.
    const closed = execution.visits!.find((v) => v.changes.current_step === 1)!;
    expect(workflow.nodes.find((n) => n.id === closed.nodeId)?.type).toBe("expression");
    expect(closed.changes).toEqual({
      current_step: 1,
      [`${closed.nodeId}.current_step`]: 1,
    });
    // The route log is revisioned state: every step (the rejected input included) bumped the
    // revision and the log grew only with real transitions.
    expect(execution.revision).toBe(11);

    const projected = await run.project();
    expect(projected.routeRecorded).toBe(true);
    expect(projected.nodes.map((node) => [node.id, node.status, node.iterations])).toEqual([
      ["scope", "done", 1],
      ["plan", "done", 1],
      ["plan-review", "repeated", 2],
      ["plan-approval", "done", 1],
      ["execute", "waiting", 3],
      ["verify", "pending", 0],
      ["deliver", "pending", 0],
    ]);
    expect(projected.nodes[4]).toMatchObject({
      currentNodeId: "execute-step",
      focusNodeId: "execute-step",
      state: "current",
    });
    expect(projected.activeNodeId).toBe("execute");
    // Loops: the second plan review after the repair, and every pass of the execution cycle after
    // the first.
    const repeated = expected.flatMap((v, i) =>
      expected.findIndex((first) => first.nodeId === v.nodeId) < i ? [i] : [],
    );
    expect(projected.route.filter((entry) => entry.loop).map((entry) => entry.seq)).toEqual(
      repeated,
    );
    const currentStep = projected.variables.find((variable) => variable.name === "current_step")!;
    expect(currentStep.current).toBe(2);
    expect(currentStep.history.map((change) => [change.nodeId, change.value])).toEqual([
      ["start", 0],
      [closed.nodeId, 1],
      [closed.nodeId, 2],
    ]);

    // The image is rendered from the same projection and shows the repeated block.
    const image = await renderExecutionProgressImage(workflow, execution, { viewportWidth: 720 });
    expect(image?.buffer.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(image?.executionRevision).toBe(execution.revision);
  });

  test("a scope change updates progress and keeps the decisions on both plan editions", async () => {
    const run = await replay("quick-task", "replace-monthly-draft");
    const root = `./moira-ws/quick-task-${run.executionId}`;
    const revised = "Interactive draft for the first quarter, no publication";
    const first = `${root}/plans/001`;
    const second = `${root}/plans/002`;
    await run.advance("present-plan");
    await run.advance("present-plan");
    const waiting = await run.project();
    expect(waiting.nodes.find((node) => node.id === "scope")?.content.outcome).toBe(revised);
    expect(waiting.nodes.find((node) => node.id === "plan-approval")).toMatchObject({
      currentNodeId: "present-plan",
      status: "waiting",
    });
    await run.advance();
    const approved = await run.project();
    expect(approved.activeNodeId).toBe("execute");
    expect(approved.variables.find((v) => v.name === "present-plan.decision_file")).toMatchObject({
      current: `${second}/decision.md`,
      history: [{ value: `${first}/decision.md` }, { value: `${second}/decision.md` }],
    });
  });

  test("a wait answered from outside the flow continues the route and is recorded with its actor", async () => {
    const run = await replay("quick-task", "automatic-five-unit-plan");
    await run.advance("get-task");
    const person = { role: "user" as const, userId: "person" };
    // A rejected answer changes nothing: the run still waits on the same node with no adjustment.
    await run.advance("get-task", person);
    let execution = await run.execution();
    expect(execution.waitingForInputNodeId).toBe("get-task");
    expect(execution.visits!.map((visit) => visit.nodeId)).toEqual([
      "start",
      "materialize-workspace",
      "get-task",
    ]);

    await run.advance("create-plan", person);
    execution = await run.execution();
    expect(execution.waitingForInputNodeId).toBe("create-plan");
    expect(
      execution.visits!.map((visit) => [
        visit.nodeId,
        visit.exitKey,
        visit.adjusted ?? false,
        visit.actor ?? null,
      ]),
    ).toEqual([
      ["start", "default", false, null],
      ["materialize-workspace", "success", false, null],
      ["get-task", "success", false, null],
      ["get-task", null, true, person],
      ["create-plan", null, false, null],
    ]);
    expect(execution.visits![3].changes).toMatchObject({ operating_mode: "autonomous" });

    const projected = await run.project();
    expect(projected.nodes.map((node) => [node.id, node.status])).toEqual([
      ["scope", "done"],
      ["plan", "waiting"],
      ["plan-review", "pending"],
      ["plan-approval", "pending"],
      ["execute", "pending"],
      ["verify", "pending"],
      ["deliver", "pending"],
    ]);
    expect(projected.route[3]).toMatchObject({ adjusted: true, actor: person });
    const mode = projected.variables.find((variable) => variable.name === "operating_mode")!;
    expect(mode.adjusted).toBe(true);
    expect(mode.history.map((change) => [change.nodeId, change.adjusted ?? false])).toEqual([
      ["get-task", false],
      ["get-task", true],
    ]);
  });

  test("an autonomous Quick Task run skips plan approval instead of reporting it done", async () => {
    const run = await replay("quick-task", "automatic-five-unit-plan");
    await run.advance("plan-review");
    // A value set from outside while the review waits is an adjustment on that wait; the resume
    // still closes the wait's own visit, so the block is done once, not repeated.
    const waiting = await run.execution();
    await run.repository.updateExecutionContext(
      run.executionId,
      { variables: { total_steps: 5 } },
      waiting.revision,
      metadataRevision(waiting.globalContext),
      adjustmentVisit(waiting, { total_steps: 5 }, { role: "user", userId: USER }),
    );
    await run.advance();
    const adjusted = await run.execution();
    const review = (await run.expectedRoute()).find((v) => v.nodeId === "plan-review")!;
    expect(review.exitKey).not.toBeNull();
    expect(
      adjusted
        .visits!.filter((visit) => visit.nodeId === "plan-review")
        .map((visit) => [visit.exitKey, visit.adjusted ?? false]),
    ).toEqual([
      [review.exitKey, false],
      [null, true],
    ]);

    const projected = await run.project();
    expect(projected.nodes.map((node) => [node.id, node.status])).toEqual([
      ["scope", "done"],
      ["plan", "done"],
      ["plan-review", "done"],
      ["plan-approval", "skipped"],
      ["execute", "waiting"],
      ["verify", "pending"],
      ["deliver", "pending"],
    ]);
    expect(projected.nodes[2].iterations).toBe(1);
    expect(
      projected.route
        .filter((entry) => entry.nodeId === "plan-review")
        .map((entry) => entry.loop ?? false),
    ).toEqual([false, false]);
    const image = await renderExecutionProgressImage(run.workflow, await run.execution());
    expect(image).not.toBeNull();
  });

  test("a Software Development Flow run stopped at the health check reports nothing later as done", async () => {
    const run = await replay("software-development-flow", "autonomous-stop-at-health");
    await run.advance();
    const execution = await run.execution();
    expect(execution.status).toBe("completed");
    expect(execution.visits!.slice(-3).map((visit) => visit.nodeId)).toEqual([
      "reconcile-stop",
      "notify-workflow-stopped",
      "end-aborted",
    ]);
    const projected = await run.project();
    const byId = Object.fromEntries(projected.nodes.map((node) => [node.id, node.status]));
    expect(byId.intake).toBe("done");
    expect(byId.health).toBe("done");
    expect(byId.stopped).toBe("done");
    for (const id of Object.keys(byId).filter(
      (k) => !["intake", "health", "stopped"].includes(k),
    )) {
      expect(["pending", "skipped"]).toContain(byId[id]);
    }
    expect(projected.activeNodeId).toBeNull();
  });

  test("a completed Todo List run with a teleport records the teleport exit and ends at the end node", async () => {
    const run = await replay("todo-list", "remove-pending-work");
    await run.advance();
    const execution = await run.execution();
    expect(execution.status).toBe("completed");
    const route = execution.visits!.map((visit) => `${visit.nodeId}:${visit.exitKey}`);
    expect(route).toContain(`execute-task:${TELEPORT_EXIT_KEY}`);
    expect(route.at(-1)).toBe("end:null");
    const projected = await run.project();
    // The checklist cursor was checked three times (three tasks, then the revised tail); one task was
    // executed and the teleported revision is the work block's second pass.
    expect(projected.nodes.map((node) => [node.id, node.status, node.iterations])).toEqual([
      ["checklist", "done", 1],
      ["prepare", "repeated", 3],
      ["work", "repeated", 2],
    ]);
    expect(projected.route.find((entry) => entry.exitKey === TELEPORT_EXIT_KEY)?.blockId).toBe(
      "work",
    );
    // The bundled binding resolves on a real run: the work block reads the revised checklist
    // (one task) through `tasks`/`action` and its counters, finished after the run completed.
    const work = projected.nodes.find((node) => node.id === "work")!;
    expect(work.list).toMatchObject({
      total: 1,
      done: 1,
      current: null,
      items: [
        {
          index: 0,
          title: "Create the requested file and inspect its contents",
          done: true,
          current: false,
        },
      ],
    });
    expect(work.timing.recorded).toBe(true);
    // Four working passes: the executed task, the teleported revision wait, the task re-check and
    // the "all tasks done" notification sent from the work block before the end.
    expect(work.timing.passes.length).toBe(4);
  });

  test("a real run stamps the definition version and times every visit from presentation to transition", async () => {
    const before = Date.now();
    const { advance, execution, project, workflow } = await replay(
      "quick-task",
      "automatic-five-unit-plan",
    );
    await advance("create-plan");
    const paused = await execution();
    expect(paused.workflowVersion).toBe(workflow.metadata.version);
    const visits = paused.visits!;
    // Every closed visit was left no earlier than it was entered; the open wait has no leftAt.
    for (const visit of visits) {
      expect(visit.enteredAt).toBeGreaterThanOrEqual(before);
      if (visit.exitKey !== null) expect(visit.leftAt).toBeGreaterThanOrEqual(visit.enteredAt!);
      else expect(visit.leftAt).toBeUndefined();
    }
    const first = visits.find((visit) => visit.nodeId === "get-task")!;
    expect(first.exitKey).toBe("success");
    const projected = await project();
    const scope = projected.nodes.find((node) => node.id === "scope")!;
    expect(scope.timing.recorded).toBe(true);
    expect(scope.timing.passes).toMatchObject([
      { nodeId: "materialize-workspace", open: false },
      { nodeId: "get-task", open: false, durationMs: first.leftAt! - first.enteredAt! },
    ]);
    const open = projected.nodes.find((node) => node.status === "waiting")!;
    expect(open.timing.currentMs).toBeGreaterThanOrEqual(0);
    expect(projected.executionWorkflowVersion).toBe(workflow.metadata.version);
    // The bundled Quick Task binding reads the plan's titled units and a zero-based cursor: before
    // any plan exists the execute block has no items, 0 done and no total (plan_steps and
    // total_steps have no default until planning).
    const execute = projected.nodes.find((node) => node.id === "execute")!;
    expect(execute.list).toEqual({
      items: null,
      done: 0,
      total: null,
      current: 0,
      currentTitle: null,
    });
  });

  test("an execution without a recorded route infers nothing", async () => {
    const run = await runner("quick-task");
    const fresh = await run.execution();
    fresh.currentNodeId = "execute-step";
    fresh.waitingForInputNodeId = "execute-step";
    await run.repository.saveExecution(fresh);

    const projected = await run.project();
    expect(projected.routeRecorded).toBe(false);
    expect(projected.nodes.map((node) => [node.id, node.status])).toEqual([
      ["scope", "pending"],
      ["plan", "pending"],
      ["plan-review", "pending"],
      ["plan-approval", "pending"],
      ["execute", "waiting"],
      ["verify", "pending"],
      ["deliver", "pending"],
    ]);
  });
});
